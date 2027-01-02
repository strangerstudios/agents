// Fallbacks when herdr hooks are absent or haven't reported agent_session yet.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type * as HerdrModule from "../lib/sessions/herdr";
import type * as ServiceModule from "../lib/sessions/service";

const tmp = mkdtempSync(join(tmpdir(), "session-fallback-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
const claudeRoot = join(tmp, "claude");
const claudeProjects = join(claudeRoot, "projects");
const claudeSessions = join(claudeRoot, "sessions");
mkdirSync(claudeProjects, { recursive: true });
mkdirSync(claudeSessions, { recursive: true });
process.env.CLAUDE_PROJECTS_DIR = claudeProjects;
process.env.HERDR_BIN = fileURLToPath(new URL("./fixtures/fake-herdr.mjs", import.meta.url));
process.env.HERDR_SNAPSHOT_CACHE_MS = "0";
process.env.FAKE_HERDR_STATE = join(tmp, "herdr.json");
process.env.FAKE_HERDR_LOG = join(tmp, "herdr.log");

register("../scripts/test-ts-loader.mjs", import.meta.url);
mkdirSync(join(tmp, "config"), { recursive: true });
writeFileSync(join(tmp, "config", "sessions.json"), JSON.stringify({
  harnesses: [
    { id: "claude", label: "Claude Code", kind: "claude", models: [] },
    { id: "agy", label: "Antigravity", kind: "agy", models: [] },
  ],
}));
process.chdir(tmp);

const herdr: typeof HerdrModule = await import("../lib/sessions/herdr" + ".js");
const svc: typeof ServiceModule = await import("../lib/sessions/service" + ".ts");
const { getDb, createThread } = await import("../lib/db" + ".ts");
after(() => rmSync(tmp, { recursive: true, force: true }));

const SID = "11111111-2222-3333-4444-555555555555";
const proj = join(tmp, "proj");
const slugDir = join(claudeProjects, proj.replace(/[^a-zA-Z0-9]/g, "-"));
mkdirSync(proj, { recursive: true });
mkdirSync(slugDir, { recursive: true });
const logPath = join(slugDir, `${SID}.jsonl`);
writeFileSync(logPath, [
  JSON.stringify({ type: "user", uuid: "u1", timestamp: "2027-01-02T12:00:00Z", cwd: proj, message: { role: "user", content: "hello" } }),
  JSON.stringify({ type: "assistant", uuid: "a1", timestamp: "2027-01-02T12:00:01Z", cwd: proj, message: { role: "assistant", content: [{ type: "text", text: "world" }] } }),
].join("\n") + "\n");

const db = getDb();
db.prepare("INSERT OR IGNORE INTO users (id, email, role) VALUES (1, 'a@example.com', 'admin')").run();

function writeHerdrState(panes: Record<string, unknown>[], processInfo: Record<string, unknown> = {}) {
  writeFileSync(process.env.FAKE_HERDR_STATE!, JSON.stringify({
    seq: 100,
    workspaces: [{ workspace_id: "w1", label: "default", number: 1 }],
    tabs: panes.map((p) => ({ tab_id: p.tab_id, label: "Claude", workspace_id: p.workspace_id })),
    panes,
    process_info: processInfo,
  }));
  writeFileSync(process.env.FAKE_HERDR_LOG!, "");
}

beforeEach(() => {
  db.prepare("DELETE FROM agent_sessions").run();
  rmSync(join(claudeSessions, "4242.json"), { force: true });
  rmSync(join(claudeSessions, "4243.json"), { force: true });
  writeHerdrState([]);
});

test("claudeResumeId extracts UUID from --resume and -r forms including shim paths", () => {
  assert.equal(herdr.claudeResumeId(["claude", "--resume", SID]), SID);
  assert.equal(herdr.claudeResumeId(["/home/u/.local/bin/.claude-real.d/claude", `--resume=${SID}`]), SID);
  assert.equal(herdr.claudeResumeId(["claude", "-r", SID]), SID);
  assert.equal(herdr.claudeResumeId(["claude", `-r=${SID}`]), SID);
  assert.equal(herdr.claudeResumeId(["node", "/usr/local/bin/claude", "--resume", SID]), SID);
  assert.equal(herdr.claudeResumeId(["claude", "--resume", "not-a-uuid"]), null);
  assert.equal(herdr.claudeResumeId(["codex", "--resume", SID]), null);
  assert.equal(herdr.claudeResumeId(["bash", "-r", SID]), null);
});

test("readClaudePidSession reads valid PID session JSON and rejects mismatch or junk", async () => {
  writeFileSync(join(claudeSessions, "4242.json"), JSON.stringify({ pid: 4242, sessionId: SID }));
  assert.equal(await herdr.readClaudePidSession(4242, claudeProjects), SID);

  writeFileSync(join(claudeSessions, "4243.json"), JSON.stringify({ pid: 9999, sessionId: SID }));
  assert.equal(await herdr.readClaudePidSession(4243, claudeProjects), null);

  writeFileSync(join(claudeSessions, "4243.json"), "{bad json");
  assert.equal(await herdr.readClaudePidSession(4243, claudeProjects), null);

  assert.equal(await herdr.readClaudePidSession(99999, claudeProjects), null);
  assert.equal(await herdr.readClaudePidSession(null, claudeProjects), null);
});

test("parseHerdrIntegrationStatus flags missing/outdated enabled harnesses and maps agy", () => {
  const out = [
    "pi: not installed (/home/u/.pi/agent/extensions/herdr-agent-state.ts)",
    "claude: not installed (/home/u/.claude/hooks/herdr-agent-state.sh)",
    "codex: outdated (v7 < v8) (/home/u/.codex/herdr-agent-state.sh)",
    "antigravity-cli: current (v3) (/home/u/.gemini/config/hooks/herdr-agent-state.sh)",
  ].join("\n");
  assert.deepEqual(herdr.parseHerdrIntegrationStatus(out, ["claude", "codex", "agy", "claude"]), [
    { kind: "claude", integration: "claude", status: "not installed" },
    { kind: "codex", integration: "codex", status: "outdated" },
  ]);
  assert.deepEqual(herdr.parseHerdrIntegrationStatus(out, ["agy"]), []);
});

test("paneTranscript discovers Claude session via PID file and --resume when agent_session is absent", async () => {
  const pane = { pane_id: "w1:p1", workspace_id: "w1", tab_id: "w1:t1", agent: "claude", agent_status: "idle", cwd: proj, terminal_id: "term_1", revision: 1 };
  // PID file path
  writeFileSync(join(claudeSessions, "4242.json"), JSON.stringify({ pid: 4242, sessionId: SID }));
  writeHerdrState([pane], { "w1:p1": { foreground_process_group_id: 4242, foreground_processes: [{ pid: 4242, argv: ["claude"] }] } });
  const t1 = await herdr.paneTranscript("w1:p1", { limit: 10 });
  assert.equal((t1.items as unknown[]).length, 2);

  // Argv --resume fallback when PID file absent (separate pane/terminal to avoid procCache reuse)
  rmSync(join(claudeSessions, "4242.json"), { force: true });
  const pane2 = { pane_id: "w1:p3", workspace_id: "w1", tab_id: "w1:t3", agent: "claude", agent_status: "idle", cwd: proj, terminal_id: "term_3", revision: 1 };
  writeHerdrState([pane2], { "w1:p3": { foreground_process_group_id: 4242, foreground_processes: [{ pid: 4242, argv: ["claude", "--resume", SID] }] } });
  const t2 = await herdr.paneTranscript("w1:p3", { limit: 10 });
  assert.equal((t2.items as unknown[]).length, 2);
});

test("sessionTranscript falls back to saved transcript_path when live pane returns pending: true", async () => {
  const thread = createThread({ userId: 1, agentId: "botley" });
  const pane = { pane_id: "w1:p2", workspace_id: "w1", tab_id: "w1:t2", agent: "claude", agent_status: "idle", cwd: proj, terminal_id: "term_2", revision: 1 };
  // No agent_session, no PID file, no --resume argv → herdr.paneTranscript returns { items: [], pending: true }.
  writeHerdrState([pane], { "w1:p2": { foreground_process_group_id: 5000, foreground_processes: [{ pid: 5000, argv: ["claude"] }] } });

  db.prepare(
    "INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, terminal_id, transcript_source, transcript_path) VALUES (?, 'w1:p2', 'claude', ?, 'term_2', 'claude', ?)",
  ).run(thread.id, proj, logPath);
  const res = await svc.sessionTranscript(thread.id, { limit: 10 }) as { items: Array<{ text?: string }>; pending?: boolean };
  assert.equal(res.pending, undefined);
  assert.equal(res.items.length, 2);
  assert.equal(res.items[1].text, "world");

  // Without a saved transcript_path, it still returns pending: true.
  db.prepare("UPDATE agent_sessions SET transcript_source = NULL, transcript_path = NULL WHERE thread_id = ?").run(thread.id);
  const empty = await svc.sessionTranscript(thread.id, { limit: 10 }) as { items: unknown[]; pending?: boolean };
  assert.equal(empty.pending, true);
  assert.deepEqual(empty.items, []);
});
