import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const GLOBALS_CSS = path.join(ROOT, "app", "globals.css");

// Temporarily excluded while the parallel Voice PR owns components/voice-orb-dock.tsx.
const EXCLUDED_FILES = new Set(["components/voice-orb-dock.tsx"]);

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, out);
    } else if (/\.(tsx?|jsx?|css)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const [rl, gl, bl] = [r, g, b].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * rl + 0.7152 * gl + 0.0722 * bl;
}

function contrastRatio(c1: [number, number, number], c2: [number, number, number]): number {
  const l1 = relativeLuminance(c1);
  const l2 = relativeLuminance(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function compositeRgba(rgba: string, bgHex: string): [number, number, number] {
  const m = rgba.match(/rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)/);
  assert.ok(m, `expected rgba() value, got ${rgba}`);
  const fg: [number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const a = Number(m[4]);
  const bg = hexToRgb(bgHex);
  return [
    Math.round(fg[0] * a + bg[0] * (1 - a)),
    Math.round(fg[1] * a + bg[1] * (1 - a)),
    Math.round(fg[2] * a + bg[2] * (1 - a)),
  ];
}

function extractRuleVars(css: string, selectorSnippet: string): Record<string, string> {
  const idx = css.indexOf(selectorSnippet);
  assert.notEqual(idx, -1, `missing CSS rule containing ${selectorSnippet}`);
  const openBrace = css.indexOf("{", idx);
  const closeBrace = css.indexOf("}", openBrace);
  const body = css.slice(openBrace + 1, closeBrace);
  const vars: Record<string, string> = {};
  for (const m of body.matchAll(/(--fg-[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    vars[m[1]] = m[2].trim();
  }
  return vars;
}

describe("CSS custom property tokens", () => {
  const css = fs.readFileSync(GLOBALS_CSS, "utf8");

  it("defines every var(--fg-*) referenced in app/ and components/", () => {
    const defined = new Set<string>();
    for (const m of css.matchAll(/(--fg-[a-z0-9-]+)\s*:/g)) {
      defined.add(m[1]);
    }

    const files = [
      ...walkSourceFiles(path.join(ROOT, "app")),
      ...walkSourceFiles(path.join(ROOT, "components")),
    ];
    const undefinedRefs: string[] = [];

    for (const file of files) {
      const rel = path.relative(ROOT, file).replace(/\\/g, "/");
      if (EXCLUDED_FILES.has(rel)) continue;
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines.forEach((line, i) => {
        for (const m of line.matchAll(/var\(\s*(--fg-[a-z0-9-]+)/g)) {
          if (!defined.has(m[1])) {
            undefinedRefs.push(`${rel}:${i + 1}: ${m[1]}`);
          }
        }
      });
    }

    assert.deepEqual(
      undefinedRefs,
      [],
      `Found undefined --fg-* CSS custom properties:\n${undefinedRefs.join("\n")}`,
    );
  });

  it("defines semantic status tokens with WCAG AA contrast (>= 4.5:1) in both light and dark Mocha", () => {
    const lightVars = extractRuleVars(css, '[data-scheme="mocha"][data-theme="light"]');
    const darkVars = extractRuleVars(css, '[data-scheme="mocha"][data-theme="dark"]');

    const statusPairs = [
      ["--fg-status-success-text", "--fg-status-success-bg"],
      ["--fg-status-warn-text", "--fg-status-warn-bg"],
      ["--fg-status-info-text", "--fg-status-info-bg"],
    ] as const;

    for (const [label, vars] of [["light", lightVars], ["dark", darkVars]] as const) {
      for (const [textVar, bgVar] of statusPairs) {
        assert.ok(vars[textVar], `${label} theme must define ${textVar}`);
        assert.ok(vars[bgVar], `${label} theme must define ${bgVar}`);
        for (const surface of [vars["--fg-panel"], vars["--fg-elevated"]]) {
          const composited = compositeRgba(vars[bgVar], surface);
          const ratio = contrastRatio(hexToRgb(vars[textVar]), composited);
          assert.ok(
            ratio >= 4.5,
            `${label} ${textVar} (${vars[textVar]}) on ${bgVar} over ${surface} has contrast ${ratio.toFixed(2)}:1 (< 4.5:1)`,
          );
        }
      }
    }
  });

  it("maintains lifted contrast for Mocha dark and light dim, muted, and placeholder tokens", () => {
    const lightVars = extractRuleVars(css, '[data-scheme="mocha"][data-theme="light"]');
    const darkVars = extractRuleVars(css, '[data-scheme="mocha"][data-theme="dark"]');

    assert.ok(contrastRatio(hexToRgb(darkVars["--fg-text-dim"]), hexToRgb(darkVars["--fg-panel"])) >= 4.0);
    assert.ok(contrastRatio(hexToRgb(darkVars["--fg-text-muted"]), hexToRgb(darkVars["--fg-accent-subtle-bg"])) >= 4.5);
    assert.ok(contrastRatio(hexToRgb(darkVars["--fg-placeholder"]), hexToRgb(darkVars["--fg-input-bg"])) >= 4.2);

    assert.ok(contrastRatio(hexToRgb(lightVars["--fg-text-dim"]), hexToRgb(lightVars["--fg-panel"])) >= 4.5);
    assert.ok(contrastRatio(hexToRgb(lightVars["--fg-text-muted"]), hexToRgb(lightVars["--fg-accent-subtle-bg"])) >= 4.5);
    assert.ok(contrastRatio(hexToRgb(lightVars["--fg-placeholder"]), hexToRgb(lightVars["--fg-input-bg"])) >= 4.5);
  });

  it("includes a baseline :focus-visible outline rule", () => {
    assert.match(css, /:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--fg-accent\)/);
  });
});
