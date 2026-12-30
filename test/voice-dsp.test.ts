import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";

const dspMod = await import("../lib/voice-dsp" + ".ts");

// --- Minimal Web Audio graph mock for deterministic DSP graph & lifecycle testing ---

class MockParam {
  value: number;
  constructor(initial = 0) {
    this.value = initial;
  }
  setValueAtTime(v: number) {
    this.value = v;
  }
  setTargetAtTime(v: number) {
    this.value = v;
  }
}

class MockAudioNode {
  readonly kind: string;
  readonly connections: Array<{ target: unknown; output?: number }> = [];
  disconnected = false;
  constructor(kind: string) {
    this.kind = kind;
  }
  connect(target: unknown, output?: number) {
    this.connections.push({ target, output });
    return target;
  }
  disconnect() {
    this.disconnected = true;
    this.connections.length = 0;
  }
}

class MockGainNode extends MockAudioNode {
  gain = new MockParam(1);
  constructor() {
    super("gain");
  }
}

class MockBiquadFilterNode extends MockAudioNode {
  type = "lowpass";
  frequency = new MockParam(350);
  Q = new MockParam(1);
  gain = new MockParam(0);
  constructor() {
    super("biquad");
  }
}

class MockDelayNode extends MockAudioNode {
  readonly maxDelayTime: number;
  delayTime = new MockParam(0);
  constructor(maxDelayTime = 1) {
    super("delay");
    this.maxDelayTime = maxDelayTime;
  }
}

class MockWaveShaperNode extends MockAudioNode {
  curve: Float32Array | null = null;
  oversample = "none";
  constructor() {
    super("waveshaper");
  }
}

class MockOscillatorNode extends MockAudioNode {
  type = "sine";
  frequency = new MockParam(440);
  started = false;
  stopped = false;
  constructor() {
    super("oscillator");
  }
  start() {
    this.started = true;
  }
  stop() {
    this.stopped = true;
  }
}

class MockConvolverNode extends MockAudioNode {
  buffer: MockAudioBuffer | null = null;
  constructor() {
    super("convolver");
  }
}

class MockCompressorNode extends MockAudioNode {
  threshold = new MockParam(-24);
  knee = new MockParam(30);
  ratio = new MockParam(12);
  attack = new MockParam(0.003);
  release = new MockParam(0.25);
  constructor() {
    super("compressor");
  }
}

class MockChannelSplitterNode extends MockAudioNode {
  constructor() {
    super("splitter");
  }
}

class MockAudioBuffer {
  readonly numberOfChannels: number;
  readonly length: number;
  readonly sampleRate: number;
  private channels: Float32Array[];
  constructor(channels: number, length: number, sampleRate: number) {
    this.numberOfChannels = channels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.channels = Array.from({ length: channels }, () => new Float32Array(length));
  }
  getChannelData(ch: number): Float32Array {
    return this.channels[ch];
  }
}

class MockBufferSourceNode extends MockAudioNode {
  buffer: MockAudioBuffer | null = null;
  loop = false;
  playbackRate = new MockParam(1);
  started = false;
  stopped = false;
  onended: (() => void) | null = null;
  private autoFinish: boolean;
  constructor(autoFinish = true) {
    super("bufferSource");
    this.autoFinish = autoFinish;
  }
  start() {
    this.started = true;
    if (this.autoFinish && !this.loop) {
      queueMicrotask(() => this.onended?.());
    }
  }
  stop() {
    this.stopped = true;
    const fn = this.onended;
    this.onended = null;
    fn?.();
  }
}

class MockMediaElementSourceNode extends MockAudioNode {
  readonly mediaElement: unknown;
  constructor(mediaElement: unknown) {
    super("mediaElementSource");
    this.mediaElement = mediaElement;
  }
}

class MockAudioContext {
  state: "running" | "suspended" | "closed" = "running";
  sampleRate: number;
  currentTime = 0;
  destination = new MockAudioNode("destination");
  audioWorklet?: { addModule: (url: string) => Promise<void> };
  createdNodes: MockAudioNode[] = [];
  mediaSources: MockMediaElementSourceNode[] = [];
  bufferSources: MockBufferSourceNode[] = [];
  autoFinishBuffers = true;

  constructor(opts?: { sampleRate?: number; withWorklet?: boolean }) {
    this.sampleRate = opts?.sampleRate ?? 48_000;
    if (opts?.withWorklet) {
      this.audioWorklet = {
        addModule: async () => {},
      };
    }
  }

  private track<T extends MockAudioNode>(n: T): T {
    this.createdNodes.push(n);
    return n;
  }

  createGain() { return this.track(new MockGainNode()); }
  createBiquadFilter() { return this.track(new MockBiquadFilterNode()); }
  createDelay(max?: number) { return this.track(new MockDelayNode(max)); }
  createWaveShaper() { return this.track(new MockWaveShaperNode()); }
  createOscillator() { return this.track(new MockOscillatorNode()); }
  createConvolver() { return this.track(new MockConvolverNode()); }
  createDynamicsCompressor() { return this.track(new MockCompressorNode()); }
  createChannelSplitter() { return this.track(new MockChannelSplitterNode()); }
  createBuffer(ch: number, len: number, sr: number) { return new MockAudioBuffer(ch, len, sr); }
  createBufferSource() {
    const src = this.track(new MockBufferSourceNode(this.autoFinishBuffers));
    this.bufferSources.push(src);
    return src;
  }
  createMediaElementSource(el: unknown) {
    const src = this.track(new MockMediaElementSourceNode(el));
    this.mediaSources.push(src);
    return src;
  }
  async resume() { this.state = "running"; }
}

/** Instantiate the real WSOLA_WORKLET_CODE processor in an isolated Node VM sandbox. */
function instantiateWsolaProcessor(sampleRate = 48_000) {
  type ProcessorInstance = {
    port: { onmessage: ((ev: { data: unknown }) => void) | null };
    process: (
      inputs: Float32Array[][],
      outputs: Float32Array[][],
      parameters: Record<string, Float32Array>,
    ) => boolean;
  };
  type ProcessorCtor = new () => ProcessorInstance;
  let RegisteredCtor = null as ProcessorCtor | null;

  class BaseAudioWorkletProcessor {
    port: { onmessage: ((ev: { data: unknown }) => void) | null } = { onmessage: null };
  }
  const sandbox = {
    AudioWorkletProcessor: BaseAudioWorkletProcessor,
    sampleRate,
    registerProcessor(name: string, ctor: ProcessorCtor) {
      assert.equal(name, "wsola-pitch-shifter");
      RegisteredCtor = ctor;
    },
    Float32Array,
    Math,
    Number,
  };
  vm.runInNewContext(dspMod.WSOLA_WORKLET_CODE, sandbox);
  if (!RegisteredCtor) {
    throw new Error("WSOLA_WORKLET_CODE must register wsola-pitch-shifter");
  }
  return new RegisteredCtor();
}

/** Estimate fundamental frequency of a mono buffer via DFT peak around an expected frequency window. */
function estimateDominantFrequencyHz(samples: Float32Array, sampleRate: number, minHz: number, maxHz: number): number {
  const N = samples.length;
  let bestHz = minHz;
  let bestMag = -1;
  for (let hz = minHz; hz <= maxHz; hz += 0.5) {
    let re = 0;
    let im = 0;
    const w = (2 * Math.PI * hz) / sampleRate;
    for (let n = 0; n < N; n++) {
      // Hann window reduces spectral leakage
      const win = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / (N - 1));
      const x = samples[n] * win;
      re += x * Math.cos(w * n);
      im -= x * Math.sin(w * n);
    }
    const mag = re * re + im * im;
    if (mag > bestMag) {
      bestMag = mag;
      bestHz = hz;
    }
  }
  return bestHz;
}

test("hasActiveDsp handles bypass, empty configs, and active stages", () => {
  assert.equal(dspMod.hasActiveDsp(undefined), false);
  assert.equal(dspMod.hasActiveDsp({}), false);
  assert.equal(dspMod.hasActiveDsp({ bypass: true, pitchSemitones: -2 }), false);
  assert.equal(dspMod.hasActiveDsp({ pitchSemitones: 0, compressor: { mode: "off" } }), false);

  assert.equal(dspMod.hasActiveDsp({ pitchSemitones: -1 }), true);
  assert.equal(dspMod.hasActiveDsp({ preservePitch: false }), true);
  assert.equal(dspMod.hasActiveDsp({ eq: { highpassHz: 320 } }), true);
  assert.equal(dspMod.hasActiveDsp({ combFilter: { mix: 0.35 } }), true);
  assert.equal(dspMod.hasActiveDsp({ compressor: { mode: "gentle" } }), true);
});

test("WSOLA worklet math: bit-exact 0 st bypass, accurate -1 st pitch shift, and zero NaNs across extreme shifts", () => {
  const sr = 48_000;
  const blockSize = 128;

  // 1. 0 st -> bit-exact zero-latency bypass
  {
    const proc = instantiateWsolaProcessor(sr);
    const param = new Float32Array([0]);
    for (let block = 0; block < 20; block++) {
      const inp = new Float32Array(blockSize);
      const out = new Float32Array(blockSize);
      for (let i = 0; i < blockSize; i++) {
        inp[i] = Math.sin((2 * Math.PI * 440 * (block * blockSize + i)) / sr) * 0.7;
      }
      proc.process([[inp]], [[out]], { semitones: param });
      for (let i = 0; i < blockSize; i++) {
        assert.equal(Number.isFinite(out[i]), true);
        assert.equal(out[i], inp[i], `sample ${block * blockSize + i} must be bit-exact bypass at 0 st`);
      }
    }
  }

  // 2. -1 st pitch shift on 440 Hz sine wave -> 440 * 2^(-1/12) ≈ 415.30 Hz
  {
    const proc = instantiateWsolaProcessor(sr);
    const totalSamples = blockSize * 190; // 24320 samples (~0.51s)
    const fullOut = new Float32Array(totalSamples);
    const param = new Float32Array([-1]);

    for (let offset = 0; offset < totalSamples; offset += blockSize) {
      const inp = new Float32Array(blockSize);
      const out = new Float32Array(blockSize);
      for (let i = 0; i < blockSize; i++) {
        inp[i] = Math.sin((2 * Math.PI * 440 * (offset + i)) / sr) * 0.8;
      }
      proc.process([[inp]], [[out]], { semitones: param });
      fullOut.set(out, offset);
    }

    // Measure steady-state region (skip initial lookahead warm-up)
    const steady = fullOut.subarray(8192, 16384);
    let sq = 0;
    for (let i = 0; i < steady.length; i++) {
      assert.equal(Number.isFinite(steady[i]), true, "WSOLA output must never contain NaN/Infinity");
      sq += steady[i] * steady[i];
    }
    const rms = Math.sqrt(sq / steady.length);
    assert.ok(rms > 0.35 && rms < 0.85, `expected healthy steady-state RMS, got ${rms}`);

    const expectedHz = 440 * Math.pow(2, -1 / 12); // ~415.30 Hz
    const measuredHz = estimateDominantFrequencyHz(steady, sr, 390, 460);
    assert.ok(
      Math.abs(measuredHz - expectedHz) <= 5,
      `expected ~${expectedHz.toFixed(2)} Hz at -1 st, measured ${measuredHz.toFixed(2)} Hz`,
    );
  }

  // 3. Extreme & out-of-range shifts (+3, -6, +20 clamped to +12) produce finite bounded output
  for (const st of [3, -6, 20, -25]) {
    const proc = instantiateWsolaProcessor(sr);
    const param = new Float32Array([st]);
    let maxAbs = 0;
    for (let block = 0; block < 60; block++) {
      const inp = new Float32Array(blockSize);
      const out = new Float32Array(blockSize);
      for (let i = 0; i < blockSize; i++) {
        inp[i] = Math.sin((2 * Math.PI * 300 * (block * blockSize + i)) / sr) * 0.6;
      }
      proc.process([[inp]], [[out]], { semitones: param });
      for (let i = 0; i < blockSize; i++) {
        assert.equal(Number.isFinite(out[i]), true, `non-finite sample at ${st} st`);
        maxAbs = Math.max(maxAbs, Math.abs(out[i]));
      }
    }
    assert.ok(maxAbs > 0.1 && maxAbs < 2.0, `bounded amplitude at ${st} st (got ${maxAbs})`);
  }
});

test("createVoiceDspChain constructs exact stage order, clamps parameters under Nyquist, supports fallback pitch shifter, and disposes cleanly", async () => {
  // 1. Flint — Basalt graph with Hann Delay fallback (when AudioWorklet unavailable)
  const ctx = new MockAudioContext({ sampleRate: 24_000, withWorklet: false });
  const chain = await dspMod.createVoiceDspChain(
    ctx as unknown as AudioContext,
    {
      preservePitch: true,
      pitchSemitones: -1,
      eq: {
        highpassHz: 320,
        lowShelf: { frequencyHz: 150, gainDb: -0.5 },
        presencePeak: { frequencyHz: 2800, q: 1.1, gainDb: -4 },
        lowpassHz: 12000, // exceeds 24000 * 0.47 = 11280 -> clamped cleanly under Nyquist!
      },
      combFilter: { mix: 0.35, delayMs: 8, feedback: 0, wetLowpassHz: 6500 },
      saturation: { drive: 0.15, curve: "soft-tanh" },
      ringMod: { mix: 0.08, frequencyHz: 65 },
      roomAmbience: { mix: 0.12, decayMs: 180, dampingHz: 3200 },
      compressor: {
        mode: "gentle",
        thresholdDb: -20,
        kneeDb: 16,
        ratio: 2.2,
        attackMs: 10,
        releaseMs: 180,
        makeupDb: 1.8,
      },
    },
    ctx.destination as unknown as AudioNode,
  );

  assert.equal(chain.pitchMode, "fallback");
  assert.deepEqual(chain.stages, [
    "pitch:fallback",
    "eq:highpass",
    "eq:lowShelf",
    "eq:presencePeak",
    "eq:lowpass",
    "comb",
    "saturation",
    "ringMod",
    "roomAmbience",
    "compressor",
  ]);

  // Verify Nyquist clamping on lowpassHz at 24 kHz sample rate
  const biquads = ctx.createdNodes.filter((n): n is MockBiquadFilterNode => n.kind === "biquad");
  const lpf = biquads.find((b) => b.type === "lowpass" && b.frequency.value > 10_000);
  assert.ok(lpf);
  assert.ok(lpf.frequency.value <= 24_000 * 0.47 + 0.01);

  // Verify oscillators & fallback LFO were started and stop+disconnect cleanly on dispose()
  const oscs = ctx.createdNodes.filter((n): n is MockOscillatorNode => n.kind === "oscillator");
  const lfos = ctx.bufferSources.filter((s) => s.loop);
  assert.equal(oscs.length, 1);
  assert.equal(oscs[0].started, true);
  assert.equal(lfos.length, 1);
  assert.equal(lfos[0].started, true);

  chain.dispose();
  assert.equal(chain.isDisposed(), true);
  assert.equal(oscs[0].stopped, true);
  assert.equal(lfos[0].stopped, true);
  for (const node of ctx.createdNodes) {
    assert.equal(node.disconnected, true, `node ${node.kind} must be disconnected on dispose()`);
  }

  // 2. Zero-latency bypass when pitchSemitones === 0 skips PitchShifter stage completely
  const ctxZero = new MockAudioContext({ sampleRate: 48_000, withWorklet: false });
  const chainZero = await dspMod.createVoiceDspChain(
    ctxZero as unknown as AudioContext,
    { pitchSemitones: 0, eq: { highpassHz: 100 } },
    ctxZero.destination as unknown as AudioNode,
  );
  assert.equal(chainZero.pitchMode, "bypass");
  assert.deepEqual(chainZero.stages, ["eq:highpass"]);
  chainZero.dispose();
});

test("VoiceDspPlayer reuses chain & MediaElementAudioSourceNode across clips and stops cleanly on barge-in", async () => {
  const createdAudios: Array<{
    preservesPitch?: boolean;
    playbackRate: number;
    volume: number;
    src: string;
    paused: boolean;
    onended: (() => void) | null;
    onerror: (() => void) | null;
  }> = [];
  let holdPlayManual = false;
  let playPendingEnd: (() => void) | null = null;
  const revokedUrls: string[] = [];

  class FakeAudio {
    preservesPitch = false;
    mozPreservesPitch = false;
    webkitPreservesPitch = false;
    playbackRate = 1;
    volume = 1;
    preload = "";
    src = "";
    paused = true;
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() {
      createdAudios.push(this);
    }
    pause() {
      this.paused = true;
    }
    play() {
      this.paused = false;
      if (holdPlayManual) {
        playPendingEnd = () => this.onended?.();
        return Promise.resolve();
      }
      queueMicrotask(() => this.onended?.());
      return Promise.resolve();
    }
  }

  const prevAudio = (globalThis as Record<string, unknown>).Audio;
  const prevCreateObj = URL.createObjectURL;
  const prevRevokeObj = URL.revokeObjectURL;
  let urlSeq = 0;
  (globalThis as Record<string, unknown>).Audio = FakeAudio;
  URL.createObjectURL = () => `blob:dsp-test-${++urlSeq}`;
  URL.revokeObjectURL = (u: string) => { revokedUrls.push(u); };

  try {
    const ctx = new MockAudioContext({ sampleRate: 48_000, withWorklet: false });
    const player = new dspMod.VoiceDspPlayer();
    const dspConfig = {
      preservePitch: true,
      pitchSemitones: -1,
      eq: { highpassHz: 320 },
      combFilter: { mix: 0.35, delayMs: 8, feedback: 0, wetLowpassHz: 6500 },
    };
    const fakeDecoded = {
      buffer: ctx.createBuffer(1, 1024, 48_000) as unknown as AudioBuffer,
      blob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/wav" }),
    };

    // Clip 1 (user Speed = 1.25x drives playbackRate directly with preservePitch = true)
    const ok1 = await player.playClip({
      ctx: ctx as unknown as AudioContext,
      destination: ctx.destination as unknown as AudioNode,
      decoded: fakeDecoded,
      dsp: dspConfig,
      userSpeechRate: 1.25,
    });
    assert.equal(ok1, true);
    const firstChain = player.getActiveChain();
    assert.ok(firstChain);
    assert.equal(createdAudios.length, 1);
    assert.equal(createdAudios[0].preservesPitch, true);
    assert.equal(createdAudios[0].playbackRate, 1.25);
    assert.equal(ctx.mediaSources.length, 1);

    // Clip 2 reuses the exact same chain and MediaElementAudioSourceNode (zero leaks!)
    const ok2 = await player.playClip({
      ctx: ctx as unknown as AudioContext,
      destination: ctx.destination as unknown as AudioNode,
      decoded: fakeDecoded,
      dsp: dspConfig,
      userSpeechRate: 1.25,
    });
    assert.equal(ok2, true);
    assert.strictEqual(player.getActiveChain(), firstChain, "consecutive clips must reuse DSP chain");
    assert.equal(createdAudios.length, 1, "consecutive clips must reuse HTMLAudioElement");
    assert.equal(ctx.mediaSources.length, 1, "consecutive clips must reuse MediaElementAudioSourceNode");
    assert.equal(revokedUrls.length, 2, "every finished clip must revoke its blob URL");

    // Clip 3 interrupted mid-playback by barge-in (stopCurrent) resolves immediately and disposes stateful chain
    holdPlayManual = true;
    const clip3Promise = player.playClip({
      ctx: ctx as unknown as AudioContext,
      destination: ctx.destination as unknown as AudioNode,
      decoded: fakeDecoded,
      dsp: dspConfig,
      userSpeechRate: 1.25,
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(playPendingEnd, "clip 3 should be actively playing");

    player.stopCurrent();
    const ok3 = await clip3Promise;
    assert.equal(ok3, true);
    assert.equal(createdAudios[0].paused, true, "stopCurrent must pause HTMLAudioElement");
    assert.equal(firstChain.isDisposed(), true, "stopCurrent must flush/dispose stateful DSP chain");
    assert.equal(player.getActiveChain(), null);

    // Closed AudioContext gracefully returns false so caller can fall back to unprocessed playback
    ctx.state = "closed";
    const okClosed = await player.playClip({
      ctx: ctx as unknown as AudioContext,
      destination: ctx.destination as unknown as AudioNode,
      decoded: fakeDecoded,
      dsp: dspConfig,
      userSpeechRate: 1.0,
    });
    assert.equal(okClosed, false);

    player.dispose();
  } finally {
    (globalThis as Record<string, unknown>).Audio = prevAudio;
    URL.createObjectURL = prevCreateObj;
    URL.revokeObjectURL = prevRevokeObj;
  }
});

test("M2: WSOLA AudioWorkletProcessor returns false after receiving { type: 'stop' }, and dispose() sends stop before disconnect", async () => {
  // 1. Direct worklet processor test
  const proc = instantiateWsolaProcessor(48_000);
  const inp = new Float32Array(128).fill(0.25);
  const out = new Float32Array(128);
  const param = new Float32Array([-1]);

  assert.equal(proc.process([[inp]], [[out]], { semitones: param }), true);
  assert.ok(proc.port.onmessage, "processor must install port.onmessage handler");
  proc.port.onmessage!({ data: { type: "stop" } });
  assert.equal(proc.process([[inp]], [[out]], { semitones: param }), false, "process() must return false after stop message");

  // 2. createVoiceDspChain posts { type: "stop" } before disconnecting AudioWorkletNode
  const events: string[] = [];
  class FakeWorkletNode extends MockAudioNode {
    parameters = new Map<string, MockParam>([["semitones", new MockParam(0)]]);
    port = {
      postMessage(msg: unknown) {
        events.push(`post:${JSON.stringify(msg)}`);
      },
    };
    constructor() {
      super("worklet");
    }
    override disconnect() {
      events.push("disconnect");
      super.disconnect();
    }
  }

  const prevWorkletNode = (globalThis as Record<string, unknown>).AudioWorkletNode;
  const prevCreateObj = URL.createObjectURL;
  const prevRevokeObj = URL.revokeObjectURL;
  (globalThis as Record<string, unknown>).AudioWorkletNode = FakeWorkletNode;
  URL.createObjectURL = () => "blob:wsola-m2";
  URL.revokeObjectURL = () => {};

  try {
    const ctx = new MockAudioContext({ sampleRate: 48_000, withWorklet: true });
    const chain = await dspMod.createVoiceDspChain(
      ctx as unknown as AudioContext,
      { pitchSemitones: -1 },
      ctx.destination as unknown as AudioNode,
    );
    assert.equal(chain.pitchMode, "wsola");
    chain.dispose();
    assert.deepEqual(events, ['post:{"type":"stop"}', "disconnect"]);
  } finally {
    (globalThis as Record<string, unknown>).AudioWorkletNode = prevWorkletNode;
    URL.createObjectURL = prevCreateObj;
    URL.revokeObjectURL = prevRevokeObj;
  }
});

test("M3: iOS AudioBufferSourceNode fallback compensates pitch by -12*log2(effectiveRate) when preservePitch is true", async () => {
  // Pure math verification
  const expectedBasalt = -1 - 12 * Math.log2(1.25); // ≈ -4.863137
  assert.ok(Math.abs(dspMod.computeBufferFallbackPitchSemitones(-1, 1.25, true) - expectedBasalt) < 1e-6);
  assert.equal(dspMod.computeBufferFallbackPitchSemitones(-1, 1.25, false), -1);
  assert.equal(dspMod.computeBufferFallbackPitchSemitones(-10, 2.0, true), -12, "must clamp at -12 st");
  assert.equal(dspMod.computeBufferFallbackPitchSemitones(0, 1.0, true), 0);

  // End-to-end VoiceDspPlayer iOS NotAllowedError fallback
  class RejectingAudio {
    preservesPitch = false;
    mozPreservesPitch = false;
    webkitPreservesPitch = false;
    playbackRate = 1;
    volume = 1;
    preload = "";
    src = "";
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    pause() {}
    play() {
      return Promise.reject(new DOMException("Autoplay blocked", "NotAllowedError"));
    }
  }

  const prevAudio = (globalThis as Record<string, unknown>).Audio;
  const prevCreateObj = URL.createObjectURL;
  const prevRevokeObj = URL.revokeObjectURL;
  (globalThis as Record<string, unknown>).Audio = RejectingAudio;
  URL.createObjectURL = () => "blob:ios-fallback";
  URL.revokeObjectURL = () => {};

  try {
    const ctx = new MockAudioContext({ sampleRate: 48_000, withWorklet: false });
    const player = new dspMod.VoiceDspPlayer();
    const fakeDecoded = {
      buffer: ctx.createBuffer(1, 1024, 48_000) as unknown as AudioBuffer,
      blob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/wav" }),
    };

    // 1. preservePitch: true with user Speed 1.25x -> AudioBufferSourceNode runs at 1.25x with pitch compensated to -4.863 st
    const ok1 = await player.playClip({
      ctx: ctx as unknown as AudioContext,
      destination: ctx.destination as unknown as AudioNode,
      decoded: fakeDecoded,
      dsp: { preservePitch: true, pitchSemitones: -1 },
      userSpeechRate: 1.25,
    });
    assert.equal(ok1, true);
    const activeChain1 = player.getActiveChain();
    assert.ok(activeChain1);
    assert.ok(
      Math.abs(activeChain1.pitchSemitones - expectedBasalt) < 1e-6,
      `expected compensated pitch ~${expectedBasalt.toFixed(3)}, got ${activeChain1.pitchSemitones}`,
    );
    const playbackSource1 = ctx.bufferSources.find((s) => !s.loop && s.started);
    assert.ok(playbackSource1);
    assert.equal(playbackSource1.playbackRate.value, 1.25);

    // 2. preservePitch: false with user Speed 1.25x -> leaves -1 st unchanged
    const ok2 = await player.playClip({
      ctx: ctx as unknown as AudioContext,
      destination: ctx.destination as unknown as AudioNode,
      decoded: fakeDecoded,
      dsp: { preservePitch: false, pitchSemitones: -1 },
      userSpeechRate: 1.25,
    });
    assert.equal(ok2, true);
    const activeChain2 = player.getActiveChain();
    assert.ok(activeChain2);
    assert.equal(activeChain2.pitchSemitones, -1);

    player.dispose();
  } finally {
    (globalThis as Record<string, unknown>).Audio = prevAudio;
    URL.createObjectURL = prevCreateObj;
    URL.revokeObjectURL = prevRevokeObj;
  }
});

test("Minors 1 & 2: ensureChain disposes late-built chain on dispose() race, and worklet loader avoids premature Blob revoke and tolerates duplicate registration", async () => {
  const prevWorkletNode = (globalThis as Record<string, unknown>).AudioWorkletNode;
  const prevCreateObj = URL.createObjectURL;
  const prevRevokeObj = URL.revokeObjectURL;

  const revoked: string[] = [];
  const createdWorklets: Array<{ stopped: boolean; disconnected: boolean }> = [];
  class FakeWorkletNode extends MockAudioNode {
    parameters = new Map<string, MockParam>([["semitones", new MockParam(0)]]);
    rec = { stopped: false, disconnected: false };
    port = {
      postMessage: (msg: unknown) => {
        if ((msg as { type?: string })?.type === "stop") this.rec.stopped = true;
      },
    };
    constructor() {
      super("worklet");
      createdWorklets.push(this.rec);
    }
    override disconnect() {
      this.rec.disconnected = true;
      super.disconnect();
    }
  }

  (globalThis as Record<string, unknown>).AudioWorkletNode = FakeWorkletNode;
  let urlSeq = 0;
  URL.createObjectURL = () => `blob:worklet-${++urlSeq}`;
  URL.revokeObjectURL = (u: string) => { revoked.push(u); };

  try {
    // Minor 2a: Slow addModule times out on first attempt without revoking Blob URL early; second call succeeds after load settles
    let resolveSlowModule!: () => void;
    const slowCtx = new MockAudioContext({ sampleRate: 48_000, withWorklet: false });
    slowCtx.audioWorklet = {
      addModule: () => new Promise<void>((resolve) => { resolveSlowModule = resolve; }),
    };

    const firstAttempt = await dspMod.ensureWsolaWorkletLoaded(slowCtx as unknown as AudioContext, 20);
    assert.equal(firstAttempt, false, "slow addModule must time out cleanly on first call");
    assert.equal(revoked.length, 0, "Blob URL must NOT be revoked while addModule is still pending");

    resolveSlowModule();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(revoked.length, 1, "Blob URL should be revoked once addModule settles");

    const secondAttempt = await dspMod.ensureWsolaWorkletLoaded(slowCtx as unknown as AudioContext, 20);
    assert.equal(secondAttempt, true, "subsequent call must see resolved worklet load");

    // Minor 2b: Duplicate-name NotSupportedError resolves true
    const dupCtx = new MockAudioContext({ sampleRate: 48_000, withWorklet: false });
    dupCtx.audioWorklet = {
      addModule: async () => { throw new DOMException("Processor already registered", "NotSupportedError"); },
    };
    assert.equal(await dspMod.ensureWsolaWorkletLoaded(dupCtx as unknown as AudioContext, 100), true);

    // Minor 1: dispose() while ensureChain is awaiting addModule disposes the late-built chain cleanly
    let releaseRaceModule!: () => void;
    const raceCtx = new MockAudioContext({ sampleRate: 48_000, withWorklet: false });
    raceCtx.audioWorklet = {
      addModule: () => new Promise<void>((resolve) => { releaseRaceModule = resolve; }),
    };
    const player = new dspMod.VoiceDspPlayer();
    const fakeDecoded = {
      buffer: raceCtx.createBuffer(1, 512, 48_000) as unknown as AudioBuffer,
      blob: new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/wav" }),
    };

    const playPromise = player.playClip({
      ctx: raceCtx as unknown as AudioContext,
      destination: raceCtx.destination as unknown as AudioNode,
      decoded: fakeDecoded,
      dsp: { pitchSemitones: -1 },
      userSpeechRate: 1.0,
    });
    await new Promise((r) => setTimeout(r, 10));
    player.dispose();
    releaseRaceModule();
    await playPromise;

    assert.equal(player.getActiveChain(), null, "disposed player must never retain a late-built chain");
    for (const w of createdWorklets) {
      assert.equal(w.stopped, true, "late-built worklet must receive stop message on race dispose");
      assert.equal(w.disconnected, true, "late-built worklet must be disconnected on race dispose");
    }
  } finally {
    (globalThis as Record<string, unknown>).AudioWorkletNode = prevWorkletNode;
    URL.createObjectURL = prevCreateObj;
    URL.revokeObjectURL = prevRevokeObj;
  }
});
