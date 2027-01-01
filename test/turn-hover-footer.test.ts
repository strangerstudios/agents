// Unit, transcript-parser, and mounted React/jsdom tests for the #31 Section 7
// assistant turn hover footer (Copy reply + model/reasoning/duration/tokens/cost)
// and removal of the per-message Read Aloud button.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { JSDOM } from "jsdom";

register("./fixtures/tsx-loader.mjs", import.meta.url);

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
  url: "http://127.0.0.1:3018/",
});
const win = dom.window;

let clipboardText = "";
let clipboardShouldReject = false;
let execCommandCopyCount = 0;

Object.defineProperty(win.navigator, "clipboard", {
  value: {
    writeText: async (text: string) => {
      if (clipboardShouldReject) throw new Error("clipboard blocked");
      clipboardText = text;
    },
  },
  configurable: true,
});

// jsdom does not implement execCommand by default.
(win.document as unknown as { execCommand: (cmd: string) => boolean }).execCommand = (cmd: string) => {
  if (cmd === "copy") {
    execCommandCopyCount += 1;
    const active = win.document.activeElement as HTMLTextAreaElement | null;
    if (active && typeof active.value === "string") {
      clipboardText = active.value;
    }
    return true;
  }
  return false;
};

Object.assign(globalThis, {
  window: win,
  document: win.document,
  HTMLElement: win.HTMLElement,
  HTMLTextAreaElement: win.HTMLTextAreaElement,
  HTMLButtonElement: win.HTMLButtonElement,
  MouseEvent: win.MouseEvent,
  KeyboardEvent: win.KeyboardEvent,
  Event: win.Event,
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", {
  value: win.navigator,
  configurable: true,
});

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");

const {
  formatTurnModel,
  formatTurnReasoning,
  formatTurnDuration,
  formatTurnTokens,
  formatTurnTokenDetail,
  formatTurnCost,
  formatTurnMetadataParts,
  formatTurnMetadataSummary,
  extractProviderCostUsd,
  cleanReplyTextForCopy,
} = await import("../lib/turn-metadata");

const { TurnHoverFooter } = await import("../components/turn-hover-footer");
const {
  parseClaude,
  parsePi,
  parseCodex,
  parseAgy,
  readTranscript,
  _resetCaches,
} = await import("../lib/sessions/transcript.js");

after(() => {
  dom.window.close();
});

test("formatTurnModel shortens provider prefixes, OpenRouter tags, and release date suffixes", () => {
  assert.equal(formatTurnModel("claude-opus-5-5"), "claude-opus-5-5");
  assert.equal(formatTurnModel("anthropic/claude-opus-4-8"), "claude-opus-4-8");
  assert.equal(formatTurnModel("openai/gpt-5.4:exacto"), "gpt-5.4");
  assert.equal(formatTurnModel("claude-sonnet-4-6-20260115"), "claude-sonnet-4-6");
  assert.equal(formatTurnModel("google/gemini-3.1-pro-preview"), "gemini-3.1-pro-preview");
  assert.equal(formatTurnModel("auto"), null);
  assert.equal(formatTurnModel("<synthetic>"), null);
  assert.equal(formatTurnModel(" <SYNTHETIC> "), null);
  assert.equal(formatTurnModel("  "), null);
  assert.equal(formatTurnModel(null), null);
});

test("formatTurnReasoning omits off/none/default and normalizes active levels", () => {
  assert.equal(formatTurnReasoning("high"), "high");
  assert.equal(formatTurnReasoning(" XHIGH "), "xhigh");
  assert.equal(formatTurnReasoning("off"), null);
  assert.equal(formatTurnReasoning("none"), null);
  assert.equal(formatTurnReasoning("default"), null);
  assert.equal(formatTurnReasoning(""), null);
  assert.equal(formatTurnReasoning(undefined), null);
});

test("formatTurnDuration handles ms, seconds, minutes, and invalid/zero inputs", () => {
  assert.equal(formatTurnDuration(420), "420ms");
  assert.equal(formatTurnDuration(4200), "4.2s");
  assert.equal(formatTurnDuration(12_500), "12.5s");
  assert.equal(formatTurnDuration(60_000), "1m");
  assert.equal(formatTurnDuration(92_000), "1m 32s");
  assert.equal(formatTurnDuration(0), null);
  assert.equal(formatTurnDuration(-50), null);
  assert.equal(formatTurnDuration(Number.NaN), null);
  assert.equal(formatTurnDuration(null), null);
});

test("formatTurnTokens and formatTurnTokenDetail format compact totals and tooltips", () => {
  assert.equal(formatTurnTokens({ inputTokens: 500, outputTokens: 350 }), "850 tok");
  assert.equal(formatTurnTokens({ inputTokens: 1200, outputTokens: 600 }), "1.8k tok");
  assert.equal(formatTurnTokens({ totalTokens: 10_000 }), "10k tok");
  assert.equal(formatTurnTokens({ totalTokens: 125_400 }), "125k tok");
  assert.equal(formatTurnTokens({ totalTokens: 1_250_000 }), "1.25M tok");
  assert.equal(formatTurnTokens({ inputTokens: 0, outputTokens: 0 }), null);
  assert.equal(formatTurnTokens({}), null);
  assert.equal(
    formatTurnTokenDetail({ inputTokens: 1200, outputTokens: 600 }),
    "1,200 in · 600 out",
  );
  assert.equal(formatTurnTokenDetail({ totalTokens: 1800 }), undefined);
});

test("formatTurnCost formats sub-cent, cent, dollar, and omits zero/missing", () => {
  assert.equal(formatTurnCost(0.00005), "<$0.0001");
  assert.equal(formatTurnCost(0.0014), "$0.0014");
  assert.equal(formatTurnCost(0.014), "$0.014");
  assert.equal(formatTurnCost(1.256), "$1.26");
  assert.equal(formatTurnCost(0), null);
  assert.equal(formatTurnCost(-0.01), null);
  assert.equal(formatTurnCost(undefined), null);
});

test("formatTurnMetadataSummary gates cost behind showCost and gracefully omits missing or redundant fields", () => {
  const fullMeta = {
    model: "anthropic/claude-opus-5-5",
    reasoningLevel: "high",
    durationMs: 4200,
    inputTokens: 1200,
    outputTokens: 600,
    costUsd: 0.014,
  };

  // Default and explicit showCost: false hide dollar cost for non-admin members.
  assert.equal(
    formatTurnMetadataSummary(fullMeta),
    "claude-opus-5-5 · high · 4.2s · 1.8k tok",
  );
  assert.equal(
    formatTurnMetadataSummary(fullMeta, { showCost: false }),
    "claude-opus-5-5 · high · 4.2s · 1.8k tok",
  );

  // Admin view (showCost: true) includes formatted USD cost.
  assert.equal(
    formatTurnMetadataSummary(fullMeta, { showCost: true }),
    "claude-opus-5-5 · high · 4.2s · 1.8k tok · $0.014",
  );

  // Avoid repeating `-high` when model id already encodes the reasoning level.
  assert.deepEqual(
    formatTurnMetadataParts({
      model: "gemini-4-neon-high",
      reasoningLevel: "high",
      inputTokens: 8200,
      outputTokens: 1800,
    }),
    ["gemini-4-neon-high", "10k tok"],
  );

  assert.equal(
    formatTurnMetadataSummary({
      model: "auto",
      reasoningLevel: "off",
      durationMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    }, { showCost: true }),
    "",
  );
});

test("extractProviderCostUsd sums reported step costs without fabricating estimates", () => {
  assert.equal(
    extractProviderCostUsd([
      { providerMetadata: { openrouter: { usage: { cost: 0.006 } } } },
      { providerMetadata: { openrouter: { usage: { cost: 0.008 } } } },
    ]),
    0.014,
  );
  assert.equal(
    extractProviderCostUsd([], { openrouter: { cost: 0.025 } }),
    0.025,
  );
  assert.equal(extractProviderCostUsd([{ providerMetadata: {} }], undefined), null);
});

test("cleanReplyTextForCopy strips spoken comment markers outside fenced code blocks", () => {
  const raw = [
    "<!-- spoken: Short voice summary here. -->",
    "Here is the full reply.",
    "",
    "```html",
    "<!-- spoken: keep inside code example -->",
    "```",
  ].join("\n");
  assert.equal(
    cleanReplyTextForCopy(raw),
    "Here is the full reply.\n\n```html\n<!-- spoken: keep inside code example -->\n```",
  );
});

test("harness transcript parsers surface real per-turn metadata and omit meta when empty", async () => {
  const ts = "2027-01-01T22:00:00.000Z";

  // Claude Code
  const claudeEvents = parseClaude({
    type: "assistant",
    uuid: "c1",
    timestamp: ts,
    isSidechain: false,
    durationMs: 4200,
    costUSD: 0.014,
    message: {
      role: "assistant",
      model: "claude-opus-5-5",
      content: [{ type: "text", text: "Done." }],
      usage: {
        input_tokens: 100,
        cache_creation_input_tokens: 200,
        cache_read_input_tokens: 900,
        output_tokens: 600,
      },
    },
  });
  assert.deepEqual(claudeEvents[0].item.meta, {
    model: "claude-opus-5-5",
    durationMs: 4200,
    inputTokens: 1200,
    outputTokens: 600,
    costUsd: 0.014,
  });

  // Claude minimal fixture without usage/model omits meta cleanly.
  const claudeMinimal = parseClaude({
    type: "assistant",
    uuid: "c2",
    timestamp: ts,
    isSidechain: false,
    message: { role: "assistant", content: [{ type: "text", text: "Plain." }] },
  });
  assert.equal("meta" in claudeMinimal[0].item, false);

  // pi
  const piEvents = parsePi({
    type: "message",
    id: "p1",
    timestamp: ts,
    message: {
      role: "assistant",
      model: "grok-4.7-build-fast",
      thinkingLevel: "high",
      durationMs: 6236,
      usage: {
        input: 22767,
        output: 74,
        cacheRead: 1152,
        cacheWrite: 0,
        totalTokens: 23993,
        cost: { total: 0.093108 },
      },
      content: [{ type: "text", text: "Shipped." }],
    },
  });
  assert.deepEqual(piEvents[0].item.meta, {
    model: "grok-4.7-build-fast",
    reasoningLevel: "high",
    durationMs: 6236,
    inputTokens: 23919,
    outputTokens: 74,
    totalTokens: 23993,
    costUsd: 0.093108,
  });

  // Codex
  const codexEvents = parseCodex({
    type: "event_msg",
    timestamp: ts,
    payload: {
      type: "item_completed",
      content_token_count: 347,
      started_at_ms: 1000,
      completed_at_ms: 5200,
      item: {
        type: "AgentMessage",
        id: "cx1",
        content: [{ type: "output_text", text: "Verified." }],
      },
    },
  });
  assert.deepEqual(codexEvents[0].item.meta, {
    durationMs: 4200,
    outputTokens: 347,
  });

  // Antigravity
  const agyEvents = parseAgy({
    step_index: 12,
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: ts,
    model: "gemini-4-neon-high",
    input_tokens: 800,
    cache_read_tokens: 1000,
    output_tokens: 200,
    content: "Ready.",
  });
  assert.deepEqual(agyEvents[0].item.meta, {
    model: "gemini-4-neon-high",
    inputTokens: 1800,
    outputTokens: 200,
  });

  // End-to-end readTranscript passthrough through render()
  const dir = mkdtempSync(join(tmpdir(), "turn-meta-tr-"));
  try {
    _resetCaches?.();
    const logPath = join(dir, "claude.jsonl");
    writeFileSync(
      logPath,
      JSON.stringify({
        type: "assistant",
        uuid: "c3",
        timestamp: ts,
        isSidechain: false,
        message: {
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "All tests pass." }],
          usage: { input_tokens: 1000, output_tokens: 800 },
        },
      }) + "\n",
    );
    const tr = await readTranscript({ source: "claude", path: logPath, fs: undefined }, { limit: 10 });
    assert.equal(tr.items.length, 1);
    assert.deepEqual(tr.items[0].meta, {
      model: "claude-opus-5-5",
      inputTokens: 1000,
      outputTokens: 800,
    });
  } finally {
    _resetCaches?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TurnHoverFooter gates cost behind showCost, strips spoken markers on copy, announces status, and handles unmount safely", async () => {
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);

  clipboardText = "";
  clipboardShouldReject = false;
  execCommandCopyCount = 0;

  const sampleMeta = {
    model: "anthropic/claude-opus-5-5",
    reasoningLevel: "high",
    durationMs: 4200,
    inputTokens: 1200,
    outputTokens: 600,
    costUsd: 0.014,
  };

  try {
    // Default showCost (false) omits dollar cost while keeping Copy + model/reasoning/duration/tokens.
    await act(async () => {
      root.render(
        React.createElement(TurnHoverFooter, {
          messageId: "m-1",
          copyText: "<!-- spoken: Short voice summary. -->\nFull **markdown** reply.",
          metadata: sampleMeta,
        }),
      );
    });

    const footer = container.querySelector('[data-turn-footer="m-1"]') as HTMLElement | null;
    assert.ok(footer, "footer should render");
    assert.match(footer.className, /opacity-0/);
    assert.match(footer.className, /group-hover\/msg:opacity-100/);
    assert.match(footer.className, /group-focus-within\/msg:opacity-100/);
    assert.match(footer.className, /\[@media\(hover:none\)\]:opacity-100/);
    assert.equal(container.querySelector("[data-read-aloud]"), null);

    const memberMetaEl = container.querySelector('[data-turn-meta="m-1"]') as HTMLElement | null;
    assert.ok(memberMetaEl, "metadata strip should render for non-admin");
    assert.equal(memberMetaEl.textContent, "claude-opus-5-5·high·4.2s·1.8k tok");
    assert.equal(memberMetaEl.textContent?.includes("$"), false, "non-admin view must not display dollar cost");

    // Admin view (showCost: true) displays formatted USD cost.
    await act(async () => {
      root.render(
        React.createElement(TurnHoverFooter, {
          messageId: "m-1",
          copyText: "<!-- spoken: Short voice summary. -->\nFull **markdown** reply.",
          metadata: sampleMeta,
          showCost: true,
        }),
      );
    });

    const metaEl = container.querySelector('[data-turn-meta="m-1"]') as HTMLElement | null;
    assert.ok(metaEl, "metadata strip should render");
    assert.equal(metaEl.textContent, "claude-opus-5-5·high·4.2s·1.8k tok·$0.014");
    assert.equal(metaEl.getAttribute("title"), "1,200 in · 600 out");

    const copyBtn = container.querySelector('[data-turn-copy="m-1"]') as HTMLButtonElement | null;
    assert.ok(copyBtn, "copy button should render");
    assert.equal(copyBtn.getAttribute("aria-label"), "Copy reply");
    assert.equal(copyBtn.textContent, "Copy");

    const liveRegion = container.querySelector('[role="status"][aria-live="polite"]') as HTMLElement | null;
    assert.ok(liveRegion, "polite status live region should render");
    assert.equal(liveRegion.textContent, "");

    await act(async () => {
      copyBtn.click();
      await Promise.resolve();
    });

    assert.equal(clipboardText, "Full **markdown** reply.");
    assert.equal(copyBtn.getAttribute("aria-label"), "Copied reply");
    assert.equal(copyBtn.textContent, "Copied");
    assert.equal(liveRegion.textContent, "Reply copied to clipboard");
    assert.match(footer.className, /opacity-100/);

    // Verify textarea fallback when navigator.clipboard rejects.
    clipboardText = "";
    clipboardShouldReject = true;
    await act(async () => {
      copyBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(execCommandCopyCount, 1);
    assert.equal(clipboardText, "Full **markdown** reply.");

    // Verify alwaysVisible + actions + debugContent mode.
    await act(async () => {
      root.render(
        React.createElement(TurnHoverFooter, {
          messageId: "m-2",
          copyText: "Debug reply",
          alwaysVisible: true,
          actions: React.createElement("button", { type: "button", "data-retry": "true" }, "Retry"),
          debugContent: React.createElement("span", { "data-debug": "true" }, "debug telemetry"),
        }),
      );
    });
    const debugFooter = container.querySelector('[data-turn-footer="m-2"]') as HTMLElement | null;
    assert.ok(debugFooter);
    assert.match(debugFooter.className, /opacity-100/);
    assert.ok(container.querySelector('[data-retry="true"]'));
    assert.ok(container.querySelector('[data-debug="true"]'));
    assert.equal(container.querySelector('[data-turn-meta="m-2"]'), null);

    // Verify empty footer renders nothing.
    await act(async () => {
      root.render(React.createElement(TurnHoverFooter, { copyText: "   ", metadata: null }));
    });
    assert.equal(container.firstChild, null);
  } finally {
    clipboardShouldReject = false;
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
});

test("TurnHoverFooter ignores late clipboard resolution after unmount", async () => {
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container);

  let resolveCopy: () => void = () => {};
  const originalClipboard = win.navigator.clipboard;
  Object.defineProperty(win.navigator, "clipboard", {
    value: {
      writeText: () =>
        new Promise<void>((resolve) => {
          resolveCopy = resolve;
        }),
    },
    configurable: true,
  });

  try {
    await act(async () => {
      root.render(
        React.createElement(TurnHoverFooter, {
          messageId: "m-unmount",
          copyText: "Unmount test reply",
        }),
      );
    });
    const copyBtn = container.querySelector('[data-turn-copy="m-unmount"]') as HTMLButtonElement | null;
    assert.ok(copyBtn);
    copyBtn.click();

    await act(async () => {
      root.unmount();
    });

    // Resolving after unmount must not throw or schedule unmounted state updates.
    resolveCopy();
    await Promise.resolve();
    await Promise.resolve();
  } finally {
    Object.defineProperty(win.navigator, "clipboard", {
      value: originalClipboard,
      configurable: true,
    });
    container.remove();
  }
});

test("Read Aloud per-message UI button is removed from chat and session views while TurnHoverFooter is wired", () => {
  const brewChat = readFileSync(
    join(process.cwd(), "components", "brew-chat-workspace.tsx"),
    "utf8",
  );
  const sessionView = readFileSync(
    join(process.cwd(), "components", "sessions", "session-view.tsx"),
    "utf8",
  );
  const voiceMode = readFileSync(
    join(process.cwd(), "lib", "use-voice-mode.ts"),
    "utf8",
  );

  assert.equal(brewChat.includes("data-read-aloud"), false, "brew-chat-workspace must not render per-message Read Aloud button");
  assert.equal(brewChat.includes("onToggleReadAloud"), false, "MessageBubble must not wire onToggleReadAloud");
  assert.equal(brewChat.includes("<TurnHoverFooter"), true, "brew-chat-workspace must render TurnHoverFooter");
  assert.equal(brewChat.includes("showCost={Boolean(isAdminUser && !activeThreadReadOnly)}"), true, "brew-chat-workspace must gate cost display on admin + non-read-only");

  assert.equal(sessionView.includes("data-read-aloud"), false, "session-view must not render per-message Read Aloud button");
  assert.equal(sessionView.includes("showReadAloud"), false, "session-view must not compute showReadAloud");
  assert.equal(sessionView.includes("<TurnHoverFooter"), true, "session-view must render TurnHoverFooter");
  assert.equal(sessionView.includes("showCost={Boolean(showCost && !readOnly)}"), true, "session-view must gate cost display on showCost + non-read-only");

  // Verbal pull-on-demand voice plumbing remains intact.
  assert.equal(voiceMode.includes("readMessageAloud"), true, "verbal readMessageAloud plumbing must remain intact");
});
