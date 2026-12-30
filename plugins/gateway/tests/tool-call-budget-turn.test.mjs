import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerConfigModels } from "../src/providers/catalog.js";
import { handleTurn } from "../src/runtime/turn-handler.js";

const DIR = mkdtempSync(join(tmpdir(), "tool-call-budget-turn-"));
test.after(() => rmSync(DIR, { recursive: true, force: true }));

// Runs a turn with a limit of 2 tool calls. The model asks for six pages at once,
// then replies; the first `failures` reply requests get a 503.
async function runTurn(t, { failures = 0 } = {}) {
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

  const requests = [];
  const fetched = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const target = String(url);
    if (!target.endsWith("/chat/completions")) {
      fetched.push(target);
      return new Response("page text", { status: 200, headers: { "Content-Type": "text/plain" } });
    }
    requests.push(JSON.parse(init.body));
    if (requests.length > 1 && requests.length <= 1 + failures) {
      return new Response(JSON.stringify({ error: { message: "overloaded" } }), {
        status: 503, headers: { "Content-Type": "application/json", "retry-after-ms": "1" },
      });
    }
    const message = requests.length === 1
      ? { role: "assistant", content: null, tool_calls: Array.from({ length: 6 }, (_, i) => ({
        id: `call_${i}`, type: "function", function: { name: "web_fetch", arguments: JSON.stringify({ url: `https://example.com/${i}` }) },
      })) }
      : { role: "assistant", content: "Here is what I found." };
    return new Response(JSON.stringify({
      id: "x", object: "chat.completion", created: 1, model: "mock",
      choices: [{ index: 0, message, finish_reason: requests.length === 1 ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  });

  const result = await handleTurn({
    deployment: {
      deployment: { id: "test" },
      identity: { assistant_name: "Botley" },
      history: { enabled: false, db_path: join(DIR, "messages.db") },
      memory: { enabled: false },
      profiles: { defaults: { chat: { label: "chat", can_use_tools: true, model_policy: "chat" } } },
      model_policies: { chat: { mode: "fixed", model: "test/mock" } },
      acl: { defaults: { tools: { enabled: true, allow: ["web_fetch"] }, loop: { max_tool_steps: 10, max_tool_calls: 2 } } },
    },
    context: {
      platform: "slack", workspace: "acme", channelType: "channel", channelId: "C_TEST_001", channelName: "test-channel",
      threadId: "1.1", userId: "U_TEST_001", userName: "Alice", permissionLevel: "chat", profileName: "chat",
      profile: { label: "chat", can_use_tools: true, model_policy: "chat" }, isDM: false,
    },
    text: "Compare these six pages",
  });

  return { result, requests, fetched };
}

const toolResults = (request) => request.messages.filter((m) => m.role === "tool");

function assertReplyRequest(request) {
  assert.equal(toolResults(request).filter((m) => /page text/.test(m.content)).length, 2);
  assert.equal(toolResults(request).filter((m) => /Tool not executed/.test(m.content)).length, 4);
  assert.match(JSON.stringify(request.messages.at(-1)), /used all of its 2 tool calls and tools are now off/);
  assert.ok(!request.tools?.length, "no tools offered for the reply");
}

test("a turn that uses up its tool calls writes the reply in the next step, without tools", async (t) => {
  const { result, requests, fetched } = await runTurn(t);
  assert.equal(result.text, "Here is what I found.");
  assert.equal(fetched.length, 2, "only two pages were fetched");
  assert.equal(requests.length, 2, "one step of calls, then the reply");
  assertReplyRequest(requests[1]);
});

test("a provider error after the limit retries the reply with the tool results", async (t) => {
  // Four failures use up the SDK's own retries, so the turn-level retry runs.
  const { result, requests, fetched } = await runTurn(t, { failures: 4 });
  assert.equal(result.text, "Here is what I found.");
  assert.equal(fetched.length, 2, "nothing runs twice");
  assert.equal(requests.length, 6);
  assertReplyRequest(requests[5]);
  assert.deepEqual(result.toolsUsed, ["web_fetch"], "the calls made before the error stay on record");
  assert.equal(result.usage?.steps, 2, "usage covers the whole turn");
});
