// Decision cards in plain agent session chats (`orchestrator.session_decisions`), beside the
// `orchestrator` flag, in all four flag states. Session starts run against a fake herdr.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "session-decisions-"));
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
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-session-decisions-0123456789";
(process.env as Record<string, string>).NODE_ENV = "test";
const sock = join(tmp, "default.sock");
process.env.HERDR_SOCKET = sock;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const proj = join(tmp, "proj");
for (const d of [proj, join(tmp, "config"), join(tmp, "scripts")]) mkdirSync(d, { recursive: true });
writeFileSync(join(tmp, "config", "sessions.json"), JSON.stringify({
  harnesses: [
    { id: "claude", label: "Claude Code", kind: "claude", models: [], args: [], skipPermissionsArgs: ["--dangerously-skip-permissions"] },
    { id: "agy", label: "Antigravity", kind: "agy", models: [], args: [] },
    { id: "shell", label: "Shell", kind: null, models: [] },
  ],
}));
// askCheckEnv only points panes at the check when the app's copy is on disk.
writeFileSync(join(tmp, "scripts", "orchestrator-ask-check.mjs"), "");
writeFileSync(join(tmp, "scripts", "orchestrator-compact-hook.mjs"), "");
process.chdir(tmp);

const { getDb, createThread, insertApiKey } = await import("../lib/db" + ".ts");
const { hashApiKey } = await import("../lib/api-auth" + ".ts");
const enabled = await import("../lib/orchestrator/enabled" + ".ts");
const store = await import("../lib/orchestrator/store" + ".ts");
const nudges = await import("../lib/orchestrator/nudges" + ".ts");
const events = await import("../lib/orchestrator/events" + ".ts");
const { listInboxStates } = await import("../lib/inbox" + ".ts");
const { buildSessionDecisionsPrompt } = await import("../lib/orchestrator/prompt" + ".ts");
const startRoute = await import("../app/api/sessions/route" + ".ts");
const promptRoute = await import("../app/api/sessions/[threadId]/prompt/route" + ".ts");
const threadsRoute = await import("../app/api/threads/route" + ".ts");
const decisionsRoute = await import("../app/api/orchestrator/decisions/route" + ".ts");
const resolveRoute = await import("../app/api/orchestrator/decisions/[id]/resolve/route" + ".ts");
const patchRoute = await import("../app/api/orchestrator/decisions/[id]/route" + ".ts");
const workersRoute = await import("../app/api/orchestrator/workers/route" + ".ts");
const wrapUpRoute = await import("../app/api/orchestrator/workers/wrap-up/route" + ".ts");
const eventsRoute = await import("../app/api/orchestrator/events/route" + ".ts");
after(() => rmSync(tmp, { recursive: true, force: true }));

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role) VALUES (1, 'admin@example.com', 'Admin', 'admin')").run();
insertApiKey({ id: "k1", userId: 1, name: "t", keyHash: hashApiKey("fg_key1"), keyPrefix: "fg_key" });
const harnesses = [{ id: "claude" }, { id: "agy" }, { id: "shell" }];
const addWs = db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES (?, ?, 'linked', ?, 'botley', 'ready', ?, 1)");
addWs.run("ws-plain", "Plain", proj, JSON.stringify({ sessions: { harnesses, default: "claude" } }));
addWs.run("ws-orch", "Orch", proj, JSON.stringify({ sessions: { harnesses, default: "claude", orchestrator: true } }));

const BOTH_OFF = "sessions";
const ORCH_ONLY = "sessions,orchestrator";
const SESSION_ONLY = "sessions,orchestrator.session_decisions";
const BOTH_ON = "sessions,orchestrator,orchestrator.session_decisions";
const flags = (v: string) => { process.env.STRANGER_AGENTS_FEATURES = v; };

const req = (url: string, init: { method?: string; body?: unknown } = {}) => new Request(`http://x${url}`, {
  method: init.method ?? "GET",
  headers: { authorization: "Bearer fg_key1", "content-type": "application/json" },
  body: init.body === undefined ? undefined : JSON.stringify(init.body),
});
const idParams = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  db.prepare("DELETE FROM agent_sessions").run();
  writeFileSync(`${sock}.json`, JSON.stringify({ seq: 100, workspaces: [{ workspace_id: "w1", label: "main", number: 1 }], tabs: [], panes: [] }));
  writeFileSync(`${sock}.log`, "");
  events.resetOrchestratorWakeState();
});

const calls = () => readFileSync(`${sock}.log`, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
const envOf = (c: string[]) => c.flatMap((a, i) => (c[i - 1] === "--env" ? [a] : []));
const createCall = () => calls().find((c) => (c[0] === "tab" || c[0] === "workspace") && c[1] === "create")!;
const startCall = () => calls().find((c) => c[0] === "agent" && c[1] === "start") ?? [];
const promptCalls = () => calls().filter((c) => (c[0] === "agent" && c[1] === "prompt") || (c[0] === "pane" && (c[1] === "send-text" || c[1] === "run")));
const appendedPrompt = () => { const c = startCall(); const i = c.indexOf("--append-system-prompt"); return i >= 0 ? c[i + 1] : ""; };
const envNames = () => envOf(createCall()).map((e) => e.split("=")[0]);
const BRIEF_MARK = "decision cards in its Decisions panel";

let n = 0;
async function start(harness: string, workspaceId = "ws-plain", opts: { prompt?: string; threadId?: string } = {}) {
  const threadId = opts.threadId ?? createThread({ id: `t-${++n}`, userId: 1, title: "t", workspaceId }).id;
  const res = await startRoute.POST(req("/api/sessions", { method: "POST", body: { threadId, harness, workspaceId, ...(opts.prompt ? { prompt: opts.prompt } : {}) } }));
  assert.equal(res.status, 201, await res.clone().text());
  return threadId;
}
const pinned = (threadId: string) => !!(db.prepare("SELECT pinned_at FROM thread_marks WHERE user_id = 1 AND thread_id = ?").get(threadId) as { pinned_at: string | null } | undefined)?.pinned_at;
const decisionMode = (threadId: string) => (db.prepare("SELECT decision_mode FROM agent_sessions WHERE thread_id = ?").get(threadId) as { decision_mode: string | null }).decision_mode;
const fence = (title: string, extra: Record<string, unknown> = {}) => `Need a call.\n\n\`\`\`decision\n${JSON.stringify({ title, problem: "p", options: ["Now", "Later"], recommendedIndex: 0, ...extra })}\n\`\`\``;

test("both flags off: a session chat gets no briefing, no env, no decision mode, and the decision API is 404", async () => {
  flags(BOTH_OFF);
  const t = await start("claude");
  assert.ok(!appendedPrompt().includes(BRIEF_MARK));
  assert.deepEqual(envNames().filter((e) => /DECISION|ORCHESTRATOR|ASK_CHECK|WORKER/.test(e)), []);
  assert.equal(decisionMode(t), null);
  assert.equal(enabled.decisionModeOf(t), null);
  assert.equal(enabled.threadTakesDecisionFences(t), false);
  assert.equal((await decisionsRoute.GET(req(`/api/orchestrator/decisions?threadId=${t}`))).status, 404);
  assert.equal((await decisionsRoute.POST(req("/api/orchestrator/decisions", { method: "POST", body: { threadId: t, title: "x", options: ["A"] } }))).status, 404);
  db.prepare("INSERT INTO orchestrator_decisions (id, thread_id, user_id, seq, title, problem, options_json) VALUES ('dec-off', ?, 1, 1, 'x', 'x', '[]')").run(t);
  assert.equal(listInboxStates(1, [t])[0].pendingDecisions, 0);
  db.prepare("DELETE FROM orchestrator_decisions WHERE id = 'dec-off'").run();
});

test("orchestrator flag only: plain session chats behave as before; orchestrator chats still get their briefing and pin", async () => {
  flags(ORCH_ONLY);
  const plain = await start("claude");
  assert.ok(!appendedPrompt().includes(BRIEF_MARK));
  assert.ok(!envNames().includes("STRANGER_AGENTS_DECISION_CARDS"));
  assert.equal(decisionMode(plain), null);
  assert.equal(enabled.decisionModeOf(plain), null);
  // As today, the orchestrator flag serves the decision API for any owned thread.
  assert.equal((await decisionsRoute.GET(req(`/api/orchestrator/decisions?threadId=${plain}`))).status, 200);

  writeFileSync(`${sock}.log`, "");
  const orch = await start("claude", "ws-orch");
  assert.ok(appendedPrompt().includes(`orchestrator threadId: "${orch}"`));
  assert.ok(!appendedPrompt().includes(BRIEF_MARK));
  assert.ok(envNames().includes("ORCHESTRATOR_THREAD_ID"));
  assert.ok(envNames().includes("STRANGER_AGENTS_ASK_CHECK"));
  assert.ok(envNames().includes("STRANGER_AGENTS_COMPACT_HOOK"));
  assert.ok(pinned(orch));
  assert.equal(enabled.decisionModeOf(orch), "orchestrator");

  // Antigravity orchestrator panes get the same hook env (its hooks.json runs both scripts).
  writeFileSync(`${sock}.log`, "");
  await start("agy", "ws-orch", { prompt: "Plan the release" });
  for (const name of ["ORCHESTRATOR_THREAD_ID", "STRANGER_AGENTS_ASK_CHECK", "STRANGER_AGENTS_COMPACT_HOOK"]) assert.ok(envNames().includes(name), name);
});

test("a sessions:start key starts a top orchestrator with the same briefing, env, and pin as an unscoped start", async () => {
  flags(ORCH_ONLY);
  insertApiKey({ id: "ks1", userId: 1, name: "phone", keyHash: hashApiKey("fg_start1"), keyPrefix: "fg_start", scopes: ["sessions:start"] });
  const scoped = (url: string, body: unknown) => new Request(`http://x${url}`, {
    method: "POST",
    headers: { authorization: "Bearer fg_start1", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const launch = () => {
    const c = startCall();
    const i = c.indexOf("--append-system-prompt");
    return { env: envOf(createCall()), brief: i >= 0 ? c[i + 1] : "" };
  };
  const browser = await start("claude", "ws-orch", { threadId: createThread({ id: "orch-from-browser", userId: 1, title: "t", workspaceId: "ws-orch" }).id });
  const expected = launch();
  writeFileSync(`${sock}.log`, "");

  const created = await threadsRoute.POST(scoped("/api/threads", { title: "From the phone", workspaceId: "ws-orch" }));
  assert.equal(created.status, 201, await created.clone().text());
  const phone = (await created.json() as { id: string; workspace_id: string }).id;
  const started = await startRoute.POST(scoped("/api/sessions", { threadId: phone, harness: "claude", workspaceId: "ws-orch" }));
  assert.equal(started.status, 201, await started.clone().text());
  const got = launch();
  assert.ok(got.brief.includes(`orchestrator threadId: "${phone}"`));
  assert.equal(got.brief, expected.brief.replaceAll(browser, phone));
  assert.deepEqual(got.env, expected.env.map((e) => e.replaceAll(browser, phone)));
  assert.ok(got.env.includes(`ORCHESTRATOR_THREAD_ID=${phone}`));
  assert.ok(got.env.some((e) => e.startsWith("STRANGER_AGENTS_API_BASE=")));
  assert.ok(!got.env.some((e) => e.startsWith("STRANGER_AGENTS_API_KEY=")), "the app never injects the caller's key");
  assert.ok(pinned(phone));

  db.prepare("UPDATE agent_sessions SET pending_prompt = NULL WHERE thread_id = ?").run(phone);
  // The fake herdr starts panes with no agent; a real start reports the harness's agent once it runs.
  const st = JSON.parse(readFileSync(`${sock}.json`, "utf8"));
  for (const p of st.panes) { p.agent = "claude"; p.agent_status = "idle"; }
  writeFileSync(`${sock}.json`, JSON.stringify(st));
  const prompted = await promptRoute.POST(scoped(`/api/sessions/${phone}/prompt`, { text: "Plan the release" }), { params: Promise.resolve({ threadId: phone }) });
  assert.equal(prompted.status, 200, await prompted.clone().text());
});

test("session flag only: agent chats get the decisions briefing, env, and cards; no orchestrator features", async () => {
  flags(SESSION_ONLY);
  const t = await start("claude");
  const brief = appendedPrompt();
  assert.ok(brief.includes(BRIEF_MARK));
  // Decisions only: nothing about coordinating, delegating, workers, or the API.
  for (const word of ["worker", "delegate", "orchestrator", "/api/"]) assert.ok(!brief.toLowerCase().includes(word), word);
  assert.deepEqual(envNames().filter((e) => /DECISION|ORCHESTRATOR|ASK_CHECK|COMPACT_HOOK|WORKER/.test(e)).sort(), ["STRANGER_AGENTS_ASK_CHECK", "STRANGER_AGENTS_DECISION_CARDS"]);
  assert.equal(pinned(t), false);
  assert.equal(decisionMode(t), "session");
  assert.equal(enabled.decisionModeOf(t), "session");

  // Antigravity carries it on turn 1; Shell gets nothing.
  writeFileSync(`${sock}.log`, "");
  const agy = await start("agy", "ws-plain", { prompt: "Review the ban logic" });
  const pending = (db.prepare("SELECT pending_prompt FROM agent_sessions WHERE thread_id = ?").get(agy) as { pending_prompt: string | null }).pending_prompt ?? "";
  const sent = [...startCall(), ...promptCalls().flat(), pending].join("\n");
  assert.ok(sent.includes("[Decision cards]") && sent.includes("Review the ban logic"), sent.slice(0, 400));
  assert.equal(decisionMode(agy), "session");
  writeFileSync(`${sock}.log`, "");
  const shell = await start("shell");
  assert.ok(!envNames().includes("STRANGER_AGENTS_DECISION_CARDS"));
  assert.equal(decisionMode(shell), null);
  assert.equal(enabled.decisionModeOf(shell), null);

  // An orchestrator workspace is a plain one without the orchestrator flag: decisions briefing, no pin.
  writeFileSync(`${sock}.log`, "");
  const inOrchWs = await start("claude", "ws-orch");
  assert.ok(appendedPrompt().includes(BRIEF_MARK));
  assert.ok(!envNames().includes("ORCHESTRATOR_THREAD_ID"));
  assert.equal(pinned(inOrchWs), false);

  // Orchestrator-only endpoints and worker links stay off.
  assert.equal((await workersRoute.GET(req(`/api/orchestrator/workers?threadId=${t}`))).status, 404);
  assert.equal((await wrapUpRoute.POST(req("/api/orchestrator/workers/wrap-up", { method: "POST", body: { threadId: t, action: "archive" } }))).status, 404);
  assert.equal((await eventsRoute.GET(req(`/api/orchestrator/events?threadId=${t}`))).status, 404);
  const child = await threadsRoute.POST(req("/api/threads", { method: "POST", body: { title: "Would-be worker", orchestratorThreadId: t } }));
  const childId = ((await child.json()) as { id: string }).id;
  assert.equal(store.isWorkerOf(t, childId), false);

  // A plain chat with no session isn't served, even with a decision row.
  const plainChat = createThread({ id: "t-plain-chat", userId: 1, title: "chat" }).id;
  assert.equal((await decisionsRoute.GET(req(`/api/orchestrator/decisions?threadId=${plainChat}`))).status, 404);
  assert.equal((await decisionsRoute.POST(req("/api/orchestrator/decisions", { method: "POST", body: { threadId: plainChat, title: "x", options: ["A"] } }))).status, 404);
  db.prepare("INSERT INTO orchestrator_decisions (id, thread_id, user_id, seq, title, problem, options_json) VALUES ('dec-plain', ?, 1, 1, 'x', 'x', '[\"A\"]')").run(plainChat);
  assert.equal((await resolveRoute.POST(req("/api/orchestrator/decisions/dec-plain/resolve", { method: "POST", body: {} }), idParams("dec-plain"))).status, 404);
  assert.equal((await patchRoute.PATCH(req("/api/orchestrator/decisions/dec-plain", { method: "PATCH", body: { action: "dismiss" } }), idParams("dec-plain"))).status, 404);
  assert.equal(listInboxStates(1, [plainChat])[0].pendingDecisions, 0);

  // Fences ingest; a workerThreadId in a session chat's fence or POST is dropped, never linked.
  const synced = store.syncDecisionsFromText(t, fence("Cut over now or wait for the release?", { workerThreadId: childId }), "m1");
  assert.equal(synced.created, 1);
  const [card] = store.listDecisions({ threadId: t, userId: 1, status: "pending" });
  assert.equal(card.workerThreadId, null);
  assert.equal(store.isWorkerOf(t, childId), false);
  const posted = await decisionsRoute.POST(req("/api/orchestrator/decisions", { method: "POST", body: { threadId: t, workerThreadId: childId, kind: "action", title: "Log in again", steps: ["Run `claude` and /login"] } }));
  assert.equal(posted.status, 201);
  const action = ((await posted.json()) as { decision: { id: string; workerThreadId: string | null; seq: number } }).decision;
  assert.equal(action.workerThreadId, null);
  assert.equal(listInboxStates(1, [t])[0].pendingDecisions, 2);
  const listed = await decisionsRoute.GET(req(`/api/orchestrator/decisions?threadId=${t}&status=pending`));
  assert.equal(((await listed.json()) as { items: unknown[] }).items.length, 2);

  // Answering a card delivers the choice into the session; Done on an action card says so.
  const resolved = await resolveRoute.POST(req(`/api/orchestrator/decisions/${card.id}/resolve`, { method: "POST", body: { chosenIndex: 1 } }), idParams(card.id));
  assert.equal(resolved.status, 202);
  const done = await resolveRoute.POST(req(`/api/orchestrator/decisions/${action.id}/resolve`, { method: "POST", body: {} }), idParams(action.id));
  assert.equal(done.status, 202);
  await new Promise((r) => setTimeout(r, 300));
  const prompted = promptCalls().map((c) => c.join(" ")).join("\n");
  assert.ok(prompted.includes(`[Decision #${card.seq} resolved] Choice: Later.`), prompted);
  assert.ok(prompted.includes(`[Decision #${action.seq} done] Log in again: user says it's done. Verify.`), prompted);
  assert.equal(store.getDecision(card.id)!.status, "resolved");

  // "Re: Decision #N" typed into the session marks the card answered in chat.
  store.syncDecisionsFromText(t, fence("Which region?"), "m2");
  const third = store.listDecisions({ threadId: t, userId: 1, status: "pending" })[0];
  const typed = await promptRoute.POST(req(`/api/sessions/${t}/prompt`, { method: "POST", body: { text: `Re: Decision #${third.seq} (Which region?) — Now` } }), { params: Promise.resolve({ threadId: t }) });
  assert.equal(typed.status, 200);
  assert.equal(store.getDecision(third.id)!.awaitingOrchestrator, true);
  const reopened = await patchRoute.PATCH(req(`/api/orchestrator/decisions/${third.id}`, { method: "PATCH", body: { action: "reopen" } }), idParams(third.id));
  assert.equal(reopened.status, 200);
});

test("session flag only: nudges use the stricter session detector and never carry worker updates", async () => {
  flags(SESSION_ONLY);
  const t = await start("claude");
  const turn = (id: string, text: string) => ({ id, role: "user", text, ts: null });
  const reply = (id: string, text: string) => ({ id, role: "assistant", text });
  // An optional offer is not a blocking ask in a direct chat.
  assert.equal(nudges.noteOrchestratorTurn(t, turn("u1", "fix it"), [reply("a1", "Fixed and pushed. Want me to also add a test for the edge case?")], Date.now(), "session").nudge, null);
  // The ask from the motivating chat is.
  const { nudge } = nudges.noteOrchestratorTurn(t, turn("u2", "review"), [reply("a2", "Do you want me to cut the web server over now, or wait for the 2.0 release?")], Date.now(), "session");
  assert.ok(nudge);
  // A worker update row on this thread (left from an orchestrator link) isn't delivered without the orchestrator flag.
  db.prepare("INSERT INTO orchestrator_events (id, orchestrator_thread_id, user_id, event_type, summary, source_key, created_at, expires_at) VALUES ('ev1', ?, 1, 'worker_done', 'x finished', 'k-ev1', ?, ?)").run(t, Date.now(), Date.now() + 60_000);
  db.prepare("UPDATE agent_sessions SET last_status = 'idle' WHERE thread_id = ?").run(t);
  db.prepare("UPDATE agent_sessions SET pane_id = 'w1:p1' WHERE thread_id = ? AND pane_id = ''").run(t);
  const sent: string[] = [];
  const res = await events.deliverOrchestratorWake(t, { send: async (_id: string, text: string) => { sent.push(text); } });
  assert.equal(res.status, "sent");
  assert.equal(res.count, 0);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].startsWith("[Unfiled ask]") && sent[0].includes("(a fenced ```decision block)"), sent[0]);
  assert.ok(!sent[0].includes("[Worker update]"));
  const row = db.prepare("SELECT status FROM orchestrator_ask_nudges WHERE id = ?").get(nudge!.id) as { status: string };
  assert.equal(row.status, "sent");
});

test("both flags on: orchestrators keep their mode, agent chats get cards, managed workers never file for the user", async () => {
  flags(BOTH_ON);
  const orch = await start("claude", "ws-orch");
  assert.ok(appendedPrompt().includes(`orchestrator threadId: "${orch}"`));
  assert.ok(pinned(orch));
  assert.equal(enabled.decisionModeOf(orch), "orchestrator");

  writeFileSync(`${sock}.log`, "");
  const plain = await start("claude");
  assert.ok(appendedPrompt().includes(BRIEF_MARK));
  assert.equal(pinned(plain), false);
  assert.equal(enabled.decisionModeOf(plain), "session");

  // A worker started under the orchestrator gets the worker briefing, not the decisions one.
  writeFileSync(`${sock}.log`, "");
  const worker = createThread({ id: "t-both-worker", userId: 1, title: "w", workspaceId: "ws-plain" }).id;
  const res = await startRoute.POST(req("/api/sessions", { method: "POST", body: { threadId: worker, harness: "claude", model: "claude-opus-x", effort: "medium", workspaceId: "ws-plain", orchestratorThreadId: orch } }));
  assert.equal(res.status, 201);
  assert.ok(appendedPrompt().includes("managed worker"));
  assert.ok(!appendedPrompt().includes(BRIEF_MARK));
  assert.ok(!envNames().includes("STRANGER_AGENTS_DECISION_CARDS"));
  assert.equal(decisionMode(worker), null);
  assert.equal(enabled.decisionModeOf(worker), null);
  assert.equal(enabled.sessionDecisionsLaunch(worker, "claude"), false);
  // Its own fences are ignored; its API cards go to the top orchestrator as before.
  assert.equal(enabled.threadTakesDecisionFences(worker), false);
  const filed = await decisionsRoute.POST(req("/api/orchestrator/decisions", { method: "POST", body: { threadId: orch, workerThreadId: worker, title: "Pick", options: ["A", "B"] } }));
  assert.equal(filed.status, 201);
  assert.equal(((await filed.json()) as { decision: { workerThreadId: string } }).decision.workerThreadId, worker);
  // A worker that once ran with the decisions briefing stops being a decision-card chat once linked.
  db.prepare("UPDATE agent_sessions SET decision_mode = 'session' WHERE thread_id = ?").run(worker);
  assert.equal(enabled.decisionModeOf(worker), null);
});

test("only a briefed pane becomes a decision-card chat, and what it was briefed for wins", async () => {
  flags(SESSION_ONLY);
  // Antigravity started without a first prompt never got the briefing: not a decision-card chat, no hook env.
  const unbriefed = await start("agy");
  assert.equal(decisionMode(unbriefed), null);
  assert.ok(!envNames().includes("STRANGER_AGENTS_DECISION_CARDS"));
  assert.equal(listInboxStates(1, [unbriefed])[0].decisionCards, false);
  // Briefed in an orchestrator workspace while only the session flag was on: still a session chat once both are on.
  const briefed = await start("claude", "ws-orch");
  assert.equal(listInboxStates(1, [briefed])[0].decisionCards, true);
  flags(BOTH_ON);
  assert.equal(enabled.decisionModeOf(briefed), "session");
  assert.equal(listInboxStates(1, [briefed])[0].decisionCards, true);
  // Flag off again: no cards, and a nudge queued while it was on is closed instead of retried.
  flags(SESSION_ONLY);
  const turn = { id: "u-x", role: "user", text: "go", ts: null };
  assert.ok(nudges.noteOrchestratorTurn(briefed, turn, [{ id: "a-x", role: "assistant", text: "Ship it?" }], Date.now(), "session").nudge);
  db.prepare("UPDATE agent_sessions SET last_status = 'idle' WHERE thread_id = ?").run(briefed);
  flags(BOTH_OFF);
  assert.equal(listInboxStates(1, [briefed])[0].decisionCards, false);
  const res = await events.deliverOrchestratorWake(briefed, { send: async () => { throw new Error("must not send"); } });
  assert.equal(res.status, "empty");
  const left = db.prepare("SELECT status FROM orchestrator_ask_nudges WHERE thread_id = ? AND turn_key = 'u-x'").get(briefed) as { status: string };
  assert.equal(left.status, "expired");
});

test("/clear keeps cards for Claude Code only, and a decision-card chat can't take workers", async () => {
  flags(BOTH_ON);
  const { noteNativeSession, getSession } = await import("../lib/sessions/service" + ".ts");
  // herdr is down here, so the new session's log can't be checked: take it as a rollover at once.
  (await import("../lib/sessions/rollover-guard" + ".ts")).rolloverGuardOptions.waitMs = 0;
  const claude = await start("claude");
  const agy = await start("agy", "ws-plain", { prompt: "hi" });
  for (const t of [claude, agy]) {
    assert.equal(decisionMode(t), "session");
    db.prepare("UPDATE agent_sessions SET native_session_id = 'old-id', transcript_path = '/x/old-id.jsonl' WHERE thread_id = ?").run(t);
    await noteNativeSession(getSession(t)!, "new-id");
  }
  const next = (t: string) => (db.prepare("SELECT continued_in FROM agent_sessions WHERE thread_id = ?").get(t) as { continued_in: string }).continued_in;
  assert.equal(decisionMode(next(claude)), "session");
  assert.equal(decisionMode(next(agy)), null);
  assert.equal(enabled.decisionModeOf(next(agy)), null);

  // Workers can't be linked under a decision-card chat, by any route.
  const refused = await threadsRoute.POST(req("/api/threads", { method: "POST", body: { title: "w", orchestratorThreadId: next(claude) } }));
  assert.equal(refused.status, 409);
  assert.equal(((await refused.json()) as { reason: string }).reason, "not_orchestrator");
  const w = createThread({ id: "t-would-be", userId: 1, title: "w" }).id;
  assert.equal(store.linkWorker(next(claude), w, 1), false);
  assert.equal((await workersRoute.POST(req("/api/orchestrator/workers", { method: "POST", body: { threadId: next(claude), workerThreadId: w } }))).status >= 400, true);
});

test("the decisions briefing is plain, fence-only, and says when not to file", () => {
  const brief = buildSessionDecisionsPrompt();
  assert.ok(brief.includes("```decision"));
  assert.ok(brief.includes('"kind": "action"'));
  assert.ok(brief.includes("rhetorical"));
  assert.ok(brief.includes("look up"));
  assert.ok(brief.includes("[Unfiled ask]"));
  assert.ok(brief.includes("only a fenced ```decision-none block") && brief.includes("no prose"));
  assert.ok(!brief.includes("reply in one line that it was rhetorical"));
  assert.ok(!/threadId|STRANGER_AGENTS_API_KEY|\/api\//.test(brief));
});
