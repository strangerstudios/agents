/**
 * Client-safe Web Audio DSP engine for declarative custom voice presets.
 *
 * Signal chain:
 *   source -> PitchShifter (WSOLA AudioWorklet with Hann Dual-Tap Delay fallback;
 *     zero-latency bypass when pitchSemitones === 0)
 *   -> EQ (highpass -> lowShelf -> presencePeak -> lowpass)
 *   -> CombFilter (dry/wet delay + optional feedback + wetLowpass)
 *   -> optional Saturation (soft-tanh WaveShaper)
 *   -> optional RingMod (dry/wet sine oscillator VCA)
 *   -> optional RoomAmbience (dry/wet deterministic ConvolverNode IR)
 *   -> optional DynamicsCompressor + makeupGain
 *   -> output -> destination
 */

export type VoicePresetTtsProvider = "gemini" | "openai-compat" | "xai";

export type VoicePresetEqLowShelf = {
  frequencyHz?: number;
  gainDb?: number;
};

export type VoicePresetEqPresencePeak = {
  frequencyHz?: number;
  q?: number;
  gainDb?: number;
};

export type VoicePresetEqConfig = {
  highpassHz?: number;
  lowShelf?: VoicePresetEqLowShelf;
  presencePeak?: VoicePresetEqPresencePeak;
  lowpassHz?: number;
};

export type VoicePresetCombFilterConfig = {
  mix: number;
  delayMs?: number;
  feedback?: number;
  wetLowpassHz?: number;
};

export type VoicePresetSaturationConfig = {
  drive: number;
  curve?: "soft-tanh";
};

export type VoicePresetRingModConfig = {
  mix: number;
  frequencyHz?: number;
};

export type VoicePresetRoomAmbienceConfig = {
  mix: number;
  decayMs?: number;
  dampingHz?: number;
};

export type VoicePresetCompressorMode = "off" | "gentle" | "gaming" | "custom";

export type VoicePresetCompressorConfig = {
  mode?: VoicePresetCompressorMode;
  thresholdDb?: number;
  kneeDb?: number;
  ratio?: number;
  attackMs?: number;
  releaseMs?: number;
  makeupDb?: number;
};

export type VoicePresetDspConfig = {
  bypass?: boolean;
  preservePitch?: boolean;
  pitchSemitones?: number;
  eq?: VoicePresetEqConfig;
  combFilter?: VoicePresetCombFilterConfig;
  saturation?: VoicePresetSaturationConfig;
  ringMod?: VoicePresetRingModConfig;
  roomAmbience?: VoicePresetRoomAmbienceConfig;
  compressor?: VoicePresetCompressorConfig;
};

export type ClientVoicePreset = {
  id: string;
  label: string;
  agent?: string;
  tts: {
    provider: VoicePresetTtsProvider;
    voice: string;
  };
  dsp?: VoicePresetDspConfig;
};

export const VOICE_DSP_BOUNDS = {
  playbackRate: [0.5, 2.0] as const,
  pitchSemitones: [-12, 12] as const,
  eqFreqHz: [20, 20_000] as const,
  eqGainDb: [-24, 24] as const,
  eqQ: [0.1, 18] as const,
  combMix: [0, 1] as const,
  combDelayMs: [1, 60] as const,
  combFeedback: [0, 0.85] as const,
  combWetLowpassHz: [20, 20_000] as const,
  saturationDrive: [0, 1] as const,
  ringModMix: [0, 1] as const,
  ringModHz: [20, 20_000] as const,
  roomMix: [0, 1] as const,
  roomDecayMs: [20, 2000] as const,
  roomDampingHz: [20, 20_000] as const,
  compressorThresholdDb: [-100, 0] as const,
  compressorKneeDb: [0, 40] as const,
  compressorRatio: [1, 20] as const,
  compressorAttackMs: [0, 1000] as const,
  compressorReleaseMs: [0, 1000] as const,
  compressorMakeupDb: [-24, 24] as const,
} as const;

export const COMPRESSOR_MODE_DEFAULTS: Record<
  Exclude<VoicePresetCompressorMode, "off">,
  {
    thresholdDb: number;
    kneeDb: number;
    ratio: number;
    attackMs: number;
    releaseMs: number;
    makeupDb: number;
  }
> = {
  gentle: {
    thresholdDb: -20,
    kneeDb: 16,
    ratio: 2.2,
    attackMs: 10,
    releaseMs: 180,
    makeupDb: 1.8,
  },
  gaming: {
    thresholdDb: -16,
    kneeDb: 18,
    ratio: 3.5,
    attackMs: 4,
    releaseMs: 140,
    makeupDb: 3.0,
  },
  custom: {
    thresholdDb: -20,
    kneeDb: 16,
    ratio: 2.2,
    attackMs: 10,
    releaseMs: 180,
    makeupDb: 0,
  },
};

/** Clamp a finite number into [min, max]. */
export function clampDspValue(value: number, bounds: readonly [number, number]): number {
  if (!Number.isFinite(value)) return bounds[0];
  return Math.max(bounds[0], Math.min(bounds[1], value));
}

/**
 * Compensate for AudioBufferSourceNode's pitch shift when falling back from HTMLAudioElement
 * (e.g. iOS Safari NotAllowedError). AudioBufferSourceNode at rate R shifts pitch by +12*log2(R)
 * semitones; when preservePitch is true, subtract that shift so target pitch stays accurate.
 */
export function computeBufferFallbackPitchSemitones(
  baseSemitones: number,
  effectiveRate: number,
  preservePitch: boolean,
): number {
  const safeBase = Number.isFinite(baseSemitones) ? baseSemitones : 0;
  if (
    !preservePitch ||
    !Number.isFinite(effectiveRate) ||
    effectiveRate <= 0 ||
    Math.abs(effectiveRate - 1.0) < 0.001
  ) {
    return clampDspValue(safeBase, VOICE_DSP_BOUNDS.pitchSemitones);
  }
  return clampDspValue(safeBase - 12 * Math.log2(effectiveRate), VOICE_DSP_BOUNDS.pitchSemitones);
}

/** True when a preset's DSP config performs any audible processing beyond plain unity playback. */
export function hasActiveDsp(dsp?: VoicePresetDspConfig | null): boolean {
  if (!dsp || dsp.bypass === true) return false;
  if (dsp.preservePitch === false) return true;
  if (typeof dsp.pitchSemitones === "number" && Math.abs(dsp.pitchSemitones) >= 0.001) return true;
  if (dsp.eq) {
    if (typeof dsp.eq.highpassHz === "number") return true;
    if (typeof dsp.eq.lowpassHz === "number") return true;
    if (dsp.eq.lowShelf && typeof dsp.eq.lowShelf.gainDb === "number" && Math.abs(dsp.eq.lowShelf.gainDb) > 0.01) {
      return true;
    }
    if (
      dsp.eq.presencePeak &&
      typeof dsp.eq.presencePeak.gainDb === "number" &&
      Math.abs(dsp.eq.presencePeak.gainDb) > 0.01
    ) {
      return true;
    }
  }
  if (dsp.combFilter && dsp.combFilter.mix > 0.001) return true;
  if (dsp.saturation && dsp.saturation.drive > 0.001) return true;
  if (dsp.ringMod && dsp.ringMod.mix > 0.001) return true;
  if (dsp.roomAmbience && dsp.roomAmbience.mix > 0.001) return true;
  if (dsp.compressor && dsp.compressor.mode !== "off") return true;
  return false;
}

/**
 * Inline WSOLA (Waveform Similarity Overlap-Add) AudioWorkletProcessor source.
 * Supports [-12, +12] semitones with exact COLA sin^2 Hann windowing and
 * bit-exact zero-latency bypass when |semitones| < 0.001.
 */
export const WSOLA_WORKLET_CODE = `
class WsolaPitchShifterProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{
      name: "semitones",
      defaultValue: 0,
      minValue: -12,
      maxValue: 12,
      automationRate: "k-rate"
    }];
  }

  constructor() {
    super();
    const sr = sampleRate || 48000;
    this.sr = sr;
    this.hopSize = Math.max(256, Math.round(sr * 0.022));
    this.grainSize = this.hopSize * 2;
    this.searchMax = Math.max(128, Math.round(sr * 0.008));
    this.corrLen = Math.max(256, Math.round(sr * 0.011));
    this.maxRatio = 2.0;
    this.targetDelay = Math.max(
      this.searchMax + Math.ceil(this.grainSize * (this.maxRatio - 1)) + 32,
      this.searchMax + Math.ceil(this.hopSize * (this.maxRatio - 1)) + this.corrLen + 32,
      Math.round(sr * 0.032)
    );

    let ringSize = 1;
    const minRing = this.targetDelay + this.searchMax + this.grainSize * 2 + this.corrLen + 1024;
    while (ringSize < minRing) ringSize <<= 1;
    this.ringSize = ringSize;
    this.ringMask = ringSize - 1;

    // Exact COLA Hann window: sin^2(pi * n / grainSize)
    this.hann = new Float32Array(this.grainSize);
    for (let i = 0; i < this.grainSize; i++) {
      const s = Math.sin((Math.PI * i) / this.grainSize);
      this.hann[i] = s * s;
    }

    this.rings = [new Float32Array(ringSize), new Float32Array(ringSize)];
    this.writePos = 0;
    this.smoothSt = 0;
    this.wetMix = 0;
    this.mixStep = 1 / Math.max(64, Math.round(sr * 0.015));
    this.stAlpha = 1 - Math.exp(-1 / (sr * 0.012));
    this.g0 = { pos: 0, idx: 0 };
    this.g1 = { pos: 0, idx: this.hopSize };
    this.initialized = false;
    this.stopped = false;
    if (this.port) {
      this.port.onmessage = (event) => {
        if (event && event.data && event.data.type === "stop") {
          this.stopped = true;
        }
      };
    }
  }

  readCubic(buf, fPos) {
    const mask = this.ringMask;
    const i1 = Math.floor(fPos);
    const t = fPos - i1;
    const y0 = buf[(i1 - 1) & mask];
    const y1 = buf[i1 & mask];
    const y2 = buf[(i1 + 1) & mask];
    const y3 = buf[(i1 + 2) & mask];
    const c0 = y1;
    const c1 = 0.5 * (y2 - y0);
    const c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
    const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    return ((c3 * t + c2) * t + c1) * t + c0;
  }

  findBestStart(refBuf, naturalPos, nominalPos, maxSafePos) {
    const mask = this.ringMask;
    const corrLen = this.corrLen;
    const searchMax = this.searchMax;
    const natInt = Math.floor(naturalPos);
    const natFrac = naturalPos - natInt;
    const nomInt = Math.floor(nominalPos);

    let refEnergyCoarse = 0;
    for (let j = 0; j < corrLen; j += 4) {
      const v = refBuf[(natInt + j) & mask];
      refEnergyCoarse += v * v;
    }
    if (refEnergyCoarse < 1e-8) {
      return Math.min(nominalPos, maxSafePos);
    }

    const maxDeltaHi = Math.min(searchMax, Math.floor(maxSafePos - nomInt - natFrac));
    const minDeltaLo = -searchMax;
    if (minDeltaLo > maxDeltaHi) {
      return Math.min(nominalPos, maxSafePos);
    }

    let bestCoarseDelta = 0;
    let bestCoarseScore = -1e9;
    const invRefNorm = 1 / Math.sqrt(refEnergyCoarse + 1e-12);

    for (let d = minDeltaLo; d <= maxDeltaHi; d += 4) {
      const candBase = nomInt + d;
      let dot = 0;
      let candEnergy = 0;
      for (let j = 0; j < corrLen; j += 4) {
        const r = refBuf[(natInt + j) & mask];
        const c = refBuf[(candBase + j) & mask];
        dot += r * c;
        candEnergy += c * c;
      }
      const ncc = (dot * invRefNorm) / Math.sqrt(candEnergy + 1e-12);
      const score = ncc - 0.015 * (Math.abs(d) / searchMax);
      if (score > bestCoarseScore) {
        bestCoarseScore = score;
        bestCoarseDelta = d;
      }
    }

    const fineLo = Math.max(minDeltaLo, bestCoarseDelta - 4);
    const fineHi = Math.min(maxDeltaHi, bestCoarseDelta + 4);
    let refEnergyFine = 0;
    for (let j = 0; j < corrLen; j += 2) {
      const v = refBuf[(natInt + j) & mask];
      refEnergyFine += v * v;
    }
    const invRefFine = 1 / Math.sqrt(refEnergyFine + 1e-12);
    let bestDelta = bestCoarseDelta;
    let bestScore = -1e9;

    for (let d = fineLo; d <= fineHi; d++) {
      const candBase = nomInt + d;
      let dot = 0;
      let candEnergy = 0;
      for (let j = 0; j < corrLen; j += 2) {
        const r = refBuf[(natInt + j) & mask];
        const c = refBuf[(candBase + j) & mask];
        dot += r * c;
        candEnergy += c * c;
      }
      const ncc = (dot * invRefFine) / Math.sqrt(candEnergy + 1e-12);
      const score = ncc - 0.015 * (Math.abs(d) / searchMax);
      if (score > bestScore) {
        bestScore = score;
        bestDelta = d;
      }
    }

    return Math.min(nomInt + bestDelta + natFrac, maxSafePos);
  }

  process(inputs, outputs, parameters) {
    if (this.stopped) return false;
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const nFrames = output[0].length;
    if (!input || input.length === 0) {
      for (let c = 0; c < output.length; c++) output[c].fill(0);
      return true;
    }

    const inCh = input.length;
    const outCh = output.length;
    const procCh = Math.min(inCh, outCh);
    while (this.rings.length < procCh) {
      this.rings.push(new Float32Array(this.ringSize));
    }

    const stArr = parameters.semitones;
    const rawSt = stArr && stArr.length ? stArr[0] : 0;
    const safeSt = Number.isFinite(rawSt) ? rawSt : 0;
    const targetSt = Math.max(-12, Math.min(12, safeSt));
    const isBypassTarget = Math.abs(targetSt) < 0.001;

    if (!this.initialized) {
      this.g0.pos = this.writePos - this.targetDelay;
      this.g0.idx = 0;
      this.g1.pos = this.writePos - this.targetDelay;
      this.g1.idx = this.hopSize;
      this.smoothSt = targetSt;
      this.wetMix = isBypassTarget ? 0 : 1;
      this.initialized = true;
    }

    const refBuf = this.rings[0];
    const mask = this.ringMask;
    const grainSize = this.grainSize;
    const targetDelay = this.targetDelay;
    const maxSafeOffset = Math.ceil(grainSize * (this.maxRatio - 1)) + 8;

    for (let i = 0; i < nFrames; i++) {
      const wIdx = this.writePos & mask;
      for (let c = 0; c < procCh; c++) {
        this.rings[c][wIdx] = input[c][i];
      }

      const wasBypassed = this.wetMix === 0;
      if (isBypassTarget) {
        this.wetMix = Math.max(0, this.wetMix - this.mixStep);
      } else {
        this.wetMix = Math.min(1, this.wetMix + this.mixStep);
      }

      if (this.wetMix === 0 && isBypassTarget) {
        this.smoothSt = 0;
        this.g0.pos = this.writePos - targetDelay;
        this.g1.pos = this.writePos - targetDelay;
        this.g0.idx = 0;
        this.g1.idx = this.hopSize;
        for (let c = 0; c < procCh; c++) {
          output[c][i] = input[c][i];
        }
        for (let c = procCh; c < outCh; c++) {
          output[c][i] = output[0][i];
        }
        this.writePos++;
        continue;
      }

      if (!isBypassTarget) {
        if (wasBypassed) {
          this.smoothSt = targetSt;
        } else {
          this.smoothSt += this.stAlpha * (targetSt - this.smoothSt);
        }
      }
      const ratio = Math.pow(2, this.smoothSt / 12);

      if (this.g0.idx >= grainSize) {
        const nominalPos = this.writePos - targetDelay;
        const maxSafePos = this.writePos - maxSafeOffset;
        this.g0.pos = this.findBestStart(refBuf, this.g1.pos, nominalPos, maxSafePos);
        this.g0.idx = 0;
      }
      if (this.g1.idx >= grainSize) {
        const nominalPos = this.writePos - targetDelay;
        const maxSafePos = this.writePos - maxSafeOffset;
        this.g1.pos = this.findBestStart(refBuf, this.g0.pos, nominalPos, maxSafePos);
        this.g1.idx = 0;
      }

      const w0 = this.hann[this.g0.idx];
      const w1 = this.hann[this.g1.idx];
      const wetGain = this.wetMix >= 1 ? 1 : (0.5 - 0.5 * Math.cos(Math.PI * this.wetMix));
      const dryGain = 1 - wetGain;

      for (let c = 0; c < procCh; c++) {
        const buf = this.rings[c];
        const s0 = this.readCubic(buf, this.g0.pos);
        const s1 = this.readCubic(buf, this.g1.pos);
        const shifted = s0 * w0 + s1 * w1;
        output[c][i] = wetGain >= 1 ? shifted : (input[c][i] * dryGain + shifted * wetGain);
      }
      for (let c = procCh; c < outCh; c++) {
        output[c][i] = output[0][i];
      }

      this.g0.pos += ratio;
      this.g0.idx++;
      this.g1.pos += ratio;
      this.g1.idx++;
      this.writePos++;
    }

    return true;
  }
}
registerProcessor("wsola-pitch-shifter", WsolaPitchShifterProcessor);
`;

const workletLoadByCtx = new WeakMap<AudioContext, Promise<boolean>>();

function isAlreadyRegisteredWorkletError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  const message = String((err as { message?: unknown }).message ?? "");
  if (name === "NotSupportedError") return true;
  return /already\s+(?:been\s+)?registered/i.test(message);
}

/**
 * Load the WSOLA AudioWorkletProcessor once per AudioContext without revoking
 * an in-flight Blob URL on timeout, treating duplicate registration as success.
 */
async function startWsolaWorkletLoad(ctx: AudioContext): Promise<boolean> {
  if (!ctx.audioWorklet) return false;

  // Try Blob URL first; keep it alive until addModule settles so a late load never fails.
  if (typeof Blob !== "undefined" && typeof URL.createObjectURL === "function") {
    let blobUrl = "";
    try {
      const blob = new Blob([WSOLA_WORKLET_CODE], { type: "application/javascript" });
      blobUrl = URL.createObjectURL(blob);
      await ctx.audioWorklet.addModule(blobUrl);
      return true;
    } catch (err) {
      if (isAlreadyRegisteredWorkletError(err)) return true;
    } finally {
      if (blobUrl) {
        try { URL.revokeObjectURL(blobUrl); } catch { /* noop */ }
      }
    }
  }

  // Fallback to base64 data URI when Blob URLs are blocked by CSP or environment.
  if (typeof btoa === "function") {
    try {
      const bytes = new TextEncoder().encode(WSOLA_WORKLET_CODE);
      let binary = "";
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
      const dataUrl = `data:application/javascript;base64,${btoa(binary)}`;
      await ctx.audioWorklet.addModule(dataUrl);
      return true;
    } catch (err) {
      if (isAlreadyRegisteredWorkletError(err)) return true;
    }
  }

  return false;
}

/** Register the WSOLA AudioWorkletProcessor at most once per AudioContext, racing against timeoutMs. */
export async function ensureWsolaWorkletLoaded(ctx: AudioContext, timeoutMs = 600): Promise<boolean> {
  if (!ctx.audioWorklet || typeof AudioWorkletNode === "undefined") {
    return false;
  }
  let inFlight = workletLoadByCtx.get(ctx);
  if (!inFlight) {
    inFlight = startWsolaWorkletLoad(ctx);
    workletLoadByCtx.set(ctx, inFlight);
  }
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      inFlight,
      new Promise<boolean>((resolve) => {
        timeoutId = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
  }
}

/** Generate a soft-tanh WaveShaper transfer curve for drive in [0, 1]. */
export function makeSoftTanhCurve(drive: number, samples = 2048): Float32Array<ArrayBuffer> {
  const safeDrive = clampDspValue(drive, VOICE_DSP_BOUNDS.saturationDrive);
  const curve = new Float32Array(samples);
  if (safeDrive <= 0.0001) {
    for (let i = 0; i < samples; i++) curve[i] = (i * 2) / (samples - 1) - 1;
    return curve;
  }
  const k = 1.0 + safeDrive * 6.5;
  const norm = Math.tanh(k);
  for (let i = 0; i < samples; i++) {
    const x = (i * 2) / (samples - 1) - 1;
    curve[i] = Math.tanh(k * x) / norm;
  }
  return curve;
}

/** Generate a deterministic low-pass damped short room impulse response buffer. */
export function makeRoomImpulseResponse(
  ctx: AudioContext,
  decayMs = 180,
  dampingHz = 3200,
): AudioBuffer {
  const sr = ctx.sampleRate || 48_000;
  const safeDecaySec = clampDspValue(decayMs, VOICE_DSP_BOUNDS.roomDecayMs) / 1000;
  const safeDampingHz = clampDspValue(dampingHz, VOICE_DSP_BOUNDS.roomDampingHz);
  const len = Math.max(64, Math.floor(sr * safeDecaySec));
  const buf = ctx.createBuffer(1, len, sr);
  const data = buf.getChannelData(0);

  // Deterministic PRNG (Mulberry32) so room tone is identical across sessions.
  let seed = 42;
  const rand = () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  let lp = 0;
  const alpha = Math.min(0.99, (2 * Math.PI * safeDampingHz) / (sr + 2 * Math.PI * safeDampingHz));
  const tau = Math.max(0.01, safeDecaySec * 0.233);
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    const white = (rand() * 2 - 1) * Math.exp(-t / tau);
    lp = lp + alpha * (white - lp);
    data[i] = lp;
  }
  const er1 = Math.floor(sr * 0.009);
  const er2 = Math.floor(sr * 0.019);
  if (er1 < len) data[er1] += 0.35;
  if (er2 < len) data[er2] += 0.22;
  data[0] = 0;
  for (let i = 0; i < len; i++) sumSq += data[i] * data[i];
  const norm = Math.sqrt(sumSq) + 1e-6;
  for (let i = 0; i < len; i++) data[i] /= norm;
  return buf;
}

type PitchShifterStage = {
  input: AudioNode;
  output: AudioNode;
  mode: "wsola" | "fallback";
  nodes: AudioNode[];
  sources: AudioScheduledSourceNode[];
  onDispose?: () => void;
};

/** Raised-cosine (sin^2) Dual-Tap DelayNode pitch shifter fallback when AudioWorklet is unavailable. */
function createFallbackPitchShifter(ctx: AudioContext, semitones: number): PitchShifterStage {
  const clampedSt = clampDspValue(semitones, VOICE_DSP_BOUNDS.pitchSemitones);
  const T_WIN = 0.056;
  const BASE_DELAY = 0.5 * T_WIN + 0.004;

  const pitchIn = ctx.createGain();
  const pitchOut = ctx.createGain();
  const delayA = ctx.createDelay(0.15);
  const delayB = ctx.createDelay(0.15);
  delayA.delayTime.value = BASE_DELAY;
  delayB.delayTime.value = BASE_DELAY;

  const vcaA = ctx.createGain();
  const vcaB = ctx.createGain();
  vcaA.gain.value = 0;
  vcaB.gain.value = 0;

  const sr = Math.max(8000, Math.round(ctx.sampleRate || 48_000));
  const buf = ctx.createBuffer(4, sr, sr);
  const rA = buf.getChannelData(0);
  const rB = buf.getChannelData(1);
  const wA = buf.getChannelData(2);
  const wB = buf.getChannelData(3);
  for (let i = 0; i < sr; i++) {
    const phi = i / sr;
    const phiB = (phi + 0.5) % 1.0;
    rA[i] = phi - 0.5;
    rB[i] = phiB - 0.5;
    const sA = Math.sin(Math.PI * phi);
    const sB = Math.sin(Math.PI * phiB);
    wA[i] = sA * sA;
    wB[i] = sB * sB;
  }

  const ratio = Math.pow(2, clampedSt / 12);
  const fMod = Math.max(0.001, Math.abs(1 - ratio) / T_WIN);
  const sign = ratio < 1 ? 1 : -1;

  const lfo = ctx.createBufferSource();
  lfo.buffer = buf;
  lfo.loop = true;
  lfo.playbackRate.value = fMod;

  const splitter = ctx.createChannelSplitter(4);
  const modDepthA = ctx.createGain();
  const modDepthB = ctx.createGain();
  modDepthA.gain.value = sign * T_WIN;
  modDepthB.gain.value = sign * T_WIN;

  lfo.connect(splitter);
  splitter.connect(modDepthA, 0);
  splitter.connect(modDepthB, 1);
  modDepthA.connect(delayA.delayTime);
  modDepthB.connect(delayB.delayTime);
  splitter.connect(vcaA.gain, 2);
  splitter.connect(vcaB.gain, 3);
  lfo.start();

  pitchIn.connect(delayA);
  delayA.connect(vcaA);
  vcaA.connect(pitchOut);

  pitchIn.connect(delayB);
  delayB.connect(vcaB);
  vcaB.connect(pitchOut);

  return {
    input: pitchIn,
    output: pitchOut,
    mode: "fallback",
    nodes: [pitchIn, pitchOut, delayA, delayB, vcaA, vcaB, lfo, splitter, modDepthA, modDepthB],
    sources: [lfo],
  };
}

async function createPitchShifterStage(ctx: AudioContext, semitones: number): Promise<PitchShifterStage> {
  const clampedSt = clampDspValue(semitones, VOICE_DSP_BOUNDS.pitchSemitones);
  const loaded = await ensureWsolaWorkletLoaded(ctx);
  if (loaded) {
    try {
      const node = new AudioWorkletNode(ctx, "wsola-pitch-shifter", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        parameterData: { semitones: clampedSt },
      });
      const param = node.parameters.get("semitones");
      if (param) {
        param.value = clampedSt;
      }
      return {
        input: node,
        output: node,
        mode: "wsola",
        nodes: [node],
        sources: [],
        onDispose: () => {
          try { node.port?.postMessage({ type: "stop" }); } catch { /* port closed */ }
        },
      };
    } catch {
      /* fall through to Hann dual-tap delay fallback */
    }
  }
  return createFallbackPitchShifter(ctx, clampedSt);
}

export type VoiceDspChain = {
  input: GainNode;
  output: GainNode;
  stages: string[];
  pitchMode: "bypass" | "wsola" | "fallback";
  pitchSemitones: number;
  isDisposed: () => boolean;
  dispose: () => void;
};

function clampNyquist(freqHz: number, sampleRate: number): number {
  const nyquistSafe = Math.max(20, (sampleRate || 48_000) * 0.47);
  return Math.max(20, Math.min(freqHz, nyquistSafe));
}

/**
 * Construct a single Web Audio DSP chain from a validated VoicePresetDspConfig and connect it to destination.
 * Call `dispose()` when switching presets or tearing down to stop worklets/oscillators/LFOs and disconnect all nodes.
 */
export async function createVoiceDspChain(
  ctx: AudioContext,
  dsp: VoicePresetDspConfig,
  destination: AudioNode,
): Promise<VoiceDspChain> {
  const allNodes: AudioNode[] = [];
  const startedSources: AudioScheduledSourceNode[] = [];
  const disposeHooks: Array<() => void> = [];
  const stages: string[] = [];
  let pitchMode: "bypass" | "wsola" | "fallback" = "bypass";
  let disposed = false;

  const trackNode = <T extends AudioNode>(node: T): T => {
    allNodes.push(node);
    return node;
  };

  const input = trackNode(ctx.createGain());
  input.gain.value = 1;
  let head: AudioNode = input;
  const sr = ctx.sampleRate || 48_000;

  // 1. Pitch Shifter (zero-latency bypass when pitchSemitones is 0 or omitted)
  const pitchSt =
    typeof dsp.pitchSemitones === "number" && Number.isFinite(dsp.pitchSemitones)
      ? clampDspValue(dsp.pitchSemitones, VOICE_DSP_BOUNDS.pitchSemitones)
      : 0;
  if (Math.abs(pitchSt) >= 0.001) {
    const pitchStage = await createPitchShifterStage(ctx, pitchSt);
    pitchMode = pitchStage.mode;
    allNodes.push(...pitchStage.nodes);
    startedSources.push(...pitchStage.sources);
    if (pitchStage.onDispose) disposeHooks.push(pitchStage.onDispose);
    head.connect(pitchStage.input);
    head = pitchStage.output;
    stages.push(`pitch:${pitchStage.mode}`);
  }

  // 2. 4-Band EQ (highpass -> lowShelf -> presencePeak -> lowpass)
  if (dsp.eq) {
    if (typeof dsp.eq.highpassHz === "number" && Number.isFinite(dsp.eq.highpassHz)) {
      const hpf = trackNode(ctx.createBiquadFilter());
      hpf.type = "highpass";
      hpf.frequency.value = clampNyquist(clampDspValue(dsp.eq.highpassHz, VOICE_DSP_BOUNDS.eqFreqHz), sr);
      hpf.Q.value = 0.707;
      head.connect(hpf);
      head = hpf;
      stages.push("eq:highpass");
    }

    if (
      dsp.eq.lowShelf &&
      typeof dsp.eq.lowShelf.gainDb === "number" &&
      Number.isFinite(dsp.eq.lowShelf.gainDb) &&
      Math.abs(dsp.eq.lowShelf.gainDb) > 0.01
    ) {
      const lowShelf = trackNode(ctx.createBiquadFilter());
      lowShelf.type = "lowshelf";
      lowShelf.frequency.value = clampNyquist(
        clampDspValue(dsp.eq.lowShelf.frequencyHz ?? 150, VOICE_DSP_BOUNDS.eqFreqHz),
        sr,
      );
      lowShelf.gain.value = clampDspValue(dsp.eq.lowShelf.gainDb, VOICE_DSP_BOUNDS.eqGainDb);
      head.connect(lowShelf);
      head = lowShelf;
      stages.push("eq:lowShelf");
    }

    if (
      dsp.eq.presencePeak &&
      typeof dsp.eq.presencePeak.gainDb === "number" &&
      Number.isFinite(dsp.eq.presencePeak.gainDb) &&
      Math.abs(dsp.eq.presencePeak.gainDb) > 0.01
    ) {
      const peak = trackNode(ctx.createBiquadFilter());
      peak.type = "peaking";
      peak.frequency.value = clampNyquist(
        clampDspValue(dsp.eq.presencePeak.frequencyHz ?? 2800, VOICE_DSP_BOUNDS.eqFreqHz),
        sr,
      );
      peak.Q.value = clampDspValue(dsp.eq.presencePeak.q ?? 1.1, VOICE_DSP_BOUNDS.eqQ);
      peak.gain.value = clampDspValue(dsp.eq.presencePeak.gainDb, VOICE_DSP_BOUNDS.eqGainDb);
      head.connect(peak);
      head = peak;
      stages.push("eq:presencePeak");
    }

    if (typeof dsp.eq.lowpassHz === "number" && Number.isFinite(dsp.eq.lowpassHz)) {
      const lpf = trackNode(ctx.createBiquadFilter());
      lpf.type = "lowpass";
      lpf.frequency.value = clampNyquist(clampDspValue(dsp.eq.lowpassHz, VOICE_DSP_BOUNDS.eqFreqHz), sr);
      lpf.Q.value = 0.707;
      head.connect(lpf);
      head = lpf;
      stages.push("eq:lowpass");
    }
  }

  // 3. Comb Filter (dry/wet delay + optional feedback + wetLowpass)
  if (dsp.combFilter && Number.isFinite(dsp.combFilter.mix) && dsp.combFilter.mix > 0.001) {
    const cMix = clampDspValue(dsp.combFilter.mix, VOICE_DSP_BOUNDS.combMix);
    const delaySec = clampDspValue(dsp.combFilter.delayMs ?? 8.5, VOICE_DSP_BOUNDS.combDelayMs) / 1000;
    const cFb = clampDspValue(dsp.combFilter.feedback ?? 0, VOICE_DSP_BOUNDS.combFeedback);
    const wetLpHz = clampNyquist(
      clampDspValue(dsp.combFilter.wetLowpassHz ?? 6500, VOICE_DSP_BOUNDS.combWetLowpassHz),
      sr,
    );

    const combDry = trackNode(ctx.createGain());
    combDry.gain.value = 1 - cMix;
    const combDelay = trackNode(ctx.createDelay(Math.max(0.065, delaySec + 0.01)));
    combDelay.delayTime.value = delaySec;
    const combLP = trackNode(ctx.createBiquadFilter());
    combLP.type = "lowpass";
    combLP.frequency.value = wetLpHz;
    combLP.Q.value = 0.707;
    const combWet = trackNode(ctx.createGain());
    combWet.gain.value = cMix * (1 - 0.35 * cFb);
    const combSum = trackNode(ctx.createGain());

    head.connect(combDry);
    combDry.connect(combSum);

    head.connect(combDelay);
    if (cFb > 0.001) {
      const combFeedback = trackNode(ctx.createGain());
      combFeedback.gain.value = cFb;
      combDelay.connect(combFeedback);
      combFeedback.connect(combDelay);
    }
    combDelay.connect(combLP);
    combLP.connect(combWet);
    combWet.connect(combSum);

    head = combSum;
    stages.push("comb");
  }

  // 4. Optional Saturation (WaveShaper)
  if (dsp.saturation && Number.isFinite(dsp.saturation.drive) && dsp.saturation.drive > 0.001) {
    const shaper = trackNode(ctx.createWaveShaper());
    shaper.oversample = "4x";
    shaper.curve = makeSoftTanhCurve(dsp.saturation.drive);
    head.connect(shaper);
    head = shaper;
    stages.push("saturation");
  }

  // 5. Optional Ring Modulator
  if (dsp.ringMod && Number.isFinite(dsp.ringMod.mix) && dsp.ringMod.mix > 0.001) {
    const rMix = clampDspValue(dsp.ringMod.mix, VOICE_DSP_BOUNDS.ringModMix);
    const rHz = clampNyquist(clampDspValue(dsp.ringMod.frequencyHz ?? 65, VOICE_DSP_BOUNDS.ringModHz), sr);

    const ringDry = trackNode(ctx.createGain());
    ringDry.gain.value = 1 - rMix;
    const ringVca = trackNode(ctx.createGain());
    ringVca.gain.value = 0;
    const ringOsc = trackNode(ctx.createOscillator());
    ringOsc.type = "sine";
    ringOsc.frequency.value = rHz;
    ringOsc.connect(ringVca.gain);
    ringOsc.start();
    startedSources.push(ringOsc);

    const ringWet = trackNode(ctx.createGain());
    ringWet.gain.value = rMix;
    const ringSum = trackNode(ctx.createGain());

    head.connect(ringDry);
    ringDry.connect(ringSum);
    head.connect(ringVca);
    ringVca.connect(ringWet);
    ringWet.connect(ringSum);

    head = ringSum;
    stages.push("ringMod");
  }

  // 6. Optional Room Ambience (ConvolverNode)
  if (dsp.roomAmbience && Number.isFinite(dsp.roomAmbience.mix) && dsp.roomAmbience.mix > 0.001) {
    const rmMix = clampDspValue(dsp.roomAmbience.mix, VOICE_DSP_BOUNDS.roomMix);
    const roomDry = trackNode(ctx.createGain());
    roomDry.gain.value = 1 - rmMix;
    const convolver = trackNode(ctx.createConvolver());
    convolver.buffer = makeRoomImpulseResponse(ctx, dsp.roomAmbience.decayMs, dsp.roomAmbience.dampingHz);
    const roomWet = trackNode(ctx.createGain());
    roomWet.gain.value = rmMix * 1.15;
    const roomSum = trackNode(ctx.createGain());

    head.connect(roomDry);
    roomDry.connect(roomSum);
    head.connect(convolver);
    convolver.connect(roomWet);
    roomWet.connect(roomSum);

    head = roomSum;
    stages.push("roomAmbience");
  }

  // 7. Optional Dynamics Compressor + Makeup Gain
  if (dsp.compressor && dsp.compressor.mode !== "off") {
    const mode = dsp.compressor.mode ?? "gentle";
    const base = COMPRESSOR_MODE_DEFAULTS[mode] ?? COMPRESSOR_MODE_DEFAULTS.gentle;
    const compressor = trackNode(ctx.createDynamicsCompressor());
    compressor.threshold.value = clampDspValue(
      dsp.compressor.thresholdDb ?? base.thresholdDb,
      VOICE_DSP_BOUNDS.compressorThresholdDb,
    );
    compressor.knee.value = clampDspValue(
      dsp.compressor.kneeDb ?? base.kneeDb,
      VOICE_DSP_BOUNDS.compressorKneeDb,
    );
    compressor.ratio.value = clampDspValue(
      dsp.compressor.ratio ?? base.ratio,
      VOICE_DSP_BOUNDS.compressorRatio,
    );
    compressor.attack.value =
      clampDspValue(dsp.compressor.attackMs ?? base.attackMs, VOICE_DSP_BOUNDS.compressorAttackMs) / 1000;
    compressor.release.value =
      clampDspValue(dsp.compressor.releaseMs ?? base.releaseMs, VOICE_DSP_BOUNDS.compressorReleaseMs) / 1000;

    const makeupDb = clampDspValue(
      dsp.compressor.makeupDb ?? base.makeupDb,
      VOICE_DSP_BOUNDS.compressorMakeupDb,
    );
    const makeup = trackNode(ctx.createGain());
    makeup.gain.value = Math.pow(10, makeupDb / 20);

    head.connect(compressor);
    compressor.connect(makeup);
    head = makeup;
    stages.push("compressor");
  }

  const output = trackNode(ctx.createGain());
  output.gain.value = 1;
  head.connect(output);
  output.connect(destination);

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const hook of disposeHooks) {
      try { hook(); } catch { /* noop */ }
    }
    for (const src of startedSources) {
      try { src.stop(); } catch { /* already stopped */ }
    }
    for (const node of allNodes) {
      try { node.disconnect(); } catch { /* already disconnected */ }
    }
  };

  return {
    input,
    output,
    stages,
    pitchMode,
    pitchSemitones: pitchSt,
    isDisposed: () => disposed,
    dispose,
  };
}

type PitchPreservingAudioElement = HTMLAudioElement & {
  preservesPitch?: boolean;
  mozPreservesPitch?: boolean;
  webkitPreservesPitch?: boolean;
};

function setElementPreservesPitch(el: PitchPreservingAudioElement, flag: boolean): void {
  el.preservesPitch = flag;
  el.mozPreservesPitch = flag;
  el.webkitPreservesPitch = flag;
}

export type PlayDspClipOptions = {
  ctx: AudioContext;
  destination: AudioNode;
  decoded: { buffer: AudioBuffer | null; blob: Blob };
  dsp: VoicePresetDspConfig;
  userSpeechRate: number;
  isCanceled?: () => boolean;
};

function isContextClosed(ctx: AudioContext): boolean {
  return ctx.state === "closed";
}

/**
 * Reusable Web Audio DSP clip player for Dictate TTS.
 * Reuses the DSP graph and MediaElementAudioSourceNode across consecutive sentences
 * for zero node leaks, and stops/flushes cleanly on barge-in or teardown.
 */
export class VoiceDspPlayer {
  private chain: VoiceDspChain | null = null;
  private chainCtx: AudioContext | null = null;
  private chainDest: AudioNode | null = null;
  private chainConfigKey = "";

  private mediaEl: PitchPreservingAudioElement | null = null;
  private mediaSrc: MediaElementAudioSourceNode | null = null;
  private mediaCtx: AudioContext | null = null;
  private mediaConnectedTo: AudioNode | null = null;

  private activeUrl: string | null = null;
  private activeBufferSource: AudioBufferSourceNode | null = null;
  private finishActiveClip: (() => void) | null = null;
  private playSeq = 0;
  private chainGen = 0;
  private disposed = false;

  private ensureMediaSource(ctx: AudioContext, target: AudioNode): PitchPreservingAudioElement | null {
    if (typeof Audio === "undefined" || typeof ctx.createMediaElementSource !== "function") {
      return null;
    }
    if (!this.mediaEl || !this.mediaSrc || this.mediaCtx !== ctx) {
      this.teardownMediaElement();
      try {
        const el = new Audio() as PitchPreservingAudioElement;
        el.preload = "auto";
        const src = ctx.createMediaElementSource(el);
        this.mediaEl = el;
        this.mediaSrc = src;
        this.mediaCtx = ctx;
        this.mediaConnectedTo = null;
      } catch {
        this.teardownMediaElement();
        return null;
      }
    }
    if (this.mediaConnectedTo !== target && this.mediaSrc) {
      try { this.mediaSrc.disconnect(); } catch { /* noop */ }
      this.mediaSrc.connect(target);
      this.mediaConnectedTo = target;
    }
    return this.mediaEl;
  }

  private teardownMediaElement(): void {
    if (this.mediaEl) {
      this.mediaEl.onended = null;
      this.mediaEl.onerror = null;
      try { this.mediaEl.pause(); } catch { /* noop */ }
      this.mediaEl = null;
    }
    if (this.mediaSrc) {
      try { this.mediaSrc.disconnect(); } catch { /* noop */ }
      this.mediaSrc = null;
    }
    this.mediaCtx = null;
    this.mediaConnectedTo = null;
  }

  private disposeChain(): void {
    this.chainGen += 1;
    if (this.mediaSrc && this.mediaConnectedTo) {
      try { this.mediaSrc.disconnect(); } catch { /* noop */ }
      this.mediaConnectedTo = null;
    }
    if (this.chain) {
      this.chain.dispose();
      this.chain = null;
    }
    this.chainCtx = null;
    this.chainDest = null;
    this.chainConfigKey = "";
  }

  private async ensureChain(
    ctx: AudioContext,
    destination: AudioNode,
    dsp: VoicePresetDspConfig,
  ): Promise<VoiceDspChain | null> {
    if (this.disposed || isContextClosed(ctx)) return null;
    const key = JSON.stringify(dsp);
    if (
      this.chain &&
      !this.chain.isDisposed() &&
      this.chainCtx === ctx &&
      this.chainDest === destination &&
      this.chainConfigKey === key
    ) {
      return this.chain;
    }
    this.disposeChain();
    const myGen = this.chainGen;
    const chain = await createVoiceDspChain(ctx, dsp, destination);
    if (this.disposed || myGen !== this.chainGen || isContextClosed(ctx)) {
      chain.dispose();
      return null;
    }
    this.chain = chain;
    this.chainCtx = ctx;
    this.chainDest = destination;
    this.chainConfigKey = key;
    return chain;
  }

  /**
   * Play one TTS clip through the preset DSP chain.
   * Returns true if playback ran via DSP (or was canceled cleanly); returns false if DSP
   * could not be initialized so the caller can fall back to unprocessed playback.
   */
  async playClip(opts: PlayDspClipOptions): Promise<boolean> {
    const { ctx, destination, decoded, dsp, userSpeechRate, isCanceled } = opts;
    if (this.disposed || !ctx || isContextClosed(ctx)) return false;
    if (isCanceled?.()) return true;

    const mySeq = ++this.playSeq;
    const stale = () => this.disposed || mySeq !== this.playSeq || Boolean(isCanceled?.());

    if (ctx.state === "suspended") {
      await ctx.resume().catch(() => {});
    }
    if (stale() || isContextClosed(ctx)) return true;

    const effectiveRate =
      Math.round(
        clampDspValue(
          Number.isFinite(userSpeechRate) && userSpeechRate > 0 ? userSpeechRate : 1.0,
          VOICE_DSP_BOUNDS.playbackRate,
        ) * 1000,
      ) / 1000;
    const preservePitch = dsp.preservePitch ?? true;

    // Prefer pitch-preserving HTMLAudioElement routed through MediaElementAudioSourceNode
    // whenever effectiveRate !== 1.0 && preservePitch (e.g., 1.25x without chipmunk pitch shift).
    const shouldUseMediaElement =
      effectiveRate !== 1.0 &&
      preservePitch &&
      typeof URL.createObjectURL === "function" &&
      typeof ctx.createMediaElementSource === "function";

    if (shouldUseMediaElement) {
      let mediaChain: VoiceDspChain | null;
      try {
        mediaChain = await this.ensureChain(ctx, destination, dsp);
      } catch {
        return false;
      }
      if (!mediaChain || stale() || mediaChain.isDisposed() || isContextClosed(ctx)) return true;

      const el = this.ensureMediaSource(ctx, mediaChain.input);
      if (el) {
        const url = URL.createObjectURL(decoded.blob);
        this.activeUrl = url;
        const ok = await new Promise<boolean>((resolve) => {
          let settled = false;
          const finish = (playedOk: boolean) => {
            if (settled) return;
            settled = true;
            if (this.finishActiveClip === cancelFn) this.finishActiveClip = null;
            el.onended = null;
            el.onerror = null;
            try { el.pause(); } catch { /* noop */ }
            if (this.activeUrl === url) {
              this.activeUrl = null;
              try { URL.revokeObjectURL(url); } catch { /* noop */ }
            }
            resolve(playedOk);
          };
          const cancelFn = () => finish(true);
          this.finishActiveClip = cancelFn;

          setElementPreservesPitch(el, true);
          el.playbackRate = effectiveRate;
          el.volume = 1.0;
          el.src = url;
          el.onended = () => finish(true);
          el.onerror = () => finish(false);
          void Promise.resolve(el.play()).catch(() => finish(false));
        });

        if (ok || stale()) return true;
        // Fall through to AudioBufferSourceNode if HTMLAudioElement.play() was rejected (e.g. iOS Safari).
      }
    }

    if (!decoded.buffer || stale() || isContextClosed(ctx)) {
      return stale();
    }

    // AudioBufferSourceNode does not preserve pitch on playbackRate changes; compensate via pitchSemitones.
    const bufferDsp: VoicePresetDspConfig =
      effectiveRate !== 1.0 && preservePitch
        ? {
            ...dsp,
            pitchSemitones: computeBufferFallbackPitchSemitones(
              dsp.pitchSemitones ?? 0,
              effectiveRate,
              true,
            ),
          }
        : dsp;

    let bufferChain: VoiceDspChain | null;
    try {
      bufferChain = await this.ensureChain(ctx, destination, bufferDsp);
    } catch {
      return false;
    }
    if (!bufferChain || stale() || bufferChain.isDisposed() || isContextClosed(ctx)) {
      return true;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const source = ctx.createBufferSource();
      source.buffer = decoded.buffer;
      if (effectiveRate !== 1.0 && source.playbackRate && typeof source.playbackRate.value === "number") {
        source.playbackRate.value = effectiveRate;
      }
      source.connect(bufferChain.input);
      this.activeBufferSource = source;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (this.activeBufferSource === source) this.activeBufferSource = null;
        if (this.finishActiveClip === cancelFn) this.finishActiveClip = null;
        source.onended = null;
        try { source.disconnect(); } catch { /* noop */ }
        resolve();
      };
      const cancelFn = () => {
        try { source.stop(); } catch { /* already stopped */ }
        finish();
      };
      this.finishActiveClip = cancelFn;
      source.onended = () => finish();

      try {
        source.start(0);
      } catch {
        finish();
      }
    });

    return true;
  }

  /** Immediately stop active DSP playback and flush stateful delay/reverb/WSOLA buffers (barge-in safe). */
  stopCurrent(): void {
    this.playSeq += 1;
    const finish = this.finishActiveClip;
    this.finishActiveClip = null;
    if (finish) finish();

    const src = this.activeBufferSource;
    this.activeBufferSource = null;
    if (src) {
      src.onended = null;
      try { src.stop(); } catch { /* already stopped */ }
      try { src.disconnect(); } catch { /* noop */ }
    }

    if (this.mediaEl) {
      this.mediaEl.onended = null;
      this.mediaEl.onerror = null;
      try { this.mediaEl.pause(); } catch { /* noop */ }
    }
    if (this.activeUrl) {
      const url = this.activeUrl;
      this.activeUrl = null;
      try { URL.revokeObjectURL(url); } catch { /* noop */ }
    }

    // Flush stateful delay/comb/room/WSOLA ring buffers so interrupted audio never bleeds into the next clip.
    this.disposeChain();
  }

  /** Tear down all DSP nodes, oscillators, and media sources (voice stop / unmount). */
  dispose(): void {
    this.disposed = true;
    this.stopCurrent();
    this.teardownMediaElement();
  }

  /** Diagnostic helper for tests. */
  getActiveChain(): VoiceDspChain | null {
    return this.chain;
  }
}
