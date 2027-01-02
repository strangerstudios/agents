import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { execFile } from "node:child_process";
import { getModelDefinition } from "./catalog.js";
import { getGrokBuildLanguageModel, isGrokBuildModel } from "./grok-build.js";

const AUTH_COMMAND_TTL_MS = 5 * 60 * 1000;
const AUTH_COMMAND_TIMEOUT_MS = 15_000;
const authCommandCache = new Map();
const authCommandInFlight = new Map();

export function resetAuthCommandCache() {
  authCommandCache.clear();
  authCommandInFlight.clear();
}

export async function resolveAuthCommand(command, { forceRefresh = false } = {}) {
  if (!forceRefresh) {
    const cached = authCommandCache.get(command);
    if (cached && cached.expiresAt > Date.now()) return cached.token;
    const pending = authCommandInFlight.get(command);
    if (pending) return pending;
  }

  const run = new Promise((resolve, reject) => {
    execFile("/bin/sh", ["-c", command], { timeout: AUTH_COMMAND_TIMEOUT_MS }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`Auth command failed: ${(stderr || "").trim() || error.message}`));
        return;
      }
      const token = String(stdout || "").trim();
      if (!token) {
        reject(new Error("Auth command returned an empty token"));
        return;
      }
      authCommandCache.set(command, { token, expiresAt: Date.now() + AUTH_COMMAND_TTL_MS });
      resolve(token);
    });
  }).finally(() => {
    authCommandInFlight.delete(command);
  });

  if (!forceRefresh) authCommandInFlight.set(command, run);
  return run;
}

function createAuthCommandFetch(command, baseFetch = fetch) {
  return async (input, init = {}) => {
    const send = async (token) => {
      const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
      headers.set("x-api-key", token);
      return await baseFetch(input, { ...init, headers });
    };

    const token = await resolveAuthCommand(command);
    const res = await send(token);
    if (res.status !== 401) return res;

    // Token may have expired early; refresh once before returning the 401.
    authCommandCache.delete(command);
    const refreshed = await resolveAuthCommand(command, { forceRefresh: true });
    return await send(refreshed);
  };
}

function normalizeOpenRouterUrl(url) {
  if (!url || !url.includes("openrouter.ai/api/v/chat/completions")) {
    return url;
  }
  return url.replace("/api/v/chat/completions", "/api/v1/chat/completions");
}

async function openAICompatibleFetch(input, init) {
  const rawUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  const normalizedUrl = normalizeOpenRouterUrl(rawUrl);

  if (typeof input === "string" || input instanceof URL) {
    return await fetch(normalizedUrl, init);
  }

  return await fetch(new Request(normalizedUrl, input), init);
}

/**
 * Moves a cache breakpoint set on a message with plain text onto that text.
 * The AI SDK writes a message's provider options on the message itself, while
 * OpenAI-compatible routers read a breakpoint only on a text part.
 */
export function moveCacheBreakpointsToText(body) {
  if (!Array.isArray(body?.messages)) return body;
  let moved = false;
  const messages = body.messages.map((message) => {
    const mark = message?.cache_control;
    if (!mark || typeof message.content !== "string" || !message.content) return message;
    const { cache_control: _mark, cacheControl: _alias, ...rest } = message;
    moved = true;
    return { ...rest, content: [{ type: "text", text: message.content, cache_control: mark }] };
  });
  return moved ? { ...body, messages } : body;
}

async function breakpointFetch(input, init) {
  if (typeof init?.body !== "string") return openAICompatibleFetch(input, init);
  let body = init.body;
  try {
    const parsed = JSON.parse(body);
    const next = moveCacheBreakpointsToText(parsed);
    if (next !== parsed) body = JSON.stringify(next);
  } catch {
    // not JSON: sent as it is
  }
  return openAICompatibleFetch(input, { ...init, body });
}

export function getLanguageModel(modelId) {
  const model = getModelDefinition(modelId);

  if (isGrokBuildModel(model)) {
    return getGrokBuildLanguageModel(model);
  }

  if (model.provider === "anthropic") {
    if (!process.env.ANTHROPIC_API_KEY) throw new Error("Missing ANTHROPIC_API_KEY");
    return createAnthropic({ apiKey: process.env.ANTHROPIC_API_KEY })(model.id);
  }

  if (model.provider === "anthropic-compatible") {
    if (!model.baseURL) throw new Error(`Missing baseURL for model ${model.id}`);
    const apiModelId = model.apiModelId || model.id;
    if (model.authCommand) {
      return createAnthropic({
        apiKey: "auth-command",
        baseURL: model.baseURL,
        headers: model.headers,
        fetch: createAuthCommandFetch(model.authCommand),
      })(apiModelId);
    }
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error(`Missing authentication for model ${model.id}`);
    }
    return createAnthropic({
      apiKey: process.env.ANTHROPIC_API_KEY,
      baseURL: model.baseURL,
      headers: model.headers,
    })(apiModelId);
  }

  if (model.provider === "openai") {
    if (!process.env.OPENAI_API_KEY) throw new Error("Missing OPENAI_API_KEY");
    const client = createOpenAI({ apiKey: process.env.OPENAI_API_KEY });
    const id = model.apiModelId || String(model.id || "").replace(/^openai\//, "");
    // GPT-6 function calls with reasoning require Responses. Chat Completions
    // only accepts tools at reasoning_effort=none.
    if (model.api === "responses" || /^gpt-6(?:\.|$|-)/i.test(id)) {
      return client.responses(id);
    }
    return client(id);
  }

  if (model.provider === "google") {
    const apiKey =
      process.env.GOOGLE_AI_API_KEY ||
      process.env.GEMINI_API_KEY ||
      process.env.GEMINI_PRO_API_KEY;
    if (apiKey) {
      const googleModelId = model.apiModelId || model.id.replace(/^google\//, "");
      return createGoogleGenerativeAI({ apiKey })(googleModelId);
    }
    if (!process.env.OPENAI_COMPATIBLE_BASE_URL || !process.env.OPENAI_COMPATIBLE_API_KEY) {
      throw new Error(
        "Missing GOOGLE_AI_API_KEY or GEMINI_API_KEY (or OPENAI_COMPATIBLE_* for OpenRouter fallback)",
      );
    }
    // No Google key: fall back to OpenRouter, which uses the google/ prefixed id.
    return getOpenAICompatibleModel(
      model.id.startsWith("google/") ? model.id : `google/${model.id}`,
    );
  }

  return getOpenAICompatibleModel(model.id, { breakpoints: model.promptCache === "breakpoints" });
}

function getOpenAICompatibleModel(modelId, { breakpoints = false } = {}) {
  if (!process.env.OPENAI_COMPATIBLE_BASE_URL) {
    throw new Error("Missing OPENAI_COMPATIBLE_BASE_URL");
  }
  if (!process.env.OPENAI_COMPATIBLE_API_KEY) {
    throw new Error("Missing OPENAI_COMPATIBLE_API_KEY");
  }

  return createOpenAICompatible({
    // Must match the providerOptions key, or extra body fields (OpenRouter `provider`) are dropped.
    name: "openaiCompatible",
    baseURL: process.env.OPENAI_COMPATIBLE_BASE_URL,
    apiKey: process.env.OPENAI_COMPATIBLE_API_KEY,
    fetch: breakpoints ? breakpointFetch : openAICompatibleFetch,
  })(modelId);
}
