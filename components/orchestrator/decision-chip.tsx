"use client";

import type { ParsedDecisionBlock, ParsedResolveBlock } from "@/lib/orchestrator/parser";

export const FOCUS_DECISION_EVENT = "agents:focus-decision";

export function dispatchFocusDecision(detail: { id?: string; sourceKey?: string; seq?: number }) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(FOCUS_DECISION_EVENT, { detail }));
}

/** Compact inline chip replacing a raw ```decision fence in chat so threads stay calm. */
export function DecisionInlineChip({ spec }: { spec: ParsedDecisionBlock }) {
  const rec = spec.recommendedIndex !== null ? spec.options[spec.recommendedIndex] : null;
  const high = spec.priority === "high" || spec.reversibility === "irreversible";
  return (
    <button
      className="my-2 flex w-full items-center justify-between gap-2.5 rounded-xl border px-3 py-2 text-left text-xs transition hover:opacity-90"
      onClick={() => dispatchFocusDecision({ sourceKey: spec.sourceKey })}
      style={{
        background: "var(--fg-accent-subtle-bg)",
        borderColor: high ? "var(--fg-state-attention)" : "var(--fg-accent-subtle-border)",
        color: "var(--fg-text)",
      }}
      title="Open this decision in the Decisions workspace panel"
      type="button"
    >
      <span className="flex min-w-0 items-center gap-2">
        <span
          className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide"
          style={high
            ? { background: "var(--fg-state-attention)", color: "var(--fg-state-attention-text)" }
            : { background: "var(--fg-accent-badge-bg)", color: "var(--fg-accent-badge-text)" }}
        >
          {spec.kind === "action" ? "To do" : "Decision"}
        </span>
        <span className="min-w-0">
          <span className="block truncate font-semibold" style={{ color: "var(--fg-text)" }}>{spec.title}</span>
          {spec.kind === "action" ? (
            <span className="block truncate text-[11px]" style={{ color: "var(--fg-text-muted)" }}>
              {spec.steps.length ? `${spec.steps.length} step${spec.steps.length === 1 ? "" : "s"} for you` : "A task for you"}
            </span>
          ) : rec && (
            <span className="block truncate text-[11px]" style={{ color: "var(--fg-text-muted)" }}>
              Rec: {rec.label}
            </span>
          )}
        </span>
      </span>
      <span className="shrink-0 text-[11px] font-semibold" style={{ color: "var(--fg-accent-subtle-text)" }}>
        Open →
      </span>
    </button>
  );
}

/** Compact inline chip for a ```decision-resolve fence confirming a decision was archived from chat. */
export function DecisionResolveInlineChip({ spec }: { spec: ParsedResolveBlock }) {
  const refLabel = spec.seq ? `#${spec.seq}` : spec.sourceKey || spec.id || "";
  return (
    <button
      className="my-1.5 inline-flex max-w-full items-center gap-2 rounded-lg border px-2.5 py-1 text-left text-[11px] transition hover:opacity-80"
      onClick={() => dispatchFocusDecision({ id: spec.id ?? undefined, sourceKey: spec.sourceKey ?? undefined, seq: spec.seq ?? undefined })}
      style={{
        background: "var(--fg-tool-bg)",
        borderColor: "var(--fg-elevated-border)",
        color: "var(--fg-text-muted)",
      }}
      type="button"
    >
      <span style={{ color: "var(--fg-accent)" }}>✓</span>
      <span className="truncate">
        Archived decision {refLabel}
        {spec.chosenLabel ? ` → ${spec.chosenLabel}` : ""}
      </span>
    </button>
  );
}
