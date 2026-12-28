"use client";

import { useCallback, useEffect, useState } from "react";
import type { PublishedLink } from "./artifact-pane";

const POLL_MS = 5000;
const EMPTY: PublishedLink[] = [];

/**
 * Published bundles linked to a chat, polled while the page is visible so a
 * bundle updated from anywhere (agent tool, CLI in a session, another tab)
 * reloads in the Artifacts view.
 */
export function usePublishedLinks(threadId: string | null, enabled: boolean) {
  // Keyed by thread, so a switch never shows the previous chat's links.
  const [state, setState] = useState<{ threadId: string | null; links: PublishedLink[] }>({ threadId: null, links: [] });
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    if (!enabled || !threadId) return;
    let cancelled = false;
    const load = () => {
      if (document.visibilityState !== "visible") return;
      fetch(`/api/threads/${encodeURIComponent(threadId)}/published-links`)
        .then((r) => (r.ok ? r.json() : null))
        .then((data: { links?: PublishedLink[] } | null) => {
          if (cancelled || !Array.isArray(data?.links)) return;
          const next = data.links;
          // Keep the same state when nothing changed, so the pane doesn't re-render every poll.
          setState((prev) => (prev.threadId === threadId && JSON.stringify(prev.links) === JSON.stringify(next) ? prev : { threadId, links: next }));
        })
        .catch(() => { /* next poll retries */ });
    };
    load();
    const timer = setInterval(load, POLL_MS);
    document.addEventListener("visibilitychange", load);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", load);
    };
  }, [threadId, enabled, tick]);

  const links = enabled && threadId && state.threadId === threadId ? state.links : EMPTY;
  return { links, refresh };
}
