// Unit & mounted hook/UI tests for GPT-Live 1.2 client-delegation protocol (lib/voice-gpt-live.ts),
// pricing & context-window gauge estimation (lib/voice-debug.ts), prefs normalization (lib/voice.ts),
// end-to-end useLiveVoice GPT-Live + screen-share switching, and VoiceOrbDock UI controls.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { JSDOM } from "jsdom";
import type * as GptLiveModule from "../lib/voice-gpt-live";
import type * as VoiceModule from "../lib/voice";
import type * as VoiceDebugModule from "../lib/voice-debug";
import type * as UseLiveVoiceModule from "../lib/use-live-voice";
import type * as VoiceOrbDockModule from "../components/voice-orb-dock";
import type { ConnectRealtimeWebRtcOptions, RealtimeWebRtcClient } from "../lib/webrtc-realtime";
import type { ComposerVoice } from "../lib/use-voice-mode";

register("./fixtures/tsx-loader.mjs", import.meta.url);

const gl: typeof GptLiveModule = await import("../lib/voice-gpt-live" + ".ts");
const voice: typeof VoiceModule = await import("../lib/voice" + ".ts");
const debug: typeof VoiceDebugModule = await import("../lib/voice-debug" + ".ts");

test("parseGptLiveServerEvent parses all verified GPT-Live 1.2 oai-events server messages", () => {
  assert.deepEqual(
    gl.parseGptLiveServerEvent({
      type: "session.started",
      session: { id: "live_abc", model: "gpt-live-1.2", audio: { output: { voice: "marin" } } },
    }),
    { kind: "session_started", sessionId: "live_abc", model: "gpt-live-1.2", voice: "marin" },
  );

  assert.deepEqual(
    gl.parseGptLiveServerEvent({
      type: "session.input_transcript.delta",
      delta: "Check the tests",
      start_ms: 100,
      end_ms: 520,
    }),
    { kind: "input_transcript_delta", delta: "Check the tests", startMs: 100, endMs: 520 },
  );

  assert.deepEqual(
    gl.parseGptLiveServerEvent({
      type: "session.output_transcript.delta",
      delta: "On it.",
      start_ms: 600,
      end_ms: 900,
    }),
    { kind: "output_transcript_delta", delta: "On it.", startMs: 600, endMs: 900 },
  );

  assert.deepEqual(
    gl.parseGptLiveServerEvent({
      type: "session.delegation.created",
      event_id: "ev_1",
      offset_ms: 1200,
      delegation: { id: "item_del_42", type: "delegation", target: "client" },
    }),
    {
      kind: "delegation_created",
      delegationId: "item_del_42",
      target: "client",
      offsetMs: 1200,
      explicitPrompt: null,
    },
  );

  assert.deepEqual(
    gl.parseGptLiveServerEvent({
      type: "session.usage.updated",
      usage: { seconds: 45 },
      context_window: { usage_ratio: 0.37 },
    }),
    {
      kind: "usage_updated",
      usage: { seconds: 45 },
      contextUsageRatio: 0.37,
    },
  );

  assert.deepEqual(
    gl.parseGptLiveServerEvent({
      type: "session.closed",
      reason: "close_requested",
      usage: { seconds: 60 },
    }),
    { kind: "session_closed", reason: "close_requested", usage: { seconds: 60 } },
  );

  assert.deepEqual(
    gl.parseGptLiveServerEvent({
      type: "error",
      error: { code: "invalid_request_error", message: "Bad payload", client_event_id: "evt_9" },
    }),
    { kind: "error", code: "invalid_request_error", message: "Bad payload", clientEventId: "evt_9" },
  );
});

test("client append builders enforce schema, null delegation_id for unsolicited updates, and 500-token char cap", () => {
  const withDelegation = gl.buildGptLiveCommentaryAppendEvent({
    delegationId: "item_del_42",
    content: "All 12 unit tests passed.",
    eventId: "c_1",
  });
  assert.deepEqual(withDelegation, {
    type: "session.commentary.append",
    event_id: "c_1",
    delegation_id: "item_del_42",
    content: "All 12 unit tests passed.",
  });

  const unsolicited = gl.buildGptLiveCommentaryAppendEvent({
    delegationId: null,
    content: "A new decision card arrived on screen.",
    eventId: "c_2",
  });
  assert.equal(unsolicited.delegation_id, null);

  const longText = "word ".repeat(600);
  const thinking = gl.buildGptLiveThinkingAppendEvent({
    delegationId: "item_del_42",
    content: longText,
    eventId: "t_1",
  });
  assert.equal(thinking.type, "session.thinking.append");
  assert.ok(String(thinking.content).length <= gl.GPT_LIVE_MAX_APPEND_CHARS);
  assert.ok(String(thinking.content).endsWith("…"));

  assert.deepEqual(gl.buildGptLiveCloseEvent(), { type: "session.close" });
});

test("GptLiveTranscriptBuffer rebuilds verbatim delegation requests from streaming transcript deltas", () => {
  const buf = new gl.GptLiveTranscriptBuffer();
  buf.appendDelta("user", "Run the ");
  buf.appendDelta("user", "voice tests in ");
  buf.appendDelta("user", "acme-app.");
  buf.appendDelta("assistant", "Sure, running them now.");

  const firstPrompt = buf.buildDelegationPrompt();
  assert.equal(firstPrompt, "Run the voice tests in acme-app.");

  // Subsequent turn with short referential confirmation pulls preceding assistant context
  buf.appendDelta("assistant", "Should I also open a PR against dev?");
  buf.appendDelta("user", "Yes, do that.");
  const secondPrompt = buf.buildDelegationPrompt();
  assert.ok(secondPrompt);
  assert.match(secondPrompt, /^Yes, do that\./);
  assert.match(secondPrompt, /Should I also open a PR against dev\?/);
});

test("GptLiveUsageTracker & estimateGptLiveUsage compute $0.05/min audio, $0.07/min audio+video, and context_window %", () => {
  const audioOnly = debug.estimateGptLiveUsage({
    audioOnlySeconds: 60,
    videoSeconds: 0,
    contextUsageRatio: 0.25,
    model: "gpt-live-1.2",
  });
  assert.equal(audioOnly.costUsd, 0.05);
  assert.equal(audioOnly.contextWindowPct, 25);
  assert.equal(audioOnly.contextUsedTokens, 32_000);
  assert.equal(audioOnly.contextLimitTokens, 128_000);

  const audioVideo = debug.estimateGptLiveUsage({
    audioOnlySeconds: 0,
    videoSeconds: 60,
    contextUsageRatio: 0.5,
    model: "gpt-live-1.2",
  });
  assert.equal(audioVideo.costUsd, 0.07);
  assert.equal(audioVideo.contextWindowPct, 50);

  // Mixed call: 60s audio-only ($0.05) + 60s sharing screen ($0.07) = $0.12 total
  const tracker = new gl.GptLiveUsageTracker("gpt-live-1.2");
  const step1 = tracker.applyUpdate({
    usage: { seconds: 60 },
    contextUsageRatio: 0.15,
    screenSharing: false,
  });
  assert.equal(step1.costUsd, 0.05);
  assert.equal(step1.contextWindowPct, 15);

  const step2 = tracker.applyUpdate({
    usage: { seconds: 120 },
    contextUsageRatio: 0.42,
    screenSharing: true,
  });
  assert.equal(step2.costUsd, 0.12);
  assert.equal(step2.audioOnlySeconds, 60);
  assert.equal(step2.videoSeconds, 60);
  assert.equal(step2.contextWindowPct, 42);
});

test("parseVoicePrefs normalizes liveEngine and screenShareFps with backwards-compatible defaults", () => {
  // Missing fields from older stored JSON default safely to realtime + 1 fps
  const legacy = voice.parseVoicePrefs(JSON.stringify({ mode: "live", cadence: "quick" }));
  assert.equal(legacy.liveEngine, "realtime");
  assert.equal(legacy.screenShareFps, 1);

  const valid = voice.parseVoicePrefs(
    JSON.stringify({ mode: "live", liveEngine: "gpt-live", screenShareFps: 0.2, voiceOverride: "gleam" }),
  );
  assert.equal(valid.liveEngine, "gpt-live");
  assert.equal(valid.screenShareFps, 0.2);
  assert.equal(valid.voiceOverride, "gleam");

  const invalid = voice.parseVoicePrefs(
    JSON.stringify({ liveEngine: "unknown-engine", screenShareFps: 99 }),
  );
  assert.equal(invalid.liveEngine, "realtime");
  assert.equal(invalid.screenShareFps, 1);

  assert.equal(voice.normalizeVoiceLiveEngine("gpt-live"), "gpt-live");
  assert.equal(voice.normalizeVoiceLiveEngine("anything-else"), "realtime");
  assert.equal(voice.normalizeScreenShareFps(2), 2);
  assert.equal(voice.normalizeScreenShareFps(0.2), 0.2);
  assert.equal(voice.normalizeScreenShareFps(5), 1);
});

// ---- Mounted jsdom + React tests for useLiveVoice (GPT-Live 1.2 + Share Screen) and VoiceOrbDock ----
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
  url: "http://127.0.0.1:3018/",
});
const win = dom.window;
const prevGlobals = {
  window: globalThis.window,
  document: globalThis.document,
  navigator: globalThis.navigator,
  HTMLElement: globalThis.HTMLElement,
  SVGElement: globalThis.SVGElement,
  Node: globalThis.Node,
  Event: globalThis.Event,
  MouseEvent: globalThis.MouseEvent,
  KeyboardEvent: globalThis.KeyboardEvent,
  requestAnimationFrame: globalThis.requestAnimationFrame,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
  IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT,
};

Object.assign(globalThis, {
  window: win,
  document: win.document,
  HTMLElement: win.HTMLElement,
  SVGElement: win.SVGElement,
  Node: win.Node,
  Event: win.Event,
  MouseEvent: win.MouseEvent,
  KeyboardEvent: win.KeyboardEvent,
  requestAnimationFrame: () => 1,
  cancelAnimationFrame: () => {},
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { value: win.navigator, configurable: true, writable: true });

const React = await import("react");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useLiveVoice } = (await import("../lib/use-live-voice" + ".ts")) as typeof UseLiveVoiceModule;
const { VoiceOrbDock } = (await import("../components/voice-orb-dock" + ".tsx")) as typeof VoiceOrbDockModule;

after(() => {
  Object.assign(globalThis, {
    window: prevGlobals.window,
    document: prevGlobals.document,
    HTMLElement: prevGlobals.HTMLElement,
    SVGElement: prevGlobals.SVGElement,
    Node: prevGlobals.Node,
    Event: prevGlobals.Event,
    MouseEvent: prevGlobals.MouseEvent,
    KeyboardEvent: prevGlobals.KeyboardEvent,
    requestAnimationFrame: prevGlobals.requestAnimationFrame,
    cancelAnimationFrame: prevGlobals.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: prevGlobals.IS_REACT_ACT_ENVIRONMENT,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: prevGlobals.navigator,
    configurable: true,
    writable: true,
  });
});

test("useLiveVoice runs full GPT-Live 1.2 client-delegation loop, usage/context gauges, screen-share upgrade, and clean close", async () => {
  const bus = debug.createVoiceDebugBus();
  const submittedPrompts: string[] = [];
  const fetchCalls: Array<{ url: string; method: string; body?: unknown }> = [];
  const webrtcConnections: Array<{
    opts: ConnectRealtimeWebRtcOptions;
    sent: Array<Record<string, unknown>>;
    videoTracks: Array<MediaStreamTrack | null>;
    closed: boolean;
  }> = [];

  const fakeFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    fetchCalls.push({ url, method, body });
    if (method === "DELETE") {
      return Response.json({ ok: true, hungUp: true });
    }
    if (url.includes("/api/voice/live/session")) {
      return Response.json({
        sdp: "v=0\r\nm=audio 9\r\nm=video 9\r\n",
        callId: "live_sess_test_1",
        sessionId: "live_sess_test_1",
        maxDurationMs: 900_000,
        model: "gpt-live-1.2",
        voice: "marin",
        hasVideo: true,
        quota: { usedSessions: 1, maxSessions: 200, usedLiveMinutes: 2, maxLiveMinutes: 120 },
        isOrchestratorThread: false,
      });
    }
    return Response.json({
      sdp: "v=0\r\nm=audio 9\r\n",
      callId: "rtc_sess_test_1",
      maxDurationMs: 900_000,
      model: "gpt-realtime-2.1-mini",
      voice: "marin",
      quota: { usedSessions: 1, maxSessions: 200, usedLiveMinutes: 2, maxLiveMinutes: 120 },
      isOrchestratorThread: false,
    });
  }) as typeof fetch;

  const fakeConnectWebRtc = async (
    connOpts: ConnectRealtimeWebRtcOptions,
  ): Promise<RealtimeWebRtcClient> => {
    const exchange = await connOpts.sdpExchange("v=0\r\nm=audio 9\r\nm=video 9\r\n", new AbortController().signal);
    const rec = {
      opts: connOpts,
      sent: [] as Array<Record<string, unknown>>,
      videoTracks: [] as Array<MediaStreamTrack | null>,
      closed: false,
    };
    webrtcConnections.push(rec);
    return {
      send(ev) {
        rec.sent.push(ev);
        return true;
      },
      async setTrack() {},
      async setVideoTrack(track) {
        rec.videoTracks.push(track);
        return Boolean(connOpts.video?.enabled);
      },
      hasVideoTransceiver: () => Boolean(connOpts.video?.enabled),
      close() {
        rec.closed = true;
      },
      getState: () => (rec.closed ? "closed" : "connected"),
      callId: exchange.callId ?? null,
      maxDurationMs: exchange.maxDurationMs ?? null,
    };
  };

  let fakeVideoStopped = false;
  const fakeVideoTrack = {
    kind: "video",
    label: "Acme Dashboard",
    readyState: "live",
    stop() {
      fakeVideoStopped = true;
    },
  } as unknown as MediaStreamTrack;
  const fakeMicStream = {
    getAudioTracks: () => [{ kind: "audio", readyState: "live", enabled: true, stop() {} }],
  } as unknown as MediaStream;

  let controller: ReturnType<typeof useLiveVoice> | null = null;
  const setControllerRef = (next: ReturnType<typeof useLiveVoice>) => {
    controller = next;
  };
  const voiceThreadIdRef = { current: "thread_gpt_live" };
  const inputAnalyserRef = { current: null };
  const outputAnalyserRef = { current: null };

  type HarnessProps = {
    liveEngine: "realtime" | "gpt-live";
    assistantMessages: Array<{ id: string; text: string }>;
    isChatActive: boolean;
    pendingDecisionsCount: number;
    onController: (ctrl: ReturnType<typeof useLiveVoice>) => void;
  };

  function Harness(props: HarnessProps) {
    const ctrl = useLiveVoice({
      activeThreadId: "thread_gpt_live",
      voiceThreadIdRef,
      agentName: "Botley",
      assistantMessages: props.assistantMessages,
      isChatActive: props.isChatActive,
      pendingDecisionsCount: props.pendingDecisionsCount,
      liveEngine: props.liveEngine,
      screenShareFps: 1,
      earconsEnabled: false,
      onSubmitMessage: (text) => {
        submittedPrompts.push(text);
      },
      onStateChange: () => {},
      onCaptionChange: () => {},
      onErrorChange: () => {},
      onHeardSpeechChange: () => {},
      inputAnalyserRef,
      outputAnalyserRef,
      debugBus: bus,
      fetchImpl: fakeFetch,
      connectWebRtc: fakeConnectWebRtc,
      screenShareSupportedOverride: true,
      startScreenShareImpl: async () => ({
        ok: true,
        session: {
          stream: { getTracks: () => [fakeVideoTrack] } as unknown as MediaStream,
          track: fakeVideoTrack,
          label: "Acme Dashboard",
          getFps: () => 1,
          updateFps: async () => {},
          stop: () => {
            fakeVideoStopped = true;
          },
        },
      }),
    });
    React.useEffect(() => {
      props.onController(ctrl);
    });
    return null;
  }

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);

  try {
    // 1. Start on default Realtime engine, then click Share Screen -> seamlessly switches to GPT-Live 1.2!
    await act(async () => {
      root.render(
        React.createElement(Harness, {
          liveEngine: "realtime",
          assistantMessages: [],
          isChatActive: false,
          pendingDecisionsCount: 0,
          onController: setControllerRef,
        }),
      );
    });

    await act(async () => {
      const ok = await controller!.connect({
        threadId: "thread_gpt_live",
        stream: fakeMicStream,
        audioCtx: null,
      });
      assert.equal(ok, true);
    });
    assert.equal(controller!.activeLiveEngine, "realtime");
    assert.equal(fetchCalls[0].url, "/api/voice/realtime/session");

    await act(async () => {
      const shared = await controller!.startScreenShare();
      assert.equal(shared, true);
    });
    assert.equal(controller!.activeLiveEngine, "gpt-live");
    assert.equal(controller!.screenSharing, true);
    assert.equal(controller!.screenShareLabel, "Acme Dashboard");
    assert.equal(webrtcConnections.length, 2);
    assert.equal(webrtcConnections[1].opts.video?.enabled, true);
    assert.equal(webrtcConnections[1].opts.video?.track, fakeVideoTrack);
    assert.ok(fetchCalls.some((c) => c.url === "/api/voice/live/session" && c.method === "POST"));

    const liveConn = webrtcConnections[1];

    // 2. Stream input transcript deltas + session.delegation.created -> submits verbatim turn to brain
    await act(async () => {
      liveConn.opts.onEvent?.({
        type: "session.started",
        session: { id: "live_sess_test_1", model: "gpt-live-1.2", audio: { output: { voice: "marin" } } },
      });
      liveConn.opts.onEvent?.({ type: "session.input_transcript.delta", delta: "Check why the " });
      liveConn.opts.onEvent?.({ type: "session.input_transcript.delta", delta: "chart is blank." });
      liveConn.opts.onEvent?.({
        type: "session.delegation.created",
        offset_ms: 1400,
        delegation: { id: "del_99", type: "delegation", target: "client" },
      });
    });

    assert.equal(controller!.liveUserTranscript, "Check why the chart is blank.");
    assert.deepEqual(submittedPrompts, ["Check why the chart is blank."]);

    // 3. Brain starts working and then finishes -> sends session.commentary.append with delegation_id: "del_99"
    await act(async () => {
      root.render(
        React.createElement(Harness, {
          liveEngine: "realtime",
          assistantMessages: [],
          isChatActive: true,
          pendingDecisionsCount: 0,
          onController: setControllerRef,
        }),
      );
    });
    await act(async () => {
      root.render(
        React.createElement(Harness, {
          liveEngine: "realtime",
          assistantMessages: [{ id: "m1", text: "The API query missed the date filter; fixed in chart.ts." }],
          isChatActive: false,
          pendingDecisionsCount: 0,
          onController: setControllerRef,
        }),
      );
    });

    const commentaryForDelegation = liveConn.sent.find(
      (ev) => ev.type === "session.commentary.append" && ev.delegation_id === "del_99",
    );
    assert.ok(commentaryForDelegation, "expected session.commentary.append with matching delegation_id");
    assert.match(String(commentaryForDelegation!.content), /date filter/);

    // 4. Unsolicited decision card -> sends session.commentary.append with delegation_id: null
    await act(async () => {
      root.render(
        React.createElement(Harness, {
          liveEngine: "realtime",
          assistantMessages: [{ id: "m1", text: "The API query missed the date filter; fixed in chart.ts." }],
          isChatActive: false,
          pendingDecisionsCount: 1,
          onController: setControllerRef,
        }),
      );
    });
    const unsolicitedCommentary = liveConn.sent.find(
      (ev) => ev.type === "session.commentary.append" && ev.delegation_id === null,
    );
    assert.ok(unsolicitedCommentary, "expected unsolicited background commentary with delegation_id: null");

    // 5. session.usage.updated updates debugBus sessionCostUsd ($0.07/min while sharing video) & contextWindowPct
    await act(async () => {
      liveConn.opts.onEvent?.({
        type: "session.usage.updated",
        usage: { seconds: 60 },
        context_window: { usage_ratio: 0.34 },
      });
    });
    const snap = bus.getSnapshot();
    assert.equal(snap.sessionCostUsd, 0.07);
    assert.equal(snap.contextWindowPct, 34);
    assert.equal(snap.contextLimitTokens, 128_000);

    // 6. Stop sharing screen -> stops video track immediately, detaches via replaceTrack(null), notifies GPT-Live
    await act(async () => {
      await controller!.stopScreenShare();
    });
    assert.equal(controller!.screenSharing, false);
    assert.equal(fakeVideoStopped, true);
    assert.equal(liveConn.videoTracks[liveConn.videoTracks.length - 1], null);
    assert.ok(
      liveConn.sent.some(
        (ev) => ev.type === "session.thinking.append" && /stopped sharing their screen/i.test(String(ev.content)),
      ),
    );

    // 7. Disconnect -> sends session.close and DELETE /api/voice/live/session
    await act(async () => {
      controller!.disconnect();
    });
    assert.ok(liveConn.sent.some((ev) => ev.type === "session.close"));
    assert.ok(fetchCalls.some((c) => c.url === "/api/voice/live/session" && c.method === "DELETE"));
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

test("VoiceOrbDock renders Live engine selector, Screen FPS options, Share Screen toggle, and red Sharing pill", async () => {
  const updatedPatches: Array<Partial<VoiceModule.VoicePrefs>> = [];
  let stopClicks = 0;
  let toggleClicks = 0;

  const makeVoice = (overrides: Partial<ComposerVoice> = {}): ComposerVoice => ({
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
    liveEngine: "gpt-live",
    liveModel: "gpt-live-1.2",
    liveVoice: "marin",
    liveUserTranscript: "",
    liveAssistantTranscript: "",
    liveConnected: true,
    liveSuspended: false,
    pendingDecision: null,
    screenSharing: true,
    screenShareLabel: "Browser Tab",
    screenShareSupported: true,
    ambientSupported: true,
    ambientWakePhrase: "Botley",
    ambientStandby: false,
    ambientFollowUpRemainingSec: 0,
    ambientPendingUpdatesCount: 0,
    error: null,
    voiceThreadId: "t1",
    pausedAway: false,
    prefs: { ...voice.DEFAULT_VOICE_PREFS, mode: "live", liveEngine: "gpt-live", screenShareFps: 1 },
    updatePrefs: (patch) => {
      updatedPatches.push(patch);
    },
    inputAnalyserRef: { current: null },
    outputAnalyserRef: { current: null },
    debugBus: debug.createVoiceDebugBus(),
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
    toggleScreenShare: async () => {
      toggleClicks += 1;
    },
    stopScreenShare: async () => {
      stopClicks += 1;
    },
    ...overrides,
  });

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(React.createElement(VoiceOrbDock, { agentName: "Botley", voice: makeVoice() }));
    });

    // Red Sharing screen pill with one-click Stop button
    const pill = container.querySelector("[data-voice-screen-share-pill='true']");
    assert.ok(pill, "expected Sharing screen status pill");
    assert.match(pill!.textContent || "", /Sharing screen \(1 fps\)/);
    assert.match(pill!.textContent || "", /Browser Tab/);

    const pillStopBtn = pill!.querySelector("button[aria-label='Stop sharing screen']") as HTMLButtonElement | null;
    assert.ok(pillStopBtn);
    await act(async () => {
      pillStopBtn!.click();
    });
    assert.equal(stopClicks, 1);

    // Toolbar Share Screen toggle button
    const toolbarShareBtn = container.querySelector("button[aria-pressed='true'][aria-label='Stop sharing screen']") as HTMLButtonElement | null;
    assert.ok(toolbarShareBtn);
    await act(async () => {
      toolbarShareBtn!.click();
    });
    assert.equal(toggleClicks, 1);

    // Open Voice Settings popover and verify Live engine + Screen FPS selectors
    const settingsBtn = container.querySelector("button[aria-label='Voice settings']") as HTMLButtonElement | null;
    assert.ok(settingsBtn);
    await act(async () => {
      settingsBtn!.click();
    });

    const engineGroup = container.querySelector("[role='group'][aria-label='Live engine']");
    assert.ok(engineGroup, "expected Live engine selector group");
    assert.match(engineGroup!.textContent || "", /Realtime/);
    assert.match(engineGroup!.textContent || "", /GPT-Live 1\.2/);

    const fpsGroup = container.querySelector("[role='group'][aria-label='Screen FPS']");
    assert.ok(fpsGroup, "expected Screen FPS selector group");
    assert.match(fpsGroup!.textContent || "", /0\.2 fps/);
    assert.match(fpsGroup!.textContent || "", /~56m/);
    assert.match(fpsGroup!.textContent || "", /1 fps/);
    assert.match(fpsGroup!.textContent || "", /~20m/);
    assert.match(fpsGroup!.textContent || "", /2 fps/);
    assert.match(fpsGroup!.textContent || "", /~11m/);

    const fpsButtons = Array.from(fpsGroup!.querySelectorAll("button"));
    await act(async () => {
      fpsButtons[0].click();
    });
    assert.deepEqual(updatedPatches[updatedPatches.length - 1], { screenShareFps: 0.2 });
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

