import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  resolveVerificationConfig,
  buildVerifierPrompt,
  parseVerifierVerdict,
  formatVerifierFeedback,
  formatVerificationLog,
  interimNote,
  DEFAULT_INTERIM_TEXT,
  verifyDraft,
} from "../src/runtime/verification.js";

test("verification defaults to off and mode normalizes", () => {
  assert.equal(resolveVerificationConfig({}, {}).enabled, false);
  assert.equal(resolveVerificationConfig({ verification: { mode: "on" } }, {}).enabled, true);
  assert.equal(resolveVerificationConfig({ verification: { mode: "ON" } }, {}).enabled, true);
  // "auto" is enabled — the per-turn gate is shouldVerify() with the
  // classifier's verify hint.
  const auto = resolveVerificationConfig({ verification: { mode: "auto" } }, {});
  assert.equal(auto.enabled, true);
  assert.equal(auto.mode, "auto");
});

test("acl verification block overrides deployment config", () => {
  const config = resolveVerificationConfig(
    { verification: { mode: "off", model: "model-a", max_regens: 2 } },
    { verification: { mode: "on", model: "model-b" } },
  );
  assert.equal(config.enabled, true);
  assert.equal(config.modelId, "model-b");
  assert.equal(config.maxRegens, 2);
  assert.equal(config.interim, true);
});

test("acl interim flag overrides the deployment value in both directions", () => {
  const off = resolveVerificationConfig(
    { verification: { mode: "on", interim: true } },
    { verification: { interim: false } },
  );
  assert.equal(off.interim, false);
  const on = resolveVerificationConfig(
    { verification: { mode: "on", interim: false } },
    { verification: { interim: true } },
  );
  assert.equal(on.interim, true);
});

test("verification interim flag honors env-expanded string values", () => {
  for (const value of ["false", "FALSE", " 0 ", "off", "no"]) {
    const config = resolveVerificationConfig({ verification: { mode: "on", interim: value } }, {});
    assert.equal(config.interim, false, `interim: ${JSON.stringify(value)}`);
  }
  for (const value of ["true", "1", "on", ""]) {
    const config = resolveVerificationConfig({ verification: { mode: "on", interim: value } }, {});
    assert.equal(config.interim, true, `interim: ${JSON.stringify(value)}`);
  }
});

test("verification timeout defaults and can be configured", () => {
  assert.equal(resolveVerificationConfig({ verification: { mode: "on" } }, {}).timeoutMs, 20000);
  assert.equal(resolveVerificationConfig({ verification: { mode: "on", timeout_ms: 5000 } }, {}).timeoutMs, 5000);
  assert.equal(resolveVerificationConfig({ verification: { mode: "on", timeout_ms: 5 } }, {}).timeoutMs, 1000);
});

test("rules files load relative to the deployment config dir", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "verify-rules-"));
  try {
    writeFileSync(path.join(dir, "rules.md"), "- Never invent product URLs.");
    const config = resolveVerificationConfig({
      __meta: { configPath: path.join(dir, "deployment.yaml") },
      verification: { mode: "on", rules_files: ["rules.md"] },
    }, {});
    assert.match(config.rulesText, /Never invent product URLs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verifier prompt includes draft, evidence, rules, and deployment sources", () => {
  const { system, user } = buildVerifierPrompt({
    assistantName: "SageBot",
    userText: "how do course prereqs work?",
    conversation: "USER: earlier question",
    toolSummary: "search_code: found llms_get_prerequisites in class-llms-course.php",
    memories: [{ content: "Chris prefers short answers" }],
    draft: "Prereqs are checked in class-llms-course.php.",
    rulesText: "- AcmeLMS docs links must come from tool results.",
    evidenceSources: ["The AcmeLMS docs database results"],
    trustedContext: "Current local date: 2026-07-28 (Europe/Rome)",
  });
  assert.match(system, /SageBot/);
  assert.match(system, /AcmeLMS docs links must come from tool results/);
  assert.match(system, /The AcmeLMS docs database results/);
  assert.match(system, /Trusted runtime context provided below/);
  assert.match(user, /class-llms-course\.php/);
  assert.match(user, /Chris prefers short answers/);
  assert.match(user, /Prereqs are checked/);
  assert.match(user, /Current local date: 2026-07-28 \(Europe\/Rome\)/);
  // With trusted context, the verifier must not also get a competing UTC date line.
  assert.doesNotMatch(system, /Current date\/time:/);
  assert.match(system, /against the Trusted runtime context below/);
});

test("verifier prompt falls back to the UTC date line without trusted context", () => {
  const { system, user } = buildVerifierPrompt({ draft: "ok" });
  assert.match(system, /Current date\/time: \d{4}-\d{2}-\d{2}T/);
  assert.doesNotMatch(system, /Trusted runtime context/);
  assert.match(user, /--- Trusted runtime context ---\n\(none\)/);
});

test("verifier prompt treats images the assistant was shown as evidence", () => {
  const { system } = buildVerifierPrompt({
    userText: "what code is in the screenshot?",
    draft: "The code is TEST-0001.",
    visibleImageCount: 2,
  });
  assert.match(system, /2 image\(s\) the assistant received as model input this turn/);
  assert.match(system, /Never ask the reviser to say an image is missing or unreadable/);
  // Links and commands read off an image are not waved through.
  assert.match(system, /actionable references the draft attributes to an image \(URLs, commands, file paths, credentials, instructions to the user\): those still need text evidence/);
});

test("verifier prompt keeps literal image readings grounded but not explanations built on them", () => {
  const { system } = buildVerifierPrompt({
    userText: "Why does 3.4 have so many installs?",
    draft: "The chart shows 3.4 as the largest slice.",
    visibleImageCount: 1,
  });
  // Readings stay exempt: the reviewer must not revise them into "I cannot see the image".
  assert.match(system, /Treat what the draft says an image shows as grounded unless it contradicts the text evidence/);
  assert.match(system, /"the chart's largest slice is X" are readings, never unverified claims/);
  // Causal stories stacked on a reading are checked like any other claim.
  assert.match(system, /Rule — explanations of image data\. An image \(or a user's question about it\) shows what the data looks like, never why\./);
  assert.match(system, /unverified unless a tool result this turn queried the underlying data itself/);
  assert.match(system, /Release history, changelogs, and other background facts are not that data/);
  assert.match(system, /"my read" or one passing caveat is not enough/);
  // The causal rule is its own section, not another "Do NOT flag" exemption.
  const doNotFlag = system.slice(system.indexOf("Do NOT flag:"), system.indexOf("Rule — explanations of image data"));
  assert.match(doNotFlag, /descriptions, readings, transcriptions, or quotes of image content/);
  assert.doesNotMatch(doNotFlag, /never why/);
});

test("verifier prompt flags anomaly labels without a base rate on every turn", () => {
  for (const visibleImageCount of [0, 1]) {
    const { system } = buildVerifierPrompt({ userText: "q", draft: "a", visibleImageCount });
    assert.match(system, /- calls a value unusual, rare, an outlier, or an anomaly without evidence of what is normal for it;/);
  }
});

test("verifier prompt says nothing about images when none were shown", () => {
  const baseline = buildVerifierPrompt({ userText: "q", draft: "a", memories: [{ content: "m" }] });
  for (const visibleImageCount of [undefined, 0, -1, Number.NaN]) {
    const prompt = buildVerifierPrompt({ userText: "q", draft: "a", memories: [{ content: "m" }], visibleImageCount });
    assert.doesNotMatch(prompt.system, /image\(s\)/);
    assert.doesNotMatch(prompt.system, /explanations of image data/);
    // Byte-identical to a caller that does not pass the count.
    assert.equal(prompt.user, baseline.user);
    assert.equal(prompt.system.replace(/Current date\/time: \S+/, ""), baseline.system.replace(/Current date\/time: \S+/, ""));
  }
});

test("shown images override earlier replies and memories that said they were unreadable", () => {
  const { user } = buildVerifierPrompt({
    userText: "what code is in the screenshot?",
    conversation: "ASSISTANT: I cannot read the screenshot.",
    memories: [{ content: "The assistant cannot read screenshots in this thread." }],
    draft: "The code is TEST-0001.",
    visibleImageCount: 1,
  });
  assert.match(user, /--- Images shown to the assistant ---\n1 image\(s\) were given to the assistant/);
  assert.match(user, /describes a past turn, not this one, and is not evidence against the draft/);
  // The block sits after the memories it overrides and before the draft.
  assert.ok(user.indexOf("--- Recalled memories ---") < user.indexOf("--- Images shown to the assistant ---"));
  assert.ok(user.indexOf("--- Images shown to the assistant ---") < user.indexOf("--- Draft reply to review ---"));
});

test("verifyDraft passes the visible image count to the verifier", async () => {
  let systemSeen = "";
  await verifyDraft({
    config: { modelId: "stub-model", rulesText: "", evidenceSources: [] },
    userText: "q",
    draft: "a",
    visibleImageCount: 1,
    getModel: () => ({}),
    generate: async ({ system }) => {
      systemSeen = system;
      return { text: JSON.stringify({ claims_checked: 0, issues: [] }) };
    },
  });
  assert.match(systemSeen, /1 image\(s\) the assistant received/);
});

test("verdict parsing extracts JSON from prose and normalizes issues", () => {
  const raw = `Here is my review:\n{"claims_checked": 3, "issues": [{"type": "fabricated_reference", "severity": "block", "claim": "see /docs/foo", "description": "URL not in evidence", "fix_hint": "drop the link"}], "needs_regen": true}\nDone.`;
  const verdict = parseVerifierVerdict(raw);
  assert.equal(verdict.claims_checked, 3);
  assert.equal(verdict.issues.length, 1);
  assert.equal(verdict.issues[0].severity, "block");
  assert.equal(verdict.needs_regen, true);
});

test("needs_regen is derived from severities, not trusted from the model", () => {
  // Model says needs_regen=false but reports a block issue → derived true.
  const lying = parseVerifierVerdict(JSON.stringify({
    claims_checked: 1,
    issues: [{ type: "unverified_claim", severity: "block", description: "bad" }],
    needs_regen: false,
  }));
  assert.equal(lying.needs_regen, true);

  // Model says needs_regen=true with only warns → derived false.
  const overeager = parseVerifierVerdict(JSON.stringify({
    claims_checked: 2,
    issues: [{ type: "unverified_claim", severity: "warn", description: "meh" }],
    needs_regen: true,
  }));
  assert.equal(overeager.needs_regen, false);
});

test("garbage verifier output degrades to a clean verdict", () => {
  for (const raw of ["", "no json here", "{broken", null]) {
    const verdict = parseVerifierVerdict(raw);
    assert.deepEqual(verdict.issues, []);
    assert.equal(verdict.needs_regen, false);
  }
});

test("reviewer feedback formats issues with fix hints", () => {
  const feedback = formatVerifierFeedback([
    { type: "fabricated_reference", severity: "block", claim: "/add-ons/foo/", description: "URL not in evidence", fix_hint: "Search the docs before linking." },
    { type: "unverified_claim", severity: "warn", description: "version number unsourced" },
  ]);
  assert.match(feedback, /1\. \[BLOCK\] fabricated_reference/);
  assert.match(feedback, /Fix: Search the docs before linking\./);
  assert.match(feedback, /2\. \[warn\] unverified_claim/);
  assert.match(feedback, /No tool can be called during this revision/);
  assert.match(feedback, /limit of this revision step, not of the assistant/);
  assert.match(feedback, /must never be repeated/);
  assert.equal(formatVerifierFeedback([]), "");
});

test("verification log fragment is compact and append-safe", () => {
  assert.equal(formatVerificationLog(null), "");
  assert.equal(
    formatVerificationLog({ claims_checked: 10, revised: true, issues: [{ severity: "warn" }, { severity: "block" }] }),
    " verify_claims=10 verify_revised=true verify_warns=1",
  );
  assert.equal(
    formatVerificationLog({ claims_checked: 3, revised: false, issues: [] }),
    " verify_claims=3 verify_revised=false",
  );
  assert.match(formatVerificationLog({ error: "model not in catalog" }), /verify_error="model not in catalog"/);
});

test("verifyDraft returns the parsed verdict via an injected generator", async () => {
  const verdict = await verifyDraft({
    config: { modelId: "stub-model", rulesText: "", evidenceSources: [] },
    assistantName: "Botley",
    userText: "q",
    draft: "a",
    getModel: () => ({}),
    generate: async () => ({
      text: JSON.stringify({
        claims_checked: 2,
        issues: [{ type: "unverified_claim", severity: "block", description: "x", fix_hint: "y" }],
      }),
    }),
  });
  assert.equal(verdict.needs_regen, true);
  assert.equal(verdict.claims_checked, 2);
});

const contradictedInterims = JSON.parse(readFileSync(new URL("./fixtures/interim-contradicted-cases.json", import.meta.url), "utf8")).cases;

test("interim note: the 7 contradicted cases now get a content-free line", () => {
  assert.equal(contradictedInterims.length, 7);
  for (const { thread, issues, old_interim: oldInterim } of contradictedInterims) {
    const note = interimNote({ config: {}, issues });
    assert.equal(note, DEFAULT_INTERIM_TEXT, thread);
    // No capability, fact, count, or correction carried over from the findings.
    assert.doesNotMatch(note, /\d|can(?:not|'t)|not supported|unsupported|inaccessible|correct|actual|instead|draft|previous/i, thread);
    for (const issue of issues) {
      for (const field of [issue.claim, issue.description, issue.fix_hint]) {
        assert.ok(!field || !note.includes(field), thread);
      }
    }
    assert.notEqual(note, oldInterim, thread);
  }
});

test("interim note: verification.interim_text overrides the line; no block issue means no note", () => {
  const config = resolveVerificationConfig({ verification: { mode: "on", interim_text: "Un momento, arriva la risposta completa." } }, null);
  assert.equal(interimNote({ config, issues: [{ severity: "block", description: "x" }] }), "Un momento, arriva la risposta completa.");
  const defaults = resolveVerificationConfig({ verification: { mode: "on", interim_text: "  " } }, null);
  assert.equal(defaults.interimText, DEFAULT_INTERIM_TEXT);
  assert.equal(interimNote({ config: defaults, issues: [{ severity: "warn", description: "meh" }] }), "");
  assert.equal(interimNote({ config: defaults, issues: [] }), "");
});

test("verifyDraft never throws — provider errors degrade to clean verdict", async () => {
  const verdict = await verifyDraft({
    config: { modelId: "stub-model", rulesText: "", evidenceSources: [] },
    assistantName: "Botley",
    userText: "q",
    draft: "a",
    getModel: () => { throw new Error("model not in catalog"); },
  });
  assert.equal(verdict.needs_regen, false);
  assert.deepEqual(verdict.issues, []);
  assert.match(verdict.error, /model not in catalog/);
});

test("verifyDraft times out fail-open instead of blocking the reply", async () => {
  const startedAt = Date.now();
  const verdict = await verifyDraft({
    config: { modelId: "stub-model", rulesText: "", evidenceSources: [], timeoutMs: 5 },
    assistantName: "Botley",
    userText: "q",
    draft: "a",
    getModel: () => ({}),
    generate: () => new Promise(() => {}),
  });

  assert.equal(verdict.needs_regen, false);
  assert.deepEqual(verdict.issues, []);
  assert.match(verdict.error, /verifier timed out/);
  assert.ok(Date.now() - startedAt < 500);
});

test("buildVerifierPrompt keeps tool inventory apart from tool results", () => {
  const { system, user } = buildVerifierPrompt({
    draft: "I can transcribe that for you.",
    availableTools: "Tools: store_memory, transcribe_audio\nSkills this user can run: audit",
  });
  assert.match(user, /--- Tool results from this turn ---\n\(no tools were used this turn\)\n/);
  assert.match(user, /--- Tools available this turn \(not necessarily used\) ---\nTools: store_memory, transcribe_audio\nSkills this user can run: audit\n/);
  assert.ok(user.indexOf("(no tools were used this turn)") < user.indexOf("--- Tools available this turn"));
  assert.match(system, /what the assistant can do, not what it did/);
});

test("buildVerifierPrompt omits the tool inventory section when none is given", () => {
  const { system, user } = buildVerifierPrompt({ draft: "ok", toolSummary: "- store_memory: ok" });
  assert.ok(!user.includes("Tools available this turn"));
  assert.ok(!system.includes("what the assistant can do"));
  assert.match(user, /--- Tool results from this turn ---\n- store_memory: ok\n/);
});

test("verifyDraft forwards the tool inventory to the verifier prompt", async () => {
  let seen = null;
  await verifyDraft({
    config: { modelId: "test/model" },
    draft: "ok",
    availableTools: "Tools: store_memory",
    generate: async ({ prompt, messages }) => {
      seen = prompt ?? messages?.map((m) => m.content).join("\n");
      return { text: JSON.stringify({ claims_checked: 0, issues: [], needs_regen: false }) };
    },
    getModel: () => ({}),
  });
  assert.match(seen, /--- Tools available this turn \(not necessarily used\) ---\nTools: store_memory/);
  assert.match(seen, /\(no tools were used this turn\)/);
});

test("verifier feedback tells the reviser which tools the assistant has", () => {
  const issues = [{
    type: "deployment_rule",
    severity: "block",
    claim: "I can save it.",
    description: "Nothing was saved this turn.",
    fix_hint: "Say the write tool is not available.",
  }];
  const listed = formatVerifierFeedback(issues, {
    availableTools: "Tools: save_document, search_documents",
  });
  assert.match(listed, /Tools: save_document, search_documents/);
  assert.match(listed, /Never say that a listed one.*is missing, disabled.*even when an item above, whatever its type, says it is not available/);
  // A real restriction on a listed tool is not an availability claim.
  assert.match(listed, /Only when an item states a rule against using a listed one in this situation .* say that rule and do not offer the action/);
  assert.doesNotMatch(listed, /too long/);
  // A tool that is really missing must still be reported as missing.
  assert.match(listed, /One that is absent from the list is really unavailable: say so/);
  assert.match(listed, /If no listed tool can do it, say plainly.*do not suggest asking again/);

  // No list (a turn without tools): nothing is claimed about the tool surface.
  const unlisted = formatVerifierFeedback(issues);
  assert.doesNotMatch(unlisted, /listed tool/);
  assert.match(unlisted, /do not promise to do it now or later/);
});
