// Mounted React + jsdom behavioral regression tests for useVoiceMode (PR #536 Advisor findings):
// M1: 1-render parent/child snapshot lag on working->idle + streamDoneRef reset while TTS plays
// M2: submit-phase rejection surfaces error cleanly (controller not aborted by armForReply/armForNudge)
// Minor #1: workspace Stop speaking skips stopTurn() while thinking calls stopTurn() and plain chat speaking calls stop
// Minor #2: spoken mid-turn steer landing as the previous turn ends transitions to waiting for the new turn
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
const analyserConnectedToDestination: FakeAnalyserNode[] = [];
class FakeAnalyserNode {
  fftSize = 512;
  smoothingTimeConstant = 0.6;
  getByteTimeDomainData(buf: Uint8Array) { buf.fill(fakeMicByteValue); }
  connect(dest?: unknown) {
    if (dest && (dest as { __isAudioDestination?: boolean }).__isAudioDestination) {
      analyserConnectedToDestination.push(this);
    }
  }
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
      queueMicrotask(() => { this.onended?.(); });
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

let fakeAudioCtxState: "running" | "suspended" | "closed" = "running";
let audioCtxResumeCalls = 0;
let audioCtxCloseCalls = 0;

class FakeAudioContext {
  destination = { __isAudioDestination: true };
  constructor() {
    fakeAudioCtxState = "running";
  }
  get state() { return fakeAudioCtxState; }
  set state(v: "running" | "suspended" | "closed") { fakeAudioCtxState = v; }
  createAnalyser() { return new FakeAnalyserNode(); }
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createBufferSource() { return new FakeBufferSource(); }
  async decodeAudioData() { return { duration: 0.5 } as unknown as AudioBuffer; }
  async resume() {
    audioCtxResumeCalls += 1;
    fakeAudioCtxState = "running";
  }
  async close() {
    audioCtxCloseCalls += 1;
    fakeAudioCtxState = "closed";
  }
}

let recorderCount = 0;
const recorderStates: Array<"inactive" | "recording"> = [];
class FakeMediaRecorder {
  static isTypeSupported() { return true; }
  state: "inactive" | "recording" = "inactive";
  mimeType = "audio/webm";
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  private idx: number;
  constructor() {
    this.idx = recorderCount;
    recorderCount += 1;
    recorderStates[this.idx] = "inactive";
  }
  start() {
    this.state = "recording";
    recorderStates[this.idx] = "recording";
  }
  stop() {
    if (this.state === "inactive") return;
    this.state = "inactive";
    recorderStates[this.idx] = "inactive";
    this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }) });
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
  DOMException: win.DOMException,
  AudioContext: FakeAudioContext,
  MediaRecorder: FakeMediaRecorder,
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { value: win.navigator, configurable: true });

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");

const { setFeatures } = await import("../lib/features-client" + ".ts");
const { useVoiceMode } = await import("../lib/use-voice-mode" + ".ts");
const { extractSessionAssistantMessages, isWorkspaceVoicePending } = await import("../lib/voice" + ".ts");
const { foldedReminderReplies } = await import("../lib/sessions/app-messages" + ".ts");
const { NUDGE_LEAD } = await import("../lib/orchestrator/unfiled-ask" + ".ts");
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

type HarnessProps = {
  enabled?: boolean;
  threadId?: string;
  agentId?: string;
  agentName?: string;
  assistantMessages?: VoiceAssistantMessage[];
  transcriptTailRole?: "user" | "assistant" | "tool" | "system" | null;
  transcriptReady?: boolean;
  isChatActive: boolean;
  isTurnPending?: boolean;
  isWorkspaceSession?: boolean;
  blocked?: VoiceBlockedState | null;
  pendingDecisionsCount?: number;
  onSubmitMessage: (text: string) => void | Promise<void>;
  onStopGeneration?: () => void;
  onSendChatMessage?: (text: string) => void | Promise<void>;
  liveConnectWebRtc?: Parameters<typeof useVoiceMode>[0]["liveConnectWebRtc"];
  onVoice: (v: ComposerVoice) => void;
};

function VoiceHarness(props: HarnessProps) {
  const voice = useVoiceMode({
    enabled: props.enabled ?? true,
    activeThreadId: props.threadId ?? "t1",
    agentId: props.agentId,
    agentName: props.agentName,
    assistantMessages: props.assistantMessages,
    transcriptTailRole: props.transcriptTailRole,
    transcriptReady: props.transcriptReady,
    isChatActive: props.isChatActive,
    isTurnPending: props.isTurnPending,
    isWorkspaceSession: props.isWorkspaceSession,
    blocked: props.blocked,
    pendingDecisionsCount: props.pendingDecisionsCount,
    onSubmitMessage: props.onSubmitMessage,
    onStopGeneration: props.onStopGeneration,
    onSendChatMessage: props.onSendChatMessage,
    liveConnectWebRtc: props.liveConnectWebRtc,
  });
  props.onVoice(voice);
  return null;
}

async function flushTicks(count = 4) {
  await flushVoiceTicks(act, count);
}

function makeHarnessFetch(opts: { transcribeText?: string; spokenTexts: string[] }): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      return new Response(JSON.stringify({ text: opts.transcribeText ?? "Run the checks" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.endsWith("/api/voice/speak")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
      if (body.text) opts.spokenTexts.push(body.text);
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;
}

test("M1: working->idle 1-render parent/child snapshot lag still speaks the post-idle final summary bubble", async () => {
  autoFinishPlayback = true;
  activePlaybacks = [];
  const spokenTexts: string[] = [];
  globalThis.fetch = makeHarnessFetch({ spokenTexts });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  const renderWith = async (state: {
    parentStatus: "working" | "blocked" | "idle";
    snapshotWorking: boolean;
    snapshotPending: boolean;
    assistantMessages: VoiceAssistantMessage[];
  }) => {
    const pending = isWorkspaceVoicePending({
      startingSession: false,
      hasPendingStart: false,
      snapshotPending: state.snapshotPending,
      snapshotWorking: state.snapshotWorking,
      parentStatus: state.parentStatus,
    });
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: state.assistantMessages,
          isChatActive: state.parentStatus === "working",
          isTurnPending: pending,
          isWorkspaceSession: true,
          onSubmitMessage: async () => {},
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    await renderWith({ parentStatus: "idle", snapshotWorking: false, snapshotPending: false, assistantMessages: [] });
    await act(async () => { await latestVoice.start(); });
    assert.equal(latestVoice.state, "listening");

    // Arm a new turn and transition to working.
    await act(async () => { latestVoice.armForReply({ deferGuard: true }); });
    await renderWith({
      parentStatus: "working",
      snapshotWorking: true,
      snapshotPending: false,
      assistantMessages: [{ id: "a1", text: "Running the suite.", complete: true }],
    });
    await flushTicks();
    assert.deepEqual(spokenTexts, ["Running the suite."]);

    // Render A (exact 1-render lag): parent flips to idle while child snapshot still says working:true, pending:false.
    await renderWith({
      parentStatus: "idle",
      snapshotWorking: true,
      snapshotPending: false,
      assistantMessages: [{ id: "a1", text: "Running the suite.", complete: true }],
    });
    assert.equal(latestVoice.state, "thinking", "must NOT prematurely drop back to listening on stale snapshot render");

    // Render B: child snapshot catches up with working:false, pending:true (turnSettling).
    await renderWith({
      parentStatus: "idle",
      snapshotWorking: false,
      snapshotPending: true,
      assistantMessages: [{ id: "a1", text: "Running the suite.", complete: true }],
    });
    assert.equal(latestVoice.state, "thinking");

    // Render C: post-idle loadTail() delivers final summary and clears pending.
    await renderWith({
      parentStatus: "idle",
      snapshotWorking: false,
      snapshotPending: false,
      assistantMessages: [
        { id: "a1", text: "Running the suite.", complete: true },
        { id: "a2", text: "Final summary ready.", complete: false },
      ],
    });
    await flushTicks();

    assert.deepEqual(spokenTexts, ["Running the suite.", "Final summary ready."]);
    assert.equal(latestVoice.state, "listening");
  } finally {
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

test("M1 path 2: streamDoneRef resets when finished becomes false while TTS is still playing", async () => {
  autoFinishPlayback = false;
  activePlaybacks = [];
  const spokenTexts: string[] = [];
  globalThis.fetch = makeHarnessFetch({ spokenTexts });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  const renderWith = async (opts: {
    isChatActive: boolean;
    isTurnPending: boolean;
    assistantMessages: VoiceAssistantMessage[];
  }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: opts.assistantMessages,
          isChatActive: opts.isChatActive,
          isTurnPending: opts.isTurnPending,
          isWorkspaceSession: true,
          onSubmitMessage: async () => {},
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    await renderWith({ isChatActive: false, isTurnPending: false, assistantMessages: [] });
    await act(async () => { await latestVoice.start(); });
    await act(async () => { latestVoice.armForReply({ deferGuard: true }); });

    // Interim bubble starts playing TTS (held open via autoFinishPlayback=false).
    await renderWith({
      isChatActive: true,
      isTurnPending: false,
      assistantMessages: [{ id: "a1", text: "Checking build.", complete: true }],
    });
    await flushTicks();
    assert.equal(latestVoice.state, "speaking");
    assert.equal(activePlaybacks.length, 1);

    // Transient render where finished briefly reads true while playback is still in progress.
    await renderWith({
      isChatActive: false,
      isTurnPending: false,
      assistantMessages: [{ id: "a1", text: "Checking build.", complete: true }],
    });

    // Next render becomes pending/active again -> streamDoneRef MUST reset to false.
    await renderWith({
      isChatActive: false,
      isTurnPending: true,
      assistantMessages: [{ id: "a1", text: "Checking build.", complete: true }],
    });

    // Playback of a1 finishes now: because streamDoneRef was reset, must return to "thinking", NOT "listening"!
    await act(async () => { activePlaybacks[0].resolve(); });
    await flushTicks();
    assert.equal(latestVoice.state, "thinking");

    // Final bubble arrives and turn completes -> speaks a2 and then returns to listening.
    await renderWith({
      isChatActive: false,
      isTurnPending: false,
      assistantMessages: [
        { id: "a1", text: "Checking build.", complete: true },
        { id: "a2", text: "Build succeeded.", complete: false },
      ],
    });
    await flushTicks();
    assert.deepEqual(spokenTexts, ["Checking build.", "Build succeeded."]);
    assert.equal(activePlaybacks.length, 2);
    await act(async () => { activePlaybacks[1].resolve(); });
    await flushTicks();
    assert.equal(latestVoice.state, "listening");
  } finally {
    autoFinishPlayback = true;
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

test("M2: rejected onSubmitMessage during voice submit surfaces error and returns to listening", async () => {
  autoFinishPlayback = true;
  const spokenTexts: string[] = [];
  globalThis.fetch = makeHarnessFetch({ transcribeText: "Deploy now", spokenTexts });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  let submitCalls = 0;

  try {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: [],
          isChatActive: false,
          isWorkspaceSession: true,
          onSubmitMessage: async () => {
            submitCalls += 1;
            throw new Error("Session isn't ready yet.");
          },
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });

    const beforeCount = recorderCount;
    await act(async () => { await latestVoice.start(); });
    assert.equal(latestVoice.state, "listening");
    assert.ok(recorderCount > beforeCount);

    // Commit the recorded voice clip -> transcribe succeeds, onSubmitMessage rejects.
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);

    assert.equal(submitCalls, 1);
    assert.equal(latestVoice.error, "Session isn't ready yet.");
    assert.equal(latestVoice.caption, "Couldn't send — listening…");
    assert.equal(latestVoice.state, "listening");
  } finally {
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

test("Minor #1: workspace Stop speaking silences TTS without stopping the turn; thinking and plain-chat speaking still stop generation", async () => {
  autoFinishPlayback = false;
  activePlaybacks = [];
  const spokenTexts: string[] = [];
  globalThis.fetch = makeHarnessFetch({ spokenTexts });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  let stopCalls = 0;

  const renderWith = async (opts: {
    isWorkspaceSession: boolean;
    isChatActive: boolean;
    assistantMessages: VoiceAssistantMessage[];
  }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: opts.assistantMessages,
          isChatActive: opts.isChatActive,
          isWorkspaceSession: opts.isWorkspaceSession,
          onSubmitMessage: async () => {},
          onStopGeneration: () => { stopCalls += 1; },
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    // 1. Workspace session, state === "speaking": bargeIn() silences TTS WITHOUT calling onStopGeneration.
    await renderWith({ isWorkspaceSession: true, isChatActive: true, assistantMessages: [] });
    await act(async () => { await latestVoice.start(); });
    await act(async () => { latestVoice.armForReply({ deferGuard: true }); });
    await renderWith({
      isWorkspaceSession: true,
      isChatActive: true,
      assistantMessages: [{ id: "a1", text: "Interim update.", complete: true }],
    });
    await flushTicks();
    assert.equal(latestVoice.state, "speaking");

    await act(async () => { latestVoice.bargeIn(); });
    assert.equal(stopCalls, 0, "workspace Stop speaking must not send Escape / stopTurn");
    assert.equal(latestVoice.state, "listening");

    // 2. Workspace session, state === "thinking": bargeIn() DOES call onStopGeneration.
    await act(async () => { latestVoice.armForReply({ deferGuard: true }); });
    assert.equal(latestVoice.state, "thinking");
    await act(async () => { latestVoice.bargeIn(); });
    assert.equal(stopCalls, 1, "workspace Stop response while thinking must call stopTurn");
    assert.equal(latestVoice.state, "listening");

    // 3. Plain chat, state === "speaking": bargeIn() still calls onStopGeneration (PR #533 behavior).
    await renderWith({ isWorkspaceSession: false, isChatActive: true, assistantMessages: [] });
    await act(async () => { latestVoice.armForReply({ deferGuard: true }); });
    await renderWith({
      isWorkspaceSession: false,
      isChatActive: true,
      assistantMessages: [{ id: "a2", text: "Plain chat sentence. ", complete: false }],
    });
    await flushTicks();
    assert.equal(latestVoice.state, "speaking");

    await act(async () => { latestVoice.bargeIn(); });
    assert.equal(stopCalls, 2, "plain-chat Stop speaking must still abort active generation");
    assert.equal(latestVoice.state, "listening");
  } finally {
    autoFinishPlayback = true;
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

test("Minor #2: spoken mid-turn steer landing right as the previous turn ends waits for the queued follow-up turn", async () => {
  autoFinishPlayback = true;
  const spokenTexts: string[] = [];
  globalThis.fetch = makeHarnessFetch({ transcribeText: "Also check the docs", spokenTexts });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  let resolveSubmit!: () => void;
  const submitPromise = new Promise<void>((r) => { resolveSubmit = r; });

  const renderWith = async (opts: {
    isChatActive: boolean;
    assistantMessages: VoiceAssistantMessage[];
    transcriptTailRole?: "user" | "assistant" | "tool" | "system" | null;
  }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: opts.assistantMessages,
          transcriptTailRole: opts.transcriptTailRole ?? "tool",
          isChatActive: opts.isChatActive,
          isWorkspaceSession: true,
          onSubmitMessage: () => submitPromise,
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    const initial: VoiceAssistantMessage[] = [{ id: "a1", text: "Finishing first task.", complete: true }];
    await renderWith({ isChatActive: true, assistantMessages: initial });
    await act(async () => { await latestVoice.start(); });
    assert.equal(latestVoice.state, "listening");

    // User speaks a mid-turn steer while isChatActive is true.
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(3);
    assert.equal(latestVoice.state, "thinking");

    // Before onSubmitMessage resolves, the old turn finishes (isChatActive flips true -> false).
    await renderWith({ isChatActive: false, assistantMessages: initial });
    assert.equal(latestVoice.state, "thinking", "must not finish while submit is still in flight");

    // Now onSubmitMessage resolves while still idle with no post-steer output yet.
    await act(async () => { resolveSubmit(); });
    await flushTicks(3);
    assert.equal(latestVoice.state, "thinking", "must stay armed waiting for queued follow-up turn");

    // Follow-up turn starts and delivers its reply -> spoken cleanly and then returns to listening.
    await renderWith({
      isChatActive: true,
      assistantMessages: [...initial, { id: "a2", text: "Docs look up to date.", complete: true }],
    });
    await renderWith({
      isChatActive: false,
      assistantMessages: [...initial, { id: "a2", text: "Docs look up to date.", complete: true }],
    });
    await flushTicks(4);

    assert.deepEqual(spokenTexts, ["Docs look up to date."]);
    assert.equal(latestVoice.state, "listening");
  } finally {
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

// ─── Unsolicited workspace/orchestrator wake auto-speak ───

test("Wake #1: idle listening auto-arms on unsolicited idle->working wake, speaks reply, and returns to listening", async () => {
  autoFinishPlayback = true;
  fakeMicByteValue = 128;
  const spokenTexts: string[] = [];
  globalThis.fetch = makeHarnessFetch({ spokenTexts });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  const renderWith = async (opts: {
    isChatActive: boolean;
    isTurnPending?: boolean;
    assistantMessages: VoiceAssistantMessage[];
  }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: opts.assistantMessages,
          isChatActive: opts.isChatActive,
          isTurnPending: opts.isTurnPending ?? false,
          isWorkspaceSession: true,
          onSubmitMessage: async () => {},
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    const baseMsgs: VoiceAssistantMessage[] = [{ id: "a0", text: "Existing history.", complete: true }];
    await renderWith({ isChatActive: false, assistantMessages: baseMsgs });
    await act(async () => { await latestVoice.start(); });
    assert.equal(latestVoice.state, "listening");
    const idleRecorderIdx = recorderCount - 1;
    assert.equal(recorderStates[idleRecorderIdx], "recording");

    // Unsolicited [Worker update] wakes the session (idle -> working).
    await renderWith({ isChatActive: true, assistantMessages: baseMsgs });
    assert.equal(latestVoice.state, "thinking");
    assert.equal(recorderStates[idleRecorderIdx], "inactive", "idle recorder must be discarded when wake arms");

    // Assistant reports worker result and finishes.
    await renderWith({
      isChatActive: true,
      assistantMessages: [...baseMsgs, { id: "a1", text: "Worker finished the PR.", complete: true }],
    });
    await flushTicks();
    assert.deepEqual(spokenTexts, ["Worker finished the PR."]);

    await renderWith({
      isChatActive: false,
      assistantMessages: [...baseMsgs, { id: "a1", text: "Worker finished the PR.", complete: true }],
    });
    await flushTicks();
    assert.equal(latestVoice.state, "listening");
    assert.equal(latestVoice.muted, false);
  } finally {
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

test("Wake #2: muted listening (walkie-talkie listen-only) speaks unsolicited wake and returns to muted listening", async () => {
  autoFinishPlayback = false;
  activePlaybacks = [];
  fakeMicByteValue = 128;
  const spokenTexts: string[] = [];
  globalThis.fetch = makeHarnessFetch({ spokenTexts });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  const renderWith = async (opts: { isChatActive: boolean; assistantMessages: VoiceAssistantMessage[] }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: opts.assistantMessages,
          isChatActive: opts.isChatActive,
          isWorkspaceSession: true,
          onSubmitMessage: async () => {},
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    const baseMsgs: VoiceAssistantMessage[] = [{ id: "a0", text: "All quiet.", complete: true }];
    await renderWith({ isChatActive: false, assistantMessages: baseMsgs });
    await act(async () => { await latestVoice.start(); });
    await act(async () => { latestVoice.toggleMute(); });
    assert.equal(latestVoice.state, "listening");
    assert.equal(latestVoice.muted, true);
    const countAfterMute = recorderCount;

    // Unsolicited wake arrives while muted.
    await renderWith({
      isChatActive: true,
      assistantMessages: [...baseMsgs, { id: "a1", text: "Decision resolved from phone.", complete: true }],
    });
    await flushTicks();
    assert.equal(latestVoice.state, "speaking");
    assert.equal(latestVoice.muted, true);
    assert.deepEqual(spokenTexts, ["Decision resolved from phone."]);

    // Turn finishes and audio playback ends -> returns to muted listening without spawning a recorder.
    await renderWith({
      isChatActive: false,
      assistantMessages: [...baseMsgs, { id: "a1", text: "Decision resolved from phone.", complete: true }],
    });
    await act(async () => { activePlaybacks[0].resolve(); });
    await flushTicks();

    assert.equal(latestVoice.state, "listening");
    assert.equal(latestVoice.muted, true);
    assert.equal(recorderCount, countAfterMute, "muted return to listening must not restart MediaRecorder");
  } finally {
    autoFinishPlayback = true;
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

test("Wake #3: fast wake speaks new tail bubble without observing working, and ignores Load earlier, ID-rewrite resets, and initial hydration", async () => {
  autoFinishPlayback = true;
  fakeMicByteValue = 128;
  const spokenTexts: string[] = [];
  globalThis.fetch = makeHarnessFetch({ spokenTexts });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  const renderWith = async (opts: {
    transcriptReady?: boolean;
    assistantMessages: VoiceAssistantMessage[];
  }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: opts.assistantMessages,
          transcriptReady: opts.transcriptReady ?? true,
          isChatActive: false,
          isWorkspaceSession: true,
          onSubmitMessage: async () => {},
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    // Start while workspace snapshot is still hydrating (transcriptReady: false).
    await renderWith({ transcriptReady: false, assistantMessages: [] });
    await act(async () => { await latestVoice.start(); });
    assert.equal(latestVoice.state, "listening");

    // Initial hydration delivers existing history -> MUST NOT trigger false wake!
    await renderWith({
      transcriptReady: true,
      assistantMessages: [{ id: "a10", text: "Previous turn reply.", complete: true }],
    });
    await flushTicks();
    assert.deepEqual(spokenTexts, []);
    assert.equal(latestVoice.state, "listening");

    // Load earlier prepends older bubbles -> MUST NOT trigger false wake!
    await renderWith({
      assistantMessages: [
        { id: "a1", text: "Ancient history.", complete: true },
        { id: "a9", text: "Earlier history.", complete: true },
        { id: "a10", text: "Previous turn reply.", complete: true },
      ],
    });
    await flushTicks();
    assert.deepEqual(spokenTexts, []);
    assert.equal(latestVoice.state, "listening");

    // loadTail reset rewrites all IDs -> MUST NOT trigger false wake!
    await renderWith({
      assistantMessages: [
        { id: "rw-1", text: "Earlier history.", complete: true },
        { id: "rw-2", text: "Previous turn reply.", complete: true },
      ],
    });
    await flushTicks();
    assert.deepEqual(spokenTexts, []);
    assert.equal(latestVoice.state, "listening");

    // Fast wake: genuinely new tail bubble arrives while session already returned to idle -> SPOKEN!
    await renderWith({
      assistantMessages: [
        { id: "rw-1", text: "Earlier history.", complete: true },
        { id: "rw-2", text: "Previous turn reply.", complete: true },
        { id: "rw-3", text: "Quick worker ping complete.", complete: false },
      ],
    });
    await flushTicks();
    assert.deepEqual(spokenTexts, ["Quick worker ping complete."]);
    assert.equal(latestVoice.state, "listening");
  } finally {
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

test("Wake #4: user already speaking (heardSpeech === true) is NEVER cut off by an unsolicited wake", async (t) => {
  const resetClock = enableVoiceClock(t);
  autoFinishPlayback = true;
  fakeMicByteValue = 128;
  const spokenTexts: string[] = [];
  const submitted: string[] = [];
  globalThis.fetch = makeHarnessFetch({ transcribeText: "Hold on check staging", spokenTexts });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  const renderWith = async (opts: { isChatActive: boolean; assistantMessages: VoiceAssistantMessage[] }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: opts.assistantMessages,
          isChatActive: opts.isChatActive,
          isWorkspaceSession: true,
          onSubmitMessage: async (text) => { submitted.push(text); },
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    const baseMsgs: VoiceAssistantMessage[] = [{ id: "a0", text: "Ready.", complete: true }];
    await renderWith({ isChatActive: false, assistantMessages: baseMsgs });
    await act(async () => { await latestVoice.start(); });
    const recIdx = recorderCount - 1;
    assert.equal(recorderStates[recIdx], "recording");

    // Feed loud mic input past VAD minSpeechMs (260ms) so heardSpeech becomes true.
    fakeMicByteValue = 220;
    await advanceClock(t, act, 380);
    assert.equal(latestVoice.heardSpeech, true, "VAD should detect user speech");

    // Unsolicited wake arrives mid-sentence (both idle->working and a new bubble).
    await renderWith({
      isChatActive: true,
      assistantMessages: [...baseMsgs, { id: "a1", text: "Background worker finished.", complete: true }],
    });
    await flushTicks();

    assert.equal(latestVoice.state, "listening", "must stay listening while user is speaking");
    assert.equal(recorderStates[recIdx], "recording", "active user MediaRecorder must not be aborted");
    assert.deepEqual(spokenTexts, [], "must not talk over the user mid-sentence");

    // User finishes speaking and submits normally.
    fakeMicByteValue = 128;
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.deepEqual(submitted, ["Hold on check staging"]);
  } finally {
    fakeMicByteValue = 128;
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("Wake #5: Stop speaking mid-turn suppresses re-arming during that turn, then auto-arms on the next wake after idle", async () => {
  autoFinishPlayback = false;
  activePlaybacks = [];
  fakeMicByteValue = 128;
  const spokenTexts: string[] = [];
  globalThis.fetch = makeHarnessFetch({ spokenTexts });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  const renderWith = async (opts: {
    isChatActive: boolean;
    isTurnPending?: boolean;
    assistantMessages: VoiceAssistantMessage[];
  }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: opts.assistantMessages,
          isChatActive: opts.isChatActive,
          isTurnPending: opts.isTurnPending ?? false,
          isWorkspaceSession: true,
          onSubmitMessage: async () => {},
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    await renderWith({ isChatActive: false, assistantMessages: [] });
    await act(async () => { await latestVoice.start(); });

    // First wake begins speaking a1 while still working.
    await renderWith({
      isChatActive: true,
      assistantMessages: [{ id: "a1", text: "Starting long task.", complete: true }],
    });
    await flushTicks();
    assert.equal(latestVoice.state, "speaking");
    assert.deepEqual(spokenTexts, ["Starting long task."]);

    // User clicks Stop speaking mid-turn -> returns to listening, suppressed until idle.
    await act(async () => { latestVoice.bargeIn({ skipStopGeneration: true }); });
    assert.equal(latestVoice.state, "listening");

    // More bubbles arrive during that same working turn -> MUST NOT re-arm!
    await renderWith({
      isChatActive: true,
      assistantMessages: [
        { id: "a1", text: "Starting long task.", complete: true },
        { id: "a2", text: "Still working on step two.", complete: true },
      ],
    });
    await flushTicks();
    assert.equal(latestVoice.state, "listening");
    assert.deepEqual(spokenTexts, ["Starting long task."]);

    // Same turn finishes with final bubble a3 -> settles cleanly without speaking a3!
    await renderWith({
      isChatActive: false,
      isTurnPending: true,
      assistantMessages: [
        { id: "a1", text: "Starting long task.", complete: true },
        { id: "a2", text: "Still working on step two.", complete: true },
      ],
    });
    await renderWith({
      isChatActive: false,
      isTurnPending: false,
      assistantMessages: [
        { id: "a1", text: "Starting long task.", complete: true },
        { id: "a2", text: "Still working on step two.", complete: true },
        { id: "a3", text: "First turn done.", complete: false },
      ],
    });
    await flushTicks();
    assert.equal(latestVoice.state, "listening");
    assert.deepEqual(spokenTexts, ["Starting long task."]);

    // NEXT unsolicited wake after idle -> DOES auto-arm and speaks a4!
    autoFinishPlayback = true;
    await renderWith({
      isChatActive: true,
      assistantMessages: [
        { id: "a1", text: "Starting long task.", complete: true },
        { id: "a2", text: "Still working on step two.", complete: true },
        { id: "a3", text: "First turn done.", complete: true },
        { id: "a4", text: "Second worker update arrived.", complete: true },
      ],
    });
    await renderWith({
      isChatActive: false,
      assistantMessages: [
        { id: "a1", text: "Starting long task.", complete: true },
        { id: "a2", text: "Still working on step two.", complete: true },
        { id: "a3", text: "First turn done.", complete: true },
        { id: "a4", text: "Second worker update arrived.", complete: true },
      ],
    });
    await flushTicks();
    assert.deepEqual(spokenTexts, ["Starting long task.", "Second worker update arrived."]);
    assert.equal(latestVoice.state, "listening");
  } finally {
    autoFinishPlayback = true;
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

test("Wake #6: starting Voice Mode while session is already working stays in listening (does not hijack)", async () => {
  autoFinishPlayback = true;
  fakeMicByteValue = 128;
  const spokenTexts: string[] = [];
  globalThis.fetch = makeHarnessFetch({ spokenTexts });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  const renderWith = async (opts: { isChatActive: boolean; assistantMessages: VoiceAssistantMessage[] }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: opts.assistantMessages,
          isChatActive: opts.isChatActive,
          isWorkspaceSession: true,
          onSubmitMessage: async () => {},
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    // Session is already mid-turn when user clicks Start voice chat.
    await renderWith({
      isChatActive: true,
      assistantMessages: [{ id: "a1", text: "Already working.", complete: true }],
    });
    await act(async () => { await latestVoice.start(); });
    assert.equal(latestVoice.state, "listening");

    // Ongoing turn emits another bubble and finishes -> stays in listening, does not hijack.
    await renderWith({
      isChatActive: true,
      assistantMessages: [
        { id: "a1", text: "Already working.", complete: true },
        { id: "a2", text: "Finishing current turn.", complete: true },
      ],
    });
    await renderWith({
      isChatActive: false,
      assistantMessages: [
        { id: "a1", text: "Already working.", complete: true },
        { id: "a2", text: "Finishing current turn.", complete: true },
      ],
    });
    await flushTicks();
    assert.equal(latestVoice.state, "listening");
    assert.deepEqual(spokenTexts, []);

    // Subsequent unsolicited wake after going idle DOES auto-speak!
    await renderWith({
      isChatActive: true,
      assistantMessages: [
        { id: "a1", text: "Already working.", complete: true },
        { id: "a2", text: "Finishing current turn.", complete: true },
        { id: "a3", text: "Fresh wake reply.", complete: true },
      ],
    });
    await renderWith({
      isChatActive: false,
      assistantMessages: [
        { id: "a1", text: "Already working.", complete: true },
        { id: "a2", text: "Finishing current turn.", complete: true },
        { id: "a3", text: "Fresh wake reply.", complete: true },
      ],
    });
    await flushTicks();
    assert.deepEqual(spokenTexts, ["Fresh wake reply."]);
    assert.equal(latestVoice.state, "listening");
  } finally {
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

test("Wake #7: same-render idle->working wake + first assistant bubble speaks that bubble (never swallowed by baseline)", async () => {
  autoFinishPlayback = true;
  fakeMicByteValue = 128;
  const spokenTexts: string[] = [];
  globalThis.fetch = makeHarnessFetch({ spokenTexts });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  const renderWith = async (opts: { isChatActive: boolean; assistantMessages: VoiceAssistantMessage[] }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: opts.assistantMessages,
          isChatActive: opts.isChatActive,
          isWorkspaceSession: true,
          onSubmitMessage: async () => {},
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    const baseMsgs: VoiceAssistantMessage[] = [{ id: "a0", text: "Earlier reply.", complete: true }];
    await renderWith({ isChatActive: false, assistantMessages: baseMsgs });
    await act(async () => { await latestVoice.start(); });
    assert.equal(latestVoice.state, "listening");

    // Exact same render flips isChatActive false -> true AND delivers the first new bubble a1.
    await renderWith({
      isChatActive: true,
      assistantMessages: [...baseMsgs, { id: "a1", text: "First wake bubble landed immediately.", complete: true }],
    });
    await flushTicks();
    assert.deepEqual(spokenTexts, ["First wake bubble landed immediately."]);

    await renderWith({
      isChatActive: false,
      assistantMessages: [...baseMsgs, { id: "a1", text: "First wake bubble landed immediately.", complete: true }],
    });
    await flushTicks();
    assert.equal(latestVoice.state, "listening");
  } finally {
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

test("Wake guardrails: plain chats never auto-arm unsolicited wakes, and blocked dialogs take precedence over wakes", async () => {
  autoFinishPlayback = true;
  fakeMicByteValue = 128;
  const spokenTexts: string[] = [];
  globalThis.fetch = makeHarnessFetch({ spokenTexts });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  const renderWith = async (opts: {
    isWorkspaceSession: boolean;
    isChatActive: boolean;
    assistantMessages: VoiceAssistantMessage[];
    blocked?: VoiceBlockedState | null;
  }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: opts.assistantMessages,
          isChatActive: opts.isChatActive,
          isWorkspaceSession: opts.isWorkspaceSession,
          blocked: opts.blocked ?? null,
          onSubmitMessage: async () => {},
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    // 1. Plain chat (isWorkspaceSession: false) ignores unsolicited wakes.
    await renderWith({ isWorkspaceSession: false, isChatActive: false, assistantMessages: [] });
    await act(async () => { await latestVoice.start(); });
    await renderWith({
      isWorkspaceSession: false,
      isChatActive: true,
      assistantMessages: [{ id: "p1", text: "Unsolicited plain bubble.", complete: true }],
    });
    await flushTicks();
    assert.equal(latestVoice.state, "listening");
    assert.deepEqual(spokenTexts, []);

    // 2. Workspace wake that immediately hits a blocked dialog enters blocked cleanly without auto-arming.
    await act(async () => { latestVoice.stop(); });
    await renderWith({ isWorkspaceSession: true, isChatActive: false, assistantMessages: [] });
    await act(async () => { await latestVoice.start(); });
    await renderWith({
      isWorkspaceSession: true,
      isChatActive: false,
      assistantMessages: [{ id: "w1", text: "Need permission.", complete: false }],
      blocked: { dialogUp: true, route: "refuse", question: "Allow Bash?" },
    });
    await flushTicks();
    assert.equal(latestVoice.state, "blocked");
    assert.match(latestVoice.caption, /Allow Bash\?/);
    assert.deepEqual(spokenTexts, []);
  } finally {
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

// ─── Voice UX polish bundle: voice barge-in, thinking ack, thread pinning, visibilitychange, muted wake caption ───

test("UX #1: voice-activated barge-in during speaking cuts TTS, skips Escape in workspace, calls stop in plain chat, and respects prefs", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  autoFinishPlayback = false;
  activePlaybacks = [];
  fakeMicByteValue = 128;
  const spokenTexts: string[] = [];
  globalThis.fetch = makeHarnessFetch({ spokenTexts });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  let stopCalls = 0;
  const renderWith = async (opts: {
    isWorkspaceSession: boolean;
    isChatActive: boolean;
    assistantMessages: VoiceAssistantMessage[];
  }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: opts.assistantMessages,
          isChatActive: opts.isChatActive,
          isWorkspaceSession: opts.isWorkspaceSession,
          onSubmitMessage: async () => {},
          onStopGeneration: () => { stopCalls += 1; },
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    // 1. Workspace session: sustained loud voice during speaking cuts TTS without calling stopTurn, enters listening.
    await renderWith({ isWorkspaceSession: true, isChatActive: true, assistantMessages: [] });
    await act(async () => { await latestVoice.start(); });
    await act(async () => { latestVoice.armForReply({ deferGuard: true }); });
    await renderWith({
      isWorkspaceSession: true,
      isChatActive: true,
      assistantMessages: [{ id: "b1", text: "Reading a long workspace update.", complete: true }],
    });
    await flushTicks();
    assert.equal(latestVoice.state, "speaking");
    assert.equal(activePlaybacks.length, 1);

    // Feed loud mic input (>= 0.065 RMS -> byte 220 = ~0.72 RMS) across 250ms grace + 350ms sustained window.
    fakeMicByteValue = 220;
    await advanceClock(t, act, 760);
    await flushTicks();

    assert.equal(activePlaybacks[0].stopped, true, "voice barge-in must cut active TTS playback");
    assert.equal(stopCalls, 0, "workspace voice barge-in must NOT send Escape into a running tool loop");
    assert.equal(latestVoice.state, "listening", "voice barge-in must transition immediately into listening");
    assert.equal(recorderStates[recorderCount - 1], "recording");
    fakeMicByteValue = 128;

    // 2. When voiceBargeIn preference is disabled, loud mic during speaking does NOT cut TTS.
    await act(async () => { latestVoice.updatePrefs({ voiceBargeIn: false }); });
    await act(async () => { latestVoice.armForReply({ deferGuard: true }); });
    await renderWith({
      isWorkspaceSession: false,
      isChatActive: true,
      assistantMessages: [{ id: "b2", text: "Uninterruptible sentence. ", complete: false }],
    });
    await flushTicks();
    assert.equal(latestVoice.state, "speaking");
    const pb2 = activePlaybacks[activePlaybacks.length - 1];
    fakeMicByteValue = 220;
    await advanceClock(t, act, 720);
    assert.equal(pb2.stopped, false, "voiceBargeIn=false must not interrupt playback");
    assert.equal(latestVoice.state, "speaking");
    fakeMicByteValue = 128;

    // 3. Re-enable voiceBargeIn live in plain chat: sustained voice cuts TTS AND calls onStopGeneration.
    await act(async () => { latestVoice.updatePrefs({ voiceBargeIn: true }); });
    fakeMicByteValue = 220;
    await advanceClock(t, act, 760);
    await flushTicks();
    assert.equal(pb2.stopped, true);
    assert.equal(stopCalls, 1, "plain-chat voice barge-in must abort active generation");
    assert.equal(latestVoice.state, "listening");
  } finally {
    fakeMicByteValue = 128;
    autoFinishPlayback = true;
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("UX #2: conversational thinking ack plays after 900ms, returns to thinking, caches audio, cancels early, and skips in direct mode & wakes", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  autoFinishPlayback = false;
  activePlaybacks = [];
  fakeMicByteValue = 128;
  const spokenTexts: string[] = [];
  let speakFetchCount = 0;
  let failNextAck = false;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      return new Response(JSON.stringify({ text: "Check the PR status" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.endsWith("/api/voice/speak")) {
      speakFetchCount += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
      if (failNextAck) {
        failNextAck = false;
        return new Response(JSON.stringify({ error: "Upstream hiccup" }), { status: 500 });
      }
      if (body.text) spokenTexts.push(body.text);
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
  const renderWith = async (opts: {
    isChatActive: boolean;
    assistantMessages: VoiceAssistantMessage[];
  }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          agentId: "botley",
          assistantMessages: opts.assistantMessages,
          isChatActive: opts.isChatActive,
          isWorkspaceSession: true,
          onSubmitMessage: async () => {},
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    await renderWith({ isChatActive: false, assistantMessages: [] });
    await act(async () => { await latestVoice.start(); });
    assert.equal(latestVoice.prefs.responseStyle, "conversational");

    // 1. Spoken turn with slow reply: after 900ms, thinking ack plays; when ack finishes before reply arrives, orb returns to "thinking".
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(4);
    assert.equal(latestVoice.state, "thinking");
    await renderWith({ isChatActive: true, assistantMessages: [] });
    // Before 900ms: no ack yet.
    await advanceClock(t, act, 300);
    assert.equal(spokenTexts.length, 0);
    // Past 900ms: first-person thinking ack plays!
    await advanceClock(t, act, 750);
    await flushTicks(4);
    assert.equal(spokenTexts.length, 1);
    assert.equal(latestVoice.state, "speaking");
    assert.equal(latestVoice.caption, spokenTexts[0]);
    assert.equal(activePlaybacks.length, 1);

    // Ack finishes while real reply hasn't arrived yet -> MUST return to "thinking", NOT "listening"!
    await act(async () => { activePlaybacks[0].resolve(); });
    await flushTicks(4);
    assert.equal(latestVoice.state, "thinking", "must return to thinking when ack ends before reply arrives");

    // Real reply arrives and finishes -> speaks real reply, then returns to listening.
    await renderWith({
      isChatActive: false,
      assistantMessages: [{ id: "r1", text: "PR checks are green.", complete: false }],
    });
    await flushTicks(4);
    assert.deepEqual(spokenTexts.slice(1), ["PR checks are green."]);
    await act(async () => { activePlaybacks[activePlaybacks.length - 1].resolve(); });
    await flushTicks(4);
    assert.equal(latestVoice.state, "listening");

    // 2. Real speech arriving BEFORE 900ms cancels the thinking ack cleanly.
    const fetchesBeforeFast = speakFetchCount;
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(4);
    await renderWith({
      isChatActive: false,
      assistantMessages: [
        { id: "r1", text: "PR checks are green.", complete: true },
        { id: "r2", text: "Instant answer.", complete: false },
      ],
    });
    await flushTicks(4);
    await act(async () => { activePlaybacks[activePlaybacks.length - 1].resolve(); });
    await flushTicks(4);
    await advanceClock(t, act, 1000);
    assert.equal(speakFetchCount, fetchesBeforeFast + 1, "fast reply must cancel thinking ack (only real reply fetched)");

    // 3. Best-effort failure: a failed thinking-ack fetch never surfaces error or latches ttsFailedGenRef.
    failNextAck = true;
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(4);
    await renderWith({
      isChatActive: true,
      assistantMessages: [
        { id: "r1", text: "PR checks are green.", complete: true },
        { id: "r2", text: "Instant answer.", complete: true },
      ],
    });
    await advanceClock(t, act, 1050);
    await flushTicks(4);
    assert.equal(latestVoice.error, null, "failed thinking ack must not surface error");
    await renderWith({
      isChatActive: false,
      assistantMessages: [
        { id: "r1", text: "PR checks are green.", complete: true },
        { id: "r2", text: "Instant answer.", complete: true },
        { id: "r3", text: "Real reply still speaks.", complete: false },
      ],
    });
    await flushTicks(4);
    assert.equal(spokenTexts[spokenTexts.length - 1], "Real reply still speaks.");
    await act(async () => { activePlaybacks[activePlaybacks.length - 1].resolve(); });
    await flushTicks(4);

    // 4. Client-side audio cache: cycle remaining phrases (indices 2, 3), then 5th turn reuses cached phrase 0 with ZERO fetch!
    autoFinishPlayback = true;
    for (let turn = 0; turn < 2; turn++) {
      await act(async () => { latestVoice.sendNow(); });
      await flushTicks(3);
      await renderWith({
        isChatActive: true,
        assistantMessages: [
          { id: "r1", text: "PR checks are green.", complete: true },
          { id: "r2", text: "Instant answer.", complete: true },
          { id: "r3", text: "Real reply still speaks.", complete: true },
        ],
      });
      await advanceClock(t, act, 1000);
      await flushTicks(3);
      await act(async () => { latestVoice.bargeIn({ skipStopGeneration: true }); });
      await renderWith({
        isChatActive: false,
        assistantMessages: [
          { id: "r1", text: "PR checks are green.", complete: true },
          { id: "r2", text: "Instant answer.", complete: true },
          { id: "r3", text: "Real reply still speaks.", complete: true },
        ],
      });
    }
    const fetchesBeforeCached = speakFetchCount;
    autoFinishPlayback = false;
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(3);
    await renderWith({
      isChatActive: true,
      assistantMessages: [
        { id: "r1", text: "PR checks are green.", complete: true },
        { id: "r2", text: "Instant answer.", complete: true },
        { id: "r3", text: "Real reply still speaks.", complete: true },
      ],
    });
    await advanceClock(t, act, 1000);
    await flushTicks(3);
    assert.equal(latestVoice.state, "speaking", "cached phrase 0 must play");
    assert.equal(latestVoice.caption, spokenTexts[0]);
    assert.equal(speakFetchCount, fetchesBeforeCached, "cached thinking ack must make ZERO extra /api/voice/speak calls");
    await act(async () => { latestVoice.bargeIn({ skipStopGeneration: true }); });
    await renderWith({
      isChatActive: false,
      assistantMessages: [
        { id: "r1", text: "PR checks are green.", complete: true },
        { id: "r2", text: "Instant answer.", complete: true },
        { id: "r3", text: "Real reply still speaks.", complete: true },
      ],
    });

    // 5. Direct mode skips thinking ack completely.
    await act(async () => { latestVoice.updatePrefs({ responseStyle: "direct" }); });
    const fetchesBeforeDirect = speakFetchCount;
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(3);
    await renderWith({
      isChatActive: true,
      assistantMessages: [
        { id: "r1", text: "PR checks are green.", complete: true },
        { id: "r2", text: "Instant answer.", complete: true },
        { id: "r3", text: "Real reply still speaks.", complete: true },
      ],
    });
    await advanceClock(t, act, 1000);
    assert.equal(latestVoice.state, "thinking");
    assert.equal(speakFetchCount, fetchesBeforeDirect, "direct mode must not trigger thinking ack");
    await act(async () => { latestVoice.bargeIn({ skipStopGeneration: true }); });
    await renderWith({
      isChatActive: false,
      assistantMessages: [
        { id: "r1", text: "PR checks are green.", complete: true },
        { id: "r2", text: "Instant answer.", complete: true },
        { id: "r3", text: "Real reply still speaks.", complete: true },
      ],
    });

    // 6. Unsolicited workspace wakes NEVER trigger thinking ack even in conversational mode.
    await act(async () => { latestVoice.updatePrefs({ responseStyle: "conversational" }); });
    const fetchesBeforeWake = speakFetchCount;
    await renderWith({
      isChatActive: true,
      assistantMessages: [
        { id: "r1", text: "PR checks are green.", complete: true },
        { id: "r2", text: "Instant answer.", complete: true },
        { id: "r3", text: "Real reply still speaks.", complete: true },
      ],
    });
    await advanceClock(t, act, 1000);
    assert.equal(latestVoice.state, "thinking");
    assert.equal(speakFetchCount, fetchesBeforeWake, "unsolicited wakes must never trigger thinking ack");
  } finally {
    autoFinishPlayback = true;
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("UX #3: switching threads pauses voice without stop(), preserves voiceThreadId, ignores other thread, and resumes cleanly on return", async () => {
  win.localStorage.clear();
  autoFinishPlayback = true;
  fakeMicByteValue = 128;
  const spokenTexts: string[] = [];
  globalThis.fetch = makeHarnessFetch({ spokenTexts });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  const renderWith = async (opts: {
    threadId: string;
    enabled?: boolean;
    isChatActive: boolean;
    transcriptReady?: boolean;
    assistantMessages: VoiceAssistantMessage[];
  }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          threadId: opts.threadId,
          enabled: opts.enabled ?? true,
          assistantMessages: opts.assistantMessages,
          transcriptReady: opts.transcriptReady ?? true,
          isChatActive: opts.isChatActive,
          isWorkspaceSession: true,
          onSubmitMessage: async () => {},
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    const threadAMsgs: VoiceAssistantMessage[] = [{ id: "a1", text: "Thread A history.", complete: true }];
    await renderWith({ threadId: "thread-a", isChatActive: false, assistantMessages: threadAMsgs });
    await act(async () => { await latestVoice.start(); });
    assert.equal(latestVoice.active, true);
    assert.equal(latestVoice.voiceThreadId, "thread-a");
    assert.equal(latestVoice.pausedAway, false);
    const recBeforeSwitch = recorderCount - 1;
    assert.equal(recorderStates[recBeforeSwitch], "recording");
    const closesBeforeSwitch = audioCtxCloseCalls;

    // Switch to thread-b (even a read-only/ineligible thread with enabled: false!): voice stays warm & paused, NOT stopped!
    await renderWith({
      threadId: "thread-b",
      enabled: false,
      isChatActive: true,
      assistantMessages: [{ id: "b1", text: "Thread B chatter must never speak.", complete: true }],
    });
    await flushTicks();
    assert.equal(latestVoice.active, true, "switching away must NOT stop voice session");
    assert.equal(latestVoice.voiceThreadId, "thread-a");
    assert.equal(latestVoice.pausedAway, true);
    assert.equal(fakeMicTrack.enabled, false, "mic audio track must pause while away on another chat");
    assert.equal(audioCtxCloseCalls, closesBeforeSwitch, "AudioContext must remain warm while paused away");
    assert.equal(recorderStates[recBeforeSwitch], "inactive", "recorder must pause when switching to another chat");
    assert.deepEqual(spokenTexts, [], "other thread's messages must be ignored");

    // Return to thread-a (hydrating first, then ready) -> resumes listening without re-reading Thread A's history!
    await renderWith({
      threadId: "thread-a",
      enabled: true,
      isChatActive: false,
      transcriptReady: false,
      assistantMessages: [],
    });
    await renderWith({
      threadId: "thread-a",
      enabled: true,
      isChatActive: false,
      transcriptReady: true,
      assistantMessages: threadAMsgs,
    });
    await flushTicks();
    assert.equal(latestVoice.pausedAway, false);
    assert.equal(fakeMicTrack.enabled, true, "mic audio track must re-enable upon returning to pinned thread");
    assert.equal(latestVoice.state, "listening");
    assert.equal(recorderStates[recorderCount - 1], "recording", "recorder must resume on return");
    assert.deepEqual(spokenTexts, [], "returning to pinned thread must NOT re-read history");

    // A fresh wake on thread-a after returning speaks normally!
    await renderWith({
      threadId: "thread-a",
      enabled: true,
      isChatActive: false,
      transcriptReady: true,
      assistantMessages: [...threadAMsgs, { id: "a2", text: "Welcome back to Thread A.", complete: false }],
    });
    await flushTicks();
    assert.deepEqual(spokenTexts, ["Welcome back to Thread A."]);

    // Switching to thread-c and clicking start() cleanly stops thread-a and starts on thread-c!
    await renderWith({ threadId: "thread-c", enabled: true, isChatActive: false, assistantMessages: [] });
    assert.equal(latestVoice.pausedAway, true);
    assert.equal(latestVoice.voiceThreadId, "thread-a");
    await act(async () => { await latestVoice.start(); });
    assert.equal(latestVoice.active, true);
    assert.equal(latestVoice.voiceThreadId, "thread-c");
    assert.equal(latestVoice.pausedAway, false);
    assert.equal(latestVoice.state, "listening");
  } finally {
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

test("UX #4 & PR #538 cleanup: visibilitychange resumes suspended AudioContext, and muted wake clears resume caption", async () => {
  win.localStorage.clear();
  autoFinishPlayback = false;
  activePlaybacks = [];
  fakeMicByteValue = 128;
  const spokenTexts: string[] = [];
  globalThis.fetch = makeHarnessFetch({ spokenTexts });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  const renderWith = async (opts: { isChatActive: boolean; assistantMessages: VoiceAssistantMessage[] }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: opts.assistantMessages,
          isChatActive: opts.isChatActive,
          isWorkspaceSession: true,
          onSubmitMessage: async () => {},
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    await renderWith({ isChatActive: false, assistantMessages: [] });
    await act(async () => { await latestVoice.start(); });

    // 1. Browser tab returns to visible while AudioContext is suspended -> automatically resumes.
    fakeAudioCtxState = "suspended";
    const resumesBefore = audioCtxResumeCalls;
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    await act(async () => {
      document.dispatchEvent(new win.Event("visibilitychange"));
    });
    assert.equal(audioCtxResumeCalls, resumesBefore + 1, "visibilitychange visible must call audioCtx.resume()");
    assert.equal(fakeAudioCtxState, "running");

    // 2. Muted wake clears "Tap the mic button to resume" caption immediately upon entering thinking.
    await act(async () => { latestVoice.toggleMute(); });
    assert.equal(latestVoice.muted, true);
    assert.equal(latestVoice.caption, "Tap the mic button to resume");
    await renderWith({ isChatActive: true, assistantMessages: [] });
    assert.equal(latestVoice.state, "thinking");
    assert.equal(latestVoice.caption, "", "muted unsolicited wake must clear the muted resume caption");

    // 3. Folded [Unfiled ask] dismissal stays folded for voice ({ finished: true }) even during idle->working wake edge.
    const wakeEdgeItems = [
      { id: "u1", role: "user", text: "Check status" },
      { id: "a1", role: "assistant", text: "All green — want me to deploy?" },
      { id: "r1", role: "user", text: `${NUDGE_LEAD}: Your reply asks the user a question. File a card or clarify.` },
      { id: "a2", role: "assistant", text: "Rhetorical: no card needed." },
    ];
    const visualFolded = foldedReminderReplies(wakeEdgeItems, { finished: false });
    const voiceFolded = foldedReminderReplies(wakeEdgeItems, { finished: true });
    assert.equal(visualFolded.size, 0, "visual fold waits until idle");
    assert.equal(voiceFolded.size, 1, "voice fold keeps trailing dismissal folded across idle->working wake edge");
    const excluded = new Set([...voiceFolded.values()].map((idx) => wakeEdgeItems[idx].id));
    const voiceBubbles = extractSessionAssistantMessages(wakeEdgeItems, { excludeIds: excluded }) as VoiceAssistantMessage[];
    assert.deepEqual(voiceBubbles.map((b: VoiceAssistantMessage) => b.id), ["a1"]);
  } finally {
    autoFinishPlayback = true;
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

test("PR #540 Advisor M2: partial reply tokens at 600ms cancel pending 900ms thinking ack before first sentence finishes", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  autoFinishPlayback = true;
  activePlaybacks = [];
  fakeMicByteValue = 128;
  const spokenTexts: string[] = [];
  let speakFetches = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      return new Response(JSON.stringify({ text: "Summarize the diff" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.endsWith("/api/voice/speak")) {
      speakFetches += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
      if (body.text) spokenTexts.push(body.text);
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
  const renderWith = async (opts: { isChatActive: boolean; assistantMessages: VoiceAssistantMessage[] }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: opts.assistantMessages,
          isChatActive: opts.isChatActive,
          isWorkspaceSession: false,
          onSubmitMessage: async () => {},
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    await renderWith({ isChatActive: false, assistantMessages: [] });
    await act(async () => { await latestVoice.start(); });

    // Submit spoken turn in conversational mode.
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(4);
    assert.equal(latestVoice.state, "thinking");

    // Partial tokens stream at ~600ms with NO sentence boundary yet (no TTS chunk emitted yet).
    await advanceClock(t, act, 600);
    await renderWith({
      isChatActive: true,
      assistantMessages: [{ id: "p1", text: "Looking at the diff right now", complete: false }],
    });

    // Wait past the 900ms thinking-ack mark: ack MUST NOT fire because real output has started streaming!
    await advanceClock(t, act, 500);
    await flushTicks(4);
    assert.equal(speakFetches, 0, "thinking ack must be cancelled once partial reply tokens start streaming");
    assert.equal(latestVoice.state, "thinking");

    // Real sentence completes -> only the real reply is spoken.
    await renderWith({
      isChatActive: false,
      assistantMessages: [{ id: "p1", text: "Looking at the diff right now, everything is clean.", complete: false }],
    });
    await flushTicks(4);
    assert.deepEqual(spokenTexts, ["Looking at the diff right now, everything is clean."]);
    assert.equal(latestVoice.state, "listening");
  } finally {
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("PR #540 Advisor Minor #1: voice barge-in skips thinking ack, and clicking Stop during ack returns to thinking without aborting generation", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  autoFinishPlayback = false;
  activePlaybacks = [];
  fakeMicByteValue = 128;
  const spokenTexts: string[] = [];
  globalThis.fetch = makeHarnessFetch({ transcribeText: "Check prod health", spokenTexts });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  let stopCalls = 0;
  const renderWith = async (opts: { isChatActive: boolean; assistantMessages: VoiceAssistantMessage[] }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: opts.assistantMessages,
          isChatActive: opts.isChatActive,
          isWorkspaceSession: false,
          onSubmitMessage: async () => {},
          onStopGeneration: () => { stopCalls += 1; },
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    await renderWith({ isChatActive: false, assistantMessages: [] });
    await act(async () => { await latestVoice.start(); });

    // Submit spoken turn and wait past 900ms for thinking ack to begin speaking.
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(4);
    await renderWith({ isChatActive: true, assistantMessages: [] });
    await advanceClock(t, act, 1020);
    await flushTicks(4);
    assert.equal(latestVoice.state, "speaking");
    assert.equal(activePlaybacks.length, 1);

    // 1. Automatic voice barge-in RMS detector must skip while only the thinking ack is playing.
    fakeMicByteValue = 220;
    await advanceClock(t, act, 760);
    await flushTicks();
    assert.equal(activePlaybacks[0].stopped, false, "auto voice barge-in must not trigger on thinking ack");
    assert.equal(stopCalls, 0);
    assert.equal(latestVoice.state, "speaking");
    fakeMicByteValue = 128;

    // 2. Clicking Stop while ONLY the thinking ack is playing cancels just the ack and returns to "thinking" without aborting LLM generation.
    await act(async () => { latestVoice.bargeIn(); });
    await flushTicks(4);
    assert.equal(activePlaybacks[0].stopped, true, "manual Stop must silence the thinking ack");
    assert.equal(stopCalls, 0, "manual Stop during thinking ack must NOT abort real LLM generation");
    assert.equal(latestVoice.state, "thinking", "must return to thinking so the real reply still speaks");

    // 3. Real reply arrives afterward and speaks normally without being suppressed!
    await renderWith({
      isChatActive: false,
      assistantMessages: [{ id: "h1", text: "Production looks healthy.", complete: false }],
    });
    await flushTicks(4);
    assert.equal(spokenTexts[spokenTexts.length - 1], "Production looks healthy.");
    assert.equal(latestVoice.state, "speaking");
    await act(async () => { activePlaybacks[activePlaybacks.length - 1].resolve(); });
    await flushTicks(4);
    assert.equal(latestVoice.state, "listening");
  } finally {
    fakeMicByteValue = 128;
    autoFinishPlayback = true;
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

// ─── Voice Milestone 1 (Mode A Foundation): AudioWorklet 1.5s pre-roll, chunked-on-pause ramble, Pause/Resume/Cancel, wake & blocked preservation ───

function installMockAudioWorklet() {
  const prevWorkletNode = (globalThis as Record<string, unknown>).AudioWorkletNode;
  const prevAddModule = (FakeAudioContext.prototype as unknown as Record<string, unknown>).audioWorklet;
  const prevSampleRate = Object.getOwnPropertyDescriptor(FakeAudioContext.prototype, "sampleRate");
  const prevCreateGain = (FakeAudioContext.prototype as unknown as Record<string, unknown>).createGain;
  const prevCreateMediaStreamSource = FakeAudioContext.prototype.createMediaStreamSource;

  let activePort: { onmessage: ((e: MessageEvent) => void) | null } | null = null;
  const loadedModules: string[] = [];

  class MockAudioWorkletNode {
    port = { onmessage: null as ((e: MessageEvent) => void) | null };
    connect() {}
    disconnect() {}
    constructor() {
      activePort = this.port;
    }
  }

  Object.defineProperty(FakeAudioContext.prototype, "sampleRate", {
    value: 16_000,
    configurable: true,
  });
  (FakeAudioContext.prototype as unknown as Record<string, unknown>).audioWorklet = {
    addModule: async (url: string) => {
      loadedModules.push(url);
    },
  };
  (FakeAudioContext.prototype as unknown as Record<string, unknown>).createGain = () => ({
    gain: { value: 1 },
    connect() {},
    disconnect() {},
  });
  FakeAudioContext.prototype.createMediaStreamSource = () => ({
    connect() {},
    disconnect() {},
  });
  (globalThis as Record<string, unknown>).AudioWorkletNode = MockAudioWorkletNode;

  const pushPcm = (samples: Float32Array) => {
    activePort?.onmessage?.({ data: samples } as MessageEvent);
  };

  const restore = () => {
    if (prevWorkletNode === undefined) {
      delete (globalThis as Record<string, unknown>).AudioWorkletNode;
    } else {
      (globalThis as Record<string, unknown>).AudioWorkletNode = prevWorkletNode;
    }
    if (prevAddModule === undefined) {
      delete (FakeAudioContext.prototype as unknown as Record<string, unknown>).audioWorklet;
    } else {
      (FakeAudioContext.prototype as unknown as Record<string, unknown>).audioWorklet = prevAddModule;
    }
    if (prevSampleRate) {
      Object.defineProperty(FakeAudioContext.prototype, "sampleRate", prevSampleRate);
    } else {
      delete (FakeAudioContext.prototype as unknown as Record<string, unknown>).sampleRate;
    }
    if (prevCreateGain === undefined) {
      delete (FakeAudioContext.prototype as unknown as Record<string, unknown>).createGain;
    } else {
      (FakeAudioContext.prototype as unknown as Record<string, unknown>).createGain = prevCreateGain;
    }
    FakeAudioContext.prototype.createMediaStreamSource = prevCreateMediaStreamSource;
  };

  return { pushPcm, loadedModules, restore };
}

function makeSineChunk(sampleCount: number, amplitude: number, freqHz = 440): Float32Array {
  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    out[i] = amplitude * Math.sin((2 * Math.PI * freqHz * i) / 16_000);
  }
  return out;
}

test("M1 Hook #1: voice barge-in preserves pre-roll speech recorded during the 350ms confirmation window in uploaded WAV", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  autoFinishPlayback = false;
  activePlaybacks = [];
  fakeMicByteValue = 128;

  const mockWorklet = installMockAudioWorklet();
  const uploadedClips: Blob[] = [];
  const submitted: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      const form = init?.body as FormData;
      const file = form.get("file") as Blob;
      uploadedClips.push(file);
      return new Response(JSON.stringify({ text: "Wait check the staging logs instead" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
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
  const renderWith = async (opts: { isChatActive: boolean; assistantMessages: VoiceAssistantMessage[] }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: opts.assistantMessages,
          isChatActive: opts.isChatActive,
          isWorkspaceSession: true,
          onSubmitMessage: async (text) => { submitted.push(text); },
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    await renderWith({ isChatActive: false, assistantMessages: [] });
    await act(async () => { await latestVoice.start(); });
    assert.deepEqual(mockWorklet.loadedModules, ["/audio/voice-ring-worklet.js"]);

    // Enter speaking state (assistant reading reply).
    await act(async () => { latestVoice.armForReply({ deferGuard: true }); });
    await renderWith({
      isChatActive: true,
      assistantMessages: [{ id: "a1", text: "Reading a long assistant update right now.", complete: true }],
    });
    await flushTicks();
    assert.equal(latestVoice.state, "speaking");

    // Feed 750ms of user speech PCM into the continuous AudioWorklet ring buffer while speaking
    // (simulating the opening words spoken during the 250ms grace + 350ms barge-in confirmation window).
    mockWorklet.pushPcm(makeSineChunk(12_000, 0.35, 350)); // 750ms @ 16 kHz
    fakeMicByteValue = 220;
    await advanceClock(t, act, 760);
    await flushTicks();

    assert.equal(latestVoice.state, "listening", "barge-in must transition immediately to listening");
    assert.equal(latestVoice.heardSpeech, true, "barge-in must mark speech already active");

    // Feed only 250ms of trailing words AFTER barge-in fired, then commit.
    mockWorklet.pushPcm(makeSineChunk(4_000, 0.35, 500)); // 250ms @ 16 kHz
    fakeMicByteValue = 128;
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);

    assert.equal(uploadedClips.length, 1);
    const wav = uploadedClips[0];
    assert.equal(wav.type, "audio/wav");
    const wavBytes = new Uint8Array(await wav.arrayBuffer());
    assert.equal(String.fromCharCode(...wavBytes.slice(0, 4)), "RIFF");
    // ~500-560ms barge-in pre-roll (elapsed + 150ms, without excess 750ms echo floor) + 250ms post = ~750-810ms (~24-26 KB PCM).
    assert.ok(wavBytes.byteLength >= 44 + 18_000, `expected pre-roll + post WAV >= 18KB PCM, got ${wavBytes.byteLength} bytes`);
    assert.ok(wavBytes.byteLength <= 44 + 30_000, `expected bounded barge-in pre-roll without excess echo, got ${wavBytes.byteLength} bytes`);
    assert.deepEqual(submitted, ["Wait check the staging logs instead"]);
  } finally {
    fakeMicByteValue = 128;
    autoFinishPlayback = true;
    mockWorklet.restore();
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("M1 Hook #2 & #3: Pause/Resume appends to one verbatim draft before Send, and Cancel discards cleanly without submitting", async () => {
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  autoFinishPlayback = true;
  fakeMicByteValue = 128;

  const mockWorklet = installMockAudioWorklet();
  const responses = [
    "First part of my ramble about voice mode.",
    "Second part after pausing to think.",
    "Draft to be cancelled.",
  ];
  let respIdx = 0;
  const submitted: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      const text = responses[respIdx++] ?? "";
      return new Response(JSON.stringify({ text }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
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
  try {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: [],
          isChatActive: false,
          isWorkspaceSession: true,
          onSubmitMessage: async (text) => { submitted.push(text); },
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });

    await act(async () => { await latestVoice.start(); });
    await act(async () => { latestVoice.updatePrefs({ cadence: "manual" }); });

    // Speak part 1, then tap Pause -> transcribes into verbatim draft WITHOUT submitting!
    mockWorklet.pushPcm(makeSineChunk(8_000, 0.3));
    await act(async () => { latestVoice.pauseRamble(); });
    await flushTicks(6);

    assert.equal(latestVoice.draftPaused, true);
    assert.equal(latestVoice.state, "listening");
    assert.equal(latestVoice.draftText, "First part of my ramble about voice mode.");
    assert.deepEqual(submitted, [], "Pause must NOT submit the draft");

    // Tap Resume -> keeps draft intact and listens for part 2.
    await act(async () => { latestVoice.resumeRamble(); });
    assert.equal(latestVoice.draftPaused, false);
    assert.equal(latestVoice.draftText, "First part of my ramble about voice mode.");

    // Speak part 2 and tap Send -> joins both segments verbatim into ONE single message!
    mockWorklet.pushPcm(makeSineChunk(8_000, 0.3));
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);

    assert.deepEqual(submitted, [
      "First part of my ramble about voice mode. Second part after pausing to think.",
    ]);
    assert.equal(latestVoice.draftText, "");

    // Return to listening and test Cancel discarding a draft cleanly.
    await act(async () => { latestVoice.bargeIn({ skipStopGeneration: true }); });
    mockWorklet.pushPcm(makeSineChunk(8_000, 0.3));
    await act(async () => { latestVoice.pauseRamble(); });
    await flushTicks(6);
    assert.equal(latestVoice.draftText, "Draft to be cancelled.");

    await act(async () => { latestVoice.cancelDraft(); });
    assert.equal(latestVoice.draftText, "");
    assert.equal(latestVoice.draftPaused, false);
    assert.equal(latestVoice.state, "listening");
    assert.equal(submitted.length, 1, "Cancel must NOT submit the discarded draft");
  } finally {
    mockWorklet.restore();
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

test("M1 Hook #4: zero discard on unsolicited wake during first 260ms speech onset AND while draft is paused", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  autoFinishPlayback = true;
  fakeMicByteValue = 128;

  const spokenTexts: string[] = [];
  const submitted: string[] = [];
  globalThis.fetch = makeHarnessFetch({ transcribeText: "Opening words kept intact", spokenTexts });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  const renderWith = async (opts: { isChatActive: boolean; assistantMessages: VoiceAssistantMessage[] }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: opts.assistantMessages,
          isChatActive: opts.isChatActive,
          isWorkspaceSession: true,
          onSubmitMessage: async (text) => { submitted.push(text); },
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    const baseMsgs: VoiceAssistantMessage[] = [{ id: "a0", text: "Ready.", complete: true }];
    await renderWith({ isChatActive: false, assistantMessages: baseMsgs });
    await act(async () => { await latestVoice.start(); });
    const recIdx = recorderCount - 1;
    assert.equal(recorderStates[recIdx], "recording");

    // Feed loud mic input for ~100ms (< 260ms minSpeechMs): heardSpeech is STILL false, speechCandidate is true!
    fakeMicByteValue = 220;
    await advanceClock(t, act, 100);
    assert.equal(latestVoice.heardSpeech, false, "must still be inside the first 260ms onset window");

    // Unsolicited workspace wake arrives during that first 260ms window -> MUST NOT discard recording or wake!
    await renderWith({
      isChatActive: true,
      assistantMessages: [...baseMsgs, { id: "a1", text: "Background ping.", complete: true }],
    });
    await flushTicks();
    assert.equal(latestVoice.state, "listening", "first-260ms speechCandidate must block unsolicited wake");
    assert.equal(recorderStates[recIdx], "recording", "recorder must NOT be discarded during first 260ms onset");
    assert.deepEqual(spokenTexts, []);

    // Pause ramble into draft -> another unsolicited wake arrives while paused -> MUST NOT hijack!
    await act(async () => { latestVoice.pauseRamble(); });
    await flushTicks(6);
    fakeMicByteValue = 128;
    assert.equal(latestVoice.draftPaused, true);
    assert.equal(latestVoice.draftText, "Opening words kept intact");

    await renderWith({
      isChatActive: false,
      assistantMessages: [...baseMsgs, { id: "a1", text: "Background ping.", complete: true }],
    });
    await renderWith({
      isChatActive: true,
      assistantMessages: [
        ...baseMsgs,
        { id: "a1", text: "Background ping.", complete: true },
        { id: "a2", text: "Another update.", complete: true },
      ],
    });
    await flushTicks();
    assert.equal(latestVoice.state, "listening", "paused draft must block unsolicited wake");
    assert.equal(latestVoice.draftText, "Opening words kept intact");
    assert.deepEqual(spokenTexts, []);
  } finally {
    fakeMicByteValue = 128;
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("M1 Hook #5: chunked-on-pause background transcription accumulates verbatim segments while AudioWorklet stays hot", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  autoFinishPlayback = true;
  fakeMicByteValue = 128;

  const mockWorklet = installMockAudioWorklet();
  const transcribeReplies = [
    "So here is the first half of my ramble.",
    "What are other people doing?",
  ];
  let idx = 0;
  const submitted: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      const text = transcribeReplies[idx++] ?? "";
      return new Response(JSON.stringify({ text }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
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
  try {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: [],
          isChatActive: false,
          isWorkspaceSession: false,
          onSubmitMessage: async (text) => { submitted.push(text); },
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });

    await act(async () => { await latestVoice.start(); });
    await act(async () => { latestVoice.updatePrefs({ cadence: "manual" }); });

    // Speak clause 1 (>= 260ms loud across 60ms VAD ticks), then pause >1200ms (chunkPauseMs) -> background chunk transcribes automatically!
    mockWorklet.pushPcm(makeSineChunk(8_000, 0.35));
    fakeMicByteValue = 220;
    await advanceClock(t, act, 420);
    assert.equal(latestVoice.heardSpeech, true);

    // Go silent past 1200ms chunkPauseMs
    mockWorklet.pushPcm(new Float32Array(1_600));
    fakeMicByteValue = 128;
    await advanceClock(t, act, 1_350);
    await flushTicks(6);

    assert.equal(latestVoice.state, "listening", "chunked-on-pause must stay listening in manual mode");
    assert.equal(latestVoice.draftText, "So here is the first half of my ramble.");
    assert.deepEqual(submitted, [], "manual mode must NOT submit on pause");

    // Resume speaking clause 2 immediately (zero blackout), then tap Send -> submits full verbatim ramble!
    mockWorklet.pushPcm(makeSineChunk(8_000, 0.35));
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);

    assert.deepEqual(submitted, [
      "So here is the first half of my ramble. What are other people doing?",
    ]);
  } finally {
    fakeMicByteValue = 128;
    mockWorklet.restore();
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("M1 Hook #6: blocked dialog preserves active speech into paused draft instead of discarding it", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  autoFinishPlayback = true;
  fakeMicByteValue = 128;

  const mockWorklet = installMockAudioWorklet();
  const submitted: string[] = [];
  globalThis.fetch = makeHarnessFetch({ transcribeText: "Please deploy after checking staging", spokenTexts: [] });

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  const renderWith = async (opts: { blocked: VoiceBlockedState | null }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: [],
          isChatActive: false,
          isWorkspaceSession: true,
          blocked: opts.blocked,
          onSubmitMessage: async (text) => { submitted.push(text); },
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    await renderWith({ blocked: null });
    await act(async () => { await latestVoice.start(); });

    // User starts speaking mid-sentence (>= 260ms loud across 60ms VAD ticks)
    mockWorklet.pushPcm(makeSineChunk(8_000, 0.35));
    fakeMicByteValue = 220;
    await advanceClock(t, act, 420);
    assert.equal(latestVoice.heardSpeech, true);
    fakeMicByteValue = 128;

    // Permission dialog pops up mid-sentence -> voice enters blocked AND preserves speech into draft!
    await renderWith({ blocked: { dialogUp: true, route: "refuse", question: "Allow Bash?" } });
    await flushTicks(6);
    assert.equal(latestVoice.state, "blocked");
    assert.equal(latestVoice.draftPaused, true);
    assert.equal(latestVoice.draftText, "Please deploy after checking staging");

    // Dialog clears -> returns to listening with paused draft intact so user can Send without re-speaking!
    await renderWith({ blocked: null });
    await flushTicks(4);
    assert.equal(latestVoice.state, "listening");
    assert.equal(latestVoice.draftPaused, true);
    assert.equal(latestVoice.draftText, "Please deploy after checking staging");

    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.deepEqual(submitted, ["Please deploy after checking staging"]);
  } finally {
    fakeMicByteValue = 128;
    mockWorklet.restore();
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("Advisor R1 M1: single-segment transcription failure (HTTP 413) surfaces error and returns to listening without hanging", async () => {
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  autoFinishPlayback = true;
  fakeMicByteValue = 128;

  const mockWorklet = installMockAudioWorklet();
  const submitted: string[] = [];
  let transcribeCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      transcribeCalls += 1;
      return new Response(JSON.stringify({ error: "That recording is too long to transcribe." }), {
        status: 413,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  try {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: [],
          isChatActive: false,
          isWorkspaceSession: false,
          onSubmitMessage: async (text) => { submitted.push(text); },
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });

    await act(async () => { await latestVoice.start(); });
    mockWorklet.pushPcm(makeSineChunk(8_000, 0.35));
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(8);

    assert.equal(transcribeCalls, 1, "413 is non-retryable and should not be retried");
    assert.equal(submitted.length, 0);
    assert.equal(latestVoice.state, "listening", "must return cleanly to listening and never hang on thinking");
    assert.equal(latestVoice.error, "That recording is too long to transcribe.");
    assert.equal(latestVoice.caption, "Couldn't transcribe — listening…");
  } finally {
    mockWorklet.restore();
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

test("Advisor R1 M4: failed final segment retries once, pauses with preserved draft instead of submitting truncated text, then allows explicit Send", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  autoFinishPlayback = true;
  fakeMicByteValue = 128;

  const mockWorklet = installMockAudioWorklet();
  const submitted: string[] = [];
  let transcribeCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      transcribeCalls += 1;
      if (transcribeCalls === 1) {
        return new Response(JSON.stringify({ text: "First segment succeeded." }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      // Segment 2 fails both initial attempt and bounded retry with HTTP 502.
      return new Response(JSON.stringify({ error: "Upstream transcription unavailable." }), {
        status: 502,
        headers: { "Content-Type": "application/json" },
      });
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
  try {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: [],
          isChatActive: false,
          isWorkspaceSession: false,
          onSubmitMessage: async (text) => { submitted.push(text); },
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });

    await act(async () => { await latestVoice.start(); });
    await act(async () => { latestVoice.updatePrefs({ cadence: "manual" }); });

    // Segment 1 succeeds via Pause into draft.
    mockWorklet.pushPcm(makeSineChunk(8_000, 0.35));
    await act(async () => { latestVoice.pauseRamble(); });
    await flushTicks(6);
    assert.equal(latestVoice.draftText, "First segment succeeded.");
    assert.equal(transcribeCalls, 1);

    // Resume, speak segment 2, then Send -> segment 2 returns 502 twice (initial + 1 retry).
    await act(async () => { latestVoice.resumeRamble(); });
    mockWorklet.pushPcm(makeSineChunk(8_000, 0.35));
    await act(async () => { latestVoice.sendNow(); });
    await advanceClock(t, act, 320);
    await flushTicks(8);

    assert.equal(transcribeCalls, 3, "segment 2 must make 1 initial attempt + 1 bounded retry");
    assert.deepEqual(submitted, [], "must NOT silently submit truncated partial text");
    assert.equal(latestVoice.state, "listening");
    assert.equal(latestVoice.draftPaused, true, "draft must pause so user can inspect captured text");
    assert.equal(latestVoice.draftText, "First segment succeeded.");
    assert.ok(latestVoice.error && /couldn't be transcribed/i.test(latestVoice.error), `expected partial-failure warning, got: ${latestVoice.error}`);

    // Explicit follow-up Send submits the preserved captured draft cleanly!
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.deepEqual(submitted, ["First segment succeeded."]);
    assert.equal(latestVoice.draftText, "");
  } finally {
    mockWorklet.restore();
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("Advisor R1 Minors #2 & #7: cancelDraft aborts in-flight commit without hanging, and sendNow on silence skips upload", async () => {
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  autoFinishPlayback = true;
  fakeMicByteValue = 128;

  const mockWorklet = installMockAudioWorklet();
  const submitted: string[] = [];
  let transcribeCalls = 0;
  let abortedInFlight = false;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      transcribeCalls += 1;
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          abortedInFlight = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  try {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: [],
          isChatActive: false,
          isWorkspaceSession: false,
          onSubmitMessage: async (text) => { submitted.push(text); },
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });

    await act(async () => { await latestVoice.start(); });

    // Minor #7: sendNow with only dead air in ring buffer and no draft must NOT upload silence!
    mockWorklet.pushPcm(new Float32Array(24_000)); // 1.5s silence
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(4);
    assert.equal(transcribeCalls, 0, "sendNow on pure silence must not upload to /api/transcribe");
    assert.equal(latestVoice.state, "listening");

    // Minor #2: cancelDraft while a commit transcription is in flight aborts and returns cleanly to listening!
    mockWorklet.pushPcm(makeSineChunk(8_000, 0.35));
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(2);
    assert.equal(latestVoice.state, "thinking");
    assert.equal(transcribeCalls, 1);

    await act(async () => { latestVoice.cancelDraft(); });
    await flushTicks(4);
    assert.equal(abortedInFlight, true, "cancelDraft must abort in-flight transcribe request");
    assert.equal(latestVoice.state, "listening", "cancelDraft during commit must return to listening, never hang on thinking");
    assert.equal(latestVoice.draftText, "");
    assert.deepEqual(submitted, []);
  } finally {
    mockWorklet.restore();
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

test("Reopen race: a superseded start still awaiting the mic releases its stream and never tears down the newer session", async () => {
  autoFinishPlayback = true;
  globalThis.fetch = makeHarnessFetch({ spokenTexts: [] });
  const prevMediaDevices = Object.getOwnPropertyDescriptor(win.navigator, "mediaDevices");

  type Pending = { resolve: (s: unknown) => void; reject: (e: unknown) => void };
  const pending: Pending[] = [];
  Object.defineProperty(win.navigator, "mediaDevices", {
    value: { getUserMedia: () => new Promise((resolve, reject) => { pending.push({ resolve, reject }); }) },
    configurable: true,
  });
  const makeStream = () => {
    const track = { readyState: "live", enabled: true, stopped: 0, stop() { this.stopped += 1; } };
    return { track, stream: { getAudioTracks: () => [track], getTracks: () => [track] } };
  };

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  try {
    await act(async () => {
      root.render(React.createElement(VoiceHarness, {
        assistantMessages: [],
        isChatActive: false,
        onSubmitMessage: async () => {},
        onVoice: (v) => { latestVoice = v; },
      }));
    });

    // Open, close, reopen while the first open is still waiting on the mic.
    await act(async () => { void latestVoice.start(); });
    await act(async () => { latestVoice.stop(); });
    await act(async () => { void latestVoice.start(); });
    assert.equal(pending.length, 2);

    const second = makeStream();
    await act(async () => { pending[1].resolve(second.stream); });
    await flushTicks(4);
    assert.equal(latestVoice.state, "listening");

    // The stale first open resolving late must stop its own track and leave the live session alone.
    const first = makeStream();
    await act(async () => { pending[0].resolve(first.stream); });
    await flushTicks(4);
    assert.equal(first.track.stopped, 1, "superseded stream is released");
    assert.equal(second.track.stopped, 0, "live stream untouched");
    assert.equal(latestVoice.state, "listening");
    assert.equal(latestVoice.active, true);

    // Same race where the stale open fails instead: the newer session must survive.
    await act(async () => { latestVoice.stop(); });
    await act(async () => { void latestVoice.start(); });
    await act(async () => { latestVoice.stop(); });
    await act(async () => { void latestVoice.start(); });
    assert.equal(pending.length, 4);
    await act(async () => { pending[2].reject(new DOMException("busy", "NotReadableError")); });
    await flushTicks(2);
    assert.equal(latestVoice.active, true, "stale failure does not end the newer session");
    assert.equal(latestVoice.error, null);
    await act(async () => { pending[3].resolve(makeStream().stream); });
    await flushTicks(4);
    assert.equal(latestVoice.state, "listening");
  } finally {
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    if (prevMediaDevices) Object.defineProperty(win.navigator, "mediaDevices", prevMediaDevices);
  }
});

// ─── Voice Milestone 2 (Mode A Live Streaming Transcription + Silent Fallback) ───

function installStreamingWorkletAndWebRtc() {
  const prevWorkletNode = (globalThis as Record<string, unknown>).AudioWorkletNode;
  const prevAddModule = (FakeAudioContext.prototype as unknown as Record<string, unknown>).audioWorklet;
  const prevSampleRate = Object.getOwnPropertyDescriptor(FakeAudioContext.prototype, "sampleRate");
  const prevCreateGain = (FakeAudioContext.prototype as unknown as Record<string, unknown>).createGain;
  const prevCreateStreamDest = (FakeAudioContext.prototype as unknown as Record<string, unknown>).createMediaStreamDestination;
  const prevCreateMediaStreamSource = FakeAudioContext.prototype.createMediaStreamSource;
  const prevRtc = (globalThis as Record<string, unknown>).RTCPeerConnection;

  let workletPortOnMsg: ((e: MessageEvent) => void) | null = null;
  const workletCommands: Array<Record<string, unknown>> = [];
  const fakeDelayTrack = { id: "delay-track-live", kind: "audio", stop() {} } as unknown as MediaStreamTrack;
  const replacedTracks: Array<MediaStreamTrack | null> = [];
  const callOrder: string[] = [];
  const sentDcEvents: Array<Record<string, unknown>> = [];
  let activeDc: {
    readyState: string;
    onopen: (() => void) | null;
    onmessage: ((e: MessageEvent) => void) | null;
    onerror: ((e: Event) => void) | null;
    onclose: (() => void) | null;
    send: (d: string) => void;
    close: () => void;
  } | null = null;
  let drainSamplesToEmit = 8_000;
  let drainDelayMs = 0;
  let drainCancelled = false;

  class MockStreamingWorkletNode {
    port = {
      get onmessage() { return workletPortOnMsg; },
      set onmessage(fn: ((e: MessageEvent) => void) | null) { workletPortOnMsg = fn; },
      postMessage: (msg: Record<string, unknown>) => {
        workletCommands.push(msg);
        if (typeof msg.type === "string") callOrder.push(`worklet:${msg.type}`);
        if (msg.type === "gate-drain") {
          const emit = () => {
            workletPortOnMsg?.({
              data: {
                type: "gate-drained",
                drainId: msg.drainId,
                samplesEmitted: drainSamplesToEmit,
                durationMs: (drainSamplesToEmit / 16_000) * 1000,
                ...(drainCancelled ? { cancelled: true } : {}),
              },
            } as MessageEvent);
          };
          if (drainDelayMs > 0) setTimeout(emit, drainDelayMs);
          else queueMicrotask(emit);
        }
      },
    };
    connect() {}
    disconnect() {}
  }

  class MockRtcPeerConnection {
    iceGatheringState = "complete";
    connectionState = "new";
    iceConnectionState = "new";
    localDescription: RTCSessionDescriptionInit | null = null;
    remoteDescription: RTCSessionDescriptionInit | null = null;
    onconnectionstatechange: (() => void) | null = null;
    oniceconnectionstatechange: (() => void) | null = null;
    addEventListener() {}
    removeEventListener() {}
    addTransceiver() {
      return {
        sender: {
          replaceTrack: async (t: MediaStreamTrack | null) => {
            callOrder.push(t ? "rtc:replaceTrack(track)" : "rtc:replaceTrack(null)");
            replacedTracks.push(t);
          },
        },
      };
    }
    createDataChannel() {
      activeDc = {
        readyState: "connecting",
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: (d: string) => {
          sentDcEvents.push(JSON.parse(d) as Record<string, unknown>);
        },
        close: () => {
          if (activeDc) activeDc.readyState = "closed";
        },
      };
      return activeDc;
    }
    async createOffer() {
      return { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n" };
    }
    async setLocalDescription(desc: RTCSessionDescriptionInit) {
      this.localDescription = desc;
    }
    async setRemoteDescription(desc: RTCSessionDescriptionInit) {
      this.remoteDescription = desc;
      queueMicrotask(() => {
        this.connectionState = "connected";
        this.iceConnectionState = "connected";
        if (activeDc) {
          activeDc.readyState = "open";
          activeDc.onopen?.();
        }
        this.onconnectionstatechange?.();
      });
    }
    close() {
      this.connectionState = "closed";
    }
  }

  Object.defineProperty(FakeAudioContext.prototype, "sampleRate", { value: 16_000, configurable: true });
  (FakeAudioContext.prototype as unknown as Record<string, unknown>).audioWorklet = {
    addModule: async () => {},
  };
  (FakeAudioContext.prototype as unknown as Record<string, unknown>).createGain = () => ({
    gain: { value: 1 },
    connect() {},
    disconnect() {},
  });
  (FakeAudioContext.prototype as unknown as Record<string, unknown>).createMediaStreamDestination = () => ({
    stream: { getAudioTracks: () => [fakeDelayTrack] },
  });
  FakeAudioContext.prototype.createMediaStreamSource = () => ({
    connect() {},
    disconnect() {},
  });
  (globalThis as Record<string, unknown>).AudioWorkletNode = MockStreamingWorkletNode;
  (globalThis as Record<string, unknown>).RTCPeerConnection = MockRtcPeerConnection;

  const pushPcm = (samples: Float32Array) => {
    workletPortOnMsg?.({ data: samples } as MessageEvent);
  };
  const emitRealtimeEvent = (ev: Record<string, unknown>) => {
    activeDc?.onmessage?.({ data: JSON.stringify(ev) } as MessageEvent);
  };
  const setDrainSamples = (n: number) => {
    drainSamplesToEmit = n;
  };
  const setDrainBehavior = (opts: { samples?: number; delayMs?: number; cancelled?: boolean }) => {
    if (opts.samples !== undefined) drainSamplesToEmit = opts.samples;
    if (opts.delayMs !== undefined) drainDelayMs = opts.delayMs;
    if (opts.cancelled !== undefined) drainCancelled = opts.cancelled;
  };

  const restore = () => {
    if (prevWorkletNode === undefined) delete (globalThis as Record<string, unknown>).AudioWorkletNode;
    else (globalThis as Record<string, unknown>).AudioWorkletNode = prevWorkletNode;
    if (prevAddModule === undefined) delete (FakeAudioContext.prototype as unknown as Record<string, unknown>).audioWorklet;
    else (FakeAudioContext.prototype as unknown as Record<string, unknown>).audioWorklet = prevAddModule;
    if (prevSampleRate) Object.defineProperty(FakeAudioContext.prototype, "sampleRate", prevSampleRate);
    else delete (FakeAudioContext.prototype as unknown as Record<string, unknown>).sampleRate;
    if (prevCreateGain === undefined) delete (FakeAudioContext.prototype as unknown as Record<string, unknown>).createGain;
    else (FakeAudioContext.prototype as unknown as Record<string, unknown>).createGain = prevCreateGain;
    if (prevCreateStreamDest === undefined) delete (FakeAudioContext.prototype as unknown as Record<string, unknown>).createMediaStreamDestination;
    else (FakeAudioContext.prototype as unknown as Record<string, unknown>).createMediaStreamDestination = prevCreateStreamDest;
    FakeAudioContext.prototype.createMediaStreamSource = prevCreateMediaStreamSource;
    if (prevRtc === undefined) delete (globalThis as Record<string, unknown>).RTCPeerConnection;
    else (globalThis as Record<string, unknown>).RTCPeerConnection = prevRtc;
  };

  return {
    pushPcm,
    emitRealtimeEvent,
    setDrainSamples,
    setDrainBehavior,
    workletCommands,
    replacedTracks,
    callOrder,
    sentDcEvents,
    fakeDelayTrack,
    restore,
  };
}

test("M2 Hook #1: live streaming shows interim deltas while speaking, gates track via replaceTrack, drains before commit, and submits resolved text", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  autoFinishPlayback = true;
  fakeMicByteValue = 128;

  const env = installStreamingWorkletAndWebRtc();
  const submitted: string[] = [];
  const realtimeCalls: Array<{ method: string; url: string }> = [];
  let transcribeCalls = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/api/voice/realtime/session")) {
      realtimeCalls.push({ method, url });
      if (method === "DELETE") {
        return new Response(JSON.stringify({ ok: true, hungUp: true }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          sdp: "v=0\r\no=- 2 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n",
          callId: "rtc_hook_live_1",
          maxDurationMs: 900_000,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/transcribe")) {
      transcribeCalls += 1;
      return new Response(JSON.stringify({ text: "batch fallback" }), { status: 200 });
    }
    if (url.endsWith("/api/voice/speak")) {
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  try {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: [],
          isChatActive: false,
          isWorkspaceSession: false,
          onSubmitMessage: async (text) => { submitted.push(text); },
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });

    await act(async () => { await latestVoice.start(); });
    await flushTicks(6);

    assert.equal(latestVoice.state, "listening");
    assert.equal(latestVoice.activeDictateEngine, "streaming");
    assert.equal(realtimeCalls.filter((c) => c.method === "POST").length, 1);
    assert.equal(env.replacedTracks.length, 0, "gate must stay closed while listening with no speech");

    // Speech onset triggers VAD -> opens delay-line gate and attaches delayTrack via replaceTrack!
    env.pushPcm(makeSineChunk(8_000, 0.35));
    fakeMicByteValue = 220;
    await advanceClock(t, act, 420);
    await flushTicks(4);

    assert.equal(latestVoice.heardSpeech, true);
    assert.equal(env.replacedTracks[0], env.fakeDelayTrack, "speech onset must attach gated delayTrack via replaceTrack");
    // Minor #4: replaceTrack(track) MUST run BEFORE worklet gate-open!
    const attachIdx = env.callOrder.indexOf("rtc:replaceTrack(track)");
    const openIdx = env.callOrder.indexOf("worklet:gate-open");
    assert.ok(attachIdx !== -1 && openIdx !== -1 && attachIdx < openIdx, `expected replaceTrack before gate-open, got ${env.callOrder.join(",")}`);

    // Live interim deltas stream into VoiceOrbDock immediately while speaking
    await act(async () => {
      env.emitRealtimeEvent({
        type: "conversation.item.input_audio_transcription.delta",
        item_id: "item_live_1",
        delta: "Deploy the ",
      });
      env.emitRealtimeEvent({
        type: "conversation.item.input_audio_transcription.delta",
        item_id: "item_live_1",
        delta: "voice milestone",
      });
    });
    assert.equal(latestVoice.interimText, "Deploy the voice milestone");

    // Tap Send -> drains delay line, waits 180ms RTP settle, sends input_audio_buffer.commit, closes gate with replaceTrack(null)
    fakeMicByteValue = 128;
    await act(async () => { latestVoice.sendNow(); });
    await advanceClock(t, act, 240);
    await flushTicks(4);

    assert.ok(env.sentDcEvents.some((e) => e.type === "input_audio_buffer.commit"));
    assert.equal(env.replacedTracks[env.replacedTracks.length - 1], null, "must detach track via replaceTrack(null) after commit");

    // OpenAI completes transcription -> resolves slot and submits without calling /api/transcribe!
    await act(async () => {
      env.emitRealtimeEvent({ type: "input_audio_buffer.committed", item_id: "item_live_1" });
      env.emitRealtimeEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_live_1",
        transcript: "Deploy the voice milestone.",
      });
    });
    await flushTicks(6);

    assert.deepEqual(submitted, ["Deploy the voice milestone."]);
    assert.equal(transcribeCalls, 0, "streaming success must not hit batch /api/transcribe");
    assert.equal(latestVoice.interimText, "");
    assert.equal(latestVoice.error, null);

    // Stopping voice sends DELETE /api/voice/realtime/session
    await act(async () => { latestVoice.stop(); });
    await flushTicks(4);
    assert.ok(realtimeCalls.some((c) => c.method === "DELETE"));
  } finally {
    fakeMicByteValue = 128;
    env.restore();
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("M2 Hook #2: streaming 503/429 silently falls back to batch WAV with Batch badge and zero error toast", async () => {
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  autoFinishPlayback = true;
  fakeMicByteValue = 128;

  const env = installStreamingWorkletAndWebRtc();
  const submitted: string[] = [];
  let transcribeCalls = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/voice/realtime/session")) {
      return new Response(JSON.stringify({ error: "Not configured" }), { status: 503 });
    }
    if (url.endsWith("/api/transcribe")) {
      transcribeCalls += 1;
      const form = init?.body as FormData | undefined;
      assert.equal(form?.get("prompt") ?? null, null, "streaming fallback must not send wake prompt");
      return new Response(JSON.stringify({ text: "Seamless batch fallback works." }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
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
  try {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: [],
          isChatActive: false,
          isWorkspaceSession: false,
          onSubmitMessage: async (text) => { submitted.push(text); },
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });

    await act(async () => { await latestVoice.start(); });
    await flushTicks(6);

    assert.equal(latestVoice.state, "listening");
    assert.equal(latestVoice.activeDictateEngine, "batch", "503 must flip activeDictateEngine to batch");
    assert.equal(latestVoice.error, null, "silent fallback must NOT surface a noisy error toast");

    // Speak and tap Send -> runs cleanly on M1 batch WAV engine!
    env.pushPcm(makeSineChunk(8_000, 0.35));
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);

    assert.equal(transcribeCalls, 1);
    assert.deepEqual(submitted, ["Seamless batch fallback works."]);
    assert.equal(latestVoice.error, null);
  } finally {
    env.restore();
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

test("M2 Hook #3: toggling dictateEngine between streaming and batch hangs up cleanly and switches engines without errors", async () => {
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  autoFinishPlayback = true;
  fakeMicByteValue = 128;

  const env = installStreamingWorkletAndWebRtc();
  const submitted: string[] = [];
  let postSessions = 0;
  let deleteSessions = 0;
  let transcribeCalls = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/api/voice/realtime/session")) {
      if (method === "POST") {
        postSessions += 1;
        return new Response(
          JSON.stringify({
            sdp: "v=0\r\no=- 3 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n",
            callId: `rtc_toggle_${postSessions}`,
            maxDurationMs: 900_000,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      deleteSessions += 1;
      return new Response(JSON.stringify({ ok: true, hungUp: true }), { status: 200 });
    }
    if (url.endsWith("/api/transcribe")) {
      transcribeCalls += 1;
      return new Response(JSON.stringify({ text: "Batch mode turn." }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.endsWith("/api/voice/speak")) {
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let latestVoice!: ComposerVoice;
  try {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: [],
          isChatActive: false,
          isWorkspaceSession: false,
          onSubmitMessage: async (text) => { submitted.push(text); },
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });

    await act(async () => { await latestVoice.start(); });
    await flushTicks(6);
    assert.equal(latestVoice.activeDictateEngine, "streaming");
    assert.equal(postSessions, 1);

    // Switch to Batch -> hangs up realtime call and updates badge
    await act(async () => { latestVoice.updatePrefs({ dictateEngine: "batch" }); });
    await flushTicks(4);
    assert.equal(latestVoice.prefs.dictateEngine, "batch");
    assert.equal(latestVoice.activeDictateEngine, "batch");
    assert.equal(deleteSessions, 1);

    // Send a turn in Batch mode -> uses /api/transcribe directly
    env.pushPcm(makeSineChunk(8_000, 0.35));
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.equal(transcribeCalls, 1);
    assert.deepEqual(submitted, ["Batch mode turn."]);
    assert.equal(latestVoice.error, null);
  } finally {
    env.restore();
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

test("Advisor R1 M1 (a): false-start cough while prior commit is pending sequences input_audio_buffer.clear without blanking the pending slot", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  autoFinishPlayback = true;
  fakeMicByteValue = 128;

  const env = installStreamingWorkletAndWebRtc();
  const submitted: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/voice/realtime/session")) {
      if (init?.method === "DELETE") return new Response(JSON.stringify({ ok: true }), { status: 200 });
      return new Response(
        JSON.stringify({
          sdp: "v=0\r\no=- 4 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n",
          callId: "rtc_cough_m1",
          maxDurationMs: 900_000,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/transcribe")) {
      return new Response(JSON.stringify({ text: "fallback" }), { status: 200 });
    }
    if (url.endsWith("/api/voice/speak")) {
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  try {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: [],
          isChatActive: false,
          isWorkspaceSession: false,
          onSubmitMessage: async (text) => { submitted.push(text); },
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
    await act(async () => { await latestVoice.start(); });
    await act(async () => { latestVoice.updatePrefs({ cadence: "manual" }); });
    await flushTicks(6);

    // Clause 1: speak >= 260ms, then pause > 1200ms (chunkPauseMs) so slot 1 commits over streaming while still pending!
    env.pushPcm(makeSineChunk(8_000, 0.35));
    fakeMicByteValue = 220;
    await advanceClock(t, act, 420);
    env.pushPcm(new Float32Array(1_600));
    fakeMicByteValue = 128;
    await advanceClock(t, act, 1_550);
    await flushTicks(4);

    assert.ok(env.sentDcEvents.some((e) => e.type === "input_audio_buffer.commit"), "slot 1 commit must be sent");
    // OpenAI acknowledges committed for slot 1, but .completed has NOT arrived yet!
    await act(async () => {
      env.emitRealtimeEvent({ type: "input_audio_buffer.committed", item_id: "item_clause_1" });
    });

    // Now emit a brief 120ms false-start cough (< 260ms minSpeechMs) followed by 400ms quiet -> VAD discards candidate!
    // Restart listening briefly in a fresh state via resume? No, we're already listening in manual mode,
    // so trigger a brief spike after resetting VAD via pause/resume or directly:
    // Actually pauseRamble -> resumeRamble starts fresh VAD with slot 1 STILL pending in itemToCommit!
    await act(async () => { latestVoice.pauseRamble(); });
    await act(async () => { latestVoice.resumeRamble(); });
    await flushTicks(4);

    // Cough spike (120ms loud < 260ms) then 420ms silence -> triggers false-start discard path!
    env.pushPcm(makeSineChunk(2_000, 0.35));
    fakeMicByteValue = 220;
    await advanceClock(t, act, 120);
    env.pushPcm(new Float32Array(1_600));
    fakeMicByteValue = 128;
    await advanceClock(t, act, 450);
    await flushTicks(4);

    // Clear was sent for the cough, AND slot 1's late .completed MUST still resolve into draftText (not blanked)!
    assert.ok(env.sentDcEvents.some((e) => e.type === "input_audio_buffer.clear"), "false-start cough must clear uncommitted buffer");
    await act(async () => {
      env.emitRealtimeEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_clause_1",
        transcript: "First clause preserved despite cough.",
      });
    });
    await flushTicks(4);

    assert.equal(latestVoice.draftText, "First clause preserved despite cough.");
  } finally {
    fakeMicByteValue = 128;
    env.restore();
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("Advisor R1 M1 (b): fast Pause->Resume mid-drain never cancels active drain, and cancelled drain clears OpenAI buffer before WAV fallback", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  autoFinishPlayback = true;
  fakeMicByteValue = 128;

  const env = installStreamingWorkletAndWebRtc();
  const submitted: string[] = [];
  let wavFallbackCount = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/voice/realtime/session")) {
      if (init?.method === "DELETE") return new Response(JSON.stringify({ ok: true }), { status: 200 });
      return new Response(
        JSON.stringify({
          sdp: "v=0\r\no=- 5 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n",
          callId: "rtc_pause_resume_m1",
          maxDurationMs: 900_000,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/transcribe")) {
      wavFallbackCount += 1;
      return new Response(JSON.stringify({ text: "Part one from WAV after cancelled drain." }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.endsWith("/api/voice/speak")) {
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  try {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: [],
          isChatActive: false,
          isWorkspaceSession: false,
          onSubmitMessage: async (text) => { submitted.push(text); },
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
    await act(async () => { await latestVoice.start(); });
    await act(async () => { latestVoice.updatePrefs({ cadence: "manual" }); });
    await flushTicks(6);

    // Hold drain open for 120ms to simulate draining during a fast Pause -> Resume (<1.5s)
    env.setDrainBehavior({ samples: 8_000, delayMs: 120, cancelled: false });
    env.pushPcm(makeSineChunk(8_000, 0.35));
    fakeMicByteValue = 220;
    await advanceClock(t, act, 420);
    fakeMicByteValue = 128;

    const gateCloseBefore = env.workletCommands.filter((c) => c.type === "gate-close").length;
    await act(async () => { latestVoice.pauseRamble(); });
    // Tap Resume 40ms later while drain is STILL running!
    await advanceClock(t, act, 40);
    await act(async () => { latestVoice.resumeRamble(); });
    const gateCloseAfter = env.workletCommands.filter((c) => c.type === "gate-close").length;
    assert.equal(gateCloseAfter, gateCloseBefore, "stopRecorder during Resume must NOT cancel an active drain");

    // Wait for drain + 180ms settle -> commit fires cleanly!
    await advanceClock(t, act, 340);
    await flushTicks(4);
    assert.equal(env.sentDcEvents.filter((e) => e.type === "input_audio_buffer.commit").length, 1);
    await act(async () => {
      env.emitRealtimeEvent({ type: "input_audio_buffer.committed", item_id: "item_p1" });
      env.emitRealtimeEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_p1",
        transcript: "Part one streamed cleanly.",
      });
    });
    await flushTicks(4);
    assert.equal(latestVoice.draftText, "Part one streamed cleanly.");

    // Now simulate a cancelled/timed-out drain on clause 2 -> MUST send input_audio_buffer.clear BEFORE WAV fallback!
    env.setDrainBehavior({ samples: 4_000, delayMs: 10, cancelled: true });
    env.pushPcm(makeSineChunk(8_000, 0.35));
    fakeMicByteValue = 220;
    await advanceClock(t, act, 420);
    fakeMicByteValue = 128;
    const clearBefore = env.sentDcEvents.filter((e) => e.type === "input_audio_buffer.clear").length;
    await act(async () => { latestVoice.sendNow(); });
    await advanceClock(t, act, 120);
    await flushTicks(6);

    const clearAfter = env.sentDcEvents.filter((e) => e.type === "input_audio_buffer.clear").length;
    assert.equal(clearAfter, clearBefore + 1, "cancelled drain MUST send input_audio_buffer.clear before WAV fallback");
    assert.equal(wavFallbackCount, 1);
    assert.deepEqual(submitted, ["Part one streamed cleanly. Part one from WAV after cancelled drain."]);
  } finally {
    fakeMicByteValue = 128;
    env.restore();
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("Reopen lifecycle: start -> stop -> start works while idle, mid-working turn, and after closing from pausedAway", async () => {
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  autoFinishPlayback = true;
  fakeMicByteValue = 128;

  const mockWorklet = installMockAudioWorklet();
  const submitted: string[] = [];
  let transcribeSeq = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      transcribeSeq += 1;
      return new Response(JSON.stringify({ text: `Turn ${transcribeSeq}` }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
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

  const renderWith = async (opts: {
    threadId: string;
    isChatActive: boolean;
    assistantMessages?: VoiceAssistantMessage[];
  }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          threadId: opts.threadId,
          assistantMessages: opts.assistantMessages ?? [],
          isChatActive: opts.isChatActive,
          isWorkspaceSession: true,
          onSubmitMessage: async (text) => { submitted.push(`${opts.threadId}:${text}`); },
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    // 1. Open -> close -> reopen while idle on thread A, and confirm live capture still submits cleanly.
    await renderWith({ threadId: "tA", isChatActive: false });
    await act(async () => { await latestVoice.start(); });
    assert.equal(latestVoice.active, true);
    assert.equal(latestVoice.state, "listening");

    await act(async () => { latestVoice.stop(); });
    assert.equal(latestVoice.active, false);
    assert.equal(latestVoice.state, "idle");

    await act(async () => { await latestVoice.start(); });
    assert.equal(latestVoice.active, true);
    assert.equal(latestVoice.state, "listening");
    mockWorklet.pushPcm(makeSineChunk(8_000, 0.35));
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.deepEqual(submitted, ["tA:Turn 1"]);

    // 2. Close while the workspace session is actively working, then reopen mid-turn and confirm listening/capture works.
    await renderWith({ threadId: "tA", isChatActive: true });
    await act(async () => { latestVoice.stop(); });
    assert.equal(latestVoice.active, false);
    assert.equal(latestVoice.state, "idle");

    await act(async () => { await latestVoice.start(); });
    assert.equal(latestVoice.active, true);
    assert.equal(latestVoice.state, "listening");
    mockWorklet.pushPcm(makeSineChunk(8_000, 0.35));
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.deepEqual(submitted, ["tA:Turn 1", "tA:Turn 2"]);

    // 3. Navigate away to thread B (pausedAway), close from pausedAway, then reopen on thread B and later thread A.
    await renderWith({ threadId: "tA", isChatActive: false });
    await act(async () => { latestVoice.stop(); });
    await act(async () => { await latestVoice.start(); });
    assert.equal(latestVoice.voiceThreadId, "tA");
    assert.equal(latestVoice.pausedAway, false);

    await renderWith({ threadId: "tB", isChatActive: false });
    assert.equal(latestVoice.active, true);
    assert.equal(latestVoice.pausedAway, true);

    await act(async () => { latestVoice.stop(); });
    assert.equal(latestVoice.active, false);
    assert.equal(latestVoice.pausedAway, false);
    assert.equal(latestVoice.voiceThreadId, null);

    await act(async () => { await latestVoice.start(); });
    assert.equal(latestVoice.active, true);
    assert.equal(latestVoice.pausedAway, false);
    assert.equal(latestVoice.voiceThreadId, "tB");
    assert.equal(latestVoice.state, "listening");
    mockWorklet.pushPcm(makeSineChunk(8_000, 0.35));
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.deepEqual(submitted, ["tA:Turn 1", "tA:Turn 2", "tB:Turn 3"]);

    // Close on B, return to A, reopen on A.
    await act(async () => { latestVoice.stop(); });
    await renderWith({ threadId: "tA", isChatActive: false });
    await act(async () => { await latestVoice.start(); });
    assert.equal(latestVoice.active, true);
    assert.equal(latestVoice.voiceThreadId, "tA");
    assert.equal(latestVoice.state, "listening");
  } finally {
    mockWorklet.restore();
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

test("Reopen race: stale transcribe/submit finally from a closed session never clobbers the reopened session's slot or commit", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  autoFinishPlayback = true;
  fakeMicByteValue = 128;

  const mockWorklet = installMockAudioWorklet();
  let resolveFirstTranscribe!: (res: Response) => void;
  let resolveSecondTranscribe!: (res: Response) => void;
  let transcribeCall = 0;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      transcribeCall += 1;
      if (transcribeCall === 1) {
        // Simulate a fetch whose rejection settles asynchronously AFTER stop() + immediate start().
        return await new Promise<Response>((resolve) => {
          resolveFirstTranscribe = resolve;
          init?.signal?.addEventListener("abort", () => {
            setTimeout(() => resolve(new Response(JSON.stringify({ text: "stale" }), { status: 200 })), 20);
          });
        });
      }
      return await new Promise<Response>((resolve) => {
        resolveSecondTranscribe = resolve;
      });
    }
    if (url.endsWith("/api/voice/speak")) {
      return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const submitted: string[] = [];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  try {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: [],
          isChatActive: false,
          isWorkspaceSession: true,
          onSubmitMessage: async (text) => { submitted.push(text); },
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });

    // Session 1 starts a transcribe on slot 1, then immediately closes before it settles.
    await act(async () => { await latestVoice.start(); });
    mockWorklet.pushPcm(makeSineChunk(8_000, 0.35));
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(2);
    assert.equal(transcribeCall, 1);

    await act(async () => { latestVoice.stop(); });
    assert.equal(latestVoice.state, "idle");

    // Session 2 reopens immediately and starts a background draft on slot 1 while Session 1's abort settles late.
    await act(async () => { await latestVoice.start(); });
    assert.equal(latestVoice.state, "listening");
    mockWorklet.pushPcm(makeSineChunk(8_000, 0.35));
    await act(async () => { latestVoice.pauseRamble(); });
    await flushTicks(2);
    assert.equal(transcribeCall, 2);
    assert.equal(latestVoice.transcribingDraft, true);

    // Wait for Session 1's late-settling fetch to run its finally block — must NOT delete Session 2's slot 1!
    await act(async () => {
      resolveFirstTranscribe(new Response(JSON.stringify({ text: "stale" }), { status: 200 }));
    });
    await advanceClock(t, act, 35, 20);

    // Now send Session 2 while slot 1 is still pending, then resolve Session 2's transcribe.
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(2);
    await act(async () => {
      resolveSecondTranscribe(new Response(JSON.stringify({ text: "Fresh reopened message" }), { status: 200 }));
    });
    await flushTicks(6);

    assert.deepEqual(submitted, ["Fresh reopened message"]);
  } finally {
    mockWorklet.restore();
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("PR #544 Advisor R1: bargeIn or cancelDraft while onSubmit is pending does not strand submitInFlightRef", async () => {
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  autoFinishPlayback = true;
  fakeMicByteValue = 128;

  const mockWorklet = installMockAudioWorklet();
  const spokenTexts: string[] = [];
  globalThis.fetch = makeHarnessFetch({ transcribeText: "Check status", spokenTexts });

  const pendingSubmits: Array<() => void> = [];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  const renderWith = async (opts: {
    isChatActive: boolean;
    assistantMessages: VoiceAssistantMessage[];
  }) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          assistantMessages: opts.assistantMessages,
          isChatActive: opts.isChatActive,
          isWorkspaceSession: true,
          onSubmitMessage: () => new Promise<void>((resolve) => { pendingSubmits.push(resolve); }),
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    await renderWith({ isChatActive: false, assistantMessages: [] });
    await act(async () => { await latestVoice.start(); });
    assert.equal(latestVoice.state, "listening");

    // 1. Start a voice submit that stays pending, then fire bargeIn() mid-submit.
    mockWorklet.pushPcm(makeSineChunk(8_000, 0.35));
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(4);
    assert.equal(pendingSubmits.length, 1);
    assert.equal(latestVoice.state, "thinking");

    await act(async () => { latestVoice.bargeIn(); });
    assert.equal(latestVoice.state, "listening");

    // Resolve the in-flight submit: submitInFlightRef MUST clear so subsequent wakes & reply pickup work.
    await act(async () => { pendingSubmits[0](); });
    await flushTicks(4);

    // Subsequent unsolicited wake arrives -> must auto-arm, speak the reply, and return cleanly to listening.
    await renderWith({
      isChatActive: true,
      assistantMessages: [{ id: "a1", text: "Reply after barge-in.", complete: true }],
    });
    await renderWith({
      isChatActive: false,
      assistantMessages: [{ id: "a1", text: "Reply after barge-in.", complete: true }],
    });
    await flushTicks(6);
    assert.deepEqual(spokenTexts, ["Reply after barge-in."]);
    assert.equal(latestVoice.state, "listening");

    // 2. Same check with cancelDraft() firing while onSubmit is pending.
    mockWorklet.pushPcm(makeSineChunk(8_000, 0.35));
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(4);
    assert.equal(pendingSubmits.length, 2);
    assert.equal(latestVoice.state, "thinking");

    await act(async () => { latestVoice.cancelDraft(); });
    assert.equal(latestVoice.state, "listening");

    await act(async () => { pendingSubmits[1](); });
    await flushTicks(4);

    await renderWith({
      isChatActive: true,
      assistantMessages: [
        { id: "a1", text: "Reply after barge-in.", complete: true },
        { id: "a2", text: "Reply after cancel draft.", complete: true },
      ],
    });
    await renderWith({
      isChatActive: false,
      assistantMessages: [
        { id: "a1", text: "Reply after barge-in.", complete: true },
        { id: "a2", text: "Reply after cancel draft.", complete: true },
      ],
    });
    await flushTicks(6);
    assert.deepEqual(spokenTexts, ["Reply after barge-in.", "Reply after cancel draft."]);
    assert.equal(latestVoice.state, "listening");
  } finally {
    mockWorklet.restore();
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

test("M3 Live mode: enforces strict mutual exclusion (no Dictate STT/TTS), remote <audio> AEC + non-destination analyser, mode switch teardown, pagehide keepalive DELETE, and two-step decision confirm", async (t) => {
  const resetClock = enableVoiceClock(t);
  analyserConnectedToDestination.length = 0;
  win.localStorage.clear();
  win.localStorage.setItem(
    "fg:voice:prefs:v1",
    JSON.stringify({ mode: "live", dictateEngine: "streaming", cadence: "normal" }),
  );

  const fetchCalls: Array<{ url: string; method: string; body?: unknown; keepalive?: boolean }> = [];
  const liveClients: Array<{
    sent: Array<Record<string, unknown>>;
    tracks: Array<MediaStreamTrack | null>;
    closed: boolean;
    emitEvent: (ev: Record<string, unknown>) => void;
    emitRemoteTrack: () => void;
  }> = [];

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    fetchCalls.push({ url, method, body, keepalive: init?.keepalive });

    if (url.endsWith("/api/voice/realtime/session") && method === "POST") {
      return Response.json({
        sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n",
        callId: `rtc_live_${liveClients.length + 1}`,
        maxDurationMs: 900_000,
        model: "gpt-realtime-2.1-mini",
        voice: "marin",
      });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "DELETE") {
      return Response.json({ ok: true, hungUp: true });
    }
    if (url.includes("/api/orchestrator/decisions?") && method === "GET") {
      return Response.json({
        items: [
          {
            id: "dec_voice_1",
            seq: 12,
            threadId: "t_live",
            userId: 7,
            title: "Use Redis cache?",
            problem: "Pick caching strategy",
            options: [{ label: "Yes, enable Redis" }, { label: "Skip caching" }],
            recommendedIndex: 0,
            priority: "normal",
            reversibility: "reversible",
            status: "pending",
            canRespond: true,
            awaitingOrchestrator: false,
            snoozed: false,
            kind: "choice",
            steps: [],
            evidence: [],
          },
        ],
      });
    }
    if (url.includes("/api/orchestrator/decisions/dec_voice_1/resolve") && method === "POST") {
      return Response.json({ ok: true, detached: false, delivered: true, pendingClientDelivery: false });
    }
    throw new Error(`Unexpected fetch in Live mode: ${method} ${url}`);
  }) as typeof fetch;

  const liveConnectWebRtc: Parameters<typeof useVoiceMode>[0]["liveConnectWebRtc"] = async (opts) => {
    assert.equal(opts.audioDirection, "sendrecv", "Live mode MUST request sendrecv bidirectional audio");
    const answer = await opts.sdpExchange("v=0\r\no=- 9 9 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n", new AbortController().signal);
    const record = {
      sent: [] as Array<Record<string, unknown>>,
      tracks: [] as Array<MediaStreamTrack | null>,
      closed: false,
      emitEvent: (ev: Record<string, unknown>) => opts.onEvent?.(ev),
      emitRemoteTrack: () => {
        const fakeRemoteTrack = { id: "remote-audio-1", kind: "audio" } as unknown as MediaStreamTrack;
        const fakeRemoteStream = { id: "remote-stream-1" } as unknown as MediaStream;
        opts.onRemoteTrack?.(fakeRemoteTrack, fakeRemoteStream, {} as RTCTrackEvent);
      },
    };
    liveClients.push(record);
    return {
      send: (ev) => {
        if (record.closed) return false;
        record.sent.push(ev);
        return true;
      },
      setTrack: async (t) => {
        record.tracks.push(t);
      },
      close: () => {
        record.closed = true;
      },
      getState: () => (record.closed ? "closed" : "connected"),
      callId: answer.callId ?? null,
      maxDurationMs: answer.maxDurationMs ?? null,
    };
  };

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  const renderLive = async (isChatActive = false, assistantMessages: VoiceAssistantMessage[] = []) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          threadId: "t_live",
          agentName: "Aria",
          isChatActive,
          assistantMessages,
          onSubmitMessage: () => {},
          liveConnectWebRtc,
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    await renderLive(false, [{ id: "m0", text: "Old history message." }]);
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);

    // Pin 2: ONLY mode:"live" POSTed; ZERO /api/voice/speak, ZERO /api/transcribe, ZERO mode:"transcription"!
    const sessionPosts = fetchCalls.filter((c) => c.url.endsWith("/api/voice/realtime/session") && c.method === "POST");
    assert.equal(sessionPosts.length, 1);
    assert.equal((sessionPosts[0].body as { mode: string }).mode, "live");
    assert.equal(fetchCalls.some((c) => c.url.endsWith("/api/voice/speak")), false);
    assert.equal(fetchCalls.some((c) => c.url.endsWith("/api/transcribe")), false);
    assert.equal(latestVoice.liveModel, "gpt-realtime-2.1-mini");
    assert.equal(latestVoice.liveVoice, "marin");

    // Remote track attaches hidden <audio autoplay playsinline> and taps AnalyserNode WITHOUT connecting to destination!
    const client1 = liveClients[0];
    await act(async () => { client1.emitRemoteTrack(); });
    const hiddenAudio = document.querySelector("audio");
    assert.ok(hiddenAudio, "remote track must mount hidden <audio> element for Chrome hardware AEC");
    assert.equal(hiddenAudio?.autoplay, true);
    assert.equal(hiddenAudio?.style.display, "none");
    assert.ok(latestVoice.outputAnalyserRef.current, "remote stream must feed outputAnalyserRef for orb");
    assert.equal(analyserConnectedToDestination.length, 0, "Live output analyser MUST NEVER connect to audioCtx.destination");

    // Pin 3: strict gate rejects low-logprob junk (deletes item, does NOT send response.create)
    await act(async () => {
      client1.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_junk",
        transcript: "mumble noise",
        logprobs: [{ logprob: -0.95 }],
      });
    });
    assert.ok(client1.sent.some((e) => e.type === "conversation.item.delete" && e.item_id === "item_junk"));
    assert.equal(client1.sent.some((e) => e.type === "response.create"), false);

    // Pin 4: two-step decision resolve via tool call -> fixed read-back -> fresh strict affirmative after playback -> explicit {chosenIndex, via:"voice"}
    await act(async () => {
      client1.emitEvent({
        type: "response.function_call_arguments.done",
        call_id: "call_dec_1",
        name: "resolve_decision",
        arguments: JSON.stringify({ decisionId: "dec_voice_1", chosenIndex: 0 }),
      });
    });
    await flushTicks(4);
    assert.equal(latestVoice.pendingDecision?.decisionId, "dec_voice_1");
    assert.equal(latestVoice.pendingDecision?.chosenIndex, 0);
    assert.equal(fetchCalls.some((c) => c.url.includes("/resolve")), false, "Step 1 must NOT call /resolve yet");

    // Simulate proposal read-back finishing, then user speaks "Yes" strictly after read-back ends
    await act(async () => {
      client1.emitEvent({ type: "response.created", response: { id: "resp_prop", metadata: { kind: "decision_proposal" } } });
      client1.emitEvent({ type: "output_audio_buffer.started", item_id: "item_prop" });
      client1.emitEvent({ type: "output_audio_buffer.stopped" });
      client1.emitEvent({ type: "response.done", response: { id: "resp_prop" } });
    });
    await advanceClock(t, act, 15);
    await act(async () => {
      client1.emitEvent({ type: "input_audio_buffer.speech_started" });
      client1.emitEvent({ type: "input_audio_buffer.speech_stopped" });
      client1.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_yes",
        transcript: "Yes",
        logprobs: [{ logprob: -0.1 }],
      });
    });
    await flushTicks(4);
    const resolveCall = fetchCalls.find((c) => c.url.includes("/resolve"));
    assert.ok(resolveCall, "Fresh spoken affirmative must trigger /resolve");
    assert.deepEqual(resolveCall?.body, { chosenIndex: 0, via: "voice", clientDelivery: false });
    assert.equal(latestVoice.pendingDecision, null);

    // Pin 5: new smart-brain reply queues behind active confirmation response, then injects role:"user" untrusted update with tool_choice:"none" (and ZERO /api/voice/speak)
    await renderLive(true, [{ id: "m0", text: "Old history message." }]);
    await renderLive(false, [
      { id: "m0", text: "Old history message." },
      { id: "m1", text: "Tests all passed." },
    ]);
    await act(async () => {
      client1.emitEvent({ type: "response.done", response: { id: "resp_confirm" } });
    });
    await flushTicks(4);
    const bgItemIdx = client1.sent.findIndex(
      (e) =>
        e.type === "conversation.item.create" &&
        (e.item as { role?: string; content?: Array<{ text?: string }> })?.content?.[0]?.text?.includes("Tests all passed."),
    );
    assert.ok(bgItemIdx >= 0, "Smart-brain reply must inject into Live realtime session");
    const bgItem = client1.sent[bgItemIdx];
    const bgResp = client1.sent[bgItemIdx + 1];
    assert.equal((bgItem?.item as { role: string }).role, "user", "Background update MUST be role:'user', NEVER 'system'");
    assert.equal((bgResp?.response as { tool_choice?: string })?.tool_choice, "none", "Background update MUST set tool_choice:'none'");
    assert.equal(fetchCalls.some((c) => c.url.endsWith("/api/voice/speak")), false, "Live mode must NEVER call /api/voice/speak");

    // Pin 2: pagehide triggers keepalive:true DELETE + pc.close()!
    await act(async () => {
      window.dispatchEvent(new win.Event("pagehide"));
    });
    assert.equal(client1.closed, true, "pagehide must close WebRTC peer connection");
    const pagehideDelete = fetchCalls.find((c) => c.url.endsWith("/api/voice/realtime/session") && c.method === "DELETE");
    assert.ok(pagehideDelete, "pagehide must send DELETE /api/voice/realtime/session");
    assert.equal(pagehideDelete?.keepalive, true);

    // Mode switch Live -> Dictate -> Live cleanly tears down & reconnects!
    await act(async () => { latestVoice.stop(); });
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    const client2 = liveClients[1];
    assert.ok(client2 && !client2.closed);

    const deletesBeforeSwitch = fetchCalls.filter((c) => c.method === "DELETE").length;
    await act(async () => { latestVoice.updatePrefs({ mode: "dictate" }); });
    await flushTicks(4);
    assert.equal(client2.closed, true, "switching Live -> Dictate must close Live PC");
    assert.ok(
      fetchCalls.filter((c) => c.method === "DELETE").length > deletesBeforeSwitch,
      "switching Live -> Dictate must DELETE Live session",
    );
    assert.equal(latestVoice.prefs.mode, "dictate");
  } finally {
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("M3 Advisor R1 Majors #1, #2, #3 & Minor #5: 350ms barge-in confirm, fail-closed proposal read-back gating, fixed read-back template, and pausedAway pinned-thread guard", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  win.localStorage.setItem(
    "fg:voice:prefs:v1",
    JSON.stringify({ mode: "live", dictateEngine: "streaming", cadence: "normal" }),
  );

  const submitted: string[] = [];
  let stopCalls = 0;
  let resolveCount = 0;
  let activeClient!: {
    sent: Array<Record<string, unknown>>;
    emitEvent: (ev: Record<string, unknown>) => void;
    close: () => void;
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    if (url.endsWith("/api/voice/realtime/session") && method === "POST") {
      return Response.json({
        sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n",
        callId: "rtc_advisor_r1",
        maxDurationMs: 900_000,
        model: "gpt-realtime-2.1-mini",
        voice: "marin",
      });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "DELETE") {
      return Response.json({ ok: true, hungUp: true });
    }
    if (url.includes("/api/orchestrator/decisions?") && method === "GET") {
      return Response.json({
        items: [
          {
            id: "dec_r1",
            seq: 5,
            threadId: "t_pinned",
            userId: 7,
            title: "Choose cache TTL",
            problem: "Pick TTL",
            options: [{ label: "5 minutes" }, { label: "30 minutes" }],
            recommendedIndex: 0,
            priority: "normal",
            reversibility: "reversible",
            status: "pending",
            canRespond: true,
            awaitingOrchestrator: false,
            snoozed: false,
            kind: "choice",
            steps: [],
            evidence: [],
          },
        ],
      });
    }
    if (url.includes("/api/orchestrator/decisions/dec_r1/resolve") && method === "POST") {
      resolveCount += 1;
      return Response.json({ ok: true, detached: false, delivered: true, pendingClientDelivery: false });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  const liveConnectWebRtc: Parameters<typeof useVoiceMode>[0]["liveConnectWebRtc"] = async (opts) => {
    const answer = await opts.sdpExchange("v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n", new AbortController().signal);
    const sent: Array<Record<string, unknown>> = [];
    let closed = false;
    activeClient = {
      sent,
      emitEvent: (ev) => opts.onEvent?.(ev),
      close: () => { closed = true; },
    };
    return {
      send: (ev) => {
        if (closed) return false;
        sent.push(ev);
        return true;
      },
      setTrack: async () => {},
      close: () => { closed = true; },
      getState: () => (closed ? "closed" : "connected"),
      callId: answer.callId ?? null,
      maxDurationMs: answer.maxDurationMs ?? null,
    };
  };

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  const renderAt = async (threadId: string) => {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          threadId,
          agentName: "Aria",
          isChatActive: false,
          assistantMessages: [],
          onSubmitMessage: (text) => { submitted.push(`${threadId}:${text}`); },
          onStopGeneration: () => { stopCalls += 1; },
          liveConnectWebRtc,
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    await renderAt("t_pinned");
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);

    // ── Major #3: local mic AnalyserNode barge-in confirm (100ms cough w/ 600ms speech_stopped ignored; >=350ms sustained speech & short "stop!" transcript DO barge) ──
    fakeMicByteValue = 128; // quiet ambient floor
    await act(async () => {
      activeClient.emitEvent({ type: "response.created", response: { id: "resp_barge" } });
      activeClient.emitEvent({ type: "response.output_item.added", item: { type: "message", id: "item_msg_1" } });
      activeClient.emitEvent({ type: "output_audio_buffer.started", item_id: "item_msg_1" });
    });
    assert.equal(latestVoice.state, "speaking");
    // Let pre-speech ambient floor collect (~120ms quiet)
    await advanceClock(t, act, 120);

    // 100ms cough spike followed by silence, while OpenAI server_vad delays speech_stopped until 600ms!
    fakeMicByteValue = 220;
    await act(async () => { activeClient.emitEvent({ type: "input_audio_buffer.speech_started", item_id: "item_cough" }); });
    await advanceClock(t, act, 100);
    fakeMicByteValue = 128;
    // Wait past 350ms (500ms total) BEFORE speech_stopped arrives — local RMS checkBarge MUST NOT barge in!
    await advanceClock(t, act, 500);
    await act(async () => { activeClient.emitEvent({ type: "input_audio_buffer.speech_stopped" }); });
    assert.equal(activeClient.sent.some((e) => e.type === "response.cancel"), false, "100ms cough MUST NOT barge in even when speech_stopped is delayed to 600ms");
    assert.equal(activeClient.sent.some((e) => e.type === "output_audio_buffer.clear"), false);

    // Crisp short "stop!" transcript (<350ms speech, passes junkReason as interrupt word) triggers transcript barge-in!
    await act(async () => {
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_short_stop",
        transcript: "stop!",
        logprobs: [{ logprob: -0.05 }],
      });
    });
    assert.equal(activeClient.sent.filter((e) => e.type === "response.cancel").length, 1, "crisp short 'stop!' transcript must trigger transcript barge-in");
    assert.equal(activeClient.sent.filter((e) => e.type === "output_audio_buffer.clear").length, 1);
    await act(async () => {
      activeClient.emitEvent({ type: "response.done", response: { id: "resp_barge" } });
    });

    // Minor #5 + Major #3: sustained >=350ms loud mic speech barges in and truncates unheard output item at audio_end_ms: 0!
    activeClient.sent.length = 0;
    fakeMicByteValue = 128;
    await act(async () => {
      activeClient.emitEvent({ type: "response.created", response: { id: "resp_barge_2" } });
      activeClient.emitEvent({ type: "response.output_item.added", item: { type: "message", id: "item_msg_2" } });
    });
    await advanceClock(t, act, 120);
    fakeMicByteValue = 220;
    await act(async () => {
      activeClient.emitEvent({ type: "input_audio_buffer.speech_started", item_id: "item_sustained" });
    });
    await advanceClock(t, act, 420);
    fakeMicByteValue = 128;
    const cancelEv = activeClient.sent.find((e) => e.type === "response.cancel");
    const clearEv = activeClient.sent.find((e) => e.type === "output_audio_buffer.clear");
    const truncEv = activeClient.sent.find((e) => e.type === "conversation.item.truncate");
    assert.ok(cancelEv, "sustained >=350ms loud mic speech must emit response.cancel");
    assert.ok(clearEv, "sustained >=350ms loud mic speech must emit output_audio_buffer.clear");
    assert.deepEqual(truncEv, {
      type: "conversation.item.truncate",
      item_id: "item_msg_2",
      content_index: 0,
      audio_end_ms: 0,
    });
    await act(async () => {
      activeClient.emitEvent({ type: "input_audio_buffer.speech_stopped" });
      activeClient.emitEvent({ type: "response.done", response: { id: "resp_barge_2" } });
    });

    // ── Major #1(b),(c),(d) + R2 Minors #1 & #2: Fixed read-back template, response_id matching, item_id speech timing & fail-closed clearing ──
    await act(async () => {
      activeClient.emitEvent({
        type: "response.function_call_arguments.done",
        call_id: "call_prop_a",
        name: "resolve_decision",
        arguments: JSON.stringify({ decisionId: "dec_r1", chosenIndex: 0 }),
      });
    });
    await flushTicks(4);
    assert.equal(latestVoice.pendingDecision?.decisionId, "dec_r1");
    assert.equal(latestVoice.pendingDecision?.proposalReadyAt, null);

    // Verify fixed template read-back response.create was emitted with conversation:"none" & tool_choice:"none"
    const propReadback = activeClient.sent.find(
      (e) =>
        e.type === "response.create" &&
        (e.response as { metadata?: { kind?: string } })?.metadata?.kind === "decision_proposal",
    );
    assert.ok(propReadback, "resolve_decision proposal must emit fixed template read-back response");
    const propResp = propReadback?.response as { conversation?: string; tool_choice?: string; instructions?: string };
    assert.equal(propResp.conversation, "none");
    assert.equal(propResp.tool_choice, "none");
    assert.match(String(propResp.instructions), /Confirm option 1, 5 minutes, for decision 5\?/);

    // R2 Minor #1: a previous reply's output_audio_buffer.stopped (mismatched response_id) MUST NOT mark proposalReadyAt!
    await act(async () => {
      activeClient.emitEvent({ type: "response.created", response: { id: "resp_p1", metadata: { kind: "decision_proposal" } } });
      activeClient.emitEvent({ type: "output_audio_buffer.stopped", response_id: "resp_previous_reply" });
    });
    assert.equal(latestVoice.pendingDecision?.proposalReadyAt, null, "mismatched response_id stopped must not mark proposal ready");

    // R2 Minor #2: per-item_id speech_started timing — item_early started BEFORE read-back finishes even if item_later starts after!
    await act(async () => {
      activeClient.emitEvent({ type: "output_audio_buffer.started", item_id: "item_p1", response_id: "resp_p1" });
      activeClient.emitEvent({ type: "input_audio_buffer.speech_started", item_id: "item_early_yes" });
      activeClient.emitEvent({ type: "output_audio_buffer.stopped", response_id: "resp_p1" });
      activeClient.emitEvent({ type: "response.done", response: { id: "resp_p1" } });
    });
    await advanceClock(t, act, 15);
    await act(async () => {
      activeClient.emitEvent({ type: "input_audio_buffer.speech_started", item_id: "item_later_other" });
      activeClient.emitEvent({ type: "input_audio_buffer.speech_stopped" });
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_early_yes",
        transcript: "yes, please",
        logprobs: [{ logprob: -0.05 }],
      });
    });
    await flushTicks(4);
    assert.equal(resolveCount, 0, "item_early_yes started before read-back finished MUST NOT resolve even after item_later_other started");
    assert.equal(latestVoice.pendingDecision, null, "non-confirming/early turn must fail closed and clear pending proposal");

    // Re-propose, finish read-back, then speak ambiguous phrase ("I'm not sure") -> fails closed and clears proposal!
    await act(async () => {
      activeClient.emitEvent({ type: "response.done", response: { id: "resp_after_early" } });
      activeClient.emitEvent({
        type: "response.function_call_arguments.done",
        call_id: "call_prop_b",
        name: "resolve_decision",
        arguments: JSON.stringify({ decisionId: "dec_r1", chosenIndex: 1 }),
      });
    });
    await flushTicks(4);
    assert.equal(latestVoice.pendingDecision?.proposalReadyAt, null, "re-proposal resets proposalReadyAt");
    await act(async () => {
      activeClient.emitEvent({ type: "response.created", response: { id: "resp_p2", metadata: { kind: "decision_proposal" } } });
      activeClient.emitEvent({ type: "output_audio_buffer.started", item_id: "item_p2" });
      activeClient.emitEvent({ type: "output_audio_buffer.stopped" });
      activeClient.emitEvent({ type: "response.done", response: { id: "resp_p2" } });
    });
    assert.ok(latestVoice.pendingDecision?.proposalReadyAt !== null, "output_audio_buffer.stopped marks proposal ready");
    await advanceClock(t, act, 15);
    await act(async () => {
      activeClient.emitEvent({ type: "input_audio_buffer.speech_started" });
      activeClient.emitEvent({ type: "input_audio_buffer.speech_stopped" });
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_unsure",
        transcript: "I'm not sure",
        logprobs: [{ logprob: -0.05 }],
      });
    });
    await flushTicks(4);
    assert.equal(resolveCount, 0, "ambiguous phrase MUST NOT resolve");
    assert.equal(latestVoice.pendingDecision, null, "ambiguous real turn MUST clear pending proposal (fail closed)");

    // ── Major #2: navigating away to another thread (`pausedAway`) blocks send_to_brain & stop_work cleanly ──
    await renderAt("t_other_chat");
    assert.equal(latestVoice.pausedAway, true);
    await act(async () => {
      activeClient.emitEvent({
        type: "response.function_call_arguments.done",
        call_id: "call_away_brain",
        name: "send_to_brain",
        arguments: JSON.stringify({ request: "Run deploy" }),
      });
      activeClient.emitEvent({
        type: "response.function_call_arguments.done",
        call_id: "call_away_stop",
        name: "stop_work",
        arguments: "{}",
      });
    });
    await flushTicks(4);
    assert.equal(submitted.length, 0, "send_to_brain MUST NOT submit to another chat while pausedAway");
    assert.equal(stopCalls, 0, "stop_work MUST NOT stop another chat while pausedAway");
    const brainOut = activeClient.sent.find(
      (e) => e.type === "conversation.item.create" && (e.item as { call_id?: string })?.call_id === "call_away_brain",
    );
    assert.match(String((brainOut?.item as { output?: string })?.output), /paused_away/);
  } finally {
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("Live mode settings: mid-call session.update on pace/sensitivity change, voiceBargeIn=false suppression, and manual sendNow commit", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  win.localStorage.setItem(
    "fg:voice:prefs:v1",
    JSON.stringify({
      mode: "live",
      cadence: "normal",
      liveSensitivity: "headset",
      voiceBargeIn: true,
    }),
  );

  const postBodies: Array<Record<string, unknown>> = [];
  let connectCount = 0;
  let activeClient!: {
    sent: Array<Record<string, unknown>>;
    emitEvent: (ev: Record<string, unknown>) => void;
    close: () => void;
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    if (url.endsWith("/api/voice/realtime/session") && method === "POST") {
      if (typeof init?.body === "string") {
        postBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return Response.json({
        sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n",
        callId: `rtc_live_settings_${connectCount + 1}`,
        maxDurationMs: 900_000,
        model: "gpt-realtime-2.1-mini",
        voice: "marin",
      });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "DELETE") {
      return Response.json({ ok: true, hungUp: true });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  const liveConnectWebRtc: Parameters<typeof useVoiceMode>[0]["liveConnectWebRtc"] = async (opts) => {
    connectCount += 1;
    const answer = await opts.sdpExchange("v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n", new AbortController().signal);
    const sent: Array<Record<string, unknown>> = [];
    let closed = false;
    activeClient = {
      sent,
      emitEvent: (ev) => opts.onEvent?.(ev),
      close: () => { closed = true; },
    };
    return {
      send: (ev) => {
        if (closed) return false;
        sent.push(ev);
        return true;
      },
      setTrack: async () => {},
      close: () => { closed = true; },
      getState: () => (closed ? "closed" : "connected"),
      callId: answer.callId ?? null,
      maxDurationMs: answer.maxDurationMs ?? null,
    };
  };

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  try {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          threadId: "t_live_settings",
          agentName: "Aria",
          isChatActive: false,
          assistantMessages: [],
          onSubmitMessage: () => {},
          liveConnectWebRtc,
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });

    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);

    // 1. Initial POST carries pace & sensitivity; zero redundant session.update on connect.
    assert.equal(connectCount, 1);
    assert.equal(latestVoice.liveConnected, true);
    assert.equal(postBodies.length, 1);
    assert.equal(postBodies[0].pace, "normal");
    assert.equal(postBodies[0].sensitivity, "headset");
    assert.equal(activeClient.sent.filter((e) => e.type === "session.update").length, 0);

    // 2. Mid-call cadence & sensitivity updates push GA session.update immediately with zero disconnect!
    await act(async () => { latestVoice.updatePrefs({ cadence: "thoughtful" }); });
    await flushTicks(2);
    assert.equal(connectCount, 1, "mid-call pace change must not reconnect");
    const updates1 = activeClient.sent.filter((e) => e.type === "session.update");
    assert.equal(updates1.length, 1);
    assert.deepEqual(updates1[0], {
      type: "session.update",
      session: {
        type: "realtime",
        audio: {
          input: {
            turn_detection: {
              type: "server_vad",
              threshold: 0.6,
              silence_duration_ms: 2500,
              create_response: false,
              interrupt_response: false,
            },
            noise_reduction: { type: "near_field" },
          },
        },
      },
    });

    await act(async () => { latestVoice.updatePrefs({ liveSensitivity: "speakerphone" }); });
    await flushTicks(2);
    assert.equal(connectCount, 1, "mid-call sensitivity change must not reconnect");
    const updates2 = activeClient.sent.filter((e) => e.type === "session.update");
    assert.equal(updates2.length, 2);
    assert.deepEqual(updates2[1], {
      type: "session.update",
      session: {
        type: "realtime",
        audio: {
          input: {
            turn_detection: {
              type: "server_vad",
              threshold: 0.72,
              silence_duration_ms: 2500,
              create_response: false,
              interrupt_response: false,
            },
            noise_reduction: { type: "far_field" },
          },
        },
      },
    });

    // 3. voiceBargeIn: false suppresses BOTH automatic RMS barge-in AND transcript barge-in while playing!
    await act(async () => { latestVoice.updatePrefs({ voiceBargeIn: false }); });
    activeClient.sent.length = 0;
    fakeMicByteValue = 128;
    await act(async () => {
      activeClient.emitEvent({ type: "response.created", response: { id: "resp_nobarge" } });
      activeClient.emitEvent({ type: "response.output_item.added", item: { type: "message", id: "item_nb_1" } });
      activeClient.emitEvent({ type: "output_audio_buffer.started", item_id: "item_nb_1" });
    });
    assert.equal(latestVoice.state, "speaking");
    fakeMicByteValue = 220;
    await act(async () => {
      activeClient.emitEvent({ type: "input_audio_buffer.speech_started", item_id: "item_user_over" });
    });
    await advanceClock(t, act, 420);
    fakeMicByteValue = 128;
    await act(async () => {
      activeClient.emitEvent({ type: "input_audio_buffer.speech_stopped" });
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_user_over",
        transcript: "stop!",
        logprobs: [{ logprob: -0.05 }],
      });
    });
    assert.equal(activeClient.sent.some((e) => e.type === "response.cancel"), false, "voiceBargeIn=false must suppress automatic RMS & transcript barge-in");
    assert.equal(activeClient.sent.some((e) => e.type === "output_audio_buffer.clear"), false);
    assert.equal(activeClient.sent.some((e) => e.type === "response.create"), false, "deferred turn must wait until playback stops");
    assert.equal(latestVoice.state, "speaking");

    // Once assistant playback finishes naturally, the deferred user turn dispatches cleanly.
    await act(async () => {
      activeClient.emitEvent({ type: "response.done", response: { id: "resp_nobarge" } });
      activeClient.emitEvent({ type: "output_audio_buffer.stopped" });
    });
    assert.equal(activeClient.sent.filter((e) => e.type === "response.create").length, 1);

    // Explicit Stop button (bargeIn()) MUST STILL work even when voiceBargeIn === false!
    activeClient.sent.length = 0;
    await act(async () => {
      activeClient.emitEvent({ type: "response.created", response: { id: "resp_manual_stop" } });
      activeClient.emitEvent({ type: "response.output_item.added", item: { type: "message", id: "item_nb_2" } });
      activeClient.emitEvent({ type: "output_audio_buffer.started", item_id: "item_nb_2" });
    });
    await act(async () => { latestVoice.bargeIn(); });
    assert.ok(activeClient.sent.some((e) => e.type === "response.cancel"), "explicit Stop must still cancel when voiceBargeIn=false");
    assert.ok(activeClient.sent.some((e) => e.type === "output_audio_buffer.clear"));
    await act(async () => {
      activeClient.emitEvent({ type: "response.done", response: { id: "resp_manual_stop" } });
    });

    // 4. Manual mode (cadence: "manual") sets turn_detection: null and sendNow() sends input_audio_buffer.commit!
    activeClient.sent.length = 0;
    await act(async () => { latestVoice.updatePrefs({ cadence: "manual" }); });
    await flushTicks(2);
    const manualUpdate = activeClient.sent.find((e) => e.type === "session.update");
    assert.deepEqual(manualUpdate, {
      type: "session.update",
      session: {
        type: "realtime",
        audio: {
          input: {
            turn_detection: null,
            noise_reduction: { type: "far_field" },
          },
        },
      },
    });

    // Tapping Send commits the audio buffer once (duplicate tap while pending is ignored)
    await act(async () => {
      latestVoice.sendNow();
      latestVoice.sendNow();
    });
    assert.equal(
      activeClient.sent.filter((e) => e.type === "input_audio_buffer.commit").length,
      1,
      "manual sendNow must emit input_audio_buffer.commit once",
    );
    assert.equal(latestVoice.state, "thinking");

    // Empty buffer error returns cleanly to listening with zero error banner
    await act(async () => {
      activeClient.emitEvent({
        type: "error",
        error: { code: "input_audio_buffer_commit_empty", message: "Buffer too small" },
      });
    });
    assert.equal(latestVoice.state, "listening");
    assert.equal(latestVoice.error, null);

    // Next manual sendNow commits, transcription passes strict gate -> response.create
    activeClient.sent.length = 0;
    await act(async () => { latestVoice.sendNow(); });
    assert.equal(activeClient.sent.filter((e) => e.type === "input_audio_buffer.commit").length, 1);
    await act(async () => {
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_manual_1",
        transcript: "Check the staging status",
        logprobs: [{ logprob: -0.08 }],
      });
    });
    assert.equal(activeClient.sent.filter((e) => e.type === "response.create").length, 1);
    await act(async () => {
      activeClient.emitEvent({ type: "response.done", response: { id: "resp_manual_1" } });
    });

    // Muted in manual mode -> sendNow is a clean no-op
    activeClient.sent.length = 0;
    await act(async () => { latestVoice.toggleMute(); });
    assert.equal(latestVoice.muted, true);
    await act(async () => { latestVoice.sendNow(); });
    assert.equal(activeClient.sent.filter((e) => e.type === "input_audio_buffer.commit").length, 0);
  } finally {
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});

test("PR #546 Advisor R1: Manual mode clears playback echo & confirms pending decision via sendNow, clears on Manual->Normal switch, and explicit Stop flushes deferred voiceBargeIn=false turn", async () => {
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  win.localStorage.setItem(
    "fg:voice:prefs:v1",
    JSON.stringify({
      mode: "live",
      cadence: "manual",
      liveSensitivity: "headset",
      voiceBargeIn: false,
    }),
  );

  const resolveCalls: Array<{ url: string; body: unknown }> = [];
  let activeClient!: {
    sent: Array<Record<string, unknown>>;
    emitEvent: (ev: Record<string, unknown>) => void;
    close: () => void;
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;

    if (url.endsWith("/api/voice/realtime/session") && method === "POST") {
      return Response.json({
        sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n",
        callId: "rtc_advisor_r1_manual",
        maxDurationMs: 900_000,
        model: "gpt-realtime-2.1-mini",
        voice: "marin",
      });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "DELETE") {
      return Response.json({ ok: true, hungUp: true });
    }
    if (url.includes("/api/orchestrator/decisions?") && method === "GET") {
      return Response.json({
        items: [
          {
            id: "dec_manual_1",
            seq: 19,
            threadId: "t_manual_r1",
            userId: 7,
            title: "Ship release now?",
            problem: "Pick release timing",
            options: [{ label: "Ship now" }, { label: "Wait until morning" }],
            recommendedIndex: 0,
            priority: "normal",
            reversibility: "reversible",
            status: "pending",
            canRespond: true,
            awaitingOrchestrator: false,
            snoozed: false,
            kind: "choice",
            steps: [],
            evidence: [],
          },
        ],
      });
    }
    if (url.includes("/api/orchestrator/decisions/dec_manual_1/resolve") && method === "POST") {
      resolveCalls.push({ url, body });
      return Response.json({ ok: true, detached: false, delivered: true, pendingClientDelivery: false });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  }) as typeof fetch;

  const liveConnectWebRtc: Parameters<typeof useVoiceMode>[0]["liveConnectWebRtc"] = async (opts) => {
    const answer = await opts.sdpExchange("v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n", new AbortController().signal);
    const sent: Array<Record<string, unknown>> = [];
    let closed = false;
    activeClient = {
      sent,
      emitEvent: (ev) => opts.onEvent?.(ev),
      close: () => { closed = true; },
    };
    return {
      send: (ev) => {
        if (closed) return false;
        sent.push(ev);
        return true;
      },
      setTrack: async () => {},
      close: () => { closed = true; },
      getState: () => (closed ? "closed" : "connected"),
      callId: answer.callId ?? null,
      maxDurationMs: answer.maxDurationMs ?? null,
    };
  };

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let latestVoice!: ComposerVoice;

  try {
    await act(async () => {
      root.render(
        React.createElement(VoiceHarness, {
          threadId: "t_manual_r1",
          agentName: "Aria",
          isChatActive: false,
          assistantMessages: [],
          onSubmitMessage: () => {},
          liveConnectWebRtc,
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });

    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);

    // 1. Live Manual mode: proposal read-back stops -> emits input_audio_buffer.clear, then sendNow() + "yes" (with ZERO speech_started events!) confirms pending decision!
    await act(async () => {
      activeClient.emitEvent({
        type: "response.function_call_arguments.done",
        call_id: "call_manual_dec",
        name: "resolve_decision",
        arguments: JSON.stringify({ decisionId: "dec_manual_1", chosenIndex: 0 }),
      });
    });
    await flushTicks(4);
    assert.equal(latestVoice.pendingDecision?.decisionId, "dec_manual_1");

    activeClient.sent.length = 0;
    await act(async () => {
      activeClient.emitEvent({ type: "response.created", response: { id: "resp_manual_prop", metadata: { kind: "decision_proposal" } } });
      activeClient.emitEvent({ type: "output_audio_buffer.started", item_id: "item_prop_m1", response_id: "resp_manual_prop" });
      activeClient.emitEvent({ type: "output_audio_buffer.stopped", response_id: "resp_manual_prop" });
      activeClient.emitEvent({ type: "response.done", response: { id: "resp_manual_prop" } });
    });
    assert.ok(
      activeClient.sent.some((e) => e.type === "input_audio_buffer.clear"),
      "output_audio_buffer.stopped in Manual mode must emit input_audio_buffer.clear to wipe playback echo",
    );
    assert.ok(latestVoice.pendingDecision?.proposalReadyAt !== null);

    // Tap Send with no speech_started event at all -> input_audio_buffer.committed maps item_id to post-readback window start -> confirms decision!
    activeClient.sent.length = 0;
    await act(async () => { latestVoice.sendNow(); });
    assert.equal(activeClient.sent.filter((e) => e.type === "input_audio_buffer.commit").length, 1);

    await act(async () => {
      activeClient.emitEvent({ type: "input_audio_buffer.committed", item_id: "item_manual_yes" });
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_manual_yes",
        transcript: "yes",
        logprobs: [{ logprob: -0.05 }],
      });
    });
    await flushTicks(4);
    assert.equal(resolveCalls.length, 1, "Manual-mode 'yes' via sendNow() must resolve pending decision cleanly");
    assert.deepEqual(resolveCalls[0].body, { chosenIndex: 0, via: "voice", clientDelivery: false });
    assert.equal(latestVoice.pendingDecision, null);

    // Manual Stop during playback in Manual mode also emits input_audio_buffer.clear
    await act(async () => {
      activeClient.emitEvent({ type: "response.done", response: { id: "resp_bg_confirm" } });
    });
    activeClient.sent.length = 0;
    await act(async () => {
      activeClient.emitEvent({ type: "response.created", response: { id: "resp_m_stop" } });
      activeClient.emitEvent({ type: "response.output_item.added", item: { type: "message", id: "item_m_stop" } });
      activeClient.emitEvent({ type: "output_audio_buffer.started", item_id: "item_m_stop" });
    });
    await act(async () => { latestVoice.bargeIn(); });
    assert.ok(
      activeClient.sent.some((e) => e.type === "input_audio_buffer.clear"),
      "explicit Stop in Manual mode must clear input_audio_buffer",
    );
    await act(async () => {
      activeClient.emitEvent({ type: "response.done", response: { id: "resp_m_stop" } });
    });

    // 2. Switching Manual -> Normal mid-call emits input_audio_buffer.clear BEFORE session.update!
    activeClient.sent.length = 0;
    await act(async () => { latestVoice.updatePrefs({ cadence: "normal" }); });
    await flushTicks(2);
    const clearIdx = activeClient.sent.findIndex((e) => e.type === "input_audio_buffer.clear");
    const updateIdx = activeClient.sent.findIndex((e) => e.type === "session.update");
    assert.ok(clearIdx >= 0, "Manual -> Normal must emit input_audio_buffer.clear");
    assert.ok(updateIdx > clearIdx, "input_audio_buffer.clear must precede session.update on Manual -> Normal switch");

    // 3. With voiceBargeIn: false, tapping explicit Stop while a deferred user turn is queued flushes response.create instead of dropping it!
    activeClient.sent.length = 0;
    await act(async () => {
      activeClient.emitEvent({ type: "response.created", response: { id: "resp_deferred_base" } });
      activeClient.emitEvent({ type: "response.output_item.added", item: { type: "message", id: "item_def_1" } });
      activeClient.emitEvent({ type: "output_audio_buffer.started", item_id: "item_def_1" });
    });
    assert.equal(latestVoice.state, "speaking");

    // User finishes a real turn while assistant is playing and voiceBargeIn === false -> queued as deferred turn (no auto barge-in)
    await act(async () => {
      activeClient.emitEvent({ type: "input_audio_buffer.speech_started", item_id: "item_def_user" });
      activeClient.emitEvent({ type: "input_audio_buffer.speech_stopped" });
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_def_user",
        transcript: "Actually check the database migration instead",
        logprobs: [{ logprob: -0.04 }],
      });
    });
    assert.equal(activeClient.sent.some((e) => e.type === "response.cancel"), false);
    assert.equal(activeClient.sent.some((e) => e.type === "response.create"), false);

    // User taps explicit Stop -> cancels playback, stays thinking, and dispatches response.create once cancelled response finishes!
    await act(async () => { latestVoice.bargeIn(); });
    assert.ok(activeClient.sent.some((e) => e.type === "response.cancel"));
    assert.equal(latestVoice.state, "thinking");
    await act(async () => {
      activeClient.emitEvent({ type: "response.done", response: { id: "resp_deferred_base" } });
    });
    assert.equal(
      activeClient.sent.filter((e) => e.type === "response.create").length,
      1,
      "explicit Stop with a deferred voiceBargeIn=false turn must flush response.create instead of dropping the turn",
    );
  } finally {
    win.localStorage.clear();
    await act(async () => { latestVoice.stop(); root.unmount(); });
    container.remove();
  }
});

test("useVoiceMode start() in Ambient mode starts awake in Dictate and Live, then auto-sleeps to standby when idle", async (t) => {
  const resetClock = enableVoiceClock(t);
  win.localStorage.clear();
  fakeMicTrack.enabled = true;
  fakeMicByteValue = 128;

  const submitted: string[] = [];
  let liveConnects = 0;
  let activeClient!: {
    sent: Array<Record<string, unknown>>;
    emitEvent: (ev: Record<string, unknown>) => void;
    closed: boolean;
  };

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    if (url.endsWith("/api/transcribe")) {
      return Response.json({ text: "open the pull request list" });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "POST") {
      return Response.json({ sdp: "v=0\r\n", callId: "rtc_hook_awake", model: "gpt-realtime-2.1-mini", voice: "marin" });
    }
    if (url.endsWith("/api/voice/realtime/session") && method === "DELETE") {
      return Response.json({ ok: true });
    }
    return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { status: 200 });
  }) as typeof fetch;

  const liveConnectWebRtc: Parameters<typeof useVoiceMode>[0]["liveConnectWebRtc"] = async (opts) => {
    liveConnects += 1;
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

  function AwakeHookHarness({ onVoice }: { onVoice: (v: ComposerVoice) => void }) {
    const v = useVoiceMode({
      enabled: true,
      activeThreadId: "t_hook_awake",
      agentName: "Flint",
      assistantMessages: [],
      transcriptReady: true,
      isChatActive: false,
      ambientFollowUpMs: 140,
      liveAmbientIdleHangupMs: 160,
      liveConnectWebRtc,
      onSubmitMessage: (txt) => { submitted.push(txt); },
      initialCustomPresets: [],
    });
    onVoice(v);
    return null;
  }

  try {
    // 1. Ambient Dictate start(): starts awake, accepts unaddressed speech, and auto-sleeps if idle.
    win.localStorage.setItem(
      "fg:voice:prefs:v1",
      JSON.stringify({ mode: "dictate", ambientMode: true, cadence: "normal", earcons: false }),
    );
    await act(async () => { root.render(React.createElement(AwakeHookHarness, { onVoice: (v) => { latestVoice = v; } })); });
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    assert.equal(latestVoice.ambientStandby, false);
    assert.ok(latestVoice.ambientFollowUpRemainingSec > 0);

    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(6);
    assert.deepEqual(submitted, ["open the pull request list"]);

    await act(async () => { latestVoice.stop(); });
    await flushTicks(2);
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    assert.equal(latestVoice.ambientStandby, false);
    await advanceClock(t, act, 200);
    await flushTicks(3);
    assert.equal(latestVoice.ambientStandby, true);

    // 2. Ambient Live start(): connects awake immediately, then sleeps cleanly on idle or "pause".
    await act(async () => { latestVoice.stop(); });
    await flushTicks(2);
    await act(async () => { latestVoice.updatePrefs({ mode: "live" }); });
    await act(async () => { await latestVoice.start(); });
    await flushTicks(6);
    assert.equal(liveConnects, 1);
    assert.equal(latestVoice.liveConnected, true);
    assert.equal(latestVoice.ambientStandby, false);

    await advanceClock(t, act, 210);
    await flushTicks(4);
    assert.equal(latestVoice.liveConnected, false);
    assert.equal(latestVoice.ambientStandby, true);

    await act(async () => { latestVoice.wakeAmbient(); });
    await flushTicks(6);
    assert.equal(latestVoice.liveConnected, true);
    await act(async () => {
      activeClient.emitEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "i_hook_pause",
        transcript: "standby",
        logprobs: [{ logprob: -0.05 }],
      });
    });
    await flushTicks(4);
    assert.equal(latestVoice.liveConnected, false);
    assert.equal(latestVoice.ambientStandby, true);
  } finally {
    win.localStorage.clear();
    await act(async () => { latestVoice?.stop(); root.unmount(); });
    container.remove();
    resetClock();
  }
});
