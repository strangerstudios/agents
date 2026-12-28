"use client";

/**
 * The chat activity renderer — one component, three levels (config.verbosity):
 *
 * - minimal: a spinner + elapsed timer while working; nothing once done.
 * - normal:  friendly current-activity label + timer while working, collapsing
 *            to a "✓ Done in Xs · N tools" line that expands to a friendly list.
 * - verbose: a live list of tool calls while working (plain-words name, key
 *            argument, spinner + elapsed, then a one-line result), delegate
 *            subagents as nested groups streaming their own calls, and a
 *            running status line. Collapses to the "Done" line when the turn
 *            ends; each row opens to show its full call + response.
 *
 * Used both inline per activity segment (interleaved with reply text) and as the
 * pre-message indicator. isTail gates the live view to the last segment.
 */

import { useState } from "react";
import { toolLabel, phaseLabel } from "@/lib/stream/labels";
import { toolTitle } from "@/lib/stream/tool-brief";
import { foldLiveRows, turnStatus } from "@/lib/stream/turn-status";
import { boundedSerialize } from "@/lib/bounded-serialize";
import { useElapsed, useNow, formatDuration, type ThemeProps } from "./shared";
import type { ActivityRow } from "@/lib/stream/events";

/** Live rows shown before older ones fold into "+N earlier". */
const LIVE_ROW_LIMIT = 8;
const LIVE_CHILD_LIMIT = 6;

function activeTool(rows: ActivityRow[]): ActivityRow | undefined {
  return rows.find((r) => r.kind === "tool" && r.active);
}

function liveLabel(props: ThemeProps): string {
  // Surface parallel subagents while they run — otherwise a fan-out of N
  // workers reads as a single anonymous spinner.
  const delegating = props.rows.filter((r) => r.kind === "tool" && r.active && r.toolName === "delegate");
  if (delegating.length) {
    const n = delegating.length;
    return n === 1 ? `Delegating to a subagent` : `Delegating to ${n} subagents`;
  }
  const at = activeTool(props.rows);
  if (at) return toolLabel(at.toolName ?? at.label);
  if (props.phase) return phaseLabel(props.phase);
  return "Working";
}

function totalDuration(rows: ActivityRow[]): number | null {
  const starts = rows.map((r) => r.startedAt).filter((n): n is number => n != null);
  const ends = rows.map((r) => r.endedAt).filter((n): n is number => n != null);
  if (!starts.length || !ends.length) return null;
  return Math.max(...ends) - Math.min(...starts);
}

/** "openai/gpt-x-mini" -> "gpt-x-mini". */
function shortModel(model: string | undefined): string {
  return model ? model.slice(model.lastIndexOf("/") + 1) : "";
}

function Spinner({ size = "h-3 w-3" }: { size?: string }) {
  return (
    <span
      aria-hidden
      className={`${size} inline-block shrink-0 animate-spin rounded-full border-[1.5px] border-current border-t-transparent`}
      style={{ color: "var(--fg-accent)" }}
    />
  );
}

function StatusGlyph({ row }: { row: ActivityRow }) {
  if (row.active) return <Spinner size="h-2.5 w-2.5" />;
  if (row.ok === false) return <span className="w-2.5 shrink-0 text-center" style={{ color: "var(--fg-error-text)" }}>✕</span>;
  return <span className="w-2.5 shrink-0 text-center opacity-50">✓</span>;
}

/** Full call / response / error, shown when a row is opened. */
function CallDetail({ row }: { row: ActivityRow }) {
  const hasError = row.ok === false && row.errorText;
  return (
    <div className="ml-4 mt-0.5 flex flex-col gap-1.5 rounded-md border px-2 py-1.5" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
      {row.input !== undefined && (
        <div>
          <div className="text-[10px] uppercase tracking-wider opacity-60">Call · <span className="font-mono normal-case tracking-normal">{row.toolName}</span></div>
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px]">{boundedSerialize(row.input)}</pre>
        </div>
      )}
      {row.output !== undefined && (
        <div>
          <div className="text-[10px] uppercase tracking-wider opacity-60">Response</div>
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px]">{boundedSerialize(row.output)}</pre>
        </div>
      )}
      {hasError && (
        <div>
          <div className="text-[10px] uppercase tracking-wider opacity-60">Error</div>
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px]">{row.errorText}</pre>
        </div>
      )}
    </div>
  );
}

/** "+N earlier" fold for long live lists. */
function Earlier({ count, onShow }: { count: number; onShow: () => void }) {
  return (
    <button type="button" className="ml-4 self-start opacity-60 hover:opacity-100" onClick={onShow}>
      + {count} earlier
    </button>
  );
}

/**
 * One verbose tool row: glyph, plain-words name, key argument, result, time.
 * Delegate rows are groups: role · tier · model, the task, and the worker's own
 * calls nested underneath (open while running, folded once done).
 */
function ToolLine({ row, now, live, onArtifactClick }: {
  row: ActivityRow;
  now: number | null;
  live: boolean;
  onArtifactClick?: (path: string, toolCallId: string) => void;
}) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const [showCall, setShowCall] = useState(false);
  const [showAllChildren, setShowAllChildren] = useState(false);

  if (row.kind === "notice") {
    return (
      <div className="flex items-baseline gap-1.5">
        <span className="w-2.5 shrink-0 text-center opacity-50">!</span>
        <span className="min-w-0 truncate">{row.label}</span>
      </div>
    );
  }
  if (row.kind === "routing") {
    return (
      <div className="flex items-baseline gap-1.5">
        <span className="w-2.5 shrink-0 text-center opacity-50">·</span>
        <span className="shrink-0">Model</span>
        <span className="min-w-0 truncate font-mono opacity-70">{row.label}</span>
      </div>
    );
  }

  const isDelegate = row.toolName === "delegate";
  const children = row.children ?? [];
  const hasDetail = row.input !== undefined || row.output !== undefined || (row.ok === false && !!row.errorText);
  const groupOpen = isDelegate && (userOpen ?? (live && !!row.active));
  const rowOpen = isDelegate ? groupOpen : showCall;
  const time = row.active
    ? (now != null && row.startedAt != null ? formatDuration(now - row.startedAt) : "")
    : formatDuration(row.durationMs);
  const meta = isDelegate ? [row.tier, shortModel(row.model)].filter(Boolean).join(" · ") : "";
  const arg = isDelegate ? row.detail : row.arg;
  const result = row.active
    ? (isDelegate && children.length ? `${children.length} call${children.length !== 1 ? "s" : ""}` : "")
    : row.result;
  const canToggle = isDelegate ? children.length > 0 || hasDetail : hasDetail;
  const visibleChildren = live && !showAllChildren && children.length > LIVE_CHILD_LIMIT
    ? children.slice(-LIVE_CHILD_LIMIT)
    : children;

  return (
    <div className="flex min-w-0 flex-col">
      <div className="flex min-w-0 items-center gap-1.5">
        <StatusGlyph row={row} />
        <button
          type="button"
          disabled={!canToggle}
          onClick={() => (isDelegate ? setUserOpen(!groupOpen) : setShowCall((v) => !v))}
          className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden text-left enabled:hover:opacity-80 disabled:cursor-default"
          title={row.toolName}
        >
          <span className="min-w-0 shrink truncate" style={{ color: "var(--fg-text-secondary)" }}>
            {isDelegate ? `${toolTitle("delegate")}: ${row.title ?? "auto"}` : toolTitle(row.toolName ?? row.label)}
          </span>
          {meta && <span className="hidden shrink-0 font-mono opacity-60 sm:inline">{meta}</span>}
          {arg && <span className="min-w-0 flex-1 shrink-[20] truncate opacity-70">{arg}</span>}
          {canToggle && <span className="shrink-0 opacity-40">{rowOpen ? "▾" : "▸"}</span>}
        </button>
        {row.path && (
          <button type="button" className="shrink-0 opacity-70 hover:opacity-100" onClick={() => onArtifactClick?.(row.path!, row.toolCallId ?? "")} title={`Open ${row.path}`}>
            ↗
          </button>
        )}
        {result && (
          <span className="max-w-[38%] shrink truncate opacity-70 sm:max-w-[45%]" style={row.ok === false ? { color: "var(--fg-error-text)" } : undefined}>
            {result}
          </span>
        )}
        {time && <span className="shrink-0 tabular-nums opacity-60">{time}</span>}
      </div>
      {isDelegate && groupOpen && (
        <div className="ml-[5px] mt-0.5 flex flex-col gap-0.5 border-l pl-2.5" style={{ borderColor: "var(--fg-elevated-border)" }}>
          {visibleChildren.length < children.length && (
            <Earlier count={children.length - visibleChildren.length} onShow={() => setShowAllChildren(true)} />
          )}
          {visibleChildren.map((c) => (
            <ToolLine key={c.id} row={c} now={now} live={live} onArtifactClick={onArtifactClick} />
          ))}
          {!row.active && (row.childTotal ?? 0) > children.length && (
            <div className="flex items-center gap-1.5 opacity-60">
              <span className="w-2.5 shrink-0" />
              <span>+ {(row.childTotal ?? 0) - children.length} more not recorded</span>
            </div>
          )}
          {row.active && children.length === 0 && (
            <div className="flex items-center gap-1.5 opacity-60">
              <span className="w-2.5 shrink-0" />
              <span>{row.model ? "Thinking…" : "Starting…"}</span>
            </div>
          )}
          {hasDetail && !row.active && (
            <button type="button" className="self-start opacity-50 hover:opacity-100" onClick={() => setShowCall((v) => !v)}>
              {showCall ? "Hide call + response" : "Show call + response"}
            </button>
          )}
        </div>
      )}
      {showCall && hasDetail && <CallDetail row={row} />}
    </div>
  );
}

/** Verbose, while the turn runs: the live rows plus a running status line. */
function VerboseLive(props: ThemeProps) {
  const { rows, events, phase, startedAt } = props;
  const now = useNow();
  const [showAll, setShowAll] = useState(false);
  const listRows = rows.filter((r) => r.kind === "tool" || r.kind === "notice");
  const { visible, hidden } = showAll ? { visible: listRows, hidden: 0 } : foldLiveRows(listRows, LIVE_ROW_LIMIT);
  const status = turnStatus(rows, events, phase);
  const counts = [
    status.helpersRunning > 0 ? `${status.helpersRunning} helper${status.helpersRunning !== 1 ? "s" : ""} running` : "",
    status.toolCalls > 0 ? `${status.toolCalls} tool call${status.toolCalls !== 1 ? "s" : ""}` : "",
  ].filter(Boolean);

  return (
    <div className="my-1.5 flex min-w-0 flex-col gap-0.5 text-xs" style={{ color: "var(--fg-text-muted)" }}>
      {hidden > 0 && <Earlier count={hidden} onShow={() => setShowAll(true)} />}
      {visible.map((r) => (
        <ToolLine key={r.id} row={r} now={now} live onArtifactClick={props.onArtifactClick} />
      ))}
      <div className="flex min-w-0 items-center gap-1.5 pt-0.5" style={{ color: "var(--fg-text-dim)" }}>
        <Spinner size="h-2.5 w-2.5" />
        <span className="flex min-w-0 items-center gap-1.5" role="status" aria-live="polite">
          <span className="shrink-0">{status.verb}…</span>
          {counts.length > 0 && <span className="min-w-0 truncate">· {counts.join(" · ")}</span>}
        </span>
        {startedAt != null && <span className="shrink-0 tabular-nums" aria-hidden>· {formatDuration(now - startedAt)}</span>}
      </div>
    </div>
  );
}

export default function ActivityView(props: ThemeProps) {
  const level = props.config.verbosity;
  const verbose = level === "verbose";
  const minimal = level === "minimal";
  const { isStreaming, isTail, rows, summary } = props;
  const [open, setOpen] = useState(false);
  const elapsed = useElapsed(props.startedAt, isStreaming && isTail && !verbose);

  // ── Working (live view on the streaming tail) ──────────────────────────
  if (isStreaming && isTail) {
    if (verbose) return <VerboseLive {...props} />;
    return (
      <div
        className="my-1.5 inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs"
        style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text-muted)" }}
      >
        <span
          className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent"
          style={{ color: "var(--fg-accent)" }}
        />
        {!minimal && <span>{liveLabel(props)}</span>}
        {props.startedAt != null && (
          <span className="tabular-nums" style={{ color: "var(--fg-text-dim)" }}>{formatDuration(elapsed)}</span>
        )}
      </div>
    );
  }

  // Minimal leaves no trace once the work is done.
  if (minimal) return null;
  if (rows.length === 0) return null;

  const total = totalDuration(rows);
  const toolRows = rows.filter((r) => r.kind === "tool");
  const listRows = rows.filter((r) => r.kind === "tool" || r.kind === "notice" || (verbose && r.kind === "routing"));
  const helperCalls = verbose ? toolRows.reduce((n, r) => n + Math.max(r.childTotal ?? 0, r.children?.length ?? 0), 0) : 0;

  return (
    <div className="my-1.5 text-xs">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1.5 hover:opacity-70"
        style={{ color: "var(--fg-text-dim)" }}
      >
        <span style={{ color: "var(--fg-accent)" }}>✓</span>
        <span>
          {total != null ? `Done in ${formatDuration(total)}` : "Done"}
          {summary.stepCount > 0 ? ` · ${summary.stepCount} step${summary.stepCount !== 1 ? "s" : ""}` : ""}
          {toolRows.length > 0 ? ` · ${toolRows.length} tool${toolRows.length !== 1 ? "s" : ""}` : ""}
          {helperCalls > 0 ? ` · ${helperCalls} by helpers` : ""}
        </span>
        {listRows.length > 0 && <span className="opacity-60">{open ? "▾" : "▸"}</span>}
      </button>
      {open && listRows.length > 0 && (
        <div className="mt-1.5 flex min-w-0 flex-col gap-0.5 pl-3" style={{ color: "var(--fg-text-muted)" }}>
          {verbose
            ? listRows.map((r) => <ToolLine key={r.id} row={r} now={null} live={false} onArtifactClick={props.onArtifactClick} />)
            : listRows.map((r) => (
                <div key={r.id} className="flex items-baseline gap-2" style={{ color: "var(--fg-text-muted)" }}>
                  <span className="opacity-50">·</span>
                  {r.kind === "tool" && r.path ? (
                    <button type="button" className="text-left hover:underline" onClick={() => props.onArtifactClick?.(r.path!, r.toolCallId ?? "")}>
                      {toolLabel(r.toolName ?? r.label)}
                    </button>
                  ) : r.kind === "tool" && r.toolName === "delegate" ? (
                    <span>
                      {toolLabel("delegate")}
                      {r.title ? <span className="opacity-70"> → {r.title}</span> : null}
                      {r.detail ? <span className="opacity-50">: {r.detail}</span> : null}
                    </span>
                  ) : (
                    <span>{r.kind === "tool" ? toolLabel(r.toolName ?? r.label) : r.label}</span>
                  )}
                  {r.ok === false && r.errorText && <span className="max-w-xl truncate opacity-70">— {r.errorText}</span>}
                  {r.durationMs != null && <span className="tabular-nums opacity-60">{formatDuration(r.durationMs)}</span>}
                </div>
              ))}
        </div>
      )}
    </div>
  );
}
