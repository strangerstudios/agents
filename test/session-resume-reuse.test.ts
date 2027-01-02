// A resume never launches a second harness on a session a pane already runs: it points at the chat
// that has it, adopts an unbound pane, or launches as usual. Against a fake herdr (test/fixtures/fake-herdr.mjs).
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type * as HerdrModule from "../lib/sessions/herdr";
import type * as SavedModule from "../lib/sessions/saved";
import type * as ServiceModule from "../lib/sessions/service";

const tmp = mkdtempSync(join(tmpdir(), "resume-reuse-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.CLAUDE_PROJECTS_DIR = join(tmp, "claude-projects");
process.env.HERDR_BIN = fileURLToPath(new URL("./fixtures/fake-herdr.mjs", import.meta.url));
// These tests rewrite the fake herdr's state between calls and expect the next snapshot to see it.
process.env.HERDR_SNAPSHOT_CACHE_MS = "0";
process.env.HERDR_START_SETTLE_MS = "0";
process.env.FAKE_HERDR_STATE = join(tmp, "herdr.json");
process.env.FAKE_HERDR_LOG = join(tmp, "herdr.log");
register("../scripts/test-ts-loader.mjs", import.meta.url);
mkdirSync(join(tmp, "config"), { recursive: true });
writeFileSync(join(tmp, "config", "sessions.json"), JSON.stringify({ harnesses: [
  { id: "claude", label: "Claude Code", kind: "claude", models: [] },
  { id: "codex", label: "Codex", kind: "codex", models: [] },
] }));
process.chdir(tmp);

const herdr: typeof HerdrModule = await import("../lib/sessions/herdr" + ".js");
const svc: typeof ServiceModule = await import("../lib/sessions/service" + ".ts");
const saved: typeof SavedModule = await import("../lib/sessions/saved" + ".ts");
const { getDb, createThread } = await import("../lib/db" + ".ts");
const { sessionErrorResponse } = await import("../lib/sessions/guard" + ".ts");
after(() => rmSync(tmp, { recursive: true, force: true }));

const proj = join(tmp, "proj");
mkdirSync(proj, { recursive: true });
const db = getDb();
db.prepare("INSERT OR IGNORE INTO users (id, email, role) VALUES (1, 'a@example.com', 'admin'), (2, 'b@example.com', 'admin')").run();
db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES ('ws-a', 'Botley Dev', 'linked', ?, 'botley', 'ready', ?, 1)")
  .run(proj, JSON.stringify({ sessions: { harnesses: [{ id: "claude" }, { id: "codex" }] } }));
const ws = db.prepare("SELECT * FROM workspaces WHERE id = 'ws-a'").get() as NonNullable<Parameters<typeof svc.startSession>[0]["workspace"]>;

const SID = "12345678-aaaa-4bbb-8ccc-dddddddddddd";
const OTHER = "0badc0de-aaaa-4bbb-8ccc-dddddddddddd";
const logDir = join(tmp, "claude-projects", proj.replace(/[^a-zA-Z0-9]/g, "-"));
mkdirSync(logDir, { recursive: true });
const logPath = join(logDir, `${SID}.jsonl`);
writeFileSync(logPath, `${JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-11-01T00:00:00Z", cwd: proj, message: { role: "user", content: "fix the widget" } })}\n`);

type Pane = Record<string, unknown>;
// A Claude pane started from a terminal as `claude --resume <SID>`, before herdr has its session id.
const terminalPane = (over: Pane = {}): Pane => ({ pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", agent: "claude", agent_status: "idle", cwd: proj, terminal_id: "term_1", revision: 1, ...over });
function herdrState(panes: Pane[], argv: string[] = ["node", "/usr/local/bin/claude", "--resume", SID]) {
  writeFileSync(process.env.FAKE_HERDR_STATE!, JSON.stringify({
    seq: 100,
    workspaces: [{ workspace_id: "w1", label: "phone", number: 1 }],
    tabs: panes.map((p) => ({ tab_id: p.tab_id, label: "Claude Code", workspace_id: p.workspace_id })),
    panes,
    process_info: Object.fromEntries(panes.map((p) => [p.pane_id, { foreground_process_group_id: 42, foreground_processes: [{ pid: 42, argv }] }])),
  }));
  writeFileSync(process.env.FAKE_HERDR_LOG!, "");
}
const calls = () => readFileSync(process.env.FAKE_HERDR_LOG!, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
const launched = () => calls().some((c) => c[0] === "agent" && c[1] === "start");
const endedChat = (userId = 1) => {
  const t = createThread({ userId, workspaceId: "ws-a", agentId: "botley" });
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, workspace_id, agent_id, native_session_id, transcript_source, transcript_path, closed_at) VALUES (?, '', 'claude', ?, 'ws-a', 'botley', ?, 'claude', ?, '2026-11-01 10:00:00.000')")
    .run(t.id, proj, SID, logPath);
  return t.id;
};
const resume = (threadId: string, adoptLivePane = true) => {
  const target = svc.resumeTarget(threadId);
  return svc.startSession({ threadId, harness: "claude", workspace: ws, agentSlug: "botley", resume: target.resume, resumeCwd: target.session.cwd, clientId: `r-${threadId}`, adoptLivePane });
};

beforeEach(() => {
  herdrState([]);
  db.prepare("DELETE FROM agent_sessions").run();
});

test("argv names the session for Claude (--resume, -r, --session-id) and Codex; herdr's own id wins", async () => {
  assert.equal(herdr.argvSessionId(["claude", "--resume", SID], "claude"), SID);
  assert.equal(herdr.argvSessionId(["node", "/x/claude", `--resume=${SID}`], "claude"), SID);
  assert.equal(herdr.argvSessionId(["claude", "-r", SID], "claude"), SID);
  assert.equal(herdr.argvSessionId(["claude", "--session-id", SID], "claude"), SID);
  assert.equal(herdr.argvSessionId(["claude", "--resume", "--model"], "claude"), null);
  assert.equal(herdr.argvSessionId(["codex", "resume", SID], "codex"), SID);
  assert.equal(herdr.argvSessionId(["pi", "--session", "/x/s.jsonl"], "pi"), "/x/s.jsonl");
  herdrState([terminalPane()]);
  assert.equal((await herdr.findSessionPane(SID))?.terminal_id, "term_1", "found by argv");
  assert.ok((await herdr.runningSessionIds()).has(SID));
  // A /clear moved the pane on to another session: its argv is stale.
  herdrState([terminalPane({ agent_session: { agent: "claude", kind: "id", value: OTHER } })]);
  assert.equal(await herdr.findSessionPane(SID), null);
  herdrState([terminalPane({ agent: null })], ["bash"]);
  assert.equal(await herdr.findSessionPane(SID), null, "a shell isn't a harness pane");
});

test("a pane bound to another chat: 409 session_open_elsewhere naming that chat, nothing launched", async () => {
  const holder = createThread({ userId: 1, workspaceId: "ws-a", agentId: "botley" });
  // Its row doesn't know the session id yet, so only the pane ties it to this session.
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, terminal_id, workspace_id) VALUES (?, 'w1:p1', 'claude', ?, 'term_1', 'ws-a')").run(holder.id, proj);
  herdrState([terminalPane()]);
  const ended = endedChat();
  let caught: unknown = null;
  await resume(ended).catch((e) => { caught = e; });
  assert.equal((caught as { code?: string })?.code, "session_open_elsewhere");
  const body = await sessionErrorResponse(caught).json();
  assert.deepEqual([body.code, body.thread_id], ["session_open_elsewhere", holder.id]);
  assert.ok(!launched());
  assert.equal(svc.getSession(ended)?.closed_at, "2026-11-01 10:00:00.000", "the ended chat is untouched");

  // Someone else's chat: refused without handing out its id.
  db.prepare("UPDATE threads SET user_id = 2 WHERE id = ?").run(holder.id);
  caught = null;
  await resume(ended).catch((e) => { caught = e; });
  const other = await sessionErrorResponse(caught).json();
  assert.deepEqual([other.code, other.thread_id], ["session_open_elsewhere", undefined]);
});

test("an unbound terminal pane is adopted into the resumed chat and moved to the workspace's herdr workspace", async () => {
  herdrState([terminalPane()]);
  const ended = endedChat();
  const s = await resume(ended);
  assert.equal(s.adopted, true);
  assert.ok(!launched(), "no second claude");
  assert.ok(calls().some((c) => c[0] === "pane" && c[1] === "move"), "moved into the workspace");
  const row = svc.getSession(ended)!;
  assert.equal(row.closed_at, null);
  assert.equal(row.terminal_id, "term_1");
  assert.notEqual(row.pane_id, "w1:p1", "the moved pane's new id");
  assert.equal(row.herdr_workspace_id, s.herdr_workspace_id);
  assert.ok(row.herdr_workspace_id && row.herdr_workspace_id !== "w1");
  assert.deepEqual([row.native_session_id, row.transcript_path], [SID, logPath], "the saved log stays");
  assert.equal(row.skip_permissions, null, "unknown: the terminal chose its own flags");
  // A second resume of it now finds it open in this chat: no new pane, no error.
  db.prepare("UPDATE agent_sessions SET closed_at = NULL WHERE thread_id = ?").run(ended);
  assert.equal(svc.liveSessionHolder(SID, logPath, ended), null);
});

test("model: an adopt records the one the pane runs, not the workspace default", async () => {
  herdrState([terminalPane()], ["claude", "--resume", SID, "--model", "acme-large"]);
  const ended = endedChat();
  const target = svc.resumeTarget(ended);
  // The resume route passes the chat's stored model; it's what a relaunch would use, not what the pane runs.
  const s = await svc.startSession({ threadId: ended, harness: "claude", model: "acme-small", workspace: ws, agentSlug: "botley", resume: target.resume, resumeCwd: target.session.cwd, clientId: "m1", adoptLivePane: true });
  assert.equal(s.model, "acme-large", "the model on the pane's command line");
});

test("fail closed: a harness pane whose process info can't be read blocks the launch with a retryable 409", async () => {
  // A claude pane with no herdr session id and no readable argv (the fake's process-info fails for it).
  writeFileSync(process.env.FAKE_HERDR_STATE!, JSON.stringify({ seq: 100, workspaces: [{ workspace_id: "w1", label: "phone", number: 1 }], tabs: [], panes: [terminalPane()] }));
  writeFileSync(process.env.FAKE_HERDR_LOG!, "");
  await assert.rejects(() => herdr.findSessionPane(SID), (e: { code?: string }) => e.code === "pane_uninspectable");
  const ended = endedChat();
  await assert.rejects(() => resume(ended), (e: { code?: string; status?: number }) => e.code === "session_check_failed" && e.status === 409);
  assert.ok(!launched());
  assert.equal(svc.getSession(ended)?.closed_at, "2026-11-01 10:00:00.000");
  // The read is never served from a cached failure: once it works, the pane is found and adopted.
  herdrState([terminalPane()]);
  assert.equal((await resume(ended)).adopted, true);
});

test("fail closed only for the resuming harness's panes: a wedged pane of another kind doesn't block", async () => {
  // A Codex pane whose process info can't be read, and an unparseable agent: neither can be running a Claude --resume.
  const panes = [terminalPane({ pane_id: "w1:p2", tab_id: "w1:t2", terminal_id: "term_2", agent: "codex" }), terminalPane({ pane_id: "w1:p3", tab_id: "w1:t3", terminal_id: "term_3", agent: "gemini" })];
  writeFileSync(process.env.FAKE_HERDR_STATE!, JSON.stringify({ seq: 100, workspaces: [{ workspace_id: "w1", label: "phone", number: 1 }], tabs: [], panes }));
  writeFileSync(process.env.FAKE_HERDR_LOG!, "");
  assert.equal(await herdr.findSessionPane(SID, null, { kind: "claude" }), null);
  assert.ok(!calls().some((c) => c[1] === "process-info" && c.includes("w1:p3")), "an agent argv can't name isn't inspected");
  await assert.rejects(() => herdr.findSessionPane(SID, null, { kind: "codex" }), (e: { code?: string }) => e.code === "pane_uninspectable");
  const ended = endedChat();
  await assert.rejects(() => resume(ended));
  assert.ok(launched(), "the Claude resume went ahead and launched");
});

test("any other failed check refuses the launch; an unreachable host says so", async () => {
  const st = { seq: 100, workspaces: [], tabs: [], panes: [], fail: ["api snapshot"] };
  writeFileSync(process.env.FAKE_HERDR_STATE!, JSON.stringify(st));
  writeFileSync(process.env.FAKE_HERDR_LOG!, "");
  const ended = endedChat();
  await assert.rejects(() => resume(ended), (e: { code?: string }) => e.code === "session_check_failed");
  assert.ok(!launched());
  assert.equal(svc.getSession(ended)?.closed_at, "2026-11-01 10:00:00.000");
});

test("adopt refuses a pane that moved on to another session since it was found, and a chat that isn't the caller's", async () => {
  herdrState([terminalPane({ agent_session: { agent: "claude", kind: "id", value: OTHER } })]);
  const ended = endedChat();
  await assert.rejects(
    () => svc.adoptPane({ userId: 1, terminalId: "term_1", workspace: ws, threadId: ended, harness: "claude", expectSession: SID }),
    (e: { code?: string }) => e.code === "session_check_failed",
  );
  assert.ok(!calls().some((c) => c[1] === "move"), "left where it was");
  herdrState([terminalPane()]);
  await assert.rejects(
    () => svc.adoptPane({ userId: 2, terminalId: "term_1", workspace: ws, threadId: ended, harness: "claude", expectSession: SID }),
    (e: { code?: string }) => e.code === "not_found",
  );
  assert.equal(svc.getSession(ended)?.closed_at, "2026-11-01 10:00:00.000");
});

test("listing: a failed process-info read is cached briefly; the duplicate check always reads fresh", async () => {
  writeFileSync(process.env.FAKE_HERDR_STATE!, JSON.stringify({ seq: 100, workspaces: [{ workspace_id: "w1", label: "phone", number: 1 }], tabs: [], panes: [terminalPane({ pane_id: "w1:p7", terminal_id: "term_7" })] }));
  writeFileSync(process.env.FAKE_HERDR_LOG!, "");
  const reads = () => calls().filter((c) => c[1] === "process-info").length;
  await herdr.runningSessionIds();
  await herdr.runningSessionIds();
  assert.equal(reads(), 1, "the second listing used the cached failure");
  await assert.rejects(() => herdr.findSessionPane(SID));
  await assert.rejects(() => herdr.findSessionPane(SID));
  assert.equal(reads(), 3);
});

test("pi: a `~/` session path resolves against this machine's home on the local server", async () => {
  assert.equal(herdr.argvSessionId(["pi", "--session", "~/s.jsonl"], "pi"), join(homedir(), "s.jsonl"), "resolved on the local server");
});

test("pi: a relative --session is resolved against the pane's folder", () => {
  assert.equal(herdr.argvSessionId(["pi", "--session", "logs/s.jsonl"], "pi", { cwd: "/srv/acme" }), "/srv/acme/logs/s.jsonl");
  assert.equal(herdr.argvSessionId(["pi", "--session", "logs/s.jsonl"], "pi"), null, "no folder, no guess");
});

test("a member's resume doesn't take a terminal's pane", async () => {
  herdrState([terminalPane()]);
  const ended = endedChat();
  await assert.rejects(() => resume(ended, false), (e: { code?: string }) => e.code === "session_live");
  assert.ok(!launched());
  assert.equal(svc.getSession(ended)?.closed_at, "2026-11-01 10:00:00.000");
});

test("nothing running it: the resume launches as before", async () => {
  herdrState([terminalPane({ agent_session: { agent: "claude", kind: "id", value: OTHER } })]);
  const ended = endedChat();
  // The fake herdr can't start agents: the launch fails after it was asked for.
  await assert.rejects(() => resume(ended));
  const start = calls().find((c) => c[0] === "agent" && c[1] === "start");
  assert.ok(start, "launched");
  assert.deepEqual(start!.slice(start!.indexOf("--resume"), start!.indexOf("--resume") + 2), ["--resume", SID]);
  assert.equal(svc.getSession(ended)?.closed_at, "2026-11-01 10:00:00.000", "a failed launch puts it back");
});

test("picker: a terminal-held session opens as an adopted chat (admin), refused for a member", async () => {
  herdrState([terminalPane()]);
  await assert.rejects(() => saved.openSavedSession({ userId: 1, isAdmin: false, workspace: ws, harness: "claude", id: SID }), (e: { code?: string }) => e.code === "session_live");
  const r = await saved.openSavedSession({ userId: 1, isAdmin: true, workspace: ws, harness: "claude", id: SID });
  assert.equal(r.action, "open");
  assert.ok(!launched());
  const row = svc.getSession(r.threadId)!;
  assert.deepEqual([row.terminal_id, row.transcript_path, row.workspace_id], ["term_1", logPath, "ws-a"]);
  // Picking it again goes to that chat.
  assert.deepEqual(await saved.openSavedSession({ userId: 1, isAdmin: true, workspace: ws, harness: "claude", id: SID }), { action: "open", threadId: r.threadId });
});
