"use client";

import { useCallback, useEffect, useState } from "react";

type DebugPanelProps = {
  currentUser?: { email: string; role: string } | null;
  threadId: string;
  refreshKey?: number;
};

type UsageSummary = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  lastUpdated: string | null;
};

type PromptDebug = {
  sections: Array<{
    label: string;
    charCount: number;
    estimatedTokens: number;
    cached: boolean;
    preview: string;
  }>;
  totalChars: number;
  totalEstimatedTokens: number;
};

// Module-level cache, keyed by threadId. Survives DebugPanel unmount/remount
// so that tabbing away and back shows the previous data immediately while
// fresh data loads in the background (stale-while-revalidate). The panel is
// gated by `centerView === "debug"` in brew-chat-workspace, so React fully
// unmounts component state on every visit — local useState alone can't keep
// the prior view visible across remounts.
type DebugCacheEntry = {
  summary: UsageSummary | null;
  promptDebug: PromptDebug | null;
  fullSections: string[];
};
const debugCache = new Map<string, DebugCacheEntry>();

export function DebugPanel({ currentUser, threadId, refreshKey }: DebugPanelProps) {
  const cached = threadId ? debugCache.get(threadId) : undefined;
  const [summary, setSummary] = useState<UsageSummary | null>(cached?.summary ?? null);
  const [promptDebug, setPromptDebug] = useState<PromptDebug | null>(cached?.promptDebug ?? null);
  const [fullSections, setFullSections] = useState<string[]>(cached?.fullSections ?? []);
  const [showFullPrompt, setShowFullPrompt] = useState<number | null>(null);

  const loadDebugData = useCallback(async () => {
    if (!threadId) {
      setSummary(null);
      setPromptDebug(null);
      setFullSections([]);
      return;
    }
    try {
      const [usageRes, promptRes] = await Promise.all([
        fetch(`/api/debug/usage?threadId=${threadId}`),
        fetch(`/api/debug/prompt?threadId=${threadId}`),
      ]);
      // Stage new values locally so we only swap state (and the cache entry)
      // once both fetches resolve — keeps the prior view visible until the
      // fresh data is fully in hand.
      let nextSummary: UsageSummary | null = debugCache.get(threadId)?.summary ?? null;
      let nextPromptDebug: PromptDebug | null = debugCache.get(threadId)?.promptDebug ?? null;
      let nextFullSections: string[] = debugCache.get(threadId)?.fullSections ?? [];
      if (usageRes.ok) {
        const usageData = await usageRes.json();
        nextSummary = usageData.summary || null;
      }
      if (promptRes.ok) {
        const promptData = await promptRes.json();
        nextPromptDebug = promptData.debug || null;
        nextFullSections = promptData.fullSections || [];
      }
      setSummary(nextSummary);
      setPromptDebug(nextPromptDebug);
      setFullSections(nextFullSections);
      debugCache.set(threadId, {
        summary: nextSummary,
        promptDebug: nextPromptDebug,
        fullSections: nextFullSections,
      });
    } catch {
      // leave current values in place on transient failures
    }
  }, [threadId]);

  useEffect(() => {
    loadDebugData();
  }, [loadDebugData, refreshKey]);

  const cachePct =
    summary && summary.inputTokens > 0 && summary.cacheReadTokens > 0
      ? Math.round((summary.cacheReadTokens / summary.inputTokens) * 100)
      : 0;

  return (
    // `min-h-0` + `overflow-y-auto` so the panel can scroll vertically when
    // an expanded section pushes content past the viewport (the parent
    // <section> in brew-chat-workspace is `flex flex-col overflow-hidden`,
    // which otherwise traps the overflow and prevents the page from
    // scrolling down to reveal the expanded textarea).
    // `min-w-0` keeps the panel from expanding horizontally when an inner
    // <pre> contains long unbreakable content; combined with `overflow-x:auto`
    // on the <pre> below, the outer box width stays stable while inner
    // content wraps or scrolls within.
    <div className="mx-auto flex h-full min-h-0 w-full min-w-0 max-w-2xl flex-col gap-6 overflow-y-auto p-6">
      <div className="shrink-0">
        <h2 className="text-lg font-semibold" style={{ color: "var(--fg-text)" }}>Debug</h2>
        <p className="mt-1 text-xs" style={{ color: "var(--fg-text-dim)" }}>
          Thread-level usage totals and current prompt structure.
        </p>
      </div>

      <section className="min-w-0 rounded-xl border p-4" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
        <h3 className="mb-3 text-xs font-semibold uppercase tracking-widest" style={{ color: "var(--fg-text-muted)" }}>
          Session Token Usage
        </h3>
        <div className="grid grid-cols-2 gap-3 text-sm">
          <Stat label="Input tokens" value={summary ? summary.inputTokens.toLocaleString() : "0"} />
          <Stat label="Output tokens" value={summary ? summary.outputTokens.toLocaleString() : "0"} />
          <Stat label="Cache reads" value={summary ? summary.cacheReadTokens.toLocaleString() : "0"} highlight={(summary?.cacheReadTokens || 0) > 0} />
          <Stat label="Cache writes" value={summary ? summary.cacheWriteTokens.toLocaleString() : "0"} />
        </div>
        <div className="mt-3 flex items-center gap-2">
          <div className="h-1.5 flex-1 overflow-hidden rounded-full" style={{ background: "var(--fg-panel-border)" }}>
            <div className="h-full rounded-full" style={{ width: `${cachePct}%`, background: cachePct > 0 ? "var(--fg-accent)" : "transparent" }} />
          </div>
          <span className="text-xs tabular-nums" style={{ color: cachePct > 0 ? "var(--fg-accent)" : "var(--fg-text-dim)" }}>
            {summary && summary.inputTokens > 0 ? `${cachePct}% cached` : "cache n/a"}
          </span>
        </div>
        <p className="mt-3 text-xs" style={{ color: "var(--fg-text-dim)" }}>
          Last updated: {summary?.lastUpdated ? new Date(summary.lastUpdated).toLocaleString() : "No usage yet"}
        </p>
      </section>

      <section className="min-w-0 rounded-xl border p-4" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
        <h3 className="mb-3 text-xs font-semibold uppercase tracking-widest" style={{ color: "var(--fg-text-muted)" }}>
          System Prompt Structure
        </h3>
        {promptDebug ? (
          <div className="min-w-0 space-y-2">
            {promptDebug.sections.map((section, index) => (
              <div key={`${section.label}-${index}`} className="min-w-0">
                <button
                  className="flex w-full min-w-0 items-center gap-2 rounded-lg px-3 py-2 text-left text-xs transition hover:opacity-80"
                  onClick={() => setShowFullPrompt(showFullPrompt === index ? null : index)}
                  style={{ background: "var(--fg-panel)", color: "var(--fg-text-secondary)" }}
                  type="button"
                >
                  <span className="inline-block shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold" style={{ background: section.cached ? "var(--fg-accent)" : "var(--fg-panel-border)", color: section.cached ? "var(--fg-accent-text)" : undefined }}>
                    {section.cached ? "CACHED" : "VOLATILE"}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-medium">{section.label}</span>
                  <span className="shrink-0 tabular-nums" style={{ color: "var(--fg-text-dim)" }}>
                    ~{section.estimatedTokens.toLocaleString()} tok
                  </span>
                </button>
                {showFullPrompt === index && fullSections[index] && (
                  <pre
                    className="mt-1 max-h-64 w-full min-w-0 max-w-full overflow-auto rounded-lg border p-3 text-[11px] leading-5"
                    style={{ background: "var(--fg-page-bg)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-muted)", whiteSpace: "pre-wrap", wordBreak: "break-word", overflowWrap: "anywhere" }}
                  >
                    {fullSections[index]}
                  </pre>
                )}
              </div>
            ))}
            <div className="mt-2 flex items-center justify-between border-t pt-2 text-xs" style={{ borderColor: "var(--fg-panel-border)" }}>
              <span style={{ color: "var(--fg-text-muted)" }}>Total system prompt</span>
              <span className="font-medium tabular-nums" style={{ color: "var(--fg-text-secondary)" }}>
                ~{promptDebug.totalEstimatedTokens.toLocaleString()} tokens ({promptDebug.totalChars.toLocaleString()} chars)
              </span>
            </div>
          </div>
        ) : (
          <div className="text-xs" style={{ color: "var(--fg-text-dim)" }}>No prompt data available.</div>
        )}
      </section>

      <div className="text-xs leading-5" style={{ color: "var(--fg-text-dim)" }}>
        <p>User: {currentUser?.email || "unknown"} ({currentUser?.role || "unknown"})</p>
        <p>Thread: {threadId || "none selected"}</p>
      </div>
    </div>
  );
}

function Stat({ label, value, highlight }: { label: string; value: string; highlight?: boolean }) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-widest" style={{ color: "var(--fg-text-dim)" }}>{label}</div>
      <div className="mt-0.5 text-base font-semibold tabular-nums" style={{ color: highlight ? "var(--fg-accent)" : "var(--fg-text-secondary)" }}>{value}</div>
    </div>
  );
}
