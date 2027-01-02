// Mounted React/jsdom behavioral tests for 3rd-column workspace panel fullscreen,
// PublishedArtifactPreview 1-click fullscreen, and FloatingVoicePill over fullscreen.
import { after, test } from "node:test";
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
Object.assign(globalThis, {
  window: win,
  document: win.document,
  HTMLElement: win.HTMLElement,
  HTMLButtonElement: win.HTMLButtonElement,
  HTMLInputElement: win.HTMLInputElement,
  HTMLIFrameElement: win.HTMLIFrameElement,
  Element: win.Element,
  Node: win.Node,
  Event: win.Event,
  CustomEvent: win.CustomEvent,
  MouseEvent: win.MouseEvent,
  PointerEvent: win.MouseEvent,
  KeyboardEvent: win.KeyboardEvent,
  DOMException: win.DOMException,
  localStorage: win.localStorage,
  sessionStorage: win.sessionStorage,
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { value: win.navigator, configurable: true });

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { WorkspacePanel } = await import("../components/workspace/workspace-panel" + ".tsx");
const { PublishedArtifactPreview } = await import("../components/workspace/smart-files-browser" + ".tsx");
const { FloatingVoicePill } = await import("../components/voice-orb-dock" + ".tsx");
const { DEFAULT_VOICE_PREFS } = await import("../lib/voice" + ".ts");
const { createVoiceDebugBus } = await import("../lib/voice-debug" + ".ts");

after(() => {
  dom.window.close();
});

function makeVoice(over: Partial<ComposerVoice> = {}): ComposerVoice {
  return {
    supported: true,
    available: true,
    active: true,
    pausedAway: false,
    voiceThreadId: "t1",
    state: "listening",
    muted: false,
    draftPaused: false,
    heardSpeech: false,
    caption: "",
    draftText: "",
    interimText: "",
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
    ambientFollowUpRemainingSec: 0,
    ambientPendingUpdatesCount: 0,
    error: null,
    prefs: { ...DEFAULT_VOICE_PREFS },
    inputAnalyserRef: { current: null },
    outputAnalyserRef: { current: null },
    debugBus: createVoiceDebugBus(),
    start: async () => {},
    stop: () => {},
    toggleMute: () => {},
    sendNow: () => {},
    pauseRamble: () => {},
    resumeRamble: () => {},
    cancelDraft: () => {},
    bargeIn: () => {},
    cancelSpeech: () => {},
    armForReply: () => {},
    armForNudge: () => {},
    confirmPendingDecision: async () => {},
    cancelPendingDecision: () => {},
    reconnectLive: async () => {},
    wakeAmbient: () => {},
    sleepAmbient: () => {},
    updatePrefs: () => {},
    ...over,
  };
}

test("WorkspacePanel: shows Full screen even with 1 panel open, preserves iframe DOM node across enter/exit, keeps Maximize for 2+ panels", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let mountCount = 0;
  function StatefulArtifactView() {
    React.useEffect(() => {
      mountCount += 1;
    }, []);
    return React.createElement("iframe", {
      "data-testid": "live-artifact-frame",
      src: "about:blank",
      title: "Artifact preview",
    });
  }

  let latestLayout: WorkspaceLayout = { open: ["files"], collapsed: [], maximized: null };
  let fullscreenId: string | null = null;

  const views = [
    { id: "files", label: "Files", render: () => React.createElement(StatefulArtifactView) },
    { id: "terminal", label: "Terminal", render: () => React.createElement("div", { className: "agents-terminal" }, "shell") },
  ];

  const renderPanel = async () => {
    await act(async () => {
      root.render(
        React.createElement(WorkspacePanel, {
          views,
          layout: latestLayout,
          stack: true,
          fullscreenView: fullscreenId,
          onFullscreenChange: (id: string | null) => { fullscreenId = id; },
          onLayoutChange: (next: WorkspaceLayout) => { latestLayout = next; },
        }),
      );
    });
  };

  // Single open panel: Maximize is hidden, Full screen is visible.
  await renderPanel();
  assert.equal(mountCount, 1);
  assert.equal(container.querySelector('button[aria-label="Maximize Files"]'), null);
  const fsBtn = container.querySelector('button[aria-label="Full screen Files"]') as HTMLButtonElement | null;
  assert.ok(fsBtn, "Full screen button must render even when only 1 panel is open");

  const iframeBefore = container.querySelector('iframe[data-testid="live-artifact-frame"]');
  assert.ok(iframeBefore);

  // Enter full screen.
  await act(async () => { fsBtn.click(); });
  assert.equal(fullscreenId, "files");
  await renderPanel();

  const fsSection = container.querySelector('section[data-workspace-fullscreen="files"]');
  assert.ok(fsSection, "Fullscreen section should carry data-workspace-fullscreen");
  assert.match(fsSection.className, /\bfixed\b/);
  assert.match(fsSection.className, /\binset-0\b/);
  assert.ok(fsSection.className.split(/\s+/).includes("z-[52]"));

  const iframeDuring = container.querySelector('iframe[data-testid="live-artifact-frame"]');
  assert.strictEqual(iframeDuring, iframeBefore, "Entering full screen must NOT unmount/reload the iframe");
  assert.equal(mountCount, 1);

  const exitBtn = container.querySelector('button[aria-label="Exit full screen Files"]') as HTMLButtonElement | null;
  assert.ok(exitBtn, "Exit full screen button must render in fullscreen header");
  assert.equal(exitBtn.getAttribute("aria-pressed"), "true");

  // Exit full screen and verify iframe is still the exact same DOM node.
  await act(async () => { exitBtn.click(); });
  assert.equal(fullscreenId, null);
  await renderPanel();

  assert.equal(container.querySelector('section[data-workspace-fullscreen]'), null);
  const iframeAfter = container.querySelector('iframe[data-testid="live-artifact-frame"]');
  assert.strictEqual(iframeAfter, iframeBefore, "Exiting full screen must NOT unmount/reload the iframe");
  assert.equal(mountCount, 1);

  // With 2 open panels, BOTH Maximize (column-only) and Full screen (viewport) are shown.
  latestLayout = { open: ["files", "terminal"], collapsed: [], maximized: null };
  await renderPanel();
  assert.ok(container.querySelector('button[aria-label="Maximize Files"]'));
  assert.ok(container.querySelector('button[aria-label="Full screen Files"]'));
  assert.ok(container.querySelector('button[aria-label="Maximize Terminal"]'));
  assert.ok(container.querySelector('button[aria-label="Full screen Terminal"]'));
  assert.ok(container.querySelector('[role="separator"]'), "Resize separator present when not fullscreen");

  // Entering fullscreen hides resize separators and keeps both panels mounted.
  fullscreenId = "files";
  await renderPanel();
  assert.equal(container.querySelector('[role="separator"]'), null, "Resize separator hidden in fullscreen");
  assert.ok(container.querySelector(".agents-terminal"), "Other panels stay mounted underneath fullscreen");

  // Closing the fullscreen panel clears fullscreen and removes the panel from open.
  const closeFilesBtn = container.querySelector('button[aria-label="Close Files"]') as HTMLButtonElement;
  await act(async () => { closeFilesBtn.click(); });
  assert.equal(fullscreenId, null);
  assert.deepEqual(latestLayout.open, ["terminal"]);

  await act(async () => { root.unmount(); });
  container.remove();
});

test("PublishedArtifactPreview: renders 1-click Full screen toggle next to Open", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let toggled = 0;
  const item = {
    shortCode: "abc12345",
    title: "Q1 Report",
    url: "/artifacts/abc12345",
    visibility: "private" as const,
    fileCount: 2,
    updatedAt: "2027-01-01T00:00:00Z",
    source: "created" as const,
  };

  await act(async () => {
    root.render(
      React.createElement(PublishedArtifactPreview, {
        item,
        threadId: "t1",
        readOnly: false,
        onNavigateRoot: () => {},
        onNavigatePublished: () => {},
        onChanged: () => {},
        isFullscreen: false,
        onToggleFullscreen: () => { toggled += 1; },
      }),
    );
  });

  const btn = container.querySelector('button[aria-label="Full screen"]') as HTMLButtonElement | null;
  assert.ok(btn, "PublishedArtifactPreview must render a Full screen button");
  assert.equal(btn.getAttribute("aria-pressed"), "false");
  await act(async () => { btn.click(); });
  assert.equal(toggled, 1);

  await act(async () => {
    root.render(
      React.createElement(PublishedArtifactPreview, {
        item,
        threadId: "t1",
        readOnly: false,
        onNavigateRoot: () => {},
        onNavigatePublished: () => {},
        onChanged: () => {},
        isFullscreen: true,
        onToggleFullscreen: () => { toggled += 1; },
      }),
    );
  });

  const exitBtn = container.querySelector('button[aria-label="Exit full screen"]') as HTMLButtonElement | null;
  assert.ok(exitBtn);
  assert.equal(exitBtn.getAttribute("aria-pressed"), "true");

  await act(async () => { root.unmount(); });
  container.remove();
});

test("FloatingVoicePill: elevates above fullscreen panel (z-[54] > z-[52]) with live Send/Stop/Mute/Back-to-chat controls", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  let sent = 0;
  let barged = 0;
  let mutedToggled = 0;
  let returned = 0;
  let ended = 0;

  // Normal mode (not over fullscreen): keeps z-[44] and "Return to chat".
  await act(async () => {
    root.render(
      React.createElement(FloatingVoicePill, {
        voice: makeVoice({ state: "listening", draftText: "Check the second chart" }),
        threadTitle: "Design Review",
        agentName: "Flint",
        onReturnToChat: () => { returned += 1; },
      }),
    );
  });
  const normalPill = container.querySelector('[role="region"]') as HTMLElement;
  assert.ok(normalPill.className.split(/\s+/).includes("z-[44]"));
  assert.equal(normalPill.getAttribute("data-voice-over-fullscreen"), null);
  assert.equal(container.querySelector('button[aria-label="Send voice turn now"]'), null);
  assert.match(normalPill.textContent || "", /Return to chat/);

  // Fullscreen overlay mode (dictating with draft): z-[54], shows live draft snippet + Send + Mute + Back to chat + End.
  await act(async () => {
    root.render(
      React.createElement(FloatingVoicePill, {
        voice: makeVoice({
          state: "listening",
          draftText: "Update the revenue chart",
          sendNow: () => { sent += 1; },
          toggleMute: () => { mutedToggled += 1; },
          stop: () => { ended += 1; },
        }),
        threadTitle: "Design Review",
        agentName: "Flint",
        overFullscreen: true,
        onReturnToChat: () => { returned += 1; },
      }),
    );
  });
  const fsPill = container.querySelector('[role="region"]') as HTMLElement;
  assert.ok(fsPill.className.split(/\s+/).includes("z-[54]"), "Voice pill must stack above z-[52] fullscreen panel");
  assert.equal(fsPill.getAttribute("data-voice-over-fullscreen"), "true");
  assert.match(fsPill.textContent || "", /Update the revenue chart/);
  assert.match(fsPill.textContent || "", /Back to chat/);

  await act(async () => {
    (container.querySelector('button[aria-label="Send voice turn now"]') as HTMLButtonElement).click();
    (container.querySelector('button[aria-label="Mute microphone"]') as HTMLButtonElement).click();
    (container.querySelector('button[aria-label="End voice chat"]') as HTMLButtonElement).click();
  });
  assert.equal(sent, 1);
  assert.equal(mutedToggled, 1);
  assert.equal(ended, 1);

  // Fullscreen overlay mode while agent is speaking: shows Stop button for barge-in and Back to chat.
  await act(async () => {
    root.render(
      React.createElement(FloatingVoicePill, {
        voice: makeVoice({
          state: "speaking",
          bargeIn: () => { barged += 1; },
        }),
        threadTitle: "Design Review",
        agentName: "Flint",
        overFullscreen: true,
        onReturnToChat: () => { returned += 1; },
      }),
    );
  });
  const stopBtn = container.querySelector('button[aria-label="Stop speaking"]') as HTMLButtonElement | null;
  assert.ok(stopBtn, "Stop speaking button should appear over fullscreen");
  await act(async () => { stopBtn.click(); });
  assert.equal(barged, 1);

  const backBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Back to chat")) as HTMLButtonElement;
  await act(async () => { backBtn.click(); });
  assert.equal(returned, 1);

  await act(async () => { root.unmount(); });
  container.remove();
});

test("BrewChatWorkspace fullscreen polish: Esc/shortcuts gate on effectiveFullscreenView and pendingUiAction toast stacks above z-[52]", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { resolveFullscreenView } = await import("../lib/workspace-layout" + ".ts");

  // When stacked mode flips off while a stacked view id is stored, effective fullscreen becomes null.
  assert.equal(
    resolveFullscreenView("files", { openIds: ["files"], rightPaneOpen: true, stack: false }),
    null,
  );

  // Verify BrewChatWorkspace gates Escape & single-key shortcuts on effectiveFullscreenViewRef (not raw wsFullscreenView)
  // and elevates the remote pendingUiAction banner above the z-[52] fullscreen panel (z-[55], below z-[60] modals).
  const repo = fileURLToPath(new URL("..", import.meta.url));
  const src = readFileSync(resolve(repo, "components/brew-chat-workspace.tsx"), "utf8");
  assert.match(src, /if \(effectiveFullscreenViewRef\.current\)\s*\{\s*if \(wsFullscreenBlockedRef\.current/);
  assert.match(src, /paletteOpen \|\| shortcutsOpen \|\| effectiveFullscreenViewRef\.current/);
  const toastBlock = src.slice(src.indexOf("{pendingUiAction &&"), src.indexOf("{pendingUiAction &&") + 900);
  assert.match(toastBlock, /[\s"]z-\[55\][\s"]/, "pendingUiAction toast must stack above z-[52] fullscreen panel");
});
