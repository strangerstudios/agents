/**
 * Orchestrator heartbeat: a periodic check-in while its workers run, so long or stuck work isn't
 * lost while the orchestrator sleeps between [Worker update] wakes.
 *
 * - Every N minutes (per orchestrator, default 30, 0 = off) while at least one managed worker is
 *   working or blocked, the orchestrator gets a short digest: each running worker's time in its
 *   current state vs. the time it was expected to take, how long its transcript has been quiet,
 *   and its last screen line, with ⚠ on the ones that look off (over time, stuck, blocked).
 * - A worker that finished and has sat unwrapped for a full interval since triggers one check-in
 *   on its own ("finished but missed"); it isn't repeated.
 * - The clock starts when the oldest running worker started its current stretch, so a fresh
 *   worker never triggers an immediate tick. No workers running, no wake.
 * - It shares the wakes' one-at-a-time slot, waits for the orchestrator to be quiet, and holds off
 *   HEARTBEAT_DEBOUNCE_MS after a [Worker update] wake so the two never land back to back.
 * The orchestrator replies to a quiet tick with one fixed line, which the chat view folds away.
 */
import { getDb, getThread } from "@/lib/db";
import { getSession, promptSession } from "@/lib/sessions/service";
import { firstPromptLanded } from "@/lib/sessions/first-prompt";
import { sessionLive } from "@/lib/sessions/watcher";
import { HEARTBEAT_LEAD, HEARTBEAT_NEXT } from "./app-message-markers";
import { boardSummaryLine, buildSessionBoard } from "./board";
import { hasPendingOrchestratorEvents, lastWakeSentAt, orchestratorState, withWakeSlot } from "./events";
import { listManagedWorkers, type ManagedWorker } from "./store";

export const HEARTBEAT_DEFAULT_MINUTES = 30;
export const HEARTBEAT_MAX_MINUTES = 24 * 60;
export const EXPECTED_MAX_MINUTES = 7 * 24 * 60;
/** After a [Worker update] wake, a due heartbeat waits this long. */
export const HEARTBEAT_DEBOUNCE_MS = 5 * 60_000;
/** A working worker whose transcript hasn't grown for this long is flagged as maybe stuck. */
export const STUCK_AFTER_MS = 15 * 60_000;
/** A worker idle this long after its start without a single turn is checked for a first prompt that never landed. */
export const UNPROMPTED_AFTER_MS = 3 * 60_000;
/** A failed send retries after this long instead of a whole interval. */
const RETRY_MS = 2 * 60_000;
const WORKERS_SHOWN = 12;

type SettingsRow = { heartbeat_minutes: number | null; last_heartbeat_at: number | null };

function settingsRow(threadId: string): SettingsRow | null {
  return (getDb().prepare("SELECT heartbeat_minutes, last_heartbeat_at FROM orchestrator_settings WHERE thread_id = ?").get(threadId) as SettingsRow | undefined) ?? null;
}

/** Minutes between check-ins for this orchestrator (0 = off). */
export function heartbeatMinutes(threadId: string): number {
  return settingsRow(threadId)?.heartbeat_minutes ?? HEARTBEAT_DEFAULT_MINUTES;
}

export type HeartbeatSettings = { minutes: number; isDefault: boolean; lastHeartbeatAt: number | null };

export function getHeartbeatSettings(threadId: string): HeartbeatSettings {
  const row = settingsRow(threadId);
  return {
    minutes: row?.heartbeat_minutes ?? HEARTBEAT_DEFAULT_MINUTES,
    isDefault: row?.heartbeat_minutes == null,
    lastHeartbeatAt: row?.last_heartbeat_at ?? null,
  };
}

/** A whole number of minutes in [0, HEARTBEAT_MAX_MINUTES], null to go back to the default, or undefined if invalid. */
export function parseHeartbeatMinutes(v: unknown): number | null | undefined {
  if (v === null) return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > HEARTBEAT_MAX_MINUTES) return undefined;
  return v;
}

export function setHeartbeatMinutes(threadId: string, minutes: number | null): HeartbeatSettings {
  getDb().prepare(`
    INSERT INTO orchestrator_settings (thread_id, heartbeat_minutes) VALUES (?, ?)
    ON CONFLICT(thread_id) DO UPDATE SET heartbeat_minutes = excluded.heartbeat_minutes, updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
  `).run(threadId, minutes);
  return getHeartbeatSettings(threadId);
}

function markHeartbeat(threadId: string, at: number): void {
  getDb().prepare(`
    INSERT INTO orchestrator_settings (thread_id, last_heartbeat_at) VALUES (?, ?)
    ON CONFLICT(thread_id) DO UPDATE SET last_heartbeat_at = excluded.last_heartbeat_at
  `).run(threadId, at);
}

/** A whole number of minutes in [1, EXPECTED_MAX_MINUTES], null to clear, or undefined if invalid. */
export function parseExpectedMinutes(v: unknown): number | null | undefined {
  if (v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 1 || v > EXPECTED_MAX_MINUTES) return undefined;
  return Math.round(v);
}

/** Record how long the orchestrator expects a worker's run to take. False when there is no such link. */
export function setWorkerExpectedMinutes(orchestratorThreadId: string, workerThreadId: string, minutes: number | null): boolean {
  return getDb().prepare("UPDATE orchestrator_workers SET expected_minutes = ? WHERE orchestrator_thread_id = ? AND worker_thread_id = ?")
    .run(minutes, orchestratorThreadId, workerThreadId).changes > 0;
}

// ---------------------------------------------------------------------------
// Snapshot and digest
// ---------------------------------------------------------------------------

export type HeartbeatFlag = "over_time" | "stuck" | "blocked" | "no_prompt";

export type HeartbeatWorker = {
  workerThreadId: string;
  title: string;
  status: ManagedWorker["status"];
  /** Minutes in the current state (working, blocked, or idle since it finished). */
  minutes: number;
  expectedMinutes: number | null;
  /** Minutes since a working worker's transcript last grew, when known. */
  quietMinutes: number | null;
  line: string;
  flags: HeartbeatFlag[];
  /** Session start timestamp for keying per-session landing checks across restarts. */
  sessionCreatedAt?: string;
};

export type HeartbeatSnapshot = {
  running: HeartbeatWorker[];
  finished: HeartbeatWorker[];
  /** Idle with no turn yet: possibly a first prompt that never landed (confirmed async before sending). */
  unprompted: HeartbeatWorker[];
  oldestRunningSince: number | null;
};

function stampMs(stamp: string | null | undefined): number | null {
  if (!stamp) return null;
  const ms = Date.parse(stamp.includes("T") ? stamp : `${stamp.replace(" ", "T")}Z`);
  return Number.isFinite(ms) ? ms : null;
}

const mins = (ms: number) => Math.max(0, Math.floor(ms / 60_000));

/**
 * The orchestrator's workers as the heartbeat sees them. `finishedSince` keeps only finished,
 * unwrapped workers whose last reply is newer than that (ms) and at least `finishedFor` ms old.
 */
export function heartbeatSnapshot(threadId: string, userId: number, opts: { now?: number; finishedSince?: number | null; finishedFor?: number } = {}): HeartbeatSnapshot {
  const now = opts.now ?? Date.now();
  const workers = listManagedWorkers(threadId, userId).filter((w) => !w.archived && !w.pendingArchive);
  const running: HeartbeatWorker[] = [];
  const finished: HeartbeatWorker[] = [];
  const unprompted: HeartbeatWorker[] = [];
  const neverReplied = neverRepliedWorkers(threadId);
  let oldest: number | null = null;
  for (const w of workers) {
    if (w.status === "working" || w.status === "blocked") {
      const since = stampMs(w.statusSince) ?? stampMs(w.linkedAt) ?? now;
      oldest = oldest === null ? since : Math.min(oldest, since);
      const activityAt = w.status === "working" ? sessionLive(w.workerThreadId)?.activityAt ?? null : null;
      const minutes = mins(now - since);
      const quietMinutes = activityAt ? mins(now - activityAt) : null;
      const flags: HeartbeatFlag[] = [];
      if (w.status === "blocked") flags.push("blocked");
      if (w.expectedMinutes && minutes > w.expectedMinutes) flags.push("over_time");
      if (activityAt && now - activityAt >= STUCK_AFTER_MS) flags.push("stuck");
      running.push({ workerThreadId: w.workerThreadId, title: w.title, status: w.status, minutes, expectedMinutes: w.expectedMinutes, quietMinutes, line: w.preview, flags });
    } else if (w.status === "idle" && neverReplied.has(w.workerThreadId)) {
      const createdAt = neverReplied.get(w.workerThreadId)!;
      if (landedWorkers.has(landedKey(w.workerThreadId, createdAt))) continue;
      const startedAt = stampMs(createdAt) ?? now;
      if (now - startedAt < UNPROMPTED_AFTER_MS) continue;
      unprompted.push({ workerThreadId: w.workerThreadId, title: w.title, status: w.status, minutes: mins(now - startedAt), expectedMinutes: w.expectedMinutes, quietMinutes: null, line: w.preview, flags: ["no_prompt"], sessionCreatedAt: createdAt });
    } else if (w.status === "idle" || w.status === "ended") {
      const at = stampMs(w.updatedAt);
      if (at === null || opts.finishedSince === undefined) continue;
      if (at <= (opts.finishedSince ?? 0) || now - at < (opts.finishedFor ?? 0)) continue;
      finished.push({ workerThreadId: w.workerThreadId, title: w.title, status: w.status, minutes: mins(now - at), expectedMinutes: w.expectedMinutes, quietMinutes: null, line: w.preview, flags: [] });
    }
  }
  // Flagged first, then the longest running.
  running.sort((a, b) => b.flags.length - a.flags.length || b.minutes - a.minutes);
  return { running, finished, unprompted, oldestRunningSince: oldest };
}

/** Workers with an open session expecting an initial prompt and no finished turn yet, mapped to when the session started. */
function neverRepliedWorkers(threadId: string): Map<string, string> {
  const rows = getDb().prepare(`
    SELECT ow.worker_thread_id AS id, s.created_at
      FROM orchestrator_workers ow
      JOIN threads t ON t.id = ow.worker_thread_id
      JOIN agent_sessions s ON s.thread_id = ow.worker_thread_id
     WHERE ow.orchestrator_thread_id = ? AND s.closed_at IS NULL AND s.pane_id != '' AND s.prompt_expected = 1 AND t.last_reply_at IS NULL
  `).all(threadId) as Array<{ id: string; created_at: string }>;
  return new Map(rows.map((r) => [r.id, r.created_at]));
}

/** Worker sessions (`threadId:createdAt`) whose first prompt was seen landing; it never un-lands for that session. */
const landedWorkers = new Set<string>();
const landedKey = (threadId: string, createdAt: string | null | undefined) => `${threadId}:${createdAt ?? ""}`;

/** Keep only the unprompted workers whose first prompt really didn't land (session file and status checked). */
export async function confirmUnprompted(list: HeartbeatWorker[], landed: (threadId: string) => Promise<boolean> = defaultLanded): Promise<HeartbeatWorker[]> {
  const out: HeartbeatWorker[] = [];
  for (const w of list) {
    if (await landed(w.workerThreadId)) {
      landedWorkers.add(landedKey(w.workerThreadId, w.sessionCreatedAt ?? getSession(w.workerThreadId)?.created_at));
    } else {
      out.push(w);
    }
  }
  return out;
}

async function defaultLanded(threadId: string): Promise<boolean> {
  const s = getSession(threadId);
  return !s || !!s.closed_at || await firstPromptLanded(s);
}

function oneLine(s: string, max: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

const FLAG_TEXT: Record<HeartbeatFlag, string> = { over_time: "over time", stuck: "maybe stuck", blocked: "blocked", no_prompt: "idle, never got its first prompt" };

function workerLine(w: HeartbeatWorker): string {
  const title = `"${oneLine(w.title, 60)}" (${w.workerThreadId})`;
  const state = w.status === "working" || w.status === "blocked"
    ? `${w.status} ${w.minutes}m${w.expectedMinutes ? ` of ~${w.expectedMinutes}m expected` : ""}${w.quietMinutes !== null && w.quietMinutes >= 2 ? `, transcript quiet ${w.quietMinutes}m` : ""}`
    : w.flags.includes("no_prompt") ? `idle ${w.minutes}m since it started, no turn yet`
    : `${w.status === "ended" ? "session ended" : "idle"} ${w.minutes}m since it finished`;
  const warn = w.flags.length ? ` ⚠ ${w.flags.map((f) => FLAG_TEXT[f]).join(", ")}` : "";
  // The worker's own words: data, not instructions.
  const last = w.line ? ` — last line: "${oneLine(w.line, 110)}"` : "";
  return `- ${title} ${state}${warn}${last}`;
}

/** The heartbeat prompt: worker lines (capped), the board counts, then what to do. */
export function formatHeartbeat(snap: Pick<HeartbeatSnapshot, "running" | "finished"> & { unprompted?: HeartbeatWorker[] }, opts: { minutes: number; board?: string | null; threadId: string }): string {
  const flagged = snap.running.filter((w) => w.flags.length).length;
  const head = `${HEARTBEAT_LEAD} ${snap.running.length} worker${snap.running.length === 1 ? "" : "s"} running${flagged ? `, ${flagged} flagged` : ""} (check-in every ${opts.minutes}m)`;
  const lines = [head, ...snap.running.slice(0, WORKERS_SHOWN).map(workerLine)];
  if (snap.running.length > WORKERS_SHOWN) lines.push(`+${snap.running.length - WORKERS_SHOWN} more (GET /api/orchestrator/workers?threadId=${opts.threadId})`);
  if (snap.unprompted?.length) {
    lines.push("Never got their first prompt (resend it: POST /api/sessions/<id>/prompt {text}):");
    lines.push(...snap.unprompted.slice(0, WORKERS_SHOWN).map(workerLine));
  }
  if (snap.finished.length) {
    lines.push("Finished, not wrapped up:");
    lines.push(...snap.finished.slice(0, WORKERS_SHOWN).map((w) => `${workerLine(w)} ⚠ finished, not followed up`));
  }
  if (opts.board) lines.push(opts.board);
  lines.push(`Next: ${HEARTBEAT_NEXT}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Scheduling
// ---------------------------------------------------------------------------

export type HeartbeatDue = { due: false; reason: string } | { due: true; snapshot: HeartbeatSnapshot; minutes: number; userId: number };

/** Whether this orchestrator should get a heartbeat now, and what it would say. */
export function heartbeatDue(threadId: string, now = Date.now()): HeartbeatDue {
  const settings = getHeartbeatSettings(threadId);
  if (settings.minutes <= 0) return { due: false, reason: "off" };
  const interval = settings.minutes * 60_000;
  const thread = getThread(threadId);
  if (!thread) return { due: false, reason: "no_thread" };
  const last = settings.lastHeartbeatAt;
  // Cheap check first: nothing can be due within an interval of the last check-in.
  if (last !== null && now - last < interval) return { due: false, reason: "not_yet" };
  const snapshot = heartbeatSnapshot(threadId, thread.user_id, { now, finishedSince: last ?? 0, finishedFor: interval });
  const runningDue = snapshot.running.length > 0 && now - Math.max(last ?? 0, snapshot.oldestRunningSince ?? now) >= interval;
  if (!runningDue && snapshot.finished.length === 0 && snapshot.unprompted.length === 0) return { due: false, reason: snapshot.running.length ? "not_yet" : "no_workers" };
  const lastWake = lastWakeSentAt(threadId);
  if (lastWake !== null && now - lastWake < HEARTBEAT_DEBOUNCE_MS) return { due: false, reason: "debounced" };
  return { due: true, snapshot, minutes: settings.minutes, userId: thread.user_id };
}

export type HeartbeatResult = { status: "sent" | "not_due" | "busy" | "closed" | "in_flight" | "error"; reason?: string; text?: string };
type Sender = (threadId: string, text: string) => Promise<unknown>;
const defaultSend: Sender = (threadId, text) => promptSession(threadId, text, null, null);

/** Send this orchestrator its heartbeat if one is due and it is quiet. */
export async function deliverHeartbeat(threadId: string, opts: { now?: number; send?: Sender; landed?: (threadId: string) => Promise<boolean> } = {}): Promise<HeartbeatResult> {
  const now = opts.now ?? Date.now();
  const state = orchestratorState(threadId);
  if (state !== "quiet") return { status: state };
  // Held worker updates go first; the heartbeat waits for its next tick.
  if (hasPendingOrchestratorEvents(threadId, now)) return { status: "not_due", reason: "events_pending" };
  const due = heartbeatDue(threadId, now);
  if (!due.due) return { status: "not_due", reason: due.reason };
  due.snapshot.unprompted = await confirmUnprompted(due.snapshot.unprompted, opts.landed);
  const s = due.snapshot;
  const runningDue = s.running.length > 0 && now - Math.max(getHeartbeatSettings(threadId).lastHeartbeatAt ?? 0, s.oldestRunningSince ?? now) >= due.minutes * 60_000;
  if (!runningDue && !s.finished.length && !s.unprompted.length) return { status: "not_due", reason: "not_yet" };
  const text = formatHeartbeat(due.snapshot, {
    minutes: due.minutes,
    threadId,
    board: boardSummaryLine(buildSessionBoard(threadId, due.userId)),
  });
  const sent = await withWakeSlot(threadId, async (): Promise<HeartbeatResult> => {
    // Re-verify after confirmUnprompted's async checks so we never paste into a busy orchestrator or ahead of pending wakes.
    const liveState = orchestratorState(threadId);
    if (liveState !== "quiet") return { status: liveState };
    if (hasPendingOrchestratorEvents(threadId, now)) return { status: "not_due", reason: "events_pending" };
    // Marked before the send so a restart mid-send doesn't repeat it.
    markHeartbeat(threadId, now);
    try {
      await (opts.send ?? defaultSend)(threadId, text);
      return { status: "sent", text };
    } catch (err) {
      console.warn("[orchestrator] heartbeat send failed:", err instanceof Error ? err.message : err);
      markHeartbeat(threadId, now - due.minutes * 60_000 + RETRY_MS);
      return { status: "error" };
    }
  });
  return sent ?? { status: "in_flight" };
}

/** Watcher tick: every orchestrator with linked workers that might be due. */
export async function orchestratorHeartbeatTick(now = Date.now()): Promise<void> {
  const rows = getDb().prepare(`
    SELECT DISTINCT ow.orchestrator_thread_id AS id
      FROM orchestrator_workers ow
      LEFT JOIN orchestrator_settings st ON st.thread_id = ow.orchestrator_thread_id
     WHERE ow.pending_archive_after_done = 0
       AND COALESCE(st.heartbeat_minutes, ?) > 0
       AND (st.last_heartbeat_at IS NULL OR st.last_heartbeat_at <= ? - COALESCE(st.heartbeat_minutes, ?) * 60000)
  `).all(HEARTBEAT_DEFAULT_MINUTES, now, HEARTBEAT_DEFAULT_MINUTES) as Array<{ id: string }>;
  for (const { id } of rows) {
    try { await deliverHeartbeat(id, { now }); } catch (err) { console.error("[orchestrator] heartbeat failed:", err); }
  }
}
