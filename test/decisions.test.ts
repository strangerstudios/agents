import assert from "node:assert/strict";
import test from "node:test";
import { decide, decisionsReachable, isDecisionsModel, noulYes, resetDecisionsCooldowns, resolveDecisionsUrl } from "../lib/decisions.ts";

const ENV: NodeJS.ProcessEnv = { ...process.env, OPENROUTER_DECISIONS_URL: "", OPENROUTER_API_KEY: "", OPENAI_COMPATIBLE_BASE_URL: "https://openrouter.ai/api/v1", OPENAI_COMPATIBLE_API_KEY: "sk-test" };

test("recognizes Decisions model ids", () => {
  assert.equal(isDecisionsModel("typesafe/jev-1.14"), true);
  assert.equal(isDecisionsModel("perplexity/pplx-decider-v1.2"), true);
  assert.equal(isDecisionsModel("microsoft/microsoft-decision-1-20261009"), true);
  assert.equal(isDecisionsModel("google/gemini-3.5-flash-lite"), false);
  assert.equal(isDecisionsModel(undefined), false);
});

test("derives the Decisions endpoint from an OpenRouter base URL", () => {
  assert.equal(resolveDecisionsUrl(ENV), "https://openrouter.ai/api/alpha/decisions");
  assert.equal(resolveDecisionsUrl({ ...ENV, OPENAI_COMPATIBLE_BASE_URL: "https://api.example.com/v1" }), null);
  assert.equal(resolveDecisionsUrl({ ...ENV, OPENAI_COMPATIBLE_BASE_URL: "https://evilopenrouter.ai/api/v1" }), null);
  assert.equal(decisionsReachable(ENV), true);
  assert.equal(decisionsReachable({ ...ENV, OPENAI_COMPATIBLE_API_KEY: "" }), false);
});

test("decide posts typed questions and returns answers", async () => {
  const saved = globalThis.fetch;
  let body: Record<string, unknown> = {};
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ answers: { tier: { type: "choice", choice: "mid" }, ok: { type: "noul", noul: 0.2 } } }), { status: 200 });
  }) as typeof fetch;
  try {
    const { answers } = await decide({ modelId: "typesafe/jev-1.14", state: { a: 1 }, questions: {}, env: ENV });
    assert.equal(body.model, "typesafe/jev-1.14");
    assert.equal(answers.tier.choice, "mid");
    assert.equal(noulYes(answers.ok), false);
  } finally {
    globalThis.fetch = saved;
  }
});

test("decide cools a model down after repeated failures", async () => {
  const saved = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response("down", { status: 503 });
  }) as typeof fetch;
  resetDecisionsCooldowns();
  try {
    for (let i = 0; i < 3; i++) {
      await assert.rejects(decide({ modelId: "typesafe/jev-1.14", state: {}, questions: {}, env: ENV }), /Decisions 503/);
    }
    await assert.rejects(decide({ modelId: "typesafe/jev-1.14", state: {}, questions: {}, env: ENV }), /cooling down/);
    assert.equal(calls, 3);
  } finally {
    globalThis.fetch = saved;
    resetDecisionsCooldowns();
  }
});
