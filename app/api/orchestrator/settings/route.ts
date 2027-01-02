import { continuedThreadId } from "@/lib/orchestrator/rollover";
import { requireThreadAccess } from "@/lib/thread-auth";
import { orchestratorOffResponse } from "@/lib/orchestrator/enabled";
import { getHeartbeatSettings, HEARTBEAT_MAX_MINUTES, parseHeartbeatMinutes, setHeartbeatMinutes, type HeartbeatSettings } from "@/lib/orchestrator/heartbeat";

const shape = (s: HeartbeatSettings) => ({ heartbeatMinutes: s.minutes, heartbeatIsDefault: s.isDefault, lastHeartbeatAt: s.lastHeartbeatAt });

/** An orchestrator's settings: { heartbeatMinutes, heartbeatIsDefault, lastHeartbeatAt }. */
export async function GET(request: Request) {
  const off = orchestratorOffResponse();
  if (off) return off;
  const threadId = continuedThreadId(new URL(request.url).searchParams.get("threadId") ?? "");
  if (!threadId) return Response.json({ error: "threadId is required" }, { status: 400 });
  const auth = await requireThreadAccess(threadId, false, request, { scope: "inbox:read" });
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can view orchestrator settings" }, { status: 403 });
  return Response.json(shape(getHeartbeatSettings(threadId)));
}

/** Change them: { threadId, heartbeatMinutes } (0 turns the heartbeat off; null goes back to the default). */
export async function PATCH(request: Request) {
  const off = orchestratorOffResponse();
  if (off) return off;
  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  const threadId = continuedThreadId(typeof body.threadId === "string" ? body.threadId.trim() : "");
  if (!threadId) return Response.json({ error: "threadId is required" }, { status: 400 });
  const minutes = parseHeartbeatMinutes(body.heartbeatMinutes);
  if (minutes === undefined) return Response.json({ error: `heartbeatMinutes must be a whole number from 0 to ${HEARTBEAT_MAX_MINUTES}, or null`, code: "invalid_heartbeat_minutes" }, { status: 400 });
  const auth = await requireThreadAccess(threadId, false, request, { scope: "inbox:write" });
  if (!auth.ok) return auth.response;
  if (!auth.isOwner) return Response.json({ error: "Only the thread owner can change orchestrator settings" }, { status: 403 });
  return Response.json(shape(setHeartbeatMinutes(threadId, minutes)));
}
