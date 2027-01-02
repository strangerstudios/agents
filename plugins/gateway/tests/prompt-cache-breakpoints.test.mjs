import test from "node:test";
import assert from "node:assert/strict";
import { registerConfigModels } from "../src/providers/catalog.js";
import { getLanguageModel, moveCacheBreakpointsToText } from "../src/providers/language-model.js";
import { buildMessagesForModel } from "../src/runtime/turn-handler.js";

const MARK = { type: "ephemeral" };
const model = (more = {}) => ({ id: "test/mock", provider: "openai-compatible", ...more });
const build = (modelDefinition) => buildMessagesForModel({
  systemParts: { stable: "Stable rules.", dynamic: "Today is Monday." },
  history: [{ role: "assistant", content: "Earlier reply." }],
  text: "hi",
  context: {},
  modelDefinition,
});

test("an opted-in model gets a breakpoint on the stable system prompt only", () => {
  const messages = build(model({ promptCache: "breakpoints" }));
  assert.deepEqual(messages[0].providerOptions.openaiCompatible.cache_control, MARK);
  assert.equal(messages[1].content, "Today is Monday.");
  assert.equal(messages.slice(1).some((m) => m.providerOptions), false, "nothing else is marked");
});

test("other OpenAI-compatible models are sent as before", () => {
  assert.equal(build(model()).some((m) => m.providerOptions), false);
  assert.equal(build(model({ promptCache: "automatic" })).some((m) => m.providerOptions), false);
});

test("a breakpoint on a plain-text message moves onto its text", () => {
  const body = { model: "m", messages: [
    { role: "system", content: "Stable rules.", cache_control: MARK, cacheControl: MARK },
    { role: "system", content: "Today is Monday." },
    { role: "assistant", content: null, tool_calls: [], cache_control: MARK },
    { role: "user", content: [{ type: "text", text: "hi" }], cache_control: MARK },
  ] };
  const out = moveCacheBreakpointsToText(body);
  assert.deepEqual(out.messages[0], { role: "system", content: [{ type: "text", text: "Stable rules.", cache_control: MARK }] });
  assert.deepEqual(out.messages.slice(1), body.messages.slice(1), "messages without plain text are left alone");
  const plain = { messages: [{ role: "user", content: "hi" }] };
  assert.equal(moveCacheBreakpointsToText(plain), plain);
  assert.equal(moveCacheBreakpointsToText(null), null);
});

test("the request of an opted-in model carries the breakpoint on the text; others are untouched", async (t) => {
  const env = { OPENAI_COMPATIBLE_API_KEY: "test-key", OPENAI_COMPATIBLE_BASE_URL: "http://mock-llm.local/v1" };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  registerConfigModels([model({ id: "test/marked", promptCache: "breakpoints" }), model({ id: "test/plain" })]);
  t.after(() => {
    registerConfigModels([]);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({
      id: "x", object: "chat.completion", created: 1, model: "mock",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  const { generateText } = await import("ai");
  for (const id of ["test/marked", "test/plain"]) {
    await generateText({ model: getLanguageModel(id), messages: build(model({ id, promptCache: id === "test/marked" ? "breakpoints" : undefined })), allowSystemInMessages: true });
  }
  assert.deepEqual(sent[0].messages[0], { role: "system", content: [{ type: "text", text: "Stable rules.", cache_control: MARK }] });
  assert.equal(sent[0].messages[1].content, "Today is Monday.");
  assert.equal(sent[1].messages[0].content, "Stable rules.");
  assert.equal("cache_control" in sent[1].messages[0], false);
});
