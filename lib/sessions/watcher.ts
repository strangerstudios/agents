/**
 * Live session state for the inbox. Polls herdr for the panes bound to open
 * sessions (only those panes are enriched), keeps their latest state in
 * memory, and publishes a change when it moves. A finished turn counts as a
 * reply, so the inbox's unread rules apply to sessions unchanged. The last
 * status is stored on the session row, so a restart doesn't re-announce old
 * turns or miss ones that finished while the server was down.
 */
import { getDb } from "@/lib/db";
import { publishInboxChange, subscriberCount } from "@/lib/inbox-events";
import { messagePreview } from "@/lib/inbox-state";
import { flushPendingPrompt, resetPendingPromptRefusals, getSession, groupByServer, listOpenSessions, markSessionGone, noteNativeSession, paneMatches, rememberSessionFile, retitleFromSessionFile, sessionTranscript, type AgentSession } from "@/lib/sessions/service";
import * as herdr from "./herdr.js";
import { cleanPromptForTitle } from "@/lib/smart-titles";
import { runOrchestratorScopeProjectPass, runOrchestratorScopeTitlePass, runTitleRefinePass } from "@/lib/smart-titles-pass";
import { completePendingWorkerArchive, syncDecisionsFromText } from "@/lib/orchestrator/store";
import { noteOrchestratorTurn } from "@/lib/orchestrator/nudges";
import { isDismissalOnly } from "@/lib/orchestrator/unfiled-ask";
import { DONE_DEBOUNCE_MS, hasPendingOrchestratorEvents, noteWorkerEdge, orchestratorWakeHeartbeat, scheduleOrchestratorWake } from "@/lib/orchestrator/events";
import { orchestratorHeartbeatTick } from "@/lib/orchestrator/heartbeat";
import { noteFirstPromptActivity } from "./first-prompt";
import { wrapUpReply } from "./wrap-up";
import { decisionModeOf, decisionsEnabled, orchestratorEnabled, threadTakesDecisionFences } from "@/lib/orchestrator/enabled";
import { backfillPostCompactionContext, noteCompactionItems } from "@/lib/orchestrator/compaction-watch";

export type PaneLive = {
  status: "working" | "blocked" | "done" | "idle" | "unknown" | "gone";
  line: string | null;
  /** The parsed "verb · elapsed" status line while working; unset when the screen had none (line may then be raw screen text). */
  liveLine?: string | null;
  dialog: string | null;
  /** Background shells/tasks still running in the pane (Claude Code mode line or Antigravity task strip). */
  shells: number;
  /** Active background tasks parsed from the screen, when available (e.g. Antigravity task strip). */
  tasks?: herdr.LiveTask[];
  /** When the session's transcript last grew while working (ms); each change is one update. */
  activityAt?: number | null;
};

/** Fast while someone has the inbox open; slow otherwise, so finished turns still get noticed. */
const WATCHED_MS = 2000;
const UNWATCHED_MS = 10_000;

/** Whether a tick polls: every tick while an inbox stream is open, else every UNWATCHED_MS. Push listeners don't count. */
export function sessionPollDue(now: number, last: number): boolean {
  return subscriberCount() > 0 || now - last >= UNWATCHED_MS;
}

const g = globalThis as typeof globalThis & {
  __agentsSessionLive?: Map<string, PaneLive>;
  __agentsSessionWatcher?: ReturnType<typeof setInterval> | null;
  __agentsHerdrIntegrationChecked?: boolean;
};
const live = (g.__agentsSessionLive ??= new Map<string, PaneLive>());
// Consecutive polls a session's pane was missing; one miss can be herdr still restoring.
const misses = new Map<string, number>();
const MISSES_TO_END = 2;

/** Latest known state for a session's thread (null before the first poll). */
export function sessionLive(threadId: string): PaneLive | null {
  return live.get(threadId) ?? null;
}

const ACTIVE_TASK_STATUSES = new Set(["running", "waiting", "pending"]);

function sameTasks(a?: herdr.LiveTask[], b?: herdr.LiveTask[]): boolean {
  if (!a?.length && !b?.length) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((t, i) => t.label === b[i].label && t.started_at === b[i].started_at && t.status === b[i].status);
}

export function summarize(pane: herdr.HerdrPane | undefined): PaneLive {
  if (!pane) return { status: "gone", line: null, dialog: null, shells: 0 };
  const raw = String(pane.agent_status || "unknown");
  const status = (["working", "blocked", "done", "idle"].includes(raw) ? raw : "unknown") as PaneLive["status"];
  const l = pane.live;
  const line = status === "working" && l ? [l.verb, l.elapsed].filter(Boolean).join(" · ") || null : (typeof pane.last_line === "string" ? pane.last_line : null);
  const shells = Number(l?.shells) > 0 ? Number(l?.shells) : 0;
  const activeTasks = Array.isArray(l?.tasks) ? l.tasks.filter((t) => ACTIVE_TASK_STATUSES.has(t.status)) : [];
  const out: PaneLive = { status, line, dialog: status === "blocked" && typeof pane.dialog_text === "string" ? pane.dialog_text : null, shells };
  if (activeTasks.length) out.tasks = activeTasks;
  if (status === "working" && l && line) out.liveLine = line;
  return out;
}

// Polled, never watched: a remote server's logs are on another machine.
async function transcriptMtime(path: string | null, server: string | null): Promise<number | null> {
  const st = await herdr.sessionFileStat(path, server);
  return st ? Math.floor(st.mtimeMs) : null;
}

/** A turn finished: herdr marks a finished, unseen turn "done"; working → idle means it was watched in a terminal. */
export function isFinishedTurn(prev: string | null, next: PaneLive["status"]): boolean {
  return (next === "done" && prev !== "done") || (prev === "working" && next === "idle");
}

/** The latest assistant reply after `from` that isn't a hidden ```decision-none dismissal; `dismissed` when the final reply is one. */
export function latestShownReply<T extends { role?: string; text?: string }>(items: T[], from = 0): { last: T | null; dismissed: boolean } {
  const replies = items.slice(Math.max(from, 0)).filter((it) => it.role === "assistant" && !!it.text);
  const final = replies.at(-1);
  return { last: replies.findLast((it) => !isDismissalOnly(it.text as string)) ?? null, dismissed: !!final && isDismissalOnly(final.text as string) };
}

/** Record a finished turn's reply; returns what a worker-done event needs (`dismissed` with no `replyId`: the turn showed nothing, no event). */
async function recordReply(s: AgentSession): Promise<{ preview: string | null; replyId: string | null; wrappedUp: boolean; dismissed: boolean }> {
  let preview: string | null = null;
  let replyId: string | null = null;
  let wrappedUp = false;
  let dismissed = false;
  try {
    const t = await sessionTranscript(s.thread_id, { limit: REPLY_SCAN_ITEMS });
    const items = (t.items ?? []) as TranscriptItem[];
    // A ```decision-none answer to an unfiled-ask nudge keeps the old preview and fires no worker event: the user never sees it.
    const shown = latestShownReply(items, items.findLastIndex((it) => it.role === "user" && !it.tool) + 1);
    const last = shown.last;
    dismissed = shown.dismissed;
    if (last?.text) preview = messagePreview([{ type: "text", text: last.text }]);
    replyId = last?.id ?? null;
    // A fence can sit in any assistant message of the turn, not just the final one.
    const turnStart = items.findLastIndex((it) => it.role === "user" && !it.tool);
    const mode = decisionsOn ? decisionModeOf(s.thread_id) : null;
    if (mode) {
      syncDecisionFences(s.thread_id, items.slice(turnStart + 1));
      // Asked the user something without a card: nudge the agent (one per turn).
      if (turnStart >= 0) {
        const { nudge } = noteOrchestratorTurn(s.thread_id, items[turnStart], items.slice(turnStart + 1), Date.now(), mode);
        if (nudge) scheduleOrchestratorWake(s.thread_id, DONE_DEBOUNCE_MS);
      }
    }
    refineAfterFirstReply(s.thread_id, items, last?.text ?? null);
    // Orchestrators are named and scope-filed from what they coordinate; both passes skip other chats and unchanged scopes.
    runOrchestratorScopeTitlePass(s.thread_id);
    runOrchestratorScopeProjectPass(s.thread_id);
    const wrap = orchestratorOn ? wrapUpReply(
      items.map((it, idx) => ({ id: it.id ?? String(idx), role: it.role ?? "", text: it.text ?? "", tool: it.tool as { name?: string; summary?: string } | string | null | undefined })),
    ) : null;
    wrappedUp = !!wrap?.latest;
  } catch { /* keep the old preview */ }
  const db = getDb();
  if (preview !== null) {
    db.prepare("UPDATE threads SET last_reply_at = strftime('%Y-%m-%d %H:%M:%f', 'now'), last_preview = ?, last_role = 'assistant' WHERE id = ?").run(preview, s.thread_id);
  } else {
    db.prepare("UPDATE threads SET last_reply_at = strftime('%Y-%m-%d %H:%M:%f', 'now') WHERE id = ?").run(s.thread_id);
  }
  if (wrappedUp) {
    await completePendingWorkerArchive(s.thread_id);
  }
  return { preview, replyId, wrappedUp, dismissed };
}

const isQuiet = (status: string | null | undefined) => status === "idle" || status === "done";

/** Sync ```decision / ```decision-resolve fences from assistant items; each message id is applied once. */
export function syncDecisionFences(threadId: string, items: TranscriptItem[]): void {
  for (const it of items) {
    if (it.role !== "assistant" || !it.id || typeof it.text !== "string" || !it.text.includes("```decision")) continue;
    try { syncDecisionsFromText(threadId, it.text, it.id); } catch { /* a malformed block never blocks the rest */ }
  }
}

// Transcript cursor per thread: assistant items before it were already checked for decision fences.
const fenceCursors = new Map<string, string>();

/** Items the first read after a restart looks back over for a compaction that landed meanwhile. */
const FIRST_READ_ITEMS = 40;

/**
 * Check every assistant item written since the last check for decision fences, and every item for
 * compaction markers. The first call for a thread records the cursor without replaying old fences
 * (a turn's end still scans its whole turn); it does log recent compactions (markers carry ids, and
 * old ones are skipped), so one that landed while the app restarted still gets its hand-back.
 */
export async function syncNewDecisionFences(s: Pick<AgentSession, "thread_id" | "transcript_source" | "transcript_path" | "herdr_server">): Promise<void> {
  if (!s.transcript_source || !s.transcript_path) return;
  const after = fenceCursors.get(s.thread_id);
  const t = await herdr.readSessionFile(
    { source: s.transcript_source, path: s.transcript_path },
    after ? { after } : { limit: FIRST_READ_ITEMS },
    s.herdr_server,
  ) as { items?: TranscriptItem[]; live_cursor?: string };
  if (t.live_cursor) fenceCursors.set(s.thread_id, t.live_cursor);
  if (after) syncDecisionFences(s.thread_id, t.items ?? []);
  try { noteCompactionItems(s, t.items ?? []); } catch (err) { console.error("[orchestrator] compaction note failed:", err); }
}

/** Forget fence cursors (tests). */
export function resetDecisionFenceCursors(): void {
  fenceCursors.clear();
}

/** Transcript items read when a turn ends: enough to hold a whole first turn in most chats. */
const REPLY_SCAN_ITEMS = 200;

type TranscriptItem = { id?: string; role?: string; text?: string; tool?: unknown; ts?: string | null };

/** The first turn just ended (one real prompt in the transcript): retitle from prompt + reply. */
function refineAfterFirstReply(threadId: string, items: TranscriptItem[], reply: string | null): void {
  if (!reply) return;
  const prompts = items.filter((it) => it.role === "user" && !it.tool && typeof it.text === "string" && !it.text.trim().startsWith("! ") && cleanPromptForTitle(it.text) !== null);
  // A long first turn can push its prompt out of the scan; the prompt-only title stays then.
  if (prompts.length === 1) runTitleRefinePass(threadId, prompts[0].text as string, reply);
}

// Servers being polled: each is polled on its own, so a slow or unreachable one (a remote host) never holds up the others.
const polling = new Set<string>();
let lastPoll = 0;
// The orchestrator flag as of the current poll (worker events, wake-ups), and whether either decisions flag is on (fences, nudges).
let orchestratorOn = false;
let decisionsOn = false;
async function poll(): Promise<void> {
  const now = Date.now();
  if (!sessionPollDue(now, lastPoll)) return;
  orchestratorOn = orchestratorEnabled();
  decisionsOn = decisionsEnabled();
  const sessions = listOpenSessions();
  const open = new Set(sessions.map((s) => s.thread_id));
  for (const id of live.keys()) if (!open.has(id)) live.delete(id);
  for (const id of fenceCursors.keys()) if (!open.has(id)) fenceCursors.delete(id);
  if (sessions.length === 0) return;
  lastPoll = now;
  const unknown: string[] = [];
  const jobs: Promise<void>[] = [];
  for (const [server, rows] of groupByServer(sessions)) {
    // A server dropped from config/sessions.json: its sessions stay as they are until it's back.
    if (server && !herdr.herdrServers().has(server)) { unknown.push(`${server} (${rows.length})`); continue; }
    const key = server ?? "";
    if (polling.has(key)) continue;
    polling.add(key);
    jobs.push(pollServer(server, rows).finally(() => polling.delete(key)));
  }
  if (unknown.length) console.warn(`[sessions] open sessions on herdr servers not in config/sessions.json: ${unknown.join(", ")}`);
  await Promise.all(jobs);
  if (decisionsOn) try { await orchestratorWakeHeartbeat(); } catch (err) { console.error("[orchestrator] wake heartbeat failed:", err); }
  if (orchestratorOn) try { await orchestratorHeartbeatTick(); } catch (err) { console.error("[orchestrator] heartbeat tick failed:", err); }
}

// One listing per herdr server; pane ids repeat across servers, so panes are matched by (server, pane id).
async function pollServer(server: string | null, rows: AgentSession[]): Promise<void> {
  let panes: herdr.HerdrPane[];
  try {
    ({ panes } = await herdr.listPanes({ enrich: true, paneIds: rows.map((s) => s.pane_id), server }));
  } catch { return; /* that server is down or restarting: keep its sessions' last state */ }
  const byPane = new Map(panes.map((p) => [p.pane_id, p]));
  try {
    const db = getDb();
    for (const s of rows) {
      const pane = byPane.get(s.pane_id);
      // Closed in a terminal, herdr restarted, or the id now belongs to another pane.
      if (!paneMatches(s, pane)) {
        const n = (misses.get(s.thread_id) ?? 0) + 1;
        misses.set(s.thread_id, n);
        if (n >= MISSES_TO_END) {
          misses.delete(s.thread_id);
          live.delete(s.thread_id);
          markSessionGone(s.thread_id);
          if (orchestratorOn && (s.last_status === "working" || s.last_status === "blocked")) {
            noteWorkerEdge({ workerThreadId: s.thread_id, type: "worker_gone", key: String(Date.now()) });
          }
        }
        continue;
      }
      misses.delete(s.thread_id);
      try { await noteNativeSession(s, pane?.agent_session_id); } catch { /* try again next tick */ }
      // A chat left as "New chat" by a /clear gets named once a prompt lands, wherever it was typed.
      const cur = getSession(s.thread_id);
      // The pane moved to a new chat; that chat's row is watched from the next tick.
      if (!cur || cur.closed_at) { live.delete(s.thread_id); continue; }
      if (cur.transcript_path) { try { await retitleFromSessionFile(s.thread_id, { source: cur.transcript_source, path: cur.transcript_path }, { server: cur.herdr_server }); } catch { /* keep the title */ } }
      const next = summarize(pane);
      noteFirstPromptActivity(s.thread_id, cur.created_at, next.status);
      // Past the startup dialog: send the first prompt that was waiting.
      if (s.pending_prompt && (next.status === "idle" || next.status === "done")) void flushPendingPrompt(s.thread_id);
      else if (s.pending_prompt) resetPendingPromptRefusals(s.thread_id);
      if (!s.transcript_path) void rememberSessionFile(s);
      let finished = false;
      if (next.status !== s.last_status) {
        db.prepare("UPDATE agent_sessions SET last_status = ?, status_since = strftime('%Y-%m-%d %H:%M:%f', 'now') WHERE thread_id = ?").run(next.status, s.thread_id);
        finished = isFinishedTurn(s.last_status, next.status);
        if (finished) {
          const reply = await recordReply(s);
          // A /done wrap-up is the orchestrator's own request; it isn't news.
          if (orchestratorOn && !reply.wrappedUp && !(reply.dismissed && !reply.replyId)) noteWorkerEdge({ workerThreadId: s.thread_id, type: "worker_done", key: reply.replyId ?? String(Date.now()), detail: reply.preview });
          if (orchestratorOn) void backfillPostCompactionContext(cur).catch(() => { /* next turn */ });
        } else if (orchestratorOn && next.status === "blocked") {
          noteWorkerEdge({ workerThreadId: s.thread_id, type: "worker_blocked", key: String(Date.now()), detail: next.dialog?.split("\n").find((l) => l.trim()) ?? next.line });
        }
        // An orchestrator (or decision-card chat) that just went quiet gets the updates and nudges held while it was busy.
        if (decisionsOn && isQuiet(next.status) && !isQuiet(s.last_status) && hasPendingOrchestratorEvents(s.thread_id)) scheduleOrchestratorWake(s.thread_id, 0);
      }
      const prev = live.get(s.thread_id);
      next.activityAt = next.status === "working" ? (await transcriptMtime(cur.transcript_path, cur.herdr_server)) ?? prev?.activityAt ?? null : null;
      // Polls can miss a short done window (a quick reply, a timer waking the agent), so fences
      // also sync whenever the transcript grows, not only on an observed end of turn.
      if (decisionsOn && cur.transcript_path && (finished || !fenceCursors.has(s.thread_id) || (next.activityAt !== null && next.activityAt !== prev?.activityAt)) && threadTakesDecisionFences(s.thread_id)) {
        try { await syncNewDecisionFences(cur); } catch { /* try again on the next change */ }
      }
      if (prev && prev.status === next.status && prev.line === next.line && prev.dialog === next.dialog && prev.shells === next.shells && prev.activityAt === next.activityAt && sameTasks(prev.tasks, next.tasks)) continue;
      live.set(s.thread_id, next);
      publishInboxChange(s.thread_id);
    }
  } catch {
    // herdr down or restarting: keep the last state and try again next tick.
  }
}

/** One poll now, for tests. */
export async function pollSessionsOnce(): Promise<void> {
  lastPoll = 0;
  await poll();
}

/** Start the poller once per process. */
/** True once ensureSessionWatcher has started polling in this process. */
export function sessionWatcherStarted(): boolean {
  return !!g.__agentsSessionWatcher;
}

export function ensureSessionWatcher(): void {
  if (g.__agentsSessionWatcher) return;
  g.__agentsSessionWatcher = setInterval(() => { void poll(); }, WATCHED_MS);
  g.__agentsSessionWatcher.unref?.();
  if (!g.__agentsHerdrIntegrationChecked && process.env.NODE_ENV !== "test") {
    g.__agentsHerdrIntegrationChecked = true;
    void herdr.checkHerdrIntegrations().then((issues) => {
      if (!issues.length) return;
      const summary = issues.map((i) => `${i.integration} (${i.status})`).join(", ");
      const cmds = issues.map((i) => `herdr integration install ${i.integration}`).join(" && ");
      console.warn(`[herdr] integration hooks missing or outdated: ${summary}. Run: ${cmds}`);
    }).catch(() => {});
  }
}
