// Comprehensive unit + mounted React/jsdom tests for Ambient / Gaming-Safe Voice Mode
// Covers all 12 Advisor scenarios + custom wake word override & fallback.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { JSDOM } from "jsdom";
import type { ComposerVoice } from "../lib/use-voice-mode";
import type { VoiceAssistantMessage, VoiceBlockedState } from "../lib/voice";
import type * as VoiceClockModule from "./fixtures/voice-clock";

register("./fixtures/tsx-loader.mjs", import.meta.url);

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
  url: "http://127.0.0.1:3018/",
});
const win = dom.window;

let fakeMicByteValue = 128;
class FakeAnalyserNode {
  fftSize = 512;
  smoothingTimeConstant = 0.6;
  getByteTimeDomainData(buf: Uint8Array) {
    buf.fill(fakeMicByteValue);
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

let earconStartCount = 0;
class FakeOscillator {
  type = "sine";
  frequency = { setValueAtTime() {}, exponentialRampToValueAtTime() {} };
  onended: (() => void) | null = null;
  connect() {}
  disconnect() {}
  start() {
    earconStartCount += 1;
  }
  stop() {}
}

class FakeGainNode {
  gain = { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} };
  connect() {}
  disconnect() {}
}

class FakeAudioContext {
  state: "running" | "suspended" | "closed" = "running";
  currentTime = 1;
  sampleRate = 48_000;
  destination = {};
  createAnalyser() {
    return new FakeAnalyserNode();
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
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 16),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { value: win.navigator, configurable: true });

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");

const { setFeatures } = await import("../lib/features-client" + ".ts");
const voice = await import("../lib/voice" + ".ts");
const { useVoiceMode } = await import("../lib/use-voice-mode" + ".ts");
const { VoiceOrbDock } = await import("../components/voice-orb-dock" + ".tsx");
const { enableVoiceClock, advanceClock, flushVoiceTicks } = (await import(
  "./fixtures/voice-clock" + ".ts"
)) as typeof VoiceClockModule;

setFeatures([
  { id: "chat.voice", label: "Voice mode", stage: "beta", default: false, enabled: true, override: true },
]);

const originalFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = originalFetch;
});

async function flushTicks(count = 5) {
  await flushVoiceTicks(act, count);
}

type HarnessProps = {
  threadId?: string;
  agentName?: string;
  assistantMessages?: VoiceAssistantMessage[];
  isChatActive?: boolean;
  isWorkspaceSession?: boolean;
  onSubmitMessage?: (text: string) => void | Promise<void>;
  onStopGeneration?: () => void;
  liveConnectWebRtc?: Parameters<typeof useVoiceMode>[0]["liveConnectWebRtc"];
  liveIdleHangupMs?: number;
  liveAmbientIdleHangupMs?: number;
  ambientFollowUpMs?: number;
  ttsEchoWindowMs?: number;
  wakeSteerQueueMaxMs?: number;
  blocked?: VoiceBlockedState | null;
  renderDock?: boolean;
  dockVoiceOverride?: Partial<ComposerVoice>;
  onVoice: (v: ComposerVoice) => void;
};

function AmbientHarness(props: HarnessProps) {
  const v = useVoiceMode({
    enabled: true,
    activeThreadId: props.threadId ?? "t_amb",
    agentName: props.agentName ?? "Flint",
    assistantMessages: props.assistantMessages ?? [],
    transcriptReady: true,
    isChatActive: props.isChatActive ?? false,
    isWorkspaceSession: props.isWorkspaceSession ?? false,
    onSubmitMessage: props.onSubmitMessage ?? (() => {}),
    onStopGeneration: props.onStopGeneration,
    liveConnectWebRtc: props.liveConnectWebRtc,
    liveIdleHangupMs: props.liveIdleHangupMs,
    liveAmbientIdleHangupMs: props.liveAmbientIdleHangupMs,
    ambientFollowUpMs: props.ambientFollowUpMs,
    ttsEchoWindowMs: props.ttsEchoWindowMs,
    wakeSteerQueueMaxMs: props.wakeSteerQueueMaxMs,
    blocked: props.blocked,
  });
  props.onVoice(v);
  const dockVoice = props.dockVoiceOverride ? { ...v, ...props.dockVoiceOverride } : v;
  return props.renderDock ? React.createElement(VoiceOrbDock, { voice: dockVoice, agentName: props.agentName ?? "Flint" }) : null;
}

// ─── 1. Pure Wake-Word Matcher + Custom Wake Phrase + Hotkey Guard ───

test("Ambient pure helpers: isAmbientAgentNameSupported, resolveAmbientWakePhrase, matchWakeWord, and custom wake words", () => {
  // Supported default agent names
  for (const name of ["Flint", "Roxie", "Dora", "Assistant", "Aria", "Flint (Dev)"]) {
    assert.equal(voice.isAmbientAgentNameSupported(name), true, `expected supported: ${name}`);
  }

  // Unsupported short / numeric / stopword agent names
  for (const name of ["", undefined, "AI", "Al", "42", "X1", "the", "hey", "you", "bot", "one", "all", "new", "now", "our", "can", "get", "set", "The Bot"]) {
    assert.equal(voice.isAmbientAgentNameSupported(name), false, `expected unsupported: ${String(name)}`);
  }

  // resolveAmbientWakePhrase: auto fallback, single-word + multi-word custom, invalid fallback, clearing back to auto
  assert.equal(voice.resolveAmbientWakePhrase("", "Flint"), "Flint");
  assert.equal(voice.resolveAmbientWakePhrase("", "Flint (Dev)"), "Flint");
  assert.equal(voice.resolveAmbientWakePhrase("", "Roxie"), "Roxie");
  assert.equal(voice.resolveAmbientWakePhrase("", "AI"), null);
  assert.equal(voice.resolveAmbientWakePhrase("Computer", "Flint"), "Computer");
  assert.equal(voice.resolveAmbientWakePhrase("Hey Buddy", "Flint"), "Hey Buddy");
  assert.equal(voice.resolveAmbientWakePhrase("Jarvis", "AI"), "Jarvis"); // enables Ambient even on short agent name
  assert.equal(voice.resolveAmbientWakePhrase("Hey Buddy", "The Bot"), "Hey Buddy");
  assert.equal(voice.resolveAmbientWakePhrase("the", "Flint"), "Flint"); // invalid stopword falls back to auto
  assert.equal(voice.resolveAmbientWakePhrase("hi", "Flint"), "Flint"); // too short falls back to auto
  assert.equal(voice.resolveAmbientWakePhrase("a b", "Flint"), "Flint"); // < 3 ASCII letters falls back
  assert.equal(voice.resolveAmbientWakePhrase("one two three four", "Flint"), "Flint"); // > 3 words falls back
  assert.equal(voice.resolveAmbientWakePhrase("the", "AI"), null);
  assert.equal(voice.isCustomAmbientWakeWordInvalid("the"), true);
  assert.equal(voice.isCustomAmbientWakeWordInvalid("hi"), true);
  assert.equal(voice.isCustomAmbientWakeWordInvalid("Hey Buddy"), false);
  assert.equal(voice.isCustomAmbientWakeWordInvalid(""), false);

  // matchWakeWord: standard agent names, greetings, punctuation, aliases, sentence boundaries
  assert.deepEqual(voice.matchWakeWord("Flint, show me the plan", "Flint"), {
    matched: true,
    bareWake: false,
    strippedText: "show me the plan",
  });
  assert.deepEqual(voice.matchWakeWord("Hey, Flint! What's up?", "Flint"), {
    matched: true,
    bareWake: false,
    strippedText: "What's up?",
  });
  assert.deepEqual(voice.matchWakeWord("Oh wait. Flint, check logs", "Flint"), {
    matched: true,
    bareWake: false,
    strippedText: "check logs",
  });
  assert.deepEqual(voice.matchWakeWord("Hi Flynt, check the build", "Flint"), {
    matched: true,
    bareWake: false,
    strippedText: "check the build",
  });
  assert.deepEqual(voice.matchWakeWord("Yo Roxy, open the inbox", "Roxie"), {
    matched: true,
    bareWake: false,
    strippedText: "open the inbox",
  });
  assert.deepEqual(voice.matchWakeWord("Okay Dora, summarize this", "Dora"), {
    matched: true,
    bareWake: false,
    strippedText: "summarize this",
  });
  assert.deepEqual(voice.matchWakeWord("Ok Assistant, check tests", "Assistant"), {
    matched: true,
    bareWake: false,
    strippedText: "check tests",
  });

  // m7: Optional leading filler words ("um", "uh") match; "so" and "oh" do NOT false-wake
  assert.deepEqual(voice.matchWakeWord("Um, Flint, check logs", "Flint"), {
    matched: true,
    bareWake: false,
    strippedText: "check logs",
  });
  assert.deepEqual(voice.matchWakeWord("Uh Flint, what's the status?", "Flint"), {
    matched: true,
    bareWake: false,
    strippedText: "what's the status?",
  });
  assert.deepEqual(voice.matchWakeWord("So Flint was saying that", "Flint"), {
    matched: false,
    bareWake: false,
    strippedText: "",
  });
  assert.deepEqual(voice.matchWakeWord("Oh Flint is so slow", "Flint"), {
    matched: false,
    bareWake: false,
    strippedText: "",
  });

  // Bare wake words
  for (const bare of ["Flint", "Hey Flint?", "Okay Flint.", "Alright, Flynt!", "Oh wait. Hey Flint!"]) {
    assert.deepEqual(voice.matchWakeWord(bare, "Flint"), {
      matched: true,
      bareWake: true,
      strippedText: "",
    }, `expected bare wake for: ${bare}`);
  }

  // Mid-sentence and near-miss non-matches
  for (const nonMatch of [
    "I told Flint about it",
    "that looks like flint rock",
    "Clint, do this",
    "Flint's plan is solid",
    "Flintstone, run tests",
    "We asked Roxie yesterday",
  ]) {
    assert.deepEqual(voice.matchWakeWord(nonMatch, "Flint"), {
      matched: false,
      bareWake: false,
      strippedText: "",
    }, `expected non-match for: ${nonMatch}`);
  }

  // Custom 1-word and 2-word wake phrases
  assert.deepEqual(voice.matchWakeWord("Computer, run diagnostics", "Computer"), {
    matched: true,
    bareWake: false,
    strippedText: "run diagnostics",
  });
  assert.deepEqual(voice.matchWakeWord("Hey Jarvis?", "Jarvis"), {
    matched: true,
    bareWake: true,
    strippedText: "",
  });
  assert.deepEqual(voice.matchWakeWord("My computer crashed", "Computer"), {
    matched: false,
    bareWake: false,
    strippedText: "",
  });
  assert.deepEqual(voice.matchWakeWord("Hey, Buddy! Check the logs", "Hey Buddy"), {
    matched: true,
    bareWake: false,
    strippedText: "Check the logs",
  });
  assert.deepEqual(voice.matchWakeWord("Nice pull. Hey Buddy?", "Hey Buddy"), {
    matched: true,
    bareWake: true,
    strippedText: "",
  });
  assert.deepEqual(voice.matchWakeWord("I yelled hey buddy across the room", "Hey Buddy"), {
    matched: false,
    bareWake: false,
    strippedText: "",
  });
});

test("Ambient hotkey guard (Alt+Shift+V): accepts plain focus, rejects inputs/textareas/contenteditable/dialogs/repeat/extra modifiers", () => {
  const plainDiv = document.createElement("div");
  const input = document.createElement("input");
  const textarea = document.createElement("textarea");
  const editable = document.createElement("div");
  editable.setAttribute("contenteditable", "true");
  const dialog = document.createElement("div");
  dialog.setAttribute("role", "dialog");
  const dialogChild = document.createElement("button");
  dialog.appendChild(dialogChild);

  const baseEv = { key: "V", code: "KeyV", altKey: true, shiftKey: true, ctrlKey: false, metaKey: false, repeat: false };
  assert.equal(voice.shouldHandleAmbientWakeHotkey({ ...baseEv, target: plainDiv }, plainDiv), true);
  assert.equal(voice.shouldHandleAmbientWakeHotkey({ ...baseEv, key: "◊", code: "KeyV", target: plainDiv }, plainDiv), true);
  assert.equal(voice.shouldHandleAmbientWakeHotkey({ ...baseEv, repeat: true, target: plainDiv }, plainDiv), false);
  assert.equal(voice.shouldHandleAmbientWakeHotkey({ ...baseEv, ctrlKey: true, target: plainDiv }, plainDiv), false);
  assert.equal(voice.shouldHandleAmbientWakeHotkey({ ...baseEv, metaKey: true, target: plainDiv }, plainDiv), false);
  assert.equal(voice.shouldHandleAmbientWakeHotkey({ ...baseEv, key: "Escape", code: "Escape", target: plainDiv }, plainDiv), false);
  assert.equal(voice.shouldHandleAmbientWakeHotkey({ ...baseEv, key: " ", code: "Space", target: plainDiv }, plainDiv), false);
  assert.equal(voice.shouldHandleAmbientWakeHotkey({ ...baseEv, target: input }, plainDiv), false);
  assert.equal(voice.shouldHandleAmbientWakeHotkey({ ...baseEv, target: plainDiv }, textarea), false);
  assert.equal(voice.shouldHandleAmbientWakeHotkey({ ...baseEv, target: editable }, plainDiv), false);
  assert.equal(voice.shouldHandleAmbientWakeHotkey({ ...baseEv, target: dialogChild }, plainDiv), false);
});

// ─── 2. Ambient OFF Parity ───

test("Ambient OFF parity: Dictate submits unaddressed speech verbatim and Live connects immediately on start", async () => {
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;
  autoFinishPlayback = true;
  activeRecorders.length = 0;

  const submitted: string[] = [];
  let liveConnects = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      return Response.json({ text: "Check the staging logs right now" });
    }
    if (url.endsWith("/api/voice/speak")) {
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    if (url.endsWith("/api/voice/realtime/session")) {
      if ((init?.method || "GET") === "DELETE") return Response.json({ ok: true });
      return Response.json({ sdp: "v=0\r\n", callId: "rtc_off_parity", model: "gpt-realtime-2.1-mini", voice: "marin" });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const liveConnectWebRtc: Parameters<typeof useVoiceMode>[0]["liveConnectWebRtc"] = async (opts) => {
    liveConnects += 1;
    const ans = await opts.sdpExchange("v=0\r\n", new AbortController().signal);
    return { send: () => true, setTrack: async () => {}, close: () => {}, getState: () => "connected", callId: ans.callId ?? null, maxDurationMs: 900_000 };
  };

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  try {
    await act(async () => {
      root.render(React.createElement(AmbientHarness, {
        agentName: "Flint",
        onSubmitMessage: (t) => { submitted.push(t); },
        liveConnectWebRtc,
        onVoice: (v) => { latestVoice = v; },
      }));
    });

    assert.equal(latestVoice.prefs.ambientMode, false);
    assert.equal(latestVoice.prefs.ambientWakeWord, "");

    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    assert.equal(latestVoice.ambientStandby, false);

    // Unaddressed utterance submits immediately when ambientMode is OFF
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.deepEqual(submitted, ["Check the staging logs right now"]);

    // Switching to Live with ambientMode OFF connects Live immediately
    await act(async () => { latestVoice.updatePrefs({ mode: "live" }); });
    await flushTicks(6);
    assert.equal(liveConnects, 1);
    assert.equal(latestVoice.liveConnected, true);
  } finally {
    win.localStorage.clear();
    await act(async () => { latestVoice?.stop(); root.unmount(); });
    container.remove();
  }
});

// ─── 3. Ambient Dictate: Per-slot wake gating, turn latch across chunk split, bare wake, follow-up expiry, unsolicited wake guard ───

test("Ambient Dictate: drops unaddressed chatter silently, latches multi-chunk turns (even out-of-order), opens/expires follow-up on bare wake, and ignores unsolicited wakes for follow-up", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem("fg:voice:prefs:v1", JSON.stringify({
    mode: "dictate",
    dictateEngine: "streaming",
    cadence: "normal",
    ambientMode: true,
    earcons: true,
  }));
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;
  autoFinishPlayback = true;
  earconStartCount = 0;
  activeRecorders.length = 0;

  const submitted: string[] = [];
  const spoken: string[] = [];
  const transcribeQueue: Array<() => Promise<string>> = [];
  let realtimeConnectCalls = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/voice/realtime/session")) {
      realtimeConnectCalls += 1;
      throw new Error("Ambient Dictate must never open WebRTC streaming connections");
    }
    if (url.endsWith("/api/transcribe")) {
      const next = transcribeQueue.shift();
      const text = next ? await next() : "";
      return Response.json({ text });
    }
    if (url.endsWith("/api/voice/speak")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
      if (body.text) spoken.push(body.text);
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  const renderProps = async (opts: { isChatActive?: boolean; assistantMessages?: VoiceAssistantMessage[] } = {}) => {
    await act(async () => {
      root.render(React.createElement(AmbientHarness, {
        agentName: "Flint",
        isWorkspaceSession: true,
        isChatActive: opts.isChatActive ?? false,
        assistantMessages: opts.assistantMessages ?? [],
        ambientFollowUpMs: 140,
        onSubmitMessage: (t) => { submitted.push(t); },
        onVoice: (v) => { latestVoice = v; },
      }));
    });
  };

  try {
    await renderProps();
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);

    // Clicking Voice starts awake with the follow-up window open, then auto-sleeps to Standby if idle.
    assert.equal(latestVoice.ambientStandby, false, "Ambient Dictate start() must start awake in the follow-up window");
    assert.ok(latestVoice.ambientFollowUpRemainingSec > 0);
    assert.equal(latestVoice.activeDictateEngine, "batch", "Ambient Dictate must stay on batch /api/transcribe");
    assert.equal(realtimeConnectCalls, 0);

    // Staying silent past ambientFollowUpMs (140ms) transitions cleanly into Ambient Standby.
    await advanceClock(t, act, 220);
    await flushTicks(3);
    assert.equal(latestVoice.ambientStandby, true, "Ambient Dictate must auto-sleep to Standby after idle follow-up window");
    assert.equal(latestVoice.ambientFollowUpRemainingSec, 0);

    // 1. Unaddressed chatter is dropped silently (no submit, no draft, no "Didn't catch that", no earcon)
    const earconsBeforeChatter = earconStartCount;
    transcribeQueue.push(async () => "nice pull, stack on the tank");
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.equal(submitted.length, 0);
    assert.equal(latestVoice.draftText, "");
    assert.equal(latestVoice.caption, "");
    assert.equal(latestVoice.error, null);
    assert.equal(earconStartCount, earconsBeforeChatter, "dropped ambient chatter must not play earcons");
    assert.equal(latestVoice.ambientStandby, true);

    // 2. Multi-chunk turn latch across pause + out-of-order network resolution!
    // Chunk 1 ("Flint, check the server") resolves AFTER Chunk 2 ("and restart redis if needed").
    let resolveChunk1!: (s: string) => void;
    transcribeQueue.push(() => new Promise<string>((r) => { resolveChunk1 = r; }));
    transcribeQueue.push(async () => "and restart redis if needed");

    // Simulate pauseRamble (queues chunk 1) followed by resume + final commit (queues chunk 2)
    await act(async () => { latestVoice.pauseRamble(); }); // recorder stops with draft mode only if heardSpeech; trigger via heardSpeech
    await act(async () => { latestVoice.resumeRamble(); });
    // Speak loudly for >260ms so heardSpeech becomes true, then pauseRamble to capture chunk 1 as background draft slot
    fakeMicByteValue = 210;
    await advanceClock(t, act, 340);
    fakeMicByteValue = 128;
    await act(async () => { latestVoice.pauseRamble(); });
    await act(async () => { latestVoice.resumeRamble(); });
    // Now commit chunk 2 while chunk 1 is still in flight
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(3);
    // Resolve chunk 1 AFTER chunk 2 has already returned from /api/transcribe
    await act(async () => { resolveChunk1("Flint, check the server"); });
    await flushTicks(6);
    assert.deepEqual(submitted, ["check the server and restart redis if needed"]);

    // User-initiated reply finishes speaking -> opens follow-up window!
    await renderProps({ isChatActive: true, assistantMessages: [] });
    await renderProps({ isChatActive: false, assistantMessages: [{ id: "m1", text: "Redis looks healthy." }] });
    await flushTicks(8);
    assert.equal(spoken.includes("Redis looks healthy."), true);
    assert.equal(latestVoice.ambientStandby, false, "user-initiated reply completion must open follow-up window");
    assert.ok(latestVoice.ambientFollowUpRemainingSec > 0);

    // Wait for follow-up window (140ms) to expire back to Standby
    await advanceClock(t, act, 220);
    await flushTicks(3);
    assert.equal(latestVoice.ambientStandby, true, "follow-up window must auto-expire back to Standby");
    assert.equal(latestVoice.ambientFollowUpRemainingSec, 0);

    // 3. Bare wake word ("Hey Flint?") opens follow-up window with ready earcon and ZERO chat submit
    const earconsBeforeBare = earconStartCount;
    transcribeQueue.push(async () => "Hey Flint?");
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.equal(submitted.length, 1, "bare wake must not submit to chat");
    assert.equal(latestVoice.ambientStandby, false, "bare wake must open follow-up window");
    assert.ok(earconStartCount > earconsBeforeBare, "bare wake must play ready earcon");
    assert.equal(latestVoice.caption, "");

    // Follow-up command within window submits WITHOUT needing wake word
    transcribeQueue.push(async () => "show me the latest deploy");
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.equal(submitted.length, 2);
    assert.equal(submitted[1], "show me the latest deploy");

    // Finish that user turn and let follow-up expire back to Standby
    await renderProps({ isChatActive: true, assistantMessages: [{ id: "m1", text: "Redis looks healthy." }] });
    await renderProps({ isChatActive: false, assistantMessages: [{ id: "m1", text: "Redis looks healthy." }, { id: "m2", text: "Latest deploy is green." }] });
    await flushTicks(8);
    await advanceClock(t, act, 220);
    await flushTicks(3);
    assert.equal(latestVoice.ambientStandby, true);

    // 4. Unsolicited worker wake (planUnsolicitedWake) MUST NOT open the follow-up window!
    await renderProps({
      isChatActive: true,
      assistantMessages: [{ id: "m1", text: "Redis looks healthy." }, { id: "m2", text: "Latest deploy is green." }],
    });
    await renderProps({
      isChatActive: false,
      assistantMessages: [
        { id: "m1", text: "Redis looks healthy." },
        { id: "m2", text: "Latest deploy is green." },
        { id: "m3", text: "Worker finished PR review." },
      ],
    });
    await flushTicks(8);
    assert.equal(spoken.includes("Worker finished PR review."), true);
    assert.equal(latestVoice.ambientStandby, true, "unsolicited worker wake must NOT open ambient follow-up window");
    assert.equal(latestVoice.ambientFollowUpRemainingSec, 0);

    // Immediate in-game "yeah do it" after unsolicited worker wake is DROPPED!
    transcribeQueue.push(async () => "yeah do it");
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.equal(submitted.length, 2, "unsolicited wake must not allow in-game chatter to submit");
    assert.equal(realtimeConnectCalls, 0);
  } finally {
    fakeMicByteValue = 128;
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

// ─── 4. Universal Live Idle Timer Bug Fix (Ambient OFF) ───

test("Live idle timer bug fix (Ambient OFF): speech_started, junk, and filler NEVER reset idle timer, while accepted turns do", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem("fg:voice:prefs:v1", JSON.stringify({
    mode: "live",
    ambientMode: false,
    cadence: "normal",
  }));
  fakeMicTrack.enabled = true;

  let activeClient!: {
    sent: Array<Record<string, unknown>>;
    emitEvent: (ev: Record<string, unknown>) => void;
    closed: boolean;
  };
  let deleteCalls = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    if (url.endsWith("/api/voice/realtime/session") && method === "POST") {
      return Response.json({ sdp: "v=0\r\n", callId: "rtc_idle_fix", model: "gpt-realtime-2.1-mini", voice: "marin" });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "DELETE") {
      deleteCalls += 1;
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  const liveConnectWebRtc: Parameters<typeof useVoiceMode>[0]["liveConnectWebRtc"] = async (opts) => {
    const ans = await opts.sdpExchange("v=0\r\n", new AbortController().signal);
    const sent: Array<Record<string, unknown>> = [];
    const client = {
      sent,
      closed: false,
      emitEvent: (ev: Record<string, unknown>) => opts.onEvent?.(ev),
    };
    activeClient = client;
    return {
      send: (ev) => {
        if (client.closed) return false;
        sent.push(ev);
        return true;
      },
      setTrack: async () => {},
      close: () => { client.closed = true; },
      getState: () => (client.closed ? "closed" : "connected"),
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
      root.render(React.createElement(AmbientHarness, {
        agentName: "Flint",
        liveIdleHangupMs: 160,
        liveConnectWebRtc,
        onVoice: (v) => { latestVoice = v; },
      }));
    });

    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    assert.equal(latestVoice.liveConnected, true);

    // At 70ms, emit speech_started + junk + filler -> MUST NOT reset the 160ms idle timer!
    await advanceClock(t, act, 70);
    await act(async () => {
      activeClient.emitEvent({ type: "input_audio_buffer.speech_started", item_id: "i_junk" });
      activeClient.emitEvent({ type: "input_audio_buffer.speech_stopped" });
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "i_junk",
        transcript: "uhh",
        logprobs: [{ logprob: -0.95 }],
      });
      activeClient.emitEvent({ type: "input_audio_buffer.speech_started", item_id: "i_filler" });
      activeClient.emitEvent({ type: "input_audio_buffer.speech_stopped" });
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "i_filler",
        transcript: "cool thanks",
        logprobs: [{ logprob: -0.1 }],
      });
    });

    // Wait another 120ms (total ~190ms > 160ms) -> MUST have hung up because noise never reset timer!
    await advanceClock(t, act, 120);
    await flushTicks(3);
    assert.equal(latestVoice.liveConnected, false, "noise/junk/filler must never keep Live call alive");
    assert.equal(latestVoice.liveSuspended, true);
    assert.ok(deleteCalls >= 1);
    assert.match(latestVoice.caption, /Idle for .* — tap Reconnect to resume/);

    // Reconnect and verify a REAL accepted turn DOES reset the idle timer and keeps Live alive!
    await act(async () => { await latestVoice.reconnectLive(); });
    await flushTicks(4);
    assert.equal(latestVoice.liveConnected, true);
    await advanceClock(t, act, 90);
    await act(async () => {
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "i_real",
        transcript: "Check the production error logs",
        logprobs: [{ logprob: -0.05 }],
      });
    });
    // 100ms after the accepted turn (total 190ms > 160ms from connect, <160ms since accepted turn) -> STILL connected!
    await advanceClock(t, act, 100);
    assert.equal(latestVoice.liveConnected, true, "real accepted turn must reset the idle timer");
  } finally {
    win.localStorage.clear();
    await act(async () => { latestVoice?.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

// ─── 5. Ambient Live Standby -> Wake-Reconnect (command + bare wake) + 75s Idle Sleep + 429 Recovery ───

test("Ambient Live: starts awake on start(), sleeps to zero-cost Standby on idle/pause, drops chatter, wakes with input_text + response.create, handles bare wake, and recovers from HTTP 429", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem("fg:voice:prefs:v1", JSON.stringify({
    mode: "live",
    ambientMode: true,
    cadence: "normal",
    earcons: true,
  }));
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;
  activeRecorders.length = 0;

  let connectCount = 0;
  let deleteCalls = 0;
  let return429OnNextConnect = false;
  const transcribeQueue: string[] = [];
  let activeClient!: {
    sent: Array<Record<string, unknown>>;
    emitEvent: (ev: Record<string, unknown>) => void;
    closed: boolean;
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    if (url.endsWith("/api/transcribe")) {
      return Response.json({ text: transcribeQueue.shift() ?? "" });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "POST") {
      if (return429OnNextConnect) {
        return429OnNextConnect = false;
        return Response.json({ error: "Daily Live voice limit reached (HTTP 429)." }, { status: 429 });
      }
      return Response.json({
        sdp: "v=0\r\n",
        callId: `rtc_amb_${connectCount + 1}`,
        model: "gpt-realtime-2.1-mini",
        voice: "marin",
      });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "DELETE") {
      deleteCalls += 1;
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  const liveConnectWebRtc: Parameters<typeof useVoiceMode>[0]["liveConnectWebRtc"] = async (opts) => {
    connectCount += 1;
    const ans = await opts.sdpExchange("v=0\r\n", new AbortController().signal);
    const sent: Array<Record<string, unknown>> = [];
    const client = {
      sent,
      closed: false,
      emitEvent: (ev: Record<string, unknown>) => opts.onEvent?.(ev),
    };
    activeClient = client;
    return {
      send: (ev) => {
        if (client.closed) return false;
        sent.push(ev);
        return true;
      },
      setTrack: async () => {},
      close: () => { client.closed = true; },
      getState: () => (client.closed ? "closed" : "connected"),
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
      root.render(React.createElement(AmbientHarness, {
        agentName: "Flint",
        liveAmbientIdleHangupMs: 180,
        ambientFollowUpMs: 90,
        liveConnectWebRtc,
        onVoice: (v) => { latestVoice = v; },
      }));
    });

    // 1. start() connects Live immediately (awake, not standby), then auto-sleeps to zero-cost Standby once idle!
    await act(async () => { await latestVoice.start(); });
    await flushTicks(6);
    assert.equal(connectCount, 1, "Ambient Live start() must connect Live immediately (awake)");
    assert.equal(latestVoice.liveConnected, true);
    assert.equal(latestVoice.ambientStandby, false);

    // Wait past liveAmbientIdleHangupMs (180ms) with no turns -> sleeps cleanly to zero-peer local Standby!
    await advanceClock(t, act, 230);
    await flushTicks(4);
    assert.equal(latestVoice.liveConnected, false, "Ambient Live must sleep to Standby after idle timeout");
    assert.equal(latestVoice.ambientStandby, true);
    assert.ok(deleteCalls >= 1);

    // 2. Unaddressed room chatter in Standby -> silently discarded, ZERO additional Live connects!
    transcribeQueue.push("healer watch the debuff");
    const rec1 = activeRecorders[activeRecorders.length - 1];
    assert.ok(rec1 && rec1.state === "recording");
    await act(async () => { rec1.stop(); });
    await flushTicks(6);
    assert.equal(connectCount, 1, "unaddressed chatter must not reconnect Live");
    assert.equal(latestVoice.error, null);
    assert.equal(latestVoice.ambientStandby, true);

    // 3. Addressed wake command in Standby -> reconnects Live and injects conversation.item.create (input_text) + response.create!
    transcribeQueue.push("Flint, check the staging build");
    const rec2 = activeRecorders[activeRecorders.length - 1];
    await act(async () => { rec2.stop(); });
    await flushTicks(8);
    assert.equal(connectCount, 2);
    assert.equal(latestVoice.liveConnected, true);
    const createItem = activeClient.sent.find((e) => e.type === "conversation.item.create");
    assert.deepEqual(createItem, {
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "check the staging build" }],
      },
    });
    assert.equal(activeClient.sent.filter((e) => e.type === "response.create").length, 1);

    // Assistant finishes speaking -> Live stays in open conversation (does NOT snap back to Standby after 90ms Dictate window!)
    await act(async () => {
      activeClient.emitEvent({ type: "response.created", response: { id: "r1" } });
      activeClient.emitEvent({ type: "output_audio_buffer.started", item_id: "a1" });
      activeClient.emitEvent({ type: "response.done", response: { id: "r1" } });
      activeClient.emitEvent({ type: "output_audio_buffer.stopped" });
    });

    // Wait past 90ms Dictate follow-up window while still within 180ms Live idle timeout -> stays awake!
    await advanceClock(t, act, 110);
    await flushTicks(2);
    assert.equal(latestVoice.liveConnected, true);
    assert.equal(latestVoice.ambientStandby, false, "Ambient Live must stay open for back-and-forth conversation past Dictate 20s window");

    // Follow-up turn without wake word (even mentioning "pause" in context!) is accepted, NOT dropped and NOT pausing standby!
    activeClient.sent.length = 0;
    await act(async () => {
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_open_followup",
        transcript: "Why did the pause setting cut me off earlier?",
        logprobs: [{ logprob: -0.05 }],
      });
    });
    assert.equal(activeClient.sent.some((e) => e.type === "conversation.item.delete"), false, "contextual mention of 'pause' must not be dropped");
    assert.equal(activeClient.sent.filter((e) => e.type === "response.create").length, 1);
    assert.equal(latestVoice.liveConnected, true);
    assert.equal(latestVoice.ambientStandby, false);

    await act(async () => {
      activeClient.emitEvent({ type: "response.created", response: { id: "r2" } });
      activeClient.emitEvent({ type: "response.done", response: { id: "r2" } });
    });

    // Explicit voice pause / standby command immediately disconnects Live and returns to local Ambient Standby!
    activeClient.sent.length = 0;
    await act(async () => {
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_voice_pause",
        transcript: "Flint, go to standby",
        logprobs: [{ logprob: -0.05 }],
      });
    });
    await flushTicks(4);
    assert.equal(latestVoice.liveConnected, false, "voice pause command must disconnect Live immediately");
    assert.equal(latestVoice.ambientStandby, true, "voice pause command must enter local Ambient Standby");
    assert.equal(activeClient.sent.some((e) => e.type === "response.create"), false, "voice pause command must not trigger a spoken reply");
    assert.ok(deleteCalls >= 1);

    // 4. Bare wake from local Standby -> reconnects Live WITHOUT sending empty conversation.item.create!
    transcribeQueue.push("Hey Flint?");
    const rec3 = activeRecorders[activeRecorders.length - 1];
    assert.ok(rec3 && rec3.state === "recording");
    await act(async () => { rec3.stop(); });
    await flushTicks(8);
    assert.equal(connectCount, 3);
    assert.equal(latestVoice.liveConnected, true);
    assert.equal(latestVoice.ambientStandby, false);
    assert.equal(activeClient.sent.some((e) => e.type === "conversation.item.create"), false, "bare wake reconnect must not inject empty item");
    assert.equal(activeClient.sent.some((e) => e.type === "response.create"), false);

    // Wait past idle timeout with no turns -> Live disconnects and returns to local Standby, then verify HTTP 429 recovery!
    await advanceClock(t, act, 230);
    await flushTicks(4);
    assert.equal(latestVoice.liveConnected, false, "Ambient Live must disconnect after idle timeout");
    assert.equal(latestVoice.ambientStandby, true, "Ambient Live must return to local Ambient Standby");

    return429OnNextConnect = true;
    transcribeQueue.push("Flint, check again");
    const rec4 = activeRecorders[activeRecorders.length - 1];
    await act(async () => { rec4.stop(); });
    await flushTicks(8);
    assert.equal(latestVoice.liveConnected, false);
    assert.equal(latestVoice.ambientStandby, true, "429 connect error must stay cleanly in standby");
    assert.match(String(latestVoice.error), /429/);
  } finally {
    win.localStorage.clear();
    await act(async () => { latestVoice?.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

// ─── 6. Loudness Barge-In Suppressed in Ambient Mode (Dictate + Live) ───

test("Loudness barge-in suppressed when Ambient is ON (Dictate + Live), while Stop button & addressed Live transcript barge-in still work", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem("fg:voice:prefs:v1", JSON.stringify({
    mode: "dictate",
    ambientMode: true,
    voiceBargeIn: true,
    cadence: "normal",
  }));
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;
  autoFinishPlayback = false;
  activePlaybacks = [];

  let activeClient!: {
    sent: Array<Record<string, unknown>>;
    emitEvent: (ev: Record<string, unknown>) => void;
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    if (url.endsWith("/api/transcribe")) {
      return Response.json({ text: "Flint, tell me a story" });
    }
    if (url.endsWith("/api/voice/speak")) {
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "POST") {
      return Response.json({ sdp: "v=0\r\n", callId: "rtc_barge_amb", model: "gpt-realtime-2.1-mini", voice: "marin" });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "DELETE") {
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  const liveConnectWebRtc: Parameters<typeof useVoiceMode>[0]["liveConnectWebRtc"] = async (opts) => {
    const ans = await opts.sdpExchange("v=0\r\n", new AbortController().signal);
    const sent: Array<Record<string, unknown>> = [];
    activeClient = { sent, emitEvent: (ev) => opts.onEvent?.(ev) };
    return {
      send: (ev) => { sent.push(ev); return true; },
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

  const renderState = async (isChatActive: boolean, assistantMessages: VoiceAssistantMessage[]) => {
    await act(async () => {
      root.render(React.createElement(AmbientHarness, {
        agentName: "Flint",
        isChatActive,
        assistantMessages,
        liveConnectWebRtc,
        onVoice: (v) => { latestVoice = v; },
      }));
    });
  };

  try {
    await renderState(false, []);
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);

    // Trigger Dictate speaking state
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    await renderState(true, []);
    await renderState(false, [{ id: "s1", text: "Once upon a time in the basement." }]);
    await flushTicks(8);
    assert.equal(latestVoice.state, "speaking");
    assert.equal(activePlaybacks.length, 1);

    // Blast loud gaming noise RMS for 650ms -> MUST NOT trigger Dictate loudness barge-in!
    fakeMicByteValue = 235;
    await advanceClock(t, act, 650);
    fakeMicByteValue = 128;
    assert.equal(latestVoice.state, "speaking", "Ambient Dictate must suppress local RMS loudness barge-in");
    assert.equal(activePlaybacks[0].stopped, false);

    // Explicit Stop button (bargeIn()) MUST STILL stop playback immediately!
    await act(async () => { latestVoice.bargeIn(); });
    assert.equal(activePlaybacks[0].stopped, true);
    assert.equal(latestVoice.state, "listening");

    // Now test Live mode with ambientMode ON: loud RMS does NOT barge in, unaddressed chatter does NOT barge in, addressed "Flint, stop" DOES barge in!
    await act(async () => { latestVoice.updatePrefs({ mode: "live" }); });
    await flushTicks(4);
    await act(async () => { latestVoice.wakeAmbient(); });
    await flushTicks(6);
    assert.equal(latestVoice.liveConnected, true);

    activeClient.sent.length = 0;
    await act(async () => {
      activeClient.emitEvent({ type: "response.created", response: { id: "resp_amb_speak" } });
      activeClient.emitEvent({ type: "response.output_item.added", item: { type: "message", id: "item_amb_1" } });
      activeClient.emitEvent({ type: "output_audio_buffer.started", item_id: "item_amb_1" });
    });
    assert.equal(latestVoice.state, "speaking");

    fakeMicByteValue = 235;
    await act(async () => {
      activeClient.emitEvent({ type: "input_audio_buffer.speech_started", item_id: "item_combat_noise" });
    });
    await advanceClock(t, act, 450);
    fakeMicByteValue = 128;
    assert.equal(activeClient.sent.some((e) => e.type === "response.cancel"), false, "Ambient Live must suppress RMS loudness barge-in");

    // Addressed transcript barge-in ("Flint, stop") DOES cancel playback cleanly!
    await act(async () => {
      activeClient.emitEvent({ type: "input_audio_buffer.speech_stopped" });
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_combat_noise",
        transcript: "Flint, stop",
        logprobs: [{ logprob: -0.05 }],
      });
    });
    assert.equal(activeClient.sent.some((e) => e.type === "response.cancel"), true, "addressed Live transcript barge-in must still cancel playback");
    assert.equal(activeClient.sent.some((e) => e.type === "output_audio_buffer.clear"), true);
  } finally {
    autoFinishPlayback = true;
    fakeMicByteValue = 128;
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

// ─── 7. Precedence (muted, manual, pausedAway) + Custom Wake Word + Dock UI + Alt+Shift+V Hotkey ───

test("Ambient precedence (muted, manual, pausedAway), custom wake word on short agent name, Dock UI, and Alt+Shift+V hotkey", async () => {
  win.localStorage.clear();
  win.localStorage.setItem("fg:voice:prefs:v1", JSON.stringify({
    mode: "dictate",
    ambientMode: true,
    cadence: "normal",
    ambientWakeWord: "",
  }));
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;

  const submitted: string[] = [];
  let nextTranscript = "Hey, Buddy! Deploy staging";
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      return Response.json({ text: nextTranscript });
    }
    return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { status: 200 });
  }) as typeof fetch;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  const renderDock = async (opts: { agentName?: string; threadId?: string } = {}) => {
    await act(async () => {
      root.render(React.createElement(AmbientHarness, {
        agentName: opts.agentName ?? "Flint",
        threadId: opts.threadId ?? "t_ui",
        renderDock: true,
        onSubmitMessage: (t) => { submitted.push(t); },
        onVoice: (v) => { latestVoice = v; },
      }));
    });
  };

  try {
    await renderDock({ agentName: "Flint" });
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);

    // Clicking Voice starts awake with Listening · Xs countdown (no Wake button); Alt+Shift+V puts it into Standby!
    assert.equal(latestVoice.ambientStandby, false);
    assert.match(container.textContent ?? "", /Listening · \d+s/);
    assert.equal(container.querySelector('button[aria-label="Wake Flint"]'), null);

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "V", code: "KeyV", altKey: true, shiftKey: true, bubbles: true }));
    });
    await flushTicks(2);
    assert.equal(latestVoice.ambientStandby, true);

    // Dock renders calm Standby headline + wake hint + Wake button
    assert.ok(container.textContent?.includes("Standing by"));
    assert.ok(container.textContent?.includes('Say "Flint" or tap Wake'));
    const wakeBtn = container.querySelector('button[aria-label="Wake Flint"]') as HTMLButtonElement | null;
    assert.ok(wakeBtn, "Dock must show compact Wake button in Ambient Standby");

    // Alt+Shift+V wakes into Listening · Xs countdown, and pressing it again returns to Standby
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "V", code: "KeyV", altKey: true, shiftKey: true, bubbles: true }));
    });
    await flushTicks(2);
    assert.equal(latestVoice.ambientStandby, false);
    assert.match(container.textContent ?? "", /Listening · \d+s/);

    // Repeat keydown MUST be ignored
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "V", code: "KeyV", altKey: true, shiftKey: true, repeat: true, bubbles: true }));
    });
    assert.equal(latestVoice.ambientStandby, false, "auto-repeat Alt+Shift+V must be ignored");

    // Second non-repeat Alt+Shift+V returns cleanly to Standby
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "V", code: "KeyV", altKey: true, shiftKey: true, bubbles: true }));
    });
    await flushTicks(2);
    assert.equal(latestVoice.ambientStandby, true);

    // Open Voice settings popover -> Ambient switch, custom Wake word input, privacy copy, and dialog hotkey guard
    const settingsBtn = container.querySelector('button[aria-label="Voice settings"]') as HTMLButtonElement | null;
    assert.ok(settingsBtn);
    await act(async () => { settingsBtn.click(); });
    await flushTicks(2);

    const ambientSwitch = container.querySelector('button[role="switch"][aria-label="Ambient / Gaming mode"]') as HTMLButtonElement | null;
    assert.ok(ambientSwitch);
    assert.equal(ambientSwitch.getAttribute("aria-checked"), "true");
    assert.match(container.textContent ?? "", /No audio is saved to disk/);
    assert.match(container.textContent ?? "", /2m idle/);

    const wakeInput = container.querySelector('input[aria-label="Wake word"]') as HTMLInputElement | null;
    assert.ok(wakeInput);
    assert.equal(wakeInput.placeholder, "Auto (Flint)");

    // Alt+Shift+V inside the settings dialog / wake word input MUST be ignored!
    await act(async () => {
      wakeInput.focus();
      wakeInput.dispatchEvent(new KeyboardEvent("keydown", { key: "V", code: "KeyV", altKey: true, shiftKey: true, bubbles: true }));
    });
    assert.equal(latestVoice.ambientStandby, true, "Alt+Shift+V inside input/dialog must be ignored");

    // Muted precedence: mute beats ambient
    await act(async () => { latestVoice.toggleMute(); });
    assert.equal(latestVoice.muted, true);
    assert.equal(latestVoice.ambientStandby, false);
    await act(async () => { latestVoice.toggleMute(); });
    assert.equal(latestVoice.muted, false);
    assert.equal(latestVoice.ambientStandby, true);

    // Manual cadence precedence: disables wake-word gating and shows subtle note in settings
    await act(async () => { latestVoice.updatePrefs({ cadence: "manual" }); });
    await flushTicks(2);
    assert.equal(latestVoice.ambientStandby, false);
    assert.match(container.textContent ?? "", /Wake-word gating is off in Manual cadence/);
    await act(async () => { latestVoice.updatePrefs({ cadence: "normal" }); });
    await flushTicks(2);
    assert.equal(latestVoice.ambientStandby, true);

    // pausedAway precedence: switching thread pauses everything
    await renderDock({ agentName: "Flint", threadId: "t_other" });
    await flushTicks(2);
    assert.equal(latestVoice.pausedAway, true);
    assert.equal(latestVoice.ambientStandby, false);
    await renderDock({ agentName: "Flint", threadId: "t_ui" });
    await flushTicks(2);
    assert.equal(latestVoice.pausedAway, false);
    assert.equal(latestVoice.ambientStandby, true);

    // Short agent name ("AI") disables Ambient until a valid custom wake phrase ("Hey Buddy") is set!
    await renderDock({ agentName: "AI", threadId: "t_ui" });
    await flushTicks(2);
    assert.equal(latestVoice.ambientSupported, false);
    assert.equal(latestVoice.ambientStandby, false);

    await act(async () => { latestVoice.updatePrefs({ ambientWakeWord: "Hey Buddy" }); });
    await flushTicks(2);
    assert.equal(latestVoice.ambientSupported, true);
    assert.equal(latestVoice.ambientWakePhrase, "Hey Buddy");
    assert.equal(latestVoice.ambientStandby, true);
    assert.ok(container.textContent?.includes("Standing by"));
    assert.ok(container.textContent?.includes('Say "Hey Buddy" or tap Wake'));

    // Speak using the custom 2-word wake phrase -> wakes and strips cleanly!
    nextTranscript = "Hey, Buddy! Deploy staging";
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.deepEqual(submitted, ["Deploy staging"]);

    // Switch back to Flint, reopen Settings, and click Auto reset button -> clears custom wake word back to "Flint"!
    await renderDock({ agentName: "Flint", threadId: "t_ui" });
    await flushTicks(2);
    const reopenSettingsBtn = container.querySelector('button[aria-label="Voice settings"]') as HTMLButtonElement | null;
    assert.ok(reopenSettingsBtn);
    await act(async () => { reopenSettingsBtn.click(); });
    await flushTicks(2);
    const autoResetBtn = container.querySelector('button[aria-label="Reset wake word to auto (Flint)"]') as HTMLButtonElement | null;
    assert.ok(autoResetBtn, "Settings must show Auto reset button when custom wake word is set");
    await act(async () => { autoResetBtn.click(); });
    await flushTicks(2);
    assert.equal(latestVoice.prefs.ambientWakeWord, "");
    assert.equal(latestVoice.ambientWakePhrase, "Flint");
  } finally {
    win.localStorage.clear();
    await act(async () => { latestVoice?.stop(); root.unmount(); });
    container.remove();
  }
});

// ─── 8. Advisor R1 M1: Dictate follow-up mid-turn cutoff (reservedAtMs + latch on follow-up) ───

test("Advisor R1 M1: Dictate multi-chunk turn started inside follow-up window keeps ALL chunks even after window expires mid-sentence", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem("fg:voice:prefs:v1", JSON.stringify({
    mode: "dictate",
    ambientMode: true,
    cadence: "normal",
    earcons: false,
  }));
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;

  const submitted: string[] = [];
  let resolveChunk1!: (s: string) => void;
  const transcribeQueue: Array<() => Promise<string>> = [
    () => new Promise<string>((r) => { resolveChunk1 = r; }),
    async () => "and restart redis if needed",
  ];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      const next = transcribeQueue.shift();
      return Response.json({ text: next ? await next() : "" });
    }
    return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { status: 200 });
  }) as typeof fetch;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  try {
    await act(async () => {
      root.render(React.createElement(AmbientHarness, {
        agentName: "Flint",
        ambientFollowUpMs: 550,
        onSubmitMessage: (t) => { submitted.push(t); },
        onVoice: (v) => { latestVoice = v; },
      }));
    });

    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);

    // Wake into 550ms follow-up window
    await act(async () => { latestVoice.wakeAmbient(); });
    await flushTicks(2);
    assert.equal(latestVoice.ambientStandby, false);

    // Start speaking inside window (t ~ 0..340ms < 550ms) and pauseRamble to reserve Chunk 1 while inside window!
    fakeMicByteValue = 215;
    await advanceClock(t, act, 340);
    fakeMicByteValue = 128;
    await act(async () => { latestVoice.pauseRamble(); });
    await act(async () => { latestVoice.resumeRamble(); });

    // Wait past the 550ms follow-up window expiry (total ~640ms > 550ms) BEFORE Chunk 1 finishes and BEFORE Chunk 2 commits!
    await advanceClock(t, act, 300);
    await flushTicks(2);
    assert.equal(latestVoice.ambientFollowUpRemainingSec, 0, "follow-up window must have expired mid-turn");

    // Commit Chunk 2 AFTER window expiry (no wake word on either chunk!), then resolve Chunk 1!
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(3);
    await act(async () => { resolveChunk1("check the staging server logs"); });
    await flushTicks(6);

    assert.deepEqual(
      submitted,
      ["check the staging server logs and restart redis if needed"],
      "M1: both chunks must be preserved and submitted intact when turn started inside follow-up window",
    );
  } finally {
    fakeMicByteValue = 128;
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

// ─── 9. Advisor R1 M2: Live standby keeps "Hey Flint [pause] command" intact & buffers speech during bare-wake connect ───

test("Advisor R1 M2: Live standby does not split on chunkPauseMs and forwards speech arriving while bare-wake Live connect is in flight", async () => {
  win.localStorage.clear();
  win.localStorage.setItem("fg:voice:prefs:v1", JSON.stringify({
    mode: "live",
    ambientMode: true,
    cadence: "normal",
    earcons: false,
  }));
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;
  activeRecorders.length = 0;

  // Verify VAD config for Live standby disables mid-turn chunking (so "Hey Flint [1.2s pause] check logs" stays 1 clip)
  const standbyVadCfg = voice.resolveVadConfig({ cadence: "normal" }, { chunkPauseMs: null });
  let vad = voice.createVadState(0);
  vad = voice.stepVad(vad, 0.2, 0, standbyVadCfg).next;
  vad = voice.stepVad(vad, 0.2, 350, standbyVadCfg).next; // speechDetected = true
  // 1.3s pause (> normal chunkPauseMs 1200ms, < silenceCommitMs 2200ms) must NOT chunk or commit!
  const midPause = voice.stepVad(vad, 0.002, 1650, standbyVadCfg);
  assert.equal(midPause.shouldChunk, false, "Live standby must not split on short chunk pause");
  assert.equal(midPause.shouldCommit, false, "Live standby must wait for full silenceCommitMs");
  // User resumes speaking ("check logs") and then pauses for full 2.2s -> commits as one intact clip!
  vad = voice.stepVad(midPause.next, 0.2, 1800, standbyVadCfg).next;
  const endSilence = voice.stepVad(vad, 0.002, 4050, standbyVadCfg);
  assert.equal(endSilence.shouldCommit, true);

  // Now verify mounted bare-wake connect buffering + Advisor R2 sequence gate:
  // Clip 0 (pre-wake chatter "pull the boss left") starts BEFORE wake and resolves LATE after connect -> MUST BE DISCARDED!
  // Clip 1 ("Hey Flint") starts slow bare-wake Live connect; Clip 2 ("what's on my calendar?") arrives AFTER wake during connect -> forwarded via input_text + response.create!
  let resolvePreWakeChatter!: (s: string) => void;
  let holdLiveConnect = false;
  let resolveLiveConnect!: () => void;
  let activeClient!: { sent: Array<Record<string, unknown>>; emitEvent: (ev: Record<string, unknown>) => void };
  const transcribeQueue: Array<() => Promise<string>> = [
    () => new Promise<string>((r) => { resolvePreWakeChatter = r; }),
    async () => "Hey Flint",
    async () => "what's on my calendar?",
  ];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    if (url.endsWith("/api/transcribe")) {
      const next = transcribeQueue.shift();
      return Response.json({ text: next ? await next() : "" });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "POST") {
      return Response.json({ sdp: "v=0\r\n", callId: "rtc_m2_buf", model: "gpt-realtime-2.1-mini", voice: "marin" });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "DELETE") {
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  const liveConnectWebRtc: Parameters<typeof useVoiceMode>[0]["liveConnectWebRtc"] = async (opts) => {
    if (holdLiveConnect) {
      await new Promise<void>((r) => { resolveLiveConnect = r; });
    }
    const ans = await opts.sdpExchange("v=0\r\n", new AbortController().signal);
    const sent: Array<Record<string, unknown>> = [];
    activeClient = { sent, emitEvent: (ev) => opts.onEvent?.(ev) };
    return {
      send: (ev) => { sent.push(ev); return true; },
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
      root.render(React.createElement(AmbientHarness, {
        agentName: "Flint",
        liveConnectWebRtc,
        onVoice: (v) => { latestVoice = v; },
      }));
    });

    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    assert.equal(latestVoice.liveConnected, true);

    // Sleep into Live Standby, then hold the bare-wake reconnect in flight to verify buffering & sequence gating.
    holdLiveConnect = true;
    await act(async () => { latestVoice.sleepAmbient(); });
    await flushTicks(4);
    assert.equal(latestVoice.ambientStandby, true);

    // Clip 0 (pre-wake chatter) starts transcribing slowly BEFORE the wake!
    const rec0 = activeRecorders[activeRecorders.length - 1];
    assert.ok(rec0 && rec0.state === "recording");
    await act(async () => { rec0.stop(); });
    await flushTicks(2);

    // Clip 1 ("Hey Flint") triggers bare-wake Live connect (still in flight)
    const rec1 = activeRecorders[activeRecorders.length - 1];
    assert.ok(rec1 && rec1.state === "recording");
    await act(async () => { rec1.stop(); });
    await flushTicks(4);
    assert.equal(latestVoice.state, "connecting");

    // While Live connect is still in flight, Clip 2 ("what's on my calendar?") commits AFTER wake!
    const rec2 = activeRecorders[activeRecorders.length - 1];
    assert.ok(rec2 && rec2.state === "recording", "bare-wake connect must keep local capture active to buffer follow-up speech");
    await act(async () => { rec2.stop(); });
    await flushTicks(4);

    // Now finish Live WebRTC connect AND resolve the stale pre-wake chatter clip late!
    await act(async () => { resolveLiveConnect(); });
    await flushTicks(4);
    await act(async () => { resolvePreWakeChatter("pull the boss left"); });
    await flushTicks(6);

    assert.equal(latestVoice.liveConnected, true);
    const createdItems = activeClient.sent.filter((e) => e.type === "conversation.item.create");
    assert.equal(createdItems.length, 1, "stale pre-wake chatter clip resolving late must be discarded by sequence gate");
    assert.deepEqual(createdItems[0], {
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "what's on my calendar?" }],
      },
    });
    assert.equal(activeClient.sent.filter((e) => e.type === "response.create").length, 1);
  } finally {
    win.localStorage.clear();
    await act(async () => { latestVoice?.stop(); root.unmount(); });
    container.remove();
  }
});

// ─── 10. Advisor R1 M3 + m2 + m6: Live standby pending updates preserved & delivered on wake, m2 active-reply stop + brain reply refresh, m6 mid-connect pausedAway gate ───

test("Advisor R1 M3, m2, m6: updates arriving during Live Standby are counted, chimed once, and injected on wake; stop works over long replies; pausedAway mid-connect gates immediately", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem("fg:voice:prefs:v1", JSON.stringify({
    mode: "live",
    ambientMode: true,
    cadence: "normal",
    earcons: true,
  }));
  fakeMicTrack.enabled = true;
  earconStartCount = 0;

  let activeClient!: {
    sent: Array<Record<string, unknown>>;
    trackHistory: Array<MediaStreamTrack | null>;
    emitEvent: (ev: Record<string, unknown>) => void;
  };
  let holdConnect = false;
  let releaseConnect!: () => void;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    if (url.endsWith("/api/voice/realtime/session") && method === "POST") {
      return Response.json({ sdp: "v=0\r\n", callId: "rtc_m3", model: "gpt-realtime-2.1-mini", voice: "marin" });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "DELETE") {
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  const liveConnectWebRtc: Parameters<typeof useVoiceMode>[0]["liveConnectWebRtc"] = async (opts) => {
    if (holdConnect) {
      await new Promise<void>((r) => { releaseConnect = r; });
    }
    const ans = await opts.sdpExchange("v=0\r\n", new AbortController().signal);
    const sent: Array<Record<string, unknown>> = [];
    const trackHistory: Array<MediaStreamTrack | null> = [];
    activeClient = { sent, trackHistory, emitEvent: (ev) => opts.onEvent?.(ev) };
    return {
      send: (ev) => { sent.push(ev); return true; },
      setTrack: async (t) => { trackHistory.push(t); },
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

  const renderM3 = async (opts: {
    threadId?: string;
    assistantMessages: VoiceAssistantMessage[];
    isChatActive?: boolean;
  }) => {
    await act(async () => {
      root.render(React.createElement(AmbientHarness, {
        threadId: opts.threadId ?? "t_m3",
        agentName: "Flint",
        assistantMessages: opts.assistantMessages,
        isChatActive: opts.isChatActive ?? false,
        ambientFollowUpMs: 90,
        renderDock: true,
        liveConnectWebRtc,
        onVoice: (v) => { latestVoice = v; },
      }));
    });
  };

  try {
    // Existing pre-start history should NOT count as a waiting update!
    await renderM3({ assistantMessages: [{ id: "old_1", text: "Earlier conversation." }] });
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    assert.equal(latestVoice.liveConnected, true);
    await act(async () => { latestVoice.sleepAmbient(); });
    await flushTicks(4);
    assert.equal(latestVoice.ambientStandby, true);
    assert.equal(latestVoice.ambientPendingUpdatesCount, 0);

    // Worker/orchestrator update arrives while in Live Standby -> counted, dock shows badge, soft earcon plays once!
    const earconsBeforeUpdate = earconStartCount;
    await renderM3({
      assistantMessages: [
        { id: "old_1", text: "Earlier conversation." },
        { id: "w_1", text: "Worker finished deploying staging." },
      ],
    });
    await flushTicks(3);
    assert.equal(latestVoice.ambientPendingUpdatesCount, 1);
    assert.ok(container.textContent?.includes("1 update waiting"), "Dock must show waiting update badge");
    assert.equal(earconStartCount, earconsBeforeUpdate + 1, "soft notification earcon must play once on 0 -> >0");

    // Second update arrives -> count increments to 2, NO duplicate earcon!
    await renderM3({
      assistantMessages: [
        { id: "old_1", text: "Earlier conversation." },
        { id: "w_1", text: "Worker finished deploying staging." },
        { id: "w_2", text: "PR checks are green." },
      ],
    });
    await flushTicks(3);
    assert.equal(latestVoice.ambientPendingUpdatesCount, 2);
    assert.ok(container.textContent?.includes("2 updates waiting"));
    assert.equal(earconStartCount, earconsBeforeUpdate + 1, "subsequent waiting updates must not chime again");

    // Wake Live -> preserveWatermarks keeps watermarks and injects waiting updates immediately on connect!
    await act(async () => { latestVoice.wakeAmbient(); });
    await flushTicks(6);
    assert.equal(latestVoice.liveConnected, true);
    assert.equal(latestVoice.ambientPendingUpdatesCount, 0);
    const bgItem = activeClient.sent.find(
      (e) =>
        e.type === "conversation.item.create" &&
        JSON.stringify(e).includes("Worker finished deploying staging."),
    );
    assert.ok(bgItem, "M3: updates arriving during Live Standby must NOT be erased on wake and must be injected");

    // Finish background response & advance past 90ms Dictate window -> Live stays awake, and "stop" over a long reply cancels without re-triggering speech!
    await act(async () => {
      activeClient.emitEvent({ type: "response.done", response: { id: "r_bg" } });
    });
    await advanceClock(t, act, 120);
    await flushTicks(2);
    assert.equal(latestVoice.ambientStandby, false, "Ambient Live must stay awake past short Dictate follow-up window");

    activeClient.sent.length = 0;
    await act(async () => {
      activeClient.emitEvent({ type: "response.created", response: { id: "r_long" } });
      activeClient.emitEvent({ type: "response.output_item.added", item: { type: "message", id: "item_long" } });
      activeClient.emitEvent({ type: "output_audio_buffer.started", item_id: "item_long" });
      activeClient.emitEvent({ type: "input_audio_buffer.speech_started", item_id: "item_stop" });
      activeClient.emitEvent({ type: "input_audio_buffer.speech_stopped" });
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_stop",
        transcript: "stop",
        logprobs: [{ logprob: -0.05 }],
      });
    });
    assert.equal(activeClient.sent.some((e) => e.type === "response.cancel"), true, "'stop' over active reply must cancel playback");
    assert.equal(activeClient.sent.some((e) => e.type === "response.create"), false, "pure 'stop' must not fire a new spoken reply");
    await act(async () => {
      activeClient.emitEvent({ type: "response.done", response: { id: "r_long", status: "cancelled" } });
    });

    // Voice-initiated send_to_brain background reply keeps Live awake and resets the idle timer!
    await act(async () => {
      activeClient.emitEvent({
        type: "response.function_call_arguments.done",
        call_id: "call_brain_m2",
        name: "send_to_brain",
        arguments: JSON.stringify({ request: "Check the database status" }),
      });
    });
    await flushTicks(4);
    await act(async () => {
      activeClient.emitEvent({ type: "response.done", response: { id: "r_tool_out" } });
    });
    await advanceClock(t, act, 120);
    await flushTicks(2);
    assert.equal(latestVoice.ambientStandby, false);

    // Brain reply lands -> background_update with userInitiated: true -> finishes speaking -> Live stays open!
    await renderM3({
      assistantMessages: [
        { id: "old_1", text: "Earlier conversation." },
        { id: "w_1", text: "Worker finished deploying staging." },
        { id: "w_2", text: "PR checks are green." },
        { id: "brain_1", text: "Database is healthy with 0 slow queries." },
      ],
    });
    await flushTicks(3);
    await act(async () => {
      activeClient.emitEvent({ type: "response.created", response: { id: "r_brain_reply" } });
      activeClient.emitEvent({ type: "output_audio_buffer.started", item_id: "item_br" });
      activeClient.emitEvent({ type: "response.done", response: { id: "r_brain_reply" } });
      activeClient.emitEvent({ type: "output_audio_buffer.stopped" });
    });
    await flushTicks(2);
    assert.equal(latestVoice.ambientStandby, false, "voice-initiated send_to_brain reply must keep Live open");

    // m6: Navigating away (pausedAway) mid-connect must immediately gate the track once connect resolves!
    await act(async () => { latestVoice.stop(); });
    await flushTicks(2);
    holdConnect = true;
    await act(async () => { latestVoice.updatePrefs({ ambientMode: false }); });
    await flushTicks(2);
    let startPromise!: Promise<void>;
    await act(async () => {
      startPromise = latestVoice.start();
    });
    await flushTicks(3);
    // Navigate away while connect() is still in flight
    await renderM3({ threadId: "t_other_away", assistantMessages: [] });
    await flushTicks(2);
    await act(async () => {
      releaseConnect();
      await startPromise;
    });
    await flushTicks(4);
    assert.equal(latestVoice.pausedAway, true);
    assert.equal(
      activeClient.trackHistory.includes(null),
      true,
      "m6: navigating away mid-connect must immediately call setTrack(null) to gate outbound audio",
    );
  } finally {
    win.localStorage.clear();
    await act(async () => { latestVoice?.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("Ambient mode scopes non-matching wake prompt to standby checks, rejects prompt echoes, and emits standby_error on non-abort failures", async (t) => {
  const resetClock = enableVoiceClock(t);
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;
  activeRecorders.length = 0;

  const capturedPrompts: Array<FormDataEntryValue | null> = [];
  let transcribeBehavior: "ok" | "echo" | "error" | "abort" | "wake" = "ok";
  let liveConnectCount = 0;
  const submitted: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    if (url.endsWith("/api/voice/realtime/session") && method === "POST") {
      return Response.json({ sdp: "v=0\r\n", callId: "rtc_prompt_init", model: "gpt-realtime-2.1-mini", voice: "marin" });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "DELETE") {
      return Response.json({ ok: true });
    }
    if (url.endsWith("/api/transcribe")) {
      const form = init?.body as FormData;
      const sentPrompt = form?.get("prompt") ?? null;
      capturedPrompts.push(sentPrompt);
      if (transcribeBehavior === "error") {
        return Response.json({ error: "Upstream STT unavailable during standby" }, { status: 400 });
      }
      if (transcribeBehavior === "abort") {
        throw new DOMException("Aborted", "AbortError");
      }
      if (transcribeBehavior === "echo") {
        return Response.json({
          text: typeof sentPrompt === "string" ? sentPrompt : "Speaker may address Flint (Hey Flint).",
        });
      }
      if (transcribeBehavior === "wake") {
        return Response.json({ text: "Jarvis check the logs" });
      }
      return Response.json({ text: "just background chatter" });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  try {
    // 1. Ambient Live Standby passes non-matching wake context sentence as prompt
    win.localStorage.setItem(voice.VOICE_PREFS_STORAGE_KEY, JSON.stringify({
      mode: "live",
      ambientMode: true,
      ambientWakeWord: "",
      cadence: "normal",
    }));
    await act(async () => {
      root.render(React.createElement(AmbientHarness, {
        agentName: "Flint",
        onSubmitMessage: (t) => { submitted.push(t); },
        liveConnectWebRtc: async () => {
          liveConnectCount += 1;
          return {
            send: () => true,
            setTrack: async () => {},
            close: () => {},
            getState: () => "connected",
            callId: "rtc_never",
            maxDurationMs: 900_000,
          };
        },
        onVoice: (v) => { latestVoice = v; },
      }));
    });
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    assert.equal(liveConnectCount, 1, "start() connects Live awake initially");
    liveConnectCount = 0;
    await act(async () => { latestVoice.sleepAmbient(); });
    await flushTicks(4);
    assert.equal(latestVoice.ambientStandby, true);

    const rec1 = activeRecorders[activeRecorders.length - 1];
    assert.ok(rec1, "expected standby MediaRecorder");
    fakeMicByteValue = 180;
    await advanceClock(t, act, 90);
    fakeMicByteValue = 128;
    await act(async () => { rec1.stop(); });
    await flushTicks(6);
    assert.equal(
      capturedPrompts[0],
      "Speaker may address Flint (Hey Flint).",
      "Ambient Live Standby must pass context sentence prompt to /api/transcribe",
    );

    // 2. When STT echoes the exact sent prompt in Ambient Live Standby, NO wake fires and an echo verdict is emitted
    transcribeBehavior = "echo";
    const recEcho = activeRecorders[activeRecorders.length - 1];
    assert.ok(recEcho, "expected echo standby MediaRecorder");
    fakeMicByteValue = 180;
    await advanceClock(t, act, 90);
    fakeMicByteValue = 128;
    await act(async () => { recEcho.stop(); });
    await flushTicks(6);
    assert.equal(liveConnectCount, 0, "verbatim prompt echo must NEVER trigger Live wake");
    assert.equal(latestVoice.ambientStandby, true);
    const liveEchoEv = latestVoice.debugBus.getSnapshot().events.find((e) => e.code === "echo");
    assert.ok(liveEchoEv, "expected echo verdict on debugBus for prompt echo");

    // 3. Non-abort standby transcribe error emits standby_error to debugBus without breaking standby
    transcribeBehavior = "error";
    const rec2 = activeRecorders[activeRecorders.length - 1];
    assert.ok(rec2, "expected second standby MediaRecorder");
    fakeMicByteValue = 180;
    await advanceClock(t, act, 90);
    fakeMicByteValue = 128;
    await act(async () => { rec2.stop(); });
    await flushTicks(6);
    const errEventsAfterFail = latestVoice.debugBus.getSnapshot().events.filter((e) => e.code === "standby_error");
    assert.equal(errEventsAfterFail.length, 1, "expected one standby_error event on debugBus");
    assert.equal(errEventsAfterFail[0].kind, "standby");
    assert.equal(errEventsAfterFail[0].label, "Standby transcribe error");
    assert.match(errEventsAfterFail[0].detail || "", /Upstream STT unavailable during standby/);
    assert.equal(latestVoice.ambientStandby, true, "standby must remain active after transient error");

    // 4. AbortError does NOT emit standby_error
    transcribeBehavior = "abort";
    const rec3 = activeRecorders[activeRecorders.length - 1];
    assert.ok(rec3, "expected third standby MediaRecorder");
    fakeMicByteValue = 180;
    await advanceClock(t, act, 90);
    fakeMicByteValue = 128;
    await act(async () => { rec3.stop(); });
    await flushTicks(6);
    const errEventsAfterAbort = latestVoice.debugBus.getSnapshot().events.filter((e) => e.code === "standby_error");
    assert.equal(errEventsAfterAbort.length, 1, "AbortError must not emit standby_error");

    // 5. Ambient Dictate standby passes context sentence prompt, rejects prompt echo, and emits standby_error on failure
    transcribeBehavior = "echo";
    await act(async () => { latestVoice.stop(); });
    await flushTicks(2);
    await act(async () => {
      latestVoice.updatePrefs({ mode: "dictate", dictateEngine: "batch", ambientMode: true, ambientWakeWord: "Jarvis" });
    });
    await flushTicks(2);
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    await act(async () => { latestVoice.sleepAmbient(); });
    await flushTicks(2);
    const idxDictateEcho = capturedPrompts.length;
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.equal(
      capturedPrompts[idxDictateEcho],
      "Speaker may address Jarvis (Hey Jarvis).",
      "Ambient Dictate standby must pass custom wakePhrase context prompt",
    );
    assert.equal(submitted.length, 0, "Ambient Dictate verbatim prompt echo must NOT submit or wake");
    assert.equal(latestVoice.draftText, "", "Ambient Dictate prompt echo must leave draft empty");

    // Non-abort error in Ambient Dictate standby also emits standby_error
    transcribeBehavior = "error";
    const errCountBeforeDictateErr = latestVoice.debugBus.getSnapshot().events.filter((e) => e.code === "standby_error").length;
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    const errCountAfterDictateErr = latestVoice.debugBus.getSnapshot().events.filter((e) => e.code === "standby_error").length;
    assert.equal(errCountAfterDictateErr, errCountBeforeDictateErr + 1, "Ambient Dictate standby error must emit standby_error");

    // 6. Ambient Dictate latched turn: chunk 1 (standby) sends prompt and latches; chunk 2 (latched) MUST NOT send prompt
    transcribeBehavior = "wake";
    const idxLatchFirst = capturedPrompts.length;
    // Speak >260ms so heardSpeech becomes true, then pauseRamble to capture chunk 1 as background draft slot
    fakeMicByteValue = 210;
    await advanceClock(t, act, 340);
    fakeMicByteValue = 128;
    await act(async () => { latestVoice.pauseRamble(); });
    await flushTicks(6);
    assert.equal(capturedPrompts[idxLatchFirst], "Speaker may address Jarvis (Hey Jarvis).");
    assert.equal(latestVoice.draftText, "check the logs", "chunk 1 should latch Ambient Dictate turn");

    transcribeBehavior = "ok";
    const idxLatchSecond = capturedPrompts.length;
    await act(async () => { latestVoice.resumeRamble(); });
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.equal(capturedPrompts[idxLatchSecond], null, "Latched Ambient Dictate chunk must NOT send wake prompt");

    // 7. Ambient Dictate follow-up window clip MUST NOT send prompt
    await act(async () => { latestVoice.stop(); });
    await flushTicks(2);
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    await act(async () => { latestVoice.wakeAmbient(); });
    await flushTicks(2);
    const idxFollowUp = capturedPrompts.length;
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.equal(capturedPrompts[idxFollowUp], null, "Follow-up window clip must NOT send wake prompt");

    // 8. Non-ambient Dictate omits prompt
    await act(async () => { latestVoice.stop(); });
    await flushTicks(2);
    await act(async () => {
      latestVoice.updatePrefs({ mode: "dictate", dictateEngine: "batch", ambientMode: false });
    });
    await flushTicks(2);
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    const countBeforeNormal = capturedPrompts.length;
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.equal(capturedPrompts[countBeforeNormal], null, "Non-ambient Dictate must omit prompt");
  } finally {
    win.localStorage.clear();
    await act(async () => { latestVoice?.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

// ─── Ambient Dictate wake word while a turn is in flight (thinking / speaking) ───

test("Ambient Dictate: wake word while thinking or speaking is captured and sent as a steer; chatter is ignored; dock is honest", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem("fg:voice:prefs:v1", JSON.stringify({
    mode: "dictate",
    ambientMode: true,
    cadence: "quick",
    earcons: false,
    responseStyle: "direct",
  }));
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;
  autoFinishPlayback = true;
  activePlaybacks = [];

  const submitted: string[] = [];
  const transcribeQueue: string[] = [];
  let transcribeCalls = 0;
  let stopGenerationCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      transcribeCalls += 1;
      return Response.json({ text: transcribeQueue.shift() ?? "" });
    }
    if (url.endsWith("/api/voice/speak")) {
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  const renderState = async (
    isChatActive: boolean,
    assistantMessages: VoiceAssistantMessage[] = [],
    dockVoiceOverride?: Partial<ComposerVoice>,
    blocked?: VoiceBlockedState | null,
  ) => {
    await act(async () => {
      root.render(React.createElement(AmbientHarness, {
        blocked,
        agentName: "Flint",
        isWorkspaceSession: true,
        isChatActive,
        assistantMessages,
        renderDock: true,
        dockVoiceOverride,
        ttsEchoWindowMs: 300,
        onSubmitMessage: (t) => { submitted.push(t); },
        onStopGeneration: () => { stopGenerationCalls += 1; },
        onVoice: (v) => { latestVoice = v; },
      }));
    });
  };

  // Loud speech then enough silence for the quick cadence (1400ms) to end the utterance.
  const speak = async () => {
    fakeMicByteValue = 215;
    await advanceClock(t, act, 420);
    fakeMicByteValue = 128;
    await advanceClock(t, act, 1650);
    await flushTicks(6);
  };

  try {
    await renderState(false);
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    await act(async () => { latestVoice.sleepAmbient(); });
    await flushTicks(2);

    // Kick off a turn with a normal wake-word utterance.
    transcribeQueue.push("Flint, check the server");
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.deepEqual(submitted, ["check the server"]);
    await renderState(true);
    await flushTicks(2);
    assert.equal(latestVoice.state, "thinking");
    assert.equal(latestVoice.ambientWakeWatch, true, "wake watch must be capturing while thinking");
    // Caption clears during long turns (e.g. after the thinking ack); the idle caption must stay honest.
    await renderState(true, [], { caption: "" });
    assert.ok(
      container.textContent?.includes('Say "Flint" to steer'),
      "dock must say the wake word steers while the agent works",
    );
    assert.equal(container.textContent?.includes("Speak naturally"), false, "dock must not invite free speech that is not captured");
    await renderState(true);

    // Unaddressed chatter while thinking is transcribed as a standby check and dropped.
    const callsBeforeChatter = transcribeCalls;
    transcribeQueue.push("nice pull, stack on the tank");
    await speak();
    assert.equal(transcribeCalls, callsBeforeChatter + 1, "speech while thinking must be captured and wake-checked");
    assert.deepEqual(submitted, ["check the server"]);
    assert.equal(latestVoice.state, "thinking");

    // Wake word + message while thinking is sent as a steer without stopping generation.
    transcribeQueue.push("Flint, also restart redis");
    await speak();
    assert.deepEqual(submitted, ["check the server", "also restart redis"]);
    assert.equal(stopGenerationCalls, 0, "a spoken steer must not stop the running turn");
    assert.equal(latestVoice.state, "thinking");

    // Bare wake while thinking opens the follow-up window; the next utterance steers without the wake word.
    transcribeQueue.push("Hey Flint");
    await speak();
    assert.equal(submitted.length, 2, "bare wake must not submit");
    assert.equal(latestVoice.state, "thinking");
    transcribeQueue.push("and check the disk too");
    await speak();
    assert.deepEqual(submitted, ["check the server", "also restart redis", "and check the disk too"]);

    // Speaking: the agent saying its own name leaks into the mic and must not steer.
    autoFinishPlayback = false;
    const replyText = "Flint, redis restarted and the disk check is running. Hang tight.";
    await renderState(true, [{ id: "r1", text: replyText }]);
    await flushTicks(8);
    assert.equal(latestVoice.state, "speaking");
    assert.equal(activePlaybacks.length > 0, true);
    const countBeforeEcho = submitted.length;
    // Playback is still running well past the echo window; the playing chunk must still count as an echo source.
    await advanceClock(t, act, 500);
    transcribeQueue.push("Flint, Redis restarted and the disk check is running");
    await speak();
    assert.equal(submitted.length, countBeforeEcho, "the agent's own TTS echo must never steer");
    assert.equal(activePlaybacks[0].stopped, false, "own-speech echo must not stop playback");
    assert.equal(latestVoice.state, "speaking");

    // A pure voice-output command mid-reply adjusts playback and leaves the turn alone.
    const rateBefore = latestVoice.prefs.speechRate;
    transcribeQueue.push("Flint, slow down");
    await speak();
    assert.equal(submitted.length, countBeforeEcho, "output commands are not sent to the agent");
    assert.equal(latestVoice.state, "speaking", "an output command must never flip a running turn to listening");
    assert.equal(activePlaybacks[0].stopped, false, "an output command must not stop playback");
    assert.ok(latestVoice.prefs.speechRate < rateBefore, "slow down lowers the speech rate");
    assert.equal(latestVoice.ambientWakeWatch, true);

    // While a permission dialog is up the watch neither captures nor transcribes.
    const blockedState = { dialogUp: true, route: "answer" as const, kind: "permission" as const, question: "Allow Bash?" };
    await renderState(true, [{ id: "r1", text: replyText }], undefined, blockedState);
    await flushTicks(2);
    assert.equal(latestVoice.state, "speaking");
    const callsBeforeBlocked = transcribeCalls;
    transcribeQueue.push("Flint, yes go ahead");
    await speak();
    assert.equal(transcribeCalls, callsBeforeBlocked, "no capture or transcribe while a dialog is up");
    transcribeQueue.length = 0;
    await renderState(true, [{ id: "r1", text: replyText }]);
    await flushTicks(2);

    // Talking over the reply with different words still steers and stops playback.
    transcribeQueue.push("Flint, skip the disk check");
    await speak();
    assert.equal(activePlaybacks[0].stopped, true, "wake word while speaking must stop playback");
    assert.deepEqual(submitted.at(-1), "skip the disk check");
    assert.equal(stopGenerationCalls, 0);

    // A follow-up window left open from before the turn must not let mid-turn chatter through as a steer.
    autoFinishPlayback = true;
    await renderState(false, [{ id: "r1", text: replyText }, { id: "r2", text: "Skipped it." }]);
    await flushTicks(8);
    assert.equal(latestVoice.state, "listening");
    assert.ok(latestVoice.ambientFollowUpRemainingSec > 0, "spoken turn completion opens the follow-up window");
    transcribeQueue.push("what about the cache");
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.equal(submitted.at(-1), "what about the cache");
    await renderState(true, [{ id: "r1", text: replyText }, { id: "r2", text: "Skipped it." }]);
    await flushTicks(2);
    assert.equal(latestVoice.state, "thinking");
    const countBeforeLeftover = submitted.length;
    transcribeQueue.push("nice shot, push left");
    await speak();
    assert.equal(submitted.length, countBeforeLeftover, "chatter mid-turn needs the wake word even if a follow-up window is still open");
  } finally {
    autoFinishPlayback = true;
    fakeMicByteValue = 128;
    win.localStorage.clear();
    await act(async () => { latestVoice?.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});
test("isLikelyTtsEcho: rejects the agent's own speech, keeps user steers that only share a few words", () => {
  const spoken = ["Flint, the deploy finished and staging looks healthy."];
  assert.equal(voice.isLikelyTtsEcho("Flint, the deploy finished and staging looks healthy", spoken), true);
  assert.equal(voice.isLikelyTtsEcho("Flint the deploy finished, staging looks healthy.", spoken), true);
  assert.equal(voice.isLikelyTtsEcho("Flint, roll back production instead", spoken), false);
  assert.equal(voice.isLikelyTtsEcho("Flint, redeploy staging with the old build", spoken), false);
  assert.equal(voice.isLikelyTtsEcho("Flint, the deploy finished and staging looks healthy", []), false);
  assert.equal(voice.isLikelyTtsEcho("", spoken), false);
  // Short answers to the agent's own question are not treated as echo.
  assert.equal(voice.isLikelyTtsEcho("stop the deploy", ["Should I stop the deploy?"]), false);
  assert.equal(voice.isLikelyTtsEcho("Should I stop the deploy now, or wait for staging?", ["Should I stop the deploy now, or wait for staging?"]), true);
});

// ─── Mid-turn wake watch races: follow-up window reuse, queued steers, worklet capture ───

type TranscribeQueueItem = string | Promise<string> | ((clip: Blob) => string);

function makeAmbientTranscribeFetch(queue: TranscribeQueueItem[], uploads?: Blob[]) {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      const clip = (init?.body as FormData).get("file") as Blob;
      if (uploads) uploads.push(clip);
      const next = queue.shift();
      const text = next === undefined ? "" : typeof next === "function" ? next(clip) : await next;
      return Response.json({ text });
    }
    if (url.endsWith("/api/voice/speak")) {
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

test("Ambient wake watch races: a used follow-up window needs the wake word again, and an overlapping steer queues behind the in-flight one", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem("fg:voice:prefs:v1", JSON.stringify({
    mode: "dictate",
    ambientMode: true,
    cadence: "quick",
    earcons: false,
    responseStyle: "direct",
  }));
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;
  autoFinishPlayback = true;

  const submitted: string[] = [];
  let submitGate: Promise<void> | null = null;
  const queue: TranscribeQueueItem[] = [];
  globalThis.fetch = makeAmbientTranscribeFetch(queue);

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;
  const render = async (isChatActive: boolean) => {
    await act(async () => {
      root.render(React.createElement(AmbientHarness, {
        agentName: "Flint",
        isWorkspaceSession: true,
        isChatActive,
        onSubmitMessage: async (t) => {
          submitted.push(t);
          if (submitGate) await submitGate;
          if (t === "trigger a failure") throw new Error("send failed");
        },
        onVoice: (v) => { latestVoice = v; },
      }));
    });
  };
  const speak = async () => {
    fakeMicByteValue = 215;
    await advanceClock(t, act, 420);
    fakeMicByteValue = 128;
    await advanceClock(t, act, 1650);
    await flushTicks(4);
  };

  try {
    await render(false);
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    await act(async () => { latestVoice.sleepAmbient(); });
    await flushTicks(2);
    queue.push("Flint, check the server");
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    await render(true);
    await flushTicks(2);
    assert.equal(latestVoice.state, "thinking");
    assert.deepEqual(submitted, ["check the server"]);

    // Bare wake opens the mid-turn follow-up window.
    queue.push("Hey Flint");
    await speak();
    assert.equal(submitted.length, 1);

    // Two clips are captured inside the window while /api/transcribe is slow.
    const clipA = deferred<string>();
    const clipB = deferred<string>();
    queue.push(clipA.promise, clipB.promise);
    await speak();
    await speak();
    // The later chatter clip finishes transcribing first; verdicts still run in capture order.
    await act(async () => { clipB.resolve("nice shot, push left"); });
    await flushTicks(6);
    assert.deepEqual(submitted, ["check the server"], "a later clip must wait for the earlier clip's verdict");
    await act(async () => { clipA.resolve("roll back production"); });
    await flushTicks(6);
    assert.deepEqual(
      submitted,
      ["check the server", "roll back production"],
      "a second clip reserved in a follow-up window already used by the first must not steer without the wake word",
    );

    // Overlapping addressed steers: the second queues behind the first's in-flight submit.
    const clipC = deferred<string>();
    const clipD = deferred<string>();
    queue.push(clipC.promise, clipD.promise);
    await speak();
    await speak();
    const gate = deferred<void>();
    submitGate = gate.promise;
    await act(async () => { clipD.resolve("Flint, and page the on-call"); });
    await flushTicks(6);
    assert.equal(submitted.at(-1), "roll back production", "a later steer can't jump ahead of an earlier one");
    await act(async () => { clipC.resolve("Flint, pause the deploy"); });
    await flushTicks(6);
    assert.equal(submitted.at(-1), "pause the deploy");
    assert.equal(submitted.includes("and page the on-call"), false, "second steer waits while the first submit is in flight");
    submitGate = null;
    await act(async () => { gate.resolve(); });
    await advanceClock(t, act, 250);
    await flushTicks(6);
    assert.deepEqual(submitted.slice(-2), ["pause the deploy", "and page the on-call"], "queued steer is sent after the in-flight one");

    // A failed send drops the steer with a toast, keeps the turn running, and doesn't block the next steer.
    queue.push("Flint, trigger a failure");
    await speak();
    assert.equal(submitted.at(-1), "trigger a failure");
    assert.equal(latestVoice.state, "thinking", "a failed mid-turn steer must not flip the turn to listening");
    assert.equal(latestVoice.draftText, "", "a failed mid-turn steer is dropped, not kept as a draft");
    assert.ok(latestVoice.voiceToast?.includes("Couldn't send that steer"));
    queue.push("Flint, check the logs instead");
    await speak();
    assert.equal(submitted.at(-1), "check the logs instead", "the next steer goes straight through");
  } finally {
    fakeMicByteValue = 128;
    win.localStorage.clear();
    await act(async () => { latestVoice?.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

function installAmbientMockWorklet() {
  const proto = FakeAudioContext.prototype as unknown as Record<string, unknown>;
  const prevWorkletNode = (globalThis as Record<string, unknown>).AudioWorkletNode;
  const prevAudioWorklet = proto.audioWorklet;
  let activePort: { onmessage: ((e: MessageEvent) => void) | null } | null = null;
  class MockAudioWorkletNode {
    port = { onmessage: null as ((e: MessageEvent) => void) | null };
    connect() {}
    disconnect() {}
    constructor() {
      activePort = this.port;
    }
  }
  proto.audioWorklet = { addModule: async () => {} };
  (globalThis as Record<string, unknown>).AudioWorkletNode = MockAudioWorkletNode;
  return {
    pushPcm: (samples: Float32Array) => { activePort?.onmessage?.({ data: samples } as MessageEvent); },
    restore: () => {
      if (prevWorkletNode === undefined) delete (globalThis as Record<string, unknown>).AudioWorkletNode;
      else (globalThis as Record<string, unknown>).AudioWorkletNode = prevWorkletNode;
      if (prevAudioWorklet === undefined) delete proto.audioWorklet;
      else proto.audioWorklet = prevAudioWorklet;
    },
  };
}

test("Ambient wake watch on the AudioWorklet path: steers from the ring buffer, re-pauses a worklet it unpaused, and hands capture back to the listener", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem("fg:voice:prefs:v1", JSON.stringify({
    mode: "dictate",
    ambientMode: true,
    cadence: "quick",
    earcons: false,
    responseStyle: "direct",
  }));
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;
  autoFinishPlayback = true;

  const { VoicePcmCapture } = await import("../lib/voice-capture" + ".ts");
  const captures = new Set<InstanceType<typeof VoicePcmCapture>>();
  const origSetPaused = VoicePcmCapture.prototype.setPaused;
  VoicePcmCapture.prototype.setPaused = function (this: InstanceType<typeof VoicePcmCapture>, paused: boolean) {
    captures.add(this);
    return origSetPaused.call(this, paused);
  };
  const mock = installAmbientMockWorklet();

  const submitted: string[] = [];
  const uploads: Blob[] = [];
  const queue: TranscribeQueueItem[] = [];
  globalThis.fetch = makeAmbientTranscribeFetch(queue, uploads);

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;
  const render = async (isChatActive: boolean, assistantMessages: VoiceAssistantMessage[] = []) => {
    await act(async () => {
      root.render(React.createElement(AmbientHarness, {
        agentName: "Flint",
        isWorkspaceSession: true,
        isChatActive,
        assistantMessages,
        onSubmitMessage: (t) => { submitted.push(t); },
        onVoice: (v) => { latestVoice = v; },
      }));
    });
  };
  const sine = (ms: number, amp: number) => {
    const n = Math.round((48_000 * ms) / 1000);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * 300 * i) / 48_000);
    return out;
  };
  const speak = async () => {
    fakeMicByteValue = 215;
    mock.pushPcm(sine(420, 0.35));
    await advanceClock(t, act, 420);
    fakeMicByteValue = 128;
    mock.pushPcm(new Float32Array(Math.round(48_000 * 0.2)));
    await advanceClock(t, act, 1650);
    await flushTicks(4);
  };

  try {
    await render(false);
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    await act(async () => { latestVoice.sleepAmbient(); });
    await flushTicks(2);
    assert.equal(captures.size > 0, true, "worklet capture must be attached");
    const capture = [...captures][0];

    // Standby listener (worklet) starts the turn.
    queue.push("Flint, check the server");
    await speak();
    assert.deepEqual(submitted, ["check the server"]);
    await render(true);
    await flushTicks(2);
    assert.equal(latestVoice.state, "thinking");
    assert.equal(latestVoice.ambientWakeWatch, true);

    // Wake watch takes the segment from the worklet ring and steers.
    const uploadsBefore = uploads.length;
    queue.push("Flint, also restart redis");
    await speak();
    assert.equal(uploads.length, uploadsBefore + 1);
    assert.equal(uploads.at(-1)?.type, "audio/wav", "worklet clips upload as WAV");
    assert.deepEqual(submitted, ["check the server", "also restart redis"]);

    // A worklet paused before the watch starts is unpaused for capture and re-paused when the watch ends.
    await act(async () => { latestVoice.updatePrefs({ ambientMode: false }); });
    await flushTicks(2);
    assert.equal(latestVoice.ambientWakeWatch, false);
    capture.setPaused(true);
    await act(async () => { latestVoice.updatePrefs({ ambientMode: true }); });
    await flushTicks(2);
    assert.equal(latestVoice.ambientWakeWatch, true);
    assert.equal(capture.isPaused, false, "wake watch must unpause the worklet to capture");
    await act(async () => { latestVoice.updatePrefs({ ambientMode: false }); });
    await flushTicks(2);
    assert.equal(capture.isPaused, true, "wake watch cleanup must undo its own setPaused(false)");
    await act(async () => { latestVoice.updatePrefs({ ambientMode: true }); });
    await flushTicks(2);

    // Turn ends: the regular listener owns the worklet again and captures the next wake-word turn.
    await render(false, [{ id: "r1", text: "Done." }]);
    await flushTicks(8);
    assert.equal(latestVoice.state, "listening");
    assert.equal(latestVoice.ambientWakeWatch, false);
    assert.equal(capture.isPaused, false);
    // The spoken turn opened a follow-up window, so the regular listener submits the text verbatim.
    const countBeforeNext = submitted.length;
    queue.push("Flint, what's next");
    await speak();
    assert.equal(submitted.length, countBeforeNext + 1);
    assert.equal(submitted.at(-1), "Flint, what's next");
  } finally {
    VoicePcmCapture.prototype.setPaused = origSetPaused;
    mock.restore();
    fakeMicByteValue = 128;
    win.localStorage.clear();
    await act(async () => { latestVoice?.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("Ambient wake watch: a steer still queued at the deadline is dropped with a toast and the error earcon", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem("fg:voice:prefs:v1", JSON.stringify({
    mode: "dictate",
    ambientMode: true,
    cadence: "quick",
    earcons: true,
    responseStyle: "direct",
  }));
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;
  autoFinishPlayback = true;

  const submitted: string[] = [];
  let submitGate: Promise<void> | null = null;
  const queue: TranscribeQueueItem[] = [];
  globalThis.fetch = makeAmbientTranscribeFetch(queue);

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;
  const render = async (isChatActive: boolean) => {
    await act(async () => {
      root.render(React.createElement(AmbientHarness, {
        agentName: "Flint",
        isWorkspaceSession: true,
        isChatActive,
        wakeSteerQueueMaxMs: 400,
        onSubmitMessage: async (t) => { submitted.push(t); if (submitGate) await submitGate; },
        onVoice: (v) => { latestVoice = v; },
      }));
    });
  };
  const speak = async () => {
    fakeMicByteValue = 215;
    await advanceClock(t, act, 420);
    fakeMicByteValue = 128;
    await advanceClock(t, act, 1650);
    await flushTicks(4);
  };

  const gate = deferred<void>();
  try {
    await render(false);
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    await act(async () => { latestVoice.sleepAmbient(); });
    await flushTicks(2);
    queue.push("Flint, check the server");
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    await render(true);
    await flushTicks(2);
    assert.equal(latestVoice.state, "thinking");

    // Steer A hangs in onSubmit, holding the commit busy.
    submitGate = gate.promise;
    queue.push("Flint, pause the deploy");
    await speak();
    assert.equal(submitted.at(-1), "pause the deploy");

    // Steer B queues behind it, and is dropped once the (test-shortened) deadline passes.
    const clipB = deferred<string>();
    queue.push(clipB.promise);
    await speak();
    await act(async () => { clipB.resolve("Flint, and page the on-call"); });
    await flushTicks(2);
    const earconsBefore = earconStartCount;
    assert.equal(latestVoice.voiceToast ?? null, null);
    await advanceClock(t, act, 650);
    await flushTicks(4);
    assert.ok(latestVoice.voiceToast?.includes("Didn't send that steer"), "give-up must show a toast");
    assert.ok(earconStartCount > earconsBefore, "give-up must play the error earcon");
    assert.equal(latestVoice.state, "thinking", "give-up leaves the running turn alone");

    // Releasing A afterwards never sends the stale steer.
    submitGate = null;
    await act(async () => { gate.resolve(); });
    await advanceClock(t, act, 250);
    await flushTicks(4);
    assert.equal(submitted.includes("and page the on-call"), false);
  } finally {
    gate.resolve();
    fakeMicByteValue = 128;
    win.localStorage.clear();
    await act(async () => { latestVoice?.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("Ambient wake watch on the AudioWorklet path: a steer's commit keeps the next steer the watch is still recording", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem("fg:voice:prefs:v1", JSON.stringify({
    mode: "dictate",
    ambientMode: true,
    cadence: "quick",
    earcons: false,
    responseStyle: "direct",
  }));
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;
  autoFinishPlayback = true;
  const mock = installAmbientMockWorklet();

  const submitted: string[] = [];
  const uploads: Blob[] = [];
  const queue: TranscribeQueueItem[] = [];
  globalThis.fetch = makeAmbientTranscribeFetch(queue, uploads);

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;
  const render = async (isChatActive: boolean) => {
    await act(async () => {
      root.render(React.createElement(AmbientHarness, {
        agentName: "Flint",
        isWorkspaceSession: true,
        isChatActive,
        onSubmitMessage: async (t) => { submitted.push(t); },
        onVoice: (v) => { latestVoice = v; },
      }));
    });
  };
  const sine = (ms: number) => {
    const n = Math.round((48_000 * ms) / 1000);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = 0.35 * Math.sin((2 * Math.PI * 300 * i) / 48_000);
    return out;
  };
  // Stream speech in 100ms frames like a real worklet, running `during` at `atMs` into the utterance.
  const speak = async (ms: number, during?: { atMs: number; run: () => Promise<void> }) => {
    fakeMicByteValue = 215;
    for (let elapsed = 0; elapsed < ms; elapsed += 100) {
      if (during && elapsed === during.atMs) await during.run();
      mock.pushPcm(sine(100));
      await advanceClock(t, act, 100);
    }
    fakeMicByteValue = 128;
    mock.pushPcm(new Float32Array(Math.round(48_000 * 0.2)));
    await advanceClock(t, act, 1650);
    await flushTicks(4);
  };

  try {
    await render(false);
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    await act(async () => { latestVoice.sleepAmbient(); });
    await flushTicks(2);
    queue.push("Flint, check the server");
    await speak(420);
    assert.deepEqual(submitted, ["check the server"]);
    await render(true);
    await flushTicks(2);
    assert.equal(latestVoice.state, "thinking");

    // Steer A is captured; its transcription is slow.
    const clipA = deferred<string>();
    queue.push(clipA.promise);
    await speak(420);

    // Steer B runs 4s. A resolves and commits 3s in, while B is still being recorded into the shared capture.
    // A clip that lost its first 1.5s+ to a discard would come back without the wake word.
    const fullClipBytes = 44 + Math.round(3.3 * 16_000 * 2);
    queue.push((clip) => (clip.size >= fullClipBytes ? "Flint, and page the on-call" : "and page the on-call"));
    await speak(4_000, {
      atMs: 3_000,
      run: async () => {
        await act(async () => { clipA.resolve("Flint, pause the deploy"); });
        await flushTicks(4);
        assert.equal(submitted.at(-1), "pause the deploy", "steer A commits mid-utterance");
      },
    });
    assert.ok((uploads.at(-1)?.size ?? 0) >= fullClipBytes, `steer B clip must be intact, got ${uploads.at(-1)?.size} bytes`);
    assert.deepEqual(submitted.slice(-2), ["pause the deploy", "and page the on-call"], "steer B survives with its wake word");
  } finally {
    mock.restore();
    fakeMicByteValue = 128;
    win.localStorage.clear();
    await act(async () => { latestVoice?.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

// ─── Wake-word phonetic reliability, clause-boundary greetings, and speech-stop matcher ───

test("Ambient wake-word reliability: expanded aliases, greeting-gated homophones, clause-boundary greetings, and matchAmbientSpeechStop", () => {
  // High-confidence phonetic aliases for Flint match at sentence start (with or without greeting)
  for (const phrase of [
    "Flinn, check the build",
    "Flynt, check the build",
    "Hey Flinn, check the build",
    "Okay Flinn, check the build",
  ]) {
    assert.deepEqual(
      voice.matchWakeWord(phrase, "Flint"),
      { matched: true, bareWake: false, strippedText: "check the build" },
      `expected alias match for: ${phrase}`,
    );
  }

  // Greeting-gated aliases (including flynn/flints/clint/flin/flyn/flint's) match ONLY at sentence start with an explicit space-separated greeting
  for (const phrase of [
    "Hey Flynn, check the build",
    "Okay Flints, check the build",
    "Hey Clint, check the build",
    "Hey Flint's, check the build",
  ]) {
    assert.deepEqual(
      voice.matchWakeWord(phrase, "Flint"),
      { matched: true, bareWake: false, strippedText: "check the build" },
      `expected greeting-gated alias match for: ${phrase}`,
    );
  }
  assert.deepEqual(voice.matchWakeWord("Okay Flin, what's up?", "Flint"), {
    matched: true,
    bareWake: false,
    strippedText: "what's up?",
  });
  assert.deepEqual(voice.matchWakeWord("Yo Flyn!", "Flint"), {
    matched: true,
    bareWake: true,
    strippedText: "",
  });
  assert.deepEqual(voice.matchWakeWord("Okay Flint\u2019s", "Flint"), {
    matched: true,
    bareWake: true,
    strippedText: "",
  });

  // Bare greeting-gated homophones, third-person possessives, comma-separated "Okay, Flint's ...",
  // and mid-sentence clause-boundary homophones MUST NEVER false-trigger
  for (const nonMatch of [
    "Flynn Rider is cool",
    "Flints are sharp",
    "Clint, check the build",
    "Um Clint, check the build",
    "Flin, do this",
    "Flyn, do this",
    "Flint's plan is solid",
    "Okay, Flint's plan is solid",
    "Okay, Clint is coming",
    "Well, Clint is coming",
    "we pulled, ok clint go",
    "yeah sure; hey Clint, check logs",
  ]) {
    assert.deepEqual(
      voice.matchWakeWord(nonMatch, "Flint"),
      { matched: false, bareWake: false, strippedText: "" },
      `expected non-match for: ${nonMatch}`,
    );
  }

  // Comma / semicolon / dash-preceded explicit greeting wakes match canonical + main aliases and strip through the wake phrase
  assert.deepEqual(voice.matchWakeWord("yeah sure, hey Flint, check the build", "Flint"), {
    matched: true,
    bareWake: false,
    strippedText: "check the build",
  });
  assert.deepEqual(voice.matchWakeWord("...yeah I see it, hey Flint, check that", "Flint"), {
    matched: true,
    bareWake: false,
    strippedText: "check that",
  });
  assert.deepEqual(voice.matchWakeWord("yeah sure, hey Flinn, check the build", "Flint"), {
    matched: true,
    bareWake: false,
    strippedText: "check the build",
  });
  assert.deepEqual(voice.matchWakeWord("hold on — okay Flint, stop that", "Flint"), {
    matched: true,
    bareWake: false,
    strippedText: "stop that",
  });
  assert.deepEqual(voice.matchWakeWord("wait - yo Flint, status?", "Flint"), {
    matched: true,
    bareWake: false,
    strippedText: "status?",
  });
  assert.deepEqual(voice.matchWakeWord("hold on, hey Flint!", "Flint"), {
    matched: true,
    bareWake: true,
    strippedText: "",
  });

  // Bare mid-sentence / comma-preceded non-greeted chatter and So/Oh guards MUST NEVER false-trigger
  for (const nonMatch of [
    "grab some flint and tinder",
    "well, flint and tinder",
    "well, Flint was right",
    "I think, um, Flint was right",
    "So Flint was saying",
    "Oh Flint is so slow",
    "I said hey Flint earlier",
  ]) {
    assert.deepEqual(
      voice.matchWakeWord(nonMatch, "Flint"),
      { matched: false, bareWake: false, strippedText: "" },
      `expected non-match for: ${nonMatch}`,
    );
  }

  // matchAmbientSpeechStop: short unambiguous + emphatic/repeated stop commands match
  for (const stopPhrase of [
    "stop",
    "Stop.",
    "STOP!",
    "stop, stop",
    "stop stop",
    "stop stop stop",
    "stop it",
    "no stop",
    "no, stop!",
    "okay stop it",
    "stop talking",
    "stop reading",
    "stop speaking",
    "be quiet",
    "quiet",
    "shut up",
    "hush",
    "okay stop",
    "ok stop",
    "hey stop",
    "please stop",
    "stop, please",
    "cancel speech",
    "okay, stop talking!",
  ]) {
    assert.equal(voice.matchAmbientSpeechStop(stopPhrase), true, `expected stop match for: ${stopPhrase}`);
  }

  // matchAmbientSpeechStop: WoW chatter & longer sentences MUST NOT match
  for (const chatter of [
    "",
    "don't stop",
    "don't stop now",
    "stop pulling",
    "stop pulling mobs",
    "stop right there",
    "stop it right now",
    "no stop pulling",
    "I stopped by the inn",
    "I can't stop laughing",
    "stop the deploy",
    "quiet down everyone",
    "be quiet over there",
    "hey stop pulling",
  ]) {
    assert.equal(voice.matchAmbientSpeechStop(chatter), false, `expected non-stop for: ${chatter}`);
  }

  // hasWakePhraseInTexts detects agent name or alias in recent TTS without false positives
  assert.equal(voice.hasWakePhraseInTexts(["Flint, redis restarted cleanly."], "Flint"), true);
  assert.equal(voice.hasWakePhraseInTexts(["The deploy finished and staging is green."], "Flint"), false);
  assert.equal(voice.hasWakePhraseInTexts(["Hey Buddy, the build is green."], "Hey Buddy"), true);
  assert.equal(voice.hasWakePhraseInTexts(["The build is green."], "Hey Buddy"), false);
});

// ─── Voice interrupt while speaking in Ambient Dictate mode ───

test("Ambient Dictate voice interrupt while speaking: bare stop, wake+stop, bare wake follow-up, wake+command, TTS bleed wake, non-speaking guard, and 650ms speaking cap", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem("fg:voice:prefs:v1", JSON.stringify({
    mode: "dictate",
    ambientMode: true,
    cadence: "thoughtful",
    earcons: true,
    responseStyle: "direct",
  }));
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;
  autoFinishPlayback = false;
  activePlaybacks = [];
  earconStartCount = 0;

  const submitted: string[] = [];
  const spoken: string[] = [];
  const capturedPrompts: Array<FormDataEntryValue | null> = [];
  const transcribeQueue: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    if (url.endsWith("/api/voice/realtime/session") && method === "POST") {
      return Response.json({ sdp: "v=0\r\n", callId: "rtc_prompt_init", model: "gpt-realtime-2.1-mini", voice: "marin" });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "DELETE") {
      return Response.json({ ok: true });
    }
    if (url.endsWith("/api/transcribe")) {
      const form = init?.body as FormData;
      capturedPrompts.push(form?.get("prompt") ?? null);
      return Response.json({ text: transcribeQueue.shift() ?? "" });
    }
    if (url.endsWith("/api/voice/speak")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
      if (body.text) spoken.push(body.text);
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  const render = async (opts: { isChatActive?: boolean; assistantMessages?: VoiceAssistantMessage[] } = {}) => {
    await act(async () => {
      root.render(React.createElement(AmbientHarness, {
        agentName: "Flint",
        isWorkspaceSession: true,
        isChatActive: opts.isChatActive ?? false,
        assistantMessages: opts.assistantMessages ?? [],
        ambientFollowUpMs: 2_000,
        ttsEchoWindowMs: 3_000,
        onSubmitMessage: (text) => { submitted.push(text); },
        onVoice: (v) => { latestVoice = v; },
      }));
    });
  };

  // Speak for 420ms then pause `silenceMs` (default 800ms — well under Thoughtful's 3500ms, proving the 650ms speaking cap!)
  const speak = async (silenceMs = 800) => {
    fakeMicByteValue = 215;
    await advanceClock(t, act, 420);
    fakeMicByteValue = 128;
    await advanceClock(t, act, silenceMs);
    await flushTicks(6);
  };

  // Helper to get into state === "speaking" on a completed reply (isChatActive === false) or streaming reply (isChatActive === true)
  const startSpeakingTurn = async (
    userPrompt: string,
    replyId: string,
    replyText: string,
    existing: VoiceAssistantMessage[],
    stillStreaming: boolean,
  ) => {
    transcribeQueue.push(userPrompt);
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    await render({ isChatActive: true, assistantMessages: existing });
    await render({
      isChatActive: stillStreaming,
      assistantMessages: [...existing, { id: replyId, text: replyText }],
    });
    await flushTicks(8);
    assert.equal(latestVoice.state, "speaking", `expected speaking state for ${replyId}`);
    assert.ok(activePlaybacks.length > 0, `expected active TTS playback for ${replyId}`);
  };

  try {
    const msgs: VoiceAssistantMessage[] = [];
    await render({ isChatActive: false, assistantMessages: msgs });
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    await act(async () => { latestVoice.sleepAmbient(); });
    await flushTicks(2);

    // 0. Bare "stop" while idle / standby (listening) is ignored (does NOT trigger speech_stopped or submit)
    transcribeQueue.push("stop");
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.equal(submitted.length, 0);
    assert.equal(latestVoice.debugBus.getSnapshot().events.some((e) => e.code === "speech_stopped"), false);
    assert.equal(latestVoice.ambientStandby, true);

    // 1. Bare "stop" while speaking (finished reply, Thoughtful 3500ms cadence):
    // commits promptly under the 650ms speaking cap, cancels TTS, plays stopped earcon,
    // shows "Stopped reading", emits speech_stopped, does NOT submit, does NOT open follow-up window!
    await startSpeakingTurn("Hey Flint, summarize the raid logs", "m1", "Here is the long raid summary from last night.", msgs, false);
    msgs.push({ id: "m1", text: "Here is the long raid summary from last night." });
    const pb1 = activePlaybacks.at(-1)!;
    const earconsBeforeStop = earconStartCount;
    const promptsBeforeStop = capturedPrompts.length;
    transcribeQueue.push("stop");
    // Only 800ms of silence under Thoughtful (3500ms) cadence — proves the 650ms speaking-state silence cap!
    await speak(800);
    assert.equal(
      capturedPrompts[promptsBeforeStop],
      "Speaker may address Flint (Hey Flint).",
      "ambientWakeWatch must pass wake transcribe prompt",
    );
    assert.equal(pb1.stopped, true, "bare 'stop' while speaking must cancel active TTS");
    assert.ok(earconStartCount > earconsBeforeStop, "bare 'stop' must play stopped earcon");
    assert.equal(latestVoice.voiceToast, "Stopped reading");
    assert.equal(latestVoice.state, "listening");
    assert.equal(latestVoice.ambientStandby, true, "bare 'stop' must NOT open follow-up window");
    assert.equal(latestVoice.ambientFollowUpRemainingSec, 0);
    assert.deepEqual(submitted, ["summarize the raid logs"], "bare 'stop' must NOT submit to chat");
    assert.equal(
      latestVoice.debugBus.getSnapshot().events.filter((e) => e.code === "speech_stopped").length,
      1,
      "bare 'stop' must emit speech_stopped verdict",
    );

    // 2. Bare "stop" while speaking AND reply is still streaming (isChatActive === true):
    // cancels active TTS AND suppresses further TTS chunks for the rest of that streaming turn!
    await startSpeakingTurn(
      "Hey Flint, explain the auth flow",
      "m2",
      "First paragraph of the auth explanation. Working on the next part",
      msgs,
      true,
    );
    const pb2 = activePlaybacks.at(-1)!;
    const spokenCountBeforeStreamStop = spoken.length;
    transcribeQueue.push("stop talking");
    await speak(800);
    assert.equal(pb2.stopped, true, "bare 'stop talking' while streaming must stop active TTS");
    assert.equal(latestVoice.state, "thinking", "while still streaming, stopping speech returns to silent thinking");
    // More sentences stream in on the SAME turn and then the turn finishes — NONE should be spoken!
    await render({
      isChatActive: true,
      assistantMessages: [...msgs, { id: "m2", text: "First paragraph of the auth explanation. Working on the next part. Second paragraph arrives now. Still going" }],
    });
    await flushTicks(6);
    await render({
      isChatActive: false,
      assistantMessages: [...msgs, { id: "m2", text: "First paragraph of the auth explanation. Working on the next part. Second paragraph arrives now. All done." }],
    });
    await flushTicks(6);
    msgs.push({ id: "m2", text: "First paragraph of the auth explanation. Working on the next part. Second paragraph arrives now. All done." });
    assert.equal(spoken.length, spokenCountBeforeStreamStop, "remaining streamed chunks must stay suppressed after 'stop'");
    assert.equal(latestVoice.state, "listening", "returns cleanly to Ambient standby once suppressed turn ends");
    assert.equal(latestVoice.ambientStandby, true);

    // 3. Bare "stop" while thinking (NOT speaking) is ignored!
    transcribeQueue.push("Hey Flint, check staging");
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    await render({ isChatActive: true, assistantMessages: msgs });
    await flushTicks(2);
    assert.equal(latestVoice.state, "thinking");
    const stopEventsBeforeThinking = latestVoice.debugBus.getSnapshot().events.filter((e) => e.code === "speech_stopped").length;
    transcribeQueue.push("stop");
    await speak(3700);
    assert.equal(
      latestVoice.debugBus.getSnapshot().events.filter((e) => e.code === "speech_stopped").length,
      stopEventsBeforeThinking,
      "bare 'stop' while thinking must NOT fire speech_stopped",
    );
    assert.equal(latestVoice.state, "thinking");

    // 4. Wake + pure stop ("Hey Flint, stop") while speaking:
    // cancels TTS, does NOT submit "stop" to chat, returns cleanly to standby.
    await render({
      isChatActive: false,
      assistantMessages: [...msgs, { id: "m3", text: "Staging has three containers running smoothly." }],
    });
    await flushTicks(8);
    msgs.push({ id: "m3", text: "Staging has three containers running smoothly." });
    assert.equal(latestVoice.state, "speaking");
    const pb3 = activePlaybacks.at(-1)!;
    const submittedBeforeWakeStop = submitted.length;
    transcribeQueue.push("Hey Flint, stop");
    await speak(800);
    assert.equal(pb3.stopped, true, "'Hey Flint, stop' while speaking must cancel TTS");
    assert.equal(submitted.length, submittedBeforeWakeStop, "'Hey Flint, stop' must NOT submit 'stop' as a chat turn");
    assert.equal(latestVoice.state, "listening");
    assert.equal(latestVoice.ambientStandby, true, "'Hey Flint, stop' must return to Ambient standby");

    // 5. Bare wake ("Hey Flint") while speaking (!isChatActive):
    // cancels TTS immediately, transitions to listening, opens follow-up window that SURVIVES beginListening(),
    // and next utterance submits cleanly without repeating "Hey Flint"!
    await startSpeakingTurn("Hey Flint, read the changelog", "m4", "Version three adds several voice improvements.", msgs, false);
    msgs.push({ id: "m4", text: "Version three adds several voice improvements." });
    const pb4 = activePlaybacks.at(-1)!;
    const submittedBeforeBareWake = submitted.length;
    transcribeQueue.push("Hey Flint");
    await speak(800);
    assert.equal(pb4.stopped, true, "bare 'Hey Flint' while speaking must cancel TTS immediately");
    assert.equal(submitted.length, submittedBeforeBareWake, "bare 'Hey Flint' must NOT submit to chat");
    assert.equal(latestVoice.state, "listening");
    assert.equal(latestVoice.ambientStandby, false, "bare 'Hey Flint' while speaking must open follow-up window");
    assert.ok(latestVoice.ambientFollowUpRemainingSec > 0, "follow-up window must survive beginListening()");

    // Next utterance inside that follow-up window submits WITHOUT repeating "Hey Flint"!
    transcribeQueue.push("check the staging logs instead");
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.equal(submitted.at(-1), "check the staging logs instead");

    // 6. Bare wake ("Hey Flint") while speaking AND still streaming (isChatActive === true):
    // cancels TTS, suppresses remaining narration, and opens ambientWakeWatchFollowUpUntilRef so next steer lands!
    await render({ isChatActive: true, assistantMessages: msgs });
    await render({
      isChatActive: true,
      assistantMessages: [...msgs, { id: "m5", text: "Scanning staging logs right now. Checking errors next" }],
    });
    await flushTicks(8);
    assert.equal(latestVoice.state, "speaking");
    const pb5 = activePlaybacks.at(-1)!;
    transcribeQueue.push("Hey Flint");
    await speak(800);
    assert.equal(pb5.stopped, true, "bare 'Hey Flint' while streaming+speaking must cancel TTS");
    assert.equal(latestVoice.state, "thinking");
    // Speak follow-up command without wake word while still thinking -> lands via ambientWakeWatchFollowUpUntilRef!
    transcribeQueue.push("only show errors from today");
    await speak(3700);
    assert.equal(submitted.at(-1), "only show errors from today");

    // 7. Wake + command ("Hey Flint, check X") while speaking (!isChatActive, reply finished streaming):
    // cancels old TTS immediately, submits "check X" as a fresh turn, and arms TTS so the NEW reply speaks aloud!
    await render({
      isChatActive: false,
      assistantMessages: [...msgs, { id: "m5", text: "Scanning staging logs right now. Checking errors next." }, { id: "m6", text: "There are zero errors from today." }],
    });
    await flushTicks(8);
    msgs.push({ id: "m5", text: "Scanning staging logs right now. Checking errors next." }, { id: "m6", text: "There are zero errors from today." });
    assert.equal(latestVoice.state, "speaking");
    const pb6 = activePlaybacks.at(-1)!;
    transcribeQueue.push("Hey Flint, check the database");
    await speak(800);
    assert.equal(pb6.stopped, true, "'Hey Flint, check the database' while speaking must cancel old TTS immediately");
    assert.equal(submitted.at(-1), "check the database");
    assert.equal(latestVoice.state, "thinking");
    // New turn's reply streams in and MUST be spoken aloud!
    const spokenBeforeNewReply = spoken.length;
    await render({ isChatActive: true, assistantMessages: msgs });
    await render({
      isChatActive: false,
      assistantMessages: [...msgs, { id: "m7", text: "Database connections are healthy." }],
    });
    await flushTicks(8);
    msgs.push({ id: "m7", text: "Database connections are healthy." });
    assert.equal(spoken.length, spokenBeforeNewReply + 1, "new turn reply after speaking interrupt must be spoken aloud");
    assert.equal(spoken.at(-1), "Database connections are healthy.");
    assert.equal(latestVoice.state, "speaking");

    // 8. TTS bleed + explicit user wake (wake phrase NOT in recentTts) must NOT be discarded by isLikelyTtsEcho!
    const pb7 = activePlaybacks.at(-1)!;
    transcribeQueue.push("Database connections are healthy, hey Flint, restart worker");
    await speak(800);
    assert.equal(pb7.stopped, true, "explicit user wake over TTS bleed must stop playback");
    assert.equal(submitted.at(-1), "restart worker", "explicit user wake over TTS bleed must not be dropped as TTS echo");
  } finally {
    autoFinishPlayback = true;
    fakeMicByteValue = 128;
    win.localStorage.clear();
    await act(async () => { latestVoice?.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});
// ─── Advisor R1 regressions: split wake+pause while speaking (finished + streaming), between-chunk stop, and dropped steer speech preservation ───

test("Ambient Dictate speaking interrupt regressions: split wake+pause preserves Clip 2 (finished & streaming), between-chunk stop still suppresses, and dropped steer does not cancel playback", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem("fg:voice:prefs:v1", JSON.stringify({
    mode: "dictate",
    ambientMode: true,
    cadence: "thoughtful",
    earcons: true,
    responseStyle: "direct",
  }));
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;
  autoFinishPlayback = false;
  activePlaybacks = [];
  earconStartCount = 0;

  const submitted: string[] = [];
  const spoken: string[] = [];
  let submitGate: Promise<void> | null = null;
  const queue: TranscribeQueueItem[] = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      const next = queue.shift();
      const text = next === undefined ? "" : typeof next === "function" ? next((init?.body as FormData).get("file") as Blob) : await next;
      return Response.json({ text });
    }
    if (url.endsWith("/api/voice/speak")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
      if (body.text) spoken.push(body.text);
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  const render = async (opts: { isChatActive?: boolean; assistantMessages?: VoiceAssistantMessage[]; wakeSteerQueueMaxMs?: number } = {}) => {
    await act(async () => {
      root.render(React.createElement(AmbientHarness, {
        agentName: "Flint",
        isWorkspaceSession: true,
        isChatActive: opts.isChatActive ?? false,
        assistantMessages: opts.assistantMessages ?? [],
        ambientFollowUpMs: 2_000,
        wakeSteerQueueMaxMs: opts.wakeSteerQueueMaxMs ?? 300,
        onSubmitMessage: async (text) => {
          submitted.push(text);
          if (submitGate) await submitGate;
        },
        onVoice: (v) => { latestVoice = v; },
      }));
    });
  };

  const speak = async (silenceMs = 800) => {
    fakeMicByteValue = 215;
    await advanceClock(t, act, 420);
    fakeMicByteValue = 128;
    await advanceClock(t, act, silenceMs);
    await flushTicks(6);
  };

  const gate = deferred<void>();
  try {
    const msgs: VoiceAssistantMessage[] = [];
    await render({ isChatActive: false, assistantMessages: msgs });
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);

    // 1. Major 1 (finished reply): "Hey Flint" [700ms pause -> Clip 1 commits, transcribe still pending] + "check the build" (Clip 2 commits while Clip 1 is pending).
    queue.push("Hey Flint, summarize status");
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    await render({ isChatActive: true, assistantMessages: msgs });
    await render({ isChatActive: false, assistantMessages: [...msgs, { id: "s1", text: "All production services are running cleanly." }] });
    await flushTicks(8);
    msgs.push({ id: "s1", text: "All production services are running cleanly." });
    assert.equal(latestVoice.state, "speaking");
    const pbFinished = activePlaybacks.at(-1)!;

    const clip1Fin = deferred<string>();
    const clip2Fin = deferred<string>();
    queue.push(clip1Fin.promise, clip2Fin.promise);
    await speak(750); // Clip 1 ("Hey Flint") commits at 650ms cap, transcribe pending
    await speak(750); // Clip 2 ("check the build") commits while Clip 1 is still pending
    // Even if Clip 2 finishes transcribing first, Clip 1 opens the follow-up window and Clip 2 submits cleanly!
    await act(async () => { clip2Fin.resolve("check the build"); });
    await flushTicks(4);
    assert.equal(submitted.includes("check the build"), false, "Clip 2 waits for Clip 1's verdict");
    await act(async () => { clip1Fin.resolve("Hey Flint"); });
    await flushTicks(8);
    assert.equal(pbFinished.stopped, true, "Clip 1 bare wake cancels finished-reply TTS");
    assert.equal(submitted.at(-1), "check the build", "Clip 2 after split wake+pause submits cleanly on finished reply");
    assert.equal(latestVoice.state, "thinking", "new turn is armed after Clip 2 submits");

    // 2. Major 1 (streaming reply): same held-Clip-1 race while isChatActive === true!
    await render({ isChatActive: true, assistantMessages: msgs });
    await render({
      isChatActive: true,
      assistantMessages: [...msgs, { id: "s2", text: "Build status is being checked right now. Gathering test logs" }],
    });
    await flushTicks(8);
    assert.equal(latestVoice.state, "speaking");
    const pbStreaming = activePlaybacks.at(-1)!;

    const clip1Str = deferred<string>();
    const clip2Str = deferred<string>();
    queue.push(clip1Str.promise, clip2Str.promise);
    await speak(750);
    await speak(750);
    await act(async () => { clip2Str.resolve("also check staging"); });
    await flushTicks(4);
    await act(async () => { clip1Str.resolve("Hey Flint"); });
    await flushTicks(8);
    assert.equal(pbStreaming.stopped, true, "Clip 1 bare wake cancels streaming-reply TTS");
    assert.equal(submitted.at(-1), "also check staging", "Clip 2 after split wake+pause steers cleanly on streaming reply");

    // 3. Minor 1: "stop" starts while speaking, then TTS finishes its chunk (briefly entering "thinking") before transcribe returns -> STILL stops & suppresses remaining chunks!
    await render({
      isChatActive: true,
      assistantMessages: [...msgs, { id: "s2", text: "Build status is being checked right now. Gathering test logs." }, { id: "s3", text: "First streaming sentence done. Next sentence coming" }],
    });
    await flushTicks(8);
    assert.equal(latestVoice.state, "speaking");
    const pbBetween = activePlaybacks.at(-1)!;
    const stopClip = deferred<string>();
    queue.push(stopClip.promise);
    await speak(750); // Started & committed while speaking; transcribe still pending
    // Chunk finishes naturally -> voice transitions to "thinking" while streaming continues
    await act(async () => { pbBetween.resolve(); });
    await flushTicks(6);
    assert.equal(latestVoice.state, "thinking", "between TTS chunks voice briefly returns to thinking");
    const spokenBeforeLateStop = spoken.length;
    const stopCountBefore = latestVoice.debugBus.getSnapshot().events.filter((e) => e.code === "speech_stopped").length;
    await act(async () => { stopClip.resolve("stop"); });
    await flushTicks(6);
    assert.equal(
      latestVoice.debugBus.getSnapshot().events.filter((e) => e.code === "speech_stopped").length,
      stopCountBefore + 1,
      "startedWhileSpeaking must still trigger speech_stopped between TTS chunks",
    );
    // Further streamed text on the same turn MUST stay suppressed!
    await render({
      isChatActive: true,
      assistantMessages: [...msgs, { id: "s2", text: "Build status is being checked right now. Gathering test logs." }, { id: "s3", text: "First streaming sentence done. Next sentence coming. Third sentence arrives now." }],
    });
    await flushTicks(6);
    await render({
      isChatActive: false,
      assistantMessages: [...msgs, { id: "s2", text: "Build status is being checked right now. Gathering test logs." }, { id: "s3", text: "First streaming sentence done. Next sentence coming. Third sentence arrives now. Done." }],
    });
    await flushTicks(6);
    msgs.push(
      { id: "s2", text: "Build status is being checked right now. Gathering test logs." },
      { id: "s3", text: "First streaming sentence done. Next sentence coming. Third sentence arrives now. Done." },
    );
    assert.equal(spoken.length, spokenBeforeLateStop, "late between-chunk 'stop' must suppress all remaining chunks");

    // 4. Minor 2: A wake+command steer dropped at the queue deadline must NOT cancel active playback!
    queue.push("Hey Flint, start deploy");
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    await render({ isChatActive: true, assistantMessages: msgs, wakeSteerQueueMaxMs: 300 });
    await flushTicks(2);
    // Hold Steer A in onSubmit so the queue is busy, then start speaking a reply
    submitGate = gate.promise;
    queue.push("Flint, pause step one");
    await speak(3700);
    assert.equal(submitted.at(-1), "pause step one");
    await render({
      isChatActive: true,
      assistantMessages: [...msgs, { id: "s4", text: "Deploy is currently running on staging. Waiting for health check" }],
      wakeSteerQueueMaxMs: 300,
    });
    await flushTicks(8);
    assert.equal(latestVoice.state, "speaking");
    const pbKeepPlaying = activePlaybacks.at(-1)!;
    // Steer B arrives while speaking, queues behind held Steer A, and times out -> MUST NOT stop pbKeepPlaying!
    queue.push("Hey Flint, check staging logs");
    await speak(750);
    await advanceClock(t, act, 500);
    await flushTicks(6);
    assert.ok(latestVoice.voiceToast?.includes("Didn't send that steer"), "timed-out steer shows drop toast");
    assert.equal(pbKeepPlaying.stopped, false, "dropped steer must NOT cancel ongoing TTS playback");
    assert.equal(submitted.includes("check staging logs"), false);
  } finally {
    submitGate = null;
    gate.resolve();
    autoFinishPlayback = true;
    fakeMicByteValue = 128;
    win.localStorage.clear();
    await act(async () => { latestVoice?.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});
// ─── Stop-word interruption reliability: vocatives, TTS bleed, crisp 180ms stop, 4s continuous-noise cap, queued TTS abort, Live stop, and non-ambient barge-in stop ───

test("matchAmbientSpeechStop and matchAmbientSpeechStopWithTtsBleed handle vocatives, natural phrases, and TTS bleed without self-echo or chatter false triggers", () => {
  // Trailing & leading wake vocatives and expanded unambiguous stop commands
  for (const phrase of [
    "Stop, Flint",
    "Stop talking, Flint!",
    "Shut up, Flynn",
    "Be quiet, Flint, please",
    "Stop, please, Flint",
    "Hey Flint, stop",
    "Flint stop reading that",
    "Okay Flint, you can stop",
    "wait, stop",
    "hold on, stop!",
    "alright, stop",
    "all right, stop talking",
    "stop reading that",
    "you can stop",
    "you can stop reading",
    "that's enough",
    "shush",
  ]) {
    assert.equal(
      voice.matchAmbientSpeechStop(phrase, { wakePhrase: "Flint" }),
      true,
      `expected stop match for: ${phrase}`,
    );
  }
  assert.equal(voice.matchAmbientSpeechStop("Stop, Hey Buddy", { wakePhrase: "Hey Buddy" }), true);
  assert.equal(voice.matchAmbientSpeechStop("Hey Flint", { wakePhrase: "Flint" }), false);
  assert.equal(voice.matchAmbientSpeechStop("stop pulling, Flint", { wakePhrase: "Flint" }), false);
  assert.equal(voice.matchAmbientSpeechStop("don't stop, Flint", { wakePhrase: "Flint" }), false);

  // TTS bleed + user stop (trailing, and leading ONLY after sentence break [.!?] + 3-token contiguous run)
  const tts = ["The tests passed across all three modules in staging."];
  for (const bleedStop of [
    "The tests passed across all three modules. Stop.",
    "across all three modules, stop talking",
    "all three modules, stop, Flint",
    "tests passed across all three modules hey Flint stop",
    "Stop. The tests passed across all three modules.",
  ]) {
    assert.equal(
      voice.matchAmbientSpeechStopWithTtsBleed(bleedStop, tts, { wakePhrase: "Flint" }),
      true,
      `expected bleed stop match for: ${bleedStop}`,
    );
  }

  // M1 + R2: Leading "stop..." commands and "Stop. <correction>" utterances reusing 3+ later TTS words MUST NOT be swallowed!
  const cmdTts = [
    "I'll use the staging server for the deploy.",
    "I started the build for the docs site and checked the staging server deploy.",
  ];
  for (const realCommand of [
    "Flint, stop the build",
    "stop the deploy",
    "Wait, stop the deploy",
    "Stop, use the staging server",
    "Hey Flint, stop the build for the docs site",
    "Stop, the tests passed across all three modules",
    "Stop. Staging tests build.",
    "Stop. Use the production server for the deploy.",
    "Stop. Don't use the staging server.",
    "Stop. Kill the build for the docs site.",
  ]) {
    assert.equal(
      voice.matchAmbientSpeechStopWithTtsBleed(realCommand, [...cmdTts, ...tts], { wakePhrase: "Flint" }),
      false,
      `real command must NOT be swallowed as leading stop+bleed: ${realCommand}`,
    );
  }
  // Non-ambient post-barge-in disables leading-stop bleed completely (bargeIn already cleared TTS)
  assert.equal(
    voice.matchAmbientSpeechStopWithTtsBleed("Stop. The tests passed across all three modules.", tts, {
      wakePhrase: "Flint",
      allowLeadingStopBleed: false,
    }),
    false,
    "allowLeadingStopBleed=false must reject leading stop + trailing text",
  );

  // Minor 1: Standalone stop sentence in recent TTS must NOT self-interrupt without a wake word,
  // while the same stop phrase WITH a wake word MUST still stop playback!
  const standaloneStopTts = ["All done with the checks. That's enough.", "Okay, you can stop now."];
  assert.equal(
    voice.matchAmbientSpeechStopWithTtsBleed("That's enough.", standaloneStopTts, { wakePhrase: "Flint" }),
    false,
    "standalone TTS stop sentence bleeding back without wake word must be rejected",
  );
  assert.equal(
    voice.matchAmbientSpeechStopWithTtsBleed("You can stop now.", standaloneStopTts, { wakePhrase: "Flint" }),
    false,
    "standalone TTS stop clause bleeding back without wake word must be rejected",
  );
  assert.equal(
    voice.matchAmbientSpeechStopWithTtsBleed("Flint, that's enough", standaloneStopTts, { wakePhrase: "Flint" }),
    true,
    "explicit wake + stop must still match even when TTS spoke that standalone stop sentence",
  );
  assert.equal(
    voice.matchAmbientSpeechStopWithTtsBleed("That's enough, Flint", standaloneStopTts, { wakePhrase: "Flint" }),
    true,
    "stop + trailing wake vocative must still match even when TTS spoke that standalone stop sentence",
  );

  // Self-echo protection: TTS containing "stop" / "stop talking" must NOT self-interrupt
  assert.equal(
    voice.matchAmbientSpeechStopWithTtsBleed("Click the stop", ["Click the stop button."], { wakePhrase: "Flint" }),
    false,
  );
  assert.equal(
    voice.matchAmbientSpeechStopWithTtsBleed("Click the stop button", ["Click the stop button."], { wakePhrase: "Flint" }),
    false,
  );
  assert.equal(
    voice.matchAmbientSpeechStopWithTtsBleed("will stop talking", ["I will stop talking soon."], { wakePhrase: "Flint" }),
    false,
  );

  // WoW / room chatter protection: non-TTS prefixes and negations must NOT match
  assert.equal(
    voice.matchAmbientSpeechStopWithTtsBleed("don't stop", ["Don't worry about the build."], { wakePhrase: "Flint" }),
    false,
  );
  assert.equal(
    voice.matchAmbientSpeechStopWithTtsBleed("pull the boss left, stop", tts, { wakePhrase: "Flint" }),
    false,
  );
  assert.equal(
    voice.matchAmbientSpeechStopWithTtsBleed("wait for me", tts, { wakePhrase: "Flint" }),
    false,
  );
});

test("Ambient Dictate stop-word hardening: crisp 180ms stop, 6s speaking cap & 5s command, TTS bleed stop, M1 stop-commands, Minor 1 self-echo guard, trailing vocative, and queued TTS fetch abort", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem("fg:voice:prefs:v1", JSON.stringify({
    mode: "dictate",
    ambientMode: true,
    cadence: "thoughtful",
    earcons: true,
    responseStyle: "direct",
  }));
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;
  autoFinishPlayback = false;
  activePlaybacks = [];

  const submitted: string[] = [];
  const transcribeQueue: string[] = [];
  let holdSpeakFetch: ReturnType<typeof deferred<Response>> | null = null;
  let speakFetchAborted = false;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      return Response.json({ text: transcribeQueue.shift() ?? "" });
    }
    if (url.endsWith("/api/voice/speak")) {
      if (holdSpeakFetch) {
        const pending = holdSpeakFetch;
        holdSpeakFetch = null;
        init?.signal?.addEventListener("abort", () => {
          speakFetchAborted = true;
        });
        return await new Promise<Response>((resolve, reject) => {
          if (init?.signal?.aborted) {
            speakFetchAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
            return;
          }
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          }, { once: true });
          void pending.promise.then(resolve, reject);
        });
      }
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  const render = async (opts: { isChatActive?: boolean; assistantMessages?: VoiceAssistantMessage[] } = {}) => {
    await act(async () => {
      root.render(React.createElement(AmbientHarness, {
        agentName: "Flint",
        isWorkspaceSession: true,
        isChatActive: opts.isChatActive ?? false,
        assistantMessages: opts.assistantMessages ?? [],
        ambientFollowUpMs: 2_000,
        ttsEchoWindowMs: 4_000,
        onSubmitMessage: (text: string) => { submitted.push(text); },
        onVoice: (v: ComposerVoice) => { latestVoice = v; },
      }));
    });
  };

  const startSpeaking = async (promptText: string, id: string, replyText: string, existing: VoiceAssistantMessage[]) => {
    transcribeQueue.push(promptText);
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    await render({ isChatActive: true, assistantMessages: existing });
    await render({ isChatActive: false, assistantMessages: [...existing, { id, text: replyText }] });
    await flushTicks(8);
    existing.push({ id, text: replyText });
    assert.equal(latestVoice.state, "speaking");
    return activePlaybacks.at(-1)!;
  };

  try {
    const msgs: VoiceAssistantMessage[] = [];
    await render({ isChatActive: false, assistantMessages: msgs });
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);

    // 1. Crisp 180ms one-word "stop" (< 260ms default minSpeechMs, >= 120ms speaking cap) commits and stops TTS!
    const pbCrisp = await startSpeaking("Hey Flint, read the build log", "c1", "All three staging services restarted cleanly.", msgs);
    transcribeQueue.push("stop");
    fakeMicByteValue = 215;
    await advanceClock(t, act, 180);
    fakeMicByteValue = 128;
    await advanceClock(t, act, 750);
    await flushTicks(6);
    assert.equal(pbCrisp.stopped, true, "crisp 180ms 'stop' while speaking must commit and stop TTS");
    assert.equal(latestVoice.state, "listening");
    assert.equal(latestVoice.ambientStandby, true);

    // 2. Continuous loud audio (speaker bleed / game noise, NO 650ms quiet gap) still commits at the 6s speaking maxTurnMs cap!
    const pbContinuous = await startSpeaking("Hey Flint, summarize the raid", "c2", "Boss pulled smoothly across every phase of the encounter.", msgs);
    transcribeQueue.push("Boss pulled smoothly across every phase. Stop.");
    fakeMicByteValue = 210;
    await advanceClock(t, act, 6_200);
    fakeMicByteValue = 128;
    await flushTicks(6);
    assert.equal(pbContinuous.stopped, true, "continuous noise + TTS bleed 'stop' must commit at 6s cap and stop TTS");
    assert.equal(latestVoice.state, "listening");

    // 2b. Minor 3: A ~5s wake-word command spoken continuously during playback is NOT truncated at 4s and submits whole on pause!
    const pbLongCmd = await startSpeaking("Hey Flint, check staging status", "c2b", "Staging deploy completed and workers are checking migration health.", msgs);
    const longCmd = "switch the deploy to staging and rerun the migration tests";
    transcribeQueue.push(`Hey Flint, ${longCmd}`);
    fakeMicByteValue = 215;
    await advanceClock(t, act, 5_000);
    assert.equal(pbLongCmd.stopped, false, "5s wake-word command must NOT prematurely force-commit at 4s");
    fakeMicByteValue = 128;
    await advanceClock(t, act, 750);
    await flushTicks(8);
    assert.equal(pbLongCmd.stopped, true, "5s wake-word command must cancel playback once committed");
    assert.equal(submitted.at(-1), longCmd, "full 5s wake-word command must submit intact");

    // 2c. M1: Real wake commands starting with "stop" over matching TTS words must NOT be swallowed as stop+bleed!
    // Deliver the reply to 2b's submitted turn (voice is already armed in "thinking").
    await render({ isChatActive: true, assistantMessages: msgs });
    await render({
      isChatActive: false,
      assistantMessages: [...msgs, { id: "c2c", text: "I started the build for the docs site and checked the staging server deploy." }],
    });
    await flushTicks(8);
    msgs.push({ id: "c2c", text: "I started the build for the docs site and checked the staging server deploy." });
    assert.equal(latestVoice.state, "speaking");
    const pbM1a = activePlaybacks.at(-1)!;
    transcribeQueue.push("Flint, stop the build");
    fakeMicByteValue = 215;
    await advanceClock(t, act, 300);
    fakeMicByteValue = 128;
    await advanceClock(t, act, 750);
    await flushTicks(8);
    assert.equal(pbM1a.stopped, true, "'Flint, stop the build' cancels old playback before submitting");
    assert.equal(submitted.at(-1), "stop the build", "M1: 'Flint, stop the build' must submit instead of being swallowed");

    await render({ isChatActive: true, assistantMessages: msgs });
    await render({
      isChatActive: false,
      assistantMessages: [...msgs, { id: "c2d", text: "I started the build for the docs site and checked the staging server deploy." }],
    });
    await flushTicks(8);
    msgs.push({ id: "c2d", text: "I started the build for the docs site and checked the staging server deploy." });
    assert.equal(latestVoice.state, "speaking");
    const pbM1b = activePlaybacks.at(-1)!;
    transcribeQueue.push("Hey Flint, stop the build for the docs site");
    fakeMicByteValue = 215;
    await advanceClock(t, act, 360);
    fakeMicByteValue = 128;
    await advanceClock(t, act, 750);
    await flushTicks(8);
    assert.equal(pbM1b.stopped, true);
    assert.equal(submitted.at(-1), "stop the build for the docs site", "M1: 'Hey Flint, stop the build for the docs site' must submit instead of being swallowed");

    // 2d. Minor 1: Standalone stop sentence in recent TTS ("That's enough.") bleeding back without a wake word
    // MUST NOT self-interrupt, while "Flint, that's enough" DOES stop playback!
    await render({ isChatActive: true, assistantMessages: msgs });
    await render({
      isChatActive: false,
      assistantMessages: [...msgs, { id: "c2e", text: "All checks passed. That's enough." }],
    });
    await flushTicks(8);
    msgs.push({ id: "c2e", text: "All checks passed. That's enough." });
    assert.equal(latestVoice.state, "speaking");
    // Finish Chunk 1 ("All checks passed.") so Chunk 2 ("That's enough.") is actively speaking.
    await act(async () => { activePlaybacks.at(-1)!.resolve(); });
    await flushTicks(8);
    assert.equal(latestVoice.state, "speaking");
    const pbSelfEcho = activePlaybacks.at(-1)!;
    const submittedBeforeSelfEcho = submitted.length;
    transcribeQueue.push("That's enough.");
    fakeMicByteValue = 215;
    await advanceClock(t, act, 240);
    fakeMicByteValue = 128;
    await advanceClock(t, act, 750);
    await flushTicks(6);
    assert.equal(pbSelfEcho.stopped, false, "Minor 1: standalone TTS sentence 'That's enough.' bleeding back without wake word must NOT self-interrupt");
    assert.equal(latestVoice.state, "speaking");

    transcribeQueue.push("Flint, that's enough");
    fakeMicByteValue = 215;
    await advanceClock(t, act, 240);
    fakeMicByteValue = 128;
    await advanceClock(t, act, 750);
    await flushTicks(6);
    assert.equal(pbSelfEcho.stopped, true, "Minor 1: 'Flint, that's enough' with wake word must stop playback");
    assert.equal(submitted.length, submittedBeforeSelfEcho, "'Flint, that's enough' must not submit to chat");
    assert.equal(latestVoice.state, "listening");

    // 3. Trailing vocative ("Stop, Flint") while speaking stops TTS cleanly without submitting to chat!
    const pbVocative = await startSpeaking("Hey Flint, read the diff", "c3", "Updated the worker heartbeat interval across two modules.", msgs);
    const submittedBeforeVocative = submitted.length;
    transcribeQueue.push("Stop, Flint");
    fakeMicByteValue = 215;
    await advanceClock(t, act, 240);
    fakeMicByteValue = 128;
    await advanceClock(t, act, 750);
    await flushTicks(6);
    assert.equal(pbVocative.stopped, true, "'Stop, Flint' while speaking must cancel TTS");
    assert.equal(submitted.length, submittedBeforeVocative, "'Stop, Flint' must not submit to chat");
    assert.equal(latestVoice.state, "listening");

    // 3b. R2 positive check: Leading "Stop. <opening 3+ contiguous TTS bleed>" STILL stops playback in Ambient mode!
    const pbLeadBleed = await startSpeaking("Hey Flint, check test modules", "c3b", "The tests passed across all three modules in staging.", msgs);
    const submittedBeforeLeadBleed = submitted.length;
    transcribeQueue.push("Stop. The tests passed across all three modules.");
    fakeMicByteValue = 215;
    await advanceClock(t, act, 240);
    fakeMicByteValue = 128;
    await advanceClock(t, act, 750);
    await flushTicks(6);
    assert.equal(pbLeadBleed.stopped, true, "Ambient leading 'Stop. <contiguous TTS bleed>' must still stop playback");
    assert.equal(submitted.length, submittedBeforeLeadBleed, "leading stop+bleed must not submit to chat");
    assert.equal(latestVoice.state, "listening");

    // 4. Saying "stop" while /api/voice/speak is still fetching (queued TTS, state === "thinking", !isChatActive)
    // aborts the fetch and returns cleanly to listening instead of getting stuck in "thinking"!
    const speakDeferred = deferred<Response>();
    holdSpeakFetch = speakDeferred;
    speakFetchAborted = false;
    const playbacksBeforeQueuedStop = activePlaybacks.length;
    transcribeQueue.push("Hey Flint, read the changelog");
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    await render({ isChatActive: true, assistantMessages: msgs });
    await render({ isChatActive: false, assistantMessages: [...msgs, { id: "c4", text: "Changelog item one and two." }] });
    await flushTicks(4);
    msgs.push({ id: "c4", text: "Changelog item one and two." });
    assert.equal(latestVoice.state, "thinking", "still fetching TTS before first audio plays");

    transcribeQueue.push("stop");
    fakeMicByteValue = 215;
    await advanceClock(t, act, 180);
    fakeMicByteValue = 128;
    await advanceClock(t, act, 750);
    await flushTicks(6);
    assert.equal(speakFetchAborted, true, "'stop' during TTS fetch must abort the in-flight speak request");
    assert.equal(activePlaybacks.length, playbacksBeforeQueuedStop, "aborted TTS must never play");
    assert.equal(latestVoice.state, "listening", "canceling queued TTS when idle must return to listening (never stick in thinking)");
  } finally {
    holdSpeakFetch = null;
    autoFinishPlayback = true;
    fakeMicByteValue = 128;
    win.localStorage.clear();
    await act(async () => { latestVoice?.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});
test("Live Voice stop-word interruption: bare/addressed stop silences playback without response.create, clears ambient follow-up, ignores unaddressed chatter, and keeps non-speaking stop", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem("fg:voice:prefs:v1", JSON.stringify({
    mode: "live",
    ambientMode: true,
    cadence: "normal",
    earcons: true,
  }));
  fakeMicTrack.enabled = true;

  let activeClient!: {
    sent: Array<Record<string, unknown>>;
    emitEvent: (ev: Record<string, unknown>) => void;
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    if (url.endsWith("/api/voice/realtime/session") && method === "POST") {
      return Response.json({ sdp: "v=0\r\n", callId: "rtc_stop_live", model: "gpt-realtime-2.1-mini", voice: "marin" });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "DELETE") {
      return Response.json({ ok: true });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  const liveConnectWebRtc: Parameters<typeof useVoiceMode>[0]["liveConnectWebRtc"] = async (opts) => {
    const ans = await opts.sdpExchange("v=0\r\n", new AbortController().signal);
    const sent: Array<Record<string, unknown>> = [];
    activeClient = { sent, emitEvent: (ev) => opts.onEvent?.(ev) };
    return {
      send: (ev) => { sent.push(ev); return true; },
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

  const renderLive = async (assistantMessages: VoiceAssistantMessage[] = []) => {
    await act(async () => {
      root.render(React.createElement(AmbientHarness, {
        threadId: "t_live_stop",
        agentName: "Flint",
        assistantMessages,
        ambientFollowUpMs: 2_000,
        liveConnectWebRtc,
        onVoice: (v: ComposerVoice) => { latestVoice = v; },
      }));
    });
  };

  try {
    await renderLive([]);
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    await act(async () => { latestVoice.wakeAmbient(); });
    await flushTicks(6);
    assert.equal(latestVoice.liveConnected, true);
    assert.equal(latestVoice.ambientStandby, false);

    // 1. Ambient Live while speaking: bare "stop" cancels playback, deletes the stop item,
    // drops queued background updates, keeps Live open for conversation, and NEVER sends response.create!
    activeClient.sent.length = 0;
    await act(async () => {
      activeClient.emitEvent({ type: "response.created", response: { id: "r_speak_1" } });
      activeClient.emitEvent({ type: "response.output_item.added", item: { type: "message", id: "item_sp_1" } });
      activeClient.emitEvent({ type: "output_audio_buffer.started", item_id: "item_sp_1" });
    });
    // Queue a background update behind the active speech so we verify it is dropped too.
    await renderLive([{ id: "bg_queued", text: "Queued update that should stay silent after stop." }]);
    await flushTicks(2);

    await act(async () => {
      activeClient.emitEvent({ type: "input_audio_buffer.speech_started", item_id: "u_stop_1" });
      activeClient.emitEvent({ type: "input_audio_buffer.speech_stopped" });
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "u_stop_1",
        transcript: "stop",
        logprobs: [{ logprob: -0.05 }],
      });
    });
    assert.equal(activeClient.sent.some((e) => e.type === "response.cancel"), true, "Live 'stop' must cancel response");
    assert.equal(activeClient.sent.some((e) => e.type === "output_audio_buffer.clear"), true, "Live 'stop' must clear output buffer");
    assert.equal(
      activeClient.sent.some((e) => e.type === "conversation.item.delete" && e.item_id === "u_stop_1"),
      true,
      "Live 'stop' must delete the stop item from Realtime history",
    );
    assert.equal(
      activeClient.sent.some((e) => e.type === "response.create"),
      false,
      "Live 'stop' must NEVER trigger response.create",
    );
    assert.equal(latestVoice.state, "listening");
    assert.equal(latestVoice.liveConnected, true, "Ambient Live 'stop' must keep Live connected and open");
    assert.equal(latestVoice.ambientStandby, false, "Ambient Live 'stop' must keep conversation open instead of snapping to standby");
    assert.equal(latestVoice.voiceToast, "Stopped reading");
    // Completing the cancelled response must NOT flush the dropped background update!
    activeClient.sent.length = 0;
    await act(async () => {
      activeClient.emitEvent({ type: "response.done", response: { id: "r_speak_1", status: "cancelled" } });
    });
    assert.equal(activeClient.sent.some((e) => e.type === "response.create"), false, "queued background update must stay dropped after stop");

    // 2. Ambient Live while speaking: "Stop, Flint" stops cleanly without response.create while staying open;
    // explicit "go to standby" / "pause" immediately transitions Live back into Ambient standby!
    activeClient.sent.length = 0;
    await act(async () => {
      activeClient.emitEvent({ type: "response.created", response: { id: "r_speak_2" } });
      activeClient.emitEvent({ type: "response.output_item.added", item: { type: "message", id: "item_sp_2" } });
      activeClient.emitEvent({ type: "output_audio_buffer.started", item_id: "item_sp_2" });
      activeClient.emitEvent({ type: "input_audio_buffer.speech_started", item_id: "u_stop_2" });
      activeClient.emitEvent({ type: "input_audio_buffer.speech_stopped" });
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "u_stop_2",
        transcript: "Stop, Flint",
        logprobs: [{ logprob: -0.05 }],
      });
    });
    assert.equal(activeClient.sent.some((e) => e.type === "response.cancel"), true, "'Stop, Flint' must cancel Live playback");
    assert.equal(activeClient.sent.some((e) => e.type === "response.create"), false, "'Stop, Flint' must not send response.create");
    assert.equal(latestVoice.liveConnected, true, "'Stop, Flint' must keep Live open");
    assert.equal(latestVoice.ambientStandby, false);
    await act(async () => {
      activeClient.emitEvent({ type: "response.done", response: { id: "r_speak_2", status: "cancelled" } });
    });

    // Explicit "go to standby" disconnects Live and returns to Ambient standby!
    activeClient.sent.length = 0;
    await act(async () => {
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "u_standby_1",
        transcript: "go to standby",
        logprobs: [{ logprob: -0.05 }],
      });
    });
    await flushTicks(4);
    assert.equal(latestVoice.liveConnected, false, "'go to standby' must disconnect Live");
    assert.equal(latestVoice.ambientStandby, true, "'go to standby' must enter Ambient standby");

    // Re-wake for non-ambient Live checks
    await act(async () => { latestVoice.wakeAmbient(); });
    await flushTicks(6);
    assert.equal(latestVoice.liveConnected, true);

    // 3. Non-Ambient Live: "stop talking" while speaking silences without response.create,
    // and "stop" while NOT speaking still sends response.create normally!
    await act(async () => { latestVoice.updatePrefs({ ambientMode: false }); });
    await flushTicks(4);
    activeClient.sent.length = 0;
    await act(async () => {
      activeClient.emitEvent({ type: "response.created", response: { id: "r_nonamb" } });
      activeClient.emitEvent({ type: "response.output_item.added", item: { type: "message", id: "item_na" } });
      activeClient.emitEvent({ type: "output_audio_buffer.started", item_id: "item_na" });
      activeClient.emitEvent({ type: "input_audio_buffer.speech_started", item_id: "u_na_stop" });
      activeClient.emitEvent({ type: "input_audio_buffer.speech_stopped" });
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "u_na_stop",
        transcript: "stop talking",
        logprobs: [{ logprob: -0.05 }],
      });
    });
    assert.equal(activeClient.sent.some((e) => e.type === "response.cancel"), true);
    assert.equal(activeClient.sent.some((e) => e.type === "response.create"), false, "non-ambient Live 'stop talking' while speaking must stay quiet");
    await act(async () => {
      activeClient.emitEvent({ type: "response.done", response: { id: "r_nonamb" } });
    });

    // Non-speaking "stop" in non-ambient Live STILL dispatches normally (e.g. to call stop_work)
    activeClient.sent.length = 0;
    await act(async () => {
      activeClient.emitEvent({ type: "input_audio_buffer.speech_started", item_id: "u_idle_stop" });
      activeClient.emitEvent({ type: "input_audio_buffer.speech_stopped" });
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "u_idle_stop",
        transcript: "stop",
        logprobs: [{ logprob: -0.05 }],
      });
    });
    assert.equal(activeClient.sent.some((e) => e.type === "response.create"), true, "non-speaking 'stop' in non-ambient Live must still reach model");
  } finally {
    win.localStorage.clear();
    await act(async () => { latestVoice?.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("Non-Ambient Dictate post-barge-in stop command stays quiet instead of submitting 'stop' to chat, while real follow-ups and idle 'stop' still submit", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem("fg:voice:prefs:v1", JSON.stringify({
    mode: "dictate",
    ambientMode: false,
    voiceBargeIn: true,
    cadence: "quick",
    earcons: true,
    responseStyle: "direct",
  }));
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;
  autoFinishPlayback = false;
  activePlaybacks = [];

  const submitted: string[] = [];
  const transcribeQueue: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      return Response.json({ text: transcribeQueue.shift() ?? "" });
    }
    if (url.endsWith("/api/voice/speak")) {
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  const render = async (opts: { isChatActive?: boolean; assistantMessages?: VoiceAssistantMessage[] } = {}) => {
    await act(async () => {
      root.render(React.createElement(AmbientHarness, {
        agentName: "Flint",
        isWorkspaceSession: true,
        isChatActive: opts.isChatActive ?? false,
        assistantMessages: opts.assistantMessages ?? [],
        onSubmitMessage: (text: string) => { submitted.push(text); },
        onVoice: (v: ComposerVoice) => { latestVoice = v; },
      }));
    });
  };

  try {
    const msgs: VoiceAssistantMessage[] = [];
    await render({ isChatActive: false, assistantMessages: msgs });
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);

    // 1. Trigger speaking, then loudness barge-in saying "stop talking" -> cuts TTS and MUST NOT submit "stop talking" to chat!
    transcribeQueue.push("summarize the PR");
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    await render({ isChatActive: true, assistantMessages: msgs });
    await render({ isChatActive: false, assistantMessages: [{ id: "na1", text: "Here is a very long pull request summary." }] });
    await flushTicks(8);
    msgs.push({ id: "na1", text: "Here is a very long pull request summary." });
    assert.equal(latestVoice.state, "speaking");
    const pb1 = activePlaybacks.at(-1)!;

    // Wait past 250ms barge-in grace window, then sustain loud voice >= 350ms to fire loudness barge-in
    await advanceClock(t, act, 300);
    transcribeQueue.push("stop talking");
    fakeMicByteValue = 230;
    await advanceClock(t, act, 420);
    assert.equal(pb1.stopped, true, "loudness barge-in must cut TTS");
    assert.equal(latestVoice.state, "listening");
    // Now go silent past quick cadence (1400ms) so the post-barge-in clip commits
    fakeMicByteValue = 128;
    await advanceClock(t, act, 1_600);
    await flushTicks(8);
    assert.deepEqual(submitted, ["summarize the PR"], "post-barge-in 'stop talking' must NOT submit to chat");
    assert.equal(latestVoice.voiceToast, "Stopped reading");
    assert.equal(latestVoice.state, "listening");

    // 2. Idle (NOT after barge-in): saying "stop" STILL submits normally!
    transcribeQueue.push("stop");
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.deepEqual(submitted, ["summarize the PR", "stop"], "idle 'stop' in non-ambient Dictate must still submit");

    // 3. Barge-in with a real follow-up command STILL submits that command — including commands/corrections
    // starting with "stop" or "Stop." that share words with recent TTS (M1 + R2)!
    for (const [id, ttsText, cmd] of [
      ["na2", "Another long explanation of the deploy.", "actually check staging instead"],
      ["na3", "Starting the staging server deploy now.", "stop the deploy"],
      ["na4", "Starting the staging server deploy now.", "Wait, stop the deploy"],
      ["na5", "I can use the staging server for the build.", "Stop, use the staging server"],
      ["na6", "I'll use the staging server for the deploy.", "Stop. Use the production server for the deploy."],
      ["na7", "I'll use the staging server for the deploy.", "Stop. Don't use the staging server."],
      ["na8", "I started the build for the docs site.", "Stop. Kill the build for the docs site."],
    ] as const) {
      await render({ isChatActive: true, assistantMessages: msgs });
      await render({ isChatActive: false, assistantMessages: [...msgs, { id, text: ttsText }] });
      await flushTicks(8);
      msgs.push({ id, text: ttsText });
      assert.equal(latestVoice.state, "speaking");
      await advanceClock(t, act, 300);
      transcribeQueue.push(cmd);
      fakeMicByteValue = 230;
      await advanceClock(t, act, 420);
      fakeMicByteValue = 128;
      await advanceClock(t, act, 1_600);
      await flushTicks(8);
      assert.equal(submitted.at(-1), cmd, `post-barge-in real command must submit: ${cmd}`);
    }
  } finally {
    autoFinishPlayback = true;
    fakeMicByteValue = 128;
    win.localStorage.clear();
    await act(async () => { latestVoice?.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

// ─── 13. Start-Awake on Voice Button Click (Decision #19): Dictate + Live, muted/blocked guards, mode switch, ambient toggle, 429 fallback ───

test("Ambient Start-Awake: Dictate starts awake and accepts first utterance without wake word, auto-sleeps on silence, and respects muted/blocked/pausedAway guards", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem("fg:voice:prefs:v1", JSON.stringify({
    mode: "dictate",
    ambientMode: true,
    cadence: "normal",
    earcons: true,
  }));
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;
  autoFinishPlayback = true;
  activeRecorders.length = 0;

  const submitted: string[] = [];
  const transcribeQueue: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      return Response.json({ text: transcribeQueue.shift() ?? "" });
    }
    if (url.endsWith("/api/voice/speak")) {
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const originalGetUserMedia = win.navigator.mediaDevices.getUserMedia;
  let holdMicPermission = false;
  let releaseMicPermission!: () => void;
  win.navigator.mediaDevices.getUserMedia = async () => {
    if (holdMicPermission) {
      await new Promise<void>((r) => { releaseMicPermission = r; });
    }
    return fakeStream as unknown as MediaStream;
  };

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  const renderProps = async (opts: { threadId?: string; blocked?: VoiceBlockedState | null } = {}) => {
    await act(async () => {
      root.render(React.createElement(AmbientHarness, {
        threadId: opts.threadId ?? "t_start_awake_dict",
        agentName: "Flint",
        ambientFollowUpMs: 160,
        blocked: opts.blocked ?? null,
        onSubmitMessage: (txt) => { submitted.push(txt); },
        onVoice: (v) => { latestVoice = v; },
      }));
    });
  };

  try {
    // 1. Clicking Voice starts awake: first utterance WITHOUT "Hey Flint" submits immediately!
    await renderProps();
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    assert.equal(latestVoice.ambientStandby, false, "Dictate start() must start awake");
    assert.ok(latestVoice.ambientFollowUpRemainingSec > 0, "Dictate start() must open follow-up countdown");

    transcribeQueue.push("check the staging queue");
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.deepEqual(submitted, ["check the staging queue"]);
    // Submitting the turn consumes the initial listening countdown so it doesn't fire sleep mid-thinking.
    assert.equal(latestVoice.ambientFollowUpRemainingSec, 0);

    // 2. Restarting and staying silent auto-sleeps cleanly to Standby once follow-up window expires.
    await act(async () => { latestVoice.stop(); });
    await flushTicks(2);
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    assert.equal(latestVoice.ambientStandby, false);
    await advanceClock(t, act, 220);
    await flushTicks(3);
    assert.equal(latestVoice.ambientStandby, true, "silent idle after start() must auto-sleep to Standby");
    assert.equal(latestVoice.ambientFollowUpRemainingSec, 0);

    // 3. Muted while start() is awaiting mic permission -> respects muted without falsely opening follow-up countdown!
    await act(async () => { latestVoice.stop(); });
    await flushTicks(2);
    holdMicPermission = true;
    let startPromise!: Promise<void>;
    await act(async () => { startPromise = latestVoice.start(); });
    await flushTicks(2);
    await act(async () => { latestVoice.toggleMute(); });
    assert.equal(latestVoice.muted, true);
    holdMicPermission = false;
    await act(async () => {
      releaseMicPermission();
      await startPromise;
    });
    await flushTicks(4);
    assert.equal(latestVoice.muted, true);
    assert.equal(latestVoice.ambientFollowUpRemainingSec, 0, "muted start() must NOT open follow-up countdown");
    assert.equal(fakeMicTrack.enabled, false, "muted start() must disable acquired audio tracks");

    // 4. Starting while a blocked dialog is already up -> enters blocked without opening follow-up countdown!
    await act(async () => { latestVoice.stop(); });
    await flushTicks(2);
    fakeMicTrack.enabled = true;
    await renderProps({
      blocked: { dialogUp: true, route: "answer", kind: "permission", question: "Allow Bash?" },
    });
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    assert.equal(latestVoice.state, "blocked");
    assert.equal(latestVoice.ambientFollowUpRemainingSec, 0, "blocked start() must NOT open follow-up countdown");
  } finally {
    win.navigator.mediaDevices.getUserMedia = originalGetUserMedia;
    fakeMicTrack.enabled = true;
    win.localStorage.clear();
    await act(async () => { latestVoice?.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("Ambient Start-Awake: Live connects awake on start(), respects muted/429 guards, preserves awake/standby across mode switches, and handles mid-session Ambient toggle", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem("fg:voice:prefs:v1", JSON.stringify({
    mode: "live",
    ambientMode: true,
    cadence: "normal",
    earcons: false,
  }));
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;
  activeRecorders.length = 0;

  let connectCount = 0;
  let failNextConnect = false;
  let activeClient!: {
    sent: Array<Record<string, unknown>>;
    emitEvent: (ev: Record<string, unknown>) => void;
    closed: boolean;
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    if (url.endsWith("/api/voice/realtime/session") && method === "POST") {
      if (failNextConnect) {
        failNextConnect = false;
        return Response.json({ error: "Rate limit reached (HTTP 429)" }, { status: 429 });
      }
      return Response.json({ sdp: "v=0\r\n", callId: `rtc_sa_${connectCount + 1}`, model: "gpt-realtime-2.1-mini", voice: "marin" });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "DELETE") {
      return Response.json({ ok: true });
    }
    if (url.endsWith("/api/voice/realtime/instructions")) {
      return Response.json({ instructions: "Updated instructions" });
    }
    if (url.endsWith("/api/transcribe")) {
      return Response.json({ text: "" });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  const liveConnectWebRtc: Parameters<typeof useVoiceMode>[0]["liveConnectWebRtc"] = async (opts) => {
    connectCount += 1;
    const ans = await opts.sdpExchange("v=0\r\n", new AbortController().signal);
    const sent: Array<Record<string, unknown>> = [];
    const client = { sent, closed: false, emitEvent: (ev: Record<string, unknown>) => opts.onEvent?.(ev) };
    activeClient = client;
    return {
      send: (ev) => {
        if (client.closed) return false;
        sent.push(ev);
        return true;
      },
      setTrack: async () => {},
      close: () => { client.closed = true; },
      getState: () => (client.closed ? "closed" : "connected"),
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
      root.render(React.createElement(AmbientHarness, {
        agentName: "Flint",
        liveAmbientIdleHangupMs: 180,
        liveIdleHangupMs: 900,
        ambientFollowUpMs: 160,
        liveConnectWebRtc,
        onVoice: (v) => { latestVoice = v; },
      }));
    });

    // 1. Live start() connects awake immediately and accepts first sentence WITHOUT wake word!
    await act(async () => { await latestVoice.start(); });
    await flushTicks(6);
    assert.equal(connectCount, 1);
    assert.equal(latestVoice.liveConnected, true);
    assert.equal(latestVoice.ambientStandby, false);

    await act(async () => {
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "i_first",
        transcript: "What is the current build status?",
        logprobs: [{ logprob: -0.05 }],
      });
    });
    assert.equal(activeClient.sent.filter((e) => e.type === "response.create").length, 1);

    // 2. Switching Live (awake) -> Dictate while Ambient is ON keeps user awake with 20s follow-up window!
    await act(async () => { latestVoice.updatePrefs({ mode: "dictate" }); });
    await flushTicks(6);
    assert.equal(latestVoice.liveConnected, false);
    assert.equal(latestVoice.ambientStandby, false, "awake Live -> Dictate must open follow-up window");
    assert.ok(latestVoice.ambientFollowUpRemainingSec > 0);

    // 3. Switching Dictate (awake) -> Live while Ambient is ON connects Live awake!
    await act(async () => { latestVoice.updatePrefs({ mode: "live" }); });
    await flushTicks(6);
    assert.equal(connectCount, 2);
    assert.equal(latestVoice.liveConnected, true);
    assert.equal(latestVoice.ambientStandby, false);

    // 4. Voice pause command sleeps Live -> switching Live (standby) -> Dictate stays in Standby!
    await act(async () => {
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "i_pause",
        transcript: "pause",
        logprobs: [{ logprob: -0.04 }],
      });
    });
    await flushTicks(4);
    assert.equal(latestVoice.liveConnected, false);
    assert.equal(latestVoice.ambientStandby, true);

    await act(async () => { latestVoice.updatePrefs({ mode: "dictate" }); });
    await flushTicks(4);
    assert.equal(latestVoice.ambientStandby, true, "standby Live -> Dictate must stay in Standby");

    // 5. Switching Dictate (standby) -> Live stays in zero-peer Live Standby (0 new WebRTC connects)!
    const connectsBeforeStandbySwitch = connectCount;
    await act(async () => { latestVoice.updatePrefs({ mode: "live" }); });
    await flushTicks(4);
    assert.equal(connectCount, connectsBeforeStandbySwitch, "standby Dictate -> Live must NOT open WebRTC");
    assert.equal(latestVoice.ambientStandby, true);

    // 6. Toggling Ambient OFF -> connects Live; toggling Ambient ON mid-call keeps Live awake & arms 2m ambient idle timer!
    await act(async () => { latestVoice.updatePrefs({ ambientMode: false }); });
    await flushTicks(6);
    assert.equal(latestVoice.liveConnected, true);
    await act(async () => { latestVoice.updatePrefs({ ambientMode: true }); });
    await flushTicks(4);
    assert.equal(latestVoice.liveConnected, true, "toggling Ambient ON mid-call must keep Live connected");
    assert.equal(latestVoice.ambientStandby, false);
    await advanceClock(t, act, 230);
    await flushTicks(4);
    assert.equal(latestVoice.liveConnected, false, "2m ambient idle timer must sleep Live after toggling Ambient ON mid-call");
    assert.equal(latestVoice.ambientStandby, true);

    // 7. Initial HTTP 429 on Live start() falls back cleanly to Ambient Standby with error preserved!
    await act(async () => { latestVoice.stop(); });
    await flushTicks(2);
    failNextConnect = true;
    await act(async () => { await latestVoice.start(); });
    await flushTicks(6);
    assert.equal(latestVoice.liveConnected, false);
    assert.equal(latestVoice.ambientStandby, true, "initial Live 429 must fall back cleanly into Standby");
    assert.match(String(latestVoice.error), /429/);
  } finally {
    win.localStorage.clear();
    await act(async () => { latestVoice?.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});
