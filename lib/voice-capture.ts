/**
 * Continuous 16 kHz mono PCM pre-roll ring buffer, silence-trimmed WAV encoder,
 * and AudioWorklet capture controller for Voice Mode (with graceful fallback to
 * MediaRecorder handled by `useVoiceMode` when AudioWorklet is unavailable).
 */

export const VOICE_CAPTURE_SAMPLE_RATE = 16_000;
export const DEFAULT_PRE_ROLL_MS = 1_500;
export const WORKLET_DELAY_RING_MS = 2_500;
export const DEFAULT_MAX_SEGMENT_MS = 240_000; // 4 min ≈ 7.68 MB WAV (safely under 10 MB upload cap)
export const VOICE_RING_WORKLET_URL = "/audio/voice-ring-worklet.js";
export const VOICE_RING_PROCESSOR_NAME = "voice-ring-processor";

/** Fixed-size circular Float32 PCM buffer that overwrites oldest audio silently in RAM. */
export class PcmRingBuffer {
  readonly capacity: number;
  private readonly buffer: Float32Array;
  private writePos = 0;
  private filled = 0;
  private written = 0;

  constructor(capacitySamples: number) {
    this.capacity = Math.max(1, Math.floor(capacitySamples));
    this.buffer = new Float32Array(this.capacity);
  }

  get length(): number {
    return this.filled;
  }

  get totalWritten(): number {
    return this.written;
  }

  write(samples: Float32Array): void {
    const n = samples.length;
    if (n === 0) return;
    this.written += n;

    if (n >= this.capacity) {
      this.buffer.set(samples.subarray(n - this.capacity), 0);
      this.writePos = 0;
      this.filled = this.capacity;
      return;
    }

    const first = Math.min(n, this.capacity - this.writePos);
    this.buffer.set(samples.subarray(0, first), this.writePos);
    const second = n - first;
    if (second > 0) {
      this.buffer.set(samples.subarray(first), 0);
    }
    this.writePos = (this.writePos + n) % this.capacity;
    this.filled = Math.min(this.capacity, this.filled + n);
  }

  /** Read up to `maxSamples` most recent samples in chronological order. */
  readLast(maxSamples?: number): Float32Array {
    const count =
      maxSamples === undefined
        ? this.filled
        : Math.max(0, Math.min(this.filled, Math.floor(maxSamples)));
    if (count === 0) return new Float32Array(0);

    const out = new Float32Array(count);
    const start = (this.writePos - count + this.capacity) % this.capacity;
    const first = Math.min(count, this.capacity - start);
    out.set(this.buffer.subarray(start, start + first), 0);
    const second = count - first;
    if (second > 0) {
      out.set(this.buffer.subarray(0, second), first);
    }
    return out;
  }

  clear(): void {
    this.writePos = 0;
    this.filled = 0;
  }
}

/** Compute root-mean-square amplitude (0..1) of a Float32 PCM buffer. */
export function computePcmRms(samples: Float32Array, start = 0, end = samples.length): number {
  const s = Math.max(0, start);
  const e = Math.min(samples.length, end);
  const len = e - s;
  if (len <= 0) return 0;
  let sum = 0;
  for (let i = s; i < e; i++) {
    const v = samples[i];
    sum += v * v;
  }
  return Math.sqrt(sum / len);
}

/**
 * Resample mono Float32 PCM from `fromRate` to `toRate`.
 * Uses boxcar averaging when downsampling to attenuate aliasing cleanly.
 */
export function resamplePcm(
  input: Float32Array,
  fromRate: number,
  toRate: number = VOICE_CAPTURE_SAMPLE_RATE,
): Float32Array {
  if (input.length === 0 || fromRate <= 0 || toRate <= 0) return new Float32Array(0);
  if (fromRate === toRate) return input.slice();

  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLength);

  if (fromRate > toRate) {
    for (let i = 0; i < outLength; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let acc = 0;
      for (let j = start; j < end; j++) acc += input[j];
      out[i] = acc / (end - start);
    }
    return out;
  }

  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const lo = Math.min(input.length - 1, Math.floor(pos));
    const hi = Math.min(input.length - 1, lo + 1);
    const frac = pos - lo;
    out[i] = input[lo] * (1 - frac) + input[hi] * frac;
  }
  return out;
}

export type TrimSilenceOptions = {
  /** Window RMS threshold below which audio is treated as dead air. */
  silenceRms?: number;
  /** Analysis window duration in milliseconds. */
  windowMs?: number;
  /** Leading natural pad preserved before the first voiced window (ms). */
  leadPadMs?: number;
  /** Trailing natural pad preserved after the last voiced window (ms). */
  trailPadMs?: number;
  /** When true, return the untrimmed audio instead of empty if every window is quiet (e.g. manual Send). */
  keepIfSilent?: boolean;
};

/**
 * Strip leading and trailing dead air from mono PCM while preserving short lead/trail
 * pads so opening plosives and trailing consonants are never clipped.
 */
export function trimSilencePcm(
  samples: Float32Array,
  sampleRate: number = VOICE_CAPTURE_SAMPLE_RATE,
  opts: TrimSilenceOptions = {},
): Float32Array {
  if (samples.length === 0 || sampleRate <= 0) return new Float32Array(0);

  const silenceRms = opts.silenceRms ?? 0.008;
  const windowSamples = Math.max(1, Math.round((sampleRate * (opts.windowMs ?? 20)) / 1000));
  const leadPadSamples = Math.max(0, Math.round((sampleRate * (opts.leadPadMs ?? 180)) / 1000));
  const trailPadSamples = Math.max(0, Math.round((sampleRate * (opts.trailPadMs ?? 220)) / 1000));

  let firstActive = -1;
  let lastActive = -1;

  for (let offset = 0; offset < samples.length; offset += windowSamples) {
    const end = Math.min(samples.length, offset + windowSamples);
    if (computePcmRms(samples, offset, end) >= silenceRms) {
      if (firstActive === -1) firstActive = offset;
      lastActive = end;
    }
  }

  if (firstActive === -1 || lastActive === -1) {
    return opts.keepIfSilent ? samples.slice() : new Float32Array(0);
  }

  const trimStart = Math.max(0, firstActive - leadPadSamples);
  const trimEnd = Math.min(samples.length, lastActive + trailPadSamples);
  return samples.slice(trimStart, trimEnd);
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

/** Encode mono Float32 PCM samples into a 16-bit signed little-endian RIFF/WAVE byte array. */
export function encodeWavBytes(
  samples: Float32Array,
  sampleRate: number = VOICE_CAPTURE_SAMPLE_RATE,
): Uint8Array<ArrayBuffer> {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, "WAVE");

  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample

  writeAscii(view, 36, "data");
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    const int16 = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    view.setInt16(offset, int16, true);
    offset += 2;
  }

  return new Uint8Array(buffer);
}

/** Encode mono Float32 PCM samples as an `audio/wav` Blob suitable for `/api/transcribe`. */
export function encodeWavPcm16(
  samples: Float32Array,
  sampleRate: number = VOICE_CAPTURE_SAMPLE_RATE,
): Blob {
  return new Blob([encodeWavBytes(samples, sampleRate)], { type: "audio/wav" });
}

export type VoiceCaptureControllerOptions = {
  sampleRate?: number;
  preRollMs?: number;
  maxSegmentMs?: number;
  onMaxSegmentReached?: () => void;
};

export type TakeSegmentOptions = {
  trimSilence?: boolean;
  keepIfSilent?: boolean;
  /** Fall back to the unconsumed pre-roll ring buffer if no active utterance chunks were accumulated. */
  includeRingFallback?: boolean;
  /** Minimum trimmed duration in ms required to emit a WAV blob (unless `keepIfSilent`). */
  minDurationMs?: number;
  /** Keep accumulating subsequent incoming audio into a new active segment immediately. */
  keepCapturing?: boolean;
};

/**
 * Stateful PCM capture engine backed by a continuous pre-roll ring buffer.
 * Keeps running across listening, thinking, speaking, and background uploads so
 * opening syllables and mid-ramble transitions suffer zero cold-start loss.
 * A monotonic `consumedAt` watermark guarantees already-extracted audio is never
 * re-included in a subsequent segment's pre-roll.
 */
export class VoicePcmCapture {
  readonly sampleRate: number;
  readonly preRollMs: number;
  readonly maxSegmentSamples: number;
  private readonly ring: PcmRingBuffer;
  private readonly onMaxSegmentReached?: () => void;

  private activeChunks: Float32Array[] = [];
  private activeSamples = 0;
  private capturing = false;
  private paused = false;
  private latestRms = 0;
  private maxSegmentNotified = false;
  private consumedAt = 0;

  constructor(opts: VoiceCaptureControllerOptions = {}) {
    this.sampleRate = opts.sampleRate ?? VOICE_CAPTURE_SAMPLE_RATE;
    this.preRollMs = opts.preRollMs ?? DEFAULT_PRE_ROLL_MS;
    this.maxSegmentSamples = Math.max(
      this.sampleRate,
      Math.round((this.sampleRate * (opts.maxSegmentMs ?? DEFAULT_MAX_SEGMENT_MS)) / 1000),
    );
    this.onMaxSegmentReached = opts.onMaxSegmentReached;
    this.ring = new PcmRingBuffer(Math.round((this.sampleRate * this.preRollMs) / 1000));
  }

  get isCapturing(): boolean {
    return this.capturing;
  }

  get bufferedSamples(): number {
    return this.activeSamples;
  }

  get ringBufferedSamples(): number {
    return this.ring.length;
  }

  get unconsumedRingSamples(): number {
    return Math.min(this.ring.length, Math.max(0, this.ring.totalWritten - this.consumedAt));
  }

  getLatestRms(): number {
    return this.latestRms;
  }

  private readUnconsumedRing(maxSamples?: number): Float32Array {
    const unconsumed = Math.max(0, this.ring.totalWritten - this.consumedAt);
    const count =
      maxSamples === undefined
        ? unconsumed
        : Math.min(unconsumed, Math.max(0, Math.floor(maxSamples)));
    if (count <= 0) return new Float32Array(0);
    return this.ring.readLast(count);
  }

  /** Pause or resume ingesting audio frames (clears pre-roll on pause so muted audio never leaks). */
  setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) {
      this.ring.clear();
      this.consumedAt = this.ring.totalWritten;
      this.latestRms = 0;
    }
  }

  /** Ingest a raw mono Float32 chunk from the AudioWorklet at `inputSampleRate`. */
  pushSamples(rawSamples: Float32Array, inputSampleRate: number): void {
    if (this.paused || rawSamples.length === 0) return;

    const pcm = resamplePcm(rawSamples, inputSampleRate, this.sampleRate);
    if (pcm.length === 0) return;

    this.latestRms = computePcmRms(pcm);
    this.ring.write(pcm);

    if (this.capturing) {
      this.activeChunks.push(pcm);
      this.activeSamples += pcm.length;
      if (this.activeSamples >= this.maxSegmentSamples && !this.maxSegmentNotified) {
        this.maxSegmentNotified = true;
        this.onMaxSegmentReached?.();
      }
    }
  }

  /**
   * Explicitly start accumulating an utterance, prepending up to `preRollMs` of
   * unconsumed audio from the continuous ring buffer (clamped to the consumed watermark
   * so already-extracted chunks are never duplicated).
   */
  beginUtterance(opts: { preRollMs?: number } = {}): void {
    if (this.capturing) return;
    this.capturing = true;
    this.maxSegmentNotified = false;
    const requestedMs = opts.preRollMs ?? this.preRollMs;
    const requestedSamples = requestedMs <= 0 ? 0 : Math.round((this.sampleRate * requestedMs) / 1000);
    const pre = requestedSamples > 0 ? this.readUnconsumedRing(requestedSamples) : new Float32Array(0);
    this.activeChunks = pre.length > 0 ? [pre] : [];
    this.activeSamples = pre.length;
  }

  /** Snapshot and reset accumulated utterance PCM, returning a silence-trimmed WAV Blob. */
  takeSegment(opts: TakeSegmentOptions = {}): Blob | null {
    const pcm = this.takeRawPcm(opts);
    if (!pcm) return null;
    return encodeWavPcm16(pcm, this.sampleRate);
  }

  /** Snapshot and reset accumulated utterance PCM as Float32 samples (after optional silence trim). */
  takeRawPcm(opts: TakeSegmentOptions = {}): Float32Array | null {
    let combined: Float32Array;
    if (this.activeSamples > 0) {
      combined = new Float32Array(this.activeSamples);
      let offset = 0;
      for (const chunk of this.activeChunks) {
        combined.set(chunk, offset);
        offset += chunk.length;
      }
    } else if (opts.includeRingFallback && this.ring.length > 0) {
      combined = this.readUnconsumedRing();
    } else {
      combined = new Float32Array(0);
    }

    this.activeChunks = [];
    this.activeSamples = 0;
    this.maxSegmentNotified = false;
    this.capturing = Boolean(opts.keepCapturing);
    this.consumedAt = this.ring.totalWritten;

    if (combined.length === 0) return null;

    const trimmed =
      opts.trimSilence === false
        ? combined
        : trimSilencePcm(combined, this.sampleRate, { keepIfSilent: opts.keepIfSilent });

    const minSamples = opts.keepIfSilent
      ? 1
      : Math.round((this.sampleRate * (opts.minDurationMs ?? 120)) / 1000);
    if (trimmed.length < minSamples) return null;
    return trimmed;
  }

  /** Discard any accumulated utterance chunks without stopping the ring buffer. */
  discardUtterance(opts: { clearRing?: boolean } = {}): void {
    this.activeChunks = [];
    this.activeSamples = 0;
    this.maxSegmentNotified = false;
    this.capturing = false;
    if (opts.clearRing) {
      this.ring.clear();
      this.consumedAt = this.ring.totalWritten;
    }
  }
}

export type GateOpenOptions =
  | number
  | {
      preRollMs?: number;
      /** Resume from the exact sample index where the previous drain stopped (for continuous max-segment rollovers). */
      resumeFromWatermark?: boolean;
    };

export type GateDrainOptions = {
  timeoutMs?: number;
  /** Trailing dead silence (ms) beyond last voiced speech + pad that can be skipped instead of drained at 1x speed. */
  trimTrailingMs?: number;
};

export type GateDrainResult = {
  samplesEmitted: number;
  durationMs: number;
  cancelled?: boolean;
};

export type AttachedWorkletCapture = {
  capture: VoicePcmCapture;
  /** Separate gated delay-line MediaStreamTrack for WebRTC streaming (null when MediaStreamAudioDestinationNode is unavailable). */
  delayTrack: MediaStreamTrack | null;
  /** Native delay-line ring buffer capacity in milliseconds. */
  ringCapacityMs: number;
  /** Open the worklet delay-line gate starting at `now - preRollMs` (or resuming from watermark). */
  openGate: (opts: GateOpenOptions) => void;
  /** Drain buffered voiced audio up to now (minus optional trailing dead silence), resolving once emitted. */
  drainGate: (opts?: GateDrainOptions) => Promise<GateDrainResult>;
  /** Immediately close the delay-line gate and output silence. */
  closeGate: (opts?: { advanceWatermark?: boolean; clearRing?: boolean }) => void;
  /** Sync paused state with both VoicePcmCapture and the worklet delay line. */
  setPaused: (paused: boolean) => void;
  dispose: () => void;
};

const loadedWorkletContexts = new WeakSet<AudioContext>();
const DEFAULT_GATE_DRAIN_TIMEOUT_MS = 2_500;

/**
 * Attach a continuous AudioWorklet pre-roll capture pipeline + gated delay-line playback
 * node to an unlocked AudioContext. Returns `null` cleanly if AudioWorklet is unsupported
 * or fails to load so the caller can fall back transparently to MediaRecorder.
 */
export async function attachWorkletCapture(opts: {
  audioCtx: AudioContext;
  sourceNode: MediaStreamAudioSourceNode;
  workletUrl?: string;
  captureOptions?: VoiceCaptureControllerOptions;
}): Promise<AttachedWorkletCapture | null> {
  const { audioCtx, sourceNode } = opts;
  if (
    typeof AudioWorkletNode === "undefined" ||
    !audioCtx.audioWorklet ||
    typeof audioCtx.audioWorklet.addModule !== "function"
  ) {
    return null;
  }

  try {
    if (!loadedWorkletContexts.has(audioCtx)) {
      await audioCtx.audioWorklet.addModule(opts.workletUrl ?? VOICE_RING_WORKLET_URL);
      loadedWorkletContexts.add(audioCtx);
    }
    if (audioCtx.state === "closed") return null;

    const capture = new VoicePcmCapture(opts.captureOptions);
    const workletNode = new AudioWorkletNode(audioCtx, VOICE_RING_PROCESSOR_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: "explicit",
    });
    // Route worklet output through a muted GainNode to destination so browsers never suspend process().
    const silentGain = audioCtx.createGain();
    silentGain.gain.value = 0;

    // Optional separate MediaStreamAudioDestinationNode carrying ONLY the gated delay-line audio for WebRTC.
    let streamDest: MediaStreamAudioDestinationNode | null = null;
    let delayTrack: MediaStreamTrack | null = null;
    if (typeof audioCtx.createMediaStreamDestination === "function") {
      try {
        streamDest = audioCtx.createMediaStreamDestination();
        delayTrack = streamDest.stream.getAudioTracks()[0] ?? null;
      } catch {
        streamDest = null;
        delayTrack = null;
      }
    }

    let nextDrainId = 1;
    let disposed = false;
    const pendingDrains = new Map<
      number,
      { resolve: (res: GateDrainResult) => void; timer: ReturnType<typeof setTimeout> }
    >();

    const postToWorklet = (msg: Record<string, unknown>): boolean => {
      if (disposed || typeof workletNode.port.postMessage !== "function") return false;
      try {
        workletNode.port.postMessage(msg);
        return true;
      } catch {
        return false;
      }
    };

    const cancelAllPendingDrains = () => {
      for (const [id, entry] of pendingDrains.entries()) {
        clearTimeout(entry.timer);
        pendingDrains.delete(id);
        entry.resolve({ samplesEmitted: 0, durationMs: 0, cancelled: true });
      }
    };

    workletNode.port.onmessage = (event: MessageEvent) => {
      const data = event.data;
      if (data instanceof Float32Array) {
        capture.pushSamples(data, audioCtx.sampleRate);
        return;
      }
      if (data && typeof data === "object" && (data as { type?: unknown }).type === "gate-drained") {
        const payload = data as {
          drainId?: number;
          samplesEmitted?: number;
          durationMs?: number;
          cancelled?: boolean;
        };
        const entry = typeof payload.drainId === "number" ? pendingDrains.get(payload.drainId) : undefined;
        if (entry && typeof payload.drainId === "number") {
          clearTimeout(entry.timer);
          pendingDrains.delete(payload.drainId);
          entry.resolve({
            samplesEmitted: Math.max(0, Number(payload.samplesEmitted) || 0),
            durationMs: Math.max(0, Number(payload.durationMs) || 0),
            ...(payload.cancelled ? { cancelled: true } : {}),
          });
        }
      }
    };

    sourceNode.connect(workletNode);
    workletNode.connect(silentGain);
    silentGain.connect(audioCtx.destination);
    if (streamDest) {
      workletNode.connect(streamDest);
    }

    return {
      capture,
      delayTrack,
      ringCapacityMs: WORKLET_DELAY_RING_MS,
      openGate: (openOpts: GateOpenOptions) => {
        if (typeof openOpts === "number") {
          postToWorklet({ type: "gate-open", preRollMs: openOpts });
        } else {
          postToWorklet({
            type: "gate-open",
            ...(openOpts.resumeFromWatermark
              ? { resumeFromWatermark: true }
              : { preRollMs: openOpts.preRollMs ?? 0 }),
          });
        }
      },
      drainGate: (drainOpts?: GateDrainOptions): Promise<GateDrainResult> => {
        if (disposed || typeof workletNode.port.postMessage !== "function") {
          return Promise.resolve({ samplesEmitted: 0, durationMs: 0 });
        }
        const drainId = nextDrainId++;
        const timeoutMs = Math.max(50, drainOpts?.timeoutMs ?? DEFAULT_GATE_DRAIN_TIMEOUT_MS);
        const trimTrailingMs =
          typeof drainOpts?.trimTrailingMs === "number" && drainOpts.trimTrailingMs > 0
            ? drainOpts.trimTrailingMs
            : 0;
        return new Promise<GateDrainResult>((resolve) => {
          const timer = setTimeout(() => {
            pendingDrains.delete(drainId);
            resolve({ samplesEmitted: 0, durationMs: 0, cancelled: true });
          }, timeoutMs);
          pendingDrains.set(drainId, { resolve, timer });
          if (
            !postToWorklet({
              type: "gate-drain",
              drainId,
              ...(trimTrailingMs > 0 ? { trimTrailingMs } : {}),
            })
          ) {
            clearTimeout(timer);
            pendingDrains.delete(drainId);
            resolve({ samplesEmitted: 0, durationMs: 0 });
          }
        });
      },
      closeGate: (closeOpts?: { advanceWatermark?: boolean; clearRing?: boolean }) => {
        postToWorklet({
          type: "gate-close",
          advanceWatermark: Boolean(closeOpts?.advanceWatermark),
          clearRing: Boolean(closeOpts?.clearRing),
        });
      },
      setPaused: (paused: boolean) => {
        capture.setPaused(paused);
        postToWorklet({ type: "set-paused", paused });
      },
      dispose: () => {
        disposed = true;
        cancelAllPendingDrains();
        workletNode.port.onmessage = null;
        try { sourceNode.disconnect(workletNode); } catch { /* noop */ }
        try { workletNode.disconnect(); } catch { /* noop */ }
        try { silentGain.disconnect(); } catch { /* noop */ }
        try { delayTrack?.stop(); } catch { /* noop */ }
        capture.discardUtterance({ clearRing: true });
      },
    };
  } catch {
    return null;
  }
}
