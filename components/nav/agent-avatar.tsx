"use client";

import { useEffect, useRef } from "react";
import { createBlockedTracker, isNewUpdate, pulseDelay, type AvatarState } from "@/lib/inbox-state";

/**
 * Who and what state at a glance. The tile is the agent: its emoji (else its
 * initial) on a tint of its accent color, the same rounded square as the
 * Agents page. The outline is the chat's state, in theme colors: a dashed gray
 * (--fg-state-working) while working, a thin --fg-state-attention line when a
 * reply waits unread, and a heavier attention line plus a "!" badge when the
 * agent is blocked on the user. A working outline pulses once per agent update
 * (at most one per 6s); a blocked one pulses once when it first blocks. Never
 * on a loop, and skipped under reduced motion.
 */

const FALLBACK_COLORS = ["#d97706", "#059669", "#4f46e5", "#be185d", "#0e7490"];

export const HARNESS_NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", pi: "pi", agy: "Antigravity", shell: "Shell" };

export type { AvatarState };

const STATE_LABEL: Record<NonNullable<AvatarState>, string> = { working: "working", needs: "reply waiting", blocked: "blocked, needs you" };

/** Outline per state: color token, weight, line style. */
const RING: Record<NonNullable<AvatarState>, { color: string; width: number; style: "solid" | "dashed" }> = {
  working: { color: "var(--fg-state-working)", width: 1.5, style: "dashed" },
  needs: { color: "var(--fg-state-attention)", width: 1.5, style: "solid" },
  blocked: { color: "var(--fg-state-attention)", width: 2.5, style: "solid" },
};

/** Transparent space between the tile and its outline. */
const RING_GAP = 1.5;

type AgentLike = { id?: string; name?: string; emoji?: string; accentColor?: string } | null | undefined;

function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

/** The agent's accent color, or a stable pick from a small palette. */
export function agentColor(agent: AgentLike): string | null {
  if (!agent) return null;
  if (agent.accentColor && /^#[0-9a-f]{3,8}$/i.test(agent.accentColor)) return agent.accentColor;
  const key = agent.id || agent.name || "";
  return key ? FALLBACK_COLORS[hash(key.toLowerCase()) % FALLBACK_COLORS.length] : null;
}

/** One soft pulse on `target`; a no-op under reduced motion. */
function playPulse(target: HTMLSpanElement | null): void {
  if (!target || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  target.animate?.(
    [{ opacity: 0.75, transform: "scale(1)" }, { opacity: 0, transform: "scale(1.22)" }],
    { duration: 1400, easing: "ease-out" },
  );
}

// Shared across rows, since a chat that blocks remounts under the Blocked section.
const blockedTracker = createBlockedTracker();

/** One pulse when a chat seen in another state becomes blocked (not on first sight). */
function useBlockedPulse(target: React.RefObject<HTMLSpanElement | null>, id: string | undefined, state: AvatarState): void {
  const prev = useRef<AvatarState | undefined>(undefined);
  useEffect(() => {
    if (id) {
      if (blockedTracker.note(id, state)) playPulse(target.current);
      return;
    }
    // No id (e.g. the chat header): only changes seen by this mount count.
    const before = prev.current;
    prev.current = state;
    if (state === "blocked" && before !== undefined && before !== "blocked") playPulse(target.current);
  }, [target, id, state]);
}

/**
 * Plays one soft pulse on `target` each time `activityAt` moves forward while
 * working, at most one per PULSE_GAP_MS; an update inside the gap gets one
 * trailing pulse when the gap ends, so the last update still shows.
 */
function usePulse(target: React.RefObject<HTMLSpanElement | null>, state: AvatarState, activityAt: number | null | undefined): void {
  // undefined: not watched while working yet; null: working, no update yet.
  const prev = useRef<number | null | undefined>(undefined);
  const last = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (state !== "working") {
      // A trailing pulse from the last turn must not fire on (or swallow) the next one.
      if (timer.current) { clearTimeout(timer.current); timer.current = null; }
      prev.current = undefined;
      return;
    }
    const before = prev.current;
    prev.current = activityAt ?? (before === undefined ? null : before);
    // A pending trailing pulse already covers this update.
    if (!isNewUpdate(before, activityAt) || timer.current) return;
    const play = () => {
      timer.current = null;
      last.current = Date.now();
      playPulse(target.current);
    };
    const wait = pulseDelay(last.current, Date.now());
    if (wait === 0) play();
    else timer.current = setTimeout(play, wait);
  }, [target, state, activityAt]);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
}

export function AgentAvatar({ agent, harness, size = 28, fallbackIcon, state = null, activityAt = null, chatId }: {
  agent?: AgentLike;
  /** Shown only when there's no agent: a neutral tile with the harness initial (">_" for Shell). */
  harness?: string | null;
  size?: number;
  /** Shown in a plain bordered tile when there's no agent and no harness. */
  fallbackIcon?: React.ReactNode;
  state?: AvatarState;
  activityAt?: number | null;
  /** The chat this avatar stands for, so state changes are tracked across row remounts. */
  chatId?: string;
}) {
  const pulseRef = useRef<HTMLSpanElement>(null);
  usePulse(pulseRef, state, activityAt);
  useBlockedPulse(pulseRef, chatId, state);
  const fill = agentColor(agent);
  const radius = Math.round(size * 0.28);
  const label = [agent?.name, harness ? `${HARNESS_NAMES[harness] ?? harness} session` : null, state ? STATE_LABEL[state] : null].filter(Boolean).join(", ");

  const plain = !fill && !harness;
  const emoji = agent?.emoji?.trim();
  const shell = !fill && harness === "shell";
  const text = emoji || (shell ? ">_" : (agent?.name?.trim().charAt(0) || harness?.charAt(0) || "?").toUpperCase());
  const ring = state ? RING[state] : null;
  const ringInset = ring ? -(RING_GAP + ring.width) : 0;
  const fontSize = Math.round(size * (emoji ? 0.58 : shell ? 0.36 : 0.46));

  return (
    <span aria-label={label || undefined} className="relative flex shrink-0" role={label ? "img" : undefined} style={{ width: size, height: size }}>
      {plain ? (
        // No agent and no harness: a plain bordered tile with the fallback icon.
        <span aria-hidden className="flex h-full w-full items-center justify-center border" style={{ borderRadius: radius, borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}>
          {fallbackIcon}
        </span>
      ) : (
        <span
          aria-hidden
          className={`flex h-full w-full items-center justify-center font-semibold leading-none ${shell ? "font-mono" : ""}`}
          style={{
            borderRadius: radius,
            background: fill ? `color-mix(in oklab, ${fill} 20%, var(--fg-elevated))` : "var(--fg-elevated)",
            border: `1px solid ${fill ? `color-mix(in oklab, ${fill} 35%, transparent)` : "var(--fg-elevated-border)"}`,
            color: fill ? "var(--fg-text)" : "var(--fg-text-muted)",
            fontSize,
          }}
        >
          {text}
        </span>
      )}
      {/* The outline sits a transparent gap away from the tile, so it reads as a frame, not a border. */}
      {ring && (
        <span
          aria-hidden
          className="pointer-events-none absolute"
          style={{ inset: ringInset, border: `${ring.width}px ${ring.style} ${ring.color}`, borderRadius: radius - ringInset }}
        />
      )}
      {(state === "working" || state === "blocked") && (
        <span aria-hidden ref={pulseRef} className="agent-avatar-pulse" style={{ inset: ringInset - 1, borderRadius: radius - ringInset + 1, borderColor: ring?.color }} />
      )}
      {state === "blocked" && (
        <span
          aria-hidden
          className="absolute flex items-center justify-center rounded-full font-bold leading-none"
          style={{ top: -5, right: -5, width: 12, height: 12, fontSize: 9, color: "var(--fg-state-attention-text)", background: "var(--fg-state-attention)", boxShadow: "0 0 0 2px var(--fg-panel)" }}
        >
          !
        </span>
      )}
    </span>
  );
}
