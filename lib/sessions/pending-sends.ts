/**
 * A message sent from the web composer. `after` is the newest row on screen at send time (null: none) and
 * `ahead` the sends still waiting before it: it waits until `ahead + 1` user turns follow that row. Without
 * an anchor (or once a reset drops it) it waits until the transcript holds `need` user turns.
 */
export type PendingSend = { id: string; text: string; need: number; after?: string | null; ahead?: number; sentAt?: number };

type Row = { id: string; role: string };

/**
 * Whether a send is still waiting for its transcript turn. Counting from the anchor, not the whole list:
 * older history merged in by a heal or a page load adds user turns that aren't this send.
 */
export function isPendingSendWaiting(p: PendingSend, items: ReadonlyArray<Row>): boolean {
  if (p.after !== undefined) {
    const at = p.after === null ? -1 : items.findIndex((it) => it.id === p.after);
    if (p.after === null || at >= 0) {
      let users = 0;
      for (let i = at + 1; i < items.length; i++) if (items[i].role === "user") users++;
      return users < (p.ahead ?? 0) + 1;
    }
  }
  return items.filter((it) => it.role === "user").length < p.need;
}

// A reset log re-counts from `need`; the old anchor row may not exist in it.
function unanchored({ after: _after, ahead: _ahead, ...rest }: PendingSend, need: number): PendingSend {
  return { ...rest, need };
}

// "!ls" is logged as "! ls", and the log never holds the "[N files attached]" label the bubble adds.
function norm(text: string): string {
  return text.trim().replace(/\s*\[\d+ files? attached\]$/, "").replace(/^!\s*/, "!").replace(/\s+/g, " ");
}

const SENDER_TAG = /^\[From [^\]\r\n]{1,80}\] /;
// Small skew/rounding margin when comparing harness row timestamps (sometimes whole seconds) against client sentAt.
const SENT_AT_SKEW_MS = 5000;

function parseTsMs(ts: string | null | undefined): number | null {
  if (!ts) return null;
  const n = Date.parse(ts);
  return Number.isFinite(n) ? n : null;
}

/** Split text into normalized non-empty lines, stripping attachment labels and sender tags. */
function normLines(text: string): string[] {
  const stripped = text.trim().replace(/\s*\[\d+ files? attached\]$/, "");
  if (!stripped) return [];
  const out: string[] = [];
  for (const raw of stripped.split(/\r?\n/)) {
    const line = raw.replace(SENDER_TAG, "").replace(/^!\s*/, "!").replace(/\s+/g, " ").trim();
    if (line) out.push(line);
  }
  return out;
}

function findSliceIndex(haystack: ReadonlyArray<string>, needle: ReadonlyArray<string>, from: number): number {
  if (!needle.length || from + needle.length > haystack.length) return -1;
  outer: for (let i = from; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

/**
 * Filter pending sends that are still waiting on the transcript. Matches each send's
 * normalized lines sequentially against user rows after its anchor (or rows at/after
 * `sentAt` when the anchor scrolled out of the loaded window) so multiple sends
 * coalesced into one harness turn all retire together, falling back to row counting.
 */
export function filterWaitingPendingSends(
  pending: ReadonlyArray<PendingSend>,
  items: ReadonlyArray<Row & { text?: string; ts?: string | null }>,
): PendingSend[] {
  if (!pending.length) return [];
  const rowLines = new Map<number, string[]>();
  const consumed = new Map<number, number>();
  const linesAt = (i: number): string[] => {
    let lines = rowLines.get(i);
    if (!lines) {
      lines = normLines(items[i].text ?? "");
      rowLines.set(i, lines);
    }
    return lines;
  };
  const kept: PendingSend[] = [];
  for (const p of pending) {
    let startIdx = -1;
    let minTsMs: number | null = null;
    if (p.after === null) startIdx = 0;
    else if (p.after !== undefined) {
      const at = items.findIndex((it) => it.id === p.after);
      if (at >= 0) startIdx = at + 1;
    }
    // Anchor scrolled past the loaded tail window: gate text matching by send time so older repeats don't match.
    if (startIdx < 0 && typeof p.sentAt === "number" && Number.isFinite(p.sentAt)) {
      startIdx = 0;
      minTsMs = p.sentAt - SENT_AT_SKEW_MS;
    }
    const pLines = normLines(p.text);
    let matched = false;
    if (startIdx >= 0 && pLines.length > 0) {
      for (let i = startIdx; i < items.length; i++) {
        if (items[i].role !== "user" || typeof items[i].text !== "string") continue;
        if (minTsMs !== null) {
          const rowTs = parseTsMs(items[i].ts);
          if (rowTs === null || rowTs < minTsMs) continue;
        }
        const pos = consumed.get(i) ?? 0;
        const at = findSliceIndex(linesAt(i), pLines, pos);
        if (at >= 0) {
          consumed.set(i, at + pLines.length);
          matched = true;
          break;
        }
      }
    }
    if (!matched && isPendingSendWaiting(p, items)) kept.push(p);
  }
  return kept;
}

function matchSequentialSends(
  pending: PendingSend[],
  userRows: ReadonlyArray<{ text: string }>,
): PendingSend[] {
  const cached = userRows.map((r) => normLines(r.text));
  let cursorRow = 0;
  let cursorLine = 0;
  const kept: PendingSend[] = [];
  for (const p of pending) {
    const pLines = normLines(p.text);
    let matched = false;
    for (let i = cursorRow; i < userRows.length; i++) {
      const startLine = i === cursorRow ? cursorLine : 0;
      if (pLines.length > 0) {
        const at = findSliceIndex(cached[i], pLines, startLine);
        if (at >= 0) {
          cursorRow = i;
          cursorLine = at + pLines.length;
          matched = true;
          break;
        }
      } else if (startLine === 0 && norm(userRows[i].text) === norm(p.text)) {
        cursorRow = i + 1;
        cursorLine = 0;
        matched = true;
        break;
      }
    }
    if (!matched) kept.push(p);
  }
  return kept;
}

/**
 * Re-anchor pending sends after the transcript resets (a /clear or /new rolls the harness
 * onto a fresh log, so old turn counts no longer apply). Sends already in the new items are
 * dropped; the rest wait for the turns after them.
 */
export function rebasePendingSends(pending: PendingSend[], items: Array<{ role: string; text: string }>): PendingSend[] {
  const users = items.filter((it) => it.role === "user");
  const kept = matchSequentialSends(pending, users);
  return kept.map((p, i) => unanchored(p, users.length + i + 1));
}

/**
 * A rewritten log still contains the old turns. Drop a pending send only when a user turn
 * that wasn't already on screen repeats it, then re-count what's left against this log.
 */
export function rebaseAfterReset(
  pending: PendingSend[],
  prev: Array<{ id: string; role: string; text: string }>,
  next: Array<{ id: string; role: string; text: string }>,
): PendingSend[] {
  const known = new Set(prev.filter((it) => it.role === "user").map((it) => it.id));
  const fresh = next.filter((it) => it.role === "user" && !known.has(it.id));
  const kept = matchSequentialSends(pending, fresh);
  const n = next.filter((it) => it.role === "user").length;
  return kept.map((p, i) => unanchored(p, n + i + 1));
}

/**
 * A new file matches text. A rewrite of the same file ignores turns already on screen. Sends the old
 * log already showed are dropped first: re-anchoring them would show a delivered message again.
 */
export function rebaseOnReset(
  pending: PendingSend[],
  prev: Array<{ id: string; role: string; text: string }>,
  next: Array<{ id: string; role: string; text: string }>,
  reason: "file" | "rewrite" | undefined,
): PendingSend[] {
  const waiting = filterWaitingPendingSends(pending, prev);
  if (!waiting.length) return waiting;
  return reason === "rewrite" ? rebaseAfterReset(waiting, prev, next) : rebasePendingSends(waiting, next);
}

/** Newest `tail` wins order for ids it shares; rows the tail doesn't know stay in front. */
export function mergeTranscriptTail<T extends { id: string }>(prev: T[], tail: T[]): T[] {
  if (!prev.length) return tail;
  const ids = new Set(tail.map((it) => it.id));
  return [...prev.filter((it) => !ids.has(it.id)), ...tail];
}

/** True once the loaded transcript shows activity (or older pages exist before the tail window). */
export function hasSessionTranscriptStarted(
  items: ReadonlyArray<{ role: string }>,
  beforeCursor?: string | null,
): boolean {
  if (beforeCursor) return true;
  return items.some((it) => it.role === "user" || it.role === "assistant" || it.role === "tool");
}

/** True when a tab-local pending start is obsolete based on inbox state (reply landed or session ended). */
export function shouldClearPendingStart(
  pending: { starting: boolean } | null | undefined,
  inbox?: { lastReplyAt?: string | null; harness?: string | null; sessionOpen?: boolean } | null,
): boolean {
  if (!pending || pending.starting) return false;
  if (inbox?.lastReplyAt) return true;
  return Boolean(inbox?.harness) && inbox?.sessionOpen === false;
}

export type TailRunContext = {
  signal: AbortSignal;
  isCurrent: () => boolean;
  requeue: (opts?: { priority?: boolean }) => void;
};

export type TailRunnerOpts = {
  timeoutMs?: number;
  now?: () => number;
};

/**
 * Coalesces overlapping transcript tail fetches: normal polls queue one follow-up
 * instead of aborting an in-flight read, while a forced or higher-priority read
 * (e.g. a steer heal) preempts the active fetch.
 */
export function createTailRunner(opts: TailRunnerOpts = {}) {
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const now = opts.now ?? Date.now;
  let gen = 0;
  let active = true;
  let queued: { fn: (ctx: TailRunContext) => Promise<void>; priority: boolean } | null = null;
  let inFlight: { abort: AbortController; startedAt: number; priority: boolean } | null = null;

  const run = async (
    fn: (ctx: TailRunContext) => Promise<void>,
    runOpts: { force?: boolean; priority?: boolean } = {},
  ): Promise<void> => {
    if (!active) return;
    const priority = Boolean(runOpts.priority);
    if (inFlight) {
      // A background-throttled timeout can fire after a synchronous visibility wake handler.
      const stale = timeoutMs > 0 && now() - inFlight.startedAt >= timeoutMs;
      if (!runOpts.force && !(priority && !inFlight.priority) && !stale) {
        queued = { fn, priority: priority || Boolean(queued?.priority) };
        return;
      }
      inFlight.abort.abort();
    }
    const myGen = ++gen;
    const abort = new AbortController();
    const entry = { abort, startedAt: now(), priority };
    inFlight = entry;
    const timer = timeoutMs > 0 ? setTimeout(() => abort.abort(), timeoutMs) : null;
    try {
      await fn({
        signal: abort.signal,
        isCurrent: () => active && myGen === gen,
        requeue: (nextOpts) => {
          if (active && myGen === gen) queued = { fn, priority: Boolean(nextOpts?.priority) || Boolean(queued?.priority) };
        },
      });
    } finally {
      if (timer) clearTimeout(timer);
      if (inFlight === entry) {
        inFlight = null;
        if (queued && active) {
          const next = queued;
          queued = null;
          void run(next.fn, { priority: next.priority });
        }
      }
    }
  };

  const reset = () => {
    active = true;
    gen += 1;
    queued = null;
    inFlight?.abort.abort();
    inFlight = null;
  };

  const cancel = () => {
    active = false;
    gen += 1;
    queued = null;
    inFlight?.abort.abort();
    inFlight = null;
  };

  return { run, reset, cancel, isActive: () => active };
}
