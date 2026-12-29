import type { JSONValue } from "@ai-sdk/provider";
import { decisionsReachable, isDecisionsModel } from "./decisions";
export type ModelProvider = "anthropic" | "anthropic-compatible" | "openai" | "google" | "openai-compatible" | "autohub" | "auto";
export type AutoTier = "base" | "mid" | "top";
export const AUTO_CLASSIFIER_MODEL_ID = "google/gemini-3.1-flash-lite-preview";

export type ReasoningLevel = "off" | "low" | "medium" | "high" | "xhigh" | "max";

export type ChatModel = {
  id: string;
  name: string;
  provider: ModelProvider;
  supportsTools: boolean;
  note: string;
  tier?: AutoTier;
  /** Marks this model as the auto-router/verification classifier. Falls back to AUTO_CLASSIFIER_MODEL_ID. */
  classifier?: boolean;
  hiddenInPicker?: boolean;
  /** Maximum combined input/output context supported by the provider model. */
  contextWindow?: number;
  /** Proactive input ceiling. Defaults to 70% of contextWindow minus reserve. */
  inputBudgetTokens?: number;
  /** Optional cheaper model used for iterative conversation checkpoints. */
  compactionModel?: string;
  baseURL?: string;
  headers?: Record<string, string>;
  authCommand?: string;
  /** Provider-native model id when `id` is a catalog alias (e.g. x-ai/grok-4.5 → grok-4.5). */
  apiModelId?: string;
  defaultProviderOptions?: Record<string, Record<string, JSONValue>>;
  /** openai-compatible only: endpoint accepts response_format json_schema. */
  supportsStructuredOutputs?: boolean;
  reasoning?: {
    levels: ReasoningLevel[];
    default: ReasoningLevel;
  };
  // OpenRouter provider-routing object, forwarded verbatim as the request
  // body's `provider` field (openai-compatible models only).
  openRouterRouting?: Record<string, unknown>;
};

/**
 * Default models — used when config/models.json doesn't exist.
 * Includes a reasonable set of OpenRouter models out of the box.
 * To customize, copy config/models.example.json to config/models.json.
 *
 * The "tier" field controls auto model routing:
 *   base — cheap, general chat and Q&A
 *   mid  — writing, content production, tool loops
 *   top  — strategy, planning, debugging, architecture
 * Models without a tier are available for manual selection only.
 */
export const defaultModels: ChatModel[] = [
  {
    id: "auto",
    name: "Auto",
    provider: "auto",
    supportsTools: true,
    note: "Routes by intent: base → mid → top",
    contextWindow: 128_000,
  },
  // ─── Direct Anthropic (prompt caching) ───
  {
    id: "claude-sonnet-4-6",
    name: "Sonnet 4.6",
    provider: "anthropic",
    supportsTools: true,
    note: "Direct Anthropic — prompt caching",
    contextWindow: 200_000,
  },
  {
    id: "claude-opus-4-8",
    name: "Opus 4.8",
    provider: "anthropic",
    supportsTools: true,
    note: "Direct Anthropic — prompt caching",
    contextWindow: 200_000,
  },
  // ─── OpenRouter ───
  {
    id: "z-ai/glm-5.1",
    name: "GLM-5.1 ↗",
    provider: "openai-compatible",
    supportsTools: true,
    note: "Via OpenRouter — cheap",
    tier: "mid",
    contextWindow: 128_000,
  },
  {
    id: "openai/gpt-5.4",
    name: "GPT-5.4 ↗",
    provider: "openai-compatible",
    supportsTools: true,
    note: "Via OpenRouter",
    tier: "top",
    contextWindow: 200_000,
  },
  {
    id: "moonshotai/kimi-k2.7-code",
    name: "Kimi K2.7 Coding ↗",
    provider: "openai-compatible",
    supportsTools: true,
    note: "Via OpenRouter — coding-focused, 256K context",
    contextWindow: 256_000,
  },
  {
    id: "moonshotai/kimi-k3",
    name: "Kimi 3 ↗",
    provider: "openai-compatible",
    supportsTools: true,
    note: "Via OpenRouter — always-reasoning, 1M context, fixed sampling",
    contextWindow: 1_000_000,
  },
  {
    id: AUTO_CLASSIFIER_MODEL_ID,
    name: "Gemini 3.1 Flash-Lite ↗",
    provider: "openai-compatible",
    supportsTools: false,
    note: "Via OpenRouter — auto-router classifier only",
    hiddenInPicker: true,
    contextWindow: 128_000,
  },
  {
    id: "google/gemini-3.1-pro-preview",
    name: "Gemini 3.1 Pro ↗",
    provider: "openai-compatible",
    supportsTools: true,
    note: "Via OpenRouter",
    contextWindow: 128_000,
  },
];

// Backwards compat aliases
export const staticModels = defaultModels;
export const chatModels = defaultModels;

/**
 * Load models from config/models.json if it exists.
 * Falls back to defaultModels if the file is missing or invalid.
 * Auto is always prepended if not present.
 */
let configModels: ChatModel[] | null = null;

function loadConfigModels(): ChatModel[] {
  if (configModels !== null) return configModels;

  if (typeof window !== "undefined") {
    configModels = defaultModels;
    return configModels;
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require("node:fs");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const path = require("node:path");
    const configPath = path.join(process.cwd(), "config", "models.json");
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw) as ChatModel[];

    if (!Array.isArray(parsed) || parsed.length === 0) {
      configModels = defaultModels;
      return configModels;
    }

    const hasAuto = parsed.some((m: ChatModel) => m.provider === "auto" || m.id === "auto");
    if (!hasAuto) {
      parsed.unshift({
        id: "auto",
        name: "Auto",
        provider: "auto",
        supportsTools: true,
        note: "Routes by intent: base → mid → top",
        contextWindow: 128_000,
      });
    }

    configModels = parsed;
    return configModels;
  } catch {
    configModels = defaultModels;
    return configModels;
  }
}

// Runtime model list — populated by fetchAutohubModels()
let runtimeModels: ChatModel[] | null = null;

/**
 * Get models that are actually usable (have API keys configured).
 */
export function getAvailableModels(): ChatModel[] {
  const source = loadConfigModels();
  const available = source.filter((m) => {
    // Decisions models only classify; they are listed by getDecisionsClassifierModels().
    if (isDecisionsModel(m.id)) return false;
    if (m.provider === "auto") return true;
    if (m.provider === "anthropic") return !!process.env.ANTHROPIC_API_KEY;
    if (m.provider === "anthropic-compatible") {
      return !!m.baseURL && !!(m.authCommand || process.env.ANTHROPIC_API_KEY);
    }
    if (m.provider === "openai") return !!process.env.OPENAI_API_KEY;
    if (m.provider === "google") return !!process.env.GOOGLE_AI_API_KEY;
    if (m.provider === "openai-compatible") {
      if (m.baseURL) return !!(m.authCommand || process.env.OPENAI_COMPATIBLE_API_KEY);
      return !!process.env.OPENAI_COMPATIBLE_BASE_URL;
    }
    if (m.provider === "autohub") return !!process.env.AUTOHUB_BASE_URL;
    return false;
  });

  if (available.length <= 1 && available[0]?.provider === "auto") return [];
  return available;
}

export function getChatModels(): ChatModel[] {
  return (runtimeModels ?? getAvailableModels()).filter((m) => !isDecisionsModel(m.id));
}

/** Configured Decisions-model classifiers whose endpoint and key are present. */
export function getDecisionsClassifierModels(): ChatModel[] {
  const configured = loadConfigModels().filter((m) => isDecisionsModel(m.id));
  if (!configured.length) return [];
  if (!decisionsReachable()) {
    warnOnce("decisions-unreachable", `[models] ${configured.map((m) => m.id).join(", ")} configured but no Decisions endpoint/key; set OPENROUTER_DECISIONS_URL or an OpenRouter OPENAI_COMPATIBLE_BASE_URL, plus a key`);
    return [];
  }
  return configured;
}

/** True when the id is a usable classifier: an available chat model or a reachable Decisions model. */
export function isClassifierAvailable(id: string): boolean {
  return getChatModels().some((m) => m.id === id) || getDecisionsClassifierModels().some((m) => m.id === id);
}

const warned = new Set<string>();
function warnOnce(key: string, message: string) {
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}

export function getModel(id: string): ChatModel {
  const models = getChatModels();
  return models.find((m) => m.id === id) || models.find((m) => m.provider !== "auto") || models[0];
}

/**
 * Returns the default reasoning level for a model, or null if not supported.
 */
export function getDefaultReasoningLevel(modelId: string): ReasoningLevel | null {
  const model = getChatModels().find((m) => m.id === modelId);
  return model?.reasoning?.default ?? null;
}

/**
 * Get the auto-router/verification classifier model.
 * A models.json entry with "classifier": true wins; falls back to AUTO_CLASSIFIER_MODEL_ID.
 */
export function getClassifierModelId(): string {
  const flagged = [...getDecisionsClassifierModels(), ...getChatModels()].find((m) => m.classifier);
  return flagged?.id ?? AUTO_CLASSIFIER_MODEL_ID;
}

/**
 * The classifier for prompts that need generated text (verification gate, format sniffing).
 * A Decisions-model classifier can't generate, so those fall back to AUTO_CLASSIFIER_MODEL_ID.
 */
export function getChatClassifierModelId(): string {
  const id = getClassifierModelId();
  if (!isDecisionsModel(id)) return id;
  const chat = getChatModels().filter((m) => m.provider !== "auto");
  if (chat.some((m) => m.id === AUTO_CLASSIFIER_MODEL_ID)) return AUTO_CLASSIFIER_MODEL_ID;
  const fallback = chat.find((m) => m.tier === "base") || chat[0];
  if (fallback) warnOnce("chat-classifier-fallback", `[models] ${AUTO_CLASSIFIER_MODEL_ID} is not in models.json; text-generating classifier passes use ${fallback.id}`);
  return fallback?.id ?? AUTO_CLASSIFIER_MODEL_ID;
}

/**
 * Get the model assigned to an auto tier, always one this install has configured.
 * Falls back: base→mid, top→mid, mid→first non-auto model. Never a built-in model id,
 * so an install without some provider never gets routed to it.
 */
export function getAutoTierModel(tier: AutoTier): string {
  const models = getChatModels();
  const match = models.find((m) => m.tier === tier);
  if (match) return match.id;

  if (tier === "base" || tier === "top") {
    const mid = models.find((m) => m.tier === "mid");
    if (mid) return mid.id;
  }
  const first = models.find((m) => m.provider !== "auto");
  if (!first) warnOnce("no-chat-models", "[models] no chat models are available; check config/models.json and provider keys");
  return first?.id ?? "";
}

// Display name for autohub model IDs
const MODEL_DISPLAY_NAMES: Record<string, string> = {
  "claude-sonnet-4-6": "Sonnet 4.6",
  "claude-opus-4-8": "Opus 4.8",
};

/**
 * Fetch models from autohub's /v1/models endpoint.
 */
export async function fetchAutohubModels(baseUrl: string, apiKey?: string): Promise<ChatModel[]> {
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

    const res = await fetch(`${baseUrl}/models`, { headers, signal: AbortSignal.timeout(3000) });
    if (!res.ok) throw new Error(`autohub /v1/models returned ${res.status}`);

    const data = await res.json() as { data?: Array<{ id: string; owned_by?: string }> };
    if (!Array.isArray(data.data) || data.data.length === 0) throw new Error("No models returned");

    const autohubModels: ChatModel[] = data.data.map((m) => ({
      id: `autohub:${m.id}`,
      name: MODEL_DISPLAY_NAMES[m.id] || m.id,
      provider: "autohub" as ModelProvider,
      supportsTools: false,
      note: `via autohub${m.owned_by ? ` (${m.owned_by})` : ""}`,
    }));

    runtimeModels = autohubModels;
    return autohubModels;
  } catch {
    runtimeModels = null;
    return getAvailableModels();
  }
}

/** False for Anthropic and Moonshot fixed-sampling models, which reject a custom temperature. */
export function shouldSendTemperature(modelId: string, provider: string): boolean {
  if (provider === "anthropic") return false;
  const id = modelId.toLowerCase();
  // Moonshot K3 / K2.7 Code reject custom temperature on OpenRouter.
  return !id.includes("kimi-k2.7-code") && !/kimi-k3(?!\d)/.test(id);
}
