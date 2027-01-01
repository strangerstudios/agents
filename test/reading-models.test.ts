import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import type * as ReadingModelsModule from "../plugins/feeds/lib/reading-models";

register("../scripts/test-ts-loader.mjs", import.meta.url);
const {
  fallbackForReadingModel,
  isAuthFailure,
  isLlmUsageError,
  isProviderSetupError,
  markReadingModelExhausted,
  nextReadingModelOnError,
  noteReadingModelSuccess,
  readingEffortsFromEnv,
  readingModelChain,
  readingModelsFromEnv,
  resetReadingModelExhaustion,
  resolveReadingModelId,
  SKIM_MODEL_COOLDOWN_MS,
  errorHead,
  errorStatus,
}: typeof ReadingModelsModule = await import("../plugins/feeds/lib/reading-models" + ".ts");

test("native Kimi maps to the OpenRouter equivalent", () => {
  assert.equal(fallbackForReadingModel("kimi-for-coding"), "moonshotai/kimi-k2.7-code");
  assert.equal(fallbackForReadingModel("k3"), "moonshotai/kimi-k3");
});

test("already-OpenRouter / unrelated models have no implicit fallback", () => {
  assert.equal(fallbackForReadingModel("moonshotai/kimi-k2.7-code"), null);
  assert.equal(fallbackForReadingModel("moonshotai/kimi-k3"), null);
  assert.equal(fallbackForReadingModel("claude-sonnet-4-6"), null);
});

test("env overrides win over the Kimi map", () => {
  const env = {
    STRANGER_AGENTS_READING_MODEL: "kimi-for-coding",
    STRANGER_AGENTS_READING_MODEL_DEEP: "k3",
    STRANGER_AGENTS_READING_MODEL_FALLBACK: "moonshotai/kimi-k2.7-code",
    STRANGER_AGENTS_READING_MODEL_DEEP_FALLBACK: "openai/gpt-5.4",
  };
  assert.equal(fallbackForReadingModel("kimi-for-coding", env), "moonshotai/kimi-k2.7-code");
  assert.equal(fallbackForReadingModel("k3", env), "openai/gpt-5.4");
});

test("isLlmUsageError matches the live Kimi quota message", () => {
  assert.equal(
    isLlmUsageError(
      new Error(
        "You've reached your usage limit for this billing cycle. Your quota will be refreshed in the next cycle. To continue now,",
      ),
    ),
    true,
  );
  assert.equal(isLlmUsageError({ statusCode: 429, message: "rate limited" }), true);
  assert.equal(isLlmUsageError(new Error("No object generated: response did not match schema.")), false);
  assert.equal(isLlmUsageError(new Error("fetch failed")), false);
});

test("usage error sticky-switches later calls to the OpenRouter model", () => {
  resetReadingModelExhaustion();
  const next = nextReadingModelOnError(
    "kimi-for-coding",
    "kimi-for-coding",
    new Error("You've reached your usage limit for this billing cycle."),
  );
  assert.equal(next, "moonshotai/kimi-k2.7-code");
  assert.equal(resolveReadingModelId("kimi-for-coding"), "moonshotai/kimi-k2.7-code");
  assert.equal(
    nextReadingModelOnError("kimi-for-coding", "moonshotai/kimi-k2.7-code", new Error("usage limit")),
    null,
  );
  resetReadingModelExhaustion();
});

test("schema / network errors do not trip the provider fallback", () => {
  resetReadingModelExhaustion();
  assert.equal(
    nextReadingModelOnError(
      "kimi-for-coding",
      "kimi-for-coding",
      new Error("No object generated: response did not match schema."),
    ),
    null,
  );
  assert.equal(resolveReadingModelId("kimi-for-coding"), "kimi-for-coding");
  resetReadingModelExhaustion();
});

test("skim defaults to the standard reading model", () => {
  assert.deepEqual(readingModelsFromEnv({ STRANGER_AGENTS_READING_MODEL: "kimi-for-coding" }), {
    skim: "kimi-for-coding",
    read: "kimi-for-coding",
    deep: "kimi-for-coding",
  });
  assert.deepEqual(
    readingModelsFromEnv({
      STRANGER_AGENTS_READING_MODEL: "kimi-for-coding",
      STRANGER_AGENTS_READING_MODEL_SKIM: "grok-4.7-build-fast",
      STRANGER_AGENTS_READING_MODEL_DEEP: "k3",
    }),
    { skim: "grok-4.7-build-fast", read: "kimi-for-coding", deep: "k3" },
  );
});

test("a dedicated skim model falls back to the standard reading model", () => {
  const env = {
    STRANGER_AGENTS_READING_MODEL: "kimi-for-coding",
    STRANGER_AGENTS_READING_MODEL_SKIM: "grok-4.7-build-fast",
    STRANGER_AGENTS_READING_MODEL_DEEP: "k3",
  };
  assert.equal(fallbackForReadingModel("grok-4.7-build-fast", env), "kimi-for-coding");
  assert.equal(
    fallbackForReadingModel("grok-4.7-build-fast", {
      ...env,
      STRANGER_AGENTS_READING_MODEL_SKIM_FALLBACK: "x-ai/grok-4.7",
    }),
    "x-ai/grok-4.7",
  );
  // Read and deep keep their own fallbacks.
  assert.equal(fallbackForReadingModel("kimi-for-coding", env), "moonshotai/kimi-k2.7-code");
  assert.equal(fallbackForReadingModel("k3", env), "moonshotai/kimi-k3");
});

test("skim sharing the deep model keeps the deep fallback", () => {
  const env = {
    STRANGER_AGENTS_READING_MODEL: "kimi-for-coding",
    STRANGER_AGENTS_READING_MODEL_SKIM: "k3",
    STRANGER_AGENTS_READING_MODEL_DEEP: "k3",
  };
  assert.equal(fallbackForReadingModel("k3", env), "moonshotai/kimi-k3");
});

test("skim quota error sticky-switches skims to the standard model", () => {
  resetReadingModelExhaustion();
  const env = {
    STRANGER_AGENTS_READING_MODEL: "kimi-for-coding",
    STRANGER_AGENTS_READING_MODEL_SKIM: "grok-4.7-build-fast",
  };
  const next = nextReadingModelOnError(
    "grok-4.7-build-fast",
    "grok-4.7-build-fast",
    { statusCode: 429, message: "rate limited" },
    env,
  );
  assert.equal(next, "kimi-for-coding");
  assert.equal(resolveReadingModelId("grok-4.7-build-fast", env), "kimi-for-coding");
  // Standard model is not marked exhausted by the skim model's quota.
  assert.equal(resolveReadingModelId("kimi-for-coding", env), "kimi-for-coding");
  resetReadingModelExhaustion();
});

test("per-depth reasoning effort parses known levels and ignores the rest", () => {
  assert.deepEqual(readingEffortsFromEnv({}), { skim: undefined, read: undefined, deep: undefined });
  assert.deepEqual(
    readingEffortsFromEnv({
      STRANGER_AGENTS_READING_EFFORT_SKIM: "low",
      STRANGER_AGENTS_READING_EFFORT: " High ",
      STRANGER_AGENTS_READING_EFFORT_DEEP: "banana",
    }),
    { skim: "low", read: "high", deep: undefined },
  );
});

const SKIM_ENV = {
  STRANGER_AGENTS_READING_MODEL: "kimi-for-coding",
  STRANGER_AGENTS_READING_MODEL_SKIM: "grok-4.7-build-fast",
  STRANGER_AGENTS_READING_MODEL_DEEP: "k3",
};
const QUOTA = { statusCode: 429, message: "rate limited" };

test("reading model chain walks every fallback and stops on a cycle", () => {
  assert.deepEqual(readingModelChain("grok-4.7-build-fast", SKIM_ENV), [
    "grok-4.7-build-fast",
    "kimi-for-coding",
    "moonshotai/kimi-k2.7-code",
  ]);
  const cyclic = {
    ...SKIM_ENV,
    STRANGER_AGENTS_READING_MODEL_SKIM_FALLBACK: "kimi-for-coding",
    STRANGER_AGENTS_READING_MODEL_FALLBACK: "grok-4.7-build-fast",
  };
  assert.deepEqual(readingModelChain("grok-4.7-build-fast", cyclic), ["grok-4.7-build-fast", "kimi-for-coding"]);
});

test("Kimi exhausted first, then the skim model 429s: skip straight to OpenRouter", () => {
  resetReadingModelExhaustion();
  markReadingModelExhausted("kimi-for-coding");
  assert.equal(resolveReadingModelId("grok-4.7-build-fast", SKIM_ENV), "grok-4.7-build-fast");
  const next = nextReadingModelOnError("grok-4.7-build-fast", "grok-4.7-build-fast", QUOTA, SKIM_ENV);
  assert.equal(next, "moonshotai/kimi-k2.7-code");
  assert.equal(resolveReadingModelId("grok-4.7-build-fast", SKIM_ENV), "moonshotai/kimi-k2.7-code");
  resetReadingModelExhaustion();
});

test("skim model exhausted first, then Kimi 429s on a skim: Kimi is marked and the chain continues", () => {
  resetReadingModelExhaustion();
  assert.equal(
    nextReadingModelOnError("grok-4.7-build-fast", "grok-4.7-build-fast", QUOTA, SKIM_ENV),
    "kimi-for-coding",
  );
  assert.equal(resolveReadingModelId("grok-4.7-build-fast", SKIM_ENV), "kimi-for-coding");
  assert.equal(
    nextReadingModelOnError("grok-4.7-build-fast", "kimi-for-coding", QUOTA, SKIM_ENV),
    "moonshotai/kimi-k2.7-code",
  );
  // Reads see Kimi exhausted too.
  assert.equal(resolveReadingModelId("kimi-for-coding", SKIM_ENV), "moonshotai/kimi-k2.7-code");
  assert.equal(
    nextReadingModelOnError("grok-4.7-build-fast", "moonshotai/kimi-k2.7-code", QUOTA, SKIM_ENV),
    null,
  );
  resetReadingModelExhaustion();
});

test("auth-type and setup errors are classified separately", () => {
  assert.equal(isAuthFailure(new Error("Auth command failed: Cannot find module 'jiti'")), true);
  assert.equal(isAuthFailure({ statusCode: 401, message: "x" }), true);
  assert.equal(isAuthFailure({ statusCode: 426, message: "x" }), true);
  // 400 can mean json_schema unsupported, which the JSON-text retry fixes.
  assert.equal(isAuthFailure({ statusCode: 400, message: "bad request" }), false);
  // One bad article can 400, so it counts toward the consecutive limit instead of parking at once.
  assert.equal(isProviderSetupError({ statusCode: 400, message: "bad request" }), false);
  assert.equal(isProviderSetupError({ statusCode: 404, message: "model not found" }), true);
  assert.equal(isProviderSetupError(new Error("No object generated: response did not match schema.")), false);
});

test("a skim model setup error falls back for the call and cools down without a process-wide mark", () => {
  resetReadingModelExhaustion();
  const warn = console.warn;
  const logged: string[] = [];
  console.warn = (m: string) => logged.push(m);
  try {
    const t0 = 1_000_000;
    const err = new Error("Auth command failed: Cannot find module 'jiti'");
    assert.equal(
      nextReadingModelOnError("grok-4.7-build-fast", "grok-4.7-build-fast", err, SKIM_ENV, t0),
      "kimi-for-coding",
    );
    assert.equal(logged.length, 1);
    assert.match(logged[0], /Auth command failed: Cannot find module 'jiti'/);
    // Skipped during the cooldown, back after it.
    assert.equal(resolveReadingModelId("grok-4.7-build-fast", SKIM_ENV, t0 + 60_000), "kimi-for-coding");
    assert.equal(
      resolveReadingModelId("grok-4.7-build-fast", SKIM_ENV, t0 + SKIM_MODEL_COOLDOWN_MS + 1),
      "grok-4.7-build-fast",
    );
  } finally {
    console.warn = warn;
    resetReadingModelExhaustion();
  }
});

test("transient skim failures fall back per call and cool down after three in a row", () => {
  resetReadingModelExhaustion();
  const warn = console.warn;
  const logged: string[] = [];
  console.warn = (m: string) => logged.push(m);
  try {
    const t0 = 1_000_000;
    const err = new Error("fetch failed");
    for (let i = 0; i < 2; i++) {
      assert.equal(
        nextReadingModelOnError("grok-4.7-build-fast", "grok-4.7-build-fast", err, SKIM_ENV, t0),
        "kimi-for-coding",
      );
      assert.equal(resolveReadingModelId("grok-4.7-build-fast", SKIM_ENV, t0), "grok-4.7-build-fast");
    }
    assert.equal(logged.length, 0);
    noteReadingModelSuccess("grok-4.7-build-fast");
    for (let i = 0; i < 3; i++) {
      nextReadingModelOnError("grok-4.7-build-fast", "grok-4.7-build-fast", err, SKIM_ENV, t0);
    }
    assert.equal(logged.length, 1);
    assert.equal(resolveReadingModelId("grok-4.7-build-fast", SKIM_ENV, t0), "kimi-for-coding");
  } finally {
    console.warn = warn;
    resetReadingModelExhaustion();
  }
});

test("non-quota failures of the standard model still throw", () => {
  resetReadingModelExhaustion();
  assert.equal(
    nextReadingModelOnError("kimi-for-coding", "kimi-for-coding", new Error("Auth command failed"), SKIM_ENV),
    null,
  );
  // The standard model running a skim (skim model cooling down) does not get the skim-model treatment.
  assert.equal(
    nextReadingModelOnError("grok-4.7-build-fast", "kimi-for-coding", new Error("fetch failed"), SKIM_ENV),
    null,
  );
  resetReadingModelExhaustion();
});

test("reading model envs are trimmed", () => {
  assert.deepEqual(
    readingModelsFromEnv({
      STRANGER_AGENTS_READING_MODEL: " kimi-for-coding ",
      STRANGER_AGENTS_READING_MODEL_SKIM: "grok-4.7-build-fast\n",
      STRANGER_AGENTS_READING_MODEL_DEEP: "  ",
    }),
    { skim: "grok-4.7-build-fast", read: "kimi-for-coding", deep: "kimi-for-coding" },
  );
});

test("after a cooldown ends, one failed probe re-parks the skim model", () => {
  resetReadingModelExhaustion();
  const warn = console.warn;
  console.warn = () => {};
  try {
    const t0 = 1_000_000;
    const err = new Error("fetch failed");
    for (let i = 0; i < 3; i++) nextReadingModelOnError("grok-4.7-build-fast", "grok-4.7-build-fast", err, SKIM_ENV, t0);
    const t1 = t0 + SKIM_MODEL_COOLDOWN_MS + 1;
    assert.equal(resolveReadingModelId("grok-4.7-build-fast", SKIM_ENV, t1), "grok-4.7-build-fast");
    nextReadingModelOnError("grok-4.7-build-fast", "grok-4.7-build-fast", err, SKIM_ENV, t1);
    assert.equal(resolveReadingModelId("grok-4.7-build-fast", SKIM_ENV, t1 + 1), "kimi-for-coding");
  } finally {
    console.warn = warn;
    resetReadingModelExhaustion();
  }
});

test("auth failure matching: empty token, config errors, and model text in a JSON-fallback error", () => {
  assert.equal(isAuthFailure(new Error("Auth command returned an empty token")), true);
  assert.equal(isAuthFailure(new Error("Missing OPENAI_API_KEY")), true);
  assert.equal(isAuthFailure(new Error("OPENAI_COMPATIBLE_BASE_URL required for openai-compatible models")), true);
  const fallbackErr = new Error(
    'JSON fallback parse failed after generateObject error (No object generated): Unexpected token. Raw: {"brief": "Unauthorized access and forbidden zones',
  );
  assert.equal(isAuthFailure(fallbackErr), false);
  assert.equal(errorHead(fallbackErr).includes("Raw:"), false);
});

test("status codes are read through an AI SDK RetryError's lastError", () => {
  const retry = Object.assign(new Error("Failed after 3 attempts. Last error: Service Unavailable"), {
    lastError: { statusCode: 429, message: "Too Many Requests" },
  });
  assert.equal(errorStatus(retry), 429);
  assert.equal(isLlmUsageError(Object.assign(new Error("Failed after 3 attempts."), { lastError: { statusCode: 429 } })), true);
  assert.equal(isAuthFailure(Object.assign(new Error("Failed after 3 attempts."), { lastError: { statusCode: 401 } })), true);
  assert.ok(Number.isNaN(errorStatus(new Error("fetch failed"))));
});

test("skim model outage logs once when it parks and once on recovery", () => {
  resetReadingModelExhaustion();
  const warn = console.warn;
  const logged: string[] = [];
  console.warn = (m: string) => logged.push(m);
  try {
    const t0 = 1_000_000;
    const err = new Error("Auth command failed: Cannot find module 'jiti'");
    nextReadingModelOnError("grok-4.7-build-fast", "grok-4.7-build-fast", err, SKIM_ENV, t0);
    // Probe after the cooldown fails again: re-parked, no second line.
    nextReadingModelOnError("grok-4.7-build-fast", "grok-4.7-build-fast", err, SKIM_ENV, t0 + SKIM_MODEL_COOLDOWN_MS + 1);
    assert.equal(resolveReadingModelId("grok-4.7-build-fast", SKIM_ENV, t0 + SKIM_MODEL_COOLDOWN_MS + 2), "kimi-for-coding");
    // Failures of the standard model are not skim-model events.
    nextReadingModelOnError("grok-4.7-build-fast", "kimi-for-coding", new Error("fetch failed"), SKIM_ENV, t0);
    noteReadingModelSuccess("grok-4.7-build-fast");
    // A success with no outage logs nothing.
    noteReadingModelSuccess("grok-4.7-build-fast");
    assert.deepEqual(logged, [
      "[reading] skim model grok-4.7-build-fast down (Auth command failed: Cannot find module 'jiti'); skims use fallbacks until it recovers",
      "[reading] skim model grok-4.7-build-fast recovered",
    ]);
  } finally {
    console.warn = warn;
    resetReadingModelExhaustion();
  }
});
