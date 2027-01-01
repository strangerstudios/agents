import { appConfig } from "@/config/app";
import { getApiSession } from "@/lib/api-auth";
import { isFeatureEnabled } from "@/lib/features";
import { isSessionsStartKey, type ScopeRequirement } from "@/lib/api-scopes";
import { SessionError } from "@/lib/sessions/service";
import { getThread } from "@/lib/db";
import { orchestratorEnabled } from "@/lib/orchestrator/enabled";
import { parentOrchestratorOf, topOrchestratorOf } from "@/lib/orchestrator/links";
import { CHAT_HARNESS, canUseWorkspaceSessions, readSessionsConfig, workspaceIsOrchestrator } from "@/lib/sessions/workspace-config";
import { harnessCatalog, runAsServerKeys } from "@/lib/sessions/herdr.js";
import { getWorkspace, listWorkspaces, type DbWorkspace } from "@/lib/workspaces";

export type SessionsCaller = {
  userId: number;
  isAdmin: boolean;
  /** Signed in through the browser (cookie or session token), not an API key. */
  interactive?: boolean;
  /** An API key carrying `sessions:start`: no shell harnesses, the chat's own workspace only, no worker fields. */
  startKey?: boolean;
};

/**
 * Signed in, behind the `sessions` flag (404 when off, like other flagged routes), and not
 * on email-only sign-in. Admins and non-admins both pass; each route then checks the
 * workspace with `canUseSessions` (non-admins only where `sessions.users` lists them, on a runAs server).
 */
export async function requireSessionsUser(request: Request, scope: ScopeRequirement = {}): Promise<SessionsCaller | Response> {
  if (!isFeatureEnabled("sessions")) return Response.json({ error: "Not found" }, { status: 404 });
  // A shell with permissions bypassed behind "type any email" is not OK; local test installs can opt in.
  if (appConfig.auth.mode === "email-only" && process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY !== "1") {
    return Response.json({ error: "Sessions need a real sign-in (magic link, Google, or Cloudflare Access), not email-only" }, { status: 403 });
  }
  const session = await getApiSession(request, scope);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  return { userId: session.userId, isAdmin: session.role === "admin", interactive: session.authMethod === "cookie", ...(isSessionsStartKey(session.scopes) ? { startKey: true } : {}) };
}

/** Admin-only sessions routes (adopting panes): the sessions checks plus the admin role. */
export async function requireSessionsAdmin(request: Request, scope: ScopeRequirement = {}): Promise<{ userId: number } | Response> {
  const caller = await requireSessionsUser(request, scope);
  if (caller instanceof Response) return caller;
  if (!caller.isAdmin) return Response.json({ error: "Admins only" }, { status: 403 });
  return { userId: caller.userId };
}

/** A plain shell (no agent) in the catalog: kind null, or a shell/ssh kind. Unknown ids count only when named "shell". */
export function isShellLikeHarness(harness: string | null | undefined, catalog: Array<{ id: string; kind?: string | null }> = harnessCatalog()): boolean {
  const h = catalog.find((c) => c.id === harness);
  if (!h) return harness === "shell";
  return h.kind == null || h.kind === "shell" || h.kind === "ssh";
}

/** 403 for a `sessions:start` key reaching a shell harness: the scope drives agents, never a raw shell. */
export function startKeyShellRefusal(caller: SessionsCaller, ...harnesses: Array<string | null | undefined>): Response | null {
  if (!caller.startKey || !harnesses.some((h) => isShellLikeHarness(h))) return null;
  return Response.json({ error: "A sessions:start key can't run or prompt a shell harness", code: "shell_not_allowed" }, { status: 403 });
}

/** canUseWorkspaceSessions with this install's runAs servers. */
export function canUseSessions(ws: DbWorkspace | null | undefined, caller: SessionsCaller): boolean {
  return canUseWorkspaceSessions(ws, caller, runAsServerKeys());
}

/**
 * Whether the caller's own run choices (harness, model, effort) stand for a session on `threadId`.
 * Admins: always. Anyone else: only for a managed worker whose chain tops out at the caller's own
 * chat in an Orchestrator workspace they may run sessions in; that orchestrator pins the run.
 * Naming any other chat as the orchestrator doesn't count, or a member could pick a model just by
 * linking two of their own chats. `orchestratorThreadId` is the parent named on this request, if any.
 */
export function callerPicksRun(threadId: string, orchestratorThreadId: string | null, caller: SessionsCaller): boolean {
  if (caller.isAdmin) return true;
  if (!orchestratorEnabled()) return false;
  const parent = orchestratorThreadId ?? (threadId ? parentOrchestratorOf(threadId) : null);
  if (!parent) return false;
  const top = getThread(topOrchestratorOf(parent));
  if (!top || top.user_id !== caller.userId || !top.workspace_id) return false;
  const ws = getWorkspace(top.workspace_id);
  return !!ws && ws.status === "ready" && workspaceIsOrchestrator(ws) && canUseSessions(ws, caller);
}

/**
 * Whether `caller` may run or resume `harness` in `ws` on `threadId`.
 * Admins and managed workers under the caller's own real orchestrator can run any
 * harness the workspace offers; other members stay on the workspace's default harness.
 */
export function callerMayRunHarness(
  ws: DbWorkspace | null | undefined,
  harness: string,
  threadId: string | null,
  caller: SessionsCaller,
): boolean {
  if (callerPicksRun(threadId ?? "", null, caller)) return true;
  if (!ws) return false;
  const def = readSessionsConfig(ws).default;
  return !!def && def !== CHAT_HARNESS && harness === def;
}

/** Ready workspaces whose `sessions.users` lists this non-admin (empty for admins, who reach every one). */
export function listedSessionWorkspaceIds(userId: number): string[] {
  return listWorkspaces().filter((w) => w.status === "ready" && canUseSessions(w, { userId, isAdmin: false })).map((w) => w.id);
}

/** Whether a non-admin may bind a chat to this workspace: sessions on and the workspace lists them. */
export function nonAdminMayUseWorkspace(userId: number, workspaceId: unknown): boolean {
  if (typeof workspaceId !== "string" || !isFeatureEnabled("sessions")) return false;
  return listedSessionWorkspaceIds(userId).includes(workspaceId);
}

/** 404 for a workspace the caller can't run sessions in, so its existence isn't confirmed. */
export function workspaceAccessError(ws: DbWorkspace | null | undefined, caller: SessionsCaller): Response | null {
  if (!ws || !canUseSessions(ws, caller)) return Response.json({ error: "Workspace not found" }, { status: 404 });
  return null;
}

export function sessionErrorResponse(err: unknown): Response {
  if (err instanceof SessionError) {
    const check = (err as SessionError & { check?: unknown }).check;
    const paneId = (err as SessionError & { paneId?: string }).paneId;
    const threadId = (err as SessionError & { threadId?: string }).threadId;
    return Response.json({ error: err.message, code: err.code, ...(check ? { check } : {}), ...(paneId ? { pane_id: paneId } : {}), ...(threadId ? { thread_id: threadId } : {}) }, { status: err.status });
  }
  // Anything else may carry server paths or internals: log it, return something generic.
  console.error("[sessions]", err);
  return Response.json({ error: "Session error (see the server log)" }, { status: 500 });
}

/**
 * The caller may act on this chat's session: it's their chat, and (for non-admins) its
 * session's workspace, else the chat's workspace, still lists them. Pure, for tests.
 */
export function sessionThreadAllowed(
  caller: SessionsCaller,
  thread: { user_id: number | null; workspace_id?: string | null } | null | undefined,
  sessionWorkspaceId: string | null | undefined,
  lookup: (id: string) => DbWorkspace | null,
): boolean {
  if (!thread || thread.user_id !== caller.userId) return false;
  if (caller.isAdmin) return true;
  const wsId = sessionWorkspaceId ?? thread.workspace_id ?? null;
  return !!wsId && canUseSessions(lookup(wsId), caller);
}

/** Sessions checks + the chat belongs to the caller (+ workspace access for non-admins). Returns the thread id and caller. */
export async function requireOwnedSessionThreadCaller(request: Request, params: Promise<{ threadId: string }>, scope: ScopeRequirement = {}): Promise<{ threadId: string; caller: SessionsCaller } | Response> {
  const caller = await requireSessionsUser(request, scope);
  if (caller instanceof Response) return caller;
  const { threadId } = await params;
  const { getThread } = await import("@/lib/db");
  const { getSession } = await import("@/lib/sessions/service");
  const { getWorkspace } = await import("@/lib/workspaces");
  if (!sessionThreadAllowed(caller, getThread(threadId), getSession(threadId)?.workspace_id, getWorkspace)) {
    return Response.json({ error: "Not found" }, { status: 404 });
  }
  return { threadId, caller };
}

/** As requireOwnedSessionThreadCaller, returning just the thread id. */
export async function requireOwnedSessionThread(request: Request, params: Promise<{ threadId: string }>): Promise<string | Response> {
  const out = await requireOwnedSessionThreadCaller(request, params);
  return out instanceof Response ? out : out.threadId;
}

/**
 * GET routes a read-only chat view uses (session state, transcript): the owner as in
 * requireOwnedSessionThread, admins (always, matching requireThreadAccess), and with
 * `chat.team_read` on, members who may read the chat (lib/chat-read-access.ts).
 * `viewer` is true for those readers.
 */
export async function requireReadableSessionThread(request: Request, params: Promise<{ threadId: string }>): Promise<{ threadId: string; viewer: boolean } | Response> {
  const caller = await requireSessionsUser(request);
  if (caller instanceof Response) return caller;
  const { threadId } = await params;
  const { getThread } = await import("@/lib/db");
  const { getSession } = await import("@/lib/sessions/service");
  const { getWorkspace } = await import("@/lib/workspaces");
  const { TEAM_READ_FEATURE, memberReadVia } = await import("@/lib/chat-read-access");
  const thread = getThread(threadId);
  if (sessionThreadAllowed(caller, thread, getSession(threadId)?.workspace_id, getWorkspace)) return { threadId, viewer: false };
  if (thread && thread.user_id !== caller.userId
    && (caller.isAdmin || (isFeatureEnabled(TEAM_READ_FEATURE) && memberReadVia(thread, caller.userId) === "team"))) {
    return { threadId, viewer: true };
  }
  return Response.json({ error: "Not found" }, { status: 404 });
}
