// Unit + mounted React/jsdom tests for 5-state TalkingOrb visual grammar,
// Ambient Standby capturing/checking wake feedback, FloatingVoicePill parity,
// rAF motion invariants, and prefers-reduced-motion compliance.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { JSDOM } from "jsdom";
import type { ComposerVoice, VoiceState, useVoiceMode as UseVoiceModeFn } from "../lib/use-voice-mode";
import type { VoiceAssistantMessage } from "../lib/voice";
import type * as VoiceClockModule from "./fixtures/voice-clock";

register("./fixtures/tsx-loader.mjs", import.meta.url);

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
  url: "http://127.0.0.1:3018/",
});
const win = dom.window;

let fakeMicByteValue = 128;
let fakeOutputByteValue = 128;
let reducedMotionMatches = false;

class FakeAnalyserNode {
  fftSize = 512;
  smoothingTimeConstant = 0.6;
  private source: "input" | "output";
  constructor(source: "input" | "output" = "input") {
    this.source = source;
  }
  getByteTimeDomainData(buf: Uint8Array) {
    buf.fill(this.source === "input" ? fakeMicByteValue : fakeOutputByteValue);
  }
  connect() {}
  disconnect() {}
}

type PendingPlayback = { resolve: () => void; stopped: boolean };
let activePlaybacks: PendingPlayback[] = [];
let autoFinishPlayback = true;

class FakeBufferSource {
  buffer: unknown = null;
  onended: (() => void) | null = null;
  private playback: PendingPlayback | null = null;
  connect() {}
  disconnect() {}
  start() {
    if (autoFinishPlayback) {
      queueMicrotask(() => {
        this.onended?.();
      });
      return;
    }
    const p: PendingPlayback = {
      stopped: false,
      resolve: () => {
        const fn = this.onended;
        this.onended = null;
        fn?.();
      },
    };
    this.playback = p;
    activePlaybacks.push(p);
  }
  stop() {
    if (this.playback) this.playback.stopped = true;
    const fn = this.onended;
    this.onended = null;
    fn?.();
  }
}

class FakeOscillator {
  type = "sine";
  frequency = { setValueAtTime() {}, exponentialRampToValueAtTime() {} };
  onended: (() => void) | null = null;
  connect() {}
  disconnect() {}
  start() {}
  stop() {}
}

class FakeGainNode {
  gain = { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} };
  connect() {}
  disconnect() {}
}

class FakeAudioContext {
  state: "running" | "suspended" | "closed" = "running";
  currentTime = 1;
  sampleRate = 48_000;
  destination = {};
  private analyserCount = 0;
  createAnalyser() {
    this.analyserCount += 1;
    return new FakeAnalyserNode(this.analyserCount === 1 ? "input" : "output");
  }
  createMediaStreamSource() {
    return { connect() {}, disconnect() {} };
  }
  createBufferSource() {
    return new FakeBufferSource();
  }
  createOscillator() {
    return new FakeOscillator();
  }
  createGain() {
    return new FakeGainNode();
  }
  async decodeAudioData() {
    return { duration: 0.5 } as unknown as AudioBuffer;
  }
  async resume() {
    this.state = "running";
  }
  async close() {
    this.state = "closed";
  }
}

const activeRecorders: FakeMediaRecorder[] = [];
class FakeMediaRecorder {
  static isTypeSupported() {
    return true;
  }
  state: "inactive" | "recording" = "inactive";
  mimeType = "audio/webm";
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor() {
    activeRecorders.push(this);
  }
  start() {
    this.state = "recording";
  }
  stop() {
    if (this.state === "inactive") return;
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" }) });
    this.onstop?.();
  }
}

const fakeMicTrack = { readyState: "live", enabled: true, stop() {} };
const fakeStream = {
  getAudioTracks: () => [fakeMicTrack],
  getTracks: () => [fakeMicTrack],
};

Object.defineProperty(win.navigator, "mediaDevices", {
  value: { getUserMedia: async () => fakeStream },
  configurable: true,
});

Object.defineProperty(win, "matchMedia", {
  value: (query: string) => ({
    matches: query.includes("prefers-reduced-motion") ? reducedMotionMatches : false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  }),
  configurable: true,
});

let rafManualMode = false;
let rafNextId = 1;
const rafQueue = new Map<number, FrameRequestCallback>();
let rafRequestedCount = 0;

function runManualRafFrames(count: number, stepMs = 16, startNow = 1000) {
  let now = startNow;
  for (let i = 0; i < count; i++) {
    now += stepMs;
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) {
      cb(now);
    }
  }
}

const fakeRaf = (cb: FrameRequestCallback): number => {
  rafRequestedCount += 1;
  if (rafManualMode) {
    const id = rafNextId++;
    rafQueue.set(id, cb);
    return id;
  }
  return setTimeout(() => cb(Date.now()), 16) as unknown as number;
};

const fakeCancelRaf = (id: number) => {
  if (rafManualMode) {
    rafQueue.delete(id);
    return;
  }
  clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
};

Object.assign(globalThis, {
  window: win,
  document: win.document,
  HTMLElement: win.HTMLElement,
  HTMLInputElement: win.HTMLInputElement,
  KeyboardEvent: win.KeyboardEvent,
  Event: win.Event,
  DOMException: win.DOMException,
  AudioContext: FakeAudioContext,
  MediaRecorder: FakeMediaRecorder,
  requestAnimationFrame: fakeRaf,
  cancelAnimationFrame: fakeCancelRaf,
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { value: win.navigator, configurable: true });

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");

const { setFeatures } = await import("../lib/features-client" + ".ts");
const { DEFAULT_VOICE_PREFS } = await import("../lib/voice" + ".ts");
const { createVoiceDebugBus } = await import("../lib/voice-debug" + ".ts");
const { useVoiceMode } = await import("../lib/use-voice-mode" + ".ts");
const {
  VoiceOrbDock,
  FloatingVoicePill,
  TalkingOrb,
  resolveVoiceOrbMode,
  formatVoiceStatusLabel,
  canWakeAmbientVoice,
} = await import("../components/voice-orb-dock" + ".tsx");
const { enableVoiceClock, advanceClock, flushVoiceTicks } = (await import(
  "./fixtures/voice-clock" + ".ts"
)) as typeof VoiceClockModule;

setFeatures([
  { id: "chat.voice", label: "Voice mode", stage: "beta", default: false, enabled: true, override: true },
]);

const originalFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = originalFetch;
  dom.window.close();
});

function makeVoice(overrides: Partial<ComposerVoice> = {}): ComposerVoice {
  const inputAnalyserRef = { current: new FakeAnalyserNode("input") as unknown as AnalyserNode };
  const outputAnalyserRef = { current: new FakeAnalyserNode("output") as unknown as AnalyserNode };
  return {
    supported: true,
    available: true,
    active: true,
    state: "listening",
    muted: false,
    heardSpeech: false,
    caption: "",
    draftText: "",
    interimText: "",
    draftPaused: false,
    transcribingDraft: false,
    activeDictateEngine: "streaming",
    liveModel: null,
    liveVoice: null,
    liveUserTranscript: "",
    liveAssistantTranscript: "",
    liveConnected: false,
    liveSuspended: false,
    pendingDecision: null,
    ambientSupported: true,
    ambientWakePhrase: "Flint",
    ambientStandby: false,
    ambientCapturing: false,
    ambientCheckingWake: false,
    ambientWakeWatch: false,
    ambientFollowUpRemainingSec: 0,
    ambientPendingUpdatesCount: 0,
    voiceToast: null,
    error: null,
    voiceThreadId: "t_orb",
    pausedAway: false,
    prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: false, cadence: "normal" },
    updatePrefs: () => {},
    inputAnalyserRef,
    outputAnalyserRef,
    debugBus: createVoiceDebugBus(),
    start: async () => {},
    stop: () => {},
    toggleMute: () => {},
    wakeAmbient: () => {},
    sleepAmbient: () => {},
    pauseRamble: () => {},
    resumeRamble: () => {},
    cancelDraft: () => {},
    sendNow: () => {},
    bargeIn: () => {},
    cancelSpeech: () => {},
    armForReply: () => {},
    armForNudge: () => {},
    confirmPendingDecision: async () => {},
    cancelPendingDecision: () => {},
    reconnectLive: async () => {},
    ...overrides,
  };
}

// ─── 1. Pure Unit Tests: resolveVoiceOrbMode, formatVoiceStatusLabel, canWakeAmbientVoice ───

test("resolveVoiceOrbMode maps every voice state cleanly to the 5-state (+ standby-hearing) grammar", () => {
  assert.equal(resolveVoiceOrbMode({ state: "idle", muted: false, draftPaused: false }), "muted");
  assert.equal(resolveVoiceOrbMode({ state: "blocked", muted: false, draftPaused: false }), "muted");
  assert.equal(resolveVoiceOrbMode({ state: "listening", muted: true, draftPaused: false }), "muted");
  assert.equal(resolveVoiceOrbMode({ state: "listening", muted: false, draftPaused: true }), "muted");
  assert.equal(resolveVoiceOrbMode({ state: "listening", muted: false, draftPaused: false, liveSuspended: true }), "muted");

  // Ambient standby quiet vs hearing vs checking wake word
  assert.equal(
    resolveVoiceOrbMode({ state: "listening", muted: false, draftPaused: false, ambientStandby: true }),
    "standby",
  );
  assert.equal(
    resolveVoiceOrbMode({
      state: "listening",
      muted: false,
      draftPaused: false,
      ambientStandby: true,
      ambientCapturing: true,
    }),
    "standby-hearing",
  );
  assert.equal(
    resolveVoiceOrbMode({
      state: "listening",
      muted: false,
      draftPaused: false,
      ambientStandby: true,
      ambientCheckingWake: true,
    }),
    "standby-hearing",
  );

  // Active listening, thinking/connecting, speaking (speaking stays speaking even if mic is muted)
  assert.equal(resolveVoiceOrbMode({ state: "listening", muted: false, draftPaused: false }), "listening");
  assert.equal(resolveVoiceOrbMode({ state: "thinking", muted: false, draftPaused: false }), "thinking");
  assert.equal(resolveVoiceOrbMode({ state: "connecting", muted: false, draftPaused: false }), "thinking");
  assert.equal(resolveVoiceOrbMode({ state: "speaking", muted: false, draftPaused: false }), "speaking");
  assert.equal(resolveVoiceOrbMode({ state: "speaking", muted: true, draftPaused: false }), "speaking");
});

test("canWakeAmbientVoice and formatVoiceStatusLabel NEVER show Standing by or Wake while capturing or checking wake word", () => {
  const baseLabel = {
    state: "listening" as VoiceState,
    muted: false,
    draftPaused: false,
    heardSpeech: false,
    hasDraft: false,
    cadence: "normal" as const,
    mode: "dictate" as const,
    liveSuspended: false,
    ambientGatingActive: true,
    ambientStandby: true,
    ambientCapturing: false,
    ambientCheckingWake: false,
    ambientFollowUpRemainingSec: 0,
    wakeDisplayName: "Flint",
    agentName: "Flint",
  };

  // Quiet standby: shows Standing by and allows Wake
  assert.equal(formatVoiceStatusLabel(baseLabel), 'Standing by — say "Flint"');
  assert.equal(
    canWakeAmbientVoice({
      ambientGatingActive: true,
      muted: false,
      ambientStandby: true,
      ambientCapturing: false,
      ambientCheckingWake: false,
      state: "listening",
    }),
    true,
  );

  // Capturing speech in standby: updates immediately and hides Wake
  const capturingLabel = formatVoiceStatusLabel({ ...baseLabel, heardSpeech: true, ambientCapturing: true });
  assert.equal(capturingLabel, "Hearing you — checking wake word…");
  assert.doesNotMatch(capturingLabel, /Standing by/i);
  assert.equal(
    canWakeAmbientVoice({
      ambientGatingActive: true,
      muted: false,
      ambientStandby: true,
      ambientCapturing: true,
      ambientCheckingWake: false,
      state: "listening",
    }),
    false,
  );

  // Transcribing / checking wake word in standby: stays active and hides Wake
  const checkingLabel = formatVoiceStatusLabel({ ...baseLabel, ambientCheckingWake: true });
  assert.equal(checkingLabel, "Checking wake word…");
  assert.doesNotMatch(checkingLabel, /Standing by/i);
  assert.equal(
    canWakeAmbientVoice({
      ambientGatingActive: true,
      muted: false,
      ambientStandby: true,
      ambientCapturing: false,
      ambientCheckingWake: true,
      state: "listening",
    }),
    false,
  );

  // transcribingDraft or muted or non-listening also hides Wake
  assert.equal(
    canWakeAmbientVoice({
      ambientGatingActive: true,
      muted: false,
      ambientStandby: true,
      ambientCapturing: false,
      ambientCheckingWake: false,
      transcribingDraft: true,
      state: "listening",
    }),
    false,
  );
  assert.equal(
    canWakeAmbientVoice({
      ambientGatingActive: true,
      muted: true,
      ambientStandby: true,
      ambientCapturing: false,
      ambientCheckingWake: false,
      state: "listening",
    }),
    false,
  );
  assert.equal(
    canWakeAmbientVoice({
      ambientGatingActive: true,
      muted: false,
      ambientStandby: true,
      ambientCapturing: false,
      ambientCheckingWake: false,
      state: "thinking",
    }),
    false,
  );
});

// ─── 2. Mounted VoiceOrbDock: All 6 Orb Modes, Labels, Visual Silhouettes, Wake Button ───

test("VoiceOrbDock renders distinct orb mode, visual silhouette, status label, and Wake visibility for every state", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  const renderDock = async (voice: ComposerVoice) => {
    await act(async () => {
      root.render(React.createElement(VoiceOrbDock, { voice, agentName: "Flint" }));
    });
  };

  try {
    // 1. Quiet Ambient Standby
    await renderDock(
      makeVoice({
        state: "listening",
        ambientStandby: true,
        ambientCapturing: false,
        ambientCheckingWake: false,
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: true, cadence: "normal" },
      }),
    );
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby");
    assert.ok(container.querySelector('[data-orb-visual="standby-dots"]'), "standby must show quiet dots");
    assert.equal(container.querySelector('[data-orb-visual="mic-bars"]'), null, "standby must NOT show equalizer bars");
    assert.ok(container.textContent?.includes('Standing by — say "Flint"'));
    assert.ok(container.querySelector('button[aria-label="Wake Flint"]'), "quiet standby must show Wake button");

    // 2a. Ambient Standby while hearing speech (capturing)
    await renderDock(
      makeVoice({
        state: "listening",
        ambientStandby: true,
        heardSpeech: true,
        ambientCapturing: true,
        ambientCheckingWake: false,
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: true, cadence: "normal" },
      }),
    );
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby-hearing");
    assert.ok(container.querySelector('[data-orb-halo="standby-ripple"]'), "standby-hearing must show outer mic-ripple halo");
    assert.ok(container.querySelector('[data-orb-visual="standby-dots"]'));
    assert.equal(container.querySelector('[data-orb-visual="mic-bars"]'), null);
    assert.ok(container.textContent?.includes("Hearing you — checking wake word…"));
    assert.equal(container.textContent?.includes("Standing by"), false, "must NEVER say Standing by while capturing");
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null, "must NEVER show Wake button while capturing");

    // 2b. Ambient Standby while transcribing / checking wake word (heardSpeech already false)
    await renderDock(
      makeVoice({
        state: "listening",
        ambientStandby: true,
        heardSpeech: false,
        ambientCapturing: false,
        ambientCheckingWake: true,
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: true, cadence: "normal" },
      }),
    );
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby-hearing");
    assert.ok(container.querySelector('[data-orb-halo="standby-ripple"]'));
    assert.ok(container.textContent?.includes("Checking wake word…"));
    assert.equal(container.textContent?.includes("Standing by"), false, "must NEVER say Standing by while checking wake word");
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null, "must NEVER show Wake button while checking wake word");

    // 3. Awake Listening (recording user turn)
    await renderDock(
      makeVoice({
        state: "listening",
        ambientStandby: false,
        heardSpeech: true,
        ambientFollowUpRemainingSec: 18,
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: true, cadence: "normal" },
      }),
    );
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "listening");
    const barsWrap = container.querySelector('[data-orb-visual="mic-bars"]');
    assert.ok(barsWrap, "listening must show 5 mic equalizer bars");
    assert.equal(barsWrap.children.length, 5);
    assert.ok(container.querySelector('[data-orb-halo="listening-rms"]'));
    assert.ok(container.textContent?.includes("Listening · 18s"));
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null);

    // 4. Thinking / Transcribing
    await renderDock(
      makeVoice({
        state: "thinking",
        ambientWakeWatch: true,
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: true, cadence: "normal" },
      }),
    );
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "thinking");
    assert.ok(container.querySelector('[data-orb-visual="thinking-ring"]'), "thinking must show rotating ring");
    assert.equal(container.querySelector('[data-orb-visual="mic-bars"]'), null, "thinking must NOT show mic equalizer bars");
    assert.ok(container.querySelector('[data-orb-halo="thinking-wake-ping"]'));
    assert.ok(container.textContent?.includes("Thinking…"));
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null);

    // 5. Speaking (Flint talking)
    await renderDock(
      makeVoice({
        state: "speaking",
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: true, cadence: "normal" },
      }),
    );
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "speaking");
    assert.ok(container.querySelector('[data-orb-visual="speaking-wave"]'), "speaking must show sound-wave glyph");
    assert.equal(container.querySelector('[data-orb-visual="mic-bars"]'), null, "speaking must NOT show 5 mic bars");
    assert.ok(container.querySelector('[data-orb-halo="speaking-glow"]'));
    assert.ok(container.querySelector('[data-orb-halo="speaking-ring"]'));
    assert.ok(container.textContent?.includes("Flint is speaking"));
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null);

    // 6a. Muted
    await renderDock(makeVoice({ state: "listening", muted: true }));
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "muted");
    assert.ok(container.querySelector('[data-orb-visual="muted-mic"]'));
    assert.equal(container.querySelector("[data-orb-halo]"), null, "muted must render zero motion halo");
    assert.ok(container.textContent?.includes("Mic muted"));

    // 6b. Paused / Blocked
    await renderDock(makeVoice({ state: "listening", draftPaused: true }));
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "muted");
    assert.ok(container.querySelector('[data-orb-visual="paused"]'));
    assert.equal(container.querySelector("[data-orb-halo]"), null);

    await renderDock(makeVoice({ state: "blocked" }));
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "muted");
    assert.ok(container.querySelector('[data-orb-visual="paused"]'));
    assert.ok(container.textContent?.includes("Waiting for your choice"));
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

// ─── 3. TalkingOrb rAF Invariants & prefers-reduced-motion ───

test("TalkingOrb rAF: standby/muted stay motionless on loud room noise; listening bars move strictly with mic RMS; thinking wake-watch pings outer ring only; reduced-motion skips rAF", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  const inputRef = { current: new FakeAnalyserNode("input") as unknown as AnalyserNode };
  const outputRef = { current: new FakeAnalyserNode("output") as unknown as AnalyserNode };

  rafManualMode = true;
  rafQueue.clear();
  reducedMotionMatches = false;

  try {
    // Standby with loud room noise: ZERO rAF requested!
    fakeMicByteValue = 230;
    rafRequestedCount = 0;
    await act(async () => {
      root.render(
        React.createElement(TalkingOrb, {
          mode: "standby",
          muted: false,
          inputAnalyserRef: inputRef,
          outputAnalyserRef: outputRef,
        }),
      );
    });
    assert.equal(rafRequestedCount, 0, "standby orb must schedule zero rAF frames even with loud room noise");

    // Listening with silence: 5 bars stay fixed at resting heights (no fake sine oscillation), core never scales
    fakeMicByteValue = 128;
    await act(async () => {
      root.render(
        React.createElement(TalkingOrb, {
          mode: "listening",
          muted: false,
          inputAnalyserRef: inputRef,
          outputAnalyserRef: outputRef,
        }),
      );
    });
    runManualRafFrames(12);
    const barsWrap = container.querySelector('[data-orb-visual="mic-bars"]')!;
    const silentHeights = [...barsWrap.children].map((el) => (el as HTMLElement).style.height);
    assert.deepEqual(silentHeights, ["18%", "26%", "34%", "26%", "18%"], "silent listening bars must not fake-bounce");
    const coreEl = barsWrap.parentElement as HTMLElement;
    assert.equal(coreEl.style.transform, "", "listening core must stay steady without chaotic scaling");

    // Listening with speech RMS: bars rise crisply, core STILL stays steady
    fakeMicByteValue = 210;
    runManualRafFrames(12);
    const loudHeights = [...barsWrap.children].map((el) => parseInt((el as HTMLElement).style.height, 10));
    assert.ok(loudHeights[2] > 60, `center bar should rise strongly on speech RMS, got ${loudHeights[2]}%`);
    assert.equal(coreEl.style.transform, "", "listening core must remain steady during speech");

    // Thinking with Ambient wake-watch hearing speech: pings outer ring ONLY, keeps rotating ring (no mic-bars)
    fakeMicByteValue = 220;
    await act(async () => {
      root.render(
        React.createElement(TalkingOrb, {
          mode: "thinking",
          muted: false,
          micLive: true,
          inputAnalyserRef: inputRef,
          outputAnalyserRef: outputRef,
        }),
      );
    });
    runManualRafFrames(8);
    assert.ok(container.querySelector('[data-orb-visual="thinking-ring"]'));
    assert.equal(container.querySelector('[data-orb-visual="mic-bars"]'), null);
    const pingHalo = container.querySelector('[data-orb-halo="thinking-wake-ping"]') as HTMLElement;
    assert.ok(parseFloat(pingHalo.style.opacity) > 0.2, "wake-watch voice during thinking should ping outer ring");

    fakeMicByteValue = 128;
    runManualRafFrames(20);
    assert.equal(pingHalo.style.opacity, "0", "outer wake-watch ping should return to 0 on silence");

    // Speaking synced to outputAnalyserRef: pulses speaking glow & ring, no mic-bars
    fakeOutputByteValue = 215;
    await act(async () => {
      root.render(
        React.createElement(TalkingOrb, {
          mode: "speaking",
          muted: false,
          inputAnalyserRef: inputRef,
          outputAnalyserRef: outputRef,
        }),
      );
    });
    runManualRafFrames(10);
    assert.ok(container.querySelector('[data-orb-visual="speaking-wave"]'));
    assert.equal(container.querySelector('[data-orb-visual="mic-bars"]'), null);
    const speakGlow = container.querySelector('[data-orb-halo="speaking-glow"]') as HTMLElement;
    assert.match(speakGlow.style.transform, /^scale\(1\./);

    // prefers-reduced-motion: reduce schedules zero rAF across active states while keeping distinct silhouettes
    reducedMotionMatches = true;
    rafRequestedCount = 0;
    await act(async () => {
      root.render(
        React.createElement(TalkingOrb, {
          mode: "listening",
          muted: false,
          inputAnalyserRef: inputRef,
          outputAnalyserRef: outputRef,
        }),
      );
    });
    assert.equal(rafRequestedCount, 0, "prefers-reduced-motion must skip rAF in listening");
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "listening");
    assert.ok(container.querySelector('[data-orb-visual="mic-bars"]'));
  } finally {
    rafManualMode = false;
    rafQueue.clear();
    reducedMotionMatches = false;
    fakeMicByteValue = 128;
    fakeOutputByteValue = 128;
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

// ─── 4. FloatingVoicePill Status Parity & Wake Visibility ───

test("FloatingVoicePill mirrors 5-state data-orb-mode and hides Wake while capturing or checking wake word", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  const renderPill = async (voice: ComposerVoice, overFullscreen = true) => {
    await act(async () => {
      root.render(
        React.createElement(FloatingVoicePill, {
          voice,
          threadTitle: "Raid Ops",
          agentName: "Flint",
          onReturnToChat: () => {},
          overFullscreen,
        }),
      );
    });
  };

  try {
    // Quiet Ambient Standby over fullscreen -> shows Say "Flint" + Wake button
    await renderPill(
      makeVoice({
        state: "listening",
        ambientStandby: true,
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: true, cadence: "normal" },
      }),
    );
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby");
    assert.ok(container.textContent?.includes('Say "Flint"'));
    assert.ok(container.querySelector('button[aria-label="Wake Flint"]'));

    // Ambient Standby capturing -> switches to standby-hearing, Hearing you…, hides Wake
    await renderPill(
      makeVoice({
        state: "listening",
        ambientStandby: true,
        heardSpeech: true,
        ambientCapturing: true,
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: true, cadence: "normal" },
      }),
    );
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby-hearing");
    assert.ok(container.textContent?.includes("Hearing you…"));
    assert.equal(container.textContent?.includes('Say "Flint"'), false);
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null);

    // Ambient Standby checking wake word -> stays standby-hearing, Checking wake word…, hides Wake
    await renderPill(
      makeVoice({
        state: "listening",
        ambientStandby: true,
        ambientCheckingWake: true,
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: true, cadence: "normal" },
      }),
    );
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby-hearing");
    assert.ok(container.textContent?.includes("Checking wake word…"));
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null);

    // Thinking pill -> distinct spinning thinking indicator
    await renderPill(makeVoice({ state: "thinking" }));
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "thinking");
    assert.ok(container.querySelector('[data-pill-indicator="thinking"]'));

    // Speaking pill -> speaking mode + Stop button
    await renderPill(makeVoice({ state: "speaking" }));
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "speaking");
    assert.ok(container.textContent?.includes("Flint is speaking"));

    // Live suspended (not in ambient standby) -> muted mode + Live paused
    await renderPill(
      makeVoice({
        state: "listening",
        liveSuspended: true,
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "live", ambientMode: false, cadence: "normal" },
      }),
    );
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "muted");
    assert.ok(container.textContent?.includes("Live paused"));
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

// ─── 5. End-to-End Hook + VoiceOrbDock Integration: Ambient Dictate & Ambient Live Standby ───

type HookHarnessProps = {
  agentName?: string;
  assistantMessages?: VoiceAssistantMessage[];
  isChatActive?: boolean;
  onSubmitMessage?: (text: string) => void | Promise<void>;
  liveConnectWebRtc?: Parameters<typeof UseVoiceModeFn>[0]["liveConnectWebRtc"];
  onVoice: (v: ComposerVoice) => void;
};

function HookDockHarness(props: HookHarnessProps) {
  const v = useVoiceMode({
    enabled: true,
    activeThreadId: "t_orb_e2e",
    agentName: props.agentName ?? "Flint",
    assistantMessages: props.assistantMessages ?? [],
    transcriptReady: true,
    isChatActive: props.isChatActive ?? false,
    onSubmitMessage: props.onSubmitMessage ?? (() => {}),
    liveConnectWebRtc: props.liveConnectWebRtc,
  });
  props.onVoice(v);
  return React.createElement(VoiceOrbDock, { voice: v, agentName: props.agentName ?? "Flint" });
}

test("E2E Ambient Dictate: speaking and pending wake-word transcription NEVER show Standing by or Wake button", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem(
    "fg:voice:prefs:v1",
    JSON.stringify({ mode: "dictate", ambientMode: true, cadence: "normal", earcons: false }),
  );
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;
  autoFinishPlayback = false;
  activePlaybacks = [];
  activeRecorders.length = 0;

  const submitted: string[] = [];
  let resolveTranscribe!: (text: string) => void;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      const text = await new Promise<string>((r) => {
        resolveTranscribe = r;
      });
      return Response.json({ text });
    }
    if (url.endsWith("/api/voice/speak")) {
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  const renderState = async (isChatActive: boolean, assistantMessages: VoiceAssistantMessage[] = []) => {
    await act(async () => {
      root.render(
        React.createElement(HookDockHarness, {
          isChatActive,
          assistantMessages,
          onSubmitMessage: (txt) => {
            submitted.push(txt);
          },
          onVoice: (v) => {
            latestVoice = v;
          },
        }),
      );
    });
  };

  try {
    await renderState(false);
    await act(async () => {
      await latestVoice.start();
    });
    await flushVoiceTicks(act, 4);

    // 1. Quiet Ambient Standby
    assert.equal(latestVoice.ambientStandby, true);
    assert.equal(latestVoice.ambientCapturing, false);
    assert.equal(latestVoice.ambientCheckingWake, false);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby");
    assert.ok(container.textContent?.includes('Standing by — say "Flint"'));
    assert.ok(container.querySelector('button[aria-label="Wake Flint"]'));

    // 2. User starts talking -> VAD detects speech -> standby-hearing, NO Standing by, NO Wake button!
    fakeMicByteValue = 220;
    await advanceClock(t, act, 360);
    await flushVoiceTicks(act, 2);
    assert.equal(latestVoice.heardSpeech, true);
    assert.equal(latestVoice.ambientCapturing, true);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby-hearing");
    assert.ok(container.textContent?.includes("Hearing you — checking wake word…"));
    assert.equal(container.textContent?.includes("Standing by"), false);
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null);

    // 3. User stops speaking -> silence commits clip -> /api/transcribe is in flight -> STILL standby-hearing, NO Standing by, NO Wake!
    fakeMicByteValue = 128;
    await advanceClock(t, act, 2350);
    await flushVoiceTicks(act, 3);
    assert.equal(latestVoice.heardSpeech, false);
    assert.equal(latestVoice.ambientCheckingWake, true, "ambientCheckingWake must stay true while standby STT is pending");
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby-hearing");
    assert.ok(container.textContent?.includes("Checking wake word…"));
    assert.equal(container.textContent?.includes("Standing by"), false);
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null);

    // 4. Unaddressed chatter resolves -> cleanly returns to quiet Standby + Wake button
    await act(async () => {
      resolveTranscribe("nice pull watch the patrol");
    });
    await flushVoiceTicks(act, 6);
    assert.equal(latestVoice.ambientCheckingWake, false);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby");
    assert.ok(container.textContent?.includes('Standing by — say "Flint"'));
    assert.ok(container.querySelector('button[aria-label="Wake Flint"]'));

    // 5. Addressed command: standby-hearing (capturing) -> standby-hearing (checking) -> thinking -> speaking -> awake listening
    fakeMicByteValue = 220;
    await advanceClock(t, act, 360);
    await flushVoiceTicks(act, 2);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby-hearing");
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null);

    fakeMicByteValue = 128;
    await advanceClock(t, act, 2350);
    await flushVoiceTicks(act, 3);
    assert.equal(latestVoice.ambientCheckingWake, true);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby-hearing");
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null);

    await act(async () => {
      resolveTranscribe("Flint, check the staging build");
    });
    await flushVoiceTicks(act, 6);
    assert.deepEqual(submitted, ["check the staging build"]);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "thinking");
    assert.ok(container.querySelector('[data-orb-visual="thinking-ring"]'));
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null);

    await renderState(true, []);
    await renderState(false, [{ id: "m_reply", text: "Staging build is green." }]);
    await flushVoiceTicks(act, 8);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "speaking");
    assert.ok(container.querySelector('[data-orb-visual="speaking-wave"]'));
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null);

    // Reply finishes -> enters awake follow-up listening with 5 mic equalizer bars
    await act(async () => {
      activePlaybacks[0]?.resolve();
    });
    await flushVoiceTicks(act, 6);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "listening");
    assert.ok(container.querySelector('[data-orb-visual="mic-bars"]'));
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null);
  } finally {
    autoFinishPlayback = true;
    fakeMicByteValue = 128;
    win.localStorage.clear();
    await act(async () => {
      latestVoice?.stop();
      root.unmount();
    });
    container.remove();
    resetClock();
  }
});

test("E2E Ambient Live Standby: speaking and pending standby wake check NEVER show Standing by or Wake button", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem(
    "fg:voice:prefs:v1",
    JSON.stringify({ mode: "live", ambientMode: true, cadence: "normal", earcons: false }),
  );
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;
  activeRecorders.length = 0;

  let resolveTranscribe!: (text: string) => void;
  let resolveConnect!: () => void;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    if (url.endsWith("/api/transcribe")) {
      const text = await new Promise<string>((r) => {
        resolveTranscribe = r;
      });
      return Response.json({ text });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "POST") {
      await new Promise<void>((r) => {
        resolveConnect = r;
      });
      return Response.json({
        sdp: "v=0\r\n",
        callId: "rtc_orb_live",
        model: "gpt-realtime-2.1-mini",
        voice: "marin",
      });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "DELETE") {
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  let emitLiveEvent!: (ev: Record<string, unknown>) => void;
  const liveConnectWebRtc: Parameters<typeof UseVoiceModeFn>[0]["liveConnectWebRtc"] = async (opts) => {
    const ans = await opts.sdpExchange("v=0\r\n", new AbortController().signal);
    emitLiveEvent = (ev) => opts.onEvent?.(ev);
    return {
      send: () => true,
      setTrack: async () => {},
      close: () => {},
      getState: () => "connected",
      callId: ans.callId ?? null,
      maxDurationMs: 900_000,
    };
  };

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  try {
    await act(async () => {
      root.render(
        React.createElement(HookDockHarness, {
          liveConnectWebRtc,
          onVoice: (v) => {
            latestVoice = v;
          },
        }),
      );
    });
    await act(async () => {
      await latestVoice.start();
    });
    await flushVoiceTicks(act, 4);

    // 1. Quiet Ambient Live Standby
    assert.equal(latestVoice.ambientStandby, true);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby");
    assert.ok(container.querySelector('button[aria-label="Wake Flint"]'));

    // 2. Speech starts -> standby-hearing, Wake hidden
    fakeMicByteValue = 220;
    await advanceClock(t, act, 360);
    await flushVoiceTicks(act, 2);
    assert.equal(latestVoice.ambientCapturing, true);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby-hearing");
    assert.ok(container.textContent?.includes("Hearing you — checking wake word…"));
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null);

    // 3. Speech ends -> pending /api/transcribe -> ambientCheckingWake stays true, Wake stays hidden
    fakeMicByteValue = 128;
    await advanceClock(t, act, 2350);
    await flushVoiceTicks(act, 3);
    assert.equal(latestVoice.ambientCheckingWake, true);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby-hearing");
    assert.ok(container.textContent?.includes("Checking wake word…"));
    assert.equal(container.textContent?.includes("Standing by"), false);
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null);

    // 4. Wake word matched -> immediately transitions to Connecting Live… (thinking orb, NO flash to Standby/Wake!)
    await act(async () => {
      resolveTranscribe("Flint, check the staging deploy");
    });
    await flushVoiceTicks(act, 3);
    assert.equal(latestVoice.state, "connecting");
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "thinking");
    assert.ok(container.textContent?.includes("Connecting Live…"));
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null);

    // 5. Live connects with initial command -> thinking -> speaking -> awake listening (5 mic bars)
    await act(async () => {
      resolveConnect();
    });
    await flushVoiceTicks(act, 6);
    assert.equal(latestVoice.liveConnected, true);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "thinking");
    assert.ok(container.querySelector('[data-orb-visual="thinking-ring"]'));
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null);

    await act(async () => {
      emitLiveEvent({ type: "response.created", response: { id: "r_live_1" } });
      emitLiveEvent({ type: "output_audio_buffer.started", item_id: "a_live_1" });
    });
    await flushVoiceTicks(act, 2);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "speaking");
    assert.ok(container.querySelector('[data-orb-visual="speaking-wave"]'));

    await act(async () => {
      emitLiveEvent({ type: "response.done", response: { id: "r_live_1" } });
      emitLiveEvent({ type: "output_audio_buffer.stopped" });
    });
    await flushVoiceTicks(act, 2);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "listening");
    assert.ok(container.querySelector('[data-orb-visual="mic-bars"]'));
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null);
  } finally {
    fakeMicByteValue = 128;
    win.localStorage.clear();
    await act(async () => {
      latestVoice?.stop();
      root.unmount();
    });
    container.remove();
    resetClock();
  }
});
