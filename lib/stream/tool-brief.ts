/**
 * Tool briefs for the verbose activity view and delegate tracing:
 *
 * - one-line briefs: a plain-words tool title, the key argument (query, URL
 *   host, file), and a result summary ("Found 12 results", "Read github.com
 *   (3.2k chars)", "Failed: 404 Not Found");
 * - enrichActivityRows(): folds those briefs plus delegate workers' live
 *   subtool events (or their persisted trace) into the built activity rows;
 * - instrumentWorkerTools(): the server-side wrapper that makes a delegate
 *   worker's tool calls emit those events and record the trace.
 *
 * Shared by server and client. No value imports so node:test loads it directly.
 */

import type { ActivityEvent, ActivityRow } from "./events";

/** Plain-words titles for tools whose raw names read badly. */
const TOOL_TITLES: Record<string, string> = {
  web_search: "Web search",
  webSearch: "Web search",
  readUrl: "Read",
  read_url: "Read",
  web_fetch: "Fetch",
  webFetch: "Fetch",
  recallMemory: "Recall memory",
  storeMemory: "Store memory",
  readFile: "Read file",
  writeFile: "Write file",
  editFile: "Edit file",
  patchFile: "Patch file",
  listFiles: "List files",
  updateArtifact: "Write document",
  patchArtifact: "Edit document",
  delegate: "Subagent",
};

/** "listOpenTickets" -> "List open tickets"; known tools use TOOL_TITLES. */
export function toolTitle(toolName: string): string {
  if (TOOL_TITLES[toolName]) return TOOL_TITLES[toolName];
  const words = toolName
    .replace(/[_\-.]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => ((w.match(/[A-Z]/g) ?? []).length > 1 ? w : w.toLowerCase()));
  if (!words.length) return toolName;
  const out = words.join(" ");
  return out.charAt(0).toUpperCase() + out.slice(1);
}

function clip(s: string, n: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat;
}

/** "https://github.com/a/b/issues/1?x" -> "github.com/a/b/issues/1". */
export function shortUrl(raw: string, max = 60): string {
  try {
    const u = new URL(raw);
    const path = u.pathname === "/" ? "" : u.pathname.replace(/\/$/, "");
    return clip(`${u.host.replace(/^www\./, "")}${path}`, max);
  } catch {
    return clip(raw, max);
  }
}

function hostOf(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    return new URL(raw).host.replace(/^www\./, "");
  } catch {
    return null;
  }
}

type Rec = Record<string, unknown>;

function rec(v: unknown): Rec | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v : null;
}

/** Mask credentials that show up in commands, queries, and error text. */
export function redactSecrets(s: string): string {
  return s
    .replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 •••")
    .replace(/\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|pwd|key)\s*[=:]\s*["']?)[^\s"'&]+/gi, "$1•••")
    .replace(/\b(Authorization\s*:\s*["']?)(?!Bearer\b|Basic\b|token\b|•)[^\s"']{8,}/gi, "$1•••")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|[sr]k_(?:live|test)_[A-Za-z0-9]{8,}|whsec_[A-Za-z0-9]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[A-Z0-9]{16})/g, "•••");
}

/**
 * The argument that says what a call is about: query, URL, file, command, task.
 * Credentials are masked before clipping, so a cut can't leave a token fragment.
 */
export function toolKeyArg(input: unknown, max = 80): string {
  const fit = (s: string) => clip(redactSecrets(s), max);
  if (typeof input === "string") return fit(input);
  const r = rec(input);
  if (!r) return "";
  const url = str(r.url) ?? str(r.href);
  if (url) return shortUrl(redactSecrets(url), max);
  const query = str(r.query) ?? str(r.q) ?? str(r.search) ?? str(r.pattern);
  if (query) {
    const scope = str(r.repo) ?? str(r.site);
    return fit(scope ? `${query} · ${scope}` : query);
  }
  const first = str(r.path) ?? str(r.file) ?? str(r.filePath) ?? str(r.command) ?? str(r.cmd)
    ?? str(r.task) ?? str(r.title) ?? str(r.name) ?? str(r.prompt) ?? str(r.id);
  return first ? fit(first) : "";
}

/** "1.2k chars" / "340 chars". */
export function charCount(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k chars` : `${n} chars`;
}

/** Trim an error to its useful core: "read-url exited 2: Error: HTTP 503 Service Unavailable" -> "503 Service Unavailable". */
export function shortError(input: string, max = 80): string {
  // Mask before clipping, so a cut can't leave a token fragment.
  const raw = redactSecrets(input);
  const http = raw.match(/\bHTTP\s+(\d{3})(?:\s+([A-Za-z][A-Za-z ]{0,40}))?/);
  if (http) return `${http[1]}${http[2] ? ` ${http[2].trim()}` : ""}`;
  const cleaned = raw.replace(/^[\w-]+ exited \d+:\s*/, "").replace(/^(?:Error:\s*)+/, "");
  return clip(cleaned || raw, max);
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** One-line result summary, or "" when nothing useful can be said. */
export function toolResultBrief(
  toolName: string,
  output: unknown,
  opts: { input?: unknown; ok?: boolean; errorText?: string } = {},
): string {
  const out = rec(output);
  const err = opts.errorText ?? str(out?.error);
  if (err) return `Failed: ${shortError(err)}`;
  if (opts.ok === false) return "Failed";
  if (output == null) return "";
  if (typeof output === "string") return output.trim() ? `Got ${charCount(output.length)}` : "Empty result";
  if (Array.isArray(output)) return output.length ? plural(output.length, "item") : "No results";
  if (!out) return "Done";

  if (toolName === "delegate" && typeof out.summary === "string") {
    const steps = typeof out.steps === "number" && out.steps > 0 ? ` · ${plural(out.steps, "step")}` : "";
    return `Returned ${charCount(out.summary.length)}${steps}`;
  }
  for (const key of ["results", "memories", "matches", "items", "files", "entries", "hits"]) {
    const list = out[key];
    if (Array.isArray(list)) {
      if (!list.length) return "No results";
      return key === "memories" ? `Recalled ${plural(list.length, "memory", "memories")}` : `Found ${plural(list.length, "result")}`;
    }
  }
  if (typeof out.content === "string") {
    const host = hostOf(rec(opts.input)?.url) ?? hostOf(out.url);
    const size = charCount(out.content.length);
    if (host) return `Read ${host} (${size})`;
    const path = str(out.path);
    return path ? `Read ${clip(path, 40)} (${size})` : `Got ${size}`;
  }
  if (typeof out.answer === "string") return `Answered (${charCount(out.answer.length)})`;
  if (typeof out.text === "string") return `Got ${charCount(out.text.length)}`;
  const path = str(out.path);
  if (path && typeof out.action === "string") return `Saved ${clip(path, 50)}`;
  if (typeof out.count === "number") return `Found ${plural(out.count, "result")}`;
  return "Done";
}

/** One child tool call a delegate worker made, persisted in the delegate's output. */
export type DelegateTraceEntry = {
  id: string;
  name: string;
  arg?: string;
  ok: boolean;
  ms: number;
  result?: string;
};

/** What the orchestrating model sees of a delegate output: everything but the UI trace. */
export function stripDelegateTrace(output: unknown): Record<string, unknown> {
  const { trace: _trace, traceTotal: _total, ...rest } = rec(output) ?? {};
  void _trace;
  void _total;
  return rest;
}

/** Child calls a delegate made in all, including ones past the trace cap. */
export function readDelegateTraceTotal(output: unknown): number {
  const total = rec(output)?.traceTotal;
  return typeof total === "number" && total >= 0 ? total : readDelegateTrace(output).length;
}

/** Read a delegate output's persisted trace, ignoring malformed entries. */
export function readDelegateTrace(output: unknown): DelegateTraceEntry[] {
  const list = rec(output)?.trace;
  if (!Array.isArray(list)) return [];
  return list.flatMap((e): DelegateTraceEntry[] => {
    const r = rec(e);
    if (!r || typeof r.name !== "string" || typeof r.id !== "string") return [];
    return [{
      id: r.id,
      name: r.name,
      arg: typeof r.arg === "string" ? r.arg : undefined,
      ok: r.ok !== false,
      ms: typeof r.ms === "number" ? r.ms : 0,
      result: typeof r.result === "string" ? r.result : undefined,
    }];
  });
}

type SubagentInfo = { profile: string; model: string; tier?: string };

/** Child rows for one delegate call from live subtool events, in start order. */
function liveChildren(events: ActivityEvent[], parentToolCallId: string): ActivityRow[] {
  const rows: ActivityRow[] = [];
  const byId = new Map<string, ActivityRow>();
  for (const e of events) {
    if (e.kind === "subtool-start" && e.parentToolCallId === parentToolCallId) {
      const row: ActivityRow = {
        id: `${parentToolCallId}/${e.toolCallId}`,
        kind: "tool",
        label: e.toolName,
        toolName: e.toolName,
        toolCallId: e.toolCallId,
        arg: e.arg,
        startedAt: e.at,
        active: true,
      };
      byId.set(e.toolCallId, row);
      rows.push(row);
    } else if (e.kind === "subtool-end" && e.parentToolCallId === parentToolCallId) {
      const row = byId.get(e.toolCallId);
      if (!row) continue;
      row.active = false;
      row.ok = e.ok;
      row.endedAt = e.at;
      row.result = e.result;
      if (row.startedAt != null) row.durationMs = e.at - row.startedAt;
    }
  }
  return rows;
}

/** Child rows for one delegate call from its persisted output trace. */
function traceChildren(parentToolCallId: string, output: unknown): ActivityRow[] {
  return readDelegateTrace(output).map((t) => ({
    id: `${parentToolCallId}/${t.id}`,
    kind: "tool" as const,
    label: t.name,
    toolName: t.name,
    toolCallId: t.id,
    arg: t.arg,
    ok: t.ok,
    result: t.result,
    durationMs: t.ms,
    active: false,
  }));
}

/**
 * Verbose pass over built rows (returns new rows): key argument + result brief
 * on tool rows; delegate rows get the worker's model/tier and its own calls as
 * `children` (live events while streaming, else the persisted trace).
 */
export function enrichActivityRows(rows: ActivityRow[], events: ActivityEvent[] = []): ActivityRow[] {
  const subagents = new Map<string, SubagentInfo>();
  for (const e of events) {
    if (e.kind === "subagent-start") subagents.set(e.parentToolCallId, { profile: e.profile, model: e.model, tier: e.tier });
  }
  return rows.map((row) => {
    if (row.kind !== "tool") return row;
    const name = row.toolName ?? row.label;
    const next: ActivityRow = { ...row };
    // Tools that report failure as `{ error }` still "succeed" at the SDK level.
    if (!row.active && str(rec(row.output)?.error)) next.ok = false;
    if (!row.active) {
      next.result = toolResultBrief(name, row.output, { input: row.input, ok: row.ok, errorText: row.errorText }) || undefined;
    }
    if (name !== "delegate") {
      next.arg = toolKeyArg(row.input) || undefined;
      return next;
    }
    const id = row.toolCallId ?? row.id;
    const out = rec(row.output);
    const inp = rec(row.input);
    const live = subagents.get(id);
    // Output's profile wins; else the live worker's routed profile over the requested/"auto" one.
    if (!str(out?.profile) && live?.profile) next.title = live.profile;
    next.model = str(out?.model) ?? live?.model ?? undefined;
    next.tier = str(out?.tier) ?? live?.tier ?? str(inp?.modelTier) ?? undefined;
    const fromEvents = liveChildren(events, id);
    const children = fromEvents.length ? fromEvents : traceChildren(id, row.output);
    next.childTotal = fromEvents.length ? fromEvents.length : Math.max(children.length, readDelegateTraceTotal(row.output));
    // A finished delegate's still-open child rows can't be running anymore.
    next.children = row.active ? children : children.map((c) => (c.active ? { ...c, active: false } : c));
    return next;
  });
}

/** Max child calls kept in a delegate's persisted trace. */
export const MAX_TRACE_ENTRIES = 40;

type ExecFn = (input: unknown, options?: unknown) => unknown;

/**
 * Wrap a delegate worker's tools: each call emits subtool-start / subtool-end
 * (tagged with the parent delegate call) and lands in the returned trace.
 */
export function instrumentWorkerTools<T extends Record<string, unknown>>(
  tools: T,
  opts: {
    parentToolCallId?: string;
    emit?: (event: ActivityEvent) => void;
    now?: () => number;
    maxTrace?: number;
  } = {},
): { tools: T; trace: DelegateTraceEntry[]; close: () => { trace: DelegateTraceEntry[]; total: number } } {
  const now = opts.now ?? Date.now;
  // After close() (the delegate returned), stragglers neither emit nor touch the trace.
  let closed = false;
  let total = 0;
  const max = opts.maxTrace ?? MAX_TRACE_ENTRIES;
  const parent = opts.parentToolCallId;
  const emit = (event: ActivityEvent) => {
    if (closed || !parent || !opts.emit) return;
    try {
      opts.emit(event);
    } catch {
      // Live events are best-effort; never fail the worker's tool call.
    }
  };
  const trace: DelegateTraceEntry[] = [];
  let seq = 0;
  const out: Record<string, unknown> = {};

  for (const [name, def] of Object.entries(tools)) {
    const exec = (def as { execute?: ExecFn } | null)?.execute;
    if (typeof exec !== "function") {
      out[name] = def;
      continue;
    }
    out[name] = {
      ...(def as object),
      execute: async (input: unknown, options?: unknown) => {
        const given = (options as { toolCallId?: unknown } | undefined)?.toolCallId;
        const id = typeof given === "string" && given ? given : `${name}-${seq}`;
        seq++;
        const startedAt = now();
        const arg = toolKeyArg(input) || undefined;
        emit({ kind: "subtool-start", at: startedAt, parentToolCallId: parent!, toolCallId: id, toolName: name, arg });
        let ok = true;
        let result = "";
        try {
          const res = await exec(input, options);
          const err = res && typeof res === "object" ? (res as { error?: unknown }).error : undefined;
          ok = !err;
          result = toolResultBrief(name, res, { input });
          return res;
        } catch (e) {
          ok = false;
          result = `Failed: ${shortError(e instanceof Error ? e.message : String(e))}`;
          throw e;
        } finally {
          const endedAt = now();
          emit({ kind: "subtool-end", at: endedAt, parentToolCallId: parent!, toolCallId: id, toolName: name, ok, result: result || undefined });
          if (!closed) {
            total++;
            if (trace.length < max) trace.push({ id, name, arg, ok, ms: endedAt - startedAt, result: result || undefined });
          }
        }
      },
    };
  }
  const close = () => {
    closed = true;
    return { trace: trace.slice(), total };
  };
  return { tools: out as T, trace, close };
}
