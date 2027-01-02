import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  resolveReviewPasses,
  shouldRunReviewPass,
  buildReviewPassPrompt,
  parseReviewPassVerdict,
  formatReviewPassFeedback,
  runReviewPass,
  loadReviewPassPlugins,
  formatReviewPassesLog,
  formatReviewPassesFooter,
} from "../src/runtime/review-passes.js";
import { resolveAcl } from "../src/runtime/acl.js";
import { buildReviewPassRegenRequest } from "../src/runtime/turn-handler.js";

test("resolveReviewPasses loads prompt files relative to config dir and merges ACL overrides", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gw-review-passes-"));
  try {
    mkdirSync(path.join(dir, "prompts"), { recursive: true });
    writeFileSync(path.join(dir, "prompts/editorial.md"), "Keep it tight and relational.", "utf8");
    const deployment = {
      __meta: { configPath: path.join(dir, "deployment.yaml") },
      review_passes: {
        passes: [
          {
            id: "creative_exchange",
            label: "Creative Exchange",
            mode: "on",
            model: "google/gemini-3.5-flash-lite",
            prompt_files: ["prompts/editorial.md"],
            min_draft_chars: 180,
            skip_when_tools_only: ["brain_add"],
            max_regens: 1,
          },
        ],
      },
      acl: {
        defaults: {},
        workspaces: {
          quiet: {
            review_passes: {
              creative_exchange: { mode: "off" },
            },
          },
        },
      },
    };

    const active = resolveReviewPasses(deployment, null);
    assert.equal(active.length, 1);
    assert.equal(active[0].id, "creative_exchange");
    assert.equal(active[0].enabled, true);
    assert.equal(active[0].minDraftChars, 180);
    assert.deepEqual(active[0].skipWhenToolsOnly, ["brain_add"]);
    assert.match(active[0].promptText, /Keep it tight and relational/);

    const quietAcl = resolveAcl({
      deployment,
      context: { workspace: "quiet", permissionLevel: "chat" },
      profileName: "chat",
      profile: {},
    });
    const overridden = resolveReviewPasses(deployment, quietAcl);
    assert.equal(overridden[0].enabled, false);
    assert.equal(overridden[0].mode, "off");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shouldRunReviewPass enforces deterministic fast-skip gates", () => {
  const pass = {
    id: "editorial",
    kind: "prompt",
    mode: "on",
    enabled: true,
    minDraftChars: 100,
    skipWhenToolsOnly: ["brain_add", "create_reminder"],
    promptText: "Rubric",
  };
  const longDraft = "A".repeat(120);

  assert.deepEqual(shouldRunReviewPass({ pass, draft: "Short." }), { run: false, reason: "short_draft" });
  assert.deepEqual(
    shouldRunReviewPass({ pass, draft: longDraft, toolsUsed: ["brain_add"] }),
    { run: false, reason: "skipped_tools" },
  );
  assert.deepEqual(
    shouldRunReviewPass({ pass, draft: longDraft, toolsUsed: ["brain_add", "brain_search"] }),
    { run: true, reason: "" },
  );
  assert.deepEqual(
    shouldRunReviewPass({ pass, draft: longDraft, result: { finishReason: "timeout" } }),
    { run: false, reason: "timed_out" },
  );
  assert.deepEqual(
    shouldRunReviewPass({ pass: { ...pass, mode: "auto" }, draft: longDraft, modelVerify: false }),
    { run: false, reason: "auto_skipped" },
  );
});

test("parseReviewPassVerdict extracts JSON from prose, derives needs_regen from block severity, and fails open on garbage", () => {
  const verdict = parseReviewPassVerdict(`Here you go:\n\`\`\`json\n{"issues":[{"category":"mode","severity":"warn","quote":"x","description":"minor","fix_hint":"tweak"}],"needs_regen":true,"note":"ok"}\n\`\`\``);
  assert.equal(verdict.issues.length, 1);
  assert.equal(verdict.needs_regen, false);
  assert.equal(verdict.note, "ok");

  const blocking = parseReviewPassVerdict(`{"issues":[{"category":"tone","severity":"block","quote":"leverage him","description":"transactional","fix_hint":"reframe relationally"}],"needs_regen":false}`);
  assert.equal(blocking.needs_regen, true);

  const broken = parseReviewPassVerdict("not json at all");
  assert.equal(broken.needs_regen, false);
  assert.equal(broken.issues.length, 0);
  assert.ok(broken.error);
});

test("runReviewPass executes prompt pass and degrades fail-open on timeout or provider error", async () => {
  const pass = {
    id: "creative_exchange",
    label: "Creative Exchange",
    kind: "prompt",
    modelId: "test-model",
    promptText: "Prefer story over checklist when appropriate.",
    timeoutMs: 1000,
    temperature: 0,
  };

  const built = buildReviewPassPrompt({
    pass,
    assistantName: "Botley",
    userText: "How do I prep for a tough meeting?",
    draft: "Step 1... Step 2... Step 3...",
  });
  assert.match(built.system, /Creative Exchange/);
  assert.match(built.user, /tough meeting/);

  const verdict = await runReviewPass({
    pass,
    assistantName: "Botley",
    userText: "How do I prep?",
    draft: "Step 1... Step 2...",
    getModel: () => ({ id: "mock" }),
    generate: async () => ({
      text: JSON.stringify({
        issues: [{ category: "mode", severity: "block", quote: "Step 1", description: "Dry checklist", fix_hint: "Open with a brief human story." }],
        needs_regen: true,
        note: "shift_to_story",
      }),
    }),
  });
  assert.equal(verdict.needs_regen, true);
  assert.equal(verdict.issues[0].category, "mode");

  const feedback = formatReviewPassFeedback(pass, verdict.issues);
  assert.match(feedback, /Creative Exchange/);
  assert.match(feedback, /Open with a brief human story/);

  const regenReq = buildReviewPassRegenRequest({
    model: { id: "main" },
    messages: [{ role: "user", content: "How do I prep?" }],
    draft: "Step 1...",
    feedback,
    toolSummary: "",
    temperature: 0.4,
    maxOutputTokens: 2000,
  });
  assert.equal(regenReq.messages.length, 3);
  assert.equal(regenReq.messages[1].role, "assistant");
  assert.match(regenReq.messages[2].content, /never mention the review pass/i);

  const errVerdict = await runReviewPass({
    pass,
    draft: "Hello",
    getModel: () => ({ id: "mock" }),
    generate: async () => { throw new Error("provider 503"); },
  });
  assert.equal(errVerdict.needs_regen, false);
  assert.match(errVerdict.error, /provider 503/);

  const timeoutVerdict = await runReviewPass({
    pass: { ...pass, timeoutMs: 20 },
    draft: "Hello",
    getModel: () => ({ id: "mock" }),
    generate: () => new Promise(() => {}),
  });
  assert.equal(timeoutVerdict.needs_regen, false);
  assert.match(timeoutVerdict.error, /timed out/);
});

test("loadReviewPassPlugins loads JS pass modules and executes them cleanly", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gw-pass-plugin-"));
  try {
    mkdirSync(path.join(dir, "passes"), { recursive: true });
    writeFileSync(
      path.join(dir, "passes/math-check.mjs"),
      `export default {
        id: "math_check",
        label: "Math Check",
        shouldRun: ({ draft }) => /\\d+/.test(draft),
        execute: async ({ draft }) => ({
          issues: draft.includes("2 + 2 = 5")
            ? [{ category: "arithmetic", severity: "block", quote: "2 + 2 = 5", description: "Wrong sum", fix_hint: "Change to 4." }]
            : [],
          needs_regen: draft.includes("2 + 2 = 5"),
          note: "checked",
        }),
      };`,
      "utf8",
    );

    const deployment = {
      __meta: { configPath: path.join(dir, "deployment.yaml") },
      review_passes: { plugin_dirs: ["passes"] },
    };
    deployment.__reviewPassPlugins = await loadReviewPassPlugins(deployment);
    assert.equal(deployment.__reviewPassPlugins.length, 1);

    const resolved = resolveReviewPasses(deployment, null);
    assert.equal(resolved[0].id, "math_check");
    assert.equal(shouldRunReviewPass({ pass: resolved[0], draft: "no numbers here" }).run, false);
    assert.equal(shouldRunReviewPass({ pass: resolved[0], draft: "2 + 2 = 5" }).run, true);

    const verdict = await runReviewPass({ pass: resolved[0], draft: "2 + 2 = 5" });
    assert.equal(verdict.needs_regen, true);
    assert.equal(verdict.issues[0].fix_hint, "Change to 4.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("formatReviewPassesLog and formatReviewPassesFooter stay compact", () => {
  const records = [
    { id: "creative_exchange", label: "Creative Exchange", ran: true, revised: true, issues: [] },
    { id: "skipped", label: "Skipped", ran: false, revised: false, issues: [] },
  ];
  assert.equal(formatReviewPassesLog(records), " pass_creative_exchange=revised");
  assert.equal(formatReviewPassesFooter(records), "Creative Exchange: revised");
});
