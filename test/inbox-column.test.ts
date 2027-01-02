import { after, test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { JSDOM } from "jsdom";
import type { InboxItem, InboxSection } from "../lib/inbox-state";
import type { ThreadMenuActions } from "../components/nav/thread-menu";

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
win.HTMLElement.prototype.scrollIntoView = () => {};

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { InboxColumn } = await import("../components/nav/inbox-column" + ".tsx");

after(() => {
  dom.window.close();
});

function makeItem(over: Partial<InboxItem> = {}): InboxItem {
  return {
    id: "t1",
    title: "Inbox chat",
    updatedAt: "2026-12-27 12:00:00",
    starred: false,
    projectId: null,
    agentId: null,
    workspaceId: null,
    preview: "Latest reply",
    lastRole: "assistant",
    model: null,
    unread: false,
    archived: false,
    working: false,
    ...over,
  };
}

function makeActions(over: Partial<ThreadMenuActions> = {}): ThreadMenuActions {
  return {
    onTogglePin: () => {},
    onStar: () => {},
    onToggleUnread: () => {},
    onToggleArchive: () => {},
    onRename: () => {},
    onCopyLink: () => {},
    onMoveToProject: () => {},
    onDelete: () => {},
    ...over,
  };
}

async function renderInbox(
  items: InboxItem | InboxItem[],
  actions: ThreadMenuActions,
  opts: { onOpen?: () => void; activeThreadId?: string | null; focusedId?: string | null } = {},
) {
  const list = Array.isArray(items) ? items : [items];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const sections: InboxSection[] = [{ id: "recent", label: "Recent", items: list }];
  await act(async () => {
    root.render(
      React.createElement(InboxColumn, {
        sections,
        allCount: list.length,
        counts: {
          all: list.length,
          unread: list.filter((i) => i.unread).length,
          starred: list.filter((i) => i.starred).length,
          archived: list.filter((i) => i.archived).length,
        },
        filter: {},
        onFilterChange: () => {},
        activeThreadId: opts.activeThreadId ?? null,
        focusedId: opts.focusedId ?? null,
        onOpen: opts.onOpen ?? (() => {}),
        actionsFor: () => actions,
        projects: [],
        agents: [],
        workspaces: [],
        onNewChat: () => {},
        searchRef: { current: null },
        loaded: true,
        modelName: (id: string) => id,
        olderOpen: false,
        olderShown: 10,
        onToggleOlder: () => {},
        onShowMoreOlder: () => {},
      }),
    );
  });
  return {
    container,
    cleanup: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

test("double-clicking an InboxRow invokes onTogglePin and does not invoke onStar", async () => {
  let pinCalls = 0;
  let starCalls = 0;
  const { container, cleanup } = await renderInbox(
    makeItem({ id: "t-pin" }),
    makeActions({
      onTogglePin: () => { pinCalls += 1; },
      onStar: () => { starCalls += 1; },
    }),
  );
  try {
    const rowButton = container.querySelector<HTMLButtonElement>('[data-inbox-row="t-pin"] > button');
    assert.ok(rowButton, "inbox row button should render");

    await act(async () => {
      rowButton.dispatchEvent(new win.MouseEvent("dblclick", { bubbles: true }));
    });

    assert.equal(pinCalls, 1);
    assert.equal(starCalls, 0);
  } finally {
    await cleanup();
  }
});

test("double-clicking an InboxRow does not throw when onTogglePin is omitted", async () => {
  let starCalls = 0;
  const { container, cleanup } = await renderInbox(
    makeItem({ id: "t-no-pin" }),
    makeActions({
      onTogglePin: undefined,
      onStar: () => { starCalls += 1; },
    }),
  );
  try {
    const rowButton = container.querySelector<HTMLButtonElement>('[data-inbox-row="t-no-pin"] > button');
    assert.ok(rowButton, "inbox row button should render");

    await assert.doesNotReject(async () => {
      await act(async () => {
        rowButton.dispatchEvent(new win.MouseEvent("dblclick", { bubbles: true }));
      });
    });

    assert.equal(starCalls, 0);
  } finally {
    await cleanup();
  }
});

test("Star remains available in the row menu and invokes onStar", async () => {
  let pinCalls = 0;
  let starCalls = 0;
  const { container, cleanup } = await renderInbox(
    makeItem({ id: "t-menu" }),
    makeActions({
      onTogglePin: () => { pinCalls += 1; },
      onStar: () => { starCalls += 1; },
    }),
  );
  try {
    const menuTrigger = container.querySelector<HTMLButtonElement>('[data-inbox-row="t-menu"] button[aria-label="Chat actions"]');
    assert.ok(menuTrigger, "row actions trigger should render");

    await act(async () => {
      menuTrigger.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
    });

    const menuItems = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    const starBtn = menuItems.find((b) => b.textContent?.trim() === "Star");
    assert.ok(starBtn, "Star action should remain in ThreadMenu");

    await act(async () => {
      starBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
    });

    assert.equal(starCalls, 1);
    assert.equal(pinCalls, 0);
  } finally {
    await cleanup();
  }
});

test("stale Recent rows carry data-stale only when neither active nor focused, and match opt-in dim and grayscale-avatar selectors only when enabled", async () => {
  const { applyBlurOlderRecent, BLUR_OLDER_RECENT_ATTR } = await import("../lib/display-settings" + ".ts");
  const now = Date.now();
  const staleTime = new Date(now - 3 * 60 * 60 * 1000).toISOString();
  const freshTime = new Date(now - 10 * 60 * 1000).toISOString();

  const items = [
    makeItem({ id: "t-stale", title: "Older Recent", updatedAt: staleTime }),
    makeItem({ id: "t-active", title: "Active Older Recent", updatedAt: staleTime }),
    makeItem({ id: "t-focused", title: "Focused Older Recent", updatedAt: staleTime }),
    makeItem({ id: "t-starred", title: "Starred Older Recent", updatedAt: staleTime, starred: true }),
    makeItem({ id: "t-fresh", title: "Fresh Recent", updatedAt: freshTime }),
  ];

  document.documentElement.removeAttribute(BLUR_OLDER_RECENT_ATTR);
  const { container, cleanup } = await renderInbox(items, makeActions(), {
    activeThreadId: "t-active",
    focusedId: "t-focused",
  });

  try {
    const row = (id: string) => container.querySelector<HTMLDivElement>(`[data-inbox-row="${id}"]`);
    assert.equal(row("t-stale")?.hasAttribute("data-stale"), true);
    assert.equal(row("t-active")?.hasAttribute("data-stale"), false, "active row stays crisp without data-stale");
    assert.equal(row("t-focused")?.hasAttribute("data-stale"), false, "keyboard-focused row stays crisp without data-stale");
    assert.equal(row("t-starred")?.hasAttribute("data-stale"), false, "starred row stays crisp without data-stale");
    assert.equal(row("t-fresh")?.hasAttribute("data-stale"), false, "fresh row (<2h) stays crisp without data-stale");

    // Every inbox row renders a semantic data-inbox-avatar wrapper inside its button.
    for (const item of items) {
      assert.ok(
        row(item.id)?.querySelector(":scope > button [data-inbox-avatar]"),
        `row ${item.id} should render a [data-inbox-avatar] wrapper inside its button`,
      );
    }

    // When setting is OFF (default), root attribute is absent and no row or avatar matches the opt-in selectors.
    assert.equal(document.documentElement.getAttribute(BLUR_OLDER_RECENT_ATTR), null);
    assert.equal(
      document.querySelectorAll('[data-blur-older-recent="true"] [data-inbox-row][data-stale] > button').length,
      0,
    );
    assert.equal(
      document.querySelectorAll('[data-blur-older-recent="true"] [data-inbox-row][data-stale] > button [data-inbox-avatar]').length,
      0,
    );

    // When setting is ON, only the unstarred, inactive, unfocused >2h Recent row and its avatar match the opt-in selectors.
    applyBlurOlderRecent(true);
    const dimmedRows = [...document.querySelectorAll<HTMLButtonElement>('[data-blur-older-recent="true"] [data-inbox-row][data-stale] > button')];
    assert.equal(dimmedRows.length, 1);
    assert.equal(dimmedRows[0].closest("[data-inbox-row]")?.getAttribute("data-inbox-row"), "t-stale");

    const grayscaleAvatars = [...document.querySelectorAll<HTMLElement>('[data-blur-older-recent="true"] [data-inbox-row][data-stale] > button [data-inbox-avatar]')];
    assert.equal(grayscaleAvatars.length, 1);
    assert.equal(grayscaleAvatars[0].closest("[data-inbox-row]")?.getAttribute("data-inbox-row"), "t-stale");
  } finally {
    applyBlurOlderRecent(false);
    await cleanup();
  }
});
