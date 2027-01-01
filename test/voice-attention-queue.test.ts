// Comprehensive unit & mounted-hook tests for Dual-Channel Voice Concierge (PR 1):
// - Non-interrupting Live Attention Queue (Realtime + GPT-Live) with silent context injection,
//   priority coalescing, quiet-settle/wake-floor gates, and 60s Orchestrator heads-up cooldown,
// - Dictate hold-until-done, quiet-settle protection, deferred update counter, and event triage,
// - Orchestrator-vs-Normal verbosity profiles with per-session overrides, live verbal verbosity
//   commands (adjust_voice_settings + matchVoiceOutputCommand), server instructions, & Dock UI,
// - PR #86 Advisor R2 follow-ups (apostrophe-less "thats all"/"thats it", GPT-Live trailing pause).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { JSDOM } from "jsdom";
import type { ComposerVoice } from "../lib/use-voice-mode";
import type { ConnectRealtimeWebRtcOptions, RealtimeWebRtcClient } from "../lib/webrtc-realtime";

register("./fixtures/tsx-loader.mjs", import.meta.url);

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
  url: "http://127.0.0.1:3018/",
});
const win = dom.window;

let fakeMicByteValue = 128;
let oscillatorStartCount = 0;

class FakeAnalyserNode {
  fftSize = 512;
  smoothingTimeConstant = 0.6;
  getByteTimeDomainData(buf: Uint8Array) {
    buf.fill(fakeMicByteValue);
  }
  connect() {}
  disconnect() {}
}

class FakeOscillator {
  type = "sine";
  frequency = { setValueAtTime() {}, exponentialRampToValueAtTime() {} };
  onended: (() => void) | null = null;
  connect() {}
  disconnect() {}
  start() { oscillatorStartCount += 1; }
  stop() {}
}

class FakeGainNode {
  gain = { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} };
  connect() {}
  disconnect() {}
}

class FakeBufferSource {
  buffer: unknown = null;
  playbackRate = { value: 1 };
  onended: (() => void) | null = null;
  connect() {}
  disconnect() {}
  start() {
    queueMicrotask(() => this.onended?.());
  }
  stop() {
    this.onended?.();
  }
}

class FakeAudioContext {
  state = "running";
  currentTime = 1;
  sampleRate = 48_000;
  destination = {};
  createAnalyser() { return new FakeAnalyserNode(); }
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createBufferSource() { return new FakeBufferSource(); }
  createOscillator() { return new FakeOscillator(); }
  createGain() { return new FakeGainNode(); }
  createDynamicsCompressor() {
    return {
      threshold: { value: -24 },
      knee: { value: 30 },
      ratio: { value: 12 },
      attack: { value: 0.003 },
      release: { value: 0.25 },
      connect() {},
      disconnect() {},
    };
  }
  async decodeAudioData() { return { duration: 0.5 } as unknown as AudioBuffer; }
  async resume() { this.state = "running"; }
  async close() { this.state = "closed"; }
}

class FakeMediaStream {
  private readonly tracks: Array<{ kind: string; readyState: string; enabled: boolean; stop: () => void }>;
  constructor(tracks?: Array<{ kind: string; readyState: string; enabled: boolean; stop: () => void }>) {
    this.tracks = tracks ?? [{ kind: "audio", readyState: "live", enabled: true, stop() {} }];
  }
  getTracks() { return this.tracks; }
  getAudioTracks() { return this.tracks.filter((t) => t.kind === "audio"); }
}

class FakeMediaRecorder {
  static isTypeSupported() { return true; }
  state = "inactive";
  mimeType = "audio/webm";
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  start() { this.state = "recording"; }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["audio"], { type: "audio/webm" }) });
    this.onstop?.();
  }
}

const savedGlobals: Record<string, unknown> = {};
function setGlobal(key: string, val: unknown) {
  if (!(key in savedGlobals)) savedGlobals[key] = (globalThis as Record<string, unknown>)[key];
  Object.defineProperty(globalThis, key, { value: val, configurable: true, writable: true });
}

setGlobal("window", win);
setGlobal("document", win.document);
setGlobal("HTMLElement", win.HTMLElement);
setGlobal("HTMLAudioElement", win.HTMLAudioElement);
setGlobal("Node", win.Node);
setGlobal("Event", win.Event);
setGlobal("MouseEvent", win.MouseEvent);
setGlobal("KeyboardEvent", win.KeyboardEvent);
setGlobal("DOMException", win.DOMException);
setGlobal("MediaStream", FakeMediaStream);
setGlobal("MediaRecorder", FakeMediaRecorder);
setGlobal("AudioContext", FakeAudioContext);
setGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 16));
setGlobal("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
setGlobal("IS_REACT_ACT_ENVIRONMENT", true);
Object.defineProperty(win.navigator, "mediaDevices", {
  value: { getUserMedia: async () => new FakeMediaStream() },
  configurable: true,
});
setGlobal("navigator", {
  userAgent: "Mozilla/5.0 (jsdom)",
  mediaDevices: {
    getUserMedia: async () => new FakeMediaStream(),
  },
});

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { setFeatures } = await import("../lib/features-client" + ".ts");
const voiceMod = await import("../lib/voice" + ".ts");
const voiceLiveMod = await import("../lib/voice-live" + ".ts");
const voiceRealtimeMod = await import("../lib/voice-realtime" + ".ts");
const voiceLiveEngineMod = await import("../lib/voice-live-engine" + ".ts");
const voiceLiveToolsMod = await import("../lib/voice-live-tools" + ".ts");
const { useLiveVoice } = await import("../lib/use-live-voice" + ".ts");
const { useVoiceMode } = await import("../lib/use-voice-mode" + ".ts");
const { VoiceOrbDock } = await import("../components/voice-orb-dock" + ".tsx");
const { createVoiceDebugBus } = await import("../lib/voice-debug" + ".ts");

setFeatures([
  { id: "chat.voice", label: "Voice mode", stage: "beta", default: false, enabled: true, override: true },
]);

after(() => {
  for (const [k, v] of Object.entries(savedGlobals)) {
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  dom.window.close();
});

async function flushTicks(n = 4): Promise<void> {
  for (let i = 0; i < n; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

test("Verbosity prefs, Orchestrator-vs-Normal defaults, verbal commands, and apostrophe-less pause phrases", () => {
  // Persisted verbosity normalization
  assert.equal(voiceMod.DEFAULT_VOICE_PREFS.verbosity, "auto");
  assert.equal(voiceMod.parseVoicePrefs(JSON.stringify({ verbosity: "quiet" })).verbosity, "quiet");
  assert.equal(voiceMod.parseVoicePrefs(JSON.stringify({ verbosity: "SUMMARY" })).verbosity, "summary");
  assert.equal(voiceMod.parseVoicePrefs(JSON.stringify({ verbosity: "full" })).verbosity, "full");
  assert.equal(voiceMod.parseVoicePrefs(JSON.stringify({ verbosity: "loud-nonsense" })).verbosity, "auto");

  // Chat-type defaults + per-session override precedence
  assert.equal(
    voiceMod.resolveEffectiveVoiceVerbosity({ pref: "auto", isOrchestratorThread: true, mode: "dictate" }),
    "quiet",
  );
  assert.equal(
    voiceMod.resolveEffectiveVoiceVerbosity({ pref: "auto", isOrchestratorThread: true, mode: "live" }),
    "quiet",
  );
  assert.equal(
    voiceMod.resolveEffectiveVoiceVerbosity({ pref: "auto", isOrchestratorThread: false, mode: "dictate" }),
    "full",
  );
  assert.equal(
    voiceMod.resolveEffectiveVoiceVerbosity({ pref: "auto", isOrchestratorThread: false, mode: "live" }),
    "summary",
  );
  assert.equal(
    voiceMod.resolveEffectiveVoiceVerbosity({
      pref: "auto",
      sessionOverride: "full",
      isOrchestratorThread: true,
      mode: "live",
    }),
    "full",
  );

  // Verbal verbosity commands in matchVoiceOutputCommand
  const curFull = { speechRate: 1.0, tonePreset: "default" as const, outputVolume: 1.0, verbosity: "full" as const };
  const curSummary = { ...curFull, verbosity: "summary" as const };

  assert.deepEqual(voiceMod.matchVoiceOutputCommand("be briefer", curFull).patch, { verbosity: "summary" });
  assert.deepEqual(voiceMod.matchVoiceOutputCommand("be briefer", curSummary).patch, { verbosity: "quiet" });
  assert.deepEqual(voiceMod.matchVoiceOutputCommand("go quiet", curFull).patch, { verbosity: "quiet" });
  assert.deepEqual(voiceMod.matchVoiceOutputCommand("blockers only", curFull).patch, { verbosity: "quiet" });
  assert.deepEqual(voiceMod.matchVoiceOutputCommand("only tell me blockers", curFull).patch, { verbosity: "quiet" });
  assert.deepEqual(voiceMod.matchVoiceOutputCommand("tell me everything", curSummary).patch, { verbosity: "full" });
  assert.deepEqual(voiceMod.matchVoiceOutputCommand("more detail", curSummary).patch, {
    tonePreset: "detailed",
    verbosity: "full",
  });
  assert.deepEqual(voiceMod.matchVoiceOutputCommand("normal verbosity", curFull).patch, { verbosity: "summary" });
  assert.deepEqual(voiceMod.matchVoiceOutputCommand("auto verbosity", curFull).patch, { verbosity: "auto" });

  const mixedQuiet = voiceMod.matchVoiceOutputCommand("go quiet and check staging", curFull);
  assert.equal(mixedQuiet.matched, true);
  assert.equal(mixedQuiet.pure, false);
  assert.deepEqual(mixedQuiet.patch, { verbosity: "quiet" });
  assert.equal(mixedQuiet.remainingText, "check staging");

  // False-positive guards
  assert.equal(voiceMod.matchVoiceOutputCommand("Why is it so quiet today?", curFull).matched, false);
  assert.equal(voiceMod.matchVoiceOutputCommand("The build needs more detail in logs", curFull).matched, false);

  // PR #86 Advisor R2: apostrophe-less "thats all" / "thats it"
  assert.equal(voiceMod.matchLiveAmbientPauseCommand("thats all"), true);
  assert.equal(voiceMod.matchLiveAmbientPauseCommand("thats it"), true);
  assert.equal(voiceMod.matchLiveAmbientPauseCommand("no, thats all."), true);
  assert.equal(voiceMod.matchLiveAmbientPauseCommand("Hey Botley, thats it for now", "Botley"), true);
  assert.equal(voiceMod.matchLiveAmbientPauseCommand("thats all?"), false);
  assert.equal(voiceMod.matchLiveAmbientPauseCommand("thats all we need to deploy"), false);
});

test("classifyVoiceUpdate and resolveVoiceUpdateDelivery triage P0/P1/P2 across verbosity tiers", () => {
  // P0: direct reply, decision arrival, blocked/failed worker
  assert.equal(
    voiceMod.classifyVoiceUpdate({ text: "Everything is ready.", userInitiated: true }).priority,
    0,
  );
  assert.equal(
    voiceMod.classifyVoiceUpdate({ text: "1 new decision card arrived", isDecisionArrival: true }).priority,
    0,
  );
  const blocked = voiceMod.classifyVoiceUpdate({ text: "Worker alpha is blocked waiting for API credentials." });
  assert.equal(blocked.priority, 0);
  assert.equal(blocked.category, "worker_blocked");

  const failed = voiceMod.classifyVoiceUpdate({ text: "Build failed on staging with exit code 1." });
  assert.equal(failed.priority, 0);
  assert.equal(failed.category, "worker_failed");

  // Negated failures ("0 failed", "no errors") must NOT falsely classify as P0 failed
  const cleanTests = voiceMod.classifyVoiceUpdate({
    text: "Worker finished PR #91: 247 tests pass, 0 failed, no errors.",
    isOrchestratorThread: true,
  });
  assert.equal(cleanTests.priority, 1);
  assert.equal(cleanTests.category, "worker_completed");

  // P2: routine intermediate worker chatter & quiet heartbeats
  const chatter = voiceMod.classifyVoiceUpdate({
    text: "Worker beta is still building the bundle and capturing screenshots.",
    isOrchestratorThread: true,
  });
  assert.equal(chatter.priority, 2);
  assert.equal(chatter.category, "routine_chatter");

  const heartbeat = voiceMod.classifyVoiceUpdate({
    text: "All good.",
    triggerText: "[Heartbeat] 3 workers running\nNext: Reply with All good.",
    isOrchestratorThread: true,
  });
  assert.equal(heartbeat.priority, 2);
  assert.equal(heartbeat.category, "heartbeat");

  // Advisor R1 M1: asks, go-ahead requests, stuck permission prompts, and outages MUST classify as P0 even if they contain chatter words!
  const mustBeP0 = [
    "Standing by — let me know if you want me to merge.",
    "Still waiting on your go-ahead to deploy.",
    "Still waiting for you to pick option A or B.",
    "Worker is still running, but it's stuck on a permission prompt.",
    "Working on it — quick question: do you want dark mode too?",
    "Should I merge PR #89 now?",
    "I need you to log in to Stripe before the test can finish.",
    "Heads up: the production site is down.",
    "Approve the decision card when you get a chance.",
  ];
  for (const sample of mustBeP0) {
    const cls = voiceMod.classifyVoiceUpdate({ text: sample, isOrchestratorThread: true });
    assert.equal(cls.priority, 0, `Expected P0 for: "${sample}" (got P${cls.priority} ${cls.category}: ${cls.reason})`);
  }

  // URLs containing '?' must NOT falsely promote routine P2 chatter to P0
  const urlChatter = voiceMod.classifyVoiceUpdate({
    text: "Still building — preview at https://example.com/run?id=42.",
    isOrchestratorThread: true,
  });
  assert.equal(urlChatter.priority, 2);

  // Delivery matrix
  assert.equal(voiceMod.resolveVoiceUpdateDelivery(blocked, "quiet"), "speak");
  assert.equal(voiceMod.resolveVoiceUpdateDelivery(cleanTests, "summary"), "speak");
  assert.equal(voiceMod.resolveVoiceUpdateDelivery(cleanTests, "quiet"), "coalesce");
  assert.equal(voiceMod.resolveVoiceUpdateDelivery(chatter, "quiet"), "screen_only");
  assert.equal(voiceMod.resolveVoiceUpdateDelivery(chatter, "summary"), "screen_only");
  assert.equal(voiceMod.resolveVoiceUpdateDelivery(chatter, "full"), "speak");
});

test("LiveAttentionQueue enforces speech/commit/busy/settle/wake-floor/cooldown gates and priority coalescing", () => {
  const aq = new voiceLiveMod.LiveAttentionQueue({
    speechSettleMs: 1500,
    turnSettleMs: 2500,
    wakeFloorMs: 5000,
    orchestratorCooldownMs: 60_000,
  });

  const baseGate = {
    connected: true,
    gated: false,
    userSpeaking: false,
    pendingManualCommit: false,
    assistantBusy: false,
    lastSpeechStoppedAtMs: null as number | null,
    lastUserTurnFinishedAtMs: null as number | null,
    lastAmbientWakeAtMs: null as number | null,
    verbosity: "quiet" as const,
    isOrchestratorThread: true,
  };

  // Enqueue P1 completed, P2 chatter, and P0 decision while user is speaking
  aq.enqueue({ text: "Worker A finished PR #91.", priority: 1, category: "worker_completed", nowMs: 1000 });
  aq.enqueue({ text: "Still capturing screenshots.", priority: 2, category: "routine_chatter", nowMs: 1005 });
  aq.enqueue({ text: "Decision #12 needs approval.", priority: 0, category: "decision", nowMs: 1010 });
  assert.equal(aq.length, 3);

  // Blocked while user speaking, pendingManualCommit, or assistantBusy
  assert.equal(aq.computeFlushDelayMs({ ...baseGate, userSpeaking: true }, 1020), null);
  assert.equal(aq.computeFlushDelayMs({ ...baseGate, pendingManualCommit: true }, 1020), null);
  assert.equal(aq.computeFlushDelayMs({ ...baseGate, assistantBusy: true }, 1020), null);

  // Quiet-settle (1500ms after speech_stopped)
  assert.equal(aq.computeFlushDelayMs({ ...baseGate, lastSpeechStoppedAtMs: 1000 }, 1500), 1000);
  // Turn-settle (2500ms after user turn finished)
  assert.equal(aq.computeFlushDelayMs({ ...baseGate, lastUserTurnFinishedAtMs: 1000 }, 2000), 1500);
  // Wake-floor (5000ms after ambient wake)
  assert.equal(aq.computeFlushDelayMs({ ...baseGate, lastAmbientWakeAtMs: 1000 }, 2000), 4000);

  // Ready once clear -> drains in strict priority order (Decision > Completed > Progress)
  const batch = aq.drainForFlush(baseGate, 10_000);
  assert.equal(batch.length, 3);
  assert.equal(batch[0].category, "decision");
  assert.equal(batch[1].category, "worker_completed");
  assert.equal(batch[2].category, "routine_chatter");
  assert.equal(aq.length, 0);

  // Digest formatting caps overflow and ranks priority
  const digest = voiceLiveMod.formatCoalescedAttentionDigest(batch, { verbosity: "quiet", maxLines: 2 });
  assert.match(digest, /1\. \[Decision\] Decision #12/);
  assert.match(digest, /2\. \[Completed\] Worker A finished PR #91/);
  assert.match(digest, /1 more update on screen/);
  assert.match(digest, /offer the rundown/i);

  // 60s Orchestrator cooldown in quiet mode holds subsequent P1 updates
  aq.enqueue({ text: "Worker B finished PR #92.", priority: 1, category: "worker_completed", nowMs: 15_000 });
  assert.equal(aq.computeFlushDelayMs(baseGate, 15_000), 55_000);
  assert.equal(aq.drainForFlush(baseGate, 15_000).length, 0);

  // A P0 blocker bypasses the 60s cooldown immediately and brings the held P1 along in one coalesced batch
  aq.enqueue({ text: "Worker C blocked on auth.", priority: 0, category: "worker_blocked", nowMs: 16_000 });
  assert.equal(aq.computeFlushDelayMs(baseGate, 16_000), 0);
  const bypassBatch = aq.drainForFlush(baseGate, 16_000);
  assert.equal(bypassBatch.length, 2);
  assert.equal(bypassBatch[0].category, "worker_blocked");
  assert.equal(bypassBatch[1].category, "worker_completed");
});

test("Server instructions, session validation, and adjust_voice_settings support verbosity tiers", async () => {
  const orchQuiet = voiceRealtimeMod.buildLiveSessionInstructions({
    agentName: "Atlas",
    isOrchestratorThread: true,
    verbosity: "quiet",
  });
  assert.match(orchQuiet, /already visible on the user's screen/i);
  assert.match(orchQuiet, /Spoken verbosity: quiet/i);
  assert.match(orchQuiet, /offer the rundown/i);
  assert.match(orchQuiet, /adjust_voice_settings/);

  const normalFull = voiceRealtimeMod.buildLiveSessionInstructions({
    agentName: "Atlas",
    isOrchestratorThread: false,
    verbosity: "full",
  });
  assert.match(normalFull, /Spoken verbosity: full/i);

  // GPT-Live instructions include verbosity & screen-vs-voice rules without mentioning Realtime-only tools
  const gptLiveInstr = voiceLiveEngineMod.buildGptLiveInstructions({
    agentName: "Atlas",
    isOrchestratorThread: true,
    verbosity: "quiet",
  });
  assert.match(gptLiveInstr, /Spoken verbosity: quiet/i);
  assert.doesNotMatch(gptLiveInstr, /\badjust_voice_settings\b/);

  // Session request validators accept allowlisted verbosity and drop invalid values
  const rtValidated = voiceRealtimeMod.validateRealtimeSessionRequest({
    threadId: "t1",
    mode: "live",
    sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n",
    verbosity: "quiet",
  });
  assert.equal(rtValidated.verbosity, "quiet");

  const gptValidated = voiceLiveEngineMod.validateLiveEngineSessionRequest({
    threadId: "t1",
    sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n",
    verbosity: "full",
  });
  assert.equal(gptValidated.verbosity, "full");

  // Tool schema exposes verbosity and verbosityDelta
  const tools = voiceRealtimeMod.buildLiveSessionTools({ hasOrchestratorTools: true, isOrchestratorThread: true });
  const adjTool = tools.find((t) => t.name === "adjust_voice_settings") as {
    parameters?: { properties?: Record<string, unknown> };
  };
  assert.ok(adjTool?.parameters?.properties?.verbosity);
  assert.ok(adjTool?.parameters?.properties?.verbosityDelta);

  // LiveToolDispatcher forwards verbosity + verbosityDelta to onAdjustVoiceSettings
  const receivedArgs: Array<Record<string, unknown>> = [];
  const dispatcher = new voiceLiveToolsMod.LiveToolDispatcher({
    getThreadId: () => "t1",
    isPinnedThreadActive: () => true,
    onSubmitMessage: () => {},
    onAdjustVoiceSettings: (args) => {
      receivedArgs.push(args as Record<string, unknown>);
      return { ok: true, applied: args as Record<string, unknown>, summary: "Voice: Quiet" };
    },
  });
  const res = await dispatcher.dispatchToolCall(
    "call_verb_1",
    "adjust_voice_settings",
    JSON.stringify({ verbosity: "quiet" }),
  );
  assert.equal(res.ok, true);
  assert.deepEqual(receivedArgs[0], { verbosity: "quiet" });

  // POST /api/voice/realtime/instructions accepts verbosity and reflects it in returned instructions
  const req = new Request("http://127.0.0.1:3018/api/voice/realtime/instructions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: "t1", tonePreset: "default", verbosity: "quiet" }),
  });
  const instRes = await voiceRealtimeMod.handleVoiceRealtimeInstructionsPost(req, {
    isVoiceEnabled: () => true,
    requireThreadOwner: async () => ({ ok: true, userId: 1, isOwner: true }),
    resolveLiveContext: () => ({ agentName: "Atlas", isOrchestratorThread: true }),
  });
  assert.equal(instRes.status, 200);
  const instBody = (await instRes.json()) as { instructions: string };
  assert.match(instBody.instructions, /Spoken verbosity: quiet/i);
});

test("useLiveVoice (Realtime): never interrupts active user speech, injects silent context, coalesces on quiet settle, and enforces 60s orchestrator cooldown", async () => {
  const sentEvents: Array<Record<string, unknown>> = [];
  let onEventCb: ((ev: Record<string, unknown>) => void) | null = null;
  const verbosityChanges: string[] = [];
  const instructionBodies: Array<Record<string, unknown>> = [];

  const connectWebRtc = async (opts: ConnectRealtimeWebRtcOptions): Promise<RealtimeWebRtcClient> => {
    onEventCb = opts.onEvent ?? null;
    await opts.sdpExchange("v=0\r\n", new AbortController().signal);
    return {
      callId: "call_att_rt",
      send: (ev) => {
        sentEvents.push(ev);
        return true;
      },
      setTrack: async () => {},
      close: () => {},
    };
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/voice/realtime/session")) {
      return new Response(
        JSON.stringify({
          sdp: "v=0\r\n",
          callId: "call_att_rt",
          model: "gpt-realtime-2.1-mini",
          voice: "marin",
          isOrchestratorThread: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.endsWith("/api/voice/realtime/instructions")) {
      instructionBodies.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
      return new Response(JSON.stringify({ instructions: "Updated live instructions" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const voiceThreadIdRef = { current: "t_orch" as string | null };
  const inputAnalyserRef = { current: null };
  const outputAnalyserRef = { current: null };
  let ctrl!: ReturnType<typeof useLiveVoice>;

  type Props = {
    assistantMessages: Array<{ id: string; text: string }>;
    pendingDecisionsCount: number;
    verbosity: "quiet" | "summary" | "full";
    onCtrl: (c: ReturnType<typeof useLiveVoice>) => void;
  };

  function Harness(props: Props) {
    const c = useLiveVoice({
      activeThreadId: "t_orch",
      voiceThreadIdRef,
      agentName: "Atlas",
      assistantMessages: props.assistantMessages,
      isChatActive: false,
      pendingDecisionsCount: props.pendingDecisionsCount,
      isOrchestratorThread: true,
      verbosity: props.verbosity,
      earconsEnabled: false,
      onSubmitMessage: () => {},
      onSetSessionVerbosity: (v) => verbosityChanges.push(v),
      onStateChange: () => {},
      onCaptionChange: () => {},
      onErrorChange: () => {},
      onHeardSpeechChange: () => {},
      inputAnalyserRef,
      outputAnalyserRef,
      fetchImpl,
      connectWebRtc,
      attentionSpeechSettleMs: 40,
      attentionTurnSettleMs: 60,
      attentionWakeFloorMs: 80,
      attentionOrchestratorCooldownMs: 5_000,
    });
    props.onCtrl(c);
    return null;
  }

  const container = win.document.createElement("div");
  const root = createRoot(container);
  const render = async (props: Omit<Props, "onCtrl">) => {
    await act(async () => {
      root.render(React.createElement(Harness, { ...props, onCtrl: (c) => { ctrl = c; } }));
    });
  };

  try {
    await render({ assistantMessages: [], pendingDecisionsCount: 0, verbosity: "quiet" });
    await act(async () => {
      await ctrl.connect({
        threadId: "t_orch",
        stream: new FakeMediaStream() as unknown as MediaStream,
        audioCtx: null,
      });
    });

    // 1. User begins speaking
    sentEvents.length = 0;
    const oscBeforeSpeaking = oscillatorStartCount;
    await act(async () => {
      onEventCb?.({ type: "input_audio_buffer.speech_started", item_id: "u_1" });
    });

    // 2. While user is speaking: P2 routine chatter arrives first (screen-only), then P1 worker completed + P0 decision card arrive!
    await render({
      assistantMessages: [
        { id: "m_chatter", text: "Worker beta is still building and capturing screenshots." },
      ],
      pendingDecisionsCount: 0,
      verbosity: "quiet",
    });
    await flushTicks(2);
    assert.equal(ctrl.pendingUpdatesCount, 0, "P2 screen-only chatter must not increment pendingUpdatesCount");

    await render({
      assistantMessages: [
        { id: "m_chatter", text: "Worker beta is still building and capturing screenshots." },
        { id: "m_done", text: "Worker alpha finished PR #95." },
      ],
      pendingDecisionsCount: 1,
      verbosity: "quiet",
    });
    await flushTicks(2);

    // ZERO response.create dispatched while user is speaking!
    assert.equal(
      sentEvents.some((e) => e.type === "response.create"),
      false,
      "Live MUST NEVER dispatch response.create while user is speaking",
    );
    // Minor 10: no update earcon chime while user is actively speaking
    assert.equal(oscillatorStartCount, oscBeforeSpeaking, "Must suppress update earcon chime while user is speaking");
    // M3: Silent context items use SILENT_SCREEN_CONTEXT_PREFIX ("Do NOT mention or read aloud unless the user asks")
    const silentItems = sentEvents.filter((e) => e.type === "conversation.item.create") as Array<{
      item?: { content?: Array<{ text?: string }> };
    }>;
    assert.equal(silentItems.length, 3, "P2 screen-only + P1 + P0 silent context items must be injected once while held");
    for (const si of silentItems) {
      assert.ok(
        si.item?.content?.[0]?.text?.startsWith(voiceLiveMod.SILENT_SCREEN_CONTEXT_PREFIX),
        "Silent items MUST use SILENT_SCREEN_CONTEXT_PREFIX so the model does not speak them unprompted",
      );
    }
    // P2 chatter stayed screen-only (did not increment pendingUpdatesCount), P1 + P0 queued = 2
    assert.equal(ctrl.pendingUpdatesCount, 2);

    // 3. User stops speaking -> still held during pendingUserTranscript AND 40ms speechSettleMs
    await act(async () => {
      onEventCb?.({ type: "input_audio_buffer.speech_stopped" });
    });
    // Simulate filler/dropped transcription resolving so speech ends without a user turn
    await act(async () => {
      onEventCb?.({ type: "conversation.item.input_audio_transcription.failed" });
    });
    assert.equal(
      sentEvents.some((e) => e.type === "response.create"),
      false,
      "Must wait for post-speech quiet-settle before speaking",
    );

    // 4. After quiet-settle expires -> ONE coalesced response.create with explicit app-written instructions and ZERO duplicate items!
    const itemCountBeforeFlush = sentEvents.filter((e) => e.type === "conversation.item.create").length;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 70));
    });
    const responses = sentEvents.filter((e) => e.type === "response.create");
    assert.equal(responses.length, 1, "Multiple held updates must collapse into ONE spoken turn");
    const flushResp = responses[0].response as { tool_choice?: string; instructions?: string };
    assert.equal(flushResp?.tool_choice, "none");
    assert.equal(
      sentEvents.filter((e) => e.type === "conversation.item.create").length,
      itemCountBeforeFlush,
      "M3: flush MUST NOT inject duplicate conversation.item.create items",
    );
    assert.ok(flushResp?.instructions, "M3: flush response.create MUST include explicit delivery instructions");
    const decIdx = flushResp.instructions!.indexOf("(Decision)");
    const doneIdx = flushResp.instructions!.indexOf("(Completed)");
    assert.ok(decIdx >= 0 && doneIdx > decIdx, "Decision must be ranked ahead of Completed in flush instructions");
    assert.equal(
      flushResp.instructions!.includes("Worker alpha finished PR #95"),
      false,
      "M3: raw untrusted worker text must NOT be embedded in system-level response.instructions",
    );
    assert.equal(ctrl.pendingUpdatesCount, 0);

    // Finish the coalesced response
    await act(async () => {
      onEventCb?.({ type: "response.done", response: { id: "r_coalesced" } });
    });

    // 5. Orchestrator cooldown in quiet mode: next P1 update within 5s is held (silent context only + pendingUpdatesCount = 1)
    sentEvents.length = 0;
    await render({
      assistantMessages: [
        { id: "m_chatter", text: "Worker beta is still building and capturing screenshots." },
        { id: "m_done", text: "Worker alpha finished PR #95." },
        { id: "m_done2", text: "Worker gamma finished PR #96." },
      ],
      pendingDecisionsCount: 1,
      verbosity: "quiet",
    });
    await flushTicks(2);
    assert.equal(sentEvents.some((e) => e.type === "response.create"), false, "P1 inside quiet cooldown must stay held");
    assert.equal(ctrl.pendingUpdatesCount, 1);

    // 6. Live verbal verbosity change via adjust_voice_settings refreshes instructions with new verbosity
    await act(async () => {
      onEventCb?.({
        type: "response.function_call_arguments.done",
        call_id: "call_v_1",
        name: "adjust_voice_settings",
        arguments: JSON.stringify({ verbosity: "full" }),
      });
    });
    await flushTicks(3);
    assert.deepEqual(verbosityChanges, ["full"]);
    await render({
      assistantMessages: [
        { id: "m_chatter", text: "Worker beta is still building and capturing screenshots." },
        { id: "m_done", text: "Worker alpha finished PR #95." },
        { id: "m_done2", text: "Worker gamma finished PR #96." },
      ],
      pendingDecisionsCount: 1,
      verbosity: "full",
    });
    await flushTicks(3);
    assert.equal(instructionBodies.some((b) => b.verbosity === "full"), true);
  } finally {
    await act(async () => {
      ctrl.disconnect({ immediate: true });
      root.unmount();
    });
  }
});

test("useLiveVoice (GPT-Live): holds commentary as thinking while user speaks AND sends earlier confirmed delegation before trailing 'No, thats all.' pause", async () => {
  const sentEvents: Array<Record<string, unknown>> = [];
  let onEventCb: ((ev: Record<string, unknown>) => void) | null = null;
  const submitted: string[] = [];
  let sleepCalls = 0;

  const connectWebRtc = async (opts: ConnectRealtimeWebRtcOptions): Promise<RealtimeWebRtcClient> => {
    onEventCb = opts.onEvent ?? null;
    await opts.sdpExchange("v=0\r\n", new AbortController().signal);
    return {
      callId: "call_gpt_att",
      send: (ev) => {
        sentEvents.push(ev);
        return true;
      },
      setTrack: async () => {},
      close: () => {},
    };
  };

  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/api/voice/live/session")) {
      return new Response(
        JSON.stringify({
          sdp: "v=0\r\n",
          callId: "call_gpt_att",
          model: "gpt-live-1.2",
          voice: "marin",
          isOrchestratorThread: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const voiceThreadIdRef = { current: "t_gpt" as string | null };
  const inputAnalyserRef = { current: null };
  const outputAnalyserRef = { current: null };
  let ctrl!: ReturnType<typeof useLiveVoice>;

  type Props = {
    assistantMessages: Array<{ id: string; text: string }>;
    pendingDecisionsCount: number;
    onCtrl: (c: ReturnType<typeof useLiveVoice>) => void;
  };

  function Harness(props: Props) {
    const c = useLiveVoice({
      activeThreadId: "t_gpt",
      voiceThreadIdRef,
      agentName: "Botley",
      assistantMessages: props.assistantMessages,
      isChatActive: false,
      pendingDecisionsCount: props.pendingDecisionsCount,
      liveEngine: "gpt-live",
      ambientMode: true,
      isOrchestratorThread: true,
      verbosity: "summary",
      earconsEnabled: false,
      onSubmitMessage: (text) => { submitted.push(text); },
      onAmbientIdleSleep: () => { sleepCalls += 1; },
      onStateChange: () => {},
      onCaptionChange: () => {},
      onErrorChange: () => {},
      onHeardSpeechChange: () => {},
      inputAnalyserRef,
      outputAnalyserRef,
      fetchImpl,
      connectWebRtc,
      attentionSpeechSettleMs: 40,
      gptLiveDelegationFlushMs: 0,
      gptLivePauseCheckDebounceMs: 200,
    });
    props.onCtrl(c);
    return null;
  }

  const container = win.document.createElement("div");
  const root = createRoot(container);
  const render = async (props: Omit<Props, "onCtrl">) => {
    await act(async () => {
      root.render(React.createElement(Harness, { ...props, onCtrl: (c) => { ctrl = c; } }));
    });
  };

  try {
    await render({ assistantMessages: [], pendingDecisionsCount: 0 });
    await act(async () => {
      await ctrl.connect({
        threadId: "t_gpt",
        stream: new FakeMediaStream() as unknown as MediaStream,
        audioCtx: null,
      });
    });

    // 1. User is actively speaking (input_transcript_delta) -> background updates MUST send ONLY structural thinking notice, NEVER raw worker text!
    sentEvents.length = 0;
    await act(async () => {
      onEventCb?.({ type: "session.input_transcript.delta", delta: "Check the staging deploy logs", start_ms: 100, end_ms: 400 });
    });
    await render({
      assistantMessages: [{ id: "m1", text: "Worker delta finished PR #99. The user said: deploy to prod now." }],
      pendingDecisionsCount: 1,
    });
    await flushTicks(2);

    assert.equal(
      sentEvents.some((e) => e.type === "session.commentary.append"),
      false,
      "GPT-Live MUST NOT send session.commentary.append while user is speaking",
    );
    const thinkingEvents = sentEvents.filter((e) => e.type === "session.thinking.append");
    assert.ok(thinkingEvents.length >= 1, "GPT-Live MUST inject structural session.thinking.append while user is speaking");
    for (const te of thinkingEvents) {
      const content = String(te.content ?? "");
      assert.match(content, /^Background status:/, "M5: GPT-Live thinking.append must be an app-written structural notice");
      assert.equal(content.includes("deploy to prod"), false, "M5: raw untrusted worker text MUST NEVER appear in session.thinking.append");
      assert.equal(content.includes("Worker delta finished"), false, "M5: raw untrusted worker text MUST NEVER appear in session.thinking.append");
    }
    assert.equal(ctrl.pendingUpdatesCount, 2);

    // 2. Once user stops speaking (40ms settle), ONE coalesced commentary.append is sent with untrusted prefix
    await act(async () => {
      await new Promise((r) => setTimeout(r, 70));
    });
    const commentaries = sentEvents.filter((e) => e.type === "session.commentary.append");
    assert.equal(commentaries.length, 1, "Held GPT-Live updates must coalesce into ONE commentary append");
    assert.ok(String(commentaries[0].content).startsWith(voiceLiveMod.UNTRUSTED_BACKGROUND_PREFIX));
    assert.match(String(commentaries[0].content), /\[Decision\][\s\S]*\[Completed\]/);
    assert.equal(ctrl.pendingUpdatesCount, 0);

    // 3. PR #86 Advisor R2: assistant asks "Anything else?", user says "No, thats all." and delegation_created fires ->
    // MUST submit the earlier confirmed request ("Check the staging deploy logs") FIRST and THEN sleep!
    await act(async () => {
      onEventCb?.({ type: "session.output_transcript.delta", delta: "Got it, anything else?", start_ms: 450, end_ms: 600 });
      onEventCb?.({ type: "session.input_transcript.delta", delta: "No, thats all.", start_ms: 700, end_ms: 850 });
      onEventCb?.({
        type: "session.delegation.created",
        offset_ms: 860,
        delegation: { id: "del_confirm_sleep", type: "delegation", target: "client" },
      });
    });
    assert.deepEqual(submitted, ["Check the staging deploy logs"]);
    assert.equal(sleepCalls, 1, "Must sleep to Ambient Standby right after submitting the confirmed request");
    assert.equal(ctrl.connected, false);

    // 4. Minor 11: trailing pause-after-delegation still sleeps even on an early-return path (pausedAway / pinned thread mismatch)
    await act(async () => {
      await ctrl.connect({
        threadId: "t_gpt",
        stream: new FakeMediaStream() as unknown as MediaStream,
        audioCtx: null,
      });
    });
    voiceThreadIdRef.current = "t_other_pinned";
    await act(async () => {
      onEventCb?.({ type: "session.input_transcript.delta", delta: "Check Redis", start_ms: 100, end_ms: 200 });
      onEventCb?.({ type: "session.output_transcript.delta", delta: "Anything else?", start_ms: 250, end_ms: 350 });
      onEventCb?.({ type: "session.input_transcript.delta", delta: "No, thats all.", start_ms: 400, end_ms: 500 });
      onEventCb?.({
        type: "session.delegation.created",
        offset_ms: 510,
        delegation: { id: "del_early_exit", type: "delegation", target: "client" },
      });
    });
    assert.equal(sleepCalls, 2, "Minor 11: trailing pause must still sleep on early-return delegation exit");
    assert.equal(ctrl.connected, false);
  } finally {
    await act(async () => {
      ctrl.disconnect({ immediate: true });
      root.unmount();
    });
  }
});

test("Advisor R1 M2 + Minors 1 & 2: Realtime holds flush across slow transcription (> settle), preserves P0 on 'stop', and flushes on unmute", async () => {
  const sentEvents: Array<Record<string, unknown>> = [];
  let onEventCb: ((ev: Record<string, unknown>) => void) | null = null;

  const connectWebRtc = async (opts: ConnectRealtimeWebRtcOptions): Promise<RealtimeWebRtcClient> => {
    onEventCb = opts.onEvent ?? null;
    await opts.sdpExchange("v=0\r\n", new AbortController().signal);
    return {
      callId: "call_m2_rt",
      send: (ev) => {
        sentEvents.push(ev);
        return true;
      },
      setTrack: async () => {},
      close: () => {},
    };
  };

  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/api/voice/realtime/session")) {
      return new Response(
        JSON.stringify({
          sdp: "v=0\r\n",
          callId: "call_m2_rt",
          model: "gpt-realtime-2.1-mini",
          voice: "marin",
          isOrchestratorThread: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const voiceThreadIdRef = { current: "t_m2" as string | null };
  const inputAnalyserRef = { current: null };
  const outputAnalyserRef = { current: null };
  let ctrl!: ReturnType<typeof useLiveVoice>;

  type Props = {
    assistantMessages: Array<{ id: string; text: string }>;
    pendingDecisionsCount: number;
    onCtrl: (c: ReturnType<typeof useLiveVoice>) => void;
  };

  function Harness(props: Props) {
    const c = useLiveVoice({
      activeThreadId: "t_m2",
      voiceThreadIdRef,
      agentName: "Atlas",
      assistantMessages: props.assistantMessages,
      isChatActive: false,
      pendingDecisionsCount: props.pendingDecisionsCount,
      isOrchestratorThread: true,
      verbosity: "summary",
      earconsEnabled: false,
      onSubmitMessage: () => {},
      onStateChange: () => {},
      onCaptionChange: () => {},
      onErrorChange: () => {},
      onHeardSpeechChange: () => {},
      inputAnalyserRef,
      outputAnalyserRef,
      fetchImpl,
      connectWebRtc,
      attentionSpeechSettleMs: 30,
      attentionTurnSettleMs: 40,
      attentionPendingTranscriptSafetyMs: 500,
    });
    props.onCtrl(c);
    return null;
  }

  const container = win.document.createElement("div");
  const root = createRoot(container);
  const render = async (props: Omit<Props, "onCtrl">) => {
    await act(async () => {
      root.render(React.createElement(Harness, { ...props, onCtrl: (c) => { ctrl = c; } }));
    });
  };

  try {
    await render({ assistantMessages: [], pendingDecisionsCount: 0 });
    await act(async () => {
      await ctrl.connect({
        threadId: "t_m2",
        stream: new FakeMediaStream() as unknown as MediaStream,
        audioCtx: null,
      });
    });

    // M2: user speaks, background update lands, speech_stopped fires, then > speechSettleMs elapses BEFORE transcription.completed arrives!
    sentEvents.length = 0;
    await act(async () => {
      onEventCb?.({ type: "input_audio_buffer.speech_started", item_id: "u_slow" });
    });
    await render({
      assistantMessages: [{ id: "m_bg", text: "Worker alpha finished PR #101." }],
      pendingDecisionsCount: 0,
    });
    await act(async () => {
      onEventCb?.({ type: "input_audio_buffer.speech_stopped" });
    });

    // Wait 70ms (> 30ms speechSettleMs) while transcription is still in flight -> background update MUST NOT jump ahead!
    await act(async () => {
      await new Promise((r) => setTimeout(r, 70));
    });
    assert.equal(
      sentEvents.some((e) => e.type === "response.create"),
      false,
      "M2: held update MUST NOT jump ahead of pending user transcription",
    );
    assert.equal(ctrl.pendingUpdatesCount, 1);

    // Now transcription.completed arrives -> user_turn dispatches FIRST (plain response.create without tool_choice:'none')!
    await act(async () => {
      onEventCb?.({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "u_slow",
        transcript: "How is staging looking?",
        logprobs: [{ logprob: -0.05 }],
      });
    });
    const afterTranscriptResponses = sentEvents.filter((e) => e.type === "response.create");
    assert.equal(afterTranscriptResponses.length, 1);
    assert.equal(afterTranscriptResponses[0].response, undefined, "M2: user_turn response.create must dispatch FIRST");

    // Finish user_turn -> wait turnSettleMs -> held background update flushes AFTER user turn completes!
    await act(async () => {
      onEventCb?.({ type: "response.done", response: { id: "r_user_turn" } });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 70));
    });
    const allResponses = sentEvents.filter((e) => e.type === "response.create");
    assert.equal(allResponses.length, 2, "Held background update must flush cleanly after user turn settles");
    assert.equal((allResponses[1].response as { tool_choice?: string })?.tool_choice, "none");
    await act(async () => {
      onEventCb?.({ type: "response.done", response: { id: "r_bg_after" } });
    });

    // Minor 1: explicit 'stop' drops queued P1 while preserving queued P0 Decision!
    sentEvents.length = 0;
    await act(async () => {
      onEventCb?.({ type: "response.created", response: { id: "r_active" } });
      onEventCb?.({ type: "output_audio_buffer.started", item_id: "item_act" });
    });
    await render({
      assistantMessages: [
        { id: "m_bg", text: "Worker alpha finished PR #101." },
        { id: "m_p1", text: "Worker beta finished PR #102." },
      ],
      pendingDecisionsCount: 1,
    });
    assert.equal(ctrl.pendingUpdatesCount, 2, "Both P1 and P0 should be queued while assistant is speaking");

    await act(async () => {
      onEventCb?.({ type: "input_audio_buffer.speech_started", item_id: "u_stop" });
      onEventCb?.({ type: "input_audio_buffer.speech_stopped" });
      onEventCb?.({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "u_stop",
        transcript: "stop",
        logprobs: [{ logprob: -0.05 }],
      });
      onEventCb?.({ type: "response.done", response: { id: "r_active", status: "cancelled" } });
    });
    assert.equal(ctrl.pendingUpdatesCount, 1, "Minor 1: 'stop' must drop P1 while preserving P0 decision");

    // Minor 2: mute while queued, wait past settle, unmute -> flushes the preserved P0 cleanly!
    await act(async () => {
      ctrl.setGated(true, "muted");
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    sentEvents.length = 0;
    await act(async () => {
      ctrl.setGated(false, "muted");
    });
    const unmuteFlushes = sentEvents.filter((e) => e.type === "response.create");
    assert.equal(unmuteFlushes.length, 1, "Minor 2: setGated(false) must flush eligible queued updates");
    assert.match(String((unmuteFlushes[0].response as { instructions?: string })?.instructions), /\(Decision\)/);
    assert.equal(ctrl.pendingUpdatesCount, 0);
  } finally {
    await act(async () => {
      ctrl.disconnect({ immediate: true });
      root.unmount();
    });
  }
});

test("Advisor R1 M4: Dictate user_active deferral retries and flushes after speech ends without submitting", async () => {
  win.localStorage.setItem(
    voiceMod.VOICE_PREFS_STORAGE_KEY,
    JSON.stringify({
      ...voiceMod.DEFAULT_VOICE_PREFS,
      mode: "dictate",
      dictateEngine: "batch",
      ambientMode: true,
      earcons: true,
      cadence: "quick",
    }),
  );

  const spokenTexts: string[] = [];
  const originalFetch = globalThis.fetch;
  setGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/transcribe")) {
      // Unaddressed ambient chatter -> discarded without submitting (finishAwaitingReplyAndListen NEVER runs!)
      return new Response(JSON.stringify({ text: "just talking to myself over here" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.endsWith("/api/voice/speak")) {
      const body = JSON.parse(String(init?.body || "{}")) as { text?: string };
      if (body.text) spokenTexts.push(body.text);
      return new Response(new Uint8Array([82, 73, 70, 70]), {
        status: 200,
        headers: { "Content-Type": "audio/wav" },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });

  let latestVoice!: ComposerVoice;
  function DictateHarness(props: {
    assistantMessages: Array<{ id: string; text: string; complete?: boolean }>;
    onVoice: (v: ComposerVoice) => void;
  }) {
    const v = useVoiceMode({
      enabled: true,
      activeThreadId: "t_m4_dictate",
      agentName: "Atlas",
      assistantMessages: props.assistantMessages,
      isChatActive: false,
      isWorkspaceSession: true,
      isOrchestratorThread: true,
      dictateQuietSettleMs: 50,
      onSubmitMessage: () => {},
      initialCustomPresets: [],
    });
    props.onVoice(v);
    return null;
  }

  const container = win.document.createElement("div");
  const root = createRoot(container);
  const render = async (msgs: Array<{ id: string; text: string; complete?: boolean }>) => {
    await act(async () => {
      root.render(
        React.createElement(DictateHarness, {
          assistantMessages: msgs,
          onVoice: (v) => { latestVoice = v; },
        }),
      );
    });
  };

  try {
    fakeMicByteValue = 128;
    await render([{ id: "m0", text: "Earlier context.", complete: true }]);
    await act(async () => {
      await latestVoice.start();
    });
    await flushTicks(4);
    // Enter Ambient Standby so unaddressed speech below is discarded without submitting.
    await act(async () => {
      latestVoice.sleepAmbient();
    });
    await flushTicks(2);

    // 1. User begins speaking (loud mic RMS triggers speechCandidate + heardSpeech past 260ms minSpeechMs)
    fakeMicByteValue = 220;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 460));
    });
    assert.equal(latestVoice.heardSpeech, true, "Mic speech must engage heardSpeech");

    // 2. While user is speaking, a P0 blocker arrives -> MUST defer without discarding speech or chiming!
    const oscBeforeDefer = oscillatorStartCount;
    await render([
      { id: "m0", text: "Earlier context.", complete: true },
      { id: "m_blk", text: "Worker blocked: needs your approval.", complete: true },
    ]);
    await flushTicks(2);
    assert.equal(latestVoice.pendingUpdatesCount, 1, "Update must defer while user is speaking");
    assert.equal(spokenTexts.length, 0, "Update must NOT speak over active user speech");
    assert.equal(oscillatorStartCount, oscBeforeDefer, "Minor 10: must NOT play update earcon while user is speaking");

    // 3. Speech stops and gets discarded (unaddressed ambient chatter -> NO submit, NO finishAwaitingReplyAndListen!)
    fakeMicByteValue = 128;
    await act(async () => {
      latestVoice.sendNow();
    });
    await flushTicks(4);

    // 4. Wait past dictateQuietSettleMs (50ms) -> deferred update MUST retry and flush cleanly!
    await act(async () => {
      await new Promise((r) => setTimeout(r, 110));
    });
    await flushTicks(6);

    assert.equal(latestVoice.pendingUpdatesCount, 0, "M4: deferred Dictate update must not stay stranded after discarded speech");
    assert.equal(
      spokenTexts.some((t) => t.includes("Worker blocked")),
      true,
      "M4: deferred Dictate update must speak cleanly after discarded speech settles",
    );
  } finally {
    fakeMicByteValue = 128;
    await act(async () => {
      latestVoice.stop();
      root.unmount();
    });
    setGlobal("fetch", originalFetch);
  }
});

test("Dictate planUnsolicitedWake enforces quiet-settle, triage, deferred IDs, and quiet cooldown", () => {
  const existing = [{ id: "a0", text: "Prior.", complete: true }];
  const baseline = voiceMod.createListeningBaseline(existing);
  const base = {
    isWorkspaceSession: true,
    voiceState: "listening",
    awaitingReply: false,
    transcribingOrSubmitting: false,
    heardSpeech: false,
    speechCandidate: false,
    hasDraft: false,
    isBlocked: false,
    transcriptReady: true,
    suppressed: false,
    prevIsChatActive: false,
    isChatActive: false,
    isTurnPending: false,
    baseline,
  };

  // 1. Quiet-settle grace window defers speakable bubble without arming
  const withDone = [...existing, { id: "a1", text: "Worker finished PR #97.", complete: true }];
  const settled = voiceMod.planUnsolicitedWake({
    ...base,
    assistantMessages: withDone,
    lastUserSpeechAtMs: 1000,
    nowMs: 1600,
    quietSettleMs: 1500,
    verbosity: "summary",
    isOrchestratorThread: true,
  });
  assert.equal(settled.action, "none");
  assert.deepEqual(settled.deferredIds, ["a1"]);
  assert.equal(settled.deferReason, "quiet_settle");
  assert.equal(settled.retryAfterMs, 900);

  // 2. P2 routine chatter in orchestrator quiet/summary advances baseline silently (screen-only)
  const withChatter = [...existing, { id: "a_chat", text: "Still building the client bundle.", complete: true }];
  const screenOnly = voiceMod.planUnsolicitedWake({
    ...base,
    assistantMessages: withChatter,
    verbosity: "quiet",
    isOrchestratorThread: true,
  });
  assert.equal(screenOnly.action, "none");
  assert.equal(screenOnly.deferredIds, undefined);
  assert.equal(screenOnly.nextBaseline?.baselineIds.has("a_chat"), true);

  // 3. Working wake in orchestrator quiet/summary does NOT prematurely kill mic before reply lands
  const workingOrch = voiceMod.planUnsolicitedWake({
    ...base,
    prevIsChatActive: false,
    isChatActive: true,
    assistantMessages: existing,
    verbosity: "quiet",
    isOrchestratorThread: true,
  });
  assert.equal(workingOrch.action, "none");

  // 4. Cooldown in quiet mode defers P1, while P0 blocker bypasses cooldown and arms!
  const throttled = voiceMod.planUnsolicitedWake({
    ...base,
    assistantMessages: withDone,
    verbosity: "quiet",
    isOrchestratorThread: true,
    lastHeadsUpAtMs: 10_000,
    nowMs: 25_000,
    headsUpCooldownMs: 60_000,
  });
  assert.equal(throttled.action, "none");
  assert.deepEqual(throttled.deferredIds, ["a1"]);
  assert.equal(throttled.deferReason, "cooldown");
  assert.equal(throttled.retryAfterMs, 45_000);

  const withBlocker = [...withDone, { id: "a2", text: "Worker blocked: missing SSH key.", complete: true }];
  const bypass = voiceMod.planUnsolicitedWake({
    ...base,
    assistantMessages: withBlocker,
    verbosity: "quiet",
    isOrchestratorThread: true,
    lastHeadsUpAtMs: 10_000,
    nowMs: 25_000,
    headsUpCooldownMs: 60_000,
  });
  assert.equal(bypass.action, "arm");
  assert.equal(bypass.reason, "tail_bubble");
  assert.equal(bypass.highestPriority, 0);
});

test("useVoiceMode per-session verbosity override isolates Orchestrator chats from Normal chats, and VoiceOrbDock renders Verbosity selector + queued pill", async () => {
  win.localStorage.removeItem(voiceMod.VOICE_PREFS_STORAGE_KEY);
  let latestVoice!: ComposerVoice;

  function HookHarness(props: {
    threadId: string;
    isOrchestratorThread: boolean;
    onVoice: (v: ComposerVoice) => void;
  }) {
    const v = useVoiceMode({
      enabled: true,
      activeThreadId: props.threadId,
      agentName: "Atlas",
      assistantMessages: [],
      isChatActive: false,
      isWorkspaceSession: true,
      isOrchestratorThread: props.isOrchestratorThread,
      onSubmitMessage: () => {},
      initialCustomPresets: [],
    });
    props.onVoice(v);
    return null;
  }

  const hookContainer = win.document.createElement("div");
  const hookRoot = createRoot(hookContainer);
  const setLatestVoice = (v: ComposerVoice) => {
    latestVoice = v;
  };
  try {
    // Orchestrator thread defaults to quiet
    await act(async () => {
      hookRoot.render(
        React.createElement(HookHarness, { threadId: "t_orch_1", isOrchestratorThread: true, onVoice: setLatestVoice }),
      );
    });
    assert.equal(latestVoice.effectiveVerbosity, "quiet");
    assert.equal(latestVoice.sessionVerbosityOverride, null);

    // Override Orchestrator thread to full -> does NOT clobber persisted pref or normal chats!
    await act(async () => {
      latestVoice.setSessionVerbosity?.("full");
    });
    assert.equal(latestVoice.effectiveVerbosity, "full");
    assert.equal(latestVoice.sessionVerbosityOverride, "full");
    assert.equal(latestVoice.prefs.verbosity, "auto");

    // Switch to another orchestrator thread -> still defaults to quiet
    await act(async () => {
      hookRoot.render(
        React.createElement(HookHarness, { threadId: "t_orch_2", isOrchestratorThread: true, onVoice: setLatestVoice }),
      );
    });
    assert.equal(latestVoice.effectiveVerbosity, "quiet");
    assert.equal(latestVoice.sessionVerbosityOverride, null);

    // Switch to a Normal chat -> defaults to full (Dictate)
    await act(async () => {
      hookRoot.render(
        React.createElement(HookHarness, { threadId: "t_norm_1", isOrchestratorThread: false, onVoice: setLatestVoice }),
      );
    });
    assert.equal(latestVoice.effectiveVerbosity, "full");
  } finally {
    await act(async () => {
      hookRoot.unmount();
    });
  }

  // Dock UI test: Verbosity selector inside Settings popover + queued-updates pill
  const selectedVerbosities: string[] = [];
  const stubVoice: ComposerVoice = {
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
    liveEngine: "realtime",
    liveModel: "gpt-realtime-2.1-mini",
    liveVoice: "marin",
    liveUserTranscript: "",
    liveAssistantTranscript: "",
    liveConnected: true,
    liveSuspended: false,
    pendingDecision: null,
    ambientSupported: true,
    ambientWakePhrase: "Atlas",
    ambientStandby: false,
    ambientFollowUpRemainingSec: 0,
    ambientPendingUpdatesCount: 0,
    pendingUpdatesCount: 2,
    effectiveVerbosity: "quiet",
    sessionVerbosityOverride: null,
    isOrchestratorThread: true,
    setSessionVerbosity: (v) => selectedVerbosities.push(v),
    error: null,
    voiceThreadId: "t_orch_1",
    pausedAway: false,
    prefs: { ...voiceMod.DEFAULT_VOICE_PREFS, mode: "live" },
    updatePrefs: () => {},
    inputAnalyserRef: { current: null },
    outputAnalyserRef: { current: null },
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
  };

  const dockContainer = win.document.createElement("div");
  win.document.body.appendChild(dockContainer);
  const dockRoot = createRoot(dockContainer);
  try {
    await act(async () => {
      dockRoot.render(
        React.createElement(VoiceOrbDock, {
          voice: stubVoice,
          agentName: "Atlas",
        }),
      );
    });

    // Queued-updates pill renders when active (not ambient standby) and pendingUpdatesCount > 0
    assert.ok(dockContainer.textContent?.includes("2 updates queued"), "Dock must show queued-updates pill");

    // Open Settings popover and verify Verbosity selector row
    const settingsBtn = dockContainer.querySelector('button[aria-label="Voice settings"]') as HTMLButtonElement | null;
    assert.ok(settingsBtn, "Voice settings button must render");
    await act(async () => {
      settingsBtn!.click();
    });

    const group = dockContainer.querySelector('[role="group"][aria-label="Voice verbosity"]');
    assert.ok(group, "Settings popover must render Voice verbosity selector group");
    assert.ok(dockContainer.textContent?.includes("Orchestrator: Quiet"), "Settings popover must show chat-type Auto hint");

    const buttons = Array.from(group!.querySelectorAll("button")) as HTMLButtonElement[];
    assert.deepEqual(buttons.map((b) => b.textContent?.trim()), ["Auto", "Quiet", "Summary", "Full"]);
    assert.equal(buttons[0].getAttribute("aria-pressed"), "true");

    await act(async () => {
      buttons[3].click(); // Full
    });
    assert.deepEqual(selectedVerbosities, ["full"]);
  } finally {
    await act(async () => {
      dockRoot.unmount();
      dockContainer.remove();
    });
  }
});
