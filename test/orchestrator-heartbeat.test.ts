// Orchestrator heartbeat (timer + digest), session board, first-prompt check, worker context,
// the worker_stalled event migration, and their routes.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as DbModule from "../lib/db";
import type * as SchemaModule from "../lib/orchestrator/schema";
import type * as StoreModule from "../lib/orchestrator/store";
import type * as TasksModule from "../lib/orchestrator/tasks";
import type * as HeartbeatModule from "../lib/orchestrator/heartbeat";
import type * as BoardModule from "../lib/orchestrator/board";
import type * as EventsModule from "../lib/orchestrator/events";
import type * as FirstPromptModule from "../lib/sessions/first-prompt";
import type * as SessionServiceModule from "../lib/sessions/service";
import type * as ContextModule from "../lib/orchestrator/context";
import type * as RolloverModule from "../lib/orchestrator/rollover";
import type * as AppMessagesModule from "../lib/sessions/app-messages";
import type * as MarkersModule from "../lib/orchestrator/app-message-markers";

const dataDir = mkdtempSync(join(tmpdir(), "orchestrator-heartbeat-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-orchestrator-heartbeat-0123456789";
process.env.STRANGER_AGENTS_FEATURES = "orchestrator";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { getDb, createThread }: typeof DbModule = await import("../lib/db" + ".ts");
const { ensureOrchestratorSchema }: typeof SchemaModule = await import("../lib/orchestrator/schema" + ".ts");
const store: typeof StoreModule = await import("../lib/orchestrator/store" + ".ts");
const tasks: typeof TasksModule = await import("../lib/orchestrator/tasks" + ".ts");
const hb: typeof HeartbeatModule = await import("../lib/orchestrator/heartbeat" + ".ts");
const board: typeof BoardModule = await import("../lib/orchestrator/board" + ".ts");
const events: typeof EventsModule = await import("../lib/orchestrator/events" + ".ts");
const fp: typeof FirstPromptModule = await import("../lib/sessions/first-prompt" + ".ts");
const { claimPendingPrompt }: typeof SessionServiceModule = await import("../lib/sessions/service" + ".ts");
const ctx: typeof ContextModule = await import("../lib/orchestrator/context" + ".ts");
const { carryOrchestrationOnSplit }: typeof RolloverModule = await import("../lib/orchestrator/rollover" + ".ts");
const { appMessageOf, foldedReminderReplies }: typeof AppMessagesModule = await import("../lib/sessions/app-messages" + ".ts");
const { HEARTBEAT_QUIET_REPLY }: typeof MarkersModule = await import("../lib/orchestrator/app-message-markers" + ".ts");

const settingsRoute = await import("../app/api/orchestrator/settings/route" + ".ts");
const boardRoute = await import("../app/api/orchestrator/board/route" + ".ts");
const contextRoute = await import("../app/api/orchestrator/context/route" + ".ts");
const workersRoute = await import("../app/api/orchestrator/workers/route" + ".ts");
const tasksRoute = await import("../app/api/orchestrator/tasks/route" + ".ts");
const taskRoute = await import("../app/api/orchestrator/tasks/[id]/route" + ".ts");

after(() => {
  events.resetOrchestratorWakeState();
  fp.forgetFirstPrompt();
  rmSync(dataDir, { recursive: true, force: true });
});

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (1, 'owner@example.com', 'Owner', 'admin', 'team')").run();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (2, 'other@example.com', 'Other', 'member', 'team')").run();
const ownerKey = generateApiKey(1, "owner").rawKey;
const readKey = generateApiKey(1, "phone", ["inbox:read"]).rawKey;
const otherKey = generateApiKey(2, "other").rawKey;
const root = join(dataDir, "root");
mkdirSync(root, { recursive: true });

const req = (path: string, key: string, init: { method?: string; body?: unknown } = {}) => new Request(`http://example.com${path}`, {
  method: init.method ?? "GET",
  ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  headers: { ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}), Authorization: `Bearer ${key}` },
});
const stamp = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 23);
const MIN = 60_000;

function orchestrator(id: string, status = "idle") {
  createThread({ id, userId: 1, title: `Orchestrator ${id}` });
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, last_status) VALUES (?, ?, 'claude', ?, ?)").run(id, `w9:${id}`, root, status);
}
function worker(orch: string, id: string, status: string, opts: { since?: number; expected?: number; replied?: number | null; preview?: string; created?: number } = {}) {
  createThread({ id, userId: 1, title: `Worker ${id}` });
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, last_status, status_since, created_at) VALUES (?, ?, 'claude', ?, ?, ?, ?)")
    .run(id, `w9:${id}`, root, status, opts.since ? stamp(opts.since) : null, stamp(opts.created ?? opts.since ?? Date.now()));
  assert.ok(store.linkWorker(orch, id, 1));
  if (opts.expected) hb.setWorkerExpectedMinutes(orch, id, opts.expected);
  if (opts.replied) db.prepare("UPDATE threads SET last_reply_at = ? WHERE id = ?").run(stamp(opts.replied), id);
  if (opts.preview) db.prepare("UPDATE threads SET last_preview = ? WHERE id = ?").run(opts.preview, id);
}
const landedAll = async () => true;

test("heartbeat: off by setting, quiet with no workers, and not before an interval of running", () => {
  const now = Date.now();
  orchestrator("o-hb1");
  assert.deepEqual(hb.heartbeatDue("o-hb1", now), { due: false, reason: "no_workers" });
  worker("o-hb1", "w-hb1", "working", { since: now - 10 * MIN, replied: now - 60 * MIN });
  // Running only 10 minutes of a 30-minute interval: the clock starts at the worker's start, not at an old (absent) heartbeat.
  assert.equal(hb.heartbeatDue("o-hb1", now).due, false);
  assert.equal(hb.heartbeatDue("o-hb1", now + 21 * MIN).due, true);
  hb.setHeartbeatMinutes("o-hb1", 0);
  assert.deepEqual(hb.heartbeatDue("o-hb1", now + 21 * MIN), { due: false, reason: "off" });
  hb.setHeartbeatMinutes("o-hb1", null);
  assert.equal(hb.getHeartbeatSettings("o-hb1").isDefault, true);
});

test("heartbeat: flags over-time and blocked workers, then waits a full interval after sending", async () => {
  const now = Date.now();
  orchestrator("o-hb2");
  hb.setHeartbeatMinutes("o-hb2", 20);
  worker("o-hb2", "w-hb2a", "working", { since: now - 45 * MIN, expected: 30, replied: now - 90 * MIN, preview: "Running the test suite" });
  worker("o-hb2", "w-hb2b", "blocked", { since: now - 5 * MIN, replied: now - 90 * MIN });
  worker("o-hb2", "w-hb2c", "working", { since: now - 25 * MIN, expected: 60, replied: now - 90 * MIN });
  const sent: string[] = [];
  const r = await hb.deliverHeartbeat("o-hb2", { now, send: async (_t, text) => { sent.push(text); }, landed: landedAll });
  assert.equal(r.status, "sent", JSON.stringify(r));
  const text = sent[0];
  assert.match(text, /^\[Heartbeat\] 3 workers running, 2 flagged \(check-in every 20m\)/);
  assert.match(text, /"Worker w-hb2a" \(w-hb2a\) working 45m of ~30m expected ⚠ over time — last line: "Running the test suite"/);
  assert.match(text, /\(w-hb2b\) blocked 5m ⚠ blocked/);
  assert.match(text, /\(w-hb2c\) working 25m of ~60m expected(?! ⚠)/);
  assert.match(text, /Next: .*Heartbeat: all on track\./);
  // Flagged workers come first.
  assert.ok(text.indexOf("w-hb2a") < text.indexOf("w-hb2c"));
  // Marked sent: nothing until the interval passes again.
  assert.equal((await hb.deliverHeartbeat("o-hb2", { now: now + 5 * MIN, send: async () => {}, landed: landedAll })).status, "not_due");
  assert.equal((await hb.deliverHeartbeat("o-hb2", { now: now + 21 * MIN, send: async () => {}, landed: landedAll })).status, "sent");
});

test("heartbeat: waits for a quiet orchestrator, defers to held worker updates, and debounces after a wake", async () => {
  const now = Date.now();
  orchestrator("o-hb3", "working");
  worker("o-hb3", "w-hb3", "working", { since: now - 40 * MIN, replied: now - 90 * MIN });
  const send = async () => {};
  assert.equal((await hb.deliverHeartbeat("o-hb3", { now, send, landed: landedAll })).status, "busy");
  db.prepare("UPDATE agent_sessions SET last_status = 'idle' WHERE thread_id = 'o-hb3'").run();
  // A worker update went out two minutes ago: hold off.
  db.prepare(`INSERT INTO orchestrator_events (id, orchestrator_thread_id, worker_thread_id, user_id, event_type, summary, source_key, created_at, delivered_at, expires_at, outcome)
              VALUES ('oev_hb3', 'o-hb3', 'w-hb3', 1, 'worker_done', 'x', 'k-hb3', ?, ?, ?, 'sent')`).run(now - 2 * MIN, now - 2 * MIN, now + 30 * MIN);
  assert.deepEqual(await hb.deliverHeartbeat("o-hb3", { now, send, landed: landedAll }), { status: "not_due", reason: "debounced" });
  assert.equal((await hb.deliverHeartbeat("o-hb3", { now: now + 4 * MIN, send, landed: landedAll })).status, "sent");
});

test("heartbeat: a finished worker left unwrapped gets one check-in; a never-prompted one is flagged", async () => {
  const now = Date.now();
  orchestrator("o-hb4");
  hb.setHeartbeatMinutes("o-hb4", 30);
  worker("o-hb4", "w-hb4-done", "idle", { replied: now - 40 * MIN, preview: "Done: PR opened" });
  worker("o-hb4", "w-hb4-new", "idle", { created: now - 10 * MIN });
  const sent: string[] = [];
  const send = async (_t: string, text: string) => { sent.push(text); };
  const r = await hb.deliverHeartbeat("o-hb4", { now, send, landed: async (id) => id !== "w-hb4-new" });
  assert.equal(r.status, "sent");
  assert.match(sent[0], /^\[Heartbeat\] 0 workers running/);
  assert.match(sent[0], /Never got their first prompt[^\n]*\n- "Worker w-hb4-new" \(w-hb4-new\) idle 10m since it started, no turn yet ⚠ idle, never got its first prompt/);
  assert.match(sent[0], /Finished, not wrapped up:\n- "Worker w-hb4-done" \(w-hb4-done\) idle 40m since it finished/);
  // The finished one isn't repeated next interval (it finished before that check-in); the unprompted one is.
  const later = await hb.deliverHeartbeat("o-hb4", { now: now + 31 * MIN, send, landed: async (id) => id !== "w-hb4-new" });
  assert.equal(later.status, "sent");
  assert.doesNotMatch(sent[1], /w-hb4-done/);
  // Once its prompt lands, it drops out and nothing is due.
  assert.equal((await hb.deliverHeartbeat("o-hb4", { now: now + 62 * MIN, send, landed: landedAll })).status, "not_due");
});

test("heartbeat: a failed send retries in minutes, not a whole interval; the tick only visits due orchestrators", async () => {
  const now = Date.now();
  orchestrator("o-hb5");
  worker("o-hb5", "w-hb5", "working", { since: now - 40 * MIN, replied: now - 90 * MIN });
  const r = await hb.deliverHeartbeat("o-hb5", { now, send: async () => { throw new Error("pane gone"); }, landed: landedAll });
  assert.equal(r.status, "error");
  assert.equal(hb.heartbeatDue("o-hb5", now + MIN).due, false);
  assert.equal(hb.heartbeatDue("o-hb5", now + 3 * MIN).due, true);
});

test("heartbeat setting follows a rollover; settings route validates and is owner-only", async () => {
  orchestrator("o-hb6");
  createThread({ id: "o-hb6-next", userId: 1, title: "next" });
  hb.setHeartbeatMinutes("o-hb6", 45);
  db.transaction(() => carryOrchestrationOnSplit("o-hb6", "o-hb6-next", 1))();
  assert.equal(hb.heartbeatMinutes("o-hb6-next"), 45);

  const bad = await settingsRoute.PATCH(req("/api/orchestrator/settings", ownerKey, { method: "PATCH", body: { threadId: "o-hb6-next", heartbeatMinutes: 2.5 } }));
  assert.equal(bad.status, 400);
  const ok = await settingsRoute.PATCH(req("/api/orchestrator/settings", ownerKey, { method: "PATCH", body: { threadId: "o-hb6-next", heartbeatMinutes: 1 } }));
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).heartbeatMinutes, 1);
  assert.equal((await settingsRoute.GET(req("/api/orchestrator/settings?threadId=o-hb6-next", readKey))).status, 200);
  assert.equal((await settingsRoute.GET(req("/api/orchestrator/settings?threadId=o-hb6-next", otherKey))).status, 403);
  // Expected minutes on a link.
  worker("o-hb6-next", "w-hb6", "working");
  const patched = await workersRoute.PATCH(req("/api/orchestrator/workers", ownerKey, { method: "PATCH", body: { threadId: "o-hb6-next", workerThreadId: "w-hb6", expectedMinutes: 90 } }));
  assert.equal(patched.status, 200);
  assert.equal((await patched.json()).worker.expectedMinutes, 90);
  assert.equal((await workersRoute.PATCH(req("/api/orchestrator/workers", ownerKey, { method: "PATCH", body: { threadId: "o-hb6-next", workerThreadId: "w-hb6", expectedMinutes: 0 } }))).status, 400);
});

test("board: columns from status and open cards, grouped by project, suggestions apart; replay keeps project/suggested", async () => {
  orchestrator("o-bd");
  const mk = (title: string, extra: Partial<TasksModule.CreateTaskInput> = {}) => {
    const r = tasks.createTask({ orchestratorThreadId: "o-bd", title, model: "claude-opus-5-5", effort: "medium", ...extra });
    if (!r.ok) throw new Error(JSON.stringify(r));
    return r.task;
  };
  const todo = mk("Write the spec", { project: "Agents" });
  const doing = mk("Build it", { project: "Agents", status: "running" });
  const child = mk("Child of build", { parentId: doing.id, status: "verifying" });
  const waiting = mk("Pick a look", { project: "Website", status: "running" });
  store.createOrUpsertDecision({ threadId: "o-bd", userId: 1, title: "Which look?", problem: "x", options: [{ label: "A" }, { label: "B" }], taskId: waiting.id });
  const done = mk("Old thing", { project: "Website", status: "done" });
  mk("Gone", { status: "cancelled" });
  mk("No project", {});
  // A suggestion needs no model or effort.
  const sug = tasks.createTask({ orchestratorThreadId: "o-bd", title: "Add tests for the board", project: "Agents", suggested: true, model: "", effort: "" as TasksModule.TaskEffort });
  assert.ok(sug.ok, JSON.stringify(sug));
  assert.equal(tasks.createTask({ orchestratorThreadId: "o-bd", title: "x", suggested: true, status: "running", model: "", effort: "medium" }).ok, false);

  const b = board.buildSessionBoard("o-bd", 1);
  assert.deepEqual(b.counts, { todo: 2, doing: 1, waiting: 1, done: 1, suggested: 1 });
  // Projects in order of their latest change (Website's tasks came last); "Other" always last.
  assert.deepEqual(b.projects.map((p) => p.name), ["Website", "Agents", "Other"]);
  const agents = b.projects[1];
  assert.deepEqual(agents.columns.todo.map((c) => c.id), [todo.id]);
  // Its depth-2 child is volume work: counted on the card, not a card of its own.
  assert.deepEqual(agents.columns.doing.map((c) => [c.id, c.subtasks]), [[doing.id, 1]]);
  assert.equal(child.depth, 2);
  assert.deepEqual(b.projects[0].columns.waiting.map((c) => [c.id, c.openCards]), [[waiting.id, 1]]);
  assert.deepEqual(b.projects[0].columns.done.map((c) => c.id), [done.id]);
  assert.equal(b.suggested[0].model, null);
  assert.equal(board.boardSummaryLine(b), "Board: 2 to do · 1 doing · 1 waiting on the user · 1 suggested next.");

  // Accept the suggestion from the board (PATCH suggested:false), set a project, and replay matches.
  const sugId = (sug as { task: TasksModule.OrchestratorTask }).task.id;
  const res = await taskRoute.PATCH(req(`/api/orchestrator/tasks/${sugId}`, ownerKey, { method: "PATCH", body: { suggested: false, project: "Agents app" } }), { params: Promise.resolve({ id: sugId }) });
  assert.equal(res.status, 200);
  const t = tasks.getTask(sugId)!;
  assert.equal(t.suggested, false);
  assert.equal(t.project, "Agents app");
  for (const id of [sugId, todo.id, doing.id]) assert.deepEqual(tasks.replayTaskEvents(id, tasks.listTaskEvents(id)), tasks.getTask(id));

  // A worker taking an unpinned task fills in its own pin.
  createThread({ id: "w-bd", userId: 1, title: "w" });
  const attached = tasks.attachWorkerToTask(sugId, ["o-bd"], "w-bd", 1, { model: "claude-sonnet-5-5", effort: "high" });
  assert.ok(attached.ok);
  assert.deepEqual([tasks.getTask(sugId)!.model, tasks.getTask(sugId)!.effort, tasks.getTask(sugId)!.status], ["claude-sonnet-5-5", "high", "running"]);
  assert.deepEqual(tasks.replayTaskEvents(sugId, tasks.listTaskEvents(sugId)), tasks.getTask(sugId));

  // Routes: POST a suggestion, GET the board.
  const created = await tasksRoute.POST(req("/api/orchestrator/tasks", ownerKey, { method: "POST", body: { threadId: "o-bd", title: "Follow-up", project: "Agents", suggested: true } }));
  assert.equal(created.status, 201, JSON.stringify(await created.clone().json()));
  const got = await boardRoute.GET(req("/api/orchestrator/board?threadId=o-bd", readKey));
  assert.equal(got.status, 200);
  assert.equal((await got.json()).counts.suggested, 1);
  assert.equal((await boardRoute.GET(req("/api/orchestrator/board?threadId=o-bd", otherKey))).status, 403);
});

test("first prompt: landed is left alone; not landed is resent once, then reported stalled", async () => {
  orchestrator("o-fp");
  worker("o-fp", "w-fp", "unknown");
  const createdAt = (db.prepare("SELECT created_at FROM agent_sessions WHERE thread_id = 'w-fp'").get() as { created_at: string }).created_at;
  const stalled: string[] = [];
  const resent: string[] = [];
  const deps = {
    landed: async () => false,
    agentInPane: async () => true,
    resend: async (_s: unknown, p: string) => { resent.push(p); },
    stalled: (id: string, detail: string) => { stalled.push(`${id}: ${detail}`); },
    delayMs: 60_000,
  };
  assert.equal(await fp.checkFirstPrompt("w-fp", "do the thing", 1, createdAt, { ...deps, landed: async () => true }), "landed");
  assert.equal(await fp.checkFirstPrompt("w-fp", "do the thing", 1, createdAt, deps), "resent");
  assert.deepEqual(resent, ["do the thing"]);
  fp.forgetFirstPrompt("w-fp");
  assert.equal(await fp.checkFirstPrompt("w-fp", "do the thing", 2, createdAt, deps), "stalled");
  assert.match(stalled[0], /^w-fp: never got its first prompt, even after one resend/);
  // No agent in the pane: never typed into a shell, reported at once.
  assert.equal(await fp.checkFirstPrompt("w-fp", "x", 1, createdAt, { ...deps, agentInPane: async () => false }), "stalled");
  assert.match(stalled[1], /no agent detected/);
  // A restarted session (new created_at) isn't this prompt's business.
  assert.equal(await fp.checkFirstPrompt("w-fp", "x", 1, "2020-01-01 00:00:00.000", deps), "gone");
});

test("first prompt: the real landed check reads the queue and the pane status", async () => {
  worker("o-fp", "w-fp2", "unknown");
  const get = () => db.prepare("SELECT * FROM agent_sessions WHERE thread_id = 'w-fp2'").get() as Parameters<typeof fp.firstPromptLanded>[0];
  db.prepare("UPDATE agent_sessions SET pending_prompt = 'queued' WHERE thread_id = 'w-fp2'").run();
  assert.equal(await fp.firstPromptLanded(get()), false);
  db.prepare("UPDATE agent_sessions SET pending_prompt = NULL, last_status = 'working' WHERE thread_id = 'w-fp2'").run();
  assert.equal(await fp.firstPromptLanded(get()), true);
});

test("first prompt: worker went idle after a quick turn with no readable transcript is treated as landed and NOT resent", async () => {
  const now = Date.now();
  // Case A: quick turn recorded last_reply_at >= created_at, now idle with no transcript path.
  worker("o-fp", "w-fp-quick", "idle", { created: now - 30_000, replied: now - 5_000 });
  const getQuick = () => db.prepare("SELECT * FROM agent_sessions WHERE thread_id = 'w-fp-quick'").get() as Parameters<typeof fp.firstPromptLanded>[0];
  assert.equal(await fp.firstPromptLanded(getQuick()), true);
  let resent = 0;
  assert.equal(
    await fp.checkFirstPrompt("w-fp-quick", "brief", 1, getQuick().created_at, {
      agentInPane: async () => true,
      resend: async () => { resent++; },
    }),
    "landed",
  );
  assert.equal(resent, 0);

  // Case B: reused thread with an older last_reply_at from a prior session does NOT mask a fresh session.
  worker("o-fp", "w-fp-reused", "idle", { created: now, replied: now - 60 * MIN });
  const getReused = () => db.prepare("SELECT * FROM agent_sessions WHERE thread_id = 'w-fp-reused'").get() as Parameters<typeof fp.firstPromptLanded>[0];
  assert.equal(await fp.firstPromptLanded(getReused()), false);

  // Case C: watcher observed a non-idle transition (working -> idle) without last_reply_at or transcript.
  worker("o-fp", "w-fp-trans", "idle", { created: now - 20_000 });
  const getTrans = () => db.prepare("SELECT * FROM agent_sessions WHERE thread_id = 'w-fp-trans'").get() as Parameters<typeof fp.firstPromptLanded>[0];
  assert.equal(await fp.firstPromptLanded(getTrans()), false);
  fp.noteFirstPromptActivity("w-fp-trans", getTrans().created_at, "working");
  assert.equal(await fp.firstPromptLanded(getTrans()), true);
  // A restarted session (new created_at) does not inherit the old session's activity flag.
  db.prepare("UPDATE agent_sessions SET created_at = ? WHERE thread_id = 'w-fp-trans'").run(stamp(now + 1000));
  assert.equal(await fp.firstPromptLanded(getTrans()), false);
});

test("first prompt: atomic pending_prompt claim prevents double-pasting when flush and watchdog race", async () => {
  worker("o-fp", "w-fp-race", "idle");
  db.prepare("UPDATE agent_sessions SET pending_prompt = 'build feature X' WHERE thread_id = 'w-fp-race'").run();
  // Snapshot taken by watchdog before flush clears pending_prompt.
  const staleSnap = db.prepare("SELECT * FROM agent_sessions WHERE thread_id = 'w-fp-race'").get() as Parameters<typeof fp.resendFirstPrompt>[0];
  assert.equal(staleSnap.pending_prompt, "build feature X");

  // Concurrent flushPendingPrompt atomically claims the queued prompt first.
  const firstClaim = claimPendingPrompt("w-fp-race");
  const secondClaim = claimPendingPrompt("w-fp-race");
  assert.equal(firstClaim, "build feature X");
  assert.equal(secondClaim, null);

  // Now the watchdog reaches resendFirstPrompt with its stale snapshot: it must NOT paste a second time.
  const pasted: string[] = [];
  const didPaste = await fp.resendFirstPrompt(staleSnap, "build feature X", async (_pane, text) => { pasted.push(text); });
  assert.equal(didPaste, false);
  assert.equal(pasted.length, 0);

  // Conversely, when the brief was never queued (pending_prompt already NULL — swallowed initial paste), resend DOES paste once.
  const unqueuedSnap = db.prepare("SELECT * FROM agent_sessions WHERE thread_id = 'w-fp-race'").get() as Parameters<typeof fp.resendFirstPrompt>[0];
  assert.equal(unqueuedSnap.pending_prompt, null);
  const didResend = await fp.resendFirstPrompt(unqueuedSnap, "build feature X", async (_pane, text) => { pasted.push(text); });
  assert.equal(didResend, true);
  assert.deepEqual(pasted, ["build feature X"]);
});

test("heartbeat: skips promptless workers, rechecks busy state inside wake slot, and keys landed cache by session", async () => {
  const now = Date.now();
  orchestrator("o-hb7");
  // Promptless worker (prompt_expected = 0): never flagged as unprompted.
  worker("o-hb7", "w-hb7-noprompt", "idle", { created: now - 10 * MIN });
  db.prepare("UPDATE agent_sessions SET prompt_expected = 0 WHERE thread_id = 'w-hb7-noprompt'").run();
  assert.equal(hb.heartbeatSnapshot("o-hb7", 1, { now }).unprompted.length, 0);
  assert.deepEqual(hb.heartbeatDue("o-hb7", now), { due: false, reason: "no_workers" });

  // Prompted worker whose session is confirmed landed; restarting the session (new created_at) checks freshly.
  worker("o-hb7", "w-hb7-restart", "idle", { created: now - 10 * MIN });
  const snap1 = hb.heartbeatSnapshot("o-hb7", 1, { now });
  assert.deepEqual(snap1.unprompted.map((w) => w.workerThreadId), ["w-hb7-restart"]);
  assert.deepEqual(await hb.confirmUnprompted(snap1.unprompted, async () => true), []);
  // Same session stays cached as landed.
  assert.equal(hb.heartbeatSnapshot("o-hb7", 1, { now }).unprompted.length, 0);
  // New session on the same thread (different created_at) is checked freshly.
  db.prepare("UPDATE agent_sessions SET created_at = ? WHERE thread_id = 'w-hb7-restart'").run(stamp(now - 5 * MIN));
  assert.deepEqual(hb.heartbeatSnapshot("o-hb7", 1, { now }).unprompted.map((w) => w.workerThreadId), ["w-hb7-restart"]);

  // Orchestrator goes busy while confirmUnprompted is awaiting: recheck inside withWakeSlot aborts without sending.
  const sent: string[] = [];
  const res = await hb.deliverHeartbeat("o-hb7", {
    now,
    landed: async () => {
      db.prepare("UPDATE agent_sessions SET last_status = 'working' WHERE thread_id = 'o-hb7'").run();
      return false;
    },
    send: async (_t, text) => { sent.push(text); },
  });
  assert.deepEqual(res, { status: "busy" });
  assert.equal(sent.length, 0);
  assert.equal(hb.getHeartbeatSettings("o-hb7").lastHeartbeatAt, null);
});

test("worker_stalled: older events tables are widened in place (even with foreign_keys=ON and orphan rows), and a stalled event wakes the orchestrator", async () => {
  const old = new Database(":memory:");
  old.pragma("foreign_keys = OFF");
  old.exec(`
    CREATE TABLE threads (id TEXT PRIMARY KEY, user_id INTEGER);
    CREATE TABLE thread_marks (user_id INTEGER, thread_id TEXT, archived_at TEXT);
    CREATE TABLE orchestrator_events (
      id TEXT PRIMARY KEY, orchestrator_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      worker_thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE, user_id INTEGER NOT NULL,
      event_type TEXT NOT NULL CHECK (event_type IN ('worker_done', 'worker_blocked', 'worker_gone')),
      summary TEXT NOT NULL, source_key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, delivered_at INTEGER,
      expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0, outcome TEXT);
    INSERT INTO threads VALUES ('o', 1), ('w', 1);
    INSERT INTO orchestrator_events (id, orchestrator_thread_id, worker_thread_id, user_id, event_type, summary, source_key, created_at, expires_at)
      VALUES ('e1', 'o', 'w', 1, 'worker_done', 's', 'k1', 1, 2),
             ('e-null-w', 'o', NULL, 1, 'worker_done', 's', 'k-null', 1, 2),
             ('e-orphan-o', 'missing-o', 'w', 1, 'worker_done', 's', 'k-oo', 1, 2),
             ('e-orphan-w', 'o', 'missing-w', 1, 'worker_done', 's', 'k-ow', 1, 2);
  `);
  old.pragma("foreign_keys = ON");
  ensureOrchestratorSchema(old);
  ensureOrchestratorSchema(old);
  assert.equal((old.prepare("SELECT COUNT(*) AS n FROM orchestrator_events").get() as { n: number }).n, 2);
  old.prepare("INSERT INTO orchestrator_events (id, orchestrator_thread_id, worker_thread_id, user_id, event_type, summary, source_key, created_at, expires_at) VALUES ('e2', 'o', 'w', 1, 'worker_stalled', 's', 'k2', 1, 2)").run();
  assert.ok(old.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_orch_events_pending'").get());

  orchestrator("o-st");
  worker("o-st", "w-st", "idle");
  const orchs = events.recordWorkerEvent({ workerThreadId: "w-st", type: "worker_stalled", key: "k", detail: "never got its first prompt" });
  assert.deepEqual(orchs, ["o-st"]);
  const sent: string[] = [];
  const r = await events.deliverOrchestratorWake("o-st", { send: async (_t, text) => { sent.push(text); } });
  assert.equal(r.status, "sent");
  assert.match(sent[0], /^\[Worker update\] "Worker w-st" \(w-st\) is stalled: "never got its first prompt" — unblock or escalate/);
});

test("worker context: objective, own task with notes, own cards and the user's latest answers", async () => {
  orchestrator("o-cx");
  worker("o-cx", "w-cx", "working");
  tasks.createObjective({ orchestratorThreadId: "o-cx", userId: 1, text: "Ship the heartbeat", source: "user" });
  const t = tasks.createTask({ orchestratorThreadId: "o-cx", title: "Heartbeat timer", project: "Agents", model: "claude-opus-5-5", effort: "high", workerThreadId: "w-cx", note: "brief sent" });
  assert.ok(t.ok);
  const { decision } = store.createOrUpsertDecision({ threadId: "o-cx", userId: 1, workerThreadId: "w-cx", title: "Default interval?", problem: "x", options: [{ label: "30m" }, { label: "60m" }] });
  store.resolveDecisionAtomic({ id: decision.id, userId: 1, chosenIndex: 0, via: "chat", notifyThread: false });
  const c = ctx.buildWorkerContext("w-cx", 1);
  assert.equal(c.orchestratorThreadId, "o-cx");
  assert.equal(c.objective, "Ship the heartbeat");
  assert.equal(c.task?.title, "Heartbeat timer");
  assert.deepEqual(c.task?.notes, ["brief sent"]);
  assert.deepEqual(c.myCards.map((x) => [x.title, x.answer]), [["Default interval?", "30m"]]);
  assert.match(c.text, /Your task otk_\w+ \[queued\] in Agents: "Heartbeat timer"/);
  const res = await contextRoute.GET(req("/api/orchestrator/context?threadId=w-cx", readKey));
  assert.equal(res.status, 200);
  assert.equal((await contextRoute.GET(req("/api/orchestrator/context?threadId=w-cx", otherKey))).status, 403);
  assert.match(ctx.buildWorkerContext("o-cx", 1).text, /Not a managed worker/);
});

test("chat view: a heartbeat folds, and its quiet reply folds into it; a real reply doesn't", () => {
  const text = hb.formatHeartbeat({ running: [{ workerThreadId: "w1", title: "T", status: "working", minutes: 40, expectedMinutes: 30, quietMinutes: null, line: "", flags: ["over_time"] }], finished: [] }, { minutes: 30, threadId: "o" });
  assert.deepEqual(appMessageOf(text), { kinds: ["heartbeat"], label: "Heartbeat (1 running, 1 flagged)" });
  const items = [{ role: "user", text }, { role: "assistant", text: HEARTBEAT_QUIET_REPLY }];
  assert.deepEqual([...foldedReminderReplies(items, { finished: true })], [[0, 1]]);
  assert.equal(foldedReminderReplies([{ role: "user", text }, { role: "assistant", text: "w1 is stuck on a test; restarting it." }], { finished: true }).size, 0);
  // A person typing something that looks like it stays a bubble.
  assert.equal(appMessageOf("[Heartbeat] how's it going?"), null);
  assert.deepEqual(appMessageOf('[Board] The user moved "x" (otk_1) from Suggested next to To do: start it when it fits.', "user", "Alex Rivera"), { kinds: ["board"], label: "Board: suggestion started" });
});
