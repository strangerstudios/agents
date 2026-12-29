import { apiKeyExists, getApiSession } from "@/lib/api-auth";
import { listInboxStates } from "@/lib/inbox";
import { subscribeInbox } from "@/lib/inbox-events";
import { subscribeWorkspaceUiAction } from "@/lib/workspace-ui-events";
import { isFeatureEnabled } from "@/lib/features";
import { ensureSessionWatcher } from "@/lib/sessions/watcher";
import { listedSessionWorkspaceIds } from "@/lib/sessions/guard";
import { currentBuildId } from "@/lib/app-version";

export const dynamic = "force-dynamic";

/** Changes within this window go out as one batch, one read per thread. */
const COALESCE_MS = 50;
/** Keeps idle connections open through proxies. */
const HEARTBEAT_MS = 25_000;

/**
 * Server-sent inbox updates: a full `snapshot` on connect, then `rows` with only
 * the rows that actually changed. EventSource reconnects on its own and gets a
 * fresh snapshot, so there's no event log or cursor to keep. API keys with
 * `inbox:read` may connect (send the key as a Bearer header).
 */
export async function GET(request: Request) {
  const session = await getApiSession(request, { scope: "inbox:read" });
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const userId = session.userId;
  if (isFeatureEnabled("sessions") && (session.role === "admin" || listedSessionWorkspaceIds(userId).length)) ensureSessionWatcher();
  const encoder = new TextEncoder();
  let cleanup = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const lastSent = new Map<string, string>();
      const pending = new Set<string>();
      let flushTimer: ReturnType<typeof setTimeout> | null = null;
      let closed = false;

      const write = (chunk: string) => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(chunk)); } catch { cleanup(); }
      };
      const send = (event: string, data: unknown) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

      // A revoked key's stream closes at the next update or heartbeat.
      const revoked = () => {
        if (!session.apiKeyId || apiKeyExists(session.apiKeyId)) return false;
        cleanup();
        return true;
      };

      const flush = () => {
        flushTimer = null;
        if (revoked()) return;
        const ids = [...pending];
        pending.clear();
        const changed = listInboxStates(userId, ids).filter((row) => {
          const json = JSON.stringify(row);
          if (lastSent.get(row.id) === json) return false;
          lastSent.set(row.id, json);
          return true;
        });
        if (changed.length > 0) send("rows", { items: changed });
      };

      // A viewer: while any stream is open the session watcher polls every 2s; cleanup on abort removes it.
      const unsubscribe = subscribeInbox((threadId) => {
        pending.add(threadId);
        flushTimer ??= setTimeout(flush, COALESCE_MS);
      }, { viewer: true });
      // Workspace UI control events go ONLY to interactive browser sessions, never inbox:read API key streams.
      const unsubscribeUi = session.authMethod === "cookie"
        ? subscribeWorkspaceUiAction(userId, (ev) => {
            if (revoked()) return;
            send("ui_action", ev);
          })
        : () => {};
      const heartbeat = setInterval(() => { if (!revoked()) write(": ping\n\n"); }, HEARTBEAT_MS);

      cleanup = () => {
        if (closed) return;
        closed = true;
        unsubscribe();
        unsubscribeUi();
        clearInterval(heartbeat);
        if (flushTimer) clearTimeout(flushTimer);
        try { controller.close(); } catch { /* already closed */ }
      };
      request.signal.addEventListener("abort", () => cleanup());
      // Aborted before the listener was attached: drop the viewer now.
      if (request.signal.aborted) { cleanup(); return; }

      try {
        const snapshot = listInboxStates(userId);
        for (const row of snapshot) lastSent.set(row.id, JSON.stringify(row));
        write("retry: 3000\n\n");
        send("snapshot", { items: snapshot, buildId: currentBuildId() });
      } catch (err) {
        // A failed snapshot must not leave a viewer counted; the client reconnects.
        console.error("[inbox] stream snapshot failed:", err);
        cleanup();
      }
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
