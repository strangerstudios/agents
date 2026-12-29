// Claude quota caching, cooldowns, fallback provenance and account isolation.
import { after, afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { register } from "node:module";
import type { ClaudeSubQuota } from "../lib/admin-usage.ts";

register("./fixtures/tsx-loader.mjs", import.meta.url);
const tmp = mkdtempSync(join(tmpdir(), "claude-quota-resilience-"));
process.env.DATA_DIR = tmp;
process.env.STRANGER_AGENTS_FEATURES = "sessions.claude_account,dashboard.usage_spend";
process.env.STRANGER_AGENTS_JWT_SECRET = "synthetic-quota-test-jwt-0123456789abcdef";
process.env.STRANGER_AGENTS_SECRET_KEY = "synthetic-quota-test-key-0123456789abcdef";
const { CLAUDE_SCOPE_INSUFFICIENT_ERROR, collectClaude, collectUserClaudeQuota, getUsageSnapshot, invalidateUsageCache, invalidateUserClaudeCache, normalizeUsageConfig } = await import("../lib/admin-usage" + ".ts");
const { saveClaudeAccountToken, disconnectClaudeAccount } = await import("../lib/claude-account" + ".ts");
const { getDb } = await import("../lib/db" + ".ts");
for (const id of [1, 2, 3]) {
  getDb().prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (?, ?, 'Test Admin', 'admin', 'team')").run(id, `admin${id}@example.com`);
}
const localToken = `sk-ant-oat01-${"local".repeat(10)}`;
const personalToken = `sk-ant-oat01-${"personal".repeat(8)}`;
const otherToken = `sk-ant-oat01-${"other".repeat(10)}`;
const fingerprint = (token: string) => createHash("sha256").update(token).digest("hex");
const credentials = join(tmp, "credentials.json");
const cacheFile = join(tmp, "admin-usage-cache.json");
const cfg = normalizeUsageConfig({
  providers: Object.fromEntries(["claude", "codex", "google", "grok", "kimi", "openrouter", "anthropic_api", "openai_api"].map((id) => [id, { enabled: id === "claude" }])),
  paths: { claudeCredentials: credentials, aiSpendJson: join(tmp, "missing-spend.json"), envFile: join(tmp, "missing.env") },
});
const goodBody = {
  seven_day: { utilization: 31, resets_at: "2030-01-08T00:00:00Z" },
  five_hour: { utilization: 9, resets_at: "2030-01-01T05:00:00Z" },
  extra_usage: { is_enabled: true, used_credits: 4200, monthly_limit: 150000, utilization: 2.8 },
};
const good: ClaudeSubQuota = {
  weekly_pct: 31, weekly_resets_at: "2030-01-08T00:00:00Z",
  five_hour_pct: 9, five_hour_resets_at: "2030-01-01T05:00:00Z",
  scoped: [], plan: "Example plan", overage: { enabled: true, used_usd: 42, limit_usd: 1500, pct: 2.8 },
  stale: false, error: null,
};
const seedDisk = (hash: string | null = fingerprint(localToken)) => writeFileSync(cacheFile, JSON.stringify({
  generated_at: "2020-01-01T00:00:00Z", days_count: 7,
  ...(hash ? { claude_token_fingerprint: hash } : {}), subs: { claude: good },
}));
function assertCached(quota: ClaudeSubQuota) {
  assert.equal(quota.weekly_pct, 31);
  assert.equal(quota.five_hour_pct, 9);
  assert.deepEqual(quota.overage, good.overage);
  assert.equal(quota.stale, true);
  assert.equal(quota.error, null);
}
beforeEach(() => {
  invalidateUsageCache();
  rmSync(cacheFile, { force: true });
  writeFileSync(credentials, JSON.stringify({ claudeAiOauth: { accessToken: localToken } }));
  for (const id of [1, 2, 3]) disconnectClaudeAccount(id);
});
afterEach(() => invalidateUsageCache());
after(() => rmSync(tmp, { recursive: true, force: true }));

for (const sameToken of [false, true]) {
  test(`${sameToken ? "same-token" : "unconnected"} admin overlay reuses shared quota without an extra request`, async (t) => {
    if (sameToken) saveClaudeAccountToken(1, localToken);
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => { calls++; return Response.json(goodBody); });
    const shared = await getUsageSnapshot({ config: cfg, force: true });
    const overlay = await getUsageSnapshot({ config: cfg, userId: 1 });
    assert.equal(calls, 1);
    assert.deepEqual(overlay.subs.claude, shared.subs.claude);
    assert.equal(overlay.claude_token_fingerprint, fingerprint(localToken));
    assert.equal(JSON.stringify(overlay).includes(localToken), false);
  });
}

test("7/14/30 day switches and concurrent forced opens share one request per token", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; await new Promise((resolve) => setTimeout(resolve, 15)); return Response.json(goodBody); });
  const snapshots = await Promise.all([7, 14, 30, 7].map((days) => getUsageSnapshot({ days, config: cfg, force: true, userId: 1 })));
  assert.equal(calls, 1);
  assert.deepEqual(snapshots.map((s) => s.days_count), [7, 14, 30, 7]);
  for (const snapshot of snapshots) assert.equal(snapshot.subs.claude.weekly_pct, 31);
});

test("distinct personal tokens never use server/ext quota or overage, nor pollute shared disk", async (t) => {
  saveClaudeAccountToken(1, personalToken);
  saveClaudeAccountToken(2, otherToken);
  seedDisk();
  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const token = new Headers(init.headers).get("Authorization")!;
    seen.push(token);
    if (token === `Bearer ${localToken}`) return Response.json(goodBody);
    if (token === `Bearer ${personalToken}`) return new Response(null, { status: 429 });
    return Response.json({ seven_day: { utilization: 77 }, extra_usage: { is_enabled: true, used_credits: 800 } });
  });
  const user1 = await getUsageSnapshot({ config: cfg, userId: 1, force: true });
  assert.equal(user1.subs.claude.weekly_pct, null);
  assert.equal(user1.subs.claude.overage, null);
  assert.equal(user1.daily.series.claude_overage.mtd_usd, null);
  const user2 = await getUsageSnapshot({ config: cfg, userId: 2 });
  assert.equal(user2.subs.claude.weekly_pct, 77);
  assert.equal(user2.subs.claude.overage?.used_usd, 8);
  const user1Again = await collectClaude(cfg, { subs: { claude: good } }, [], 1);
  assert.equal(user1Again.weekly_pct, null);
  assert.equal(user1Again.overage, null);
  const shared = await getUsageSnapshot({ config: cfg });
  assert.equal(shared.subs.claude.weekly_pct, 31);
  assert.equal(JSON.parse(readFileSync(cacheFile, "utf8")).subs.claude.overage.used_usd, 42);
  assert.equal(seen.length, 3);
});

for (const retryAfter of ["30", "1200", "Wed, 01 Jan 2031 00:30:00 GMT", "invalid", "31536000", "Tue, 01 Jan 2097 00:00:00 GMT"]) {
  test(`429 Retry-After ${retryAfter} respects cooldown, force refresh and recovery`, async (t) => {
    let now = Date.parse("2031-01-01T00:00:00Z");
    t.mock.method(Date, "now", () => now);
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => {
      calls++;
      return calls === 1 ? new Response(null, { status: 429, headers: { "Retry-After": retryAfter } }) : Response.json(goodBody);
    });
    saveClaudeAccountToken(1, localToken);
    const first = await collectUserClaudeQuota(1);
    assert.match(first.error!, /Rate limited/);
    const cooldown = retryAfter === "31536000" || retryAfter.includes("2097") ? 3600000 :
      retryAfter === "1200" ? 1200000 : retryAfter.startsWith("Wed") ? 1800000 : 600000;
    now += cooldown - 1;
    invalidateUserClaudeCache(1);
    await collectUserClaudeQuota(1, { force: true });
    await getUsageSnapshot({ config: cfg, force: true, userId: 1 });
    assert.equal(calls, 1);
    now += 2;
    const recovered = await collectUserClaudeQuota(1, { force: true });
    assert.equal(calls, 2);
    assert.equal(recovered.stale, false);
    assert.equal(recovered.weekly_pct, 31);
  });
}

for (const source of ["memory", "ext", "disk", "legacy disk"]) {
  test(`429 retains last-good quota from ${source}`, async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    if (source.includes("disk")) seedDisk(source === "legacy disk" ? null : fingerprint(localToken));
    if (source === "memory") {
      await collectClaude(cfg, null, [], null, async () => goodBody);
      now += 300001;
    }
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 429 }));
    const errors: string[] = [];
    const quota = await collectClaude(cfg, source === "ext" ? { subs: { claude: good } } : null, errors);
    assertCached(quota);
    assert.deepEqual(errors, []);
    now += 360000;
    assertCached(await collectClaude(cfg, null, errors));
  });
}

test("cached shared snapshot retains bars on a forced 429 refresh and overlay", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => ++calls === 1 ? Response.json(goodBody) : new Response(null, { status: 429 }));
  await getUsageSnapshot({ config: cfg, force: true });
  // Reset the token cache to exercise seeding from the persisted shared snapshot.
  invalidateUsageCache();
  now += 300001;
  const overlay = await getUsageSnapshot({ config: cfg, force: true, userId: 1 });
  assertCached(overlay.subs.claude);
  assert.equal(calls, 2);
});

for (const status of [401, 403, 500, 503, 0]) {
  test(`${status || "network"} errors ${status === 401 || status === 403 ? "show server login instructions instead of stale bars" : "retain last-good bars"}`, async (t) => {
    seedDisk();
    t.mock.method(globalThis, "fetch", async () => {
      if (!status) throw new TypeError("synthetic network failure");
      return new Response(null, { status });
    });
    const quota = await collectClaude(cfg, { subs: { claude: good } }, []);
    if (status === 401 || status === 403) {
      assert.equal(quota.weekly_pct, null);
      assert.equal(quota.five_hour_pct, null);
      assert.equal(quota.overage, null);
      assert.equal(quota.error, "Server Claude credentials expired (run claude auth login)");
    } else assertCached(quota);
  });
}

test("mismatched disk fingerprint is never used after local token rotation", async (t) => {
  seedDisk(fingerprint(otherToken));
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 429 }));
  const quota = await collectClaude(cfg, null, []);
  assert.equal(quota.weekly_pct, null);
  assert.equal(quota.overage, null);
});

test("personal cache deduplicates, retains stale meters during 429 and isolates token replacement", async (t) => {
  saveClaudeAccountToken(1, personalToken);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return calls === 1 ? Response.json(goodBody) : new Response(null, { status: 429 });
  });
  const first = await Promise.all([collectUserClaudeQuota(1), collectUserClaudeQuota(1)]);
  assert.equal(calls, 1);
  assert.equal(first[0].weekly_pct, 31);
  assert.equal(JSON.stringify(first[0]).includes("used_usd"), false);
  now += 61000;
  const stale = await collectUserClaudeQuota(1, { force: true });
  assert.equal(calls, 2);
  assert.equal(stale.weekly_pct, 31);
  assert.equal(stale.stale, true);
  assert.equal(stale.error, null);
  now += 360000;
  await collectUserClaudeQuota(1, { force: true });
  assert.equal(calls, 2);
  saveClaudeAccountToken(1, otherToken);
  const replaced = await collectUserClaudeQuota(1);
  assert.equal(calls, 3);
  assert.equal(replaced.weekly_pct, null);
  assert.equal(replaced.overage, null);
  const overlay = await getUsageSnapshot({ config: cfg, userId: 1, force: true });
  assert.equal(overlay.subs.claude.weekly_pct, null);
});

test("full invalidation resets token cooldowns and ignores completion of detached in-flight work", async () => {
  let resolve!: (body: Record<string, unknown>) => void;
  const pending = collectClaude(cfg, null, [], null, async () => await new Promise((done) => { resolve = done; }));
  // Wait until the credential read and disk read have reached the deferred request.
  while (!resolve) await new Promise((done) => setTimeout(done, 1));
  invalidateUsageCache();
  resolve(goodBody);
  await pending;
  const fresh = await collectClaude(cfg, null, [], null, async () => { throw new Error("HTTP 429"); });
  assert.equal(fresh.weekly_pct, null);
  invalidateUsageCache();
  const recovered = await collectClaude(cfg, null, [], null, async () => goodBody);
  assert.equal(recovered.weekly_pct, 31);
});

for (const status of [401, 403]) {
  test(`personal HTTP ${status} removes previously cached meters and offers reconnect`, async (t) => {
    saveClaudeAccountToken(1, personalToken);
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => ++calls === 1 ? Response.json(goodBody) : new Response(null, { status }));
    assert.equal((await collectUserClaudeQuota(1)).weekly_pct, 31);
    now += 61000;
    const failed = await collectUserClaudeQuota(1, { force: true });
    assert.equal(failed.weekly_pct, null);
    assert.equal(failed.five_hour_pct, null);
    assert.equal(failed.overage, null);
    assert.match(failed.error!, /Reconnect/);
    now += 300001;
    t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
    const stillDisconnected = await collectUserClaudeQuota(1, { force: true });
    assert.equal(stillDisconnected.weekly_pct, null);
    assert.match(stillDisconnected.error!, /Reconnect/);
  });
}

test("cached admin overlays are invalidated by connected-token replacement", async (t) => {
  saveClaudeAccountToken(1, personalToken);
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const token = new Headers(init.headers).get("Authorization");
    return Response.json(token === `Bearer ${otherToken}` ? { seven_day: { utilization: 66 } } : goodBody);
  });
  const first = await getUsageSnapshot({ config: cfg, force: true, userId: 1 });
  assert.equal(first.subs.claude.weekly_pct, 31);
  saveClaudeAccountToken(1, otherToken);
  const second = await getUsageSnapshot({ config: cfg, userId: 1 });
  assert.equal(second.subs.claude.weekly_pct, 66);
  disconnectClaudeAccount(1);
  const third = await getUsageSnapshot({ config: cfg, userId: 1 });
  assert.equal(third.subs.claude.weekly_pct, 31);
});

test("module instances share quota in-flight work, cooldowns and recovery", async (t) => {
  const duplicate = await import(new URL("../lib/admin-usage.ts?instance=quota", import.meta.url).href) as typeof import("../lib/admin-usage.ts");
  saveClaudeAccountToken(1, personalToken);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 10));
    return calls === 1 ? new Response(null, { status: 429 }) : Response.json(goodBody);
  });
  const [first, second] = await Promise.all([collectUserClaudeQuota(1), duplicate.collectUserClaudeQuota(1)]);
  assert.equal(calls, 1);
  assert.match(first.error!, /Rate limited/);
  assert.deepEqual(first, second);
  now += 360000;
  await duplicate.collectUserClaudeQuota(1, { force: true });
  assert.equal(calls, 1);
  now += 240001;
  assert.equal((await duplicate.collectUserClaudeQuota(1, { force: true })).weekly_pct, 31);
  assert.equal((await collectUserClaudeQuota(1)).weekly_pct, 31);
  assert.equal(calls, 2);
});

test("module instances share snapshot in-flight work and memory cache", async (t) => {
  const duplicate = await import(new URL("../lib/admin-usage.ts?instance=snapshot", import.meta.url).href) as typeof import("../lib/admin-usage.ts");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  t.after(release);
  let started!: () => void;
  const requestStarted = new Promise<void>((resolve) => { started = resolve; });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    started();
    await gate;
    return Response.json(goodBody);
  });
  const pending = getUsageSnapshot({ config: cfg, force: true });
  await requestStarted;
  const concurrent = duplicate.getUsageSnapshot({ config: cfg });
  // Allow the second instance's credential read to reach the shared in-flight registry.
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  const [first, second] = await Promise.all([pending, concurrent]);
  assert.equal(first, second);
  assert.equal(calls, 1);
  rmSync(cacheFile);
  const cached = await duplicate.getUsageSnapshot({ config: cfg });
  assert.equal(cached.cached, true);
  assert.equal(cached.subs.claude, first.subs.claude);
});

test("invalidating another module instance blocks stale snapshot writes and clears quota state", async (t) => {
  const duplicate = await import(new URL("../lib/admin-usage.ts?instance=invalidation", import.meta.url).href) as typeof import("../lib/admin-usage.ts");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  t.after(release);
  let started!: () => void;
  const requestStarted = new Promise<void>((resolve) => { started = resolve; });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    started();
    await gate;
    return calls === 1 ? Response.json(goodBody) : new Response(null, { status: 429 });
  });
  const pending = getUsageSnapshot({ config: cfg, force: true });
  await requestStarted;
  duplicate.invalidateUsageCache();
  release();
  await pending;
  assert.equal(existsSync(cacheFile), false);
  const fresh = await duplicate.getUsageSnapshot({ config: cfg });
  assert.equal(calls, 2);
  assert.equal(fresh.subs.claude.weekly_pct, null);
});

for (const method of ["GET", "POST", "PUT"] as const) {
  test(`admin usage ${method} HTTP response strips token fingerprints without mutating server snapshots`, async (t) => {
    const { writeUsageConfig } = await import("../lib/admin-usage" + ".ts");
    const { generateApiKey } = await import("../lib/api-auth" + ".ts");
    const usageRoute = await import("../app/api/admin/usage/route" + ".ts");
    const configRoute = await import("../app/api/admin/usage/config/route" + ".ts");
    await writeUsageConfig(cfg);
    t.mock.method(globalThis, "fetch", async () => Response.json(goodBody));
    const token = generateApiKey(1, "synthetic-usage-test").rawKey;
    const request = new Request(`http://example.com/api/admin/usage${method === "PUT" ? "/config" : ""}`, {
      method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(method === "GET" ? {} : { body: JSON.stringify(method === "PUT" ? { config: cfg } : { days: 7 }) }),
    });
    const response = method === "GET" ? await usageRoute.GET(request) :
      method === "POST" ? await usageRoute.POST(request) : await configRoute.PUT(request);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(Object.hasOwn(body.snapshot, "claude_token_fingerprint"), false);
    assert.equal(JSON.stringify(body).includes(fingerprint(localToken)), false);
    assert.equal(body.snapshot.subs.claude.weekly_pct, 31);
    assert.equal((await getUsageSnapshot({ config: cfg })).claude_token_fingerprint, fingerprint(localToken));
    assert.equal(JSON.parse(readFileSync(cacheFile, "utf8")).claude_token_fingerprint, fingerprint(localToken));
  });
}

test("the same token's auth failure gives server and personal callers accurate instructions", async (t) => {
  saveClaudeAccountToken(1, localToken);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return new Response(null, { status: 403 }); });
  const errors: string[] = [];
  const local = await collectClaude(cfg, null, errors);
  const member = await collectUserClaudeQuota(1);
  assert.equal(calls, 1);
  assert.equal(local.error, "Server Claude credentials expired (run claude auth login)");
  assert.deepEqual(errors, [`claude: ${local.error}`]);
  assert.equal(member.error, "Reconnect your Claude account in Settings");
  assert.equal(local.weekly_pct, null);
  assert.equal(member.weekly_pct, null);
});

test("member quota cards offer Settings for reconnect errors and omit it for rate limits", async () => {
  const ts = await import("typescript");
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { pathToFileURL } = await import("node:url");
  const source = readFileSync(new URL("../components/member-usage-view.tsx", import.meta.url), "utf8") + "\nexport { PersonalClaudeCard };\n";
  const compiled = ts.transpileModule(source, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText.replace(/from "(react(?:\/jsx-runtime)?)"/g, (_match: string, spec: string) => `from ${JSON.stringify(import.meta.resolve(spec))}`);
  const compiledPath = join(tmp, "member-usage-card.mjs");
  writeFileSync(compiledPath, compiled);
  const { PersonalClaudeCard } = await import(pathToFileURL(compiledPath).href) as {
    PersonalClaudeCard: import("react").ComponentType<{ claude: import("../lib/member-usage.ts").MemberClaudeQuota; onOpenSettings: () => void }>;
  };
  for (const error of ["Rate limited — retrying later", "Reconnect your Claude account in Settings", "Quota temporarily unavailable", CLAUDE_SCOPE_INSUFFICIENT_ERROR]) {
    const html = renderToStaticMarkup(createElement(PersonalClaudeCard, {
      claude: { ...good, featureEnabled: true, connected: true, stale: true, overage: null, error },
      onOpenSettings: () => {},
    }));
    assert.ok(html.includes(error));
    assert.equal(html.includes("Open Settings"), error.startsWith("Reconnect"));
  }
});

const scopeInsufficientResponse = () =>
  Response.json(
    {
      error: {
        type: "permission_error",
        details: { error_code: "oauth_scope_insufficient" },
        message: "OAuth token does not meet scope requirement user:profile",
      },
    },
    { status: 403 },
  );

test("admin overlay falls back to shared server Claude quota & overage on setup-token oauth_scope_insufficient", async (t) => {
  saveClaudeAccountToken(1, personalToken);
  const cfgWithSub = normalizeUsageConfig({
    providers: {
      ...Object.fromEntries(["codex", "google", "grok", "kimi", "openrouter", "anthropic_api", "openai_api"].map((id) => [id, { enabled: false }])),
      claude: { enabled: true, monthlySubUsd: 200 },
    },
    paths: { claudeCredentials: credentials, aiSpendJson: join(tmp, "missing-spend.json"), envFile: join(tmp, "missing.env") },
  });

  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const auth = new Headers(init.headers).get("Authorization")!;
    seen.push(auth);
    if (auth === `Bearer ${personalToken}`) return scopeInsufficientResponse();
    if (auth === `Bearer ${localToken}`) return Response.json(goodBody);
    return new Response(null, { status: 404 });
  });

  const snap = await getUsageSnapshot({ config: cfgWithSub, userId: 1, force: true });
  assert.equal(snap.subs.claude.weekly_pct, 31);
  assert.equal(snap.subs.claude.five_hour_pct, 9);
  assert.equal(snap.subs.claude.error, null);
  assert.equal(snap.subs.claude.stale, false);
  assert.deepEqual(snap.subs.claude.overage, good.overage);
  assert.equal(snap.daily.series.claude_overage.mtd_usd, 42);
  assert.equal(snap.totals.mtd_usd, 42);
  assert.equal(snap.totals.all_in_mtd_usd, 242);
  assert.ok(snap.totals.projected_month_usd !== null && snap.totals.projected_month_usd >= 42);
  assert.equal(snap.errors.some((e: string) => e.startsWith("claude:")), false);
  assert.deepEqual(seen, [`Bearer ${localToken}`, `Bearer ${personalToken}`]);
});

test("collectClaude falls back to server creds on oauth_scope_insufficient and shows scope error when no server creds exist", async (t) => {
  saveClaudeAccountToken(1, personalToken);
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const auth = new Headers(init.headers).get("Authorization")!;
    if (auth === `Bearer ${personalToken}`) {
      return Response.json(
        { error: { type: "permission_error", message: "OAuth token does not meet scope requirement user:profile" } },
        { status: 403 },
      );
    }
    return Response.json(goodBody);
  });

  const errors: string[] = [];
  const withServer = await collectClaude(cfg, null, errors, 1);
  assert.equal(withServer.weekly_pct, 31);
  assert.equal(withServer.overage?.used_usd, 42);
  assert.equal(withServer.error, null);
  assert.deepEqual(errors, []);

  // Without server credentials, admin gets the clear scope error rather than "no local credentials" or "Reconnect".
  invalidateUsageCache();
  const cfgNoServer = normalizeUsageConfig({
    ...cfg,
    paths: { ...cfg.paths, claudeCredentials: join(tmp, "missing-creds.json") },
  });
  const noServerErrors: string[] = [];
  const withoutServer = await collectClaude(cfgNoServer, null, noServerErrors, 1);
  assert.equal(withoutServer.weekly_pct, null);
  assert.equal(withoutServer.error, CLAUDE_SCOPE_INSUFFICIENT_ERROR);
  assert.match(withoutServer.error!, /setup-token/i);
  assert.match(withoutServer.error!, /user:profile/);
  assert.deepEqual(noServerErrors, [`claude: ${CLAUDE_SCOPE_INSUFFICIENT_ERROR}`]);
});

test("collectUserClaudeQuota returns setup-token scope error without ever falling back to server credentials", async (t) => {
  saveClaudeAccountToken(1, personalToken);
  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const auth = new Headers(init.headers).get("Authorization")!;
    seen.push(auth);
    if (auth === `Bearer ${personalToken}`) return scopeInsufficientResponse();
    return Response.json(goodBody);
  });

  const member = await collectUserClaudeQuota(1);
  assert.deepEqual(seen, [`Bearer ${personalToken}`]);
  assert.equal(member.connected, true);
  assert.equal(member.weekly_pct, null);
  assert.equal(member.five_hour_pct, null);
  assert.equal(member.overage, null);
  assert.equal(member.stale, true);
  assert.equal(member.error, CLAUDE_SCOPE_INSUFFICIENT_ERROR);
  assert.equal(member.error!.startsWith("Reconnect"), false);
});
