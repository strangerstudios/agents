// Mounted React + jsdom behavioral tests for:
// 1. Live & Dictate/Standby debug bus verdict instrumentation (useVoiceMode + useLiveVoice)
// 2. WorkspaceViewMenu `⋯` overflow popover (hidden when empty, Escape preventDefault + focus return,
//    outside pointerdown close, ARIA roles in stacked vs single-view, active dot & badge rollup)
// 3. VoiceDebugPanel UI (empty state, pausedAway banner, Standby pill without "0 cost", verdict badges,
//    and Copy diagnostic JSON default redaction + opt-in unredacted export)
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { JSDOM } from "jsdom";
import type { ComposerVoice } from "../lib/use-voice-mode";
import type { WorkspaceLayout } from "../lib/workspace-layout";

register("./fixtures/tsx-loader.mjs", import.meta.url);

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
  url: "http://127.0.0.1:3018/",
});
const win = dom.window;

const fakeMicByteValue = 128;
class FakeAnalyserNode {
  fftSize = 512;
  smoothingTimeConstant = 0.6;
  getByteTimeDomainData(buf: Uint8Array) { buf.fill(fakeMicByteValue); }
  connect() {}
  disconnect() {}
}

class FakeAudioContext {
  destination = { __isAudioDestination: true };
  state: "running" | "suspended" | "closed" = "running";
  createAnalyser() { return new FakeAnalyserNode(); }
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createBufferSource() {
    return { buffer: null, onended: null, connect() {}, disconnect() {}, start() {}, stop() {} };
  }
  async decodeAudioData() { return { duration: 0.2 } as unknown as AudioBuffer; }
  async resume() { this.state = "running"; }
  async close() { this.state = "closed"; }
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
    this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }) });
    this.onstop?.();
  }
}

const fakeMicTrack = { readyState: "live", enabled: true, stop() {} };
const fakeStream = {
  getAudioTracks: () => [fakeMicTrack],
  getTracks: () => [fakeMicTrack],
};

let copiedClipboardText = "";
Object.defineProperty(win.navigator, "mediaDevices", {
  value: { getUserMedia: async () => fakeStream },
  configurable: true,
});
Object.defineProperty(win.navigator, "clipboard", {
  value: {
    writeText: async (text: string) => {
      copiedClipboardText = text;
    },
  },
  configurable: true,
});

// Provide PointerEvent polyfill in jsdom if absent.
const PointerEventCtor = (win as unknown as { PointerEvent?: typeof Event }).PointerEvent ?? win.MouseEvent;

Object.assign(globalThis, {
  window: win,
  document: win.document,
  HTMLElement: win.HTMLElement,
  HTMLInputElement: win.HTMLInputElement,
  HTMLButtonElement: win.HTMLButtonElement,
  HTMLCanvasElement: win.HTMLCanvasElement,
  KeyboardEvent: win.KeyboardEvent,
  MouseEvent: win.MouseEvent,
  PointerEvent: PointerEventCtor,
  Event: win.Event,
  DOMException: win.DOMException,
  MutationObserver: win.MutationObserver,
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
const { VOICE_PREFS_STORAGE_KEY } = await import("../lib/voice" + ".ts");
const { createVoiceDebugBus } = await import("../lib/voice-debug" + ".ts");
const { useVoiceMode } = await import("../lib/use-voice-mode" + ".ts");
const { WorkspaceViewMenu } = await import("../components/workspace/workspace-panel" + ".tsx");
const { VoiceDebugPanel } = await import("../components/workspace/voice-debug-panel" + ".tsx");
const { VoiceOrbDock } = await import("../components/voice-orb-dock" + ".tsx");

setFeatures([
  { id: "chat.voice", label: "Voice mode", stage: "beta", default: false, enabled: true, override: true },
]);

const originalFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = originalFetch;
});

async function flushTicks(count = 5) {
  for (let i = 0; i < count; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

function mountContainer() {
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);
  return {
    container,
    root,
    unmount: async () => {
      await act(async () => { root.unmount(); });
      container.remove();
    },
  };
}

// ─── 1. Mounted hook verdict instrumentation (Live + Dictate/Standby) ───

test("useVoiceMode + useLiveVoice emit structured verdicts for Live low_confidence, ambient no_wake_word, accepted, and barge_suppressed", async () => {
  win.localStorage.setItem(
    VOICE_PREFS_STORAGE_KEY,
    JSON.stringify({ mode: "live", ambientMode: true, ambientWakeWord: "Flint", voiceBargeIn: true }),
  );
  globalThis.fetch = (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch;

  let onLiveEvent: ((ev: Record<string, unknown>) => void) | null = null;
  let latestVoice!: ComposerVoice;

  function Harness({ onVoice }: { onVoice: (v: ComposerVoice) => void }) {
    const v = useVoiceMode({
      enabled: true,
      activeThreadId: "t_live_dbg",
      agentName: "Flint",
      assistantMessages: [],
      transcriptReady: true,
      isChatActive: false,
      onSubmitMessage: () => {},
      liveConnectWebRtc: async (opts: { onEvent: (ev: Record<string, unknown>) => void }) => {
        onLiveEvent = opts.onEvent;
        return {
          callId: "call_dbg_1",
          send: () => true,
          setTrack: async () => {},
          close: () => {},
        };
      },
    });
    onVoice(v);
    return null;
  }

  const m = mountContainer();
  try {
    await act(async () => { m.root.render(React.createElement(Harness, { onVoice: (v: ComposerVoice) => { latestVoice = v; } })); });
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);

    // Wake Live from Ambient Standby so peer connects.
    await act(async () => { latestVoice.wakeAmbient(); });
    await flushTicks(6);
    assert.ok(onLiveEvent, "expected Live WebRTC to connect");

    // 1. Live junk drop: low_confidence with exact logprob
    await act(async () => {
      onLiveEvent!({ type: "input_audio_buffer.speech_stopped" });
      onLiveEvent!({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_low",
        transcript: "muffled gaming chatter",
        logprobs: [{ logprob: -0.9 }, { logprob: -1.0 }],
      });
    });

    // 2. Live filler_ignored drop — also clears stale speech_stopped ref!
    await act(async () => {
      onLiveEvent!({ type: "input_audio_buffer.speech_stopped" });
      onLiveEvent!({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_filler",
        transcript: "okay thanks",
        logprobs: [{ logprob: -0.15 }],
      });
      // A progress aside or unsolicited response arriving after a dropped turn must NOT emit stale latency.
      onLiveEvent!({ type: "response.created", response: { id: "resp_aside", metadata: { kind: "progress" } } });
      onLiveEvent!({ type: "output_audio_buffer.started", item_id: "asst_aside", response_id: "resp_aside" });
      onLiveEvent!({ type: "output_audio_buffer.stopped", response_id: "resp_aside" });
      onLiveEvent!({ type: "response.done", response: { id: "resp_aside" } });
    });

    const snapAfterDrop = latestVoice.debugBus.getSnapshot();
    assert.equal(
      snapAfterDrop.events.filter((e) => e.code === "response_created").length,
      0,
      "aside/post-drop response.created must not emit stale latency",
    );
    assert.equal(
      snapAfterDrop.events.filter((e) => e.code === "first_audio").length,
      0,
      "aside/post-drop audio must not emit stale first_audio latency",
    );

    // 3. Live accepted turn (with wake word)
    await act(async () => {
      onLiveEvent!({ type: "input_audio_buffer.speech_stopped" });
      onLiveEvent!({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_ok",
        transcript: "Flint check the test status",
        logprobs: [{ logprob: -0.12 }],
      });
    });

    // 4. Live barge_suppressed (ambient loudness suppression while assistant is speaking)
    await act(async () => {
      onLiveEvent!({ type: "response.created", response: { id: "resp_1" } });
      onLiveEvent!({ type: "output_audio_buffer.started", item_id: "asst_1", response_id: "resp_1" });
      onLiveEvent!({ type: "input_audio_buffer.speech_started", item_id: "item_barge" });
    });

    await flushTicks(4);
    const snap = latestVoice.debugBus.getSnapshot();
    const lowEv = snap.events.find((e) => e.code === "low_confidence");
    const fillerEv = snap.events.find((e) => e.code === "filler_ignored");
    const acceptedEv = snap.events.find((e) => e.code === "accepted");
    const bargeSuppEv = snap.events.find((e) => e.code === "barge_suppressed");
    const firstAudioEv = snap.events.find((e) => e.code === "first_audio");

    assert.ok(lowEv, "expected low_confidence verdict");
    assert.equal(lowEv.logprob, -0.95);
    assert.ok(fillerEv, "expected filler_ignored verdict");
    assert.ok(acceptedEv, "expected accepted verdict");
    assert.equal(acceptedEv.text, "Flint check the test status");
    assert.ok(bargeSuppEv, "expected barge_suppressed event");
    assert.equal(bargeSuppEv.detail, "ambient");
    assert.ok(firstAudioEv, "expected client-observed first_audio latency event");
    assert.equal(snap.acceptedTurns, 1);
    assert.equal(snap.droppedTurns, 2);
    assert.equal(snap.wakeMatches, 1);

    // 5. sleepAmbient() in Live mode cleanly disconnects and returns to local Standby.
    await act(async () => { latestVoice.sleepAmbient(); });
    await flushTicks(3);
    assert.equal(latestVoice.liveConnected, false);
    assert.equal(latestVoice.ambientStandby, true);

    await act(async () => { latestVoice.stop(); });
  } finally {
    await m.unmount();
  }
});

test("useVoiceMode emits Dictate/Standby no_wake_word verdict and increments standbyTranscribeCalls", async () => {
  win.localStorage.setItem(
    VOICE_PREFS_STORAGE_KEY,
    JSON.stringify({ mode: "dictate", ambientMode: true, ambientWakeWord: "Flint", dictateEngine: "batch" }),
  );
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/api/transcribe")) {
      return new Response(JSON.stringify({ text: "just talking to my squad in discord" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  let latestVoice!: ComposerVoice;
  const submitted: string[] = [];

  function Harness({ onVoice }: { onVoice: (v: ComposerVoice) => void }) {
    const v = useVoiceMode({
      enabled: true,
      activeThreadId: "t_dict_dbg",
      agentName: "Flint",
      assistantMessages: [],
      transcriptReady: true,
      isChatActive: false,
      onSubmitMessage: (t: string) => { submitted.push(t); },
    });
    onVoice(v);
    return null;
  }

  const m = mountContainer();
  try {
    await act(async () => { m.root.render(React.createElement(Harness, { onVoice: (v: ComposerVoice) => { latestVoice = v; } })); });
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);
    // Clicking Voice starts awake; sleep to Ambient Standby to verify standby wake-word gating & counters.
    assert.equal(latestVoice.ambientStandby, false);
    assert.equal(latestVoice.debugBus.getSnapshot().peerStatus, "off");
    await act(async () => { latestVoice.sleepAmbient(); });
    await flushTicks(2);

    assert.equal(latestVoice.debugBus.getSnapshot().peerStatus, "standby");

    // Trigger clip submission via sendNow while in Dictate ambient standby.
    await act(async () => { latestVoice.sendNow(); });
    await flushTicks(8);

    const snap = latestVoice.debugBus.getSnapshot();
    assert.equal(submitted.length, 0, "no_wake_word chatter must not be submitted");
    assert.equal(snap.standbyTranscribeCalls, 1);
    assert.equal(snap.droppedTurns, 1);
    const noWake = snap.events.find((e) => e.code === "no_wake_word");
    assert.ok(noWake, "expected Dictate standby no_wake_word verdict");
    assert.equal(noWake.redactable, true);

    await act(async () => { latestVoice.stop(); });
  } finally {
    await m.unmount();
  }
});

// ─── 2. WorkspaceViewMenu `⋯` Overflow Menu ───

test("WorkspaceViewMenu hides `⋯` when no overflow views exist", async () => {
  const m = mountContainer();
  try {
    const views = [
      { id: "changed", label: "Changed", render: () => null },
      { id: "files", label: "Files", render: () => null },
    ];
    const layout: WorkspaceLayout = { open: ["changed"], collapsed: [], maximized: null };
    await act(async () => {
      m.root.render(
        React.createElement(WorkspaceViewMenu, {
          views,
          layout,
          stack: true,
          onOpen: () => {},
          onClose: () => {},
        }),
      );
    });
    assert.equal(m.container.querySelector('[aria-label="More views"]'), null);
  } finally {
    await m.unmount();
  }
});

test("WorkspaceViewMenu `⋯` popover handles Escape preventDefault + focus return, outside pointerdown, ARIA roles, active dot & badge rollup", async () => {
  const m = mountContainer();
  try {
    const opened: string[] = [];
    const closed: string[] = [];
    const baseViews = [
      { id: "changed", label: "Changed", render: () => null },
      { id: "voice-debug", label: "Voice Debug", hint: "Live audio and verdicts", tier: "overflow" as const, render: () => null },
      { id: "plugin:metrics", label: "Metrics", hint: "Plugin metrics", tier: "overflow" as const, badge: 3, render: () => null },
    ];
    const layout: WorkspaceLayout = { open: ["changed", "voice-debug"], collapsed: [], maximized: null };

    await act(async () => {
      m.root.render(
        React.createElement(WorkspaceViewMenu, {
          views: baseViews,
          layout,
          stack: true,
          onOpen: (id: string) => opened.push(id),
          onClose: (id: string) => closed.push(id),
        }),
      );
    });

    const trigger = m.container.querySelector('button[aria-label="More views"]') as HTMLButtonElement | null;
    assert.ok(trigger, "expected More views trigger");
    assert.equal(trigger.getAttribute("aria-haspopup"), "menu");
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    // Rolled-up badge count from overflow views (3)
    assert.equal(trigger.textContent?.trim(), "3");

    // Open popover -> moves focus to first item
    await act(async () => { trigger.click(); });
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    const menu = m.container.querySelector('[role="menu"]');
    assert.ok(menu, "expected popover menu");
    const items = [...menu.querySelectorAll('[role="menuitemcheckbox"]')] as HTMLButtonElement[];
    assert.equal(items.length, 2);
    assert.equal(win.document.activeElement, items[0], "focus should move to first item on open");
    assert.equal(items[0].getAttribute("aria-checked"), "true");
    assert.equal(items[1].getAttribute("aria-checked"), "false");

    // Stacked mode click toggles open/close
    await act(async () => { items[0].click(); });
    assert.deepEqual(closed, ["voice-debug"]);
    await act(async () => { items[1].click(); });
    assert.deepEqual(opened, ["plugin:metrics"]);

    // Escape calls preventDefault() + stopPropagation() BEFORE window listener, closes menu, restores focus to trigger
    let windowSawUnpreventedEscape = false;
    const onWinKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        windowSawUnpreventedEscape = true;
      }
    };
    win.addEventListener("keydown", onWinKey);
    const esc = new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => { items[0].dispatchEvent(esc); });
    win.removeEventListener("keydown", onWinKey);

    assert.equal(esc.defaultPrevented, true, "Escape must call preventDefault()");
    assert.equal(windowSawUnpreventedEscape, false, "window handler must not see unprevented Escape");
    assert.equal(m.container.querySelector('[role="menu"]'), null, "menu should close on Escape");
    assert.equal(win.document.activeElement, trigger, "focus should return to `⋯` trigger on Escape");

    // Re-open and verify Tab closes the menu cleanly
    await act(async () => { trigger.click(); });
    const tabItems = [...m.container.querySelectorAll('[role="menuitemcheckbox"]')] as HTMLButtonElement[];
    assert.equal(tabItems.length, 2);
    await act(async () => {
      tabItems[0].dispatchEvent(new win.KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    });
    assert.equal(m.container.querySelector('[role="menu"]'), null, "Tab should close menu");

    // Re-open and verify outside pointerdown closes the menu
    await act(async () => { trigger.click(); });
    assert.ok(m.container.querySelector('[role="menu"]'));
    await act(async () => {
      win.document.body.dispatchEvent(new PointerEventCtor("pointerdown", { bubbles: true }));
    });
    assert.equal(m.container.querySelector('[role="menu"]'), null, "outside pointerdown should close menu");

    // Active dot when overflow view is open and overflowBadge === 0
    const noBadgeViews = [
      { id: "changed", label: "Changed", render: () => null },
      { id: "voice-debug", label: "Voice Debug", tier: "overflow" as const, render: () => null },
    ];
    await act(async () => {
      m.root.render(
        React.createElement(WorkspaceViewMenu, {
          views: noBadgeViews,
          layout: { open: ["changed", "voice-debug"], collapsed: [], maximized: null },
          stack: false,
          onOpen: (id: string) => opened.push(id),
          onClose: (id: string) => closed.push(id),
        }),
      );
    });
    const dotTrigger = m.container.querySelector('button[aria-label="More views"]') as HTMLButtonElement;
    assert.ok(dotTrigger.querySelector('span[aria-hidden]'), "expected subtle active dot when overflow view open");

    // Single-view mode (`stack=false`) uses menuitemradio, calls onOpen, closes menu, never calls onClose
    const beforeCloseCount = closed.length;
    await act(async () => { dotTrigger.click(); });
    const radios = [...m.container.querySelectorAll('[role="menuitemradio"]')] as HTMLButtonElement[];
    assert.equal(radios.length, 1);
    await act(async () => { radios[0].click(); });
    assert.equal(closed.length, beforeCloseCount, "single-view mode must not call onClose");
    assert.equal(opened[opened.length - 1], "voice-debug");
    assert.equal(m.container.querySelector('[role="menu"]'), null, "single-view click must close menu");

    // Contrast & mobile touch target regression guards (P0-2, P0-4, P2-4)
    await act(async () => {
      m.root.render(
        React.createElement(WorkspaceViewMenu, {
          views: [
            { id: "changed", label: "Changed", render: () => null },
            { id: "files", label: "Files", render: () => null },
            { id: "voice-debug", label: "Voice Debug", hint: "Live mic meter, turn verdicts, and voice diagnostics", tier: "overflow" as const, render: () => null },
          ],
          layout: { open: ["changed"], collapsed: [], maximized: null },
          stack: true,
          onOpen: () => {},
          onClose: () => {},
        }),
      );
    });
    const inactiveFilesBtn = m.container.querySelector('button[aria-label="Show Files"]') as HTMLButtonElement | null;
    assert.ok(inactiveFilesBtn, "expected inactive Files toolbar button");
    assert.equal(inactiveFilesBtn.style.color, "var(--fg-text-muted)", "inactive toolbar icons must use --fg-text-muted");
    assert.equal(inactiveFilesBtn.classList.contains("h-10"), true, "mobile toolbar buttons must meet touch target height");
    assert.equal(inactiveFilesBtn.classList.contains("min-w-10"), true, "mobile toolbar buttons must meet touch target width");

    const moreBtn = m.container.querySelector('button[aria-label="More views"]') as HTMLButtonElement | null;
    assert.ok(moreBtn);
    assert.equal(moreBtn.style.color, "var(--fg-text-muted)", "inactive More views trigger must use --fg-text-muted");
    assert.equal(moreBtn.classList.contains("h-10"), true);
    await act(async () => { moreBtn.click(); });
    const hintSpan = [...m.container.querySelectorAll('[role="menu"] span')].find(
      (s) => s.textContent === "Live mic meter, turn verdicts, and voice diagnostics",
    );
    assert.ok(hintSpan, "expected overflow menu hint");
    assert.equal(hintSpan.classList.contains("line-clamp-2"), true, "overflow hint must wrap with line-clamp-2");
    assert.equal(hintSpan.classList.contains("truncate"), false, "overflow hint must not single-line truncate");
  } finally {
    await m.unmount();
  }
});

// ─── 3. VoiceDebugPanel UI ───

test("VoiceDebugPanel renders empty state, pausedAway banner, Standby pill, verdict badges, and Copy JSON redaction", async () => {
  const m = mountContainer();
  try {
    const bus = createVoiceDebugBus();
    const inRef = { current: null };
    const outRef = { current: null };

    // 1. Empty state when off
    await act(async () => {
      m.root.render(
        React.createElement(VoiceDebugPanel, {
          bus,
          inputAnalyserRef: inRef,
          outputAnalyserRef: outRef,
          visible: true,
        }),
      );
    });
    assert.match(
      m.container.textContent || "",
      /Voice Mode is off — start Voice in the composer to see live audio and turn decisions\./,
    );

    // 2. Standby + pausedAway + verdicts
    await act(async () => {
      bus.updateStatus({
        mode: "live",
        state: "listening",
        peerStatus: "standby",
        audioGate: "closed",
        ambientMode: true,
        ambientWakePhrase: "Flint",
        pausedAway: true,
        voiceThreadId: "t_other",
      });
      bus.incrementCounter("standbyTranscribeCalls", 3);
      bus.emit({
        kind: "verdict",
        code: "no_wake_word",
        label: "No wake word",
        text: "private squad callout on ridge",
        redactable: true,
        counters: { droppedTurns: 1 },
      });
      bus.emit({
        kind: "verdict",
        code: "low_confidence",
        label: "low-confidence -0.95",
        text: "mumble",
        logprob: -0.95,
        counters: { droppedTurns: 1 },
      });
      bus.emit({
        kind: "verdict",
        code: "accepted",
        label: "Wake + accepted",
        text: "Flint check status",
        latencyMs: 245,
        counters: { acceptedTurns: 1, wakeMatches: 1 },
      });
      bus.emit({
        kind: "barge",
        code: "barge_suppressed",
        label: "Barge-in suppressed",
        detail: "ambient",
      });
    });

    const text = m.container.textContent || "";
    assert.match(text, /Voice is running in another chat/);
    assert.match(text, /Standby · no Realtime/);
    assert.equal(/0 cost/i.test(text), false, "must NEVER say '0 cost'");
    assert.match(text, /Standby STT: 3/);
    assert.match(text, /ACCEPTED/);
    assert.match(text, /NO WAKE/);
    assert.match(text, /LOW CONF/);
    assert.match(text, /SUPPRESSED/);
    assert.match(text, /lp -0\.95/);
    assert.match(text, /245ms client-observed/);

    // 3. Copy diagnostic JSON redacts no_wake_word by default
    copiedClipboardText = "";
    const copyBtn = [...m.container.querySelectorAll("button")].find((b) =>
      (b.textContent || "").includes("Copy diagnostic JSON"),
    );
    assert.ok(copyBtn, "expected Copy diagnostic JSON button");
    await act(async () => { copyBtn.click(); });
    await flushTicks(2);
    assert.ok(copiedClipboardText.length > 0);
    assert.equal(copiedClipboardText.includes("private squad callout"), false, "default export must redact standby chatter");
    assert.match(copiedClipboardText, /\[redacted 5 words\]/);

    // 4. Opt-in checkbox includes unredacted standby chatter in export
    const checkbox = m.container.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
    assert.ok(checkbox, "expected opt-in checkbox");
    assert.equal(checkbox.checked, false, "checkbox must be unchecked by default");
    await act(async () => { checkbox.click(); });
    assert.equal(checkbox.checked, true);

    copiedClipboardText = "";
    await act(async () => { copyBtn.click(); });
    await flushTicks(2);
    assert.match(copiedClipboardText, /private squad callout on ridge/);

    // 5. Layout regression guard: root clips horizontal overflow, Section 3 never compresses/overlaps Section 4,
    // and Turn Verdicts header + meter readout wrap cleanly on narrow panes.
    const rootEl = m.container.firstElementChild as HTMLElement | null;
    assert.ok(rootEl, "expected VoiceDebugPanel root element");
    assert.equal(rootEl.classList.contains("min-w-0"), true, "root must have min-w-0");
    assert.equal(rootEl.classList.contains("overflow-x-hidden"), true, "root must have overflow-x-hidden");
    assert.equal(rootEl.classList.contains("overflow-y-auto"), true, "root must have overflow-y-auto");

    const verdictsSection = m.container.querySelector('[data-voice-debug-section="verdicts"]') as HTMLElement | null;
    assert.ok(verdictsSection, "expected Turn Verdicts section");
    assert.equal(verdictsSection.classList.contains("shrink-0"), true, "Section 3 must be shrink-0");
    assert.equal(verdictsSection.classList.contains("min-w-0"), true, "Section 3 must have min-w-0");
    assert.equal(verdictsSection.classList.contains("flex-1"), false, "Section 3 must NOT have flex-1 overlap trap");
    assert.equal(verdictsSection.classList.contains("min-h-0"), false, "Section 3 must NOT have min-h-0 overlap trap");

    const verdictsHeader = verdictsSection.firstElementChild as HTMLElement | null;
    assert.ok(verdictsHeader, "expected Turn Verdicts header row");
    assert.equal(verdictsHeader.classList.contains("flex-wrap"), true, "Turn Verdicts header must wrap on narrow panes");

    const verdictsList = verdictsSection.querySelector("ul");
    assert.ok(verdictsList, "expected Turn Verdicts list");
    assert.equal(verdictsList.classList.contains("overflow-y-auto"), true, "Verdict list should scroll cleanly");
    const firstVerdictRow = verdictsList.querySelector("li > div");
    assert.ok(firstVerdictRow, "expected verdict card header row");
    assert.equal(firstVerdictRow.classList.contains("flex-wrap"), true, "Verdict row must wrap on narrow panes");

    const firstEventLogRow = m.container.querySelector("details > div > div");
    assert.ok(firstEventLogRow, "expected event log row");
    assert.equal(firstEventLogRow.classList.contains("flex-wrap"), true, "Event log row must wrap on narrow panes");

    const readoutEl = [...m.container.querySelectorAll("span")].find((s) =>
      (s.textContent || "").includes("floor "),
    );
    assert.ok(readoutEl, "expected audio meter readout");
    assert.equal(readoutEl.classList.contains("truncate"), false, "Meter readout must wrap instead of clipping right edge");

    // 6. Theme cohesion guard (P0-3): status pills, pausedAway banner, and verdict badges use
    // semantic CSS variables instead of hardcoded dark-only neon hexes.
    const pausedBanner = m.container.querySelector('[role="status"]') as HTMLElement | null;
    assert.ok(pausedBanner, "expected pausedAway status banner");
    assert.equal(pausedBanner.style.color, "var(--fg-status-warn-text)");
    assert.equal(pausedBanner.style.background, "var(--fg-status-warn-bg)");

    const acceptedBadge = [...m.container.querySelectorAll("span")].find((s) => s.textContent === "ACCEPTED") as HTMLElement | undefined;
    assert.ok(acceptedBadge, "expected ACCEPTED badge");
    assert.equal(acceptedBadge.style.color, "var(--fg-status-success-text)");
    assert.equal(acceptedBadge.style.background, "var(--fg-status-success-bg)");

    const standbyPill = [...m.container.querySelectorAll("span")].find((s) => s.textContent === "Standby · no Realtime") as HTMLElement | undefined;
    assert.ok(standbyPill, "expected Standby status pill");
    assert.equal(standbyPill.style.color, "var(--fg-status-info-text)");
    assert.equal(standbyPill.style.background, "var(--fg-status-info-bg)");
  } finally {
    await m.unmount();
  }
});

test("VoiceDebugPanel canvas drawFrame caches resolved CSS theme tokens and refreshes on data-theme changes", async () => {
  const m = mountContainer();
  const originalGetContext = win.HTMLCanvasElement.prototype.getContext;
  const originalGetComputedStyle = win.getComputedStyle;
  const originalHiddenDesc = Object.getOwnPropertyDescriptor(win.document, "hidden");
  Object.defineProperty(win.document, "hidden", { value: false, configurable: true });
  const fillStyles: string[] = [];
  const strokeStyles: string[] = [];
  let computedStyleCalls = 0;

  win.getComputedStyle = ((...args: Parameters<typeof originalGetComputedStyle>) => {
    computedStyleCalls += 1;
    return originalGetComputedStyle.apply(win, args);
  }) as typeof originalGetComputedStyle;

  win.document.documentElement.style.setProperty("--fg-input-bg", "#FFFFFF");
  win.document.documentElement.style.setProperty("--fg-elevated-border", "#DDD8D1");
  win.document.documentElement.style.setProperty("--fg-text-muted", "#635B53");
  win.document.documentElement.style.setProperty("--fg-accent", "#B8845A");

  const fakeCtx = {
    set fillStyle(v: string) { fillStyles.push(v); },
    get fillStyle() { return fillStyles[fillStyles.length - 1] ?? ""; },
    set strokeStyle(v: string) { strokeStyles.push(v); },
    get strokeStyle() { return strokeStyles[strokeStyles.length - 1] ?? ""; },
    lineWidth: 1,
    font: "",
    textAlign: "left",
    setTransform() {},
    clearRect() {},
    fillRect() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    save() {},
    restore() {},
    setLineDash() {},
    fillText() {},
  };
  win.HTMLCanvasElement.prototype.getContext = (() => fakeCtx) as unknown as typeof originalGetContext;

  try {
    const bus = createVoiceDebugBus();
    await act(async () => {
      m.root.render(
        React.createElement(VoiceDebugPanel, {
          bus,
          inputAnalyserRef: { current: null },
          outputAnalyserRef: { current: null },
          visible: true,
        }),
      );
    });
    // Wait for several RAF ticks (16ms polyfill)
    await act(async () => { await new Promise((r) => setTimeout(r, 60)); });

    assert.ok(fillStyles.includes("#FFFFFF"), `expected canvas fill to use --fg-input-bg (#FFFFFF), saw: ${fillStyles.join(", ")}`);
    assert.ok(fillStyles.includes("#635B53"), `expected Mic off label to use --fg-text-muted (#635B53), saw: ${fillStyles.join(", ")}`);
    assert.ok(strokeStyles.includes("#DDD8D1"), `expected grid lines to use --fg-elevated-border (#DDD8D1), saw: ${strokeStyles.join(", ")}`);
    assert.equal(fillStyles.some((s) => s.includes("15, 23, 42")), false, "canvas must not use hardcoded dark slate-navy fill");
    assert.equal(computedStyleCalls, 1, "getComputedStyle should be called once on mount, not on every RAF frame");

    // Switching theme attribute updates cached colors via MutationObserver
    win.document.documentElement.style.setProperty("--fg-input-bg", "#110E0B");
    win.document.documentElement.setAttribute("data-theme", "dark");
    await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
    assert.ok(fillStyles.includes("#110E0B"), `expected canvas fill to refresh to #110E0B on theme change, saw: ${fillStyles.join(", ")}`);
  } finally {
    win.HTMLCanvasElement.prototype.getContext = originalGetContext;
    win.getComputedStyle = originalGetComputedStyle;
    if (originalHiddenDesc) Object.defineProperty(win.document, "hidden", originalHiddenDesc);
    else delete (win.document as unknown as Record<string, unknown>).hidden;
    win.document.documentElement.removeAttribute("data-theme");
    win.document.documentElement.style.removeProperty("--fg-input-bg");
    win.document.documentElement.style.removeProperty("--fg-elevated-border");
    win.document.documentElement.style.removeProperty("--fg-text-muted");
    win.document.documentElement.style.removeProperty("--fg-accent");
    await m.unmount();
  }
});

test("VoiceDebugPanel renders live cost, daily cap, context % thresholds (ok/warn/danger), and CLAIM WARN badge", async () => {
  const m = mountContainer();
  try {
    const bus = createVoiceDebugBus();
    bus.updateStatus({
      mode: "live",
      state: "listening",
      peerStatus: "connected",
      liveModel: "gpt-realtime-2.1-mini",
      sessionCostUsd: 0.0145,
      dailyCapUsed: 12,
      dailyCapMax: 200,
      dailyLiveMinutesUsed: 15,
      dailyLiveMinutesMax: 120,
      contextUsedTokens: 32_000,
      contextLimitTokens: 128_000,
      contextWindowPct: 25,
    });
    bus.emit({
      kind: "claim-warning",
      code: "claim_warning",
      label: "Unverified action claim — no tool ran",
      detail: 'Matched "I deployed" (llm)',
      text: "I deployed the fix.",
    });

    await act(async () => {
      m.root.render(
        React.createElement(VoiceDebugPanel, {
          bus,
          inputAnalyserRef: { current: null },
          outputAnalyserRef: { current: null },
          visible: true,
        }),
      );
    });

    const gauges = m.container.querySelector('[data-voice-debug-section="gauges"]');
    assert.ok(gauges, "expected live resource gauges section");
    assert.match(gauges.textContent || "", /Est\. \$0\.015/);
    assert.match(gauges.textContent || "", /Live min\/day/);
    assert.match(gauges.textContent || "", /15\/120m/);
    assert.match(gauges.textContent || "", /Connects\/day: 12\/200/);
    assert.match(gauges.textContent || "", /25%/);

    // Green (<60%)
    const ctxElOk = m.container.querySelector("[data-context-level]") as HTMLElement | null;
    assert.equal(ctxElOk?.getAttribute("data-context-level"), "ok");
    assert.equal(ctxElOk?.style.color, "var(--fg-status-success-text)");

    // CLAIM WARN badge uses high-contrast --fg-status-danger-* tokens
    const claimBadge = [...m.container.querySelectorAll("span")].find(
      (s) => s.textContent === "CLAIM WARN",
    ) as HTMLElement | undefined;
    assert.ok(claimBadge, "expected CLAIM WARN badge in verdicts");
    assert.equal(claimBadge.style.color, "var(--fg-status-danger-text)");
    assert.equal(claimBadge.style.background, "var(--fg-status-danger-bg)");

    // Amber (60-80%)
    await act(async () => {
      bus.updateStatus({ contextUsedTokens: 89_600, contextWindowPct: 70 });
    });
    const ctxElWarn = m.container.querySelector("[data-context-level]") as HTMLElement | null;
    assert.equal(ctxElWarn?.getAttribute("data-context-level"), "warn");
    assert.equal(ctxElWarn?.style.color, "var(--fg-status-warn-text)");

    // Red (>80%) with High warning tag using high-contrast --fg-status-danger-text
    await act(async () => {
      bus.updateStatus({ contextUsedTokens: 110_080, contextWindowPct: 86 });
    });
    const ctxElDanger = m.container.querySelector("[data-context-level]") as HTMLElement | null;
    assert.equal(ctxElDanger?.getAttribute("data-context-level"), "danger");
    assert.equal(ctxElDanger?.style.color, "var(--fg-status-danger-text)");
    assert.match(ctxElDanger?.textContent || "", /High/);
  } finally {
    await m.unmount();
  }
});

test("useVoiceMode + useLiveVoice wire ambientWakeWord, session quota + response.done usage gauges, and anti-fabrication claimCheck guard", async () => {
  win.localStorage.setItem(
    VOICE_PREFS_STORAGE_KEY,
    JSON.stringify({ mode: "live", ambientMode: true, ambientWakeWord: "Botley", voiceBargeIn: true }),
  );

  const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    fetchCalls.push({ url, body });
    if (url === "/api/voice/realtime/session") {
      return Response.json({
        sdp: "v=0\r\n",
        callId: "call_guard_1",
        maxDurationMs: 900_000,
        model: "gpt-realtime-2.1-mini",
        voice: "marin",
        isOrchestratorThread: true,
        quota: {
          usedSessions: 3,
          maxSessions: 200,
          remainingSessions: 197,
          windowSec: 86_400,
          usedLiveMinutes: 14,
          maxLiveMinutes: 120,
        },
      });
    }
    if (url === "/api/voice/realtime/instructions") {
      return Response.json({ instructions: "Updated server instructions" });
    }
    if (url.startsWith("/api/orchestrator/workers")) {
      return Response.json({ items: [] });
    }
    if (url.startsWith("/api/orchestrator/decisions")) {
      return Response.json({ items: [] });
    }
    if (url === "/api/voice/claim-check") {
      return Response.json({
        flagged: true,
        source: "llm",
        matchedPhrase: "I've deployed",
        reason: "Unverified action claim — no tool ran",
      });
    }
    return Response.json({ ok: true });
  }) as typeof fetch;

  let onLiveEvent: ((ev: Record<string, unknown>) => void) | null = null;
  const sentClientEvents: Array<Record<string, unknown>> = [];
  let latestVoice!: ComposerVoice;

  function Harness({ onVoice }: { onVoice: (v: ComposerVoice) => void }) {
    const v = useVoiceMode({
      enabled: true,
      activeThreadId: "t_live_guard",
      agentName: "Botley",
      assistantMessages: [],
      transcriptReady: true,
      isChatActive: false,
      onSubmitMessage: () => {},
      liveConnectWebRtc: async (opts: {
        sdpExchange: (offerSdp: string, signal: AbortSignal) => Promise<{ sdp: string; callId?: string; maxDurationMs?: number }>;
        onEvent: (ev: Record<string, unknown>) => void;
      }) => {
        onLiveEvent = opts.onEvent;
        const ans = await opts.sdpExchange("v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n", new AbortController().signal);
        return {
          callId: ans.callId ?? "call_guard_1",
          send: (ev: Record<string, unknown>) => {
            sentClientEvents.push(ev);
            return true;
          },
          setTrack: async () => {},
          close: () => {},
        };
      },
    });
    onVoice(v);
    return React.createElement(VoiceOrbDock, { voice: v, agentName: "Botley" });
  }

  const m = mountContainer();
  try {
    await act(async () => {
      m.root.render(React.createElement(Harness, { onVoice: (v: ComposerVoice) => { latestVoice = v; } }));
    });
    await act(async () => { await latestVoice.start(); });
    await flushTicks(4);

    // Wake Live from Ambient Standby -> triggers POST /api/voice/realtime/session with ambientMode + ambientWakeWord
    await act(async () => { latestVoice.wakeAmbient(); });
    await flushTicks(6);
    assert.ok(onLiveEvent, "expected Live connection");

    const sessionCall = fetchCalls.find((c) => c.url === "/api/voice/realtime/session");
    assert.ok(sessionCall, "expected session POST");
    assert.equal(sessionCall.body.ambientMode, true);
    assert.equal(sessionCall.body.ambientWakeWord, "Botley");

    // Quota metadata (connects + live minutes) synced to debugBus
    assert.equal(latestVoice.debugBus.getSnapshot().dailyCapUsed, 3);
    assert.equal(latestVoice.debugBus.getSnapshot().dailyCapMax, 200);
    assert.equal(latestVoice.debugBus.getSnapshot().dailyLiveMinutesUsed, 14);
    assert.equal(latestVoice.debugBus.getSnapshot().dailyLiveMinutesMax, 120);

    // response.done usage updates sessionCostUsd and contextWindowPct
    await act(async () => {
      onLiveEvent!({
        type: "response.done",
        response: {
          id: "resp_u1",
          usage: {
            input_tokens: 10_000,
            output_tokens: 2_800,
            input_token_details: { audio_tokens: 2_000, cached_tokens: 4_000 },
            output_token_details: { audio_tokens: 2_000 },
          },
        },
      });
    });
    const afterUsage = latestVoice.debugBus.getSnapshot();
    assert.ok(afterUsage.sessionCostUsd > 0, "expected positive session cost estimate");
    assert.equal(afterUsage.contextUsedTokens, 12_800);
    assert.equal(afterUsage.contextWindowPct, 10);

    // Major 1: Transcript BEFORE same-response tool call must NOT trigger claimCheck!
    await act(async () => {
      onLiveEvent!({
        type: "response.output_audio_transcript.done",
        item_id: "item_same_resp",
        response_id: "resp_same_1",
        transcript: "Sure, I'm sending that to the brain now.",
      });
      onLiveEvent!({
        type: "response.function_call_arguments.done",
        call_id: "call_same_1",
        name: "send_to_brain",
        arguments: JSON.stringify({ request: "Check deploy logs" }),
      });
      onLiveEvent!({
        type: "response.done",
        response: {
          id: "resp_same_1",
          output: [
            { type: "message" },
            { type: "function_call", name: "send_to_brain" },
          ],
        },
      });
    });
    await flushTicks(5);
    assert.equal(
      fetchCalls.filter((c) => c.url === "/api/voice/claim-check").length,
      0,
      "claimCheck must NOT fire when same-response output contains a function_call",
    );
    assert.equal(latestVoice.liveClaimWarning, null);

    // Finish the tool_output follow-up response before starting the next user turn
    await act(async () => {
      onLiveEvent!({
        type: "response.done",
        response: { id: "resp_same_tool_out", output: [{ type: "message" }] },
      });
    });
    await flushTicks(2);

    // Start a new user turn -> clears toolsCalledThisTurn
    await act(async () => {
      onLiveEvent!({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "u_turn_2",
        transcript: "Botley deploy the fix to staging",
        logprobs: [{ logprob: -0.1 }],
      });
    });
    await flushTicks(3);

    // Assistant fabricates a side effect with ZERO tools ran -> claimCheck triggers on response.done
    await act(async () => {
      onLiveEvent!({
        type: "response.output_audio_transcript.done",
        item_id: "item_fab_1",
        response_id: "resp_fab_1",
        transcript: "I've deployed the fix to staging for you.",
      });
      onLiveEvent!({
        type: "response.done",
        response: {
          id: "resp_fab_1",
          output: [{ type: "message" }],
        },
      });
    });
    await flushTicks(5);

    const claimCalls = fetchCalls.filter((c) => c.url === "/api/voice/claim-check");
    assert.equal(claimCalls.length, 1);
    assert.deepEqual(claimCalls[0].body.toolsCalled, []);
    assert.equal(latestVoice.liveClaimWarning, "Unverified action claim — no tool ran");
    assert.ok(
      m.container.querySelector('[data-voice-claim-warning="true"]'),
      "expected non-blocking claim warning pill on VoiceOrbDock",
    );
    const claimEv = latestVoice.debugBus.getSnapshot().events.find((e) => e.kind === "claim-warning");
    assert.ok(claimEv, "expected claim-warning event on debugBus");

    // System reminder injected into Live conversation so the model doesn't double down
    const reminderEv = sentClientEvents.find(
      (e) =>
        e.type === "conversation.item.create" &&
        (e.item as { role?: string } | undefined)?.role === "system",
    );
    assert.ok(reminderEv, "expected system reminder conversation.item.create event");

    // Updating ambientWakeWord mid-call refreshes /api/voice/realtime/instructions with the new wake word
    await act(async () => {
      latestVoice.updatePrefs({ ambientWakeWord: "Sparky" });
    });
    await flushTicks(5);
    const instCall = fetchCalls.find((c) => c.url === "/api/voice/realtime/instructions");
    assert.ok(instCall, "expected instructions refresh POST on wake word change");
    assert.equal(instCall.body.ambientMode, true);
    assert.equal(instCall.body.ambientWakeWord, "Sparky");

    // Major 2: Read-only tool (check_work_status) succeeding on a turn must exempt "I checked..." from claimCheck!
    await act(async () => {
      onLiveEvent!({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "u_turn_3",
        transcript: "Sparky check work status",
        logprobs: [{ logprob: -0.1 }],
      });
    });
    await flushTicks(3);
    await act(async () => {
      onLiveEvent!({
        type: "response.function_call_arguments.done",
        call_id: "call_ro_1",
        name: "check_work_status",
        arguments: "{}",
      });
    });
    await flushTicks(5);
    await act(async () => {
      onLiveEvent!({
        type: "response.output_audio_transcript.done",
        item_id: "item_ro_1",
        response_id: "resp_ro_1",
        transcript: "I checked, and there are no active workers running.",
      });
      onLiveEvent!({
        type: "response.done",
        response: {
          id: "resp_ro_1",
          output: [{ type: "message" }],
        },
      });
    });
    await flushTicks(5);
    assert.equal(
      fetchCalls.filter((c) => c.url === "/api/voice/claim-check").length,
      1,
      "claim-check must NOT fire when a read-only tool (check_work_status) succeeded on the turn",
    );
    assert.equal(latestVoice.liveClaimWarning, null);

    // Major 1(b): Stale async claimCheck resolving AFTER a new user turn starts must be discarded
    let resolveStaleClaim!: (res: Response) => void;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) === "/api/voice/claim-check") {
        return new Promise<Response>((resolve) => {
          resolveStaleClaim = resolve;
        });
      }
      return prevFetch(input, init);
    }) as typeof fetch;

    await act(async () => {
      onLiveEvent!({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "u_turn_4",
        transcript: "Sparky update the database",
        logprobs: [{ logprob: -0.1 }],
      });
    });
    await flushTicks(3);
    await act(async () => {
      onLiveEvent!({
        type: "response.output_audio_transcript.done",
        item_id: "item_stale_1",
        response_id: "resp_stale_1",
        transcript: "I updated the database schema.",
      });
      onLiveEvent!({
        type: "response.done",
        response: {
          id: "resp_stale_1",
          output: [{ type: "message" }],
        },
      });
    });
    await flushTicks(2);
    assert.ok(resolveStaleClaim, "expected in-flight claim-check fetch");

    // New user turn starts BEFORE stale claim-check resolves
    const remindersBefore = sentClientEvents.filter(
      (e) => e.type === "conversation.item.create" && (e.item as { role?: string } | undefined)?.role === "system",
    ).length;
    await act(async () => {
      onLiveEvent!({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "u_turn_5",
        transcript: "Sparky never mind tell me a joke",
        logprobs: [{ logprob: -0.1 }],
      });
    });
    await flushTicks(2);

    // Now resolve the stale fetch as flagged:true -> MUST be ignored!
    await act(async () => {
      resolveStaleClaim(
        Response.json({
          flagged: true,
          source: "llm",
          matchedPhrase: "I updated",
          reason: "Unverified action claim — no tool ran",
        }),
      );
    });
    await flushTicks(4);
    assert.equal(latestVoice.liveClaimWarning, null, "stale claim-check must not set liveClaimWarning");
    const remindersAfter = sentClientEvents.filter(
      (e) => e.type === "conversation.item.create" && (e.item as { role?: string } | undefined)?.role === "system",
    ).length;
    assert.equal(remindersAfter, remindersBefore, "stale claim-check must not inject system reminder");

    // Minor 7: Transient suspend/reconnect (sleepAmbient -> wakeAmbient) preserves accumulated sessionCostUsd
    const costBeforeSleep = latestVoice.debugBus.getSnapshot().sessionCostUsd;
    assert.ok(costBeforeSleep > 0);
    await act(async () => { latestVoice.sleepAmbient(); });
    await flushTicks(4);
    await act(async () => { latestVoice.wakeAmbient(); });
    await flushTicks(6);
    assert.equal(
      latestVoice.debugBus.getSnapshot().sessionCostUsd,
      costBeforeSleep,
      "sessionCostUsd must persist across transient suspend/reconnect",
    );

    await act(async () => { latestVoice.stop(); });
  } finally {
    await m.unmount();
  }
});
