"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkspaceUiActionEvent } from "@/lib/workspace-ui-events";

export type InboxStateRow = {
  id: string;
  preview: string;
  /** Parsed working status line ("Thinking · 42s"); null when none, never a reply. */
  liveLine?: string | null;
  lastRole: "user" | "assistant" | null;
  lastReplyAt: string | null;
  model: string | null;
  unread: boolean;
  archived: boolean;
  working: boolean;
  /** A turn or the harness itself is running, not just background shells. */
  running?: boolean;
  /** Background shells keeping a session chat working. */
  shells?: number;
  blocked?: boolean;
  workingSince?: number | null;
  activityAt?: number | null;
  harness?: string | null;
  sessionModel?: string | null;
  title?: string | null;
  sessionOpen?: boolean;
  continuedIn?: string | null;
  /** The server named this chat (chat.smart_titles); follow its title. */
  titleSmart?: boolean;
  /** A better-fitting project for this chat, until the user answers. */
  projectSuggestion?: { id: string; name: string } | null;
  /** Pinned to the top of the inbox. */
  pinned?: boolean;
  pinnedAt?: string | null;
  /** Open orchestrator decisions waiting on the user. */
  pendingDecisions?: number;
  /** A decision-card agent chat (orchestrator.session_decisions). */
  decisionCards?: boolean;
  /** Active managed workers linked to this orchestrator chat. */
  managedWorkers?: number;
  /** A worker its open orchestrator session is handling (kept out of Needs you / Blocked). */
  managed?: boolean;
  /** An orchestrator chat (not one of its workers): marked with an icon before the title. */
  orchestrator?: boolean;
};

type MarkAction = "seen" | "unread" | "archive" | "unarchive" | "pin" | "unpin";

/** A hidden tab drops its stream after this long, unless it must keep listening. */
const HIDDEN_CLOSE_MS = 60_000;

/**
 * Per-user inbox state pushed from /api/inbox/stream (snapshot, then changed
 * rows). No polling. Keeps the open thread marked as seen.
 */
export function useInbox(opts: {
  enabled: boolean;
  /** Thread the user is reading right now, or null. */
  viewingThreadId: string | null;
  /** Keep the stream open while the tab is hidden (notifications are on, or an installed app keeps its badge). */
  listenWhileHidden?: boolean;
  /** Called for each new reply that arrives on the stream (not for snapshot rows). */
  onNewReply?: (row: InboxStateRow, before: InboxStateRow | undefined) => void;
  /** Called for every row change on the stream (not for snapshot rows), with the row as it was before. */
  onRowChange?: (row: InboxStateRow, before: InboxStateRow | undefined) => void;
  /** Called for agent-initiated 3rd-column workspace UI actions on cookie streams. */
  onUiAction?: (ev: WorkspaceUiActionEvent) => void;
}) {
  const { enabled, viewingThreadId, listenWhileHidden = false, onNewReply, onRowChange, onUiAction } = opts;
  const [states, setStates] = useState<Map<string, InboxStateRow>>(new Map());
  const [loaded, setLoaded] = useState(false);
  const [serverBuildId, setServerBuildId] = useState<string | null>(null);
  const statesRef = useRef(states);
  useEffect(() => { statesRef.current = states; }, [states]);
  const viewingRef = useRef(viewingThreadId);
  const onNewReplyRef = useRef(onNewReply);
  // Threads the user just marked unread while reading them; not auto-seen until they leave.
  const keepUnread = useRef(new Set<string>());
  useEffect(() => { onNewReplyRef.current = onNewReply; }, [onNewReply]);
  const onRowChangeRef = useRef(onRowChange);
  useEffect(() => { onRowChangeRef.current = onRowChange; }, [onRowChange]);
  const onUiActionRef = useRef(onUiAction);
  useEffect(() => { onUiActionRef.current = onUiAction; }, [onUiAction]);
  useEffect(() => {
    if (viewingRef.current && viewingRef.current !== viewingThreadId) keepUnread.current.delete(viewingRef.current);
    viewingRef.current = viewingThreadId;
  }, [viewingThreadId]);

  const postMark = useCallback((threadId: string, action: MarkAction) => {
    fetch("/api/inbox/marks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ threadId, action }),
    }).catch(() => {});
  }, []);

  /** The open thread is being read: clear its unread without a flash. */
  const seenIfViewing = useCallback((row: InboxStateRow): InboxStateRow => {
    if (row.id === viewingRef.current && row.unread && !row.working && !keepUnread.current.has(row.id)) {
      postMark(row.id, "seen");
      return { ...row, unread: false };
    }
    return row;
  }, [postMark]);

  // One EventSource per tab; closed while hidden unless notifications need it.
  useEffect(() => {
    if (!enabled) return;
    let source: EventSource | null = null;
    let hiddenTimer: ReturnType<typeof setTimeout> | null = null;

    const open = () => {
      if (source) return;
      source = new EventSource("/api/inbox/stream");
      source.addEventListener("snapshot", (e) => {
        const payload = JSON.parse((e as MessageEvent).data) as { items: InboxStateRow[]; buildId?: string | null };
        setStates(new Map(payload.items.map((row) => [row.id, seenIfViewing(row)])));
        if (payload.buildId) setServerBuildId(payload.buildId);
        setLoaded(true);
      });
      source.addEventListener("rows", (e) => {
        const items = (JSON.parse((e as MessageEvent).data) as { items: InboxStateRow[] }).items;
        const rows = items.map((row) => {
          const before = statesRef.current.get(row.id);
          if (row.lastReplyAt && row.lastReplyAt !== before?.lastReplyAt && row.id !== viewingRef.current) onNewReplyRef.current?.(row, before);
          onRowChangeRef.current?.(row, before);
          return seenIfViewing(row);
        });
        setStates((prev) => {
          const next = new Map(prev);
          for (const row of rows) next.set(row.id, row);
          return next;
        });
      });
      source.addEventListener("ui_action", (e) => {
        try {
          const payload = JSON.parse((e as MessageEvent).data) as WorkspaceUiActionEvent;
          if (payload && typeof payload === "object" && typeof payload.id === "string") {
            onUiActionRef.current?.(payload);
          }
        } catch { /* ignore malformed ui_action frame */ }
      });
    };
    const close = () => { source?.close(); source = null; };
    const onVisibility = () => {
      if (hiddenTimer) { clearTimeout(hiddenTimer); hiddenTimer = null; }
      if (document.visibilityState === "visible") open();
      else if (!listenWhileHidden) hiddenTimer = setTimeout(close, HIDDEN_CLOSE_MS);
    };

    if (document.visibilityState === "visible" || listenWhileHidden) open();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      if (hiddenTimer) clearTimeout(hiddenTimer);
      close();
    };
  }, [enabled, listenWhileHidden, seenIfViewing]);

  const patch = useCallback((threadId: string, change: Partial<InboxStateRow>) => {
    setStates((prev) => {
      const row = prev.get(threadId) ?? { id: threadId, preview: "", lastRole: null, lastReplyAt: null, model: null, unread: false, archived: false, working: false };
      return new Map(prev).set(threadId, { ...row, ...change });
    });
  }, []);

  const mark = useCallback((threadId: string, action: MarkAction) => {
    postMark(threadId, action);
    if (action === "unread") keepUnread.current.add(threadId);
    else keepUnread.current.delete(threadId);
    if (action === "seen") patch(threadId, { unread: false });
    else if (action === "unread") patch(threadId, { unread: true });
    else if (action === "archive") patch(threadId, { archived: true, unread: false, pinned: false });
    else if (action === "unarchive") patch(threadId, { archived: false });
    else if (action === "pin") patch(threadId, { pinned: true, pinnedAt: new Date().toISOString(), archived: false });
    else patch(threadId, { pinned: false, pinnedAt: null });
  }, [postMark, patch]);

  // Opening a thread marks it seen; the server pushes the updated row back on the stream.
  const seenPostedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled || !viewingThreadId) return;
    const row = states.get(viewingThreadId);
    if (!row?.unread || row.working || keepUnread.current.has(viewingThreadId)) return;
    const key = `${viewingThreadId}:${row.lastReplyAt}`;
    if (seenPostedFor.current === key) return;
    seenPostedFor.current = key;
    postMark(viewingThreadId, "seen");
  }, [enabled, viewingThreadId, states, postMark]);

  return { states, loaded, serverBuildId, mark };
}
