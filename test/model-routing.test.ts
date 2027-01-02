// Model availability, auto-tier resolution and classifier selection (lib/models.ts),
// plus the regex fallback router (lib/auto-model.ts).
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ModelsModule from "../lib/models";
import type * as AutoModelModule from "../lib/auto-model";

register("../scripts/test-ts-loader.mjs", import.meta.url);

const models: typeof ModelsModule = await import("../lib/models" + ".ts");
const { pickAutoModelByRegex }: typeof AutoModelModule = await import("../lib/auto-model" + ".ts");
const { getAutoTierModel, getAvailableModels, getChatModels, getModel } = models;

// models.ts reads config/models.json from cwd via CommonJS require, which Next provides at runtime.
const configDir = mkdtempSync(join(tmpdir(), "model-routing-"));
mkdirSync(join(configDir, "config"));
writeFileSync(
  join(configDir, "config", "models.json"),
  JSON.stringify([
    { id: "acme-small", name: "Small", provider: "anthropic", supportsTools: true, note: "", tier: "base" },
    { id: "acme-medium", name: "Medium", provider: "openai", supportsTools: true, note: "", tier: "mid" },
    {
      id: "acme-large", name: "Large", provider: "google", supportsTools: true, note: "", tier: "top",
      reasoning: { levels: ["low", "high"], default: "high" },
    },
    { id: "acme-hosted", name: "Hosted", provider: "openai-compatible", supportsTools: true, note: "", baseURL: "https://llm.example.com/v1" },
    { id: "acme-router", name: "Router", provider: "openai-compatible", supportsTools: true, note: "" },
    { id: "acme-proxy", name: "Proxy", provider: "anthropic-compatible", supportsTools: true, note: "", baseURL: "https://proxy.example.com", authCommand: "printf token" },
    { id: "acme-nokey-proxy", name: "No key proxy", provider: "anthropic-compatible", supportsTools: true, note: "" },
    { id: "acme-hub", name: "Hub", provider: "autohub", supportsTools: true, note: "" },
    { id: "typesafe/jev-latest", name: "Decider", provider: "openai-compatible", supportsTools: false, note: "", classifier: true },
  ]),
);
(globalThis as { require?: NodeJS.Require }).require = createRequire(import.meta.url);
const originalCwd = process.cwd();
process.chdir(configDir);
after(() => {
  process.chdir(originalCwd);
  rmSync(configDir, { recursive: true, force: true });
});

const PROVIDER_ENV = [
  "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GOOGLE_AI_API_KEY", "OPENAI_COMPATIBLE_API_KEY",
  "OPENAI_COMPATIBLE_BASE_URL", "AUTOHUB_BASE_URL", "OPENROUTER_API_KEY", "OPENROUTER_DECISIONS_URL",
];
function setEnv(vars: Record<string, string>) {
  for (const key of PROVIDER_ENV) delete process.env[key];
  Object.assign(process.env, vars);
}
const ALL_DIRECT_KEYS = { ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "k", GOOGLE_AI_API_KEY: "k" };
const ids = (list: { id: string }[]) => list.map((m) => m.id);

beforeEach(() => setEnv({}));

test("with no provider credentials only keyless models remain, and auto is prepended to the config", () => {
  assert.deepEqual(ids(getAvailableModels()), ["auto", "acme-proxy"]);
});

test("each provider is gated on its own credential", () => {
  setEnv({ ANTHROPIC_API_KEY: "k" });
  assert.deepEqual(ids(getAvailableModels()), ["auto", "acme-small", "acme-proxy"]);
  setEnv({ OPENAI_API_KEY: "k" });
  assert.deepEqual(ids(getAvailableModels()), ["auto", "acme-medium", "acme-proxy"]);
  setEnv({ GOOGLE_AI_API_KEY: "k" });
  assert.deepEqual(ids(getAvailableModels()), ["auto", "acme-large", "acme-proxy"]);
  setEnv({ AUTOHUB_BASE_URL: "https://hub.example.com" });
  assert.deepEqual(ids(getAvailableModels()), ["auto", "acme-proxy", "acme-hub"]);
});

test("openai-compatible models with their own baseURL need a key; others need the shared base URL", () => {
  setEnv({ OPENAI_COMPATIBLE_API_KEY: "k" });
  assert.deepEqual(ids(getAvailableModels()), ["auto", "acme-hosted", "acme-proxy"]);
  setEnv({ OPENAI_COMPATIBLE_BASE_URL: "https://llm.example.com/v1" });
  assert.deepEqual(ids(getAvailableModels()), ["auto", "acme-router", "acme-proxy"]);
});

test("Decisions models never appear as chat models, even when reachable", () => {
  setEnv({ OPENAI_COMPATIBLE_API_KEY: "k", OPENROUTER_DECISIONS_URL: "https://decisions.example.com" });
  assert.ok(!ids(getAvailableModels()).includes("typesafe/jev-latest"));
  assert.ok(!ids(getChatModels()).includes("typesafe/jev-latest"));
  assert.deepEqual(ids(models.getDecisionsClassifierModels()), ["typesafe/jev-latest"]);
});

test("an unreachable Decisions classifier is dropped and the flagged id falls back to the default", () => {
  setEnv(ALL_DIRECT_KEYS);
  assert.deepEqual(models.getDecisionsClassifierModels(), []);
  assert.equal(models.isClassifierAvailable("typesafe/jev-latest"), false);
  assert.equal(models.getClassifierModelId(), models.AUTO_CLASSIFIER_MODEL_ID);
});

test("a reachable Decisions classifier wins classifier selection, but text passes use a chat model", () => {
  setEnv({ ...ALL_DIRECT_KEYS, OPENROUTER_API_KEY: "k", OPENROUTER_DECISIONS_URL: "https://decisions.example.com" });
  assert.equal(models.getClassifierModelId(), "typesafe/jev-latest");
  assert.equal(models.isClassifierAvailable("typesafe/jev-latest"), true);
  assert.equal(models.getChatClassifierModelId(), "acme-small");
});

test("auto tiers resolve to the configured tier models", () => {
  setEnv(ALL_DIRECT_KEYS);
  assert.equal(getAutoTierModel("base"), "acme-small");
  assert.equal(getAutoTierModel("mid"), "acme-medium");
  assert.equal(getAutoTierModel("top"), "acme-large");
});

test("a missing base tier falls back to mid, and a missing mid to the first real model", () => {
  setEnv({ OPENAI_API_KEY: "k" });
  assert.equal(getAutoTierModel("base"), "acme-medium");
  setEnv({ GOOGLE_AI_API_KEY: "k" });
  assert.equal(getAutoTierModel("mid"), "acme-large");
  assert.equal(getAutoTierModel("base"), "acme-large");
});

test("a missing top tier falls back to mid, never to a built-in model id", () => {
  setEnv({ OPENAI_API_KEY: "k" });
  assert.equal(getAutoTierModel("top"), "acme-medium", "Large (google) has no key: top uses the mid model");
  setEnv({});
  const top = getAutoTierModel("top");
  assert.equal(top, "acme-proxy", "falls back to the first keyless model");
  assert.ok(!/^claude-/.test(top), `no hard-coded Claude fallback (got ${top})`);
  assert.ok(getChatModels().some((m) => m.id === top), "always a configured model");
});

test("getAutoTierModel returns empty string when no configured models are available", () => {
  const emptyDir = mkdtempSync(join(tmpdir(), "model-routing-empty-"));
  mkdirSync(join(emptyDir, "config"));
  writeFileSync(
    join(emptyDir, "config", "models.json"),
    JSON.stringify([{ id: "only-anthropic", name: "Anthropic", provider: "anthropic", supportsTools: true, note: "" }]),
  );
  try {
    const out = execFileSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--no-warnings",
        "-e",
        `import { register } from "node:module";
         register(${JSON.stringify(new URL("../scripts/test-ts-loader.mjs", import.meta.url).href)});
         process.chdir(${JSON.stringify(emptyDir)});
         delete process.env.ANTHROPIC_API_KEY;
         const { getAutoTierModel } = await import(${JSON.stringify(new URL("../lib/models.ts", import.meta.url).href)});
         process.stdout.write(JSON.stringify(getAutoTierModel("top")));`,
      ],
      { encoding: "utf8" },
    );
    assert.equal(JSON.parse(out), "");
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }
});

test("getModel returns the exact model, else the first non-auto model", () => {
  setEnv(ALL_DIRECT_KEYS);
  assert.equal(getModel("acme-large").id, "acme-large");
  assert.equal(getModel("not-configured").id, "acme-small");
  assert.equal(getModel("auto").id, "auto");
});

test("getDefaultReasoningLevel reads the model's default and is null otherwise", () => {
  setEnv(ALL_DIRECT_KEYS);
  assert.equal(models.getDefaultReasoningLevel("acme-large"), "high");
  assert.equal(models.getDefaultReasoningLevel("acme-small"), null);
  assert.equal(models.getDefaultReasoningLevel("not-configured"), null);
});

test("regex router: images always go to the top tier", () => {
  setEnv(ALL_DIRECT_KEYS);
  assert.deepEqual(pickAutoModelByRegex("hi", false, true), {
    model: "acme-large", reason: "image-attached", classifier: "regex", method: "regex",
  });
});

test("regex router: strategy, debugging and analysis go to the top tier, case-insensitively", () => {
  setEnv(ALL_DIRECT_KEYS);
  for (const text of [
    "What's our strategy for Q3?",
    "Help me PLAN the launch",
    "debug this stack trace",
    "Why does the build fail on CI?",
    "walk me through the trade-offs",
    "Run a security audit of the login flow",
  ]) {
    const decision = pickAutoModelByRegex(text);
    assert.equal(decision.model, "acme-large", text);
    assert.equal(decision.reason, "strategy", text);
  }
});

test("regex router: writing and go-ahead replies go to the mid tier", () => {
  setEnv(ALL_DIRECT_KEYS);
  for (const text of ["Draft an email to acme", "write a blog post", "Yes, please", "sounds good", "summarize this"]) {
    const decision = pickAutoModelByRegex(text);
    assert.equal(decision.model, "acme-medium", text);
    assert.equal(decision.reason, "writing", text);
  }
});

test("regex router: top-tier signals take precedence over writing signals", () => {
  setEnv(ALL_DIRECT_KEYS);
  assert.equal(pickAutoModelByRegex("write up a content strategy").reason, "strategy");
});

test("regex router: signals match whole words only", () => {
  setEnv(ALL_DIRECT_KEYS);
  assert.equal(pickAutoModelByRegex("airplane rewritten").reason, "base");
  assert.equal(pickAutoModelByRegex("the planet is blue").reason, "base");
});

test("regex router: an active tool loop lifts plain chat to mid, but not past a stronger signal", () => {
  setEnv(ALL_DIRECT_KEYS);
  assert.deepEqual(pickAutoModelByRegex("ok thanks", true), {
    model: "acme-medium", reason: "tool-loop", classifier: "regex", method: "regex",
  });
  assert.equal(pickAutoModelByRegex("now debug it", true).reason, "strategy");
});

test("regex router: plain chat and empty input stay on the base tier", () => {
  setEnv(ALL_DIRECT_KEYS);
  for (const text of ["hi there", "", "thanks! 🙏"]) {
    assert.deepEqual(pickAutoModelByRegex(text), {
      model: "acme-small", reason: "base", classifier: "regex", method: "regex",
    });
  }
});

test("default classifier and models.example.json use non-retired Flash-Lite with tools enabled", () => {
  assert.equal(models.AUTO_CLASSIFIER_MODEL_ID, "google/gemini-3.5-flash-lite");
  const exampleUrl = new URL("../config/models.example.json", import.meta.url);
  const example = JSON.parse(
    execFileSync(process.execPath, ["-e", `import { readFileSync } from "node:fs"; process.stdout.write(readFileSync(new URL(${JSON.stringify(exampleUrl.href)}), "utf8"));`], { encoding: "utf8" }),
  ) as Array<{ id: string; tier?: string; supportsTools?: boolean }>;
  assert.ok(!example.some((m) => m.id === "google/gemini-3.1-flash-lite-preview"), "retired preview slug removed");
  const base = example.find((m) => m.tier === "base");
  assert.ok(base, "example config defines a base tier");
  assert.equal(base.supportsTools, true, "base tier supports tools");
});
