---
title: Models
summary: Configure which LLM models are available in the model dropdown
read_when:
  - Adding a new model provider
  - Setting up API keys
  - Customizing which models appear in the dropdown
  - Understanding how auto model routing works
---

# Models

Stranger Agents supports multiple LLM providers. The model dropdown only shows models with valid API keys configured.

## Quick Start

1. Get API keys (see Providers below)
2. Add them to `.env.local`
3. Optionally customize the model list with `config/models.json`
4. Rebuild and restart

## Providers

### Anthropic (Direct)

Direct connection to Anthropic's API. Benefits from prompt caching — saves money on long conversations.

```bash
# .env.local
ANTHROPIC_API_KEY=sk-ant-...
```

Get a key at [console.anthropic.com](https://console.anthropic.com/).

Model IDs: `claude-sonnet-4-6`, `claude-opus-4-8`

### OpenRouter

A unified gateway that routes to 100+ models from OpenAI, Google, Anthropic, and others. One key, many models.

```bash
# .env.local
OPENAI_COMPATIBLE_BASE_URL=https://openrouter.ai/api/v1
OPENAI_COMPATIBLE_API_KEY=sk-or-v1-...
```

Get a key at [openrouter.ai](https://openrouter.ai/).

The default model list already includes OpenRouter models for GPT-5.4, GLM-5.1, and Gemini 3.1 Pro. To find more model IDs, browse [openrouter.ai/models](https://openrouter.ai/models) or query the API:

```bash
curl -s https://openrouter.ai/api/v1/models \
  -H "Authorization: Bearer $OPENAI_COMPATIBLE_API_KEY" | jq '.data[].id'
```

### OpenAI (Direct)

```bash
# .env.local
OPENAI_API_KEY=sk-...
```

### Google AI (Direct)

```bash
# .env.local
GOOGLE_AI_API_KEY=AI...
```

## Customizing the Model List

By default, Stranger Agents uses the model list in `lib/models.ts`. To override it for your instance, create `config/models.json`:

```bash
cp config/models.example.json config/models.json
```

Edit `config/models.json` to add, remove, reorder, or relabel models. This file is gitignored — your customizations won't be overwritten by updates.

### Format

```json
[
  {
    "id": "claude-sonnet-4-6",
    "name": "Sonnet 4.6",
    "provider": "anthropic",
    "contextWindow": 200000,
    "inputBudgetTokens": 120000,
    "compactionModel": "google/gemini-3.5-flash-lite",
    "supportsTools": true,
    "note": "Direct Anthropic — prompt caching"
  },
  {
    "id": "openai/gpt-5.4",
    "name": "GPT-5.4",
    "provider": "openai-compatible",
    "supportsTools": true,
    "note": "Via OpenRouter"
  }
]
```

| Field | Description |
|-------|-------------|
| `id` | Model ID sent to the provider API. For OpenRouter, use the full path (e.g. `openai/gpt-5.4`) |
| `name` | Display name in the dropdown. You control the label. |
| `provider` | `"anthropic"`, `"openai"`, `"google"`, or `"openai-compatible"` |
| `contextWindow` | Provider model context limit. Unknown models use a conservative 128K default. |
| `inputBudgetTokens` | Optional proactive input ceiling. By default the app compacts near 70% of the context window while reserving output space. |
| `compactionModel` | Optional cheaper model ID used to update durable structured checkpoints. |
| `supportsTools` | `true` if the model can handle tool calls. Set `false` for weak models. |
| `reasoning` | Optional `{ "levels": [...], "default": "..." }`. Enables the chat effort picker and feed reading efforts (`STRANGER_AGENTS_READING_EFFORT*`). Without it, no effort is sent. |
| `supportsStructuredOutputs` | `openai-compatible` only. `true` when the endpoint accepts `response_format: json_schema`, so structured calls (feed skims/reads) take one request instead of falling back to JSON text. |
| `note` | Tooltip or description text |

**Auto is always added** at the top of the list if you don't include it.

Long conversations retain their first user intent and recent turns verbatim.
Older turns are replaced in model context by a durable structured checkpoint;
the complete transcript remains stored and visible. The debug footer reports
estimated context pressure and whether the turn was compacted.

### Global compaction settings

Copy `config/compaction.example.json` to `config/compaction.json` to tune
compaction globally (all models; the per-model fields above still win where
they overlap):

```json
{
  "enabled": true,
  "compactOnColdCache": false,
  "cacheTtlMs": { "anthropic": 300000, "default": 300000 },
  "model": "auto",
  "reserveTokens": 16384,
  "keepRecentTokens": 20000,
  "highWaterRatio": 0.7
}
```

| Field | Description |
|-------|-------------|
| `enabled` | Master switch. `false` restores pre-compaction behavior — over-window requests fail at the provider. |
| `compactOnColdCache` | Off by default. When `true`, restoring a large chat after the provider prompt cache likely expired also triggers compaction (a cost optimization, not a correctness one). |
| `cacheTtlMs` | Estimated prompt-cache lifetime per provider in ms, used only by `compactOnColdCache`. `default` covers unlisted providers. |
| `model` | Who writes checkpoints: `"auto"` (cheap auto-router base tier), `"same"` (the model doing the talking — what pi and Claude Code do), or an explicit model ID. A per-model `compactionModel` wins over this. |
| `reserveTokens` / `keepRecentTokens` / `highWaterRatio` | Budget tuning: output headroom, recent turns kept verbatim, and the proactive trigger point as a fraction of the usable window. |

### OpenRouter Model IDs

OpenRouter uses a `provider/model` format:

| Model | OpenRouter ID |
|-------|--------------|
| Claude Sonnet 4.6 | `anthropic/claude-sonnet-4.6` |
| Claude Opus 4.8 | `anthropic/claude-opus-4.8` |
| GPT-5.4 | `openai/gpt-5.4` |
| GPT-5.4 Mini | `openai/gpt-5.4-mini` |
| GLM-5.1 | `z-ai/glm-5.1` |
| Gemini 3.5 Flash-Lite | `google/gemini-3.5-flash-lite` |
| Gemini 3.1 Pro | `google/gemini-3.1-pro-preview` |

## Auto Model Routing

When the user selects **Auto**, Stranger Agents first runs a cheap classifier pass and then picks a response model:

| Step | Model | Purpose |
|------|-------|---------|
| Classifier | **Gemini 3.5 Flash-Lite** | Reads the latest message plus recent chat context and chooses a tier |
| Base response | Configured `base` tier | Simple Q&A and lightweight chat |
| Mid response | Configured `mid` tier | Writing, editing, normal tool use |
| Top response | Configured `top` tier | Strategy, planning, debugging, architecture |

If the classifier model is unavailable or errors, Stranger Agents falls back to the regex classifier in `lib/auto-model.ts`.

## Troubleshooting

**Model not in dropdown** — Check `.env.local` has the right key, rebuild (`npm run build`), restart the service.

**"Missing API key" error** — The model's provider key isn't configured. Switch models or add the key.

**OpenRouter models returning errors** — Verify the model ID exists: `curl https://openrouter.ai/api/v1/models | jq '.data[] | select(.id == "your/model-id")'`
