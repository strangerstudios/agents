// Context meter readings (lib/sessions/live-status.js, transcript.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

register("../scripts/test-ts-loader.mjs", import.meta.url);
const { screenContext, sessionContext, screenModel, impliedWindow } = await import("../lib/sessions/live-status" + ".js");
const { lastContext } = await import("../lib/sessions/transcript" + ".js");

test("reads % and tokens off a Claude Code statusline", () => {
  const lines = ["❯ ", "  acme-5 | █░░░░░░░░░ 7% | 71.1k tokens | $0.72 | 0m", "  ⏵⏵ bypass permissions on"];
  assert.deepEqual(screenContext(lines, "claude"), { pct: 7, tokens: 71100 });
});

test("statusline with only a percentage, and M units", () => {
  assert.deepEqual(screenContext(["acme | ▓▓▓░ 42%"], "claude"), { pct: 42, tokens: null });
  assert.deepEqual(screenContext(["acme | ████ 95% | 1.2M tokens"], "claude"), { pct: 95, tokens: 1_200_000 });
});

test("no statusline, or not Claude: null", () => {
  assert.equal(screenContext(["just output", "❯ "], "claude"), null);
  assert.equal(screenContext(["acme | █░ 7% | 1k tokens"], "codex"), null);
});

test("screen % wins; tokens come from the log and imply a snapped window", () => {
  assert.deepEqual(sessionContext({ screen: { pct: 7, tokens: 70_000 }, logTokens: 72_000 }), { pct: 7, tokens: 72_000, window: 1_000_000, source: "screen", tokens_source: "log" });
  assert.deepEqual(sessionContext({ screen: { pct: 50, tokens: null }, logTokens: 300_001 }), { pct: 50, tokens: 300_001, window: null, source: "screen", tokens_source: "log" });
  assert.deepEqual(sessionContext({ screen: { pct: 40, tokens: 5 }, logTokens: 80_000, window: 200_000 }), { pct: 40, tokens: 80_000, window: 200_000, source: "screen", tokens_source: "log" });
  assert.deepEqual(sessionContext({ screen: { pct: 5, tokens: 9000 } }), { pct: 5, tokens: 9000, window: null, source: "screen", tokens_source: "screen" });
});

test("a 0% statusline before the first call defers to the log", () => {
  assert.deepEqual(sessionContext({ screen: { pct: 0, tokens: 0 }, logTokens: 270_000, window: 1_000_000 }), { pct: 27, tokens: 270_000, window: 1_000_000, source: "log", tokens_source: "log" });
  assert.deepEqual(sessionContext({ screen: { pct: 0, tokens: 0 } }), { pct: 0, tokens: 0, window: null, source: "screen", tokens_source: "screen" });
});

test("log fallback divides by the known window, or shows tokens only", () => {
  assert.deepEqual(sessionContext({ logTokens: 50_000, window: 200_000 }), { pct: 25, tokens: 50_000, window: 200_000, source: "log", tokens_source: "log" });
  assert.deepEqual(sessionContext({ logTokens: 50_000, logWindow: 100_000, window: 200_000 }), { pct: 50, tokens: 50_000, window: 100_000, source: "log", tokens_source: "log" });
  assert.deepEqual(sessionContext({ logTokens: 50_000 }), { pct: null, tokens: 50_000, window: null, source: "log", tokens_source: "log" });
  assert.equal(sessionContext({}), null);
});

test("lastContext reads the newest main-thread usage from a Claude log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctx-"));
  const path = join(dir, "s.jsonl");
  const turn = (input: number, extra: Record<string, unknown> = {}) => JSON.stringify({ type: "assistant", message: { usage: { input_tokens: input, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 10 } }, ...extra });
  writeFileSync(path, [turn(5), turn(200), turn(99_999, { isSidechain: true }), JSON.stringify({ type: "user", message: { content: "hi" } })].join("\n") + "\n");
  assert.deepEqual(await lastContext("claude", path), { tokens: 1210, window: null });
});

test("lastContext ignores usage from before the last compaction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctx-"));
  const path = join(dir, "s.jsonl");
  const turn = JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 900_000, output_tokens: 10 } } });
  const boundary = JSON.stringify({ type: "system", subtype: "compact_boundary", content: "Conversation compacted" });
  writeFileSync(path, [turn, boundary].join("\n") + "\n");
  assert.equal(await lastContext("claude", path), null);
});

test("lastContext ignores Codex token_count entries before ContextCompaction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ctx-codex-"));
  const path = join(dir, "rollout.jsonl");
  const before = JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 180_000, output_tokens: 4_000 }, model_context_window: 272_000 } } });
  const compacted = JSON.stringify({ type: "event_msg", payload: { type: "item_completed", item: { id: "c1", type: "ContextCompaction" } } });
  writeFileSync(path, [before, compacted].join("\n") + "\n");
  assert.equal(await lastContext("codex", path), null);

  const after = JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 12_000, output_tokens: 500 }, model_context_window: 272_000 } } });
  writeFileSync(path, [before, compacted, after].join("\n") + "\n");
  assert.deepEqual(await lastContext("codex", path), { tokens: 12_500, window: 272_000 });
});

test("Codex screenModel recognizes Astra/Sol footers across reasoning levels and impliedWindow snaps 500k", () => {
  assert.equal(screenModel(["  GPT-6.3-Astra max · ~/proj"], "codex"), "gpt-6.3-astra");
  assert.equal(screenModel(["  GPT-6.3-Astra ultra · ~/proj"], "codex"), "gpt-6.3-astra");
  assert.equal(screenModel(["  GPT-6.3-Astra persistent · ~/proj"], "codex"), "gpt-6.3-astra");
  assert.equal(screenModel(["  GPT-6.2-Sol high · ~/proj"], "codex"), "gpt-6.2-sol");
  assert.equal(impliedWindow(250_000, 50), 500_000);
});
