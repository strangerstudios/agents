// Orchestrator v2 PR 2: explicit model·effort on session starts (per-harness launch flags), the
// model/effort pin on managed workers only, the depth-2 cap, the workers API fields, and the briefings.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "orchestrator-effort-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.CLAUDE_PROJECTS_DIR = join(tmp, "claude");
process.env.AGY_SESSIONS_DIR = join(tmp, "agy");
process.env.HERDR_BIN = fileURLToPath(new URL("./fixtures/fake-herdr.mjs", import.meta.url));
// These tests rewrite the fake herdr's state between calls and expect the next snapshot to see it.
process.env.HERDR_SNAPSHOT_CACHE_MS = "0";
process.env.HERDR_START_SETTLE_MS = "0";
process.env.FAKE_HERDR_BY_SOCKET = "1";
process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY = "1";
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-orchestrator-effort-0123456789";
process.env.STRANGER_AGENTS_FEATURES = "sessions,orchestrator";
(process.env as Record<string, string>).NODE_ENV = "test";
const sock = join(tmp, "default.sock");
process.env.HERDR_SOCKET = sock;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const proj = join(tmp, "proj");
for (const d of [proj, join(tmp, "config"), join(tmp, "scripts")]) mkdirSync(d, { recursive: true });
const NEON = ["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon"].map((id) => ({ id, label: id }));
const HELIUM = ["gemini-helium-low", "gemini-helium-medium", "gemini-helium-high", "gemini-helium-xhigh", "gemini-helium"].map((id) => ({ id, label: id }));
const AGY_MODELS = [...NEON, ...HELIUM];
writeFileSync(join(tmp, "config", "sessions.json"), JSON.stringify({
  harnesses: [
    { id: "claude", label: "Claude Code", kind: "claude", default: "claude-sonnet-x", models: [], args: ["--model", "{model}"], skipPermissionsArgs: ["--dangerously-skip-permissions"] },
    { id: "claude-low", label: "Claude Code (low)", kind: "claude", models: [], args: ["--model", "{model}", "--effort", "low"] },
    { id: "codex", label: "Codex", kind: "codex", models: [], args: ["-m", "{model}"], skipPermissionsArgs: [] },
    { id: "pi", label: "pi", kind: "pi", models: [], args: ["--model", "{model}"] },
    { id: "agy", label: "Antigravity", kind: "agy", models: AGY_MODELS, args: ["--model", "{model}"] },
    { id: "shell", label: "Shell", kind: null, models: [] },
  ],
}));
writeFileSync(join(tmp, "scripts", "orchestrator-ask-check.mjs"), "");
writeFileSync(join(tmp, "scripts", "orchestrator-compact-hook.mjs"), "");
process.chdir(tmp);

const { getDb, createThread, insertApiKey } = await import("../lib/db" + ".ts");
const { hashApiKey } = await import("../lib/api-auth" + ".ts");
const herdr = await import("../lib/sessions/herdr.js");
const { resolveSessionEffort, effortFromModelId } = await import("../lib/sessions/workspace-config" + ".ts");
const { modelEffortBadge } = await import("../lib/orchestrator/badge" + ".ts");
const { buildOrchestratorPrompt, buildWorkerPrompt } = await import("../lib/orchestrator/prompt" + ".ts");
const tasks = await import("../lib/orchestrator/tasks" + ".ts");
const startRoute = await import("../app/api/sessions/route" + ".ts");
const threadsRoute = await import("../app/api/threads/route" + ".ts");
const svc = await import("../lib/sessions/service" + ".ts");
const workersRoute = await import("../app/api/orchestrator/workers/route" + ".ts");
after(() => rmSync(tmp, { recursive: true, force: true }));

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role) VALUES (1, 'admin@example.com', 'Admin', 'admin')").run();
insertApiKey({ id: "k1", userId: 1, name: "t", keyHash: hashApiKey("fg_key1"), keyPrefix: "fg_key" });
const harnesses = [{ id: "claude" }, { id: "claude-low" }, { id: "codex" }, { id: "pi" }, { id: "agy" }, { id: "shell" }];
const addWs = db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES (?, ?, 'linked', ?, 'botley', 'ready', ?, 1)");
addWs.run("ws-plain", "Plain", proj, JSON.stringify({ sessions: { harnesses, default: "claude" } }));
addWs.run("ws-orch", "Orch", proj, JSON.stringify({ sessions: { harnesses, default: "claude", orchestrator: true } }));

const req = (url: string, init: { method?: string; body?: unknown } = {}) => new Request(`http://x${url}`, {
  method: init.method ?? "GET",
  headers: { authorization: "Bearer fg_key1", "content-type": "application/json" },
  body: init.body === undefined ? undefined : JSON.stringify(init.body),
});

beforeEach(() => {
  writeFileSync(`${sock}.json`, JSON.stringify({ seq: 100, workspaces: [{ workspace_id: "w1", label: "main", number: 1 }], tabs: [], panes: [] }));
  writeFileSync(`${sock}.log`, "");
});

const calls = () => readFileSync(`${sock}.log`, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
/** Harness argv after "--" in the last `herdr agent start`. */
const launchArgs = () => { const c = calls().filter((x) => x[0] === "agent" && x[1] === "start").at(-1) ?? []; return c.slice(c.indexOf("--") + 1); };
const storedPair = (threadId: string) => db.prepare("SELECT model, effort FROM agent_sessions WHERE thread_id = ?").get(threadId) as { model: string | null; effort: string | null } | undefined;
const linked = (orch: string, worker: string) => !!db.prepare("SELECT 1 FROM orchestrator_workers WHERE orchestrator_thread_id = ? AND worker_thread_id = ?").get(orch, worker);

let n = 0;
const thread = (workspaceId = "ws-plain") => createThread({ id: `t-eff-${++n}`, userId: 1, title: `t${n}`, workspaceId }).id;
async function post(body: Record<string, unknown>) {
  const res = await startRoute.POST(req("/api/sessions", { method: "POST", body: { workspaceId: "ws-plain", ...body } }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test("launch args per harness × effort: Claude --effort, Codex model_reasoning_effort, pi --thinking, Antigravity none", () => {
  const spec = (h: string, model: string | null, effort: string | null) => herdr.launchSpec(h, model, { skipPermissions: false, effort }).args;
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    assert.deepEqual(spec("claude", "claude-opus-x", effort), ["--model", "claude-opus-x", "--effort", effort]);
    assert.deepEqual(spec("pi", "acme-coder", effort), ["--model", "acme-coder", "--thinking", effort]);
    assert.deepEqual(spec("codex", "gpt-x", effort), ["-m", "gpt-x", "-c", `model_reasoning_effort=${effort}`]);
  }
  assert.deepEqual(spec("agy", "gemini-4-neon-high", "high"), ["--model", "gemini-4-neon-high"]);
  // No effort: the launch is exactly what it was before.
  assert.deepEqual(spec("claude", "claude-opus-x", null), ["--model", "claude-opus-x"]);
  assert.deepEqual(spec("codex", "gpt-x", null), ["-m", "gpt-x"]);
  // A catalog entry that already fixes the effort keeps it: the same level adds nothing, a different one is refused.
  assert.deepEqual(herdr.effortArgs("claude", "low", ["--effort", "low"]), []);
  assert.deepEqual(herdr.effortArgs("codex", "low", ["-c", "model_reasoning_effort=low"]), []);
  for (const [kind, args] of [["claude", ["--effort", "low"]], ["claude", ["--effort=low"]], ["codex", ["-c", "model_reasoning_effort=\"low\""]], ["pi", ["--thinking", "low"]], ["pi", ["--model", "acme/coder:low"]]] as const) {
    assert.equal(herdr.fixedEffort(kind, [...args]), "low", `${kind} ${args.join(" ")}`);
    assert.throws(() => herdr.effortArgs(kind, "high", [...args]), (e: { code?: string }) => e.code === "effort_mismatch", `${kind} ${args.join(" ")}`);
  }
  assert.equal(herdr.fixedEffort("pi", ["--model", "ollama:mistral"]), null, "only real levels count as a pi suffix");
  assert.equal(herdr.launchSpec("pi", "acme/coder:high", { skipPermissions: false }).effort, "high");
  assert.equal(herdr.launchSpec("claude", "claude-opus-x", { skipPermissions: false, effort: "max" }).effort, "max");
  assert.throws(() => herdr.effortArgs("claude", "--turbo"), /invalid effort/);
  // Resume keeps the effort flag.
  assert.deepEqual(herdr.launchSpec("claude", "claude-opus-x", { skipPermissions: false, effort: "low", resume: "11111111-2222-3333-4444-555555555555" }).args,
    ["--model", "claude-opus-x", "--effort", "low", "--resume", "11111111-2222-3333-4444-555555555555"]);
});

test("Antigravity effort lives in the model id: inferred, matched, swapped to a sibling, or refused", () => {
  assert.equal(effortFromModelId("gemini-4-neon-xhigh"), "xhigh");
  assert.equal(effortFromModelId("gemini-helium-low"), "low");
  assert.equal(effortFromModelId("gemini-helium-medium"), "medium");
  assert.equal(effortFromModelId("gemini-helium-high"), "high");
  assert.equal(effortFromModelId("gemini-helium-xhigh"), "xhigh");
  assert.equal(effortFromModelId("gemini-pro-orchestrator-neon"), null);
  assert.deepEqual(resolveSessionEffort("agy", "gemini-4-neon-high", null, NEON), { ok: true, model: "gemini-4-neon-high", effort: "high" });
  assert.deepEqual(resolveSessionEffort("agy", "gemini-4-neon-high", "high", NEON), { ok: true, model: "gemini-4-neon-high", effort: "high" });
  assert.equal((resolveSessionEffort("agy", "gemini-4-neon-high", "low", NEON) as { code: string }).code, "effort_mismatch");
  assert.deepEqual(resolveSessionEffort("agy", "gemini-4-neon", "low", NEON), { ok: true, model: "gemini-4-neon-low", effort: "low" });
  assert.equal((resolveSessionEffort("agy", "gemini-4-neon", "xhigh", NEON) as { code: string }).code, "effort_unsupported");
  assert.deepEqual(resolveSessionEffort("agy", "gemini-helium-high", null, HELIUM), { ok: true, model: "gemini-helium-high", effort: "high" });
  assert.deepEqual(resolveSessionEffort("agy", "gemini-helium-xhigh", "xhigh", HELIUM), { ok: true, model: "gemini-helium-xhigh", effort: "xhigh" });
  assert.equal((resolveSessionEffort("agy", "gemini-helium-medium", "high", HELIUM) as { code: string }).code, "effort_mismatch");
  assert.deepEqual(resolveSessionEffort("agy", "gemini-helium", "medium", HELIUM), { ok: true, model: "gemini-helium-medium", effort: "medium" });
  assert.deepEqual(resolveSessionEffort("agy", "gemini-helium", "xhigh", HELIUM), { ok: true, model: "gemini-helium-xhigh", effort: "xhigh" });
  assert.deepEqual(resolveSessionEffort("codex", "gpt-6.3-astra", "max"), { ok: true, model: "gpt-6.3-astra", effort: "max" });
  assert.deepEqual(resolveSessionEffort(null, null, "high"), { ok: true, model: null, effort: null }, "shell takes no effort");
});

test("plain sessions keep workspace defaults; an explicit effort launches and is stored", async () => {
  const plain = thread();
  const r1 = await post({ threadId: plain, harness: "claude" });
  assert.equal(r1.status, 201, JSON.stringify(r1.body));
  assert.deepEqual(launchArgs(), ["--model", "claude-sonnet-x", "--dangerously-skip-permissions"]);
  assert.deepEqual(storedPair(plain), { model: "claude-sonnet-x", effort: null });
  assert.equal(r1.body.effort, null);

  for (const [harness, model, effort, args] of [
    ["claude", "claude-opus-x", "high", ["--model", "claude-opus-x", "--effort", "high"]],
    ["codex", "gpt-x", "medium", ["-m", "gpt-x", "-c", "model_reasoning_effort=medium"]],
    ["codex", "gpt-6.3-astra", "max", ["-m", "gpt-6.3-astra", "-c", "model_reasoning_effort=max"]],
    ["pi", "acme-coder", "low", ["--model", "acme-coder", "--thinking", "low"]],
    ["agy", "gemini-4-neon", "medium", ["--model", "gemini-4-neon-medium"]],
  ] as const) {
    const t = thread();
    const r = await post({ threadId: t, harness, model, effort, prompt: "go" });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(launchArgs().filter((a) => a !== "--dangerously-skip-permissions"), args, harness);
    assert.equal(storedPair(t)?.effort, effort, harness);
  }
  const bad = await post({ threadId: thread(), harness: "claude", effort: "turbo" });
  assert.deepEqual([bad.status, bad.body.code], [400, "invalid_effort"]);
  const mismatch = await post({ threadId: thread(), harness: "agy", model: "gemini-4-neon-high", effort: "low" });
  assert.deepEqual([mismatch.status, mismatch.body.code], [400, "effort_mismatch"]);

  // A catalog entry that fixes its effort: a different request is refused before anything is reserved; none records the catalog's level.
  const fixedT = thread();
  const fixedBad = await post({ threadId: fixedT, harness: "claude-low", model: "claude-opus-x", effort: "high" });
  assert.deepEqual([fixedBad.status, fixedBad.body.code], [400, "effort_mismatch"]);
  assert.equal(storedPair(fixedT), undefined);
  const fixedOk = await post({ threadId: fixedT, harness: "claude-low", model: "claude-opus-x" });
  assert.equal(fixedOk.status, 201, JSON.stringify(fixedOk.body));
  assert.deepEqual(storedPair(fixedT), { model: "claude-opus-x", effort: "low" });
  const piT = thread();
  assert.equal((await post({ threadId: piT, harness: "pi", model: "acme/coder:high" })).status, 201);
  assert.equal(storedPair(piT)?.effort, "high", "pi's :<level> model suffix is the effort it runs at");
  assert.deepEqual([(await post({ threadId: thread(), harness: "pi", model: "acme/coder:high", effort: "low" })).body.code], ["effort_mismatch"]);
});

test("managed workers must pin model and effort (400 model_required / effort_required); plain sessions don't", async () => {
  const orch = thread("ws-orch");
  const noModel = thread();
  const r1 = await post({ threadId: noModel, harness: "claude", effort: "medium", orchestratorThreadId: orch });
  assert.deepEqual([r1.status, r1.body.code], [400, "model_required"]);
  assert.equal(linked(orch, noModel), false, "no link for a refused start");
  const noEffort = thread();
  const r2 = await post({ threadId: noEffort, harness: "claude", model: "claude-opus-x", orchestratorThreadId: orch });
  assert.deepEqual([r2.status, r2.body.code], [400, "effort_required"]);
  assert.equal(linked(orch, noEffort), false);

  const ok = thread();
  const r3 = await post({ threadId: ok, harness: "claude", model: "claude-opus-x", effort: "medium", orchestratorThreadId: orch, prompt: "task" });
  assert.equal(r3.status, 201, JSON.stringify(r3.body));
  assert.ok(launchArgs().includes("--effort") && launchArgs().includes("medium"));
  assert.deepEqual(storedPair(ok), { model: "claude-opus-x", effort: "medium" });
  assert.ok(linked(orch, ok));

  // Antigravity's suffix is an explicit effort; a mismatched one is refused before linking.
  const neon = thread();
  const r4 = await post({ threadId: neon, harness: "agy", model: "gemini-4-neon-high", orchestratorThreadId: orch, prompt: "task" });
  assert.equal(r4.status, 201, JSON.stringify(r4.body));
  assert.deepEqual(storedPair(neon), { model: "gemini-4-neon-high", effort: "high" });
  const helium = thread();
  const r4h = await post({ threadId: helium, harness: "agy", model: "gemini-helium-medium", orchestratorThreadId: orch, prompt: "task" });
  assert.equal(r4h.status, 201, JSON.stringify(r4h.body));
  assert.deepEqual(storedPair(helium), { model: "gemini-helium-medium", effort: "medium" });
  const neonBad = thread();
  const r5 = await post({ threadId: neonBad, harness: "agy", model: "gemini-4-neon-high", effort: "low", orchestratorThreadId: orch });
  assert.deepEqual([r5.status, r5.body.code], [400, "effort_mismatch"]);
  assert.equal(linked(orch, neonBad), false, "a failed start drops its new link");

  // A thread linked by POST /api/threads is a managed worker even when the start doesn't name its parent.
  const viaThreads = await threadsRoute.POST(req("/api/threads", { method: "POST", body: { title: "linked first", workspaceId: "ws-plain", orchestratorThreadId: orch } }));
  assert.equal(viaThreads.status, 201, await viaThreads.clone().text());
  const linkedId = ((await viaThreads.json()) as { id: string }).id;
  assert.ok(linked(orch, linkedId));
  const r6 = await post({ threadId: linkedId, harness: "claude" });
  assert.deepEqual([r6.status, r6.body.code], [400, "model_required"]);
  const r7 = await post({ threadId: linkedId, harness: "claude", model: "claude-opus-x" });
  assert.deepEqual([r7.status, r7.body.code], [400, "effort_required"]);
  assert.equal((await post({ threadId: linkedId, harness: "claude", model: "claude-opus-x", effort: "high" })).status, 201);

  // A catalog entry that fixes its effort pins it: model alone is enough, and the fixed level is recorded.
  const fixedWorker = thread();
  const r8 = await post({ threadId: fixedWorker, harness: "claude-low", model: "claude-opus-x", orchestratorThreadId: orch });
  assert.equal(r8.status, 201, JSON.stringify(r8.body));
  assert.deepEqual(storedPair(fixedWorker), { model: "claude-opus-x", effort: "low" });
  const piWorker = await post({ threadId: thread(), harness: "pi", model: "acme/coder:high", orchestratorThreadId: orch });
  assert.equal(piWorker.status, 201, JSON.stringify(piWorker.body));

  // Shell takes neither, so a managed shell isn't refused for it; plain sessions never are.
  const sh = await post({ threadId: thread(), harness: "shell", orchestratorThreadId: orch });
  assert.equal(sh.status, 201, JSON.stringify(sh.body));
  const plain = await post({ threadId: thread(), harness: "codex" });
  assert.equal(plain.status, 201, JSON.stringify(plain.body));
});

test("workers API items carry effort plus the ledger task's taskId/attempt/spentUsd; badges are compact", async () => {
  const orch = thread("ws-orch");
  const w = thread();
  const r = await post({ threadId: w, harness: "claude", model: "claude-opus-x", effort: "medium", orchestratorThreadId: orch, roleLabel: "impl" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const res = await workersRoute.GET(req(`/api/orchestrator/workers?threadId=${orch}`));
  assert.equal(res.status, 200);
  const { items } = (await res.json()) as { items: Array<Record<string, unknown>> };
  assert.equal(items.length, 1);
  assert.deepEqual(Object.keys(items[0]).sort(), [
    "archived", "attempt", "effort", "expectedMinutes", "harness", "linkedAt", "model", "orchestratorThreadId", "pendingArchive", "pendingDecisions",
    "preview", "roleLabel", "sessionOpen", "spentUsd", "status", "statusSince", "subWorkers", "taskId", "title", "updatedAt", "workerThreadId",
  ]);
  assert.deepEqual([items[0].model, items[0].effort, items[0].taskId, items[0].attempt, items[0].spentUsd], ["claude-opus-x", "medium", null, null, null]);

  // A worker started on a ledger task reports that task, its attempt, and its spend.
  const made = tasks.createTask({ orchestratorThreadId: orch, title: "Fix the flaky test", model: "claude-opus-x", effort: "high" });
  assert.ok(made.ok);
  const taskId = (made as { task: { id: string } }).task.id;
  const w2 = thread();
  const r2 = await post({ threadId: w2, harness: "claude", model: "claude-opus-x", effort: "high", orchestratorThreadId: orch, taskId });
  assert.equal(r2.status, 201, JSON.stringify(r2.body));
  const { items: after } = (await (await workersRoute.GET(req(`/api/orchestrator/workers?threadId=${orch}`))).json()) as { items: Array<Record<string, unknown>> };
  const row = after.find((i) => i.workerThreadId === w2)!;
  assert.deepEqual([row.effort, row.taskId, row.attempt, row.spentUsd], ["high", taskId, 1, 0]);

  assert.equal(modelEffortBadge("claude-opus-5-5", "medium"), "opus·med");
  assert.equal(modelEffortBadge("claude-fable-5-2", "low"), "fable·low");
  assert.equal(modelEffortBadge("gemini-4-neon-high", null), "neon·high");
  assert.equal(modelEffortBadge("gemini-helium-high", null), "helium·high");
  assert.equal(modelEffortBadge("gemini-helium-xhigh", null), "helium·xhigh");
  assert.equal(modelEffortBadge("gemini-helium-medium", null), "helium·med");
  assert.equal(modelEffortBadge("gemini-helium-low", null), "helium·low");
  assert.equal(modelEffortBadge("gemini-helium-preview-high", null), "helium·high");
  assert.equal(modelEffortBadge("gpt-6.3-astra", "high"), "astra·high");
  assert.equal(modelEffortBadge("gpt-6.3-astra-healthcare", "medium"), "astra·med");
  assert.equal(modelEffortBadge("gpt-6.2-sol", "max"), "sol·max");
  assert.equal(modelEffortBadge("gpt-6.1-terra", "low"), "terra·low");
  assert.equal(modelEffortBadge("gpt-6.1-sol", "xhigh"), "sol·xhigh");
  assert.equal(modelEffortBadge("claude-sonnet-5-5", null), "sonnet");
  assert.equal(modelEffortBadge(null, "high"), null);
});

test("briefings: v2 tiering and pinning for the orchestrator; depth-aware spawning for workers (snapshot)", () => {
  const base = "http://127.0.0.1:3017";
  const snap = [
    buildOrchestratorPrompt({ threadId: "orch1", apiBaseUrl: base }),
    "=== worker depth 1 ===",
    buildWorkerPrompt({ threadId: "w1", parentThreadId: "orch1", topThreadId: "orch1", apiBaseUrl: base, depth: 1 }),
    "=== worker depth 2 ===",
    buildWorkerPrompt({ threadId: "w2", parentThreadId: "w1", topThreadId: "orch1", apiBaseUrl: base, depth: 2 }),
  ].join("\n");
  const file = fileURLToPath(new URL("./fixtures/orchestrator-briefings.snap.txt", import.meta.url));
  if (process.env.UPDATE_SNAPSHOTS === "1" || !existsSync(file)) writeFileSync(file, `${snap}\n`);
  assert.equal(snap, readFileSync(file, "utf8").replace(/\n$/, ""));
  assert.match(snap, /\{ threadId, harness, model, effort, skipPermissions: true, prompt, orchestratorThreadId: "orch1" \}/);
  assert.match(snap, /400 model_required or effort_required/);
  assert.match(snap, /same-family execution, cross-family review/);
  assert.match(snap, /gemini-helium-high/);
  assert.match(snap, /Advisor: one high-effort shot/);
  assert.doesNotMatch(snap, /Route bounded bug fixes/);
  assert.match(snap.split("=== worker depth 2 ===")[1], /can't spawn managed sub-workers \(the app answers 409 too_deep\)/);
  assert.doesNotMatch(snap.split("=== worker depth 2 ===")[1], /POST http:\/\/127\.0\.0\.1:3017\/api\/sessions/);
});

test("a resume whose stored effort the catalog now fixes differently runs at the catalog's level", async () => {
  const t = thread();
  const r = await post({ threadId: t, harness: "claude", model: "claude-opus-x", effort: "high" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  // The install's catalog moved this harness to a fixed --effort low after the session ended.
  db.prepare("UPDATE agent_sessions SET harness = 'claude-low', closed_at = strftime('%Y-%m-%d %H:%M:%f', 'now', '-1 minute') WHERE thread_id = ?").run(t);
  writeFileSync(`${sock}.log`, "");
  const uuid = "11111111-2222-3333-4444-555555555555";
  const s = await svc.startSession({ threadId: t, harness: "claude-low", model: "claude-opus-x", effort: "high", workspace: getDb().prepare("SELECT * FROM workspaces WHERE id = 'ws-plain'").get() as never, agentSlug: "botley", resume: uuid, resumeCwd: proj, clientId: "resume-fixed" });
  assert.equal(s.effort, "low");
  assert.deepEqual(launchArgs(), ["--model", "claude-opus-x", "--effort", "low", "--resume", uuid]);
  assert.equal(storedPair(t)?.effort, "low");
});
