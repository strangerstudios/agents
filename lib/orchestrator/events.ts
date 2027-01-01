/**
 * Worker → orchestrator wake events.
 *
 * The session watcher records an event only on a managed worker's status edge
 * (turn finished, became blocked, exited while busy). Events are durable rows;
 * the wake itself is a timer per orchestrator thread that coalesces events into
 * one short digest prompt, sent only while the orchestrator session is quiet.
 * A watcher-tick heartbeat redelivers anything a lost timer left behind.
 */
import { createId, getDb, getThread } from "@/lib/db";
import { isArchived } from "@/lib/inbox-state";
import { getSession, promptSession } from "@/lib/sessions/service";
import * as herdr from "@/lib/sessions/herdr.js";
import { sessionLive } from "@/lib/sessions/watcher";
import { workspaceOrchestratorBoundaryCompactAt } from "@/lib/sessions/workspace-config";
import { getWorkspace } from "@/lib/workspaces";
import { decisionModeOf, orchestratorEnabled } from "./enabled";
import { claimAskNudge, pendingAskNudge, recentAskNudges, releaseAskNudge, sweepAskNudges, threadsWithDueNudges, type AskNudge } from "./nudges";
import { WAKE_ACTION_BLOCKED, WAKE_ACTION_DONE, WORKER_UPDATE_LEAD, WORKER_UPDATES_LEAD, workerEventSummary, type WorkerEventType } from "./app-message-markers";
import { claimHandbacks, confirmHandbacks, markBoundaryCompacted, pendingHandbacks, releaseHandbacks, shouldBoundaryCompact, sweepHandbacks, threadsWithDueHandbacks } from "./compaction";

export type OrchestratorEventType = WorkerEventType;

export type OrchestratorEvent = {
  id: string;
  orchestratorThreadId: string;
  workerThreadId: string | null;
  type: OrchestratorEventType;
  summary: string;
  sourceKey: string;
  createdAt: number;
  deliveredAt: number | null;
  expiresAt: number;
  attempts: number;
  outcome: string | null;
};

type EventRow = {
  id: string;
  orchestrator_thread_id: string;
  worker_thread_id: string | null;
  user_id: number;
  event_type: OrchestratorEventType;
  summary: string;
  source_key: string;
  created_at: number;
  delivered_at: number | null;
  expires_at: number;
  attempts: number;
  next_attempt_at: number;
  outcome: string | null;
};

export const EVENT_TTL_MS = 30 * 60_000;
export const DONE_DEBOUNCE_MS = 2500;
export const MAX_ATTEMPTS = 3;
export const DIGEST_MAX = 10;
export const DETAIL_MAX = 160;
const RETRY_BACKOFF_MS = [5_000, 30_000, 120_000];
const KEEP_DELIVERED_MS = 7 * 24 * 60 * 60_000;


const stats = { recorded: 0, wakes: 0, delivered: 0, deferredBusy: 0, failures: 0, nudgesSent: 0, lastWakeAt: null as number | null };

function oneLine(s: string, max: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

function toEvent(r: EventRow): OrchestratorEvent {
  return {
    id: r.id,
    orchestratorThreadId: r.orchestrator_thread_id,
    workerThreadId: r.worker_thread_id,
    type: r.event_type,
    summary: r.summary,
    sourceKey: r.source_key,
    createdAt: r.created_at,
    deliveredAt: r.delivered_at,
    expiresAt: r.expires_at,
    attempts: r.attempts,
    outcome: r.outcome,
  };
}

type LinkRow = {
  orchestrator_thread_id: string;
  user_id: number;
  pending_archive_after_done: number;
  title: string | null;
  last_reply_at: string | null;
  archived_at: string | null;
};

function activeLinks(workerThreadId: string): LinkRow[] {
  const rows = getDb().prepare(`
    SELECT ow.orchestrator_thread_id, ow.user_id, ow.pending_archive_after_done, t.title, t.last_reply_at, m.archived_at
      FROM orchestrator_workers ow
      JOIN threads t ON t.id = ow.worker_thread_id
      LEFT JOIN thread_marks m ON m.thread_id = ow.worker_thread_id AND m.user_id = ow.user_id
     WHERE ow.worker_thread_id = ?
  `).all(workerThreadId) as LinkRow[];
  return rows.filter((r) => !r.pending_archive_after_done && !isArchived({ archived_at: r.archived_at, last_reply_at: r.last_reply_at }));
}

/**
 * Persist one event per orchestrator actively managing this worker (archived and
 * /done-pending-archive links are skipped). `key` makes the event idempotent; an older
 * undelivered event of the same type for the same worker is superseded.
 * Returns the orchestrator thread ids that got a new event.
 */
export function recordWorkerEvent(opts: {
  workerThreadId: string;
  type: OrchestratorEventType;
  key: string;
  detail?: string | null;
  now?: number;
}): string[] {
  const now = opts.now ?? Date.now();
  const db = getDb();
  const out: string[] = [];
  for (const link of activeLinks(opts.workerThreadId)) {
    const orch = link.orchestrator_thread_id;
    const title = oneLine(link.title || "Untitled worker", 60);
    const detail = opts.detail ? oneLine(opts.detail, DETAIL_MAX) : "";
    const summary = workerEventSummary(title, opts.workerThreadId, opts.type, detail);
    const id = `oev_${createId(12)}`;
    const inserted = db.transaction(() => {
      const res = db.prepare(`
        INSERT OR IGNORE INTO orchestrator_events
          (id, orchestrator_thread_id, worker_thread_id, user_id, event_type, summary, source_key, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, orch, opts.workerThreadId, link.user_id, opts.type, summary, `${opts.type}:${orch}:${opts.workerThreadId}:${opts.key}`, now, now + EVENT_TTL_MS);
      if (res.changes === 0) return false;
      db.prepare(`
        UPDATE orchestrator_events SET delivered_at = ?, outcome = 'superseded'
         WHERE orchestrator_thread_id = ? AND worker_thread_id = ? AND event_type = ? AND delivered_at IS NULL AND id != ?
      `).run(now, orch, opts.workerThreadId, opts.type, id);
      return true;
    })();
    if (inserted) {
      stats.recorded++;
      out.push(orch);
    }
  }
  return out;
}

/** Undelivered, unexpired events due for delivery, oldest first. */
export function pendingOrchestratorEvents(orchestratorThreadId: string, now = Date.now()): OrchestratorEvent[] {
  const rows = getDb().prepare(`
    SELECT * FROM orchestrator_events
     WHERE orchestrator_thread_id = ? AND delivered_at IS NULL AND attempts < ? AND expires_at > ? AND next_attempt_at <= ?
     ORDER BY created_at, rowid
  `).all(orchestratorThreadId, MAX_ATTEMPTS, now, now) as EventRow[];
  return rows.map(toEvent);
}

/** Close out expired and out-of-attempts events, and drop old delivered rows. */
export function sweepOrchestratorEvents(now = Date.now()): void {
  const db = getDb();
  db.prepare("UPDATE orchestrator_events SET delivered_at = ?, outcome = 'expired' WHERE delivered_at IS NULL AND expires_at <= ?").run(now, now);
  db.prepare("UPDATE orchestrator_events SET delivered_at = ?, outcome = 'failed' WHERE delivered_at IS NULL AND attempts >= ?").run(now, MAX_ATTEMPTS);
  db.prepare("DELETE FROM orchestrator_events WHERE delivered_at IS NOT NULL AND delivered_at < ?").run(now - KEEP_DELIVERED_MS);
}

/** "quiet" (idle/done), "busy" (working/blocked/unknown), or "closed" (no live session). */
export function orchestratorState(orchestratorThreadId: string): "quiet" | "busy" | "closed" {
  const s = getSession(orchestratorThreadId);
  if (!s || s.closed_at || !s.pane_id) return "closed";
  const status = sessionLive(orchestratorThreadId)?.status ?? s.last_status;
  return status === "idle" || status === "done" ? "quiet" : "busy";
}

function workerStillRelevant(e: OrchestratorEvent): boolean {
  if (!e.workerThreadId) return true;
  if (!activeLinks(e.workerThreadId).some((l) => l.orchestrator_thread_id === e.orchestratorThreadId)) return false;
  if (e.type !== "worker_blocked") return true;
  // A blocked worker that moved on since is no longer news.
  const live = sessionLive(e.workerThreadId)?.status ?? getSession(e.workerThreadId)?.last_status;
  return live === "blocked";
}

/** The wake prompt: one line per event (capped), never transcripts. */
export function formatWakeDigest(events: Array<Pick<OrchestratorEvent, "type" | "summary">>, orchestratorThreadId: string): string {
  const blocked = events.some((e) => e.type !== "worker_done");
  const action = blocked
    ? WAKE_ACTION_BLOCKED
    : WAKE_ACTION_DONE;
  if (events.length === 1) return `${WORKER_UPDATE_LEAD} ${events[0].summary} — ${action}`;
  const shown = events.slice(0, DIGEST_MAX);
  const lines = [`${WORKER_UPDATES_LEAD} ${events.length}]`, ...shown.map((e) => `- ${e.summary}`)];
  if (events.length > shown.length) {
    lines.push(`+${events.length - shown.length} more (GET /api/orchestrator/events?threadId=${orchestratorThreadId})`);
  }
  lines.push(`Next: ${action}`);
  return lines.join("\n");
}

export type WakeResult = { status: "sent" | "busy" | "closed" | "empty" | "error" | "in_flight" | "compacting"; count: number; nudged?: boolean; handedBack?: boolean };
type Sender = (threadId: string, text: string) => Promise<unknown>;
const defaultSend: Sender = (threadId, text) => promptSession(threadId, text, null, null);

const inFlight = new Set<string>();
const TERMINAL_EVENT_TYPES = new Set<OrchestratorEventType>(["worker_done", "worker_gone"]);

async function readContextTokens(threadId: string): Promise<number | null> {
  const s = getSession(threadId);
  if (!s?.transcript_source || !s.transcript_path) return null;
  try {
    const summary = await herdr.sessionFileSummary({ source: s.transcript_source, path: s.transcript_path }, s.herdr_server);
    return summary?.context_tokens ?? null;
  } catch {
    return null;
  }
}

/**
 * Deliver every due event for this orchestrator as one digest prompt, if its session is quiet.
 * Events are marked delivered before the send so a restart never replays them; a failed send
 * releases them for a bounded, backed-off retry.
 */
export async function deliverOrchestratorWake(
  orchestratorThreadId: string,
  opts: { now?: number; send?: Sender; contextTokens?: () => Promise<number | null> } = {},
): Promise<WakeResult> {
  if (inFlight.has(orchestratorThreadId)) return { status: "in_flight", count: 0 };
  const now = opts.now ?? Date.now();
  sweepOrchestratorEvents(now);
  sweepAskNudges(now);
  sweepHandbacks(now);
  const state = orchestratorState(orchestratorThreadId);
  if (state !== "quiet") {
    if (state === "busy" && (pendingOrchestratorEvents(orchestratorThreadId, now).length || pendingAskNudge(orchestratorThreadId, now) || pendingHandbacks(orchestratorThreadId, now).length)) stats.deferredBusy++;
    return { status: state, count: 0 };
  }
  const db = getDb();
  // Worker updates are the orchestrator flag's; with only the session flag on, a wake carries just a nudge.
  const withEvents = orchestratorEnabled();
  if (withEvents && pendingHandbacks(orchestratorThreadId, now).length === 0) {
    const duePreview = pendingOrchestratorEvents(orchestratorThreadId, now).filter(workerStillRelevant);
    if (duePreview.some((e) => TERMINAL_EVENT_TYPES.has(e.type))) {
      const thread = getThread(orchestratorThreadId);
      const ws = thread?.workspace_id ? getWorkspace(thread.workspace_id) : null;
      const boundaryAt = workspaceOrchestratorBoundaryCompactAt(ws);
      const sess = getSession(orchestratorThreadId);
      if (boundaryAt && sess) {
        const tokens = await (opts.contextTokens ? opts.contextTokens() : readContextTokens(orchestratorThreadId));
        if (shouldBoundaryCompact({ threadId: orchestratorThreadId, harness: sess.harness, threshold: boundaryAt, contextTokens: tokens, now })) {
          markBoundaryCompacted(orchestratorThreadId, tokens!, now);
          inFlight.add(orchestratorThreadId);
          try {
            await (opts.send ?? defaultSend)(orchestratorThreadId, "/compact");
            scheduleOrchestratorWake(orchestratorThreadId, 20_000);
            return { status: "compacting", count: 0 };
          } catch (err) {
            console.warn("[orchestrator] boundary /compact failed:", err instanceof Error ? err.message : err);
            return { status: "error", count: 0 };
          } finally {
            inFlight.delete(orchestratorThreadId);
          }
        }
      }
    }
  }
  const claimedAll: { events: OrchestratorEvent[]; nudge: AskNudge | null; nudgeText: string | null; handback: ReturnType<typeof claimHandbacks> } = db.transaction(() => {
    const due = withEvents ? pendingOrchestratorEvents(orchestratorThreadId, now) : [];
    const live = due.filter(workerStillRelevant);
    const stale = due.filter((e) => !live.includes(e));
    const mark = db.prepare("UPDATE orchestrator_events SET delivered_at = ?, attempts = attempts + ?, outcome = ? WHERE id = ? AND delivered_at IS NULL");
    for (const e of stale) mark.run(now, 0, "stale", e.id);
    for (const e of live) mark.run(now, 1, "sent", e.id);
    const events = live.map((e) => ({ ...e, attempts: e.attempts + 1 }));
    // Without the orchestrator flag, a nudge only reaches a chat that still takes cards (the session flag may be off since).
    const mode = decisionModeOf(orchestratorThreadId);
    const nudge = withEvents || mode ? pendingAskNudge(orchestratorThreadId, now) : null;
    // Its flag went off since: close the queued nudges so the heartbeat stops retrying them.
    if (!withEvents && !mode) db.prepare("UPDATE orchestrator_ask_nudges SET delivered_at = ?, status = 'expired' WHERE thread_id = ? AND delivered_at IS NULL").run(now, orchestratorThreadId);
    return { events, nudge, nudgeText: nudge ? claimAskNudge(nudge, now, mode ?? "orchestrator") : null, handback: withEvents ? claimHandbacks(orchestratorThreadId, now) : null };
  })();
  const { events: claimed, nudge, handback } = claimedAll;
  if (claimed.length === 0 && !nudge && !handback) return { status: "empty", count: 0 };
  // A compaction hand-back rides first: the updates after it read against fresh state.
  const text = [handback?.text ?? null, claimed.length ? formatWakeDigest(claimed, orchestratorThreadId) : null, claimedAll.nudgeText].filter(Boolean).join("\n\n");

  inFlight.add(orchestratorThreadId);
  try {
    await (opts.send ?? defaultSend)(orchestratorThreadId, text);
    stats.wakes++;
    stats.delivered += claimed.length;
    if (nudge) stats.nudgesSent++;
    if (handback) confirmHandbacks(handback.ids, now);
    stats.lastWakeAt = now;
    return { status: "sent", count: claimed.length, ...(nudge ? { nudged: true } : {}), ...(handback ? { handedBack: true } : {}) };
  } catch (err) {
    stats.failures++;
    const reason = oneLine(err instanceof Error ? err.message : String(err), 200);
    const release = db.prepare("UPDATE orchestrator_events SET delivered_at = NULL, next_attempt_at = ?, outcome = ? WHERE id = ?");
    let retryIn: number | null = null;
    db.transaction(() => {
      for (const e of claimed) {
        const backoff = RETRY_BACKOFF_MS[Math.min(e.attempts - 1, RETRY_BACKOFF_MS.length - 1)];
        release.run(now + backoff, `retry: ${reason}`, e.id);
        if (e.attempts < MAX_ATTEMPTS) retryIn = retryIn === null ? backoff : Math.min(retryIn, backoff);
      }
    })();
    const nudgeRetry = nudge ? releaseAskNudge(nudge.id, reason, now) : null;
    if (nudgeRetry !== null) retryIn = retryIn === null ? nudgeRetry : Math.min(retryIn, nudgeRetry);
    const handbackRetry = handback ? releaseHandbacks(handback.ids, reason, now) : null;
    if (handbackRetry !== null) retryIn = retryIn === null ? handbackRetry : Math.min(retryIn, handbackRetry);
    if (retryIn !== null) scheduleOrchestratorWake(orchestratorThreadId, retryIn);
    return { status: "error", count: claimed.length };
  } finally {
    inFlight.delete(orchestratorThreadId);
  }
}

const timers = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>();

/**
 * Run another app message to the orchestrator (the heartbeat) in the same one-at-a-time slot as
 * the wakes. Returns null without running when a wake is sending or scheduled for this thread.
 */
export async function withWakeSlot<T>(orchestratorThreadId: string, fn: () => Promise<T>): Promise<T | null> {
  if (inFlight.has(orchestratorThreadId) || timers.has(orchestratorThreadId)) return null;
  inFlight.add(orchestratorThreadId);
  try {
    return await fn();
  } finally {
    inFlight.delete(orchestratorThreadId);
  }
}

/** When the last worker-update wake went out to this orchestrator (ms), or null. */
export function lastWakeSentAt(orchestratorThreadId: string): number | null {
  const row = getDb().prepare("SELECT MAX(delivered_at) AS at FROM orchestrator_events WHERE orchestrator_thread_id = ? AND outcome = 'sent'").get(orchestratorThreadId) as { at: number | null };
  return row.at ?? null;
}

/** One pending wake per orchestrator: an earlier request replaces a later one, a later one coalesces into it. */
export function scheduleOrchestratorWake(orchestratorThreadId: string, delayMs: number): void {
  const at = Date.now() + delayMs;
  const cur = timers.get(orchestratorThreadId);
  if (cur && cur.at <= at) return;
  if (cur) clearTimeout(cur.timer);
  const timer = setTimeout(() => {
    timers.delete(orchestratorThreadId);
    void deliverOrchestratorWake(orchestratorThreadId).catch((err) => console.error("[orchestrator] wake failed:", err));
  }, delayMs);
  timer.unref?.();
  timers.set(orchestratorThreadId, { at, timer });
}

/** When this orchestrator's pending wake fires (ms), or null. */
export function scheduledWakeAt(orchestratorThreadId: string): number | null {
  return timers.get(orchestratorThreadId)?.at ?? null;
}

/** Record a worker edge and schedule its orchestrator's wake (done waits for siblings; blocked/gone go now). */
export function noteWorkerEdge(opts: { workerThreadId: string; type: OrchestratorEventType; key: string; detail?: string | null }): string[] {
  const orchs = recordWorkerEvent(opts);
  for (const orch of orchs) scheduleOrchestratorWake(orch, opts.type === "worker_done" ? DONE_DEBOUNCE_MS : 0);
  return orchs;
}

/** True when this thread has events waiting for its next quiet moment. */
export function hasPendingOrchestratorEvents(orchestratorThreadId: string, now = Date.now()): boolean {
  return (orchestratorEnabled() && (pendingOrchestratorEvents(orchestratorThreadId, now).length > 0 || pendingHandbacks(orchestratorThreadId, now).length > 0)) || !!pendingAskNudge(orchestratorThreadId, now);
}

/** Watcher-tick backstop: deliver due events no timer is covering (lost timer, restart, orchestrator just went quiet). */
export async function orchestratorWakeHeartbeat(now = Date.now()): Promise<void> {
  const rows = !orchestratorEnabled() ? [] : getDb().prepare(`
    SELECT DISTINCT orchestrator_thread_id AS id FROM orchestrator_events
     WHERE delivered_at IS NULL AND attempts < ? AND expires_at > ? AND next_attempt_at <= ?
  `).all(MAX_ATTEMPTS, now, now) as Array<{ id: string }>;
  const ids = new Set([...rows.map((r) => r.id), ...threadsWithDueNudges(now), ...(orchestratorEnabled() ? threadsWithDueHandbacks(now) : [])]);
  for (const id of ids) {
    if (timers.has(id) || inFlight.has(id)) continue;
    await deliverOrchestratorWake(id, { now });
  }
}

/** Recent events and in-process wake counters for one orchestrator thread (debug/inspection). */
export function orchestratorEventStats(orchestratorThreadId: string, limit = 20): {
  pending: number;
  recent: OrchestratorEvent[];
  nudges: AskNudge[];
  counters: typeof stats;
} {
  const db = getDb();
  const pending = (db.prepare(
    "SELECT COUNT(*) AS n FROM orchestrator_events WHERE orchestrator_thread_id = ? AND delivered_at IS NULL",
  ).get(orchestratorThreadId) as { n: number }).n;
  const recent = (db.prepare(
    "SELECT * FROM orchestrator_events WHERE orchestrator_thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
  ).all(orchestratorThreadId, Math.max(1, Math.min(limit, 100))) as EventRow[]).map(toEvent);
  return { pending, recent, nudges: recentAskNudges(orchestratorThreadId, limit), counters: { ...stats } };
}

/** Clear timers and counters (tests). */
export function resetOrchestratorWakeState(): void {
  for (const { timer } of timers.values()) clearTimeout(timer);
  timers.clear();
  inFlight.clear();
  Object.assign(stats, { recorded: 0, wakes: 0, delivered: 0, deferredBusy: 0, failures: 0, nudgesSent: 0, lastWakeAt: null });
}
