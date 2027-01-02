/**
 * Harness sessions (Claude Code, Codex, pi, shell) bound to chat threads.
 * A session is a herdr pane on this server; the thread is its row in the
 * inbox and its transcript in the web UI. Admin-only, behind the `sessions` flag.
 *
 * Process and herdr work lives in ./herdr.js (ported from the Android session
 * server); this module owns the thread binding and the workspace rules.
 */
import { realpathSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { threadDirIn } from "@/lib/thread-id";
import { runFileHelper, workspaceRunAs, type RunAs } from "@/lib/workspace-files-runas";
import { UPLOADS_DIR } from "@/lib/attachments";
import { INLINE_PROMPT_BYTES, MAX_SESSION_MESSAGE_CHARS, REMOTE_PROMPT_CHARS, formatCount, tooLongText } from "./limits.js";
import { createThread, getDb, getThread, insertAttachment, updateThread } from "@/lib/db";
import { sessionTitleFrom } from "@/lib/session-titles";
import { closeNeedsConfirm, type CloseCheck } from "./close-check";
import { parseStamp } from "@/lib/inbox-state";
import { publishInboxChange } from "@/lib/inbox-events";
import { runSmartTitlesPass } from "@/lib/smart-titles-pass";
import { bumpTitleGeneration } from "@/lib/smart-titles-gen";
import { getWorkspace, listWorkspaces, type DbWorkspace } from "@/lib/workspaces";
import * as herdr from "./herdr.js";
import { normDialogQuestion, parseDialogOptions, sameOptionLabel, planDialogAction, type DialogAction, type StructuredQuestion } from "./dialog";
import { workspaceRemoteMarker } from "@/lib/workspace-locality";
import { harnessLoginEnv, HarnessLoginError, type HarnessLoginCaller } from "./harness-login";
import { forgetProxyKey, gitHubProxyEnv, moveProxyKey } from "./github-grants";
import { connectionProxyEnv, forgetConnectionKey, moveConnectionKey } from "./connection-proxy";
import { isFeatureEnabled } from "@/lib/features";
import { cleanSenderName, tagSender } from "./sender.js";
import { CHAT_HARNESS, type CatalogHarness, type SessionEffort, isSessionEffort, readSessionsConfig, resolveSessionEffort, workspaceCanRunHarness, workspaceHarnesses, workspaceHerdrServer, workspaceOrchestratorCompactAt } from "./workspace-config";
import { briefingFor, localApiBaseUrl, prependOrchestratorContext } from "@/lib/orchestrator/prompt";
import { carryOrchestrationOnSplit } from "@/lib/orchestrator/rollover";
import { clearForeignSession, knownForeign, rolloverVerdict } from "./rollover-guard";
import { descendantWorkerIds, orchestratorRole } from "@/lib/orchestrator/links";
import { orchestratorEnabled, SESSION_DECISION_MODE, sessionDecisionsLaunch } from "@/lib/orchestrator/enabled";
import { deliverSessionAttachments } from "./attachments";
import { SessionError } from "./error";
export { SessionError } from "./error";

/** A pane's proxy keys (GitHub, personal connections) end with it. */
function forgetPaneKeys(threadId: string): void {
  forgetProxyKey(threadId);
  forgetConnectionKey(threadId);
}

/** A pane's proxy keys follow it to the chat it continues in. */
function movePaneKeys(fromThreadId: string, toThreadId: string): void {
  moveProxyKey(fromThreadId, toThreadId);
  moveConnectionKey(fromThreadId, toThreadId);
}

export type Harness = "claude" | "codex" | "pi" | "agy" | "shell" | (string & {});

export type AgentSession = {
  thread_id: string;
  pane_id: string;
  tab_id: string | null;
  herdr_workspace_id: string | null;
  harness: Harness;
  model: string | null;
  /** Reasoning effort the harness launched with (low…max); null = the harness default. */
  effort: string | null;
  cwd: string;
  workspace_id: string | null;
  agent_id: string | null;
  created_at: string;
  closed_at: string | null;
  /** First prompt queued until the harness is ready (sent by the watcher). */
  pending_prompt: string | null;
  transcript_source: string | null;
  transcript_path: string | null;
  last_status: string | null;
  status_since?: string | null;
  prompt_expected?: number;
  terminal_id: string | null;
  client_id: string | null;
  native_session_id: string | null;
  skip_permissions: number | null;
  /** Set on an ended session whose pane moved to a new chat (/clear, /new). */
  continued_in: string | null;
  /** The herdr server the pane runs on (config/sessions.json `servers` key); null is the default server. */
  herdr_server: string | null;
  /** 'session' when the pane launched with the decisions-only briefing (orchestrator.session_decisions). */
  decision_mode?: string | null;
};

/** Stored server key: null for the default server, so rows from before servers existed need no backfill. */
export function storedServer(server: string | null | undefined): string | null {
  return server && server !== herdr.DEFAULT_SERVER ? server : null;
}

/** The workspace's herdr server, checked to exist in config/sessions.json. */
function serverForWorkspace(ws: DbWorkspace | null | undefined): string | null {
  const server = workspaceHerdrServer(ws);
  if (server && !herdr.herdrServers().has(server)) throw new SessionError(`${ws?.name ?? "This workspace"} runs on herdr server "${server}", which isn't configured`, 409, "unknown_server");
  return server;
}

/** Path to the unfiled-ask Stop hook check, for orchestrator and decision-card panes on this machine (a remote host can't run it). */
export function askCheckEnv(server: string | null): Record<string, string> {
  if (herdr.isRemoteServer(server)) return {};
  const path = resolvePath(process.cwd(), "scripts/orchestrator-ask-check.mjs");
  try { statSync(path); } catch { return {}; }
  return { STRANGER_AGENTS_ASK_CHECK: path };
}

/** Path to the compaction hand-back hook, for top orchestrator panes on this machine (Antigravity's PreInvocation hook runs it). */
export function compactHookEnv(server: string | null): Record<string, string> {
  if (herdr.isRemoteServer(server)) return {};
  const path = resolvePath(process.cwd(), "scripts/orchestrator-compact-hook.mjs");
  try { statSync(path); } catch { return {}; }
  return { STRANGER_AGENTS_COMPACT_HOOK: path };
}

/** herdr errors that mean the server itself can't be reached. */
const UNREACHABLE = new Set(["host_unreachable", "host_timeout", "host_auth_failed", "herdr_missing"]);

/**
 * 409 for a resume whose session another chat already runs. The chat's id rides
 * along only when the caller owns it, so the client can go there.
 */
export function openElsewhereError(holderThreadId: string, forThreadId: string | null): SessionError {
  const owner = forThreadId ? getThread(forThreadId)?.user_id : null;
  const mine = owner != null && getThread(holderThreadId)?.user_id === owner;
  const err = new SessionError(mine ? "This session is already open in another chat" : "This session is open in someone else's chat", 409, "session_open_elsewhere");
  if (mine) Object.assign(err, { threadId: holderThreadId });
  return err;
}

export function getSession(threadId: string): AgentSession | null {
  return (getDb().prepare("SELECT * FROM agent_sessions WHERE thread_id = ?").get(threadId) as AgentSession | undefined) ?? null;
}

/** Running sessions (a row still reserving its pane has pane_id ''). */
export function listOpenSessions(): AgentSession[] {
  return getDb().prepare("SELECT * FROM agent_sessions WHERE closed_at IS NULL AND pane_id != ''").all() as AgentSession[];
}

function publishWorkerStates(threadId: string): void {
  if (!orchestratorEnabled()) return;
  for (const wid of descendantWorkerIds(threadId)) publishInboxChange(wid);
}

/** The pane went away (closed in a terminal, herdr restarted, id reused): the session is over. */
export function markSessionGone(threadId: string): void {
  getDb().prepare("UPDATE agent_sessions SET closed_at = strftime('%Y-%m-%d %H:%M:%f', 'now'), pending_prompt = NULL WHERE thread_id = ? AND closed_at IS NULL").run(threadId);
  clearForeignSession(threadId);
  forgetPaneKeys(threadId);
  publishInboxChange(threadId);
  publishWorkerStates(threadId);
}

/** True when the live pane is still the terminal this session started (not a reused pane id). */
export function paneMatches(s: Pick<AgentSession, "terminal_id">, pane: { terminal_id?: unknown } | undefined | null): boolean {
  if (!pane) return false;
  return !s.terminal_id || pane.terminal_id === s.terminal_id;
}

/**
 * Check a start against the workspace's rules and return the folder to run in.
 * Harnesses run only in a workspace that lists them (its root is the folder),
 * with a model it allows, as the agent it's bound to. Shell has no persona, so
 * it skips the agent check.
 */
export function resolveSessionStart(opts: {
  harness: string;
  model?: string | null;
  effort?: string | null;
  workspace?: DbWorkspace | null;
  agentSlug?: string | null;
  catalog: CatalogHarness[];
}): { cwd: string; model: string | null; effort: SessionEffort | null } {
  const ws = opts.workspace;
  if (opts.harness === CHAT_HARNESS) throw new SessionError("Chat isn't a session harness", 400, "invalid_harness");
  if (!ws || !workspaceCanRunHarness(ws)) throw new SessionError("Pick a workspace that runs this harness", 400, "no_workspace");
  const offered = workspaceHarnesses(ws, opts.catalog).find((h) => h.id === opts.harness);
  if (!offered) throw new SessionError(`${ws.name} doesn't run ${opts.harness.slice(0, 30)} (available: ${harnessIdsOf(ws, opts.catalog)})`, 400, "harness_not_allowed");
  if (offered.kind) {
    if (!ws.agent_id) throw new SessionError(`Bind ${ws.name} to an agent before running ${offered.label} in it`, 400, "workspace_unbound");
    if (opts.agentSlug && opts.agentSlug !== ws.agent_id) throw new SessionError(`${ws.name} runs as ${ws.agent_id}, not ${opts.agentSlug}`, 400, "agent_mismatch");
  }
  let model = opts.model?.trim() || null;
  if (!offered.kind) model = null;
  else if (!model) model = offered.defaultModel;
  const rawEffort = opts.effort?.trim() || null;
  if (rawEffort && !isSessionEffort(rawEffort)) throw new SessionError("effort must be one of low, medium, high, xhigh, max", 400, "invalid_effort");
  const askedEffort = (rawEffort as SessionEffort | null) ?? offered.defaultEffort ?? null;
  // Antigravity's effort lives in the model id, so it can change the model before the allow-list check.
  const settled = resolveSessionEffort(offered.kind, model, askedEffort, opts.catalog.find((c) => c.id === offered.id)?.models ?? []);
  if (!settled.ok) throw new SessionError(settled.message, settled.status, settled.code);
  model = settled.model;
  if (model && offered.kind && offered.models.length && !offered.models.some((m) => m.id === model)) {
    throw new SessionError(`${ws.name} doesn't allow ${model.slice(0, 40)} for ${offered.label}`, 400, "model_not_allowed");
  }
  // A remote server's folder is on its own machine: taken as given (absolute), herdr there starts in it.
  const server = workspaceHerdrServer(ws);
  const cwd = workspaceRoot(ws, server);
  if (!cwd) throw new SessionError(`${ws.name}'s folder is missing`, 409, "invalid_cwd");
  if (!herdr.isRemoteServer(server) && !statSync(cwd).isDirectory()) throw new SessionError(`${ws.name}'s folder is not a folder`, 409, "invalid_cwd");
  return { cwd, model, effort: settled.effort };
}

/** The harness ids a workspace offers, for errors that name the valid choices. */
function harnessIdsOf(ws: Parameters<typeof workspaceHarnesses>[0], catalog: CatalogHarness[]): string {
  return workspaceHarnesses(ws, catalog).map((h) => h.id).join(", ");
}

export async function startSession(opts: {
  threadId: string;
  harness: Harness;
  model?: string | null;
  /** Reasoning effort (low…max), mapped per harness at launch; null = the harness default. */
  effort?: string | null;
  workspace?: DbWorkspace | null;
  agentSlug?: string | null;
  prompt?: string | null;
  attachmentIds?: string[];
  skipPermissions?: boolean;
  label?: string | null;
  /** One per start attempt: a retried request returns the same session, a new start gets a new one. */
  clientId?: string | null;
  /** Reopen this saved harness session (see resumeTarget) instead of starting a new one. */
  resume?: string | null;
  /** The folder the saved session ran in; a resume must start there (harnesses look sessions up by folder). */
  resumeCwd?: string | null;
  /** The saved log a resume reopens, recorded on a chat that had no session before. */
  resumeFile?: { source: string; path: string } | null;
  /** A resume whose session already runs in an unbound pane on the server adopts that pane instead of launching a second harness. */
  adoptLivePane?: boolean;
  /** Who starts it: Claude Code runs on their own Claude login when they connected one (see harness-login). */
  caller?: HarnessLoginCaller | null;
}): Promise<AgentSession & { ready: boolean; queued: boolean; adopted?: boolean }> {
  const resolved = resolveSessionStart({ ...opts, catalog: herdr.harnessCatalog() as CatalogHarness[] });
  const { cwd, model } = resolved;
  let effort = resolved.effort;
  const server = serverForWorkspace(opts.workspace);
  const harnessKind = (herdr.harnessCatalog() as CatalogHarness[]).find((h) => h.id === opts.harness)?.kind ?? null;
  // Checked before anything is reserved, so a member without a Claude login gets a clear error and no half-started session.
  let paneEnv: Record<string, string>;
  try { paneEnv = harnessLoginEnv(harnessKind, opts.caller); } catch (err) {
    if (err instanceof HarnessLoginError) throw new SessionError(err.message, err.status, err.code);
    throw err;
  }
  const clientId = opts.clientId || `start-${Date.now()}`;
  const senderNote = isFeatureEnabled("sessions.sender_names");
  // A managed worker (linked under another thread) gets the worker briefing; only a top orchestrator gets the orchestrator one.
  const wantedRole = orchestratorRole(opts.threadId, opts.workspace);
  // A pane on a remote herdr server can't reach the app's loopback address; brief it only when STRANGER_AGENTS_INTERNAL_URL names one it can.
  const orchRole = wantedRole && (!herdr.isRemoteServer(server) || !!process.env.STRANGER_AGENTS_INTERNAL_URL?.trim()) ? wantedRole : null;
  if (wantedRole && !orchRole) {
    console.warn(`[orchestrator] ${opts.threadId} runs on remote herdr server ${server}; skipping the briefing (set STRANGER_AGENTS_INTERNAL_URL to an address it can reach)`);
  }
  // Any other agent session chat gets the decisions-only briefing (fences only, so a remote pane needs no app URL).
  const role = orchRole ?? (!wantedRole && sessionDecisionsLaunch(opts.threadId, harnessKind) ? { kind: "decisions" as const } : null);
  const isWorker = role?.kind === "worker";
  const workerEnv = isWorker ? herdr.workerExtraEnv(opts.harness) : {};
  const apiBaseUrl = localApiBaseUrl();
  const orchestratorSystemPrompt = briefingFor(role, opts.threadId, apiBaseUrl);
  const rawPrompt = opts.attachmentIds?.length
    ? await deliverSessionAttachments(opts.threadId, opts.prompt ?? "", opts.attachmentIds, { server, workspace: opts.workspace ?? null })
    : opts.prompt;
  // Non-Claude harnesses lack --append-system-prompt, so carry the briefing on turn 1.
  const prepended = !!orchestratorSystemPrompt && !opts.resume && !!harnessKind && harnessKind !== "claude" && !!rawPrompt;
  const sender = senderName(opts.caller?.userId);
  const wrapFirst = (text: string) => {
    const tagged = tagSender(text, sender);
    return prepended ? prependOrchestratorContext(tagged, { threadId: opts.threadId, apiBaseUrl, briefing: orchestratorSystemPrompt!, worker: role?.kind === "worker", decisions: role?.kind === "decisions" }) : tagged;
  };
  // Checked (and a long one saved to a file) before anything is reserved, so a bad first message fails up front.
  // The tag and briefing count against the limit too, or a remote pane would take the start and then refuse turn 1.
  const firstMessage = rawPrompt ? await deliverableMessage(opts.threadId, rawPrompt, server, { extra: wrapperOverhead(rawPrompt, wrapFirst), workspace: opts.workspace ?? null, shell: isShellHarness(opts.harness) }) : rawPrompt;
  const firstPrompt = firstMessage ? wrapFirst(firstMessage) : firstMessage;
  // A decision-card chat only once the agent has the briefing: Claude Code gets it on every launch, the others on
  // turn 1 of a fresh start (a resumed one keeps it from its history, so an unbriefed older chat stays unbriefed).
  const decisionCards = role?.kind === "decisions"
    && (harnessKind === "claude" || prepended || (!!opts.resume && getSession(opts.threadId)?.decision_mode === SESSION_DECISION_MODE));
  const db = getDb();
  if (opts.resume && opts.resumeCwd) {
    // Gone (or on another machine): compare as stored.
    const was = dirOnServer(opts.resumeCwd, server) ?? opts.resumeCwd;
    if (was !== cwd) throw new SessionError("This session ran in a folder the workspace no longer points at, so it can't be resumed here", 409, "resume_cwd_changed");
  }
  // An effort the catalog entry contradicts fails here, before anything is reserved.
  if (!opts.resume && effort) {
    try { herdr.launchSpec(opts.harness, model, { skipPermissions: opts.skipPermissions ?? true, server, effort, isWorker }); } catch (err) {
      const e = err as { message?: string; status?: number; code?: string };
      throw new SessionError(e.message || "Can't start this session", e.status || 400, e.code || "invalid_effort");
    }
  }
  // A resume whose stored effort the catalog entry now fixes differently runs at the catalog's level (and records it).
  if (opts.resume && effort) {
    let fixed: string | null = null;
    try { fixed = herdr.launchSpec(opts.harness, model, { skipPermissions: opts.skipPermissions ?? true, server, isWorker }).effort; } catch { /* reported by the check below */ }
    if (fixed && fixed !== effort) effort = null;
  }
  // Bad resume arguments fail here, before the chat's saved session is touched.
  if (opts.resume) {
    // The saved session lives in its own server's harness logs; another server's harness can't reopen it.
    const was = getSession(opts.threadId);
    if (was && storedServer(was.herdr_server) !== server) throw new SessionError("This session ran on a different herdr server than the workspace now uses, so it can't be resumed here", 409, "resume_server_changed");
    try { herdr.launchSpec(opts.harness, model, { skipPermissions: opts.skipPermissions ?? true, resume: opts.resume, server, effort, isWorker }); } catch (err) {
      const e = err as { message?: string; status?: number; code?: string };
      throw new SessionError(e.message || "Can't resume this session", e.status || 400, e.code || "resume_unsupported");
    }
  }
  // A resume keeps the saved log, ids, and settings on the row, so a failed launch can put it back as it was.
  const prev = opts.resume ? getSession(opts.threadId) : null;
  if (opts.resume) {
    const holder = liveSessionHolder(opts.resume, opts.resumeFile?.path ?? prev?.transcript_path ?? null, opts.threadId);
    if (holder) throw openElsewhereError(holder, opts.threadId);
    // Started from a terminal or a phone: never run a second harness on the same session log.
    let running: Awaited<ReturnType<typeof herdr.findSessionPane>> = null;
    const kind = harnessKind;
    try { running = await herdr.findSessionPane(opts.resume, server, { kind }); } catch (err) {
      // Never launch unchecked: a host that can't be reached says so; anything else may be retried.
      const e = err as { status?: number; code?: string; message?: string };
      if (e?.code && UNREACHABLE.has(e.code)) throw new SessionError(e.message || "The herdr server can't be reached", e.status || 502, e.code);
      throw new SessionError("Couldn't check whether this session is already running. Try again.", 409, "session_check_failed");
    }
    if (running) {
      const bound = running.terminal_id ? openSessionForTerminal(String(running.terminal_id), server) : null;
      if (bound && bound.thread_id !== opts.threadId) throw openElsewhereError(bound.thread_id, opts.threadId);
      if (bound) return { ...bound, ready: !bound.pending_prompt, queued: !!bound.pending_prompt };
      if (!opts.adoptLivePane) throw new SessionError("This session is running in a terminal. Close it there, or adopt that pane, first.", 409, "session_live");
      const owner = getThread(opts.threadId)?.user_id;
      if (owner == null) throw new SessionError("Chat not found", 404, "not_found");
      const adopted = await adoptPane({
        userId: owner, paneId: running.pane_id, terminalId: running.terminal_id, workspace: opts.workspace ?? null,
        // The pane already runs some model: adopt records that one (a stored or default model is only what a launch would pick).
        model: null,
        server, threadId: opts.threadId, harness: opts.harness, sessionFile: opts.resumeFile ?? null, expectSession: opts.resume,
      });
      return { ...adopted, ready: true, queued: false };
    }
  }
  const ended = prev?.closed_at ?? new Date().toISOString().replace("T", " ").replace("Z", "");
  // A failed resume goes back to the ended session it was, still readable and resumable.
  const restore = () => db.prepare("UPDATE agent_sessions SET closed_at = ?, created_at = ?, pane_id = '' WHERE thread_id = ? AND client_id = ?")
    .run(ended, prev?.created_at ?? ended, opts.threadId, clientId);
  const reserved = prev
    ? db.prepare(
      `UPDATE agent_sessions SET pane_id = '', tab_id = NULL, herdr_workspace_id = NULL, terminal_id = NULL, client_id = ?,
         created_at = strftime('%Y-%m-%d %H:%M:%f', 'now'), closed_at = NULL, pending_prompt = NULL, last_status = NULL, status_since = NULL
       WHERE thread_id = ? AND herdr_server IS ? AND (closed_at IS NOT NULL
         OR (pane_id = '' AND created_at < strftime('%Y-%m-%d %H:%M:%f', 'now', '-5 minutes')))`,
    ).run(clientId, opts.threadId, server)
    // Reserve the chat before launching, so two starts can't both get a pane.
    : db.prepare(
    `INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, client_id, herdr_server) VALUES (?, '', ?, ?, ?, ?)
     ON CONFLICT(thread_id) DO UPDATE SET pane_id = '', tab_id = NULL, herdr_workspace_id = NULL, terminal_id = NULL,
       harness = excluded.harness, model = NULL, effort = NULL, cwd = excluded.cwd, workspace_id = NULL, agent_id = NULL, herdr_server = excluded.herdr_server,
       client_id = excluded.client_id, created_at = strftime('%Y-%m-%d %H:%M:%f', 'now'), closed_at = NULL,
       pending_prompt = NULL, transcript_source = NULL, transcript_path = NULL, last_status = NULL, status_since = NULL, native_session_id = NULL
     WHERE agent_sessions.closed_at IS NOT NULL
        OR (agent_sessions.pane_id = '' AND agent_sessions.created_at < strftime('%Y-%m-%d %H:%M:%f', 'now', '-5 minutes'))`,
  ).run(opts.threadId, opts.harness, cwd, clientId, server);
  if (reserved.changes === 0) {
    const existing = getSession(opts.threadId);
    // The same attempt retried after a dropped connection: hand back its session.
    if (existing && existing.client_id === clientId && existing.pane_id) return { ...existing, ready: !existing.pending_prompt, queued: !!existing.pending_prompt };
    throw new SessionError(existing?.pane_id ? "This chat already has a session" : "This chat's session is still starting", 409, "session_exists");
  }
  if (!prev && opts.resumeFile) {
    db.prepare("UPDATE agent_sessions SET transcript_source = ?, transcript_path = ? WHERE thread_id = ? AND client_id = ?")
      .run(opts.resumeFile.source, opts.resumeFile.path, opts.threadId, clientId);
  }
  const workspaceLabel = opts.workspace?.name ?? "agents";
  const workspaceIds = opts.workspace ? herdrWorkspacesFor(opts.workspace.id, server) : [];
  let created: Awaited<ReturnType<typeof herdr.createSession>>;
  // Git and the GitHub API reach github.com through the app's proxy; the owner lends their token from the chat.
  // Only on a server with its own unix user: a pane running as the app's user could read every saved token.
  const isolated = !!server && herdr.runAsServerKeys().includes(server);
  const gitEnv = opts.caller ? gitHubProxyEnv(opts.threadId, opts.caller.userId, { local: !herdr.isRemoteServer(server), isolated }) : {};
  // Personal connections (a WordPress site, say) and workspace-scoped proxies; only for panes a person started from the browser.
  const connectionEnv = opts.caller
    ? connectionProxyEnv(opts.threadId, opts.caller.userId, {
        local: !herdr.isRemoteServer(server),
        isolated,
        interactive: opts.caller.interactive === true,
        workspaceId: opts.workspace?.id ?? null,
        workspaceProxies: opts.workspace ? readSessionsConfig(opts.workspace).proxies ?? [] : [],
      })
    : {};
  const orchEnv: Record<string, string> = role?.kind === "orchestrator"
    ? { ORCHESTRATOR_THREAD_ID: opts.threadId, STRANGER_AGENTS_API_BASE: apiBaseUrl, ...askCheckEnv(server), ...compactHookEnv(server) }
    : role?.kind === "worker"
      ? { WORKER_THREAD_ID: opts.threadId, ORCHESTRATOR_PARENT_THREAD_ID: role.parentThreadId, STRANGER_AGENTS_API_BASE: apiBaseUrl }
      : decisionCards
        ? { STRANGER_AGENTS_DECISION_CARDS: "1", ...askCheckEnv(server) }
        : {};
  // Earlier automatic compaction (Workspace Settings → Run), for a top orchestrator only; unset changes nothing.
  const autoCompactTokens = role?.kind === "orchestrator" ? workspaceOrchestratorCompactAt(opts.workspace) : null;
  if (autoCompactTokens && harnessKind === "pi") console.warn(`[orchestrator] ${opts.threadId}: pi has no launch setting for its compaction threshold; using its own`);
  const compactEnv = autoCompactTokens ? herdr.autoCompactEnv(harnessKind, autoCompactTokens) : {};
  try {
    created = await herdr.createSession({
    harness: opts.harness,
    model,
    effort,
    cwd,
    label: opts.label || null,
    prompt: firstPrompt || null,
    workspaceLabel,
    workspaceIds,
    skipPermissions: opts.skipPermissions ?? true,
      client_id: `thread:${opts.threadId}:${clientId}`,
      resume: opts.resume ?? null,
      server,
      env: { ...paneEnv, ...gitEnv, ...connectionEnv, ...orchEnv, ...compactEnv, ...workerEnv },
      senderNote,
      appendSystemPrompt: orchestratorSystemPrompt,
      isWorker,
      ...(autoCompactTokens ? { autoCompactTokens } : {}),
    });
  } catch (err) {
    forgetPaneKeys(opts.threadId);
    if (prev) {
      restore();
    } else {
      db.prepare("DELETE FROM agent_sessions WHERE thread_id = ? AND client_id = ? AND pane_id = ''").run(opts.threadId, clientId);
    }
    // herdr's validation errors (bad model, missing folder) carry a status and code worth showing.
    const e = err as { message?: string; status?: number; code?: string };
    if (e?.status && e?.code) {
      console.warn(`[sessions] startSession failed (${opts.harness}, thread ${opts.threadId}): ${e.code} — ${e.message || "no message"}`);
      throw new SessionError(e.message || "Couldn't start the session", e.status, e.code);
    }
    throw err;
  }
  let saved = 0;
  try {
    saved = db.prepare(
      `UPDATE agent_sessions SET pane_id = ?, tab_id = ?, herdr_workspace_id = ?, terminal_id = ?, harness = ?, model = ?, effort = ?,
         cwd = ?, workspace_id = ?, agent_id = ?, skip_permissions = ?, decision_mode = ?, prompt_expected = ? WHERE thread_id = ? AND client_id = ?`,
    ).run(created.pane_id, created.tab_id ?? null, created.workspace_id ?? null, created.terminal_id ?? null, created.harness, created.model ?? null, created.effort ?? effort, created.cwd, opts.workspace?.id ?? null, opts.agentSlug ?? null, (opts.skipPermissions ?? true) ? 1 : 0, decisionCards ? SESSION_DECISION_MODE : null, firstPrompt?.trim() ? 1 : 0, opts.threadId, clientId).changes;
  } catch { saved = 0; }
  if (saved !== 1) {
    // The chat was deleted (or the row lost) while the pane launched: never leave a
    // bypass-permissions pane running that nothing tracks.
    try { await herdr.closePane(created.pane_id, server); } catch { /* best effort */ }
    forgetPaneKeys(opts.threadId);
    if (prev) { try { restore(); } catch { /* the row is gone */ } }
    throw new SessionError("This chat went away while its session was starting", 409, "session_lost");
  }
  // Not sent yet (startup dialog, or the send failed): hold it until the harness is idle.
  const queued = !!firstPrompt?.trim() && (!created.ready || !!created.prompt_error);
  if (queued) getDb().prepare("UPDATE agent_sessions SET pending_prompt = ? WHERE thread_id = ?").run(firstPrompt, opts.threadId);
  // A managed worker that never gets its first prompt sits idle and wakes no one: check it landed, resend once, then tell its orchestrator.
  // Dynamic: first-prompt.ts imports this module.
  if (isWorker && firstPrompt?.trim()) {
    const text = firstPrompt;
    void import("@/lib/sessions/first-prompt").then((m) => m.watchFirstPrompt(opts.threadId, text)).catch((err) => console.error("[sessions] first-prompt watch failed:", err));
  }
  publishInboxChange(opts.threadId);
  return { ...getSession(opts.threadId)!, ready: !!created.ready, queued };
}

/**
 * herdr workspaces on `server` holding this workspace's running sessions, newest first. Sessions
 * follow the id rather than the name, so renaming the workspace doesn't split them.
 */
export function herdrWorkspacesFor(workspaceId: string, server: string | null = null): string[] {
  const rows = getDb().prepare(
    `SELECT herdr_workspace_id AS id, MAX(created_at) AS last FROM agent_sessions
     WHERE workspace_id = ? AND herdr_server IS ? AND closed_at IS NULL AND pane_id != '' AND herdr_workspace_id IS NOT NULL
     GROUP BY herdr_workspace_id ORDER BY last DESC`,
  ).all(workspaceId, storedServer(server)) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

/** Servers with running sessions of this workspace, plus the one it runs on now. */
function serversForWorkspace(workspaceId: string, current: string | null): Array<string | null> {
  const rows = getDb().prepare(
    "SELECT DISTINCT herdr_server AS s FROM agent_sessions WHERE workspace_id = ? AND closed_at IS NULL AND pane_id != ''",
  ).all(workspaceId) as Array<{ s: string | null }>;
  const out = new Set<string | null>([storedServer(current), ...rows.map((r) => storedServer(r.s))]);
  return [...out];
}

/** Keep the herdr workspace label in step with a renamed workspace. Best effort; returns the ids renamed. */
export async function renameHerdrWorkspaces(workspaceId: string, oldName: string | null, newName: string): Promise<string[]> {
  const current = workspaceHerdrServer(getWorkspace(workspaceId));
  const done: string[] = [];
  for (const server of serversForWorkspace(workspaceId, current)) {
    if (server && !herdr.herdrServers().has(server)) continue;
    done.push(...await renameOnServer(workspaceId, oldName, newName, server));
  }
  return done;
}

async function renameOnServer(workspaceId: string, oldName: string | null, newName: string, server: string | null): Promise<string[]> {
  const ids = new Set(herdrWorkspacesFor(workspaceId, server));
  // Names aren't unique, so the old label only identifies a herdr workspace when nothing else does, exactly one has it,
  // and no other workspace's sessions or adopted-in-place panes run there.
  if (ids.size === 0 && oldName && oldName !== newName) {
    try {
      const snap = await herdr.snapshot(server) as { workspaces?: Array<{ workspace_id: string; label?: string }>; panes?: Array<{ workspace_id?: string; terminal_id?: string }> };
      const named = (snap.workspaces ?? []).filter((w) => w.label === oldName);
      if (named.length === 1) {
        const id = named[0].workspace_id;
        const open = listOpenSessions().filter((s) => storedServer(s.herdr_server) === server);
        const others = open.some((s) => s.workspace_id !== workspaceId && s.herdr_workspace_id === id);
        const terminals = new Set(open.filter((s) => !s.herdr_workspace_id).map((s) => s.terminal_id));
        const inPlace = (snap.panes ?? []).some((p) => p.workspace_id === id && p.terminal_id && terminals.has(p.terminal_id));
        if (!others && !inPlace) ids.add(id);
      }
    } catch { return []; }
  }
  const done: string[] = [];
  for (const id of ids) {
    try { await herdr.renameWorkspace(id, newName, server); done.push(id); } catch { /* closed meanwhile */ }
  }
  return done;
}

function isInside(child: string, root: string): boolean {
  return child === root || child.startsWith(root.endsWith("/") ? root : `${root}/`);
}

/**
 * A workspace's folder for sessions on `server` (see dirOnServer). A workspace created
 * with its folder on another machine (meta.remote) refuses any server that isn't remote.
 */
export function workspaceRoot(ws: Pick<DbWorkspace, "name" | "root_path" | "meta">, server: string | null): string | null {
  const remote = workspaceRemoteMarker(ws);
  if (remote && !herdr.isRemoteServer(server)) {
    throw new SessionError(`${ws.name}'s folder is on another machine (${remote}); point its sessions at a remote herdr server`, 409, "remote_folder");
  }
  return dirOnServer(ws.root_path, server);
}

// workspaceRoot for matching: a workspace that can't run on `server` matches nothing.
function workspaceRootOrNull(ws: DbWorkspace, server: string | null): string | null {
  try { return workspaceRoot(ws, server); } catch { return null; }
}

/**
 * A folder as the server sees it: its real path on this machine, or for a remote
 * herdr server (another machine) the absolute path as given, since only that
 * machine can resolve it. null when missing or not absolute.
 */
export function dirOnServer(p: string | null | undefined, server: string | null = null): string | null {
  if (!p) return null;
  if (herdr.isRemoteServer(server)) return isAbsolute(p) ? resolvePath(p) : null;
  try { return realpathSync(p); } catch { return null; }
}

/** The ready workspace on `server` that runs `harness` in `cwd`: the caller's, most recently used first. */
export function workspaceForPane(cwd: string, harness: string, userId: number, catalog: CatalogHarness[], server: string | null = null): DbWorkspace | null {
  const dir = dirOnServer(cwd, storedServer(server));
  if (!dir) return null;
  const fits = listWorkspaces()
    .filter((w) => w.status === "ready" && workspaceCanRunHarness(w) && workspaceHerdrServer(w) === storedServer(server) && workspaceRootOrNull(w, storedServer(server)) === dir && !!offeredHarness(w, harness, catalog));
  fits.sort((a, b) => Number(b.created_by === userId) - Number(a.created_by === userId) || String(b.last_used_at ?? "").localeCompare(String(a.last_used_at ?? "")));
  return fits[0] ?? null;
}

function offeredHarness(ws: DbWorkspace, harness: string, catalog: CatalogHarness[]) {
  return workspaceHarnesses(ws, catalog).find((h) => h.id !== CHAT_HARNESS && (h.id === harness || h.kind === harness)) ?? null;
}

/** The harness's own terminal title ("Gemini Decision on Decision Bench"), unless it's just the harness name. */
export function paneTitle(pane: { [key: string]: unknown }): string | null {
  const t = typeof pane.title === "string" ? pane.title.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim() : "";
  if (!t || /^(claude( code)?|codex|pi|agy|antigravity|session|shell)$/i.test(t) || /^π(\s|$)/.test(t) || /@[\w.-]+:/.test(t)) return null;
  return t;
}

// One adopt at a time per terminal: each waits for the one before it, then re-reads the pane.
const adopting = new Map<string, Promise<unknown>>();

/**
 * Bind a harness already running in a herdr pane (started from the phone or a
 * terminal) to a new chat, so it shows in the inbox like a session started here.
 * With `move`, the pane also moves into the workspace's herdr workspace (its pane
 * id changes; the returned row has the new one). Adopting a pane that already has
 * an open session returns that session. Any admin can adopt any pane on this
 * herdr server, the same trust admins already share through Shell sessions.
 */
export async function adoptPane(opts: {
  userId: number;
  /** The pane, or its terminal (stable across moves, so a retry after a lost response still finds it). */
  paneId?: string | null;
  terminalId?: string | null;
  workspace?: DbWorkspace | null;
  model?: string | null;
  title?: string | null;
  move?: boolean;
  /** The herdr server the pane runs on; defaults to the workspace's, else the default server. */
  server?: string | null;
  /** Bind the pane to this chat (one with no open session) instead of a new one; a resume that found its session already running. */
  threadId?: string | null;
  /** The catalog harness to record when it is of the pane's kind (the chat's own harness on a resume). */
  harness?: string | null;
  /** The saved log the pane runs, recorded when the chat has none. */
  sessionFile?: { source: string; path: string } | null;
  /** The harness session the pane was found running; a pane that has since moved on is refused. */
  expectSession?: string | null;
}): Promise<AgentSession & { adopted: boolean }> {
  const server = storedServer(opts.server ?? (opts.workspace ? serverForWorkspace(opts.workspace) : null));
  if (server && !herdr.herdrServers().has(server)) throw new SessionError(`Unknown herdr server: ${server.slice(0, 40)}`, 400, "unknown_server");
  let terminal = opts.terminalId || null;
  if (!terminal) {
    if (!opts.paneId) throw new SessionError("paneId or terminalId is required", 400, "invalid_pane");
    const { panes } = await viaHerdr(() => herdr.listPanes({ enrich: false, paneIds: [opts.paneId!], server }));
    terminal = (panes.find((p) => p.pane_id === opts.paneId)?.terminal_id as string | undefined) ?? null;
  }
  if (!terminal) throw new SessionError("That pane is gone", 404, "pane_gone");
  const key = `${server ?? ""}|${terminal}`;
  const prev = adopting.get(key) ?? Promise.resolve();
  const job = prev.catch(() => {}).then(() => adoptPaneOnce({ ...opts, server }, String(terminal)));
  adopting.set(key, job);
  try { return await job; } finally { if (adopting.get(key) === job) adopting.delete(key); }
}

function openSessionForTerminal(terminal: string, server: string | null): AgentSession | null {
  return (getDb().prepare("SELECT * FROM agent_sessions WHERE terminal_id = ? AND herdr_server IS ? AND closed_at IS NULL ORDER BY created_at DESC LIMIT 1").get(terminal, server) as AgentSession | undefined) ?? null;
}

/** The live pane for a terminal, wherever an earlier move put it. */
async function paneForTerminal(terminal: string, server: string | null): Promise<herdr.HerdrPane> {
  const all = await viaHerdr(() => herdr.listPanes({ enrich: false, server, fresh: true }));
  const id = all.panes.find((p) => String(p.terminal_id) === terminal)?.pane_id;
  if (!id) throw new SessionError("That pane is gone", 404, "pane_gone");
  const { panes } = await viaHerdr(() => herdr.listPanes({ enrich: true, paneIds: [id], server, fresh: true }));
  const pane = panes.find((p) => p.pane_id === id);
  if (!pane) throw new SessionError("That pane is gone", 404, "pane_gone");
  return pane;
}

async function adoptPaneOnce(opts: Parameters<typeof adoptPane>[0], terminal: string): Promise<AgentSession & { adopted: boolean }> {
  const owned = (s: AgentSession, asked?: DbWorkspace | null) => {
    if (getThread(s.thread_id)?.user_id !== opts.userId) throw new SessionError("That pane belongs to someone else's chat", 409, "session_exists");
    if (asked && s.workspace_id !== asked.id) throw new SessionError("That pane is already a session in another workspace", 409, "adopted_elsewhere");
    return { ...s, adopted: false };
  };
  const server = storedServer(opts.server);
  const existing = openSessionForTerminal(terminal, server);
  if (existing && opts.threadId && existing.thread_id !== opts.threadId) throw openElsewhereError(existing.thread_id, opts.threadId);
  if (existing) return owned(existing, opts.workspace);
  const pane = await paneForTerminal(terminal, server);
  const live = typeof pane.agent_session_id === "string" ? pane.agent_session_id : null;
  if (opts.expectSession && live && live !== opts.expectSession && !opts.expectSession.endsWith(`${live}.jsonl`)) {
    throw new SessionError("That pane moved on to another session while it was being checked. Try again.", 409, "session_check_failed");
  }
  const harness = typeof pane.agent === "string" ? pane.agent : "";
  if (!harness) throw new SessionError("That pane isn't running a harness", 400, "not_a_harness");
  const cwd = dirOnServer(String(pane.cwd || ""), server);
  if (!cwd) throw new SessionError("That pane's folder is missing", 409, "invalid_cwd");
  const catalog = herdr.harnessCatalog() as CatalogHarness[];
  const ws = opts.workspace ?? workspaceForPane(cwd, harness, opts.userId, catalog, server);
  if (!ws) throw new SessionError("No workspace runs this harness in that folder", 404, "no_workspace");
  if (ws.status !== "ready" || !workspaceCanRunHarness(ws)) throw new SessionError(`${ws.name} can't run sessions`, 409, "no_workspace");
  if (workspaceHerdrServer(ws) !== server) throw new SessionError(`${ws.name} runs its sessions on a different herdr server than that pane`, 400, "server_mismatch");
  const root = workspaceRoot(ws, server);
  if (!root || !isInside(cwd, root)) throw new SessionError(`That pane runs outside ${ws.name}'s folder`, 400, "cwd_outside_workspace");
  const asked = opts.harness ? workspaceHarnesses(ws, catalog).find((h) => h.id === opts.harness && (h.kind === harness || h.id === harness)) : null;
  const offered = asked ?? offeredHarness(ws, harness, catalog);
  if (!offered) throw new SessionError(`${ws.name} doesn't run ${harness} (available: ${harnessIdsOf(ws, catalog)})`, 400, "harness_not_allowed");
  if (!ws.agent_id) throw new SessionError(`Bind ${ws.name} to an agent before adopting sessions into it`, 400, "workspace_unbound");
  // The stored model is what a resume relaunches with, so it must be one the workspace allows.
  const allowed = (m: string) => !offered.models.length || offered.models.some((x) => x.id === m);
  let model: string | null;
  if (opts.model) {
    if (!allowed(opts.model)) throw new SessionError(`${ws.name} doesn't allow ${opts.model.slice(0, 40)} for ${offered.label}`, 400, "model_not_allowed");
    model = opts.model;
  } else {
    const seen = typeof pane.model === "string" ? pane.model : null;
    model = seen && allowed(seen) ? seen : offered.defaultModel ?? null;
  }

  let paneId = pane.pane_id;
  let tabId = (pane.tab_id as string | undefined) ?? null;
  // Only a pane in the workspace's own herdr workspace records it; one left where it
  // was (the phone's or a terminal's) must not become where later sessions open.
  let herdrWs: string | null = null;
  if (opts.move !== false) {
    const known = herdrWorkspacesFor(ws.id, server);
    const target = await viaHerdr(() => herdr.ensureWorkspace({ label: ws.name, preferIds: known, cwd, server }));
    const placeholder = target.created?.root_pane?.pane_id ?? null;
    try {
      // A name match on the pane's own workspace (a phone's or a terminal's that happens to share the name) isn't the workspace's.
      const ownSource = target.workspace_id === pane.workspace_id && !known.includes(target.workspace_id) && !placeholder;
      if (!ownSource) {
        // Also gives a pane sharing a tab its own tab when it's already in the right workspace.
        const moved = await viaHerdr(() => herdr.moveToWorkspace(paneId, target.workspace_id, null, server));
        paneId = moved.pane_id;
        tabId = moved.tab_id;
        herdrWs = target.workspace_id;
      }
    } finally {
      // A new herdr workspace came with an empty shell pane: replaced by the moved session, or unused after a failed move.
      if (placeholder) { try { await herdr.closePane(placeholder, server); } catch { /* leave it */ } }
    }
  }

  const db = getDb();
  let row: { row: AgentSession; adopted: boolean };
  try {
    row = db.transaction(() => {
      const again = openSessionForTerminal(terminal, server);
      if (again && opts.threadId && again.thread_id !== opts.threadId) throw openElsewhereError(again.thread_id, opts.threadId);
      if (again) return { row: again, adopted: false };
      if (opts.threadId) {
        if (getThread(opts.threadId)?.user_id !== opts.userId) throw new SessionError("Chat not found", 404, "not_found");
        // The chat's ended (or abandoned) row takes the pane; its saved log stays.
        const changed = db.prepare(
          `INSERT INTO agent_sessions (thread_id, pane_id, tab_id, herdr_workspace_id, terminal_id, harness, model, cwd, workspace_id, agent_id,
             client_id, last_status, native_session_id, herdr_server, transcript_source, transcript_path)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(thread_id) DO UPDATE SET pane_id = excluded.pane_id, tab_id = excluded.tab_id, herdr_workspace_id = excluded.herdr_workspace_id,
             terminal_id = excluded.terminal_id, harness = excluded.harness, model = excluded.model, effort = NULL, cwd = excluded.cwd, workspace_id = excluded.workspace_id,
             agent_id = excluded.agent_id, client_id = excluded.client_id, last_status = excluded.last_status, herdr_server = excluded.herdr_server,
             native_session_id = COALESCE(excluded.native_session_id, agent_sessions.native_session_id),
             transcript_source = COALESCE(agent_sessions.transcript_source, excluded.transcript_source),
             transcript_path = COALESCE(agent_sessions.transcript_path, excluded.transcript_path),
             skip_permissions = NULL, decision_mode = NULL, pending_prompt = NULL, status_since = NULL, prompt_expected = 0, created_at = strftime('%Y-%m-%d %H:%M:%f', 'now'), closed_at = NULL
           WHERE agent_sessions.closed_at IS NOT NULL
              OR (agent_sessions.pane_id = '' AND agent_sessions.created_at < strftime('%Y-%m-%d %H:%M:%f', 'now', '-5 minutes'))`,
        ).run(opts.threadId, paneId, tabId, herdrWs, terminal, offered.id, model, cwd, ws.id, ws.agent_id,
          `adopt:${terminal}`, typeof pane.agent_status === "string" ? pane.agent_status : null, (pane.agent_session_id as string | null) ?? null, server,
          opts.sessionFile?.source ?? null, opts.sessionFile?.path ?? null).changes;
        if (!changed) throw new SessionError("This chat already has a session", 409, "session_exists");
        // An adopted pane has no proxy env; a key left from this chat's earlier pane must not look usable.
        forgetPaneKeys(opts.threadId);
        return { row: getSession(opts.threadId)!, adopted: true };
      }
      const thread = createThread({ userId: opts.userId, title: (opts.title || paneTitle(pane) || "New chat").slice(0, 200), agentId: ws.agent_id, workspaceId: ws.id });
      // skip_permissions stays unknown (NULL): a resume then starts with prompts on.
      db.prepare(
        `INSERT INTO agent_sessions (thread_id, pane_id, tab_id, herdr_workspace_id, terminal_id, harness, model, cwd, workspace_id, agent_id,
           client_id, last_status, native_session_id, herdr_server)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(thread.id, paneId, tabId, herdrWs, terminal, offered.id, model, cwd, ws.id, ws.agent_id,
        `adopt:${terminal}`, typeof pane.agent_status === "string" ? pane.agent_status : null, (pane.agent_session_id as string | null) ?? null, server);
      return { row: getSession(thread.id)!, adopted: true };
    })();
  } catch (err) {
    if (!(err instanceof SessionError)) console.error("[sessions] adopt save failed:", err);
    // The pane may have moved already: name its new id so a retry can find it.
    const e = err instanceof SessionError ? err : new SessionError("Couldn't save the adopted session", 500, "adopt_failed");
    if (paneId !== pane.pane_id) Object.assign(e, { paneId });
    throw e;
  }
  if (!row.adopted) return owned(row.row, opts.workspace);
  await rememberSessionFile(row.row);
  const saved = getSession(row.row.thread_id)!;
  if (!opts.threadId && !opts.title && !paneTitle(pane) && saved.transcript_path) {
    try { await retitleFromSessionFile(saved.thread_id, { source: saved.transcript_source, path: saved.transcript_path }, { server }); } catch { /* keep "New chat" */ }
  }
  publishInboxChange(saved.thread_id);
  return { ...getSession(saved.thread_id)!, adopted: true };
}

/** The chat (any user's) whose open session runs this saved harness session, if any. */
export function liveSessionHolder(resumeId: string, path: string | null, exceptThreadId: string | null = null): string | null {
  const uuid = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(path ?? "")?.[1] ?? resumeId;
  const row = getDb().prepare(
    `SELECT thread_id FROM agent_sessions WHERE closed_at IS NULL AND thread_id != ?
       AND (native_session_id IN (?, ?) OR transcript_path = ?) LIMIT 1`,
  ).get(exceptThreadId ?? "", resumeId, uuid, path) as { thread_id: string } | undefined;
  return row?.thread_id ?? null;
}

function openSession(threadId: string): AgentSession {
  const s = getSession(threadId);
  if (!s || s.closed_at) throw new SessionError("This chat has no running session", 404, "no_session");
  if (!s.pane_id) throw new SessionError("This chat's session is still starting", 409, "session_starting");
  return s;
}

/**
 * The session's live pane, checked to be the same terminal it started in.
 * A missing or reused pane ends the session rather than sending input to it.
 */
async function boundPane(s: AgentSession): Promise<herdr.HerdrPane> {
  // Fresh: one miss here ends the session.
  const { panes } = await viaHerdr(() => herdr.listPanes({ enrich: false, paneIds: [s.pane_id], server: s.herdr_server, fresh: true }));
  const pane = panes.find((p) => p.pane_id === s.pane_id);
  if (!paneMatches(s, pane)) {
    markSessionGone(s.thread_id);
    throw new SessionError("The session's terminal is gone", 410, "pane_gone");
  }
  return pane!;
}

/** Map herdr errors to session errors with an HTTP status. */
async function viaHerdr<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const e = err as { message?: string; status?: number; code?: string };
    if (e?.code === "pane_not_found") throw new SessionError("The session's terminal is gone", 410, "pane_gone");
    throw new SessionError(e?.message || "herdr failed", e?.status || 502, e?.code || "herdr_failed");
  }
}

/** The name for a "[From <name>]" message tag (app name, else email local part), or null when `sessions.sender_names` is off. */
export function senderName(userId: number | null | undefined): string | null {
  if (userId == null || !isFeatureEnabled("sessions.sender_names")) return null;
  const u = getDb().prepare("SELECT name, email FROM users WHERE id = ?").get(userId) as { name: string | null; email: string | null } | undefined;
  return cleanSenderName(u?.name) ?? cleanSenderName(u?.email?.split("@")[0]);
}

/**
 * Write a message too long to paste into the chat's uploads (like an attachment, so it goes when the chat does)
 * and return the short prompt that points the harness at it.
 */
/** A workspace whose sessions run as their own unix user: long messages are written as that user. */
type MessageOwner = { runAs: RunAs; root: string };

function messageOwner(ws: DbWorkspace | null | undefined): MessageOwner | null {
  const runAs = workspaceRunAs(ws);
  return runAs && ws?.root_path ? { runAs, root: ws.root_path } : null;
}

async function longMessageFile(threadId: string, text: string, what: "message" | "answer", owner: MessageOwner | null = null): Promise<string> {
  const pointer = (path: string) => `[My ${what} is ${formatCount(text.length)} characters, too long to paste into the terminal, so it is saved in a file. Read the whole file and treat its contents as my ${what}: ${path}]`;
  if (owner) {
    // The harness runs as another unix user that can't open the app's uploads (/home/<service user> is 750):
    // write it inside the workspace, as that user, through the same helper the Files view uses.
    const rel = `long-messages/long-${what}-${randomBytes(8).toString("hex")}.md`;
    await runFileHelper(owner.runAs, ["write", owner.root, rel], { input: Buffer.from(text, "utf8"), maxBytes: 4096 });
    return pointer(join(owner.root, rel));
  }
  // The chat id names the folder: it must be a plain id that stays inside the uploads dir.
  const dir = threadDirIn(UPLOADS_DIR, threadId);
  if (!dir) throw new SessionError("Invalid thread id", 400, "invalid_thread");
  const id = randomBytes(8).toString("hex");
  const filename = `long-${what}-${id}.md`;
  await mkdir(dir, { recursive: true });
  const storagePath = join(dir, filename);
  await writeFile(storagePath, text, "utf8");
  insertAttachment({ id, threadId, filename, originalName: `Long ${what}.md`, mimeType: "text/markdown", size: Buffer.byteLength(text, "utf8"), storagePath });
  return pointer(storagePath);
}

/**
 * The text to type for a session message: the message itself when it fits in one terminal paste, else
 * (on this machine) a pointer to a file holding it. Throws 413 with the size and the limit when it can't go.
 * `inlineBytes` is how much goes in as typed text before the file is used.
 */
/** What `wrap` adds around `text` (sender tag, turn-1 briefing), in characters and UTF-8 bytes. */
export function wrapperOverhead(text: string, wrap: (t: string) => string): { chars: number; bytes: number } {
  const wrapped = wrap(text);
  return { chars: Math.max(0, wrapped.length - text.length), bytes: Math.max(0, Buffer.byteLength(wrapped, "utf8") - Buffer.byteLength(text, "utf8")) };
}

/** A plain shell session (catalog kind null): what it's typed, it runs, so it never gets a file pointer. */
export function isShellHarness(harness: string | null | undefined): boolean {
  const h = (herdr.harnessCatalog() as CatalogHarness[]).find((c) => c.id === harness);
  return h ? h.kind == null : harness === "shell";
}

/** "Message is 150,000 bytes; a shell session takes up to 100,000 at once. …" */
export function shellTooLongText(bytes: number, max = INLINE_PROMPT_BYTES): string {
  return `Message is ${formatCount(bytes)} bytes; a shell session takes up to ${formatCount(max)} at once (a longer message would go as a file, and a shell would run the pointer as a command). Shorten it or split it into two messages.`;
}

/**
 * Throws 413 (size and limit) when `text` can't go to a session on `server` at all; writes nothing.
 * `shell`: the session is a plain shell, so it takes one paste of up to `inlineBytes`, never a file.
 */
export function checkMessageLength(text: string, server: string | null, { what = "message" as "message" | "answer", extra = { chars: 0, bytes: 0 }, shell = false, inlineBytes = INLINE_PROMPT_BYTES } = {}): void {
  const label = what === "answer" ? "Answer" : "Message";
  if (text.length > MAX_SESSION_MESSAGE_CHARS) throw new SessionError(tooLongText(text.length, MAX_SESSION_MESSAGE_CHARS, label), 413, "text_too_long");
  const bytes = Buffer.byteLength(text, "utf8") + extra.bytes;
  if (shell && bytes > inlineBytes) throw new SessionError(shellTooLongText(bytes, inlineBytes), 413, "text_too_long");
  if (herdr.isRemoteServer(server)) {
    // A remote host has no file upload, and its agent refuses arguments over REMOTE_PROMPT_CHARS.
    // `extra` (sender tag, turn-1 briefing) is typed with it, so it comes off the room left.
    const max = Math.max(0, REMOTE_PROMPT_CHARS - 200 - extra.chars);
    const note = extra.chars > 200 ? ` (after ${formatCount(extra.chars)} characters of session briefing)` : "";
    if (text.length > max) throw new SessionError(`${label} is ${formatCount(text.length)} characters; sessions on a remote herdr host take up to ${formatCount(max)}${note}. Shorten it or split it into two messages.`, 413, "text_too_long");
  }
}

export async function deliverableMessage(threadId: string, text: string, server: string | null, { inlineBytes = INLINE_PROMPT_BYTES, what = "message" as "message" | "answer", extra = { chars: 0, bytes: 0 }, workspace = null as DbWorkspace | null, shell = false } = {}): Promise<string> {
  checkMessageLength(text, server, { what, extra, shell, inlineBytes });
  if (herdr.isRemoteServer(server)) return text;
  if (Buffer.byteLength(text, "utf8") + extra.bytes <= inlineBytes) return text;
  const owner = messageOwner(workspace);
  // A server whose harnesses run as another user can't read the app's uploads: never fall back to them.
  if (!owner && server && herdr.runAsServerKeys().includes(server)) {
    throw new SessionError(`This message is too long to paste (${formatCount(text.length)} characters), and this session's workspace has no folder to save it in. Send it in pieces under ${formatCount(inlineBytes)} bytes, or reopen the session from its workspace.`, 409, "no_workspace_folder");
  }
  return longMessageFile(threadId, text, what, owner);
}

/**
 * Type a prompt into the session. `fromUserId` is who sent it: the text gets their sender tag.
 * `agentOnly` refuses (409 no_agent) instead of running the text in a pane whose agent has exited.
 */
export async function promptSession(threadId: string, text: string, clientId?: string | null, fromUserId?: number | null, attachmentIds: string[] = [], { agentOnly = false }: { agentOnly?: boolean } = {}) {
  const s = openSession(threadId);
  await boundPane(s);
  if (!text.trim() && !attachmentIds.length) throw new SessionError("Empty prompt", 400, "empty_prompt");
  const sender = senderName(fromUserId);
  const tag = (t: string) => tagSender(t, sender);
  const workspace = s.workspace_id ? getWorkspace(s.workspace_id) : null;
  // A retry of a send that already went needs no new long-message file or re-copied attachments.
  if (clientId && herdr.promptAlreadySent(s.pane_id, clientId, s.herdr_server)) return { ok: true, duplicate: true };
  const server = storedServer(s.herdr_server);
  const fullText = attachmentIds.length
    ? await deliverSessionAttachments(threadId, text, attachmentIds, { server, workspace })
    : text;
  const typed = await deliverableMessage(threadId, fullText, server, { extra: wrapperOverhead(fullText, tag), workspace, shell: isShellHarness(s.harness) });
  // A pointer must reach an agent: herdr refuses it if the pane has dropped to a bare shell.
  const out = await viaHerdr(() => herdr.promptPane(s.pane_id, tag(typed), clientId ?? null, s.herdr_server, { pointer: typed !== fullText, agentOnly }));
  publishInboxChange(threadId);
  return out;
}

/** Refused (409) sends of a queued first prompt in a row before it waits for the pane to leave idle/done. */
export const PENDING_PROMPT_MAX_REFUSALS = 15;
const pendingRefusals = new Map<string, number>(); // thread id → 409s in a row

/** The pane went working or blocked: a held first prompt may be retried again once it settles. */
export function resetPendingPromptRefusals(threadId: string): void {
  pendingRefusals.delete(threadId);
}

/** Atomically take and clear a session's queued first prompt so at most one caller pastes it. */
export function claimPendingPrompt(threadId: string): string | null {
  const db = getDb();
  return db.transaction(() => {
    const row = db.prepare("SELECT pending_prompt, closed_at FROM agent_sessions WHERE thread_id = ?").get(threadId) as { pending_prompt: string | null; closed_at: string | null } | undefined;
    if (!row?.pending_prompt || row.closed_at) return null;
    const res = db.prepare("UPDATE agent_sessions SET pending_prompt = NULL WHERE thread_id = ? AND pending_prompt IS NOT NULL").run(threadId);
    return res.changes === 1 ? row.pending_prompt : null;
  })();
}

/** Send a queued first prompt now that the harness is ready. Returns true when sent. */
export async function flushPendingPrompt(threadId: string): Promise<boolean> {
  const s = getSession(threadId);
  if (!s?.pending_prompt || s.closed_at) return false;
  // Kept queued but not retried: something on screen keeps refusing it until the pane's status moves.
  if ((pendingRefusals.get(threadId) ?? 0) >= PENDING_PROMPT_MAX_REFUSALS) return false;
  const prompt = claimPendingPrompt(threadId);
  if (!prompt) return false;
  try {
    await herdr.promptPane(s.pane_id, prompt, `pending:${threadId}`, s.herdr_server);
    pendingRefusals.delete(threadId);
    return true;
  } catch (err) {
    // Retry on the next ready state unless herdr says the prompt itself is bad.
    const status = (err as { status?: number }).status ?? 500;
    if (status === 409) pendingRefusals.set(threadId, (pendingRefusals.get(threadId) ?? 0) + 1);
    if (status < 400 || status >= 500 || status === 409) {
      getDb().prepare("UPDATE agent_sessions SET pending_prompt = ? WHERE thread_id = ? AND pending_prompt IS NULL").run(prompt, threadId);
    }
    return false;
  }
}

export async function sendSessionKeys(threadId: string, keys: string[]) {
  const s = openSession(threadId);
  await boundPane(s);
  return viaHerdr(() => herdr.sendKeys(s.pane_id, keys, s.herdr_server));
}

/** Typed terminal input: key names and text runs, in order. */
export async function sendSessionInput(threadId: string, items: herdr.InputItem[]) {
  const s = openSession(threadId);
  await boundPane(s);
  return viaHerdr(() => herdr.sendInput(s.pane_id, items, s.herdr_server));
}

export type SessionDialogActionRequest =
  | { action: "pick"; index: number; label?: string | null; question?: string | null; step?: number | null }
  | { action: "custom"; text: string; question?: string | null; step?: number | null }
  | { action: "step"; index: number; question?: string | null; step?: number | null }
  | { action: "advance" | "back" | "submit_review" | "cancel"; question?: string | null; step?: number | null }
  | { action: "chat"; text?: string | null; question?: string | null; step?: number | null };

export type SessionDialogActionResult = {
  via: string;
  pane?: {
    status: string;
    dialog_text: string | null;
    dialog_active_tab: number | null;
    dialog_questions: StructuredQuestion[] | null;
  } | null;
};

function parseScreenChoice(screen: Record<string, unknown>) {
  if (screen.status !== "blocked") return null;
  return parseDialogOptions(
    typeof screen.dialog_text === "string" ? screen.dialog_text : null,
    {
      harness: typeof screen.harness === "string" ? screen.harness : null,
      activeTab: typeof screen.dialog_active_tab === "number" ? screen.dialog_active_tab : null,
      pendingQuestions: Array.isArray(screen.dialog_questions) ? (screen.dialog_questions as StructuredQuestion[]) : null,
    },
  );
}

function dialogPaneSummary(screen: Record<string, unknown> | null): SessionDialogActionResult["pane"] {
  if (!screen) return null;
  return {
    status: String(screen.status ?? "unknown"),
    dialog_text: typeof screen.dialog_text === "string" ? screen.dialog_text : null,
    dialog_active_tab: typeof screen.dialog_active_tab === "number" ? screen.dialog_active_tab : null,
    dialog_questions: Array.isArray(screen.dialog_questions) ? (screen.dialog_questions as StructuredQuestion[]) : null,
  };
}

export type DialogActionDeps = {
  openSession?: (threadId: string) => AgentSession;
  boundPane?: (s: AgentSession) => Promise<herdr.HerdrPane>;
  actOnDialog?: typeof herdr.actOnDialog;
  readPane?: typeof herdr.readPane;
  promptSession?: typeof promptSession;
  publishInboxChange?: typeof publishInboxChange;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Execute a semantic dialog action (pick option, submit custom answer, jump tab,
 * advance/back, review submit/cancel, or chat about this) atomically under the
 * pane lock against the live screen state.
 */
/** The client's question still names the one on screen: equal, or one contains the other (wrapped or enriched text). */
function sameDialogQuestion(onScreen: string, expected: string): boolean {
  const a = normDialogQuestion(onScreen);
  const b = normDialogQuestion(expected);
  if (a === b) return true;
  return !!a && !!b && (a.includes(b) || b.includes(a));
}

/** Typed into a dialog's text field as-is up to this size; longer answers go as a file. */
const DIALOG_INLINE_BYTES = 8000;

export async function performSessionDialogAction(
  threadId: string,
  req: SessionDialogActionRequest,
  fromUserId: number | null = null,
  deps: DialogActionDeps = {},
): Promise<SessionDialogActionResult> {
  const s = (deps.openSession ?? openSession)(threadId);
  await (deps.boundPane ?? boundPane)(s);
  const runAct = deps.actOnDialog ?? herdr.actOnDialog;
  const runRead = deps.readPane ?? herdr.readPane;
  const runPrompt = deps.promptSession ?? promptSession;
  const notify = deps.publishInboxChange ?? publishInboxChange;
  const pause = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const gone = () => new SessionError("That question closed or changed. Check the screen and try again.", 409, "dialog_changed");

  const expectedQuestion = req.question ?? null;
  const expectedStep = typeof req.step === "number" ? req.step : null;
  const server = storedServer(s.herdr_server);

  // The dialog the client acted on is still the one on screen (question, tab, and the tapped row's label).
  const stale = (choice: ReturnType<typeof parseScreenChoice>): boolean => {
    if (!choice) return true;
    if (expectedQuestion != null && !sameDialogQuestion(choice.question, expectedQuestion)) return true;
    if (expectedStep != null && choice.activeStep != null && choice.activeStep !== expectedStep) return true;
    if (req.action === "pick" && req.label != null && !sameOptionLabel(choice.options[req.index] ?? "", req.label)) return true;
    return false;
  };

  let chatText: string | null = null;
  // What a text field gets typed: the answer, or a pointer to its file; null when no field was there to point at.
  let typed: string | null = null;
  if (req.action === "custom") {
    const line = req.text.replace(/\s*\n\s*/g, " ").trim();
    if (!line) throw new SessionError("Empty answer", 400, "empty_prompt");
    const deliver = () => deliverableMessage(threadId, line, server, { inlineBytes: DIALOG_INLINE_BYTES, what: "answer", workspace: s.workspace_id ? getWorkspace(s.workspace_id) : null });
    if (Buffer.byteLength(line, "utf8") > DIALOG_INLINE_BYTES && !herdr.isRemoteServer(server)) {
      // A long answer's file is written outside the pane lock, and only once a read shows a text field to point it at.
      const pre = parseScreenChoice(await viaHerdr(() => runRead(s.pane_id, 120, false, s.herdr_server, { includeQuestions: true })));
      if (stale(pre)) throw gone();
      if (pre!.freeText != null) typed = await deliver();
    } else {
      typed = await deliver();
    }
  } else if (req.action === "chat" && typeof req.text === "string" && req.text.trim()) {
    chatText = req.text.replace(/\s*\n\s*/g, " ").trim();
  }

  let planError: SessionError | null = null;
  const result = await viaHerdr(() =>
    runAct<{ via: string; followUpChat?: string | null }>(
      s.pane_id,
      (screen) => {
        const choice = parseScreenChoice(screen);
        if (!choice || stale(choice)) { planError = gone(); return null; }

        let action: DialogAction;
        let via: string = req.action;
        let followUpChat: string | null = null;

        if (req.action === "custom") {
          const line = req.text.replace(/\s*\n\s*/g, " ").trim();
          if (choice.freeText != null) {
            // A dialog's text field takes one typed line: a long answer goes as a file it points at.
            if (typed == null) { planError = gone(); return null; }
            action = { type: "custom", text: typed };
            via = "free_text";
          } else if (choice.chat != null) {
            action = { type: "chat" };
            via = "chat";
            followUpChat = line;
          } else {
            planError = new SessionError("This dialog doesn't take a typed answer. Pick an option instead.", 409, "no_free_text");
            return null;
          }
        } else if (req.action === "pick") {
          action = { type: "pick", index: req.index };
        } else if (req.action === "step") {
          action = { type: "step", index: req.index };
        } else if (req.action === "chat") {
          action = { type: "chat" };
          followUpChat = chatText;
        } else {
          action = { type: req.action };
        }

        if (followUpChat) {
          // Refused before the dialog closes: once "Chat about this" is picked, the question is gone.
          try {
            const tag = (t: string) => tagSender(t, senderName(fromUserId));
            checkMessageLength(followUpChat, server, { extra: wrapperOverhead(followUpChat, tag) });
          } catch (err) {
            planError = err as SessionError;
            return null;
          }
        }

        const steps = planDialogAction(choice, action);
        if (!steps) {
          planError = new SessionError("That action isn't available for this question.", 409, "invalid_dialog_action");
          return null;
        }
        return { steps, waitForChange: steps.length > 0, meta: { via, followUpChat } };
      },
      s.herdr_server,
    ),
  );

  if (planError) throw planError;
  if (!result.sent) throw gone();

  const followUp = result.meta?.followUpChat ?? null;
  if (followUp) {
    // An unreadable screen isn't proof it closed: the poll below settles it.
    let closed = result.screen ? result.screen.status !== "blocked" : false;
    for (let i = 0; i < 20 && !closed; i++) {
      await pause(400);
      closed = (await viaHerdr(() => runRead(s.pane_id, 40, false, s.herdr_server, { includeQuestions: false }))).status !== "blocked";
    }
    if (!closed) throw new SessionError("The dialog didn't close after “Chat about this”. Check the screen, then send your reply again.", 409, "dialog_stuck");
    await runPrompt(threadId, followUp, null, fromUserId);
    return { via: "chat", pane: null };
  }

  notify(threadId);
  return { via: result.meta?.via ?? req.action, pane: dialogPaneSummary(result.screen) };
}

/** Save where the harness logs this session, so the transcript can be read after the pane closes. */
export async function rememberSessionFile(s: AgentSession): Promise<void> {
  if (s.transcript_path || s.closed_at) return;
  try {
    const file = await herdr.paneSessionFile(s.pane_id, s.herdr_server);
    if (!file?.path) return;
    // After a rollover, only the new session's file belongs to this chat.
    if (s.native_session_id && !file.path.includes(s.native_session_id)) return;
    getDb().prepare("UPDATE agent_sessions SET transcript_source = ?, transcript_path = ? WHERE thread_id = ? AND transcript_path IS NULL").run(file.source, file.path, s.thread_id);
  } catch { /* not known yet */ }
}

/** True when the session's saved transcript belongs to a different harness session than `liveId`. */
export function isSessionRollover(s: Pick<AgentSession, "native_session_id" | "transcript_path">, liveId: string | null | undefined): boolean {
  if (!liveId) return false;
  if (s.native_session_id) return s.native_session_id !== liveId;
  // Rows saved before the id was tracked only know it through their transcript file name.
  return !!s.transcript_path && !s.transcript_path.includes(liveId);
}

const titleTried = new Map<string, string>(); // thread id → "path:size" last read for a title

/**
 * Name an auto-titled chat after the first prompt in its current session file.
 * Leaves hand-set titles alone; `reset` falls back to "New chat" when the new
 * session has no prompt yet.
 */
export async function retitleFromSessionFile(threadId: string, file: { source: string | null; path: string | null } | null, { reset = false, server = null }: { reset?: boolean; server?: string | null } = {}): Promise<void> {
  const thread = getThread(threadId);
  if (!thread || thread.title_manual === 1) return;
  const untitled = !thread.title || thread.title === "New chat";
  if (!reset && !untitled) return;
  let title: string | null = null;
  let firstPrompt: string | null = null;
  if (!reset && file?.path) {
    // An untitled chat is retried each poll; only re-read its file once it has grown.
    const st = await herdr.sessionFileStat(file.path, server);
    if (!st) return;
    const size = st.size;
    const key = `${file.path}:${size}`;
    if (titleTried.get(threadId) === key) return;
    titleTried.set(threadId, key);
  }
  if (file?.source && file.path) {
    const prompt = await herdr.firstUserPrompt({ source: file.source, path: file.path }, server);
    title = prompt ? sessionTitleFrom(prompt) : null;
    firstPrompt = title ? prompt : null;
  }
  const next = title ?? (reset ? "New chat" : null);
  // A rollover can title straight from the new prompt without passing through "New chat"; it's still a reset.
  if (reset) bumpTitleGeneration(threadId);
  if (!next || next === thread.title) return;
  updateThread(threadId, { title: next, titleManual: false });
  publishInboxChange(threadId);
  if (firstPrompt) runSmartTitlesPass(threadId, firstPrompt);
}

/**
 * Move a rolled-over pane to a fresh chat: the old chat ends with its own transcript
 * and is archived, the new one takes the pane. Returns the new chat's id, or null
 * when the row changed underneath (another tick already split it).
 */
function splitSessionChat(s: AgentSession, liveId: string, file: { source: string; path: string | null } | null): string | null {
  const db = getDb();
  const old = getThread(s.thread_id);
  if (!old) return null;
  return db.transaction(() => {
    const cur = getSession(s.thread_id);
    if (!cur || cur.closed_at || cur.pane_id !== s.pane_id || cur.native_session_id !== s.native_session_id) return null;
    const next = createThread({
      userId: old.user_id,
      projectId: old.project_id ?? undefined,
      model: old.model ?? undefined,
      agentId: old.agent_id,
      workspaceId: old.workspace_id,
    });
    // Only Claude Code keeps the decisions briefing across /clear (it's in the launch args); the others got it on turn 1.
    const kind = (herdr.harnessCatalog() as CatalogHarness[]).find((h) => h.id === cur.harness)?.kind ?? null;
    db.prepare(
      `INSERT INTO agent_sessions (thread_id, pane_id, tab_id, herdr_workspace_id, harness, model, effort, cwd, workspace_id, agent_id,
         terminal_id, client_id, skip_permissions, last_status, native_session_id, transcript_source, transcript_path, herdr_server, decision_mode)
       SELECT ?, pane_id, tab_id, herdr_workspace_id, harness, model, effort, cwd, workspace_id, agent_id,
         terminal_id, client_id, skip_permissions, last_status, ?, ?, ?, herdr_server, CASE WHEN ? = 'claude' THEN decision_mode END FROM agent_sessions WHERE thread_id = ?`,
    ).run(next.id, liveId, file?.source ?? null, file?.path ?? null, kind, s.thread_id);
    db.prepare("UPDATE agent_sessions SET closed_at = strftime('%Y-%m-%d %H:%M:%f', 'now'), pending_prompt = NULL, continued_in = ? WHERE thread_id = ?")
      .run(next.id, s.thread_id);
    movePaneKeys(s.thread_id, next.id);
    // Worker links, decision cards, and the pin belong to the conversation, not the archived half.
    carryOrchestrationOnSplit(s.thread_id, next.id, old.user_id);
    db.prepare("INSERT INTO thread_marks (user_id, thread_id) VALUES (?, ?) ON CONFLICT DO NOTHING").run(old.user_id, s.thread_id);
    db.prepare("UPDATE thread_marks SET archived_at = strftime('%Y-%m-%d %H:%M:%f', 'now'), unread = 0 WHERE user_id = ? AND thread_id = ?").run(old.user_id, s.thread_id);
    return next.id;
  })();
}

/**
 * Track the harness session running in the pane. A /clear, /new, or /resume typed
 * anywhere (web, phone, terminal) starts a new harness session in the same pane:
 * a chat that already has a transcript is archived and the pane moves to a new chat;
 * one that never logged anything just follows the new file.
 */
export async function noteNativeSession(s: AgentSession, liveId: string | null | undefined): Promise<void> {
  if (!liveId || s.closed_at) return;
  const db = getDb();
  if (!isSessionRollover(s, liveId)) {
    if (s.native_session_id !== liveId) {
      db.prepare("UPDATE agent_sessions SET native_session_id = ? WHERE thread_id = ? AND closed_at IS NULL").run(liveId, s.thread_id);
      publishInboxChange(s.thread_id);
    }
    return;
  }
  // Already judged a child's session: nothing to look up again each tick.
  if (knownForeign(s.thread_id, liveId)) return;
  let file: { source: string; path: string | null } | null = null;
  try { file = await herdr.paneSessionFile(s.pane_id, s.herdr_server); } catch { /* not known yet; the watcher fills it in */ }
  // Only trust the file if it is the session herdr reported, not a stale lookup.
  if (file && (!file.path || !file.path.includes(liveId))) file = null;
  // A harness started inside the pane (a child process) reports its session as the pane's; that's no rollover.
  if (await rolloverVerdict(s, liveId, file) !== "rollover") return;
  clearForeignSession(s.thread_id);
  if (s.transcript_path) {
    const next = splitSessionChat(s, liveId, file);
    if (next) {
      publishInboxChange(s.thread_id);
      publishInboxChange(next);
    }
    return;
  }
  db.prepare("UPDATE agent_sessions SET native_session_id = ?, transcript_source = ?, transcript_path = ? WHERE thread_id = ? AND closed_at IS NULL")
    .run(liveId, file?.source ?? null, file?.path ?? null, s.thread_id);
  await retitleFromSessionFile(s.thread_id, file, { reset: true, server: s.herdr_server });
  publishInboxChange(s.thread_id);
}

/** What closing a session would interrupt: a running turn, a question, or shells still going. */
export async function sessionCloseCheck(threadId: string): Promise<CloseCheck> {
  const s = getSession(threadId);
  if (!s || s.closed_at || !s.pane_id) return { open: false, status: null, shells: [] };
  const { panes } = await viaHerdr(() => herdr.listPanes({ enrich: false, paneIds: [s.pane_id], server: s.herdr_server }));
  const pane = panes.find((p) => p.pane_id === s.pane_id);
  if (!paneMatches(s, pane)) return { open: false, status: null, shells: [] };
  let shells: CloseCheck["shells"] = null;
  try { shells = await herdr.paneBackgroundShells(s.pane_id, s.herdr_server); } catch { /* unknown: the dialog asks */ }
  return { open: true, status: String(pane?.agent_status ?? "unknown"), shells };
}

/** Live pane transcript while the session runs; the saved session file once it has ended. */
export async function sessionTranscript(threadId: string, query: { limit?: number; before?: string; after?: string } = {}) {
  let s = getSession(threadId);
  if (!s) throw new SessionError("This chat has no session", 404, "no_session");
  let liveId: string | null = null;
  if (!s.closed_at && s.pane_id) {
    try { liveId = (await boundPane(s)).agent_session_id ?? null; } catch { s = getSession(threadId)!; }
  }
  // herdr reports another session for this pane than the chat's (a child process, or a rollover the
  // watcher hasn't split off yet): the chat's own log is the stored one.
  if (!s.closed_at && s.pane_id && s.transcript_path && s.transcript_source && s.native_session_id && liveId && liveId !== s.native_session_id) {
    return viaHerdr(() => herdr.readSessionFile({ source: s!.transcript_source, path: s!.transcript_path }, query, s!.herdr_server));
  }
  if (!s.closed_at && s.pane_id) {
    await rememberSessionFile(s);
    try {
      const live = await herdr.paneTranscript(s.pane_id, query, s.herdr_server);
      if (!(live as { pending?: boolean }).pending) return live;
      // Live pane has no agent_session yet (e.g. hooks missing or not fired); serve the saved file if we have one.
      s = getSession(threadId)!;
      if (s?.transcript_source && s.transcript_path) {
        try {
          return await viaHerdr(() => herdr.readSessionFile({ source: s!.transcript_source, path: s!.transcript_path }, query, s!.herdr_server));
        } catch {
          return live;
        }
      }
      return live;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== "pane_not_found" && code !== "no_transcript") throw new SessionError((err as Error).message || "herdr failed", (err as { status?: number }).status || 502, code || "herdr_failed");
      // The harness exited, or herdr briefly lost its session (or the read missed): use the bound file.
      s = getSession(threadId)!;
    }
  }
  if (!s.transcript_source || !s.transcript_path) throw new SessionError("No transcript was saved for this session", 404, "no_transcript");
  return viaHerdr(() => herdr.readSessionFile({ source: s!.transcript_source, path: s!.transcript_path }, query, s!.herdr_server));
}

/** Live pane state: agent_status (working/blocked/done/idle), live status line, dialog text. */
export async function sessionState(threadId: string) {
  const s = getSession(threadId);
  if (!s) return null;
  if (s.closed_at) return { session: s, pane: null };
  const { panes } = await viaHerdr(() => herdr.listPanes({ enrich: true, paneIds: [s.pane_id], server: s.herdr_server }));
  const found = panes.find((p) => p.pane_id === s.pane_id);
  return { session: s, pane: paneMatches(s, found) ? found! : null };
}

export async function readSessionScreen(threadId: string, lines = 120) {
  const s = openSession(threadId);
  await boundPane(s);
  return viaHerdr(() => herdr.readPane(s.pane_id, lines, false, s.herdr_server));
}

/**
 * End the session. Unless `confirmed`, it is checked again here, so a turn or
 * shell that started after the dialog's check isn't killed without asking.
 */
export async function closeSession(threadId: string, { confirmed = true }: { confirmed?: boolean } = {}) {
  if (!confirmed) {
    const check = await sessionCloseCheck(threadId);
    if (closeNeedsConfirm(check)) throw Object.assign(new SessionError("The session is busy", 409, "session_busy"), { check });
  }
  const s = openSession(threadId);
  await rememberSessionFile(s);
  try {
    // A reused pane id must not close someone else's terminal.
    await boundPane(s);
    await herdr.closePane(s.pane_id, s.herdr_server);
  } catch (err) {
    // Only a pane that's already gone counts as closed; anything else means it may still be running.
    const code = (err as { code?: string }).code;
    // herdr stopped or removed: the pane can't be running under it, so the session is over.
    // A server no longer in config can't be reached at all, so its chat can only be ended here.
    let herdrDown = code === "herdr_missing" || code === "unknown_server";
    // Another server sits behind a socket (often a proxy): an unreachable socket doesn't mean its panes stopped.
    if (!herdrDown && !storedServer(s.herdr_server) && code !== "pane_not_found" && code !== "pane_gone") {
      try { await herdr.snapshot(); } catch { herdrDown = true; }
    }
    if (!herdrDown && code !== "pane_not_found" && code !== "pane_gone") {
      throw new SessionError(`Couldn't close the session: ${(err as Error).message || "herdr failed"}`, 502, "close_failed");
    }
  }
  getDb().prepare("UPDATE agent_sessions SET closed_at = strftime('%Y-%m-%d %H:%M:%f', 'now') WHERE thread_id = ?").run(threadId);
  clearForeignSession(threadId);
  forgetPaneKeys(threadId);
  publishInboxChange(threadId);
  publishWorkerStates(threadId);
}

export async function sessionCatalog() {
  return viaHerdr(() => herdr.catalog());
}

/**
 * An ended session's saved log, the id its harness reopens it by, and whether
 * it ran with permission prompts bypassed (unknown counts as no, so a resume
 * never turns the bypass on for a session that didn't have it).
 */
export function resumeTarget(threadId: string): { session: AgentSession; resume: string; skipPermissions: boolean } {
  const s = getSession(threadId);
  if (!s) throw new SessionError("This chat has no session", 404, "no_session");
  // A start that died mid-launch (no pane after 5 minutes) is as good as ended.
  const stuck = !s.closed_at && !s.pane_id && Date.now() - parseStamp(s.created_at) > 5 * 60_000;
  if (!s.closed_at && !stuck) throw new SessionError("This session is still running", 409, "session_open");
  const resume = herdr.resumeIdFromFile({ source: s.transcript_source, path: s.transcript_path }, s.herdr_server);
  if (!resume) throw new SessionError("This session has no saved log to resume", 409, "not_resumable");
  return { session: s, resume, skipPermissions: s.skip_permissions === 1 };
}

/** For an ended session: what it ran, and how much context resuming it would load. */
export async function sessionSummary(threadId: string) {
  const s = getSession(threadId);
  if (!s) throw new SessionError("This chat has no session", 404, "no_session");
  const file = { source: s.transcript_source, path: s.transcript_path };
  const summary = await herdr.sessionFileSummary(file, s.herdr_server);
  return {
    harness: s.harness,
    model: s.model,
    cwd: s.cwd,
    started_at: s.created_at,
    closed_at: s.closed_at,
    resumable: !!s.closed_at && !!herdr.resumeIdFromFile(file, s.herdr_server),
    context_tokens: summary?.context_tokens ?? null,
    context_window: summary?.context_window ?? null,
    last_activity_at: summary?.last_activity_at ?? null,
  };
}

/** Sessions by herdr server (null = default), for one listing per server. */
export function groupByServer<T extends Pick<AgentSession, "herdr_server">>(sessions: T[]): Map<string | null, T[]> {
  const out = new Map<string | null, T[]>();
  for (const s of sessions) {
    const key = storedServer(s.herdr_server);
    const list = out.get(key);
    if (list) list.push(s); else out.set(key, [s]);
  }
  return out;
}

/** Newest sign of life for a session: its log's last write, the last reply, or when it started. */
async function lastActivity(s: AgentSession): Promise<number> {
  let t = parseStamp(s.created_at);
  if (s.transcript_path) {
    const file = { source: s.transcript_source, path: s.transcript_path };
    // The log's newest entry, not its mtime: a running Claude Code touches its open log every hour.
    const at = await herdr.sessionFileLastEntryAt(file, s.herdr_server);
    if (at != null) t = Math.max(t, at);
    else {
      const st = await herdr.sessionFileStat(s.transcript_path, s.herdr_server);
      if (st) t = Math.max(t, st.mtimeMs);
    }
  }
  const thread = getThread(s.thread_id);
  if (thread?.last_reply_at) t = Math.max(t, parseStamp(thread.last_reply_at));
  return t;
}

export type IdleServerPolicy = { idleHours?: number; maxOpenPerUser?: number | null };
export type IdleCloseOptions = {
  /** End sessions untouched this long. */
  idleHours: number;
  /** Keep at most this many open sessions per person on a server; their least recently used idle ones go. */
  maxOpenPerUser?: number | null;
  /** Per herdr server ("default" for the default one), overriding the two above. */
  servers?: Record<string, IdleServerPolicy>;
  /** Past this share of the server's memory limit (its cgroup's memory.high or memory.max), end every session idle over minIdleMinutes. */
  pressureRatio?: number | null;
  /** The least idle time before the cap or memory pressure ends a session. */
  minIdleMinutes?: number;
  /** Also close harness panes herdr brought back (e.g. after a restart) for sessions the app had already ended. */
  closeOrphans?: boolean;
};
export type IdleCloseResult = { closed: string[]; busy: string[]; failed: string[]; orphans: string[] };

type PaneSeen = { pane_id: string; terminal_id?: string | null; agent?: string | null; agent_session_id?: string | null; agent_status?: string; last_activity_at?: string | null };

/**
 * The ended session (on this server) a pane's harness session belongs to, if any. herdr reports
 * either the session id or its log's full path; an id matches a log named after it.
 */
function endedSessionFor(server: string | null, agentSession: string): AgentSession | null {
  const named = [`/${agentSession}.jsonl`, `-${agentSession}.jsonl`];
  return (getDb().prepare(
    `SELECT * FROM agent_sessions WHERE closed_at IS NOT NULL AND COALESCE(herdr_server, '') = ?
       AND (native_session_id = ? OR transcript_path = ? OR substr(transcript_path, -length(?)) = ? OR substr(transcript_path, -length(?)) = ?)
     ORDER BY created_at DESC LIMIT 1`,
  ).get(server ?? "", agentSession, agentSession, named[0], named[0], named[1], named[1]) as AgentSession | undefined) ?? null;
}

/**
 * End web sessions nobody has touched in a while. A session that is working,
 * waiting on an answer, running shells, or can't be checked is left alone; the
 * server re-checks right before closing. A number is the old idle-days form.
 */
export async function closeIdleSessions(policy: number | IdleCloseOptions, log: (line: string) => void = () => {}): Promise<IdleCloseResult> {
  const opts: IdleCloseOptions = typeof policy === "number" ? { idleHours: policy * 24 } : policy;
  const now = Date.now();
  const minIdleMs = (opts.minIdleMinutes ?? 60) * 60_000;
  const rules = (server: string | null) => {
    const own = opts.servers?.[server ?? herdr.DEFAULT_SERVER] ?? {};
    return {
      idleMs: (own.idleHours ?? opts.idleHours) * 3_600_000,
      cap: own.maxOpenPerUser !== undefined ? own.maxOpenPerUser : (opts.maxOpenPerUser ?? null),
    };
  };
  const closed: string[] = [];
  const busy: string[] = [];
  const failed: string[] = [];
  const orphans: string[] = [];
  // Shell chats have no harness to be idle; a long-running command there is the user's to stop.
  const kinds = new Map((herdr.harnessCatalog() as CatalogHarness[]).map((h) => [h.id, h.kind]));
  const sessions = listOpenSessions().filter((s) => !!kinds.get(s.harness));
  const byServer = groupByServer(sessions);
  // The orphan sweep looks at every local server, not only those with open sessions; a remote one's processes can't be checked.
  const servers = new Set<string | null>(byServer.keys());
  if (opts.closeOrphans) for (const k of herdr.herdrServerKeys()) if (!herdr.herdrServer(k).remote) servers.add(storedServer(k));
  // Typing or output in the terminal itself counts too (herdr tracks when each pane last changed).
  const paneActivity = new Map<string, number>();
  const panesOn = new Map<string | null, PaneSeen[]>();
  // Other servers that couldn't list their panes: their sessions wait for the next run.
  const unreachable = new Set<string>();
  // Servers are listed at once, so a dead remote host costs one timeout, not one per server after it.
  await Promise.all([...servers].map(async (server) => {
    const rows = byServer.get(server) ?? [];
    try {
      const { panes } = await herdr.listPanes({ enrich: true, paneIds: opts.closeOrphans ? undefined : rows.map((s) => s.pane_id), server, fresh: true });
      panesOn.set(server, panes as PaneSeen[]);
      for (const p of panes) {
        const at = typeof p.last_activity_at === "string" ? Date.parse(p.last_activity_at) : NaN;
        // Keyed both ways: rows from before terminal ids were saved only know the pane id.
        if (Number.isFinite(at)) { paneActivity.set(`${server ?? ""}|${p.pane_id}`, at); if (p.terminal_id) paneActivity.set(`${server ?? ""}|${p.terminal_id}`, at); }
      }
    } catch {
      // The default herdr down: fall back to the logs, as before.
      if (server) unreachable.add(server);
    }
  }));

  // Servers past their memory threshold, measured through the first of their panes that can be read.
  const pressured = new Set<string | null>();
  if (opts.pressureRatio) {
    for (const [server, panes] of panesOn) {
      if (!panes.length) continue;
      let use: { current: number; limit: number } | null = null;
      for (const p of panes) if ((use = await herdr.paneMemoryUse(p.pane_id, server).catch(() => null))) break;
      if (!use) { log(`couldn't read memory use on herdr server ${server ?? herdr.DEFAULT_SERVER} (no limit set, or no pane readable)`); continue; }
      if (use.current >= use.limit * opts.pressureRatio) {
        pressured.add(server);
        log(`herdr server ${server ?? herdr.DEFAULT_SERVER} is at ${Math.round((use.current / use.limit) * 100)}% of its memory limit: ending sessions idle over ${Math.round(minIdleMs / 60_000)} min`);
      }
    }
  }

  type Candidate = { s: AgentSession; idle: number; why: string };
  const candidates: Candidate[] = [];
  const perUser = new Map<string, Array<{ s: AgentSession; idle: number }>>();
  for (const s of sessions) {
    const server = storedServer(s.herdr_server);
    if (server && unreachable.has(server)) {
      failed.push(s.thread_id);
      log(`kept ${s.thread_id}: couldn't reach herdr server ${server}`);
      continue;
    }
    const live = paneActivity.get(`${server ?? ""}|${s.terminal_id ?? s.pane_id}`) ?? 0;
    const idle = now - Math.max(await lastActivity(s), live);
    const { idleMs } = rules(server);
    if (idle > idleMs) candidates.push({ s, idle, why: "idle" });
    else if (pressured.has(server) && idle > minIdleMs) candidates.push({ s, idle, why: "memory" });
    else {
      // A chat with no owner isn't anyone's to cap.
      const owner = getThread(s.thread_id)?.user_id;
      if (owner == null) continue;
      const key = `${server ?? ""}|${owner}`;
      const list = perUser.get(key) ?? [];
      list.push({ s, idle });
      perUser.set(key, list);
    }
  }
  // Over the cap: the person's least recently used sessions past the cap go, if idle long enough.
  for (const list of perUser.values()) {
    const { cap } = rules(storedServer(list[0].s.herdr_server));
    if (!cap || list.length <= cap) continue;
    list.sort((a, b) => a.idle - b.idle);
    for (const c of list.slice(cap)) if (c.idle > minIdleMs) candidates.push({ ...c, why: "cap" });
  }

  // Least recently used first.
  candidates.sort((a, b) => b.idle - a.idle);
  for (const { s, why } of candidates) {
    try {
      await closeSession(s.thread_id, { confirmed: false });
      closed.push(s.thread_id);
      log(`ended ${s.harness} session for ${s.thread_id}${why === "idle" ? "" : why === "cap" ? " (over the per-person cap)" : " (memory pressure)"}`);
    } catch (err) {
      const e = err as SessionError & { check?: CloseCheck };
      if (e.code === "session_busy") {
        busy.push(s.thread_id);
        const c = e.check;
        log(`kept ${s.thread_id}: ${c?.shells?.length ? `${c.shells.length} shell(s) running` : c?.shells === null ? "couldn't check for shells" : `status ${c?.status ?? "unknown"}`}`);
      } else {
        failed.push(s.thread_id);
        log(`couldn't end ${s.thread_id}: ${e.message}`);
      }
    }
  }

  if (opts.closeOrphans) {
    for (const [server, panes] of panesOn) {
      const bound = new Set(listOpenSessions().filter((s) => storedServer(s.herdr_server) === server).flatMap((s) => [s.pane_id, s.terminal_id].filter(Boolean) as string[]));
      const { idleMs } = rules(server);
      const limit = pressured.has(server) ? Math.min(idleMs, minIdleMs) : idleMs;
      for (const p of panes) {
        if (!p.agent || !p.agent_session_id || bound.has(p.pane_id) || (p.terminal_id && bound.has(p.terminal_id))) continue;
        // Only a pane running a session one of the app's chats ran and ended; other terminals are never touched.
        const ended = endedSessionFor(server, p.agent_session_id);
        if (!ended) continue;
        const at = typeof p.last_activity_at === "string" ? Date.parse(p.last_activity_at) : NaN;
        if (!Number.isFinite(at) || now - at <= limit) continue;
        if (p.agent_status !== "idle" && p.agent_status !== "done") continue;
        try {
          const shells = await herdr.paneBackgroundShells(p.pane_id, server);
          if (shells.length) { log(`kept orphan pane ${p.pane_id}: ${shells.length} shell(s) running`); continue; }
          await herdr.closePane(p.pane_id, server);
          orphans.push(p.pane_id);
          log(`closed orphan pane ${p.pane_id} on ${server ?? herdr.DEFAULT_SERVER} (session of ${ended.thread_id}, already ended)`);
        } catch (err) {
          log(`kept orphan pane ${p.pane_id}: ${(err as Error).message}`);
        }
      }
    }
  }
  return { closed, busy, failed, orphans };
}
