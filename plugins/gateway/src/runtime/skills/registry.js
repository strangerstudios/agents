/**
 * In-process registry for skill jobs, pending suggestions, and undo windows.
 * v1: in-memory only. Drops on restart — graceful-restart.mjs drains in-flight
 * work first, so this is acceptable.
 */

const jobs = new Map();           // jobId → JobState
const pending = new Map();        // ackTs → PendingSuggestion
const undoWindow = new Map();     // ackTs → AutoRunUndo
const watchdogAsks = new Map();   // ask message ts → watchdog controller (see watchdog.js)

let sweepStarted = false;

export function getJobs() {
  return jobs;
}

export function getPending() {
  return pending;
}

export function getUndoWindow() {
  return undoWindow;
}

export function getWatchdogAsks() {
  return watchdogAsks;
}

export function countUserActiveJobs(userId) {
  let n = 0;
  for (const job of jobs.values()) {
    if (job.userId === userId && (job.status === "running" || job.status === "pending")) n += 1;
  }
  return n;
}

export function countTotalActiveJobs() {
  let n = 0;
  for (const job of jobs.values()) {
    if (job.status === "running" || job.status === "pending") n += 1;
  }
  return n;
}

export function startSweep({ intervalMs = 5 * 60 * 1000 } = {}) {
  if (sweepStarted) return;
  sweepStarted = true;
  setInterval(() => {
    const now = Date.now();
    let droppedPending = 0;
    for (const [ts, sugg] of pending) {
      if (now > sugg.expiresAt) {
        pending.delete(ts);
        droppedPending += 1;
      }
    }
    for (const [ts, undo] of undoWindow) {
      if (now - undo.startedAt > 2 * 60 * 60 * 1000) undoWindow.delete(ts);
    }
    if (droppedPending > 0) {
      console.log(`[skills] expired sweep dropped=${droppedPending}`);
    }
  }, intervalMs).unref?.();
}
