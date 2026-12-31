// Real React + jsdom behavioral regression tests for PR #465 review findings:
// 1) Concurrent Open 403 + delayed Resolved 200 (and reverse) in mounted DecisionsPanel
// 2) loadEarlier in-flight across 403 denial + loadEarlier 403 itself in mounted SessionView
// 3) Cache scope change while DecisionsPanel & SessionView are mounted clears UI and reloads
// 4) Mounted ArtifactPane omits <img>/<audio> while visible={false} and renders them when visible={true}
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { JSDOM } from "jsdom";

register("./fixtures/tsx-loader.mjs", import.meta.url);

// Boot jsdom globals before importing client components.
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
  url: "http://127.0.0.1:3018/",
});
const win = dom.window;
Object.assign(globalThis, {
  window: win,
  document: win.document,
  HTMLElement: win.HTMLElement,
  HTMLButtonElement: win.HTMLButtonElement,
  HTMLTextAreaElement: win.HTMLTextAreaElement,
  HTMLInputElement: win.HTMLInputElement,
  Element: win.Element,
  Node: win.Node,
  Event: win.Event,
  CustomEvent: win.CustomEvent,
  MouseEvent: win.MouseEvent,
  KeyboardEvent: win.KeyboardEvent,
  DOMException: win.DOMException,
  localStorage: win.localStorage,
  sessionStorage: win.sessionStorage,
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { value: win.navigator, configurable: true });
win.HTMLElement.prototype.scrollIntoView = () => {};

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");

const decisionsCache = await import("../lib/decisions-cache" + ".ts");
const sessionCache = await import("../lib/session-cache" + ".ts");
const { DecisionsPanel } = await import("../components/orchestrator/decisions-panel" + ".tsx");
const { SessionView } = await import("../components/sessions/session-view" + ".tsx");
const { ArtifactPane } = await import("../components/artifact-pane" + ".tsx");
const { BrandingProvider } = await import("../components/branding-provider" + ".tsx");

after(() => {
  dom.window.close();
});

const flushMicrotasks = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 15));
  });
};

function makeDecision(id: string, seq: number, title: string, status: "pending" | "resolved") {
  return {
    id,
    seq,
    threadId: "t-dec",
    workerThreadId: null,
    workerTitle: null,
    workerRole: null,
    sourceKey: null,
    title,
    problem: `Problem for ${title}`,
    options: [{ label: "Ship it" }],
    recommendedIndex: 0,
    recommendationReason: null,
    priority: "normal" as const,
    reversibility: "reversible" as const,
    category: null,
    confidence: null,
    evidence: [],
    status,
    chosenIndex: status === "resolved" ? 0 : null,
    chosenLabel: status === "resolved" ? "Ship it" : null,
    note: null,
    snoozed: false,
    snoozedUntil: null,
    createdAt: "2026-12-04T00:00:00Z",
    updatedAt: "2026-12-04T00:00:00Z",
    resolvedAt: status === "resolved" ? "2026-12-04T00:05:00Z" : null,
    canRespond: status === "pending",
    kind: "choice" as const,
    steps: [],
    allowedActions: ["choose"],
    awaitingOrchestrator: false,
    chatAnsweredAt: null,
    actionOutcome: null,
    snoozeCount: 0,
    helpCount: 0,
    doneAfterMs: null,
    taskId: null,
    rationale: null,
  };
}

function makeWorker(threadId: string, title: string) {
  return {
    threadId,
    title,
    roleLabel: "Worker",
    status: "idle" as const,
    archived: false,
    harness: "claude",
    model: "claude-opus-5-5",
    effort: null,
    subWorkers: 0,
    children: [],
  };
}

// ─── 1. Concurrent Open 403 + delayed Resolved 200 (and reverse) in DecisionsPanel ───

test("DecisionsPanel: concurrent Open 403 blocks delayed Resolved 200, and Resolved 403 clears open cards + workers", async () => {
  decisionsCache.clearDecisionsCache();
  decisionsCache.setDecisionsCacheUser("alice|admin");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const savedFetch = globalThis.fetch;

  let releaseResolved!: () => void;
  let releaseOpen!: () => void;
  let openStatus = 200;
  let resolvedStatus = 200;
  let holdResolved = false;
  let holdOpen = false;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("status=resolved")) {
      if (holdResolved) await new Promise<void>((r) => { releaseResolved = r; });
      if (resolvedStatus !== 200) return new Response(JSON.stringify({ error: "Forbidden" }), { status: resolvedStatus });
      return new Response(JSON.stringify({ items: [makeDecision("r-secret", 1, "Secret Resolved Card", "resolved")] }), { status: 200 });
    }
    if (url.includes("/workers")) {
      return new Response(JSON.stringify({ items: [makeWorker("w-1", "Secret Worker")] }), { status: 200 });
    }
    if (holdOpen) await new Promise<void>((r) => { releaseOpen = r; });
    if (openStatus !== 200) return new Response(JSON.stringify({ error: "Forbidden" }), { status: openStatus });
    return new Response(JSON.stringify({ items: [makeDecision("o-secret", 2, "Secret Open Card", "pending")], resolvedCount: 1 }), { status: 200 });
  }) as typeof fetch;

  try {
    // Initial mount loads Alice's open card + worker cleanly.
    await act(async () => {
      root.render(React.createElement(DecisionsPanel, {
        threadId: "t-dec",
        withWorkers: true,
        refreshKey: "r1",
        cacheScopeKey: "alice|admin",
      }));
    });
    await flushMicrotasks();
    assert.ok(container.textContent?.includes("Secret Open Card"));
    assert.ok(container.textContent?.includes("Secret Worker"));

    // Start Resolved fetch (held) AND trigger an Open refresh that returns 403.
    holdResolved = true;
    const resolvedBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Resolved"));
    assert.ok(resolvedBtn);
    await act(async () => { resolvedBtn.click(); });

    openStatus = 403;
    await act(async () => {
      root.render(React.createElement(DecisionsPanel, {
        threadId: "t-dec",
        withWorkers: true,
        refreshKey: "r2",
        cacheScopeKey: "alice|admin",
      }));
    });
    await flushMicrotasks();

    // Open 403 cleared screen & evicted cache.
    assert.equal(container.textContent?.includes("Secret Open Card"), false);
    assert.equal(container.textContent?.includes("Secret Worker"), false);
    assert.equal(decisionsCache.getCachedDecisions("t-dec"), null);

    // Delayed Resolved 200 lands AFTER Open 403: must NOT restore private cards to screen or cache!
    releaseResolved();
    await flushMicrotasks();
    assert.equal(container.textContent?.includes("Secret Resolved Card"), false);
    assert.equal(decisionsCache.getCachedDecisions("t-dec"), null);

    // Reverse race: switch back to Open tab, seed open + worker, then hold Open 200 while Resolved returns 403.
    const openBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Open ("));
    assert.ok(openBtn);
    await act(async () => { openBtn.click(); });
    openStatus = 200;
    holdResolved = false;
    await act(async () => {
      root.render(React.createElement(DecisionsPanel, {
        threadId: "t-dec",
        withWorkers: true,
        refreshKey: "r3",
        cacheScopeKey: "alice|admin",
      }));
    });
    await flushMicrotasks();
    assert.ok(container.textContent?.includes("Secret Open Card"));
    assert.ok(container.textContent?.includes("Secret Worker"));

    // Trigger held Open 200 + immediate Resolved 403.
    holdOpen = true;
    resolvedStatus = 403;
    // Force an open refresh that stays pending while we click Resolved -> 403.
    await act(async () => {
      root.render(React.createElement(DecisionsPanel, {
        threadId: "t-dec",
        withWorkers: true,
        refreshKey: "r4",
        cacheScopeKey: "alice|admin",
      }));
    });
    // Switch to Resolved tab so loadResolved fires and hits 403.
    await act(async () => {
      const rBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Resolved"));
      rBtn?.click();
    });
    await flushMicrotasks();

    // Resolved 403 cleared open cards + workers + cache!
    assert.equal(container.textContent?.includes("Secret Worker"), false);
    assert.equal(decisionsCache.getCachedDecisions("t-dec"), null);

    // Delayed Open 200 lands AFTER Resolved 403: must NOT restore!
    releaseOpen();
    await flushMicrotasks();
    await act(async () => {
      const oBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Open ("));
      oBtn?.click();
    });
    assert.equal(container.textContent?.includes("Secret Open Card"), false);
    assert.equal(container.textContent?.includes("Secret Worker"), false);
    assert.equal(decisionsCache.getCachedDecisions("t-dec"), null);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    globalThis.fetch = savedFetch;
    decisionsCache.clearDecisionsCache();
  }
});

for (const mode of ["no_transcript", "pending", "unreachable"] as const) {
  test(`SessionView: a stalled first transcript (${mode}) offers Terminal and recovers without a reload`, async (t) => {
    sessionCache.clearSessionCache();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    t.mock.getter(document, "visibilityState", () => "visible");
    let recovered = false;
    let resolved = 0;
    let screenReads = 0;
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/transcript")) {
        if (recovered) return Response.json({ items: [
          { id: "u1", role: "user", text: "First prompt" },
          { id: "a1", role: "assistant", text: "Recovered reply" },
        ] });
        if (mode === "no_transcript") return Response.json({ code: mode }, { status: 404 });
        if (mode === "unreachable") throw new TypeError("Transcript temporarily unreachable");
        return Response.json({ items: [], pending: true, live_cursor: "pending-cursor" });
      }
      if (url.endsWith("/screen")) return Response.json({ text: `Live pane ${++screenReads}` });
      return Response.json({ session: { harness: "claude", model: null, cwd: "/workspace", closed_at: null }, pane: null });
    });

    const pendingStart = { text: "First prompt", starting: false };
    const draw = (showTerminal = false) => root.render(React.createElement(SessionView, {
      threadId: "t-stalled", harnessId: "claude", status: "idle", liveTick: "start",
      pendingStart, showTerminal, onOpenTerminal: () => draw(true),
      onPendingStartResolved: () => { resolved++; },
    }));
    const tick = (ms: number) => act(async () => { t.mock.timers.tick(ms); });
    const terminalButton = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Open Terminal");

    try {
      await act(async () => { draw(); });
      await tick(0);
      await tick(19_999);
      assert.match(container.textContent ?? "", /Getting Claude Code set up/);
      assert.equal(terminalButton(), undefined);
      await tick(1);
      assert.match(container.textContent ?? "", /Chat is still waiting for the transcript/);
      assert.doesNotMatch(container.textContent ?? "", /Getting Claude Code set up/);
      assert.match(container.textContent ?? "", /First prompt/);
      assert.ok(terminalButton());
      assert.equal(resolved, 0);
      await act(async () => { terminalButton()!.click(); });
      await tick(3000);
      assert.match(container.querySelector("pre")?.textContent ?? "", /Live pane/);
      const previousReads = screenReads;
      await tick(3000);
      assert.ok(screenReads > previousReads, "terminal stays live while idle");
      await act(async () => { draw(false); });
      assert.ok(terminalButton(), "switching back shows Chat again while it waits");

      recovered = true;
      await tick(1500);
      assert.match(container.textContent ?? "", /Recovered reply/);
      assert.equal(container.textContent?.match(/First prompt/g)?.length, 1);
      assert.equal(terminalButton(), undefined);
      assert.equal(resolved, 1);
    } finally {
      await act(async () => { root.unmount(); });
      container.remove();
      sessionCache.clearSessionCache();
    }
  });
}

// ─── 2. SessionView: loadEarlier across 403 denial + loadEarlier 403 itself ───

test("SessionView: in-flight loadEarlier cannot restore state after 403 denial, and loadEarlier 403 evicts & clears", async () => {
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("alice|admin");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const savedFetch = globalThis.fetch;

  let releaseBefore!: () => void;
  let holdBefore = false;
  let beforeStatus = 200;
  let infoStatus = 200;
  let tailStatus = 200;

  // Pre-seed cache with a page + beforeCursor so "Load earlier" button renders immediately.
  sessionCache.setCachedSession("t-page", {
    session: { harness: "claude", model: "claude-opus-5-5", cwd: "/priv", closed_at: null },
    pane: null,
    items: [{ id: "m2", role: "assistant", text: "Current private message" }],
    beforeCursor: "b1",
    liveCursor: "c1",
    noTranscript: false,
    fetchedAt: Date.now(),
    infoFetchedAt: Date.now(),
  });

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("before=b1")) {
      if (holdBefore) await new Promise<void>((r) => { releaseBefore = r; });
      if (beforeStatus !== 200) return new Response(JSON.stringify({ error: "Forbidden" }), { status: beforeStatus });
      return new Response(JSON.stringify({
        items: [{ id: "m1", role: "assistant", text: "Older private message" }],
        before_cursor: null,
      }), { status: 200 });
    }
    if (url.includes("/transcript")) {
      if (tailStatus !== 200) return new Response(JSON.stringify({ error: "Forbidden" }), { status: tailStatus });
      return new Response(JSON.stringify({ items: [], live_cursor: "c1" }), { status: 200 });
    }
    if (infoStatus !== 200) return new Response(JSON.stringify({ error: "Forbidden" }), { status: infoStatus });
    return new Response(JSON.stringify({
      session: { harness: "claude", model: "claude-opus-5-5", cwd: "/priv", closed_at: null },
      pane: null,
    }), { status: 200 });
  }) as typeof fetch;

  try {
    await act(async () => {
      root.render(React.createElement(SessionView, {
        threadId: "t-page",
        harnessId: "claude",
        status: "idle",
        liveTick: "tick-1",
        showTerminal: false,
        cacheScopeKey: "alice|admin",
      }));
    });
    await flushMicrotasks();
    assert.ok(container.textContent?.includes("Current private message"));

    // Start loadEarlier (held) while a concurrent liveTick refresh hits 403!
    holdBefore = true;
    const earlierBtn = [...container.querySelectorAll("button")].find((b) => /earlier/i.test(b.textContent || ""));
    assert.ok(earlierBtn, "Load earlier button should be rendered");
    await act(async () => { earlierBtn.click(); });

    infoStatus = 403;
    tailStatus = 403;
    await act(async () => {
      root.render(React.createElement(SessionView, {
        threadId: "t-page",
        harnessId: "claude",
        status: "idle",
        liveTick: "tick-2",
        showTerminal: false,
        cacheScopeKey: "alice|admin",
      }));
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 200)); });

    assert.equal(container.textContent?.includes("Current private message"), false);
    assert.equal(sessionCache.getCachedSession("t-page"), null);

    // Now release the pending loadEarlier 200: must NOT restore private text to screen or cache!
    releaseBefore();
    await flushMicrotasks();
    assert.equal(container.textContent?.includes("Older private message"), false);
    assert.equal(sessionCache.getCachedSession("t-page"), null);

    // Sub-case 2: loadEarlier itself returns 403 -> evicts cache and clears displayed state.
    infoStatus = 200;
    tailStatus = 200;
    holdBefore = false;
    beforeStatus = 403;
    sessionCache.setCachedSession("t-page-2", {
      session: { harness: "claude", model: "claude-opus-5-5", cwd: "/priv", closed_at: null },
      pane: null,
      items: [{ id: "m9", role: "assistant", text: "Visible before 403 pagination" }],
      beforeCursor: "b1",
      liveCursor: "c1",
      noTranscript: false,
      fetchedAt: Date.now(),
      infoFetchedAt: Date.now(),
    });
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-page-2",
        threadId: "t-page-2",
        harnessId: "claude",
        status: "idle",
        liveTick: "tick-1",
        showTerminal: false,
        cacheScopeKey: "alice|admin",
      }));
    });
    await flushMicrotasks();
    assert.ok(container.textContent?.includes("Visible before 403 pagination"));

    const earlierBtn2 = [...container.querySelectorAll("button")].find((b) => /earlier/i.test(b.textContent || ""));
    assert.ok(earlierBtn2);
    await act(async () => { earlierBtn2.click(); });
    await flushMicrotasks();

    assert.equal(container.textContent?.includes("Visible before 403 pagination"), false);
    assert.equal(sessionCache.getCachedSession("t-page-2"), null);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    globalThis.fetch = savedFetch;
    sessionCache.clearSessionCache();
  }
});

// ─── 3. Cache scope change while mounted clears displayed state & reloads ───

test("Cache scope change while DecisionsPanel & SessionView are mounted clears displayed state and re-fetches", async () => {
  decisionsCache.clearDecisionsCache();
  sessionCache.clearSessionCache();
  decisionsCache.setDecisionsCacheUser("alice|admin|1");
  sessionCache.setSessionCacheUser("alice|admin|1");

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const savedFetch = globalThis.fetch;

  let currentOwner = "alice";
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(`${currentOwner}:${url}`);
    if (url.includes("/orchestrator/decisions")) {
      if (currentOwner === "bob") return new Response(JSON.stringify({ items: [makeDecision("b1", 1, "Bob Card", "pending")], resolvedCount: 0 }), { status: 200 });
      return new Response(JSON.stringify({ items: [makeDecision("a1", 1, "Alice Private Card", "pending")], resolvedCount: 0 }), { status: 200 });
    }
    if (url.includes("/orchestrator/workers")) {
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    }
    if (url.includes("/transcript")) {
      if (currentOwner === "bob") return new Response(JSON.stringify({ items: [{ id: "bm1", role: "assistant", text: "Bob Transcript" }], live_cursor: "bc1" }), { status: 200 });
      return new Response(JSON.stringify({ items: [{ id: "am1", role: "assistant", text: "Alice Private Transcript" }], live_cursor: "ac1" }), { status: 200 });
    }
    return new Response(JSON.stringify({
      session: { harness: "claude", model: "claude-opus-5-5", cwd: "/", closed_at: null },
      pane: null,
    }), { status: 200 });
  }) as typeof fetch;

  try {
    await act(async () => {
      root.render(React.createElement(
        React.Fragment,
        null,
        React.createElement(DecisionsPanel, { threadId: "t-scope", withWorkers: false, cacheScopeKey: "alice|admin|1" }),
        React.createElement(SessionView, { threadId: "t-scope", harnessId: "claude", status: "idle", liveTick: "1", showTerminal: false, cacheScopeKey: "alice|admin|1" }),
      ));
    });
    await flushMicrotasks();
    assert.ok(container.textContent?.includes("Alice Private Card"));
    assert.ok(container.textContent?.includes("Alice Private Transcript"));

    // Flip scope synchronously (as BrewChatWorkspace does during render) and re-render mounted views.
    currentOwner = "bob";
    decisionsCache.setDecisionsCacheUser("bob|member|0");
    sessionCache.setSessionCacheUser("bob|member|0");
    await act(async () => {
      root.render(React.createElement(
        React.Fragment,
        null,
        React.createElement(DecisionsPanel, { threadId: "t-scope", withWorkers: false, cacheScopeKey: "bob|member|0" }),
        React.createElement(SessionView, { threadId: "t-scope", harnessId: "claude", status: "idle", liveTick: "1", showTerminal: false, cacheScopeKey: "bob|member|0" }),
      ));
    });
    await flushMicrotasks();

    assert.equal(container.textContent?.includes("Alice Private Card"), false);
    assert.equal(container.textContent?.includes("Alice Private Transcript"), false);
    assert.ok(container.textContent?.includes("Bob Card"));
    assert.ok(container.textContent?.includes("Bob Transcript"));
    assert.ok(urls.some((u) => u.startsWith("bob:/api/orchestrator/decisions")));
    assert.ok(urls.some((u) => u.startsWith("bob:/api/sessions/t-scope/transcript?limit=60")));
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    globalThis.fetch = savedFetch;
    decisionsCache.clearDecisionsCache();
    sessionCache.clearSessionCache();
  }
});

// ─── 4. Mounted ArtifactPane omits <img>/<audio> while visible={false} ───

test("Mounted ArtifactPane omits <img> and <audio> while hidden and renders them when visible", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  const branding = {
    appName: "Stranger Agents",
    assistantName: "Botley",
    tagline: "",
    description: "",
    favicon: "/favicon.ico",
    iconDir: "/icons",
  };
  const imgArt = {
    id: "wsfile:artifacts/shot.png",
    threadId: "t-img",
    path: "artifacts/shot.png",
    title: "shot.png",
    content: "",
    contentType: "image",
    renderMode: "plain-text" as const,
    versions: [],
    createdAt: "2026-12-04T00:00:00Z",
    updatedAt: "2026-12-04T00:00:00Z",
  };
  const audioArt = { ...imgArt, id: "wsfile:artifacts/clip.mp3", path: "artifacts/clip.mp3", title: "clip.mp3", contentType: "audio" };

  const renderPane = async (artifact: typeof imgArt, visible: boolean) => {
    await act(async () => {
      root.render(React.createElement(
        BrandingProvider,
        { branding },
        React.createElement(ArtifactPane, {
          artifacts: [artifact],
          activeArtifactId: artifact.id,
          threadId: "t-img",
          isStreaming: false,
          onArtifactChange: () => {},
          onSelectArtifact: () => {},
          onDeleteArtifact: () => {},
          visible,
        }),
      ));
    });
  };

  try {
    await renderPane(imgArt, false);
    assert.equal(container.querySelector("img"), null);
    await renderPane(imgArt, true);
    const img = container.querySelector("img");
    assert.ok(img);
    assert.ok(img.getAttribute("src")?.includes("workspace-artifacts?raw=artifacts%2Fshot.png"));

    await renderPane(audioArt, false);
    assert.equal(container.querySelector("audio"), null);
    await renderPane(audioArt, true);
    assert.ok(container.querySelector("audio"));
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

// ─── 5. Read-only SessionView: denied vs no_transcript UI ───

test("SessionView readOnly: denied 404 shows access notice without fake empty transcript or interactive terminal", async () => {
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("viewer|admin");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const savedFetch = globalThis.fetch;

  globalThis.fetch = (async () => {
    return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
  }) as typeof fetch;

  try {
    await act(async () => {
      root.render(React.createElement(SessionView, {
        threadId: "t-ro-denied",
        harnessId: "claude",
        status: "idle",
        liveTick: "1",
        showTerminal: false,
        readOnlyBar: React.createElement("div", null, "Read-only"),
        cacheScopeKey: "viewer|admin",
      }));
    });
    await flushMicrotasks();

    const text = container.textContent ?? "";
    assert.ok(text.includes("You can\u2019t view this session\u2019s transcript"), text);
    assert.equal(text.includes("No transcript to show yet."), false);
    assert.equal(text.includes("Click the terminal to type into it"), false);
    assert.equal(container.querySelector("pre"), null);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    globalThis.fetch = savedFetch;
    sessionCache.clearSessionCache();
  }
});

test("SessionView: 404s while our own first message is starting the session don't show the access notice", async () => {
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("owner|admin");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const savedFetch = globalThis.fetch;

  // Chat not saved yet (guard 404), then saved but no session row yet (no_session).
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return calls === 1
      ? new Response(JSON.stringify({ error: "Not found" }), { status: 404 })
      : new Response(JSON.stringify({ error: "This chat has no session", code: "no_session" }), { status: 404 });
  }) as typeof fetch;

  const props = {
    key: "t-starting",
    threadId: "t-starting",
    harnessId: "claude",
    status: "idle" as const,
    liveTick: "1",
    showTerminal: false,
    cacheScopeKey: "owner|admin",
  };
  try {
    await act(async () => {
      root.render(React.createElement(SessionView, { ...props, pendingStart: { text: "hello there", starting: true } }));
    });
    await flushMicrotasks();

    let text = container.textContent ?? "";
    assert.ok(calls >= 2, `expected info + transcript fetches, got ${calls}`);
    assert.equal(text.includes("You can\u2019t view this session\u2019s transcript"), false, text);
    assert.ok(text.includes("hello there"), text);

    // Without a start in flight, a 404 is a real denial.
    await act(async () => {
      root.render(React.createElement(SessionView, { ...props, key: "t-starting-2", threadId: "t-starting-2", pendingStart: null }));
    });
    await flushMicrotasks();
    text = container.textContent ?? "";
    assert.ok(text.includes("You can\u2019t view this session\u2019s transcript"), text);

    // A 403 during a start (e.g. sign-in expired) is still shown, not hidden behind the pending message.
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 })) as typeof fetch;
    await act(async () => {
      root.render(React.createElement(SessionView, { ...props, key: "t-starting-3", threadId: "t-starting-3", pendingStart: { text: "hello again", starting: false } }));
    });
    await flushMicrotasks();
    text = container.textContent ?? "";
    assert.ok(text.includes("You can\u2019t view this session\u2019s transcript"), text);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    globalThis.fetch = savedFetch;
    sessionCache.clearSessionCache();
  }
});

test("SessionView readOnly: no_transcript shows plain empty notice for claude and shell without terminal prompt", async () => {
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("viewer|admin");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const savedFetch = globalThis.fetch;

  let currentHarness = "claude";
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/transcript")) {
      return new Response(JSON.stringify({ error: "No transcript was saved for this session", code: "no_transcript" }), { status: 404 });
    }
    return new Response(JSON.stringify({
      session: { harness: currentHarness, model: null, cwd: "", closed_at: null },
      pane: null,
      viewer: true,
    }), { status: 200 });
  }) as typeof fetch;

  try {
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-ro-empty-claude",
        threadId: "t-ro-empty-claude",
        harnessId: "claude",
        status: "idle",
        liveTick: "1",
        showTerminal: false,
        readOnlyBar: React.createElement("div", null, "Read-only"),
        cacheScopeKey: "viewer|admin",
      }));
    });
    await flushMicrotasks();

    let text = container.textContent ?? "";
    assert.ok(text.includes("No transcript to show yet."), text);
    assert.equal(text.includes("Click the terminal to type into it"), false);
    assert.equal(container.querySelector("pre"), null);

    currentHarness = "shell";
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-ro-empty-shell",
        threadId: "t-ro-empty-shell",
        harnessId: "shell",
        status: "idle",
        liveTick: "1",
        showTerminal: false,
        readOnlyBar: React.createElement("div", null, "Read-only"),
        cacheScopeKey: "viewer|admin",
      }));
    });
    await flushMicrotasks();

    text = container.textContent ?? "";
    assert.ok(text.includes("Shell sessions don\u2019t have a transcript to view read-only."), text);
    assert.equal(text.includes("Click the terminal to type into it"), false);
    assert.equal(container.querySelector("pre"), null);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    globalThis.fetch = savedFetch;
    sessionCache.clearSessionCache();
  }
});
