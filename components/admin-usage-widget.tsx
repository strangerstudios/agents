"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type {
  GoogleUsageSummary,
  ProviderId,
  UsageDashboardConfig,
  UsageSecretMeta,
  UsageSecretName,
  UsageSnapshot,
} from "@/lib/admin-usage";

export type UsageApiPayload = {
  snapshot: UsageSnapshot;
  config: UsageDashboardConfig;
  secretsMeta: Record<UsageSecretName, UsageSecretMeta>;
};

export type AppUsageSummary = {
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

const PROVIDER_META: Record<ProviderId, { label: string; color: string; subKind?: string }> = {
  claude: { label: "Claude", color: "#f97316", subKind: "Weekly + 5h OAuth" },
  codex: { label: "Codex", color: "#22c55e", subKind: "Weekly + 5h session logs" },
  google: { label: "Google", color: "#3b82f6", subKind: "Weekly + 5h (Antigravity quota + Gemini)" },
  grok: { label: "Grok", color: "#06b6d4", subKind: "Monthly + weekly credits" },
  kimi: { label: "Kimi", color: "#ec4899", subKind: "Weekly + 5h quota" },
  openrouter: { label: "OpenRouter", color: "#8b5cf6", subKind: "API credits & daily spend" },
  anthropic_api: { label: "Anthropic API", color: "#eab308", subKind: "Org cost report" },
  openai_api: { label: "OpenAI API", color: "#10b981", subKind: "Org costs API" },
};

const SECRET_FIELDS: Array<{ key: UsageSecretName; label: string; envName: string; hint: string }> = [
  { key: "openrouter_api_key", label: "OpenRouter API Key(s)", envName: "OPENROUTER_API_KEY", hint: "Comma-separated for multiple accounts; reads credit balance & delta spend." },
  { key: "openrouter_provisioning_key", label: "OpenRouter Provisioning Key(s)", envName: "OPENROUTER_PROVISIONING_KEY", hint: "Enables exact daily activity & per-model breakdown." },
  { key: "anthropic_admin_key", label: "Anthropic Admin Key(s)", envName: "ANTHROPIC_ADMIN_KEY", hint: "Reads /v1/organizations/cost_report." },
  { key: "openai_admin_key", label: "OpenAI Admin Key(s)", envName: "OPENAI_ADMIN_KEY", hint: "Reads /v1/organization/costs." },
];

function money(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "—";
  return `$${val.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function compactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function formatReset(iso: string | null | undefined): { text: string; title: string } {
  if (!iso) return { text: "resets —", title: "" };
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return { text: "resets —", title: "" };
  const exact = new Date(ts).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const sec = Math.floor((ts - Date.now()) / 1000);
  if (sec <= 0) return { text: "resets soon", title: exact };
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return { text: `resets in ${d}d ${h}h`, title: exact };
  if (h > 0) return { text: `resets in ${h}h ${m}m`, title: exact };
  return { text: `resets in ${Math.max(1, m)}m`, title: exact };
}

function meterColor(pct: number | null | undefined, fallback = "#10b981"): string {
  if (pct === null || pct === undefined) return fallback;
  if (pct > 85) return "#ef4444";
  if (pct >= 60) return "#f59e0b";
  return "#10b981";
}

function shortDayLabel(isoDay: string, compact: boolean): string {
  const dt = new Date(`${isoDay}T12:00:00Z`);
  if (Number.isNaN(dt.getTime())) return isoDay.slice(5);
  return compact
    ? dt.toLocaleDateString([], { weekday: "short", timeZone: "UTC" })
    : dt.toLocaleDateString([], { month: "short", day: "numeric", timeZone: "UTC" });
}

function relativeAge(iso: string | null | undefined): string {
  if (!iso) return "";
  const diffMin = Math.floor((Date.now() - Date.parse(iso)) / 60000);
  if (!Number.isFinite(diffMin) || diffMin < 1) return "just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  return `${Math.floor(diffMin / 60)}h ago`;
}

// ── Shared Stacked Daily Cost Bar Chart (instant hover tooltip) ─────────

function DailySpendChart({
  days,
  totalsByDay,
  series,
  dailyBudget,
  compact = false,
}: {
  days: string[];
  totalsByDay: number[];
  series: UsageSnapshot["daily"]["series"];
  dailyBudget: number | null;
  compact?: boolean;
}) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const realSeries = useMemo(() => Object.values(series).filter((s) => s.kind === "real"), [series]);
  const maxVal = Math.max(0.01, ...totalsByDay, dailyBudget ?? 0);
  const chartHeight = compact ? 76 : 132;
  const budgetPct = dailyBudget && dailyBudget > 0 ? Math.min(100, (dailyBudget / maxVal) * 100) : null;

  const hoveredDay = hoveredIdx !== null ? days[hoveredIdx] : null;
  const hoveredBreakdown = useMemo(() => {
    if (hoveredIdx === null) return [];
    return Object.values(series)
      .map((s) => ({ label: s.label, color: s.color, value: s.usd[hoveredIdx] ?? null, included: s.kind === "included_credits" }))
      .filter((x) => x.value !== null && x.value > 0);
  }, [hoveredIdx, series]);

  return (
    <div className="relative">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
        <div className="flex flex-wrap items-center gap-2.5">
          {realSeries.map((s) => (
            <span key={s.key} className="inline-flex items-center gap-1">
              <span className="inline-block h-2 w-2 rounded-sm" style={{ background: s.color }} />
              {s.label}
            </span>
          ))}
        </div>
        {hoveredIdx !== null && hoveredDay ? (
          <span className="font-medium" style={{ color: "var(--fg-text)" }}>
            {shortDayLabel(hoveredDay, false)}: {money(totalsByDay[hoveredIdx])}
          </span>
        ) : (
          <span>Peak {money(Math.max(0, ...totalsByDay))}</span>
        )}
      </div>

      <div
        className="relative flex items-end gap-1 rounded-md border px-2 pt-3 pb-1.5"
        style={{ height: chartHeight + 28, borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}
      >
        {budgetPct !== null && (
          <div
            className="pointer-events-none absolute right-2 left-2 border-t border-dashed"
            style={{ bottom: `${22 + (budgetPct / 100) * (chartHeight - 8)}px`, borderColor: "#f59e0b" }}
            title={`Daily target: ${money(dailyBudget)}`}
          />
        )}
        {days.map((day, idx) => {
          const total = totalsByDay[idx] ?? 0;
          const isHover = hoveredIdx === idx;
          const showLabel = compact || days.length <= 14 || idx % 5 === 0 || idx === days.length - 1;
          return (
            <div
              key={day}
              className="group relative flex h-full min-w-0 flex-1 flex-col items-center justify-end"
              onMouseEnter={() => setHoveredIdx(idx)}
              onMouseLeave={() => setHoveredIdx((cur) => (cur === idx ? null : cur))}
            >
              <div className="flex w-full flex-1 flex-col-reverse items-center justify-start gap-px">
                {realSeries.map((s) => {
                  const val = s.usd[idx];
                  if (val === null || val <= 0) return null;
                  const pct = Math.max(3, (val / maxVal) * 100);
                  return (
                    <div
                      key={s.key}
                      className="w-full max-w-[26px] rounded-[2px] transition-opacity"
                      style={{
                        height: `${pct}%`,
                        background: s.color,
                        opacity: hoveredIdx !== null && !isHover ? 0.5 : 1,
                      }}
                    />
                  );
                })}
                {total === 0 && (
                  <div className="h-[2px] w-full max-w-[26px] rounded-full opacity-30" style={{ background: "var(--fg-text-dim)" }} />
                )}
              </div>
              <span className="mt-1 truncate text-[9px]" style={{ color: isHover ? "var(--fg-text)" : "var(--fg-text-dim)" }}>
                {showLabel ? (compact ? shortDayLabel(day, true).slice(0, 3) : day.slice(8)) : ""}
              </span>
            </div>
          );
        })}

        {hoveredIdx !== null && hoveredDay && (
          <div
            className="pointer-events-none absolute top-1.5 left-2 z-10 rounded-md border px-2.5 py-1.5 text-[11px] shadow-md"
            style={{ background: "var(--fg-panel)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text)" }}
          >
            <div className="font-semibold">
              {shortDayLabel(hoveredDay, false)} · {money(totalsByDay[hoveredIdx])}
            </div>
            {hoveredBreakdown.length > 0 ? (
              <div className="mt-0.5 space-y-0.5 text-[10px]" style={{ color: "var(--fg-text-muted)" }}>
                {hoveredBreakdown.map((item) => (
                  <div key={item.label} className="flex items-center justify-between gap-3">
                    <span className="inline-flex items-center gap-1">
                      <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: item.color }} />
                      {item.label}{item.included ? " (incl.)" : ""}
                    </span>
                    <span className="font-mono">{money(item.value)}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-[10px]" style={{ color: "var(--fg-text-dim)" }}>No metered spend</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

// ── Compact Quota Bar Tile ──────────────────────────────────────────────

function QuotaTile({
  name,
  color,
  pct,
  valueLabel,
  subBadge,
  resetIso,
  secondaryLine,
  warning,
}: {
  name: string;
  color: string;
  pct: number | null;
  valueLabel?: string;
  subBadge?: string | null;
  resetIso?: string | null;
  secondaryLine?: string | null;
  warning?: string | null;
}) {
  const width = pct === null ? 0 : Math.min(100, Math.max(0, pct));
  const reset = resetIso ? formatReset(resetIso) : null;
  return (
    <div className="rounded-md border px-2.5 py-2" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
      <div className="flex items-center justify-between gap-1.5 text-xs">
        <span className="inline-flex min-w-0 items-center gap-1.5 truncate font-medium" style={{ color: "var(--fg-text)" }}>
          <span className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: color }} />
          <span className="truncate">{name}</span>
        </span>
        <span className="flex shrink-0 items-center gap-1 font-mono text-xs font-semibold" style={{ color: "var(--fg-text)" }}>
          {valueLabel ?? (pct === null ? "—" : `${Math.round(pct)}%`)}
          {warning && (
            <span className="text-[11px]" style={{ color: "#f59e0b" }} title={warning}>⚠</span>
          )}
        </span>
      </div>
      {pct !== null && (
        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full" style={{ background: "var(--fg-panel-border)" }}>
          <div className="h-full rounded-full transition-all" style={{ width: `${width}%`, background: meterColor(pct, color) }} />
        </div>
      )}
      <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
        <span className="truncate" title={reset?.title || undefined}>
          {secondaryLine ?? (reset ? reset.text : "—")}
        </span>
        {subBadge && (
          <span className="shrink-0 rounded px-1 py-px font-mono text-[9px]" style={{ background: "var(--fg-panel)", color: "var(--fg-text-muted)" }}>
            {subBadge}
          </span>
        )}
      </div>
    </div>
  );
}

// ── Dashboard Card View (Compact At-a-Glance) ───────────────────────────

export function UsageWidgetCard({
  onOpenDetail,
  onOpenConfig,
}: {
  onOpenDetail: () => void;
  onOpenConfig: () => void;
}) {
  const [payload, setPayload] = useState<UsageApiPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (force = false) => {
    if (force) setRefreshing(true);
    try {
      const res = force
        ? await fetch("/api/admin/usage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ days: 7 }),
            cache: "no-store",
          })
        : await fetch("/api/admin/usage?days=7", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as UsageApiPayload;
      setPayload(json);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load usage");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { void load(false); }, [load]);

  if (loading && !payload) {
    return <div className="py-4 text-xs" style={{ color: "var(--fg-text-dim)" }}>Loading provider quotas & spend…</div>;
  }
  if (error && !payload) {
    return <div className="py-2 text-xs" style={{ color: "var(--fg-text-muted)" }}>Usage unavailable: {error}</div>;
  }
  if (!payload) return null;

  const { snapshot, config } = payload;
  const { subs, totals, daily, openrouter_credits: credits, openrouter_limit: orLimit } = snapshot;

  return (
    <div className="space-y-3">
      {/* Top KPI row + action icons */}
      <div className="flex items-start justify-between gap-2">
        <div className="grid flex-1 grid-cols-3 gap-2">
          <div>
            <div className="text-[10px] uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>7 days</div>
            <div className="text-lg font-semibold leading-tight" style={{ color: "var(--fg-text)" }}>{money(totals.week_usd)}</div>
            <div className="text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
              {totals.avg_daily_usd !== null ? `${money(totals.avg_daily_usd)}/d` : "no daily data"}
            </div>
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>MTD</div>
            <div className="text-lg font-semibold leading-tight" style={{ color: "var(--fg-text)" }}>{money(totals.mtd_usd)}</div>
            <div className="text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
              {totals.subscriptions_monthly_usd !== null ? `+${money(totals.subscriptions_monthly_usd)} subs` : "variable spend"}
            </div>
          </div>
          <div>
            <div className="text-[10px] uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>Est. month</div>
            <div className="text-lg font-semibold leading-tight" style={{ color: "var(--fg-text)" }}>
              {money(totals.all_in_projected_usd ?? totals.projected_month_usd)}
            </div>
            <div className="text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
              {totals.subscriptions_monthly_usd !== null ? "all-in pace" : "variable pace"}
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            className="rounded border px-1.5 py-1 text-[11px] transition hover:opacity-80"
            disabled={refreshing}
            onClick={(e) => { e.stopPropagation(); void load(true); }}
            style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text-muted)" }}
            title={`Refresh live usage (${relativeAge(snapshot.generated_at)})`}
            type="button"
          >
            {refreshing ? "…" : "↻"}
          </button>
          <button
            className="rounded border px-1.5 py-1 text-[11px] transition hover:opacity-80"
            onClick={(e) => { e.stopPropagation(); onOpenConfig(); }}
            style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text-muted)" }}
            title="Configure providers, budgets & keys"
            type="button"
          >
            ⚙
          </button>
        </div>
      </div>

      {/* Provider quota tiles */}
      <div className="grid grid-cols-2 gap-1.5">
        {config.providers.claude.enabled && (
          <QuotaTile
            color={PROVIDER_META.claude.color}
            name="Claude"
            pct={subs.claude.weekly_pct}
            resetIso={subs.claude.weekly_resets_at}
            subBadge={
              subs.claude.five_hour_pct !== null
                ? `5h ${Math.round(subs.claude.five_hour_pct)}%`
                : subs.claude.scoped[0]?.pct != null
                  ? `${subs.claude.scoped[0].name} ${Math.round(subs.claude.scoped[0].pct)}%`
                  : null
            }
            warning={subs.claude.error || (subs.claude.stale ? "Stale data" : null)}
          />
        )}
        {config.providers.codex.enabled && (
          <QuotaTile
            color={PROVIDER_META.codex.color}
            name="Codex"
            pct={subs.codex.weekly_pct}
            resetIso={subs.codex.weekly_resets_at}
            secondaryLine={!subs.codex.weekly_resets_at && subs.codex.as_of ? `checked ${relativeAge(subs.codex.as_of)}` : undefined}
            subBadge={subs.codex.five_hour_pct !== null ? `5h ${Math.round(subs.codex.five_hour_pct)}%` : subs.codex.plan}
            warning={subs.codex.error || (subs.codex.stale ? "Stale data" : null)}
          />
        )}
        {config.providers.google.enabled && (
          <QuotaTile
            color={PROVIDER_META.google.color}
            name="Google"
            pct={subs.google.weekly_pct}
            resetIso={subs.google.weekly_resets_at}
            secondaryLine={
              subs.google.weekly_resets_at
                ? subs.google.estimated
                  ? `est. · ${formatReset(subs.google.weekly_resets_at).text}`
                  : undefined
                : `${subs.google.week_calls} turns · 7d ${compactTokens(subs.google.week_tokens)}`
            }
            subBadge={
              subs.google.five_hour_pct !== null
                ? `5h ${subs.google.estimated ? "~" : ""}${Math.round(subs.google.five_hour_pct)}%`
                : (subs.google.plan || "AI Ultra")
            }
            valueLabel={
              subs.google.weekly_pct !== null
                ? `${subs.google.estimated ? "~" : ""}${Math.round(subs.google.weekly_pct)}%`
                : compactTokens(subs.google.week_tokens)
            }
            warning={subs.google.error || (subs.google.stale ? "Stale quota" : null)}
          />
        )}
        {config.providers.grok.enabled && (
          <QuotaTile
            color={PROVIDER_META.grok.color}
            name="Grok"
            pct={subs.grok.pct}
            resetIso={subs.grok.period_end}
            subBadge={subs.grok.monthly_limit_usd ? `${money(subs.grok.monthly_used_usd)}/${money(subs.grok.monthly_limit_usd)}` : "credits"}
            warning={subs.grok.error || (subs.grok.stale ? "Stale data" : null)}
          />
        )}
        {config.providers.kimi.enabled && (
          <QuotaTile
            color={PROVIDER_META.kimi.color}
            name="Kimi"
            pct={subs.kimi.pct}
            resetIso={subs.kimi.weekly_resets_at}
            subBadge={subs.kimi.five_hour_pct !== null ? `5h ${Math.round(subs.kimi.five_hour_pct)}%` : null}
            warning={subs.kimi.error || (subs.kimi.stale ? "Stale data" : null)}
          />
        )}
      </div>

      {/* 7-day stacked daily spend mini-chart */}
      <DailySpendChart
        compact
        dailyBudget={config.budgets.dailyUsd}
        days={daily.days}
        series={daily.series}
        totalsByDay={daily.totals_by_day}
      />

      {/* Footer row: OpenRouter balance + details link */}
      <div className="flex items-center justify-between gap-2 pt-0.5 text-[11px]">
        <span className="truncate" style={{ color: "var(--fg-text-dim)" }}>
          {orLimit
            ? `OpenRouter: ${money(orLimit.used_usd)}/${money(orLimit.limit_usd)}${credits?.days_left != null ? ` · balance ~${credits.days_left}d` : credits?.remaining != null ? ` · balance ${money(credits.remaining)}` : ""}`
            : credits && credits.remaining !== null
              ? `OpenRouter: ${money(credits.remaining)} left${credits.days_left != null ? ` (~${credits.days_left}d)` : ""}`
              : `Updated ${relativeAge(snapshot.generated_at)}`}
        </span>
        <button
          className="shrink-0 font-medium transition hover:opacity-75"
          onClick={onOpenDetail}
          style={{ color: "var(--fg-accent)" }}
          type="button"
        >
          Details & config →
        </button>
      </div>
    </div>
  );
}

// ── Detail Drawer View (Overview + App Models + Configure) ──────────────

export function UsageWidgetDetail({
  initialTab = "overview",
  tabNonce = 0,
  appUsage,
  usagePeriod,
  onUsagePeriodChange,
  onPayload,
}: {
  initialTab?: "overview" | "models" | "configure";
  tabNonce?: number;
  appUsage: { totals: AppUsageSummary; byModel: AppUsageSummary[] };
  usagePeriod: number;
  onUsagePeriodChange: (period: number) => void;
  onPayload?: (payload: UsageApiPayload) => void;
}) {
  const [tab, setTab] = useState<"overview" | "models" | "configure">(initialTab);
  const [days, setDays] = useState<7 | 14 | 30 | null>(null);
  const [payload, setPayload] = useState<UsageApiPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { setTab(initialTab); }, [initialTab, tabNonce]);

  const load = useCallback(async (targetDays: 7 | 14 | 30 | null, force = false) => {
    if (force) setRefreshing(true);
    else setLoading(true);
    try {
      const res = force
        ? await fetch("/api/admin/usage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(targetDays ? { days: targetDays } : {}),
            cache: "no-store",
          })
        : await fetch(targetDays ? `/api/admin/usage?days=${targetDays}` : "/api/admin/usage", { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as UsageApiPayload;
      setPayload(json);
      onPayload?.(json);
      if (targetDays === null && (json.snapshot.days_count === 7 || json.snapshot.days_count === 14 || json.snapshot.days_count === 30)) {
        setDays(json.snapshot.days_count);
      }
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load usage");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [onPayload]);

  useEffect(() => { void load(days, false); }, [days, load]);

  return (
    <div className="space-y-4">
      {/* Tabs + quick actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2.5" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <div className="flex items-center gap-1">
          {([
            ["overview", "Providers & Spend"],
            ["models", "App Tokens"],
            ["configure", "Configure"],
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

        {tab === "overview" && (
          <div className="flex items-center gap-1.5">
            {([7, 14, 30] as const).map((d) => (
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
              onClick={() => void load(days, true)}
              style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text)" }}
              type="button"
            >
              {refreshing ? "Refreshing…" : "↻ Refresh"}
            </button>
          </div>
        )}
      </div>

      {error && (
        <div className="rounded-lg border px-3 py-2 text-xs" style={{ borderColor: "#f59e0b", color: "var(--fg-text)" }}>
          {error}
        </div>
      )}

      {tab === "overview" && payload && <OverviewTab config={payload.config} snapshot={payload.snapshot} />}
      {tab === "overview" && !payload && loading && (
        <div className="py-8 text-center text-xs" style={{ color: "var(--fg-text-dim)" }}>Collecting live provider usage…</div>
      )}

      {tab === "models" && (
        <AppModelsTab appUsage={appUsage} onUsagePeriodChange={onUsagePeriodChange} usagePeriod={usagePeriod} />
      )}

      {tab === "configure" && payload && (
        <ConfigureTab
          googleSnapshot={payload.snapshot.subs.google}
          initialConfig={payload.config}
          onSaved={(updated) => {
            setPayload(updated);
            onPayload?.(updated);
            setDays(updated.config.defaultDays);
          }}
          secretsMeta={payload.secretsMeta}
        />
      )}
    </div>
  );
}

const EMPTY_APP_USAGE: { totals: AppUsageSummary; byModel: AppUsageSummary[] } = {
  totals: { model: "All", calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  byModel: [],
};

/** Full-screen single-page Usage report opened from the left-rail Usage icon. */
export function UsageFullScreenView({
  initialAppUsage,
  usagePeriod,
  onUsagePeriodChange,
  onPayload,
}: {
  initialAppUsage?: { totals: AppUsageSummary; byModel: AppUsageSummary[] } | null;
  usagePeriod: number;
  onUsagePeriodChange: (period: number) => void;
  onPayload?: (payload: UsageApiPayload) => void;
}) {
  const [appUsage, setAppUsage] = useState<{ totals: AppUsageSummary; byModel: AppUsageSummary[] }>(initialAppUsage ?? EMPTY_APP_USAGE);

  useEffect(() => {
    if (initialAppUsage) {
      setAppUsage(initialAppUsage);
      return;
    }
    let cancelled = false;
    fetch(`/api/admin/dashboard?period=${usagePeriod}`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((d: { usage?: { totals: AppUsageSummary; byModel: AppUsageSummary[] } } | null) => {
        if (!cancelled && d?.usage) setAppUsage(d.usage);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [initialAppUsage, usagePeriod]);

  return (
    <div className="flex-1 overflow-y-auto px-5 py-5">
      <div className="mx-auto max-w-5xl">
        <UsageWidgetDetail
          appUsage={appUsage}
          onPayload={onPayload}
          onUsagePeriodChange={onUsagePeriodChange}
          usagePeriod={usagePeriod}
        />
      </div>
    </div>
  );
}

// ── Overview Tab ────────────────────────────────────────────────────────

function OverviewTab({ snapshot, config }: { snapshot: UsageSnapshot; config: UsageDashboardConfig }) {
  const { subs, totals, daily, openrouter_credits: credits, openrouter_limit: orLimit, errors } = snapshot;
  const monthlyBudgetPct =
    config.budgets.monthlyUsd && config.budgets.monthlyUsd > 0 && totals.mtd_usd !== null
      ? Math.min(100, Math.round(((totals.all_in_mtd_usd ?? totals.mtd_usd) / config.budgets.monthlyUsd) * 100))
      : null;

  return (
    <div className="space-y-5">
      {/* KPI cards */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <KpiBox label="Today" value={money(totals.today_usd)} sub={totals.avg_daily_usd !== null ? `avg ${money(totals.avg_daily_usd)}/d` : "variable"} />
        <KpiBox label={`Past ${snapshot.days_count}d`} value={money(totals.period_usd)} sub={snapshot.days_count !== 7 ? `7d: ${money(totals.week_usd)}` : "metered spend"} />
        <KpiBox
          label="Month to date"
          value={money(totals.mtd_usd)}
          sub={totals.subscriptions_monthly_usd !== null ? `All-in ${money(totals.all_in_mtd_usd)}` : "variable only"}
        />
        <KpiBox
          label="Projected month"
          value={money(totals.all_in_projected_usd ?? totals.projected_month_usd)}
          sub={totals.subscriptions_monthly_usd !== null ? `incl. ${money(totals.subscriptions_monthly_usd)}/mo subs` : "at current pace"}
        />
      </div>

      {/* Optional monthly budget progress */}
      {monthlyBudgetPct !== null && config.budgets.monthlyUsd && (
        <div className="rounded-lg border px-3 py-2.5" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
          <div className="flex items-center justify-between text-xs">
            <span style={{ color: "var(--fg-text-muted)" }}>Monthly budget ({money(config.budgets.monthlyUsd)})</span>
            <span className="font-mono font-semibold" style={{ color: "var(--fg-text)" }}>
              {money(totals.all_in_mtd_usd ?? totals.mtd_usd)} ({monthlyBudgetPct}%)
            </span>
          </div>
          <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full" style={{ background: "var(--fg-panel-border)" }}>
            <div className="h-full rounded-full" style={{ width: `${monthlyBudgetPct}%`, background: meterColor(monthlyBudgetPct) }} />
          </div>
        </div>
      )}

      {/* Provider quota cards */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h4 className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>
            Provider Quotas & Plan Usage
          </h4>
          <span className="text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
            Updated {relativeAge(snapshot.generated_at)}{snapshot.cached ? " (cached)" : ""}
          </span>
        </div>

        <div className="grid gap-2.5 sm:grid-cols-2">
          {config.providers.claude.enabled && (
            <ProviderDetailCard
              color={PROVIDER_META.claude.color}
              error={subs.claude.error}
              name="Claude"
              plan={subs.claude.plan}
              subPrice={config.providers.claude.monthlySubUsd}
              meters={[
                { label: "Weekly", pct: subs.claude.weekly_pct, reset: subs.claude.weekly_resets_at },
                { label: "5-hour rolling", pct: subs.claude.five_hour_pct, reset: subs.claude.five_hour_resets_at },
                ...subs.claude.scoped.map((s) => ({ label: s.name, pct: s.pct, reset: s.resets_at })),
              ]}
              footnote={
                [
                  subs.claude.stale && !subs.claude.error && (subs.claude.weekly_pct !== null || subs.claude.five_hour_pct !== null)
                    ? "Showing cached quota"
                    : null,
                  subs.claude.overage?.enabled
                    ? `Extra usage: ${money(subs.claude.overage.used_usd)} of ${money(subs.claude.overage.limit_usd)}`
                    : null,
                ].filter(Boolean).join(" · ") || null
              }
            />
          )}

          {config.providers.codex.enabled && (
            <ProviderDetailCard
              color={PROVIDER_META.codex.color}
              error={subs.codex.error}
              name="Codex (OpenAI)"
              plan={subs.codex.plan}
              subPrice={config.providers.codex.monthlySubUsd}
              meters={[
                { label: "Weekly", pct: subs.codex.weekly_pct, reset: subs.codex.weekly_resets_at },
                ...(subs.codex.five_hour_pct !== null ? [{ label: "5-hour rolling", pct: subs.codex.five_hour_pct, reset: subs.codex.five_hour_resets_at }] : []),
              ]}
              footnote={subs.codex.as_of ? `Last session check ${relativeAge(subs.codex.as_of)}` : null}
            />
          )}

          {config.providers.google.enabled && (
            <ProviderDetailCard
              color={PROVIDER_META.google.color}
              error={subs.google.error}
              name="Google / Antigravity"
              plan={subs.google.plan}
              subPrice={config.providers.google.monthlySubUsd}
              meters={[
                {
                  label: !subs.google.estimated
                    ? "Weekly"
                    : subs.google.weekly_usd_cap
                      ? "Weekly (est.)"
                      : "Weekly token budget",
                  pct: subs.google.weekly_pct,
                  reset: subs.google.weekly_resets_at,
                  prefix: subs.google.estimated && subs.google.weekly_usd_cap ? "~" : undefined,
                },
                ...(subs.google.five_hour_pct !== null
                  ? [{
                      label: subs.google.estimated ? "5-hour rolling (est.)" : "5-hour rolling",
                      pct: subs.google.five_hour_pct,
                      reset: subs.google.five_hour_resets_at,
                      prefix: subs.google.estimated ? "~" : undefined,
                    }]
                  : []),
                ...(subs.google.scoped || []).map((s) => ({ label: s.name, pct: s.pct, reset: s.resets_at })),
              ]}
              footnote={[
                subs.google.quota_as_of ? `Quota checked ${relativeAge(subs.google.quota_as_of)}` : null,
                subs.google.week_calls > 0 || subs.google.week_tokens > 0
                  ? `~${money(subs.google.week_usd_equiv)} API-equiv (7d) · ${compactTokens(subs.google.week_tokens)} tokens · ${subs.google.week_calls} turns${subs.google.sources.length ? ` · ${subs.google.sources.join(" + ")}` : ""}`
                  : (!subs.google.quota_as_of ? "No local Antigravity or Gemini usage found in past 7d" : null),
              ].filter(Boolean).join(" · ")}
            >
              {subs.google.by_model.length > 0 && (
                <div className="mt-2.5 space-y-1 border-t pt-2 text-[11px]" style={{ borderColor: "var(--fg-panel-border)" }}>
                  {subs.google.by_model.slice(0, 4).map((m) => (
                    <div key={m.model} className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-[10px]" style={{ color: "var(--fg-text-muted)" }}>{m.model}</span>
                      <span className="shrink-0 font-mono text-[10px]" style={{ color: "var(--fg-text)" }}>
                        ~{money(m.usd_equiv)} · {compactTokens(m.tokens)} ({m.calls})
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </ProviderDetailCard>
          )}

          {config.providers.grok.enabled && (
            <ProviderDetailCard
              color={PROVIDER_META.grok.color}
              error={subs.grok.error}
              name="Grok (xAI)"
              plan={config.providers.grok.planLabel}
              subPrice={config.providers.grok.monthlySubUsd}
              meters={[
                { label: "Monthly credits", pct: subs.grok.pct, reset: subs.grok.period_end },
                ...(subs.grok.weekly ? [{ label: "Weekly", pct: subs.grok.weekly.pct, reset: subs.grok.weekly.ends_at }] : []),
              ]}
              footnote={
                subs.grok.monthly_limit_usd !== null
                  ? `${money(subs.grok.monthly_used_usd)} of ${money(subs.grok.monthly_limit_usd)} included credits`
                  : null
              }
            />
          )}

          {config.providers.kimi.enabled && (
            <ProviderDetailCard
              color={PROVIDER_META.kimi.color}
              error={subs.kimi.error}
              name="Kimi"
              plan={subs.kimi.plan}
              subPrice={config.providers.kimi.monthlySubUsd}
              meters={[
                { label: "Weekly quota", pct: subs.kimi.pct, reset: subs.kimi.weekly_resets_at },
                ...(subs.kimi.five_hour_pct !== null ? [{ label: "5-hour rolling", pct: subs.kimi.five_hour_pct, reset: subs.kimi.five_hour_resets_at }] : []),
              ]}
              footnote={
                subs.kimi.weekly_limit !== null
                  ? `${subs.kimi.weekly_used ?? 0} / ${subs.kimi.weekly_limit} weekly units (${subs.kimi.weekly_remaining ?? 0} left)`
                  : null
              }
            />
          )}
        </div>
      </div>

      {/* Daily stacked spend chart */}
      <div className="space-y-2">
        <h4 className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>
          Daily Cost Breakdown ({snapshot.days_count} days)
        </h4>
        <DailySpendChart
          dailyBudget={config.budgets.dailyUsd}
          days={daily.days}
          series={daily.series}
          totalsByDay={daily.totals_by_day}
        />
      </div>

      {/* Source breakdown table */}
      <div className="space-y-2">
        <h4 className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>
          Spend by Source
        </h4>
        <div className="overflow-x-auto rounded-lg border" style={{ borderColor: "var(--fg-elevated-border)" }}>
          <table className="w-full border-collapse text-xs">
            <thead style={{ background: "var(--fg-elevated)", color: "var(--fg-text-dim)" }}>
              <tr>
                <th className="px-3 py-2 text-left font-medium">Source</th>
                <th className="px-3 py-2 text-right font-medium">Today</th>
                <th className="px-3 py-2 text-right font-medium">7d</th>
                <th className="px-3 py-2 text-right font-medium">MTD</th>
              </tr>
            </thead>
            <tbody>
              {Object.values(daily.series).map((s) => {
                const unconfigured = s.source === "unconfigured" && s.mtd_usd === null && s.week_usd === null;
                return (
                  <tr key={s.key} className="border-t" style={{ borderColor: "var(--fg-elevated-border)", color: unconfigured ? "var(--fg-text-dim)" : "var(--fg-text)" }}>
                    <td className="px-3 py-2">
                      <span className="inline-flex items-center gap-1.5 font-medium">
                        <span className="h-2 w-2 rounded-sm" style={{ background: s.color }} />
                        {s.label}
                      </span>
                      {s.kind === "included_credits" && (
                        <span className="ml-1.5 text-[10px]" style={{ color: "var(--fg-text-dim)" }}>(incl.)</span>
                      )}
                      {unconfigured && s.needs_key && (
                        <span className="ml-1.5 text-[10px]" style={{ color: "var(--fg-text-dim)" }}>needs {s.needs_key}</span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right font-mono">{money(s.today_usd)}</td>
                    <td className="px-3 py-2 text-right font-mono">{money(s.week_usd)}</td>
                    <td className="px-3 py-2 text-right font-mono font-semibold">{money(s.mtd_usd)}</td>
                  </tr>
                );
              })}
              {orLimit && (
                <tr className="border-t" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
                  <td className="px-3 py-2 text-[11px]" colSpan={2} style={{ color: "var(--fg-text-muted)" }}>
                    OpenRouter key limit{orLimit.reset_interval ? ` (${orLimit.reset_interval})` : ""}
                    {orLimit.keys_with_limit && orLimit.keys_with_limit > 1 ? `, closest of ${orLimit.keys_with_limit} keys` : ""}
                  </td>
                  <td
                    className="px-3 py-2 text-right font-mono text-[11px] font-semibold"
                    colSpan={2}
                    style={{ color: "var(--fg-text)" }}
                    title={orLimit.resets_at ? `Resets ${formatReset(orLimit.resets_at).title}` : undefined}
                  >
                    {money(orLimit.used_usd)} of {money(orLimit.limit_usd)} ({Math.round(orLimit.pct_used)}%)
                  </td>
                </tr>
              )}
              {credits && credits.remaining !== null && (
                <tr className="border-t" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
                  <td className="px-3 py-2 text-[11px]" colSpan={2} style={{ color: "var(--fg-text-muted)" }}>
                    OpenRouter prepaid balance
                  </td>
                  <td className="px-3 py-2 text-right font-mono text-[11px] font-semibold" colSpan={2} style={{ color: "var(--fg-text)" }}>
                    {money(credits.remaining)} left
                    {credits.days_left != null && credits.daily_burn_usd != null
                      ? ` · ~${credits.days_left}d at ${money(credits.daily_burn_usd)}/day`
                      : ""}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {errors.length > 0 && (
        <div className="rounded-lg border px-3 py-2 text-[11px]" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-dim)" }}>
          Collector notes: {errors.join(" · ")}
        </div>
      )}
    </div>
  );
}

function KpiBox({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="rounded-lg border px-3 py-2.5" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
      <div className="text-[10px] uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>{label}</div>
      <div className="mt-1 text-lg font-semibold leading-tight" style={{ color: "var(--fg-text)" }}>{value}</div>
      <div className="mt-0.5 truncate text-[10px]" style={{ color: "var(--fg-text-muted)" }}>{sub}</div>
    </div>
  );
}

function ProviderDetailCard({
  name,
  color,
  plan,
  subPrice,
  meters,
  footnote,
  error,
  children,
}: {
  name: string;
  color: string;
  plan: string | null;
  subPrice: number | null;
  meters: Array<{ label: string; pct: number | null; reset: string | null; prefix?: string }>;
  footnote: string | null;
  error: string | null;
  children?: ReactNode;
}) {
  return (
    <div className="rounded-lg border p-3" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold" style={{ color: "var(--fg-text)" }}>
          <span className="h-2.5 w-2.5 rounded-full" style={{ background: color }} />
          {name}
        </div>
        <div className="flex items-center gap-1.5 text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
          {plan && <span className="truncate max-w-[130px]" title={plan}>{plan}</span>}
          {subPrice ? (
            <span className="rounded px-1.5 py-0.5 font-mono" style={{ background: "var(--fg-panel)", color: "var(--fg-text-muted)" }}>
              {money(subPrice)}/mo
            </span>
          ) : null}
        </div>
      </div>

      <div className="mt-2.5 space-y-2">
        {meters.map((m) => {
          const reset = formatReset(m.reset);
          const width = m.pct === null ? 0 : Math.min(100, Math.max(0, m.pct));
          return (
            <div key={m.label}>
              <div className="flex items-center justify-between text-[11px]">
                <span style={{ color: "var(--fg-text-muted)" }}>{m.label}</span>
                <span className="flex items-center gap-2">
                  <span className="text-[10px]" style={{ color: "var(--fg-text-dim)" }} title={reset.title || undefined}>{reset.text}</span>
                  <span className="font-mono font-semibold" style={{ color: "var(--fg-text)" }}>
                    {m.pct === null ? "—" : `${m.prefix ?? ""}${Math.round(m.pct)}%`}
                  </span>
                </span>
              </div>
              <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full" style={{ background: "var(--fg-panel-border)" }}>
                <div className="h-full rounded-full" style={{ width: `${width}%`, background: meterColor(m.pct, color) }} />
              </div>
            </div>
          );
        })}
      </div>

      {children}

      {footnote && (
        <div className="mt-2 text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
          {footnote}
        </div>
      )}
      {error && (
        <div className={footnote ? "mt-1 text-[10px]" : "mt-2 text-[10px]"} style={{ color: "#f59e0b" }}>
          ⚠ {error}
        </div>
      )}
    </div>
  );
}

// ── App Models Tab (Preserves existing in-app SQLite usage table) ───────

function AppModelsTab({
  appUsage,
  usagePeriod,
  onUsagePeriodChange,
}: {
  appUsage: { totals: AppUsageSummary; byModel: AppUsageSummary[] };
  usagePeriod: number;
  onUsagePeriodChange: (period: number) => void;
}) {
  const totalOf = (r: AppUsageSummary) => r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens;
  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-2xl font-semibold" style={{ color: "var(--fg-text)" }}>{totalOf(appUsage.totals).toLocaleString()}</div>
          <div className="mt-1 text-xs" style={{ color: "var(--fg-text-muted)" }}>{appUsage.totals.calls.toLocaleString()} in-app measured responses</div>
        </div>
        <select
          className="rounded border bg-transparent px-3 py-1.5 text-xs outline-none"
          onChange={(e) => onUsagePeriodChange(Number(e.target.value))}
          style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
          value={usagePeriod}
        >
          <option value={1}>Past 1 day</option>
          <option value={7}>Past 7 days</option>
          <option value={30}>Past 30 days</option>
        </select>
      </div>
      <div className="overflow-x-auto rounded-lg border" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <table className="min-w-[680px] w-full border-collapse text-xs">
          <thead style={{ background: "var(--fg-elevated)", color: "var(--fg-text-dim)" }}>
            <tr>
              <th className="px-3 py-2 text-left font-medium">Model</th>
              <th className="px-3 py-2 text-right font-medium">Calls</th>
              <th className="px-3 py-2 text-right font-medium">Input</th>
              <th className="px-3 py-2 text-right font-medium">Output</th>
              <th className="px-3 py-2 text-right font-medium">Cache In</th>
              <th className="px-3 py-2 text-right font-medium">Cache Write</th>
              <th className="px-3 py-2 text-right font-medium">Total</th>
            </tr>
          </thead>
          <tbody>
            <tr className="border-t font-semibold" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-panel)", color: "var(--fg-text)" }}>
              <td className="px-3 py-2">Total</td>
              <td className="px-3 py-2 text-right font-mono">{appUsage.totals.calls.toLocaleString()}</td>
              <td className="px-3 py-2 text-right font-mono">{appUsage.totals.inputTokens.toLocaleString()}</td>
              <td className="px-3 py-2 text-right font-mono">{appUsage.totals.outputTokens.toLocaleString()}</td>
              <td className="px-3 py-2 text-right font-mono">{appUsage.totals.cacheReadTokens.toLocaleString()}</td>
              <td className="px-3 py-2 text-right font-mono">{appUsage.totals.cacheWriteTokens.toLocaleString()}</td>
              <td className="px-3 py-2 text-right font-mono">{totalOf(appUsage.totals).toLocaleString()}</td>
            </tr>
            {appUsage.byModel.map((row) => (
              <tr key={row.model} className="border-t" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}>
                <td className="px-3 py-2 font-medium" style={{ color: "var(--fg-text)" }}>{row.model}</td>
                <td className="px-3 py-2 text-right font-mono">{row.calls.toLocaleString()}</td>
                <td className="px-3 py-2 text-right font-mono">{row.inputTokens.toLocaleString()}</td>
                <td className="px-3 py-2 text-right font-mono">{row.outputTokens.toLocaleString()}</td>
                <td className="px-3 py-2 text-right font-mono">{row.cacheReadTokens.toLocaleString()}</td>
                <td className="px-3 py-2 text-right font-mono">{row.cacheWriteTokens.toLocaleString()}</td>
                <td className="px-3 py-2 text-right font-mono">{totalOf(row).toLocaleString()}</td>
              </tr>
            ))}
            {appUsage.byModel.length === 0 && (
              <tr>
                <td className="px-3 py-4 text-center" colSpan={7} style={{ color: "var(--fg-text-dim)" }}>
                  No in-app model usage recorded in this period.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── Configure Tab ───────────────────────────────────────────────────────

function ConfigureTab({
  initialConfig,
  secretsMeta,
  googleSnapshot,
  onSaved,
}: {
  initialConfig: UsageDashboardConfig;
  secretsMeta: Record<UsageSecretName, UsageSecretMeta>;
  googleSnapshot: GoogleUsageSummary;
  onSaved: (payload: UsageApiPayload) => void;
}) {
  const [draft, setDraft] = useState<UsageDashboardConfig>(initialConfig);
  const [secretInputs, setSecretInputs] = useState<Partial<Record<UsageSecretName, string>>>({});
  const [clearedSecrets, setClearedSecrets] = useState<Set<UsageSecretName>>(new Set());
  const [calWeeklyPct, setCalWeeklyPct] = useState("");
  const [cal5hPct, setCal5hPct] = useState("");
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  useEffect(() => { setDraft(initialConfig); }, [initialConfig]);

  const setProvider = (id: ProviderId, patch: Partial<UsageDashboardConfig["providers"][ProviderId]>) => {
    setDraft((prev) => ({
      ...prev,
      providers: {
        ...prev.providers,
        [id]: { ...prev.providers[id], ...patch },
      },
    }));
  };

  const applyGoogleCalibration = () => {
    const patch: Partial<UsageDashboardConfig["providers"]["google"]> = {};
    const wk = Number(calWeeklyPct);
    const fh = Number(cal5hPct);
    const notes: string[] = [];
    if (Number.isFinite(wk) && wk > 0 && wk <= 100 && googleSnapshot.week_usd_equiv > 0) {
      patch.weeklyUsdCap = Math.max(1, Math.round(googleSnapshot.week_usd_equiv / (wk / 100)));
      notes.push(`weekly cap → $${patch.weeklyUsdCap}`);
    }
    if (Number.isFinite(fh) && fh > 0 && fh <= 100 && googleSnapshot.five_hour_usd_equiv > 0) {
      patch.fiveHourUsdCap = Math.max(1, Math.round(googleSnapshot.five_hour_usd_equiv / (fh / 100)));
      notes.push(`5h cap → $${patch.fiveHourUsdCap}`);
    }
    if (notes.length === 0) {
      setErrMsg("Enter a % (1-100) from agy /usage for a window that has non-zero tracked burn.");
      return;
    }
    setErrMsg(null);
    setProvider("google", patch);
    setCalWeeklyPct("");
    setCal5hPct("");
    setNotice(`Calibrated Google ${notes.join(", ")}. Click "Save & refresh" to apply.`);
  };

  const setPathField = (key: keyof UsageDashboardConfig["paths"], value: string) => {
    setDraft((prev) => ({
      ...prev,
      paths: { ...prev.paths, [key]: value.trim() || null },
    }));
  };

  const handleSave = async () => {
    setSaving(true);
    setNotice(null);
    setErrMsg(null);
    try {
      const secretsPayload: Partial<Record<UsageSecretName, string | null>> = {};
      for (const key of clearedSecrets) secretsPayload[key] = null;
      for (const [k, v] of Object.entries(secretInputs) as Array<[UsageSecretName, string | undefined]>) {
        if (v && v.trim()) secretsPayload[k] = v.trim();
      }
      const res = await fetch("/api/admin/usage/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config: draft, secrets: secretsPayload }),
      });
      const body = (await res.json().catch(() => null)) as (UsageApiPayload & { error?: string }) | null;
      if (!res.ok || !body) throw new Error(body?.error || `HTTP ${res.status}`);
      setSecretInputs({});
      setClearedSecrets(new Set());
      onSaved(body);
      setNotice("Saved configuration and refreshed live usage.");
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : "Failed to save configuration");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5 text-xs">
      {notice && (
        <div className="rounded-lg border px-3 py-2" style={{ borderColor: "#10b981", background: "var(--fg-elevated)", color: "var(--fg-text)" }}>
          ✓ {notice}
        </div>
      )}
      {errMsg && (
        <div className="rounded-lg border px-3 py-2" style={{ borderColor: "#ef4444", background: "var(--fg-elevated)", color: "#ef4444" }}>
          {errMsg}
        </div>
      )}

      {/* Providers & Flat Subscriptions */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>
            Providers & Subscriptions
          </div>
          <div className="text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
            “Members” shows non-admins their own Claude account or relative pace / % meters (never $).
          </div>
        </div>
        <div className="space-y-1.5">
          {(Object.keys(PROVIDER_META) as ProviderId[]).map((id) => {
            const p = draft.providers[id];
            const meta = PROVIDER_META[id];
            return (
              <div
                key={id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2"
                style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}
              >
                <label className="flex min-w-[140px] items-center gap-2 cursor-pointer">
                  <input
                    checked={p.enabled}
                    onChange={(e) => setProvider(id, { enabled: e.target.checked })}
                    type="checkbox"
                  />
                  <span className="h-2 w-2 rounded-full" style={{ background: meta.color }} />
                  <div>
                    <div className="font-medium" style={{ color: "var(--fg-text)" }}>{meta.label}</div>
                    <div className="text-[10px]" style={{ color: "var(--fg-text-dim)" }}>{meta.subKind}</div>
                  </div>
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <label
                    className="flex items-center gap-1 text-[10px] cursor-pointer"
                    style={{ color: "var(--fg-text-muted)" }}
                    title={
                      id === "claude"
                        ? "Let members see their own connected Claude Code usage"
                        : "Show members relative pace or % meters (never $) for this provider"
                    }
                  >
                    <input
                      checked={p.visibleToMembers}
                      onChange={(e) => setProvider(id, { visibleToMembers: e.target.checked })}
                      type="checkbox"
                    />
                    <span>Members</span>
                  </label>
                  <label className="flex items-center gap-1 text-[10px]" style={{ color: "var(--fg-text-muted)" }}>
                    <span>$/mo</span>
                    <input
                      className="w-20 rounded border bg-transparent px-2 py-1 font-mono text-xs outline-none"
                      min="0"
                      onChange={(e) => setProvider(id, { monthlySubUsd: e.target.value === "" ? null : Number(e.target.value) })}
                      placeholder="0"
                      step="1"
                      style={{ borderColor: "var(--fg-panel-border)", color: "var(--fg-text)" }}
                      type="number"
                      value={p.monthlySubUsd ?? ""}
                    />
                  </label>
                  {id === "google" && (
                    <>
                      <label className="flex items-center gap-1 text-[10px]" style={{ color: "var(--fg-text-muted)" }}>
                        <span>Wk cap ($)</span>
                        <input
                          className="w-20 rounded border bg-transparent px-2 py-1 font-mono text-xs outline-none"
                          min="0"
                          onChange={(e) =>
                            setProvider(id, {
                              weeklyUsdCap: e.target.value === "" ? null : Number(e.target.value),
                            })
                          }
                          placeholder="250"
                          step="1"
                          style={{ borderColor: "var(--fg-panel-border)", color: "var(--fg-text)" }}
                          type="number"
                          value={p.weeklyUsdCap ?? ""}
                        />
                      </label>
                      <label className="flex items-center gap-1 text-[10px]" style={{ color: "var(--fg-text-muted)" }}>
                        <span>5h cap ($)</span>
                        <input
                          className="w-16 rounded border bg-transparent px-2 py-1 font-mono text-xs outline-none"
                          min="0"
                          onChange={(e) =>
                            setProvider(id, {
                              fiveHourUsdCap: e.target.value === "" ? null : Number(e.target.value),
                            })
                          }
                          placeholder="40"
                          step="1"
                          style={{ borderColor: "var(--fg-panel-border)", color: "var(--fg-text)" }}
                          type="number"
                          value={p.fiveHourUsdCap ?? ""}
                        />
                      </label>
                    </>
                  )}
                </div>
                {id === "google" && (
                  <div
                    className="mt-1 flex w-full flex-wrap items-center justify-between gap-2 border-t pt-2 text-[10px]"
                    style={{ borderColor: "var(--fg-panel-border)", color: "var(--fg-text-dim)" }}
                  >
                    <span>
                      {!googleSnapshot.estimated && googleSnapshot.quota_as_of
                        ? `Live quota active (${relativeAge(googleSnapshot.quota_as_of)}) — caps below are fallback only. Calibrate fallback:`
                        : <>Calibrate from <code className="font-mono">agy /usage</code> (current burn: 7d ~{money(googleSnapshot.week_usd_equiv)}, 5h ~{money(googleSnapshot.five_hour_usd_equiv)}):</>}
                    </span>
                    <div className="flex items-center gap-1.5">
                      <input
                        className="w-16 rounded border bg-transparent px-1.5 py-0.5 font-mono text-[11px] outline-none"
                        max="100"
                        min="1"
                        onChange={(e) => setCalWeeklyPct(e.target.value)}
                        placeholder="Wk %"
                        style={{ borderColor: "var(--fg-panel-border)", color: "var(--fg-text)" }}
                        type="number"
                        value={calWeeklyPct}
                      />
                      <input
                        className="w-14 rounded border bg-transparent px-1.5 py-0.5 font-mono text-[11px] outline-none"
                        max="100"
                        min="1"
                        onChange={(e) => setCal5hPct(e.target.value)}
                        placeholder="5h %"
                        style={{ borderColor: "var(--fg-panel-border)", color: "var(--fg-text)" }}
                        type="number"
                        value={cal5hPct}
                      />
                      <button
                        className="rounded border px-2 py-0.5 text-[10px] font-medium transition hover:opacity-80"
                        onClick={applyGoogleCalibration}
                        style={{ borderColor: "var(--fg-panel-border)", background: "var(--fg-panel)", color: "var(--fg-text)" }}
                        type="button"
                      >
                        Calibrate
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Budgets & Display */}
      <div className="space-y-2">
        <div className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>
          Spend Targets & Defaults
        </div>
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
          <label className="space-y-1">
            <span className="text-[10px]" style={{ color: "var(--fg-text-muted)" }}>Daily target ($/day)</span>
            <input
              className="w-full rounded border bg-transparent px-2.5 py-1.5 font-mono text-xs outline-none"
              min="0"
              onChange={(e) => setDraft((p) => ({ ...p, budgets: { ...p.budgets, dailyUsd: e.target.value === "" ? null : Number(e.target.value) } }))}
              placeholder="e.g. 25"
              style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
              type="number"
              value={draft.budgets.dailyUsd ?? ""}
            />
          </label>
          <label className="space-y-1">
            <span className="text-[10px]" style={{ color: "var(--fg-text-muted)" }}>Monthly budget ($/mo)</span>
            <input
              className="w-full rounded border bg-transparent px-2.5 py-1.5 font-mono text-xs outline-none"
              min="0"
              onChange={(e) => setDraft((p) => ({ ...p, budgets: { ...p.budgets, monthlyUsd: e.target.value === "" ? null : Number(e.target.value) } }))}
              placeholder="e.g. 500"
              style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
              type="number"
              value={draft.budgets.monthlyUsd ?? ""}
            />
          </label>
          <label className="space-y-1">
            <span className="text-[10px]" style={{ color: "var(--fg-text-muted)" }}>Default range</span>
            <select
              className="w-full rounded border bg-transparent px-2.5 py-1.5 text-xs outline-none"
              onChange={(e) => setDraft((p) => ({ ...p, defaultDays: Number(e.target.value) as 7 | 14 | 30 }))}
              style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
              value={draft.defaultDays}
            >
              <option value={7}>7 days</option>
              <option value={14}>14 days</option>
              <option value={30}>30 days</option>
            </select>
          </label>
        </div>
      </div>

      {/* Encrypted API Keys */}
      <div className="space-y-2">
        <div className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>
          Provider Billing Keys (Encrypted)
        </div>
        <div className="space-y-2">
          {SECRET_FIELDS.map((field) => {
            const meta = secretsMeta[field.key];
            const markedClear = clearedSecrets.has(field.key);
            return (
              <div key={field.key} className="rounded-lg border p-2.5" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium" style={{ color: "var(--fg-text)" }}>{field.label}</span>
                  <span className="text-[10px]" style={{ color: meta?.configured && !markedClear ? "#10b981" : "var(--fg-text-dim)" }}>
                    {markedClear
                      ? "Will clear from DB"
                      : meta?.configured
                        ? `Active (${meta.source === "db" ? "saved in DB" : meta.source === "env" ? "env" : "~/.env"})`
                        : `Not set (${field.envName})`}
                  </span>
                </div>
                <div className="mt-1.5 flex items-center gap-2">
                  <input
                    autoComplete="off"
                    className="min-w-0 flex-1 rounded border bg-transparent px-2.5 py-1.5 font-mono text-[11px] outline-none"
                    onChange={(e) => {
                      setSecretInputs((prev) => ({ ...prev, [field.key]: e.target.value }));
                      if (e.target.value) setClearedSecrets((prev) => { const n = new Set(prev); n.delete(field.key); return n; });
                    }}
                    placeholder={meta?.configured ? "Paste new key to replace…" : `Paste ${field.envName}…`}
                    style={{ borderColor: "var(--fg-panel-border)", color: "var(--fg-text)" }}
                    type="password"
                    value={secretInputs[field.key] ?? ""}
                  />
                  {meta?.source === "db" && !markedClear && (
                    <button
                      className="rounded border px-2 py-1 text-[10px] transition hover:opacity-80"
                      onClick={() => setClearedSecrets((prev) => new Set(prev).add(field.key))}
                      style={{ borderColor: "var(--fg-panel-border)", color: "var(--fg-text-muted)" }}
                      type="button"
                    >
                      Clear
                    </button>
                  )}
                </div>
                <div className="mt-1 text-[10px]" style={{ color: "var(--fg-text-dim)" }}>{field.hint}</div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Local Data Sources */}
      <div className="space-y-2">
        <div className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>
          Local Sources & External Ledger Paths (Optional)
        </div>
        <div className="text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
          Paths must stay within the service user&apos;s home directory or DATA_DIR. Subscription quota collectors (Claude OAuth, Grok, Kimi) use unofficial CLI endpoints and may break if providers change them. Standalone installs without an external ledger can schedule the built-in <code className="font-mono">usage:snapshot</code> job under Schedules to keep daily delta history complete.
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          {([
            ["aiSpendJson", "External ai-spend.json", "~/path/to/ai-spend.json"],
            ["aiSpendHistory", "External ledger JSONL", "~/path/to/ai-spend-history.jsonl"],
            ["agyBrainDir", "Antigravity brain dir", "~/.gemini/antigravity-cli/brain"],
            ["agyQuotaSnapshot", "Antigravity quota snapshot", "~/.gemini/antigravity-cli/cache/quota-snapshot.json"],
            ["claudeCredentials", "Claude credentials", "~/.claude/.credentials.json"],
            ["codexSessionsDir", "Codex sessions dir", "~/.codex/sessions"],
            ["piAuthFile", "pi auth file (Grok/Kimi)", "~/.pi/agent/auth.json"],
          ] as const).map(([key, label, placeholder]) => (
            <label key={key} className="space-y-1">
              <span className="text-[10px]" style={{ color: "var(--fg-text-muted)" }}>{label}</span>
              <input
                className="w-full rounded border bg-transparent px-2.5 py-1.5 font-mono text-[11px] outline-none"
                onChange={(e) => setPathField(key, e.target.value)}
                placeholder={placeholder}
                style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
                type="text"
                value={draft.paths[key] ?? ""}
              />
            </label>
          ))}
        </div>
      </div>

      <div className="flex justify-end pt-1">
        <button
          className="rounded-md px-4 py-2 text-xs font-medium transition hover:opacity-90 disabled:opacity-50"
          disabled={saving}
          onClick={() => void handleSave()}
          style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
          type="button"
        >
          {saving ? "Saving & refreshing…" : "Save & refresh"}
        </button>
      </div>
    </div>
  );
}
