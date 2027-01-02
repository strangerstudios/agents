import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { JSDOM } from "jsdom";

register("./fixtures/tsx-loader.mjs", import.meta.url);

const dom = new JSDOM("<!doctype html><html><head></head><body><div id='root'></div></body></html>", {
  url: "http://127.0.0.1:3018/",
});
const win = dom.window;
Object.assign(globalThis, {
  window: win,
  document: win.document,
  HTMLElement: win.HTMLElement,
  HTMLButtonElement: win.HTMLButtonElement,
  HTMLInputElement: win.HTMLInputElement,
  HTMLSelectElement: win.HTMLSelectElement,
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

const originalFetch = globalThis.fetch;
globalThis.fetch = (async () =>
  new Response(JSON.stringify({ features: [], forms: [] }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  })) as typeof fetch;

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { setStorageUser } = await import("../lib/user-storage" + ".ts");
const {
  BLUR_OLDER_RECENT_ATTR,
  BLUR_OLDER_RECENT_KEY,
  applyBlurOlderRecent,
  readBlurOlderRecent,
  writeBlurOlderRecent,
} = await import("../lib/display-settings" + ".ts");
const { SettingsPanel } = await import("../components/settings-panel" + ".tsx");

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute(BLUR_OLDER_RECENT_ATTR);
  setStorageUser("alice@example.com");
});

after(() => {
  globalThis.fetch = originalFetch;
  dom.window.close();
});

async function mountDisplayTab() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      React.createElement(SettingsPanel, {
        adminMode: false,
        onAdminModeChange: () => {},
        currentUser: { email: "alice@example.com", role: "member" },
      }),
    );
  });
  const displayTabBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.trim() === "Display",
  );
  assert.ok(displayTabBtn, "Display tab button should render");
  await act(async () => {
    displayTabBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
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

test("dim older recent chats defaults to off and scopes persistence per user", () => {
  assert.equal(readBlurOlderRecent(), false);
  assert.equal(document.documentElement.getAttribute(BLUR_OLDER_RECENT_ATTR), null);

  writeBlurOlderRecent(true);
  assert.equal(readBlurOlderRecent(), true);
  assert.equal(localStorage.getItem(`alice@example.com::${BLUR_OLDER_RECENT_KEY}`), "true");
  assert.equal(document.documentElement.getAttribute(BLUR_OLDER_RECENT_ATTR), "true");

  // Switching to another user restores their default (off) and clears the root attribute.
  setStorageUser("bob@example.com");
  assert.equal(readBlurOlderRecent(), false);
  applyBlurOlderRecent(readBlurOlderRecent());
  assert.equal(document.documentElement.getAttribute(BLUR_OLDER_RECENT_ATTR), null);

  // Switching back to Alice restores her enabled setting.
  setStorageUser("alice@example.com");
  assert.equal(readBlurOlderRecent(), true);
  applyBlurOlderRecent(readBlurOlderRecent());
  assert.equal(document.documentElement.getAttribute(BLUR_OLDER_RECENT_ATTR), "true");
});

test("Display tab toggle defaults off, shows updated dim/grayscale copy, applies root attribute live, and persists across reloads", async () => {
  const first = await mountDisplayTab();
  try {
    const toggle = first.container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Dim older recent chats"]',
    );
    assert.ok(toggle, "Dim older recent chats switch should render in Display tab");
    assert.equal(toggle.getAttribute("aria-checked"), "false");
    assert.equal(document.documentElement.getAttribute(BLUR_OLDER_RECENT_ATTR), null);

    const cardText = toggle.closest(".rounded-xl")?.textContent ?? "";
    assert.match(cardText, /Dim older recent chats/);
    assert.match(cardText, /Fade recent chats untouched for over 2 hours with grayscale avatars; hover or focus restores full contrast\./);
    assert.doesNotMatch(cardText, /\bblur\b/i);

    // Toggle ON: activates root attribute and persists immediately.
    await act(async () => {
      toggle.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
    });
    assert.equal(toggle.getAttribute("aria-checked"), "true");
    assert.equal(document.documentElement.getAttribute(BLUR_OLDER_RECENT_ATTR), "true");
    assert.equal(localStorage.getItem(`alice@example.com::${BLUR_OLDER_RECENT_KEY}`), "true");
  } finally {
    await first.cleanup();
  }

  // Simulate a full reload: root attribute cleared, SettingsPanel remounted.
  document.documentElement.removeAttribute(BLUR_OLDER_RECENT_ATTR);
  const second = await mountDisplayTab();
  try {
    const toggle = second.container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Dim older recent chats"]',
    );
    assert.ok(toggle, "switch should render after reload");
    assert.equal(toggle.getAttribute("aria-checked"), "true");
    assert.equal(document.documentElement.getAttribute(BLUR_OLDER_RECENT_ATTR), "true");

    // Toggle OFF: clears root attribute and persists false.
    await act(async () => {
      toggle.dispatchEvent(new win.MouseEvent("click", { bubbles: true }));
    });
    assert.equal(toggle.getAttribute("aria-checked"), "false");
    assert.equal(document.documentElement.getAttribute(BLUR_OLDER_RECENT_ATTR), null);
    assert.equal(localStorage.getItem(`alice@example.com::${BLUR_OLDER_RECENT_KEY}`), "false");
  } finally {
    await second.cleanup();
  }
});

test("globals.css gates stale-row 35% opacity and 100% grayscale avatars behind data-blur-older-recent with no blur and honors reduced motion", () => {
  const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");

  // No unconditional stale dimming when the opt-in attribute is absent.
  assert.doesNotMatch(
    css,
    /(^|\n)\s*\[data-inbox-row\]\[data-stale\]\s*\{/,
    "globals.css must not unconditionally style [data-inbox-row][data-stale] without data-blur-older-recent",
  );
  // No blur custom property or blur() filter anywhere in stale-row styles.
  assert.doesNotMatch(css, /--fg-inbox-stale-blur\b/);
  assert.doesNotMatch(css, /filter:\s*blur\(/);
  assert.match(css, /--fg-inbox-stale-opacity:\s*0\.35;/);
  assert.match(css, /--fg-inbox-stale-avatar-grayscale:\s*100%;/);

  // Opt-in row rule dims content to 35% opacity with 150ms ease transition and zero filter on the button/row wrapper.
  const optInRowBlock = css.match(
    /\[data-blur-older-recent="true"\]\s+\[data-inbox-row\]\[data-stale\]\s*>\s*button\s*\{([^}]+)\}/,
  );
  assert.ok(optInRowBlock, 'opt-in stale row rule must target [data-blur-older-recent="true"] [data-inbox-row][data-stale] > button');
  assert.match(optInRowBlock[1], /opacity:\s*var\(--fg-inbox-stale-opacity,\s*0\.35\)/);
  assert.match(optInRowBlock[1], /transition:\s*opacity\s+150ms\s+ease/);
  assert.doesNotMatch(optInRowBlock[1], /filter:/);

  // Opt-in avatar rule applies 100% grayscale with 150ms ease transition.
  const optInAvatarBlock = css.match(
    /\[data-blur-older-recent="true"\]\s+\[data-inbox-row\]\[data-stale\]\s*>\s*button\s+\[data-inbox-avatar\]\s*\{([^}]+)\}/,
  );
  assert.ok(optInAvatarBlock, 'opt-in stale avatar rule must target [data-blur-older-recent="true"] [data-inbox-row][data-stale] > button [data-inbox-avatar]');
  assert.match(optInAvatarBlock[1], /filter:\s*grayscale\(var\(--fg-inbox-stale-avatar-grayscale,\s*100%\)\)/);
  assert.match(optInAvatarBlock[1], /transition:\s*filter\s+150ms\s+ease/);

  // Hover and focus-within restore full opacity on the row and clear grayscale on the avatar.
  const resetRowBlock = css.match(
    /\[data-blur-older-recent="true"\]\s+\[data-inbox-row\]\[data-stale\]:hover\s*>\s*button,\s*\[data-blur-older-recent="true"\]\s+\[data-inbox-row\]\[data-stale\]:focus-within\s*>\s*button\s*\{([^}]+)\}/,
  );
  assert.ok(resetRowBlock, "hover and focus-within opacity reset rule must exist");
  assert.match(resetRowBlock[1], /opacity:\s*1/);

  const resetAvatarBlock = css.match(
    /\[data-blur-older-recent="true"\]\s+\[data-inbox-row\]\[data-stale\]:hover\s*>\s*button\s+\[data-inbox-avatar\],\s*\[data-blur-older-recent="true"\]\s+\[data-inbox-row\]\[data-stale\]:focus-within\s*>\s*button\s+\[data-inbox-avatar\]\s*\{([^}]+)\}/,
  );
  assert.ok(resetAvatarBlock, "hover and focus-within avatar grayscale reset rule must exist");
  assert.match(resetAvatarBlock[1], /filter:\s*none/);

  // Reduced motion drops transition delays on both row opacity and avatar grayscale.
  const reducedMotionBlock = css.match(
    /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/,
  );
  assert.ok(reducedMotionBlock, "prefers-reduced-motion block must exist");
  assert.match(
    reducedMotionBlock[1],
    /\[data-blur-older-recent="true"\]\s+\[data-inbox-row\]\[data-stale\]\s*>\s*button,\s*\[data-blur-older-recent="true"\]\s+\[data-inbox-row\]\[data-stale\]\s*>\s*button\s+\[data-inbox-avatar\]\s*\{\s*transition:\s*none;\s*\}/,
  );
});
