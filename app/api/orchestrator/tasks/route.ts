import { continuedThreadId } from "@/lib/orchestrator/rollover";
import { requireThreadAccess } from "@/lib/thread-auth";
import { orchestratorOffResponse } from "@/lib/orchestrator/enabled";
import { createTask, isTaskSeat, isTaskStatus, listTaskTree, type TaskEffort } from "@/lib/orchestrator/tasks";

/** A thread's task ledger as a tree (`status=open` by default, or `all`). */
export async function GET(request: Request) {
  const off = orchestratorOffResponse();
  if (off) return off;
  const url = new URL(request.url);
  const threadId = continuedThreadId(url.searchParams.get("threadId") ?? "");
  if (!threadId) return Response.json({ error: "threadId is required" }, { status: 400 });

  const auth = await requireThreadAccess(threadId, false, request, { scope: "inbox:read" });
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can view tasks" }, { status: 403 });

  const status = url.searchParams.get("status") === "all" ? "all" : "open";
  return Response.json({ items: listTaskTree(threadId, { status }) });
}

/**
 * Create a task: { threadId, title, model, effort, parentId?, seat?, status?, ownerAgent?, workerThreadId?, pinned?, budgetCapUsd?, note?, project? }.
 * `suggested: true` makes it a board "Suggested next" item: queued, and model/effort may wait for the worker that takes it.
 */
export async function POST(request: Request) {
  const off = orchestratorOffResponse();
  if (off) return off;
  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string).trim() : "");
  const threadId = continuedThreadId(str("threadId"));
  if (!threadId) return Response.json({ error: "threadId is required" }, { status: 400 });

  const auth = await requireThreadAccess(threadId, false, request);
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can create tasks" }, { status: 403 });

  if (body.seat !== undefined && !isTaskSeat(body.seat)) return Response.json({ error: "Invalid seat", code: "invalid_seat" }, { status: 400 });
  if (body.status !== undefined && !isTaskStatus(body.status)) return Response.json({ error: "Invalid status", code: "invalid_status" }, { status: 400 });
  const result = createTask({
    orchestratorThreadId: threadId,
    parentId: str("parentId") || null,
    title: str("title"),
    seat: isTaskSeat(body.seat) ? body.seat : undefined,
    status: isTaskStatus(body.status) ? body.status : undefined,
    ownerAgent: str("ownerAgent") || null,
    workerThreadId: str("workerThreadId") ? continuedThreadId(str("workerThreadId")) : null,
    model: str("model"),
    effort: str("effort") as TaskEffort,
    pinned: body.pinned === true,
    budgetCapUsd: typeof body.budgetCapUsd === "number" ? body.budgetCapUsd : null,
    note: str("note") || null,
    project: str("project") || null,
    suggested: body.suggested === true,
  });
  if (!result.ok) return Response.json({ error: result.message, code: result.code }, { status: result.status });
  return Response.json({ task: result.task }, { status: 201 });
}
