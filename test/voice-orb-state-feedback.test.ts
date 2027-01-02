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
  deriveAmbientStandbyActivity,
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
  assert.equal(
    resolveVoiceOrbMode({
      state: "listening",
      muted: false,
      draftPaused: false,
      ambientStandby: true,
      transcribingDraft: true,
    }),
    "standby-hearing",
  );

  // Shared standby activity helper covers capturing, checking, and post-follow-up transcribingDraft
  assert.deepEqual(
    deriveAmbientStandbyActivity(makeVoice({ ambientStandby: true, transcribingDraft: true }), true),
    { ambientCapturing: false, ambientCheckingWake: true, ambientHearingOrChecking: true },
  );
  assert.deepEqual(
    deriveAmbientStandbyActivity(makeVoice({ ambientStandby: true, heardSpeech: true, ambientCapturing: undefined }), true),
    { ambientCapturing: true, ambientCheckingWake: false, ambientHearingOrChecking: true },
  );
  assert.deepEqual(
    deriveAmbientStandbyActivity(makeVoice({ ambientStandby: true, muted: true, heardSpeech: true }), true),
    { ambientCapturing: false, ambientCheckingWake: false, ambientHearingOrChecking: false },
  );

  // Active listening, thinking/connecting, speaking (speaking stays speaking even if mic is muted)
  assert.equal(resolveVoiceOrbMode({ state: "listening", muted: false, draftPaused: false }), "listening");
  assert.equal(resolveVoiceOrbMode({ state: "thinking", muted: false, draftPaused: false }), "thinking");
  assert.equal(resolveVoiceOrbMode({ state: "connecting", muted: false, draftPaused: false }), "thinking");
  assert.equal(resolveVoiceOrbMode({ state: "speaking", muted: false, draftPaused: false }), "speaking");
  assert.equal(resolveVoiceOrbMode({ state: "speaking", muted: true, draftPaused: false }), "speaking");
});

test("canWakeAmbientVoice keeps Wake reachable in Ambient standby while formatVoiceStatusLabel NEVER shows Standing by during capture, wake-check, or transcribingDraft", () => {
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
    transcribingDraft: false,
    ambientFollowUpRemainingSec: 0,
    agentName: "Flint",
  };

  // Quiet standby: shows Standing by and keeps Wake mounted
  assert.equal(formatVoiceStatusLabel(baseLabel), "Standing by");
  assert.equal(
    canWakeAmbientVoice({
      ambientGatingActive: true,
      muted: false,
      ambientStandby: true,
      state: "listening",
    }),
    true,
  );

  // Capturing speech in standby: updates status immediately without unmounting Wake (never says "Hearing you…" or "Standing by")
  const capturingLabel = formatVoiceStatusLabel({ ...baseLabel, heardSpeech: true, ambientCapturing: true });
  assert.equal(capturingLabel, 'Checking for "Flint"…');
  assert.doesNotMatch(capturingLabel, /Standing by|Hearing you/i);

  // Transcribing / checking wake word in standby: stays active without saying Standing by
  const checkingLabel = formatVoiceStatusLabel({ ...baseLabel, ambientCheckingWake: true, wakeDisplayName: "Hey Flint" });
  assert.equal(checkingLabel, 'Checking for "Hey Flint"…');
  assert.doesNotMatch(checkingLabel, /Standing by|Hearing you/i);

  // Post-follow-up transcribingDraft in standby (m1): NEVER says Standing by
  const transcribingDraftLabel = formatVoiceStatusLabel({ ...baseLabel, transcribingDraft: true });
  assert.equal(transcribingDraftLabel, 'Checking for "Flint"…');
  assert.doesNotMatch(transcribingDraftLabel, /Standing by|Hearing you/i);

  // Muted, draftPaused, non-standby, or non-listening still hides Wake
  assert.equal(
    canWakeAmbientVoice({
      ambientGatingActive: true,
      muted: true,
      ambientStandby: true,
      state: "listening",
    }),
    false,
  );
  assert.equal(
    canWakeAmbientVoice({
      ambientGatingActive: true,
      muted: false,
      ambientStandby: true,
      draftPaused: true,
      state: "listening",
    }),
    false,
  );
  assert.equal(
    canWakeAmbientVoice({
      ambientGatingActive: true,
      muted: false,
      ambientStandby: true,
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
    assert.ok(container.textContent?.includes("Standing by"));
    assert.ok(container.textContent?.includes('Say "Flint" or tap Wake'));
    const quietWakeBtn = container.querySelector('button[aria-label="Wake Flint"]') as HTMLButtonElement | null;
    assert.ok(quietWakeBtn, "quiet standby must show Wake button");
    assert.equal(quietWakeBtn.getAttribute("data-wake-busy"), null, "quiet standby Wake must not be busy-softened");

    // 2a. Ambient Standby while hearing speech (capturing): Wake stays mounted & clickable, softened via data-wake-busy
    let wakeClicks = 0;
    await renderDock(
      makeVoice({
        state: "listening",
        ambientStandby: true,
        heardSpeech: true,
        ambientCapturing: true,
        ambientCheckingWake: false,
        wakeAmbient: () => { wakeClicks += 1; },
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: true, cadence: "normal" },
      }),
    );
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby-hearing");
    assert.ok(container.querySelector('[data-orb-halo="standby-ripple"]'), "standby-hearing must show outer mic-ripple halo");
    assert.ok(container.querySelector('[data-orb-visual="standby-dots"]'));
    assert.equal(container.querySelector('[data-orb-visual="mic-bars"]'), null);
    assert.ok(container.textContent?.includes('Checking for "Flint"…'));
    assert.ok(container.textContent?.includes("Tap Wake to talk directly"));
    assert.equal(container.textContent?.includes("Hearing you"), false, "must NEVER say Hearing you in standby");
    assert.equal(container.textContent?.includes("Standing by"), false, "must NEVER say Standing by while capturing");
    const busyCaptureWakeBtn = container.querySelector('button[aria-label="Wake Flint"]') as HTMLButtonElement | null;
    assert.ok(busyCaptureWakeBtn, "Wake button must stay mounted to avoid layout jump / focus loss");
    assert.equal(busyCaptureWakeBtn.getAttribute("data-wake-busy"), "true");
    assert.equal(busyCaptureWakeBtn.title, 'Checking for "Flint" — click to wake immediately');
    await act(async () => { busyCaptureWakeBtn.click(); });
    assert.equal(wakeClicks, 1, "softened Wake button must remain clickable as escape hatch");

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
    assert.ok(container.textContent?.includes('Checking for "Flint"…'));
    assert.ok(container.textContent?.includes("Tap Wake to talk directly"));
    assert.equal(container.textContent?.includes("Standing by"), false, "must NEVER say Standing by while checking wake word");
    const busyCheckWakeBtn = container.querySelector('button[aria-label="Wake Flint"]') as HTMLButtonElement | null;
    assert.ok(busyCheckWakeBtn);
    assert.equal(busyCheckWakeBtn.getAttribute("data-wake-busy"), "true");

    // 2c. Ambient Standby with post-follow-up transcribingDraft still in flight (m1)
    await renderDock(
      makeVoice({
        state: "listening",
        ambientStandby: true,
        heardSpeech: false,
        ambientCapturing: false,
        ambientCheckingWake: false,
        transcribingDraft: true,
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: true, cadence: "normal" },
      }),
    );
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby-hearing");
    assert.ok(container.textContent?.includes('Checking for "Flint"…'));
    assert.ok(container.textContent?.includes("Tap Wake to talk directly"));
    assert.equal(container.textContent?.includes("Standing by"), false, "must NEVER say Standing by while transcribingDraft is true");
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]')?.getAttribute("data-wake-busy"), "true");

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

test("FloatingVoicePill mirrors 5-state data-orb-mode and softens Wake without unmounting while capturing or checking wake word", async () => {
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
    // Quiet Ambient Standby over fullscreen -> shows Say "Flint" + prominent Wake button
    await renderPill(
      makeVoice({
        state: "listening",
        ambientStandby: true,
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: true, cadence: "normal" },
      }),
    );
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby");
    assert.ok(container.textContent?.includes('Say "Flint"'));
    const pillQuietWake = container.querySelector('button[aria-label="Wake Flint"]') as HTMLButtonElement | null;
    assert.ok(pillQuietWake);
    assert.equal(pillQuietWake.getAttribute("data-wake-busy"), null);

    // Ambient Standby capturing -> switches to standby-hearing, Checking for "Flint"…, softens Wake without unmounting
    let pillWakeClicks = 0;
    await renderPill(
      makeVoice({
        state: "listening",
        ambientStandby: true,
        heardSpeech: true,
        ambientCapturing: true,
        wakeAmbient: () => { pillWakeClicks += 1; },
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: true, cadence: "normal" },
      }),
    );
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby-hearing");
    assert.ok(container.textContent?.includes('Checking for "Flint"…'));
    assert.equal(container.textContent?.includes("Hearing you"), false);
    assert.equal(container.textContent?.includes('Say "Flint"'), false);
    const pillBusyCaptureWake = container.querySelector('button[aria-label="Wake Flint"]') as HTMLButtonElement | null;
    assert.ok(pillBusyCaptureWake, "FloatingVoicePill Wake must stay mounted while capturing");
    assert.equal(pillBusyCaptureWake.getAttribute("data-wake-busy"), "true");
    assert.equal(pillBusyCaptureWake.title, 'Checking for "Flint" — click to wake immediately');
    await act(async () => { pillBusyCaptureWake.click(); });
    assert.equal(pillWakeClicks, 1);

    // Ambient Standby checking wake word -> stays standby-hearing, Checking for "Flint"…, softens Wake
    await renderPill(
      makeVoice({
        state: "listening",
        ambientStandby: true,
        ambientCheckingWake: true,
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: true, cadence: "normal" },
      }),
    );
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby-hearing");
    assert.ok(container.textContent?.includes('Checking for "Flint"…'));
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]')?.getAttribute("data-wake-busy"), "true");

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

test("E2E Ambient Dictate: speaking and pending wake-word transcription NEVER show Standing by and soften Wake without unmounting", async (t) => {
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

    // 0. Clicking Voice in Ambient Dictate starts awake (Listening · Xs, no Wake button), then sleeps cleanly to Standby
    assert.equal(latestVoice.ambientStandby, false);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "listening");
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null);

    await act(async () => {
      latestVoice.sleepAmbient();
    });
    await flushVoiceTicks(act, 3);

    // 1. Quiet Ambient Standby
    assert.equal(latestVoice.ambientStandby, true);
    assert.equal(latestVoice.ambientCapturing, false);
    assert.equal(latestVoice.ambientCheckingWake, false);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby");
    assert.ok(container.textContent?.includes("Standing by"));
    assert.ok(container.textContent?.includes('Say "Flint" or tap Wake'));
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]')?.getAttribute("data-wake-busy"), null);

    // 2. User starts talking -> VAD detects speech -> standby-hearing, NO Standing by, Wake softened (mounted)
    fakeMicByteValue = 220;
    await advanceClock(t, act, 360);
    await flushVoiceTicks(act, 2);
    assert.equal(latestVoice.heardSpeech, true);
    assert.equal(latestVoice.ambientCapturing, true);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby-hearing");
    assert.ok(getVisibleDockText(container).includes('Checking for "Flint"…'));
    assert.ok(getVisibleDockText(container).includes("Tap Wake to talk directly"));
    assert.equal(getVisibleDockText(container).includes("Standing by"), false);
    assert.equal(getVisibleDockText(container).includes("Hearing you"), false);
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]')?.getAttribute("data-wake-busy"), "true");

    // 3. User stops speaking -> silence commits clip -> /api/transcribe is in flight -> STILL standby-hearing, NO Standing by, Wake softened
    fakeMicByteValue = 128;
    await advanceClock(t, act, 2350);
    await flushVoiceTicks(act, 3);
    assert.equal(latestVoice.heardSpeech, false);
    assert.equal(latestVoice.ambientCheckingWake, true, "ambientCheckingWake must stay true while standby STT is pending");
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby-hearing");
    assert.ok(getVisibleDockText(container).includes('Checking for "Flint"…'));
    assert.ok(getVisibleDockText(container).includes("Tap Wake to talk directly"));
    assert.equal(getVisibleDockText(container).includes("Standing by"), false);
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]')?.getAttribute("data-wake-busy"), "true");

    // 4. Unaddressed chatter resolves -> cleanly returns to quiet Standby + prominent Wake button
    await act(async () => {
      resolveTranscribe("nice pull watch the patrol");
    });
    await flushVoiceTicks(act, 6);
    assert.equal(latestVoice.ambientCheckingWake, false);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby");
    assert.ok(container.textContent?.includes("Standing by"));
    assert.ok(container.textContent?.includes('Say "Flint" or tap Wake'));
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]')?.getAttribute("data-wake-busy"), null);

    // 5. Addressed command: standby-hearing (capturing) -> standby-hearing (checking) -> thinking -> speaking -> awake listening
    fakeMicByteValue = 220;
    await advanceClock(t, act, 360);
    await flushVoiceTicks(act, 2);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby-hearing");
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]')?.getAttribute("data-wake-busy"), "true");

    fakeMicByteValue = 128;
    await advanceClock(t, act, 2350);
    await flushVoiceTicks(act, 3);
    assert.equal(latestVoice.ambientCheckingWake, true);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby-hearing");
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]')?.getAttribute("data-wake-busy"), "true");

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

test("E2E Ambient Live Standby: speaking and pending standby wake check NEVER show Standing by and soften Wake without unmounting", async (t) => {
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
  let holdConnect = false;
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
      if (holdConnect) {
        await new Promise<void>((r) => {
          resolveConnect = r;
        });
      }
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

    // 0. Clicking Voice in Ambient Live connects awake immediately, then sleeps cleanly to Standby
    assert.equal(latestVoice.liveConnected, true);
    assert.equal(latestVoice.ambientStandby, false);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "listening");
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null);

    holdConnect = true;
    await act(async () => {
      latestVoice.sleepAmbient();
    });
    await flushVoiceTicks(act, 4);

    // 1. Quiet Ambient Live Standby
    assert.equal(latestVoice.ambientStandby, true);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby");
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]')?.getAttribute("data-wake-busy"), null);

    // 2. Speech starts -> standby-hearing, Wake softened (still mounted)
    fakeMicByteValue = 220;
    await advanceClock(t, act, 360);
    await flushVoiceTicks(act, 2);
    assert.equal(latestVoice.ambientCapturing, true);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby-hearing");
    assert.ok(getVisibleDockText(container).includes('Checking for "Flint"…'));
    assert.ok(getVisibleDockText(container).includes("Tap Wake to talk directly"));
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]')?.getAttribute("data-wake-busy"), "true");

    // 3. Speech ends -> pending /api/transcribe -> ambientCheckingWake stays true, Wake stays softened
    fakeMicByteValue = 128;
    await advanceClock(t, act, 2350);
    await flushVoiceTicks(act, 3);
    assert.equal(latestVoice.ambientCheckingWake, true);
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby-hearing");
    assert.ok(getVisibleDockText(container).includes('Checking for "Flint"…'));
    assert.equal(getVisibleDockText(container).includes("Standing by"), false);
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]')?.getAttribute("data-wake-busy"), "true");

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

// ─── 6. Regression (m2): ambientCheckingWake clears on 5xx transcribe failure and on stop() ───

test("m2 regression: ambientCheckingWake clears on failed 5xx standby transcribe and on stop() in both Dictate and Live standby", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;
  activeRecorders.length = 0;

  let failWith500 = true;
  let holdPending = false;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    if (url.endsWith("/api/voice/realtime/session") && method === "POST") {
      return Response.json({ sdp: "v=0\r\n", callId: "rtc_m2_live", model: "gpt-realtime-2.1-mini", voice: "marin" });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "DELETE") {
      return Response.json({ ok: true });
    }
    if (url.endsWith("/api/transcribe")) {
      if (holdPending) {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      if (failWith500) {
        return Response.json({ error: "Upstream STT unavailable" }, { status: 500 });
      }
      return Response.json({ text: "" });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  try {
    // Part A: Ambient Dictate standby 5xx failure -> ambientCheckingWake clears cleanly back to quiet standby
    win.localStorage.setItem(
      "fg:voice:prefs:v1",
      JSON.stringify({ mode: "dictate", ambientMode: true, cadence: "normal", earcons: false }),
    );
    await act(async () => {
      root.render(React.createElement(HookDockHarness, {
        liveConnectWebRtc: async (opts) => {
          const ans = await opts.sdpExchange("v=0\r\n", new AbortController().signal);
          return {
            send: () => true,
            setTrack: async () => {},
            close: () => {},
            getState: () => "connected",
            callId: ans.callId ?? null,
            maxDurationMs: 900_000,
          };
        },
        onVoice: (v) => { latestVoice = v; },
      }));
    });
    await act(async () => { await latestVoice.start(); });
    await flushVoiceTicks(act, 4);
    await act(async () => { latestVoice.sleepAmbient(); });
    await flushVoiceTicks(act, 2);

    fakeMicByteValue = 220;
    await advanceClock(t, act, 360);
    fakeMicByteValue = 128;
    await advanceClock(t, act, 2350);
    // Advance past the 200ms bounded retry delay inside transcribeWavBlob so the 5xx finishes
    await advanceClock(t, act, 300);
    await flushVoiceTicks(act, 8);
    assert.equal(latestVoice.ambientCheckingWake, false, "Dictate 5xx standby transcribe must clear ambientCheckingWake");
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby");

    // Part B: Ambient Dictate standby stop() mid-transcribe -> clears ambientCheckingWake
    holdPending = true;
    fakeMicByteValue = 220;
    await advanceClock(t, act, 360);
    fakeMicByteValue = 128;
    await advanceClock(t, act, 2350);
    await flushVoiceTicks(act, 3);
    assert.equal(latestVoice.ambientCheckingWake, true);

    await act(async () => { latestVoice.stop(); });
    await flushVoiceTicks(act, 4);
    assert.equal(latestVoice.ambientCheckingWake, false, "stop() during Dictate standby transcribe must clear ambientCheckingWake");

    // Part C: Ambient Live standby 5xx failure + stop() mid-transcribe -> both clear ambientCheckingWake
    await act(async () => { latestVoice.updatePrefs({ mode: "live" }); });
    holdPending = false;
    failWith500 = true;
    await act(async () => { await latestVoice.start(); });
    await flushVoiceTicks(act, 4);
    await act(async () => { latestVoice.sleepAmbient(); });
    await flushVoiceTicks(act, 4);

    fakeMicByteValue = 220;
    await advanceClock(t, act, 360);
    fakeMicByteValue = 128;
    await advanceClock(t, act, 2350);
    await advanceClock(t, act, 300);
    await flushVoiceTicks(act, 8);
    assert.equal(latestVoice.ambientCheckingWake, false, "Live 5xx standby transcribe must clear ambientCheckingWake");
    assert.equal(container.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode"), "standby");

    holdPending = true;
    fakeMicByteValue = 220;
    await advanceClock(t, act, 360);
    fakeMicByteValue = 128;
    await advanceClock(t, act, 2350);
    await flushVoiceTicks(act, 3);
    assert.equal(latestVoice.ambientCheckingWake, true);

    await act(async () => { latestVoice.stop(); });
    await flushVoiceTicks(act, 4);
    assert.equal(latestVoice.ambientCheckingWake, false, "stop() during Live standby transcribe must clear ambientCheckingWake");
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

// ─── 7. Single-Source Status Deduplication Invariants (VoiceOrbDock) ───

function getVisibleDockText(container: HTMLElement): string {
  const region = container.querySelector('[role="region"][aria-label="Voice chat"]');
  assert.ok(region, "Voice chat dock region must be mounted");
  const clone = region.cloneNode(true) as HTMLElement;
  clone.querySelectorAll(".sr-only").forEach((el) => el.remove());
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const t = (node.textContent ?? "").trim();
      if (t) parts.push(t);
      return;
    }
    for (const child of node.childNodes) {
      walk(child);
    }
  };
  walk(clone);
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

function countMatches(text: string, re: RegExp): number {
  return (text.match(re) ?? []).length;
}

test("VoiceOrbDock deduplicates status headlines, wake prompts, countdowns, and badges across every voice state", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  const renderDock = async (voice: ComposerVoice, agentName = "Flint") => {
    await act(async () => {
      root.render(React.createElement(VoiceOrbDock, { voice, agentName }));
    });
  };

  try {
    // 1. Ambient Dictate Standby ("Hey Flint"): "Standing by" 1x, "Hey Flint" 1x, zero duplicate ambient pill
    await renderDock(
      makeVoice({
        state: "listening",
        ambientStandby: true,
        ambientWakePhrase: "Hey Flint",
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: true, ambientWakeWord: "Hey Flint", cadence: "normal" },
      }),
    );
    let visible = getVisibleDockText(container);
    assert.equal(countMatches(visible, /Standing by/gi), 1, `Standby should appear once, got: ${visible}`);
    assert.equal(countMatches(visible, /Ambient standby/gi), 0, `Must not repeat Ambient standby, got: ${visible}`);
    assert.equal(countMatches(visible, /Hey Flint/g), 1, `Wake phrase should appear once, got: ${visible}`);
    assert.ok(visible.includes('Say "Hey Flint" or tap Wake'), `Expected concise standby hint, got: ${visible}`);
    assert.equal(container.querySelector('span[aria-label*="Ambient standby"]'), null, "Duplicate ambient pill must be removed");

    // 2. Ambient Dictate Follow-Up (10s countdown): "Listening · 10s" 1x, "Listening" 1x, "Speak naturally" 1x, queued badge preserved
    await renderDock(
      makeVoice({
        state: "listening",
        ambientStandby: false,
        ambientWakePhrase: "Hey Flint",
        ambientFollowUpRemainingSec: 10,
        pendingUpdatesCount: 2,
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: true, ambientWakeWord: "Hey Flint", cadence: "normal" },
      }),
    );
    visible = getVisibleDockText(container);
    assert.equal(countMatches(visible, /Listening · 10s/g), 1, `Countdown should appear once, got: ${visible}`);
    assert.equal(countMatches(visible, /Listening/gi), 1, `Listening should appear once, got: ${visible}`);
    assert.equal(countMatches(visible, /Speak naturally/gi), 1, `Speak naturally should appear once, got: ${visible}`);
    assert.equal(countMatches(visible, /Hey Flint/g), 0, `Follow-up should not repeat wake phrase, got: ${visible}`);
    assert.equal(container.querySelector('span[aria-label*="seconds remaining"]'), null, "Duplicate countdown pill must be removed");
    assert.ok(container.querySelector('span[aria-label="2 updates queued"]'), "Distinct queued updates badge must stay visible");

    // 3a. Ambient Standby Hearing (capturing): 'Checking for "Hey Flint"…' 1x, "Tap Wake to talk directly" 1x, "Standing by" 0x, "Hearing you" 0x, wake phrase 1x
    await renderDock(
      makeVoice({
        state: "listening",
        ambientStandby: true,
        heardSpeech: true,
        ambientCapturing: true,
        ambientWakePhrase: "Hey Flint",
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: true, ambientWakeWord: "Hey Flint", cadence: "normal" },
      }),
    );
    visible = getVisibleDockText(container);
    assert.equal(countMatches(visible, /Checking for "Hey Flint"…/g), 1, `Checking for wake phrase should appear once, got: ${visible}`);
    assert.equal(countMatches(visible, /Tap Wake to talk directly/g), 1, `Expected Tap Wake subline once, got: ${visible}`);
    assert.equal(countMatches(visible, /Standing by|Hearing you|Listening for/gi), 0, `Must not show Standing by / Hearing you / Listening for in standby-hearing, got: ${visible}`);
    assert.equal(countMatches(visible, /Hey Flint/g), 1, `Wake phrase should appear once, got: ${visible}`);

    // 3b. Ambient Standby Checking wake word: 'Checking for "Hey Flint"…' 1x, "Tap Wake to talk directly" 1x, "Standing by" 0x, wake phrase 1x
    await renderDock(
      makeVoice({
        state: "listening",
        ambientStandby: true,
        ambientCheckingWake: true,
        ambientWakePhrase: "Hey Flint",
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: true, ambientWakeWord: "Hey Flint", cadence: "normal" },
      }),
    );
    visible = getVisibleDockText(container);
    assert.equal(countMatches(visible, /Checking for "Hey Flint"…/g), 1, `Checking for wake phrase should appear once, got: ${visible}`);
    assert.equal(countMatches(visible, /Tap Wake to talk directly/g), 1, `Expected Tap Wake subline once, got: ${visible}`);
    assert.equal(countMatches(visible, /Standing by|Hearing you|Listening for/gi), 0, `Must not show Standing by / Hearing you / Listening for while checking, got: ${visible}`);
    assert.equal(countMatches(visible, /Hey Flint/g), 1, `Wake phrase should appear once, got: ${visible}`);

    // 4. Ambient Live active: "Listening…" 1x, "Live" 1x (mode switcher only), 'Say "pause" to sleep' 1x, zero duplicate ambient pill
    await renderDock(
      makeVoice({
        state: "listening",
        liveConnected: true,
        ambientStandby: false,
        ambientWakePhrase: "Hey Flint",
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "live", ambientMode: true, ambientWakeWord: "Hey Flint", cadence: "normal" },
      }),
    );
    visible = getVisibleDockText(container);
    assert.equal(countMatches(visible, /Listening/gi), 1, `Ambient Live should show Listening once, got: ${visible}`);
    assert.equal(countMatches(visible, /\bLive\b/g), 1, `Ambient Live should show Live only in mode switcher, got: ${visible}`);
    assert.equal(countMatches(visible, /Say "pause" to sleep/g), 1, `Expected concise Live ambient sleep hint, got: ${visible}`);
    assert.equal(countMatches(visible, /for standby/gi), 0, `Duplicate Live ambient badge must be removed, got: ${visible}`);

    // 5. Active Dictate Listening (normal, manual with heardSpeech, ramble paused, muted)
    await renderDock(
      makeVoice({
        state: "listening",
        heardSpeech: true,
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: false, cadence: "normal" },
      }),
    );
    visible = getVisibleDockText(container);
    assert.equal(countMatches(visible, /Listening/gi), 1, `Dictate listening should appear once, got: ${visible}`);
    assert.ok(visible.includes("Listening… pause to send"));
    assert.ok(visible.includes("Speak naturally, or type below"));

    await renderDock(
      makeVoice({
        state: "listening",
        heardSpeech: true,
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: false, cadence: "manual" },
      }),
    );
    visible = getVisibleDockText(container);
    assert.equal(countMatches(visible, /Listening/gi), 1);
    assert.equal(countMatches(visible, /tap Send/gi), 1, `Manual mode should mention tap Send once, got: ${visible}`);
    assert.equal(countMatches(visible, /Manual/gi), 1, `Manual should appear once, got: ${visible}`);

    await renderDock(
      makeVoice({
        state: "listening",
        draftPaused: true,
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: false, cadence: "normal" },
      }),
    );
    visible = getVisibleDockText(container);
    assert.equal(countMatches(visible, /Ramble paused/g), 1);
    assert.equal(countMatches(visible, /\bpaused\b/gi), 1, `Ramble paused (empty draft) must show paused once, got: ${visible}`);
    assert.equal(countMatches(visible, /Tap Resume/gi), 1, `Ramble paused (empty draft) must show Tap Resume once, got: ${visible}`);
    assert.equal(container.querySelector('[aria-label="Live verbatim draft"]'), null, "Empty paused draft must not render redundant Draft box");

    // Ramble paused WITH draft text still shows Draft preview without duplicating "Paused" badge or "Tap Resume"
    await renderDock(
      makeVoice({
        state: "listening",
        draftPaused: true,
        draftText: "deploy the staging build",
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: false, cadence: "normal" },
      }),
    );
    visible = getVisibleDockText(container);
    assert.equal(countMatches(visible, /\bpaused\b/gi), 1, `Ramble paused (with draft) must not duplicate Paused badge, got: ${visible}`);
    assert.equal(countMatches(visible, /Tap Resume/gi), 1, `Ramble paused (with draft) must show Tap Resume once, got: ${visible}`);
    assert.ok(visible.includes("deploy the staging build"));

    await renderDock(
      makeVoice({
        state: "listening",
        muted: true,
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", ambientMode: false, cadence: "normal" },
      }),
    );
    visible = getVisibleDockText(container);
    assert.equal(countMatches(visible, /Mic muted/g), 1);
    assert.equal(countMatches(visible, /Tap the mic button to resume/g), 1, `Dictate muted should use consistent resume hint, got: ${visible}`);

    // 6. Regular Live states (listening, manual, paused, muted, connecting): zero repeated status words
    await renderDock(
      makeVoice({
        state: "listening",
        liveConnected: true,
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "live", ambientMode: false, cadence: "manual" },
      }),
    );
    visible = getVisibleDockText(container);
    assert.equal(countMatches(visible, /\bLive\b/g), 1, `Live manual should show Live only in mode switcher, got: ${visible}`);
    assert.equal(countMatches(visible, /Manual/gi), 1, `Live manual should mention Manual once, got: ${visible}`);

    await renderDock(
      makeVoice({
        state: "listening",
        liveSuspended: true,
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "live", ambientMode: false, cadence: "normal" },
      }),
    );
    visible = getVisibleDockText(container);
    assert.equal(countMatches(visible, /Live paused/g), 1);
    assert.equal(countMatches(visible, /paused/gi), 1, `Live paused must not repeat paused in caption, got: ${visible}`);

    await renderDock(
      makeVoice({
        state: "listening",
        muted: true,
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "live", ambientMode: false, cadence: "normal" },
      }),
    );
    visible = getVisibleDockText(container);
    assert.equal(countMatches(visible, /Mic muted/g), 1);
    assert.equal(countMatches(visible, /muted/gi), 1, `Live muted must not repeat muted in caption, got: ${visible}`);
    assert.equal(countMatches(visible, /Tap the mic button to resume/g), 1, `Live muted should use consistent resume hint, got: ${visible}`);

    await renderDock(
      makeVoice({
        state: "connecting",
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "live", ambientMode: false, cadence: "normal" },
      }),
    );
    visible = getVisibleDockText(container);
    assert.equal(countMatches(visible, /Connecting/gi), 1, `Connecting must not repeat in caption, got: ${visible}`);
    // 8. Header declutter: no inline settings override chip, no legacy heardSpeech dot, Batch shown ONLY on streaming->batch fallback, active settings summary in Settings tooltip
    await renderDock(
      makeVoice({
        state: "listening",
        heardSpeech: true,
        ambientStandby: false,
        activeDictateEngine: "batch",
        voiceToast: "Speed 1.3×",
        pendingUpdatesCount: 1,
        customPresets: [{ id: "basalt", label: "Flint — Basalt", provider: "gemini", voice: "charon", dsp: {} }],
        sessionVerbosityOverride: "quiet",
        prefs: {
          ...DEFAULT_VOICE_PREFS,
          mode: "dictate",
          dictateEngine: "batch",
          ambientMode: true,
          cadence: "normal",
          voiceOverride: "preset:basalt",
          speechRate: 1.3,
          tonePreset: "conversational",
        },
      }),
    );
    visible = getVisibleDockText(container);
    assert.equal(container.querySelector('button[aria-label*="Voice output overrides"]'), null, "Inline settings override chip must be removed from header row");
    assert.equal(visible.includes("Flint — Basalt"), false, "Active preset summary must not clutter dock header text");
    assert.equal(visible.includes("Batch"), false, "Batch pill must be hidden during intentional Batch / Ambient use");
    assert.ok(visible.includes("Speed 1.3×"), "Actionable voiceToast badge must stay visible");
    assert.ok(container.querySelector('span[aria-label="1 update queued"]'), "Actionable queued badge must stay visible");
    // Legacy 6px accent heardSpeech dot removed (only orb + mode switcher live dot exist, never an unlabelled 1.5x1.5 header dot)
    assert.equal(container.querySelector('span.h-1\\.5.w-1\\.5:not([aria-hidden="true"])'), null, "Legacy heardSpeech dot must be removed");
    const settingsBtnWithOverrides = container.querySelector('button[aria-label="Voice settings"]') as HTMLButtonElement | null;
    assert.ok(settingsBtnWithOverrides);
    assert.equal(
      settingsBtnWithOverrides.title,
      "Voice settings — Flint — Basalt · 1.3× · Conversational · Quiet",
      "Settings gear tooltip must summarize active overrides",
    );

    // Streaming -> Batch unexpected fallback outside Ambient STILL surfaces Batch pill
    await renderDock(
      makeVoice({
        state: "listening",
        ambientStandby: false,
        activeDictateEngine: "batch",
        prefs: { ...DEFAULT_VOICE_PREFS, mode: "dictate", dictateEngine: "streaming", ambientMode: false, cadence: "normal" },
      }),
    );
    assert.ok(getVisibleDockText(container).includes("Batch"), "Batch pill must appear when Streaming falls back to Batch outside Ambient");
    const settingsBtnDefault = container.querySelector('button[aria-label="Voice settings"]') as HTMLButtonElement | null;
    assert.equal(settingsBtnDefault?.title, "Voice settings");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});
