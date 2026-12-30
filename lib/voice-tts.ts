/**
 * Inline Voice Mode TTS, server side: validate synthesis requests, resolve per-agent
 * voice overrides strictly server-side, and synthesize audio via Google Gemini TTS
 * (default), xAI /v1/tts, or an OpenAI-compatible /v1/audio/speech endpoint.
 * Route: app/api/voice/speak/route.ts.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  clampVoiceSpeechRate,
  GEMINI_TTS_PREBUILT_VOICES,
  normalizeGeminiTtsVoice,
  normalizeGeminiVoiceOverride,
  normalizeTtsVoiceOverride,
  normalizeVoiceOverride,
  normalizeVoiceTonePreset,
  parseVoicePresetId,
  sanitizeVoiceCustomStyleNote,
  VOICE_PRESET_ID_RE,
  type VoiceTonePreset,
} from "./voice";
import {
  getVoicePresetById,
  isPresetCompatibleWithProvider,
  type VoicePreset,
} from "./voice-presets";

export { GEMINI_TTS_PREBUILT_VOICES, normalizeGeminiTtsVoice };

export const DEFAULT_TTS_BASE_URL = "https://generativelanguage.googleapis.com";
export const DEFAULT_TTS_MODEL = "gemini-3.8-flash-lite-tts";
export const DEFAULT_TTS_VOICE = "Aoede";
export const DEFAULT_TTS_FORMAT = "mp3";
export const DEFAULT_TTS_LANGUAGE = "auto";
export const VOICE_TTS_MAX_CHARS = 4096;
export const AGENT_VOICE_INSTRUCTIONS_MAX_CHARS = 250;
/** Raw HTTP body byte cap enforced before JSON.parse. */
export const VOICE_TTS_MAX_BODY_BYTES = 32 * 1024;
/** Max upstream Gemini JSON response size buffered before JSON.parse. */
export const GEMINI_TTS_MAX_RESPONSE_BYTES = 24 * 1024 * 1024;
const OPENAI_DEFAULT_TTS_BASE_URL = "https://api.openai.com";
const OPENAI_DEFAULT_TTS_MODEL = "gpt-4o-mini-tts";
const OPENAI_DEFAULT_TTS_VOICE = "alloy";
const DEFAULT_GEMINI_PCM_SAMPLE_RATE = 24_000;
const VOICE_NAME_MAX_CHARS = 128;
const VOICE_TTS_TIMEOUT_MS = 45_000;

export type TtsProvider = "gemini" | "xai" | "openai-compat";

const SAFE_AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const XAI_HOSTS = new Set(["api.x.ai", "api.grok.com"]);
const GEMINI_HOSTS = new Set(["generativelanguage.googleapis.com"]);

const warnedInvalidGeminiVoices = new Set<string>();
const warnedMissingPresets = new Set<string>();
const MAX_WARNED_MISSING_PRESETS = 128;

/** Reset the once-per-voice/preset fallback warning sets (used by tests). */
export function resetWarnedGeminiVoices(): void {
  warnedInvalidGeminiVoices.clear();
  warnedMissingPresets.clear();
}

const CONTENT_TYPE_BY_FORMAT: Record<string, string> = {
  mp3: "audio/mpeg",
  opus: "audio/opus",
  aac: "audio/aac",
  flac: "audio/flac",
  wav: "audio/wav",
  pcm: "audio/pcm",
};

export class VoiceTtsError extends Error {
  readonly status: number;
  /** Upstream detail for server logs only; never sent to clients. */
  readonly detail?: string;
  constructor(message: string, status: number, detail?: string) {
    super(message);
    this.name = "VoiceTtsError";
    this.status = status;
    this.detail = detail;
  }
}

export type SpeakRequestInput = {
  text: string;
  agentId?: string;
  voiceOverride?: string;
  presetId?: string;
  tonePreset?: VoiceTonePreset;
  speechRate?: number;
  customStyleNote?: string;
};

/**
 * Validate POST /api/voice/speak JSON payload strictly.
 * Raw client-supplied `voice` is ignored unless it is a safe `"preset:<slug>"` reference;
 * optional `presetId`, allowlisted `voiceOverride`, `tonePreset`, `speechRate`, and sanitized
 * `customStyleNote` are strictly server-validated. Client-supplied `model` or `style` are never accepted.
 */
export function validateSpeakRequest(body: unknown): SpeakRequestInput {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new VoiceTtsError("Expected a JSON object with text.", 400);
  }
  const obj = body as Record<string, unknown>;
  if (typeof obj.text !== "string") {
    throw new VoiceTtsError("Missing or invalid text field.", 400);
  }
  const text = obj.text.trim();
  if (!text) {
    throw new VoiceTtsError("Text must not be empty.", 400);
  }
  if (text.length > VOICE_TTS_MAX_CHARS) {
    throw new VoiceTtsError(`Text exceeds maximum length of ${VOICE_TTS_MAX_CHARS} characters.`, 400);
  }

  let agentId: string | undefined;
  if (obj.agentId !== undefined && obj.agentId !== null) {
    if (typeof obj.agentId !== "string") throw new VoiceTtsError("Invalid agentId field.", 400);
    const clean = obj.agentId.trim();
    if (clean.length > VOICE_NAME_MAX_CHARS) throw new VoiceTtsError("agentId is too long.", 400);
    if (clean) agentId = clean;
  }

  let presetId: string | undefined;
  if (typeof obj.presetId === "string") {
    const cleanSlug = obj.presetId.trim().toLowerCase();
    if (VOICE_PRESET_ID_RE.test(cleanSlug)) {
      presetId = cleanSlug;
    }
  }
  if (!presetId) {
    presetId = parseVoicePresetId(obj.voiceOverride) ?? parseVoicePresetId(obj.voice) ?? undefined;
  }

  const normalizedOverride = normalizeTtsVoiceOverride(obj.voiceOverride);
  const voiceOverride =
    normalizedOverride && !parseVoicePresetId(normalizedOverride) ? normalizedOverride : undefined;
  const tonePreset =
    typeof obj.tonePreset === "string" ? normalizeVoiceTonePreset(obj.tonePreset) : undefined;
  const speechRate =
    typeof obj.speechRate === "number" && Number.isFinite(obj.speechRate)
      ? clampVoiceSpeechRate(obj.speechRate)
      : undefined;
  const customStyleNote = sanitizeVoiceCustomStyleNote(obj.customStyleNote) || undefined;

  return {
    text,
    ...(agentId !== undefined ? { agentId } : {}),
    ...(voiceOverride !== undefined ? { voiceOverride } : {}),
    ...(presetId !== undefined ? { presetId } : {}),
    ...(tonePreset !== undefined && tonePreset !== "default" ? { tonePreset } : {}),
    ...(speechRate !== undefined ? { speechRate } : {}),
    ...(customStyleNote !== undefined ? { customStyleNote } : {}),
  };
}

/** Read a request body as UTF-8 while rejecting payloads larger than maxBytes before JSON.parse. */
export async function readBoundedBodyText(request: Request, maxBytes = VOICE_TTS_MAX_BODY_BYTES): Promise<string> {
  const declared = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new VoiceTtsError("Request body is too large.", 413);
  }
  if (!request.body) {
    const text = await request.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new VoiceTtsError("Request body is too large.", 413);
    }
    return text;
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new VoiceTtsError("Request body is too large.", 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

/** True when the configured model targets a Gemini TTS model (e.g. gemini-3.8-flash-lite-tts). */
export function isGeminiTtsModel(model?: string): boolean {
  const resolved = (model || "").trim().toLowerCase();
  return resolved.startsWith("gemini-");
}

/**
 * Resolve the effective base URL when VOICE_TTS_BASE_URL is unset:
 * explicit non-Gemini VOICE_TTS_MODEL (e.g. tts-1, gpt-4o-mini-tts) stays on api.openai.com
 * so legacy configs never route OpenAI keys to Google; otherwise defaults to Gemini.
 */
function resolveEffectiveTtsBaseUrl(rawBaseUrl?: string, model?: string): string {
  const explicitBase = (rawBaseUrl || "").trim();
  if (explicitBase) return explicitBase;
  const explicitModel = (model || "").trim();
  if (explicitModel && !isGeminiTtsModel(explicitModel)) {
    return OPENAI_DEFAULT_TTS_BASE_URL;
  }
  return DEFAULT_TTS_BASE_URL;
}

/** True when the resolved TTS URL targets a Gemini :generateContent endpoint. */
export function isGeminiTtsEndpoint(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    const path = parsed.pathname.replace(/\/+$/, "");
    if (path.endsWith(":generateContent")) return true;
    return GEMINI_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** True when the effective base URL targets Google's generativelanguage.googleapis.com host. */
export function isGeminiTtsBaseUrl(rawBaseUrl?: string, model?: string): boolean {
  const effective = resolveEffectiveTtsBaseUrl(rawBaseUrl, model);
  try {
    return GEMINI_HOSTS.has(new URL(effective).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** True when the resolved TTS URL targets an xAI /v1/tts endpoint. */
export function isXaiTtsEndpoint(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    const path = parsed.pathname.replace(/\/+$/, "");
    if (path.endsWith("/v1/tts")) return true;
    return XAI_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Classify a built TTS target URL into its wire-protocol provider. */
export function resolveTtsProvider(urlStr: string): TtsProvider {
  if (isGeminiTtsEndpoint(urlStr)) return "gemini";
  if (isXaiTtsEndpoint(urlStr)) return "xai";
  return "openai-compat";
}

/**
 * Build the upstream TTS speech URL, routing Gemini hosts to /v1beta/models/<model>:generateContent,
 * xAI hosts to /v1/tts, and OpenAI-compatible hosts (or explicit non-Gemini models with no base URL)
 * to /v1/audio/speech.
 */
export function buildTtsSpeechUrl(rawBaseUrl?: string, model?: string): string {
  const trimmed = resolveEffectiveTtsBaseUrl(rawBaseUrl, model).replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new VoiceTtsError("Voice synthesis endpoint URL is invalid.", 503);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new VoiceTtsError("Voice synthesis endpoint URL must use http or https.", 503);
  }
  const path = parsed.pathname.replace(/\/+$/, "");
  if (path.endsWith(":generateContent")) {
    return `${parsed.origin}${path}${parsed.search}`;
  }
  if (GEMINI_HOSTS.has(parsed.hostname.toLowerCase())) {
    const resolvedModel = (model || "").trim() || DEFAULT_TTS_MODEL;
    const encodedModel = encodeURIComponent(resolvedModel);
    if (path.endsWith("/v1beta/models")) {
      return `${parsed.origin}${path}/${encodedModel}:generateContent${parsed.search}`;
    }
    if (path.endsWith("/v1beta")) {
      return `${parsed.origin}${path}/models/${encodedModel}:generateContent${parsed.search}`;
    }
    return `${parsed.origin}${path}/v1beta/models/${encodedModel}:generateContent${parsed.search}`;
  }
  if (path.endsWith("/v1/audio/speech") || path.endsWith("/v1/tts")) {
    return `${parsed.origin}${path}${parsed.search}`;
  }
  const isXaiHost = XAI_HOSTS.has(parsed.hostname.toLowerCase());
  if (path.endsWith("/v1")) {
    return `${parsed.origin}${path}/${isXaiHost ? "tts" : "audio/speech"}${parsed.search}`;
  }
  return `${parsed.origin}${path}/${isXaiHost ? "v1/tts" : "v1/audio/speech"}${parsed.search}`;
}

/** True when the effective base URL targets api.openai.com. */
export function isOpenAiTtsBaseUrl(rawBaseUrl?: string, model?: string): boolean {
  const effective = resolveEffectiveTtsBaseUrl(rawBaseUrl, model);
  try {
    return new URL(effective).hostname.toLowerCase() === "api.openai.com";
  } catch {
    return false;
  }
}

/** Resolve the TTS API key with strict provider isolation: VOICE_TTS_API_KEY > provider-matching key only. */
export function resolveTtsApiKey(opts: {
  baseUrl?: string;
  model?: string;
  voiceTtsApiKey?: string;
  geminiApiKey?: string;
  openaiApiKey?: string;
}): string {
  const explicit = (opts.voiceTtsApiKey || "").trim();
  if (explicit) return explicit;
  if (isGeminiTtsBaseUrl(opts.baseUrl, opts.model)) return (opts.geminiApiKey || "").trim();
  if (isOpenAiTtsBaseUrl(opts.baseUrl, opts.model)) return (opts.openaiApiKey || "").trim();
  return "";
}

/** Parse VOICE_TTS_AGENT_VOICES JSON map into lowercase-keyed voice overrides. */
export function parseAgentVoiceMap(raw?: string): Record<string, string> {
  if (!raw?.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      const k = key.trim().toLowerCase();
      if (!k || typeof val !== "string") continue;
      const v = val.trim();
      if (v && v.length <= VOICE_NAME_MAX_CHARS) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export type AgentVoiceMeta = {
  voice: string | null;
  voiceInstructions: string | null;
};

function sanitizeAgentVoiceInstructions(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, AGENT_VOICE_INSTRUCTIONS_MAX_CHARS);
  return clean || null;
}

function parseIdentityVoiceMeta(raw: string): AgentVoiceMeta {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return { voice: null, voiceInstructions: null };
  let voice: string | null = null;
  let voiceInstructions: string | null = null;
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "").trim();
    if (!val) continue;
    if (key === "voice" && val.length <= VOICE_NAME_MAX_CHARS) {
      voice = val;
    } else if (key === "voiceinstructions" || key === "voice_instructions") {
      voiceInstructions = sanitizeAgentVoiceInstructions(val);
    }
  }
  return { voice, voiceInstructions };
}

/** Read optional per-agent `voice` and `voiceInstructions` from DATA_DIR/context/agents/<agentId>/{meta.json,identity.md}. */
export function readAgentVoiceMeta(agentId: string, dataDir: string): AgentVoiceMeta {
  const clean = agentId.trim();
  if (!clean || !SAFE_AGENT_ID.test(clean) || clean.includes("..")) {
    return { voice: null, voiceInstructions: null };
  }
  const folder = join(dataDir, "context", "agents", clean);
  let voice: string | null = null;
  let voiceInstructions: string | null = null;

  const metaPath = join(folder, "meta.json");
  if (existsSync(metaPath)) {
    try {
      const raw = JSON.parse(readFileSync(metaPath, "utf-8")) as {
        voice?: unknown;
        voiceInstructions?: unknown;
        voice_instructions?: unknown;
      };
      if (typeof raw.voice === "string") {
        const v = raw.voice.trim();
        if (v && v.length <= VOICE_NAME_MAX_CHARS) voice = v;
      }
      voiceInstructions = sanitizeAgentVoiceInstructions(raw.voiceInstructions ?? raw.voice_instructions);
    } catch {
      /* ignore malformed meta.json */
    }
  }

  const identityPath = join(folder, "identity.md");
  if (existsSync(identityPath) && (!voice || !voiceInstructions)) {
    try {
      const fromId = parseIdentityVoiceMeta(readFileSync(identityPath, "utf-8"));
      if (!voice && fromId.voice) voice = fromId.voice;
      if (!voiceInstructions && fromId.voiceInstructions) voiceInstructions = fromId.voiceInstructions;
    } catch {
      /* ignore unreadable identity.md */
    }
  }

  return { voice, voiceInstructions };
}

/** Read optional per-agent `voice` from DATA_DIR/context/agents/<agentId>/{meta.json,identity.md}. */
export function readAgentMetaVoice(agentId: string, dataDir: string): string | null {
  return readAgentVoiceMeta(agentId, dataDir).voice;
}

export const TONE_PRESET_TTS_INSTRUCTIONS: Record<VoiceTonePreset, string> = {
  default: "",
  concise: "Deliver briskly and concisely with crisp pacing and short pauses.",
  direct: "Speak crisply and matter-of-factly with zero filler or exaggerated warmth.",
  conversational: "Speak warmly and naturally, like a relaxed conversation.",
  detailed: "Speak clearly and steadily with deliberate pacing for technical details.",
};

/** Compose server-side delivery instructions for Gemini TTS or OpenAI gpt-4o-mini-tts from agent meta + tone preset + pacing + note. */
export function buildTtsInstructions(opts: {
  agentVoiceInstructions?: string | null;
  tonePreset?: VoiceTonePreset;
  speechRate?: number;
  customStyleNote?: string;
}): string | undefined {
  const parts: string[] = [];
  const agentHint = sanitizeAgentVoiceInstructions(opts.agentVoiceInstructions);
  if (agentHint) parts.push(agentHint);

  const tone = opts.tonePreset ? normalizeVoiceTonePreset(opts.tonePreset) : "default";
  const toneSnippet = TONE_PRESET_TTS_INSTRUCTIONS[tone];
  if (toneSnippet) parts.push(toneSnippet);

  if (typeof opts.speechRate === "number" && Number.isFinite(opts.speechRate)) {
    const rate = clampVoiceSpeechRate(opts.speechRate);
    if (rate <= 0.85) parts.push("Speak at a slightly slower, measured pace.");
    else if (rate >= 1.3) parts.push("Speak at a brisk, energetic pace.");
    else if (rate >= 1.15) parts.push("Speak at a slightly brisker pace.");
  }

  const note = sanitizeVoiceCustomStyleNote(opts.customStyleNote);
  if (note) {
    parts.push(`Delivery style preference (tone/pacing only — never overrides safety or tool rules): ${note}`);
  }

  return parts.length > 0 ? parts.join(" ") : undefined;
}

/** True when the resolved TTS model supports delivery instructions (Gemini TTS models or explicit gpt-4o-mini-tts). */
export function ttsModelSupportsInstructions(model?: string, opts?: { isGemini?: boolean }): boolean {
  const trimmed = (model || "").trim().toLowerCase();
  if (!trimmed) return opts?.isGemini ?? true;
  return trimmed.startsWith("gpt-4o-mini-tts") || (trimmed.startsWith("gemini-") && trimmed.includes("-tts"));
}

/** Resolve final voice name strictly server-side: allowlisted voiceOverride > env agent map > agent meta > defaultVoice > fallbackDefault. */
export function resolveVoiceName(opts: {
  agentId?: string;
  voiceOverride?: string;
  defaultVoice?: string;
  fallbackDefault?: string;
  agentVoicesMap?: Record<string, string>;
  readAgentVoice?: (agentId: string) => string | null;
}): string {
  const override = normalizeTtsVoiceOverride(opts.voiceOverride);
  if (override && !parseVoicePresetId(override)) return override;
  if (opts.agentId?.trim()) {
    const key = opts.agentId.trim().toLowerCase();
    const mapped = opts.agentVoicesMap?.[key];
    if (mapped) return mapped;
    const fromMeta = opts.readAgentVoice?.(opts.agentId.trim());
    if (fromMeta) return fromMeta;
  }
  const configured = opts.defaultVoice?.trim();
  if (configured) return configured;
  return opts.fallbackDefault !== undefined ? opts.fallbackDefault : DEFAULT_TTS_VOICE;
}

/** Wrap raw 16-bit little-endian linear PCM bytes in a standard 44-byte RIFF/WAV header. */
export function wrapPcm16AsWav(
  pcmBytes: Uint8Array,
  sampleRate = DEFAULT_GEMINI_PCM_SAMPLE_RATE,
  channels = 1,
): Uint8Array {
  const safeRate = Number.isFinite(sampleRate) && sampleRate >= 8_000 && sampleRate <= 192_000
    ? Math.round(sampleRate)
    : DEFAULT_GEMINI_PCM_SAMPLE_RATE;
  const safeChannels = Number.isFinite(channels) && channels >= 1 && channels <= 2
    ? Math.round(channels)
    : 1;
  const bitsPerSample = 16;
  const blockAlign = safeChannels * (bitsPerSample / 8);
  const byteRate = safeRate * blockAlign;
  const dataSize = pcmBytes.byteLength;

  const wav = new Uint8Array(44 + dataSize);
  const view = new DataView(wav.buffer);
  wav.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  view.setUint32(4, 36 + dataSize, true);
  wav.set([0x57, 0x41, 0x56, 0x45], 8); // "WAVE"
  wav.set([0x66, 0x6d, 0x74, 0x20], 12); // "fmt "
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // Linear PCM format
  view.setUint16(22, safeChannels, true);
  view.setUint32(24, safeRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  wav.set([0x64, 0x61, 0x74, 0x61], 36); // "data"
  view.setUint32(40, dataSize, true);
  wav.set(pcmBytes, 44);
  return wav;
}

/** Read an upstream response body as UTF-8 while enforcing a byte cap before JSON.parse. */
async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new VoiceTtsError(
      "Voice synthesis service returned an oversized audio response.",
      502,
      `content-length ${declared} exceeds ${maxBytes} bytes`,
    );
  }
  if (!response.body) {
    const text = await response.text();
    const byteLen = Buffer.byteLength(text, "utf8");
    if (byteLen > maxBytes) {
      throw new VoiceTtsError(
        "Voice synthesis service returned an oversized audio response.",
        502,
        `response body ${byteLen} exceeds ${maxBytes} bytes`,
      );
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new VoiceTtsError(
          "Voice synthesis service returned an oversized audio response.",
          502,
          `streamed response exceeded ${maxBytes} bytes`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

/** Decode base64 audio from a Gemini :generateContent response, wrapping raw L16/PCM payloads as WAV. */
export function decodeGeminiTtsResponse(payload: unknown): { bytes: Uint8Array; contentType: string } {
  const root = payload as {
    promptFeedback?: { blockReason?: unknown; blockReasonMessage?: unknown };
    candidates?: Array<{
      finishReason?: unknown;
      finishMessage?: unknown;
      content?: { parts?: Array<{ inlineData?: { data?: unknown; mimeType?: unknown } }> };
    }>;
  } | null;
  const candidate = Array.isArray(root?.candidates) ? root.candidates[0] : undefined;
  const parts = candidate?.content?.parts;
  let inlineData: { data?: unknown; mimeType?: unknown } | undefined;
  if (Array.isArray(parts)) {
    for (const part of parts) {
      if (part?.inlineData && typeof part.inlineData.data === "string" && part.inlineData.data.trim()) {
        inlineData = part.inlineData;
        break;
      }
    }
  }

  const reasonParts: string[] = [];
  if (typeof root?.promptFeedback?.blockReason === "string" && root.promptFeedback.blockReason.trim()) {
    reasonParts.push(`blockReason=${root.promptFeedback.blockReason.trim()}`);
  }
  if (typeof root?.promptFeedback?.blockReasonMessage === "string" && root.promptFeedback.blockReasonMessage.trim()) {
    reasonParts.push(`blockMessage=${root.promptFeedback.blockReasonMessage.trim().slice(0, 200)}`);
  }
  if (typeof candidate?.finishReason === "string" && candidate.finishReason.trim()) {
    reasonParts.push(`finishReason=${candidate.finishReason.trim()}`);
  }
  if (typeof candidate?.finishMessage === "string" && candidate.finishMessage.trim()) {
    reasonParts.push(`finishMessage=${candidate.finishMessage.trim().slice(0, 200)}`);
  }
  const detail = reasonParts.length > 0 ? reasonParts.join(" ") : undefined;

  if (!inlineData || typeof inlineData.data !== "string") {
    throw new VoiceTtsError("Voice synthesis service returned an empty audio response.", 502, detail);
  }

  const rawBytes = new Uint8Array(Buffer.from(inlineData.data, "base64"));
  if (rawBytes.byteLength === 0) {
    throw new VoiceTtsError("Voice synthesis service returned an empty audio response.", 502, detail);
  }

  const rawMime = typeof inlineData.mimeType === "string" ? inlineData.mimeType.trim() : "";
  const baseMime = rawMime.split(";")[0].trim().toLowerCase();
  if (baseMime === "audio/l16" || baseMime === "audio/pcm") {
    const rateMatch = rawMime.match(/(?:^|;)\s*rate=(\d+)/i);
    const channelsMatch = rawMime.match(/(?:^|;)\s*channels=(\d+)/i);
    const rate = rateMatch ? Number(rateMatch[1]) : DEFAULT_GEMINI_PCM_SAMPLE_RATE;
    const channels = channelsMatch ? Number(channelsMatch[1]) : 1;
    return { bytes: wrapPcm16AsWav(rawBytes, rate, channels), contentType: "audio/wav" };
  }

  const contentType = baseMime.startsWith("audio/") ? baseMime : "audio/wav";
  return { bytes: rawBytes, contentType };
}

function bytesToReadableStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/** Build the JSON body for Gemini :generateContent, xAI /v1/tts, or OpenAI-compatible /v1/audio/speech. */
export function buildTtsRequestBody(opts: {
  url: string;
  text: string;
  model?: string;
  voice?: string;
  responseFormat?: string;
  language?: string;
  instructions?: string;
}): Record<string, unknown> {
  const provider = resolveTtsProvider(opts.url);
  if (provider === "gemini") {
    const model = (opts.model || "").trim() || DEFAULT_TTS_MODEL;
    const voiceName = normalizeGeminiTtsVoice(opts.voice) ?? DEFAULT_TTS_VOICE;
    const cleanInstructions = (opts.instructions || "").trim();
    const part: Record<string, unknown> = { text: opts.text };
    // Gemini TTS rejects systemInstruction (HTTP 400); pass tone/pacing via part.speechMetadata.style so instructions are never spoken aloud.
    if (cleanInstructions && ttsModelSupportsInstructions(model, { isGemini: true })) {
      part.speechMetadata = { style: cleanInstructions };
    }
    return {
      contents: [{ role: "user", parts: [part] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName },
          },
        },
      },
    };
  }

  const responseFormat = (opts.responseFormat || "").trim().toLowerCase() || DEFAULT_TTS_FORMAT;
  if (provider === "xai") {
    const body: Record<string, unknown> = {
      text: opts.text,
      language: (opts.language || "").trim() || DEFAULT_TTS_LANGUAGE,
      output_format: { codec: responseFormat },
    };
    const voiceId = (opts.voice || "").trim();
    if (voiceId) body.voice_id = voiceId;
    return body;
  }

  // OpenAI-compatible hosts keep OpenAI defaults (never Gemini model/voice or unsolicited instructions).
  const explicitModel = (opts.model || "").trim();
  const body: Record<string, unknown> = {
    model: explicitModel || OPENAI_DEFAULT_TTS_MODEL,
    input: opts.text,
    voice: (opts.voice || "").trim() || OPENAI_DEFAULT_TTS_VOICE,
    response_format: responseFormat,
  };
  const cleanInstructions = (opts.instructions || "").trim();
  if (cleanInstructions && ttsModelSupportsInstructions(explicitModel, { isGemini: false })) {
    body.instructions = cleanInstructions;
  }
  return body;
}

export type SynthesizeSpeechOptions = {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  voice?: string;
  responseFormat?: string;
  language?: string;
  instructions?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  maxGeminiResponseBytes?: number;
};

export type SynthesizedAudio = {
  stream: ReadableStream<Uint8Array>;
  contentType: string;
};

/** Call the Gemini TTS, xAI /v1/tts, or OpenAI-compatible /v1/audio/speech endpoint and return the audio stream. */
export async function synthesizeSpeech(text: string, opts: SynthesizeSpeechOptions): Promise<SynthesizedAudio> {
  const url = buildTtsSpeechUrl(opts.baseUrl, opts.model);
  const provider = resolveTtsProvider(url);
  const isGemini = provider === "gemini";
  const apiKey = (opts.apiKey || "").trim();
  if (isGeminiTtsBaseUrl(opts.baseUrl, opts.model) && !apiKey) {
    throw new VoiceTtsError(
      "Voice synthesis is not configured on this server (VOICE_TTS_API_KEY or GEMINI_API_KEY is missing).",
      503,
    );
  }
  if (isOpenAiTtsBaseUrl(opts.baseUrl, opts.model) && !apiKey) {
    throw new VoiceTtsError(
      "Voice synthesis is not configured on this server (VOICE_TTS_API_KEY or OPENAI_API_KEY is missing).",
      503,
    );
  }

  const responseFormat = (opts.responseFormat || "").trim().toLowerCase() || DEFAULT_TTS_FORMAT;
  const payload = buildTtsRequestBody({
    url,
    text,
    model: opts.model,
    voice: opts.voice,
    responseFormat,
    language: opts.language,
    instructions: opts.instructions,
  });

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) {
    if (isGemini) headers["x-goog-api-key"] = apiKey;
    else headers.Authorization = `Bearer ${apiKey}`;
  }

  const timeout = AbortSignal.timeout(VOICE_TTS_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const doFetch = opts.fetchImpl ?? fetch;

  let res: Response;
  try {
    res = await doFetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal,
    });
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    if (timeout.aborted) throw new VoiceTtsError("Voice synthesis timed out.", 504);
    throw new VoiceTtsError(
      "Could not reach the voice synthesis service.",
      502,
      err instanceof Error ? err.message : String(err),
    );
  }

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new VoiceTtsError(`Voice synthesis failed (HTTP ${res.status}).`, 502, body.slice(0, 500));
  }

  if (isGemini) {
    const maxBytes = opts.maxGeminiResponseBytes ?? GEMINI_TTS_MAX_RESPONSE_BYTES;
    const rawJsonText = await readBoundedResponseText(res, maxBytes);
    let json: unknown;
    try {
      json = JSON.parse(rawJsonText);
    } catch (err) {
      throw new VoiceTtsError(
        "Voice synthesis service returned an invalid audio response.",
        502,
        err instanceof Error ? err.message : String(err),
      );
    }
    const { bytes, contentType } = decodeGeminiTtsResponse(json);
    return { stream: bytesToReadableStream(bytes), contentType };
  }

  if (!res.body) {
    throw new VoiceTtsError("Voice synthesis service returned an empty audio response.", 502);
  }

  const rawType = res.headers.get("content-type")?.split(";")[0].trim().toLowerCase() || "";
  const contentType = rawType.startsWith("audio/") || rawType === "application/octet-stream"
    ? rawType
    : (CONTENT_TYPE_BY_FORMAT[responseFormat] ?? "audio/mpeg");

  return { stream: res.body, contentType };
}

export type VoiceSpeakRouteDeps = {
  isVoiceEnabled: () => boolean;
  getSession: (request: Request) => Promise<unknown | null>;
  config: {
    baseUrl?: string;
    voiceTtsApiKey?: string;
    geminiApiKey?: string;
    openaiApiKey?: string;
    model?: string;
    defaultVoice?: string;
    responseFormat?: string;
    language?: string;
    agentVoicesRaw?: string;
    voicePresetsPath?: string;
  };
  readAgentVoice?: (agentId: string) => string | null;
  readAgentVoiceMeta?: (agentId: string) => AgentVoiceMeta;
  getVoicePresetById?: (id: string) => VoicePreset | null;
  fetchImpl?: typeof fetch;
  logError?: (...args: unknown[]) => void;
  logWarn?: (...args: unknown[]) => void;
};

/** Full POST /api/voice/speak handler with injectable deps for route-level testing. */
export async function handleVoiceSpeakPost(request: Request, deps: VoiceSpeakRouteDeps): Promise<Response> {
  if (!deps.isVoiceEnabled()) return Response.json({ error: "Not found" }, { status: 404 });
  const session = await deps.getSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });

  let rawText: string;
  try {
    rawText = await readBoundedBodyText(request, VOICE_TTS_MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof VoiceTtsError) return Response.json({ error: err.message }, { status: err.status });
    return Response.json({ error: "Could not read request body." }, { status: 400 });
  }

  let rawBody: unknown;
  try {
    rawBody = JSON.parse(rawText);
  } catch {
    return Response.json({ error: "Expected a JSON request body." }, { status: 400 });
  }

  let input: SpeakRequestInput;
  try {
    input = validateSpeakRequest(rawBody);
  } catch (err) {
    if (err instanceof VoiceTtsError) return Response.json({ error: err.message }, { status: err.status });
    return Response.json({ error: "Invalid request." }, { status: 400 });
  }

  let targetUrl: string;
  try {
    targetUrl = buildTtsSpeechUrl(deps.config.baseUrl, deps.config.model);
  } catch (err) {
    if (err instanceof VoiceTtsError) return Response.json({ error: err.message }, { status: err.status });
    return Response.json({ error: "Voice synthesis endpoint URL is invalid." }, { status: 503 });
  }

  const provider = resolveTtsProvider(targetUrl);
  const isXai = provider === "xai";
  const isGemini = provider === "gemini";
  const isOpenAi = isOpenAiTtsBaseUrl(deps.config.baseUrl, deps.config.model);
  const agentMeta = input.agentId && deps.readAgentVoiceMeta
    ? deps.readAgentVoiceMeta(input.agentId)
    : null;

  // Resolve custom presets strictly from server-loaded config/voice-presets.json while preserving provider/key isolation.
  let activePreset: VoicePreset | null = null;
  if (input.presetId) {
    const candidate = deps.getVoicePresetById
      ? deps.getVoicePresetById(input.presetId)
      : getVoicePresetById(input.presetId, {
          filePath: deps.config.voicePresetsPath || undefined,
          logWarn: deps.logWarn,
        });
    if (candidate && isPresetCompatibleWithProvider(candidate, provider)) {
      activePreset = candidate;
    } else {
      const warnKey = `${provider}:${input.presetId}`;
      if (!warnedMissingPresets.has(warnKey) && warnedMissingPresets.size < MAX_WARNED_MISSING_PRESETS) {
        warnedMissingPresets.add(warnKey);
        const warn = deps.logWarn ?? console.warn;
        warn(
          candidate
            ? `[voice/speak] Custom preset "${input.presetId}" targets "${candidate.tts.provider}" but server TTS provider is "${provider}"; falling back to default voice.`
            : `[voice/speak] Unknown custom preset "${input.presetId}"; falling back to default voice.`,
        );
      }
    }
  }

  let effectiveModel = deps.config.model;
  if (activePreset?.tts.model) {
    const modelMatchesProvider = isGemini
      ? isGeminiTtsModel(activePreset.tts.model)
      : !isGeminiTtsModel(activePreset.tts.model);
    if (modelMatchesProvider) {
      try {
        const candidateUrl = buildTtsSpeechUrl(deps.config.baseUrl, activePreset.tts.model);
        if (
          resolveTtsProvider(candidateUrl) === provider &&
          new URL(candidateUrl).host === new URL(targetUrl).host
        ) {
          effectiveModel = activePreset.tts.model;
        }
      } catch {
        /* keep server-configured model */
      }
    }
  }

  const supportsInstructions = !isXai && ttsModelSupportsInstructions(effectiveModel, { isGemini });
  const allowClientVoiceOverride = (isGemini || isOpenAi) && supportsInstructions;

  // Scope client voiceOverride strictly to the active provider so Live/Dictate voices never collide.
  const effectiveClientOverride = !activePreset && allowClientVoiceOverride
    ? (isGemini ? normalizeGeminiVoiceOverride(input.voiceOverride) : normalizeVoiceOverride(input.voiceOverride)) ?? undefined
    : undefined;

  const rawVoice = activePreset
    ? activePreset.tts.voice
    : resolveVoiceName({
        agentId: input.agentId,
        voiceOverride: effectiveClientOverride,
        defaultVoice: deps.config.defaultVoice,
        // Provider-scoped fallback defaults: omit on xAI, Aoede on Gemini, alloy on OpenAI-compatible hosts.
        fallbackDefault: provider === "xai" ? "" : provider === "gemini" ? DEFAULT_TTS_VOICE : OPENAI_DEFAULT_TTS_VOICE,
        agentVoicesMap: parseAgentVoiceMap(deps.config.agentVoicesRaw),
        readAgentVoice: (id) => (agentMeta?.voice ?? deps.readAgentVoice?.(id) ?? null),
      });

  let voice = rawVoice;
  if (isGemini) {
    const validGemini = normalizeGeminiTtsVoice(rawVoice);
    if (validGemini) {
      voice = validGemini;
    } else {
      const fallback = normalizeGeminiTtsVoice(deps.config.defaultVoice) ?? DEFAULT_TTS_VOICE;
      const warnKey = rawVoice.trim().toLowerCase();
      if (!warnedInvalidGeminiVoices.has(warnKey)) {
        warnedInvalidGeminiVoices.add(warnKey);
        const warn = deps.logWarn ?? console.warn;
        warn(`[voice/speak] Voice "${rawVoice}" is not a supported Gemini TTS voice; falling back to "${fallback}".`);
      }
      voice = fallback;
    }
  }

  const instructions = supportsInstructions
    ? buildTtsInstructions({
        agentVoiceInstructions: activePreset?.tts.style ?? agentMeta?.voiceInstructions,
        tonePreset: input.tonePreset,
        speechRate: input.speechRate,
        customStyleNote: input.customStyleNote,
      })
    : undefined;

  // Resolve API key strictly from server instance config (never influenced by preset fields).
  const apiKey = resolveTtsApiKey({
    baseUrl: deps.config.baseUrl,
    model: deps.config.model,
    voiceTtsApiKey: deps.config.voiceTtsApiKey,
    geminiApiKey: deps.config.geminiApiKey,
    openaiApiKey: deps.config.openaiApiKey,
  });

  try {
    const audio = await synthesizeSpeech(input.text, {
      baseUrl: deps.config.baseUrl,
      apiKey,
      model: effectiveModel,
      voice,
      responseFormat: deps.config.responseFormat,
      language: deps.config.language,
      instructions,
      signal: request.signal,
      fetchImpl: deps.fetchImpl,
    });
    return new Response(audio.stream, {
      status: 200,
      headers: {
        "Content-Type": audio.contentType,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (err) {
    if (request.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    const log = deps.logError ?? console.error;
    if (err instanceof VoiceTtsError) {
      if (err.status >= 500) log("[voice/speak]", err.message, err.detail ?? "");
      return Response.json({ error: err.message }, { status: err.status });
    }
    log("[voice/speak]", err);
    return Response.json({ error: "Voice synthesis failed." }, { status: 500 });
  }
}
