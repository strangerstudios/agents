"use client";

/**
 * Shared primitives for ActivityView: the ThemeProps contract (built once in
 * components/chat-activity.tsx) and its timing helpers.
 */

import { useEffect, useState } from "react";
import type { ActivityEvent, ActivityPhase, ActivityRow } from "@/lib/stream/events";
import type { ActivitySummary } from "@/lib/stream/build-rows";
import type { ChatConfig } from "@/lib/stream/config";

export type ThemeProps = {
  rows: ActivityRow[];
  summary: ActivitySummary;
  /** Live activity events for the in-flight turn (empty on reload). */
  events: ActivityEvent[];
  /** Latest coarse phase from live events (null on reload). */
  phase: ActivityPhase | null;
  /** True while the turn is actively streaming. */
  isStreaming: boolean;
  /** This is the last activity segment of the message (where streaming/active
   *  indicators and the token footer belong). Single-segment renders pass true. */
  isTail: boolean;
  /** Epoch ms the turn started (for elapsed timers). */
  startedAt: number | null;
  config: ChatConfig;
  onArtifactClick?: (path: string, toolCallId: string) => void;
};

/** Tick elapsed-since-startedAt while active. One interval, ~250ms cadence. */
export function useElapsed(startedAt: number | null, active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active || startedAt == null) return;
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, [active, startedAt]);
  return startedAt == null ? 0 : Math.max(0, now - startedAt);
}

/** Current time, ticking every `ms` (one interval per caller). */
export function useNow(ms = 500): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

/** "120ms" / "1.4s" / "1m 5s". */
export function formatDuration(ms: number | undefined | null): string {
  if (ms == null || !isFinite(ms) || ms < 0) return "";
  // Whole seconds, Claude-Code style: "5s" then "1m 5s". No decimals/ms — the
  // live timer ticks 0s, 1s, 2s… instead of flickering through 0.2s, 0.5s.
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const rem = totalSec % 60;
  return `${m}m ${rem}s`;
}
