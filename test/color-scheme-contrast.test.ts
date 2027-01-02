import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { BUILT_IN_COLOR_SCHEMES } from "../config/branding.ts";

type Tokens = Record<string, string>;

const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");

/** Color tokens per "scheme/mode", with var() aliases resolved. */
function readSchemes(): Map<string, Tokens> {
  const schemes = new Map<string, Tokens>();
  for (const block of css.matchAll(/\[data-scheme="([\w-]+)"\]\[data-theme="(light|dark)"\]\s*\{([^}]*)\}/g)) {
    const tokens: Tokens = {};
    for (const decl of block[3].matchAll(/--fg-([\w-]+):\s*([^;]+);/g)) tokens[decl[1]] = decl[2].trim();
    for (const name of Object.keys(tokens)) {
      const alias = tokens[name].match(/^var\(--fg-([\w-]+)\)$/);
      if (alias) tokens[name] = tokens[alias[1]];
    }
    schemes.set(`${block[1]}/${block[2]}`, tokens);
  }
  return schemes;
}

function luminance(hex: string): number {
  assert.match(hex ?? "missing", /^#[0-9a-f]{6}$/i, "expected a six-digit hex color");
  const [r, g, b] = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const SURFACES = ["page-bg", "panel", "elevated", "accent-subtle-bg", "tool-bg", "input-bg", "user-bg", "assistant-bg"];

/** Text token → backgrounds it must read on at 4.5:1 (WCAG 1.4.3). */
const TEXT: Record<string, string[]> = {
  "text": SURFACES,
  "text-secondary": SURFACES,
  "text-muted": SURFACES,
  "text-dim": SURFACES,
  "accent": SURFACES,
  "accent-subtle-text": SURFACES,
  "accent-text": ["accent"],
  "accent-badge-text": ["accent-badge-bg"],
  "user-label": ["user-bg"],
  "brand-label": ["page-bg", "panel", "assistant-bg"],
  "tool-text": ["tool-bg"],
  "error-text": ["error-bg", "panel", "page-bg", "elevated"],
  "stop-text": ["stop-bg"],
  "stop-hover-text": ["stop-hover-bg"],
  "scroll-text": ["scroll-bg"],
  "placeholder": ["input-bg", "page-bg", "panel"],
  "input-text": ["input-bg"],
  "state-attention": ["page-bg", "panel", "elevated"],
  "state-attention-text": ["state-attention"],
};

/** Icon and outline tokens that need 3:1 (WCAG 1.4.11). */
const NON_TEXT: Record<string, string[]> = {
  "tool-icon": ["tool-bg"],
  "state-working": ["page-bg", "panel"],
};

function failures(tokens: Tokens, pairs: Record<string, string[]>, minimum: number): string[] {
  return Object.entries(pairs).flatMap(([fg, backgrounds]) =>
    backgrounds
      .map((bg) => ({ bg, ratio: contrast(tokens[fg], tokens[bg]) }))
      .filter(({ ratio }) => ratio < minimum)
      .map(({ bg, ratio }) => `--fg-${fg} on --fg-${bg}: ${ratio.toFixed(2)} (needs ${minimum})`),
  );
}

const schemes = readSchemes();

test("every scheme in the picker has a light and a dark palette", () => {
  const expected = BUILT_IN_COLOR_SCHEMES.flatMap(({ id }) => [`${id}/light`, `${id}/dark`]);
  assert.deepEqual([...schemes.keys()].sort(), expected.sort());
});

for (const [name, tokens] of schemes) {
  test(`${name}: text colors meet WCAG AA`, () => {
    assert.deepEqual(failures(tokens, TEXT, 4.5), []);
  });
  test(`${name}: icons and outlines meet 3:1`, () => {
    assert.deepEqual(failures(tokens, NON_TEXT, 3), []);
  });
}
