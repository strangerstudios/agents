"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { registerComponent } from "@/lib/plugins/types";

type RunStatus =
  | "queued"
  | "running"
  | "ok"
  | "partial"
  | "error"
  | "timed_out"
  | "orphaned"
  | "skipped_overlap"
  | "skipped_misfire"
  | "skipped_disabled";

type JobRun = {
  id: number;
  trigger: "schedule" | "manual";
  status: RunStatus;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  summary: string | null;
  error: string | null;
  created_at: string;
};

type SchedulerJob = {
  id: number;
  name: string;
  job_type: string;
  schedule_kind: "cron" | "interval";
  schedule_expr: string | null;
  schedule_human: string;
  interval_seconds: number | null;
  timezone: string | null;
  config: Record<string, unknown>;
  enabled: boolean;
  paused_note: string | null;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: RunStatus | null;
  consecutive_failures: number;
  ai_description: string | null;
  ai_described_at: string | null;
  updated_at: string;
  latestRun?: JobRun | null;
  activeRun?: boolean;
};

type SchedulerStatus = {
  enabled: boolean;
  runnerId: string | null;
  lastTickAt: string | null;
  healthy: boolean;
  recentRuns: Array<{
    id: number;
    job_id: number;
    job_name: string;
    status: RunStatus;
    trigger: "schedule" | "manual";
    started_at: string | null;
    created_at: string;
    duration_ms: number | null;
    summary: string | null;
  }>;
  upcoming: Array<{
    job_id: number;
    name: string;
    next_run_at: string;
  }>;
};

type Preview = { human: string; next: string[] };

type DescribeResult = {
  description: string | null;
  cached: boolean;
  generated_at: string | null;
  error?: string;
};

type JobDraft = {
  name: string;
  enabled: boolean;
  paused_note: string;
  schedule_kind: "cron" | "interval";
  schedule_expr: string;
  timezone: string;
  intervalValue: number;
  intervalUnit: "minutes" | "hours" | "days";
  config: Record<string, unknown>;
  configJson: string;
};

const inputClass =
  "w-full rounded-md border bg-transparent px-2.5 py-1.5 text-sm outline-none focus:ring-1";
const inputStyle = {
  borderColor: "var(--fg-elevated-border)",
  color: "var(--fg-text)",
};
const buttonClass =
  "rounded-md border px-3 py-1.5 text-xs font-medium transition hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-40";

let pendingSelectJobId: number | null = null;

function openScheduler(jobId?: number) {
  pendingSelectJobId = jobId ?? null;
  window.dispatchEvent(new CustomEvent("agents:navigate-view", { detail: { view: "scheduler" } }));
}

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await response.json()) as T & {
    error?: string;
    issues?: Array<{ path?: Array<string | number>; message: string }>;
  };
  if (!response.ok) {
    const issue = data.issues?.map((item) => `${item.path?.join(".") || "config"}: ${item.message}`).join("; ");
    throw new Error(issue || data.error || `Request failed (${response.status})`);
  }
  return data;
}

function relativeTime(value: string | null): string {
  if (!value) return "Never";
  const timestamp = new Date(value).getTime();
  if (Number.isNaN(timestamp)) return value;
  const seconds = Math.round((timestamp - Date.now()) / 1000);
  const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (Math.abs(seconds) < 60) return formatter.format(seconds, "second");
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return formatter.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 48) return formatter.format(hours, "hour");
  return formatter.format(Math.round(hours / 24), "day");
}

function relAgo(iso: string): string {
  const age = Math.max(0, Date.now() - new Date(iso).getTime());
  if (age < 60_000) {
    return "now";
  }
  if (age < 3_600_000) {
    return `${Math.round(age / 60_000)}m ago`;
  }
  if (age < 86_400_000) {
    return `${Math.round(age / 3_600_000)}h ago`;
  }
  return `${Math.round(age / 86_400_000)}d ago`;
}

function relIn(iso: string): string {
  const remaining = new Date(iso).getTime() - Date.now();
  if (remaining <= 0) {
    return "due";
  }
  if (remaining < 3_600_000) {
    return `in ${Math.max(1, Math.round(remaining / 60_000))}m`;
  }
  if (remaining < 86_400_000) {
    return `in ${Math.round(remaining / 3_600_000)}h`;
  }
  return `in ${Math.round(remaining / 86_400_000)}d`;
}

function statusColor(status: RunStatus | null): string {
  if (status === "ok") return "#22c55e";
  if (status === "partial" || status?.startsWith("skipped_")) return "#eab308";
  if (status === "error" || status === "timed_out" || status === "orphaned") return "#ef4444";
  return "#9ca3af";
}

function StatusChip({ status }: { status: RunStatus | null }) {
  if (!status) return <span className="text-[11px] opacity-50">No runs</span>;
  const color = statusColor(status);
  return (
    <span
      className="inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide"
      style={{ color, background: `color-mix(in srgb, ${color} 14%, transparent)` }}
    >
      {status.replaceAll("_", " ")}
    </span>
  );
}

function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (checked: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={(event) => {
        event.stopPropagation();
        onChange(!checked);
      }}
      className="relative h-5 w-9 shrink-0 rounded-full transition"
      style={{ background: checked ? "var(--fg-accent, #22d3ee)" : "var(--fg-elevated)" }}
    >
      <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition ${checked ? "left-[18px]" : "left-0.5"}`} />
    </button>
  );
}

function draftFromJob(job: SchedulerJob): JobDraft {
  const seconds = job.interval_seconds || 3600;
  let intervalUnit: JobDraft["intervalUnit"] = "minutes";
  let divisor = 60;
  if (seconds % 86400 === 0) {
    intervalUnit = "days";
    divisor = 86400;
  } else if (seconds % 3600 === 0) {
    intervalUnit = "hours";
    divisor = 3600;
  }
  return {
    name: job.name,
    enabled: job.enabled,
    paused_note: job.paused_note || "",
    schedule_kind: job.schedule_kind,
    schedule_expr: job.schedule_expr || "0 * * * *",
    timezone: job.timezone || "UTC",
    intervalValue: seconds / divisor,
    intervalUnit,
    config: { ...job.config },
    configJson: JSON.stringify(job.config, null, 2),
  };
}

function schedulePayload(draft: JobDraft) {
  const multipliers = { minutes: 60, hours: 3600, days: 86400 };
  return {
    schedule_kind: draft.schedule_kind,
    schedule_expr: draft.schedule_kind === "cron" ? draft.schedule_expr : null,
    timezone: draft.schedule_kind === "cron" ? draft.timezone : null,
    interval_seconds:
      draft.schedule_kind === "interval"
        ? Math.round(draft.intervalValue * multipliers[draft.intervalUnit])
        : null,
  };
}

function SchedulerList({
  jobs,
  selectedId,
  status,
  onSelect,
  onToggle,
}: {
  jobs: SchedulerJob[];
  selectedId: number | null;
  status: SchedulerStatus | null;
  onSelect: (job: SchedulerJob) => void;
  onToggle: (job: SchedulerJob, enabled: boolean) => void;
}) {
  return (
    <aside className="w-[38%] min-w-[280px] overflow-y-auto border-r" style={{ borderColor: "var(--fg-elevated-border)" }}>
      <div className="border-b px-4 py-3" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <h2 className="text-sm font-semibold">Scheduled jobs</h2>
        <p className="text-xs opacity-55">{jobs.length} active definitions</p>
      </div>
      {status && !status.healthy && (
        <div className="m-3 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-600">
          Scheduler unhealthy{status.enabled ? ". The runner has not ticked recently." : ". The scheduler is disabled."}
        </div>
      )}
      {jobs.map((job) => (
        <button
          key={job.id}
          type="button"
          onClick={() => onSelect(job)}
          className="w-full border-b px-4 py-3 text-left transition hover:bg-black/5"
          style={{
            borderColor: "var(--fg-elevated-border)",
            background: selectedId === job.id ? "var(--fg-elevated)" : undefined,
          }}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="truncate text-sm font-medium">{job.name}</div>
              <div className="text-[11px] opacity-55">{job.job_type}</div>
            </div>
            <Toggle checked={job.enabled} onChange={(value) => onToggle(job, value)} label={`${job.enabled ? "Disable" : "Enable"} ${job.name}`} />
          </div>
          <div className="mt-2 truncate text-xs opacity-70">{job.schedule_human}</div>
          <div className="mt-2 flex items-center justify-between gap-2 text-[11px]">
            <span className="flex items-center gap-1.5"><StatusChip status={job.last_status} /> {relativeTime(job.last_run_at)}</span>
            <span className="opacity-55">Next {relativeTime(job.next_run_at)}</span>
          </div>
        </button>
      ))}
    </aside>
  );
}

function NumberField({ label, value, onChange }: { label: string; value: unknown; onChange: (value: number) => void }) {
  return (
    <label className="text-xs">
      <span className="mb-1 block opacity-65">{label}</span>
      <input type="number" min="0" value={Number(value ?? 0)} onChange={(event) => onChange(Number(event.target.value))} className={inputClass} style={inputStyle} />
    </label>
  );
}

const DIGEST_PRESET_OPTIONS = [
  { value: "digest", label: "Digest — themed roundup" },
  { value: "notes", label: "Notes — short picks with takes" },
  { value: "briefing", label: "Briefing — 2–3 featured analyses + bulleted reads" },
] as const;

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function DigestPostConfigEditor({ draft, setDraft }: { draft: JobDraft; setDraft: (draft: JobDraft) => void }) {
  const parsed = parseJsonObject(draft.configJson);
  const style =
    parsed && parsed.style && typeof parsed.style === "object" && !Array.isArray(parsed.style)
      ? (parsed.style as Record<string, unknown>)
      : {};
  const preset = typeof style.preset === "string" ? style.preset : "digest";
  const updateStyle = (patch: Record<string, unknown>) => {
    if (!parsed) return;
    const nextStyle: Record<string, unknown> = { ...style, ...patch };
    for (const [k, v] of Object.entries(nextStyle)) {
      if (v === undefined) delete nextStyle[k];
    }
    const nextConfig = { ...parsed, style: nextStyle };
    setDraft({ ...draft, config: nextConfig, configJson: JSON.stringify(nextConfig, null, 2) });
  };
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <label className="text-xs sm:col-span-3">
          <span className="mb-1 block opacity-65">Format preset</span>
          <select
            value={preset}
            disabled={!parsed}
            onChange={(event) => {
              const nextPreset = event.target.value;
              const maxItems = typeof style.maxItems === "number" && style.maxItems >= 1 ? style.maxItems : 10;
              const defaultMaxFeatured = Math.min(3, maxItems);
              const defaultMinFeatured = Math.min(2, defaultMaxFeatured);
              updateStyle(
                nextPreset === "briefing"
                  ? {
                      preset: nextPreset,
                      minFeatured:
                        typeof style.minFeatured === "number"
                          ? Math.min(style.minFeatured, defaultMaxFeatured)
                          : defaultMinFeatured,
                      maxFeatured:
                        typeof style.maxFeatured === "number"
                          ? Math.min(style.maxFeatured, maxItems)
                          : defaultMaxFeatured,
                    }
                  : { preset: nextPreset, minFeatured: undefined, maxFeatured: undefined },
              );
            }}
            className={inputClass}
            style={inputStyle}
          >
            {DIGEST_PRESET_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
        </label>
        {preset === "briefing" && (
          <>
            <label className="text-xs">
              <span className="mb-1 block opacity-65">Min featured</span>
              <input
                type="number"
                min="1"
                disabled={!parsed}
                value={typeof style.minFeatured === "number" ? style.minFeatured : 2}
                onChange={(event) => {
                  const n = Number(event.target.value);
                  if (Number.isInteger(n) && n >= 1) updateStyle({ minFeatured: n });
                }}
                className={inputClass}
                style={inputStyle}
              />
            </label>
            <label className="text-xs">
              <span className="mb-1 block opacity-65">Max featured</span>
              <input
                type="number"
                min="1"
                disabled={!parsed}
                value={typeof style.maxFeatured === "number" ? style.maxFeatured : 3}
                onChange={(event) => {
                  const n = Number(event.target.value);
                  if (Number.isInteger(n) && n >= 1) updateStyle({ maxFeatured: n });
                }}
                className={inputClass}
                style={inputStyle}
              />
            </label>
          </>
        )}
      </div>
      <textarea
        rows={10}
        value={draft.configJson}
        onChange={(event) => setDraft({ ...draft, configJson: event.target.value })}
        spellCheck={false}
        className={`${inputClass} font-mono text-xs`}
        style={inputStyle}
      />
    </div>
  );
}

function ConfigEditor({ jobType, draft, setDraft }: { jobType: string; draft: JobDraft; setDraft: (draft: JobDraft) => void }) {
  const setConfig = (key: string, value: unknown) => setDraft({ ...draft, config: { ...draft.config, [key]: value } });
  if (jobType === "feeds:cycle") {
    return (
      <div className="grid grid-cols-2 gap-3">
        {(["skim", "read", "deep", "readingList"] as const).map((key) => (
          <NumberField key={key} label={key === "readingList" ? "Reading list" : key[0].toUpperCase() + key.slice(1)} value={draft.config[key]} onChange={(value) => setConfig(key, value)} />
        ))}
        <label className="col-span-2 flex items-center gap-2 text-xs">
          <input type="checkbox" checked={Boolean(draft.config.refreshInterests)} onChange={(event) => setConfig("refreshInterests", event.target.checked)} />
          Refresh interests
        </label>
      </div>
    );
  }
  if (jobType === "feeds:refresh_interests") {
    return (
      <label className="flex items-center gap-2 text-xs">
        <input type="checkbox" checked={Boolean(draft.config.force)} onChange={(event) => setConfig("force", event.target.checked)} />
        Force refresh
      </label>
    );
  }
  if (jobType === "feeds:digest_post") {
    return <DigestPostConfigEditor draft={draft} setDraft={setDraft} />;
  }
  return (
    <textarea
      rows={8}
      value={draft.configJson}
      onChange={(event) => setDraft({ ...draft, configJson: event.target.value })}
      spellCheck={false}
      className={`${inputClass} font-mono text-xs`}
      style={inputStyle}
    />
  );
}

function RunHistory({ runs }: { runs: JobRun[] }) {
  const [selectedRun, setSelectedRun] = useState<number | null>(null);
  const [expandedError, setExpandedError] = useState<number | null>(null);
  const selectRun = (run: JobRun) => {
    setSelectedRun(run.id);
    document.getElementById(`scheduler-run-${run.id}`)?.scrollIntoView({ block: "nearest" });
  };
  return (
    <section>
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide opacity-65">Run history</h3>
      <div className="mb-3 flex flex-wrap gap-1">
        {runs.slice(0, 60).map((run) => (
          <button
            key={run.id}
            type="button"
            title={`${run.status} · ${new Date(run.started_at || run.created_at).toLocaleString()}`}
            aria-label={`Select ${run.status} run`}
            onClick={() => selectRun(run)}
            className={`h-2.5 w-2.5 rounded-full transition hover:scale-150 ${selectedRun === run.id ? "ring-2 ring-offset-1" : ""}`}
            style={{ background: statusColor(run.status) }}
          />
        ))}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead className="opacity-55"><tr><th className="pb-2 pr-3">Status</th><th className="pr-3">Trigger</th><th className="pr-3">Started</th><th className="pr-3">Duration</th><th>Summary</th></tr></thead>
          <tbody>
            {runs.map((run) => (
              <tr
                id={`scheduler-run-${run.id}`}
                key={run.id}
                className="border-t align-top"
                style={{ borderColor: "var(--fg-elevated-border)", background: selectedRun === run.id ? "var(--fg-elevated)" : undefined }}
              >
                <td className="py-2 pr-3"><StatusChip status={run.status} /></td>
                <td className="py-2 pr-3 capitalize">{run.trigger}</td>
                <td className="py-2 pr-3 whitespace-nowrap" title={run.started_at ? new Date(run.started_at).toLocaleString() : undefined}>{relativeTime(run.started_at || run.created_at)}</td>
                <td className="py-2 pr-3 whitespace-nowrap">{run.duration_ms == null ? "—" : run.duration_ms < 1000 ? `${run.duration_ms}ms` : `${(run.duration_ms / 1000).toFixed(1)}s`}</td>
                <td className="py-2">
                  <span>{run.summary || "—"}</span>
                  {run.error && (
                    <div>
                      <button type="button" onClick={() => setExpandedError(expandedError === run.id ? null : run.id)} className="mt-1 text-red-500 underline">{expandedError === run.id ? "Hide error" : "Show error"}</button>
                      {expandedError === run.id && <pre className="mt-1 max-w-xl whitespace-pre-wrap rounded bg-red-500/10 p-2 text-[11px] text-red-500">{run.error}</pre>}
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!runs.length && <p className="py-6 text-center text-xs opacity-50">No runs yet.</p>}
      </div>
    </section>
  );
}

function SchedulerDetail({ job, onChanged, onArchived }: { job: SchedulerJob; onChanged: (job: SchedulerJob) => void; onArchived: () => void }) {
  const [draft, setDraft] = useState(() => draftFromJob(job));
  const [runs, setRuns] = useState<JobRun[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [description, setDescription] = useState(job.ai_description);
  const [descriptionError, setDescriptionError] = useState(false);
  const [describing, setDescribing] = useState(false);
  const selectedJobIdRef = useRef(job.id);
  const jobRef = useRef(job);
  const onChangedRef = useRef(onChanged);
  const describeRequestRef = useRef(0);
  selectedJobIdRef.current = job.id;
  jobRef.current = job;
  onChangedRef.current = onChanged;

  useEffect(() => {
    setDraft(draftFromJob(job));
    setMessage("");
  }, [job]);

  const requestDescription = useCallback(async (force: boolean) => {
    const selectedJob = jobRef.current;
    const jobId = selectedJob.id;
    const requestId = describeRequestRef.current + 1;
    describeRequestRef.current = requestId;
    setDescribing(true);
    setDescriptionError(false);
    try {
      const data = await api<DescribeResult>(
        "POST",
        `/api/scheduler/jobs/${jobId}/describe`,
        force ? { force: true } : undefined,
      );
      if (
        selectedJobIdRef.current !== jobId ||
        describeRequestRef.current !== requestId
      ) {
        return;
      }
      setDescription(data.description);
      setDescriptionError(Boolean(data.error && !data.description));
      onChangedRef.current({
        ...jobRef.current,
        ai_description: data.description,
        ai_described_at: data.generated_at,
      });
    } catch {
      if (
        selectedJobIdRef.current === jobId &&
        describeRequestRef.current === requestId &&
        !jobRef.current.ai_description
      ) {
        setDescriptionError(true);
      }
    } finally {
      if (
        selectedJobIdRef.current === jobId &&
        describeRequestRef.current === requestId
      ) {
        setDescribing(false);
      }
    }
  }, []);

  useEffect(() => {
    const selectedJob = jobRef.current;
    setDescription(selectedJob.ai_description);
    setDescriptionError(false);
    void requestDescription(false);
  }, [job.id, requestDescription]);

  const loadRuns = useCallback(async () => {
    try {
      const data = await api<{ runs: JobRun[] }>("GET", `/api/scheduler/jobs/${job.id}/runs?limit=60`);
      setRuns(data.runs);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  }, [job.id]);

  useEffect(() => {
    void loadRuns();
  }, [loadRuns]);

  const active = Boolean(job.activeRun || runs.some((run) => run.status === "queued" || run.status === "running"));
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => void loadRuns(), 5000);
    return () => window.clearInterval(timer);
  }, [active, loadRuns]);

  useEffect(() => {
    const timer = window.setTimeout(async () => {
      try {
        const multipliers = { minutes: 60, hours: 3600, days: 86400 };
        const data = await api<Preview>("POST", "/api/scheduler/preview", {
          schedule_kind: draft.schedule_kind,
          schedule_expr: draft.schedule_kind === "cron" ? draft.schedule_expr : null,
          timezone: draft.schedule_kind === "cron" ? draft.timezone : null,
          interval_seconds:
            draft.schedule_kind === "interval"
              ? Math.round(draft.intervalValue * multipliers[draft.intervalUnit])
              : null,
        });
        setPreview(data);
        setPreviewError("");
      } catch (error) {
        setPreview(null);
        setPreviewError(error instanceof Error ? error.message : String(error));
      }
    }, 350);
    return () => window.clearTimeout(timer);
  }, [draft.schedule_kind, draft.schedule_expr, draft.timezone, draft.intervalValue, draft.intervalUnit]);

  const save = async () => {
    setSaving(true);
    setMessage("");
    try {
      let config = draft.config;
      if (job.job_type !== "feeds:cycle" && job.job_type !== "feeds:refresh_interests") {
        config = JSON.parse(draft.configJson) as Record<string, unknown>;
      }
      const data = await api<{ job: SchedulerJob }>("PATCH", `/api/scheduler/jobs/${job.id}`, {
        name: draft.name,
        enabled: draft.enabled,
        paused_note: draft.enabled ? null : draft.paused_note || null,
        ...schedulePayload(draft),
        config,
      });
      onChanged({ ...data.job, latestRun: job.latestRun, activeRun: active });
      setMessage("Saved.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  const runNow = async () => {
    setMessage("");
    try {
      await api<{ runId: number }>("POST", `/api/scheduler/jobs/${job.id}/run`);
      onChanged({ ...job, activeRun: true });
      await loadRuns();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  };

  const archive = async () => {
    if (!window.confirm(`Archive “${job.name}”? This will disable the job.`)) return;
    try {
      await api<{ ok: true }>("DELETE", `/api/scheduler/jobs/${job.id}`);
      onArchived();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <main className="flex-1 overflow-y-auto">
      <div className="sticky top-0 z-10 flex items-center gap-3 border-b px-5 py-3" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-page-bg)" }}>
        <input aria-label="Job name" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} className="min-w-0 flex-1 bg-transparent text-lg font-semibold outline-none" />
        <span className="rounded px-2 py-1 text-[11px]" style={{ background: "var(--fg-elevated)" }}>{job.job_type}</span>
        <Toggle checked={draft.enabled} onChange={(enabled) => setDraft({ ...draft, enabled })} label={`${draft.enabled ? "Disable" : "Enable"} ${job.name}`} />
        <button type="button" disabled={active} onClick={runNow} className={buttonClass} style={{ borderColor: "var(--fg-accent, #22d3ee)", color: "var(--fg-accent, #22d3ee)" }}>{active ? "Running…" : "Run Now"}</button>
        <button type="button" onClick={archive} className={buttonClass} style={{ borderColor: "#ef4444", color: "#ef4444" }}>Archive</button>
      </div>
      <div className="space-y-6 p-5">
        <section>
          <div className="mb-2 flex items-center justify-between gap-3">
            <span className="text-[10px] uppercase tracking-wider opacity-60">
              What it does
            </span>
            <button
              type="button"
              onClick={() => void requestDescription(true)}
              disabled={describing}
              className="rounded px-2 py-1 text-[10px] transition hover:opacity-70 disabled:cursor-not-allowed disabled:opacity-40"
              style={{ color: "var(--fg-text-dim, var(--fg-text))" }}
            >
              ↻ Regenerate
            </button>
          </div>
          <p
            className="text-sm"
            style={{ color: "var(--fg-text-dim, var(--fg-text))" }}
          >
            {describing && !description
              ? "Generating…"
              : descriptionError && !description
                ? "Description unavailable."
                : description || "Description unavailable."}
          </p>
        </section>
        {!draft.enabled && (
          <label className="block text-xs">
            <span className="mb-1 block font-medium">Pause note</span>
            <input value={draft.paused_note} onChange={(event) => setDraft({ ...draft, paused_note: event.target.value })} placeholder="Why is this job paused?" className={inputClass} style={inputStyle} />
          </label>
        )}
        <section>
          <h3 className="mb-3 text-xs font-semibold uppercase tracking-wide opacity-65">Schedule</h3>
          <div className="grid grid-cols-2 gap-3">
            <label className="text-xs"><span className="mb-1 block opacity-65">Kind</span><select value={draft.schedule_kind} onChange={(event) => setDraft({ ...draft, schedule_kind: event.target.value as JobDraft["schedule_kind"] })} className={inputClass} style={inputStyle}><option value="cron">Cron</option><option value="interval">Interval</option></select></label>
            {draft.schedule_kind === "cron" ? (
              <>
                <label className="text-xs"><span className="mb-1 block opacity-65">Cron expression</span><input value={draft.schedule_expr} onChange={(event) => setDraft({ ...draft, schedule_expr: event.target.value })} className={inputClass} style={inputStyle} /></label>
                <label className="text-xs"><span className="mb-1 block opacity-65">Timezone</span><input list="scheduler-timezones" value={draft.timezone} onChange={(event) => setDraft({ ...draft, timezone: event.target.value })} className={inputClass} style={inputStyle} /><datalist id="scheduler-timezones"><option value="UTC" /><option value="America/New_York" /><option value="America/Chicago" /><option value="America/Denver" /><option value="America/Los_Angeles" /><option value="Europe/London" /><option value="Asia/Tokyo" /></datalist></label>
              </>
            ) : (
              <div className="grid grid-cols-2 gap-2"><label className="text-xs"><span className="mb-1 block opacity-65">Every</span><input type="number" min="1" value={draft.intervalValue} onChange={(event) => setDraft({ ...draft, intervalValue: Number(event.target.value) })} className={inputClass} style={inputStyle} /></label><label className="text-xs"><span className="mb-1 block opacity-65">Unit</span><select value={draft.intervalUnit} onChange={(event) => setDraft({ ...draft, intervalUnit: event.target.value as JobDraft["intervalUnit"] })} className={inputClass} style={inputStyle}><option value="minutes">Minutes</option><option value="hours">Hours</option><option value="days">Days</option></select></label></div>
            )}
          </div>
          <div className="mt-3 rounded-md p-3 text-xs" style={{ background: "var(--fg-elevated)" }}>
            {previewError ? <span className="text-red-500">{previewError}</span> : preview ? <><div className="font-medium">{preview.human}</div><div className="mt-1 opacity-60">Next: {preview.next.map((time) => new Date(time).toLocaleString()).join(" · ")}</div></> : "Checking schedule…"}
          </div>
        </section>
        <section>
          <h3 className="mb-3 text-xs font-semibold uppercase tracking-wide opacity-65">Configuration</h3>
          <ConfigEditor jobType={job.job_type} draft={draft} setDraft={setDraft} />
        </section>
        <div className="flex items-center gap-3">
          <button type="button" onClick={save} disabled={saving || Boolean(previewError)} className={buttonClass} style={{ borderColor: "var(--fg-accent, #22d3ee)", background: "var(--fg-accent, #22d3ee)", color: "var(--fg-accent-text)" }}>{saving ? "Saving…" : "Save changes"}</button>
          {message && <span className={`text-xs ${message === "Saved." ? "text-green-500" : "text-red-500"}`}>{message}</span>}
        </div>
        <RunHistory runs={runs} />
      </div>
    </main>
  );
}

export function SchedulerView() {
  const [jobs, setJobs] = useState<SchedulerJob[]>([]);
  const [status, setStatus] = useState<SchedulerStatus | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const [jobsData, statusData] = await Promise.all([
        api<{ jobs: SchedulerJob[] }>("GET", "/api/scheduler/jobs"),
        api<SchedulerStatus>("GET", "/api/scheduler/status"),
      ]);
      setJobs(jobsData.jobs);
      setStatus(statusData);
      setSelectedId((current) => {
        const pending = pendingSelectJobId;
        pendingSelectJobId = null;
        return pending ?? current ?? jobsData.jobs[0]?.id ?? null;
      });
      setError("");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  const selected = useMemo(() => jobs.find((job) => job.id === selectedId) || null, [jobs, selectedId]);
  const updateJob = (updated: SchedulerJob) => setJobs((current) => current.map((job) => job.id === updated.id ? { ...job, ...updated } : job));
  const toggle = async (job: SchedulerJob, enabled: boolean) => {
    updateJob({ ...job, enabled });
    try {
      const data = await api<{ job: SchedulerJob }>("PATCH", `/api/scheduler/jobs/${job.id}`, { enabled, paused_note: enabled ? null : job.paused_note });
      updateJob({ ...job, ...data.job });
    } catch (caught) {
      updateJob(job);
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  return (
    <div className="flex h-full min-h-0" style={{ color: "var(--fg-text)" }}>
      <SchedulerList jobs={jobs} selectedId={selectedId} status={status} onSelect={(job) => setSelectedId(job.id)} onToggle={toggle} />
      {selected ? <SchedulerDetail job={selected} onChanged={updateJob} onArchived={() => { setJobs((current) => current.filter((job) => job.id !== selected.id)); setSelectedId(jobs.find((job) => job.id !== selected.id)?.id ?? null); }} /> : <div className="flex flex-1 items-center justify-center text-sm opacity-50">{error || "No scheduled jobs."}</div>}
      {error && selected && <div className="fixed bottom-4 right-4 rounded bg-red-600 px-3 py-2 text-xs text-white">{error}</div>}
    </div>
  );
}

function SchedulerDashCard() {
  const [jobs, setJobs] = useState<SchedulerJob[] | null>(null);
  const [status, setStatus] = useState<SchedulerStatus | null>(null);
  useEffect(() => {
    Promise.all([
      api<{ jobs: SchedulerJob[] }>("GET", "/api/scheduler/jobs"),
      api<SchedulerStatus>("GET", "/api/scheduler/status"),
    ]).then(([jobsData, statusData]) => {
      setJobs(jobsData.jobs);
      setStatus(statusData);
    }).catch(() => setJobs([]));
  }, []);
  if (!jobs) return <div className="text-xs opacity-60">Loading…</div>;
  const failing = jobs.filter((job) => job.consecutive_failures > 0);
  const enabledCount = jobs.filter((job) => job.enabled).length;
  const stalled = !status?.healthy;
  const badgeText = stalled
    ? "Scheduler stalled"
    : failing.length > 0
      ? `${jobs.length - failing.length}/${jobs.length} healthy`
      : `${jobs.length} jobs OK`;
  const badgeColor = stalled
    ? "#ef4444"
    : failing.length > 0
      ? "#f59e0b"
      : "var(--fg-accent, #22d3ee)";
  return (
    <div className="text-xs">
      <div className="mb-2 flex items-center justify-between">
        <button
          className="rounded-full px-2 py-0.5 text-[10px] font-medium transition hover:opacity-70"
          onClick={() => openScheduler()}
          style={{ background: "var(--fg-elevated)", color: badgeColor }}
          type="button"
        >
          {badgeText}
        </button>
        {failing.length > 0 && (
          <span className="text-[10px]" style={{ color: "#ef4444" }}>
            {failing.length} failing
          </span>
        )}
      </div>
      <button
        className="grid w-full grid-cols-3 gap-2 text-left transition hover:opacity-70"
        onClick={() => openScheduler()}
        type="button"
      >
        <SchedulerStatBig value={jobs.length} label="jobs" />
        <SchedulerStatBig value={enabledCount} label="enabled" />
        <SchedulerStatBig value={jobs.length - enabledCount} label="disabled" />
      </button>
      {status && status.recentRuns.length > 0 && (
        <div className="my-3 flex flex-wrap gap-[3px]">
          {[...status.recentRuns].reverse().map((run) => (
            <button
              key={run.id}
              className="h-2.5 w-2.5 rounded-full transition hover:scale-150"
              onClick={() => openScheduler(run.job_id)}
              style={{ background: statusColor(run.status) }}
              title={`${run.job_name} · ${run.status} · ${run.trigger} · ${relAgo(run.started_at || run.created_at)}`}
              type="button"
            />
          ))}
        </div>
      )}
      <div className="mt-3 text-[10px] uppercase tracking-wider opacity-60">Upcoming</div>
      {status && status.upcoming.length > 0 ? (
        <div className="mt-1">
          {status.upcoming.map((entry) => (
            <button
              key={entry.job_id}
              className="flex w-full items-center justify-between gap-3 py-1 text-left transition hover:opacity-70"
              onClick={() => openScheduler(entry.job_id)}
              type="button"
            >
              <span className="min-w-0 truncate">{entry.name}</span>
              <span
                className="shrink-0"
                style={{ color: "var(--fg-text-muted)" }}
              >
                {relIn(entry.next_run_at)}
              </span>
            </button>
          ))}
        </div>
      ) : (
        <div
          className="mt-1 py-1"
          style={{ color: "var(--fg-text-muted)" }}
        >
          No upcoming runs.
        </div>
      )}
    </div>
  );
}

function SchedulerStatBig({ value, label }: { value: string | number; label: string }) {
  return (
    <span className="flex flex-col">
      <span className="text-lg font-semibold leading-tight" style={{ color: "var(--fg-text)" }}>
        {value}
      </span>
      <span className="text-[10px] uppercase tracking-wider opacity-60">{label}</span>
    </span>
  );
}

registerComponent("scheduler/View", SchedulerView);
registerComponent("scheduler/DashCard", SchedulerDashCard);
