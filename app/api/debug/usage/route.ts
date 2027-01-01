import { getThreadUsage } from "@/app/api/chat/route";
import { getDb } from "@/lib/db";
import { requireThreadAccess } from "@/lib/thread-auth";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const threadId = url.searchParams.get("threadId");
  if (!threadId) {
    return Response.json({ error: "threadId required" }, { status: 400 });
  }
  const auth = await requireThreadAccess(threadId, false, request);
  if (!auth.ok) return auth.response;

  // Try in-memory first (current session data)
  let entries = getThreadUsage(threadId);

  // Fall back to DB (survives restarts)
  if (entries.length === 0) {
    try {
      const rows = getDb()
        .prepare("SELECT id, usage, created_at FROM messages WHERE thread_id = ? AND role = 'assistant' AND usage IS NOT NULL ORDER BY created_at")
        .all(threadId) as Array<{ id: string; usage: string; created_at: string }>;
      entries = rows.map((r) => {
        const u = JSON.parse(r.usage);
        return {
          msgId: r.id,
          inputTokens: u.inputTokens,
          outputTokens: u.outputTokens,
          cacheReadTokens: u.cacheReadTokens,
          cacheWriteTokens: u.cacheWriteTokens,
          model: u.model,
          reasoningLevel: u.reasoningLevel,
          durationMs: u.durationMs,
          costUsd: u.costUsd,
          contextEstimatedTokens: u.contextEstimatedTokens,
          contextPostCompactionTokens: u.contextPostCompactionTokens,
          contextWindowTokens: u.contextWindowTokens,
          contextPressure: u.contextPressure,
          contextCompacted: u.contextCompacted,
          contextCompactionTrigger: u.contextCompactionTrigger,
          timestamp: new Date(r.created_at).getTime(),
        };
      });
    } catch {
      // ignore DB errors
    }
  }

  const summary = entries.reduce(
    (acc, entry) => ({
      inputTokens: acc.inputTokens + (entry.inputTokens || 0),
      outputTokens: acc.outputTokens + (entry.outputTokens || 0),
      cacheReadTokens: acc.cacheReadTokens + (entry.cacheReadTokens || 0),
      cacheWriteTokens: acc.cacheWriteTokens + (entry.cacheWriteTokens || 0),
      lastUpdatedMs: Math.max(acc.lastUpdatedMs, entry.timestamp || 0),
    }),
    { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, lastUpdatedMs: 0 },
  );

  return Response.json({
    entries,
    summary: {
      inputTokens: summary.inputTokens,
      outputTokens: summary.outputTokens,
      cacheReadTokens: summary.cacheReadTokens,
      cacheWriteTokens: summary.cacheWriteTokens,
      lastUpdated: summary.lastUpdatedMs ? new Date(summary.lastUpdatedMs).toISOString() : null,
    },
  });
}
