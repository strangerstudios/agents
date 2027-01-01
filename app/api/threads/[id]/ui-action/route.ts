/**
 * POST /api/threads/[id]/ui-action — Agent-to-Browser 3rd-column workspace control.
 *
 * Supports `id === "current"` (resolved via X-Agents-Thread / X-Agents-Pane headers
 * for the authenticated owner) and explicit thread IDs. Owner-only auth (`requireOwner = true`,
 * default scope requirement so narrowly scoped keys like `inbox:read` are rejected).
 */

import { getApiSession } from "@/lib/api-auth";
import { resolveLinkThread } from "@/lib/published-links";
import { requireThreadAccess } from "@/lib/thread-auth";
import { executeWorkspaceUiAction } from "@/lib/workspace-ui-actions";
import type { WorkspaceUiActionSource } from "@/lib/workspace-ui-events";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: rawId } = await params;

  let threadId = rawId;
  if (rawId === "current") {
    const session = await getApiSession(request);
    if (!session) {
      return Response.json({ error: "Not authenticated" }, { status: 401 });
    }
    const resolved = resolveLinkThread(request, session.userId);
    if (!resolved) {
      return Response.json(
        { error: "Could not resolve current thread from X-Agents-Thread or X-Agents-Pane." },
        { status: 404 },
      );
    }
    threadId = resolved;
  }

  const auth = await requireThreadAccess(threadId, true, request);
  if (!auth.ok) return auth.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Expected a JSON request body." }, { status: 400 });
  }

  const rawSource =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>).source
      : undefined;
  const source: WorkspaceUiActionSource = rawSource === "voice" ? "voice" : "api";

  const result = await executeWorkspaceUiAction({
    threadId: auth.thread.id,
    caller: { userId: auth.userId, isAdmin: auth.isAdmin },
    input: body,
    source,
  });

  if (!result.ok) {
    return Response.json(
      { error: result.error, ...(result.code ? { code: result.code } : {}) },
      { status: result.status },
    );
  }

  const { event, delivered } = result;
  return Response.json({
    ok: true,
    id: event.id,
    threadId: event.threadId,
    action: event.action,
    ...(event.path ? { path: event.path } : {}),
    ...(event.view ? { view: event.view } : {}),
    ...(typeof event.fullscreen === "boolean" ? { fullscreen: event.fullscreen } : {}),
    delivered,
  });
}
