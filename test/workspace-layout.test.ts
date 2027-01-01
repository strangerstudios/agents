import { test } from "node:test";
import assert from "node:assert/strict";
import { WORKSPACE_PANE_FULLSCREEN, closeView, moveView, normalizeLayout, openView, partitionWorkspaceViews, readLayout, resizeViews, resolveFullscreenView, shouldIgnoreFullscreenEscape, writeLayout, type WorkspaceLayout } from "../lib/workspace-layout.ts";

const avail = ["changed", "files", "artifacts", "terminal"];

test("normalize falls back to the default view", () => {
  assert.deepEqual(normalizeLayout(null, avail, "changed", true), { open: ["changed"], collapsed: [], maximized: null, sizes: {} });
  assert.deepEqual(normalizeLayout({ open: ["gone"], collapsed: [], maximized: null }, avail, "changed", false).open, ["changed"]);
});

test("normalize keeps an emptied stack empty", () => {
  assert.deepEqual(normalizeLayout({ open: [], collapsed: [], maximized: null }, avail, "changed", true).open, []);
  assert.deepEqual(normalizeLayout({ open: ["gone"], collapsed: [], maximized: null }, avail, "changed", true).open, []);
});

test("normalize drops unavailable and duplicate views and stale state", () => {
  const raw: WorkspaceLayout = { open: ["files", "gone", "files", "terminal"], collapsed: ["gone", "terminal"], maximized: "gone", sizes: { files: 300, gone: 50, terminal: -1 } };
  assert.deepEqual(normalizeLayout(raw, avail, "changed", true), { open: ["files", "terminal"], collapsed: ["terminal"], maximized: null, sizes: { files: 300 } });
});

test("normalize keeps one view and no collapse/maximize in single mode", () => {
  const raw: WorkspaceLayout = { open: ["files", "terminal"], collapsed: ["files"], maximized: "terminal" };
  assert.deepEqual(normalizeLayout(raw, avail, "changed", false), { open: ["files"], collapsed: [], maximized: null, sizes: {} });
});

test("normalize uses the first available view when the default is missing", () => {
  assert.deepEqual(normalizeLayout(null, ["artifacts"], "changed", true).open, ["artifacts"]);
});

test("openView appends, expands, and clears another view's maximize", () => {
  const l: WorkspaceLayout = { open: ["changed", "files"], collapsed: ["files"], maximized: "changed" };
  assert.deepEqual(openView(l, "files", true), { open: ["changed", "files"], collapsed: [], maximized: null });
  assert.deepEqual(openView(l, "terminal", true).open, ["changed", "files", "terminal"]);
  assert.deepEqual(openView(l, "files", false), { open: ["files"], collapsed: [], maximized: null, sizes: {} });
});

test("closeView removes the view everywhere", () => {
  const l: WorkspaceLayout = { open: ["changed", "files"], collapsed: ["files"], maximized: "files" };
  assert.deepEqual(closeView(l, "files"), { open: ["changed"], collapsed: [], maximized: null, sizes: {} });
});

test("moveView reorders by drop index", () => {
  const l: WorkspaceLayout = { open: ["a", "b", "c"], collapsed: [], maximized: null };
  assert.deepEqual(moveView(l, "c", 0).open, ["c", "a", "b"]);
  assert.deepEqual(moveView(l, "a", 3).open, ["b", "c", "a"]);
  assert.deepEqual(moveView(l, "a", 2).open, ["b", "a", "c"]);
  assert.deepEqual(moveView(l, "b", 1).open, ["a", "b", "c"]);
  assert.equal(moveView(l, "zzz", 0), l);
});

test("resizeViews moves the boundary and clamps to the minimum", () => {
  const l: WorkspaceLayout = { open: ["a", "b", "c"], collapsed: [], maximized: null };
  const h = { a: 300, b: 300, c: 200 };
  assert.deepEqual(resizeViews(l, h, "a", "b", 100).sizes, { a: 400, b: 200, c: 200 });
  assert.deepEqual(resizeViews(l, h, "a", "b", 1000).sizes, { a: 520, b: 80, c: 200 });
  assert.deepEqual(resizeViews(l, h, "a", "b", -1000).sizes, { a: 80, b: 520, c: 200 });
});

test("resizeViews keeps the saved size of a collapsed view", () => {
  const l: WorkspaceLayout = { open: ["a", "b", "c"], collapsed: ["c"], maximized: null, sizes: { a: 300, b: 300, c: 450 } };
  assert.deepEqual(resizeViews(l, { a: 300, b: 300 }, "a", "b", 50).sizes, { a: 350, b: 250, c: 450 });
});

function fakeStorage() {
  const m = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    setItem: (k: string, v: string) => { m.set(k, String(v)); },
    removeItem: (k: string) => { m.delete(k); },
  };
  return m;
}

test("a chat with no saved layout inherits the last one, minus terminal and voice-debug", () => {
  fakeStorage();
  writeLayout("t1", { open: ["changed", "terminal", "voice-debug", "files"], collapsed: [], maximized: null });
  assert.deepEqual(readLayout("t2")?.open, ["changed", "files"]);
  assert.deepEqual(readLayout("t1")?.open, ["changed", "terminal", "voice-debug", "files"]);
});

test("partitionWorkspaceViews splits primary/overflow, detects open overflow, and rolls up badges", () => {
  const views = [
    { id: "decisions", badge: 2 },
    { id: "changed", tier: "primary" as const },
    { id: "files" },
    { id: "voice-debug", tier: "overflow" as const },
    { id: "plugin:alpha", tier: "overflow" as const, badge: 3 },
    { id: "plugin:beta", tier: "overflow" as const, badge: 4 },
    { id: "plugin:zero", tier: "overflow" as const, badge: 0 },
    { id: "plugin:neg", tier: "overflow" as const, badge: -2 },
  ];
  const closed = partitionWorkspaceViews(views, ["changed", "files"]);
  assert.deepEqual(closed.primary.map((v) => v.id), ["decisions", "changed", "files"]);
  assert.deepEqual(closed.overflow.map((v) => v.id), ["voice-debug", "plugin:alpha", "plugin:beta", "plugin:zero", "plugin:neg"]);
  assert.equal(closed.hasOpenOverflow, false);
  assert.equal(closed.overflowBadge, 7);

  const open = partitionWorkspaceViews(views, ["changed", "voice-debug"]);
  assert.equal(open.hasOpenOverflow, true);
  assert.equal(open.overflowBadge, 7);

  const noOverflow = partitionWorkspaceViews([{ id: "changed" }, { id: "files", tier: "primary" as const }], ["changed"]);
  assert.deepEqual(noOverflow.primary.map((v) => v.id), ["changed", "files"]);
  assert.deepEqual(noOverflow.overflow, []);
  assert.equal(noOverflow.hasOpenOverflow, false);
  assert.equal(noOverflow.overflowBadge, 0);
});

test("saved layouts are capped, oldest dropped", () => {
  const m = fakeStorage();
  for (let i = 0; i < 70; i++) writeLayout(`t${i}`, { open: ["changed"], collapsed: [], maximized: null });
  const perChat = [...m.keys()].filter((k) => /^agents-ws-layout:t\d+$/.test(k));
  assert.equal(perChat.length, 60);
  assert.ok(!m.has("agents-ws-layout:t0"));
  assert.ok(m.has("agents-ws-layout:t69"));
});

test("resolveFullscreenView enforces visibility, stack membership, and pane sentinel", () => {
  assert.equal(resolveFullscreenView(null, { openIds: ["files"], rightPaneOpen: true, stack: true }), null);
  assert.equal(resolveFullscreenView("files", { openIds: ["files"], rightPaneOpen: false, stack: true }), null);
  assert.equal(resolveFullscreenView("files", { openIds: ["files"], rightPaneOpen: true, stack: true, dashboardDetailOpen: true }), null);
  assert.equal(resolveFullscreenView("files", { openIds: ["files"], rightPaneOpen: true, stack: true }), "files");
  assert.equal(resolveFullscreenView("files", { openIds: ["changed"], rightPaneOpen: true, stack: true }), null);
  assert.equal(resolveFullscreenView("files", { openIds: ["files"], rightPaneOpen: true, stack: false }), null);
  assert.equal(resolveFullscreenView("files", { openIds: ["files"], rightPaneOpen: true, stack: true, editorOpen: true }), null);
  assert.equal(resolveFullscreenView(WORKSPACE_PANE_FULLSCREEN, { openIds: [], rightPaneOpen: true, stack: false }), WORKSPACE_PANE_FULLSCREEN);
  assert.equal(resolveFullscreenView(WORKSPACE_PANE_FULLSCREEN, { openIds: [], rightPaneOpen: true, stack: true, editorOpen: true }), WORKSPACE_PANE_FULLSCREEN);
  assert.equal(resolveFullscreenView(WORKSPACE_PANE_FULLSCREEN, { openIds: [], rightPaneOpen: true, stack: false, dashboardDetailOpen: true }), null);
});

test("shouldIgnoreFullscreenEscape respects terminals, editable inputs, key-capture surfaces, and open popovers", () => {
  const mkEl = (tag: string, matches: string[] = [], contentEditable = false) => ({
    tagName: tag,
    isContentEditable: contentEditable,
    closest: (sel: string) => matches.some((m) => sel.includes(m)) ? ({} as Element) : null,
  }) as unknown as Element;
  const emptyDoc = { querySelector: () => null };
  const menuDoc = { querySelector: () => ({} as Element) };

  assert.equal(shouldIgnoreFullscreenEscape(mkEl("DIV"), mkEl("BODY"), emptyDoc), false);
  assert.equal(shouldIgnoreFullscreenEscape(mkEl("DIV", [".agents-terminal"]), mkEl("BODY"), emptyDoc), true);
  assert.equal(shouldIgnoreFullscreenEscape(mkEl("DIV"), mkEl("TEXTAREA", [".xterm"]), emptyDoc), true);
  assert.equal(shouldIgnoreFullscreenEscape(mkEl("PRE", ["[aria-label*='terminal' i]"]), mkEl("BODY"), emptyDoc), true);
  assert.equal(shouldIgnoreFullscreenEscape(mkEl("INPUT"), mkEl("BODY"), emptyDoc), true);
  assert.equal(shouldIgnoreFullscreenEscape(mkEl("DIV", [], true), mkEl("BODY"), emptyDoc), true);
  assert.equal(shouldIgnoreFullscreenEscape(mkEl("DIV", ["[data-key-capture]"]), mkEl("BODY"), emptyDoc), true);
  assert.equal(shouldIgnoreFullscreenEscape(mkEl("DIV"), mkEl("BODY"), menuDoc), true);
});
