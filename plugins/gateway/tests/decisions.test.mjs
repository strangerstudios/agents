import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, isDecisionsModel, noulYes, resetDecisionsCooldowns, resolveDecisionsUrl } from "../src/providers/decisions.js";
import { buildTierDecisionRequest, resolveModelPolicy } from "../src/runtime/model-policy.js";

const ENV = { OPENAI_COMPATIBLE_BASE_URL: "https://openrouter.ai/api/v1", OPENAI_COMPATIBLE_API_KEY: "sk-test" };

test("recognizes Decisions model ids", () => {
  assert.equal(isDecisionsModel("typesafe/jev-1.14"), true);
  assert.equal(isDecisionsModel("~typesafe/jev-latest"), true);
  assert.equal(isDecisionsModel("perplexity/pplx-decider-v1.2"), true);
  assert.equal(isDecisionsModel("perplexity/pplx-decider-flash-v1.2-20261016"), true);
  assert.equal(isDecisionsModel("openai/gpt-6-luna-decisions"), true);
  assert.equal(isDecisionsModel("microsoft/microsoft-decision-1"), true);
  assert.equal(isDecisionsModel("google/gemini-3.1-flash-lite-preview"), false);
  assert.equal(isDecisionsModel("openai/gpt-6-luna"), false);
  assert.equal(isDecisionsModel(null), false);
});

test("derives the Decisions endpoint from an OpenRouter base URL", () => {
  assert.equal(resolveDecisionsUrl(ENV), "https://openrouter.ai/api/alpha/decisions");
  assert.equal(resolveDecisionsUrl({ ...ENV, OPENROUTER_DECISIONS_URL: "https://proxy.example.com/decisions" }), "https://proxy.example.com/decisions");
  assert.equal(resolveDecisionsUrl({ OPENAI_COMPATIBLE_BASE_URL: "https://api.example.com/v1" }), null);
  assert.equal(resolveDecisionsUrl({ OPENAI_COMPATIBLE_BASE_URL: "https://evilopenrouter.ai/api/v1" }), null);
  assert.equal(resolveDecisionsUrl({ OPENAI_COMPATIBLE_BASE_URL: "not a url" }), null);
});

test("decide posts state and questions and returns answers", async () => {
  let sent;
  const fetchImpl = async (url, init) => {
    sent = { url, init };
    return new Response(JSON.stringify({ model: "typesafe/jev-1.14-20261010", answers: { ok: { type: "noul", noul: 0.9 } }, usage: { input_tokens: 10 } }), { status: 200 });
  };
  const result = await decide({ modelId: "typesafe/jev-1.14", state: { a: 1 }, questions: { ok: { type: "noul" } }, fetchImpl, env: ENV });
  assert.equal(sent.url, "https://openrouter.ai/api/alpha/decisions");
  assert.equal(sent.init.headers.Authorization, "Bearer sk-test");
  assert.deepEqual(JSON.parse(sent.init.body), { model: "typesafe/jev-1.14", state: { a: 1 }, questions: { ok: { type: "noul" } } });
  assert.equal(noulYes(result.answers.ok), true);
  assert.equal(result.model, "typesafe/jev-1.14-20261010");
});

test("decide cools a model down after repeated failures", async () => {
  resetDecisionsCooldowns();
  let calls = 0;
  const failing = async () => {
    calls++;
    return new Response("down", { status: 503 });
  };
  for (let i = 0; i < 3; i++) {
    await assert.rejects(decide({ modelId: "typesafe/jev-1.14", state: {}, questions: {}, fetchImpl: failing, env: ENV }), /Decisions 503/);
  }
  await assert.rejects(decide({ modelId: "typesafe/jev-1.14", state: {}, questions: {}, fetchImpl: failing, env: ENV }), /cooling down/);
  assert.equal(calls, 3);
  resetDecisionsCooldowns();
});

test("decide throws on HTTP errors and missing answers", async () => {
  resetDecisionsCooldowns();
  const failing = async () => new Response("nope", { status: 503 });
  await assert.rejects(decide({ modelId: "typesafe/jev-1.14", state: {}, questions: {}, fetchImpl: failing, env: ENV }), /Decisions 503/);
  const empty = async () => new Response("{}", { status: 200 });
  await assert.rejects(decide({ modelId: "typesafe/jev-1.14", state: {}, questions: {}, fetchImpl: empty, env: ENV }), /no answers/);
  await assert.rejects(decide({ modelId: "typesafe/jev-1.14", state: {}, questions: {}, env: {} }), /endpoint unavailable/);
});

test("tier decision request carries conversation, tier models, and the lowest-tier rule", () => {
  const { state, questions } = buildTierDecisionRequest("ok can you dig into that", "USER: checkout hangs", {
    tiers: { base: "model-base", mid: { model: "model-mid" }, top: "model-top" },
  });
  assert.equal(state.input.recent_conversation, "USER: checkout hangs");
  assert.equal(state.input.latest_user_message, "ok can you dig into that");
  assert.deepEqual(state.tier_models, { base: "model-base", mid: "model-mid", top: "model-top" });
  assert.match(state.task, /lowest tier/);
  assert.deepEqual(state.labeled_examples, []);
  assert.deepEqual(Object.keys(questions.tier.criteria), ["base", "mid", "top"]);
  assert.equal(questions.verify.type, "noul");
});

async function withFetch(fake, fn) {
  const saved = { fetch: globalThis.fetch, url: process.env.OPENROUTER_DECISIONS_URL, key: process.env.OPENROUTER_API_KEY };
  globalThis.fetch = fake;
  resetDecisionsCooldowns();
  process.env.OPENROUTER_DECISIONS_URL = "https://openrouter.ai/api/alpha/decisions";
  process.env.OPENROUTER_API_KEY = "sk-test";
  try {
    return await fn();
  } finally {
    globalThis.fetch = saved.fetch;
    resetDecisionsCooldowns();
    if (saved.url === undefined) delete process.env.OPENROUTER_DECISIONS_URL; else process.env.OPENROUTER_DECISIONS_URL = saved.url;
    if (saved.key === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = saved.key;
  }
}

const DECISIONS_POLICY = {
  strategy: "auto",
  classifier_model: "typesafe/jev-1.14",
  tiers: { base: "model-base", mid: "model-mid", top: "model-top" },
};

test("auto policy with a Decisions classifier routes from its answers", async () => {
  const fake = async () => new Response(JSON.stringify({
    answers: { tier: { type: "choice", choice: "top", probabilities: { base: 0.05, mid: 0.15, top: 0.8 } }, verify: { type: "noul", noul: 0.92 } },
  }), { status: 200 });
  const decision = await withFetch(fake, () => resolveModelPolicy({ policy: DECISIONS_POLICY, text: "why are renewals failing for these members?" }));
  assert.equal(decision.tier, "top");
  assert.equal(decision.modelId, "model-top");
  assert.equal(decision.method, "decisions");
  assert.equal(decision.verify, true);
});

test("resolveModelPolicy hands the policy's classifier_guidance to the classifier", async () => {
  let sentState = null;
  const fake = async (_url, init) => {
    sentState = JSON.parse(init.body).state;
    return new Response(JSON.stringify({
      answers: { tier: { type: "choice", choice: "top" }, verify: { type: "noul", noul: 0.1 } },
    }), { status: 200 });
  };
  const policy = { ...DECISIONS_POLICY, classifier_guidance: ["Turns that draft text for project-alpha go to top."] };
  const decision = await withFetch(fake, () => resolveModelPolicy({ policy, text: "draft the notice" }));
  assert.equal(decision.method, "decisions");
  assert.equal(sentState.deployment_rules, "Turns that draft text for project-alpha go to top.");
});

test("a failing Decisions classifier falls back instead of breaking the turn", async () => {
  const seen = [];
  const fake = async (url) => {
    const href = String(url);
    seen.push(href);
    // Keep 502 on Decisions; return non-retryable 400 on the fallback LLM provider to avoid SDK retry backoff.
    if (href.includes("/decisions")) return new Response("upstream down", { status: 502 });
    return new Response(JSON.stringify({ error: { message: "classifier unavailable" } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  };
  const savedError = console.error;
  console.error = () => {};
  try {
    const decision = await withFetch(fake, () => resolveModelPolicy({ policy: DECISIONS_POLICY, text: "thanks, sounds good!" }));
    assert.ok(seen.some((u) => u.includes("/decisions")), "tried the Decisions endpoint first");
    assert.equal(decision.method, "regex");
    assert.equal(decision.tier, "base");
    assert.equal(decision.modelId, "model-base");
  } finally {
    console.error = savedError;
  }
});
