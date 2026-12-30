// Harness sessions: launch argv, workspace rules, turn detection, inbox sections.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ServiceModule from "../lib/sessions/service";
import type * as WatcherModule from "../lib/sessions/watcher";
import type * as StateModule from "../lib/inbox-state";
import type * as ConfigModule from "../lib/sessions/workspace-config";

const tmp = mkdtempSync(join(tmpdir(), "sessions-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.CLAUDE_PROJECTS_DIR = join(tmp, "claude-projects");
process.env.CODEX_SESSIONS_DIR = join(tmp, "codex-sessions");
process.env.PI_SESSIONS_DIR = join(tmp, "pi-sessions");
// No live herdr in tests: every herdr call fails, like herdr being down.
process.env.HERDR_BIN = "/bin/false";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const herdr = await import("../lib/sessions/herdr" + ".js");
const { resolveSessionStart, SessionError }: typeof ServiceModule = await import("../lib/sessions/service" + ".ts");
const cfg: typeof ConfigModule = await import("../lib/sessions/workspace-config" + ".ts");
const { isFinishedTurn, summarize }: typeof WatcherModule = await import("../lib/sessions/watcher" + ".ts");
const { buildSections }: typeof StateModule = await import("../lib/inbox-state" + ".ts");

after(() => rmSync(tmp, { recursive: true, force: true }));

test("launch argv: model substitution, bypass flags only when asked, flag dropped without a model", () => {
  const withModel = herdr.launchSpec("claude", "acme-model");
  assert.deepEqual(withModel.args, ["--model", "acme-model", "--dangerously-skip-permissions"]);
  assert.equal(withModel.kind, "claude");
  assert.deepEqual(herdr.launchSpec("claude", null, { skipPermissions: false }).args, []);
  assert.deepEqual(herdr.launchSpec("codex", "acme-x", { skipPermissions: true }).args, ["-m", "acme-x", "--dangerously-bypass-approvals-and-sandbox"]);
  assert.deepEqual(herdr.launchSpec("shell", null).args, []);
  assert.equal(herdr.launchSpec("shell", null).kind, null);
});

test("launch argv rejects unknown harnesses and odd model ids", () => {
  assert.throws(() => herdr.launchSpec("rm", null), /unknown harness/);
  assert.throws(() => herdr.launchSpec("claude", "--evil flag"), /invalid model/);
  assert.throws(() => herdr.launchSpec("claude", "x; rm -rf /"), /invalid model/);
  assert.throws(() => herdr.launchSpec("claude", "--foo"), /invalid model/, "a model can't be a flag");
  assert.throws(() => herdr.launchSpec("claude", "-x"), /invalid model/);
});

const CATALOG: ConfigModule.CatalogHarness[] = [
  { id: "claude", label: "Claude Code", kind: "claude", default: "acme-big", models: [{ id: "acme-big", label: "Big" }, { id: "acme-small", label: "Small" }] },
  { id: "pi", label: "pi", kind: "pi", models: [] },
  { id: "shell", label: "Shell", kind: null, models: [] },
];
type Ws = Parameters<typeof resolveSessionStart>[0]["workspace"];
function ws(over: Record<string, unknown> = {}, sessions?: unknown): Ws {
  const folder = join(tmp, "proj");
  mkdirSync(folder, { recursive: true });
  return { id: "w1", name: "Botley Dev", kind: "linked", root_path: folder, agent_id: "botley", status: "ready", meta: JSON.stringify(sessions ? { sessions } : {}), ...over } as unknown as Ws;
}

test("workspace config: no config means Chat only; harness list narrows models and picks defaults", () => {
  assert.deepEqual(cfg.workspaceHarnesses(ws(), CATALOG).map((h) => h.id), ["chat"]);
  assert.deepEqual(cfg.workspaceHarnesses({ kind: "virtual", root_path: null, meta: { sessions: { harnesses: [{ id: "claude" }] } } }, CATALOG).map((h) => h.id), ["chat"], "virtual workspaces can't run harnesses");
  const offered = cfg.workspaceHarnesses(ws({}, { harnesses: [{ id: "claude", models: ["acme-small"] }, { id: "chat" }], default: "claude" }), CATALOG);
  assert.deepEqual(offered.map((h) => h.id), ["claude", "chat"]);
  assert.deepEqual(offered[0].models.map((m) => m.id), ["acme-small"]);
  assert.equal(offered[0].defaultModel, "acme-small", "catalog default is outside the allowed list");
  assert.equal(cfg.workspaceHarnesses(ws({}, { harnesses: [{ id: "claude" }] }), CATALOG)[0].defaultModel, "acme-big");
  assert.equal(cfg.defaultHarnessId(ws({}, { harnesses: [{ id: "chat" }, { id: "claude" }], default: "claude" }), CATALOG), "claude");
  assert.equal(cfg.workspaceAcceptsAgent({ agent_id: null }, "anyone"), true);
  assert.equal(cfg.workspaceAcceptsAgent({ agent_id: "botley" }, "other"), false);
});

test("workspace config validation rejects unknown harnesses and models the harness doesn't offer", () => {
  assert.throws(() => cfg.normalizeSessionsConfig({ harnesses: [] }, CATALOG), /at least one/);
  assert.throws(() => cfg.normalizeSessionsConfig({ harnesses: [{ id: "rm" }] }, CATALOG), /Unknown harness/);
  assert.throws(() => cfg.normalizeSessionsConfig({ harnesses: [{ id: "claude", models: ["acme-huge"] }] }, CATALOG), /doesn't offer/);
  assert.throws(() => cfg.normalizeSessionsConfig({ harnesses: [{ id: "claude", models: ["acme-small"], default: "acme-big" }] }, CATALOG), /default model/);
  assert.deepEqual(cfg.normalizeSessionsConfig({ harnesses: [{ id: "claude", default: "acme-big" }, { id: "claude" }, { id: "shell", models: ["x"] }], default: "nope" }, CATALOG), {
    harnesses: [{ id: "claude", default: "acme-big" }, { id: "shell" }],
    default: "claude",
  });
  assert.deepEqual(cfg.normalizeSessionsConfig({ harnesses: [{ id: "pi", models: ["anything"] }] }, CATALOG).harnesses, [{ id: "pi", models: ["anything"] }], "free-form models when the catalog lists none");
});

test("start: runs in the workspace root, with an allowed model, as the bound agent", () => {
  const w = ws({}, { harnesses: [{ id: "claude", models: ["acme-small", "acme-big"], default: "acme-small" }, { id: "shell" }] });
  assert.deepEqual(resolveSessionStart({ harness: "claude", workspace: w, agentSlug: "botley", catalog: CATALOG }), { cwd: join(tmp, "proj"), model: "acme-small", effort: null });
  assert.equal(resolveSessionStart({ harness: "claude", model: "acme-big", workspace: w, agentSlug: "botley", catalog: CATALOG }).model, "acme-big");
  assert.throws(() => resolveSessionStart({ harness: "claude", model: "acme-huge", workspace: w, agentSlug: "botley", catalog: CATALOG }), /doesn't allow/);
  assert.throws(() => resolveSessionStart({ harness: "claude", workspace: w, agentSlug: "other", catalog: CATALOG }), /runs as botley/);
  assert.equal(resolveSessionStart({ harness: "shell", workspace: w, agentSlug: "other", catalog: CATALOG }).model, null, "shell has no persona or model");
  assert.throws(() => resolveSessionStart({ harness: "pi", workspace: w, agentSlug: "botley", catalog: CATALOG }), /doesn't run pi/);
  assert.throws(() => resolveSessionStart({ harness: "claude", workspace: null, agentSlug: "botley", catalog: CATALOG }), SessionError);
  assert.throws(() => resolveSessionStart({ harness: "claude", workspace: ws({}), agentSlug: "botley", catalog: CATALOG }), /doesn't run/, "no config = Chat only");
  assert.throws(() => resolveSessionStart({ harness: "claude", workspace: ws({ agent_id: null }, { harnesses: [{ id: "claude" }] }), catalog: CATALOG }), /Bind Botley Dev/);
  assert.throws(() => resolveSessionStart({ harness: "claude", workspace: ws({ root_path: join(tmp, "gone") }, { harnesses: [{ id: "claude" }] }), agentSlug: "botley", catalog: CATALOG }), /folder is missing/);
});

test("a turn finishes on entering done, or working → idle", () => {
  assert.equal(isFinishedTurn("working", "done"), true);
  assert.equal(isFinishedTurn(null, "done"), true);
  assert.equal(isFinishedTurn("done", "done"), false);
  assert.equal(isFinishedTurn("working", "idle"), true);
  assert.equal(isFinishedTurn("done", "idle"), false, "seeing a finished turn isn't a new reply");
  assert.equal(isFinishedTurn("idle", "working"), false);
  assert.equal(summarize(undefined).status, "gone");
  assert.equal(summarize({ pane_id: "w1:p1", agent_status: "working", live: { verb: "Thinking", elapsed: "42s" } }).liveLine, "Thinking · 42s");
  assert.equal(summarize({ pane_id: "w1:p1", agent_status: "working", last_line: "raw screen text" }).liveLine, undefined, "raw screen text is not a parsed status line");
  assert.deepEqual(summarize({ pane_id: "w1:p1", agent_status: "blocked", dialog_text: "Allow?" }), { status: "blocked", line: null, dialog: "Allow?", shells: 0 });
  assert.equal(summarize({ pane_id: "w1:p1", agent_status: "done", live: { shells: 2 } }).shells, 2, "background shells reach the live state");
});

test("blocked sessions get their own section above Needs you", () => {
  const base = { title: "t", updatedAt: "2026-01-01 10:00:00", starred: false, projectId: null, agentId: null, workspaceId: null, preview: "", lastRole: null, model: null, archived: false };
  const sections = buildSections([
    { ...base, id: "a", unread: true, working: false },
    { ...base, id: "b", unread: false, working: true, blocked: true, harness: "claude" },
    { ...base, id: "c", unread: false, working: true, harness: "codex" },
  ]);
  assert.deepEqual(sections.map((s) => [s.id, s.items.map((i) => i.id)]), [["blocked", ["b"]], ["needs", ["a"]], ["working", ["c"]]]);
});

test("saved session files are read only from inside the harness roots", async () => {
  await assert.rejects(() => herdr.readSessionFile({ source: "claude", path: "/etc/passwd" }), /outside the harness roots/);
  await assert.rejects(() => herdr.readSessionFile({ source: "nope", path: "/tmp/x.jsonl" }), /outside the harness roots/);
});

test("a pane only matches when it's still the terminal the session started in", async () => {
  const { paneMatches } = await import("../lib/sessions/service" + ".ts");
  assert.equal(paneMatches({ terminal_id: "term_a" }, { terminal_id: "term_a" }), true);
  assert.equal(paneMatches({ terminal_id: "term_a" }, { terminal_id: "term_b" }), false, "a reused pane id is a different terminal");
  assert.equal(paneMatches({ terminal_id: "term_a" }, undefined), false);
  assert.equal(paneMatches({ terminal_id: null }, { terminal_id: "term_x" }), true, "rows from before terminal ids were saved still work");
});

test("a new harness session id in the pane (a /clear or /resume from any client) is a rollover", async () => {
  const { isSessionRollover } = await import("../lib/sessions/service" + ".ts");
  assert.equal(isSessionRollover({ native_session_id: "aaa", transcript_path: "/x/aaa.jsonl" }, "aaa"), false);
  assert.equal(isSessionRollover({ native_session_id: "aaa", transcript_path: "/x/aaa.jsonl" }, "bbb"), true);
  assert.equal(isSessionRollover({ native_session_id: null, transcript_path: null }, "bbb"), false, "first sight of a fresh session");
  assert.equal(isSessionRollover({ native_session_id: null, transcript_path: "/x/aaa.jsonl" }, "aaa"), false);
  assert.equal(isSessionRollover({ native_session_id: null, transcript_path: "/x/aaa.jsonl" }, "bbb"), true, "rows saved before ids were tracked");
  assert.equal(isSessionRollover({ native_session_id: "aaa", transcript_path: null }, null), false, "herdr hasn't reported an id");
});

test("first prompt of a session file skips commands, shell lines, and task notices", async () => {
  const { writeFileSync } = await import("node:fs");
  mkdirSync(join(tmp, "claude-projects", "p"), { recursive: true });
  const file = join(tmp, "claude-projects", "p", "first.jsonl");
  const line = (content: string) => JSON.stringify({ type: "user", uuid: Math.random().toString(36), timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content } });
  writeFileSync(file, [
    line("<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>"),
    line("<bash-input>ls</bash-input>"),
    line("<task-notification><status>done</status><summary>x</summary></task-notification>"),
    line("fix the pricing table on the checkout page"),
    line("and the tests"),
  ].join("\n") + "\n");
  assert.equal(await herdr.firstUserPrompt({ source: "claude", path: file }), "fix the pricing table on the checkout page");
  assert.equal(await herdr.firstUserPrompt({ source: "claude", path: join(tmp, "claude-projects", "missing.jsonl") }), null);
  writeFileSync(join(tmp, "outside.jsonl"), line("secret") + "\n");
  assert.equal(await herdr.firstUserPrompt({ source: "claude", path: join(tmp, "outside.jsonl") }), null, "only inside the harness roots");
  assert.equal(await herdr.firstUserPrompt({ source: "claude", path: join(tmp, "claude-projects", "..", "outside.jsonl") }), null);
});

test("a Bash-tool command line summarizes to what it ran", () => {
  const argv = ["/bin/bash", "-c", "source /h/.claude/shell-snapshots/s.sh 2>/dev/null || true && eval 'npm run dev -- --port 3000' < /dev/null && pwd -P >| /tmp/cwd"];
  assert.equal(herdr.shellCommandSummary(argv), "npm run dev -- --port 3000");
  assert.equal(herdr.shellCommandSummary(["bash", "-c", "eval 'echo '\\''hi'\\'''"]), "echo 'hi'");
  assert.equal(herdr.shellCommandSummary(["bash", "-lc", "make test"]), "make test");
});

test("Claude's '\"'\"' quoting in a Bash-tool command unwraps", () => {
  const script = `source /h/s.sh && eval 'while acme-ssh example.com -c '"'"'pgrep -f "[p]x" && echo RUN'"'"' | grep -q RUN; do sleep 300; done' < /dev/null && pwd -P`;
  assert.equal(herdr.shellCommandSummary(["/bin/bash", "-c", script]), `while acme-ssh example.com -c 'pgrep -f "[p]x" && echo RUN' | grep -q RUN; do sleep 300; done`);
});

test("closing asks unless the harness is known idle/done with no shells", async () => {
  const { closeNeedsConfirm } = await import("../lib/sessions/close-check" + ".ts");
  assert.equal(closeNeedsConfirm(null), true, "check failed");
  assert.equal(closeNeedsConfirm({ open: false, status: null, shells: [] }), false, "already gone");
  assert.equal(closeNeedsConfirm({ open: true, status: "idle", shells: [] }), false);
  assert.equal(closeNeedsConfirm({ open: true, status: "done", shells: [] }), false);
  assert.equal(closeNeedsConfirm({ open: true, status: "unknown", shells: [] }), true);
  assert.equal(closeNeedsConfirm({ open: true, status: "working", shells: [] }), true);
  assert.equal(closeNeedsConfirm({ open: true, status: "blocked", shells: [] }), true);
  assert.equal(closeNeedsConfirm({ open: true, status: "idle", shells: null }), true, "process scan failed");
  assert.equal(closeNeedsConfirm({ open: true, status: "idle", shells: [{ pid: 1, command: "sleep 9" }] }), true);
});

test("resume arguments per harness; ids come from the session file", () => {
  const uuid = "44259b52-2d7b-450a-abb2-79e660771449";
  assert.deepEqual(herdr.resumeArgs("claude", uuid, ["--model", "m"]), ["--model", "m", "--resume", uuid]);
  const codexArgs = herdr.resumeArgs("codex", uuid, ["-m", "m", "--no-daemon"]);
  assert.deepEqual(codexArgs, ["resume", uuid, "-m", "m", "--no-daemon"]);
  assert.equal(herdr.codexResumeId(["codex", ...codexArgs]), uuid, "a resumed Codex pane finds its own session");
  const piFile = join(tmp, "pi-sessions", "h", "a.jsonl");
  assert.deepEqual(herdr.resumeArgs("pi", piFile, ["--model", "m"]), ["--model", "m", "--session", piFile]);
  assert.throws(() => herdr.resumeArgs("pi", "/s/a.jsonl", []), /can't resume/, "pi files only from the harness roots");
  assert.throws(() => herdr.resumeArgs("pi", join(tmp, "pi-sessions", "..", "x.jsonl"), []), /can't resume/);
  assert.throws(() => herdr.resumeArgs("claude", "-".repeat(36), []), /can't resume/, "a strict uuid, not 36 dashes");
  assert.throws(() => herdr.resumeArgs("claude", "--dangerous", []), /can't resume/);
  assert.throws(() => herdr.resumeArgs("pi", "relative.jsonl", []), /can't resume/);
  assert.throws(() => herdr.resumeArgs(null, uuid, []), /can't resume/);
  assert.equal(herdr.resumeIdFromFile({ source: "claude", path: join(tmp, "claude-projects", "p", `${uuid}.jsonl`) }), uuid);
  assert.equal(herdr.resumeIdFromFile({ source: "codex", path: join(tmp, "codex-sessions", `rollout-2026-11-09T00-39-07-${uuid}.jsonl`) }), uuid);
  assert.equal(herdr.resumeIdFromFile({ source: "pi", path: join(tmp, "pi-sessions", "h", "2026_x.jsonl") }), join(tmp, "pi-sessions", "h", "2026_x.jsonl"));
  assert.equal(herdr.resumeIdFromFile({ source: "pi", path: "/etc/x.jsonl" }), null, "only inside the harness roots");
  assert.equal(herdr.resumeIdFromFile({ source: "claude", path: null }), null);
});

test("context size at the last turn, per harness log format", async () => {
  const { writeFileSync } = await import("node:fs");
  const write = (dir: string, name: string, rows: unknown[]) => {
    mkdirSync(join(tmp, dir), { recursive: true });
    const f = join(tmp, dir, name);
    writeFileSync(f, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    return f;
  };
  const claude = write("claude-projects/p", "c.jsonl", [
    { type: "assistant", message: { usage: { input_tokens: 1, cache_creation_input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 5 } } },
    { type: "assistant", isSidechain: true, message: { usage: { input_tokens: 999999 } } },
    { type: "user", message: { content: "hi" } },
  ]);
  assert.equal((await herdr.sessionFileSummary({ source: "claude", path: claude }))?.context_tokens, 116);
  const codex = write("codex-sessions/2026/11/09", "rollout-x.jsonl", [
    { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 7000, output_tokens: 300 }, model_context_window: 258400 } } },
  ]);
  const cs = await herdr.sessionFileSummary({ source: "codex", path: codex });
  assert.deepEqual([cs?.context_tokens, cs?.context_window], [7300, 258400]);
  const pi = write("pi-sessions/h", "s.jsonl", [{ type: "message", message: { role: "assistant", usage: { totalTokens: 4242 } } }]);
  assert.equal((await herdr.sessionFileSummary({ source: "pi", path: pi }))?.context_tokens, 4242);
  assert.equal(await herdr.sessionFileSummary({ source: "claude", path: join(tmp, "outside.jsonl") }), null, "only inside the harness roots");
});

test("a failed resume puts the ended session back, still readable and resumable", async () => {
  mkdirSync(process.env.DATA_DIR!, { recursive: true });
  const { getDb } = await import("../lib/db" + ".ts");
  const { startSession, getSession, resumeTarget } = await import("../lib/sessions/service" + ".ts");
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO users (id, email, role) VALUES (1, 'admin@example.com', 'admin')").run();
  db.prepare("INSERT INTO threads (id, user_id, title) VALUES ('resume-t', 1, 'Old work')").run();
  const uuid = "44259b52-2d7b-450a-abb2-79e660771449";
  const file = join(tmp, "claude-projects", "p", `${uuid}.jsonl`);
  db.prepare(`INSERT INTO agent_sessions (thread_id, pane_id, harness, model, cwd, workspace_id, agent_id, closed_at, transcript_source, transcript_path, native_session_id)
    VALUES ('resume-t', 'w9:p1', 'claude', 'acme-big', ?, 'w1', 'botley', '2026-11-01 10:00:00.000', 'claude', ?, ?)`).run(join(tmp, "proj"), file, uuid);
  const { session, resume, skipPermissions } = resumeTarget("resume-t");
  assert.equal(resume, uuid);
  assert.equal(skipPermissions, false, "an unknown bypass setting resumes with prompts on");
  db.prepare("UPDATE agent_sessions SET skip_permissions = 1 WHERE thread_id = 'resume-t'").run();
  assert.equal(resumeTarget("resume-t").skipPermissions, true);
  await assert.rejects(() => startSession({ threadId: "resume-t", harness: session.harness, model: null, workspace: ws({}, { harnesses: [{ id: "claude" }] }), agentSlug: "botley", resume, clientId: "r1" }));
  const after = getSession("resume-t");
  assert.equal(after?.closed_at, "2026-11-01 10:00:00.000", "still the ended session it was");
  assert.deepEqual([after?.transcript_path, after?.native_session_id, after?.model, after?.workspace_id], [file, uuid, "acme-big", "w1"]);
  assert.equal(resumeTarget("resume-t").resume, uuid, "and it can be resumed again");
});

test("idle cleanup: only harness sessions past the cutoff; a failed close isn't counted as busy", async () => {
  const { getDb } = await import("../lib/db" + ".ts");
  const { closeIdleSessions } = await import("../lib/sessions/service" + ".ts");
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO users (id, email, role) VALUES (1, 'admin@example.com', 'admin')").run();
  for (const id of ["idle-old", "idle-new", "idle-shell"]) db.prepare("INSERT INTO threads (id, user_id, title) VALUES (?, 1, 'x')").run(id);
  const row = (id: string, harness: string, created: string) => db.prepare(
    "INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(id, `w9:${id}`, harness, tmp, created);
  row("idle-old", "claude", "2026-01-01 10:00:00.000");
  row("idle-new", "claude", new Date().toISOString().replace("T", " ").replace("Z", ""));
  row("idle-shell", "shell", "2026-01-01 10:00:00.000");
  const lines: string[] = [];
  // herdr is down in tests, so the old session can't be checked or closed: it must land in failed, not closed or busy.
  const r = await closeIdleSessions(3, (l) => lines.push(l));
  assert.deepEqual(r, { closed: [], busy: [], failed: ["idle-old"], orphans: [] });
  assert.ok(lines.some((l) => l.includes("idle-old")));
  assert.ok(!lines.some((l) => l.includes("idle-new") || l.includes("idle-shell")), "recent and Shell sessions are never touched");
});

test("a rollover moves the pane to a new chat and archives the old one with its transcript", async () => {
  const { noteNativeSession, getSession } = await import("../lib/sessions/service" + ".ts");
  const guard = await import("../lib/sessions/rollover-guard" + ".ts");
  // herdr is down here, so the new session's log can't be checked: take it as a rollover at once.
  guard.rolloverGuardOptions.waitMs = 0;
  const { createThread, getDb, getThread } = await import("../lib/db" + ".ts");
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO users (id, email, name, role) VALUES (1, 'a@example.com', 'A', 'admin')").run();
  const old = createThread({ title: "Fix pricing", userId: 1, projectId: undefined });
  db.prepare(`INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, terminal_id, native_session_id, transcript_source, transcript_path)
              VALUES (?, 'w1:p7', 'claude', '/tmp', 'term_7', 'aaa', 'claude', '/x/aaa.jsonl')`).run(old.id);

  await noteNativeSession(getSession(old.id)!, "bbb");
  const ended = getSession(old.id)!;
  assert.ok(ended.closed_at, "the old chat's session ends");
  assert.equal(ended.transcript_path, "/x/aaa.jsonl", "and keeps its own transcript");
  assert.ok(ended.continued_in);
  const moved = getSession(ended.continued_in!)!;
  assert.equal(moved.closed_at, null);
  assert.equal(moved.pane_id, "w1:p7");
  assert.equal(moved.terminal_id, "term_7");
  assert.equal(moved.native_session_id, "bbb");
  assert.equal(moved.transcript_path, null, "the new file is filled in by the watcher");
  const fresh = getThread(ended.continued_in!)!;
  assert.equal(fresh.title, "New chat");
  assert.equal(fresh.user_id, 1);
  const mark = db.prepare("SELECT archived_at FROM thread_marks WHERE user_id = 1 AND thread_id = ?").get(old.id) as { archived_at: string | null } | undefined;
  assert.ok(mark?.archived_at, "the old chat is archived");

  // A second tick with the stale row changes nothing.
  await noteNativeSession({ ...ended, closed_at: null, continued_in: null }, "bbb");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM agent_sessions WHERE pane_id = 'w1:p7' AND closed_at IS NULL").get() as { n: number }).n, 1);
});

test("a rollover before anything was logged just follows the new session in the same chat", async () => {
  const { noteNativeSession, getSession } = await import("../lib/sessions/service" + ".ts");
  (await import("../lib/sessions/rollover-guard" + ".ts")).rolloverGuardOptions.waitMs = 0;
  const { createThread, getDb } = await import("../lib/db" + ".ts");
  const t = createThread({ userId: 1 });
  getDb().prepare(`INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, native_session_id) VALUES (?, 'w1:p8', 'claude', '/tmp', 'ccc')`).run(t.id);
  await noteNativeSession(getSession(t.id)!, "ddd");
  const s = getSession(t.id)!;
  assert.equal(s.closed_at, null);
  assert.equal(s.native_session_id, "ddd");
  assert.equal(s.continued_in, null);
});

test("adopt helpers: herdr workspaces follow the id, pane titles skip harness names, workspace picked by folder and harness", async () => {
  const { getDb } = await import("../lib/db" + ".ts");
  const { herdrWorkspacesFor, paneTitle, workspaceForPane } = await import("../lib/sessions/service" + ".ts");
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO users (id, email, role) VALUES (1, 'admin@example.com', 'admin')").run();
  for (const id of ["hw-a", "hw-b", "hw-c"]) db.prepare("INSERT INTO threads (id, user_id, title) VALUES (?, 1, 'x')").run(id);
  const row = db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, workspace_id, herdr_workspace_id, created_at, closed_at) VALUES (?, ?, 'claude', '/tmp', 'ws-hw', ?, ?, ?)");
  row.run("hw-a", "wK:p1", "wK", "2026-11-10 10:00:00.000", null);
  row.run("hw-b", "wW:p1", "wW", "2026-11-11 10:00:00.000", null);
  row.run("hw-c", "wZ:p1", "wZ", "2026-11-12 10:00:00.000", "2026-11-12 11:00:00.000");
  assert.deepEqual(herdrWorkspacesFor("ws-hw"), ["wW", "wK"], "open sessions only, newest first");
  // An adopted pane left where it was records no herdr workspace, so new sessions never open in the phone's or a terminal's.
  db.prepare("INSERT INTO threads (id, user_id, title) VALUES ('hw-d', 1, 'x')").run();
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, workspace_id, herdr_workspace_id, client_id, created_at) VALUES ('hw-d', 'w1:p9', 'claude', '/tmp', 'ws-hw', NULL, 'adopt:term_9', '2026-11-13 10:00:00.000')").run();
  assert.deepEqual(herdrWorkspacesFor("ws-hw"), ["wW", "wK"]);

  assert.equal(paneTitle({ title: "Gemini Decision on Decision Bench" }), "Gemini Decision on Decision Bench");
  for (const t of ["Claude Code", "π - botley", "botley@box: ~", "", undefined]) assert.equal(paneTitle({ title: t }), null, String(t));

  const folder = join(tmp, "adopt-root");
  mkdirSync(folder, { recursive: true });
  const insert = db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by, last_used_at) VALUES (?, ?, 'linked', ?, 'botley', 'ready', ?, 1, ?)");
  insert.run("ws-claude", "Botley Claude", folder, JSON.stringify({ sessions: { harnesses: [{ id: "claude" }] } }), "2026-11-01");
  insert.run("ws-pi", "Botley Pi", folder, JSON.stringify({ sessions: { harnesses: [{ id: "pi" }] } }), "2026-11-12");
  assert.equal(workspaceForPane(folder, "claude", 1, CATALOG)?.id, "ws-claude");
  assert.equal(workspaceForPane(folder, "pi", 1, CATALOG)?.id, "ws-pi");
  assert.equal(workspaceForPane(join(tmp, "elsewhere"), "claude", 1, CATALOG), null);
});

test("adopting needs a live pane (herdr down → error, nothing written)", async () => {
  const { getDb } = await import("../lib/db" + ".ts");
  const { adoptPane } = await import("../lib/sessions/service" + ".ts");
  const before = (getDb().prepare("SELECT COUNT(*) AS n FROM agent_sessions").get() as { n: number }).n;
  await assert.rejects(() => adoptPane({ userId: 1, paneId: "w1:p24" }), (err: { code?: string }) => err.code === "herdr_failed");
  assert.equal((getDb().prepare("SELECT COUNT(*) AS n FROM agent_sessions").get() as { n: number }).n, before);
});

test("config/sessions.example.json ships valid Codex/Astra models, default, context windows, and launch args", async () => {
  const { readFileSync } = await import("node:fs");
  const examplePath = new URL("../config/sessions.example.json", import.meta.url);
  const example = JSON.parse(readFileSync(examplePath, "utf8")) as {
    harnesses: Array<{
      id: string;
      label: string;
      kind: string | null;
      default?: string;
      models: Array<{ id: string; label: string; context_window?: number }>;
      args?: string[];
      skipPermissionsArgs?: string[];
    }>;
  };
  const codex = example.harnesses.find((h) => h.id === "codex");
  assert.ok(codex, "codex harness exists in sessions.example.json");
  assert.equal(codex.kind, "codex");
  assert.ok(codex.models.length >= 4, "codex example lists current models");
  assert.ok(codex.default && codex.models.some((m) => m.id === codex.default), "codex default is in models");
  assert.ok(codex.models.some((m) => m.id === "gpt-6.3-astra"), "includes gpt-6.3-astra");
  assert.ok(codex.models.some((m) => m.id === "gpt-6.2-sol"), "includes gpt-6.2-sol");
  assert.ok(codex.models.every((m) => typeof m.context_window === "number" && m.context_window > 0), "every codex model declares context_window");
  assert.deepEqual(codex.args, ["-m", "{model}", "--no-daemon"]);
  assert.deepEqual(codex.skipPermissionsArgs, ["--dangerously-bypass-approvals-and-sandbox"]);
  const normalized = cfg.normalizeSessionsConfig(
    { harnesses: [{ id: "codex", default: codex.default, defaultEffort: "max" }, { id: "chat" }, { id: "shell" }], default: "codex" },
    example.harnesses,
  );
  assert.equal(normalized.default, "codex");
  assert.equal(normalized.harnesses[0].default, codex.default);
  assert.equal(normalized.harnesses[0].defaultEffort, "max");
});
