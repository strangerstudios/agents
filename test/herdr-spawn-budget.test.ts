// How many herdr processes the session watcher spawns, and the guards on the caches that keep that number down.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type * as HerdrModule from "../lib/sessions/herdr";
import type * as WatcherModule from "../lib/sessions/watcher";
import type * as ServiceModule from "../lib/sessions/service";

const tmp = mkdtempSync(join(tmpdir(), "herdr-budget-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.CLAUDE_PROJECTS_DIR = join(tmp, "claude-projects");
process.env.HERDR_BIN = fileURLToPath(new URL("./fixtures/fake-herdr.mjs", import.meta.url));
process.env.HERDR_START_SETTLE_MS = "0";
process.env.FAKE_HERDR_BY_SOCKET = "1";
const sock = join(tmp, "herdr.sock");
process.env.HERDR_SOCKET = sock;
register("../scripts/test-ts-loader.mjs", import.meta.url);
const proj = join(tmp, "proj");
mkdirSync(proj, { recursive: true });
process.chdir(tmp);

const herdr: typeof HerdrModule = await import("../lib/sessions/herdr" + ".js");
const watcher: typeof WatcherModule = await import("../lib/sessions/watcher" + ".ts");
const svc: typeof ServiceModule = await import("../lib/sessions/service" + ".ts");
const { getDb, createThread } = await import("../lib/db" + ".ts");
after(() => rmSync(tmp, { recursive: true, force: true }));

const db = getDb();
db.prepare("INSERT OR IGNORE INTO users (id, email, role) VALUES (1, 'a@example.com', 'admin')").run();
db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES ('ws', 'Budget', 'linked', ?, 'acme', 'ready', ?, 1)")
  .run(proj, JSON.stringify({ sessions: { harnesses: [{ id: "claude" }, { id: "shell" }] } }));

type Pane = Record<string, unknown> & { pane_id: string; terminal_id: string; agent_session?: { value: string } | null };
const transcriptDir = join(process.env.CLAUDE_PROJECTS_DIR, proj.replace(/[^a-zA-Z0-9]/g, "-"));
mkdirSync(transcriptDir, { recursive: true });
let item = 0;
// One more assistant reply in the pane's Claude session log.
function addReply(p: Pane, text = "Done.") {
  const n = ++item;
  const line = { type: "assistant", uuid: `a${n}`, timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(), message: { role: "assistant", content: [{ type: "text", text }] } };
  appendFileSync(join(transcriptDir, `${p.agent_session!.value}.jsonl`), `${JSON.stringify(line)}\n`);
}
// Ids are unique across tests: the module's per-pane caches outlive one test's state.
let seq = 0;
// A Claude pane as herdr 0.9 reports it: alt screen, so its scrollback never grows. With a session log unless `transcript` is false.
function idlePane(over: Record<string, unknown> = {}, { transcript = true } = {}): Pane {
  const n = ++seq;
  const p: Pane = {
    pane_id: `w1:p${n}`, workspace_id: "w1", tab_id: `w1:t${n}`, agent: "claude", agent_status: "idle", cwd: proj, terminal_id: `term_${n}`, revision: 1,
    agent_session: { agent: "claude", kind: "id", value: `0f0e0d0c-0b0a-4908-8706-${String(n).padStart(12, "0")}` } as Pane["agent_session"],
    scroll: { max_offset_from_bottom: 0, offset_from_bottom: 0, viewport_rows: 40 }, terminal_title: "\u2733 Claude Code", foreground_cwd: proj,
    ...over,
  };
  if (transcript && p.agent_session) addReply(p);
  return p;
}
const DIALOG = "● Bash(rm -rf build)\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n\nEnter to select · ↑/↓ to navigate · Esc to cancel\n";
const claudeInfo = { shell_pid: 0, foreground_process_group_id: 7, foreground_processes: [{ pid: 7, name: "claude", argv: ["claude", "--model", "opus"] }] };
const shellInfo = { shell_pid: 0, foreground_process_group_id: 8, foreground_processes: [{ pid: 8, name: "bash", argv: ["bash"] }] };

function setState(panes: Pane[], extra: Record<string, unknown> = {}) {
  const tabs = panes.map((p) => ({ tab_id: p.tab_id, label: "Claude Code", workspace_id: "w1" }));
  const processInfo = Object.fromEntries(panes.map((p) => [p.pane_id, p.agent ? claudeInfo : shellInfo]));
  const screens = Object.fromEntries(panes.map((p) => [p.pane_id, `● Done with ${p.pane_id}.\n\n────────────\n❯ \n────────────\n`]));
  writeFileSync(`${sock}.json`, JSON.stringify({ seq: 1000, workspaces: [{ workspace_id: "w1", label: "main", number: 1 }], tabs, panes, process_info: processInfo, screens, ...extra }));
}
const state = () => JSON.parse(readFileSync(`${sock}.json`, "utf8"));
const save = (st: unknown) => writeFileSync(`${sock}.json`, JSON.stringify(st));
const calls = () => readFileSync(`${sock}.log`, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
const count = (a: string, b: string) => calls().filter((c) => c[0] === a && c[1] === b).length;
const resetLog = () => writeFileSync(`${sock}.log`, "");

let client = 0;
function sessionRow(p: Pane) {
  const t = createThread({ userId: 1, title: "Session", agentId: "acme", workspaceId: "ws" });
  const row = { thread_id: t.id, pane_id: p.pane_id, terminal_id: p.terminal_id, harness: "claude", cwd: proj, workspace_id: "ws", agent_id: "acme", client_id: `c${++client}` };
  db.prepare(`INSERT INTO agent_sessions (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
}

beforeEach(() => {
  db.prepare("DELETE FROM agent_sessions").run();
  setState([]);
  resetLog();
});

const N = 6;
const TICKS = 10;
const TICK_MS = 2000; // the watcher's interval while someone has the inbox open

test(`watcher: ${TICKS} ticks over ${N} idle panes spawn one snapshot per tick and read each pane once`, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const panes = Array.from({ length: N }, () => idlePane());
  setState(panes);
  for (const p of panes) sessionRow(p);
  resetLog();
  for (let i = 0; i < TICKS; i++) {
    await watcher.pollSessionsOnce();
    t.mock.timers.tick(TICK_MS);
  }
  const got = { snapshot: count("api", "snapshot"), read: count("pane", "read"), processInfo: count("pane", "process-info"), total: calls().length };
  t.diagnostic(`herdr calls over ${TICKS} ticks, ${N} idle panes: ${JSON.stringify(got)}`);
  // On origin/dev: 22 snapshots, 24 process-info (5 s TTL), 30 reads (2.5 s TTL) = 76 calls.
  assert.ok(got.snapshot <= TICKS, `snapshots: ${got.snapshot}`);
  assert.equal(got.processInfo, N, "an idle agent pane's command line is read once");
  assert.equal(got.read, N, "an idle pane whose snapshot entry doesn't move is read once in 18 s");
  assert.ok(got.total <= TICKS + 2 * N, `total: ${got.total}`);
});

test("quiet-pane reuse ends on a status change, a new transcript item, scrolled output, a working pane, and after 30 s", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const [a, b, c, d] = [idlePane(), idlePane(), idlePane({ agent_status: "working" }), idlePane({ scroll: { max_offset_from_bottom: 10 } })];
  setState([a, b, c, d]);
  const list = async () => { await herdr.listPanes({ paneIds: [a.pane_id, b.pane_id, c.pane_id, d.pane_id] }); t.mock.timers.tick(TICK_MS); };
  const reads = (p: Pane) => calls().filter((x) => x[0] === "pane" && x[1] === "read" && x[2] === p.pane_id).length;
  await list();
  await list();
  assert.equal(reads(a), 1);
  assert.equal(reads(c), 1, "a working pane keeps the old 2.5 s reuse");
  await list();
  assert.equal(reads(c), 2, "and is read again after it");
  const st = state();
  st.panes.find((p: Pane) => p.pane_id === a.pane_id).agent_status = "working";
  st.panes.find((p: Pane) => p.pane_id === d.pane_id).scroll.max_offset_from_bottom = 11; // new output scrolled in
  save(st);
  addReply(b, "Another reply.");
  await list();
  assert.equal(reads(a), 2, "herdr's status moved");
  assert.equal(reads(b), 2, "the transcript moved");
  assert.equal(reads(d), 2, "the screen scrolled");
  for (let i = 0; i < 15; i++) await list();
  assert.equal(reads(b), 3, "an unchanged quiet pane is still read every 30 s");
});

test("a dialog on an alt-screen pane while herdr still says idle/done/unknown shows within 2.5 s without a transcript, next poll with one", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (const raw of ["idle", "done", "unknown"]) {
    const bare = idlePane({ agent_status: raw }, { transcript: false });
    const logged = idlePane({ agent_status: raw });
    setState([bare, logged]);
    const status = async () => {
      const { panes } = await herdr.listPanes({ paneIds: [bare.pane_id, logged.pane_id] });
      return panes.map((p) => [p.pane_id, p.agent_status]);
    };
    await status();
    t.mock.timers.tick(TICK_MS);
    await status();
    const st = state();
    st.screens[bare.pane_id] = DIALOG;
    st.screens[logged.pane_id] = DIALOG;
    save(st);
    addReply(logged, "I need to run a command."); // the tool call the dialog asks about
    t.mock.timers.tick(TICK_MS);
    const next = Object.fromEntries(await status());
    assert.equal(next[logged.pane_id], "blocked", `${raw}: a new transcript item ends the reuse`);
    t.mock.timers.tick(TICK_MS);
    const later = Object.fromEntries(await status());
    assert.equal(later[bare.pane_id], "blocked", `${raw}: no transcript, so the old 2.5 s reuse`);
  }
});

test("a pane id taken by a new terminal never serves the old pane's preview", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const old = idlePane();
  setState([old], {});
  const st = state();
  st.screens[old.pane_id] = "● Old pane reply.\n\n────────────\n❯ \n────────────\n";
  save(st);
  assert.equal((await herdr.listPanes({ paneIds: [old.pane_id] })).panes[0].last_line, "● Old pane reply.");
  const reused = { ...idlePane(), pane_id: old.pane_id, tab_id: old.tab_id };
  setState([reused]);
  const st2 = state();
  st2.screens[old.pane_id] = "● New pane reply.\n\n────────────\n❯ \n────────────\n";
  save(st2);
  t.mock.timers.tick(TICK_MS);
  assert.equal((await herdr.listPanes({ paneIds: [old.pane_id] })).panes[0].last_line, "● New pane reply.");
});

test("an agent pane herdr reports as unknown keeps the 2.5 s reuse even with a transcript", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const a = idlePane({ agent_status: "unknown" });
  setState([a]);
  for (let i = 0; i < 3; i++) { await herdr.listPanes({ paneIds: [a.pane_id] }); t.mock.timers.tick(TICK_MS); }
  assert.equal(count("pane", "read"), 2, "read at 0 s and 4 s");
});

test("a failed screen read is not reused for 30 s", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const a = idlePane();
  setState([a], { fail: ["pane read"] });
  await herdr.listPanes({ paneIds: [a.pane_id] });
  t.mock.timers.tick(3000);
  await herdr.listPanes({ paneIds: [a.pane_id] });
  assert.equal(count("pane", "read"), 2);
});

test("process info: 60 s for an agent pane, re-read when its agent session or terminal changes; 5 s for a shell", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const a = idlePane();
  const sh = idlePane({ agent: null, agent_session: null, agent_status: "unknown" });
  setState([a, sh]);
  const infos = (p: Pane) => calls().filter((x) => x[0] === "pane" && x[1] === "process-info" && x[3] === p.pane_id).length;
  await herdr.listPanes({ paneIds: [a.pane_id, sh.pane_id] });
  t.mock.timers.tick(6000);
  await herdr.listPanes({ paneIds: [a.pane_id, sh.pane_id] });
  assert.equal(infos(a), 1);
  assert.equal(infos(sh), 2, "a shell's command changes, so it keeps the 5 s TTL");
  const st = state();
  st.panes.find((p: Pane) => p.pane_id === a.pane_id).agent_session.value = "11111111-2222-4333-8444-555555555555";
  save(st);
  t.mock.timers.tick(1000);
  await herdr.listPanes({ paneIds: [a.pane_id] });
  assert.equal(infos(a), 2, "a new agent session means a new command line may be running");
  t.mock.timers.tick(61_000);
  await herdr.listPanes({ paneIds: [a.pane_id] });
  assert.equal(infos(a), 3);
});

test("snapshot: concurrent callers share one spawn; a mutating call or an error is never served from the cache", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const a = idlePane();
  setState([a]);
  await Promise.all([herdr.snapshot(), herdr.snapshot(), herdr.listPanes({ enrich: false }), herdr.snapshot()]);
  assert.equal(count("api", "snapshot"), 1, "one spawn for four callers");
  await herdr.listPanes({ enrich: false });
  assert.equal(count("api", "snapshot"), 1, "within 500 ms: the shared copy");
  t.mock.timers.tick(500);
  await herdr.listPanes({ enrich: false });
  assert.equal(count("api", "snapshot"), 2, "after 500 ms: a new one");

  await herdr.renameWorkspace("w1", "renamed");
  const snap = await herdr.snapshot() as { workspaces: Array<{ label: string }> };
  assert.equal(count("api", "snapshot"), 3, "a mutating call drops the copy");
  assert.equal(snap.workspaces[0].label, "renamed");

  await herdr.sendKeys(a.pane_id, ["Enter"]).catch(() => {});
  assert.equal(count("api", "snapshot"), 4, "input checks its pane against a fresh snapshot");

  const st = state();
  st.fail = ["api snapshot"];
  save(st);
  await herdr.listPanes({ enrich: false }).then(() => assert.fail("expected the snapshot to fail"), () => {});
  delete st.fail;
  save(st);
  const ok = await herdr.listPanes({ enrich: false });
  assert.equal(ok.panes.length, 1, "a failed snapshot isn't cached");
});

test("snapshot: an in-flight snapshot that started before a mutation is not kept", async () => {
  const a = idlePane();
  setState([a]);
  const early = herdr.snapshot();
  await herdr.renameWorkspace("w1", "after");
  await early;
  const snap = await herdr.snapshot() as { workspaces: Array<{ label: string }> };
  assert.equal(snap.workspaces[0].label, "after");
});

test("service with the snapshot cache on: start, watch, prompt, keys, close, and a closed pane is gone at once", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const thread = createThread({ userId: 1, title: "New chat", agentId: "acme", workspaceId: "ws" });
  const ws = db.prepare("SELECT * FROM workspaces WHERE id = 'ws'").get() as Parameters<typeof svc.startSession>[0]["workspace"];
  const s = await svc.startSession({ threadId: thread.id, harness: "shell", workspace: ws, agentSlug: "acme" });
  assert.ok(state().panes.some((p: Pane) => p.pane_id === s.pane_id), "the new pane is in herdr");
  await watcher.pollSessionsOnce();
  assert.equal(svc.getSession(thread.id)?.closed_at, null, "the watcher sees the pane it just made");
  await svc.promptSession(thread.id, "echo hi");
  assert.ok(calls().some((c) => c[0] === "pane" && c[1] === "run" && c[2] === s.pane_id && c[3] === "echo hi"));
  await svc.sendSessionKeys(thread.id, ["Enter"]);
  assert.ok(calls().some((c) => c[0] === "pane" && c[1] === "send-keys" && c[2] === s.pane_id));
  // The watcher's listing just now, then a close in the same 500 ms: the close and what follows still see live state.
  await watcher.pollSessionsOnce();
  await svc.closeSession(thread.id);
  assert.equal(state().panes.some((p: Pane) => p.pane_id === s.pane_id), false, "closed in herdr");
  assert.ok(svc.getSession(thread.id)?.closed_at);
  await assert.rejects(() => svc.promptSession(thread.id, "again"));
});
