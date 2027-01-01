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
import type * as UseVoiceModeModule from "../lib/use-voice-mode";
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
  assert.equal(gl.GPT_LIVE_MAX_APPEND_CHARS, 1_200);
  assert.ok(String(thinking.content).endsWith("…"));

  // Minor 4: long commentary splits into sequential appends <= 1,200 chars preserving trailing outcome
  const multiParagraph = `${"First finding details. ".repeat(120)}Final outcome: PR #63 is ready for review.`;
  const events = gl.buildGptLiveCommentaryAppendEvents({
    delegationId: "item_del_42",
    content: multiParagraph,
    eventIdPrefix: "chunk",
  });
  assert.ok(events.length >= 2 && events.length <= gl.GPT_LIVE_MAX_COMMENTARY_CHUNKS);
  for (const ev of events) {
    assert.equal(ev.type, "session.commentary.append");
    assert.equal(ev.delegation_id, "item_del_42");
    assert.ok(String(ev.content).length <= 1_200);
  }
  assert.match(String(events[events.length - 1].content), /Final outcome: PR #63 is ready for review\./);

  assert.deepEqual(gl.buildGptLiveCloseEvent(), { type: "session.close" });
});

test("Major 2: GptLiveTranscriptBuffer tracks char watermark so consecutive user delegations never re-submit text and empty returns null", () => {
  const buf = new gl.GptLiveTranscriptBuffer();
  buf.appendDelta("user", "Commit the changes", 1000, { startMs: 1000, endMs: 2000 });
  assert.equal(buf.buildDelegationPrompt({ offsetMs: 2100 }), "Commit the changes");

  // Advisor scenario: user continues talking with NO assistant turn in between -> D2 only gets the new slice!
  buf.appendDelta("user", " and push to origin", 2500, { startMs: 2500, endMs: 3600 });
  assert.equal(buf.buildDelegationPrompt({ offsetMs: 3700 }), "and push to origin");

  // D3 with NO new user speech MUST return null (never fall back to already-delegated text!)
  assert.equal(buf.buildDelegationPrompt({ offsetMs: 4200 }), null);

  // Subsequent turn with short referential confirmation pulls preceding assistant context into `prompt`
  // while keeping `userText` strictly limited to fresh user speech for Ambient wake-word gating.
  buf.appendDelta("assistant", "Done. Botley can also open a PR against dev?");
  buf.appendDelta("user", "Yes, do that.");
  const fourthPayload = buf.buildDelegationPayload();
  assert.ok(fourthPayload);
  assert.equal(fourthPayload.userText, "Yes, do that.");
  assert.ok(!fourthPayload.userText.includes("Botley"));
  assert.match(fourthPayload.prompt, /^Yes, do that\./);
  assert.match(fourthPayload.prompt, /Done\. Botley can also open a PR against dev\?/);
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

  // Minor 6: combined `seconds` + `standbySeconds` never double-counts standby at active rate
  const standbyTracker = new gl.GptLiveUsageTracker("gpt-live-1.2");
  const combined = standbyTracker.applyUpdate({
    usage: { seconds: 120, standbySeconds: 60 },
    contextUsageRatio: 0.1,
    screenSharing: false,
  });
  assert.equal(combined.audioOnlySeconds, 60);
  assert.equal(combined.standbySeconds, 60);
  assert.equal(combined.costUsd, 0.07); // 1m active audio ($0.05) + 1m standby ($0.02)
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
const { setFeatures } = await import("../lib/features-client" + ".ts");
const { useLiveVoice } = (await import("../lib/use-live-voice" + ".ts")) as typeof UseLiveVoiceModule;
const { useVoiceMode } = (await import("../lib/use-voice-mode" + ".ts")) as typeof UseVoiceModeModule;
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

test("Majors 1c, 2, 3 & Minors 1, 2, 5, 6: GPT-Live hook enforces maxDuration, offset_ms flush, Ambient wake gate, safe barge-in, graceful close, hasVideo check, in-flight guard, and FIFO delegations", async () => {
  const bus = debug.createVoiceDebugBus();
  const submittedPrompts: string[] = [];
  const errors: Array<string | null> = [];
  const captions: string[] = [];
  const states: string[] = [];
  let ambientWakeCalls = 0;
  let ambientFollowUpActive = false;
  const serverHasVideo = false;
  let serverMaxDurationMs = 900_000;
  let pickerCalls = 0;
  let resolveSecondPicker: (() => void) | null = null;
  let stoppedVideoTracks = 0;

  const conns: Array<{
    opts: ConnectRealtimeWebRtcOptions;
    sent: Array<Record<string, unknown>>;
    closed: boolean;
  }> = [];

  const fakeFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || "GET";
    if (method === "DELETE") return Response.json({ ok: true, hungUp: true });
    if (url.includes("/api/voice/live/session")) {
      return Response.json({
        sdp: serverHasVideo ? "v=0\r\nm=audio 9\r\nm=video 9\r\n" : "v=0\r\nm=audio 9\r\n",
        callId: `live_adv_${conns.length + 1}`,
        sessionId: `live_adv_${conns.length + 1}`,
        maxDurationMs: serverMaxDurationMs,
        model: "gpt-live-1.2",
        voice: "marin",
        hasVideo: serverHasVideo,
        quota: { usedSessions: 1, maxSessions: 200, usedLiveMinutes: 1, maxLiveMinutes: 120 },
        isOrchestratorThread: false,
      });
    }
    return Response.json({
      sdp: "v=0\r\nm=audio 9\r\n",
      callId: "rtc_adv_1",
      maxDurationMs: 900_000,
      model: "gpt-realtime-2.1-mini",
      voice: "marin",
      quota: { usedSessions: 1, maxSessions: 200 },
    });
  }) as typeof fetch;

  const fakeConnectWebRtc = async (connOpts: ConnectRealtimeWebRtcOptions): Promise<RealtimeWebRtcClient> => {
    const exchange = await connOpts.sdpExchange("v=0\r\nm=audio 9\r\nm=video 9\r\n", new AbortController().signal);
    const rec = { opts: connOpts, sent: [] as Array<Record<string, unknown>>, closed: false };
    conns.push(rec);
    return {
      send(ev) {
        rec.sent.push(ev);
        return true;
      },
      async setTrack() {},
      async setVideoTrack() {
        return serverHasVideo;
      },
      hasVideoTransceiver: () => serverHasVideo,
      close() {
        rec.closed = true;
      },
      getState: () => (rec.closed ? "closed" : "connected"),
      callId: exchange.callId ?? null,
      maxDurationMs: exchange.maxDurationMs ?? null,
    };
  };

  const fakeMicStream = {
    getAudioTracks: () => [{ kind: "audio", readyState: "live", enabled: true, stop() {} }],
  } as unknown as MediaStream;
  let controller: ReturnType<typeof useLiveVoice> | null = null;
  const setCtrl = (c: ReturnType<typeof useLiveVoice>) => {
    controller = c;
  };
  const voiceThreadIdRef = { current: "thread_adv" };
  const inputAnalyserRef = { current: null };
  const outputAnalyserRef = { current: null };

  type AdvProps = {
    ambientMode: boolean;
    assistantMessages: Array<{ id: string; text: string }>;
    isChatActive: boolean;
    onCtrl: (c: ReturnType<typeof useLiveVoice>) => void;
  };

  function AdvHarness(props: AdvProps) {
    const c = useLiveVoice({
      activeThreadId: "thread_adv",
      voiceThreadIdRef,
      agentName: "Botley",
      assistantMessages: props.assistantMessages,
      isChatActive: props.isChatActive,
      liveEngine: "gpt-live",
      ambientMode: props.ambientMode,
      ambientWakeWord: "Botley",
      isAmbientFollowUpActive: () => ambientFollowUpActive,
      onAmbientWake: () => {
        ambientWakeCalls += 1;
        ambientFollowUpActive = true;
      },
      earconsEnabled: false,
      onSubmitMessage: (text) => {
        submittedPrompts.push(text);
      },
      onStateChange: (s) => states.push(s),
      onCaptionChange: (cap) => captions.push(cap),
      onErrorChange: (err) => errors.push(err),
      onHeardSpeechChange: () => {},
      inputAnalyserRef,
      outputAnalyserRef,
      debugBus: bus,
      fetchImpl: fakeFetch,
      connectWebRtc: fakeConnectWebRtc,
      gptLiveCloseFlushMs: 40,
      gptLiveDelegationFlushMs: 25,
      screenShareSupportedOverride: true,
      startScreenShareImpl: async () => {
        pickerCalls += 1;
        if (pickerCalls === 1) {
          await new Promise<void>((resolve) => {
            resolveSecondPicker = resolve;
          });
        }
        const track = {
          kind: "video",
          label: "Window",
          readyState: "live",
          stop() {
            stoppedVideoTracks += 1;
          },
        } as unknown as MediaStreamTrack;
        return {
          ok: true,
          session: {
            stream: { getTracks: () => [track] } as unknown as MediaStream,
            track,
            label: "Window",
            getFps: () => 1,
            updateFps: async () => {},
            stop() {
              stoppedVideoTracks += 1;
            },
          },
        };
      },
    });
    React.useEffect(() => {
      props.onCtrl(c);
    });
    return null;
  }

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        React.createElement(AdvHarness, {
          ambientMode: true,
          assistantMessages: [],
          isChatActive: false,
          onCtrl: setCtrl,
        }),
      );
    });

    // Connect GPT-Live with serverHasVideo: false -> verify Minor 5 in-flight guard + declined video check
    await act(async () => {
      assert.equal(
        await controller!.connect({ threadId: "thread_adv", stream: fakeMicStream, audioCtx: null }),
        true,
      );
    });
    const conn1 = conns[0];

    // Double-click startScreenShare -> second call ignored while first picker is open
    const p1 = controller!.startScreenShare();
    const p2 = controller!.startScreenShare();
    assert.equal(await p2, false, "in-flight guard must block second concurrent picker");
    assert.equal(pickerCalls, 1);
    await act(async () => {
      resolveSecondPicker?.();
      const shared = await p1;
      assert.equal(shared, false, "declined remote video must not activate screen share");
    });
    assert.equal(controller!.screenSharing, false, "red Sharing pill must stay off when remote rejected video");
    assert.ok(stoppedVideoTracks >= 1, "declined video track must be stopped immediately");
    assert.ok(errors.some((e) => e && /declined video/i.test(e)));

    // Major 3: Ambient mode blocks un-woken delegation chatter, even when prior assistant text mentions
    // the wake word at a sentence start (which gets appended to short user turns for brain context!)
    await act(async () => {
      conn1.opts.onEvent?.({
        type: "session.output_transcript.delta",
        delta: "Done. Botley can also clean up branches if you want.",
        start_ms: 50,
        end_ms: 80,
      });
      conn1.opts.onEvent?.({
        type: "session.input_transcript.delta",
        delta: "yeah delete them",
        start_ms: 100,
        end_ms: 900,
      });
      conn1.opts.onEvent?.({
        type: "session.delegation.created",
        offset_ms: 910,
        delegation: { id: "del_chatter", type: "delegation", target: "client" },
      });
    });
    assert.deepEqual(
      submittedPrompts,
      [],
      "un-woken short chatter must NEVER pass wake-word gate via prior assistant context suffix",
    );
    assert.ok(
      conn1.sent.some((ev) => ev.type === "session.thinking.append" && ev.delegation_id === "del_chatter"),
      "Ambient drop should send silent thinking note",
    );
    assert.ok(
      bus.getSnapshot().events.some((ev) => ev.code === "no_wake_word" && ev.turnId === "del_chatter"),
      "Ambient drop should record no_wake_word verdict",
    );

    // Major 3 (bare wake): bare "Hey Botley" wakes Ambient follow-up window WITHOUT calling onSubmitMessage
    await act(async () => {
      conn1.opts.onEvent?.({
        type: "session.input_transcript.delta",
        delta: "Hey Botley",
        start_ms: 1100,
        end_ms: 1300,
      });
      conn1.opts.onEvent?.({
        type: "session.delegation.created",
        offset_ms: 1310,
        delegation: { id: "del_bare", type: "delegation", target: "client" },
      });
    });
    assert.equal(ambientWakeCalls, 1, "bare wake word must open/refresh Ambient follow-up window");
    assert.deepEqual(submittedPrompts, [], "bare wake word must NOT submit a task to the workspace brain");
    assert.ok(
      bus.getSnapshot().events.some((ev) => ev.code === "bare_wake" && ev.turnId === "del_bare"),
      "bare wake word should record bare_wake verdict",
    );

    // Reset follow-up window to verify full wake-word command opens it and delegates cleanly
    ambientFollowUpActive = false;

    // Woken turn with wake word passes Ambient gate & opens follow-up window
    await act(async () => {
      conn1.opts.onEvent?.({
        type: "session.input_transcript.delta",
        delta: "Hey Botley, run the unit tests",
        start_ms: 1500,
        end_ms: 2100,
      });
      // offset_ms ahead of end_ms triggers short flush wait; trailing delta completes it
      conn1.opts.onEvent?.({
        type: "session.delegation.created",
        offset_ms: 2400,
        delegation: { id: "del_A", type: "delegation", target: "client" },
      });
      conn1.opts.onEvent?.({
        type: "session.input_transcript.delta",
        delta: " right now.",
        start_ms: 2100,
        end_ms: 2450,
      });
    });
    assert.equal(ambientWakeCalls, 2);
    assert.deepEqual(submittedPrompts, ["Hey Botley, run the unit tests right now."]);

    // Major 2: Duplicate delegation with NO new user speech does not re-submit; asks user to repeat
    await act(async () => {
      conn1.opts.onEvent?.({
        type: "session.delegation.created",
        offset_ms: 2600,
        delegation: { id: "del_empty", type: "delegation", target: "client" },
      });
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.equal(submittedPrompts.length, 1, "empty delegation must never re-submit previous turn");
    assert.ok(
      conn1.sent.some(
        (ev) => ev.type === "session.commentary.append" && ev.delegation_id === "del_empty" && /repeat/i.test(String(ev.content)),
      ),
    );

    // Minor 6: Second delegation in follow-up window queues behind del_A in FIFO order
    await act(async () => {
      conn1.opts.onEvent?.({
        type: "session.input_transcript.delta",
        delta: "Also check lint.",
        start_ms: 3000,
        end_ms: 3500,
      });
      conn1.opts.onEvent?.({
        type: "session.delegation.created",
        offset_ms: 3520,
        delegation: { id: "del_B", type: "delegation", target: "client" },
      });
    });
    assert.equal(submittedPrompts.length, 2);
    assert.equal(submittedPrompts[0], "Hey Botley, run the unit tests right now.");
    assert.match(submittedPrompts[1], /^Also check lint\./);

    // First brain reply delivers del_A; second delivers del_B
    await act(async () => {
      root.render(
        React.createElement(AdvHarness, {
          ambientMode: true,
          assistantMessages: [{ id: "r1", text: "Unit tests passed." }],
          isChatActive: false,
          onCtrl: setCtrl,
        }),
      );
    });
    await act(async () => {
      root.render(
        React.createElement(AdvHarness, {
          ambientMode: true,
          assistantMessages: [
            { id: "r1", text: "Unit tests passed." },
            { id: "r2", text: "Lint is clean." },
          ],
          isChatActive: false,
          onCtrl: setCtrl,
        }),
      );
    });
    assert.ok(conn1.sent.some((ev) => ev.type === "session.commentary.append" && ev.delegation_id === "del_A"));
    assert.ok(conn1.sent.some((ev) => ev.type === "session.commentary.append" && ev.delegation_id === "del_B"));

    // Minor 1: GPT-Live barge-in sends ZERO Realtime-only cancel/clear events
    const sentBeforeBarge = conn1.sent.length;
    await act(async () => {
      controller!.bargeIn();
    });
    assert.equal(conn1.sent.length, sentBeforeBarge, "GPT-Live bargeIn must not send Realtime buffer clear/cancel events");
    assert.equal(states[states.length - 1], "listening");

    // Minor 2: Graceful close sends session.close and waits for session.closed before closing pc
    await act(async () => {
      controller!.disconnect();
    });
    assert.ok(conn1.sent.some((ev) => ev.type === "session.close"));
    assert.equal(conn1.closed, false, "client should wait briefly for session.closed flush");
    await act(async () => {
      conn1.opts.onEvent?.({ type: "session.closed", reason: "close_requested" });
    });
    assert.equal(conn1.closed, true, "client must close immediately once session.closed arrives");

    // Major 1c: Client maxDurationMs timer enforces session ceiling and disconnects automatically
    serverMaxDurationMs = 30;
    await act(async () => {
      assert.equal(
        await controller!.connect({ threadId: "thread_adv", stream: fakeMicStream, audioCtx: null }),
        true,
      );
    });
    const conn2 = conns[1];
    assert.equal(controller!.connected, true);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 85));
    });
    assert.equal(controller!.connected, false, "client maxDurationMs timer must disconnect GPT-Live session");
    assert.ok(conn2.sent.some((ev) => ev.type === "session.close"));
    assert.ok(captions.some((c) => /max session duration/i.test(c)));
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

test("Minor 3: selecting GPT-Live 1.2 in prefs while already upgraded via Share Screen does not reconnect or drop screen share", async () => {
  const prevAudioCtx = (globalThis as { AudioContext?: unknown }).AudioContext;
  const prevWinAudioCtx = (win as unknown as { AudioContext?: unknown }).AudioContext;
  const prevMediaRecorder = (globalThis as { MediaRecorder?: unknown }).MediaRecorder;
  const prevWinMediaRecorder = (win as unknown as { MediaRecorder?: unknown }).MediaRecorder;
  const prevFetch = globalThis.fetch;
  const prevMediaDevices = win.navigator.mediaDevices;

  class MiniAudioContext {
    state: "running" | "closed" = "running";
    destination = {};
    createAnalyser() {
      return { fftSize: 512, smoothingTimeConstant: 0.6, getByteTimeDomainData(b: Uint8Array) { b.fill(128); }, connect() {}, disconnect() {} };
    }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    async resume() { this.state = "running"; }
    async close() { this.state = "closed"; }
  }
  class MiniMediaRecorder {
    static isTypeSupported() { return true; }
    state = "inactive";
    start() { this.state = "recording"; }
    stop() { this.state = "inactive"; }
  }

  let connectCalls = 0;
  let shareStopped = false;
  const fakeMicTrack = { kind: "audio", readyState: "live", enabled: true, stop() {} };
  const fakeMicStream = {
    getAudioTracks: () => [fakeMicTrack],
    getTracks: () => [fakeMicTrack],
  } as unknown as MediaStream;
  const fakeScreenTrack = {
    kind: "video",
    label: "Editor Window",
    readyState: "live",
    addEventListener() {},
    removeEventListener() {},
    stop() {
      shareStopped = true;
    },
  } as unknown as MediaStreamTrack;
  const fakeScreenStream = {
    getVideoTracks: () => [fakeScreenTrack],
    getTracks: () => [fakeScreenTrack],
  } as unknown as MediaStream;

  setFeatures([
    { id: "chat.voice", label: "Voice mode", stage: "beta", default: false, enabled: true, override: true },
  ]);
  (globalThis as { AudioContext?: unknown }).AudioContext = MiniAudioContext;
  (win as unknown as { AudioContext?: unknown }).AudioContext = MiniAudioContext;
  (globalThis as { MediaRecorder?: unknown }).MediaRecorder = MiniMediaRecorder;
  (win as unknown as { MediaRecorder?: unknown }).MediaRecorder = MiniMediaRecorder;
  Object.defineProperty(win.navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: async () => fakeMicStream,
      getDisplayMedia: async () => fakeScreenStream,
    },
  });
  win.localStorage.setItem(
    voice.VOICE_PREFS_STORAGE_KEY,
    JSON.stringify({ ...voice.DEFAULT_VOICE_PREFS, mode: "live", liveEngine: "realtime" }),
  );
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === "DELETE") return Response.json({ ok: true, hungUp: true });
    if (url.includes("/api/voice/live/session")) {
      return Response.json({
        sdp: "v=0\r\nm=audio 9\r\nm=video 9\r\n",
        callId: "live_m3",
        sessionId: "live_m3",
        maxDurationMs: 900_000,
        model: "gpt-live-1.2",
        voice: "marin",
        hasVideo: true,
        quota: { usedSessions: 1, maxSessions: 200 },
      });
    }
    return Response.json({
      sdp: "v=0\r\nm=audio 9\r\n",
      callId: "rtc_m3",
      maxDurationMs: 900_000,
      model: "gpt-realtime-2.1-mini",
      voice: "marin",
      quota: { usedSessions: 1, maxSessions: 200 },
    });
  }) as typeof fetch;

  let latestVoice: ComposerVoice | null = null;
  const onVoice = (v: ComposerVoice) => {
    latestVoice = v;
  };

  function ModeHarness({ report }: { report: (v: ComposerVoice) => void }) {
    const v = useVoiceMode({
      enabled: true,
      activeThreadId: "t_m3",
      agentName: "Botley",
      assistantMessages: [],
      isChatActive: false,
      onSubmitMessage: () => {},
      liveConnectWebRtc: async (connOpts) => {
        connectCalls += 1;
        const ex = await connOpts.sdpExchange("v=0\r\nm=audio 9\r\nm=video 9\r\n", new AbortController().signal);
        return {
          send: () => true,
          setTrack: async () => {},
          setVideoTrack: async () => true,
          hasVideoTransceiver: () => Boolean(connOpts.video?.enabled),
          close: () => {},
          getState: () => "connected",
          callId: ex.callId ?? null,
          maxDurationMs: ex.maxDurationMs ?? null,
        };
      },
    });
    React.useEffect(() => {
      report(v);
    });
    return null;
  }

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(React.createElement(ModeHarness, { report: onVoice }));
    });
    await act(async () => {
      await latestVoice!.start();
    });
    assert.equal(connectCalls, 1);
    assert.equal(latestVoice!.liveEngine, "realtime");
    assert.equal(latestVoice!.prefs.liveEngine, "realtime");

    // Clicking Share Screen upgrades the active session to GPT-Live 1.2 without mutating prefs.liveEngine
    await act(async () => {
      await latestVoice!.toggleScreenShare?.();
    });
    assert.equal(connectCalls, 2);
    assert.equal(latestVoice!.liveEngine, "gpt-live");
    assert.equal(latestVoice!.screenSharing, true);
    assert.equal(latestVoice!.prefs.liveEngine, "realtime");

    // Selecting "GPT-Live 1.2" in prefs must persist pref WITHOUT reconnecting or stopping the active screen share!
    await act(async () => {
      latestVoice!.updatePrefs({ liveEngine: "gpt-live" });
    });
    assert.equal(connectCalls, 2, "must not reconnect when activeLiveEngine is already gpt-live");
    assert.equal(latestVoice!.screenSharing, true, "active screen share must stay alive");
    assert.equal(shareStopped, false, "video track must not be stopped");
    assert.equal(latestVoice!.prefs.liveEngine, "gpt-live");

    await act(async () => {
      latestVoice!.stop();
    });
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    win.localStorage.removeItem(voice.VOICE_PREFS_STORAGE_KEY);
    (globalThis as { AudioContext?: unknown }).AudioContext = prevAudioCtx;
    (win as unknown as { AudioContext?: unknown }).AudioContext = prevWinAudioCtx;
    (globalThis as { MediaRecorder?: unknown }).MediaRecorder = prevMediaRecorder;
    (win as unknown as { MediaRecorder?: unknown }).MediaRecorder = prevWinMediaRecorder;
    globalThis.fetch = prevFetch;
    Object.defineProperty(win.navigator, "mediaDevices", { configurable: true, value: prevMediaDevices });
  }
});

test("GPT-Live 1.2 forwards pace on connect & mid-call, stays open in Ambient Live, and pauses cleanly to Standby on voice pause command", async () => {
  const postBodies: Array<Record<string, unknown>> = [];
  const submittedPrompts: string[] = [];
  let idleSleepCalls = 0;
  const conns: Array<{
    opts: ConnectRealtimeWebRtcOptions;
    sent: Array<Record<string, unknown>>;
    closed: boolean;
  }> = [];

  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    if (url.endsWith("/api/voice/live/session") && method === "POST") {
      postBodies.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
      return Response.json({
        sdp: "v=0\r\nm=audio 9\r\n",
        callId: `live_pause_${postBodies.length}`,
        maxDurationMs: 900_000,
        model: "gpt-live-1.2",
        voice: "marin",
        hasVideo: false,
      });
    }
    return Response.json({ ok: true });
  }) as typeof fetch;

  const fakeConnectWebRtc = async (connOpts: ConnectRealtimeWebRtcOptions): Promise<RealtimeWebRtcClient> => {
    const ex = await connOpts.sdpExchange("v=0\r\nm=audio 9\r\n", new AbortController().signal);
    const rec = { opts: connOpts, sent: [] as Array<Record<string, unknown>>, closed: false };
    conns.push(rec);
    return {
      send(ev) {
        if (rec.closed) return false;
        rec.sent.push(ev);
        return true;
      },
      async setTrack() {},
      close() {
        rec.closed = true;
      },
      getState: () => (rec.closed ? "closed" : "connected"),
      callId: ex.callId ?? null,
      maxDurationMs: ex.maxDurationMs ?? null,
    };
  };

  const fakeMicStream = {
    getAudioTracks: () => [{ kind: "audio", readyState: "live", enabled: true, stop() {} }],
  } as unknown as MediaStream;
  let controller: ReturnType<typeof useLiveVoice> | null = null;
  const voiceThreadIdRef = { current: "thread_gpt_pause" };
  const inputAnalyserRef = { current: null };
  const outputAnalyserRef = { current: null };

  function PauseHarness(props: { cadence: voice.VoiceCadence }) {
    const c = useLiveVoice({
      activeThreadId: "thread_gpt_pause",
      voiceThreadIdRef,
      agentName: "Flint",
      assistantMessages: [],
      isChatActive: false,
      liveEngine: "gpt-live",
      cadence: props.cadence,
      ambientMode: true,
      ambientWakeWord: "Flint",
      earconsEnabled: false,
      onSubmitMessage: (text) => { submittedPrompts.push(text); },
      onAmbientIdleSleep: () => { idleSleepCalls += 1; },
      onStateChange: () => {},
      onCaptionChange: () => {},
      onErrorChange: () => {},
      onHeardSpeechChange: () => {},
      inputAnalyserRef,
      outputAnalyserRef,
      fetchImpl: fakeFetch,
      connectWebRtc: fakeConnectWebRtc,
      gptLiveCloseFlushMs: 0,
      gptLiveDelegationFlushMs: 10,
      gptLivePauseCheckDebounceMs: 25,
    });
    React.useEffect(() => { controller = c; });
    return null;
  }

  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(React.createElement(PauseHarness, { cadence: "thoughtful" }));
    });
    await act(async () => {
      assert.equal(await controller!.connect({ threadId: "thread_gpt_pause", stream: fakeMicStream, audioCtx: null }), true);
    });

    // 1. Initial POST carries pace: "thoughtful"
    assert.equal(postBodies[0].pace, "thoughtful");

    // 2. Mid-call cadence change sends session.thinking.append with updated pace guidance
    const conn1 = conns[0];
    await act(async () => {
      root.render(React.createElement(PauseHarness, { cadence: "quick" }));
    });
    assert.ok(
      conn1.sent.some((ev) => ev.type === "session.thinking.append" && /Quick/i.test(String(ev.content))),
      "GPT-Live must send pacing guidance when cadence changes mid-call",
    );

    // 3. Open Ambient conversation delegates WITHOUT wake word, and contextual "pause" does NOT sleep!
    await act(async () => {
      conn1.opts.onEvent?.({
        type: "session.input_transcript.delta",
        delta: "Why did the pause setting respond too fast?",
        start_ms: 100,
        end_ms: 600,
      });
      await new Promise((r) => setTimeout(r, 40));
      conn1.opts.onEvent?.({
        type: "session.delegation.created",
        offset_ms: 610,
        delegation: { id: "del_open_1", type: "delegation", target: "client" },
      });
    });
    assert.equal(idleSleepCalls, 0, "contextual mention of 'pause' must NOT sleep GPT-Live");
    assert.equal(controller!.connected, true);
    assert.deepEqual(submittedPrompts, ["Why did the pause setting respond too fast?"]);

    // 3b. Minor 2: Mid-sentence hesitation ("Pause" -> brief pause -> " the deploy until tomorrow") must NOT drop to standby!
    await act(async () => {
      conn1.opts.onEvent?.({
        type: "session.output_transcript.delta",
        delta: "Checking that now.",
        start_ms: 620,
        end_ms: 680,
      });
      conn1.opts.onEvent?.({
        type: "session.input_transcript.delta",
        delta: "Pause",
        start_ms: 700,
        end_ms: 740,
      });
      await new Promise((r) => setTimeout(r, 10));
      conn1.opts.onEvent?.({
        type: "session.input_transcript.delta",
        delta: " the deploy until tomorrow",
        start_ms: 745,
        end_ms: 790,
      });
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.equal(idleSleepCalls, 0, "mid-sentence hesitation after 'Pause' must NOT trigger standby");
    assert.equal(controller!.connected, true);

    // 4. M1 regression: casual non-delegated turn + assistant reply followed by standalone "pause" via delta MUST sleep cleanly!
    await act(async () => {
      conn1.opts.onEvent?.({
        type: "session.input_transcript.delta",
        delta: "How's it going today?",
        start_ms: 800,
        end_ms: 950,
      });
      conn1.opts.onEvent?.({
        type: "session.output_transcript.delta",
        delta: "Doing great, ready when you are.",
        start_ms: 960,
        end_ms: 1100,
      });
      conn1.opts.onEvent?.({
        type: "session.input_transcript.delta",
        delta: "pause",
        start_ms: 1200,
        end_ms: 1350,
      });
      await new Promise((r) => setTimeout(r, 50));
    });
    assert.equal(idleSleepCalls, 1, "M1: debounced 'pause' after casual non-delegated turn must sleep GPT-Live to Standby");
    assert.equal(controller!.connected, false);
    assert.equal(submittedPrompts.length, 1, "voice pause command must NOT submit to workspace brain");

    // 5. M1 regression: casual non-delegated turn + assistant reply followed by "that's all for now" via delegation_created sleeps cleanly without submitting!
    await act(async () => {
      assert.equal(await controller!.connect({ threadId: "thread_gpt_pause", stream: fakeMicStream, audioCtx: null }), true);
    });
    const conn2 = conns[1];
    await act(async () => {
      conn2.opts.onEvent?.({
        type: "session.input_transcript.delta",
        delta: "Nice weather out there.",
        start_ms: 100,
        end_ms: 200,
      });
      conn2.opts.onEvent?.({
        type: "session.output_transcript.delta",
        delta: "Sure is.",
        start_ms: 210,
        end_ms: 260,
      });
      conn2.opts.onEvent?.({
        type: "session.input_transcript.delta",
        delta: "that's all for now",
        start_ms: 300,
        end_ms: 500,
      });
      conn2.opts.onEvent?.({
        type: "session.delegation.created",
        offset_ms: 510,
        delegation: { id: "del_pause_cmd", type: "delegation", target: "client" },
      });
    });
    assert.equal(idleSleepCalls, 2, "M1: delegation_created voice pause after casual turn must sleep GPT-Live immediately");
    assert.equal(controller!.connected, false);
    assert.equal(submittedPrompts.length, 1);

    // 6. Unit check: GptLiveTranscriptBuffer.getLatestUserTurnText() isolates newest user turn from earlier casual turns.
    const tb = new gl.GptLiveTranscriptBuffer();
    tb.appendDelta("user", "How's it going today?", 100);
    tb.appendDelta("assistant", "Doing great!", 200);
    tb.appendDelta("user", "pause", 300);
    assert.equal(tb.getFreshUserText(), "How's it going today? pause");
    assert.equal(tb.getLatestUserTurnText(), "pause");
  } finally {
    await act(async () => {
      controller?.disconnect({ immediate: true });
      root.unmount();
    });
    container.remove();
  }
});

