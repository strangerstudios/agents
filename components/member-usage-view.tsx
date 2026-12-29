"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  MemberClaudeQuota,
  MemberSharedQuotaCard,
  MemberUsageSnapshot,
  PaceLevel,
  RelativePoolSeries,
} from "@/lib/member-usage";
import { AppUsageTable, compactTokens, formatReset, meterColor, relativeAge, shortDayLabel, totalUsageTokens } from "@/components/usage-shared";

const PACE_STYLE: Record<PaceLevel, { label: string; color: string }> = {
  quiet: { label: "Quiet", color: "#10b981" },
  normal: { label: "Normal", color: "#3b82f6" },
  busy: { label: "Busy", color: "#f59e0b" },
  heavy: { label: "Heavy", color: "#ef4444" },
};

function MeterRows({
  meters,
  accentColor,
}: {
  meters: Array<{ label: string; pct: number | null; resets_at: string | null; prefix?: string }>;
  accentColor: string;
}) {
  return (
    <div className="mt-2.5 space-y-2">
      {meters.map((m) => {
        const reset = formatReset(m.resets_at);
        const width = m.pct === null ? 0 : Math.min(100, Math.max(0, m.pct));
        return (
          <div key={m.label}>
            <div className="flex items-center justify-between text-[11px]">
              <span style={{ color: "var(--fg-text-muted)" }}>{m.label}</span>
              <span className="flex items-center gap-2">
                <span className="text-[10px]" style={{ color: "var(--fg-text-dim)" }} title={reset.title || undefined}>
                  {reset.text}
                </span>
                <span className="font-mono font-semibold" style={{ color: "var(--fg-text)" }}>
                  {m.pct === null ? "—" : `${m.prefix ?? ""}${Math.round(m.pct)}%`}
                </span>
              </span>
            </div>
            <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full" style={{ background: "var(--fg-panel-border)" }}>
              <div className="h-full rounded-full" style={{ width: `${width}%`, background: meterColor(m.pct, accentColor) }} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

function PersonalClaudeCard({
  claude,
  onOpenSettings,
}: {
  claude: MemberClaudeQuota;
  onOpenSettings: () => void;
}) {
  if (!claude.connected && !claude.featureEnabled) return null;

  if (!claude.connected) {
    return (
      <div className="rounded-lg border p-3.5" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-xs font-semibold" style={{ color: "var(--fg-text)" }}>
              <span className="h-2.5 w-2.5 rounded-full" style={{ background: "#f97316" }} />
              Your Claude Account
            </div>
            <p className="text-xs" style={{ color: "var(--fg-text-muted)" }}>
              Connect your Claude account to track your 5-hour and weekly usage here.
            </p>
          </div>
          <button
            className="rounded-md border px-3 py-1.5 text-xs font-medium transition hover:opacity-80"
            onClick={onOpenSettings}
            style={{ borderColor: "var(--fg-accent)", background: "var(--fg-accent-subtle-bg)", color: "var(--fg-accent)" }}
            type="button"
          >
            Connect in Settings
          </button>
        </div>
      </div>
    );
  }

  const meters: Array<{ label: string; pct: number | null; resets_at: string | null }> = [
    { label: "5-hour rolling", pct: claude.five_hour_pct, resets_at: claude.five_hour_resets_at },
    { label: "Weekly", pct: claude.weekly_pct, resets_at: claude.weekly_resets_at },
    ...claude.scoped.map((s) => ({ label: s.name, pct: s.pct, resets_at: s.resets_at })),
  ];
  if (claude.overage?.enabled && claude.overage.pct !== null) {
    meters.push({ label: "Extra usage", pct: claude.overage.pct, resets_at: null });
  }

  return (
    <div className="rounded-lg border p-3.5" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold" style={{ color: "var(--fg-text)" }}>
          <span className="h-2.5 w-2.5 rounded-full" style={{ background: "#f97316" }} />
          Your Claude Account
        </div>
        {claude.plan && (
          <span className="text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
            {claude.plan}
          </span>
        )}
      </div>

      <MeterRows accentColor="#f97316" meters={meters} />

      {claude.stale && !claude.error && (
        <div className="mt-2.5 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>Showing cached quota</div>
      )}

      {claude.error && (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px]" style={{ color: "#f59e0b" }}>
          <span>⚠ {claude.error}</span>
          {claude.error === "Reconnect your Claude account in Settings" && (
            <button
              className="underline hover:opacity-80"
              onClick={onOpenSettings}
              type="button"
            >
              Open Settings
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function SharedQuotaCard({ card }: { card: MemberSharedQuotaCard }) {
  return (
    <div className="rounded-lg border p-3" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold" style={{ color: "var(--fg-text)" }}>
          <span className="h-2.5 w-2.5 rounded-full" style={{ background: card.color }} />
          {card.label}
        </div>
        {card.plan && (
          <span className="max-w-[140px] truncate text-[10px]" style={{ color: "var(--fg-text-dim)" }} title={card.plan}>
            {card.plan}
          </span>
        )}
      </div>

      <MeterRows
        accentColor={card.color}
        meters={card.meters.map((m) => ({
          label: m.label,
          pct: m.pct,
          resets_at: m.resets_at,
          prefix: m.estimated ? "~" : undefined,
        }))}
      />

      {card.asOf && (
        <div className="mt-2 text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
          Checked {relativeAge(card.asOf)}
        </div>
      )}
    </div>
  );
}

function RelativePoolCard({ pool }: { pool: RelativePoolSeries }) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const paceMeta = pool.paceLevel ? PACE_STYLE[pool.paceLevel] : null;
  const chartHeight = 92;

  return (
    <div className="rounded-lg border p-3.5 space-y-3" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold" style={{ color: "var(--fg-text)" }}>
          <span className="h-2.5 w-2.5 rounded-full" style={{ background: pool.color }} />
          {pool.label}
        </div>

        <div className="flex items-center gap-2 text-[11px]">
          {hoveredIdx !== null && pool.days[hoveredIdx] ? (
            <span className="font-medium" style={{ color: "var(--fg-text)" }}>
              {shortDayLabel(pool.days[hoveredIdx], false)}:{" "}
              {pool.normalized[hoveredIdx] === null ? "no data" : `${pool.normalized[hoveredIdx]}% of peak`}
            </span>
          ) : paceMeta && pool.paceRatio !== null ? (
            <span
              className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium"
              style={{ borderColor: paceMeta.color, color: paceMeta.color }}
            >
              <span>{paceMeta.label}</span>
              <span className="font-mono">· {pool.paceRatio}× vs 7d avg</span>
            </span>
          ) : (
            <span className="text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
              Relative to {pool.days.length}d peak
            </span>
          )}
        </div>
      </div>

      {/* Dimensionless relative daily bars (0-100% of period peak) */}
      <div
        className="flex items-end gap-1 rounded-md border px-2 pt-3 pb-1.5"
        style={{ height: chartHeight + 24, borderColor: "var(--fg-panel-border)", background: "var(--fg-panel)" }}
      >
        {pool.days.map((day, idx) => {
          const pct = pool.normalized[idx];
          const isHover = hoveredIdx === idx;
          const showLabel = pool.days.length <= 14 || idx % 5 === 0 || idx === pool.days.length - 1;
          const barPx = pct === null || pct === 0 ? 0 : Math.max(3, Math.round((pct / 100) * (chartHeight - 10)));
          return (
            <div
              key={day}
              className="group relative flex h-full min-w-0 flex-1 flex-col items-center justify-end"
              onMouseEnter={() => setHoveredIdx(idx)}
              onMouseLeave={() => setHoveredIdx((cur) => (cur === idx ? null : cur))}
            >
              <div className="flex w-full flex-1 flex-col justify-end items-center">
                <div
                  className="w-full max-w-[24px] rounded-t-sm transition-opacity"
                  style={{
                    height: `${barPx}px`,
                    background: pool.color,
                    opacity: isHover ? 1 : 0.78,
                  }}
                  title={pct === null ? `${shortDayLabel(day, false)}: no data` : `${shortDayLabel(day, false)} · ${pct}% of peak`}
                />
              </div>
              <div className="mt-1 h-3 text-[9px] leading-none whitespace-nowrap" style={{ color: isHover ? "var(--fg-text)" : "var(--fg-text-dim)" }}>
                {showLabel ? shortDayLabel(day, pool.days.length <= 7) : ""}
              </div>
            </div>
          );
        })}
      </div>

      {pool.topModels.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
          <span style={{ color: "var(--fg-text-dim)" }}>Model mix:</span>
          {pool.topModels.map((m) => (
            <span
              key={m.model}
              className="inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono"
              style={{ borderColor: "var(--fg-panel-border)", background: "var(--fg-panel)", color: "var(--fg-text-muted)" }}
            >
              <span className="max-w-[180px] truncate">{m.model}</span>
              <span style={{ color: "var(--fg-text)" }}>{m.sharePct}%</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function MyActivityTab({
  myActivity,
  onPeriodChange,
}: {
  myActivity: MemberUsageSnapshot["myActivity"];
  onPeriodChange: (period: 1 | 7 | 30) => void;
}) {
  const maxDailyTokens = Math.max(1, ...myActivity.daily.tokens);
  const hasDailyBars = myActivity.periodDays > 1 && myActivity.daily.tokens.some((t) => t > 0);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="text-2xl font-semibold" style={{ color: "var(--fg-text)" }}>
            {totalUsageTokens(myActivity.totals).toLocaleString()}
          </div>
          <div className="mt-1 text-xs" style={{ color: "var(--fg-text-muted)" }}>
            {myActivity.totals.calls.toLocaleString()} in-app measured responses
          </div>
          <div className="mt-1 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
            Covers your own built-in chats. Claude Code, Codex, and pi sessions appear under provider quotas.
          </div>
        </div>
        <select
          className="rounded border bg-transparent px-3 py-1.5 text-xs outline-none"
          onChange={(e) => onPeriodChange(Number(e.target.value) as 1 | 7 | 30)}
          style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
          value={myActivity.periodDays}
        >
          <option value={1}>Past 1 day</option>
          <option value={7}>Past 7 days</option>
          <option value={30}>Past 30 days</option>
        </select>
      </div>

      {hasDailyBars && (
        <div
          className="flex items-end gap-1 rounded-lg border px-2.5 pt-3 pb-1.5"
          style={{ height: 96, borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}
        >
          {myActivity.daily.days.map((day, idx) => {
            const tokens = myActivity.daily.tokens[idx] ?? 0;
            const calls = myActivity.daily.calls[idx] ?? 0;
            const barPx = tokens > 0 ? Math.max(3, Math.round((tokens / maxDailyTokens) * 56)) : 0;
            const showLabel = myActivity.daily.days.length <= 14 || idx % 5 === 0 || idx === myActivity.daily.days.length - 1;
            return (
              <div key={day} className="flex h-full min-w-0 flex-1 flex-col items-center justify-end">
                <div className="flex w-full flex-1 items-end justify-center">
                  <div
                    className="w-full max-w-[22px] rounded-t-sm"
                    style={{ height: `${barPx}px`, background: "var(--fg-accent)", opacity: 0.85 }}
                    title={`${shortDayLabel(day, false)}: ${compactTokens(tokens)} tokens (${calls} responses)`}
                  />
                </div>
                <div className="mt-1 h-3 text-[9px] leading-none whitespace-nowrap" style={{ color: "var(--fg-text-dim)" }}>
                  {showLabel ? shortDayLabel(day, myActivity.daily.days.length <= 7) : ""}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <AppUsageTable totals={myActivity.totals} rows={myActivity.byModel} />
    </div>
  );
}

export function MemberUsageView({
  onOpenSettings,
  onSnapshot,
}: {
  onOpenSettings: () => void;
  onSnapshot?: (snapshot: MemberUsageSnapshot) => void;
}) {
  const [tab, setTab] = useState<"overview" | "activity">("overview");
  const [days, setDays] = useState<7 | 14 | 30>(7);
  const [periodDays, setPeriodDays] = useState<1 | 7 | 30>(7);
  const [snapshot, setSnapshot] = useState<MemberUsageSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const onSnapshotRef = useRef(onSnapshot);
  onSnapshotRef.current = onSnapshot;

  const load = useCallback(async (targetDays: 7 | 14 | 30, targetPeriod: 1 | 7 | 30, force = false) => {
    if (force) setRefreshing(true);
    else setLoading(true);
    try {
      const res = force
        ? await fetch("/api/usage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ days: targetDays, period: targetPeriod }),
            cache: "no-store",
          })
        : await fetch(`/api/usage?days=${targetDays}&period=${targetPeriod}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { snapshot: MemberUsageSnapshot };
      setSnapshot(json.snapshot);
      onSnapshotRef.current?.(json.snapshot);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load usage");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load(days, periodDays, false);
  }, [days, periodDays, load]);

  const claudeVisible = Boolean(snapshot?.claude && (snapshot.claude.connected || snapshot.claude.featureEnabled));
  const hasOverviewCards =
    claudeVisible ||
    (snapshot?.sharedQuotas.length ?? 0) > 0 ||
    (snapshot?.relativePools.length ?? 0) > 0;

  return (
    <div className="flex-1 overflow-y-auto px-5 py-5">
      <div className="mx-auto max-w-5xl space-y-4">
        {/* Tabs + controls */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2.5" style={{ borderColor: "var(--fg-elevated-border)" }}>
          <div className="flex items-center gap-1">
            {([
              ["overview", "Overview"],
              ["activity", "My Activity"],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                className="rounded-md px-2.5 py-1.5 text-xs font-medium transition"
                onClick={() => setTab(id)}
                style={{
                  background: tab === id ? "var(--fg-accent-subtle-bg)" : "transparent",
                  color: tab === id ? "var(--fg-accent)" : "var(--fg-text-muted)",
                }}
                type="button"
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1.5">
            {tab === "overview" && ([7, 14, 30] as const).map((d) => (
              <button
                key={d}
                className="rounded border px-2 py-1 text-[11px] transition"
                onClick={() => setDays(d)}
                style={{
                  borderColor: days === d ? "var(--fg-accent)" : "var(--fg-elevated-border)",
                  background: days === d ? "var(--fg-accent-subtle-bg)" : "var(--fg-elevated)",
                  color: days === d ? "var(--fg-accent)" : "var(--fg-text-muted)",
                }}
                type="button"
              >
                {d}d
              </button>
            ))}
            <button
              className="rounded border px-2 py-1 text-[11px] transition hover:opacity-80"
              disabled={refreshing}
              onClick={() => void load(days, periodDays, true)}
              style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text)" }}
              title="Refresh your personal Claude quota (shared meters update every 5m)"
              type="button"
            >
              {refreshing ? "Refreshing…" : "↻ Refresh Claude"}
            </button>
          </div>
        </div>

        {error && (
          <div className="rounded-lg border px-3 py-2 text-xs" style={{ borderColor: "#f59e0b", color: "var(--fg-text)" }}>
            {error}
          </div>
        )}

        {loading && !snapshot && (
          <div className="py-8 text-center text-xs" style={{ color: "var(--fg-text-dim)" }}>
            Loading usage…
          </div>
        )}

        {tab === "overview" && snapshot && (
          <div className="space-y-5">
            {snapshot.claude && (
              <PersonalClaudeCard claude={snapshot.claude} onOpenSettings={onOpenSettings} />
            )}

            {snapshot.sharedQuotas.length > 0 && (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <h4 className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>
                    Shared Model Quotas
                  </h4>
                  <span className="text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
                    Updated {relativeAge(snapshot.generated_at)}{snapshot.cached ? " (cached)" : ""}
                  </span>
                </div>
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {snapshot.sharedQuotas.map((card) => (
                    <SharedQuotaCard key={card.id} card={card} />
                  ))}
                </div>
              </div>
            )}

            {snapshot.relativePools.length > 0 && (
              <div className="space-y-2">
                <h4 className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>
                  Shared Pools — Relative Pace
                </h4>
                <div className="space-y-2.5">
                  {snapshot.relativePools.map((pool) => (
                    <RelativePoolCard key={pool.key} pool={pool} />
                  ))}
                </div>
              </div>
            )}

            {!hasOverviewCards && (
              <div className="rounded-lg border p-5 text-center space-y-2" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
                <div className="text-xs font-medium" style={{ color: "var(--fg-text)" }}>
                  No quota or pool meters are visible right now.
                </div>
                <p className="text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
                  Check the My Activity tab for your in-app chat token usage, or ask an admin to enable shared providers.
                </p>
              </div>
            )}
          </div>
        )}

        {tab === "activity" && snapshot && (
          <MyActivityTab
            myActivity={snapshot.myActivity}
            onPeriodChange={(p) => setPeriodDays(p)}
          />
        )}
      </div>
    </div>
  );
}
