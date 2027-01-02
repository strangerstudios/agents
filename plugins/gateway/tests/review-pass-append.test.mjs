import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerConfigModels } from "../src/providers/catalog.js";
import { runReviewPass } from "../src/runtime/review-passes.js";
import { handleTurn } from "../src/runtime/turn-handler.js";

const DIR = mkdtempSync(join(tmpdir(), "review-pass-append-"));
test.after(() => rmSync(DIR, { recursive: true, force: true }));

const pass = (id, execute) => ({ id, label: id, kind: "plugin", execute });

test("a plugin pass can return fixed text; anything that is not text is ignored", async () => {
  const run = (append) => runReviewPass({ pass: pass("notice", async () => ({ issues: [], append })), draft: "Draft." });
  assert.equal((await run("  Read the handbook.  ")).append, "Read the handbook.");
  assert.equal((await run("x".repeat(5000))).append.length, 1000);
  for (const value of [undefined, "", "   ", 7, { text: "no" }]) assert.equal("append" in (await run(value)), false);
});

test("the text closes the reply, in pass order, without another model call", async (t) => {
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
    calls += 1;
    return new Response(JSON.stringify({
      id: "x", object: "chat.completion", created: 1, model: "mock",
      choices: [{ index: 0, message: { role: "assistant", content: "The answer is 42." }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const drafts = [];
  const notice = (id, append) => pass(id, async ({ draft }) => {
    drafts.push(draft);
    return { issues: [], append };
  });
  const result = await handleTurn({
    deployment: {
      deployment: { id: "test" },
      identity: { assistant_name: "Botley" },
      history: { enabled: false, db_path: join(DIR, "messages.db") },
      memory: { enabled: false },
      profiles: { defaults: { chat: { label: "chat", can_use_tools: false, model_policy: "chat" } } },
      model_policies: { chat: { mode: "fixed", model: "test/mock" } },
      acl: { defaults: { tools: { enabled: false } } },
      __reviewPassPlugins: [notice("first", "First notice."), notice("second", "Second notice."), pass("broken", async () => { throw new Error("boom"); })],
    },
    context: {
      platform: "slack", workspace: "acme", channelType: "channel", channelId: "C_TEST_001", channelName: "test-channel",
      threadId: "1.1", userId: "U_TEST_001", userName: "Alice", permissionLevel: "chat", profileName: "chat",
      profile: { label: "chat", can_use_tools: false, model_policy: "chat" }, isDM: false,
    },
    text: "What is the answer?",
  });
  assert.equal(result.text, "The answer is 42.\n\nFirst notice.\n\nSecond notice.");
  assert.equal(calls, 1);
  assert.deepEqual(drafts, ["The answer is 42.", "The answer is 42."], "a pass never sees another one's text");
  assert.deepEqual(result.reviewPasses.map((p) => [p.id, Boolean(p.appended), p.revised]), [["first", true, false], ["second", true, false], ["broken", false, false]]);
});
