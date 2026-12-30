/**
 * Unfiled-ask nudges: when an orchestrator turn asks the user something without filing a
 * decision card, one nudge per turn is queued for the orchestrator (never the user) and rides
 * its next wake. Every nudge row is kept with its delivery status and whether a card followed
 * (`result`: card_filed | dismissed | no_card, with the agent's ```decision-none reason in
 * `dismissReason`), for offline evals.
 */
import { createId, getDb } from "@/lib/db";
import { dismissalReasons, evaluateOrchestratorTurn, formatNudge, NUDGE_LEAD, NUDGE_MARKER, turnFiledDecision, type AskMode, type TurnVerdict } from "./unfiled-ask";

export const NUDGE_TTL_MS = 10 * 60_000;
export const NUDGE_MAX_ATTEMPTS = 3;
/** A card filed this long after a nudge still counts as following it. */
export const NUDGE_FOLLOW_WINDOW_MS = 60 * 60_000;
const RETRY_BACKOFF_MS = [5_000, 30_000, 120_000];

export type AskNudge = {
  id: string;
  threadId: string;
  turnKey: string;
  asks: string[];
  createdAt: number;
  deliveredAt: number | null;
  attempts: number;
  status: string;
  result: string | null;
  cardDecisionId: string | null;
  resultAt: number | null;
  dismissReason: string | null;
};

type NudgeRow = {
  id: string;
  thread_id: string;
  turn_key: string;
  asks_json: string;
  created_at: number;
  delivered_at: number | null;
  attempts: number;
  status: string;
  result: string | null;
  card_decision_id: string | null;
  result_at: number | null;
  dismiss_reason: string | null;
};

function toNudge(r: NudgeRow): AskNudge {
  let asks: string[] = [];
  try { asks = JSON.parse(r.asks_json); } catch { /* keep empty */ }
  return {
    id: r.id, threadId: r.thread_id, turnKey: r.turn_key, asks, createdAt: r.created_at, deliveredAt: r.delivered_at,
    attempts: r.attempts, status: r.status, result: r.result, cardDecisionId: r.card_decision_id, resultAt: r.result_at,
    dismissReason: r.dismiss_reason ?? null,
  };
}

/** Undelivered nudges from earlier turns are moot once a newer turn finished. */
export function staleOlderNudges(threadId: string, turnKey: string, now = Date.now()): void {
  getDb().prepare(
    "UPDATE orchestrator_ask_nudges SET delivered_at = ?, status = 'stale' WHERE thread_id = ? AND delivered_at IS NULL AND turn_key != ?",
  ).run(now, threadId, turnKey);
}

/** Queue the nudge for one turn; a second call for the same turn is a no-op (one nudge per turn). */
export function recordAskNudge(opts: { threadId: string; turnKey: string; asks: string[]; now?: number }): AskNudge | null {
  const now = opts.now ?? Date.now();
  const db = getDb();
  const owner = db.prepare("SELECT user_id FROM threads WHERE id = ?").get(opts.threadId) as { user_id: number } | undefined;
  if (!owner || opts.asks.length === 0) return null;
  const id = `onu_${createId(12)}`;
  const inserted = db.transaction(() => {
    const res = db.prepare(`
      INSERT OR IGNORE INTO orchestrator_ask_nudges (id, thread_id, user_id, turn_key, asks_json, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, opts.threadId, owner.user_id, opts.turnKey, JSON.stringify(opts.asks), now, now + NUDGE_TTL_MS);
    if (res.changes === 0) return false;
    staleOlderNudges(opts.threadId, opts.turnKey, now);
    return true;
  })();
  if (!inserted) return null;
  return toNudge(db.prepare("SELECT * FROM orchestrator_ask_nudges WHERE id = ?").get(id) as NudgeRow);
}

/** The nudge due for delivery on this thread, if any. */
export function pendingAskNudge(threadId: string, now = Date.now()): AskNudge | null {
  const row = getDb().prepare(`
    SELECT * FROM orchestrator_ask_nudges
     WHERE thread_id = ? AND delivered_at IS NULL AND attempts < ? AND expires_at > ? AND next_attempt_at <= ?
     ORDER BY created_at DESC, rowid DESC LIMIT 1
  `).get(threadId, NUDGE_MAX_ATTEMPTS, now, now) as NudgeRow | undefined;
  return row ? toNudge(row) : null;
}

/** Threads with a nudge due now (wake heartbeat). */
export function threadsWithDueNudges(now = Date.now()): string[] {
  return (getDb().prepare(`
    SELECT DISTINCT thread_id AS id FROM orchestrator_ask_nudges
     WHERE delivered_at IS NULL AND attempts < ? AND expires_at > ? AND next_attempt_at <= ?
  `).all(NUDGE_MAX_ATTEMPTS, now, now) as Array<{ id: string }>).map((r) => r.id);
}

/** Close out expired and out-of-attempts nudges. */
export function sweepAskNudges(now = Date.now()): void {
  const db = getDb();
  db.prepare("UPDATE orchestrator_ask_nudges SET delivered_at = ?, status = 'expired' WHERE delivered_at IS NULL AND expires_at <= ?").run(now, now);
  db.prepare("UPDATE orchestrator_ask_nudges SET delivered_at = ?, status = 'failed' WHERE delivered_at IS NULL AND attempts >= ?").run(now, NUDGE_MAX_ATTEMPTS);
}

/** Mark a nudge as being sent; returns its prompt text. */
export function claimAskNudge(nudge: AskNudge, now = Date.now(), mode: AskMode = "orchestrator"): string {
  getDb().prepare("UPDATE orchestrator_ask_nudges SET delivered_at = ?, attempts = attempts + 1, status = 'sent' WHERE id = ? AND delivered_at IS NULL").run(now, nudge.id);
  return formatNudge(nudge.asks, mode);
}

/** A failed send puts the nudge back for a backed-off retry; returns the retry delay, or null when out of attempts. */
export function releaseAskNudge(id: string, reason: string, now = Date.now()): number | null {
  const db = getDb();
  const row = db.prepare("SELECT attempts FROM orchestrator_ask_nudges WHERE id = ?").get(id) as { attempts: number } | undefined;
  if (!row) return null;
  const backoff = RETRY_BACKOFF_MS[Math.min(Math.max(row.attempts - 1, 0), RETRY_BACKOFF_MS.length - 1)];
  if (row.attempts >= NUDGE_MAX_ATTEMPTS) {
    db.prepare("UPDATE orchestrator_ask_nudges SET delivered_at = ?, status = 'failed' WHERE id = ?").run(now, id);
    return null;
  }
  db.prepare("UPDATE orchestrator_ask_nudges SET delivered_at = NULL, next_attempt_at = ?, status = ? WHERE id = ?").run(now + backoff, `retry: ${reason.slice(0, 200)}`, id);
  return backoff;
}

/** A card was filed on this thread: credit the recent nudges still waiting on one. */
export function noteCardFiled(threadId: string, decisionId: string, now = Date.now()): number {
  return getDb().prepare(`
    UPDATE orchestrator_ask_nudges SET result = 'card_filed', card_decision_id = ?, result_at = ?
     WHERE thread_id = ? AND result IS NULL AND created_at >= ? AND status NOT IN ('stale', 'expired', 'failed')
  `).run(decisionId, now, threadId, now - NUDGE_FOLLOW_WINDOW_MS).changes;
}

/** The result of a turn answering a nudge, and the ```decision-none reason when the agent dismissed it. */
function answerResult(filed: boolean, dismissals: string[] | null): { result: string; reason: string | null } {
  if (filed) return { result: "card_filed", reason: null };
  if (dismissals?.length) return { result: "dismissed", reason: dismissals.filter(Boolean).join("; ").slice(0, 600) };
  return { result: "no_card", reason: null };
}

/** The orchestrator answered the latest nudge: with a card, a ```decision-none dismissal (`dismissals`, its reasons), or neither (ignored it). */
export function noteNudgeAnswered(threadId: string, filed: boolean, now = Date.now(), dismissals: string[] | null = null): number {
  const { result, reason } = answerResult(filed, dismissals);
  return getDb().prepare(`
    UPDATE orchestrator_ask_nudges SET result = ?, dismiss_reason = ?, result_at = ?
     WHERE id = (SELECT id FROM orchestrator_ask_nudges WHERE thread_id = ? AND status = 'sent' ORDER BY delivered_at DESC, rowid DESC LIMIT 1)
       AND result IS NULL
  `).run(result, reason, now, threadId).changes;
}

/** Recent nudges on a thread, newest first (inspection/evals). */
export function recentAskNudges(threadId: string, limit = 20): AskNudge[] {
  return (getDb().prepare(
    "SELECT * FROM orchestrator_ask_nudges WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
  ).all(threadId, Math.max(1, Math.min(limit, 100))) as NudgeRow[]).map(toNudge);
}

export type TurnItem = { id?: string; role?: string; text?: string; tool?: unknown; ts?: string | number | null };

function sqliteTime(ts: string | number | null | undefined): string | null {
  if (ts === null || ts === undefined || ts === "") return null;
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().replace("T", " ").replace("Z", "");
}

/** A platform nudge prompt (possibly merged into a worker digest), not the Stop hook's feedback. */
function isPlatformNudge(text: string): boolean {
  return text.includes(NUDGE_LEAD);
}

/** The Stop hook blocked this turn once: keep a row for evals (never delivered; result says whether a card or a dismissal followed in the turn). */
function logHookBlock(threadId: string, turnKey: string, note: string, filed: boolean, dismissals: string[], now: number): void {
  const owner = getDb().prepare("SELECT user_id FROM threads WHERE id = ?").get(threadId) as { user_id: number } | undefined;
  if (!owner) return;
  const { result, reason } = answerResult(filed, dismissals);
  getDb().prepare(`
    INSERT OR IGNORE INTO orchestrator_ask_nudges (id, thread_id, user_id, turn_key, asks_json, created_at, expires_at, delivered_at, status, result, dismiss_reason, result_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'hook', ?, ?, ?)
  `).run(`onu_${createId(12)}`, threadId, owner.user_id, turnKey, JSON.stringify([note.slice(0, 600)]), now, now, now, result, reason, now);
}

/**
 * Check a finished orchestrator (or decision-card session) turn (`prompt` is the item that started it,
 * `items` what followed) and queue at most one nudge for it. A turn answering a nudge without a card
 * is logged as no_card. Session mode only flags asks that block the work (see unfiled-ask.ts).
 */
export function noteOrchestratorTurn(threadId: string, prompt: TurnItem | null, items: TurnItem[], now = Date.now(), mode: AskMode = "orchestrator"): { verdict: TurnVerdict; nudge: AskNudge | null } {
  const lastTool = items.findLastIndex((it) => it.role === "tool" || !!it.tool);
  const assistant = (list: TurnItem[]) => list.filter((it) => it.role === "assistant" && typeof it.text === "string" && it.text).map((it) => it.text as string);
  const allTexts = assistant(items);
  const since = sqliteTime(prompt?.ts);
  const filedViaApi = since
    ? !!getDb().prepare("SELECT 1 FROM orchestrator_decisions WHERE thread_id = ? AND worker_thread_id IS NULL AND created_at >= ? LIMIT 1").get(threadId, since)
    : false;
  // The API row is the proof of an API filing here; tool text only stands in for it in the Stop hook, which has no DB.
  const filed = filedViaApi || turnFiledDecision({ finalTexts: [], allTexts });
  const turnKey = prompt?.id ?? items.findLast((it) => it.role === "assistant")?.id ?? null;
  if (!turnKey) return { verdict: { nudge: false, reason: "no_ask" }, nudge: null };
  // The Stop hook already blocked this turn once (its feedback can land before or as the prompt): log it, never nudge on top.
  const platformNudge = !!prompt?.text && isPlatformNudge(prompt.text);
  const hookNote = [prompt, ...items].find((it) => !!it && it.role !== "assistant" && typeof it.text === "string" && it.text.includes(NUDGE_MARKER) && !isPlatformNudge(it.text));
  const verdict: TurnVerdict = hookNote
    ? { nudge: false, reason: "nudge_turn" }
    : filed
      ? { nudge: false, reason: "decision_filed" }
      : evaluateOrchestratorTurn({ prompt: prompt?.text ?? null, finalTexts: assistant(items.slice(lastTool + 1)), allTexts }, { mode });
  // A ```decision-none fence counts only as the answer to a nudge: after the Stop hook's feedback, or in a turn a platform nudge started.
  const answer = hookNote ? items.slice(items.indexOf(hookNote) + 1) : platformNudge ? items : [];
  const dismissals = assistant(answer).flatMap(dismissalReasons);
  if (hookNote) logHookBlock(threadId, turnKey, hookNote.text as string, filed, dismissals, now);
  // Before the verdict: a wake that merged the nudge after a worker digest can be nudged again and is still its answer.
  if (platformNudge && !hookNote) noteNudgeAnswered(threadId, filed, now, dismissals);
  if (!verdict.nudge) {
    staleOlderNudges(threadId, turnKey, now);
    return { verdict, nudge: null };
  }
  return { verdict, nudge: recordAskNudge({ threadId, turnKey, asks: verdict.asks, now }) };
}
