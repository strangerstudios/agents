import { buildSessionBoard } from "@/lib/orchestrator/board";
import { continuedThreadId } from "@/lib/orchestrator/rollover";
import { requireThreadAccess } from "@/lib/thread-auth";
import { orchestratorOffResponse } from "@/lib/orchestrator/enabled";

/** The orchestrator's session board: tasks by project in To do / Doing / Waiting on you / Done, plus Suggested next. */
export async function GET(request: Request) {
  const off = orchestratorOffResponse();
  if (off) return off;
  const threadId = continuedThreadId(new URL(request.url).searchParams.get("threadId") ?? "");
  if (!threadId) return Response.json({ error: "threadId is required" }, { status: 400 });
  const auth = await requireThreadAccess(threadId, false, request, { scope: "inbox:read" });
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can view the board" }, { status: 403 });
  return Response.json(buildSessionBoard(threadId, auth.userId));
}
