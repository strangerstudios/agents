// A herdr server on another machine (config/sessions.json `url` + `key`), reached through
// bin/herdr-host-agent.mjs run in-process here against a fake herdr.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { createServer as createTcpServer, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type * as HerdrModule from "../lib/sessions/herdr";
import type * as ServiceModule from "../lib/sessions/service";
import type * as WatcherModule from "../lib/sessions/watcher";
import type * as SavedModule from "../lib/sessions/saved";

const tmp = mkdtempSync(join(tmpdir(), "remote-herdr-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.CLAUDE_PROJECTS_DIR = join(tmp, "claude-local");
const fakeHerdr = fileURLToPath(new URL("./fixtures/fake-herdr.mjs", import.meta.url));
process.env.HERDR_BIN = fakeHerdr;
// These tests rewrite the fake herdr's state between calls and expect the next snapshot to see it.
process.env.HERDR_SNAPSHOT_CACHE_MS = "0";
process.env.HERDR_START_SETTLE_MS = "0";
process.env.FAKE_HERDR_BY_SOCKET = "1";
const sockLocal = join(tmp, "local.sock");
const sockRemote = join(tmp, "remote.sock");
process.env.HERDR_SOCKET = sockLocal;
register("../scripts/test-ts-loader.mjs", import.meta.url);

// The "remote" machine: its session logs and a folder that doesn't exist on this one.
const remoteRoot = join(tmp, "remote-claude");
mkdirSync(remoteRoot, { recursive: true });
writeFileSync(join(tmp, "secret.txt"), "not for you");
symlinkSync(join(tmp, "secret.txt"), join(remoteRoot, "escape.jsonl"));
const remoteProj = "/srv/acme-remote/proj";
const KEY = "k".repeat(40);

const agentMod = await import("../bin/herdr-host-agent.mjs");
const agent: Server = agentMod.createHostAgent({ host: "127.0.0.1", port: 0, key: KEY, herdrBin: fakeHerdr, socket: sockRemote, roots: [remoteRoot] });
await new Promise<void>((r) => agent.listen(0, "127.0.0.1", () => r()));
const base = `http://127.0.0.1:${(agent.address() as AddressInfo).port}`;
// A port nothing listens on: the host that is down.
const dead = createServer();
await new Promise<void>((r) => dead.listen(0, "127.0.0.1", () => r()));
const deadPort = (dead.address() as AddressInfo).port;
await new Promise<void>((r) => dead.close(() => r()));

mkdirSync(join(tmp, "config"), { recursive: true });
writeFileSync(join(tmp, "config", "sessions.json"), JSON.stringify({
  harnesses: [
    { id: "claude", label: "Claude Code", kind: "claude", models: [], args: ["--model", "{model}"] },
    { id: "shell", label: "Shell", kind: null, models: [] },
  ],
  servers: {
    gpu: { url: base, key: KEY, claudeProjectsDir: remoteRoot, defaultCwd: remoteProj },
    down: { url: `http://127.0.0.1:${deadPort}`, key: KEY },
    both: { url: base, key: KEY, socket: "/tmp/x.sock" },
    shortkey: { url: base, key: "short" },
    badurl: { url: "file:///etc/passwd", key: KEY },
    query: { url: `${base}/?x=1`, key: KEY },
  },
}));
process.chdir(tmp);

const herdr: typeof HerdrModule = await import("../lib/sessions/herdr" + ".js");
const svc: typeof ServiceModule = await import("../lib/sessions/service" + ".ts");
const watcher: typeof WatcherModule = await import("../lib/sessions/watcher" + ".ts");
const saved: typeof SavedModule = await import("../lib/sessions/saved" + ".ts");
const { workspaceLocalDiskBlock } = await import("../lib/workspace-locality" + ".ts");
const { createLinkedWorkspace, listWorkspaceFiles, probeWorkspaceWritable, buildWorkspacePromptBlock } = await import("../lib/workspaces" + ".ts");
const { createFileTools } = await import("../lib/tools/files" + ".ts");
const { createShellTools } = await import("../lib/tools/shell" + ".ts");
const { listWorkspaceChanges } = await import("../lib/workspace-changes" + ".ts");
const { validateWorkspaceSessions } = await import("../lib/sessions/workspace-settings" + ".ts");
const { remoteHost } = await import("../lib/sessions/remote-host" + ".js");
const { getDb, createThread } = await import("../lib/db" + ".ts");
after(async () => {
  await new Promise<void>((r) => agent.close(() => r()));
  rmSync(tmp, { recursive: true, force: true });
});

const db = getDb();
db.prepare("INSERT OR IGNORE INTO users (id, email, role) VALUES (1, 'a@example.com', 'admin')").run();
const harnesses = [{ id: "claude" }, { id: "shell" }];
const ws = createLinkedWorkspace({ name: "Acme Remote", rootPath: remoteProj, agentId: "acme", createdBy: 1, remoteServer: "gpu", meta: { sessions: { harnesses, server: "gpu" } } });
const wsDown = createLinkedWorkspace({ name: "Acme Down", rootPath: "/srv/acme-down", agentId: "acme", createdBy: 1, remoteServer: "down", meta: { sessions: { harnesses, server: "down" } } });

// Folders that also exist on this machine, with something a wrong-machine read would find.
const localTwin = join(tmp, "local-twin");
mkdirSync(localTwin, { recursive: true });
writeFileSync(join(localTwin, "secret.txt"), "local only");
writeFileSync(join(localTwin, "WORKSPACE.md"), "LOCAL WORKSPACE NOTES");
const wsTwin = createLinkedWorkspace({ name: "Acme Twin", rootPath: localTwin, agentId: "acme", createdBy: 1, remoteServer: "gpu", meta: { sessions: { harnesses, server: "gpu" } } });
const wsGhost = createLinkedWorkspace({ name: "Acme Ghost", rootPath: localTwin, agentId: "acme", createdBy: 1, meta: { sessions: { harnesses, server: "ghost" } } });
const wsRejected = createLinkedWorkspace({ name: "Acme Rejected", rootPath: localTwin, agentId: "acme", createdBy: 1, meta: { sessions: { harnesses, server: "shortkey" } } });
const wsLocal = createLinkedWorkspace({ name: "Acme Local", rootPath: localTwin, agentId: "acme", createdBy: 1 });

const SESSION = "11111111-2222-4333-8444-555555555555";
const slugDir = join(remoteRoot, remoteProj.replace(/[^a-zA-Z0-9]/g, "-"));
mkdirSync(slugDir, { recursive: true });
const logPath = join(slugDir, `${SESSION}.jsonl`);
writeFileSync(logPath, [
  { type: "user", uuid: "u1", timestamp: "2026-11-01T00:00:00Z", cwd: remoteProj, message: { role: "user", content: "summarize the remote logs" } },
  { type: "assistant", uuid: "a1", timestamp: "2026-11-01T00:00:05Z", cwd: remoteProj, message: { role: "assistant", content: [{ type: "text", text: "All quiet on the remote box." }] } },
].map((o) => JSON.stringify(o)).join("\n") + "\n");

type Pane = Record<string, unknown>;
const pane = (id: string, terminal: string, over: Pane = {}): Pane => ({
  pane_id: id, workspace_id: "w1", tab_id: id.replace(":p", ":t"), agent: "claude", agent_status: "idle", cwd: remoteProj, terminal_id: terminal, revision: 1, ...over,
});
function serverState(sock: string, panes: Pane[]) {
  const tabs = panes.map((p) => ({ tab_id: p.tab_id, label: "Claude Code", workspace_id: p.workspace_id }));
  writeFileSync(`${sock}.json`, JSON.stringify({ seq: 100, workspaces: [{ workspace_id: "w1", label: "main", number: 1 }], tabs, panes }));
  writeFileSync(`${sock}.log`, "");
}
const calls = (sock: string) => readFileSync(`${sock}.log`, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);

const post = (path: string, body: unknown, key: string | null = KEY) => fetch(`${base}${path}`, {
  method: "POST",
  headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
  body: JSON.stringify(body),
});

beforeEach(() => {
  db.prepare("DELETE FROM agent_sessions").run();
  serverState(sockLocal, []);
  serverState(sockRemote, []);
});

test("host agent: every call needs the key", async () => {
  assert.equal((await post("/v1/health", {}, null)).status, 401);
  assert.equal((await post("/v1/health", {}, "x".repeat(40))).status, 401);
  assert.equal((await post("/v1/nope", {}, null)).status, 401, "unknown routes don't answer before auth");
  const h = await post("/v1/health", {});
  assert.equal(h.status, 200);
  assert.equal((await h.json()).herdr.ok, true);
});

test("host agent: only allowlisted herdr subcommands run", async () => {
  for (const args of [["config", "set", "x"], ["pane", "exec", "w1:p1"], ["api"], ["agent", "start", "x", "--kind", "bash"], ["pane", 3]]) {
    const r = await post("/v1/herdr", { args });
    assert.ok([400, 403].includes(r.status), `${JSON.stringify(args)} refused`);
  }
  assert.deepEqual(calls(sockRemote), [], "nothing refused reached herdr");
  const ok = await (await post("/v1/herdr", { args: ["api", "snapshot"] })).json();
  assert.equal(ok.exitCode, 0);
  assert.ok(JSON.parse(ok.stdout).result.snapshot);
});

test("host agent: file reads stay inside the log roots, by real path", async () => {
  assert.equal((await post("/v1/fs/stat", { path: join(tmp, "secret.txt") })).status, 403);
  assert.equal((await post("/v1/fs/read", { path: join(remoteRoot, "escape.jsonl"), offset: 0, length: 10 })).status, 403, "a link out of the root is refused");
  assert.equal((await post("/v1/fs/read", { path: `${remoteRoot}/../secret.txt`, offset: 0, length: 10 })).status, 403);
  assert.equal((await post("/v1/fs/stat", { path: "relative/path" })).status, 400);
  assert.equal((await post("/v1/fs/stat", { path: join(remoteRoot, "missing.jsonl") })).status, 404);
  assert.equal((await post("/v1/fs/read", { path: logPath, offset: 0, length: 5 * 1024 * 1024 })).status, 400, "reads are capped");
  const r = await post("/v1/fs/read", { path: logPath, offset: 2, length: 6 });
  assert.equal(r.status, 200);
  assert.equal(Buffer.from(await r.arrayBuffer()).toString(), readFileSync(logPath).subarray(2, 8).toString());
});

test("config: a url + key entry is a remote server; unusable entries are dropped", () => {
  const keys = herdr.herdrServerKeys();
  assert.ok(keys.includes("gpu") && keys.includes("down"));
  for (const bad of ["both", "shortkey", "badurl", "query"]) assert.ok(!keys.includes(bad), `${bad} ignored`);
  const gpu = herdr.herdrServer("gpu");
  assert.equal(gpu.socket, null);
  assert.equal(herdr.isRemoteServer("gpu"), true);
  assert.equal(herdr.isRemoteServer(null), false);
  assert.deepEqual(gpu.roots, { claude: remoteRoot, codex: null, pi: null, agy: null });
  assert.equal(JSON.stringify(gpu).includes(KEY), false, "the key never serializes with the server");
  assert.deepEqual(herdr.remoteServerKeys().sort(), ["down", "gpu"]);
});

test("pane listing, screen reads, and prompts go through the host agent", async () => {
  serverState(sockRemote, [pane("w1:p1", "term_r1", { agent_session: { agent: "claude", kind: "id", value: SESSION } })]);
  const { panes } = await herdr.listPanes({ server: "gpu" });
  assert.deepEqual(panes.map((p) => [p.pane_id, p.server]), [["w1:p1", "gpu"]]);
  assert.equal(panes[0].last_assistant_text, "All quiet on the remote box.", "the transcript tail is read over the network");
  await herdr.promptPane("w1:p1", "hello there", null, "gpu");
  assert.ok(calls(sockRemote).some((c) => c[0] === "agent" && c[1] === "prompt" && c[3] === "hello there"));
  assert.deepEqual(calls(sockLocal), [], "the local herdr is never touched");
});

test("transcripts and saved sessions are read from the remote log roots", async () => {
  serverState(sockRemote, [pane("w1:p1", "term_r1", { agent_session: { agent: "claude", kind: "id", value: SESSION } })]);
  const t = await herdr.paneTranscript("w1:p1", {}, "gpu");
  assert.deepEqual((t.items as Array<{ text: string }>).map((i) => i.text), ["summarize the remote logs", "All quiet on the remote box."]);
  assert.deepEqual(await herdr.paneSessionFile("w1:p1", "gpu"), { source: "claude", path: logPath });
  const listed = await saved.listSessionFiles("claude", remoteProj, { server: "gpu" });
  assert.deepEqual(listed.map((f) => [f.id, f.prompt]), [[SESSION, "summarize the remote logs"]]);
  assert.equal(await herdr.firstUserPrompt({ source: "claude", path: logPath }, "gpu"), "summarize the remote logs");
  assert.equal((await herdr.sessionFileStat(logPath, "gpu"))?.size, readFileSync(logPath).length);
  assert.equal(herdr.insideRoots({ source: "claude", path: join(tmp, "secret.txt") }, "gpu"), null);
  await assert.rejects(herdr.readSessionFile({ source: "claude", path: join(remoteRoot, "escape.jsonl") }, {}, "gpu"), "the agent refuses a link out of its roots");
});

test("a session starts in the workspace's folder on the remote machine (not checked locally)", async () => {
  serverState(sockRemote, []);
  const t = createThread({ userId: 1, title: "New chat", agentId: "acme", workspaceId: ws.id });
  const s = await svc.startSession({ threadId: t.id, harness: "shell", workspace: ws, agentSlug: "acme" });
  assert.equal(s.herdr_server, "gpu");
  assert.equal(s.cwd, remoteProj);
  const create = calls(sockRemote).find((c) => c[0] === "workspace" && c[1] === "create");
  assert.ok(create && create[create.indexOf("--cwd") + 1] === remoteProj);
  assert.deepEqual(calls(sockLocal), []);
});

test("a resume on a remote server adopts the pane already running that session there instead of launching", async () => {
  // Started on the remote box as `claude --resume <id>`: found by its argv through the host agent.
  const st = { seq: 100, workspaces: [{ workspace_id: "w1", label: "main", number: 1 }], tabs: [{ tab_id: "w1:t8", label: "Claude Code", workspace_id: "w1" }],
    panes: [pane("w1:p8", "term_r1")], process_info: { "w1:p8": { foreground_process_group_id: 7, foreground_processes: [{ pid: 7, argv: ["claude", "--resume", SESSION] }] } } };
  writeFileSync(`${sockRemote}.json`, JSON.stringify(st));
  writeFileSync(`${sockRemote}.log`, "");
  assert.equal((await herdr.findSessionPane(SESSION, "gpu"))?.terminal_id, "term_r1");
  assert.equal(await herdr.findSessionPane(SESSION, null), null, "not on the local server");
  writeFileSync(`${sockLocal}.log`, "");
  const t = createThread({ userId: 1, title: "New chat", agentId: "acme", workspaceId: ws.id });
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, workspace_id, agent_id, herdr_server, native_session_id, transcript_source, transcript_path, closed_at) VALUES (?, '', 'claude', ?, ?, 'acme', 'gpu', ?, 'claude', ?, '2026-11-01 10:00:00.000')")
    .run(t.id, remoteProj, ws.id, SESSION, logPath);
  const target = svc.resumeTarget(t.id);
  const s = await svc.startSession({ threadId: t.id, harness: "claude", workspace: ws, agentSlug: "acme", resume: target.resume, resumeCwd: target.session.cwd, clientId: "r1", adoptLivePane: true });
  assert.equal(s.adopted, true);
  assert.equal(s.herdr_server, "gpu");
  assert.equal(s.terminal_id, "term_r1");
  assert.equal(s.closed_at, null);
  assert.ok(!calls(sockRemote).some((c) => c[0] === "agent" && c[1] === "start"), "no second claude on the remote box");
  assert.ok(calls(sockRemote).some((c) => c[0] === "pane" && c[1] === "move"), "moved into the workspace's herdr workspace there");
  assert.deepEqual(calls(sockLocal), [], "nothing on the local server");
});

test("remote pi pane started with a `~/` session path: the resume check fails closed", async () => {
  const st = { seq: 100, workspaces: [{ workspace_id: "w1", label: "main", number: 1 }], tabs: [],
    panes: [pane("w1:p9", "term_r9", { agent: "pi" })], process_info: { "w1:p9": { foreground_process_group_id: 7, foreground_processes: [{ pid: 7, argv: ["pi", "--session", "~/x.jsonl"] }] } } };
  writeFileSync(`${sockRemote}.json`, JSON.stringify(st));
  await assert.rejects(() => herdr.findSessionPane("/srv/acme-remote/s.jsonl", "gpu", { kind: "pi" }), (e: { code?: string }) => e.code === "pane_uninspectable");
});

test("an unreachable host fails fast and cleanly, and doesn't stop other servers' sessions", async () => {
  const t0 = Date.now();
  await assert.rejects(herdr.listPanes({ server: "down" }), (e: { code?: string; status?: number }) => e.code === "host_unreachable" && e.status === 502);
  await assert.rejects(herdr.listPanes({ server: "down" }), (e: { code?: string }) => e.code === "host_unreachable");
  assert.ok(Date.now() - t0 < 3000, "no long hang");
  assert.equal((await herdr.herdrHealth("down") as { ok: boolean }).ok, false);

  serverState(sockRemote, [pane("w1:p1", "term_r1", { agent_status: "working" })]);
  const live = createThread({ userId: 1, title: "Live", agentId: "acme", workspaceId: ws.id });
  const gone = createThread({ userId: 1, title: "Down", agentId: "acme", workspaceId: wsDown.id });
  const add = db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, terminal_id, harness, cwd, workspace_id, agent_id, client_id, herdr_server) VALUES (?, ?, ?, 'claude', ?, ?, 'acme', ?, ?)");
  add.run(live.id, "w1:p1", "term_r1", remoteProj, ws.id, "c-live", "gpu");
  add.run(gone.id, "w1:p1", "term_d1", "/srv/acme-down", wsDown.id, "c-down", "down");
  await watcher.pollSessionsOnce();
  await watcher.pollSessionsOnce();
  assert.equal(watcher.sessionLive(live.id)?.status, "working");
  assert.equal(svc.getSession(gone.id)?.closed_at, null, "a session on a host that is down is left open, not ended");
});

test("background-shell checks report unknown on a remote server", async () => {
  await assert.rejects(herdr.paneBackgroundShells("w1:p1", "gpu"), (e: { code?: string }) => e.code === "unsupported_remote");
});

type Exec = { execute: (i: unknown, o?: unknown) => Promise<Record<string, unknown>> };
const run = (tools: Record<string, unknown>, name: string, input: unknown) => (tools[name] as Exec).execute(input, { toolCallId: "t1", messages: [] });

test("local disk is refused for a remote workspace (even if its path exists here) and for an unknown or rejected server", async () => {
  assert.equal(workspaceLocalDiskBlock(wsTwin)?.code, "remote_server");
  assert.equal(workspaceLocalDiskBlock(wsGhost)?.code, "unknown_server");
  assert.equal(workspaceLocalDiskBlock(wsRejected)?.code, "unknown_server", "a server config ignored as invalid never falls back to local");
  assert.equal(workspaceLocalDiskBlock(wsLocal), null);
  for (const w of [wsTwin, wsGhost, wsRejected]) {
    const files = createFileTools({ workspace: w, threadId: null });
    const read = await run(files, "readFile", { path: "secret.txt", maxLines: 10 });
    assert.ok(!("content" in read) && /herdr server/.test(String(read.error)), `${w.name}: readFile refused`);
    assert.ok(/herdr server/.test(String((await run(files, "readFile", { path: join(localTwin, "secret.txt"), maxLines: 10 })).error)), "absolute paths too");
    assert.ok(/herdr server/.test(String((await run(files, "listDirectory", { path: "." })).error)));
    const wrote = await run(files, "writeFile", { path: "new.txt", content: "x" });
    assert.ok(wrote.error, `${w.name}: writeFile refused`);
    const shell = createShellTools({ workspace: w });
    assert.match(String((await run(shell, "runCommand", { command: "cat secret.txt" })).output), /^Not run: /);
    await assert.rejects(listWorkspaceChanges(w, "t-none", { artifactsOnly: false }));
    assert.throws(() => listWorkspaceFiles(w, ""));
    assert.equal(probeWorkspaceWritable(w), false);
    assert.ok(!buildWorkspacePromptBlock(w).includes("LOCAL WORKSPACE NOTES"), "the local twin's WORKSPACE.md isn't read into the prompt");
  }
  assert.equal(readFileSync(join(localTwin, "secret.txt"), "utf8"), "local only");
  assert.throws(() => readFileSync(join(localTwin, "new.txt")), "nothing was written to the local twin");
  // The control: a plain local workspace on the same folder still works.
  assert.equal((await run(createFileTools({ workspace: wsLocal, threadId: null }), "readFile", { path: "secret.txt", maxLines: 10 })).content, "local only");
});

test("a workspace created with its folder remote can't move its sessions to a local server", async () => {
  assert.throws(() => validateWorkspaceSessions({ harnesses }, { agentId: "acme", remote: "gpu" }), /remote herdr server/);
  assert.equal(validateWorkspaceSessions({ harnesses, server: "gpu" }, { agentId: "acme", remote: "gpu" }).server, "gpu");
  assert.throws(() => validateWorkspaceSessions({ harnesses }, { agentId: null }), /Bind this workspace to an agent/, "create checks the agent like update does");
  // Config edited by hand: the stored marker still keeps sessions off this machine's same-named folder.
  const t = createThread({ userId: 1, title: "New chat", agentId: "acme", workspaceId: wsTwin.id });
  const moved = { ...wsTwin, meta: JSON.stringify({ remote: "gpu", sessions: { harnesses } }) };
  await assert.rejects(svc.startSession({ threadId: t.id, harness: "shell", workspace: moved, agentSlug: "acme" }), (e: { code?: string }) => e.code === "remote_folder");
});

test("host agent: one --kind only, and the key is trimmed", async () => {
  for (const args of [["agent", "start", "x", "--kind", "claude", "--kind", "bash"], ["agent", "start", "x", "--kind=claude", "--kind", "bash"], ["agent", "start", "x", "--", "--kind", "claude"]]) {
    assert.equal((await post("/v1/herdr", { args })).status, 403, JSON.stringify(args));
  }
  const cfg = agentMod.loadConfig({ env: { HERDR_HOST_AGENT_KEY: `  ${KEY}\n` } as unknown as NodeJS.ProcessEnv });
  assert.equal(cfg.key, KEY);
  assert.throws(() => agentMod.hostAgentHandler({ ...cfg, key: " short " }));
});

test("host agent: the concurrency limit holds when a slot is handed over", async () => {
  const limit = agentMod.limiter(2);
  let running = 0;
  let peak = 0;
  const job = () => limit(async () => { running++; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 5)); running--; });
  await Promise.all(Array.from({ length: 12 }, job));
  // Callers arriving right as a slot frees don't sneak past the queue.
  const late = Array.from({ length: 6 }, job);
  await Promise.all([...late, ...Array.from({ length: 6 }, () => Promise.resolve().then(job))]);
  assert.equal(peak, 2);
});

test("remote client: a missing endpoint is an error, not a missing file; bad urls are refused", async () => {
  const wrong = remoteHost({ url: `${base}/nope`, token: KEY, name: "wrong" });
  await assert.rejects(wrong.fs.stat(logPath), (e: { code?: string }) => e.code === "no_route");
  const right = remoteHost({ url: base, token: KEY, name: "right" });
  await assert.rejects(right.fs.stat(join(remoteRoot, "missing.jsonl")), (e: { code?: string }) => e.code === "ENOENT");
});

// A host that accepts connections and never answers (a box that hangs, or a link that drops packets once open).
async function hangingHost(): Promise<{ url: string; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const srv = createTcpServer((sock) => { sockets.add(sock); sock.on("error", () => {}); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  return {
    url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`,
    close: () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); srv.close(() => r()); }),
  };
}

test("remote client: a host that never answers is marked down after a failed ping, then fails at once", async () => {
  const hang = await hangingHost();
  try {
    const host = remoteHost({ url: hang.url, token: KEY, name: "hang", timeouts: { fs: 300, ping: 300 } });
    const t0 = Date.now();
    await assert.rejects(host.fs.stat("/x"), (e: { code?: string }) => e.code === "host_unreachable");
    assert.ok(Date.now() - t0 < 2000);
    const t1 = Date.now();
    await assert.rejects(host.exec(["api", "snapshot"], { timeout: 5000 }), (e: { code?: string }) => e.code === "host_unreachable");
    assert.ok(Date.now() - t1 < 100, "skipped while down, no second wait");
  } finally { await hang.close(); }
});

test("remote client: a slow call on a live host times out alone; a bad body is a host error", async () => {
  // Answers /v1/ping, hangs on everything else, and sends non-JSON for /v1/fs/realpath.
  const srv = createServer((req, res) => {
    if (req.url === "/v1/ping") { res.writeHead(200, { "content-type": "application/json" }); res.end('{"ok":true}'); return; }
    if (req.url === "/v1/fs/realpath") { res.writeHead(200, { "content-type": "application/json" }); res.end("not json"); return; }
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  try {
    const host = remoteHost({ url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, token: KEY, name: "slow", timeouts: { fs: 300, ping: 1000 } });
    await assert.rejects(host.fs.stat("/x"), (e: { code?: string }) => e.code === "host_timeout");
    const t0 = Date.now();
    await assert.rejects(host.fs.stat("/x"), (e: { code?: string }) => e.code === "host_timeout");
    assert.ok(Date.now() - t0 >= 250, "not marked down: the next call is tried");
    await assert.rejects(host.fs.realpath("/x"), (e: { code?: string }) => e.code === "host_error");
  } finally {
    srv.closeAllConnections();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("host agent: non-object bodies are 400, and a FIFO in a log root is refused without blocking", async () => {
  for (const body of ["null", "[]", "3", '"x"']) {
    const r = await fetch(`${base}/v1/herdr`, { method: "POST", headers: { authorization: `Bearer ${KEY}` }, body });
    assert.equal(r.status, 400, body);
    assert.equal((await r.json()).error.code, "invalid_json");
  }
  const fifo = join(remoteRoot, "pipe.jsonl");
  execFileSync("mkfifo", [fifo]);
  const r = await post("/v1/fs/read", { path: fifo, offset: 0, length: 10 });
  assert.equal(r.status, 400);
});
