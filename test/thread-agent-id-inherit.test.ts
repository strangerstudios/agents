// Threads bound to an agent workspace or spawned under an orchestrator inherit
// agent_id when the caller omits it, so worker rows show the agent's avatar
// (instead of falling back to a harness letter like "C").
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "thread-agent-inherit-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.STRANGER_AGENTS_FEATURES = "sessions,orchestrator";
(process.env as Record<string, string>).NODE_ENV = "test";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { getDb, createThread, insertApiKey } = await import("../lib/db" + ".ts");
const { hashApiKey } = await import("../lib/api-auth" + ".ts");
const threadsRoute = await import("../app/api/threads/route" + ".ts");

after(() => rmSync(tmp, { recursive: true, force: true }));

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role, invited) VALUES (1, 'admin@example.com', 'Admin', 'admin', 0)").run();
insertApiKey({ id: "k1", userId: 1, name: "t", keyHash: hashApiKey("fg_admin"), keyPrefix: "fg_adm" });

const wsRoot = join(tmp, "ws");
mkdirSync(wsRoot, { recursive: true });
const orchMeta = JSON.stringify({ sessions: { orchestrator: true, harnesses: [{ id: "claude", default: "claude-opus-5-5" }] } });
db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES ('ws-flint', 'Flint Orch', 'linked', ?, 'flint', 'ready', ?, 1)").run(wsRoot, orchMeta);
db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES ('ws-plain', 'Plain Orch', 'linked', ?, NULL, 'ready', ?, 1)").run(wsRoot, orchMeta);

const parentOrch = createThread({ userId: 1, title: "Parent Orch", agentId: "flint", workspaceId: "ws-plain" });

function postThread(body: Record<string, unknown>) {
  return threadsRoute.POST(new Request("http://localhost/api/threads", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer fg_admin" },
    body: JSON.stringify(body),
  }));
}

test("POST /api/threads inherits agent_id from workspace when omitted", async () => {
  const res = await postThread({ title: "Claude worker", workspaceId: "ws-flint" });
  assert.equal(res.status, 201);
  const created = await res.json();
  assert.equal(created.agent_id, "flint");
});

test("POST /api/threads inherits agent_id from parent orchestrator when workspace has none", async () => {
  const res = await postThread({ title: "Orch child", workspaceId: "ws-plain", orchestratorThreadId: parentOrch.id });
  assert.equal(res.status, 201);
  const created = await res.json();
  assert.equal(created.agent_id, "flint");
});

test("POST /api/threads keeps explicit agentId and stays null when unbound", async () => {
  const explicit = await (await postThread({ title: "Explicit", workspaceId: "ws-flint", agentId: "dora" })).json();
  assert.equal(explicit.agent_id, "dora");

  const unbound = await (await postThread({ title: "Plain chat", agentId: null, workspaceId: null })).json();
  assert.equal(unbound.agent_id, null);
});
