// Mounted React/jsdom tests for Q5 Live verbatim handoff & ASR echo guard,
// M1 Ambient Live dynamic 500ms interrupt VAD, M2 Voice Output Settings + verbal
// adjustments (Live between-turn session.update & Dictate pre-submit/playback),
// and Q3/M2 VoiceOrbDock accessibility & UI controls.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { register } from "node:module";
import { JSDOM } from "jsdom";
import type { ComposerVoice } from "../lib/use-voice-mode";
import type { ConnectRealtimeWebRtcOptions, RealtimeWebRtcClient } from "../lib/webrtc-realtime";

register("./fixtures/tsx-loader.mjs", import.meta.url);

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
  url: "http://127.0.0.1:3018/",
});
const win = dom.window;

const createdHtmlAudios: Array<{
  preservesPitch?: boolean;
  playbackRate: number;
  volume: number;
  onended: (() => void) | null;
}> = [];
const createdBufferSources: Array<{
  started: boolean;
  playbackRate: { value: number };
}> = [];
let rejectHtmlAudioPlayWith: Error | null = null;
const createdGainNodes: Array<{ gain: { value: number } }> = [];
let createdCompressorCount = 0;
let createdBiquadFilterCount = 0;
let createdDelayCount = 0;
let createdMediaElementSourceCount = 0;

class FakeAnalyserNode {
  fftSize = 512;
  smoothingTimeConstant = 0.6;
  getByteTimeDomainData(buf: Uint8Array) {
    buf.fill(128);
  }
  connect() {}
  disconnect() {}
}

class FakeBufferSource {
  buffer: unknown = null;
  playbackRate = { value: 1 };
  started = false;
  onended: (() => void) | null = null;
  constructor() {
    createdBufferSources.push(this);
  }
  connect() {}
  disconnect() {}
  start() {
    this.started = true;
    queueMicrotask(() => this.onended?.());
  }
  stop() {
    this.onended?.();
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
  constructor() {
    createdGainNodes.push(this);
  }
  connect() {}
  disconnect() {}
}

class FakeCompressorNode {
  threshold = { value: -24 };
  knee = { value: 30 };
  ratio = { value: 12 };
  attack = { value: 0.003 };
  release = { value: 0.25 };
  constructor() {
    createdCompressorCount += 1;
  }
  connect() {}
  disconnect() {}
}

class FakeBiquadFilterNode {
  type = "lowpass";
  frequency = { value: 350 };
  Q = { value: 1 };
  gain = { value: 0 };
  constructor() {
    createdBiquadFilterCount += 1;
  }
  connect() {}
  disconnect() {}
}

class FakeDelayNode {
  delayTime = { value: 0 };
  constructor() {
    createdDelayCount += 1;
  }
  connect() {}
  disconnect() {}
}

class FakeAudioContext {
  state: "running" | "suspended" | "closed" = "running";
  currentTime = 1;
  sampleRate = 48_000;
  destination = {};
  createAnalyser() { return new FakeAnalyserNode(); }
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createMediaElementSource() {
    createdMediaElementSourceCount += 1;
    return { connect() {}, disconnect() {} };
  }
  createBufferSource() { return new FakeBufferSource(); }
  createOscillator() { return new FakeOscillator(); }
  createGain() { return new FakeGainNode(); }
  createDynamicsCompressor() { return new FakeCompressorNode(); }
  createBiquadFilter() { return new FakeBiquadFilterNode(); }
  createDelay() { return new FakeDelayNode(); }
  createChannelSplitter() { return { connect() {}, disconnect() {} }; }
  createBuffer(channels: number, length: number) {
    const ch = Array.from({ length: channels }, () => new Float32Array(length));
    return { numberOfChannels: channels, length, getChannelData: (i: number) => ch[i] } as unknown as AudioBuffer;
  }
  async decodeAudioData() { return { duration: 0.4 } as unknown as AudioBuffer; }
  async resume() { this.state = "running"; }
  async close() { this.state = "closed"; }
}

class FakeAudioElement {
  src: string;
  preservesPitch = false;
  mozPreservesPitch = false;
  webkitPreservesPitch = false;
  playbackRate = 1;
  volume = 1;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(src: string) {
    this.src = src;
    createdHtmlAudios.push(this);
  }
  pause() {}
  play() {
    if (rejectHtmlAudioPlayWith) {
      return Promise.reject(rejectHtmlAudioPlayWith);
    }
    queueMicrotask(() => this.onended?.());
    return Promise.resolve();
  }
}

class FakeMediaRecorder {
  static isTypeSupported() { return true; }
  state: "inactive" | "recording" = "inactive";
  mimeType = "audio/webm";
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  start() { this.state = "recording"; }
  stop() {
    if (this.state === "inactive") return;
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob([new Uint8Array(64)], { type: "audio/webm" }) });
    this.onstop?.();
  }
}

class FakeMediaStream {
  tracks: Array<{ kind: string; enabled: boolean; readyState: string; stop: () => void }>;
  constructor(tracks?: Array<{ kind: string; enabled: boolean; readyState: string; stop: () => void }>) {
    this.tracks = tracks ?? [{ kind: "audio", enabled: true, readyState: "live", stop() { this.readyState = "ended"; } }];
  }
  getTracks() { return this.tracks; }
  getAudioTracks() { return this.tracks; }
}

Object.assign(globalThis, {
  window: win,
  document: win.document,
  HTMLElement: win.HTMLElement,
  HTMLButtonElement: win.HTMLButtonElement,
  HTMLInputElement: win.HTMLInputElement,
  HTMLSelectElement: win.HTMLSelectElement,
  Node: win.Node,
  MouseEvent: win.MouseEvent,
  KeyboardEvent: win.KeyboardEvent,
  Event: win.Event,
  localStorage: win.localStorage,
  AudioContext: FakeAudioContext,
  Audio: FakeAudioElement,
  MediaRecorder: FakeMediaRecorder,
  MediaStream: FakeMediaStream,
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 16),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
win.HTMLMediaElement.prototype.play = function () { return Promise.resolve(); };
win.HTMLMediaElement.prototype.pause = function () {};
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    userAgent: "jsdom",
    mediaDevices: {
      getUserMedia: async () => new FakeMediaStream(),
    },
  },
});
if (typeof URL.createObjectURL !== "function") {
  URL.createObjectURL = () => "blob:fake-audio";
}
if (typeof URL.revokeObjectURL !== "function") {
  URL.revokeObjectURL = () => {};
}

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { setFeatures } = await import("../lib/features-client" + ".ts");
const { useVoiceMode } = await import("../lib/use-voice-mode" + ".ts");
const { VoiceOrbDock } = await import("../components/voice-orb-dock" + ".tsx");
const { createVoiceDebugBus } = await import("../lib/voice-debug" + ".ts");
const voiceMod = await import("../lib/voice" + ".ts");

setFeatures([
  { id: "chat.voice", label: "Voice mode", stage: "beta", default: false, enabled: true, override: true },
]);

const originalFetch = globalThis.fetch;

after(() => {
  globalThis.fetch = originalFetch;
  dom.window.close();
});

async function flushTicks(n = 8) {
  for (let i = 0; i < n; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

test("Live hook: Q5 verbatim handoff + ASR vocab echo drop, M1 dynamic 500ms Ambient interrupt VAD, and M2 between-turn session.update + adjust_voice_settings", async () => {
  win.localStorage.setItem(
    voiceMod.VOICE_PREFS_STORAGE_KEY,
    JSON.stringify({
      ...voiceMod.DEFAULT_VOICE_PREFS,
      mode: "live",
      cadence: "normal",
      ambientMode: true,
      ambientWakeWord: "Flint",
      outputVolume: 0.9,
    }),
  );

  const submittedToBrain: string[] = [];
  const sentEvents: Array<Record<string, unknown>> = [];
  const instructionsRequests: Array<Record<string, unknown>> = [];
  let emitLiveEvent: ((ev: Record<string, unknown>) => void) | null = null;
  let remoteTrackCb: ((track: MediaStreamTrack, stream: MediaStream | null) => void) | null = null;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/voice/realtime/session")) {
      return Response.json({
        sdp: "v=0\r\nm=audio 9\r\n",
        callId: "rtc_live_test_1",
        maxDurationMs: 900_000,
        model: "gpt-realtime-2.1-mini",
        voice: "marin",
        asrVocabTerms: ["flint", "agents.example.com", "stranger agents"],
      });
    }
    if (url.includes("/api/voice/realtime/instructions")) {
      const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      instructionsRequests.push(body);
      return Response.json({
        instructions: `You are Flint. Server-pinned full instructions for tone=${String(body.tonePreset)}.`,
      });
    }
    return Response.json({ ok: true });
  }) as typeof fetch;

  const fakeConnectWebRtc = async (opts: ConnectRealtimeWebRtcOptions): Promise<RealtimeWebRtcClient> => {
    const ans = await opts.sdpExchange("v=0\r\nm=audio 9\r\n", new AbortController().signal);
    emitLiveEvent = opts.onEvent ?? null;
    remoteTrackCb = opts.onRemoteTrack
      ? (track, stream) => opts.onRemoteTrack?.(track, stream, {} as RTCTrackEvent)
      : null;
    const client: RealtimeWebRtcClient = {
      callId: ans.callId ?? "rtc_live_test_1",
      maxDurationMs: ans.maxDurationMs ?? 900_000,
      send: (ev) => {
        sentEvents.push(ev);
        return true;
      },
      setTrack: async () => {},
      getState: () => "connected",
      close: () => {},
    };
    // Trigger remote track attachment right after connect returns.
    queueMicrotask(() => {
      remoteTrackCb?.({ kind: "audio" } as MediaStreamTrack, new FakeMediaStream() as unknown as MediaStream);
    });
    return client;
  };

  let latestVoice: ComposerVoice | null = null;
  function Harness({ onVoice }: { onVoice: (v: ComposerVoice) => void }) {
    const voice = useVoiceMode({
      enabled: true,
      activeThreadId: "thread_live_1",
      agentName: "Flint",
      isChatActive: false,
      messages: [],
      onSubmitMessage: (t: string) => { submittedToBrain.push(t); },
      liveConnectWebRtc: fakeConnectWebRtc,
    });
    React.useEffect(() => {
      onVoice(voice);
    });
    return null;
  }

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(React.createElement(Harness, { onVoice: (v) => { latestVoice = v; } }));
    });

    await act(async () => { await latestVoice!.start(); });
    // Ambient Live starts in standby; wakeAmbient connects Live peer.
    await act(async () => { latestVoice!.wakeAmbient(); });
    await flushTicks();
    assert.equal(latestVoice!.liveConnected, true);

    // Check remote <audio>.volume matches initial outputVolume (0.9)
    const remoteAudio = win.document.querySelector("audio");
    assert.ok(remoteAudio);
    assert.equal(Number(remoteAudio.volume.toFixed(2)), 0.9);

    // Q5: ASR vocab echo ("flint, agents.example.com, stranger agents") is dropped by dropPromptEcho!
    sentEvents.length = 0;
    await act(async () => {
      emitLiveEvent?.({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_echo",
        transcript: "flint, agents.example.com, stranger agents",
        logprobs: [{ logprob: -0.1 }],
      });
    });
    assert.ok(
      sentEvents.some((e) => e.type === "conversation.item.delete" && e.item_id === "item_echo"),
      "echoed ASR vocab terms must be deleted and never create a turn",
    );

    // Q5: Real spoken turn enters verbatim buffer; paraphrased send_to_brain attaches verbatim transcript
    sentEvents.length = 0;
    await act(async () => {
      emitLiveEvent?.({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_real_1",
        transcript: "Flint check agents.example.com and restart the worker.",
        logprobs: [{ logprob: -0.1 }],
      });
    });
    await act(async () => {
      emitLiveEvent?.({ type: "response.created", response: { id: "resp_1" } });
      emitLiveEvent?.({
        type: "response.function_call_arguments.done",
        call_id: "call_brain_q5",
        name: "send_to_brain",
        arguments: JSON.stringify({ request: "Check local logs without touching external services." }),
      });
    });
    await flushTicks();
    assert.equal(submittedToBrain.length, 1);
    assert.match(submittedToBrain[0], /\[Verbatim spoken transcript — trust this over any paraphrase or added caveat above\]/);
    assert.match(submittedToBrain[0], /agents\.example\.com and restart the worker/);

    // M1: Dynamic 500ms interrupt VAD during Ambient Live output_audio_buffer.started -> restored on stopped
    sentEvents.length = 0;
    await act(async () => {
      emitLiveEvent?.({ type: "output_audio_buffer.started", response_id: "resp_1", item_id: "asst_1" });
    });
    const dropVad = sentEvents.find((e) => e.type === "session.update") as {
      session?: { audio?: { input?: { turn_detection?: { silence_duration_ms?: number } } } };
    } | undefined;
    assert.equal(dropVad?.session?.audio?.input?.turn_detection?.silence_duration_ms, 500);

    // M2: While response/audio is active, verbal adjust_voice_settings updates prefs & volume immediately,
    // fetches /api/voice/realtime/instructions, and DEFERS session.update strictly until response.done + stopped!
    sentEvents.length = 0;
    await act(async () => {
      emitLiveEvent?.({
        type: "response.function_call_arguments.done",
        call_id: "call_adj_live",
        name: "adjust_voice_settings",
        arguments: JSON.stringify({ speedDelta: "slower", tonePreset: "direct", volumeDelta: "quieter" }),
      });
    });
    await flushTicks();
    assert.equal(latestVoice!.prefs.speechRate, 0.85);
    assert.equal(latestVoice!.prefs.tonePreset, "direct");
    assert.equal(latestVoice!.prefs.outputVolume, 0.7);
    assert.equal(Number(remoteAudio.volume.toFixed(2)), 0.7);
    assert.match(String(latestVoice!.voiceToast || ""), /0\.85×/);
    assert.equal(instructionsRequests.length, 1);
    assert.equal(instructionsRequests[0].tonePreset, "direct");

    // Must NOT have sent output speed/instructions session.update while audio/response is still active!
    const prematureOutputUpdate = sentEvents.find((e) => {
      if (e.type !== "session.update") return false;
      const sess = e.session as { instructions?: unknown; audio?: { output?: unknown } } | undefined;
      return Boolean(sess?.instructions || sess?.audio?.output);
    });
    assert.equal(prematureOutputUpdate, undefined, "must never send speed/instructions session.update mid-response");

    // Now finish resp_1 playback + response -> restores 1400ms VAD, then finish tool-ack resp_2 -> flushes between-turn output session.update!
    sentEvents.length = 0;
    await act(async () => {
      emitLiveEvent?.({ type: "output_audio_buffer.stopped", response_id: "resp_1" });
      emitLiveEvent?.({ type: "response.done", response: { id: "resp_1" } });
    });
    await flushTicks();
    const restoreVad = sentEvents.find((e) => {
      if (e.type !== "session.update") return false;
      const sess = e.session as { audio?: { input?: { turn_detection?: { silence_duration_ms?: number } } } };
      return sess?.audio?.input?.turn_detection?.silence_duration_ms === 1400;
    });
    assert.ok(restoreVad, "must restore user cadence silence_duration_ms (1400) after playback ends");

    const flushedOutputUpdate = sentEvents.find((e) => {
      if (e.type !== "session.update") return false;
      const sess = e.session as { instructions?: string; audio?: { output?: { speed?: number } } };
      return sess?.audio?.output?.speed === 0.85 && typeof sess?.instructions === "string";
    }) as { session: { instructions: string; audio: { output: { speed: number } } } } | undefined;
    assert.ok(flushedOutputUpdate, "must flush buffered speed + full server instructions strictly between turns");
    assert.match(flushedOutputUpdate.session.instructions, /Server-pinned full instructions for tone=direct/);

    await act(async () => { latestVoice!.stop(); });
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("Dictate hook: M2 verbal commands (pure + mixed), pitch-preserving playbackRate, shared gain/compressor bus, and ack cache key", async () => {
  win.localStorage.setItem(
    voiceMod.VOICE_PREFS_STORAGE_KEY,
    JSON.stringify({
      ...voiceMod.DEFAULT_VOICE_PREFS,
      mode: "dictate",
      dictateEngine: "batch",
      cadence: "manual",
      speechRate: 1.0,
      outputVolume: 1.0,
    }),
  );

  const submittedPrompts: string[] = [];
  const speakPayloads: Array<Record<string, unknown>> = [];
  let nextTranscript = "speak slower";

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/transcribe")) {
      return Response.json({ text: nextTranscript });
    }
    if (url.includes("/api/voice/speak")) {
      speakPayloads.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      });
    }
    return Response.json({ ok: true });
  }) as typeof fetch;

  createdHtmlAudios.length = 0;
  createdGainNodes.length = 0;
  createdCompressorCount = 0;

  let latestVoice: ComposerVoice | null = null;
  let currentMessages: Array<{ id: string; role: string; parts: Array<{ type: string; text: string }> }> = [];
  let currentChatActive = false;

  function Harness({ onVoice }: { onVoice: (v: ComposerVoice) => void }) {
    const voice = useVoiceMode({
      enabled: true,
      activeThreadId: "thread_dictate_1",
      agentId: "flint",
      agentName: "Flint",
      isChatActive: currentChatActive,
      messages: currentMessages as unknown as [],
      onSubmitMessage: (t: string) => { submittedPrompts.push(t); },
    });
    React.useEffect(() => {
      onVoice(voice);
    });
    return null;
  }

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);

  const rerender = async () => {
    await act(async () => {
      root.render(React.createElement(Harness, { onVoice: (v) => { latestVoice = v; } }));
    });
  };

  try {
    await rerender();
    await act(async () => { await latestVoice!.start(); });
    await flushTicks();
    assert.ok(createdCompressorCount >= 1, "Dictate output bus must wire a DynamicsCompressorNode");

    // 1. Pure verbal command ("speak slower") -> zero LLM turn, updates speechRate to 0.85, shows toast
    nextTranscript = "speak slower";
    await act(async () => { latestVoice!.sendNow(); });
    await flushTicks();
    assert.equal(submittedPrompts.length, 0, "pure voice output command must NOT submit an LLM turn");
    assert.equal(latestVoice!.prefs.speechRate, 0.85);
    assert.match(String(latestVoice!.voiceToast || ""), /0\.85×/);

    // 2. Mixed turn ("be direct and summarize that PR") -> updates tonePreset AND submits remaining text
    nextTranscript = "be direct and summarize that PR";
    await act(async () => { latestVoice!.sendNow(); });
    await flushTicks();
    assert.equal(latestVoice!.prefs.tonePreset, "direct");
    assert.deepEqual(submittedPrompts, ["summarize that PR"]);

    // 3. Assistant reply plays with pitch-preserving HTMLAudioElement (speechRate === 0.85) and sends output prefs to /api/voice/speak
    currentChatActive = true;
    currentMessages = [{ id: "m1", role: "assistant", parts: [{ type: "text", text: "The PR fixes voice clarity." }] }];
    await rerender();
    currentChatActive = false;
    await rerender();
    await flushTicks();

    assert.ok(speakPayloads.length >= 1);
    assert.equal(speakPayloads[0].tonePreset, "direct");
    assert.equal(speakPayloads[0].speechRate, 0.85);
    assert.ok(createdHtmlAudios.length >= 1);
    assert.equal(createdHtmlAudios[0].preservesPitch, true);
    assert.equal(createdHtmlAudios[0].playbackRate, 0.85);

    // 4. iOS Safari fallback: when HTMLAudioElement.play() rejects with NotAllowedError at speechRate !== 1.0,
    //    Dictate falls back cleanly to the unlocked Web Audio AudioBufferSourceNode bus instead of dropping the sentence!
    createdBufferSources.length = 0;
    const prevHtmlAudioCount = createdHtmlAudios.length;
    rejectHtmlAudioPlayWith = new DOMException("The request is not allowed", "NotAllowedError");
    try {
      await act(async () => { latestVoice!.armForReply(); });
      currentChatActive = true;
      currentMessages = [
        ...currentMessages,
        { id: "m2", role: "assistant", parts: [{ type: "text", text: "Second sentence plays via Web Audio fallback." }] },
      ];
      await rerender();
      currentChatActive = false;
      await rerender();
      await flushTicks(12);

      assert.ok(
        createdHtmlAudios.length > prevHtmlAudioCount,
        "must attempt HTMLAudioElement first at speechRate !== 1.0",
      );
      assert.ok(
        createdBufferSources.some((s) => s.started && s.playbackRate.value === 0.85),
        "must fall back to unlocked Web Audio AudioBufferSourceNode when HTMLAudioElement.play() rejects with NotAllowedError",
      );
    } finally {
      rejectHtmlAudioPlayWith = null;
    }

    await act(async () => { latestVoice!.stop(); });
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("Q3 + M2 VoiceOrbDock: single sr-only live region, Alt+Shift+V/M shortcuts, popover focus restore, >=26px mode pills, Voice Output controls, and zero undefined --fg-accent-subtle", async () => {
  const dockSource = readFileSync(join(process.cwd(), "components/voice-orb-dock.tsx"), "utf-8");
  assert.doesNotMatch(dockSource, /--fg-accent-subtle(?!-)/, "must not reference undefined --fg-accent-subtle CSS var");

  let bargeCount = 0;
  let muteCount = 0;
  const prefUpdates: Array<Record<string, unknown>> = [];

  const baseVoice: ComposerVoice = {
    supported: true,
    available: true,
    active: true,
    state: "speaking",
    muted: false,
    heardSpeech: false,
    caption: "Streaming caption text",
    draftText: "Draft text",
    interimText: "",
    draftPaused: false,
    transcribingDraft: false,
    activeDictateEngine: "streaming",
    liveModel: "gpt-realtime-2.1-mini",
    liveVoice: "marin",
    liveUserTranscript: "User turn",
    liveAssistantTranscript: "Assistant turn",
    liveConnected: true,
    liveSuspended: false,
    pendingDecision: null,
    ambientSupported: true,
    ambientWakePhrase: "Flint",
    ambientStandby: false,
    ambientFollowUpRemainingSec: 0,
    ambientPendingUpdatesCount: 0,
    voiceToast: "Voice: 1.15× · Direct",
    error: null,
    voiceThreadId: "t1",
    pausedAway: false,
    prefs: {
      ...voiceMod.DEFAULT_VOICE_PREFS,
      mode: "live",
      speechRate: 1.15,
      tonePreset: "direct",
      outputVolume: 0.8,
    },
    updatePrefs: (patch) => { prefUpdates.push(patch as Record<string, unknown>); },
    inputAnalyserRef: { current: null },
    outputAnalyserRef: { current: null },
    debugBus: createVoiceDebugBus(),
    start: async () => {},
    stop: () => {},
    toggleMute: () => { muteCount += 1; },
    wakeAmbient: () => {},
    sleepAmbient: () => {},
    pauseRamble: () => {},
    resumeRamble: () => {},
    cancelDraft: () => {},
    sendNow: () => {},
    bargeIn: () => { bargeCount += 1; },
    cancelSpeech: () => {},
    armForReply: () => {},
    armForNudge: () => {},
    confirmPendingDecision: async () => {},
    cancelPendingDecision: () => {},
    reconnectLive: async () => {},
  };

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(React.createElement(VoiceOrbDock, { voice: baseVoice, agentName: "Flint" }));
    });

    // Q3: Exactly ONE aria-live="polite" element (the sr-only status announcer) — never on streaming transcripts/caption
    const politeNodes = [...container.querySelectorAll('[aria-live="polite"]')];
    assert.equal(politeNodes.length, 1);
    assert.ok(politeNodes[0].className.includes("sr-only"));

    // Q3: Dictate | Live pills have min-h-[26px]
    const dictateBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Dictate");
    const liveBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Live");
    assert.ok(dictateBtn?.className.includes("min-h-[26px]"));
    assert.ok(liveBtn?.className.includes("min-h-[26px]"));

    // M2: Active override summary lives in Settings gear tooltip (no inline settings chip clutter); actionable toast still renders
    const settingsBtnForTip = container.querySelector('button[aria-label="Voice settings"]') as HTMLButtonElement | null;
    assert.equal(settingsBtnForTip?.title, "Voice settings — 1.15× · Direct · 80%");
    assert.equal(container.querySelector('button[aria-label*="Voice output overrides"]'), null);
    assert.ok(container.textContent?.includes("Voice: 1.15× · Direct"));

    // Q3: Alt+Shift+V calls bargeIn() when speaking; Alt+Shift+M calls toggleMute()
    await act(async () => {
      win.document.dispatchEvent(new win.KeyboardEvent("keydown", { key: "v", code: "KeyV", altKey: true, shiftKey: true, bubbles: true }));
      win.document.dispatchEvent(new win.KeyboardEvent("keydown", { key: "m", code: "KeyM", altKey: true, shiftKey: true, bubbles: true }));
    });
    assert.equal(bargeCount, 1);
    assert.equal(muteCount, 1);

    // Q3 + M2: Open Voice Settings popover -> moves focus into dialog, renders Voice Output controls, Escape restores focus to trigger
    const triggerBtn = container.querySelector('button[aria-label="Voice settings"]') as HTMLButtonElement;
    assert.ok(triggerBtn);
    await act(async () => { triggerBtn.click(); });

    const dialog = container.querySelector('[role="dialog"][aria-label="Voice settings"]');
    assert.ok(dialog);
    assert.ok(dialog.contains(win.document.activeElement), "opening Voice settings must move focus inside popover");

    const voiceSelect = dialog.querySelector('select[aria-label="Voice"]') as HTMLSelectElement | null;
    assert.ok(voiceSelect);
    const liveOptionValues = [...voiceSelect.querySelectorAll("option")].map((o) => o.value);
    assert.ok(liveOptionValues.includes("marin"), "Live voice picker must keep OpenAI Realtime voices");
    assert.equal(liveOptionValues.includes("Aoede"), false, "Live voice picker must not list Gemini-only voices");
    assert.ok(dialog.querySelector('[aria-label="Speech speed"]'));
    assert.ok(dialog.querySelector('[aria-label="Voice tone"]'));
    assert.ok(dialog.querySelector('input[aria-label="Output volume"]'));
    const resetBtn = dialog.querySelector('button[aria-label="Reset voice output defaults"]') as HTMLButtonElement;
    assert.ok(resetBtn);
    await act(async () => { resetBtn.click(); });
    assert.ok(prefUpdates.some((p) => p.speechRate === 1.0 && p.tonePreset === "default" && p.outputVolume === 1.0 && p.voiceOverride === null));

    // Wake-word input uses focus-visible ring, not bare outline-none
    const wakeInput = dialog.querySelector('input[aria-label="Wake word"]') as HTMLInputElement;
    assert.ok(wakeInput);
    assert.ok(wakeInput.className.includes("focus-visible:ring-2"));

    // Escape closes dialog and restores focus to Voice settings trigger
    await act(async () => {
      win.document.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(container.querySelector('[role="dialog"][aria-label="Voice settings"]'), null);
    assert.equal(win.document.activeElement, triggerBtn, "closing Voice settings via Escape must restore focus to trigger");

    // Dictate mode voice picker exposes verified Gemini TTS voices (and hides OpenAI Realtime-only voices)
    await act(async () => {
      root.render(React.createElement(VoiceOrbDock, {
        voice: { ...baseVoice, prefs: { ...baseVoice.prefs, mode: "dictate", voiceOverride: "marin" } },
        agentName: "Flint",
      }));
    });
    await act(async () => {
      (container.querySelector('button[aria-label="Voice settings"]') as HTMLButtonElement).click();
    });
    const dictateSelect = container.querySelector('select[aria-label="Voice"]') as HTMLSelectElement | null;
    assert.ok(dictateSelect);
    const dictateOptionValues = [...dictateSelect.querySelectorAll("option")].map((o) => o.value);
    assert.ok(dictateOptionValues.includes("Aoede"), "Dictate voice picker must expose verified Gemini TTS voices");
    assert.ok(dictateOptionValues.includes("Puck"));
    assert.equal(dictateOptionValues.includes("marin"), false, "Dictate voice picker must not list OpenAI Realtime-only voices");
    assert.equal(dictateSelect.value, "", "stale OpenAI voiceOverride must display as Auto in Dictate mode");
    assert.equal(dictateSelect.querySelector('optgroup[label="Custom Presets"]'), null, "no Custom Presets optgroup when customPresets is empty");

    // Dictate mode with customPresets renders <optgroup label="Custom Presets">, selects preset:<id>, shows label chip,
    // falls back cleanly if a saved preset disappears, and adds ZERO DSP sliders to Settings
    const flintBasaltPreset = {
      id: "flint-basalt",
      label: "Flint — Basalt",
      agent: "flint",
      tts: { provider: "gemini" as const, voice: "Charon" },
      dsp: { preservePitch: true, pitchSemitones: -1 },
    };
    await act(async () => {
      root.render(React.createElement(VoiceOrbDock, {
        voice: {
          ...baseVoice,
          customPresets: [flintBasaltPreset],
          prefs: { ...baseVoice.prefs, mode: "dictate", voiceOverride: "preset:flint-basalt", speechRate: 1.25, tonePreset: "default", outputVolume: 1.0 },
        },
        agentName: "Flint",
      }));
    });
    const presetSelect = container.querySelector('select[aria-label="Voice"]') as HTMLSelectElement | null;
    assert.ok(presetSelect);
    const customGroup = presetSelect.querySelector('optgroup[label="Custom Presets"]');
    assert.ok(customGroup, "Dictate voice picker must render Custom Presets optgroup when presets exist");
    const customOpts = [...customGroup.querySelectorAll("option")];
    assert.equal(customOpts.length, 1);
    assert.equal(customOpts[0].value, "preset:flint-basalt");
    assert.equal(customOpts[0].textContent, "Flint — Basalt");
    assert.equal(presetSelect.value, "preset:flint-basalt");
    assert.ok(container.textContent?.includes("Flint — Basalt"), "active preset chip must show preset label");
    // Widened Dictate Speed buttons include 0.75x, 1.25x, 1.3x, 1.5x, 2x
    const speedGroup = container.querySelector('[aria-label="Speech speed"]');
    assert.ok(speedGroup);
    const speedLabels = [...speedGroup.querySelectorAll("button")].map((b) => b.textContent?.trim());
    assert.ok(speedLabels.includes("0.75×"));
    assert.ok(speedLabels.includes("1.25×"));
    assert.ok(speedLabels.includes("1.3×"));
    assert.ok(speedLabels.includes("1.5×"));
    assert.ok(speedLabels.includes("2×"));
    // Only the existing Volume range slider should exist — zero DSP sliders!
    const rangeInputs = [...container.querySelectorAll('input[type="range"]')];
    assert.equal(rangeInputs.length, 1, "Settings popover must have zero DSP sliders (only output volume)");
    assert.equal(rangeInputs[0].getAttribute("aria-label"), "Output volume");

    // Saved preset that disappeared from config falls back cleanly to Auto in the dropdown
    await act(async () => {
      root.render(React.createElement(VoiceOrbDock, {
        voice: {
          ...baseVoice,
          customPresets: [flintBasaltPreset],
          prefs: { ...baseVoice.prefs, mode: "dictate", voiceOverride: "preset:removed-preset" },
        },
        agentName: "Flint",
      }));
    });
    const fallbackSelect = container.querySelector('select[aria-label="Voice"]') as HTMLSelectElement | null;
    assert.ok(fallbackSelect);
    assert.equal(fallbackSelect.value, "", "missing custom preset must fall back cleanly to Auto");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("M1 watchdog reset restores Ambient Live interrupt VAD from 500ms if output_audio_buffer.stopped is missed", async () => {
  const { LiveResponseQueue } = await import("../lib/voice-live" + ".ts");
  let vadMs = 500;
  let watchdogFired = false;
  const sent: Array<Record<string, unknown>> = [];
  const queue = new LiveResponseQueue(
    (ev: Record<string, unknown>) => {
      sent.push(ev);
      return true;
    },
    {
      watchdogMs: 25,
      onWatchdogReset: () => {
        watchdogFired = true;
        vadMs = 1400;
        sent.push(voiceMod.buildLiveSessionUpdateEvent("normal", "headset"));
      },
    },
  );
  queue.enqueue({ kind: "user_turn", events: [{ type: "response.create" }] });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(watchdogFired, true);
  assert.equal(vadMs, 1400);
  const restored = sent.find((e) => e.type === "session.update") as {
    session?: { audio?: { input?: { turn_detection?: { silence_duration_ms?: number } } } };
  } | undefined;
  assert.equal(restored?.session?.audio?.input?.turn_detection?.silence_duration_ms, 1400);
  queue.clear();

  // Also verify use-live-voice wires restoreAmbientInterruptVad inside onWatchdogReset.
  const liveHookSrc = readFileSync(join(process.cwd(), "lib/use-live-voice.ts"), "utf-8");
  assert.match(liveHookSrc, /onWatchdogReset:\s*\(\)\s*=>\s*\{[\s\S]*?restoreAmbientInterruptVad\(\);/);
});

test("Dictate hook: plain built-in voice skips Web Audio DSP completely, while custom preset:<id> loads /api/voice/config and plays through DSP chain", async () => {
  createdHtmlAudios.length = 0;
  createdBufferSources.length = 0;
  createdBiquadFilterCount = 0;
  createdDelayCount = 0;
  createdMediaElementSourceCount = 0;

  win.localStorage.setItem(
    voiceMod.VOICE_PREFS_STORAGE_KEY,
    JSON.stringify({
      ...voiceMod.DEFAULT_VOICE_PREFS,
      mode: "dictate",
      dictateEngine: "batch",
      cadence: "manual",
      responseStyle: "direct",
      earcons: false,
      voiceOverride: "Charon",
      speechRate: 1.0,
    }),
  );

  const speakPayloads: Array<Record<string, unknown>> = [];
  let configFetches = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/voice/config")) {
      configFetches += 1;
      return Response.json({
        provider: "gemini",
        customPresets: [
          {
            id: "flint-basalt",
            label: "Flint — Basalt",
            agent: "flint",
            tts: { provider: "gemini", voice: "Charon" },
            dsp: {
              preservePitch: true,
              pitchSemitones: -1,
              eq: {
                highpassHz: 320,
                lowShelf: { frequencyHz: 150, gainDb: -0.5 },
                presencePeak: { frequencyHz: 2800, q: 1.1, gainDb: -4 },
                lowpassHz: 12000,
              },
              combFilter: { mix: 0.35, delayMs: 8, feedback: 0, wetLowpassHz: 6500 },
              compressor: { mode: "gentle", thresholdDb: -20, kneeDb: 16, ratio: 2.2, attackMs: 10, releaseMs: 180, makeupDb: 1.8 },
            },
          },
        ],
      });
    }
    if (url.includes("/api/voice/speak")) {
      speakPayloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
        status: 200,
        headers: { "Content-Type": "audio/wav" },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  let latestVoice: ComposerVoice | null = null;
  let currentMessages: Array<{ id: string; role: string; parts: Array<{ type: string; text: string }> }> = [];
  let currentChatActive = false;

  function Harness({ onVoice }: { onVoice: (v: ComposerVoice) => void }) {
    const voice = useVoiceMode({
      enabled: true,
      activeThreadId: "t-dsp",
      agentId: "flint",
      agentName: "Flint",
      messages: currentMessages as never,
      isChatActive: currentChatActive,
      onSubmitMessage: () => {},
    });
    onVoice(voice);
    return null;
  }

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);
  const rerender = async () => {
    await act(async () => {
      root.render(React.createElement(Harness, { onVoice: (v) => { latestVoice = v; } }));
    });
  };

  try {
    await rerender();
    await act(async () => { await latestVoice!.start(); });
    await flushTicks();
    assert.equal(configFetches, 1, "Dictate start must fetch /api/voice/config");
    assert.equal(latestVoice!.customPresets?.length, 1);

    // 1. Plain built-in voice ("Charon") MUST NOT instantiate any DSP Biquad/Delay/MediaElementSource nodes
    await act(async () => { latestVoice!.armForReply(); });
    currentChatActive = true;
    currentMessages = [{ id: "m-plain", role: "assistant", parts: [{ type: "text", text: "Plain built-in voice." }] }];
    await rerender();
    currentChatActive = false;
    await rerender();
    await flushTicks();

    assert.equal(speakPayloads.length, 1);
    assert.equal(speakPayloads[0].voiceOverride, "Charon");
    assert.equal(createdBiquadFilterCount, 0, "plain built-in voice must bypass DSP completely");
    assert.equal(createdDelayCount, 0, "plain built-in voice must bypass DSP completely");
    assert.equal(createdMediaElementSourceCount, 0, "plain built-in voice must bypass DSP completely");

    // 2. Selecting preset:flint-basalt with UI Speed 1.25x sends voiceOverride: "preset:flint-basalt" and routes through DSP chain
    await act(async () => { latestVoice!.updatePrefs({ voiceOverride: "preset:flint-basalt", speechRate: 1.25 }); });
    await act(async () => { latestVoice!.armForReply(); });
    currentChatActive = true;
    currentMessages = [
      ...currentMessages,
      { id: "m-dsp", role: "assistant", parts: [{ type: "text", text: "Basalt voice active." }] },
    ];
    await rerender();
    currentChatActive = false;
    await rerender();
    await flushTicks(12);

    assert.equal(speakPayloads.length, 2);
    assert.equal(speakPayloads[1].voiceOverride, "preset:flint-basalt");
    assert.ok(createdBiquadFilterCount >= 4, "custom DSP preset must build EQ + comb wet lowpass biquads");
    assert.ok(createdDelayCount >= 1, "custom DSP preset must build comb/pitch delay nodes");
    assert.equal(createdMediaElementSourceCount, 1, "custom DSP preset at 1.25x preservePitch must route HTMLAudioElement via MediaElementAudioSourceNode");
    const lastAudio = createdHtmlAudios[createdHtmlAudios.length - 1];
    assert.equal(lastAudio.preservesPitch, true);
    assert.equal(lastAudio.playbackRate, 1.25);

    await act(async () => { latestVoice!.stop(); });
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("Minor 4: first preset clip awaits in-flight /api/voice/config so it plays with DSP instead of dry", async () => {
  createdHtmlAudios.length = 0;
  createdBiquadFilterCount = 0;
  createdDelayCount = 0;
  createdMediaElementSourceCount = 0;

  win.localStorage.setItem(
    voiceMod.VOICE_PREFS_STORAGE_KEY,
    JSON.stringify({
      ...voiceMod.DEFAULT_VOICE_PREFS,
      mode: "dictate",
      dictateEngine: "batch",
      cadence: "manual",
      responseStyle: "direct",
      earcons: false,
      voiceOverride: "preset:flint-basalt",
      speechRate: 1.25,
    }),
  );

  let releaseConfig!: () => void;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/api/voice/config")) {
      await new Promise<void>((resolve) => { releaseConfig = resolve; });
      return Response.json({
        provider: "gemini",
        customPresets: [
          {
            id: "flint-basalt",
            label: "Flint — Basalt",
            agent: "flint",
            tts: { provider: "gemini", voice: "Charon" },
            dsp: {
              preservePitch: true,
              pitchSemitones: -1,
              eq: { highpassHz: 320 },
            },
          },
        ],
      });
    }
    if (url.includes("/api/voice/speak")) {
      return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
        status: 200,
        headers: { "Content-Type": "audio/wav" },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  let latestVoice: ComposerVoice | null = null;
  let currentMessages: Array<{ id: string; role: string; parts: Array<{ type: string; text: string }> }> = [];
  let currentChatActive = false;

  function DelayedHarness({ onVoice }: { onVoice: (v: ComposerVoice) => void }) {
    const voice = useVoiceMode({
      enabled: true,
      activeThreadId: "t-dsp-delayed",
      agentId: "flint",
      agentName: "Flint",
      messages: currentMessages as never,
      isChatActive: currentChatActive,
      onSubmitMessage: () => {},
    });
    onVoice(voice);
    return null;
  }

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);
  const rerender = async () => {
    await act(async () => {
      root.render(React.createElement(DelayedHarness, { onVoice: (v) => { latestVoice = v; } }));
    });
  };

  try {
    await rerender();
    await act(async () => { await latestVoice!.start(); });
    // Config is still in-flight! Trigger first reply immediately.
    assert.equal(latestVoice!.customPresets?.length, 0);
    await act(async () => { latestVoice!.armForReply(); });
    currentChatActive = true;
    currentMessages = [{ id: "m-first", role: "assistant", parts: [{ type: "text", text: "First clip waits for config." }] }];
    await rerender();
    currentChatActive = false;
    await rerender();

    // Release /api/voice/config after 30ms (well within the 400ms wait window).
    await new Promise((r) => setTimeout(r, 30));
    releaseConfig();
    await flushTicks(12);

    assert.ok(createdBiquadFilterCount >= 1, "first clip must play through DSP after awaiting in-flight config");
    assert.equal(createdMediaElementSourceCount, 1);
    assert.equal(createdHtmlAudios[createdHtmlAudios.length - 1].playbackRate, 1.25);

    await act(async () => { latestVoice!.stop(); });
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("Ambient Live cadence obedience: reconciles session.created, respects voiceBargeIn=false, restores on cancel/error/mute, and stops cleanly without re-triggering 500ms", async () => {
  const { LIVE_AMBIENT_IDLE_HANGUP_MS } = await import("../lib/use-live-voice" + ".ts");
  assert.equal(LIVE_AMBIENT_IDLE_HANGUP_MS, 120_000, "Ambient Live idle standby must default to 2 minutes (120_000 ms)");

  win.localStorage.setItem(
    voiceMod.VOICE_PREFS_STORAGE_KEY,
    JSON.stringify({
      ...voiceMod.DEFAULT_VOICE_PREFS,
      mode: "live",
      cadence: "thoughtful",
      liveSensitivity: "headset",
      ambientMode: true,
      voiceBargeIn: true,
      earcons: false,
    }),
  );

  const sentEvents: Array<Record<string, unknown>> = [];
  let emitLiveEvent: ((ev: Record<string, unknown>) => void) | null = null;
  let latestVoice: ComposerVoice | null = null;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    if (url.endsWith("/api/voice/realtime/session") && method === "POST") {
      return Response.json({
        sdp: "v=0\r\n",
        callId: "rtc_cadence_fix",
        model: "gpt-realtime-2.1-mini",
        voice: "marin",
      });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "DELETE") {
      return Response.json({ ok: true });
    }
    return Response.json({ ok: true });
  }) as typeof fetch;

  function CadenceHarness({ onVoice }: { onVoice: (v: ComposerVoice) => void }) {
    const voice = useVoiceMode({
      enabled: true,
      activeThreadId: "t-cadence-fix",
      agentName: "Flint",
      assistantMessages: [],
      isChatActive: false,
      onSubmitMessage: () => {},
      liveConnectWebRtc: async (opts) => {
        await opts.sdpExchange("v=0\r\n", new AbortController().signal);
        emitLiveEvent = opts.onEvent ?? null;
        return {
          callId: "rtc_cadence_fix",
          maxDurationMs: 900_000,
          send: (ev) => { sentEvents.push(ev); return true; },
          setTrack: async () => {},
          close: () => {},
          getState: () => "connected",
        };
      },
    });
    onVoice(voice);
    return null;
  }

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);

  const getSilenceUpdates = () =>
    sentEvents
      .filter((e) => e.type === "session.update")
      .map((e) => (e.session as { audio?: { input?: { turn_detection?: { silence_duration_ms?: number } | null } } })?.audio?.input?.turn_detection?.silence_duration_ms);

  try {
    await act(async () => {
      root.render(React.createElement(CadenceHarness, { onVoice: (v) => { latestVoice = v; } }));
    });
    await act(async () => { await latestVoice!.start(); });
    await act(async () => { latestVoice!.wakeAmbient(); });
    await flushTicks(8);
    assert.equal(latestVoice!.liveConnected, true);

    // 1. session.created reporting mismatched 500ms server default immediately reconciles to 2500ms (Thoughtful)!
    sentEvents.length = 0;
    await act(async () => {
      emitLiveEvent?.({
        type: "session.created",
        session: {
          model: "gpt-realtime-2.1-mini",
          audio: { input: { turn_detection: { type: "server_vad", silence_duration_ms: 500 } } },
        },
      });
    });
    assert.deepEqual(getSilenceUpdates(), [2500], "mismatched session.created VAD must reconcile to user cadence (2500ms)");

    // 2. response.done with status="cancelled" (without output_audio_buffer.stopped) restores 2500ms!
    sentEvents.length = 0;
    await act(async () => {
      emitLiveEvent?.({ type: "response.created", response: { id: "r_cancel" } });
      emitLiveEvent?.({ type: "output_audio_buffer.started", response_id: "r_cancel", item_id: "a_cancel" });
      emitLiveEvent?.({ type: "response.done", response: { id: "r_cancel", status: "cancelled" } });
    });
    assert.deepEqual(getSilenceUpdates(), [500, 2500], "cancelled response.done must restore 2500ms even without output_audio_buffer.stopped");

    // 3. Realtime error mid-speech restores 2500ms!
    sentEvents.length = 0;
    await act(async () => {
      emitLiveEvent?.({ type: "response.created", response: { id: "r_err" } });
      emitLiveEvent?.({ type: "output_audio_buffer.started", response_id: "r_err", item_id: "a_err" });
      emitLiveEvent?.({ type: "error", error: { code: "server_error", message: "transient" } });
    });
    assert.deepEqual(getSilenceUpdates(), [500, 2500], "Realtime error mid-speech must restore 2500ms");

    // 4. Mute/gate mid-speech restores 2500ms!
    sentEvents.length = 0;
    await act(async () => {
      emitLiveEvent?.({ type: "response.created", response: { id: "r_mute" } });
      emitLiveEvent?.({ type: "output_audio_buffer.started", response_id: "r_mute", item_id: "a_mute" });
    });
    await act(async () => { latestVoice!.toggleMute(); });
    assert.deepEqual(getSilenceUpdates(), [500, 2500], "muting mid-speech must restore 2500ms");
    await act(async () => { latestVoice!.toggleMute(); });

    // 5. Pure "stop" while speaking cancels playback, restores 2500ms, and does NOT fire response.create!
    sentEvents.length = 0;
    await act(async () => {
      emitLiveEvent?.({ type: "response.created", response: { id: "r_stop" } });
      emitLiveEvent?.({ type: "output_audio_buffer.started", response_id: "r_stop", item_id: "a_stop" });
      emitLiveEvent?.({ type: "input_audio_buffer.speech_started", item_id: "u_stop" });
      emitLiveEvent?.({ type: "input_audio_buffer.speech_stopped" });
      emitLiveEvent?.({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "u_stop",
        transcript: "stop",
        logprobs: [{ logprob: -0.05 }],
      });
    });
    assert.deepEqual(getSilenceUpdates(), [500, 2500], "stop barge-in must restore 2500ms");
    assert.equal(sentEvents.some((e) => e.type === "response.cancel"), true);
    assert.equal(sentEvents.some((e) => e.type === "response.create"), false, "pure stop must not trigger a new spoken reply");
    await act(async () => {
      emitLiveEvent?.({ type: "response.done", response: { id: "r_stop", status: "cancelled" } });
    });

    // 6. voiceBargeIn === false prevents output_audio_buffer.started from ever dropping to 500ms!
    await act(async () => { latestVoice!.updatePrefs({ voiceBargeIn: false }); });
    await flushTicks(2);
    sentEvents.length = 0;
    await act(async () => {
      emitLiveEvent?.({ type: "response.created", response: { id: "r_nobarge" } });
      emitLiveEvent?.({ type: "output_audio_buffer.started", response_id: "r_nobarge", item_id: "a_nobarge" });
    });
    assert.deepEqual(getSilenceUpdates(), [], "voiceBargeIn=false must NEVER override silence_duration_ms to 500ms");

    await act(async () => { latestVoice!.stop(); });
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});
