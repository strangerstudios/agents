// Claude Code sessions on each person's own Claude login (lib/sessions/harness-login.ts),
// and `sessions.allUsers` (every signed-in user, same runAs-server rule as `sessions.users`).
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "session-claude-login-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.CLAUDE_PROJECTS_DIR = join(tmp, "claude-default");
process.env.HERDR_BIN = fileURLToPath(new URL("./fixtures/fake-herdr.mjs", import.meta.url));
// These tests rewrite the fake herdr's state between calls and expect the next snapshot to see it.
process.env.HERDR_SNAPSHOT_CACHE_MS = "0";
process.env.HERDR_START_SETTLE_MS = "0";
process.env.FAKE_HERDR_BY_SOCKET = "1";
process.env.STRANGER_AGENTS_FEATURES = "sessions,sessions.claude_account";
process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY = "1";
process.env.STRANGER_AGENTS_SECRET_KEY = randomBytes(32).toString("base64");
(process.env as Record<string, string>).NODE_ENV = "test";
const sockA = join(tmp, "default.sock");
const sockB = join(tmp, "botley.sock");
process.env.HERDR_SOCKET = sockA;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const projA = join(tmp, "proj-a");
const projB = join(tmp, "proj-b");
for (const d of [projA, projB, join(tmp, "config")]) mkdirSync(d, { recursive: true });
writeFileSync(join(tmp, "config", "sessions.json"), JSON.stringify({
  harnesses: [
    { id: "claude", label: "Claude Code", kind: "claude", models: [], args: [], skipPermissionsArgs: ["--dangerously-skip-permissions"] },
    { id: "shell", label: "Shell", kind: null, models: [] },
  ],
  servers: { botley: { socket: sockB, claudeProjectsDir: join(tmp, "claude-botley"), defaultCwd: projB, runAs: "botley", fileHelper: join(repo, "bin", "workspace-files-helper.mjs") } },
}));
process.chdir(tmp);

const cfg = await import("../lib/sessions/workspace-config" + ".ts");
const login = await import("../lib/sessions/harness-login" + ".ts");
const account = await import("../lib/claude-account" + ".ts");
const { getDb, createThread, insertApiKey } = await import("../lib/db" + ".ts");
const { hashApiKey } = await import("../lib/api-auth" + ".ts");
const startRoute = await import("../app/api/sessions/route" + ".ts");
const wsRoute = await import("../app/api/workspaces/[id]/route" + ".ts");
after(() => rmSync(tmp, { recursive: true, force: true }));

const db = getDb();
const user = (id: number, email: string, role: string) => {
  db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, ?)").run(id, email, email.split("@")[0], role);
  insertApiKey({ id: `k${id}`, userId: id, name: "t", keyHash: hashApiKey(`fg_key${id}`), keyPrefix: "fg_key" });
};
user(1, "admin@example.com", "admin");
user(8, "member@example.com", "member");
user(9, "other@example.com", "member");
const harnesses = [{ id: "claude" }, { id: "shell" }];
const addWs = db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES (?, ?, 'linked', ?, ?, 'ready', ?, 1)");
addWs.run("ws-all", "Botley Everyone", projB, "botley", JSON.stringify({ sessions: { harnesses, server: "botley", allUsers: true } }));
addWs.run("ws-dflt", "Default Everyone", projA, "acme", JSON.stringify({ sessions: { harnesses, allUsers: true } }));
const ws = (id: string) => db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as Parameters<typeof cfg.readSessionsConfig>[0];

const TOKEN_8 = `sk-ant-oat01-${"m8".repeat(30)}`;
const TOKEN_1 = `sk-ant-oat01-${"a1".repeat(30)}`;

function serverState(sock: string) {
  writeFileSync(`${sock}.json`, JSON.stringify({ seq: 100, workspaces: [{ workspace_id: "w1", label: "main", number: 1 }], tabs: [], panes: [] }));
  writeFileSync(`${sock}.log`, "");
}
const calls = (sock: string) => readFileSync(`${sock}.log`, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
const createCalls = (sock: string) => calls(sock).filter((c) => (c[0] === "tab" || c[0] === "workspace") && c[1] === "create");
const envOf = (c: string[]) => c.flatMap((a, i) => (c[i - 1] === "--env" ? [a] : []));

beforeEach(() => {
  db.prepare("DELETE FROM agent_sessions").run();
  db.prepare("DELETE FROM user_plugin_secrets").run();
  serverState(sockA);
  serverState(sockB);
});

const req = (uid: number, url: string, init: { method?: string; body?: unknown } = {}) => new Request(`http://x${url}`, {
  method: init.method ?? "GET",
  headers: { authorization: `Bearer fg_key${uid}`, "content-type": "application/json" },
  body: init.body === undefined ? undefined : JSON.stringify(init.body),
});
const start = (uid: number, harness: string, workspaceId: string) => {
  const threadId = createThread({ userId: uid, title: "t", workspaceId }).id;
  return startRoute.POST(req(uid, "/api/sessions", { method: "POST", body: { threadId, harness, workspaceId } }));
};

// ── harnessLoginEnv (pure) ──

test("harnessLoginEnv: the caller's token for Claude Code only", () => {
  const deps = { enabled: () => true, token: (id: number) => (id === 8 ? TOKEN_8 : null) };
  assert.deepEqual(login.harnessLoginEnv("claude", { userId: 8 }, deps), { CLAUDE_CODE_OAUTH_TOKEN: TOKEN_8, ANTHROPIC_API_KEY: "" });
  assert.deepEqual(login.harnessLoginEnv("codex", { userId: 8 }, deps), {});
  assert.deepEqual(login.harnessLoginEnv(null, { userId: 9 }, deps), {}, "a shell needs no login");
  assert.throws(() => login.harnessLoginEnv("claude", { userId: 9 }, deps), /Connect your Claude account/);
  assert.deepEqual(login.harnessLoginEnv("claude", { userId: 9 }, { ...deps, enabled: () => false }), {}, "flag off: unchanged behavior");
  assert.deepEqual(login.harnessLoginEnv("claude", null, deps), {});
});

// ── start route ──

test("a member without a Claude login can't start Claude Code, and nothing is created", async () => {
  const res = await start(8, "claude", "ws-all");
  assert.equal(res.status, 409);
  assert.equal((await res.json()).code, "claude_account_required");
  assert.equal(createCalls(sockB).length, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM agent_sessions").get().n, 0);
});

test("a member's Claude Code pane gets their own token; a shell gets none", async () => {
  account.saveClaudeAccountToken(8, TOKEN_8);
  account.saveClaudeAccountToken(9, `sk-ant-oat01-${"o9".repeat(30)}`);
  const res = await start(8, "claude", "ws-all");
  assert.equal(res.status, 201, await res.clone().text());
  const [create] = createCalls(sockB);
  assert.deepEqual(envOf(create), [`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_8}`, "ANTHROPIC_API_KEY="]);
  serverState(sockB);
  // Members get the workspace's default harness, so the shell case runs as an admin.
  assert.equal((await start(1, "shell", "ws-all")).status, 201);
  assert.deepEqual(envOf(createCalls(sockB)[0]), []);
});

test("admins need their own token too: no fallback to the server's login", async () => {
  const refused = await start(1, "claude", "ws-all");
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, "claude_account_required");
  assert.equal(createCalls(sockB).length, 0);
  account.saveClaudeAccountToken(1, TOKEN_1);
  assert.equal((await start(1, "claude", "ws-all")).status, 201);
  assert.deepEqual(envOf(createCalls(sockB)[0]), [`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_1}`, "ANTHROPIC_API_KEY="]);
});

test("a sessions:start key resolves to its admin's own Claude login, like the browser", async () => {
  insertApiKey({ id: "ks1", userId: 1, name: "phone", keyHash: hashApiKey("fg_start1"), keyPrefix: "fg_start", scopes: ["sessions:start"] });
  const startScoped = () => {
    const threadId = createThread({ userId: 1, title: "t", workspaceId: "ws-all" }).id;
    return startRoute.POST(new Request("http://x/api/sessions", {
      method: "POST",
      headers: { authorization: "Bearer fg_start1", "content-type": "application/json" },
      body: JSON.stringify({ threadId, harness: "claude", workspaceId: "ws-all" }),
    }));
  };
  const refused = await startScoped();
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, "claude_account_required");
  assert.equal(createCalls(sockB).length, 0);
  account.saveClaudeAccountToken(1, TOKEN_1);
  const res = await startScoped();
  assert.equal(res.status, 201, await res.clone().text());
  assert.deepEqual(envOf(createCalls(sockB)[0]), [`CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_1}`, "ANTHROPIC_API_KEY="]);
});

test("a failed tab create never echoes the token back", async () => {
  account.saveClaudeAccountToken(8, TOKEN_8);
  const st = JSON.parse(readFileSync(`${sockB}.json`, "utf8"));
  writeFileSync(`${sockB}.json`, JSON.stringify({ ...st, fail: ["tab create", "workspace create"] }));
  const res = await start(8, "claude", "ws-all");
  const text = await res.text();
  assert.ok(res.status >= 400, text);
  assert.ok(!text.includes(TOKEN_8) && !text.includes("sk-ant-oat01"), `token leaked: ${text.slice(0, 300)}`);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM agent_sessions WHERE pane_id != ''").get().n, 0);
});

test("redactEnvArgs hides env values and Claude tokens", async () => {
  const { redactEnvArgs } = await import("../lib/sessions/herdr.js");
  const s = redactEnvArgs(`Command failed: herdr tab create --env CLAUDE_CODE_OAUTH_TOKEN=${TOKEN_8} --env ANTHROPIC_API_KEY= --no-focus; saw ${TOKEN_1}`);
  assert.ok(!s.includes(TOKEN_8) && !s.includes(TOKEN_1), s);
  assert.match(s, /CLAUDE_CODE_OAUTH_TOKEN=\*\*\*/);
});

// ── sessions.allUsers ──

test("allUsers: every non-admin on a runAs server, nobody on a server that acts as the service user", () => {
  assert.equal(cfg.readSessionsConfig(ws("ws-all")).allUsers, true);
  assert.equal(cfg.canUseWorkspaceSessions(ws("ws-all"), { userId: 9, isAdmin: false }, ["botley"]), true);
  assert.equal(cfg.canUseWorkspaceSessions(ws("ws-dflt"), { userId: 9, isAdmin: false }, ["botley"]), false);
  assert.equal(cfg.canUseWorkspaceSessions(ws("ws-all"), { userId: 9, isAdmin: false }, []), false, "runAs removed");
  const catalog = [{ id: "claude", label: "Claude Code", kind: "claude", models: [] }];
  assert.equal(cfg.normalizeSessionsConfig({ harnesses: [{ id: "claude" }], server: "botley", allUsers: true }, catalog, ["botley"], [8], ["botley"]).allUsers, true);
  assert.throws(() => cfg.normalizeSessionsConfig({ harnesses: [{ id: "claude" }], allUsers: true }, catalog, ["botley"], [8], ["botley"]), /open to everyone/);
  assert.throws(() => cfg.normalizeSessionsConfig({ harnesses: [{ id: "claude" }], server: "botley", allUsers: "yes" }, catalog, ["botley"], [8], ["botley"]), /true or false/);
});

test("PATCH workspace: admins open a runAs workspace to everyone; members can't", async () => {
  const body = { sessions: { harnesses, server: "botley", allUsers: true } };
  assert.equal((await wsRoute.PATCH(req(8, "/api/workspaces/ws-all", { method: "PATCH", body }), { params: Promise.resolve({ id: "ws-all" }) })).status, 403);
  const res = await wsRoute.PATCH(req(1, "/api/workspaces/ws-all", { method: "PATCH", body }), { params: Promise.resolve({ id: "ws-all" }) });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(cfg.readSessionsConfig(ws("ws-all")).allUsers, true);
});

test("unticking Everyone closes members' Terminal shells, not admins'", async () => {
  const add = db.prepare("INSERT INTO workspace_terminals (workspace_id, user_id, herdr_server, pane_id, terminal_id) VALUES ('ws-all', ?, 'botley', ?, NULL)");
  add.run(9, "w1:p9");
  add.run(1, "w1:p1");
  try {
    const res = await wsRoute.PATCH(req(1, "/api/workspaces/ws-all", { method: "PATCH", body: { sessions: { harnesses, server: "botley" } } }), { params: Promise.resolve({ id: "ws-all" }) });
    assert.equal(res.status, 200, await res.clone().text());
    const left = (db.prepare("SELECT user_id FROM workspace_terminals WHERE workspace_id = 'ws-all'").all() as Array<{ user_id: number }>).map((r) => r.user_id);
    assert.deepEqual(left, [1]);
  } finally {
    db.prepare("DELETE FROM workspace_terminals").run();
    db.prepare("UPDATE workspaces SET meta = ? WHERE id = 'ws-all'").run(JSON.stringify({ sessions: { harnesses, server: "botley", allUsers: true } }));
  }
});
