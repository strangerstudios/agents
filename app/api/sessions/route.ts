import { isValidThreadId } from "@/lib/thread-id";
import { getThread, updateThread } from "@/lib/db";
import { continuedThreadId } from "@/lib/orchestrator/rollover";
import { sessionTitleChange } from "@/lib/session-titles";
import { runSmartTitlesPass } from "@/lib/smart-titles-pass";
import { callerPicksRun, requireSessionsUser, sessionErrorResponse, startKeyShellRefusal, workspaceAccessError } from "@/lib/sessions/guard";
import { sessionsStartRefusedField } from "@/lib/api-scopes";
import { readSessionsConfig, sessionSkipPermissions } from "@/lib/sessions/workspace-config";
import { setInboxMark } from "@/lib/inbox";
import { startSession } from "@/lib/sessions/service";
import { parseAttachmentIds } from "@/lib/sessions/attachments";
import { ensureSessionWatcher } from "@/lib/sessions/watcher";
import { getWorkspace } from "@/lib/workspaces";
import { isWorkerOf, linkWorker, unlinkWorker, workerLinkRefusal } from "@/lib/orchestrator/store";
import { orchestratorEnabled } from "@/lib/orchestrator/enabled";
import { orchestratorRole, parentOrchestratorOf, topOrchestratorOf } from "@/lib/orchestrator/links";
import { attachWorkerToTask, taskAttachRefusal } from "@/lib/orchestrator/tasks";
import { parseExpectedMinutes, setWorkerExpectedMinutes } from "@/lib/orchestrator/heartbeat";
import { managedWorkerPinRefusal } from "@/lib/orchestrator/pinning";

/** Start a harness session for a chat the caller owns, in a workspace they may run sessions in. A `sessions:start` key may call this. */
export async function POST(request: Request) {
  const guard = await requireSessionsUser(request, { scope: "sessions:start" });
  if (guard instanceof Response) return guard;
  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : null);
  const threadId = str("threadId");
  const harness = str("harness");
  if (!threadId || !harness) return Response.json({ error: "threadId and harness are required" }, { status: 400 });
  if (!isValidThreadId(threadId)) return Response.json({ error: "Invalid thread id" }, { status: 400 });
  const thread = getThread(threadId);
  if (!thread || thread.user_id !== guard.userId) return Response.json({ error: "Not found" }, { status: 404 });
  if (guard.startKey) {
    const refused = sessionsStartRefusedField(body);
    if (refused) return Response.json({ error: `A sessions:start key can't send ${refused}`, code: "field_not_allowed" }, { status: 400 });
    // The chat's own workspace only: a start key can't move a chat or start one that has none.
    if (!thread.workspace_id) return Response.json({ error: "Create the chat in a workspace first", code: "workspace_required" }, { status: 400 });
    if (str("workspaceId") && str("workspaceId") !== thread.workspace_id) return Response.json({ error: "That chat belongs to another workspace", code: "workspace_mismatch" }, { status: 400 });
  }
  const workspaceId = str("workspaceId") ?? thread.workspace_id ?? null;
  const workspace = workspaceId ? getWorkspace(workspaceId) : null;
  if (!guard.isAdmin) {
    // Non-admins run only in a workspace that lists them, and only in the chat's own workspace.
    if (!workspaceId) return Response.json({ error: "Pick a workspace that runs this harness" }, { status: 400 });
    const denied = workspaceAccessError(workspace, guard);
    if (denied) return denied;
    if (thread.workspace_id && thread.workspace_id !== workspaceId) return Response.json({ error: "That chat belongs to another workspace" }, { status: 400 });
    // A member's session chat always carries its workspace, so Files and Terminal follow it.
    if (!thread.workspace_id && workspace?.status === "ready") updateThread(threadId, { workspaceId });
  }
  if (workspaceId && (!workspace || workspace.status !== "ready")) return Response.json({ error: "Workspace unavailable" }, { status: 409 });
  const prompt = str("prompt");
  // Link a managed worker before it starts, so it launches with the worker briefing; a failed start drops a new link.
  const orchestratorThreadId = orchestratorEnabled() && str("orchestratorThreadId") ? continuedThreadId(str("orchestratorThreadId") as string) : null;
  // A managed worker names its model and effort; it never inherits a workspace or orchestrator default.
  // That includes a thread linked earlier (POST /api/threads with orchestratorThreadId) started without naming its parent here.
  if (orchestratorThreadId || (orchestratorEnabled() && parentOrchestratorOf(threadId))) {
    const missing = managedWorkerPinRefusal(harness, str("model"), str("effort"));
    if (missing) return Response.json({ error: missing.message, code: missing.code }, { status: 400 });
  }
  // A managed worker may start on a ledger task: it must be on this orchestrator's tree and free to take.
  const taskId = orchestratorEnabled() && str("taskId") ? (str("taskId") as string).trim() : null;
  const taskTrees = orchestratorThreadId ? [orchestratorThreadId, topOrchestratorOf(orchestratorThreadId)] : [];
  if (taskId) {
    if (!orchestratorThreadId) return Response.json({ error: "taskId needs orchestratorThreadId", code: "task_needs_orchestrator" }, { status: 400 });
    const refused = taskAttachRefusal(taskId, taskTrees, threadId, guard.userId);
    if (refused) return Response.json({ error: refused.message, code: refused.code }, { status: refused.status });
  }
  // How long the orchestrator expects this run to take; its heartbeat flags the worker past it.
  const expectedMinutes = orchestratorThreadId && body.expectedMinutes !== undefined ? parseExpectedMinutes(body.expectedMinutes) : null;
  if (expectedMinutes === undefined) return Response.json({ error: "expectedMinutes must be a number of minutes (1 to 10080) or null", code: "invalid_expected_minutes" }, { status: 400 });
  // Members don't pick a harness, model or effort: the workspace's defaults apply. A managed worker
  // under the member's own real orchestrator keeps its pinned run (see callerPicksRun).
  const pickOk = callerPicksRun(threadId, orchestratorThreadId, guard);
  const runHarness = pickOk || !workspace ? harness : readSessionsConfig(workspace).default;
  const shellRefused = startKeyShellRefusal(guard, harness, runHarness);
  if (shellRefused) return shellRefused;
  let newLink = false;
  if (orchestratorThreadId && !isWorkerOf(orchestratorThreadId, threadId)) {
    // A worker that can't be linked would start unmanaged (as an orchestrator, in an orchestrator workspace): refuse it.
    const refused = workerLinkRefusal(orchestratorThreadId, threadId, guard.userId);
    if (refused) return Response.json({ error: refused.message, code: "worker_link_refused", reason: refused.reason }, { status: 409 });
    newLink = linkWorker(orchestratorThreadId, threadId, guard.userId, str("roleLabel")?.trim() || null);
  }
  ensureSessionWatcher();
  try {
    const ids = parseAttachmentIds(body.attachmentIds);
    const parentAgentId = orchestratorThreadId ? (getThread(orchestratorThreadId)?.agent_id ?? null) : null;
    const resolvedAgentSlug = str("agentId") ?? thread.agent_id ?? workspace?.agent_id ?? parentAgentId ?? null;
    if (!thread.agent_id && resolvedAgentSlug) {
      updateThread(threadId, { agentId: resolvedAgentSlug });
    }
    const session = await startSession({
      threadId,
      harness: runHarness,
      model: pickOk ? str("model") : null,
      effort: pickOk ? str("effort") : null,
      workspace,
      agentSlug: resolvedAgentSlug,
      prompt,
      attachmentIds: ids,
      skipPermissions: sessionSkipPermissions(body.skipPermissions, guard.isAdmin),
      clientId: str("clientId"),
      caller: guard,
    });
    // Re-checked at attach: the task may have been closed or taken while the session launched.
    let taskAttach: { ok: true } | { ok: false; code: string; error: string } | null = null;
    if (taskId) {
      try {
        const attached = attachWorkerToTask(taskId, taskTrees, threadId, guard.userId, { model: pickOk ? str("model") : null, effort: pickOk ? str("effort") : null });
        taskAttach = attached.ok ? { ok: true } : { ok: false, code: attached.code, error: attached.message };
      } catch (err) {
        taskAttach = { ok: false, code: "task_attach_failed", error: err instanceof Error ? err.message : String(err) };
      }
      if (!taskAttach.ok) console.error(`[sessions] ${threadId} started but task ${taskId} was not attached: ${taskAttach.code}`);
    }
    if (orchestratorThreadId && body.expectedMinutes !== undefined) setWorkerExpectedMinutes(orchestratorThreadId, threadId, expectedMinutes);
    // Only a top orchestrator auto-pins; its managed workers never do.
    if (orchestratorRole(threadId, workspace)?.kind === "orchestrator") {
      try { setInboxMark(guard.userId, threadId, "pin"); } catch { /* best effort */ }
    }
    // The session is running: a failed title write must not look like a failed start.
    try {
      const title = prompt ? sessionTitleChange(thread.title, thread.title_manual, prompt) : null;
      if (title) updateThread(threadId, { title, titleManual: false });
      if (title && title !== "New chat" && prompt) runSmartTitlesPass(threadId, prompt);
    } catch (err) {
      console.error("[sessions] title failed:", err);
    }
    return Response.json(taskAttach ? { ...session, taskAttach } : session, { status: 201 });
  } catch (err) {
    if (newLink) unlinkWorker(orchestratorThreadId!, threadId, guard.userId);
    return sessionErrorResponse(err);
  }
}
