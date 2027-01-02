/**
 * In-process "show this file or view in the user's 3rd-column workspace panel" bus.
 * Publishers emit validated events; cookie-authenticated /api/inbox/stream subscribers
 * forward events matching their userId to the browser. Zero DB imports so any module
 * can publish without pulling in the db layer.
 *
 * Single-process by design, matching lib/inbox-events.ts.
 */

export const WORKSPACE_UI_VIEWS = ["files", "artifacts", "changed", "decisions", "browser"] as const;
export type WorkspaceUiView = (typeof WORKSPACE_UI_VIEWS)[number];
export type WorkspaceUiActionSource = "api" | "chat" | "voice";
export type WorkspaceUiActionType = "open_file" | "show_view" | "set_fullscreen";

export type WorkspaceUiActionEvent = {
  /** Unique event id (e.g. randomUUID()) used by the client to deduplicate direct + SSE delivery. */
  id: string;
  threadId: string;
  userId: number;
  action: WorkspaceUiActionType;
  /** Canonical workspace-relative path when action === "open_file". */
  path?: string;
  /** Target 3rd-column view when action === "show_view" (required) or "set_fullscreen" (optional). */
  view?: WorkspaceUiView;
  /** Enter (true) or exit (false) full-window mode on the target or active 3rd-column panel. */
  fullscreen?: boolean;
  source?: WorkspaceUiActionSource;
  ts: number;
};

type Listener = (event: WorkspaceUiActionEvent) => void;
type Entry = { userId: number; listener: Listener };

const g = globalThis as typeof globalThis & { __agentsWorkspaceUiListeners?: Set<Entry> };
const listeners = (g.__agentsWorkspaceUiListeners ??= new Set<Entry>());

/**
 * Notify all active in-process listeners subscribed for `event.userId`.
 * Returns the best-effort count of matching active SSE streams notified (not a
 * guarantee that a browser client applied the action, e.g. if on another thread,
 * mobile, or editing a dirty file).
 */
export function publishWorkspaceUiAction(event: WorkspaceUiActionEvent): number {
  let delivered = 0;
  for (const entry of listeners) {
    if (entry.userId !== event.userId) continue;
    try {
      entry.listener(event);
      delivered += 1;
    } catch {
      /* one bad subscriber must not block the rest */
    }
  }
  return delivered;
}

/** Subscribe to workspace UI actions for a specific `userId`. Returns an unsubscribe callback. */
export function subscribeWorkspaceUiAction(userId: number, listener: Listener): () => void {
  const entry: Entry = { userId, listener };
  listeners.add(entry);
  return () => {
    listeners.delete(entry);
  };
}

/** Active listener count (all users, or scoped to one userId). */
export function workspaceUiListenerCount(userId?: number): number {
  if (userId === undefined) return listeners.size;
  let count = 0;
  for (const entry of listeners) {
    if (entry.userId === userId) count += 1;
  }
  return count;
}
