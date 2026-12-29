// Admin usage & spend collector + configuration unit tests.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { register } from "node:module";

register("./fixtures/tsx-loader.mjs", import.meta.url);

const tmp = mkdtempSync(join(tmpdir(), "admin-usage-test-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });

after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const {
  defaultUsageConfig,
  normalizeUsageConfig,
  writeUsageConfig,
  readUsageConfig,
  isAllowedUsagePath,
  findDisallowedUsagePaths,
  normalizeCodexLimits,
  collectCodex,
  collectKimi,
  parseAgyQuotaSnapshot,
  estimateModelUsd,
  collectGoogle,
  aggregateCostBuckets,
  counterDaily,
  counterMonthToDate,
  calendarDays,
  parseEnvFile,
} = await import("../lib/admin-usage" + ".ts");

test("normalizeUsageConfig sanitizes invalid inputs, rejects out-of-bounds paths, and preserves valid values", () => {
  const safeJson = join(process.env.DATA_DIR!, "ai-spend.json");
  const cfg = normalizeUsageConfig({
    timezone: "Not/A_Zone",
    defaultDays: 14,
    providers: {
      claude: { enabled: true, monthlySubUsd: 200, planLabel: "Max 5x" },
      google: { enabled: true, monthlySubUsd: 250, weeklyTokenBudget: 50_000_000, planLabel: "AI Ultra" },
      grok: { enabled: false, monthlySubUsd: -5 },
    },
    budgets: { dailyUsd: 30, monthlyUsd: 600 },
    paths: { aiSpendJson: ` ${safeJson} `, envFile: "/etc/passwd" },
  });
  assert.equal(cfg.timezone, "America/New_York");
  assert.equal(cfg.defaultDays, 14);
  assert.equal(cfg.providers.claude.monthlySubUsd, 200);
  assert.equal(cfg.providers.claude.planLabel, "Max 5x");
  assert.equal(cfg.providers.google.weeklyTokenBudget, 50_000_000);
  assert.equal(cfg.providers.grok.enabled, false);
  assert.equal(cfg.providers.grok.monthlySubUsd, null);
  assert.equal(cfg.budgets.dailyUsd, 30);
  assert.equal(cfg.budgets.monthlyUsd, 600);
  assert.equal(cfg.paths.aiSpendJson, safeJson);
  assert.equal(cfg.paths.envFile, null);
  assert.equal(isAllowedUsagePath("/etc/shadow"), false);
  assert.equal(isAllowedUsagePath("~/.claude/.credentials.json"), true);
  assert.deepEqual(findDisallowedUsagePaths({ paths: { envFile: "/etc/passwd", aiSpendJson: safeJson } }), ["envFile"]);
  const evilLink = join(process.env.DATA_DIR!, "evil-link");
  symlinkSync("/etc/passwd", evilLink);
  assert.equal(isAllowedUsagePath(evilLink), false);
});

test("writeUsageConfig and readUsageConfig round-trip to DATA_DIR", async () => {
  const saved = await writeUsageConfig({
    ...defaultUsageConfig(),
    defaultDays: 30,
    budgets: { dailyUsd: 25, monthlyUsd: 400 },
  });
  const loaded = await readUsageConfig();
  assert.deepEqual(loaded, saved);
  assert.equal(loaded.defaultDays, 30);
  assert.equal(loaded.budgets.monthlyUsd, 400);
});

test("normalizeCodexLimits separates 5h primary and 7d secondary windows cleanly", () => {
  const res = normalizeCodexLimits(
    {
      primary: { used_percent: 15, resets_at: 1795619115, window_minutes: 300 },
      secondary: { used_percent: 2, resets_at: 1796214676, window_minutes: 10080 },
      plan_type: "team",
    },
    "2026-11-25T15:00:00.000Z",
    null,
    Date.parse("2026-11-25T15:00:00.000Z"),
  );
  assert.equal(res.weekly_pct, 2);
  assert.equal(res.five_hour_pct, 15);
  assert.equal(res.plan, "team");
  assert.equal(res.stale, false);
});

test("normalizeCodexLimits and collectCodex clear expired windows, mark stale, and preserve as_of", async () => {
  const asOf = "2026-12-10T12:00:00.000Z";
  const fiveHourResetSec = Math.floor(Date.parse("2026-12-10T17:00:00.000Z") / 1000);
  const weeklyResetSec = Math.floor(Date.parse("2026-12-15T12:00:00.000Z") / 1000);
  const limits = {
    primary: { used_percent: 91, resets_at: fiveHourResetSec, window_minutes: 300 },
    secondary: { used_percent: 100, resets_at: weeklyResetSec, window_minutes: 10080 },
    plan_type: "pro",
  };

  // After 5h reset but before weekly reset: only 5h clears to 0% and null reset, weekly stays 100%, marked stale.
  const mid = normalizeCodexLimits(limits, asOf, null, Date.parse("2026-12-10T18:00:00.000Z"));
  assert.equal(mid.five_hour_pct, 0);
  assert.equal(mid.five_hour_resets_at, null);
  assert.equal(mid.weekly_pct, 100);
  assert.equal(mid.weekly_resets_at, "2026-12-15T12:00:00.000Z");
  assert.equal(mid.as_of, asOf);
  assert.equal(mid.stale, true);

  // After both resets: both clear to 0% with null resets_at, stale is true, and as_of is preserved.
  const afterBoth = normalizeCodexLimits(limits, asOf, null, Date.parse("2026-12-16T00:00:00.000Z"));
  assert.equal(afterBoth.five_hour_pct, 0);
  assert.equal(afterBoth.five_hour_resets_at, null);
  assert.equal(afterBoth.weekly_pct, 0);
  assert.equal(afterBoth.weekly_resets_at, null);
  assert.equal(afterBoth.as_of, asOf);
  assert.equal(afterBoth.stale, true);

  // Active windows >24h after as_of still mark stale without clearing unexpired percentages.
  const agedActive = normalizeCodexLimits(
    {
      secondary: { used_percent: 42, resets_at: weeklyResetSec, window_minutes: 10080 },
    },
    asOf,
    null,
    Date.parse("2026-12-12T12:00:00.000Z"),
  );
  assert.equal(agedActive.weekly_pct, 42);
  assert.equal(agedActive.stale, true);

  // collectCodex reads rollout jsonl and clears expired buckets using `now`.
  const codexRoot = join(process.env.DATA_DIR!, "codex-sessions");
  const dayDir = join(codexRoot, "2026", "12", "10");
  mkdirSync(dayDir, { recursive: true });
  writeFileSync(
    join(dayDir, "rollout-2026-12-10T12-00-00.jsonl"),
    JSON.stringify({ timestamp: asOf, payload: { rate_limits: limits } }) + "\n",
  );
  const cfgRollout = normalizeUsageConfig({ paths: { codexSessionsDir: codexRoot } });
  const fromRollout = await collectCodex(cfgRollout, null, new Date("2026-12-16T00:00:00.000Z"), []);
  assert.equal(fromRollout.weekly_pct, 0);
  assert.equal(fromRollout.weekly_resets_at, null);
  assert.equal(fromRollout.five_hour_pct, 0);
  assert.equal(fromRollout.five_hour_resets_at, null);
  assert.equal(fromRollout.as_of, asOf);
  assert.equal(fromRollout.stale, true);

  // External fallback also clears expired windows.
  const cfgEmpty = normalizeUsageConfig({ paths: { codexSessionsDir: join(process.env.DATA_DIR!, "missing-codex") } });
  const fromExt = await collectCodex(
    cfgEmpty,
    {
      subs: {
        codex: {
          weekly_pct: 95,
          weekly_resets_at: "2026-12-15T12:00:00.000Z",
          as_of: asOf,
          plan: "pro",
          stale: false,
        },
      },
    },
    new Date("2026-12-16T00:00:00.000Z"),
    [],
  );
  assert.equal(fromExt.weekly_pct, 0);
  assert.equal(fromExt.weekly_resets_at, null);
  assert.equal(fromExt.as_of, asOf);
  assert.equal(fromExt.stale, true);
});

test("collectKimi surfaces expired-token errors even when external fallback meters exist", async () => {
  const piAuthPath = join(process.env.DATA_DIR!, "pi-auth-expired.json");
  writeFileSync(
    piAuthPath,
    JSON.stringify({
      "kimi-coding": { access: "expired-kimi-token", expires: Date.now() - 60_000 },
    }),
  );
  const cfg = normalizeUsageConfig({ paths: { piAuthFile: piAuthPath } });
  const ext = {
    subs: {
      kimi: {
        weekly_used: 30,
        weekly_limit: 100,
        weekly_remaining: 70,
        pct: 30,
        weekly_resets_at: "2030-01-10T00:00:00Z",
        five_hour: { detail: { used: 5, limit: 100, resetTime: "2030-01-01T05:00:00Z" } },
        membership: "Code",
      },
    },
  };

  const errors: string[] = [];
  const withFallback = await collectKimi(cfg, ext, errors);
  assert.equal(withFallback.stale, true);
  assert.equal(withFallback.error, "token expired (run pi /login)");
  assert.equal(withFallback.pct, 30);
  assert.equal(withFallback.weekly_used, 30);
  assert.equal(withFallback.weekly_limit, 100);
  assert.equal(withFallback.five_hour_pct, 5);
  assert.equal(withFallback.plan, "Code");
  assert.deepEqual(errors, ["kimi: token expired (run pi /login)"]);

  const noFallbackErrors: string[] = [];
  const withoutFallback = await collectKimi(cfg, null, noFallbackErrors);
  assert.equal(withoutFallback.stale, true);
  assert.equal(withoutFallback.error, "token expired (run pi /login)");
  assert.equal(withoutFallback.pct, null);
  assert.deepEqual(noFallbackErrors, ["kimi: token expired (run pi /login)"]);
});

test("ProviderDetailCard renders fallback meters, footnote, and error banner together", async () => {
  const { readFileSync } = await import("node:fs");
  const { pathToFileURL } = await import("node:url");
  const ts = await import("typescript");
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");

  const source =
    readFileSync(new URL("../components/admin-usage-widget.tsx", import.meta.url), "utf8") +
    "\nexport { ProviderDetailCard };\n";
  const compiled = ts
    .transpileModule(source, {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    })
    .outputText.replace(
      /from "(react(?:\/jsx-runtime)?)"/g,
      (_match: string, spec: string) => `from ${JSON.stringify(import.meta.resolve(spec))}`,
    );
  const compiledPath = join(tmp, "admin-usage-widget-card.mjs");
  writeFileSync(compiledPath, compiled);
  const { ProviderDetailCard } = (await import(pathToFileURL(compiledPath).href)) as {
    ProviderDetailCard: import("react").ComponentType<{
      name: string;
      color: string;
      plan: string | null;
      subPrice: number | null;
      meters: Array<{ label: string; pct: number | null; reset: string | null }>;
      footnote: string | null;
      error: string | null;
    }>;
  };

  const kimiHtml = renderToStaticMarkup(
    createElement(ProviderDetailCard, {
      name: "Kimi",
      color: "#ec4899",
      plan: "Code",
      subPrice: null,
      meters: [
        { label: "Weekly quota", pct: 30, reset: "2030-01-10T00:00:00Z" },
        { label: "5-hour rolling", pct: 5, reset: "2030-01-01T05:00:00Z" },
      ],
      footnote: "30 / 100 weekly units (70 left)",
      error: "token expired (run pi /login)",
    }),
  );
  assert.ok(kimiHtml.includes("30%"));
  assert.ok(kimiHtml.includes("5%"));
  assert.ok(kimiHtml.includes("30 / 100 weekly units (70 left)"));
  assert.ok(kimiHtml.includes("token expired (run pi /login)"));

  const codexHtml = renderToStaticMarkup(
    createElement(ProviderDetailCard, {
      name: "Codex (OpenAI)",
      color: "#22c55e",
      plan: "pro",
      subPrice: null,
      meters: [
        { label: "Weekly", pct: 0, reset: null },
        { label: "5-hour rolling", pct: 0, reset: null },
      ],
      footnote: "Last session check 30h ago",
      error: null,
    }),
  );
  assert.ok(codexHtml.includes("0%"));
  assert.ok(codexHtml.includes("resets —"));
  assert.equal(codexHtml.includes("resets soon"), false);
  assert.ok(codexHtml.includes("Last session check 30h ago"));
});

test("aggregateCostBuckets divides cents for Anthropic and keeps dollars for OpenAI", () => {
  const tz = "America/New_York";
  const now = new Date("2026-11-25T16:00:00Z");
  const days = calendarDays(2, tz, now); // Nov 24, Nov 25
  const anthropicPage = {
    data: [
      { starting_at: "2026-11-24T00:00:00Z", results: [{ amount: "1234.500000" }] },
      { starting_at: "2026-11-25T00:00:00Z", results: [{ amount: "500.000000" }] },
    ],
  };
  const anth = aggregateCostBuckets([anthropicPage], days, tz, now, { divisor: 100 });
  assert.deepEqual(anth.usd, [12.35, 5]);
  assert.equal(anth.mtd_usd, 17.35);

  const openaiPage = {
    buckets: [
      { start_time: Math.floor(Date.parse("2026-11-25T00:00:00Z") / 1000), results: [{ amount: { value: 9.75, currency: "usd" } }] },
    ],
  };
  const oai = aggregateCostBuckets([openaiPage], days, tz, now);
  assert.deepEqual(oai.usd, [null, 9.75]);
  assert.equal(oai.mtd_usd, 9.75);
});

test("estimateModelUsd prices Neon, Helium, Carbon, Flash, and default models consistently", () => {
  // Neon: $3/M input, $15/M output, $0.15/M cache read
  assert.equal(Number(estimateModelUsd("gemini-4-neon-high", 1_000_000, 100_000, 2_000_000).toFixed(4)), 4.8);
  // Helium: $1.50/M input, $7.50/M output, $0.075/M cache read
  assert.equal(Number(estimateModelUsd("gemini-helium-high", 1_000_000, 100_000, 2_000_000).toFixed(4)), 2.4);
  assert.equal(Number(estimateModelUsd("gemini-helium-low", 500_000, 200_000, 1_000_000).toFixed(4)), 2.325);
  // Flash: $0.30/M input, $2.50/M output, $0.03/M cache read
  assert.equal(Number(estimateModelUsd("gemini-3-flash-medium", 1_000_000, 1_000_000, 0).toFixed(4)), 2.8);
});

test("collectGoogle estimates rolling 5h & weekly USD caps, reset times, and token-budget fallback", async () => {
  const brain = join(process.env.DATA_DIR!, "agy-brain");
  const uuid = "f7e78fcc-693f-49aa-b547-a7e3be125784";
  const logsDir = join(brain, uuid, ".system_generated", "logs");
  mkdirSync(logsDir, { recursive: true });
  const now = new Date("2026-11-25T16:30:00Z");
  writeFileSync(
    join(logsDir, "transcript.jsonl"),
    [
      // Turn 1: 1.5h ago -> inside 5h + 7d. Neon: 100k*$3/M (0.30) + 10k*$15/M (0.15) + 400k*$0.15/M (0.06) = $0.51
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-11-25T15:00:00Z", model: "gemini-4-neon-high", input_tokens: 100_000, cache_read_tokens: 400_000, output_tokens: 10_000 }),
      // Turn 2: 25.5h ago -> outside 5h, inside 7d. Carbon: 50k*$1.25/M (0.0625) + 5k*$10/M (0.05) + 200k*$0.125/M (0.025) = $0.1375
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", created_at: "2026-11-24T15:00:00Z", model: "gemini-4-carbon-high", input_tokens: 50_000, cache_read_tokens: 200_000, output_tokens: 5_000 }),
    ].join("\n") + "\n",
  );

  // Mode 1: USD-equivalent caps (default mode)
  const cfgUsd = normalizeUsageConfig({
    providers: { google: { enabled: true, weeklyUsdCap: 10, fiveHourUsdCap: 2, planLabel: "AI Ultra" } },
    paths: { agyBrainDir: brain },
  });
  const days = calendarDays(7, cfgUsd.timezone, now);
  const resUsd = await collectGoogle(cfgUsd, days, now);
  assert.equal(resUsd.today_tokens, 510_000);
  assert.equal(resUsd.week_tokens, 765_000);
  assert.equal(resUsd.five_hour_tokens, 510_000);
  assert.equal(resUsd.five_hour_usd_equiv, 0.51);
  assert.equal(resUsd.five_hour_pct, 25.5);
  assert.equal(resUsd.five_hour_resets_at, "2026-11-25T20:00:00.000Z");
  assert.equal(resUsd.week_usd_equiv, 0.65);
  assert.equal(resUsd.weekly_pct, 6.48);
  assert.equal(resUsd.weekly_resets_at, "2026-12-01T15:00:00.000Z");
  assert.equal(resUsd.week_calls, 2);
  assert.equal(resUsd.by_model[0].model, "gemini-4-neon-high");
  assert.equal(resUsd.by_model[0].usd_equiv, 0.51);
  assert.equal(resUsd.plan, "AI Ultra");
  assert.equal(resUsd.estimated, true);
  assert.ok(resUsd.sources.includes("Antigravity CLI"));

  // Mode 2: explicit token-budget fallback when weeklyUsdCap is null
  const cfgTok = normalizeUsageConfig({
    providers: { google: { enabled: true, weeklyUsdCap: null, fiveHourUsdCap: null, weeklyTokenBudget: 1_000_000, planLabel: "AI Ultra" } },
    paths: { agyBrainDir: brain },
  });
  const resTok = await collectGoogle(cfgTok, days, now);
  assert.equal(resTok.weekly_pct, 76.5);
  assert.equal(resTok.five_hour_pct, null);

  // Mode 3: live Antigravity statusLine quota snapshot overrides estimates with exact percentages + partner buckets
  const snapPath = join(process.env.DATA_DIR!, "agy-quota-snapshot.json");
  writeFileSync(
    snapPath,
    JSON.stringify({
      captured_at: "2026-11-25T16:25:00Z",
      plan_tier: null,
      email: "user@example.com",
      quota: {
        "gemini-5h": { remaining_fraction: 0.95112664, reset_time: "2026-11-25T20:05:35Z" },
        "gemini-weekly": { remaining_fraction: 0.9426878, reset_time: "2026-12-02T16:05:35Z" },
        "3p-weekly": { remaining_fraction: 0.85, reset_time: "2026-12-02T16:05:35Z" },
        "3p-5h": { remaining_fraction: 1, reset_time: "2026-11-25T21:25:00Z" },
      },
    }),
  );
  const cfgLive = normalizeUsageConfig({
    providers: { google: { enabled: true, weeklyUsdCap: 10, fiveHourUsdCap: 2, planLabel: "AI Ultra" } },
    paths: { agyBrainDir: brain, agyQuotaSnapshot: snapPath },
  });
  const resLive = await collectGoogle(cfgLive, days, now);
  assert.equal(resLive.estimated, false);
  assert.equal(resLive.stale, false);
  assert.equal(resLive.five_hour_pct, 4.89);
  assert.equal(resLive.five_hour_resets_at, "2026-11-25T20:05:35.000Z");
  assert.equal(resLive.weekly_pct, 5.73);
  assert.equal(resLive.weekly_resets_at, "2026-12-02T16:05:35.000Z");
  assert.equal(resLive.quota_as_of, "2026-11-25T16:25:00.000Z");
  assert.equal(resLive.plan, "AI Ultra");
  assert.deepEqual(resLive.scoped, [{ name: "Partner (weekly)", pct: 15, resets_at: "2026-12-02T16:05:35.000Z" }]);
  assert.ok(resLive.sources.includes("Antigravity quota"));
  // Local transcript metrics are still preserved alongside live quota
  assert.equal(resLive.week_tokens, 765_000);
});

test("parseAgyQuotaSnapshot resets expired windows, marks >24h stale, and drops >7d snapshots", () => {
  const nowMs = Date.parse("2026-11-26T18:00:00Z");
  // Captured 26h ago: 5h window expired (resets to 0%), weekly still active, marked stale
  const aged = parseAgyQuotaSnapshot(
    {
      captured_at: "2026-11-25T16:00:00Z",
      plan_tier: "Pro",
      quota: {
        "gemini-5h": { remaining_fraction: 0.4, reset_time: "2026-11-25T20:00:00Z" },
        "gemini-weekly": { remaining_fraction: 0.75, reset_time: "2026-12-02T16:00:00Z" },
      },
    },
    nowMs,
  );
  assert.ok(aged);
  assert.equal(aged.stale, true);
  assert.equal(aged.plan_tier, "Pro");
  assert.equal(aged.five_hour_pct, 0);
  assert.equal(aged.five_hour_resets_at, null);
  assert.equal(aged.weekly_pct, 25);

  // Captured 8 days ago -> ignored so caller falls back to estimates
  const ancient = parseAgyQuotaSnapshot(
    {
      captured_at: "2026-11-17T00:00:00Z",
      quota: { "gemini-weekly": { remaining_fraction: 0.5 } },
    },
    nowMs,
  );
  assert.equal(ancient, null);
});

test("counterDaily and counterMonthToDate compute deltas, preserve unviewed-day gaps, and handle resets", () => {
  const tz = "America/New_York";
  const now = new Date("2026-11-25T16:00:00Z");
  const days = calendarDays(3, tz, now); // Nov 23, 24, 25
  const entries = [
    { ts: "2026-10-31T23:00:00Z", counters: { openrouter_usage_a: 100 } },
    { ts: "2026-11-22T23:00:00Z", counters: { openrouter_usage_a: 150 } },
    { ts: "2026-11-23T23:00:00Z", counters: { openrouter_usage_a: 162.5 } },
    { ts: "2026-11-24T23:00:00Z", counters: { openrouter_usage_a: 170 } },
    { ts: "2026-11-25T15:00:00Z", counters: { openrouter_usage_a: 178.25 } },
  ];
  assert.deepEqual(counterDaily(entries, "openrouter_usage_a", days, tz), [12.5, 7.5, 8.25]);
  assert.equal(counterMonthToDate(entries, "openrouter_usage_a", tz, now), 78.25);

  // Skipped day (Nov 24 unviewed): spend between Nov 23 (162.5) and Nov 25 (178.25) lands on Nov 25, not lost.
  const gapped = [
    { ts: "2026-11-23T23:00:00Z", counters: { openrouter_usage_a: 162.5 } },
    { ts: "2026-11-25T13:00:00Z", counters: { openrouter_usage_a: 175.0 } },
    { ts: "2026-11-25T15:00:00Z", counters: { openrouter_usage_a: 178.25 } },
  ];
  assert.deepEqual(counterDaily(gapped, "openrouter_usage_a", days, tz), [0, null, 15.75]);
});

test("parseEnvFile parses exported, quoted, and plain env assignments", () => {
  const parsed = parseEnvFile(`
# comment
OPENROUTER_API_KEY="sk-or-123"
export ANTHROPIC_ADMIN_KEY='sk-ant-admin-456'
OPENAI_ADMIN_KEY=sk-openai-789
`);
  assert.equal(parsed.OPENROUTER_API_KEY, "sk-or-123");
  assert.equal(parsed.ANTHROPIC_ADMIN_KEY, "sk-ant-admin-456");
  assert.equal(parsed.OPENAI_ADMIN_KEY, "sk-openai-789");
});

test("usageSnapshotJobType exposes id usage:snapshot gated behind dashboard.usage_spend", async () => {
  const { usageSnapshotJobType } = await import("../lib/scheduler/job-types/usage-snapshot" + ".ts");
  assert.equal(usageSnapshotJobType.id, "usage:snapshot");
  assert.equal(usageSnapshotJobType.feature, "dashboard.usage_spend");
  assert.deepEqual(usageSnapshotJobType.configSchema.parse({}), {});
});


const { computeUsageAlert } = await import("../lib/usage-alerts" + ".ts");
const { collectClaude, getUsageSnapshot, invalidateUsageCache, parseOpenRouterKeyLimit, pickHottestOpenRouterLimit, counterBurnPerDay } = await import("../lib/admin-usage" + ".ts");
const { getDb } = await import("../lib/db" + ".ts");
const { saveClaudeAccountToken } = await import("../lib/claude-account" + ".ts");

test("computeUsageAlert classifies normal, warn, and critical thresholds and respects disabled providers", () => {
  const baseConfig = defaultUsageConfig();
  const makeSnap = (over: Record<string, unknown> = {}) => ({
    generated_at: "2026-12-04T16:00:00Z",
    cached: false,
    days_count: 7,
    subs: {
      claude: { weekly_pct: 40, weekly_resets_at: null, five_hour_pct: 20, five_hour_resets_at: null, scoped: [], plan: null, overage: null, stale: false, error: null },
      codex: { weekly_pct: 10, weekly_resets_at: null, five_hour_pct: 0, five_hour_resets_at: null, plan: null, as_of: null, credits: null, stale: false, error: null },
      google: { today_tokens: 0, today_usd_equiv: 0, five_hour_tokens: 0, five_hour_usd_equiv: 0, five_hour_pct: 5, five_hour_resets_at: null, five_hour_usd_cap: 40, week_tokens: 0, week_usd_equiv: 0, mtd_tokens: 0, mtd_usd_equiv: 0, period_tokens: 0, week_calls: 0, mtd_calls: 0, weekly_pct: 22, weekly_resets_at: null, weekly_usd_cap: 250, weekly_token_budget: null, estimated: false, quota_as_of: null, scoped: [], daily_tokens: [], by_model: [], plan: null, sources: [], stale: false, error: null },
      grok: { monthly_used_usd: 0, monthly_limit_usd: 0, pct: null, period_end: null, weekly: null, stale: false, error: null },
      kimi: { weekly_used: 0, weekly_limit: 100, weekly_remaining: 100, pct: 0, weekly_resets_at: null, five_hour_pct: 0, five_hour_used: 0, five_hour_limit: 100, five_hour_resets_at: null, plan: null, stale: false, error: null },
      ...(over.subs as Record<string, unknown> || {}),
    },
    daily: { days: [], totals_by_day: [], series: {} },
    totals: { today_usd: 0, week_usd: 0, period_usd: 0, avg_daily_usd: 0, mtd_usd: 0, projected_month_usd: 0, subscriptions_monthly_usd: 0, all_in_mtd_usd: 0, all_in_projected_usd: 0 },
    openrouter_credits: (over.openrouter_credits as null) ?? null,
    openrouter_limit: (over.openrouter_limit as null) ?? null,
    errors: [],
  });

  const norm = computeUsageAlert(makeSnap() as never, baseConfig);
  assert.equal(norm.level, "normal");
  assert.equal(norm.dotColor, null);
  assert.match(norm.summary, /Claude Wk 40%/);

  const warn = computeUsageAlert(makeSnap({
    subs: {
      ...makeSnap().subs,
      claude: { ...makeSnap().subs.claude, five_hour_pct: 72 },
    },
  }) as never, baseConfig);
  assert.equal(warn.level, "warn");
  assert.equal(warn.dotColor, "#f59e0b");
  assert.deepEqual(warn.hotMeters, [{ label: "Claude 5h", pct: 72 }]);

  const crit = computeUsageAlert(makeSnap({
    subs: {
      ...makeSnap().subs,
      claude: { ...makeSnap().subs.claude, five_hour_pct: 91 },
    },
  }) as never, baseConfig);
  assert.equal(crit.level, "critical");
  assert.equal(crit.dotColor, "#ef4444");

  const disabledCfg = normalizeUsageConfig({ ...baseConfig, providers: { ...baseConfig.providers, claude: { ...baseConfig.providers.claude, enabled: false } } });
  const ignored = computeUsageAlert(makeSnap({
    subs: { ...makeSnap().subs, claude: { ...makeSnap().subs.claude, five_hour_pct: 95 } },
  }) as never, disabledCfg);
  assert.equal(ignored.level, "normal");

  const orLifetimeOnly = computeUsageAlert(makeSnap({
    openrouter_credits: { total: 1600, used: 1535, remaining: 65, pct_used: 96 },
  }) as never, baseConfig);
  assert.equal(orLifetimeOnly.level, "normal");

  const orLimitHot = computeUsageAlert(makeSnap({
    openrouter_limit: { limit_usd: 500, used_usd: 450, remaining_usd: 50, pct_used: 90, reset_interval: "monthly", resets_at: null },
  }) as never, baseConfig);
  assert.equal(orLimitHot.level, "critical");
  assert.deepEqual(orLimitHot.hotMeters[0], { label: "OpenRouter Mo", pct: 90 });

  const runwayWarn = computeUsageAlert(makeSnap({
    openrouter_credits: { total: 1600, used: 1535, remaining: 65, pct_used: 96, daily_burn_usd: 15.4, days_left: 4.2 },
    openrouter_limit: { limit_usd: 500, used_usd: 111, remaining_usd: 389, pct_used: 22, reset_interval: "monthly", resets_at: null },
  }) as never, baseConfig);
  assert.equal(runwayWarn.level, "warn");
  assert.match(runwayWarn.summary, /^Usage · OpenRouter balance ~4.2d left/);
  assert.deepEqual(runwayWarn.flags, ["OpenRouter balance ~4.2d left"]);
  assert.deepEqual(runwayWarn.hotMeters, []);
  assert.equal(runwayWarn.maxPct, 40);

  const runwayCrit = computeUsageAlert(makeSnap({
    openrouter_credits: { total: 100, used: 98, remaining: 2, pct_used: 98, daily_burn_usd: 15, days_left: 0.1 },
  }) as never, baseConfig);
  assert.equal(runwayCrit.level, "critical");

  const runwayFine = computeUsageAlert(makeSnap({
    openrouter_credits: { total: 1600, used: 1000, remaining: 600, pct_used: 63, daily_burn_usd: 15, days_left: 40 },
  }) as never, baseConfig);
  assert.equal(runwayFine.level, "normal");

  const weeklyKey = computeUsageAlert(makeSnap({
    openrouter_limit: { limit_usd: 50, used_usd: 45, remaining_usd: 5, pct_used: 90, reset_interval: "weekly", resets_at: null },
  }) as never, baseConfig);
  assert.equal(weeklyKey.hotMeters[0].label, "OpenRouter Wk");
  assert.doesNotMatch(runwayFine.summary, /balance/);

  const unknownBurnLow = computeUsageAlert(makeSnap({
    openrouter_credits: { total: 100, used: 99, remaining: 1, pct_used: 99, daily_burn_usd: null, days_left: null },
  }) as never, baseConfig);
  assert.equal(unknownBurnLow.level, "warn");
  assert.match(unknownBurnLow.summary, /OpenRouter balance \$1\.00 left/);

  const empty = computeUsageAlert(makeSnap({
    openrouter_credits: { total: 100, used: 100, remaining: 0, pct_used: 100, daily_burn_usd: null, days_left: null },
  }) as never, baseConfig);
  assert.equal(empty.level, "critical");

  const orDisabled = computeUsageAlert(makeSnap({
    openrouter_credits: { total: 100, used: 100, remaining: 0, pct_used: 100, daily_burn_usd: 15, days_left: 0 },
  }) as never, normalizeUsageConfig({ ...baseConfig, providers: { ...baseConfig.providers, openrouter: { ...baseConfig.providers.openrouter, enabled: false } } }));
  assert.equal(orDisabled.level, "normal");
});

test("pickHottestOpenRouterLimit follows the key closest to its own cap instead of summing", () => {
  const hot = { limit_usd: 100, used_usd: 90, remaining_usd: 10, pct_used: 90, reset_interval: "monthly", resets_at: null };
  const cold = { limit_usd: 100, used_usd: 0, remaining_usd: 100, pct_used: 0, reset_interval: "weekly", resets_at: null };
  const picked = pickHottestOpenRouterLimit([cold, null, hot]);
  assert.equal(picked?.pct_used, 90);
  assert.equal(picked?.reset_interval, "monthly");
  assert.equal(picked?.keys_with_limit, 2);
  assert.equal(pickHottestOpenRouterLimit([null]), null);
  assert.equal(pickHottestOpenRouterLimit([]), null);
});

test("counterBurnPerDay uses elapsed time, so quiet days and ledger gaps don't inflate the rate", () => {
  const now = new Date("2026-12-08T12:00:00Z");
  const at = (d: string, v: number) => ({ ts: `${d}T12:00:00Z`, counters: { or_a: v } });
  // $70 on one day, then six quiet days: $10/day, not $70.
  assert.equal(counterBurnPerDay([at("2026-12-01", 100), at("2026-12-02", 170), at("2026-12-08", 170)], ["or_a"], now), 10);
  // Samples only on day 1 and day 4 at $15/day real spend: still $15/day.
  assert.equal(counterBurnPerDay([at("2026-12-05", 100), at("2026-12-08", 145)], ["or_a"], now), 15);
  // Older samples outside the window are ignored.
  assert.equal(counterBurnPerDay([at("2026-11-20", 0), at("2026-12-01", 100), at("2026-12-08", 170)], ["or_a"], now), 10);
  // Under a day of history, a reset, or no samples: unknown.
  assert.equal(counterBurnPerDay([{ ts: "2026-12-08T06:00:00Z", counters: { or_a: 1 } }, at("2026-12-08", 5)], ["or_a"], now), null);
  assert.equal(counterBurnPerDay([at("2026-12-05", 100), at("2026-12-08", 5)], ["or_a"], now), null);
  assert.equal(counterBurnPerDay([], ["or_a"], now), null);
  // Multiple accounts add their rates.
  const two = [
    { ts: "2026-12-06T12:00:00Z", counters: { or_a: 0, or_b: 10 } },
    { ts: "2026-12-08T12:00:00Z", counters: { or_a: 20, or_b: 30 } },
  ];
  assert.equal(counterBurnPerDay(two, ["or_a", "or_b"], now), 20);
});

test("parseOpenRouterKeyLimit reads the key's monthly budget and ignores unlimited keys", () => {
  const k = parseOpenRouterKeyLimit({
    limit: 500,
    limit_reset: "monthly",
    limit_remaining: 389.07,
    effective_budget: { limit_usd: 500, spend_usd: 110.93, remaining_usd: 389.07, reset_interval: "monthly", resets_at: "2027-01-01T00:00:00.000Z" },
  });
  assert.equal(k?.limit_usd, 500);
  assert.equal(k?.used_usd, 110.93);
  assert.equal(k?.reset_interval, "monthly");
  assert.equal(k?.resets_at, "2027-01-01T00:00:00.000Z");
  assert.ok(Math.abs((k?.pct_used ?? 0) - 22.186) < 0.01);

  const mixed = parseOpenRouterKeyLimit({ limit: 100, limit_remaining: 40, limit_reset: "monthly", effective_budget: { spend_usd: 999 } });
  assert.equal(mixed?.used_usd, 60);

  const legacy = parseOpenRouterKeyLimit({ limit: 100, limit_remaining: 25, limit_reset: "weekly" });
  assert.equal(legacy?.used_usd, 75);
  assert.equal(legacy?.reset_interval, "weekly");

  assert.equal(parseOpenRouterKeyLimit({ limit: null, limit_remaining: null }), null);
  assert.equal(parseOpenRouterKeyLimit(undefined), null);
});

test("collectClaude uses the connected token and never falls back to server credentials on 401", async () => {
  process.env.STRANGER_AGENTS_FEATURES = "sessions.claude_account";
  process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-admin-usage-0123456789abcdef";
  process.env.STRANGER_AGENTS_SECRET_KEY = "test-secret-key-for-admin-usage-0123456789";
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO users (id, email, name, role, tool_profile) VALUES (42, 'admin42@example.com', 'Admin', 'admin', 'team')").run();
  const userTok = `sk-ant-oat01-${"a".repeat(40)}`;
  const fileTok = `sk-ant-oat01-${"b".repeat(40)}`;
  saveClaudeAccountToken(42, userTok);

  const credFile = join(process.env.DATA_DIR!, "claude-creds.json");
  writeFileSync(credFile, JSON.stringify({ claudeAiOauth: { accessToken: fileTok, subscriptionType: "max", rateLimitTier: "5x" } }));
  const cfg = normalizeUsageConfig({ ...defaultUsageConfig(), paths: { claudeCredentials: credFile } });

  const seenAuth: string[] = [];
  const res1 = await collectClaude(cfg, null, [], 42, async (_url, init) => {
    const auth = (init?.headers as Record<string, string>)?.Authorization || "";
    seenAuth.push(auth);
    return { five_hour: { utilization: 33 }, seven_day: { utilization: 44 } };
  });
  assert.equal(seenAuth[0], `Bearer ${userTok}`);
  assert.equal(res1.five_hour_pct, 33);

  invalidateUsageCache();
  // A failed personal token must not disclose the server account.
  const seenAuth2: string[] = [];
  const res2 = await collectClaude(cfg, null, [], 42, async (_url, init) => {
    const auth = (init?.headers as Record<string, string>)?.Authorization || "";
    seenAuth2.push(auth);
    if (auth.includes(userTok)) throw new Error("HTTP 401");
    return { five_hour: { utilization: 12 }, seven_day: { utilization: 25 } };
  });
  assert.deepEqual(seenAuth2, [`Bearer ${userTok}`]);
  assert.equal(res2.five_hour_pct, null);
  assert.match(res2.error!, /Reconnect/);
});

test("getUsageSnapshot refreshes shared cache when userId is passed and keeps overlay overage/errors consistent", async () => {
  process.env.STRANGER_AGENTS_FEATURES = "sessions.claude_account";
  process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-admin-usage-0123456789abcdef";
  process.env.STRANGER_AGENTS_SECRET_KEY = "test-secret-key-for-admin-usage-0123456789";
  invalidateUsageCache();

  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO users (id, email, name, role, tool_profile) VALUES (43, 'admin43@example.com', 'Admin 43', 'admin', 'team')").run();
  db.prepare("INSERT OR IGNORE INTO users (id, email, name, role, tool_profile) VALUES (44, 'admin44@example.com', 'Admin 44', 'admin', 'team')").run();
  const tok43 = `sk-ant-oat01-${"c".repeat(40)}`;
  const tok44 = `sk-ant-oat01-${"d".repeat(40)}`;
  saveClaudeAccountToken(43, tok43);
  saveClaudeAccountToken(44, tok44);

  const cfg = normalizeUsageConfig({
    ...defaultUsageConfig(),
    defaultDays: 7,
    providers: {
      claude: { enabled: true, monthlySubUsd: 200 },
      codex: { enabled: false },
      google: { enabled: false },
      grok: { enabled: false },
      kimi: { enabled: false },
      openrouter: { enabled: false },
      anthropic_api: { enabled: false },
      openai_api: { enabled: false },
    },
    paths: {
      claudeCredentials: join(process.env.DATA_DIR!, "missing-creds.json"),
      aiSpendJson: join(process.env.DATA_DIR!, "missing-spend.json"),
      envFile: join(process.env.DATA_DIR!, "missing.env"),
    },
  });

  const origFetch = globalThis.fetch;
  let admin44Fails = true;
  let fetchCalls = 0;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    fetchCalls++;
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization || "";
    if (auth.includes(tok44)) {
      if (admin44Fails) return new Response("err", { status: 500 });
      return new Response(
        JSON.stringify({
          five_hour: { utilization: 55 },
          seven_day: { utilization: 60 },
          extra_usage: { is_enabled: true, used_credits: 400, monthly_limit: 5000, utilization: 8 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (auth.includes(tok43)) {
      return new Response(
        JSON.stringify({
          five_hour: { utilization: 21 },
          seven_day: { utilization: 34 },
          extra_usage: { is_enabled: true, used_credits: 1500, monthly_limit: 5000, utilization: 30 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    const snap43 = await getUsageSnapshot({ force: true, config: cfg, userId: 43 });
    assert.equal(snap43.subs.claude.five_hour_pct, 21);
    assert.equal(snap43.errors.some((e) => e.startsWith("claude:")), false);
    assert.equal(snap43.daily.series.claude_overage?.mtd_usd, 15);
    assert.equal(snap43.totals.mtd_usd, 15);
    assert.equal(snap43.totals.all_in_mtd_usd, 215);

    // Forced admin refresh populated the shared cache without leaking admin 43's personal Claude data.
    const callsAfterFirst = fetchCalls;
    const sharedSnap = await getUsageSnapshot({ config: cfg });
    assert.equal(fetchCalls, callsAfterFirst);
    assert.equal(sharedSnap.cached, true);
    assert.equal(sharedSnap.subs.claude.stale, true);
    assert.equal(sharedSnap.errors.some((e) => e.startsWith("claude:")), true);

    // Overlaying admin 44 on the cached shared snapshot recomputes overage MTD and clears shared Claude errors.
    admin44Fails = false;
    const snap44 = await getUsageSnapshot({ config: cfg, userId: 44 });
    assert.equal(snap44.subs.claude.five_hour_pct, 55);
    assert.equal(snap44.errors.some((e) => e.startsWith("claude:")), false);
    assert.equal(snap44.daily.series.claude_overage?.mtd_usd, 4);
    assert.equal(snap44.totals.mtd_usd, 4);
    assert.equal(snap44.totals.all_in_mtd_usd, 204);
  } finally {
    globalThis.fetch = origFetch;
    invalidateUsageCache();
  }
});
