// Per-workspace session access (`sessions.users`), the workspace Terminal on another herdr
// server, and Files through the run-as helper, against a fake herdr per socket and a fake sudo.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type * as ConfigModule from "../lib/sessions/workspace-config";

const repo = fileURLToPath(new URL("..", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "session-access-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.CLAUDE_PROJECTS_DIR = join(tmp, "claude-default");
process.env.HERDR_BIN = fileURLToPath(new URL("./fixtures/fake-herdr.mjs", import.meta.url));
// These tests rewrite the fake herdr's state between calls and expect the next snapshot to see it.
process.env.HERDR_SNAPSHOT_CACHE_MS = "0";
process.env.HERDR_START_SETTLE_MS = "0";
process.env.FAKE_HERDR_BY_SOCKET = "1";
process.env.STRANGER_AGENTS_FEATURES = "sessions";
process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY = "1";
process.env.STRANGER_AGENTS_SUDO = fileURLToPath(new URL("./fixtures/fake-sudo.mjs", import.meta.url));
process.env.FAKE_SUDO_LOG = join(tmp, "sudo.log");
(process.env as Record<string, string>).NODE_ENV = "test";
// The helper's root allowlist (root-owned /etc/stranger-agents/workspace-roots in production).
mkdirSync(join(tmp, "etc"), { mode: 0o755 });
const rootsFile = join(tmp, "etc", "workspace-roots");
process.env.WORKSPACE_FILES_HELPER_ROOTS = rootsFile;
const sockA = join(tmp, "default.sock");
const sockB = join(tmp, "botley.sock");
const sockC = join(tmp, "plain.sock");
process.env.HERDR_SOCKET = sockA;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const projA = join(tmp, "proj-a");
const projB = join(tmp, "proj-b");
const outside = join(tmp, "outside");
for (const d of [projA, projB, outside, join(tmp, "config")]) mkdirSync(d, { recursive: true });
writeFileSync(join(outside, "secret.txt"), "top secret");
writeFileSync(join(projB, "notes.md"), "hello from botley");
writeFileSync(rootsFile, `# allowed roots\n${projB}\n`, { mode: 0o644 });
mkdirSync(join(projB, ".ssh"));
writeFileSync(join(projB, ".ssh", "authorized_keys"), "ssh-ed25519 KEY");
writeFileSync(join(projB, ".bashrc"), "# rc");
mkdirSync(join(projB, "docs"));
writeFileSync(join(projB, "docs", "a.md"), "doc");
symlinkSync(join(projB, "docs"), join(projB, "docs-link"));
symlinkSync(join(projB, ".ssh"), join(projB, "keys"));
symlinkSync(outside, join(projB, "escape"));
symlinkSync(join(outside, "secret.txt"), join(projB, "secret-link.txt"));
const helper = join(repo, "bin", "workspace-files-helper.mjs");
writeFileSync(join(tmp, "config", "sessions.json"), JSON.stringify({
  harnesses: [
    { id: "claude", label: "Claude Code", kind: "claude", models: [], args: ["--model", "{model}"], skipPermissionsArgs: ["--dangerously-skip-permissions"] },
    { id: "alternate", label: "Claude Alternate", kind: "claude", models: [], args: ["--model", "{model}"], skipPermissionsArgs: ["--dangerously-skip-permissions"] },
    { id: "codex", label: "Codex", kind: "codex", models: [], args: [] },
    { id: "shell", label: "Shell", kind: null, models: [] },
  ],
  servers: {
    botley: { socket: sockB, claudeProjectsDir: join(tmp, "claude-botley"), codexSessionsDir: join(tmp, "codex-botley"), defaultCwd: projB, runAs: "botley", fileHelper: helper },
    plain: { socket: sockC, defaultCwd: projA },
  },
}));
process.chdir(tmp);

const cfg: typeof ConfigModule = await import("../lib/sessions/workspace-config" + ".ts");
const guard = await import("../lib/sessions/guard" + ".ts");
const terminal = await import("../lib/sessions/terminal" + ".ts");
const runas = await import("../lib/workspace-files-runas" + ".ts");
const { getDb, createThread, getThread: getThreadRow, insertApiKey } = await import("../lib/db" + ".ts");
const { hashApiKey } = await import("../lib/api-auth" + ".ts");
const startRoute = await import("../app/api/sessions/route" + ".ts");
const savedRoute = await import("../app/api/sessions/saved/route" + ".ts");
const catalogRoute = await import("../app/api/sessions/catalog/route" + ".ts");
const adoptRoute = await import("../app/api/sessions/adopt/route" + ".ts");
const threadRoute = await import("../app/api/sessions/[threadId]/route" + ".ts");
const resumeRoute = await import("../app/api/sessions/[threadId]/resume/route" + ".ts");
const filesRoute = await import("../app/api/workspaces/[id]/files/route" + ".ts");
const terminalRoute = await import("../app/api/workspaces/[id]/terminal/route" + ".ts");
const wsRoute = await import("../app/api/workspaces/[id]/route" + ".ts");
const listRoute = await import("../app/api/sessions/workspaces/route" + ".ts");
const threadsRoute = await import("../app/api/threads/route" + ".ts");
const threadPatch = await import("../app/api/threads/[id]/route" + ".ts");
const promptRoute = await import("../app/api/sessions/[threadId]/prompt/route" + ".ts");
const inputRoute = await import("../app/api/sessions/[threadId]/input/route" + ".ts");
const messagesRoute = await import("../app/api/threads/[id]/messages/route" + ".ts");
const inboxRoute = await import("../app/api/inbox/route" + ".ts");
const apiKeysRoute = await import("../app/api/auth/api-keys/route" + ".ts");
const { KNOWN_SCOPES, apiKeyScopeAllows } = await import("../lib/api-scopes" + ".ts");
after(() => rmSync(tmp, { recursive: true, force: true }));

const db = getDb();
const user = (id: number, email: string, role: string) => {
  db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, ?)").run(id, email, email.split("@")[0], role);
  insertApiKey({ id: `k${id}`, userId: id, name: "t", keyHash: hashApiKey(`fg_key${id}`), keyPrefix: "fg_key" });
};
user(1, "admin@example.com", "admin");
user(8, "listed@example.com", "member");
user(9, "other@example.com", "member");
const harnesses = [{ id: "claude" }, { id: "alternate" }, { id: "codex" }, { id: "shell" }];
const addWs = db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES (?, ?, 'linked', ?, ?, 'ready', ?, 1)");
addWs.run("ws-a", "Acme Claude", projA, "acme", JSON.stringify({ sessions: { harnesses } }));
addWs.run("ws-b", "Botley Claude", projB, "botley", JSON.stringify({ sessions: { harnesses, server: "botley", users: [8] } }));
// Listed, but on servers that run as the service user (default) or without runAs: never reachable for non-admins.
addWs.run("ws-d", "Default Listed", projA, "acme", JSON.stringify({ sessions: { harnesses, users: [8] } }));
addWs.run("ws-p", "Plain Listed", projA, "acme", JSON.stringify({ sessions: { harnesses, server: "plain", users: [8] } }));
const ws = (id: string) => db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as Parameters<typeof cfg.readSessionsConfig>[0] & { id: string; name: string; root_path: string; kind: "linked"; status: "ready"; meta: string; agent_id: string | null; manifest_id: null; created_by: number; created_at: string; last_used_at: null };

function serverState(sock: string) {
  writeFileSync(`${sock}.json`, JSON.stringify({ seq: 100, workspaces: [{ workspace_id: "w1", label: "main", number: 1 }], tabs: [], panes: [] }));
  writeFileSync(`${sock}.log`, "");
}
const calls = (sock: string) => readFileSync(`${sock}.log`, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
const did = (sock: string, ...head: string[]) => calls(sock).some((c) => head.every((h, i) => c[i] === h));

beforeEach(() => {
  db.prepare("DELETE FROM agent_sessions").run();
  db.prepare("DELETE FROM workspace_terminals").run();
  serverState(sockA);
  serverState(sockB);
  serverState(sockC);
  writeFileSync(process.env.FAKE_SUDO_LOG!, "");
});

const req = (uid: number, url: string, init: { method?: string; body?: unknown } = {}) => new Request(`http://x${url}`, {
  method: init.method ?? "GET",
  headers: { authorization: `Bearer fg_key${uid}`, "content-type": "application/json" },
  body: init.body === undefined ? undefined : JSON.stringify(init.body),
});
const params = <T,>(p: T) => ({ params: Promise.resolve(p) });

// ── pure rules ───────────────────────────────────────────────────

test("sessions.users: kept by readSessionsConfig, validated by normalizeSessionsConfig", () => {
  assert.deepEqual(cfg.readSessionsConfig(ws("ws-b")).users, [8]);
  const catalog = [{ id: "claude", label: "Claude Code", kind: "claude", models: [] }];
  const out = cfg.normalizeSessionsConfig({ harnesses: [{ id: "claude" }], server: "botley", users: [8, 8] }, catalog, ["botley"], [1, 8, 9], ["botley"]);
  assert.deepEqual(out.users, [8]);
  assert.throws(() => cfg.normalizeSessionsConfig({ harnesses: [{ id: "claude" }], users: ["8"] }, catalog), /user ids/);
  assert.throws(() => cfg.normalizeSessionsConfig({ harnesses: [{ id: "claude" }], users: [-1] }, catalog), /user ids/);
  assert.throws(() => cfg.normalizeSessionsConfig({ harnesses: [{ id: "claude" }], server: "botley", users: [77] }, catalog, undefined, [1, 8], ["botley"]), /Unknown user: 77/);
  // Only a server with its own unix user can list people.
  assert.throws(() => cfg.normalizeSessionsConfig({ harnesses: [{ id: "claude" }], users: [8] }, catalog, ["botley"], [8], ["botley"]), /runs as its own unix user/);
  assert.throws(() => cfg.normalizeSessionsConfig({ harnesses: [{ id: "claude" }], server: "plain", users: [8] }, catalog, ["botley", "plain"], [8], ["botley"]), /runs as its own unix user/);
  assert.equal(cfg.sessionsUsersAllowed({ harnesses: [{ id: "chat" }], server: "botley" }, ["botley"]), false, "Chat only lists no one");
  assert.equal(cfg.sessionsUsersAllowed({ harnesses: [{ id: "shell" }], server: "botley" }, ["botley"]), true, "any non-Chat harness, not just ones with a persona");
  assert.equal(cfg.normalizeSessionsConfig({ harnesses: [{ id: "claude" }], users: [] }, catalog).users, undefined);
  assert.equal(cfg.publicSessionsConfig(cfg.readSessionsConfig(ws("ws-b"))).users, undefined);
});

test("access matrix: admin anywhere, listed user only in their workspace, unlisted nowhere", () => {
  const admin = { userId: 1, isAdmin: true };
  const listed = { userId: 8, isAdmin: false };
  const other = { userId: 9, isAdmin: false };
  const runAs = ["botley"];
  assert.equal(cfg.canUseWorkspaceSessions(ws("ws-a"), admin, runAs), true);
  assert.equal(cfg.canUseWorkspaceSessions(ws("ws-b"), admin, runAs), true);
  assert.equal(cfg.canUseWorkspaceSessions(ws("ws-b"), listed, runAs), true);
  assert.equal(cfg.canUseWorkspaceSessions(ws("ws-a"), listed, runAs), false, "never the default server's workspaces unless listed");
  assert.equal(cfg.canUseWorkspaceSessions(ws("ws-b"), other, runAs), false);
  // Listed, but the server would act as the service user: refused in code, not just in the docs.
  assert.equal(cfg.canUseWorkspaceSessions(ws("ws-d"), listed, runAs), false, "default server");
  assert.equal(cfg.canUseWorkspaceSessions(ws("ws-p"), listed, runAs), false, "a server without runAs");
  assert.equal(cfg.canUseWorkspaceSessions(ws("ws-b"), listed, []), false, "runAs removed from config");
  assert.deepEqual(guard.listedSessionWorkspaceIds(8), ["ws-b"]);
  assert.deepEqual(guard.listedSessionWorkspaceIds(9), []);
});

test("thread access: own thread in a listed workspace only; never another user's thread", () => {
  const lookup = (id: string) => ws(id) as never;
  const listed = { userId: 8, isAdmin: false };
  assert.equal(guard.sessionThreadAllowed(listed, { user_id: 8, workspace_id: "ws-b" }, null, lookup), true);
  assert.equal(guard.sessionThreadAllowed(listed, { user_id: 8, workspace_id: "ws-a" }, null, lookup), false);
  assert.equal(guard.sessionThreadAllowed(listed, { user_id: 8, workspace_id: null }, "ws-b", lookup), true, "the session's workspace counts");
  assert.equal(guard.sessionThreadAllowed(listed, { user_id: 8, workspace_id: "ws-b" }, "ws-a", lookup), false, "the session's workspace wins");
  assert.equal(guard.sessionThreadAllowed(listed, { user_id: 9, workspace_id: "ws-b" }, null, lookup), false);
  assert.equal(guard.sessionThreadAllowed({ userId: 1, isAdmin: true }, { user_id: 8, workspace_id: "ws-b" }, null, lookup), false, "admins only see their own chats too");
  assert.equal(guard.sessionThreadAllowed(listed, null, null, lookup), false);
});

test("skipPermissions: admins choose; a non-admin gets the default (on) unless they turn it off", () => {
  assert.equal(cfg.sessionSkipPermissions(false, true), false);
  assert.equal(cfg.sessionSkipPermissions(undefined, true), true);
  assert.equal(cfg.sessionSkipPermissions(false, false), false);
  assert.equal(cfg.sessionSkipPermissions(true, false), cfg.DEFAULT_SKIP_PERMISSIONS);
});

// ── routes ───────────────────────────────────────────────────────

test("start route: listed user starts in their workspace; unlisted and other workspaces 404", async () => {
  const mine = createThread({ userId: 8, title: "t", agentId: "botley", workspaceId: "ws-b" }).id;
  const res = await startRoute.POST(req(8, "/api/sessions", { method: "POST", body: { threadId: mine, harness: "shell", workspaceId: "ws-b" } }));
  assert.equal(res.status, 201, await res.clone().text());
  const row = db.prepare("SELECT * FROM agent_sessions WHERE thread_id = ?").get(mine) as { herdr_server: string; cwd: string };
  assert.equal(row.herdr_server, "botley");
  assert.ok(did(sockB, "tab", "create") || did(sockB, "workspace", "create"));
  assert.equal(calls(sockA).length, 0, "nothing on the default server");

  const onDefault = createThread({ userId: 8, title: "t", agentId: "acme" }).id;
  assert.equal((await startRoute.POST(req(8, "/api/sessions", { method: "POST", body: { threadId: onDefault, harness: "shell", workspaceId: "ws-a" } }))).status, 404);
  const noWs = createThread({ userId: 8, title: "t" }).id;
  assert.equal((await startRoute.POST(req(8, "/api/sessions", { method: "POST", body: { threadId: noWs, harness: "shell" } }))).status, 400);
  const theirs = createThread({ userId: 9, title: "t", workspaceId: "ws-b" }).id;
  assert.equal((await startRoute.POST(req(9, "/api/sessions", { method: "POST", body: { threadId: theirs, harness: "shell", workspaceId: "ws-b" } }))).status, 404);
  assert.equal((await startRoute.POST(req(8, "/api/sessions", { method: "POST", body: { threadId: theirs, harness: "shell", workspaceId: "ws-b" } }))).status, 404, "another user's thread");
});

test("thread routes: owner in a listed workspace; another user's thread is 404", async () => {
  const t = createThread({ userId: 8, title: "t", workspaceId: "ws-b" }).id;
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, workspace_id, herdr_server, closed_at) VALUES (?, '', 'shell', ?, 'ws-b', 'botley', '2026-01-01 00:00:00')").run(t, projB);
  assert.equal((await threadRoute.GET(req(8, `/api/sessions/${t}`), params({ threadId: t }))).status, 200);
  assert.equal((await threadRoute.GET(req(9, `/api/sessions/${t}`), params({ threadId: t }))).status, 404);
  assert.equal((await threadRoute.GET(req(1, `/api/sessions/${t}`), params({ threadId: t }))).status, 200, "admin gets read-only access");
  // Taken off the list: the chat stays theirs, but its session is out of reach.
  db.prepare("UPDATE workspaces SET meta = ? WHERE id = 'ws-b'").run(JSON.stringify({ sessions: { harnesses, server: "botley" } }));
  try {
    assert.equal((await threadRoute.GET(req(8, `/api/sessions/${t}`), params({ threadId: t }))).status, 404);
  } finally {
    db.prepare("UPDATE workspaces SET meta = ? WHERE id = 'ws-b'").run(JSON.stringify({ sessions: { harnesses, server: "botley", users: [8] } }));
  }
});

test("saved, catalog, adopt, workspace list: scoped for non-admins", async () => {
  assert.equal((await savedRoute.GET(req(8, "/api/sessions/saved?workspaceId=ws-b"))).status, 200);
  assert.equal((await savedRoute.GET(req(8, "/api/sessions/saved?workspaceId=ws-a"))).status, 404);
  assert.equal((await savedRoute.GET(req(9, "/api/sessions/saved?workspaceId=ws-b"))).status, 404);

  const cat = await catalogRoute.GET(req(8, "/api/sessions/catalog"));
  assert.equal(cat.status, 200);
  const body = await cat.json() as { harnesses: Array<Record<string, unknown>>; cwds: string[] };
  assert.deepEqual(body.cwds, [], "no herdr folders for non-admins");
  assert.ok(body.harnesses.every((h) => !("args" in h) && !("skipPermissionsArgs" in h)));
  assert.equal(calls(sockA).length + calls(sockB).length, 0, "the catalog never asks herdr for a non-admin");
  assert.equal((await catalogRoute.GET(req(9, "/api/sessions/catalog"))).status, 404);

  assert.equal((await adoptRoute.POST(req(8, "/api/sessions/adopt", { method: "POST", body: { paneId: "w1:p1" } }))).status, 403);

  const listed = await (await listRoute.GET(req(8, "/api/sessions/workspaces"))).json() as { workspaces: Array<{ id: string; root_path?: string; sessions: { users?: number[] } }> };
  assert.deepEqual(listed.workspaces.map((w) => w.id), ["ws-b"]);
  assert.equal(listed.workspaces[0].root_path, undefined);
  assert.equal(listed.workspaces[0].sessions.users, undefined);
  assert.deepEqual((await (await listRoute.GET(req(9, "/api/sessions/workspaces"))).json()).workspaces, []);

  const detail = await wsRoute.GET(req(8, "/api/workspaces/ws-b"), params({ id: "ws-b" }));
  assert.equal(detail.status, 200);
  const d = await detail.json() as { root_path: string; sessions: { users?: number[] } };
  assert.equal(d.root_path, "");
  assert.equal(d.sessions.users, undefined);
  assert.equal((await wsRoute.GET(req(8, "/api/workspaces/ws-a"), params({ id: "ws-a" }))).status, 404);
  assert.equal((await wsRoute.PATCH(req(8, "/api/workspaces/ws-b", { method: "PATCH", body: { sessions: { harnesses, users: [8, 9] } } }), params({ id: "ws-b" }))).status, 403);
});

test("PATCH workspace: admins set sessions.users on a runAs server only; unknown users are refused", async () => {
  const patch = (id: string, sessions: unknown) => wsRoute.PATCH(req(1, `/api/workspaces/${id}`, { method: "PATCH", body: { sessions } }), params({ id }));
  assert.equal((await patch("ws-b", { harnesses, server: "botley", users: [404] })).status, 400);
  const onDefault = await patch("ws-a", { harnesses, users: [9] });
  assert.equal(onDefault.status, 400, "a default-server workspace can't list people");
  assert.match((await onDefault.json()).error, /own unix user/);
  assert.equal((await patch("ws-a", { harnesses, server: "plain", users: [9] })).status, 400, "nor a server without runAs");
  const ok = await patch("ws-b", { harnesses, server: "botley", users: [8, 9] });
  assert.equal(ok.status, 200);
  assert.deepEqual(cfg.readSessionsConfig(ws("ws-b")).users, [8, 9]);
  db.prepare("UPDATE workspaces SET meta = ? WHERE id = 'ws-b'").run(JSON.stringify({ sessions: { harnesses, server: "botley", users: [8] } }));
});

test("PATCH workspace: taking someone off the list closes their Terminal pane", async () => {
  await terminalRoute.GET(req(8, "/api/workspaces/ws-b/terminal"), params({ id: "ws-b" }));
  const row = db.prepare("SELECT * FROM workspace_terminals WHERE workspace_id = 'ws-b' AND user_id = 8").get() as { pane_id: string };
  assert.ok(row);
  const res = await wsRoute.PATCH(req(1, "/api/workspaces/ws-b", { method: "PATCH", body: { sessions: { harnesses, server: "botley" } } }), params({ id: "ws-b" }));
  assert.equal(res.status, 200);
  try {
    assert.ok(did(sockB, "tab", "close") || did(sockB, "pane", "close"), "the shell pane is closed");
    assert.equal(db.prepare("SELECT 1 FROM workspace_terminals WHERE workspace_id = 'ws-b' AND user_id = 8").get(), undefined);
  } finally {
    db.prepare("UPDATE workspaces SET meta = ? WHERE id = 'ws-b'").run(JSON.stringify({ sessions: { harnesses, server: "botley", users: [8] } }));
  }
});

test("non-admins can't reach a listed workspace on a server that would act as the service user", async () => {
  for (const id of ["ws-d", "ws-p"]) {
    assert.equal((await savedRoute.GET(req(8, `/api/sessions/saved?workspaceId=${id}`))).status, 404, id);
    assert.equal((await terminalRoute.GET(req(8, `/api/workspaces/${id}/terminal`), params({ id }))).status, 404, id);
    assert.equal((await filesRoute.GET(req(8, `/api/workspaces/${id}/files?path=`), params({ id }))).status, 404, id);
    const t = createThread({ userId: 8, title: "t", workspaceId: id }).id;
    assert.equal((await startRoute.POST(req(8, "/api/sessions", { method: "POST", body: { threadId: t, harness: "shell", workspaceId: id } }))).status, 404, id);
  }
  assert.equal(calls(sockA).length + calls(sockC).length, 0);
});

test("start route: a member's unbound chat is bound to the workspace it starts in", async () => {
  const t = createThread({ userId: 8, title: "t" }).id;
  const res = await startRoute.POST(req(8, "/api/sessions", { method: "POST", body: { threadId: t, harness: "shell", workspaceId: "ws-b" } }));
  assert.equal(res.status, 201, await res.clone().text());
  assert.equal((db.prepare("SELECT workspace_id FROM threads WHERE id = ?").get(t) as { workspace_id: string }).workspace_id, "ws-b");
});

test("start route: a member's model and effort picks are dropped for the workspace's defaults; an admin's apply", async () => {
  const pair = (t: string) => db.prepare("SELECT model, effort FROM agent_sessions WHERE thread_id = ?").get(t) as { model: string | null; effort: string | null };
  const mine = createThread({ userId: 8, title: "t", agentId: "botley", workspaceId: "ws-b" }).id;
  const res = await startRoute.POST(req(8, "/api/sessions", { method: "POST", body: { threadId: mine, harness: "claude", workspaceId: "ws-b", model: "claude-opus-x", effort: "high" } }));
  assert.equal(res.status, 201, await res.clone().text());
  assert.deepEqual(pair(mine), { model: null, effort: null });
  const admins = createThread({ userId: 1, title: "t", agentId: "acme", workspaceId: "ws-a" }).id;
  const res2 = await startRoute.POST(req(1, "/api/sessions", { method: "POST", body: { threadId: admins, harness: "claude", workspaceId: "ws-a", model: "claude-opus-x", effort: "high" } }));
  assert.equal(res2.status, 201, await res2.clone().text());
  assert.deepEqual(pair(admins), { model: "claude-opus-x", effort: "high" });
});

test("start route: a member's harness pick gives way to the workspace default", async () => {
  const mine = createThread({ userId: 8, title: "t", agentId: "botley", workspaceId: "ws-b" }).id;
  const res = await startRoute.POST(req(8, "/api/sessions", { method: "POST", body: { threadId: mine, harness: "shell", workspaceId: "ws-b" } }));
  assert.equal(res.status, 201, await res.clone().text());
  assert.equal((db.prepare("SELECT harness FROM agent_sessions WHERE thread_id = ?").get(mine) as { harness: string }).harness, "claude");
});

test("orchestrator: a member can't pick a model by naming another of their chats as orchestrator; a real orchestrator's worker keeps its pin", async () => {
  const { setFeatureOverride } = await import("../lib/features" + ".ts");
  setFeatureOverride("orchestrator", true, "test");
  try {
    const run = (t: string) => db.prepare("SELECT harness, model, effort FROM agent_sessions WHERE thread_id = ?").get(t) as { harness: string; model: string | null; effort: string | null };
    const pick = { harness: "claude", model: "claude-opus-x", effort: "max" };
    // Two ordinary chats in a normal workspace: one named as the other's orchestrator.
    const fakeOrch = createThread({ userId: 8, title: "o", agentId: "botley", workspaceId: "ws-b" }).id;
    const worker = createThread({ userId: 8, title: "w", agentId: "botley", workspaceId: "ws-b" }).id;
    const res = await startRoute.POST(req(8, "/api/sessions", { method: "POST", body: { threadId: worker, workspaceId: "ws-b", orchestratorThreadId: fakeOrch, ...pick } }));
    assert.equal(res.status, 201, await res.clone().text());
    assert.deepEqual(run(worker), { harness: "claude", model: null, effort: null });

    // The same request under the member's chat in an Orchestrator workspace that lists them.
    addWs.run("ws-o", "Orchestrator", projB, "botley", JSON.stringify({ sessions: { harnesses, server: "botley", users: [8], orchestrator: true } }));
    const realOrch = createThread({ userId: 8, title: "o", agentId: "botley", workspaceId: "ws-o" }).id;
    const managed = createThread({ userId: 8, title: "w", agentId: "botley", workspaceId: "ws-b" }).id;
    const res2 = await startRoute.POST(req(8, "/api/sessions", { method: "POST", body: { threadId: managed, workspaceId: "ws-b", orchestratorThreadId: realOrch, ...pick } }));
    assert.equal(res2.status, 201, await res2.clone().text());
    assert.deepEqual(run(managed), pick);

    // Someone else's orchestrator chat doesn't count either.
    const theirs = createThread({ userId: 9, title: "o", workspaceId: "ws-o" }).id;
    assert.equal(guard.callerPicksRun(worker, theirs, { userId: 8, isAdmin: false }), false);
  } finally {
    setFeatureOverride("orchestrator", null, "test");
  }
});

test("resume: a member's old model and effort pick doesn't come back; an admin's does", async () => {
  const last = (t: string) => db.prepare("SELECT model, effort FROM agent_sessions WHERE thread_id = ? ORDER BY rowid DESC LIMIT 1").get(t) as { model: string | null; effort: string | null };
  const ended = (t: string, n: number) => {
    const file = join(tmp, "claude-botley", "p", `00000000-0000-4000-8000-00000000000${n}.jsonl`);
    mkdirSync(join(tmp, "claude-botley", "p"), { recursive: true });
    writeFileSync(file, "");
    // As if picked before members lost the picker (or by an admin), then ended.
    db.prepare("UPDATE agent_sessions SET model = 'claude-opus-x', effort = 'high', closed_at = datetime('now'), transcript_source = 'claude', transcript_path = ? WHERE thread_id = ?").run(file, t);
  };
  const mine = createThread({ userId: 8, title: "t", agentId: "botley", workspaceId: "ws-b" }).id;
  assert.equal((await startRoute.POST(req(8, "/api/sessions", { method: "POST", body: { threadId: mine, harness: "claude", workspaceId: "ws-b" } }))).status, 201);
  ended(mine, 1);
  const res = await resumeRoute.POST(req(8, `/api/sessions/${mine}/resume`, { method: "POST", body: {} }), params({ threadId: mine }));
  assert.equal(res.status, 201, await res.clone().text());
  assert.deepEqual(last(mine), { model: null, effort: null });

  const admins = createThread({ userId: 1, title: "t", agentId: "botley", workspaceId: "ws-b" }).id;
  assert.equal((await startRoute.POST(req(1, "/api/sessions", { method: "POST", body: { threadId: admins, harness: "claude", workspaceId: "ws-b" } }))).status, 201);
  ended(admins, 2);
  const res2 = await resumeRoute.POST(req(1, `/api/sessions/${admins}/resume`, { method: "POST", body: {} }), params({ threadId: admins }));
  assert.equal(res2.status, 201, await res2.clone().text());
  assert.deepEqual(last(admins), { model: "claude-opus-x", effort: "high" });
});

test("threads PATCH: a non-admin can detach an empty unused chat, but not one with messages or a session", async () => {
  const empty = createThread({ userId: 8, title: "t", workspaceId: "ws-b" }).id;
  assert.equal((await threadPatch.PATCH(req(8, `/api/threads/${empty}`, { method: "PATCH", body: { workspaceId: null } }), params({ id: empty }))).status, 200);
  assert.equal((db.prepare("SELECT workspace_id FROM threads WHERE id = ?").get(empty) as { workspace_id: string | null }).workspace_id, null);

  const withMsg = createThread({ userId: 8, title: "t", workspaceId: "ws-b" }).id;
  db.prepare("INSERT INTO messages (id, thread_id, role, parts, created_at) VALUES ('m-detach', ?, 'user', '[]', datetime('now'))").run(withMsg);
  assert.equal((await threadPatch.PATCH(req(8, `/api/threads/${withMsg}`, { method: "PATCH", body: { workspaceId: null } }), params({ id: withMsg }))).status, 403);
  assert.equal((db.prepare("SELECT workspace_id FROM threads WHERE id = ?").get(withMsg) as { workspace_id: string }).workspace_id, "ws-b");

  const withSess = createThread({ userId: 8, title: "t", workspaceId: "ws-b" }).id;
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, workspace_id, herdr_server) VALUES (?, 'w1:p99', 'claude', ?, 'ws-b', 'botley')").run(withSess, projB);
  assert.equal((await threadPatch.PATCH(req(8, `/api/threads/${withSess}`, { method: "PATCH", body: { workspaceId: null } }), params({ id: withSess }))).status, 403);
  assert.equal((db.prepare("SELECT workspace_id FROM threads WHERE id = ?").get(withSess) as { workspace_id: string }).workspace_id, "ws-b");

  const unbound = createThread({ userId: 8, title: "t" }).id;
  assert.equal((await threadPatch.PATCH(req(8, `/api/threads/${unbound}`, { method: "PATCH", body: { workspaceId: null, title: "x" } }), params({ id: unbound }))).status, 200, "null on an unbound chat is a no-op");
  const admin = createThread({ userId: 1, title: "t", workspaceId: "ws-b" }).id;
  db.prepare("INSERT INTO messages (id, thread_id, role, parts, created_at) VALUES ('m-admin-detach', ?, 'user', '[]', datetime('now'))").run(admin);
  assert.equal((await threadPatch.PATCH(req(1, `/api/threads/${admin}`, { method: "PATCH", body: { workspaceId: null } }), params({ id: admin }))).status, 200);
});

test("saved sessions: members never see or reopen another user's, and get no folders or paths", async () => {
  const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const dir = join(tmp, "claude-botley", projB.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const log = (n: number, prompt: string) => writeFileSync(join(dir, `${U(n)}.jsonl`), `${JSON.stringify({ type: "user", uuid: `u${n}`, timestamp: "2026-11-01T00:00:00Z", cwd: projB, message: { role: "user", content: prompt } })}\n`);
  log(1, "pat's own work");
  log(2, "someone else's work");
  log(3, "started in a terminal");
  const row = (uid: number, n: number) => {
    const t = createThread({ userId: uid, title: "t", workspaceId: "ws-b" }).id;
    db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, workspace_id, herdr_server, native_session_id, transcript_source, transcript_path, closed_at) VALUES (?, '', 'claude', ?, 'ws-b', 'botley', ?, 'claude', ?, '2026-11-01 00:00:00')")
      .run(t, projB, U(n), join(dir, `${U(n)}.jsonl`));
    return t;
  };
  row(8, 1);
  row(9, 2);
  const res = await savedRoute.GET(req(8, "/api/sessions/saved?workspaceId=ws-b"));
  assert.equal(res.status, 200);
  const body = await res.json() as { cwd?: string; sessions: Array<Record<string, unknown>> };
  assert.deepEqual(body.sessions.map((x) => x.id).sort(), [U(1), U(3)], "another user's session is left out");
  assert.equal(body.cwd, undefined);
  assert.ok(body.sessions.every((x) => !("cwd" in x) && !("path" in x)), "no folders or log paths");
  const admin = await (await savedRoute.GET(req(1, "/api/sessions/saved?workspaceId=ws-b"))).json() as { cwd: string; sessions: Array<{ id: string; path: string }> };
  assert.equal(admin.sessions.length, 3);
  assert.ok(admin.cwd && admin.sessions[0].path);

  const open = (id: string, extra: Record<string, unknown> = {}) => savedRoute.POST(req(8, "/api/sessions/saved", { method: "POST", body: { workspaceId: "ws-b", harness: "claude", id, ...extra } }));
  writeFileSync(`${sockB}.log`, "");
  const theirs = await open(U(2));
  assert.equal(theirs.status, 404, "never reopened into a member's new chat");
  assert.ok(!calls(sockB).some((c) => c[0] === "tab" || c[0] === "workspace" || c[0] === "agent"), "nothing started");
  // A client-sent path is ignored for members: the log is looked up by id in the workspace's folder.
  const own = await open(U(1), { path: join(dir, `${U(2)}.jsonl`) });
  assert.equal(own.status, 200);
  assert.equal((await own.json()).action, "resume");
});

test("resume: a member can't resume a non-default harness; admins and real-orchestrator workers can", async () => {
  const mkEnded = (uid: number, harness: string, n: number, extra: { model?: string; effort?: string } = {}) => {
    const t = createThread({ userId: uid, title: "t", agentId: "botley", workspaceId: "ws-b" }).id;
    const id = `00000000-0000-4000-8000-00000000010${n}`;
    const file = join(tmp, "claude-botley", "p", `${id}.jsonl`);
    mkdirSync(join(tmp, "claude-botley", "p"), { recursive: true });
    writeFileSync(file, "");
    db.prepare(
      "INSERT INTO agent_sessions (thread_id, pane_id, harness, model, effort, cwd, workspace_id, herdr_server, native_session_id, transcript_source, transcript_path, closed_at) VALUES (?, '', ?, ?, ?, ?, 'ws-b', 'botley', ?, 'claude', ?, datetime('now'))",
    ).run(t, harness, extra.model ?? null, extra.effort ?? null, projB, id, file);
    return t;
  };

  // Member chat whose stored harness is not the workspace default ("claude"): refused 403, nothing started.
  const memberAlt = mkEnded(8, "alternate", 1);
  writeFileSync(`${sockB}.log`, "");
  const denied = await resumeRoute.POST(req(8, `/api/sessions/${memberAlt}/resume`, { method: "POST", body: {} }), params({ threadId: memberAlt }));
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).code, "harness_not_allowed");
  assert.ok(!calls(sockB).some((c) => c[0] === "tab" || c[0] === "workspace" || c[0] === "agent"), "nothing started");

  // Fake orchestrator doesn't unlock non-default resume either.
  const { setFeatureOverride } = await import("../lib/features" + ".ts");
  const { linkWorker } = await import("../lib/orchestrator/store" + ".ts");
  setFeatureOverride("orchestrator", true, "test");
  try {
    const fakeOrch = createThread({ userId: 8, title: "fake", agentId: "botley", workspaceId: "ws-b" }).id;
    linkWorker(fakeOrch, memberAlt, 8, null);
    const fakeDenied = await resumeRoute.POST(req(8, `/api/sessions/${memberAlt}/resume`, { method: "POST", body: {} }), params({ threadId: memberAlt }));
    assert.equal(fakeDenied.status, 403);
    assert.equal((await fakeDenied.json()).code, "harness_not_allowed");

    // Real orchestrator worker owned by the member keeps its non-default harness, model, and effort.
    const realOrch = createThread({ userId: 8, title: "orch", agentId: "botley", workspaceId: "ws-o" }).id;
    const workerAlt = mkEnded(8, "alternate", 2, { model: "claude-opus-x", effort: "high" });
    linkWorker(realOrch, workerAlt, 8, null);
    const workerOk = await resumeRoute.POST(req(8, `/api/sessions/${workerAlt}/resume`, { method: "POST", body: {} }), params({ threadId: workerAlt }));
    assert.equal(workerOk.status, 201, await workerOk.clone().text());
    assert.deepEqual(
      db.prepare("SELECT harness, model, effort FROM agent_sessions WHERE thread_id = ?").get(workerAlt),
      { harness: "alternate", model: "claude-opus-x", effort: "high" },
    );
  } finally {
    setFeatureOverride("orchestrator", null, "test");
  }

  // Admin can resume a non-default harness cleanly.
  const adminAlt = mkEnded(1, "alternate", 3, { model: "claude-opus-x", effort: "high" });
  const adminOk = await resumeRoute.POST(req(1, `/api/sessions/${adminAlt}/resume`, { method: "POST", body: {} }), params({ threadId: adminAlt }));
  assert.equal(adminOk.status, 201, await adminOk.clone().text());
  assert.deepEqual(
    db.prepare("SELECT harness, model, effort FROM agent_sessions WHERE thread_id = ?").get(adminAlt),
    { harness: "alternate", model: "claude-opus-x", effort: "high" },
  );
});

test("saved sessions: members can't list or launch a non-default harness; default harness, admins, and real-orchestrator workers work", async () => {
  const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const cDir = join(tmp, "claude-botley", projB.replace(/[^a-zA-Z0-9]/g, "-"));
  const xDir = join(tmp, "codex-botley", "2026", "11", "01");
  mkdirSync(cDir, { recursive: true });
  mkdirSync(xDir, { recursive: true });
  const writeClaude = (n: number) => writeFileSync(
    join(cDir, `${U(n)}.jsonl`),
    `${JSON.stringify({ type: "user", uuid: `u${n}`, timestamp: "2026-11-01T00:00:00Z", cwd: projB, message: { role: "user", content: `prompt ${n}` } })}\n`,
  );
  const xPath = join(xDir, `rollout-2026-11-01T00-00-00-${U(98)}.jsonl`);
  writeFileSync(xPath, [
    JSON.stringify({ timestamp: "2026-11-01T00:00:00Z", type: "session_meta", payload: { id: U(98), cwd: projB } }),
    JSON.stringify({ timestamp: "2026-11-01T00:00:00Z", type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", id: "u98", content: [{ type: "text", text: "codex prompt" }] } } }),
  ].join("\n") + "\n");
  writeClaude(96);
  writeClaude(97);
  writeClaude(99);

  // Listing: explicit non-default harness is 403 for members; unfiltered listing excludes non-default harnesses.
  const listAlt = await savedRoute.GET(req(8, "/api/sessions/saved?workspaceId=ws-b&harness=alternate"));
  assert.equal(listAlt.status, 403);
  assert.equal((await listAlt.json()).code, "harness_not_allowed");
  const listCodex = await savedRoute.GET(req(8, "/api/sessions/saved?workspaceId=ws-b&harness=codex"));
  assert.equal(listCodex.status, 403);
  const listDefault = await (await savedRoute.GET(req(8, "/api/sessions/saved?workspaceId=ws-b"))).json() as { sessions: Array<{ harness: string; id: string }> };
  assert.ok(listDefault.sessions.every((s) => s.harness === "claude"), "member listing stays on workspace default");
  assert.ok(!listDefault.sessions.some((s) => s.id === U(98)), "non-default codex session is hidden from members");

  // Launch: member requesting non-default harness ("alternate" or "codex") is refused 403 and launches nothing.
  writeFileSync(`${sockB}.log`, "");
  const denyAlt = await savedRoute.POST(req(8, "/api/sessions/saved", { method: "POST", body: { workspaceId: "ws-b", harness: "alternate", id: U(99) } }));
  assert.equal(denyAlt.status, 403);
  assert.equal((await denyAlt.json()).code, "harness_not_allowed");
  const denyCodex = await savedRoute.POST(req(8, "/api/sessions/saved", { method: "POST", body: { workspaceId: "ws-b", harness: "codex", id: U(98) } }));
  assert.equal(denyCodex.status, 403);
  assert.equal((await denyCodex.json()).code, "harness_not_allowed");
  assert.ok(!calls(sockB).some((c) => c[0] === "tab" || c[0] === "workspace" || c[0] === "agent"), "nothing started");

  // Member launching the workspace default harness ("claude") succeeds.
  const memberDefault = await savedRoute.POST(req(8, "/api/sessions/saved", { method: "POST", body: { workspaceId: "ws-b", harness: "claude", id: U(99) } }));
  assert.equal(memberDefault.status, 201, await memberDefault.clone().text());
  const memberDefaultBody = await memberDefault.json() as { action: string; harness: string };
  assert.deepEqual({ action: memberDefaultBody.action, harness: memberDefaultBody.harness }, { action: "started", harness: "claude" });

  // Admin launching a non-default harness ("alternate") succeeds.
  const adminAlt = await savedRoute.POST(req(1, "/api/sessions/saved", { method: "POST", body: { workspaceId: "ws-b", harness: "alternate", id: U(97) } }));
  assert.equal(adminAlt.status, 201, await adminAlt.clone().text());
  const adminAltBody = await adminAlt.json() as { action: string; harness: string };
  assert.deepEqual({ action: adminAltBody.action, harness: adminAltBody.harness }, { action: "started", harness: "alternate" });

  // Managed worker under the member's own real orchestrator can launch a non-default harness into its empty thread.
  const { setFeatureOverride } = await import("../lib/features" + ".ts");
  const { linkWorker } = await import("../lib/orchestrator/store" + ".ts");
  setFeatureOverride("orchestrator", true, "test");
  try {
    const realOrch = createThread({ userId: 8, title: "orch", agentId: "botley", workspaceId: "ws-o" }).id;
    const workerThread = createThread({ userId: 8, title: "worker", agentId: "botley", workspaceId: "ws-b" }).id;
    linkWorker(realOrch, workerThread, 8, null);
    const workerAlt = await savedRoute.POST(req(8, "/api/sessions/saved", { method: "POST", body: { workspaceId: "ws-b", harness: "alternate", id: U(96), threadId: workerThread } }));
    assert.equal(workerAlt.status, 201, await workerAlt.clone().text());
    const workerAltBody = await workerAlt.json() as { action: string; harness: string; threadId: string };
    assert.deepEqual({ action: workerAltBody.action, harness: workerAltBody.harness, threadId: workerAltBody.threadId }, { action: "started", harness: "alternate", threadId: workerThread });
  } finally {
    setFeatureOverride("orchestrator", null, "test");
  }
});

// ── terminal ─

test("threads: a non-admin binds a chat only to a workspace that lists them", async () => {
  const mk = async (uid: number, workspaceId: string) => (await (await threadsRoute.POST(req(uid, "/api/threads", { method: "POST", body: { title: "t", workspaceId } }))).json()).workspace_id;
  assert.equal(await mk(8, "ws-b"), "ws-b");
  assert.equal(await mk(8, "ws-a"), null);
  assert.equal(await mk(9, "ws-b"), null);
  assert.equal(await mk(1, "ws-a"), "ws-a");
});

// ── sessions:start scoped keys ──────────────────────────────────

test("sessions:start: only admins mint it, and a scoped key can't mint keys", async () => {
  const mint = (token: string, scopes: string[]) => apiKeysRoute.POST(new Request("http://x/api/auth/api-keys", {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ name: "phone", scopes }),
  }));
  assert.equal((await mint("fg_key8", ["sessions:start"])).status, 403);
  const made = await mint("fg_key1", ["sessions:start"]);
  assert.equal(made.status, 200);
  const { key } = await made.json() as { key: string };
  assert.equal((await mint(key, [])).status, 401, "a scoped key can't widen itself");
  assert.equal((await mint(key, ["sessions:start"])).status, 401);
  db.prepare("DELETE FROM api_keys WHERE name = 'phone'").run();
});

insertApiKey({ id: "ks1", userId: 1, name: "t", keyHash: hashApiKey("fg_start1"), keyPrefix: "fg_start", scopes: ["sessions:start"] });
// The fake herdr starts panes with no agent; a real start reports the harness's agent once it runs.
const agentRunning = (sock: string, agent: string | null = "claude") => {
  const st = JSON.parse(readFileSync(`${sock}.json`, "utf8"));
  for (const p of st.panes) { p.agent = agent; p.agent_status = agent ? "idle" : "unknown"; }
  writeFileSync(`${sock}.json`, JSON.stringify(st));
};
const scoped = (url: string, init: { method?: string; body?: unknown } = {}) => new Request(`http://x${url}`, {
  method: init.method ?? "GET",
  headers: { authorization: "Bearer fg_start1", "content-type": "application/json" },
  body: init.body === undefined ? undefined : JSON.stringify(init.body),
});

test("sessions:start: creates chats, lists workspaces and the catalog, starts and prompts agent sessions; no other routes", async () => {
  const created = await threadsRoute.POST(scoped("/api/threads", { method: "POST", body: { title: "From the phone", workspaceId: "ws-a" } }));
  assert.equal(created.status, 201);
  const t = (await created.json() as { id: string; workspace_id: string; user_id: number });
  assert.deepEqual([t.workspace_id, t.user_id], ["ws-a", 1]);
  assert.equal((await catalogRoute.GET(scoped("/api/sessions/catalog?cwds=0"))).status, 200);
  const listed = await listRoute.GET(scoped("/api/sessions/workspaces"));
  assert.equal(listed.status, 200);
  assert.ok((await listed.json() as { workspaces: Array<{ id: string }> }).workspaces.some((w) => w.id === "ws-a"));
  const started = await startRoute.POST(scoped("/api/sessions", { method: "POST", body: { threadId: t.id, harness: "claude", workspaceId: "ws-a" } }));
  assert.equal(started.status, 201, await started.clone().text());
  db.prepare("UPDATE agent_sessions SET pending_prompt = NULL WHERE thread_id = ?").run(t.id);
  agentRunning(sockA);
  assert.equal((await promptRoute.POST(scoped(`/api/sessions/${t.id}/prompt`, { method: "POST", body: { text: "Summarize the README" } }), params({ threadId: t.id }))).status, 200);

  // Another user's chat stays 404, as for any caller.
  const theirs = createThread({ userId: 8, title: "t", workspaceId: "ws-b" }).id;
  assert.equal((await startRoute.POST(scoped("/api/sessions", { method: "POST", body: { threadId: theirs, harness: "claude", workspaceId: "ws-b" } }))).status, 404);
  assert.equal((await promptRoute.POST(scoped(`/api/sessions/${theirs}/prompt`, { method: "POST", body: { text: "hi" } }), params({ threadId: theirs }))).status, 404);

  // Every other route treats the key as unauthenticated, even on its own chat.
  const refused: Array<[string, Promise<Response>]> = [
    ["GET /api/threads", threadsRoute.GET(scoped("/api/threads"))],
    ["GET /api/threads/:id", threadPatch.GET(scoped(`/api/threads/${t.id}`), params({ id: t.id }))],
    ["PATCH /api/threads/:id", threadPatch.PATCH(scoped(`/api/threads/${t.id}`, { method: "PATCH", body: { title: "x" } }), params({ id: t.id }))],
    ["DELETE /api/threads/:id", threadPatch.DELETE(scoped(`/api/threads/${t.id}`, { method: "DELETE" }), params({ id: t.id }))],
    ["POST /api/threads/:id/messages", messagesRoute.POST(scoped(`/api/threads/${t.id}/messages`, { method: "POST", body: { role: "user", content: "x" } }), params({ id: t.id }))],
    ["GET /api/sessions/:id", threadRoute.GET(scoped(`/api/sessions/${t.id}`), params({ threadId: t.id }))],
    ["DELETE /api/sessions/:id", threadRoute.DELETE(scoped(`/api/sessions/${t.id}`, { method: "DELETE" }), params({ threadId: t.id }))],
    ["POST /api/sessions/:id/input", inputRoute.POST(scoped(`/api/sessions/${t.id}/input`, { method: "POST", body: { text: "x" } }), params({ threadId: t.id }))],
    ["POST /api/sessions/:id/resume", resumeRoute.POST(scoped(`/api/sessions/${t.id}/resume`, { method: "POST", body: {} }), params({ threadId: t.id }))],
    ["GET /api/sessions/saved", savedRoute.GET(scoped("/api/sessions/saved?workspaceId=ws-a"))],
    ["POST /api/sessions/adopt", adoptRoute.POST(scoped("/api/sessions/adopt", { method: "POST", body: { paneId: "w1:p1" } }))],
    ["GET /api/workspaces/:id", wsRoute.GET(scoped("/api/workspaces/ws-a"), params({ id: "ws-a" }))],
    ["GET /api/inbox", inboxRoute.GET(scoped("/api/inbox"))],
    ["GET /api/auth/api-keys", apiKeysRoute.GET(scoped("/api/auth/api-keys"))],
  ];
  for (const [name, res] of refused) assert.equal((await res).status, 401, name);
  assert.ok(getThreadRow(t.id), "the chat survived the refused DELETE");
  // And no other scope's routes (jobs, worker, adopt, inbox, ...) accept it.
  for (const other of (KNOWN_SCOPES as readonly string[]).filter((sc: string) => sc !== "sessions:start")) {
    assert.equal(apiKeyScopeAllows(["sessions:start"], { scope: other }), false, other);
  }
  assert.equal(apiKeyScopeAllows(["sessions:start"], { scope: "sessions:start", requireScope: true }), true);
});

test("sessions:start: no shell harness, the chat's own workspace only, no worker fields, a bare 409 retry", async () => {
  const mkChat = async (workspaceId: string | null) => {
    const res = await threadsRoute.POST(scoped("/api/threads", { method: "POST", body: { title: "t", ...(workspaceId ? { workspaceId } : {}) } }));
    assert.equal(res.status, 201);
    return (await res.json() as { id: string }).id;
  };
  const startAs = (body: Record<string, unknown>) => startRoute.POST(scoped("/api/sessions", { method: "POST", body }));
  const code = async (res: Response) => [res.status, (await res.json() as { code?: string }).code];

  const t = await mkChat("ws-a");
  assert.deepEqual(await code(await startAs({ threadId: t, harness: "shell", workspaceId: "ws-a" })), [403, "shell_not_allowed"]);
  assert.deepEqual(await code(await startAs({ threadId: t, harness: "claude", workspaceId: "ws-b" })), [400, "workspace_mismatch"]);
  assert.deepEqual(await code(await startAs({ threadId: await mkChat(null), harness: "claude" })), [400, "workspace_required"]);
  for (const [field, value] of [["orchestratorThreadId", "o-1"], ["taskId", "task-1"], ["roleLabel", "r"], ["agentId", "acme"], ["expectedMinutes", 5]] as const) {
    assert.deepEqual(await code(await startAs({ threadId: t, harness: "claude", [field]: value })), [400, "field_not_allowed"], field);
  }
  for (const [field, value] of [["orchestratorThreadId", "o-1"], ["taskId", "task-1"], ["roleLabel", "r"], ["agentId", "acme"], ["expectedMinutes", 5]] as const) {
    const res = await threadsRoute.POST(scoped("/api/threads", { method: "POST", body: { title: "t", workspaceId: "ws-a", [field]: value } }));
    assert.deepEqual(await code(res), [400, "field_not_allowed"], field);
  }
  assert.equal((db.prepare("SELECT COUNT(*) n FROM agent_sessions WHERE thread_id = ?").get(t) as { n: number }).n, 0, "nothing started");
  // Omitting workspaceId uses the chat's own; that start goes through.
  assert.equal((await startAs({ threadId: t, harness: "claude" })).status, 201);

  // The idempotent retry hands back the id only; an unscoped key still gets the row.
  const retry = await threadsRoute.POST(scoped("/api/threads", { method: "POST", body: { id: t, title: "t" } }));
  assert.equal(retry.status, 409);
  assert.deepEqual(await retry.json(), { id: t });
  assert.equal((await (await threadsRoute.POST(req(1, "/api/threads", { method: "POST", body: { id: t, title: "t" } }))).json()).user_id, 1);

  // A shell the same admin started elsewhere can't be typed into with the key; an unscoped key still can.
  const sh = createThread({ userId: 1, title: "t", workspaceId: "ws-a" }).id;
  assert.equal((await startRoute.POST(req(1, "/api/sessions", { method: "POST", body: { threadId: sh, harness: "shell", workspaceId: "ws-a" } }))).status, 201);
  db.prepare("UPDATE agent_sessions SET pending_prompt = NULL WHERE thread_id = ?").run(sh);
  assert.deepEqual(await code(await promptRoute.POST(scoped(`/api/sessions/${sh}/prompt`, { method: "POST", body: { text: "ls" } }), params({ threadId: sh }))), [403, "shell_not_allowed"]);
  assert.equal((await promptRoute.POST(req(1, `/api/sessions/${sh}/prompt`, { method: "POST", body: { text: "ls" } }), params({ threadId: sh }))).status, 200);
});

test("sessions:start: a prompt never falls back to running text in the shell an exited agent left", async () => {
  const t = createThread({ userId: 1, title: "t", workspaceId: "ws-a" }).id;
  assert.equal((await startRoute.POST(scoped("/api/sessions", { method: "POST", body: { threadId: t, harness: "claude" } }))).status, 201);
  db.prepare("UPDATE agent_sessions SET pending_prompt = NULL WHERE thread_id = ?").run(t);
  const paneId = (db.prepare("SELECT pane_id FROM agent_sessions WHERE thread_id = ?").get(t) as { pane_id: string }).pane_id;
  const send = (as: "key" | "admin", text: string) => promptRoute.POST(as === "key"
    ? scoped(`/api/sessions/${t}/prompt`, { method: "POST", body: { text } })
    : req(1, `/api/sessions/${t}/prompt`, { method: "POST", body: { text } }), params({ threadId: t }));
  const ran = () => did(sockA, "pane", "run");
  const code = async (res: Response) => [res.status, (await res.json() as { code?: string }).code];

  // The agent exited: herdr reports no agent on the pane.
  agentRunning(sockA, null);
  assert.deepEqual(await code(await send("key", "rm -rf ~")), [409, "no_agent"]);
  assert.equal(ran(), false);
  // herdr still lists an agent, but `agent prompt` finds none.
  agentRunning(sockA);
  const st = JSON.parse(readFileSync(`${sockA}.json`, "utf8"));
  writeFileSync(`${sockA}.json`, JSON.stringify({ ...st, agent_not_found: [paneId] }));
  assert.deepEqual(await code(await send("key", "rm -rf ~")), [409, "no_agent"]);
  assert.equal(ran(), false);
  // Other callers keep the fallback, as before.
  assert.equal((await send("admin", "echo hi")).status, 200);
  assert.equal(ran(), true);
});

test("isShellLikeHarness: any falsy kind, as the launcher reads it; agents aren't", () => {
  const catalog = [{ id: "claude", kind: "claude" }, { id: "shell", kind: null }, { id: "blank", kind: "" }, { id: "nokind" }];
  assert.deepEqual(["claude", "shell", "blank", "nokind", "nope"].map((h) => guard.isShellLikeHarness(h, catalog)), [false, true, true, true, false]);
  assert.equal(guard.isShellLikeHarness("shell", []), true, "an uncatalogued 'shell' still counts");
});

// ── terminal ─────────────────────────────────────────────────────

test("terminal routing: admin on the default server keeps the PTY; other servers and non-admins get a herdr shell pane", async () => {
  assert.equal(terminal.terminalMode(ws("ws-a"), true), "pty");
  assert.equal(terminal.terminalMode(ws("ws-b"), true), "pane");
  assert.equal(terminal.terminalMode(ws("ws-a"), false), "pane");

  assert.deepEqual(await (await terminalRoute.GET(req(1, "/api/workspaces/ws-a/terminal"), params({ id: "ws-a" }))).json(), { mode: "pty" });
  assert.equal(calls(sockA).length, 0);

  const first = await terminalRoute.GET(req(8, "/api/workspaces/ws-b/terminal"), params({ id: "ws-b" }));
  assert.equal(first.status, 200, await first.clone().text());
  assert.equal((await first.json()).mode, "pane");
  assert.equal(calls(sockA).length, 0, "nothing on the default server");
  const created = calls(sockB).filter((c) => (c[0] === "tab" || c[0] === "workspace") && c[1] === "create");
  assert.equal(created.length, 1);
  assert.equal(created[0][created[0].indexOf("--cwd") + 1], projB, "starts in the workspace folder");
  assert.ok(!calls(sockB).some((c) => c[0] === "agent"), "a plain shell, no harness");

  // Reused while alive, for the same user.
  await terminalRoute.GET(req(8, "/api/workspaces/ws-b/terminal"), params({ id: "ws-b" }));
  assert.equal(calls(sockB).filter((c) => (c[0] === "tab" || c[0] === "workspace") && c[1] === "create").length, 1);
  const post = await terminalRoute.POST(req(8, "/api/workspaces/ws-b/terminal", { method: "POST", body: { input: [{ text: "ls" }, "Enter"] } }), params({ id: "ws-b" }));
  assert.equal(post.status, 200, await post.clone().text());
  assert.ok(did(sockB, "pane", "send-text") || did(sockB, "pane", "send-keys"));

  // Gone: a new one.
  const st = JSON.parse(readFileSync(`${sockB}.json`, "utf8"));
  st.panes = []; st.tabs = [];
  writeFileSync(`${sockB}.json`, JSON.stringify(st));
  await terminalRoute.GET(req(8, "/api/workspaces/ws-b/terminal"), params({ id: "ws-b" }));
  assert.equal(calls(sockB).filter((c) => (c[0] === "tab" || c[0] === "workspace") && c[1] === "create").length, 2);

  // An admin's own pane on the other server; unlisted users get nothing.
  assert.equal((await (await terminalRoute.GET(req(1, "/api/workspaces/ws-b/terminal"), params({ id: "ws-b" }))).json()).mode, "pane");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM workspace_terminals WHERE workspace_id = 'ws-b'").get() as { n: number }).n, 2);
  assert.equal((await terminalRoute.GET(req(9, "/api/workspaces/ws-b/terminal"), params({ id: "ws-b" }))).status, 404);
  assert.equal((await terminalRoute.GET(req(8, "/api/workspaces/ws-a/terminal"), params({ id: "ws-a" }))).status, 404);
});

// ── files as another user ────────────────────────────────────────

test("files on a runAs server go through sudo -n -u <user> <helper>", async () => {
  assert.deepEqual(runas.workspaceRunAs(ws("ws-b")), { user: "botley", helper, server: "botley" });
  assert.equal(runas.workspaceRunAs(ws("ws-a")), null);

  const list = await filesRoute.GET(req(8, "/api/workspaces/ws-b/files?path="), params({ id: "ws-b" }));
  assert.equal(list.status, 200);
  const names = ((await list.json()) as { entries: Array<{ name: string }> }).entries.map((e) => e.name);
  assert.ok(names.includes("notes.md"));
  const sudo = readFileSync(process.env.FAKE_SUDO_LOG!, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
  assert.deepEqual(sudo[0].slice(0, 5), ["-n", "-u", "botley", helper, "list"]);

  assert.ok(!names.some((n) => n.startsWith(".")), "dotfiles aren't listed");
  const entries = ((await (await filesRoute.GET(req(8, "/api/workspaces/ws-b/files?path="), params({ id: "ws-b" }))).json()) as { entries: Array<{ name: string; type: string }> }).entries;
  assert.equal(entries.find((e) => e.name === "docs-link")?.type, "directory", "a symlinked folder inside lists as a folder");
  assert.equal((await filesRoute.GET(req(8, "/api/workspaces/ws-b/files?path=docs-link"), params({ id: "ws-b" }))).status, 200);

  const svgPath = "pic.svg";
  writeFileSync(join(projB, svgPath), "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
  const raw = await filesRoute.GET(req(8, `/api/workspaces/ws-b/files?path=${svgPath}&raw=1`), params({ id: "ws-b" }));
  assert.equal(raw.status, 200);
  assert.equal(raw.headers.get("content-security-policy"), "sandbox");
  writeFileSync(join(projA, "x.svg"), "<svg/>");
  assert.equal((await filesRoute.GET(req(1, "/api/workspaces/ws-a/files?path=x.svg&raw=1"), params({ id: "ws-a" }))).headers.get("content-security-policy"), "sandbox", "the service-user raw path too");

  const read = await filesRoute.GET(req(8, "/api/workspaces/ws-b/files?path=notes.md&read=1"), params({ id: "ws-b" }));
  assert.equal((await read.json()).content, "hello from botley");
  const put = await filesRoute.PUT(req(8, "/api/workspaces/ws-b/files", { method: "PUT", body: { path: "new/dir/a.txt", content: "written" } }), params({ id: "ws-b" }));
  assert.equal(put.status, 200, await put.clone().text());
  assert.equal(readFileSync(join(projB, "new/dir/a.txt"), "utf8"), "written");
  const versions = await (await filesRoute.GET(req(8, "/api/workspaces/ws-b/files?versions=new/dir/a.txt"), params({ id: "ws-b" }))).json() as { versions: unknown[] };
  assert.equal(versions.versions.length, 1);

  for (const path of ["../outside/secret.txt", "escape/secret.txt", "secret-link.txt"]) {
    const res = await filesRoute.GET(req(8, `/api/workspaces/ws-b/files?path=${encodeURIComponent(path)}&read=1`), params({ id: "ws-b" }));
    assert.equal(res.status, 400, path);
    assert.match((await res.json()).error, /escapes workspace/);
  }
  for (const path of [".ssh/authorized_keys", ".bashrc", "keys/authorized_keys", "docs/../.bashrc"]) {
    const res = await filesRoute.GET(req(8, `/api/workspaces/ws-b/files?path=${encodeURIComponent(path)}&read=1`), params({ id: "ws-b" }));
    assert.equal(res.status, 400, path);
    assert.match((await res.json()).error, /Dotfiles are off limits/, path);
  }
  for (const path of [".ssh/authorized_keys", ".bashrc", "keys/authorized_keys", ".claude/settings.json"]) {
    const res = await filesRoute.PUT(req(8, "/api/workspaces/ws-b/files", { method: "PUT", body: { path, content: "pwned" } }), params({ id: "ws-b" }));
    assert.equal(res.status, 400, path);
  }
  assert.equal(readFileSync(join(projB, ".ssh", "authorized_keys"), "utf8"), "ssh-ed25519 KEY");
  assert.equal(readFileSync(join(projB, ".bashrc"), "utf8"), "# rc");
  const out = await filesRoute.PUT(req(8, "/api/workspaces/ws-b/files", { method: "PUT", body: { path: "escape/pwn.txt", content: "x" } }), params({ id: "ws-b" }));
  assert.equal(out.status, 400);
  assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "top secret");

  assert.equal((await filesRoute.GET(req(9, "/api/workspaces/ws-b/files?path="), params({ id: "ws-b" }))).status, 404);
  assert.equal((await filesRoute.GET(req(8, "/api/workspaces/ws-a/files?path="), params({ id: "ws-a" }))).status, 404);
});

test("fake sudo only under NODE_ENV=test", () => {
  assert.equal(runas.sudoCommand().cmd, process.env.STRANGER_AGENTS_SUDO);
  (process.env as Record<string, string>).NODE_ENV = "production";
  try {
    const real = runas.sudoCommand();
    assert.equal(real.cmd, "sudo");
    assert.deepEqual(Object.keys(real.env), ["PATH"]);
  } finally {
    (process.env as Record<string, string>).NODE_ENV = "test";
  }
});

test("helper: only allowlisted roots, from a file only its owner can write", async () => {
  const { spawnSync } = await import("node:child_process");
  const { chmodSync } = await import("node:fs");
  const run = (args: string[], env: Record<string, string | undefined> = {}) => spawnSync(process.execPath, [helper, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
  assert.equal(run(["list", projB, ""]).status, 0);
  const notListed = run(["list", projA, ""]);
  assert.notEqual(notListed.status, 0);
  assert.match(JSON.parse(notListed.stderr).error, /allowed roots/);
  assert.match(JSON.parse(run(["list", outside, ""]).stderr).error, /allowed roots/);
  assert.match(JSON.parse(run(["list", projB, ""], { WORKSPACE_FILES_HELPER_ROOTS: join(tmp, "etc", "missing") }).stderr).error, /missing/);
  chmodSync(rootsFile, 0o664);
  try {
    assert.match(JSON.parse(run(["list", projB, ""]).stderr).error, /writable by root only/, "group-writable list is refused");
  } finally {
    chmodSync(rootsFile, 0o644);
  }
  // The test override is ignored under sudo (SUDO_UID) and outside NODE_ENV=test: the real /etc file is used
  // (missing on CI, or rejecting temp projB on hosts where /etc/stranger-agents/workspace-roots exists).
  for (const env of [{ SUDO_UID: "1000" }, { NODE_ENV: "production" }]) {
    const r = run(["list", projB, ""], env);
    assert.notEqual(r.status, 0);
    assert.match(JSON.parse(r.stderr).error, /\/etc\/stranger-agents\/workspace-roots|allowed roots/);
  }
});

test("helper: confined to the root (.., absolute, symlinks out, symlinked parents, final symlinks, dotfiles)", async () => {
  const { spawnSync } = await import("node:child_process");
  const run = (args: string[], input?: string) => spawnSync(process.execPath, [helper, ...args], { input: input ?? "", encoding: "utf8" });
  const ok = run(["read", projB, "notes.md"]);
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout.split("\n").slice(1).join("\n"), "hello from botley");
  assert.match(JSON.parse(ok.stdout.split("\n")[0]).truncated.toString(), /false/);
  for (const [op, path] of [["read", "../outside/secret.txt"], ["read", "escape/secret.txt"], ["read", "secret-link.txt"], ["list", "escape"], ["stat", "escape"], ["read", "a/../../outside/secret.txt"]]) {
    const r = run([op, projB, path]);
    assert.notEqual(r.status, 0, `${op} ${path}`);
    assert.match(JSON.parse(r.stderr).error, /escapes workspace/, `${op} ${path}`);
  }
  assert.equal(run(["read", projB, "/notes.md"]).status, 0, "a leading slash is relative to the root, as in the app");
  assert.notEqual(run(["write", projB, "escape/x.txt"], "x").status, 0);
  const finalLink = run(["write", projB, "secret-link.txt"], "x");
  assert.notEqual(finalLink.status, 0);
  assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "top secret");
  assert.notEqual(run(["read", "relative/root", "x"]).status, 0, "root must be absolute");
  assert.notEqual(run(["exec", projB, "x"]).status, 0, "unknown op");
  for (const [op, path] of [["read", ".bashrc"], ["read", ".ssh/authorized_keys"], ["list", ".ssh"], ["stat", ".ssh"], ["read", "keys/authorized_keys"], ["list", "keys"]]) {
    const r = run([op, projB, path]);
    assert.notEqual(r.status, 0, `${op} ${path}`);
    assert.match(JSON.parse(r.stderr).error, /Dotfiles are off limits/, `${op} ${path}`);
  }
  assert.notEqual(run(["write", projB, ".bashrc"], "x").status, 0);
  assert.notEqual(run(["write", projB, "new/.hidden/x"], "x").status, 0);
  assert.equal(readFileSync(join(projB, ".bashrc"), "utf8"), "# rc");
  const listing = JSON.parse(run(["list", projB, ""]).stdout) as Array<{ name: string; size: number | null }>;
  assert.equal(listing.find((e) => e.name === "secret-link.txt")?.size, null, "a symlink out isn't followed for its size");
  mkdirSync(join(projB, "node_modules"), { recursive: true });
  assert.ok(!(JSON.parse(run(["list", projB, ""]).stdout) as Array<{ name: string }>).some((e) => e.name === "node_modules"), "same hidden names as the app");
});
