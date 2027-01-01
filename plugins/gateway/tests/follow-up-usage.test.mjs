import { test } from "node:test";
import assert from "node:assert/strict";

import { applyFollowUpUsage, createFollowUpUsage } from "../src/runtime/follow-up-usage.js";
import { verifyDraft } from "../src/runtime/verification.js";
import { evaluateMentionReplyGate } from "../src/runtime/mention-reply-gate.js";
import { evaluateRelevanceGate } from "../src/runtime/relevance-gate.js";
import { runReviewPass } from "../src/runtime/review-passes.js";

const usage = (input, output, cost) => ({ inputTokens: input, outputTokens: output, ...(cost === undefined ? {} : { raw: { cost } }) });
const quiet = { log() {}, warn() {} };

test("follow-up calls are added to the turn cost, main-loop tokens stay as they were", () => {
  const followUps = createFollowUpUsage();
  followUps.add("verifier", usage(5000, 200, 0.004));
  // A regen with tools: every step counts.
  followUps.add("verification_regen", { steps: [{ usage: usage(90000, 300, 0.03) }, { usage: usage(91000, 500, 0.031) }] });
  followUps.collector("review_pass")(usage(300, 40, 0.0002));

  const turn = applyFollowUpUsage({ inputTokens: 100000, outputTokens: 800, steps: 2, costUsd: 0.05 }, followUps);

  assert.equal(turn.inputTokens, 100000);
  assert.equal(turn.steps, 2);
  assert.equal(turn.mainCostUsd, 0.05);
  assert.ok(Math.abs(turn.costUsd - (0.05 + 0.004 + 0.061 + 0.0002)) < 1e-12);
  assert.equal(turn.followUps.calls, 4);
  assert.equal(turn.followUps.inputTokens, 186300);
  assert.equal(turn.followUps.costComplete, true);
  assert.equal(turn.followUps.stages.verification_regen.calls, 2);
  assert.ok(Math.abs(turn.followUps.stages.verifier.costUsd - 0.004) < 1e-12);
});

test("a follow-up without billed cost is counted, marked incomplete, and leaves the turn cost unknown", () => {
  const followUps = createFollowUpUsage();
  followUps.add("verifier", usage(10, 1));
  followUps.add("verification_regen", usage(20, 2, 0.01));
  const turn = applyFollowUpUsage({ inputTokens: 1, outputTokens: 1, steps: 1, costUsd: 0.02 }, followUps);
  assert.equal(turn.followUps.costComplete, false);
  assert.equal(turn.followUps.stages.verifier.costUsd, undefined);
  // A partial sum must not sit in costUsd, where trackers read the full cost.
  assert.equal(turn.costUsd, undefined);
  assert.equal(turn.mainCostUsd, 0.02);
  assert.equal(turn.followUps.costUsd, 0.01);

  // Same rule when the main loop recorded no usage at all.
  const onlyUnknown = createFollowUpUsage();
  onlyUnknown.add("verifier", usage(10, 1));
  const bare = applyFollowUpUsage(null, onlyUnknown);
  assert.equal(bare.costUsd, undefined);
  assert.equal(bare.followUps.calls, 1);
  assert.equal(bare.followUps.costComplete, false);
});

test("no follow-up calls leave the usage untouched; a turn without main usage still records them", () => {
  const plain = { inputTokens: 1, outputTokens: 1, steps: 1, costUsd: 0.01 };
  assert.deepEqual(applyFollowUpUsage({ ...plain }, createFollowUpUsage()), plain);
  assert.equal(applyFollowUpUsage(null, createFollowUpUsage()), null);

  const followUps = createFollowUpUsage();
  followUps.add("empty_response_recovery", { usage: usage(50, 5, 0.001) });
  const turn = applyFollowUpUsage(null, followUps);
  assert.equal(turn.steps, 0);
  // The main loop was billed but unreported, so the turn cost is unknown.
  assert.equal(turn.costUsd, undefined);
  assert.equal(turn.followUps.costUsd, 0.001);
  // A main loop with unknown cost stays unknown.
  const unknown = applyFollowUpUsage({ inputTokens: 1, outputTokens: 1, steps: 1 }, followUps);
  assert.equal(unknown.costUsd, undefined);
  assert.equal(unknown.followUps.costUsd, 0.001);
});

test("the verifier reports its usage, and a failing callback changes nothing", async () => {
  const seen = [];
  const verdict = await verifyDraft({
    config: { modelId: "stub-model", rulesText: "", evidenceSources: [] },
    userText: "q",
    draft: "a",
    getModel: () => ({}),
    onUsage: (u) => seen.push(["verifier", u]),
    generate: async () => ({ text: JSON.stringify({ claims_checked: 1, issues: [] }), usage: usage(10, 2, 0.001) }),
  });
  assert.equal(verdict.claims_checked, 1);

  assert.deepEqual(seen.map(([stage, u]) => [stage, u.raw.cost]), [["verifier", 0.001]]);

  const stillFine = await verifyDraft({
    config: { modelId: "stub-model", rulesText: "", evidenceSources: [] },
    userText: "q",
    draft: "a",
    getModel: () => ({}),
    onUsage: () => { throw new Error("accounting broke"); },
    generate: async () => ({ text: JSON.stringify({ claims_checked: 3, issues: [] }), usage: usage(1, 1, 0) }),
  });
  assert.equal(stillFine.claims_checked, 3);
  assert.equal(stillFine.error, undefined);
});

test("mention and relevance gates report their usage", async () => {
  const seen = [];
  const messages = [{ role: "user", content: "hi" }];
  const generate = async () => ({ text: "POST", usage: usage(800, 3, 0.002) });
  await evaluateMentionReplyGate({ model: {}, messages, draftText: "draft", threadId: "t", logger: quiet, generate, onUsage: (u) => seen.push(u) });
  await evaluateRelevanceGate({
    model: {},
    messages,
    draftText: "draft",
    newMessages: [{ user_name: "Ann", content: "never mind" }],
    threadId: "t",
    logger: quiet,
    generate,
    onUsage: (u) => seen.push(u),
  });
  assert.equal(seen.length, 2);
  assert.ok(seen.every((u) => u.raw.cost === 0.002));
});

test("prompt and plugin review passes report their usage", async () => {
  const followUps = createFollowUpUsage();
  const shared = {
    draft: "draft",
    getModel: () => ({}),
    onUsage: followUps.collector("review_pass"),
    generate: async () => ({ text: JSON.stringify({ issues: [] }), usage: usage(100, 5, 0.001) }),
  };
  await runReviewPass({ ...shared, pass: { id: "tone", label: "Tone", kind: "prompt", modelId: "stub", promptText: "Check tone." } });
  await runReviewPass({
    ...shared,
    pass: { id: "math", label: "Math", kind: "plugin", execute: async ({ generate }) => { await generate({}); return { issues: [] }; } },
  });
  const { stages } = followUps.summary();
  assert.equal(stages.review_pass.calls, 2);
  assert.ok(Math.abs(stages.review_pass.costUsd - 0.002) < 1e-12);
});
