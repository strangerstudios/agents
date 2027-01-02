import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {
  aggregateChildren,
  appendProgress,
  cancelRun,
  childrenOf,
  claimRuns,
  completeRun,
  countDescendants,
  countActiveForUser,
  ensureJobsSchema,
  expireLeases,
  expireQueued,
  finishWaitingParent,
  getRun,
  heartbeatRun,
  insertRun,
  listRuns,
  markNotified,
  parseJson,
  runLineage,
  pendingNotifications,
  settledChildren,
  PROGRESS_LOG_MAX,
} from "../lib/jobs/store.ts";

function freshDb() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  ensureJobsSchema(db);
  ensureJobsSchema(db); // idempotent
  return { db, cleanup: () => { db.close(); } };
}

const LEASE = 60_000;

function enqueue(db: Database.Database, over: Record<string, unknown> = {}) {
  return insertRun(db, {
    jobType: "exec:echo",
    input: { message: "hi" },
    executor: "exec",
    requires: ["exec"],
    requestedBy: 7,
    threadId: "t-acme",
    ...over,
  });
}

test("claim leases only runs whose requirements the worker meets, by priority then age", () => {
  const { db, cleanup } = freshDb();
  try {
    const plain = enqueue(db);
    const render = enqueue(db, { requires: ["exec", "render"] });
    const urgent = enqueue(db, { priority: 5 });
    const claimed = claimRuns(db, { runnerId: "w1", capabilities: ["exec"], max: 5, leaseMs: LEASE });
    assert.deepEqual(claimed.map((r) => r.id), [urgent, plain]);
    for (const r of claimed) {
      assert.equal(r.status, "running");
      assert.equal(r.runner_id, "w1");
      assert.equal(r.attempt, 1);
      assert.ok(r.lease_expires_at);
    }
    assert.equal(getRun(db, render)!.status, "queued");
    assert.equal(claimRuns(db, { runnerId: "w2", capabilities: ["exec"], max: 5, leaseMs: LEASE }).length, 0);
    assert.deepEqual(claimRuns(db, { runnerId: "w2", capabilities: ["exec", "render"], max: 5, leaseMs: LEASE }).map((r) => r.id), [render]);
    assert.equal(claimRuns(db, { runnerId: "w3", capabilities: ["exec"], max: 0, leaseMs: LEASE }).length, 0);
  } finally {
    cleanup();
  }
});

test("heartbeat extends the lease, reports cancel, and rejects other runners", () => {
  const { db, cleanup } = freshDb();
  try {
    const id = enqueue(db);
    claimRuns(db, { runnerId: "w1", capabilities: ["exec"], max: 1, leaseMs: LEASE });
    const before = getRun(db, id)!.lease_expires_at!;
    const later = new Date(Date.now() + 30_000);
    const hb = heartbeatRun(db, id, "w1", { leaseMs: LEASE, progress: ["rendering"], now: later });
    assert.deepEqual(hb, { ok: true, cancel: false, status: "running" });
    assert.ok(getRun(db, id)!.lease_expires_at! > before);
    assert.equal(parseJson<{ line: string }>(getRun(db, id)!.progress, { line: "" }).line, "rendering");
    assert.deepEqual(heartbeatRun(db, id, "w2", { leaseMs: LEASE }), { ok: false, cancel: true, status: "running" });
    cancelRun(db, id);
    assert.equal(getRun(db, id)!.status, "running");
    assert.equal(heartbeatRun(db, id, "w1", { leaseMs: LEASE }).cancel, true);
    const done = completeRun(db, id, "w1", { status: "error", error: "killed" });
    assert.ok(done.ok && done.run.status === "cancelled");
  } finally {
    cleanup();
  }
});

test("progress log is bounded, parses percent prefixes, and needs ownership", () => {
  const { db, cleanup } = freshDb();
  try {
    const id = enqueue(db);
    assert.equal(appendProgress(db, id, "w1", ["too early"]), false);
    claimRuns(db, { runnerId: "w1", capabilities: ["exec"], max: 1, leaseMs: LEASE });
    const lines = Array.from({ length: PROGRESS_LOG_MAX + 10 }, (_, i) => `line ${i}`);
    assert.equal(appendProgress(db, id, "w1", lines), true);
    assert.equal(appendProgress(db, id, "w1", ["40% halfway-ish", "   "]), true);
    const log = parseJson<Array<{ line: string; percent?: number }>>(getRun(db, id)!.progress_log, []);
    assert.equal(log.length, PROGRESS_LOG_MAX);
    assert.deepEqual({ line: log.at(-1)!.line, percent: log.at(-1)!.percent }, { line: "halfway-ish", percent: 40 });
    assert.equal(appendProgress(db, id, "w2", ["intruder"]), false);
  } finally {
    cleanup();
  }
});

test("complete records the result once; a stale runner is refused", () => {
  const { db, cleanup } = freshDb();
  try {
    const id = enqueue(db);
    claimRuns(db, { runnerId: "w1", capabilities: ["exec"], max: 1, leaseMs: LEASE });
    assert.equal(completeRun(db, id, "w2", { status: "ok" }).ok, false);
    const out = completeRun(db, id, "w1", { status: "ok", result: { summary: "done", files: ["artifacts/a.txt"] }, usage: { costUsd: 0.01 } });
    assert.ok(out.ok);
    assert.equal(out.ok && out.outcome, "finished");
    const row = getRun(db, id)!;
    assert.equal(row.status, "ok");
    assert.ok(row.finished_at);
    assert.equal(parseJson<{ summary: string }>(row.result, { summary: "" }).summary, "done");
    assert.equal(completeRun(db, id, "w1", { status: "error" }).ok, false);
  } finally {
    cleanup();
  }
});

test("expired leases requeue with attempt++ until max_attempts, then orphan", () => {
  const { db, cleanup } = freshDb();
  try {
    const id = enqueue(db, { maxAttempts: 2 });
    claimRuns(db, { runnerId: "w1", capabilities: ["exec"], max: 1, leaseMs: LEASE });
    assert.deepEqual(expireLeases(db), []);
    const t1 = new Date(Date.now() + LEASE + 1000);
    assert.deepEqual(expireLeases(db, t1).map((c) => c.outcome), ["requeued"]);
    let row = getRun(db, id)!;
    assert.equal(row.status, "queued");
    assert.equal(row.runner_id, null);
    assert.match(row.error!, /lease expired/);
    const [again] = claimRuns(db, { runnerId: "w2", capabilities: ["exec"], max: 1, leaseMs: LEASE });
    assert.equal(again.attempt, 2);
    const t2 = new Date(Date.now() + 2 * LEASE + 2000);
    assert.deepEqual(expireLeases(db, t2).map((c) => c.outcome), ["orphaned"]);
    row = getRun(db, id)!;
    assert.equal(row.status, "orphaned");
    assert.ok(row.finished_at);
  } finally {
    cleanup();
  }
});

test("runs nobody claims fail after the queued TTL; claimed runs and a 0 TTL are left alone", () => {
  const { db, cleanup } = freshDb();
  try {
    const running = enqueue(db);
    const queued = enqueue(db);
    claimRuns(db, { runnerId: "w1", capabilities: ["exec"], max: 1, leaseMs: LEASE });
    assert.equal(getRun(db, running)!.status, "running");
    const waiting = enqueue(db);
    const later = new Date(Date.now() + 2 * 3_600_000);
    assert.deepEqual(expireQueued(db, 0, later), []);
    assert.deepEqual(expireQueued(db, 3 * 3_600_000, later), []);
    const out = expireQueued(db, 3_600_000, later);
    assert.deepEqual(out.map((c) => [c.id, c.outcome]), [[queued, "expired"], [waiting, "expired"]]);
    const row = getRun(db, waiting)!;
    assert.equal(row.status, "error");
    assert.ok(row.finished_at);
    assert.match(row.error!, /no worker picked this job up within 1h/);
    assert.equal(getRun(db, running)!.status, "running", "a leased run is the lease logic's business");
    assert.deepEqual(expireQueued(db, 3_600_000, later), [], "already settled");
  } finally {
    cleanup();
  }
});

test("a worker reporting orphaned (shutdown) requeues while attempts remain", () => {
  const { db, cleanup } = freshDb();
  try {
    const id = enqueue(db, { maxAttempts: 2 });
    claimRuns(db, { runnerId: "w1", capabilities: ["exec"], max: 1, leaseMs: LEASE });
    const first = completeRun(db, id, "w1", { status: "orphaned", error: "worker stopping" });
    assert.ok(first.ok && first.outcome === "requeued");
    claimRuns(db, { runnerId: "w1", capabilities: ["exec"], max: 1, leaseMs: LEASE });
    const second = completeRun(db, id, "w1", { status: "orphaned" });
    assert.ok(second.ok && second.outcome === "finished" && second.run.status === "orphaned");
  } finally {
    cleanup();
  }
});

test("cancel ends queued runs immediately, flags running ones, and expiry honours the flag", () => {
  const { db, cleanup } = freshDb();
  try {
    const queued = enqueue(db);
    assert.deepEqual(cancelRun(db, queued), { ok: true, status: "cancelled" });
    assert.deepEqual(cancelRun(db, queued), { ok: false, status: "cancelled" });
    const running = enqueue(db, { maxAttempts: 3 });
    claimRuns(db, { runnerId: "w1", capabilities: ["exec"], max: 1, leaseMs: LEASE });
    assert.deepEqual(cancelRun(db, running), { ok: true, status: "running" });
    const changes = expireLeases(db, new Date(Date.now() + LEASE + 1000));
    assert.deepEqual(changes.map((c) => [c.id, c.outcome]), [[running, "cancelled"]]);
  } finally {
    cleanup();
  }
});

test("completing with children waits for them, then aggregates", () => {
  const { db, cleanup } = freshDb();
  try {
    const parent = enqueue(db, { jobType: "agent:task", executor: "claude", requires: ["claude"] });
    claimRuns(db, { runnerId: "w1", capabilities: ["claude"], max: 1, leaseMs: LEASE });
    const out = completeRun(db, parent, "w1", {
      status: "ok",
      result: { summary: "planned 2 options", files: ["brief.json"] },
      children: [
        { jobType: "exec:echo", input: { message: "a" }, executor: "exec", requires: ["exec"], threadId: "t-acme", requestedBy: 7 },
        { jobType: "exec:echo", input: { message: "b" }, executor: "exec", requires: ["exec"], threadId: "t-acme", requestedBy: 7 },
      ],
    });
    assert.ok(out.ok && out.outcome === "waiting_children");
    const kids = childrenOf(db, parent);
    assert.equal(kids.length, 2);
    assert.ok(kids.every((k) => k.trigger === "child" && k.parent_run_id === parent));
    assert.equal(settledChildren(db, parent), null);
    assert.equal(countActiveForUser(db, 7), 1, "children don't count toward the user's limit");

    const claimed = claimRuns(db, { runnerId: "w2", capabilities: ["exec"], max: 2, leaseMs: LEASE });
    completeRun(db, claimed[0].id, "w2", { status: "ok", result: { summary: "a done", files: ["artifacts/a.mp4"] } });
    assert.equal(settledChildren(db, parent), null);
    completeRun(db, claimed[1].id, "w2", { status: "error", error: "boom" });
    const settled = settledChildren(db, parent)!;
    assert.equal(settled.length, 2);

    const agg = aggregateChildren(parseJson(getRun(db, parent)!.result, null), settled);
    assert.equal(agg.status, "error");
    assert.match(agg.error!, /1 of 2/);
    assert.deepEqual(agg.result.files!.sort(), ["artifacts/a.mp4", "brief.json"]);
    assert.equal(agg.result.summary, "planned 2 options");
    const finished = finishWaitingParent(db, parent, agg)!;
    assert.equal(finished.status, "error");
    assert.ok(finished.finished_at);
    assert.equal(finishWaitingParent(db, parent, agg), null, "finishes once");
  } finally {
    cleanup();
  }
});

test("cancelling a waiting parent cascades to its children", () => {
  const { db, cleanup } = freshDb();
  try {
    const parent = enqueue(db, { status: "waiting_children" });
    const a = insertRun(db, { jobType: "exec:echo", input: {}, executor: "exec", requires: ["exec"], parentRunId: parent });
    const b = insertRun(db, { jobType: "exec:echo", input: {}, executor: "exec", requires: ["exec"], parentRunId: parent });
    claimRuns(db, { runnerId: "w1", capabilities: ["exec"], max: 1, leaseMs: LEASE });
    cancelRun(db, parent);
    assert.equal(getRun(db, parent)!.status, "cancelled");
    assert.equal(getRun(db, a)!.status, "running");
    assert.ok(getRun(db, a)!.cancel_requested_at);
    assert.equal(getRun(db, b)!.status, "cancelled");
  } finally {
    cleanup();
  }
});

test("listing filters and notification bookkeeping", () => {
  const { db, cleanup } = freshDb();
  try {
    const mine = enqueue(db);
    enqueue(db, { requestedBy: 8, threadId: "t-other" });
    assert.deepEqual(listRuns(db, { userId: 7 }).map((r) => r.id), [mine]);
    assert.equal(listRuns(db, { threadId: "t-other" }).length, 1);
    assert.equal(listRuns(db, { statuses: ["ok"] }).length, 0);
    claimRuns(db, { runnerId: "w1", capabilities: ["exec"], max: 1, leaseMs: LEASE });
    completeRun(db, mine, "w1", { status: "ok" });
    assert.deepEqual(pendingNotifications(db).map((r) => r.id), [mine]);
    assert.equal(markNotified(db, mine), true);
    assert.equal(markNotified(db, mine), false);
    assert.equal(pendingNotifications(db).length, 0);
  } finally {
    cleanup();
  }
});

test("a pending cancel stops an ok completion from fanning out: no children, run ends cancelled", () => {
  const { db, cleanup } = freshDb();
  try {
    const parent = enqueue(db, { jobType: "agent:task", executor: "claude", requires: ["claude"] });
    claimRuns(db, { runnerId: "w1", capabilities: ["claude"], max: 1, leaseMs: LEASE });
    cancelRun(db, parent);
    const out = completeRun(db, parent, "w1", {
      status: "ok",
      result: { summary: "planned 2 options" },
      children: [{ jobType: "exec:echo", input: { message: "a" }, executor: "exec", requires: ["exec"] }],
    });
    assert.ok(out.ok && out.outcome === "finished");
    const row = getRun(db, parent)!;
    assert.equal(row.status, "cancelled");
    assert.equal(parseJson<{ summary: string }>(row.result, { summary: "" }).summary, "planned 2 options", "the result is kept");
    assert.equal(childrenOf(db, parent).length, 0);
  } finally {
    cleanup();
  }
});

test("runLineage and countDescendants walk the parent chain", () => {
  const { db, cleanup } = freshDb();
  try {
    const root = enqueue(db);
    const a = enqueue(db, { parentRunId: root });
    const b = enqueue(db, { parentRunId: root });
    const a1 = enqueue(db, { parentRunId: a });
    const a1x = enqueue(db, { parentRunId: a1 });
    void b;
    assert.deepEqual(runLineage(db, root), { rootId: root, depth: 0 });
    assert.deepEqual(runLineage(db, a1x), { rootId: root, depth: 3 });
    assert.equal(countDescendants(db, root), 4);
    assert.equal(countDescendants(db, a), 2);
    assert.equal(countDescendants(db, a1x), 0);
  } finally {
    cleanup();
  }
});
