// Sessions on more than one herdr server (config/sessions.json `servers`), against a fake herdr per socket.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type * as HerdrModule from "../lib/sessions/herdr";
import type * as ServiceModule from "../lib/sessions/service";
import type * as WatcherModule from "../lib/sessions/watcher";
import type * as ConfigModule from "../lib/sessions/workspace-config";

const tmp = mkdtempSync(join(tmpdir(), "servers-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
const rootsA = join(tmp, "claude-default");
const rootsB = join(tmp, "claude-botley");
process.env.CLAUDE_PROJECTS_DIR = rootsA;
process.env.HERDR_BIN = fileURLToPath(new URL("./fixtures/fake-herdr.mjs", import.meta.url));
// These tests rewrite the fake herdr's state between calls and expect the next snapshot to see it.
process.env.HERDR_SNAPSHOT_CACHE_MS = "0";
process.env.HERDR_START_SETTLE_MS = "0";
process.env.FAKE_HERDR_BY_SOCKET = "1";
const sockA = join(tmp, "default.sock");
const sockB = join(tmp, "botley.sock");
process.env.HERDR_SOCKET = sockA;
process.env.CGROUP_ROOT = join(tmp, "cgroup");
register("../scripts/test-ts-loader.mjs", import.meta.url);

const projA = join(tmp, "proj-a");
const projB = join(tmp, "proj-b");
mkdirSync(projA, { recursive: true });
mkdirSync(projB, { recursive: true });
mkdirSync(join(tmp, "config"), { recursive: true });
writeFileSync(join(tmp, "config", "sessions.json"), JSON.stringify({
  harnesses: [
    { id: "claude", label: "Claude Code", kind: "claude", models: [], args: ["--model", "{model}"] },
    { id: "shell", label: "Shell", kind: null, models: [] },
  ],
  servers: { botley: { socket: sockB, claudeProjectsDir: rootsB, defaultCwd: projB } },
}));
process.chdir(tmp);

const herdr: typeof HerdrModule = await import("../lib/sessions/herdr" + ".js");
const svc: typeof ServiceModule = await import("../lib/sessions/service" + ".ts");
const watcher: typeof WatcherModule = await import("../lib/sessions/watcher" + ".ts");
const cfg: typeof ConfigModule = await import("../lib/sessions/workspace-config" + ".ts");
const { getDb, createThread } = await import("../lib/db" + ".ts");
after(() => rmSync(tmp, { recursive: true, force: true }));

const db = getDb();
db.prepare("INSERT OR IGNORE INTO users (id, email, role) VALUES (1, 'a@example.com', 'admin')").run();
const addWs = db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES (?, ?, 'linked', ?, ?, 'ready', ?, 1)");
const harnesses = [{ id: "claude" }, { id: "shell" }];
addWs.run("ws-a", "Acme Claude", projA, "acme", JSON.stringify({ sessions: { harnesses } }));
addWs.run("ws-b", "Botley Claude", projB, "botley", JSON.stringify({ sessions: { harnesses, server: "botley" } }));
const ws = (id: string) => db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as NonNullable<Parameters<typeof svc.adoptPane>[0]["workspace"]>;

type Pane = { pane_id: string; workspace_id: string; tab_id: string; agent: string | null; agent_status: string; cwd: string; terminal_id: string; revision: number };
const pane = (id: string, terminal: string, cwd: string, over: Partial<Pane> = {}): Pane => ({
  pane_id: id, workspace_id: "w1", tab_id: id.replace(":p", ":t"), agent: "claude", agent_status: "idle", cwd, terminal_id: terminal, revision: 1, ...over,
});
function serverState(sock: string, panes: Pane[]) {
  const tabs = panes.map((p) => ({ tab_id: p.tab_id, label: "Claude Code", workspace_id: p.workspace_id }));
  writeFileSync(`${sock}.json`, JSON.stringify({ seq: 100, workspaces: [{ workspace_id: "w1", label: "main", number: 1 }], tabs, panes }));
  writeFileSync(`${sock}.log`, "");
}
const state = (sock: string) => JSON.parse(readFileSync(`${sock}.json`, "utf8"));
const calls = (sock: string) => readFileSync(`${sock}.log`, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
const did = (sock: string, ...head: string[]) => calls(sock).some((c) => head.every((h, i) => c[i] === h));

let n = 0;
function sessionRow(server: string | null, paneId: string, terminal: string, extra: Record<string, unknown> = {}): string {
  const t = createThread({ userId: 1, title: "Session", agentId: server ? "botley" : "acme", workspaceId: server ? "ws-b" : "ws-a" });
  const row = { thread_id: t.id, pane_id: paneId, terminal_id: terminal, harness: "claude", cwd: server ? projB : projA, workspace_id: server ? "ws-b" : "ws-a", agent_id: server ? "botley" : "acme", client_id: `c${++n}`, herdr_server: server, ...extra };
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO agent_sessions (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...Object.values(row));
  return t.id;
}

beforeEach(() => {
  db.prepare("DELETE FROM agent_sessions").run();
  serverState(sockA, []);
  serverState(sockB, []);
});

test("servers: the default one comes from the env, configured ones are added, unknown keys are refused", () => {
  assert.deepEqual(herdr.herdrServerKeys(), ["default", "botley"]);
  assert.equal(herdr.herdrServer(null).socket, sockA);
  assert.equal(herdr.herdrServer("default").roots.claude, rootsA);
  const b = herdr.herdrServer("botley");
  assert.equal(b.socket, sockB);
  assert.deepEqual(b.roots, { claude: rootsB, codex: null, pi: null, agy: null }, "roots a server doesn't set are off, not borrowed from the default");
  assert.equal(b.defaultCwd, projB);
  assert.notEqual(b.appPanesFile, herdr.herdrServer().appPanesFile, "app-created panes are recorded per server");
  assert.throws(() => herdr.herdrServer("nope"), (e: { code?: string }) => e.code === "unknown_server");
});

test("listPanes asks the right server and tags its panes; the same pane id on two servers stays two panes", async () => {
  serverState(sockA, [pane("w1:p1", "term_a1", projA)]);
  serverState(sockB, [pane("w1:p1", "term_b1", projB)]);
  const a = (await herdr.listPanes({ enrich: false })).panes;
  const b = (await herdr.listPanes({ enrich: false, server: "botley" })).panes;
  assert.deepEqual(a.map((p) => [p.pane_id, p.terminal_id, p.server]), [["w1:p1", "term_a1", "default"]]);
  assert.deepEqual(b.map((p) => [p.pane_id, p.terminal_id, p.server]), [["w1:p1", "term_b1", "botley"]]);
});

test("workspace config: server is kept, validated against the configured servers, and \"default\" means none", () => {
  const catalog = herdr.harnessCatalog() as ConfigModule.CatalogHarness[];
  assert.equal(cfg.workspaceHerdrServer(ws("ws-b")), "botley");
  assert.equal(cfg.workspaceHerdrServer(ws("ws-a")), null);
  assert.equal(cfg.readSessionsConfig(ws("ws-b")).server, "botley", "the settings form round-trips it");
  const keys = herdr.herdrServerKeys();
  assert.equal(cfg.normalizeSessionsConfig({ harnesses, server: "botley" }, catalog, keys).server, "botley");
  assert.equal(cfg.normalizeSessionsConfig({ harnesses, server: "default" }, catalog, keys).server, undefined);
  assert.equal("server" in cfg.normalizeSessionsConfig({ harnesses }, catalog, keys), false);
  assert.throws(() => cfg.normalizeSessionsConfig({ harnesses, server: "nope" }, catalog, keys), /Unknown herdr server/);
});

test("a session started in a workspace with a server launches there and records the server", async () => {
  const t = createThread({ userId: 1, title: "New chat", agentId: "botley", workspaceId: "ws-b" });
  const s = await svc.startSession({ threadId: t.id, harness: "shell", workspace: ws("ws-b"), agentSlug: "botley" });
  assert.equal(s.herdr_server, "botley");
  assert.ok(did(sockB, "workspace", "create"), "the herdr workspace is created on the workspace's server");
  assert.deepEqual(calls(sockA), [], "the default server is never touched");
  const record = JSON.parse(readFileSync(herdr.herdrServer("botley").appPanesFile, "utf8"));
  assert.ok(record[s.pane_id], "recorded in that server's app-panes file");
  assert.equal(existsSync(herdr.herdrServer().appPanesFile), false);

  // A second session reuses that server's herdr workspace; it never looks at the default server's ids.
  const t2 = createThread({ userId: 1, title: "New chat", agentId: "botley", workspaceId: "ws-b" });
  const s2 = await svc.startSession({ threadId: t2.id, harness: "shell", workspace: ws("ws-b"), agentSlug: "botley" });
  assert.equal(s2.herdr_workspace_id, s.herdr_workspace_id);
  assert.ok(did(sockB, "tab", "create"));
  assert.deepEqual(calls(sockA), []);
});

test("pane operations go to the row's server, even when both servers have a pane with that id", async () => {
  serverState(sockA, [pane("w1:p1", "term_a1", projA)]);
  serverState(sockB, [pane("w1:p1", "term_b1", projB)]);
  const a = sessionRow(null, "w1:p1", "term_a1");
  const b = sessionRow("botley", "w1:p1", "term_b1");

  await svc.promptSession(b, "hello botley");
  assert.ok(did(sockB, "agent", "prompt", "w1:p1", "hello botley"));
  assert.ok(!did(sockA, "agent", "prompt"), "never typed into the default server's w1:p1");

  await svc.sendSessionKeys(a, ["Enter"]);
  assert.ok(did(sockA, "pane", "send-keys", "w1:p1", "enter"));
  assert.ok(!did(sockB, "pane", "send-keys"));

  await svc.closeSession(b);
  assert.equal(state(sockB).panes.length, 0, "botley's pane closed");
  assert.equal(state(sockA).panes.length, 1, "the default server's w1:p1 is untouched");
  assert.ok(svc.getSession(b)?.closed_at);
  assert.equal(svc.getSession(a)?.closed_at, null);
});

test("a row whose terminal no longer matches on its own server is gone, even if the other server has a match", async () => {
  serverState(sockA, [pane("w1:p1", "term_b1", projA)]);
  serverState(sockB, [pane("w1:p1", "term_other", projB)]);
  const b = sessionRow("botley", "w1:p1", "term_b1");
  await assert.rejects(() => svc.promptSession(b, "hi"), (e: { code?: string }) => e.code === "pane_gone");
  assert.ok(!did(sockA, "agent", "prompt"));
});

test("the watcher polls every server and matches panes by (server, pane id)", async () => {
  // The default server also has the terminal botley's third session ran in: it must not keep that session alive.
  serverState(sockA, [pane("w1:p1", "term_a1", projA, { agent_status: "working" }), pane("w1:p5", "term_c", projA)]);
  serverState(sockB, [pane("w1:p1", "term_b1", projB, { agent_status: "done" })]);
  const a = sessionRow(null, "w1:p1", "term_a1");
  const b = sessionRow("botley", "w1:p1", "term_b1");
  const c = sessionRow("botley", "w1:p5", "term_c");
  await watcher.pollSessionsOnce();
  await watcher.pollSessionsOnce();
  assert.ok(did(sockA, "api", "snapshot") && did(sockB, "api", "snapshot"));
  assert.equal(svc.getSession(a)?.closed_at, null);
  assert.equal(svc.getSession(a)?.last_status, "working");
  assert.equal(svc.getSession(b)?.closed_at, null, "same pane id as a, different server: its own pane");
  assert.equal(svc.getSession(b)?.last_status, "done");
  assert.ok(svc.getSession(c)?.closed_at, "gone from its own server, so ended after two misses");
});

test("a server that is down only pauses its own sessions", async () => {
  serverState(sockA, [pane("w1:p1", "term_a1", projA, { agent_status: "working" })]);
  rmSync(`${sockB}.json`); // the fake crashes: as if botley's herdr were stopped
  const a = sessionRow(null, "w1:p1", "term_a1");
  const b = sessionRow("botley", "w1:p1", "term_b1");
  await watcher.pollSessionsOnce();
  await watcher.pollSessionsOnce();
  assert.equal(svc.getSession(a)?.last_status, "working");
  assert.equal(svc.getSession(b)?.closed_at, null, "not ended while its server can't be asked");
});

test("saved transcripts are read only inside the row's server roots", async () => {
  const uuid = "0f0e0d0c-0b0a-4908-8706-050403020100";
  const dir = join(rootsB, "-proj-b");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${uuid}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "Fix the widget" } })}\n`);
  const closed = "2026-01-01 00:00:00.000";
  const b = sessionRow("botley", "", "term_b1", { closed_at: closed, transcript_source: "claude", transcript_path: file });
  const t = await svc.sessionTranscript(b);
  assert.ok((t.items as Array<{ text?: string }>).some((it) => it.text === "Fix the widget"));
  assert.equal(svc.resumeTarget(b).resume, uuid);

  // The same file on a default-server row is outside that server's roots.
  const a = sessionRow(null, "", "term_a1", { closed_at: closed, transcript_source: "claude", transcript_path: file });
  await assert.rejects(() => svc.sessionTranscript(a), (e: { code?: string }) => e.code === "invalid_session_file");
  assert.throws(() => svc.resumeTarget(a), (e: { code?: string }) => e.code === "not_resumable");

  // A resume must run on the server that saved the session.
  await assert.rejects(
    () => svc.startSession({ threadId: b, harness: "claude", workspace: ws("ws-a"), agentSlug: "acme", resume: uuid }),
    (e: { code?: string }) => e.code === "resume_server_changed",
  );
});

test("a live pane that briefly loses its agent session still reads the bound transcript", async () => {
  const uuid = "1f0e0d0c-0b0a-4908-8706-050403020101";
  const dir = join(rootsA, "-proj-a");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${uuid}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "Still here" } })}\n`);
  serverState(sockA, [pane("w1:p9", "term_a9", projA, { agent: null, agent_status: "unknown" })]);
  const bound = sessionRow(null, "w1:p9", "term_a9", { transcript_source: "claude", transcript_path: file, native_session_id: uuid });
  const t = await svc.sessionTranscript(bound);
  assert.ok((t.items as Array<{ text?: string }>).some((it) => it.text === "Still here"));

  // Nothing bound yet: still "no transcript", so the view keeps its starting placeholder.
  const fresh = sessionRow(null, "w1:p9", "term_a9");
  await assert.rejects(() => svc.sessionTranscript(fresh), (e: { code?: string }) => e.code === "no_transcript");
});

test("adopt: a pane on another server binds to a workspace on that server", async () => {
  serverState(sockA, [pane("w1:p2", "term_a2", projB)]);
  serverState(sockB, [pane("w1:p2", "term_b2", projB)]);
  const s = await svc.adoptPane({ userId: 1, paneId: "w1:p2", server: "botley", move: false });
  assert.equal(s.herdr_server, "botley");
  assert.equal(s.workspace_id, "ws-b");
  assert.equal(s.terminal_id, "term_b2");
  // Same pane id on the default server: not picked up by botley's workspace (no default-server workspace has that folder).
  await assert.rejects(() => svc.adoptPane({ userId: 1, paneId: "w1:p2", move: false }), (e: { code?: string }) => e.code === "no_workspace");
  // Naming a workspace on another server than the pane's is refused.
  await assert.rejects(() => svc.adoptPane({ userId: 1, terminalId: "term_a2", server: "default", workspace: ws("ws-b"), move: false }), (e: { code?: string }) => e.code === "server_mismatch");
  // With just the workspace, the pane is looked up on the workspace's server.
  db.prepare("DELETE FROM agent_sessions").run();
  const viaWs = await svc.adoptPane({ userId: 1, terminalId: "term_b2", workspace: ws("ws-b"), move: false });
  assert.equal(viaWs.herdr_server, "botley");
});

test("an unreachable server's sessions are never ended blind: idle-close skips them, a manual close fails", async () => {
  rmSync(`${sockB}.json`); // botley's socket (or the proxy in front of it) is down
  const old = "2026-01-01 00:00:00.000";
  const b = sessionRow("botley", "w1:p1", "term_b1", { created_at: old });
  const lines: string[] = [];
  const r = await svc.closeIdleSessions(3, (l) => lines.push(l));
  assert.deepEqual(r, { closed: [], busy: [], failed: [b], orphans: [] });
  assert.ok(lines.some((l) => l.includes("couldn't reach herdr server botley")));
  assert.equal(svc.getSession(b)?.closed_at, null, "still open: its pane may be running");
  await assert.rejects(() => svc.closeSession(b), (e: { code?: string }) => e.code === "close_failed");
  assert.equal(svc.getSession(b)?.closed_at, null);
});

test("a server removed from config: read-only lookups say not resumable, the watcher leaves its sessions and logs, a manual close ends them", async () => {
  const uuid = "1a1b1c1d-2a2b-4c3c-8d4d-5e5f6a6b7c7d";
  const dir = join(rootsB, "-proj-b");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${uuid}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "hi" } })}\n`);
  const ended = sessionRow("gone", "", "term_g0", { closed_at: "2026-01-01 00:00:00.000", transcript_source: "claude", transcript_path: file });
  assert.equal((await svc.sessionSummary(ended)).resumable, false);
  assert.throws(() => svc.resumeTarget(ended), (e: { code?: string }) => e.code === "not_resumable");

  const open = sessionRow("gone", "w1:p1", "term_g1");
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { warned.push(args.join(" ")); };
  try {
    await watcher.pollSessionsOnce();
    await watcher.pollSessionsOnce();
  } finally { console.warn = warn; }
  assert.equal(svc.getSession(open)?.closed_at, null);
  assert.equal(warned.filter((w) => w.includes("gone (1)")).length, 2, "one line per poll, not per session");
  await svc.closeSession(open);
  assert.ok(svc.getSession(open)?.closed_at, "nothing can reach it, so ending it by hand is allowed");
});

test("transcript paths are confined by real path: a symlink in another user's root can't reach the service user's logs", async () => {
  const uuid = "9a9b9c9d-8a8b-4c7c-8d6d-5e5f4a4b3c3d";
  // The service user's own transcript, outside botley's root.
  mkdirSync(join(rootsA, "-proj-a"), { recursive: true });
  const secret = join(rootsA, "-proj-a", `${uuid}.jsonl`);
  writeFileSync(secret, `${JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "service user's secret" } })}\n`);
  // botley plants a link to it inside its own root.
  const dir = join(rootsB, "-proj-b");
  mkdirSync(dir, { recursive: true });
  const link = join(dir, `${uuid}.jsonl`);
  symlinkSync(secret, link);

  const ended = sessionRow("botley", "", "term_b1", { closed_at: "2026-01-01 00:00:00.000", transcript_source: "claude", transcript_path: link });
  await assert.rejects(() => svc.sessionTranscript(ended), (e: { code?: string }) => e.code === "invalid_session_file");
  assert.throws(() => svc.resumeTarget(ended), (e: { code?: string }) => e.code === "not_resumable");

  // A live pane naming that session by id or by path doesn't resolve to it either.
  serverState(sockB, [
    { ...pane("w1:p1", "term_b1", projB), agent_session: { agent: "claude", kind: "id", value: uuid } } as Pane,
    { ...pane("w1:p2", "term_b2", projB), agent_session: { agent: "claude", kind: "path", value: link } } as Pane,
  ]);
  assert.equal(await herdr.paneSessionFile("w1:p1", "botley"), null);
  assert.equal(await herdr.paneSessionFile("w1:p2", "botley"), null);
  // A real file in botley's root still resolves.
  const real = join(dir, "0a0b0c0d-1a1b-4c2c-8d3d-4e4f5a5b6c6d.jsonl");
  writeFileSync(real, "");
  serverState(sockB, [{ ...pane("w1:p3", "term_b3", projB), agent_session: { agent: "claude", kind: "path", value: real } } as Pane]);
  assert.deepEqual(await herdr.paneSessionFile("w1:p3", "botley"), { source: "claude", path: real });
});

// Long messages (over 100 KB) go to agents as a file plus a pointer; the pointer must never reach a shell.
const LONG = "Long dictation line, word after word.\n".repeat(3000);
const attachmentsOf = (threadId: string) => (db.prepare("SELECT COUNT(*) AS n FROM attachments WHERE thread_id = ?").get(threadId) as { n: number }).n;

test("a retried long message with the same client id writes no second file", async () => {
  serverState(sockA, [pane("w1:p1", "term_a1", projA)]);
  const t = sessionRow(null, "w1:p1", "term_a1");
  await svc.promptSession(t, LONG, "retry-1");
  assert.equal(attachmentsOf(t), 1);
  assert.ok(did(sockA, "agent", "prompt", "w1:p1"));
  assert.deepEqual(await svc.promptSession(t, LONG, "retry-1"), { ok: true, duplicate: true });
  assert.equal(attachmentsOf(t), 1, "the duplicate wrote nothing");
});

test("a shell session refuses a message over 100,000 bytes instead of typing a file pointer", async () => {
  serverState(sockA, [pane("w1:p2", "term_a2", projA, { agent: null })]);
  const t = sessionRow(null, "w1:p2", "term_a2", { harness: "shell" });
  await assert.rejects(() => svc.promptSession(t, LONG), (e: { status?: number; message?: string }) =>
    e.status === 413 && /^Message is [\d,]+ bytes; a shell session takes up to 100,000 at once/.test(e.message ?? ""));
  assert.equal(attachmentsOf(t), 0);
  assert.deepEqual(calls(sockA).filter((c) => c[0] === "pane" && c[1] === "run"), [], "nothing typed into the shell");
  await svc.promptSession(t, "echo short");
  assert.ok(did(sockA, "pane", "run", "w1:p2", "echo short"), "a short one still runs");
});

test("an agent session whose agent exited gets an error, not the pointer typed into its shell", async () => {
  serverState(sockA, [pane("w1:p3", "term_a3", projA, { agent: null })]);
  const t = sessionRow(null, "w1:p3", "term_a3");
  await assert.rejects(() => svc.promptSession(t, LONG), (e: { status?: number; code?: string }) => e.status === 409 && e.code === "no_agent_for_file");
  assert.deepEqual(calls(sockA).filter((c) => c[0] === "pane" && c[1] === "run"), []);
});

// Idle-close policy: activity comes from the log's entries, not its mtime.
const HOUR = 3_600_000;
let logN = 0;
function logFile(ageMs: number): string {
  const dir = join(rootsA, "-proj-a");
  mkdirSync(dir, { recursive: true });
  const id = `0000000${++logN}-aaaa-4bbb-8ccc-dddddddddddd`.slice(-36);
  const file = join(dir, `${id}.jsonl`);
  const ts = new Date(Date.now() - ageMs).toISOString();
  writeFileSync(file, `${JSON.stringify({ type: "user", uuid: `u${logN}`, timestamp: ts, message: { role: "user", content: "hi" } })}\n${JSON.stringify({ type: "assistant", uuid: `a${logN}`, timestamp: ts, message: { role: "assistant", content: [{ type: "text", text: "done" }] } })}\n`);
  // A running Claude Code touches its open log every hour without writing to it.
  const now = new Date();
  utimesSync(file, now, now);
  return file;
}
function withProcInfo(sock: string, extra: Record<string, unknown>) {
  writeFileSync(`${sock}.json`, JSON.stringify({ ...state(sock), ...extra }));
}
// A pane alone in its tab is closed with its tab.
const closedPane = (sock: string, paneId: string) => did(sock, "tab", "close", paneId.replace(":p", ":t"));
const oldRow = (paneId: string, terminal: string, file: string) =>
  sessionRow(null, paneId, terminal, { created_at: "2026-01-01 00:00:00.000", transcript_source: "claude", transcript_path: file });

test("idle-close: a log touched without new entries is still idle; a recent one is kept", async () => {
  serverState(sockA, [pane("w1:p1", "term_i1", projA), pane("w1:p2", "term_i2", projA)]);
  const stale = oldRow("w1:p1", "term_i1", logFile(30 * HOUR));
  const fresh = oldRow("w1:p2", "term_i2", logFile(1 * HOUR));
  const r = await svc.closeIdleSessions({ idleHours: 24 });
  assert.deepEqual(r.closed, [stale]);
  assert.ok(svc.getSession(stale)?.closed_at);
  assert.equal(svc.getSession(fresh)?.closed_at, null);
  assert.ok(closedPane(sockA, "w1:p1"));
  assert.ok(!closedPane(sockA, "w1:p2"));
});

test("idle-close: per-server hours override the default", async () => {
  serverState(sockA, [pane("w1:p1", "term_s1", projA)]);
  const t = oldRow("w1:p1", "term_s1", logFile(8 * HOUR));
  assert.deepEqual((await svc.closeIdleSessions({ idleHours: 24 })).closed, []);
  assert.deepEqual((await svc.closeIdleSessions({ idleHours: 24, servers: { default: { idleHours: 6 } } })).closed, [t]);
});

test("idle-close: over the per-person cap, the least recently used idle sessions go", async () => {
  serverState(sockA, [pane("w1:p1", "term_c1", projA), pane("w1:p2", "term_c2", projA), pane("w1:p3", "term_c3", projA), pane("w1:p4", "term_c4", projA)]);
  const oldest = oldRow("w1:p1", "term_c1", logFile(5 * HOUR));
  const older = oldRow("w1:p2", "term_c2", logFile(4 * HOUR));
  const recent = oldRow("w1:p3", "term_c3", logFile(3 * HOUR));
  const active = oldRow("w1:p4", "term_c4", logFile(10 * 60_000));
  const r = await svc.closeIdleSessions({ idleHours: 24, maxOpenPerUser: 1 });
  // Newest-first: active is kept as the one allowed; recent/older/oldest are past the cap and idle over an hour.
  assert.deepEqual(r.closed, [oldest, older, recent], "least recently used first");
  assert.equal(svc.getSession(active)?.closed_at, null);
});

test("idle-close: the cap never ends a session used within minIdleMinutes", async () => {
  serverState(sockA, [pane("w1:p1", "term_m1", projA), pane("w1:p2", "term_m2", projA)]);
  oldRow("w1:p1", "term_m1", logFile(20 * 60_000));
  oldRow("w1:p2", "term_m2", logFile(10 * 60_000));
  assert.deepEqual((await svc.closeIdleSessions({ idleHours: 24, maxOpenPerUser: 1 })).closed, []);
});

test("idle-close: near the memory limit, sessions idle over minIdleMinutes end early", async (t) => {
  serverState(sockA, [pane("w1:p1", "term_p1", projA), pane("w1:p2", "term_p2", projA)]);
  let rel: string | undefined;
  try { rel = readFileSync("/proc/self/cgroup", "utf8").split("\n").find((l) => l.startsWith("0::"))?.slice(3); } catch { /* no /proc */ }
  if (!rel) { t.skip("needs cgroup v2"); return; }
  const cg = join(process.env.CGROUP_ROOT!, rel);
  mkdirSync(cg, { recursive: true });
  writeFileSync(join(cg, "memory.high"), "1000\n");
  writeFileSync(join(cg, "memory.current"), "950\n");
  const info = { foreground_process_group_id: process.pid, foreground_processes: [{ pid: process.pid, argv: ["claude"] }], shell_pid: process.pid };
  withProcInfo(sockA, { process_info: { "w1:p1": info, "w1:p2": info } });
  const twoHours = oldRow("w1:p1", "term_p1", logFile(2 * HOUR));
  const tenMin = oldRow("w1:p2", "term_p2", logFile(10 * 60_000));
  const lines: string[] = [];
  const calm = await svc.closeIdleSessions({ idleHours: 24, pressureRatio: 0.99 });
  assert.deepEqual(calm.closed, [], "under the ratio nothing changes");
  const r = await svc.closeIdleSessions({ idleHours: 24, pressureRatio: 0.9 }, (l) => lines.push(l));
  assert.ok(lines.some((l) => l.includes("95% of its memory limit")));
  // Its own shells are looked up through /proc for the test process; anything but "closed" or "busy" is a bug.
  assert.deepEqual([...r.closed, ...r.busy], [twoHours]);
  assert.equal(svc.getSession(tenMin)?.closed_at, null);
  rmSync(process.env.CGROUP_ROOT!, { recursive: true, force: true });
});

test("idle-close: an orphan pane (herdr brought back a session the app had ended) is closed only when asked", async () => {
  const file = logFile(30 * HOUR);
  const orphan = { ...pane("w1:p5", "term_o5", projA), agent_session: { agent: "claude", kind: "path", value: file } };
  const own = { ...pane("w1:p6", "term_o6", projA), agent_session: { agent: "claude", kind: "path", value: logFile(30 * HOUR) } };
  serverState(sockA, [orphan, own] as never);
  sessionRow(null, "w1:p5", "term_o5", { closed_at: "2026-01-02 00:00:00.000", transcript_source: "claude", transcript_path: file });
  assert.deepEqual((await svc.closeIdleSessions({ idleHours: 24 })).orphans, [], "off by default");
  const r = await svc.closeIdleSessions({ idleHours: 24, closeOrphans: true });
  assert.deepEqual(r.orphans, ["w1:p5"]);
  assert.ok(closedPane(sockA, "w1:p5"));
  assert.ok(!closedPane(sockA, "w1:p6"), "a pane no chat ever ran is someone's own terminal");
});
