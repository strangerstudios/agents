/**
 * Server-side declarative custom DSP voice preset loader & validator.
 *
 * Reads `config/voice-presets.json` (or `VOICE_PRESETS_PATH` when set), validates
 * `schemaVersion: 1` strictly, clamps numeric DSP bounds, caches by file mtime/size,
 * and exposes provider-filtered client-safe DTOs for `GET /api/voice/config`.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  normalizeGeminiTtsVoice,
  VOICE_PRESET_ID_RE,
} from "./voice";
import {
  clampDspValue,
  VOICE_DSP_BOUNDS,
  type ClientVoicePreset,
  type VoicePresetCombFilterConfig,
  type VoicePresetCompressorConfig,
  type VoicePresetCompressorMode,
  type VoicePresetDspConfig,
  type VoicePresetEqConfig,
  type VoicePresetRingModConfig,
  type VoicePresetRoomAmbienceConfig,
  type VoicePresetSaturationConfig,
  type VoicePresetTtsProvider,
} from "./voice-dsp";

export type {
  ClientVoicePreset,
  VoicePresetCombFilterConfig,
  VoicePresetCompressorConfig,
  VoicePresetCompressorMode,
  VoicePresetDspConfig,
  VoicePresetEqConfig,
  VoicePresetRingModConfig,
  VoicePresetRoomAmbienceConfig,
  VoicePresetSaturationConfig,
  VoicePresetTtsProvider,
} from "./voice-dsp";

export const VOICE_PRESETS_SCHEMA_VERSION = 1;
export const VOICE_PRESET_LABEL_MAX_CHARS = 80;
export const VOICE_PRESET_STYLE_MAX_CHARS = 250;

const SAFE_AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const VOICE_NAME_MAX_CHARS = 128;
const ALLOWED_COMPRESSOR_MODES = new Set<VoicePresetCompressorMode>(["off", "gentle", "gaming", "custom"]);

export type VoicePresetTtsConfig = {
  provider: VoicePresetTtsProvider;
  model?: string;
  voice: string;
  style?: string;
};

export type VoicePreset = {
  id: string;
  label: string;
  agent?: string;
  tts: VoicePresetTtsConfig;
  dsp?: VoicePresetDspConfig;
};

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function parseOptionalClampedNumber(
  raw: unknown,
  field: string,
  bounds: readonly [number, number],
): { ok: true; value?: number } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return { ok: false, error: `${field} must be a finite number` };
  }
  return { ok: true, value: clampDspValue(raw, bounds) };
}

function parseRequiredClampedNumber(
  raw: unknown,
  field: string,
  bounds: readonly [number, number],
): { ok: true; value: number } | { ok: false; error: string } {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return { ok: false, error: `${field} must be a finite number` };
  }
  return { ok: true, value: clampDspValue(raw, bounds) };
}

function sanitizePresetStyle(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, VOICE_PRESET_STYLE_MAX_CHARS);
  return clean || undefined;
}

function normalizeProvider(raw: unknown): VoicePresetTtsProvider | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().toLowerCase();
  if (clean === "gemini") return "gemini";
  if (clean === "xai") return "xai";
  if (clean === "openai" || clean === "openai-compat") return "openai-compat";
  return null;
}

function validateDspConfig(
  raw: unknown,
): { ok: true; value?: VoicePresetDspConfig } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (!isPlainObject(raw)) {
    return { ok: false, error: "dsp must be an object" };
  }

  const out: VoicePresetDspConfig = {};

  if (raw.bypass !== undefined) {
    if (typeof raw.bypass !== "boolean") return { ok: false, error: "dsp.bypass must be a boolean" };
    out.bypass = raw.bypass;
  }

  const rate = parseOptionalClampedNumber(raw.playbackRate, "dsp.playbackRate", VOICE_DSP_BOUNDS.playbackRate);
  if (!rate.ok) return rate;
  if (rate.value !== undefined) out.playbackRate = rate.value;

  if (raw.preservePitch !== undefined) {
    if (typeof raw.preservePitch !== "boolean") {
      return { ok: false, error: "dsp.preservePitch must be a boolean" };
    }
    out.preservePitch = raw.preservePitch;
  }

  const pitch = parseOptionalClampedNumber(
    raw.pitchSemitones,
    "dsp.pitchSemitones",
    VOICE_DSP_BOUNDS.pitchSemitones,
  );
  if (!pitch.ok) return pitch;
  if (pitch.value !== undefined) out.pitchSemitones = pitch.value;

  if (raw.eq !== undefined) {
    if (!isPlainObject(raw.eq)) return { ok: false, error: "dsp.eq must be an object" };
    const eq: VoicePresetEqConfig = {};

    const hpf = parseOptionalClampedNumber(raw.eq.highpassHz, "dsp.eq.highpassHz", VOICE_DSP_BOUNDS.eqFreqHz);
    if (!hpf.ok) return hpf;
    if (hpf.value !== undefined) eq.highpassHz = hpf.value;

    const lpf = parseOptionalClampedNumber(raw.eq.lowpassHz, "dsp.eq.lowpassHz", VOICE_DSP_BOUNDS.eqFreqHz);
    if (!lpf.ok) return lpf;
    if (lpf.value !== undefined) eq.lowpassHz = lpf.value;

    if (raw.eq.lowShelf !== undefined) {
      if (!isPlainObject(raw.eq.lowShelf)) return { ok: false, error: "dsp.eq.lowShelf must be an object" };
      const freq = parseOptionalClampedNumber(
        raw.eq.lowShelf.frequencyHz,
        "dsp.eq.lowShelf.frequencyHz",
        VOICE_DSP_BOUNDS.eqFreqHz,
      );
      if (!freq.ok) return freq;
      const gain = parseOptionalClampedNumber(
        raw.eq.lowShelf.gainDb,
        "dsp.eq.lowShelf.gainDb",
        VOICE_DSP_BOUNDS.eqGainDb,
      );
      if (!gain.ok) return gain;
      eq.lowShelf = {
        ...(freq.value !== undefined ? { frequencyHz: freq.value } : {}),
        ...(gain.value !== undefined ? { gainDb: gain.value } : {}),
      };
    }

    if (raw.eq.presencePeak !== undefined) {
      if (!isPlainObject(raw.eq.presencePeak)) {
        return { ok: false, error: "dsp.eq.presencePeak must be an object" };
      }
      const freq = parseOptionalClampedNumber(
        raw.eq.presencePeak.frequencyHz,
        "dsp.eq.presencePeak.frequencyHz",
        VOICE_DSP_BOUNDS.eqFreqHz,
      );
      if (!freq.ok) return freq;
      const q = parseOptionalClampedNumber(raw.eq.presencePeak.q, "dsp.eq.presencePeak.q", VOICE_DSP_BOUNDS.eqQ);
      if (!q.ok) return q;
      const gain = parseOptionalClampedNumber(
        raw.eq.presencePeak.gainDb,
        "dsp.eq.presencePeak.gainDb",
        VOICE_DSP_BOUNDS.eqGainDb,
      );
      if (!gain.ok) return gain;
      eq.presencePeak = {
        ...(freq.value !== undefined ? { frequencyHz: freq.value } : {}),
        ...(q.value !== undefined ? { q: q.value } : {}),
        ...(gain.value !== undefined ? { gainDb: gain.value } : {}),
      };
    }

    if (Object.keys(eq).length > 0) out.eq = eq;
  }

  if (raw.combFilter !== undefined) {
    if (!isPlainObject(raw.combFilter)) return { ok: false, error: "dsp.combFilter must be an object" };
    const mix = parseRequiredClampedNumber(raw.combFilter.mix, "dsp.combFilter.mix", VOICE_DSP_BOUNDS.combMix);
    if (!mix.ok) return mix;
    const delayMs = parseOptionalClampedNumber(
      raw.combFilter.delayMs,
      "dsp.combFilter.delayMs",
      VOICE_DSP_BOUNDS.combDelayMs,
    );
    if (!delayMs.ok) return delayMs;
    const feedback = parseOptionalClampedNumber(
      raw.combFilter.feedback,
      "dsp.combFilter.feedback",
      VOICE_DSP_BOUNDS.combFeedback,
    );
    if (!feedback.ok) return feedback;
    const wetLowpassHz = parseOptionalClampedNumber(
      raw.combFilter.wetLowpassHz,
      "dsp.combFilter.wetLowpassHz",
      VOICE_DSP_BOUNDS.combWetLowpassHz,
    );
    if (!wetLowpassHz.ok) return wetLowpassHz;
    const comb: VoicePresetCombFilterConfig = {
      mix: mix.value,
      ...(delayMs.value !== undefined ? { delayMs: delayMs.value } : {}),
      ...(feedback.value !== undefined ? { feedback: feedback.value } : {}),
      ...(wetLowpassHz.value !== undefined ? { wetLowpassHz: wetLowpassHz.value } : {}),
    };
    out.combFilter = comb;
  }

  if (raw.saturation !== undefined) {
    if (!isPlainObject(raw.saturation)) return { ok: false, error: "dsp.saturation must be an object" };
    const drive = parseRequiredClampedNumber(
      raw.saturation.drive,
      "dsp.saturation.drive",
      VOICE_DSP_BOUNDS.saturationDrive,
    );
    if (!drive.ok) return drive;
    if (raw.saturation.curve !== undefined && raw.saturation.curve !== "soft-tanh") {
      return { ok: false, error: 'dsp.saturation.curve must be "soft-tanh"' };
    }
    const sat: VoicePresetSaturationConfig = {
      drive: drive.value,
      curve: "soft-tanh",
    };
    out.saturation = sat;
  }

  if (raw.ringMod !== undefined) {
    if (!isPlainObject(raw.ringMod)) return { ok: false, error: "dsp.ringMod must be an object" };
    const mix = parseRequiredClampedNumber(raw.ringMod.mix, "dsp.ringMod.mix", VOICE_DSP_BOUNDS.ringModMix);
    if (!mix.ok) return mix;
    const freq = parseOptionalClampedNumber(
      raw.ringMod.frequencyHz,
      "dsp.ringMod.frequencyHz",
      VOICE_DSP_BOUNDS.ringModHz,
    );
    if (!freq.ok) return freq;
    const ring: VoicePresetRingModConfig = {
      mix: mix.value,
      ...(freq.value !== undefined ? { frequencyHz: freq.value } : {}),
    };
    out.ringMod = ring;
  }

  if (raw.roomAmbience !== undefined) {
    if (!isPlainObject(raw.roomAmbience)) return { ok: false, error: "dsp.roomAmbience must be an object" };
    const mix = parseRequiredClampedNumber(raw.roomAmbience.mix, "dsp.roomAmbience.mix", VOICE_DSP_BOUNDS.roomMix);
    if (!mix.ok) return mix;
    const decayMs = parseOptionalClampedNumber(
      raw.roomAmbience.decayMs,
      "dsp.roomAmbience.decayMs",
      VOICE_DSP_BOUNDS.roomDecayMs,
    );
    if (!decayMs.ok) return decayMs;
    const dampingHz = parseOptionalClampedNumber(
      raw.roomAmbience.dampingHz,
      "dsp.roomAmbience.dampingHz",
      VOICE_DSP_BOUNDS.roomDampingHz,
    );
    if (!dampingHz.ok) return dampingHz;
    const room: VoicePresetRoomAmbienceConfig = {
      mix: mix.value,
      ...(decayMs.value !== undefined ? { decayMs: decayMs.value } : {}),
      ...(dampingHz.value !== undefined ? { dampingHz: dampingHz.value } : {}),
    };
    out.roomAmbience = room;
  }

  if (raw.compressor !== undefined) {
    if (!isPlainObject(raw.compressor)) return { ok: false, error: "dsp.compressor must be an object" };
    let mode: VoicePresetCompressorMode | undefined;
    if (raw.compressor.mode !== undefined) {
      if (typeof raw.compressor.mode !== "string") {
        return { ok: false, error: "dsp.compressor.mode must be a string" };
      }
      const cleanMode = raw.compressor.mode.trim().toLowerCase() as VoicePresetCompressorMode;
      if (!ALLOWED_COMPRESSOR_MODES.has(cleanMode)) {
        return { ok: false, error: 'dsp.compressor.mode must be "off", "gentle", "gaming", or "custom"' };
      }
      mode = cleanMode;
    }
    const thresholdDb = parseOptionalClampedNumber(
      raw.compressor.thresholdDb,
      "dsp.compressor.thresholdDb",
      VOICE_DSP_BOUNDS.compressorThresholdDb,
    );
    if (!thresholdDb.ok) return thresholdDb;
    const kneeDb = parseOptionalClampedNumber(
      raw.compressor.kneeDb,
      "dsp.compressor.kneeDb",
      VOICE_DSP_BOUNDS.compressorKneeDb,
    );
    if (!kneeDb.ok) return kneeDb;
    const ratio = parseOptionalClampedNumber(
      raw.compressor.ratio,
      "dsp.compressor.ratio",
      VOICE_DSP_BOUNDS.compressorRatio,
    );
    if (!ratio.ok) return ratio;
    const attackMs = parseOptionalClampedNumber(
      raw.compressor.attackMs,
      "dsp.compressor.attackMs",
      VOICE_DSP_BOUNDS.compressorAttackMs,
    );
    if (!attackMs.ok) return attackMs;
    const releaseMs = parseOptionalClampedNumber(
      raw.compressor.releaseMs,
      "dsp.compressor.releaseMs",
      VOICE_DSP_BOUNDS.compressorReleaseMs,
    );
    if (!releaseMs.ok) return releaseMs;
    const makeupDb = parseOptionalClampedNumber(
      raw.compressor.makeupDb,
      "dsp.compressor.makeupDb",
      VOICE_DSP_BOUNDS.compressorMakeupDb,
    );
    if (!makeupDb.ok) return makeupDb;

    const comp: VoicePresetCompressorConfig = {
      ...(mode !== undefined ? { mode } : {}),
      ...(thresholdDb.value !== undefined ? { thresholdDb: thresholdDb.value } : {}),
      ...(kneeDb.value !== undefined ? { kneeDb: kneeDb.value } : {}),
      ...(ratio.value !== undefined ? { ratio: ratio.value } : {}),
      ...(attackMs.value !== undefined ? { attackMs: attackMs.value } : {}),
      ...(releaseMs.value !== undefined ? { releaseMs: releaseMs.value } : {}),
      ...(makeupDb.value !== undefined ? { makeupDb: makeupDb.value } : {}),
    };
    out.compressor = comp;
  }

  return { ok: true, value: Object.keys(out).length > 0 ? out : undefined };
}

function validatePresetEntry(
  raw: unknown,
): { ok: true; preset: VoicePreset } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "preset entry must be an object" };
  }

  if (typeof raw.id !== "string") {
    return { ok: false, error: "missing string id" };
  }
  const id = raw.id.trim();
  if (!VOICE_PRESET_ID_RE.test(id)) {
    return { ok: false, error: `invalid id "${id.slice(0, 40)}" (must match ${VOICE_PRESET_ID_RE})` };
  }

  if (typeof raw.label !== "string") {
    return { ok: false, error: `preset "${id}" missing string label` };
  }
  const label = raw.label.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!label || label.length > VOICE_PRESET_LABEL_MAX_CHARS) {
    return {
      ok: false,
      error: `preset "${id}" label must be 1..${VOICE_PRESET_LABEL_MAX_CHARS} characters`,
    };
  }

  let agent: string | undefined;
  if (raw.agent !== undefined && raw.agent !== null) {
    if (typeof raw.agent !== "string") {
      return { ok: false, error: `preset "${id}" agent must be a string` };
    }
    const cleanAgent = raw.agent.trim();
    if (cleanAgent) {
      if (!SAFE_AGENT_RE.test(cleanAgent)) {
        return { ok: false, error: `preset "${id}" has invalid agent slug` };
      }
      agent = cleanAgent;
    }
  }

  if (!isPlainObject(raw.tts)) {
    return { ok: false, error: `preset "${id}" missing tts object` };
  }

  const provider = normalizeProvider(raw.tts.provider);
  if (!provider) {
    return {
      ok: false,
      error: `preset "${id}" has unsupported tts.provider (expected "gemini", "openai-compat", "openai", or "xai")`,
    };
  }

  if (typeof raw.tts.voice !== "string" || !raw.tts.voice.trim() || raw.tts.voice.trim().length > VOICE_NAME_MAX_CHARS) {
    return { ok: false, error: `preset "${id}" missing valid tts.voice` };
  }
  let voice = raw.tts.voice.trim();
  if (provider === "gemini") {
    const canonical = normalizeGeminiTtsVoice(voice);
    if (!canonical) {
      return { ok: false, error: `preset "${id}" has unsupported Gemini tts.voice "${voice.slice(0, 40)}"` };
    }
    voice = canonical;
  }

  let model: string | undefined;
  if (raw.tts.model !== undefined && raw.tts.model !== null) {
    if (typeof raw.tts.model !== "string") {
      return { ok: false, error: `preset "${id}" tts.model must be a string` };
    }
    const cleanModel = raw.tts.model.trim();
    if (cleanModel) {
      if (!SAFE_MODEL_RE.test(cleanModel)) {
        return { ok: false, error: `preset "${id}" has invalid tts.model` };
      }
      model = cleanModel;
    }
  }

  if (raw.tts.style !== undefined && raw.tts.style !== null && typeof raw.tts.style !== "string") {
    return { ok: false, error: `preset "${id}" tts.style must be a string` };
  }
  const style = sanitizePresetStyle(raw.tts.style);

  const dspResult = validateDspConfig(raw.dsp);
  if (!dspResult.ok) {
    return { ok: false, error: `preset "${id}" ${dspResult.error}` };
  }

  return {
    ok: true,
    preset: {
      id,
      label,
      ...(agent !== undefined ? { agent } : {}),
      tts: {
        provider,
        voice,
        ...(model !== undefined ? { model } : {}),
        ...(style !== undefined ? { style } : {}),
      },
      ...(dspResult.value !== undefined ? { dsp: dspResult.value } : {}),
    },
  };
}

/** Validate a parsed `config/voice-presets.json` payload, logging a clear warning per invalid entry. */
export function validateVoicePresetsPayload(
  raw: unknown,
  opts?: { logWarn?: (...args: unknown[]) => void; sourceLabel?: string },
): VoicePreset[] {
  const warn = opts?.logWarn ?? console.warn;
  const label = opts?.sourceLabel ?? "config/voice-presets.json";

  if (!isPlainObject(raw)) {
    warn(`[voice-presets] Ignoring ${label}: root JSON value must be an object.`);
    return [];
  }
  if (raw.schemaVersion !== VOICE_PRESETS_SCHEMA_VERSION) {
    warn(
      `[voice-presets] Ignoring ${label}: unsupported schemaVersion (expected ${VOICE_PRESETS_SCHEMA_VERSION}).`,
    );
    return [];
  }
  if (!Array.isArray(raw.presets)) {
    warn(`[voice-presets] Ignoring ${label}: "presets" must be an array.`);
    return [];
  }

  const valid: VoicePreset[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < raw.presets.length; i++) {
    const res = validatePresetEntry(raw.presets[i]);
    if (!res.ok) {
      warn(`[voice-presets] Skipping presets[${i}] in ${label}: ${res.error}.`);
      continue;
    }
    if (seenIds.has(res.preset.id)) {
      warn(`[voice-presets] Skipping duplicate preset id "${res.preset.id}" in ${label}.`);
      continue;
    }
    seenIds.add(res.preset.id);
    valid.push(res.preset);
  }
  return valid;
}

type CacheEntry = {
  path: string;
  mtimeMs: number;
  size: number;
  presets: VoicePreset[];
};

let cache: CacheEntry | null = null;
let lastWarnedFileKey: string | null = null;

/** Reset the in-process mtime cache and warning dedupe state (used by tests). */
export function resetVoicePresetsCache(): void {
  cache = null;
  lastWarnedFileKey = null;
}

/** Resolve the active voice-presets config path (explicit override > VOICE_PRESETS_PATH > config/voice-presets.json). */
export function resolveVoicePresetsPath(explicitPath?: string): string {
  const override = (explicitPath ?? process.env.VOICE_PRESETS_PATH ?? "").trim();
  if (override) return override;
  return join(process.cwd(), "config", "voice-presets.json");
}

/** Load and validate custom voice presets with lightweight mtime+size caching. Never throws. */
export function loadVoicePresets(opts?: {
  filePath?: string;
  logWarn?: (...args: unknown[]) => void;
}): VoicePreset[] {
  const resolvedPath = resolveVoicePresetsPath(opts?.filePath);
  const warn = opts?.logWarn ?? console.warn;

  let stat: { mtimeMs: number; size: number };
  try {
    stat = statSync(resolvedPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (cache?.path === resolvedPath) cache = null;
    if (code === "ENOENT") {
      return [];
    }
    const warnKey = `stat:${resolvedPath}:${code ?? "err"}`;
    if (lastWarnedFileKey !== warnKey) {
      lastWarnedFileKey = warnKey;
      warn(`[voice-presets] Could not stat voice presets config (${code ?? "error"}); falling back to [].`);
    }
    return [];
  }

  if (
    cache &&
    cache.path === resolvedPath &&
    cache.mtimeMs === stat.mtimeMs &&
    cache.size === stat.size
  ) {
    return cache.presets;
  }

  let rawText: string;
  try {
    rawText = readFileSync(resolvedPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    const warnKey = `read:${resolvedPath}:${stat.mtimeMs}:${stat.size}`;
    if (lastWarnedFileKey !== warnKey) {
      lastWarnedFileKey = warnKey;
      warn(`[voice-presets] Could not read voice presets config (${code ?? "error"}); falling back to [].`);
    }
    cache = { path: resolvedPath, mtimeMs: stat.mtimeMs, size: stat.size, presets: [] };
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    const warnKey = `json:${resolvedPath}:${stat.mtimeMs}:${stat.size}`;
    if (lastWarnedFileKey !== warnKey) {
      lastWarnedFileKey = warnKey;
      warn("[voice-presets] Voice presets config contains malformed JSON; falling back to [].");
    }
    cache = { path: resolvedPath, mtimeMs: stat.mtimeMs, size: stat.size, presets: [] };
    return [];
  }

  lastWarnedFileKey = null;
  const presets = validateVoicePresetsPayload(parsed, {
    logWarn: warn,
    sourceLabel: "voice-presets config",
  });
  cache = { path: resolvedPath, mtimeMs: stat.mtimeMs, size: stat.size, presets };
  return presets;
}

/** Find a validated preset by its slug ID from the cached config. */
export function getVoicePresetById(
  id: string,
  opts?: { filePath?: string; logWarn?: (...args: unknown[]) => void },
): VoicePreset | null {
  const clean = id.trim().toLowerCase();
  if (!VOICE_PRESET_ID_RE.test(clean)) return null;
  const presets = loadVoicePresets(opts);
  return presets.find((p) => p.id === clean) ?? null;
}

/** True when a preset's TTS provider matches the instance's active TTS provider. */
export function isPresetCompatibleWithProvider(
  preset: VoicePreset,
  serverProvider: VoicePresetTtsProvider,
): boolean {
  return preset.tts.provider === serverProvider;
}

/** Strip server-only fields (style, model, filesystem metadata) for authenticated client exposure. */
export function toClientVoicePreset(preset: VoicePreset): ClientVoicePreset {
  return {
    id: preset.id,
    label: preset.label,
    ...(preset.agent !== undefined ? { agent: preset.agent } : {}),
    tts: {
      provider: preset.tts.provider,
      voice: preset.tts.voice,
    },
    ...(preset.dsp !== undefined ? { dsp: preset.dsp } : {}),
  };
}

/** Return client-safe presets compatible with the instance's active TTS provider. */
export function listCompatibleClientVoicePresets(
  serverProvider: VoicePresetTtsProvider,
  opts?: { filePath?: string; logWarn?: (...args: unknown[]) => void },
): ClientVoicePreset[] {
  return loadVoicePresets(opts)
    .filter((preset) => isPresetCompatibleWithProvider(preset, serverProvider))
    .map(toClientVoicePreset);
}

export type VoiceConfigRouteDeps = {
  isVoiceEnabled: () => boolean;
  getSession: (request: Request) => Promise<unknown | null>;
  serverProvider: VoicePresetTtsProvider;
  loadPresets?: () => VoicePreset[];
};

/** Full GET /api/voice/config handler with injectable deps for route-level testing. */
export async function handleVoiceConfigGet(
  request: Request,
  deps: VoiceConfigRouteDeps,
): Promise<Response> {
  if (!deps.isVoiceEnabled()) return Response.json({ error: "Not found" }, { status: 404 });
  const session = await deps.getSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });

  const presets = deps.loadPresets ? deps.loadPresets() : loadVoicePresets();
  const customPresets = presets
    .filter((preset) => isPresetCompatibleWithProvider(preset, deps.serverProvider))
    .map(toClientVoicePreset);

  return Response.json(
    {
      provider: deps.serverProvider,
      customPresets,
    },
    {
      headers: {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}
