/**
 * Which harnesses and models a workspace runs, stored in `workspaces.meta.sessions`.
 * Pure (no node imports) so the new-chat UI and the start route share the rules.
 *
 * A workspace without a config runs the built-in Chat engine only.
 */

export const CHAT_HARNESS = "chat";

/** Shared descriptor for the built-in virtual chat workspace (no disk row). */
export const LIMITED_CHAT_WORKSPACE = {
  id: "default",
  name: "Limited Chat",
  kind: "virtual" as const,
  description: "Built-in chat with limited, mostly read-only tools. Files created here stay in this chat.",
  workspace_id: null,
};

export type CatalogHarness = {
  id: string;
  label: string;
  kind: string | null;
  default?: string;
  models: Array<{ id: string; label: string }>;
};

export type WorkspaceHarnessConfig = { id: string; models?: string[]; default?: string; defaultEffort?: SessionEffort };
/**
 * `server`: the herdr server (config/sessions.json `servers` key) its sessions run on; absent = the default server.
 * `users`: non-admin user ids who may run sessions (and use Files and Terminal) in this workspace; admins always can.
 * `allUsers`: every signed-in user may, as if listed (same runAs-server rule as `users`).
 * `orchestrator`: chats started here auto-pin to the top of the inbox, open Decisions by default, and receive orchestrator instructions;
 *   managed workers (started with `orchestratorThreadId`) get the worker briefing instead and never auto-pin.
 * `orchestratorBoundaryCompactAt`: quiet-boundary soft compaction threshold in tokens (Claude Code, Codex).
 * `orchestratorCompactAt`: hard auto-compaction ceiling in tokens (Claude Code, Codex, Antigravity; pi has no launch knob). Absent = the harness default.
 * `newChatDefault`: the inbox New button starts here (as the workspace's agent) for everyone who may use it, ahead of their own history. One workspace at a time.
 */
export type WorkspaceSessionsConfig = { harnesses: WorkspaceHarnessConfig[]; default: string; server?: string; users?: number[]; allUsers?: boolean; proxies?: string[]; orchestrator?: boolean; orchestratorCompactAt?: number; orchestratorBoundaryCompactAt?: number; newChatDefault?: boolean };

/** Range for `orchestratorCompactAt` / `orchestratorBoundaryCompactAt` (Claude Code's --autocompact takes 100k or more). */
export const COMPACT_AT_MIN = 100_000;
export const COMPACT_AT_MAX = 1_000_000;
/** Default hard auto-compaction ceiling when enabled. */
export const COMPACT_AT_DEFAULT = 400_000;
/** Default soft quiet-boundary compaction threshold when enabled. */
export const BOUNDARY_COMPACT_AT_DEFAULT = 200_000;

function validCompactAt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= COMPACT_AT_MIN && v <= COMPACT_AT_MAX;
}

/** Reasoning effort a session can launch with (Claude --effort, Codex model_reasoning_effort, pi --thinking, Antigravity model suffix). */
export const SESSION_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type SessionEffort = (typeof SESSION_EFFORTS)[number];

export function isSessionEffort(v: unknown): v is SessionEffort {
  return typeof v === "string" && (SESSION_EFFORTS as readonly string[]).includes(v);
}

const EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/;

/** The effort an Antigravity-style model id carries in its suffix ("gemini-4-neon-high" → high), or null. */
export function effortFromModelId(model: string | null | undefined): SessionEffort | null {
  const m = EFFORT_SUFFIX.exec(String(model ?? ""));
  return m ? (m[1] as SessionEffort) : null;
}

export type EffortResolution =
  | { ok: true; model: string | null; effort: SessionEffort | null }
  | { ok: false; status: number; code: string; message: string };

/**
 * Settle a start's model and effort for a harness kind. Claude, Codex, and pi take effort as a launch flag.
 * Antigravity carries it in the model id: a suffix that disagrees with `effort` is an error, a model without
 * one switches to its `-<effort>` sibling when the catalog offers it, and a bare suffixed model reports the
 * effort it implies.
 */
export function resolveSessionEffort(kind: string | null, model: string | null, effort: SessionEffort | null, models: Array<{ id: string }> = []): EffortResolution {
  if (!kind) return { ok: true, model, effort: null };
  if (kind === "agy") {
    const implied = effortFromModelId(model);
    if (implied) {
      if (effort && effort !== implied) return { ok: false, status: 400, code: "effort_mismatch", message: `${model} runs at ${implied} effort, not ${effort}; pick the ${effort} model or drop effort` };
      return { ok: true, model, effort: implied };
    }
    if (!effort) return { ok: true, model, effort: null };
    const sibling = model ? `${model}-${effort}` : null;
    if (sibling && models.some((m) => m.id === sibling)) return { ok: true, model: sibling, effort };
    return { ok: false, status: 400, code: "effort_unsupported", message: `Antigravity sets effort in the model id; pick a model ending in -${effort}` };
  }
  return { ok: true, model, effort };
}

/** Most users one workspace lists. */
export const MAX_SESSION_USERS = 100;

/** Most proxies one workspace lists. */
export const MAX_SESSION_PROXIES = 20;

const SERVER_KEY = /^[\w.-]{1,40}$/;
const PROXY_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** A harness as offered by one workspace: catalog entry with the workspace's model list and default applied. */
export type WorkspaceHarness = {
  id: string;
  label: string;
  kind: string | null;
  models: Array<{ id: string; label: string }>;
  defaultModel: string | null;
  defaultEffort?: SessionEffort | null;
};

export const CHAT_ONLY: WorkspaceSessionsConfig = { harnesses: [{ id: CHAT_HARNESS }], default: CHAT_HARNESS };

type WorkspaceLike = { kind?: string | null; root_path?: string | null; meta?: string | Record<string, unknown> | null } | null | undefined;

function metaObject(meta: unknown): Record<string, unknown> {
  if (!meta) return {};
  if (typeof meta === "object") return meta as Record<string, unknown>;
  try { const v = JSON.parse(String(meta)); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}

/** Harnesses need a real folder: only linked and managed workspaces can run them. */
export function workspaceCanRunHarness(ws: WorkspaceLike): boolean {
  return !!ws && (ws.kind === "linked" || ws.kind === "managed") && !!ws.root_path;
}

/** The workspace's stored config, or Chat-only when it has none (or can't run a harness). */
export function readSessionsConfig(ws: WorkspaceLike): WorkspaceSessionsConfig {
  if (!workspaceCanRunHarness(ws)) return CHAT_ONLY;
  const raw = metaObject(ws?.meta).sessions as Partial<WorkspaceSessionsConfig> | undefined;
  if (!raw || !Array.isArray(raw.harnesses) || raw.harnesses.length === 0) return CHAT_ONLY;
  const harnesses = raw.harnesses
    .filter((h): h is WorkspaceHarnessConfig => !!h && typeof h.id === "string")
    .map((h) => (h.defaultEffort !== undefined && !isSessionEffort(h.defaultEffort) ? { ...h, defaultEffort: undefined } : h));
  if (!harnesses.length) return CHAT_ONLY;
  const def = typeof raw.default === "string" && harnesses.some((h) => h.id === raw.default) ? raw.default : harnesses[0].id;
  const out: WorkspaceSessionsConfig = { harnesses, default: def };
  if (typeof raw.server === "string" && SERVER_KEY.test(raw.server)) out.server = raw.server;
  const users = Array.isArray(raw.users) ? raw.users.filter(isUserId) : [];
  if (users.length) out.users = Array.from(new Set(users)).slice(0, MAX_SESSION_USERS);
  if (raw.allUsers === true) out.allUsers = true;
  const proxies = Array.isArray(raw.proxies) ? raw.proxies.filter((p): p is string => typeof p === "string" && PROXY_ID.test(p)) : [];
  if (proxies.length) out.proxies = Array.from(new Set(proxies)).slice(0, MAX_SESSION_PROXIES);
  if (raw.orchestrator === true) out.orchestrator = true;
  if (raw.newChatDefault === true) out.newChatDefault = true;
  if (out.orchestrator && validCompactAt(raw.orchestratorCompactAt)) out.orchestratorCompactAt = raw.orchestratorCompactAt;
  if (out.orchestrator && validCompactAt(raw.orchestratorBoundaryCompactAt)) out.orchestratorBoundaryCompactAt = raw.orchestratorBoundaryCompactAt;
  return out;
}

function isUserId(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0;
}

/** Non-admin user ids listed on the workspace (empty when it runs no harness). */
export function workspaceSessionUsers(ws: WorkspaceLike): number[] {
  return readSessionsConfig(ws).users ?? [];
}

/**
 * Whether a caller may run sessions, and use Files and Terminal, in a workspace:
 * admins anywhere; others only where `sessions.users` lists them AND the workspace's
 * herdr server runs as its own unix user (`runAsServers`: server keys with `runAs` +
 * `fileHelper`). On the default server they'd be acting as the service user.
 */
export function canUseWorkspaceSessions(ws: WorkspaceLike, caller: { userId: number; isAdmin: boolean }, runAsServers: readonly string[]): boolean {
  if (!ws) return false;
  if (caller.isAdmin) return true;
  const cfg = readSessionsConfig(ws);
  return !!cfg.server && runAsServers.includes(cfg.server) && workspaceRunsHarness(ws) && (cfg.allUsers === true || (cfg.users ?? []).includes(caller.userId));
}

/**
 * No non-admin can work in this workspace: no non-admin is listed (and not `allUsers`), or it isn't
 * on a runAs server so a listing wouldn't take effect. Listed admins and ids of users who no longer
 * exist don't open it (`isNonAdminUser` is false for both). A missing workspace counts as admin-only.
 */
export function isAdminOnlyWorkspace(ws: WorkspaceLike, runAsServers: readonly string[], isNonAdminUser: (userId: number) => boolean): boolean {
  if (!ws) return true;
  const cfg = readSessionsConfig(ws);
  const opened = cfg.allUsers === true || (cfg.users ?? []).some(isNonAdminUser);
  return !(opened && !!cfg.server && runAsServers.includes(cfg.server) && workspaceRunsHarness(ws));
}

/** Whether a config may list non-admins: only on a server that runs as its own unix user. */
export function sessionsUsersAllowed(cfg: Pick<WorkspaceSessionsConfig, "server" | "harnesses">, runAsServers: readonly string[]): boolean {
  return !!cfg.server && runAsServers.includes(cfg.server) && cfg.harnesses.some((h) => h.id !== CHAT_HARNESS);
}

/** Bypassing permission prompts is on unless a start turns it off. */
export const DEFAULT_SKIP_PERMISSIONS = true;

/** What a start may ask for: admins choose; others can turn the bypass off but never on past the default. */
export function sessionSkipPermissions(requested: unknown, isAdmin: boolean): boolean {
  const asked = requested !== false;
  return isAdmin ? asked : asked && DEFAULT_SKIP_PERMISSIONS;
}

/** The config as a non-admin may see it: without the list of other users or proxy ids. */
export function publicSessionsConfig(cfg: WorkspaceSessionsConfig): WorkspaceSessionsConfig {
  const { users: _users, proxies: _proxies, ...rest } = cfg;
  void _users;
  void _proxies;
  return rest;
}

/** The herdr server a workspace's sessions run on, or null for the default server. */
export function workspaceHerdrServer(ws: WorkspaceLike): string | null {
  const server = readSessionsConfig(ws).server;
  return server && server !== "default" ? server : null;
}

/**
 * Validate an admin-submitted config against the catalog: known harness ids,
 * models the harness offers, a default from the list. Throws with a message
 * the settings form can show.
 */
export function normalizeSessionsConfig(input: unknown, catalog: CatalogHarness[], servers?: string[], knownUsers?: number[], runAsServers: readonly string[] = []): WorkspaceSessionsConfig {
  const obj = (input && typeof input === "object" ? input : {}) as { harnesses?: unknown; default?: unknown };
  if (!Array.isArray(obj.harnesses) || obj.harnesses.length === 0) throw new Error("Pick at least one way to run this workspace");
  const seen = new Set<string>();
  const harnesses: WorkspaceHarnessConfig[] = [];
  for (const item of obj.harnesses) {
    const h = (item && typeof item === "object" ? item : {}) as { id?: unknown; models?: unknown; default?: unknown; defaultEffort?: unknown };
    const id = typeof h.id === "string" ? h.id : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (id === CHAT_HARNESS) { harnesses.push({ id }); continue; }
    const cat = catalog.find((c) => c.id === id);
    if (!cat) throw new Error(`Unknown harness: ${id.slice(0, 30)}`);
    const out: WorkspaceHarnessConfig = { id };
    if (cat.kind && Array.isArray(h.models)) {
      const ids = h.models.filter((m): m is string => typeof m === "string");
      const unknown = cat.models.length ? ids.filter((m) => !cat.models.some((cm) => cm.id === m)) : [];
      if (unknown.length) throw new Error(`${cat.label} doesn't offer ${unknown.join(", ").slice(0, 60)}`);
      if (ids.length) out.models = Array.from(new Set(ids));
    }
    if (cat.kind && typeof h.default === "string" && h.default) {
      const allowed = out.models ?? cat.models.map((m) => m.id);
      if (allowed.length && !allowed.includes(h.default)) throw new Error(`${cat.label}'s default model must be one of its models`);
      out.default = h.default;
    }
    if (cat.kind && h.defaultEffort !== undefined && h.defaultEffort !== null && h.defaultEffort !== "") {
      if (!isSessionEffort(h.defaultEffort)) throw new Error(`${cat.label}'s default effort must be low, medium, high, xhigh, or max`);
      const effCheck = resolveSessionEffort(cat.kind, out.default ?? cat.default ?? null, h.defaultEffort, cat.models);
      if (!effCheck.ok) throw new Error(effCheck.message);
      out.defaultEffort = h.defaultEffort;
    }
    harnesses.push(out);
  }
  if (!harnesses.length) throw new Error("Pick at least one way to run this workspace");
  const def = typeof obj.default === "string" && harnesses.some((h) => h.id === obj.default) ? obj.default : harnesses[0].id;
  const out: WorkspaceSessionsConfig = { harnesses, default: def };
  const server = (obj as { server?: unknown }).server;
  if (!(server === undefined || server === null || server === "default")) {
    if (typeof server !== "string" || !SERVER_KEY.test(server) || (servers && !servers.includes(server))) throw new Error(`Unknown herdr server: ${String(server).slice(0, 40)}`);
    out.server = server;
  }
  const users = normalizeSessionUsers((obj as { users?: unknown }).users, knownUsers);
  if (users.length && !sessionsUsersAllowed(out, runAsServers)) {
    throw new Error("Only a workspace on a herdr server that runs as its own unix user (runAs + fileHelper) can list people");
  }
  if (users.length) out.users = users;
  const allUsers = (obj as { allUsers?: unknown }).allUsers;
  if (allUsers !== undefined && allUsers !== null && typeof allUsers !== "boolean") throw new Error("sessions.allUsers must be true or false");
  if (allUsers === true) {
    if (!sessionsUsersAllowed(out, runAsServers)) throw new Error("Only a workspace on a herdr server that runs as its own unix user (runAs + fileHelper) can open to everyone");
    out.allUsers = true;
  }
  const proxies = normalizeSessionProxies((obj as { proxies?: unknown }).proxies);
  if (proxies.length) out.proxies = proxies;
  const orchestrator = (obj as { orchestrator?: unknown }).orchestrator;
  if (orchestrator !== undefined && orchestrator !== null && typeof orchestrator !== "boolean") throw new Error("sessions.orchestrator must be true or false");
  if (orchestrator === true) out.orchestrator = true;
  const newChatDefault = (obj as { newChatDefault?: unknown }).newChatDefault;
  if (newChatDefault !== undefined && newChatDefault !== null && typeof newChatDefault !== "boolean") throw new Error("sessions.newChatDefault must be true or false");
  if (newChatDefault === true) out.newChatDefault = true;
  const compactAt = (obj as { orchestratorCompactAt?: unknown }).orchestratorCompactAt;
  if (compactAt !== undefined && compactAt !== null) {
    if (!validCompactAt(compactAt)) throw new Error(`sessions.orchestratorCompactAt must be a whole number of tokens from ${COMPACT_AT_MIN} to ${COMPACT_AT_MAX}`);
    if (out.orchestrator) out.orchestratorCompactAt = compactAt;
  }
  const boundaryCompactAt = (obj as { orchestratorBoundaryCompactAt?: unknown }).orchestratorBoundaryCompactAt;
  if (boundaryCompactAt !== undefined && boundaryCompactAt !== null) {
    if (!validCompactAt(boundaryCompactAt)) throw new Error(`sessions.orchestratorBoundaryCompactAt must be a whole number of tokens from ${COMPACT_AT_MIN} to ${COMPACT_AT_MAX}`);
    if (out.orchestrator) out.orchestratorBoundaryCompactAt = boundaryCompactAt;
  }
  if (out.orchestratorBoundaryCompactAt !== undefined && out.orchestratorCompactAt !== undefined && out.orchestratorBoundaryCompactAt > out.orchestratorCompactAt) {
    throw new Error("sessions.orchestratorBoundaryCompactAt cannot exceed sessions.orchestratorCompactAt");
  }
  return out;
}

/** `sessions.users`: distinct user ids (of known users, when the list is given). Throws on anything else. */
export function normalizeSessionUsers(input: unknown, knownUsers?: number[]): number[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new Error("sessions.users must be a list of user ids");
  if (!input.every(isUserId)) throw new Error("sessions.users must be a list of user ids");
  const ids = Array.from(new Set(input as number[]));
  if (ids.length > MAX_SESSION_USERS) throw new Error(`At most ${MAX_SESSION_USERS} users per workspace`);
  const unknown = knownUsers ? ids.filter((id) => !knownUsers.includes(id)) : [];
  if (unknown.length) throw new Error(`Unknown user: ${unknown.slice(0, 5).join(", ")}`);
  return ids;
}

/** `sessions.proxies`: distinct lowercase proxy ids (`^[a-z0-9][a-z0-9-]{0,39}$`). Throws on anything else. */
export function normalizeSessionProxies(input: unknown): string[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new Error("sessions.proxies must be a list of proxy ids");
  for (const id of input) {
    if (typeof id !== "string" || !PROXY_ID.test(id)) {
      throw new Error(`Invalid proxy id in sessions.proxies: ${String(id).slice(0, 40)}`);
    }
  }
  const unique = Array.from(new Set(input));
  if (unique.length > MAX_SESSION_PROXIES) throw new Error(`sessions.proxies accepts at most ${MAX_SESSION_PROXIES} proxies`);
  return unique;
}

/** The harnesses a workspace offers, resolved against the catalog. Unknown ids are dropped. */
export function workspaceHarnesses(ws: WorkspaceLike, catalog: CatalogHarness[]): WorkspaceHarness[] {
  const cfg = readSessionsConfig(ws);
  const out: WorkspaceHarness[] = [];
  for (const h of cfg.harnesses) {
    if (h.id === CHAT_HARNESS) { out.push({ id: CHAT_HARNESS, label: "Chat", kind: null, models: [], defaultModel: null, defaultEffort: null }); continue; }
    const cat = catalog.find((c) => c.id === h.id);
    if (!cat) continue;
    const models = h.models?.length ? cat.models.filter((m) => h.models!.includes(m.id)) : cat.models;
    const pick = [h.default, cat.default].find((m) => m && (models.length === 0 || models.some((x) => x.id === m)));
    const defaultEffort = cat.kind && isSessionEffort(h.defaultEffort) ? h.defaultEffort : null;
    out.push({ id: cat.id, label: cat.label, kind: cat.kind, models, defaultModel: cat.kind ? (pick ?? models[0]?.id ?? null) : null, defaultEffort });
  }
  return out.length ? out : [{ id: CHAT_HARNESS, label: "Chat", kind: null, models: [], defaultModel: null, defaultEffort: null }];
}

/** The workspace's default harness id (falls back to the first one it offers). */
export function defaultHarnessId(ws: WorkspaceLike, catalog: CatalogHarness[]): string {
  const offered = workspaceHarnesses(ws, catalog);
  const def = readSessionsConfig(ws).default;
  return offered.some((h) => h.id === def) ? def : offered[0].id;
}

/** True when a workspace runs anything besides Chat. */
export function workspaceRunsHarness(ws: WorkspaceLike): boolean {
  return readSessionsConfig(ws).harnesses.some((h) => h.id !== CHAT_HARNESS);
}

/** Tokens at which this workspace's orchestrator sessions compact automatically, or null for the harness default. */
export function workspaceOrchestratorCompactAt(ws: WorkspaceLike): number | null {
  return readSessionsConfig(ws).orchestratorCompactAt ?? null;
}

/** Soft quiet-boundary compaction threshold in tokens for orchestrator sessions, or null when off. */
export function workspaceOrchestratorBoundaryCompactAt(ws: WorkspaceLike): number | null {
  return readSessionsConfig(ws).orchestratorBoundaryCompactAt ?? null;
}

/** True when a workspace is configured as an Orchestrator workspace. */
export function workspaceIsOrchestrator(ws: WorkspaceLike): boolean {
  return readSessionsConfig(ws).orchestrator === true;
}

/**
 * Whether an agent may use a workspace: unbound workspaces take any agent,
 * bound ones only theirs.
 */
export function workspaceAcceptsAgent(ws: { agent_id?: string | null } | null | undefined, agentId: string | null | undefined): boolean {
  if (!ws?.agent_id) return true;
  return ws.agent_id === (agentId ?? null);
}
