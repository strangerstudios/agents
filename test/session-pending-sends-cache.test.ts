// Unit + React/jsdom behavioral tests for SessionView pendingSends persistence
// across thread switches, Chat <-> Terminal toggles, tab reloads, resets, and closures.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { JSDOM } from "jsdom";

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

const sessionCache = await import("../lib/session-cache" + ".ts");
const { SessionView } = await import("../components/sessions/session-view" + ".tsx");

after(() => {
  dom.window.close();
});

const flushMicrotasks = async (ms = 25) => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
};

function setNativeTextareaValue(el: HTMLTextAreaElement, value: string) {
  const proto = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value");
  proto?.set?.call(el, value);
  el.dispatchEvent(new win.Event("input", { bubbles: true }));
}

function submitComposer(container: HTMLElement, text: string) {
  const textarea = container.querySelector("textarea");
  assert.ok(textarea, "expected composer textarea");
  setNativeTextareaValue(textarea, text);
}

function findSendButton(container: HTMLElement): HTMLButtonElement {
  const btn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.getAttribute("aria-label") === "Send" || b.title === "Send (Enter)" || b.textContent?.trim() === "Send",
  );
  assert.ok(btn, "expected Send button");
  return btn;
}

// ─── 1. session-cache + sessionStorage unit tests ───

test("pendingSends persists across LRU eviction, tab reload, and feature-flag hydration for the same user", () => {
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("alice@example.com|admin|1|1|1|1|ws1");

  const now = Date.now();
  sessionCache.setCachedPendingSends("t-steer", [
    { id: "p1", text: "steer mid-turn", need: 2, after: "a1", ahead: 0, sentAt: now },
  ], now);

  // Evict t-steer from the 20-entry transcript LRU cache: pendingSends still survives.
  for (let i = 0; i < sessionCache.SESSION_CACHE_MAX_ENTRIES + 5; i++) {
    sessionCache.setCachedSession(`t-other-${i}`, { items: [], liveCursor: `c-${i}`, fetchedAt: now + i });
  }
  assert.equal(sessionCache.getCachedSession("t-steer"), null);
  assert.deepEqual(
    sessionCache.getCachedPendingSends("t-steer", now + 1000).map((p: { id: string }) => p.id),
    ["p1"],
  );

  // Simulate browser tab reload: keep sessionStorage payload, wipe all in-memory state.
  const rawStored = win.sessionStorage.getItem(sessionCache.PENDING_SENDS_STORAGE_KEY);
  assert.ok(rawStored, "expected pendingSends persisted in sessionStorage");
  sessionCache.clearSessionCache();
  win.sessionStorage.setItem(sessionCache.PENDING_SENDS_STORAGE_KEY, rawStored);

  // Reload auth hydration (null -> user before features load -> user after features load).
  sessionCache.setSessionCacheUser("alice@example.com|admin|0|0|0|0|ws1");
  sessionCache.setSessionCacheUser("alice@example.com|admin|1|1|1|1|ws1");

  const restored = sessionCache.getCachedPendingSends("t-steer", now + 5000);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].text, "steer mid-turn");
  assert.equal(restored[0].after, "a1");
  assert.equal(restored[0].ahead, 0);

  sessionCache.clearSessionCache();
});

test("pendingSends clears on forgetSession, user switch, logout, and TTL expiration", () => {
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("alice@example.com|admin|1");
  const now = Date.now();

  sessionCache.setCachedPendingSends("t-1", [{ id: "p1", text: "one", need: 1, sentAt: now }], now);
  sessionCache.setCachedPendingSends("t-2", [{ id: "p2", text: "two", need: 1, sentAt: now }], now);

  // forgetSession removes only t-1 from memory and sessionStorage.
  sessionCache.forgetSession("t-1");
  assert.deepEqual(sessionCache.getCachedPendingSends("t-1", now + 100), []);
  assert.equal(sessionCache.getCachedPendingSends("t-2", now + 100).length, 1);

  // Past TTL: pruned automatically and removed from storage.
  assert.deepEqual(
    sessionCache.getCachedPendingSends("t-2", now + sessionCache.PENDING_SENDS_TTL_MS + 1),
    [],
  );
  assert.equal(win.sessionStorage.getItem(sessionCache.PENDING_SENDS_STORAGE_KEY), null);

  // Re-populate, then switch user -> wipes both memory and sessionStorage.
  sessionCache.setCachedPendingSends("t-3", [{ id: "p3", text: "secret steer", need: 1, sentAt: now }], now);
  sessionCache.setSessionCacheUser("bob@example.com|member|0");
  assert.deepEqual(sessionCache.getCachedPendingSends("t-3", now + 100), []);
  assert.equal(win.sessionStorage.getItem(sessionCache.PENDING_SENDS_STORAGE_KEY), null);

  // Logout (setSessionCacheUser(null)) wipes storage too.
  sessionCache.setCachedPendingSends("t-4", [{ id: "p4", text: "bob steer", need: 1, sentAt: now }], now);
  sessionCache.setSessionCacheUser(null);
  assert.deepEqual(sessionCache.getCachedPendingSends("t-4", now + 100), []);
  assert.equal(win.sessionStorage.getItem(sessionCache.PENDING_SENDS_STORAGE_KEY), null);

  sessionCache.clearSessionCache();
});

test("pendingSends handles invalid sessionStorage data, caps, and quota errors gracefully", () => {
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("alice@example.com|admin|1");
  const now = 1_700_000_000_000;

  // 1) Corrupt JSON: returns [] and self-heals by removing corrupt key.
  win.sessionStorage.setItem(sessionCache.PENDING_SENDS_STORAGE_KEY, "{not-valid-json");
  assert.deepEqual(sessionCache.getCachedPendingSends("t-corrupt", now), []);
  assert.equal(win.sessionStorage.getItem(sessionCache.PENDING_SENDS_STORAGE_KEY), null);

  // 2) Wrong schema version: rejected cleanly.
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("alice@example.com|admin|1");
  win.sessionStorage.setItem(sessionCache.PENDING_SENDS_STORAGE_KEY, JSON.stringify({ v: 99, user: "alice@example.com", threads: {} }));
  assert.deepEqual(sessionCache.getCachedPendingSends("t-bad-ver", now), []);
  assert.equal(win.sessionStorage.getItem(sessionCache.PENDING_SENDS_STORAGE_KEY), null);

  // 3) Mixed valid + malformed entries: keeps valid, drops malformed.
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("alice@example.com|admin|1");
  win.sessionStorage.setItem(sessionCache.PENDING_SENDS_STORAGE_KEY, JSON.stringify({
    v: 1,
    user: "alice@example.com",
    threads: {
      "t-mixed": {
        updatedAt: now,
        sends: [
          { id: "", text: "missing id", need: 1 },
          { id: "bad-need", text: "zero need", need: 0 },
          { id: "ok-1", text: "valid steer", need: 2, after: "a1", ahead: 0, sentAt: now },
        ],
      },
    },
  }));
  const mixed = sessionCache.getCachedPendingSends("t-mixed", now + 50);
  assert.deepEqual(mixed, [{ id: "ok-1", text: "valid steer", need: 2, after: "a1", ahead: 0, sentAt: now }]);

  // 3b) Once hydrated for the active user, repeated polls do not re-read sessionStorage.
  const origGetItem = win.sessionStorage.getItem.bind(win.sessionStorage);
  let storageReads = 0;
  win.sessionStorage.getItem = ((k: string) => {
    if (k === sessionCache.PENDING_SENDS_STORAGE_KEY) storageReads += 1;
    return origGetItem(k);
  }) as typeof win.sessionStorage.getItem;
  try {
    assert.deepEqual(sessionCache.getCachedPendingSends("t-empty-1", now + 60), []);
    assert.deepEqual(sessionCache.getCachedPendingSends("t-empty-2", now + 70), []);
    assert.equal(storageReads, 0);
  } finally {
    win.sessionStorage.getItem = origGetItem;
  }

  // 4) Caps: > PENDING_SENDS_MAX_THREADS evicts oldest threads in storage.
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("alice@example.com|admin|1");
  for (let i = 0; i < sessionCache.PENDING_SENDS_MAX_THREADS + 5; i++) {
    sessionCache.setCachedPendingSends(`t-cap-${i}`, [{ id: `p-${i}`, text: `msg ${i}`, need: 1, sentAt: now + i }], now + i);
  }
  const storedRaw = win.sessionStorage.getItem(sessionCache.PENDING_SENDS_STORAGE_KEY);
  assert.ok(storedRaw);
  const storedParsed = JSON.parse(storedRaw) as { threads: Record<string, unknown> };
  assert.equal(Object.keys(storedParsed.threads).length, sessionCache.PENDING_SENDS_MAX_THREADS);
  assert.equal("t-cap-0" in storedParsed.threads, false);
  assert.equal(`t-cap-${sessionCache.PENDING_SENDS_MAX_THREADS + 4}` in storedParsed.threads, true);

  // 5) QuotaExceededError on setItem: never throws, keeps entry in memory.
  const origSetItem = win.sessionStorage.setItem.bind(win.sessionStorage);
  win.sessionStorage.setItem = () => {
    throw new win.DOMException("Quota exceeded", "QuotaExceededError");
  };
  try {
    sessionCache.setCachedPendingSends("t-quota", [{ id: "pq", text: "in-memory fallback", need: 1, sentAt: now }], now);
    assert.deepEqual(
      sessionCache.getCachedPendingSends("t-quota", now + 10).map((p: { text: string }) => p.text),
      ["in-memory fallback"],
    );
  } finally {
    win.sessionStorage.setItem = origSetItem;
    sessionCache.clearSessionCache();
  }
});

test("fetchSessionInfo clears pendingSends when session is closed, and applyTranscriptToCache retires/rebases them", async () => {
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("alice@example.com|admin|1");
  const now = Date.now();

  // Seed transcript + pending steer, then apply delta that lands it -> retired in cache & storage.
  sessionCache.applyTranscriptToCache("t-retire", {
    items: [{ id: "a1", role: "assistant", text: "working" }],
    live_cursor: "c1",
  }, null, now);
  sessionCache.setCachedPendingSends("t-retire", [
    { id: "p1", text: "also fix tests", need: 1, after: "a1", ahead: 0, sentAt: now },
  ], now);

  sessionCache.applyTranscriptToCache("t-retire", {
    items: [{ id: "u1", role: "user", text: "also fix tests" }],
    live_cursor: "c2",
  }, "c1", now + 100);
  assert.deepEqual(sessionCache.getCachedPendingSends("t-retire", now + 100), []);
  assert.equal(win.sessionStorage.getItem(sessionCache.PENDING_SENDS_STORAGE_KEY), null);

  // fetchSessionInfo returning closed_at clears persisted pendingSends.
  sessionCache.setCachedPendingSends("t-closed", [
    { id: "p-closed", text: "too late", need: 1, sentAt: now },
  ], now);
  const savedFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    session: { harness: "agy", model: null, cwd: "/tmp", closed_at: "2027-01-01T12:00:00Z" },
    pane: null,
  }), { status: 200 })) as typeof fetch;
  try {
    await sessionCache.fetchSessionInfo("t-closed");
    assert.deepEqual(sessionCache.getCachedPendingSends("t-closed", now + 100), []);
    assert.equal(win.sessionStorage.getItem(sessionCache.PENDING_SENDS_STORAGE_KEY), null);
  } finally {
    globalThis.fetch = savedFetch;
    sessionCache.clearSessionCache();
  }
});

// ─── 2. Mounted SessionView behavioral tests ───

test("SessionView: mid-turn steer survives thread switch (unmount/remount), triggers heal read, and retires when transcript catches up", async () => {
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("alice|admin|1");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const savedFetch = globalThis.fetch;

  let transcriptItems: Array<{ id: string; role: "user" | "assistant"; text: string }> = [
    { id: "u1", role: "user", text: "Initial task" },
    { id: "a1", role: "assistant", text: "Working on it" },
  ];
  let cursor = "c1";
  const transcriptUrls: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/prompt")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.includes("/transcript")) {
      transcriptUrls.push(url);
      if (url.includes("t-other")) {
        return new Response(JSON.stringify({
          items: [{ id: "o1", role: "assistant", text: "Other thread message" }],
          live_cursor: "oc1",
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        items: transcriptItems,
        live_cursor: cursor,
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      session: { harness: "agy", model: "gemini", cwd: "/tmp", closed_at: null },
      pane: null,
    }), { status: 200 });
  }) as typeof fetch;

  try {
    // 1) Mount thread A while working.
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-a",
        threadId: "t-a",
        harnessId: "agy",
        status: "working",
        liveTick: "1",
        showTerminal: false,
        cacheScopeKey: "alice|admin|1",
      }));
    });
    await flushMicrotasks();
    assert.ok(container.textContent?.includes("Working on it"));

    // 2) Send a mid-turn steer (queued in harness TUI, not in transcript yet).
    await act(async () => {
      submitComposer(container, "Wait, also check edge cases");
    });
    const sendBtn = findSendButton(container);
    await act(async () => { sendBtn.click(); });
    await flushMicrotasks();
    assert.ok(container.textContent?.includes("Wait, also check edge cases"));
    assert.equal(sessionCache.getCachedPendingSends("t-a").length, 1);

    // 3) Switch to another thread (unmounts thread A's SessionView).
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-other",
        threadId: "t-other",
        harnessId: "agy",
        status: "idle",
        liveTick: "1",
        showTerminal: false,
        cacheScopeKey: "alice|admin|1",
      }));
    });
    await flushMicrotasks();
    assert.ok(container.textContent?.includes("Other thread message"));

    // 4) Switch back to thread A (remounts SessionView) before transcript writes the steer.
    transcriptUrls.length = 0;
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-a",
        threadId: "t-a",
        harnessId: "agy",
        status: "working",
        liveTick: "2",
        showTerminal: false,
        cacheScopeKey: "alice|admin|1",
      }));
    });
    await flushMicrotasks();

    // Steer bubble is still visible AND remount triggered a full healing read (limit=300, no ?after=).
    assert.ok(container.textContent?.includes("Wait, also check edge cases"));
    assert.ok(
      transcriptUrls.some((u) => u.includes("/api/sessions/t-a/transcript?limit=300")),
      `expected healing limit=300 fetch on remount with restored pendingSends, got: ${transcriptUrls.join(", ")}`,
    );

    // 5) Harness finishes turn and writes the steer into transcript -> pending send retires cleanly.
    transcriptItems = [
      ...transcriptItems,
      { id: "u2", role: "user", text: "Wait, also check edge cases" },
      { id: "a2", role: "assistant", text: "Checked edge cases!" },
    ];
    cursor = "c2";
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-a",
        threadId: "t-a",
        harnessId: "agy",
        status: "idle",
        liveTick: "3",
        showTerminal: false,
        cacheScopeKey: "alice|admin|1",
      }));
    });
    await flushMicrotasks(220);

    assert.ok(container.textContent?.includes("Checked edge cases!"));
    assert.deepEqual(sessionCache.getCachedPendingSends("t-a"), []);
    assert.equal(win.sessionStorage.getItem(sessionCache.PENDING_SENDS_STORAGE_KEY), null);
    // Should appear once (from transcript), not duplicated as a pending bubble.
    const matches = (container.textContent ?? "").match(/Wait, also check edge cases/g) ?? [];
    assert.equal(matches.length, 1);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    globalThis.fetch = savedFetch;
    sessionCache.clearSessionCache();
  }
});

test("SessionView: mid-turn steer survives Chat <-> Terminal toggle and tab reload via sessionStorage", async () => {
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("alice|admin|1");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const savedFetch = globalThis.fetch;

  const transcriptItems = [
    { id: "u1", role: "user" as const, text: "Run build" },
    { id: "a1", role: "assistant" as const, text: "Building..." },
  ];
  const transcriptUrls: string[] = [];

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/prompt")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    if (url.includes("/screen")) return new Response(JSON.stringify({ text: "▸ queued steer (alt+m)" }), { status: 200 });
    if (url.includes("/transcript")) {
      transcriptUrls.push(url);
      return new Response(JSON.stringify({ items: transcriptItems, live_cursor: "c1" }), { status: 200 });
    }
    return new Response(JSON.stringify({
      session: { harness: "agy", model: "gemini", cwd: "/tmp", closed_at: null },
      pane: null,
    }), { status: 200 });
  }) as typeof fetch;

  let rootMounted = true;
  try {
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-term",
        threadId: "t-term",
        harnessId: "agy",
        status: "working",
        liveTick: "1",
        showTerminal: false,
        cacheScopeKey: "alice|admin|1",
      }));
    });
    await flushMicrotasks();

    await act(async () => {
      submitComposer(container, "Queued while checking terminal");
    });
    const sendBtn = findSendButton(container);
    await act(async () => { sendBtn.click(); });
    await flushMicrotasks();
    assert.ok(container.textContent?.includes("Queued while checking terminal"));

    // 1) Toggle to Terminal view, then back to Chat view.
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-term",
        threadId: "t-term",
        harnessId: "agy",
        status: "working",
        liveTick: "1",
        showTerminal: true,
        cacheScopeKey: "alice|admin|1",
      }));
    });
    await flushMicrotasks(200);
    assert.ok(container.querySelector("pre")?.textContent?.includes("queued steer"));

    transcriptUrls.length = 0;
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-term",
        threadId: "t-term",
        harnessId: "agy",
        status: "working",
        liveTick: "1",
        showTerminal: false,
        cacheScopeKey: "alice|admin|1",
      }));
    });
    await flushMicrotasks(200);
    assert.ok(container.textContent?.includes("Queued while checking terminal"));
    assert.ok(
      transcriptUrls.some((u) => u.includes("/api/sessions/t-term/transcript?limit=300")),
      `expected healing read after toggling Terminal -> Chat with pendingSends, got: ${transcriptUrls.join(", ")}`,
    );

    // 2) Simulate full tab reload: unmount, wipe in-memory cache while preserving sessionStorage, re-hydrate user, remount.
    const savedStorage = win.sessionStorage.getItem(sessionCache.PENDING_SENDS_STORAGE_KEY);
    assert.ok(savedStorage);
    await act(async () => { root.unmount(); });
    rootMounted = false;
    sessionCache.clearSessionCache();
    win.sessionStorage.setItem(sessionCache.PENDING_SENDS_STORAGE_KEY, savedStorage);
    sessionCache.setSessionCacheUser("alice|admin|1");

    const root2 = createRoot(container);
    try {
      await act(async () => {
        root2.render(React.createElement(SessionView, {
          key: "t-term-reloaded",
          threadId: "t-term",
          harnessId: "agy",
          status: "working",
          liveTick: "1",
          showTerminal: false,
          cacheScopeKey: "alice|admin|1",
        }));
      });
      await flushMicrotasks();
      assert.ok(container.textContent?.includes("Queued while checking terminal"));
    } finally {
      await act(async () => { root2.unmount(); });
    }
  } finally {
    if (rootMounted) await act(async () => { root.unmount(); });
    container.remove();
    globalThis.fetch = savedFetch;
    sessionCache.clearSessionCache();
  }
});

test("SessionView: restored pendingSends rebases cleanly on transcript reset and clears on session close", async () => {
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("alice|admin|1");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const savedFetch = globalThis.fetch;

  const now = Date.now();
  // Seed warm cache + persisted pending send before mounting (simulating return to thread).
  sessionCache.setCachedSession("t-reset", {
    session: { harness: "claude", model: "claude-opus-5-5", cwd: "/tmp", closed_at: null },
    pane: null,
    items: [
      { id: "u1", role: "user", text: "yes" },
      { id: "a1", role: "assistant", text: "working" },
    ],
    beforeCursor: null,
    liveCursor: "c1",
    noTranscript: false,
    fetchedAt: now,
    infoFetchedAt: now,
  });
  sessionCache.setCachedPendingSends("t-reset", [
    { id: "p-yes", text: "yes", need: 2, after: "a1", ahead: 0, sentAt: now },
  ], now);

  let mode: "initial" | "rewrite" | "landed" | "closed" = "initial";
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/transcript")) {
      if (mode === "initial") {
        return new Response(JSON.stringify({
          items: [
            { id: "u1", role: "user", text: "yes" },
            { id: "a1", role: "assistant", text: "working" },
          ],
          live_cursor: "c1",
        }), { status: 200 });
      }
      if (mode === "rewrite") {
        // Rewrite keeps old u1 ("yes") and adds assistant row, without the steered "yes" yet.
        return new Response(JSON.stringify({
          items: [
            { id: "u1", role: "user", text: "yes" },
            { id: "a1", role: "assistant", text: "working" },
            { id: "a2", role: "assistant", text: "still thinking" },
          ],
          live_cursor: "c2",
          reset: true,
          reset_reason: "rewrite",
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        items: [
          { id: "u1", role: "user", text: "yes" },
          { id: "a1", role: "assistant", text: "working" },
          { id: "a2", role: "assistant", text: "still thinking" },
          { id: "u2", role: "user", text: "yes" },
        ],
        live_cursor: "c3",
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      session: {
        harness: "claude",
        model: "claude-opus-5-5",
        cwd: "/tmp",
        closed_at: mode === "closed" ? "2027-01-01T12:30:00Z" : null,
      },
      pane: null,
    }), { status: 200 });
  }) as typeof fetch;

  try {
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-reset",
        threadId: "t-reset",
        harnessId: "claude",
        status: "working",
        liveTick: "1",
        showTerminal: false,
        cacheScopeKey: "alice|admin|1",
      }));
    });
    await flushMicrotasks();

    // Restored pending send is displayed alongside u1 ("yes"), so "yes" appears twice.
    assert.equal(((container.textContent ?? "").match(/yes/g) ?? []).length, 2);

    // Trigger rewrite reset via liveTick -> rebaseOnReset unanchors pending send (need: 2) and keeps it visible.
    mode = "rewrite";
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-reset",
        threadId: "t-reset",
        harnessId: "claude",
        status: "working",
        liveTick: "2",
        showTerminal: false,
        cacheScopeKey: "alice|admin|1",
      }));
    });
    await flushMicrotasks(220);

    assert.ok(container.textContent?.includes("still thinking"));
    const rebased = sessionCache.getCachedPendingSends("t-reset");
    assert.equal(rebased.length, 1);
    assert.equal(rebased[0].after, undefined);
    assert.equal(rebased[0].need, 2);
    assert.equal(((container.textContent ?? "").match(/yes/g) ?? []).length, 2);

    // Now session closes before the steer lands -> clears persisted pending send immediately.
    mode = "closed";
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-reset",
        threadId: "t-reset",
        harnessId: "claude",
        status: "idle",
        liveTick: "3",
        showTerminal: false,
        cacheScopeKey: "alice|admin|1",
      }));
    });
    await flushMicrotasks(220);

    assert.deepEqual(sessionCache.getCachedPendingSends("t-reset"), []);
    assert.equal(win.sessionStorage.getItem(sessionCache.PENDING_SENDS_STORAGE_KEY), null);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    globalThis.fetch = savedFetch;
    sessionCache.clearSessionCache();
  }
});

test("SessionView: a send that fails after switching away is removed from cache and sessionStorage", async () => {
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("alice|admin|1");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const savedFetch = globalThis.fetch;

  let rejectPrompt!: () => void;
  const promptGate = new Promise<void>((r) => { rejectPrompt = r; });

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/prompt")) {
      await promptGate;
      return new Response(JSON.stringify({ error: "Harness offline" }), { status: 500 });
    }
    if (url.includes("/transcript")) {
      return new Response(JSON.stringify({
        items: [{ id: "a1", role: "assistant", text: "Ready" }],
        live_cursor: "c1",
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      session: { harness: "agy", model: "gemini", cwd: "/tmp", closed_at: null },
      pane: null,
    }), { status: 200 });
  }) as typeof fetch;

  try {
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-fail",
        threadId: "t-fail",
        harnessId: "agy",
        status: "working",
        liveTick: "1",
        showTerminal: false,
        cacheScopeKey: "alice|admin|1",
      }));
    });
    await flushMicrotasks();

    await act(async () => {
      submitComposer(container, "Will fail after switch");
    });
    const sendBtn = findSendButton(container);
    await act(async () => { sendBtn.click(); });
    assert.equal(sessionCache.getCachedPendingSends("t-fail").length, 1);

    // Switch away before POST /prompt finishes.
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-other",
        threadId: "t-other",
        harnessId: "agy",
        status: "idle",
        liveTick: "1",
        showTerminal: false,
        cacheScopeKey: "alice|admin|1",
      }));
    });

    // POST /prompt now fails -> must remove the failed send from cache & sessionStorage for t-fail.
    rejectPrompt();
    await flushMicrotasks();

    assert.deepEqual(sessionCache.getCachedPendingSends("t-fail"), []);
    assert.equal(win.sessionStorage.getItem(sessionCache.PENDING_SENDS_STORAGE_KEY), null);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    globalThis.fetch = savedFetch;
    sessionCache.clearSessionCache();
  }
});

test("SessionView: send -> leave -> return (reopened view) -> original send fails removes bubble from reopened view", async () => {
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("alice|admin|1");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const savedFetch = globalThis.fetch;

  let failFirstPrompt!: () => void;
  const promptGate = new Promise<void>((r) => { failFirstPrompt = r; });

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/prompt")) {
      await promptGate;
      return new Response(JSON.stringify({ error: "Harness offline" }), { status: 500 });
    }
    if (url.includes("/transcript")) {
      return new Response(JSON.stringify({
        items: [{ id: "a1", role: "assistant", text: "Working on task" }],
        live_cursor: "c1",
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      session: { harness: "agy", model: "gemini", cwd: "/tmp", closed_at: null },
      pane: null,
    }), { status: 200 });
  }) as typeof fetch;

  try {
    // 1) Mount View A on t-reopen and send a message (POST /prompt stays in flight).
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-reopen-a",
        threadId: "t-reopen",
        harnessId: "agy",
        status: "working",
        liveTick: "1",
        showTerminal: false,
        cacheScopeKey: "alice|admin|1",
      }));
    });
    await flushMicrotasks();

    await act(async () => {
      submitComposer(container, "Steer that will fail after reopen");
    });
    const sendBtn = findSendButton(container);
    await act(async () => { sendBtn.click(); });
    assert.ok(container.textContent?.includes("Steer that will fail after reopen"));

    // 2) Switch away to another thread (unmounts View A).
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-other",
        threadId: "t-other",
        harnessId: "agy",
        status: "idle",
        liveTick: "1",
        showTerminal: false,
        cacheScopeKey: "alice|admin|1",
      }));
    });
    await flushMicrotasks();

    // 3) Return to t-reopen (mounts View B with the cached pending bubble) before View A's POST finishes.
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-reopen-b",
        threadId: "t-reopen",
        harnessId: "agy",
        status: "working",
        liveTick: "2",
        showTerminal: false,
        cacheScopeKey: "alice|admin|1",
      }));
    });
    await flushMicrotasks();
    const pendingBubbles = () => [...container.querySelectorAll<HTMLDivElement>("div")].filter(
      (el) => el.style.opacity === "0.85" && el.textContent?.includes("Steer that will fail after reopen"),
    );
    assert.equal(pendingBubbles().length, 1);

    // 4) Original View A's POST now fails -> View B immediately drops the pending bubble (UnsentMessages recovery takes over) and never re-saves it.
    failFirstPrompt();
    await flushMicrotasks();

    assert.equal(pendingBubbles().length, 0);
    assert.deepEqual(sessionCache.getCachedPendingSends("t-reopen"), []);
    assert.equal(win.sessionStorage.getItem(sessionCache.PENDING_SENDS_STORAGE_KEY), null);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    globalThis.fetch = savedFetch;
    sessionCache.clearSessionCache();
  }
});

test("SessionView: denied / no_session 404 clears pendingSends from React state, cache, and sessionStorage", async () => {
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("alice|admin|1");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const savedFetch = globalThis.fetch;

  const now = Date.now();
  sessionCache.setCachedPendingSends("t-denied", [
    { id: "p-stale", text: "Stale bubble on missing session", need: 1, sentAt: now },
  ], now);

  globalThis.fetch = (async () => (
    new Response(JSON.stringify({ error: "This chat has no session", code: "no_session" }), { status: 404 })
  )) as typeof fetch;

  try {
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-denied",
        threadId: "t-denied",
        harnessId: "claude",
        status: "idle",
        liveTick: "1",
        showTerminal: false,
        cacheScopeKey: "alice|admin|1",
      }));
    });
    await flushMicrotasks();

    assert.equal(container.textContent?.includes("Stale bubble on missing session"), false);
    assert.deepEqual(sessionCache.getCachedPendingSends("t-denied"), []);
    assert.equal(win.sessionStorage.getItem(sessionCache.PENDING_SENDS_STORAGE_KEY), null);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    globalThis.fetch = savedFetch;
    sessionCache.clearSessionCache();
  }
});

test("SessionView: file reset with fewer user turns than previous log rebases once without dropping waiting pendingSends", async () => {
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("alice|admin|1");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const savedFetch = globalThis.fetch;

  const now = Date.now();
  sessionCache.setCachedSession("t-file-reset", {
    session: { harness: "claude", model: "claude-opus-5-5", cwd: "/tmp", closed_at: null },
    pane: null,
    items: [
      { id: "u1", role: "user", text: "first" },
      { id: "a1", role: "assistant", text: "ok" },
      { id: "u2", role: "user", text: "second" },
      { id: "a2", role: "assistant", text: "working" },
    ],
    beforeCursor: null,
    liveCursor: "c1",
    noTranscript: false,
    fetchedAt: now,
    infoFetchedAt: now,
  });
  sessionCache.setCachedPendingSends("t-file-reset", [
    { id: "p-later", text: "after reset message", need: 3, after: "a2", ahead: 0, sentAt: now },
  ], now);

  let resetNow = false;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/transcript")) {
      if (!resetNow) {
        return new Response(JSON.stringify({
          items: [
            { id: "u1", role: "user", text: "first" },
            { id: "a1", role: "assistant", text: "ok" },
            { id: "u2", role: "user", text: "second" },
            { id: "a2", role: "assistant", text: "working" },
          ],
          live_cursor: "c1",
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        items: [{ id: "n1", role: "assistant", text: "fresh log" }],
        live_cursor: "c2",
        reset: true,
        reset_reason: "file",
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      session: { harness: "claude", model: "claude-opus-5-5", cwd: "/tmp", closed_at: null },
      pane: null,
    }), { status: 200 });
  }) as typeof fetch;

  try {
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-file-reset",
        threadId: "t-file-reset",
        harnessId: "claude",
        status: "working",
        liveTick: "1",
        showTerminal: false,
        cacheScopeKey: "alice|admin|1",
      }));
    });
    await flushMicrotasks();
    assert.ok(container.textContent?.includes("after reset message"));

    resetNow = true;
    await act(async () => {
      root.render(React.createElement(SessionView, {
        key: "t-file-reset",
        threadId: "t-file-reset",
        harnessId: "claude",
        status: "working",
        liveTick: "2",
        showTerminal: false,
        cacheScopeKey: "alice|admin|1",
      }));
    });
    await flushMicrotasks(220);

    assert.ok(container.textContent?.includes("fresh log"));
    assert.ok(container.textContent?.includes("after reset message"));
    const rebased = sessionCache.getCachedPendingSends("t-file-reset");
    assert.equal(rebased.length, 1);
    assert.equal(rebased[0].need, 1);
    assert.equal(rebased[0].after, undefined);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    globalThis.fetch = savedFetch;
    sessionCache.clearSessionCache();
  }
});
