"use client";

import { useState } from "react";

import type { SessionContext } from "@/lib/sessions/herdr";

export type { SessionContext };

/** A reading the meter can show: a harness session's, or a plain chat's preflight estimate (`chat`). */
export type ContextReading = Omit<SessionContext, "source"> & { source: SessionContext["source"] | "chat" };

export function compactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(n);
}

/** Context nearly full: the composer nudges toward /clear or /compact. */
export function contextNearlyFull(ctx: ContextReading | null | undefined): boolean {
  return ctx?.pct != null && ctx.pct >= 90;
}

function tone(pct: number | null): string {
  if (pct == null) return "var(--fg-text-muted)";
  if (pct >= 90) return "var(--fg-error-text)";
  if (pct >= 80) return "var(--fg-status-warn-text)";
  return "var(--fg-text-muted)";
}

/** One line of detail: "Context 7% used · 71,104 of 1,000,000 tokens". */
export function contextDetail(ctx: ContextReading): string {
  const parts: string[] = [];
  if (ctx.pct != null) parts.push(`Context ${ctx.pct}% used`);
  if (ctx.tokens != null) parts.push(ctx.window ? `${ctx.tokens.toLocaleString("en-US")} of ${ctx.window.toLocaleString("en-US")} tokens` : `${ctx.tokens.toLocaleString("en-US")} tokens`);
  return parts.join(" · ");
}

/** A short bar that fills with context use, plus "7% · 71k". Tap shows the exact numbers. */
export function ContextMeter({ context }: { context: ContextReading | null | undefined }) {
  const [open, setOpen] = useState(false);
  if (!context || (context.pct == null && context.tokens == null)) return null;
  const est = context.source === "screen" ? "" : "~";
  const label = [
    context.pct != null ? `${est}${context.pct}%` : null,
    context.tokens != null ? `${context.pct == null ? est : ""}${compactTokens(context.tokens)}` : null,
  ].filter(Boolean).join(" · ");
  const detail = contextDetail(context);
  const color = tone(context.pct);
  const fill = context.pct != null ? Math.max(0, Math.min(100, context.pct)) : 0;
  return (
    <button
      aria-label={detail}
      className="flex min-w-0 shrink items-center gap-2 rounded px-1 py-1 text-xs tabular-nums transition hover:opacity-80"
      onClick={() => setOpen((o) => !o)}
      style={{ color }}
      title={detail}
      type="button"
    >
      {context.pct != null && (
        <span aria-hidden="true" className="relative h-1 w-6 shrink-0 overflow-hidden rounded-full" style={{ background: "var(--fg-panel-border)" }}>
          <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${Math.max(fill, 4)}%`, background: "currentColor" }} />
        </span>
      )}
      <span className="truncate">{open ? detail : label}</span>
    </button>
  );
}
