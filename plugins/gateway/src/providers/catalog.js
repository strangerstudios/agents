export const AUTO_CLASSIFIER_MODEL_ID = "google/gemini-3.5-flash-lite";

// supportsImages verified against OpenRouter input_modalities 2026-06-09
// (z-ai/glm-5.1 is text-only; the rest accept image inputs).
// Direct-OpenAI entries (gpt-4.1, gpt-4.1-mini) verified against OpenAI's
// model docs instead — they don't go through OpenRouter.
export const DEFAULT_MODELS = [
  {
    id: "claude-haiku-4-5-20251001",
    provider: "anthropic",
    supportsTools: true,
    supportsImages: true,
    tier: "base",
  },
  {
    id: "claude-sonnet-4-6",
    provider: "anthropic",
    supportsTools: true,
    supportsImages: true,
    tier: "mid",
  },
  {
    // Sonnet 5 rejects non-default sampling params; omit temperature.
    id: "claude-sonnet-5",
    provider: "anthropic",
    supportsTools: true,
    supportsImages: true,
    noTemperature: true,
    tier: "mid",
  },
  {
    id: "claude-sonnet-5-5",
    provider: "anthropic",
    supportsTools: true,
    supportsImages: true,
    noTemperature: true,
    tier: "mid",
  },
  {
    id: "claude-opus-5-5",
    provider: "anthropic",
    supportsTools: true,
    supportsImages: true,
    noTemperature: true,
    tier: "top",
  },
  {
    id: "claude-opus-4-8",
    provider: "anthropic",
    supportsTools: true,
    supportsImages: true,
    noTemperature: true,
    tier: "top",
  },
  {
    id: "anthropic/claude-sonnet-4.6",
    provider: "openai-compatible",
    supportsTools: true,
    supportsImages: true,
    tier: "mid",
  },
  {
    id: "anthropic/claude-haiku-4.5",
    provider: "openai-compatible",
    supportsTools: true,
    supportsImages: true,
    tier: "base",
  },
  // GPT-5.x route direct to OpenAI (apiModelId = OpenAI's native name); ids
  // keep the openai/ prefix so existing deployment configs don't break.
  // GPT-5.x reasoning models reject sampling params — noTemperature.
  {
    id: "openai/gpt-5.4",
    apiModelId: "gpt-5.4",
    provider: "openai",
    supportsTools: true,
    supportsImages: true,
    noTemperature: true,
    tier: "top",
  },
  {
    id: "openai/gpt-5.5",
    apiModelId: "gpt-5.5",
    provider: "openai",
    supportsTools: true,
    supportsImages: true,
    noTemperature: true,
    tier: "top",
  },
  {
    id: "openai/gpt-5.6-terra",
    apiModelId: "gpt-5.6-terra",
    provider: "openai",
    supportsTools: true,
    supportsImages: true,
    noTemperature: true,
    tier: "top",
  },
  {
    id: "openai/gpt-5.6-luna",
    apiModelId: "gpt-5.6-luna",
    provider: "openai",
    supportsTools: true,
    supportsImages: true,
    noTemperature: true,
    tier: "mid",
  },
  {
    // Direct OpenAI Responses API. Chat Completions only accepts tools at effort=none.
    // $0.10/$0.50 per 1M, 1.05M context. 2026-09-22.
    id: "openai/gpt-6-luna",
    apiModelId: "gpt-6-luna",
    provider: "openai",
    api: "responses",
    supportsTools: true,
    supportsImages: true,
    noTemperature: true,
    contextWindow: 1050000,
    tier: "mid",
  },
  {
    id: "openai/gpt-5.4-mini",
    apiModelId: "gpt-5.4-mini",
    provider: "openai",
    supportsTools: true,
    supportsImages: true,
    noTemperature: true,
    tier: "base",
  },
  {
    id: "z-ai/glm-5.1",
    provider: "openai-compatible",
    supportsTools: true,
    supportsImages: false,
    contextWindow: 204800,
    tier: "base",
    openRouterRouting: {
      order: ["z-ai/fp8", "baidu/fp8", "streamlake/fp8", "siliconflow/fp8", "parasail/fp8"],
      allow_fallbacks: true,
      quantizations: ["fp8"],
      max_price: { completion: 5 },
      preferred_min_throughput: { p50: 15 },
    },
  },
  {
    id: "z-ai/glm-5.2",
    provider: "openai-compatible",
    supportsTools: true,
    supportsImages: false,
    contextWindow: 1024000,
    tier: "base",
    // Prefer providers with p50 throughput ≥75 tok/s at ≤$5/M completion
    // (OpenRouter endpoints + chart 2026-07-12). exclude fast lanes over $5
    // (wafer/fast $10.25, fireworks/fast $6.60). allow_fallbacks stays on so
    // degraded-capacity only slips to slower ≤$5 providers instead of failing.
    openRouterRouting: {
      order: [
        "wandb/fp4",     // ~132 tps p50, $4.40/M out
        "ambient/fp8",   // ~112 tps p50, $4.40/M out
        "decart/fp4",    // ~105–119 tps, $4.20/M out
        "cloudflare",    // ~91–92 tps, $4.40/M out
        "venice/fp8",    // ~83–90 tps, $4.40/M out
        "fireworks",     // ~59–79 tps, $4.40/M out
        "parasail/fp4",  // ~62–77 tps, $4.40/M out
        "together",      // ~73–77 tps, $4.40/M out
        "z-ai/fp8",      // official Z.ai lane as last named preference
      ],
      allow_fallbacks: true,
      max_price: { completion: 5 },
      preferred_min_throughput: { p50: 75 },
    },
  },
  {
    id: "z-ai/glm-5.3",
    provider: "openai-compatible",
    supportsTools: true,
    supportsImages: false,
    contextWindow: 1048576,
    // Always-on reasoning (low|high|max, default max). Single OpenRouter provider: Z.ai.
  },
  {
    // Grok Build plan (api.x.ai + grok-build OAuth). Not OpenRouter.
    id: "x-ai/grok-4.5",
    apiModelId: "grok-4.5",
    provider: "grok-build",
    supportsTools: true,
    supportsImages: true,
    noTemperature: true,
    contextWindow: 500000,
    tier: "top",
  },
  {
    id: "x-ai/grok-4.6",
    apiModelId: "grok-4.6",
    provider: "grok-build",
    supportsTools: true,
    supportsImages: true,
    noTemperature: true,
    contextWindow: 500000,
    tier: "top",
  },
  {
    id: "x-ai/grok-4.7",
    apiModelId: "grok-4.7",
    provider: "grok-build",
    supportsTools: true,
    supportsImages: true,
    noTemperature: true,
    contextWindow: 500000,
    tier: "top",
  },
  {
    id: "deepseek/deepseek-v4-flash",
    provider: "openai-compatible",
    supportsTools: true,
    supportsImages: false,
    contextWindow: 1048576,
    tier: "base",
  },
  {
    id: "deepseek/deepseek-v4-pro",
    provider: "openai-compatible",
    supportsTools: true,
    supportsImages: false,
    contextWindow: 1048576,
    tier: "top",
  },
  {
    id: "meta/muse-spark-1.2",
    provider: "openai-compatible",
    supportsTools: true,
    supportsImages: true,
    contextWindow: 1048576,
    tier: "mid",
  },
  {
    id: "meta/muse-spark-1.2-contributor",
    provider: "openai-compatible",
    supportsTools: true,
    supportsImages: true,
    contextWindow: 1048576,
    // Contributor tier: same model, train-on-data, $0.10/$0.20 per 1M.
    tier: "base",
  },
  {
    id: "google/gemini-3.5-flash-lite",
    provider: "openai-compatible",
    supportsTools: true,
    supportsImages: true,
    contextWindow: 1048576,
    tier: "base",
  },
  {
    id: "google/gemini-3.5-flash",
    provider: "openai-compatible",
    supportsTools: true,
    supportsImages: true,
    contextWindow: 1048576,
    tier: "top",
  },
  // Gemini 2.5 — kept for image analysis (analyze_image / images.analysis_model):
  // fast, cheap, and steady on OCR and screenshot reads.
  {
    id: "google/gemini-2.5-flash",
    provider: "openai-compatible",
    supportsTools: true,
    supportsImages: true,
    contextWindow: 1048576,
    tier: "base",
  },
  {
    id: "google/gemini-2.5-pro",
    provider: "openai-compatible",
    supportsTools: true,
    supportsImages: true,
    contextWindow: 1048576,
    tier: "mid",
  },
  {
    id: "google/gemini-3.7-flash",
    provider: "google",
    supportsTools: true,
    supportsImages: true,
    contextWindow: 1048576,
    tier: "mid",
  },
  {
    id: "gemini-3.7-flash",
    provider: "google",
    supportsTools: true,
    supportsImages: true,
    contextWindow: 1048576,
    tier: "mid",
  },
  {
    id: "google/gemini-3.8-flash",
    provider: "google",
    supportsTools: true,
    supportsImages: true,
    contextWindow: 1048576,
    tier: "mid",
  },
  {
    id: "gemini-3.8-flash",
    provider: "google",
    supportsTools: true,
    supportsImages: true,
    contextWindow: 1048576,
    tier: "mid",
  },
  {
    // Moonshot requires fixed sampling — omit temperature (noTemperature).
    id: "moonshotai/kimi-k2.7-code",
    provider: "openai-compatible",
    supportsTools: true,
    supportsImages: true,
    noTemperature: true,
    tier: "mid",
  },
  // ─── Direct OpenAI (OPENAI_API_KEY) ───
  {
    id: "gpt-4.1",
    provider: "openai",
    supportsTools: true,
    supportsImages: true,
    tier: "top",
  },
  {
    id: "gpt-4.1-mini",
    provider: "openai",
    supportsTools: true,
    supportsImages: true,
    tier: "base",
  },
  {
    id: AUTO_CLASSIFIER_MODEL_ID,
    provider: "openai-compatible",
    supportsTools: false,
    supportsImages: true,
    tier: "base",
  },
];

// Context windows verified against OpenRouter /api/v1/models 2026-08-06
// (gpt-5.x 1,050,000 / mini 400,000; kimi-k2.7 262,144; gemini + classifier
// 1,048,576; grok-4.5 500,000; glm-5.1 204,800 — explicit on entries above).
function withContextDefaults(entry) {
  if (entry.contextWindow || entry.context_window_tokens) return { ...entry };
  let contextWindow = 128000;
  if (/^claude-|^anthropic\//i.test(entry.id)) contextWindow = 200000;
  if (/^gpt-4\.1(?:-mini)?$/i.test(entry.id)) contextWindow = 1047576;
  if (/^(?:openai\/)?gpt-(?:5|6)(?:\.|$|-)/i.test(entry.id)) contextWindow = 1050000;
  if (/gpt-5\.\d+-mini/i.test(entry.id)) contextWindow = 400000;
  if (/kimi-k2\.7-code/i.test(entry.id)) contextWindow = 262144;
  if (/^google\/gemini-/i.test(entry.id)) contextWindow = 1048576;
  return { ...entry, contextWindow };
}

// The active catalog: DEFAULT_MODELS, optionally overlaid at boot by a
// deployment's `models:` block via registerConfigModels. Starts as a copy of
// the defaults so getModelDefinition works before (and without) any config.
let runtimeModels = DEFAULT_MODELS.map(withContextDefaults);

/**
 * Merge a deployment config `models:` block over DEFAULT_MODELS by id.
 *
 * Lets a deployment register new models or retune an existing model's provider
 * routing without editing gateway source. Each entry needs an `id`; an entry
 * whose id matches a default shallow-merges over it (so a partial entry can
 * override just `openRouterRouting`), and a new id is appended. Rebuilds from
 * DEFAULT_MODELS on every call, so it is idempotent and safe to re-run.
 *
 * @param {Array<object>} [configModels] The deployment's `models` array. A
 *                                       non-array (absent config) is a no-op.
 * @return {Array<object>} The resulting active catalog.
 */
export function registerConfigModels(configModels) {
  const byId = new Map(DEFAULT_MODELS.map((entry) => [entry.id, withContextDefaults(entry)]));
  if (Array.isArray(configModels)) {
    for (const entry of configModels) {
      if (!entry || typeof entry !== "object" || !entry.id) {
        throw new Error(`Invalid model config entry (missing id): ${JSON.stringify(entry)}`);
      }
      const existing = byId.get(entry.id);
      byId.set(entry.id, withContextDefaults(existing ? { ...existing, ...entry } : entry));
    }
  }
  runtimeModels = [...byId.values()];
  return runtimeModels;
}

export function getModelDefinition(modelId) {
  const model = runtimeModels.find((entry) => entry.id === modelId);
  if (!model) {
    throw new Error(`Unknown model: ${modelId}`);
  }
  return model;
}
