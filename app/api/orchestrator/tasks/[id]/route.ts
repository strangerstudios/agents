import { requireThreadAccess } from "@/lib/thread-auth";
import { orchestratorOffResponse } from "@/lib/orchestrator/enabled";
import { applyTaskChange, getTask, isTaskEffort, isTaskStatus, listTaskEvents, type OrchestratorTask } from "@/lib/orchestrator/tasks";
import { BOARD_LEAD } from "@/lib/orchestrator/app-message-markers";
import { getSession, promptSession } from "@/lib/sessions/service";

/** One task with its event history (oldest first). */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const off = orchestratorOffResponse();
  if (off) return off;
  const { id } = await params;
  const task = getTask(id);
  // An unknown task authenticates first, then 404s on the empty thread id.
  const auth = await requireThreadAccess(task?.orchestratorThreadId ?? "", false, request, { scope: "inbox:read" });
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can view tasks" }, { status: 403 });
  return Response.json({ task, events: listTaskEvents(id) });
}

/**
 * Change a task: { status?, model?, effort?, pinned?, note?, project?, suggested? }. Each changed field appends a task event;
 * a note alone appends a `note` event. `notifyOrchestrator: true` with `suggested: false` (the board's Start) also tells
 * the orchestrator, in one line, that the user wants that suggestion done.
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const off = orchestratorOffResponse();
  if (off) return off;
  const { id } = await params;
  const task = getTask(id);
  const auth = await requireThreadAccess(task?.orchestratorThreadId ?? "", false, request, { scope: "inbox:write" });
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can change tasks" }, { status: 403 });

  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  if (body.status !== undefined && !isTaskStatus(body.status)) return Response.json({ error: "Invalid status", code: "invalid_status" }, { status: 400 });
  if (body.effort !== undefined && !isTaskEffort(body.effort)) return Response.json({ error: "Invalid effort", code: "invalid_effort" }, { status: 400 });
  if (body.model !== undefined && (typeof body.model !== "string" || !body.model.trim())) return Response.json({ error: "Invalid model", code: "invalid_model" }, { status: 400 });
  if (body.pinned !== undefined && typeof body.pinned !== "boolean") return Response.json({ error: "pinned must be a boolean", code: "invalid_pinned" }, { status: 400 });
  if (body.suggested !== undefined && typeof body.suggested !== "boolean") return Response.json({ error: "suggested must be a boolean", code: "invalid_suggested" }, { status: 400 });
  if (body.project !== undefined && body.project !== null && typeof body.project !== "string") return Response.json({ error: "project must be a string or null", code: "invalid_project" }, { status: 400 });

  const result = applyTaskChange(id, {
    status: isTaskStatus(body.status) ? body.status : undefined,
    model: typeof body.model === "string" ? body.model : undefined,
    effort: isTaskEffort(body.effort) ? body.effort : undefined,
    pinned: typeof body.pinned === "boolean" ? body.pinned : undefined,
    project: body.project === null || typeof body.project === "string" ? (body.project as string | null) : undefined,
    suggested: typeof body.suggested === "boolean" ? body.suggested : undefined,
    note: typeof body.note === "string" ? body.note : null,
  });
  if (!result.ok) return Response.json({ error: result.message, code: result.code }, { status: result.status });
  if (body.notifyOrchestrator === true && body.suggested === false && result.changed) {
    await notifyBoardStart(result.task, auth.userId);
  }
  return Response.json({ task: result.task, changed: result.changed });
}

/** One line into the orchestrator's live session: the user started a suggestion from the board. */
async function notifyBoardStart(task: OrchestratorTask, userId: number): Promise<void> {
  const s = getSession(task.orchestratorThreadId);
  if (!s || s.closed_at || !s.pane_id) return;
  const title = task.title.replace(/\s+/g, " ").slice(0, 120);
  const text = `${BOARD_LEAD} The user moved "${title}" (${task.id}) from Suggested next to To do: start it when it fits (pass taskId when you spawn its worker), or file a card if it needs their call first.`;
  try { await promptSession(task.orchestratorThreadId, text, null, userId); } catch (err) { console.warn("[orchestrator] board notice failed:", err instanceof Error ? err.message : err); }
}
