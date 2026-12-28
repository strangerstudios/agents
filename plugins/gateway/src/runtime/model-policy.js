import { generateText } from "ai";
import { AUTO_CLASSIFIER_MODEL_ID, getModelDefinition } from "../providers/catalog.js";
import { decide, isDecisionsModel, noulYes } from "../providers/decisions.js";
import { getLanguageModel } from "../providers/language-model.js";

function minimumTierIndex(tier) {
  return ["base", "mid", "top"].indexOf(tier || "base");
}

function coerceTier(tier, minimumTier) {
  const current = minimumTierIndex(tier);
  const minimum = minimumTierIndex(minimumTier);
  return ["base", "mid", "top"][Math.max(current, minimum, 0)];
}

export function clampTier(tier, maxTier) {
  const cap = minimumTierIndex(maxTier);
  if (!maxTier || cap < 0) return tier;
  const current = minimumTierIndex(tier);
  return ["base", "mid", "top"][Math.min(Math.max(current, 0), cap)];
}

// Fallback verify hint for the claims verification pass (mode: auto) when no
// LLM classifier decision is available: factual/technical asks where the
// reply will likely assert checkable claims. Tuned from the 2026-06-09 replay
// data — flagged turns were how-does-X-work, code, config, and link asks.
const VERIFY_SIGNALS = [
  /\bhow (do|does|can|should|would)\b/,
  /\bwhat (code|hook|filter|function|setting|version)\b/,
  /\bdocs?\b/,
  /\blinks?\b/,
  /\burl\b/,
  /\bdeprecat/,
  /\berror\b/,
  /\bversion\b/,
  /\bgateway\b/,
  /\bwebhook\b/,
  /\bshortcode\b/,
  /\badd.?on\b/,
  /\bplugin\b/,
];

function verifyHintByRegex(lower, tier) {
  if (tier === "top") return true;
  return VERIFY_SIGNALS.some((re) => re.test(lower));
}

function pickTierByRegex(text, { hasImages = false } = {}) {
  const lower = String(text || "").toLowerCase();
  if (hasImages) {
    return { tier: "top", reason: "image-attached", method: "regex", verify: true };
  }

  const topSignals = [
    /\bstrateg/,
    /\bplan(ning)?\b/,
    /\barchitect/,
    /\bdebug\b/,
    /\bwhy (is|does|did|isn't|doesn't)\b/,
    /\bcompare\b/,
    /\baudit\b/,
    /\banalyz/,
    /\brefactor\b/,
    /\broot cause\b/,
  ];
  if (topSignals.some((re) => re.test(lower))) {
    return { tier: "top", reason: "complex", method: "regex", verify: true };
  }

  const midSignals = [
    /\bwrite\b/,
    /\bdraft\b/,
    /\brewrite\b/,
    /\bemail\b/,
    /\bblog\b/,
    /\bcreate\b/,
    /\bmake it\b/,
    /\bgo ahead\b/,
    /\bsummar(y|ize)\b/,
  ];
  if (midSignals.some((re) => re.test(lower))) {
    return { tier: "mid", reason: "writing", method: "regex", verify: verifyHintByRegex(lower, "mid") };
  }

  return { tier: "base", reason: "default", method: "regex", verify: verifyHintByRegex(lower, "base") };
}

function describeTierModels(tiers) {
  if (!tiers || typeof tiers !== "object") return "";
  const lines = ["base", "mid", "top"]
    .map((tier) => {
      const config = tiers[tier];
      const modelId = typeof config === "string" ? config : config?.model;
      return modelId ? `${tier}: ${modelId}` : null;
    })
    .filter(Boolean);
  return lines.join("\n");
}

function tierModelMap(tiers) {
  if (!tiers || typeof tiers !== "object") return null;
  const entries = ["base", "mid", "top"]
    .map((tier) => {
      const config = tiers[tier];
      return [tier, typeof config === "string" ? config : config?.model];
    })
    .filter(([, modelId]) => modelId);
  return entries.length ? Object.fromEntries(entries) : null;
}

/** True when base, mid, and top resolve to the same model and reasoning effort. */
function tiersAreUniform(tiers, defaultEffort) {
  if (!tiers || typeof tiers !== "object") return false;
  const keys = ["base", "mid", "top"].map((tier) => {
    const config = tiers[tier];
    const normalized = typeof config === "string" ? { model: config } : config;
    const effort = String(normalized?.reasoning_effort ?? defaultEffort ?? "").toLowerCase();
    return normalized?.model ? `${normalized.model}|${effort}` : null;
  });
  return keys[0] !== null && keys.every((key) => key === keys[0]);
}

/**
 * Deployment-written routing rules for the tier classifier (policy
 * `classifier_guidance`): a string or a list of strings. The core adds no
 * vocabulary of its own; the deployment decides which turns need which tier.
 */
export function normalizeClassifierGuidance(guidance) {
  const lines = Array.isArray(guidance) ? guidance : [guidance];
  return lines
    .filter((line) => {
      if (typeof line === "string") return true;
      // A YAML rule containing ": " parses as a map, not a string; say so
      // instead of silently losing the rule.
      if (line !== undefined && line !== null) {
        console.error("[model-policy] classifier_guidance entry ignored (expected string)");
      }
      return false;
    })
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

/**
 * State and typed questions for a Decisions-model tier classifier. Mirrors the chat
 * classifier's rules: lowest sufficient tier, explicit requests override.
 * examples: optional [{ input, label: { tier, verify } }] from the deployment policy.
 * guidance: optional policy `classifier_guidance` (string or list of strings), added
 * as `deployment_rules` when non-empty.
 */
export function buildTierDecisionRequest(text, conversation, { tiers = null, examples = [], guidance = null } = {}) {
  const tierModels = tierModelMap(tiers);
  const deploymentRules = normalizeClassifierGuidance(guidance);
  return {
    state: {
      task: "Classify the next assistant turn. Pick the lowest tier that can do the job well; an explicit tier request overrides. Decide separately whether factual claims need verification.",
      tier_definitions: {
        base: "Simple chat, acknowledgements, lightweight questions.",
        mid: "Writing, editing, normal technical help, or a single factual lookup/tool result.",
        top: "Multi-step reasoning, debugging, architecture, risk analysis, or synthesis across sources.",
      },
      verify_rule: "True for likely checkable claims such as product/API behavior, code/configuration guidance, versions, links, documentation, or troubleshooting. False for chat, opinions, scheduling, copy-editing, and creative writing.",
      labeled_examples: Array.isArray(examples) ? examples : [],
      ...(deploymentRules
        ? {
            deployment_rules: deploymentRules,
            deployment_rules_precedence: "The deployment rules take precedence over the tier definitions and the lowest-tier preference. Only an explicit model or tier request overrides them.",
          }
        : {}),
      input: { recent_conversation: conversation || null, latest_user_message: text || "" },
      ...(tierModels ? { tier_models: tierModels } : {}),
      explicit_request_rule: "If the latest message explicitly asks for a specific model (by name, even loosely) or a specific tier, pick the tier whose model matches that request. An explicit request overrides everything else.",
    },
    questions: {
      tier: {
        type: "choice",
        instructions: "Which response tier should handle the latest user message?",
        criteria: {
          base: "The base tier definition is the lowest sufficient tier.",
          mid: "The mid tier definition is the lowest sufficient tier.",
          top: "The task requires the top tier definition or explicitly requests it.",
        },
      },
      verify: {
        type: "noul",
        instructions: "Should the eventual reply receive a factual-claims verification pass?",
        criteria: { true: "The verify rule applies.", false: "The verify rule does not apply." },
      },
    },
  };
}

async function pickTierByDecisions(text, conversation, { modelId, tiers, examples, guidance }) {
  const { state, questions } = buildTierDecisionRequest(text, conversation, { tiers, examples, guidance });
  const { answers } = await decide({ modelId, state, questions });
  const tier = answers.tier?.choice;
  if (!["base", "mid", "top"].includes(tier)) throw new Error("No tier in Decisions answer");
  return { tier, reason: `decisions:${modelId}`, method: "decisions", verify: noulYes(answers.verify) };
}

/** The chat classifier to use: the configured model when the catalog knows it, else the default. */
function chatClassifierId(modelId) {
  if (typeof modelId !== "string" || !modelId) return AUTO_CLASSIFIER_MODEL_ID;
  try {
    getModelDefinition(modelId);
    return modelId;
  } catch {
    return AUTO_CLASSIFIER_MODEL_ID;
  }
}

/** The chat classifier prompt; `guidance` is the policy's `classifier_guidance`. */
export function buildTierClassifierPrompt(text, conversation, { tiers = null, guidance = null } = {}) {
  const tierModels = describeTierModels(tiers);
  const deploymentRules = normalizeClassifierGuidance(guidance);
  return [
    "Pick the best response tier for the next assistant turn, and whether the reply should get a claims-verification pass.",
    "Return JSON only: {\"tier\":\"base|mid|top\",\"verify\":true|false,\"reason\":\"short reason\"}",
    "",
    ...(tierModels
      ? [
          "Models behind each tier:",
          tierModels,
          "",
          "If the latest user message explicitly asks for a specific model (by name, even loosely — \"use GPT 5.6 Terra\", \"answer with Opus\") or a specific tier, pick the tier whose model matches that request. An explicit request overrides everything below.",
          "",
        ]
      : []),
    "Pick the LOWEST tier that can do the job well. Only escalate when the task genuinely needs it. When torn between two tiers, choose the lower one.",
    "",
    "base: simple chat, acknowledgements, lightweight Q&A.",
    "mid: writing, editing, normal technical help, and single-step factual lookups — including ones that call a tool to fetch and report a value (e.g. \"how many unique visits last week via GA4\", reading a file, looking up one doc). Using a tool does NOT by itself mean top.",
    "top: multi-step reasoning, debugging, architecture, or synthesizing across several sources/documents into one coherent answer (e.g. \"how do I sell a private coaching program with drip content + payment gating\" must combine memberships, drip, access plans, and recurring billing — that is top).",
    "",
    "verify=true when the reply will likely assert checkable factual claims: how a product/plugin/API behaves, code or configuration guidance, versions, links/docs, troubleshooting an error. Questions about the assistant's own capabilities, skills, or access also count — self-descriptions are checkable claims (2026-06-09 replay: a capability answer fabricated a skill list).",
    "verify=false for chitchat, acknowledgements, opinions, scheduling, copy-editing requests, and purely creative writing.",
    "",
    ...(deploymentRules
      ? [
          "Deployment routing rules. They take precedence over the tier descriptions and the lowest-tier preference above; only an explicit model or tier request overrides them:",
          deploymentRules,
          "",
        ]
      : []),
    "Recent conversation:",
    conversation || "(none)",
    "",
    "Latest user message:",
    text || "(empty)",
  ].join("\n");
}

async function pickTierByClassifier(text, conversation, { hasImages = false, tiers = null, modelId = null, examples = [], guidance = null } = {}) {
  if (isDecisionsModel(modelId)) {
    try {
      return await pickTierByDecisions(text, conversation, { modelId, tiers, examples, guidance });
    } catch (error) {
      console.error(`[model-policy] Decisions classifier ${modelId} failed, using chat classifier: ${error.message}`);
    }
  }
  try {
    const model = getLanguageModel(chatClassifierId(isDecisionsModel(modelId) ? null : modelId));
    const prompt = buildTierClassifierPrompt(text, conversation, { tiers, guidance });
    const { text: response } = await generateText({
      model,
      prompt,
      temperature: 0,
      maxOutputTokens: 120,
    });
    const parsed = JSON.parse(response);
    if (!parsed?.tier) throw new Error("No tier in classifier response");
    return {
      tier: parsed.tier,
      reason: parsed.reason || "classifier",
      method: "llm",
      // Missing/invalid verify falls back to the conservative heuristic.
      verify: typeof parsed.verify === "boolean"
        ? parsed.verify
        : verifyHintByRegex(String(text || "").toLowerCase(), parsed.tier),
    };
  } catch (error) {
    console.error(`[model-policy] chat classifier failed, using regex tier fallback: ${error.message}`);
    return pickTierByRegex(text, { hasImages });
  }
}

/**
 * How a policy treats a turn with images: "upgrade" (default) forces the top
 * tier so an image-capable model answers; "keep" routes the turn normally and
 * leaves the images to the analyze_image tool when the chosen model is
 * text-only. Deployments that would rather pay for a description than a
 * top-tier turn set `image_routing: keep`.
 */
export function resolveImageRouting(policy) {
  const configured = policy?.image_routing;
  if (configured === undefined || configured === null || configured === "") return "upgrade";
  if (configured === false) return "keep";
  if (configured === true) return "upgrade";
  const normalized = String(configured).trim().toLowerCase();
  if (["keep", "none", "off", "false", "no"].includes(normalized)) return "keep";
  if (["upgrade", "top", "on", "true", "yes"].includes(normalized)) return "upgrade";
  console.error(`[model-policy] unknown image_routing "${configured}" — using "upgrade"`);
  return "upgrade";
}

/** The tier a turn earned for sticky promotion, or null when the label isn't a routing decision. */
export function stickyTierToPromote(resolvedModel) {
  if (!resolvedModel || resolvedModel.method === "uniform-tiers") return null;
  return resolvedModel.proposedTier ?? resolvedModel.tier ?? null;
}

export async function resolveModelPolicy({ policy, text, conversation, hasImages = false, stickyTier = null, maxTier = null }) {
  const strategy = policy?.strategy || "fixed";
  // With image_routing: keep, images stop influencing tier selection entirely —
  // the turn is classified on its text like any other.
  const imagesForceTop = hasImages && resolveImageRouting(policy) === "upgrade";
  if (strategy === "fixed") {
    return {
      modelId: policy.model,
      tier: null,
      reason: "fixed",
      method: "fixed",
      // Fixed policies skip the classifier; the regex heuristic still
      // supplies a verify hint so verification mode "auto" works everywhere.
      verify: pickTierByRegex(text, { hasImages: imagesForceTop }).verify,
    };
  }

  // Image turns route straight to top tier — no point burning a classifier
  // call, and the classifier path previously ignored hasImages entirely.
  // Uniform tiers skip it too: every tier answers with the same model, so the
  // regex heuristic supplies the tier label and verify hint.
  const tierDecision = imagesForceTop
      ? { tier: "top", reason: "image-attached", method: "regex", verify: true }
    : tiersAreUniform(policy.tiers, policy.reasoning_effort)
      ? { ...pickTierByRegex(text), reason: "uniform-tiers", method: "uniform-tiers" }
    : (policy.classifier_model
      ? await pickTierByClassifier(text, conversation, {
        hasImages: imagesForceTop,
        tiers: policy.tiers,
        modelId: policy.classifier_model,
        examples: policy.classifier_examples,
        guidance: policy.classifier_guidance,
      })
      : pickTierByRegex(text, { hasImages: imagesForceTop }));

  const minimumTier = coerceTier(policy.minimum_tier, stickyTier);
  const uncappedTier = coerceTier(tierDecision.tier, minimumTier);
  let tier = clampTier(uncappedTier, maxTier);
  let tierConfig = policy?.tiers?.[tier];
  // If a capped turn lands on "mid" and the policy only defines "base", fall back to "base".
  if (!tierConfig && maxTier && tier === "mid" && policy?.tiers?.base) {
    tier = "base";
    tierConfig = policy.tiers.base;
  }
  const normalizedTierConfig = typeof tierConfig === "string" ? { model: tierConfig } : tierConfig;
  const modelId = normalizedTierConfig?.model;
  if (!modelId) {
    throw new Error(`No model configured for tier "${tier}"`);
  }

  let reason = stickyTier && minimumTier === stickyTier && uncappedTier !== tierDecision.tier
    ? `${tierDecision.reason || "policy"}+sticky-${stickyTier}`
    : tierDecision.reason;
  if (maxTier && tier !== uncappedTier) {
    reason = `${reason || "policy"}+cap-${tier}`;
  }

  return {
    modelId,
    reasoningEffort: normalizedTierConfig.reasoning_effort,
    tier,
    proposedTier: tierDecision.tier,
    reason,
    method: tierDecision.method,
    verify: tierDecision.verify ?? verifyHintByRegex(String(text || "").toLowerCase(), tier),
  };
}
