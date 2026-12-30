// Saved harness sessions for the browser resume picker, against a fake herdr (test/fixtures/fake-herdr.mjs).
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type * as SavedModule from "../lib/sessions/saved";
import type * as ServiceModule from "../lib/sessions/service";

const tmp = mkdtempSync(join(tmpdir(), "saved-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.CLAUDE_PROJECTS_DIR = join(tmp, "claude-projects");
process.env.CODEX_SESSIONS_DIR = join(tmp, "codex-sessions");
process.env.PI_SESSIONS_DIR = join(tmp, "pi-sessions");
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
  { id: "pi", label: "pi", kind: "pi", models: [] },
  { id: "shell", label: "Shell", kind: null, models: [] },
], servers: { busy: { socket: join(tmp, "busy.sock"), codexSessionsDir: join(tmp, "codex-busy") } } }));
process.chdir(tmp);

const saved: typeof SavedModule = await import("../lib/sessions/saved" + ".ts");
const svc: typeof ServiceModule = await import("../lib/sessions/service" + ".ts");
const { getDb, createThread, getThread } = await import("../lib/db" + ".ts");
after(() => rmSync(tmp, { recursive: true, force: true }));

const proj = join(tmp, "proj");
const other = join(tmp, "other");
mkdirSync(proj, { recursive: true });
mkdirSync(other, { recursive: true });
const db = getDb();
db.prepare("INSERT OR IGNORE INTO users (id, email, role) VALUES (1, 'a@example.com', 'admin'), (2, 'b@example.com', 'admin')").run();
db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES ('ws-a', 'Botley Dev', 'linked', ?, 'botley', 'ready', ?, 1)")
  .run(proj, JSON.stringify({ sessions: { harnesses: [{ id: "claude" }, { id: "codex" }, { id: "pi" }, { id: "chat" }] } }));
const ws = db.prepare("SELECT * FROM workspaces WHERE id = 'ws-a'").get() as Parameters<typeof saved.listSavedSessions>[0]["workspace"];

const U = (n: number) => `0000000${n}-aaaa-4bbb-8ccc-dddddddddddd`;
const ts = "2026-11-01T00:00:00Z";
let clock = Date.parse("2026-11-01T00:00:00Z") / 1000;
function write(path: string, rows: unknown[]) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  clock += 60;
  utimesSync(path, clock, clock);
  return path;
}
const claudeUser = (cwd: string, content: string) => ({ type: "user", uuid: Math.random().toString(36), timestamp: ts, cwd, message: { role: "user", content } });
const claudeDir = (cwd: string) => join(tmp, "claude-projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));

const c1 = write(join(claudeDir(proj), `${U(1)}.jsonl`), [claudeUser(proj, "fix the pricing table")]);
const c2 = write(join(claudeDir(proj), `${U(2)}.jsonl`), [claudeUser(proj, "<command-name>/clear</command-name>"), claudeUser(proj, "add tests for checkout")]);
write(join(claudeDir(proj), `${U(3)}.jsonl`), [{ type: "permission-mode", permissionMode: "default" }]); // never asked anything
write(join(claudeDir(proj), "agent-notes.jsonl"), [claudeUser(proj, "not a session file name")]);
write(join(claudeDir(other), `${U(4)}.jsonl`), [claudeUser(other, "another folder")]);
const codexMeta = (cwd: string, id: string) => ({ timestamp: ts, type: "session_meta", payload: { id, cwd } });
const codexUser = (text: string) => ({ timestamp: ts, type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "u1", content: [{ type: "text", text }] } } });
const x1 = write(join(tmp, "codex-sessions", "2026", "11", "01", `rollout-2026-11-01T00-00-00-${U(5)}.jsonl`), [codexMeta(proj, U(5)), codexUser("rename the widget")]);
write(join(tmp, "codex-sessions", "2026", "11", "02", `rollout-2026-11-02T00-00-00-${U(6)}.jsonl`), [codexMeta(other, U(6)), codexUser("elsewhere")]);
const piDir = join(tmp, "pi-sessions", `--${proj.replace(/^\//, "").replace(/[/\\:]/g, "-")}--`);
const p1 = write(join(piDir, `2026-11-01T00-00-00-000Z_${U(7)}.jsonl`), [
  { type: "session", version: 3, id: U(7), timestamp: ts, cwd: proj },
  { type: "message", id: "m1", timestamp: ts, message: { role: "user", content: [{ type: "text", text: "summarize the logs" }] } },
]);

function herdrPanes(panes: Array<Record<string, unknown>>) {
  writeFileSync(process.env.FAKE_HERDR_STATE!, JSON.stringify({ seq: 100, workspaces: [{ workspace_id: "w1", label: "phone", number: 1 }], tabs: [], panes }));
  writeFileSync(process.env.FAKE_HERDR_LOG!, "");
}
beforeEach(() => {
  herdrPanes([]);
  db.prepare("DELETE FROM agent_sessions").run();
});

test("Claude listing: the workspace folder's sessions, newest first, skipping empty logs and odd file names", async () => {
  const files = await saved.listSessionFiles("claude", proj);
  assert.deepEqual(files.map((f) => f.id), [U(2), U(1)]);
  assert.equal(files[0].prompt, "add tests for checkout", "slash commands aren't the first prompt");
  assert.equal(files[0].path, c2);
  assert.deepEqual((await saved.listSessionFiles("claude", proj, { limit: 1 })).map((f) => f.id), [U(2)]);
  assert.deepEqual(await saved.listSessionFiles("claude", proj, { server: "busy" }), [], "a server without a Claude root lists none");
});

test("Codex and pi listings match the session's recorded folder", async () => {
  const codex = await saved.listSessionFiles("codex", proj);
  assert.deepEqual(codex.map((f) => [f.id, f.prompt]), [[U(5), "rename the widget"]]);
  const pi = await saved.listSessionFiles("pi", proj);
  assert.deepEqual(pi.map((f) => [f.id, f.prompt]), [[p1, "summarize the logs"]], "pi resumes by file path");
});

test("finding one saved session: only inside the root and only from the workspace folder", async () => {
  assert.equal((await saved.findSessionFile("claude", proj, U(1)))?.path, c1);
  assert.equal(await saved.findSessionFile("claude", proj, U(4)), null, "ran in another folder");
  assert.equal(await saved.findSessionFile("claude", proj, "../../etc/passwd"), null);
  const codexRoot = join(tmp, "codex-sessions");
  assert.equal((await saved.findSessionFile("codex", proj, U(5), { path: x1 }))?.path, x1, "Codex takes the listed path back");
  assert.equal(await saved.findSessionFile("codex", proj, U(5), {}), null, "and doesn't search all history without it");
  assert.equal(await saved.findSessionFile("codex", proj, U(6), { path: x1 }), null, "the path must end in the id");
  const stray = write(join(tmp, "elsewhere", `rollout-x-${U(5)}.jsonl`), [codexMeta(proj, U(5)), codexUser("outside")]);
  assert.equal(await saved.findSessionFile("codex", proj, U(5), { path: stray }), null, "only inside the root");
  assert.equal(await saved.findSessionFile("codex", proj, U(5), { path: join(codexRoot, "..", "elsewhere", `rollout-x-${U(5)}.jsonl`) }), null);
  assert.equal(await saved.findSessionFile("pi", proj, join(tmp, "pi-sessions", "..", "outside.jsonl")), null);
  assert.equal(await saved.findSessionFile("pi", proj, c1), null, "a file outside pi's root");
});

test("scope: the workspace's own folder, resumable harnesses one per kind", () => {
  const catalog = [
    { id: "claude", label: "Claude Code", kind: "claude", models: [] },
    { id: "codex", label: "Codex", kind: "codex", models: [] },
    { id: "pi", label: "pi", kind: "pi", models: [] },
  ];
  assert.deepEqual(saved.savedSessionScope(ws, null, null, catalog).harnesses.map((h) => h.id), ["claude", "codex", "pi"]);
  assert.equal(saved.savedSessionScope(ws, "claude", proj, catalog).cwd, proj);
  assert.throws(() => saved.savedSessionScope(ws, null, other, catalog), /folder can be resumed|Only sessions/);
  assert.throws(() => saved.savedSessionScope(ws, null, "/etc", catalog), (e: { code?: string }) => e.code === "cwd_outside_workspace");
  assert.throws(() => saved.savedSessionScope(ws, "shell", null, catalog), (e: { code?: string }) => e.code === "harness_not_allowed");
  assert.throws(() => saved.savedSessionScope({ ...ws!, kind: "virtual" } as unknown as typeof ws, null, null, catalog), (e: { code?: string }) => e.code === "no_workspace");
});

test("listing joins chats: live in the caller's chat, ended in the caller's chat, live elsewhere, running in a terminal", async () => {
  const mine = createThread({ userId: 1, workspaceId: "ws-a" });
  const ended = createThread({ userId: 1, workspaceId: "ws-a" });
  const theirs = createThread({ userId: 2, workspaceId: "ws-a" });
  const row = db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, native_session_id, transcript_source, transcript_path, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  row.run(mine.id, "w1:p1", "claude", proj, U(2), "claude", c2, null);
  row.run(ended.id, "", "claude", proj, null, "claude", c1, "2026-11-01 10:00:00.000");
  row.run(theirs.id, "w1:p2", "codex", proj, U(5), null, null, null);
  herdrPanes([{ pane_id: "w1:p9", workspace_id: "w1", tab_id: "w1:t9", agent: "pi", agent_status: "idle", cwd: proj, terminal_id: "term_9", revision: 1, agent_session: { agent: "pi", kind: "path", value: p1 } }]);
  const { cwd, sessions } = await saved.listSavedSessions({ userId: 1, workspace: ws });
  assert.equal(cwd, proj);
  const by = new Map(sessions.map((s) => [s.id, s]));
  assert.deepEqual([...by.keys()].sort(), [U(1), U(2), U(5), p1].sort());
  assert.deepEqual(sessions.map((s) => s.last_activity_at), [...sessions.map((s) => s.last_activity_at)].sort().reverse(), "newest first across harnesses");
  assert.deepEqual(pick(by.get(U(2))), { thread_id: mine.id, live: true, live_in: "chat" });
  assert.deepEqual(pick(by.get(U(1))), { thread_id: ended.id, live: false, live_in: null });
  assert.deepEqual(pick(by.get(U(5))), { thread_id: null, live: true, live_in: "chat" }, "another user's chat is never handed out");
  assert.deepEqual(pick(by.get(p1)), { thread_id: null, live: true, live_in: "terminal" });
  assert.equal(by.get(U(2))?.title, "add tests for checkout");
  assert.deepEqual((await saved.listSavedSessions({ userId: 1, workspace: ws, harness: "codex" })).sessions.map((s) => s.harness), ["codex"]);
});
test("a terminal pane running `codex resume <id>` counts as live before Codex reports its thread", async () => {
  herdrPanes([{ pane_id: "w1:p5", workspace_id: "w1", tab_id: "w1:t5", agent: "codex", agent_status: "idle", cwd: proj, terminal_id: "term_5", revision: 1 }]);
  const state = JSON.parse(readFileSync(process.env.FAKE_HERDR_STATE!, "utf8"));
  state.process_info = { "w1:p5": { foreground_process_group_id: 42, foreground_processes: [{ pid: 42, argv: ["codex", "resume", U(5), "-m", "acme-x"] }] } };
  writeFileSync(process.env.FAKE_HERDR_STATE!, JSON.stringify(state));
  const { sessions } = await saved.listSavedSessions({ userId: 1, workspace: ws, harness: "codex" });
  assert.deepEqual(pick(sessions.find((s) => s.id === U(5))), { thread_id: null, live: true, live_in: "terminal" });
  const codexDefaultWs = { ...ws!, meta: JSON.stringify({ sessions: { harnesses: [{ id: "codex" }], default: "codex" } }) };
  await assert.rejects(() => saved.openSavedSession({ userId: 1, isAdmin: false, workspace: ws, harness: "codex", id: U(5), path: x1 }), (e: { code?: string }) => e.code === "harness_not_allowed");
  await assert.rejects(() => saved.openSavedSession({ userId: 1, isAdmin: false, workspace: codexDefaultWs, harness: "codex", id: U(5), path: x1 }), (e: { code?: string }) => e.code === "session_live");
  const r = await saved.openSavedSession({ userId: 1, isAdmin: true, workspace: ws, harness: "codex", id: U(5), path: x1 });
  assert.equal(r.action, "open", "an admin adopts the terminal's pane");
  assert.equal(svc.getSession(r.threadId)?.terminal_id, "term_5");
});

test("Codex listing walks back past busy days from other folders", async () => {
  const root = join(tmp, "codex-busy");
  write(join(root, "2026", "10", "01", `rollout-2026-10-01T00-00-00-${U(8)}.jsonl`), [codexMeta(proj, U(8)), codexUser("old but ours")]);
  const filler = "x".repeat(40 * 1024);
  for (let i = 0; i < 450; i++) {
    const id = `${String(i).padStart(8, "0")}-1111-4222-8333-444444444444`;
    const day = join(root, "2026", "11", String(10 + (i % 5)));
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, `rollout-2026-11-1${i % 5}T00-00-00-${id}.jsonl`), `${JSON.stringify({ ...codexMeta(other, id), payload: { id, cwd: other, base_instructions: { text: filler } } })}\n`);
  }
  const found = await saved.listSessionFiles("codex", proj, { server: "busy" });
  assert.deepEqual(found.map((f) => f.id), [U(8)], "450 newer sessions from another folder don't hide it");
  const big = join(root, "2026", "11", "10", `rollout-2026-11-10T00-00-00-00000000-1111-4222-8333-444444444444.jsonl`);
  const { _resetCaches, sessionFileHead } = await import("../lib/sessions/transcript" + ".js");
  _resetCaches();
  const head = await sessionFileHead({ source: "codex", path: big }, { cwd: proj });
  assert.equal(head?.cwd, other, "the folder is read from a header line longer than the first chunk");
  assert.ok((head?.read ?? Infinity) <= 16 * 1024, "another folder's log is read 16KB, not 512KB");
});

test("opening into a chat that already has messages is refused", async () => {
  const t = createThread({ userId: 1, workspaceId: "ws-a" });
  db.prepare("INSERT INTO messages (id, thread_id, role, parts) VALUES ('m-1', ?, 'user', '[]')").run(t.id);
  await assert.rejects(() => saved.openSavedSession({ userId: 1, isAdmin: true, workspace: ws, harness: "claude", id: U(1), threadId: t.id }), (e: { code?: string }) => e.code === "thread_not_empty");
  assert.equal(svc.getSession(t.id), null);
});

test("from a live Claude chat: /resume goes into an idle pane, a busy one starts the session in a new chat instead", async () => {
  const from = createThread({ userId: 1, workspaceId: "ws-a" });
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, terminal_id) VALUES (?, 'w1:p6', 'claude', ?, 'term_6')").run(from.id, proj);
  const pane = (status: string) => {
    herdrPanes([{ pane_id: "w1:p6", workspace_id: "w1", tab_id: "w1:t6", agent: "claude", agent_status: status, cwd: proj, terminal_id: "term_6", revision: 1 }]);
    // A plain `claude`: running some other session, so the resume's duplicate check passes it by.
    const state = JSON.parse(readFileSync(process.env.FAKE_HERDR_STATE!, "utf8"));
    state.process_info = { "w1:p6": { foreground_process_group_id: 6, foreground_processes: [{ pid: 6, argv: ["claude"] }] } };
    writeFileSync(process.env.FAKE_HERDR_STATE!, JSON.stringify(state));
  };
  const log = () => readFileSync(process.env.FAKE_HERDR_LOG!, "utf8");
  pane("working");
  await assert.rejects(() => saved.openSavedSession({ userId: 1, isAdmin: true, workspace: ws, harness: "claude", id: U(1), fromThreadId: from.id }));
  assert.ok(!log().includes(`/resume ${U(1)}`), "nothing typed into a pane mid-turn");
  assert.ok(/"(tab|workspace)","create"/.test(log()), "it tried a new chat's launch instead");
  pane("idle");
  const threads = () => (db.prepare("SELECT COUNT(*) AS n FROM threads").get() as { n: number }).n;
  const before = threads();
  // The fake herdr can't take typed input, so the send fails; what matters is that it went to the pane, not a launch.
  await saved.openSavedSession({ userId: 1, isAdmin: true, workspace: ws, harness: "claude", id: U(1), fromThreadId: from.id }).catch(() => {});
  assert.ok(!/"(tab|workspace)","create"/.test(log()), "an idle pane is sent /resume <id>, nothing launched");
  assert.equal(threads(), before);
});

const pick = (s: SavedModule.SavedSession | undefined) => ({ thread_id: s?.thread_id ?? null, live: s?.live, live_in: s?.live_in });

test("opening: a live session navigates, an ended chat resumes in place, a terminal-held one is refused", async () => {
  const mine = createThread({ userId: 1, workspaceId: "ws-a" });
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, native_session_id, closed_at) VALUES (?, 'w1:p1', 'claude', ?, ?, NULL)").run(mine.id, proj, U(2));
  assert.deepEqual(await saved.openSavedSession({ userId: 1, isAdmin: true, workspace: ws, harness: "claude", id: U(2) }), { action: "open", threadId: mine.id });
  db.prepare("UPDATE agent_sessions SET closed_at = '2026-11-01 10:00:00.000' WHERE thread_id = ?").run(mine.id);
  const threads = () => (db.prepare("SELECT COUNT(*) AS n FROM threads").get() as { n: number }).n;
  const before = threads();
  assert.deepEqual(await saved.openSavedSession({ userId: 1, isAdmin: true, workspace: ws, harness: "claude", id: U(2) }), { action: "resume", threadId: mine.id });
  assert.equal(threads(), before, "no duplicate chat");
  herdrPanes([{ pane_id: "w1:p9", workspace_id: "w1", tab_id: "w1:t9", agent: "claude", agent_status: "idle", cwd: proj, terminal_id: "term_9", revision: 1, agent_session: { agent: "claude", kind: "id", value: U(1) } }]);
  await assert.rejects(() => saved.openSavedSession({ userId: 1, isAdmin: false, workspace: ws, harness: "claude", id: U(1) }), (e: { code?: string }) => e.code === "session_live", "a member can't take a terminal's pane");
  await assert.rejects(() => saved.openSavedSession({ userId: 1, isAdmin: true, workspace: ws, harness: "claude", id: U(4) }), (e: { code?: string }) => e.code === "not_found", "another folder's session");
});

test("opening an unknown session starts it in a new chat; a failed launch leaves no chat behind", async () => {
  const threads = () => (db.prepare("SELECT COUNT(*) AS n FROM threads").get() as { n: number }).n;
  const before = threads();
  // The fake herdr can't create tabs, so the launch fails after the chat was reserved.
  await assert.rejects(() => saved.openSavedSession({ userId: 1, isAdmin: true, workspace: ws, harness: "claude", id: U(1), clientId: "c1" }));
  assert.equal(threads(), before);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM agent_sessions").get() as { n: number }).n, 0);
  const tabCreates = (await import("node:fs")).readFileSync(process.env.FAKE_HERDR_LOG!, "utf8").split("\n").filter((l) => l.includes('"tab","create"') || l.includes('"workspace","create"'));
  assert.ok(tabCreates.length >= 1, "it did try to launch");
});

test("live guard: a resume never starts a second harness on a session another chat has open", async () => {
  const holder = createThread({ userId: 2, workspaceId: "ws-a" });
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, transcript_source, transcript_path) VALUES (?, 'w1:p3', 'claude', ?, 'claude', ?)").run(holder.id, proj, c1);
  assert.equal(svc.liveSessionHolder(U(1), c1), holder.id, "matched by its log file");
  assert.equal(svc.liveSessionHolder(U(1), c1, holder.id), null, "its own chat doesn't count");
  const fresh = createThread({ userId: 1, workspaceId: "ws-a" });
  writeFileSync(process.env.FAKE_HERDR_LOG!, "");
  await assert.rejects(
    () => svc.startSession({ threadId: fresh.id, harness: "claude", workspace: ws, agentSlug: "botley", resume: U(1), resumeCwd: proj, resumeFile: { source: "claude", path: c1 }, clientId: "g1" }),
    (e: { code?: string }) => e.code === "session_open_elsewhere",
  );
  assert.equal(svc.getSession(fresh.id), null, "nothing reserved");
  assert.equal((await import("node:fs")).readFileSync(process.env.FAKE_HERDR_LOG!, "utf8"), "", "herdr was never asked to launch");
  // An ended chat that ran it can't be resumed while another chat has it open either.
  const ended = createThread({ userId: 1, workspaceId: "ws-a" });
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, native_session_id, transcript_source, transcript_path, closed_at) VALUES (?, '', 'claude', ?, ?, 'claude', ?, '2026-11-01 10:00:00.000')").run(ended.id, proj, U(1), c1);
  const target = svc.resumeTarget(ended.id);
  await assert.rejects(
    () => svc.startSession({ threadId: ended.id, harness: "claude", workspace: ws, agentSlug: "botley", resume: target.resume, resumeCwd: target.session.cwd, clientId: "g2" }),
    (e: { code?: string }) => e.code === "session_open_elsewhere",
  );
  assert.equal(svc.getSession(ended.id)?.closed_at, "2026-11-01 10:00:00.000", "the ended chat is untouched");
  assert.ok(getThread(ended.id));
});
