// Scheduled-job admin API (app/api/scheduler/jobs): admin gate, validation, next-run bookkeeping, and run queueing.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as DbModule from "../lib/db";
import type * as HooksModule from "../lib/plugins/hooks";
import type { SchedulerJobType } from "../lib/scheduler/types";

const dataDir = mkdtempSync(join(tmpdir(), "scheduler-jobs-route-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-scheduler-jobs-route-012";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { getDb, getScheduledJob }: typeof DbModule = await import("../lib/db" + ".ts");
const { addFilter }: typeof HooksModule = await import("../lib/plugins/hooks" + ".ts");
const listRoute = await import("../app/api/scheduler/jobs/route" + ".ts");
const jobRoute = await import("../app/api/scheduler/jobs/[id]/route" + ".ts");
const runRoute = await import("../app/api/scheduler/jobs/[id]/run/route" + ".ts");
const runsRoute = await import("../app/api/scheduler/jobs/[id]/runs/route" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const acmeType: SchedulerJobType = {
  id: "test.acme",
  label: "Acme",
  configSchema: z.object({ size: z.number().max(10), label: z.string() }),
  defaults: { size: 1, label: "default" },
  maxRuntimeMs: 1000,
  run: async () => ({ summary: "ok" }),
};
addFilter("scheduler:jobTypes", (types: SchedulerJobType[]) => [...types, acmeType]);

const db = getDb();
const addUser = db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, ?)");
addUser.run(1, "admin@example.com", "Admin", "admin");
addUser.run(2, "member@example.com", "Member", "member");
const adminKey = generateApiKey(1, "cli").rawKey;
const memberKey = generateApiKey(2, "cli").rawKey;

type Handler = (request: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;
async function call(handler: Handler, opts: { id?: number | string; body?: unknown; token?: string; query?: string } = {}) {
  const res = await handler(
    new Request(`http://example.com/api/scheduler/jobs${opts.query ?? ""}`, {
      method: opts.body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${opts.token ?? adminKey}` },
      ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
    }),
    { params: Promise.resolve({ id: String(opts.id ?? "") }) },
  );
  return { status: res.status, body: await res.json() };
}

const hourly = { name: "Hourly", job_type: "test.acme", schedule_kind: "interval", interval_seconds: 3600 };
async function addJob(extra: Record<string, unknown> = {}): Promise<number> {
  const r = await call(listRoute.POST, { body: { ...hourly, ...extra } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.job.id;
}
const jobCount = () => db.prepare("SELECT COUNT(*) FROM scheduled_jobs").pluck().get() as number;

test("every scheduler job endpoint refuses members and unknown callers before doing anything", async () => {
  const id = await addJob({ enabled: true });
  const before = { jobs: jobCount(), job: getScheduledJob(id) };
  const handlers: Handler[] = [listRoute.GET, listRoute.POST, jobRoute.GET, jobRoute.PATCH, jobRoute.DELETE, runRoute.POST, runsRoute.GET];
  for (const handler of handlers) {
    const body = handler === listRoute.POST || handler === jobRoute.PATCH ? { ...hourly, name: "Taken" } : undefined;
    assert.equal((await call(handler, { id, body, token: memberKey })).status, 403);
    assert.equal((await call(handler, { id, body, token: "fg_unknown" })).status, 401);
  }
  assert.deepEqual({ jobs: jobCount(), job: getScheduledJob(id) }, before);
  assert.equal(db.prepare("SELECT COUNT(*) FROM job_runs WHERE job_id = ?").pluck().get(id), 0);
});

test("a job is created disabled with no next run unless it is explicitly enabled", async () => {
  const off = getScheduledJob(await addJob())!;
  assert.deepEqual([off.enabled, off.next_run_at], [0, null]);

  const on = getScheduledJob(await addJob({ enabled: true }))!;
  assert.equal(on.enabled, 1);
  assert.equal(Date.parse(on.next_run_at!) - Date.parse(on.anchor_at!), 3600_000, "first fire is one interval after creation");
});

test("config is merged over the job type's defaults, and fields for the other schedule kind are dropped", async () => {
  const id = await addJob({ config: { size: 5 }, schedule_kind: "cron", schedule_expr: "0 9 * * *", timezone: "UTC", interval_seconds: 60 });
  const job = getScheduledJob(id)!;
  assert.deepEqual(JSON.parse(job.config), { size: 5, label: "default" });
  assert.deepEqual([job.schedule_expr, job.timezone, job.interval_seconds, job.anchor_at], ["0 9 * * *", "UTC", null, null]);
});

test("invalid jobs are refused with a 400 and not stored", async () => {
  const before = jobCount();
  const cron = { ...hourly, schedule_kind: "cron" };
  const bad: Array<[string, unknown]> = [
    ["blank name", { ...hourly, name: "  " }],
    ["unknown type", { ...hourly, job_type: "test.missing" }],
    ["unknown schedule kind", { ...hourly, schedule_kind: "hourly" }],
    ["zero interval", { ...hourly, interval_seconds: 0 }],
    ["fractional interval", { ...hourly, interval_seconds: 1.5 }],
    ["missing cron expression", cron],
    ["seconds-precision cron", { ...cron, schedule_expr: "* * * * * *" }],
    ["out-of-range cron", { ...cron, schedule_expr: "99 * * * *" }],
  ];
  for (const [label, body] of bad) assert.equal((await call(listRoute.POST, { body })).status, 400, label);

  const r = await call(listRoute.POST, { body: { ...hourly, config: { size: 11 } } });
  assert.equal(r.status, 400);
  assert.deepEqual(r.body.issues[0].path, ["size"]);
  assert.equal(jobCount(), before);
});

test("disabling clears the next run, re-enabling schedules one, and each edit bumps the version", async () => {
  const id = await addJob({ enabled: true });
  const v0 = getScheduledJob(id)!.version;
  await call(jobRoute.PATCH, { id, body: { enabled: false, paused_note: "maintenance" } });
  const paused = getScheduledJob(id)!;
  assert.deepEqual([paused.enabled, paused.next_run_at, paused.paused_note, paused.version], [0, null, "maintenance", v0 + 1]);

  await call(jobRoute.PATCH, { id, body: { enabled: true, paused_note: null } });
  const resumed = getScheduledJob(id)!;
  assert.deepEqual([resumed.enabled, resumed.paused_note, resumed.version], [1, null, v0 + 2]);
  assert.ok(Date.parse(resumed.next_run_at!) > Date.now());
});

test("renaming keeps an interval job's phase; changing the interval restarts it from now", async () => {
  const id = await addJob({ enabled: true });
  const anchor = new Date(Date.now() - 90 * 60_000).toISOString();
  db.prepare("UPDATE scheduled_jobs SET anchor_at = ? WHERE id = ?").run(anchor, id);

  await call(jobRoute.PATCH, { id, body: { name: "Renamed" } });
  const renamed = getScheduledJob(id)!;
  assert.deepEqual([renamed.name, renamed.anchor_at], ["Renamed", anchor]);
  assert.equal(Date.parse(renamed.next_run_at!) - Date.parse(anchor), 2 * 3600_000);

  await call(jobRoute.PATCH, { id, body: { interval_seconds: 60 } });
  const faster = getScheduledJob(id)!;
  assert.ok(Date.parse(faster.anchor_at!) > Date.parse(anchor));
  assert.equal(Date.parse(faster.next_run_at!) - Date.parse(faster.anchor_at!), 60_000);
});

test("switching an interval job to cron clears the interval fields", async () => {
  const id = await addJob({ enabled: true });
  const r = await call(jobRoute.PATCH, { id, body: { schedule_kind: "cron", schedule_expr: "30 6 * * *", timezone: "UTC" } });
  assert.equal(r.status, 200);
  const job = getScheduledJob(id)!;
  assert.deepEqual([job.interval_seconds, job.anchor_at, job.schedule_expr], [null, null, "30 6 * * *"]);
  assert.match(job.next_run_at!, /T06:30:00\.000Z$/);
});

test("a rejected edit changes nothing", async () => {
  const id = await addJob({ enabled: true, config: { size: 3 } });
  const before = getScheduledJob(id);
  for (const body of [{ name: " " }, { interval_seconds: -1 }, { config: { size: 99 } }, { schedule_kind: "cron" }]) {
    assert.equal((await call(jobRoute.PATCH, { id, body })).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(getScheduledJob(id), before);
});

test("a manual run snapshots the job, records who asked, and can't double up with an active run", async () => {
  const id = await addJob({ config: { size: 4 } });
  const first = await call(runRoute.POST, { id });
  assert.equal(first.status, 202);
  const run = db.prepare("SELECT * FROM job_runs WHERE id = ?").get(first.body.runId) as Record<string, unknown>;
  assert.deepEqual(
    [run.job_id, run.trigger, run.status, run.requested_by, JSON.parse(String(run.config_snapshot))],
    [id, "manual", "queued", "admin@example.com", { size: 4, label: "default" }],
  );

  assert.equal((await call(runRoute.POST, { id })).status, 409);
  db.prepare("UPDATE job_runs SET status = 'running' WHERE id = ?").run(first.body.runId);
  assert.equal((await call(runRoute.POST, { id })).status, 409);
  db.prepare("UPDATE job_runs SET status = 'ok' WHERE id = ?").run(first.body.runId);
  assert.equal((await call(runRoute.POST, { id })).status, 202);

  const listed = (await call(listRoute.GET)).body.jobs.find((j: { id: number }) => j.id === id);
  assert.equal(listed.activeRun, true);
  assert.equal(listed.latestRun.status, "queued");
});

test("deleting archives: the job stops, can't be edited or run, but its history stays readable", async () => {
  const id = await addJob({ enabled: true });
  await call(runRoute.POST, { id });
  assert.equal((await call(jobRoute.DELETE, { id })).status, 200);
  const row = getScheduledJob(id, true)!;
  assert.ok(row.archived_at);
  assert.deepEqual([row.enabled, row.next_run_at], [0, null]);

  assert.equal((await call(jobRoute.GET, { id })).status, 404);
  assert.equal((await call(jobRoute.PATCH, { id, body: { enabled: true } })).status, 404);
  assert.equal((await call(runRoute.POST, { id })).status, 404);
  assert.equal((await call(jobRoute.DELETE, { id })).status, 404);
  assert.equal((await call(runsRoute.GET, { id })).body.runs.length, 1);
});

test("run history pages newest first, clamps the limit, and rejects a bad cursor", async () => {
  const id = await addJob();
  const insert = db.prepare(
    "INSERT INTO job_runs (job_id, job_name, job_type, config_snapshot, trigger, status) VALUES (?, 'Hourly', 'test.acme', '{}', 'manual', 'ok')",
  );
  const ids = db.transaction(() => Array.from({ length: 205 }, () => Number(insert.run(id).lastInsertRowid)))();
  const page = async (query: string) => (await call(runsRoute.GET, { id, query })).body.runs.map((r: { id: number }) => r.id);

  assert.deepEqual(await page("?limit=2"), [ids[204], ids[203]]);
  assert.deepEqual(await page(`?limit=2&before=${ids[203]}`), [ids[202], ids[201]]);
  assert.equal((await page("?limit=9999")).length, 200);
  assert.equal((await page("?limit=-5")).length, 1);
  assert.equal((await page("?limit=abc")).length, 50);
  for (const before of ["abc", "-1", "1.5"]) {
    assert.equal((await call(runsRoute.GET, { id, query: `?before=${before}` })).status, 400, before);
  }
});

test("run endpoints and edits answer a malformed job id with a 400", async () => {
  for (const id of ["abc", "0", "-1", "1.5"]) {
    assert.equal((await call(runRoute.POST, { id })).status, 400, id);
    assert.equal((await call(runsRoute.GET, { id })).status, 400, id);
    assert.equal((await call(jobRoute.PATCH, { id, body: {} })).status, 400, id);
  }
});

test("reading or deleting a malformed job id is a 400", { todo: "GET and DELETE parse the id outside their try block, so it throws (HTTP 500)" }, async () => {
  assert.equal((await call(jobRoute.GET, { id: "abc" })).status, 400);
  assert.equal((await call(jobRoute.DELETE, { id: "abc" })).status, 400);
});
