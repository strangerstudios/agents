// Line breaks in prompts sent to harness panes (lib/sessions/herdr.js promptPane): agent TUIs that
// take a multi-line bracketed paste keep them; plain shells and unknown agents get one line.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "prompt-newlines-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.HERDR_BIN = fileURLToPath(new URL("./fixtures/fake-herdr.mjs", import.meta.url));
// These tests rewrite the fake herdr's state between calls and expect the next snapshot to see it.
process.env.HERDR_SNAPSHOT_CACHE_MS = "0";
process.env.FAKE_HERDR_BY_SOCKET = "1";
const sock = join(tmp, "herdr.sock");
process.env.HERDR_SOCKET = sock;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const herdr = await import("../lib/sessions/herdr" + ".js");
const { normalizePromptText } = herdr;

after(() => rmSync(tmp, { recursive: true, force: true }));

type Pane = Record<string, unknown>;
let seq = 0;
// A fresh pane id per case, so herdr.js's snapshot and process-info caches never answer for another case.
function setup(over: Pane, extra: Record<string, unknown> = {}): string {
  const id = `w1:p${++seq}`;
  const pane = { pane_id: id, workspace_id: "w1", tab_id: `w1:t${seq}`, agent: null, agent_status: "idle", cwd: tmp, terminal_id: `term_${seq}`, revision: 1, ...over };
  writeFileSync(`${sock}.json`, JSON.stringify({ seq: 100, workspaces: [{ workspace_id: "w1", label: "main", number: 1 }], tabs: [{ tab_id: pane.tab_id, label: "x", workspace_id: "w1" }], panes: [pane], ...extra }));
  writeFileSync(`${sock}.log`, "");
  return id;
}
const calls = () => readFileSync(`${sock}.log`, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
const sent = (verb: string) => calls().filter((c) => `${c[0]} ${c[1]}` === verb).map((c) => c[3]);

const MESSAGE = "Honestly, here is the plan:\r\n\r\n- step one\t(tab)\n- step two   \n\n\n\nThanks!\x1b[201~\x07  \n";

test("normalizePromptText keeps paragraphs for paste and folds everything for one line", () => {
  assert.equal(
    normalizePromptText(MESSAGE, { multiline: true }),
    "Honestly, here is the plan:\n\n- step one\t(tab)\n- step two\n\nThanks![201~",
    "CRLF → LF, ESC/BEL dropped, trailing spaces gone, 4 blank lines → 1, tab kept",
  );
  assert.equal(normalizePromptText(MESSAGE), "Honestly, here is the plan: - step one (tab) - step two Thanks![201~");
  assert.equal(normalizePromptText("a\rb", { multiline: true }), "a\nb", "a lone CR is a line break");
  assert.equal(normalizePromptText("  \n\n  hi\n\n  "), "hi");
  assert.equal(normalizePromptText("  \n\n  hi\n\n  ", { multiline: true }), "  hi", "blank lines around it go, its indent stays");
  assert.equal(normalizePromptText("\n\n    indented code\n    more\n\n", { multiline: true }), "    indented code\n    more", "a pasted code block keeps its first-line indent");
  assert.equal(normalizePromptText("    indented", { multiline: false }), "indented", "one line is trimmed");
  assert.equal(normalizePromptText("x\u0085y\u009b", { multiline: true }), "xy", "C1 controls dropped");
  assert.equal(normalizePromptText(null), "");
});

for (const agent of ["claude", "codex", "pi", "agy"]) {
  test(`${agent}: agent prompt gets the line breaks`, async () => {
    const id = setup({ agent });
    assert.deepEqual(await herdr.promptPane(id, `[From Alex Parker] ${MESSAGE}`), { ok: true });
    assert.deepEqual(sent("agent prompt"), ["[From Alex Parker] Honestly, here is the plan:\n\n- step one\t(tab)\n- step two\n\nThanks![201~"]);
    assert.deepEqual(sent("pane run"), []);
  });
}

test("a plain shell pane runs one line (a newline would run each line as a command)", async () => {
  const id = setup({ agent: null });
  await herdr.promptPane(id, "echo one\necho two\tthree");
  assert.deepEqual(sent("pane run"), ["echo one echo two three"]);
  assert.deepEqual(sent("agent prompt"), []);
});

test("an agent herdr knows but we haven't checked gets one line", async () => {
  const id = setup({ agent: "opencode" });
  await herdr.promptPane(id, "first\n\nsecond");
  assert.deepEqual(sent("agent prompt"), ["first second"]);
});

test("when herdr no longer sees the agent, the pane run fallback is one line", async () => {
  const id = setup({ agent: "claude" });
  writeFileSync(`${sock}.json`, JSON.stringify({ ...JSON.parse(readFileSync(`${sock}.json`, "utf8")), agent_not_found: [id] }));
  await herdr.promptPane(id, "first\n\nsecond");
  assert.deepEqual(sent("agent prompt"), ["first\n\nsecond"]);
  assert.deepEqual(sent("pane run"), ["first second"]);
});

test("a leading dash is padded so herdr doesn't read it as an option, in both shapes", async () => {
  const a = setup({ agent: "codex" });
  await herdr.promptPane(a, "- item\n- item two");
  assert.deepEqual(sent("agent prompt"), [" - item\n- item two"]);
  const b = setup({ agent: null });
  await herdr.promptPane(b, "--help\nme");
  assert.deepEqual(sent("pane run"), [" --help me"]);
});

test("empty, blocked, and over-long prompts are refused before anything is typed", async () => {
  const a = setup({ agent: "claude" });
  await assert.rejects(herdr.promptPane(a, " \n\x1b \r\n "), (e: { code?: string }) => e.code === "empty_text");
  const b = setup({ agent: "claude", agent_status: "blocked" });
  await assert.rejects(herdr.promptPane(b, "hi\nthere"), (e: { code?: string }) => e.code === "agent_blocked");
  const c = setup({ agent: "pi" });
  // The paste is one argv argument (128 KiB cap); 120,000 bytes is the line. The error names the size and the limit.
  await assert.rejects(herdr.promptPane(c, "x\n".repeat(60_001)), (e: { code?: string; message?: string }) => e.code === "text_too_long" && /120,001 bytes; one terminal paste takes up to 120,000/.test(e.message ?? ""));
  assert.deepEqual(sent("agent prompt"), []);
});

test("a retried client id is still sent once", async () => {
  const id = setup({ agent: "claude" });
  await herdr.promptPane(id, "one\ntwo", "client-123");
  assert.deepEqual(await herdr.promptPane(id, "one\ntwo", "client-123"), { ok: true, duplicate: true });
  assert.equal(sent("agent prompt").length, 1);
});

test("a long message's file pointer is refused on a pane with no agent (pane run would execute it)", async () => {
  const pointer = "[My message is 150,000 characters, too long to paste into the terminal, so it is saved in a file. Read the whole file and treat its contents as my message: /tmp/x.md]";
  const id = setup({ agent: null });
  await assert.rejects(herdr.promptPane(id, pointer, null, null, { pointer: true }), (e: { status?: number; code?: string }) => e.status === 409 && e.code === "no_agent_for_file");
  assert.deepEqual(sent("pane run"), [], "nothing typed into the shell");
  const plain = setup({ agent: null });
  await herdr.promptPane(plain, "echo hi", null);
  assert.deepEqual(sent("pane run"), ["echo hi"], "an ordinary shell message still goes");
});
