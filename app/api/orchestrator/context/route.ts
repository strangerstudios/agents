import { buildWorkerContext } from "@/lib/orchestrator/context";
import { continuedThreadId } from "@/lib/orchestrator/rollover";
import { requireThreadAccess } from "@/lib/thread-auth";
import { orchestratorOffResponse } from "@/lib/orchestrator/enabled";

/** What a managed worker can pull beyond its brief: objective, its task, its cards and the user's latest answers. */
export async function GET(request: Request) {
  const off = orchestratorOffResponse();
  if (off) return off;
  const threadId = continuedThreadId(new URL(request.url).searchParams.get("threadId") ?? "");
  if (!threadId) return Response.json({ error: "threadId is required" }, { status: 400 });
  const auth = await requireThreadAccess(threadId, false, request, { scope: "inbox:read" });
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can read its context" }, { status: 403 });
  return Response.json(buildWorkerContext(threadId, auth.userId));
}
