/**
 * Auto model routing for Stranger Agents.
 *
 * Three tiers read from the model list (via "tier" field):
 *   base — cheap, general chat and Q&A
 *   mid  — writing, content production, tool loops
 *   top  — strategy, planning, debugging, architecture
 *
 * Default (models.ts): Haiku (base) → Sonnet (mid) → Opus (top)
 * Override via config/models.json with your own tier assignments.
 */
import { generateText } from "ai";
import { z } from "zod";
import { getLanguageModel } from "./providers";
import { buildAutoTierDecisionRequest, parseAutoTierAnswers } from "./auto-decision";
import { decide, isDecisionsModel } from "./decisions";
import { getAutoTierModel, getChatClassifierModelId, getClassifierModelId, isClassifierAvailable } from "./models";

export type AutoDecision = {
  model: string;
  reason: string;
  classifier: string;
  method: "llm" | "decisions" | "regex";
  /** Mode classification (if requested + available). */
  suggestedMode?: string;
  /** 0..1 confidence of the suggestedMode. Absent on regex fallback. */
  modeConfidence?: number;
};

/**
 * Regex fallback when the classifier model is unavailable or fails.
 */
export function pickAutoModelByRegex(
  userText: string,
  hasToolCalls?: boolean,
): AutoDecision {
  const lower = userText.toLowerCase();

  // Top tier: strategy, planning, architecture, deep analysis
  const topSignals = [
    /\bstrateg/,
    /\bplan(ning)?\b/,
    /\barchitect/,
    /\banalyz/,
    /\baudit\b/,
    /\bcompare\b/,
    /\bevaluat/,
    /\bposition/,
    /\bcompetit/,
    /\bcontent (strategy|plan|calendar)/,
    /\beditorial (strategy|calendar)/,
    /\bbig picture\b/,
    /\bthink (through|about|deeply)/,
    /\bbrainstorm\b/,
    /\bwhat('s| is) (the best|our) (approach|strategy|plan)/,
    /\bhow should (we|i) (approach|think about|structure)/,
    /\bdebug\b/,
    /\brefactor\b/,
    /\bsecurity (review|audit)/,
    /\broot cause/,
    /\bwhy (is|does|did|isn't|doesn't)/,
    /\bdiagnos/,
    /\bdesign (system|pattern|decision)/,
    /\btrade.?off/,
  ];
  for (const re of topSignals) {
    if (re.test(lower)) {
      return {
        model: getAutoTierModel("top"),
        reason: "strategy",
        classifier: "regex",
        method: "regex",
      };
    }
  }

  // Mid tier: writing, producing, creating content
  const midSignals = [
    /\bwrite\b/,
    /\bdraft\b/,
    /\bcreate\b/,
    /\bgenerate\b/,
    /\bcompose\b/,
    /\bgo ahead\b/,
    /\bdo it\b/,
    /\blet'?s go\b/,
    /\bmake it\b/,
    /\bship it\b/,
    /\bproduce\b/,
    /\bbuild (it|the|this|that|a|an)\b/,
    /\byes[,.]?\s*(please|go|write|draft|do|that)/,
    /\bsounds good\b/,
    /\blooks good.*go\b/,
    /\bgo for it\b/,
    /\bapply\b.*skill/,
    /\brun\b.*skill/,
    /\brun on\b/,
    /\bupdate (the |this |my )?doc/,
    /\brewrite\b/,
    /\brevise\b/,
    /\bedit (the |this |my )?doc/,
    /\bblog (post|article)/,
    /\barticle\b/,
    /\bemail\b/,
    /\bnewsletter\b/,
    /\bcopy\b/,
    /\bsummar(y|ize)\b/,
    /\boutline\b/,
  ];
  for (const re of midSignals) {
    if (re.test(lower))
      return {
        model: getAutoTierModel("mid"),
        reason: "writing",
        classifier: "regex",
        method: "regex",
      };
  }

  // Active tool loops escalate to mid tier
  if (hasToolCalls) {
    return {
      model: getAutoTierModel("mid"),
      reason: "tool-loop",
      classifier: "regex",
      method: "regex",
    };
  }

  // Default: base tier
  return {
    model: getAutoTierModel("base"),
    reason: "base",
    classifier: "regex",
    method: "regex",
  };
}

const classifierOutputSchema = z.object({
  tier: z.enum(["base", "mid", "top"]),
  reason: z
    .string()
    .min(1)
    .max(120),
  // Optional mode classification — present when modes were supplied.
  mode: z.string().min(1).max(40).optional(),
  mode_confidence: z.number().min(0).max(1).optional(),
});

type ClassifierMessage = {
  role: "user" | "assistant";
  content: string;
};

function supportsClassifierModel(modelId = getClassifierModelId()): boolean {
  return isClassifierAvailable(modelId);
}

function buildConversationContext(messages: ClassifierMessage[]): string {
  if (messages.length === 0) return "(no prior conversation)";

  const trimmed = messages
    .slice(-8)
    .map((message) => {
      const text = message.content.replace(/\s+/g, " ").trim().slice(0, 800);
      return `${message.role.toUpperCase()}: ${text}`;
    });

  return trimmed.join("\n");
}

/**
 * Pick the right response model for an auto-routed turn.
 * Uses Gemini 3.1 Flash-Lite as a cheap classifier when available,
 * then falls back to the existing regex heuristics.
 */
export async function pickAutoModel(
  userText: string,
  options?: {
    hasToolCalls?: boolean;
    hasImages?: boolean;
    conversation?: ClassifierMessage[];
    /** Currently selected chat mode (sticky bias). */
    currentMode?: string;
    /** Available modes the classifier may pick from. */
    availableModes?: Array<{ id: string; name: string; prompt?: string }>;
  }
): Promise<AutoDecision> {
  // Images always go to top tier — skip classifier
  if (options?.hasImages) {
    return {
      model: getAutoTierModel("top"),
      reason: "image-attached",
      classifier: "regex",
      method: "regex",
    };
  }

  if (!supportsClassifierModel()) {
    return pickAutoModelByRegex(userText, options?.hasToolCalls);
  }

  const conversation = buildConversationContext(options?.conversation || []);
  const modes = options?.availableModes || [];
  const classifierId = getClassifierModelId();
  if (isDecisionsModel(classifierId)) {
    try {
      const { state, questions } = buildAutoTierDecisionRequest(userText, conversation, {
        tierModels: { base: getAutoTierModel("base"), mid: getAutoTierModel("mid"), top: getAutoTierModel("top") },
        hasToolCalls: options?.hasToolCalls,
        modes,
        currentMode: options?.currentMode,
      });
      const { answers } = await decide({ modelId: classifierId, state, questions });
      const { tier, suggestedMode, modeConfidence } = parseAutoTierAnswers(answers, modes);
      return {
        model: getAutoTierModel(tier),
        reason: `decisions:${classifierId}`,
        classifier: classifierId,
        method: "decisions",
        suggestedMode,
        modeConfidence,
      };
    } catch (error) {
      console.error(`[auto-model] Decisions classifier ${classifierId} failed, using chat classifier:`, error);
    }
  }

  const chatClassifierId = getChatClassifierModelId();
  if (!supportsClassifierModel(chatClassifierId)) {
    return pickAutoModelByRegex(userText, options?.hasToolCalls);
  }

  try {
    const classifierModel = await getLanguageModel(chatClassifierId);
    const toolLoopNote = options?.hasToolCalls
      ? "This conversation already has active or recent tool calls. Prefer at least mid unless the latest user message is clearly trivial."
      : "No active tool loop is in progress.";

    const wantsMode = modes.length > 0;
    const modesBlock = wantsMode
      ? [
          "",
          "Modes (pick the id that best matches the user's intent for the next turn):",
          ...modes.map((m) => `- ${m.id}: ${m.prompt ? m.prompt.split(/[.!?]/)[0].trim() : m.name}`),
          options?.currentMode ? `Current mode: ${options.currentMode}. Stay sticky unless the user's intent has clearly shifted.` : "Current mode: chat.",
          "Return mode_confidence as 0..1. Use ≥0.85 only when you're confident a switch is warranted.",
        ].join("\n")
      : "";

    const jsonShape = wantsMode
      ? '{"tier":"base|mid|top","reason":"short reason","mode":"<mode-id>","mode_confidence":0.0}'
      : '{"tier":"base|mid|top","reason":"short reason"}';

    const { text } = await generateText({
      model: classifierModel,
      temperature: 0,
      maxOutputTokens: 160,
      prompt: [
        "Pick the best response tier for the next assistant turn.",
        "",
        "Tiers:",
        "- base: simple chat, short answers, acknowledgements, lightweight Q&A",
        "- mid: writing, drafting, editing, technical explanation, normal tool use",
        "- top: strategy, planning, debugging, architecture, deep analysis",
        "",
        "Return the tier that should handle the final response, not the classifier itself.",
        toolLoopNote,
        modesBlock,
        "",
        "Recent conversation:",
        conversation,
        "",
        "Latest user message:",
        userText || "(empty)",
        "",
        `Respond with JSON only: ${jsonShape}`,
      ].filter(Boolean).join("\n"),
    });

    const parsed = classifierOutputSchema.parse(JSON.parse(text));

    // Validate suggested mode exists in available list; drop if not.
    const validMode = wantsMode && parsed.mode && modes.some((m) => m.id === parsed.mode)
      ? parsed.mode
      : undefined;

    return {
      model: getAutoTierModel(parsed.tier),
      reason: parsed.reason,
      classifier: chatClassifierId,
      method: "llm",
      suggestedMode: validMode,
      modeConfidence: validMode ? parsed.mode_confidence : undefined,
    };
  } catch {
    return pickAutoModelByRegex(userText, options?.hasToolCalls);
  }
}

/**
 * Simple hash for cache keys.
 */
export function simpleHash(str: string): string {
  let h = 0;
  for (let i = 0; i < str.length; i++) {
    h = ((h << 5) - h + str.charCodeAt(i)) | 0;
  }
  return h.toString(36);
}
