/**
 * Compaction hand-back for top orchestrator chats. Every compaction the watcher sees in an
 * orchestrator's transcript is logged in orchestrator_compactions, and the state digest
 * (digest.ts) goes back to the session once:
 *  - through the Claude Code SessionStart "compact" hook (scripts/orchestrator-compact-hook.mjs),
 *    which claims the compaction with POST /api/orchestrator/compactions before the next step, or
 *  - otherwise on the orchestrator's next wake (events.ts), which works for every harness.
 * A hook claim and a transcript marker for the same compaction are matched by time, so the
 * digest is never sent both ways.
 */
import { createId, getDb, getThread } from "@/lib/db";
import { getWorkspace } from "@/lib/workspaces";
import { orchestratorRole } from "./links";
import { buildOrchestratorDigest } from "./digest";
import { HANDBACK_INTRO } from "./app-message-markers";

/** A transcript marker this long after a hook claim (or a claim this long after a marker) is the same compaction. */
export const HOOK_MATCH_BEFORE_MS = 60_000;
export const HOOK_MATCH_AFTER_MS = 3 * 60_000;
/** Claude Code may still be running the hook when the marker lands; the wake waits this long for its claim. */
export const HOOK_GRACE_MS = 20_000;
export const HANDBACK_MAX_ATTEMPTS = 3;
/**
 * A hand-back not delivered within this long is dropped. Long: it waits for the session to go quiet,
 * which can take hours of work, and its digest is built fresh at delivery anyway.
 */
export const HANDBACK_TTL_MS = 12 * 60 * 60_000;
const RETRY_BACKOFF_MS = [5_000, 30_000, 120_000];
/** A claimed send this old with no outcome was cut off by a restart. */
const SENDING_STALE_MS = 5 * 60_000;
const KEEP_ROWS_MS = 30 * 24 * 60 * 60_000;

export { HANDBACK_LEAD } from "./app-message-markers";

export type CompactionRow = {
  id: string;
  thread_id: string;
  user_id: number;
  harness: string | null;
  compaction_key: string;
  trig: string | null;
  compacted_at: number;
  detected_at: number;
  pre_tokens: number | null;
  post_tokens: number | null;
  handback_status: string;
  handback_via: string | null;
  digest_chars: number | null;
  delivered_at: number | null;
  attempts: number;
  next_attempt_at: number;
  claimed_at: number | null;
  error: string | null;
};

export type CompactionMarker = { id: string; ts?: string | null; compaction?: { trigger?: string | null; preTokens?: number | null; postTokens?: number | null } | null };

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

/** True for a transcript item that marks a compaction (see lib/sessions/transcript.js). */
export function isCompactionItem(it: { role?: string; compaction?: unknown } | null | undefined): boolean {
  return !!it && it.role === "system" && !!it.compaction && typeof it.compaction === "object";
}

/** Only a top orchestrator (not anyone's worker) gets hand-backs — either an orchestrator workspace or a root thread managing workers. */
export function takesHandback(threadId: string): boolean {
  const thread = getThread(threadId);
  if (!thread) return false;
  const ws = thread.workspace_id ? getWorkspace(thread.workspace_id) : null;
  const role = orchestratorRole(threadId, ws);
  if (role?.kind === "orchestrator") return true;
  if (role?.kind === "worker") return false;
  return !!getDb().prepare("SELECT 1 FROM orchestrator_workers WHERE orchestrator_thread_id = ? LIMIT 1").get(threadId);
}

export const BOUNDARY_COMPACT_HARNESSES = new Set(["claude", "codex"]);
export const BOUNDARY_COMPACT_COOLDOWN_MS = 5 * 60_000;
const boundaryTriggerHistory = new Map<string, { at: number; tokens: number }>();

/** True while a decision card on this thread is mid-delivery ('resolving'). */
export function hasResolvingCard(threadId: string): boolean {
  return !!getDb().prepare("SELECT 1 FROM orchestrator_decisions WHERE thread_id = ? AND status = 'resolving' LIMIT 1").get(threadId);
}

/** True while a compaction hand-back on this thread is mid-delivery ('sending'). */
export function hasSendingHandback(threadId: string): boolean {
  return !!getDb().prepare("SELECT 1 FROM orchestrator_compactions WHERE thread_id = ? AND handback_status = 'sending' LIMIT 1").get(threadId);
}

/** Whether to trigger a quiet-boundary `/compact` before delivering pending worker updates. */
export function shouldBoundaryCompact(opts: {
  threadId: string;
  harness: string | null | undefined;
  threshold: number | null | undefined;
  contextTokens: number | null | undefined;
  now?: number;
}): boolean {
  const now = opts.now ?? Date.now();
  if (!opts.threshold || !opts.harness || !BOUNDARY_COMPACT_HARNESSES.has(opts.harness)) return false;
  if (opts.contextTokens === null || opts.contextTokens === undefined || !Number.isFinite(opts.contextTokens) || opts.contextTokens < opts.threshold) return false;
  if (!takesHandback(opts.threadId)) return false;
  if (hasResolvingCard(opts.threadId) || hasSendingHandback(opts.threadId)) return false;
  const prev = boundaryTriggerHistory.get(opts.threadId);
  if (prev && (now - prev.at < BOUNDARY_COMPACT_COOLDOWN_MS || prev.tokens === opts.contextTokens)) return false;
  return true;
}

export function markBoundaryCompacted(threadId: string, contextTokens: number, now = Date.now()): void {
  boundaryTriggerHistory.set(threadId, { at: now, tokens: contextTokens });
}

export function resetBoundaryCompactState(): void {
  boundaryTriggerHistory.clear();
}

/** The text the orchestrator gets: a one-line lead plus the digest. */
export function handbackText(threadId: string, userId: number): { text: string; digestChars: number } {
  const d = buildOrchestratorDigest(threadId, userId);
  return {
    text: `${HANDBACK_INTRO}\n${d.text}`,
    digestChars: d.chars,
  };
}

/**
 * Log a compaction seen in the transcript. A hook claim made around the same time covers it
 * (delivered already); otherwise it waits for the next wake. Returns true when the row is new.
 */
export function recordCompaction(opts: { threadId: string; harness: string | null; marker: CompactionMarker; now?: number; hookGraceMs?: number }): boolean {
  const now = opts.now ?? Date.now();
  const db = getDb();
  const thread = getThread(opts.threadId);
  if (!thread) return false;
  const parsed = opts.marker.ts ? Date.parse(opts.marker.ts) : NaN;
  const at = Number.isFinite(parsed) ? parsed : now;
  const meta = opts.marker.compaction ?? {};
  const grace = opts.hookGraceMs ?? hookGraceFor(opts.threadId, opts.harness);
  return db.transaction(() => {
    const id = `ocp_${createId(12)}`;
    const res = db.prepare(`
      INSERT OR IGNORE INTO orchestrator_compactions
        (id, thread_id, user_id, harness, compaction_key, trig, compacted_at, detected_at, pre_tokens, post_tokens, next_attempt_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, opts.threadId, thread.user_id, opts.harness, `m:${opts.marker.id}`, meta.trigger ?? null, at, now, num(meta.preTokens), num(meta.postTokens), now + grace);
    if (res.changes === 0) return false;
    const hook = db.prepare(`
      SELECT * FROM orchestrator_compactions
       WHERE thread_id = ? AND compaction_key LIKE 'hook:%' AND compacted_at BETWEEN ? AND ?
       ORDER BY ABS(compacted_at - ?) LIMIT 1
    `).get(opts.threadId, at - HOOK_MATCH_BEFORE_MS, at + HOOK_MATCH_AFTER_MS, at) as CompactionRow | undefined;
    if (hook) {
      // One row per compaction: the marker row takes the hook's delivery.
      db.prepare("DELETE FROM orchestrator_compactions WHERE id = ?").run(hook.id);
      db.prepare(`
        UPDATE orchestrator_compactions SET handback_status = ?, handback_via = 'hook', digest_chars = ?, delivered_at = ?, trig = COALESCE(trig, ?)
         WHERE id = ?
      `).run(hook.handback_status, hook.digest_chars, hook.delivered_at, hook.trig, id);
    }
    return true;
  })();
}

/**
 * The SessionStart hook delivered (or is about to deliver) the digest for a compaction that
 * just happened. Marks a matching undelivered marker row as handled by the hook, or records a
 * hook row the marker will merge into. Returns the hand-back text.
 */
export function claimByHook(opts: { threadId: string; userId: number; trigger?: string | null; harness?: string | null; now?: number }): { text: string; digestChars: number; rowId: string; alreadySent: boolean } {
  const now = opts.now ?? Date.now();
  const db = getDb();
  let alreadySent = false;
  const rowId = db.transaction(() => {
    // Claude Code runs the hook before it writes the boundary, so a marker found here is either this
    // compaction seen early (still waiting) or an earlier one. Only a wake send of it means "already out".
    const marker = db.prepare(`
      SELECT id, handback_status, handback_via FROM orchestrator_compactions
       WHERE thread_id = ? AND compaction_key LIKE 'm:%' AND compacted_at BETWEEN ? AND ?
         AND NOT (handback_status = 'delivered' AND handback_via = 'hook')
       ORDER BY compacted_at DESC LIMIT 1
    `).get(opts.threadId, now - HOOK_MATCH_AFTER_MS, now + HOOK_MATCH_BEFORE_MS) as { id: string; handback_status: string; handback_via: string | null } | undefined;
    if (marker && (marker.handback_status === "sending" || marker.handback_status === "delivered")) {
      alreadySent = true;
      return marker.id;
    }
    if (marker) {
      // Waiting (or failed/expired): the hook delivers it now.
      db.prepare("UPDATE orchestrator_compactions SET handback_status = 'delivered', handback_via = 'hook', delivered_at = ?, trig = COALESCE(trig, ?) WHERE id = ?")
        .run(now, opts.trigger ?? null, marker.id);
      return marker.id;
    }
    const id = `ocp_${createId(12)}`;
    db.prepare(`
      INSERT INTO orchestrator_compactions
        (id, thread_id, user_id, harness, compaction_key, trig, compacted_at, detected_at, handback_status, handback_via, delivered_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'delivered', 'hook', ?)
    `).run(id, opts.threadId, opts.userId, opts.harness ?? "claude", `hook:${now}:${createId(4)}`, opts.trigger ?? null, now, now, now);
    return id;
  })();
  if (alreadySent) return { text: "", digestChars: 0, rowId, alreadySent };
  const { text, digestChars } = handbackText(opts.threadId, opts.userId);
  db.prepare("UPDATE orchestrator_compactions SET digest_chars = ? WHERE id = ?").run(digestChars, rowId);
  return { text, digestChars, rowId, alreadySent };
}

/**
 * How long a new marker waits for a hook claim before the wake may send it: only for a Claude Code
 * orchestrator whose hook has claimed a compaction before (an operator who never installed it waits for nothing).
 */
export function hookGraceFor(threadId: string, harness: string | null): number {
  if (harness !== "claude") return 0;
  const used = getDb().prepare("SELECT 1 FROM orchestrator_compactions WHERE thread_id = ? AND handback_via = 'hook' LIMIT 1").get(threadId);
  return used ? HOOK_GRACE_MS : 0;
}

/** Undelivered hand-backs due now, oldest first. */
export function pendingHandbacks(threadId: string, now = Date.now()): CompactionRow[] {
  return getDb().prepare(`
    SELECT * FROM orchestrator_compactions
     WHERE thread_id = ? AND handback_status IN ('pending', 'retry') AND next_attempt_at <= ? AND attempts < ?
     ORDER BY compacted_at
  `).all(threadId, now, HANDBACK_MAX_ATTEMPTS) as CompactionRow[];
}

/** Threads with a hand-back due now (heartbeat). */
export function threadsWithDueHandbacks(now = Date.now()): string[] {
  return (getDb().prepare(`
    SELECT DISTINCT thread_id AS id FROM orchestrator_compactions
     WHERE handback_status IN ('pending', 'retry') AND next_attempt_at <= ? AND attempts < ?
  `).all(now, HANDBACK_MAX_ATTEMPTS) as Array<{ id: string }>).map((r) => r.id);
}

/**
 * Claim every due hand-back for a wake: one digest covers them all. Returns the text and the
 * claimed row ids, or null when none is due.
 */
export function claimHandbacks(threadId: string, now = Date.now()): { ids: string[]; text: string; digestChars: number } | null {
  const db = getDb();
  const due = pendingHandbacks(threadId, now);
  if (!due.length) return null;
  const thread = getThread(threadId);
  if (!thread) return null;
  const { text, digestChars } = handbackText(threadId, thread.user_id);
  const mark = db.prepare("UPDATE orchestrator_compactions SET handback_status = 'sending', handback_via = 'wake', attempts = attempts + 1, digest_chars = ?, claimed_at = ? WHERE id = ?");
  for (const r of due) mark.run(digestChars, now, r.id);
  return { ids: due.map((r) => r.id), text, digestChars };
}

export function confirmHandbacks(ids: string[], now = Date.now()): void {
  const mark = getDb().prepare("UPDATE orchestrator_compactions SET handback_status = 'delivered', delivered_at = ?, error = NULL WHERE id = ?");
  for (const id of ids) mark.run(now, id);
}

/** A failed send: back off and retry, or give up after the last attempt. Returns ms until the next try, or null. */
export function releaseHandbacks(ids: string[], reason: string, now = Date.now()): number | null {
  const db = getDb();
  let next: number | null = null;
  for (const id of ids) {
    const r = db.prepare("SELECT attempts FROM orchestrator_compactions WHERE id = ?").get(id) as { attempts: number } | undefined;
    if (!r) continue;
    if (r.attempts >= HANDBACK_MAX_ATTEMPTS) {
      db.prepare("UPDATE orchestrator_compactions SET handback_status = 'failed', error = ? WHERE id = ?").run(reason.slice(0, 300), id);
      continue;
    }
    const backoff = RETRY_BACKOFF_MS[Math.min(r.attempts - 1, RETRY_BACKOFF_MS.length - 1)];
    db.prepare("UPDATE orchestrator_compactions SET handback_status = 'retry', next_attempt_at = ?, error = ? WHERE id = ?").run(now + backoff, reason.slice(0, 300), id);
    next = next === null ? backoff : Math.min(next, backoff);
  }
  return next;
}

/** Close out stale hand-backs (and rows left 'sending' by a restart), and drop old rows. */
export function sweepHandbacks(now = Date.now()): void {
  const db = getDb();
  db.prepare("UPDATE orchestrator_compactions SET handback_status = 'expired' WHERE handback_status IN ('pending', 'retry') AND detected_at <= ?").run(now - HANDBACK_TTL_MS);
  db.prepare("UPDATE orchestrator_compactions SET handback_status = 'failed', error = COALESCE(error, 'out of attempts') WHERE handback_status IN ('pending', 'retry') AND attempts >= ?").run(HANDBACK_MAX_ATTEMPTS);
  // A send left in flight by a restart (claimed long ago, never confirmed or released).
  db.prepare("UPDATE orchestrator_compactions SET handback_status = 'retry', next_attempt_at = ? WHERE handback_status = 'sending' AND claimed_at <= ?").run(now, now - SENDING_STALE_MS);
  db.prepare("DELETE FROM orchestrator_compactions WHERE detected_at < ?").run(now - KEEP_ROWS_MS);
}

/** Fill in context size after a compaction once the harness log shows it (rows that lack it). */
export function notePostCompactionContext(threadId: string, tokens: number | null, now = Date.now()): void {
  if (tokens === null || !Number.isFinite(tokens) || tokens <= 0) return;
  getDb().prepare(`
    UPDATE orchestrator_compactions SET post_tokens = ?
     WHERE thread_id = ? AND post_tokens IS NULL AND compaction_key LIKE 'm:%' AND detected_at >= ?
       AND (pre_tokens IS NULL OR ? < pre_tokens)
       AND id = (SELECT id FROM orchestrator_compactions WHERE thread_id = ? AND compaction_key LIKE 'm:%' ORDER BY compacted_at DESC LIMIT 1)
  `).run(Math.round(tokens), threadId, now - 2 * 60 * 60_000, Math.round(tokens), threadId);
}

/** Does this thread have a logged compaction still missing its after-size? */
export function wantsPostContext(threadId: string, now = Date.now()): boolean {
  return !!getDb().prepare(`
    SELECT 1 FROM orchestrator_compactions
     WHERE thread_id = ? AND post_tokens IS NULL AND compaction_key LIKE 'm:%' AND detected_at >= ? LIMIT 1
  `).get(threadId, now - 2 * 60 * 60_000);
}

export type CompactionLogEntry = {
  id: string;
  harness: string | null;
  trigger: string | null;
  compactedAt: string;
  detectedAt: string;
  preTokens: number | null;
  postTokens: number | null;
  handback: { status: string; via: string | null; digestChars: number | null; deliveredAt: string | null; attempts: number; error: string | null };
  source: "transcript" | "hook";
};

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** Newest-first compaction log for one thread. */
export function listCompactions(threadId: string, limit = 20): CompactionLogEntry[] {
  const rows = getDb().prepare("SELECT * FROM orchestrator_compactions WHERE thread_id = ? ORDER BY compacted_at DESC, rowid DESC LIMIT ?")
    .all(threadId, Math.max(1, Math.min(limit, 200))) as CompactionRow[];
  return rows.map((r) => ({
    id: r.id,
    harness: r.harness,
    trigger: r.trig,
    compactedAt: iso(r.compacted_at)!,
    detectedAt: iso(r.detected_at)!,
    preTokens: r.pre_tokens,
    postTokens: r.post_tokens,
    handback: { status: r.handback_status, via: r.handback_via, digestChars: r.digest_chars, deliveredAt: iso(r.delivered_at), attempts: r.attempts, error: r.error },
    source: r.compaction_key.startsWith("hook:") ? "hook" : "transcript",
  }));
}
