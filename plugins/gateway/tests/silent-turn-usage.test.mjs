import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { storeSilentTurnUsage } from "../src/history/store.js";

// The relevance gate reads its switch when its module loads.
process.env.STRANGER_AGENTS_GATEWAY_RELEVANCE_GATE = "on";
const { registerConfigModels } = await import("../src/providers/catalog.js");
const { handleTurn } = await import("../src/runtime/turn-handler.js");

const DIR = mkdtempSync(join(tmpdir(), "silent-turn-usage-"));
test.after(() => rmSync(DIR, { recursive: true, force: true }));

let runs = 0;
async function runTurn(t, replies, { onBeforePost } = {}) {
  const env = { OPENAI_COMPATIBLE_API_KEY: "test-key", OPENAI_COMPATIBLE_BASE_URL: "http://mock-llm.local/v1" };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  registerConfigModels([{
    id: "test/mock", provider: "openai-compatible", apiModelId: "mock", baseUrl: "http://mock-llm.local/v1",
    apiKeyEnv: "OPENAI_COMPATIBLE_API_KEY", contextWindow: 32000,
  }]);
  t.after(() => {
    registerConfigModels([]);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    const content = replies[Math.min(calls, replies.length - 1)];
    calls += 1;
    return new Response(JSON.stringify({
      id: "x", object: "chat.completion", created: 1, model: "mock",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0.25 },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  runs += 1;
  const dbPath = join(DIR, `messages-${runs}.db`);
  const result = await handleTurn({
    deployment: {
      deployment: { id: "test" },
      identity: { assistant_name: "Botley" },
      history: { enabled: false, db_path: dbPath },
      memory: { enabled: false },
      profiles: { defaults: { chat: { label: "chat", can_use_tools: false, model_policy: "chat" } } },
      model_policies: { chat: { mode: "fixed", model: "test/mock" } },
      acl: { defaults: { tools: { enabled: false } } },
    },
    context: {
      platform: "slack", workspace: "acme", channelType: "channel", channelId: "C_TEST_001", channelName: "test-channel",
      threadId: "1.1", userId: "U_TEST_001", userName: "Alice", permissionLevel: "chat", profileName: "chat",
      profile: { label: "chat", can_use_tools: false, model_policy: "chat" }, isDM: false,
    },
    text: "Thanks, see you on Monday",
    onBeforePost,
  });
  const db = new Database(dbPath);
  t.after(() => db.close());
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'silent_turn_usage'").get();
  return { result, calls, rows: exists ? db.prepare("SELECT * FROM silent_turn_usage").all() : [] };
}

test("a turn that ends in [NO_REPLY] keeps its usage, without any text or user", async (t) => {
  const { result, rows } = await runTurn(t, ["[NO_REPLY]"]);
  assert.equal(result.silent, true);
  assert.equal(rows.length, 1);
  const { id, timestamp, usage, ...row } = rows[0];
  assert.ok(id && timestamp);
  assert.deepEqual(row, { platform: "slack", workspace: "acme", channel_id: "C_TEST_001", thread_id: "1.1", reason: "no_reply", model: "test/mock" });
  assert.equal(JSON.parse(usage).inputTokens, 10);
  assert.doesNotMatch(JSON.stringify(rows), /Monday|Alice|U_TEST_001/);
});

test("a draft dropped by the relevance gate keeps its usage", async (t) => {
  const { result, calls, rows } = await runTurn(t, ["A long answer.", "SKIP"], {
    onBeforePost: async () => [{ userName: "Bob", text: "Already done" }],
  });
  assert.equal(result.gate?.action, "skip");
  assert.equal(calls, 2);
  assert.deepEqual(rows.map((r) => r.reason), ["relevance"]);
  assert.equal(JSON.parse(rows[0].usage).inputTokens, 10);
});

test("a turn that replies stores nothing here: its message carries the usage", async (t) => {
  const { result, rows } = await runTurn(t, ["Have a good weekend."]);
  assert.equal(result.text, "Have a good weekend.");
  assert.equal(rows.length, 0);
});

test("no database or no usage stores nothing and never throws", (t) => {
  t.mock.method(console, "error", () => {});
  assert.equal(storeSilentTurnUsage({ dbPath: null, usage: { inputTokens: 1 } }), false);
  assert.equal(storeSilentTurnUsage({ dbPath: join(DIR, "x.db"), usage: null }), false);
  assert.equal(storeSilentTurnUsage({ dbPath: "/dev/null/nowhere/x.db", usage: { inputTokens: 1 } }), false);
});
