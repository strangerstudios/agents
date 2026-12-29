import type { MemberAppUsageSummary } from "@/lib/member-usage";

export function compactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatReset(iso: string | null | undefined): { text: string; title: string } {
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

export function meterColor(pct: number | null | undefined, fallback = "#10b981"): string {
  if (pct === null || pct === undefined) return fallback;
  if (pct > 85) return "#ef4444";
  if (pct >= 60) return "#f59e0b";
  return "#10b981";
}

export function shortDayLabel(isoDay: string, compact: boolean): string {
  const dt = new Date(`${isoDay}T12:00:00Z`);
  if (Number.isNaN(dt.getTime())) return isoDay.slice(5);
  return compact
    ? dt.toLocaleDateString([], { weekday: "short", timeZone: "UTC" })
    : dt.toLocaleDateString([], { month: "short", day: "numeric", timeZone: "UTC" });
}

export function relativeAge(iso: string | null | undefined): string {
  if (!iso) return "";
  const diffMin = Math.floor((Date.now() - Date.parse(iso)) / 60000);
  if (!Number.isFinite(diffMin) || diffMin < 1) return "just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  return `${Math.floor(diffMin / 60)}h ago`;
}

export function totalUsageTokens(r: MemberAppUsageSummary): number {
  return r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens;
}

/** Per-model token table for in-app usage, totals row first. */
export function AppUsageTable({ totals, rows }: { totals: MemberAppUsageSummary; rows: MemberAppUsageSummary[] }) {
  return (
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
            <td className="px-3 py-2 text-right font-mono">{totals.calls.toLocaleString()}</td>
            <td className="px-3 py-2 text-right font-mono">{totals.inputTokens.toLocaleString()}</td>
            <td className="px-3 py-2 text-right font-mono">{totals.outputTokens.toLocaleString()}</td>
            <td className="px-3 py-2 text-right font-mono">{totals.cacheReadTokens.toLocaleString()}</td>
            <td className="px-3 py-2 text-right font-mono">{totals.cacheWriteTokens.toLocaleString()}</td>
            <td className="px-3 py-2 text-right font-mono">{totalUsageTokens(totals).toLocaleString()}</td>
          </tr>
          {rows.map((row) => (
            <tr key={row.model} className="border-t" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}>
              <td className="px-3 py-2 font-medium" style={{ color: "var(--fg-text)" }}>{row.model}</td>
              <td className="px-3 py-2 text-right font-mono">{row.calls.toLocaleString()}</td>
              <td className="px-3 py-2 text-right font-mono">{row.inputTokens.toLocaleString()}</td>
              <td className="px-3 py-2 text-right font-mono">{row.outputTokens.toLocaleString()}</td>
              <td className="px-3 py-2 text-right font-mono">{row.cacheReadTokens.toLocaleString()}</td>
              <td className="px-3 py-2 text-right font-mono">{row.cacheWriteTokens.toLocaleString()}</td>
              <td className="px-3 py-2 text-right font-mono">{totalUsageTokens(row).toLocaleString()}</td>
            </tr>
          ))}
          {rows.length === 0 && (
            <tr>
              <td className="px-3 py-4 text-center" colSpan={7} style={{ color: "var(--fg-text-dim)" }}>
                No in-app model usage recorded in this period.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
