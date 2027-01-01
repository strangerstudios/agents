import { isValidThreadId } from "@/lib/thread-id";
import { listThreads, createThread, getThread } from "@/lib/db";
import { continuedThreadId } from "@/lib/orchestrator/rollover";
import { getWorkspace } from "@/lib/workspaces";
import { getApiSession } from "@/lib/api-auth";
import { compressedJson } from "@/lib/json-response";
import { nonAdminMayUseWorkspace } from "@/lib/sessions/guard";
import { linkWorker, workerLinkRefusal } from "@/lib/orchestrator/store";
import { orchestratorEnabled } from "@/lib/orchestrator/enabled";
import { isFeatureEnabled } from "@/lib/features";
import { isSessionsStartKey, sessionsStartRefusedField } from "@/lib/api-scopes";

export async function GET(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const url = new URL(request.url);
  const projectId = isFeatureEnabled("projects") ? (url.searchParams.get("project_id") ?? undefined) : undefined;
  const threads = listThreads({ projectId, userId: session.userId });
  return compressedJson(request, threads);
}

/** Create a chat. A key with the `sessions:start` scope may call this (and not GET). */
export async function POST(request: Request) {
  const session = await getApiSession(request, { scope: "sessions:start" });
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const body = await request.json();
  const startKey = isSessionsStartKey(session.scopes);
  if (startKey) {
    const refused = sessionsStartRefusedField(body, ["orchestratorThreadId", "roleLabel", "agentId"]);
    if (refused) return Response.json({ error: `A sessions:start key can't send ${refused}`, code: "field_not_allowed" }, { status: 400 });
  }

  if (body.id !== undefined && body.id !== null && !isValidThreadId(body.id)) {
    return Response.json({ error: "Thread id may only use letters, digits, _ and - (up to 64)" }, { status: 400 });
  }
  // If the client provides an ID, check if it already exists (idempotent retry)
  if (body.id) {
    const existing = getThread(body.id);
    if (existing) {
      // Only the owner's retry gets the row back; anyone else learns nothing about another chat.
      // A start key only needs the id to retry; it can't read chats.
      return existing.user_id === session.userId
        ? Response.json(startKey ? { id: existing.id } : existing, { status: 409 })
        : Response.json({ error: "Conflict" }, { status: 409 });
    }
  }

  // New threads may only bind to a ready workspace — archived or deleted
  // instances inherited from an old chat are silently dropped.
  // Non-admins only get a workspace whose sessions list them.
  let workspaceId = session.role === "admin" || nonAdminMayUseWorkspace(session.userId, body.workspaceId) ? (body.workspaceId ?? null) : null;
  let workspace = null;
  if (workspaceId) {
    workspace = getWorkspace(workspaceId);
    if (!workspace || workspace.status !== "ready") {
      console.warn("[threads] dropped non-ready workspace from new thread", { workspaceId, status: workspace?.status ?? "missing" });
      workspaceId = null;
      workspace = null;
    }
  }

  const orchestratorThreadId = typeof body.orchestratorThreadId === "string" && orchestratorEnabled() ? continuedThreadId(body.orchestratorThreadId.trim()) : "";
  if (orchestratorThreadId) {
    // A worker that can't be linked would run unmanaged: refuse before creating it.
    const refused = workerLinkRefusal(orchestratorThreadId, null, session.userId);
    if (refused) return Response.json({ error: refused.message, code: "worker_link_refused", reason: refused.reason }, { status: 409 });
  }

  const parentAgentId = orchestratorThreadId ? (getThread(orchestratorThreadId)?.agent_id ?? null) : null;
  const resolvedAgentId = body.agentId ?? workspace?.agent_id ?? parentAgentId ?? null;

  const thread = createThread({
    id: body.id,
    title: body.title,
    // Members don't pick models: their chats run on Auto (the server ignores their pick per turn too).
    model: session.role === "admin" ? body.model : undefined,
    userId: session.userId,
    // Projects off: new chats aren't filed anywhere (stored projects stay untouched).
    projectId: isFeatureEnabled("projects") ? body.projectId : undefined,
    skillId: body.skillId,
    voiceId: body.voiceId,
    agentId: resolvedAgentId,
    workspaceId,
  });
  if (orchestratorThreadId) {
    linkWorker(orchestratorThreadId, thread.id, session.userId, typeof body.roleLabel === "string" ? body.roleLabel : null);
  }
  return Response.json(thread, { status: 201 });
}
