// Adopting running herdr panes as session chats, against a fake herdr (test/fixtures/fake-herdr.mjs).
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type * as ServiceModule from "../lib/sessions/service";

const tmp = mkdtempSync(join(tmpdir(), "adopt-"));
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
// The harness catalog is read from ./config/sessions.json; give Claude a fixed model list.
mkdirSync(join(tmp, "config"), { recursive: true });
writeFileSync(join(tmp, "config", "sessions.json"), JSON.stringify({ harnesses: [
  { id: "claude", label: "Claude Code", kind: "claude", default: "acme-big", models: [{ id: "acme-big", label: "Big" }, { id: "acme-small", label: "Small" }], args: ["--model", "{model}"] },
  { id: "shell", label: "Shell", kind: null, models: [] },
] }));
process.chdir(tmp);

const svc: typeof ServiceModule = await import("../lib/sessions/service" + ".ts");
const { getDb, getThread } = await import("../lib/db" + ".ts");
after(() => rmSync(tmp, { recursive: true, force: true }));

const root = join(tmp, "proj");
mkdirSync(join(root, "sub"), { recursive: true });
const db = getDb();
db.prepare("INSERT OR IGNORE INTO users (id, email, role) VALUES (1, 'a@example.com', 'admin'), (2, 'b@example.com', 'admin')").run();
const addWs = db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES (?, ?, 'linked', ?, ?, 'ready', ?, 1)");
const claudeOnly = JSON.stringify({ sessions: { harnesses: [{ id: "claude" }] } });
addWs.run("ws-a", "Botley Claude", root, "botley", claudeOnly);
addWs.run("ws-unbound", "Loose", join(root, "sub"), null, claudeOnly);
const ws = (id: string) => db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as Parameters<typeof svc.adoptPane>[0]["workspace"];

type Pane = { pane_id: string; workspace_id: string; tab_id: string; agent: string | null; agent_status: string; cwd: string; terminal_id: string; terminal_title?: string; revision: number };
function herdrState(panes: Pane[], extra: Record<string, unknown> = {}) {
  const workspaces = [{ workspace_id: "w1", label: "phone", number: 1 }];
  const tabs = panes.map((p) => ({ tab_id: p.tab_id, label: "Claude Code", workspace_id: p.workspace_id }));
  writeFileSync(process.env.FAKE_HERDR_STATE!, JSON.stringify({ seq: 100, workspaces, tabs, panes, ...extra }));
  writeFileSync(process.env.FAKE_HERDR_LOG!, "");
}
const phonePane = (n: number, over: Partial<Pane> = {}): Pane => ({
  pane_id: `w1:p${n}`, workspace_id: "w1", tab_id: `w1:t${n}`, agent: "claude", agent_status: "done", cwd: root, terminal_id: `term_${n}`, terminal_title: "Fix the widget", revision: 1, ...over,
});
const state = () => JSON.parse(readFileSync(process.env.FAKE_HERDR_STATE!, "utf8"));
const calls = () => readFileSync(process.env.FAKE_HERDR_LOG!, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);

beforeEach(() => { db.prepare("DELETE FROM agent_sessions").run(); });

test("adopt moves the pane into a new herdr workspace for the workspace, closes the placeholder, and re-adopts idempotently", async () => {
  herdrState([phonePane(1)]);
  const s = await svc.adoptPane({ userId: 1, paneId: "w1:p1" });
  assert.equal(s.adopted, true);
  assert.equal(s.workspace_id, "ws-a");
  assert.equal(s.terminal_id, "term_1");
  assert.notEqual(s.pane_id, "w1:p1", "the pane id changes on a move");
  const created = state().workspaces.find((w: { label: string }) => w.label === "Botley Claude");
  assert.ok(created, "a herdr workspace named after the workspace");
  assert.equal(s.herdr_workspace_id, created.workspace_id);
  assert.ok(s.pane_id.startsWith(`${created.workspace_id}:`));
  assert.equal(state().panes.filter((p: Pane) => p.workspace_id === created.workspace_id).length, 1, "the placeholder shell pane is gone");
  assert.equal(s.model, "acme-big", "no model seen: the harness default");
  assert.equal(s.skip_permissions, null);
  assert.equal(getThread(s.thread_id)?.title, "Fix the widget");

  const again = await svc.adoptPane({ userId: 1, terminalId: "term_1" });
  assert.equal(again.adopted, false);
  assert.equal(again.thread_id, s.thread_id);
  await assert.rejects(() => svc.adoptPane({ userId: 2, terminalId: "term_1" }), (e: { code?: string; status?: number }) => e.code === "session_exists" && e.status === 409);
  await assert.rejects(() => svc.adoptPane({ userId: 1, terminalId: "term_1", workspace: ws("ws-unbound") }), (e: { code?: string }) => e.code === "adopted_elsewhere");
});

test("a second adopt reuses the herdr workspace by id even after it was renamed", async () => {
  herdrState([phonePane(1), phonePane(2)]);
  const first = await svc.adoptPane({ userId: 1, paneId: "w1:p1" });
  const st = state();
  st.workspaces.find((w: { workspace_id: string }) => w.workspace_id === first.herdr_workspace_id).label = "Old name";
  writeFileSync(process.env.FAKE_HERDR_STATE!, JSON.stringify(st));
  writeFileSync(process.env.FAKE_HERDR_LOG!, "");
  const second = await svc.adoptPane({ userId: 1, paneId: "w1:p2" });
  assert.equal(second.herdr_workspace_id, first.herdr_workspace_id);
  assert.equal(state().workspaces.find((w: { workspace_id: string }) => w.workspace_id === first.herdr_workspace_id).label, "Botley Claude", "and put its name back");
  assert.equal(calls().filter((c) => c[0] === "workspace" && c[1] === "create").length, 0);
});

test("concurrent adopts into a workspace with no herdr workspace create it once", async () => {
  herdrState([phonePane(1), phonePane(2)]);
  const [a, b] = await Promise.all([svc.adoptPane({ userId: 1, paneId: "w1:p1" }), svc.adoptPane({ userId: 1, paneId: "w1:p2" })]);
  assert.equal(a.herdr_workspace_id, b.herdr_workspace_id);
  assert.equal(calls().filter((c) => c[0] === "workspace" && c[1] === "create").length, 1);
});

test("move:false leaves the pane where it is and records no herdr workspace", async () => {
  herdrState([phonePane(3)]);
  const s = await svc.adoptPane({ userId: 1, paneId: "w1:p3", move: false });
  assert.equal(s.pane_id, "w1:p3");
  assert.equal(s.herdr_workspace_id, null);
  assert.deepEqual(svc.herdrWorkspacesFor("ws-a"), []);
  assert.equal(calls().filter((c) => c[0] === "pane" && c[1] === "move").length, 0);
});

test("adopt refuses: folder outside the workspace, unbound workspace, no harness, model not allowed", async () => {
  herdrState([phonePane(4, { cwd: tmp }), phonePane(5, { cwd: join(root, "sub") }), phonePane(6, { agent: null }), phonePane(7)]);
  const code = (c: string) => (e: { code?: string }) => e.code === c;
  await assert.rejects(() => svc.adoptPane({ userId: 1, paneId: "w1:p4", workspace: ws("ws-a") }), code("cwd_outside_workspace"));
  await assert.rejects(() => svc.adoptPane({ userId: 1, paneId: "w1:p4" }), code("no_workspace"), "no workspace has that folder");
  await assert.rejects(() => svc.adoptPane({ userId: 1, paneId: "w1:p5", workspace: ws("ws-unbound") }), code("workspace_unbound"));
  await assert.rejects(() => svc.adoptPane({ userId: 1, paneId: "w1:p6" }), code("not_a_harness"));
  await assert.rejects(() => svc.adoptPane({ userId: 1, paneId: "w1:p7", model: "acme-huge" }), code("model_not_allowed"));
  assert.equal(calls().filter((c) => c[0] === "pane" && c[1] === "move").length, 0, "nothing moved before refusing");
  const ok = await svc.adoptPane({ userId: 1, paneId: "w1:p7", model: "acme-small" });
  assert.equal(ok.model, "acme-small");
});

test("a failed move closes the placeholder pane of the new herdr workspace", async () => {
  herdrState([phonePane(8)], { fail: ["pane move"] });
  await assert.rejects(() => svc.adoptPane({ userId: 1, paneId: "w1:p8" }));
  const created = state().workspaces.find((w: { label: string }) => w.label === "Botley Claude");
  assert.ok(created);
  assert.equal(state().panes.filter((p: Pane) => p.workspace_id === created.workspace_id).length, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM agent_sessions").get().n, 0);
});

test("workspace rename: renames the herdr workspace of running sessions; falls back to the old label only when exactly one has it", async () => {
  herdrState([phonePane(9)]);
  const s = await svc.adoptPane({ userId: 1, paneId: "w1:p9" });
  assert.deepEqual(await svc.renameHerdrWorkspaces("ws-a", "Botley Claude", "Botley Code"), [s.herdr_workspace_id]);
  db.prepare("DELETE FROM agent_sessions").run();
  const st = state();
  st.workspaces.push({ workspace_id: "w50", label: "Twin", number: 9 }, { workspace_id: "w51", label: "Twin", number: 10 });
  writeFileSync(process.env.FAKE_HERDR_STATE!, JSON.stringify(st));
  assert.deepEqual(await svc.renameHerdrWorkspaces("ws-a", "Twin", "Solo"), [], "two herdr workspaces share the old name: rename neither");
  assert.deepEqual(await svc.renameHerdrWorkspaces("ws-a", "Botley Code", "Botley Claude"), [s.herdr_workspace_id], "one has it: rename it");
});

test("no `servers` in config/sessions.json: one default server on the env socket, rows record no server", async () => {
  const herdr = await import("../lib/sessions/herdr" + ".js");
  assert.deepEqual(herdr.herdrServerKeys(), ["default"]);
  assert.equal(herdr.herdrServer(null).appPanesFile, join(process.env.DATA_DIR!, "sessions", "herdr-app-panes.json"), "the app-panes file keeps its name");
  herdrState([phonePane(7)]);
  const s = await svc.adoptPane({ userId: 1, paneId: "w1:p7", move: false });
  assert.equal(s.herdr_server, null);
  await assert.rejects(() => svc.adoptPane({ userId: 1, paneId: "w1:p7", server: "botley" }), (e: { code?: string }) => e.code === "unknown_server");
});
