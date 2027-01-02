import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { buildAuthHeader, buildOAuth1Header, percentEncode } from "../src/platforms/x/oauth.js";
import {
  DEFAULT_OAUTH2_SCOPES,
  XOAuth2TokenManager,
  buildAuthorizeUrl,
  exchangeCodeForTokens,
  generatePkcePair,
  readTokenFile,
  writeTokenFile,
} from "../src/platforms/x/oauth2.js";
import { buildTools } from "../src/runtime/tools.js";
import { normalizeApiBase, normalizeXConfig } from "../src/platforms/x/config.js";
import {
  defangUrls,
  markdownToXText,
  splitForX,
  stripLeadingAuthorMention,
  stripLeadingMentions,
  xWeightedLength,
} from "../src/platforms/x/format.js";
import { XApiClient, XApiError, X_IMAGE_MIME_BY_EXT, X_MEDIA_MIME_BY_EXT, extractTweetText, resolveXMediaInfo } from "../src/platforms/x/api.js";
import { XClient, hasExplicitBotMentionInReply, isXStopCommand } from "../src/platforms/x/client.js";
import { ActivityRelay } from "../src/platforms/relay.js";
import { resolveXUserProfile } from "../src/config/resolve-profile.js";
import { buildSystemPromptParts } from "../src/runtime/prompt-builder.js";
import { getPlatformState, hasPlatformMessage, setPlatformState } from "../src/history/store.js";

// One DB per test file: the history reader caches its connection per process.
const DIR = mkdtempSync(join(tmpdir(), "x-platform-"));
const DB_PATH = join(DIR, "messages.db");
test.after(() => rmSync(DIR, { recursive: true, force: true }));

function makeSettings(overrides = {}, env = {}) {
  return normalizeXConfig(
    {
      enabled: true,
      api_key: "ck",
      api_secret: "cs",
      access_token: "at",
      access_token_secret: "ats",
      workspace: "x-test",
      poll_interval_seconds: 60,
      ...overrides,
    },
    { env, logger: { warn: () => {}, log: () => {} } },
  );
}

function makeDeployment(extra = {}) {
  return {
    identity: { assistant_name: "Botley" },
    history: { enabled: true, db_path: DB_PATH },
    people: {
      alice: { x_ids: { global: "1001" }, admin: true },
      bob: { x_ids: { "x-test": "1002" }, admin: false },
    },
    profiles: {
      defaults: { admin: { label: "admin" }, chat: { label: "chat" } },
      named: { reviewer: { label: "reviewer" } },
    },
    acl: {
      workspaces: {
        "x-test": {
          default_group: "chat",
          members: { bob: "reviewer" },
        },
      },
    },
    ...extra,
  };
}

function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

test("oauth: percentEncode and RFC 5849 OAuth 1.0a signature include query params and exclude JSON body", () => {
  assert.equal(percentEncode("a!b*'() "), "a%21b%2A%27%28%29%20");

  const header1 = buildOAuth1Header({
    method: "GET",
    url: "https://api.x.com/2/users/42/mentions?max_results=10&since_id=99",
    apiKey: "ck",
    apiSecret: "cs",
    accessToken: "at",
    accessTokenSecret: "ats",
    nonce: "nonce123",
    timestamp: "1700000000",
  });
  assert.match(header1, /^OAuth /);
  assert.match(header1, /oauth_consumer_key="ck"/);
  assert.match(header1, /oauth_signature_method="HMAC-SHA1"/);
  assert.match(header1, /oauth_signature="[^"]+"/);

  const header1Same = buildOAuth1Header({
    method: "GET",
    url: "https://api.x.com/2/users/42/mentions?since_id=99&max_results=10",
    apiKey: "ck",
    apiSecret: "cs",
    accessToken: "at",
    accessTokenSecret: "ats",
    nonce: "nonce123",
    timestamp: "1700000000",
  });
  assert.equal(header1, header1Same);

  const headerDiffQuery = buildOAuth1Header({
    method: "GET",
    url: "https://api.x.com/2/users/42/mentions?max_results=20&since_id=99",
    apiKey: "ck",
    apiSecret: "cs",
    accessToken: "at",
    accessTokenSecret: "ats",
    nonce: "nonce123",
    timestamp: "1700000000",
  });
  assert.notEqual(header1, headerDiffQuery);

  assert.equal(
    buildAuthHeader({ mode: "oauth2", bearerToken: "tok_abc" }, { method: "GET", url: "https://api.x.com/2/users/me" }),
    "Bearer tok_abc",
  );
});

test("config: normalizeXConfig validates creds, api_base, clamps, and fail-closed defaults", () => {
  assert.equal(normalizeXConfig(null), null);
  assert.equal(normalizeXConfig({ enabled: false }), null);
  assert.equal(normalizeXConfig({ enabled: true }, { env: {}, logger: { warn: () => {} } }), null);
  assert.equal(
    normalizeXConfig({ enabled: true, bearer_token: "b", api_base: "http://example.com" }, { env: {}, logger: { warn: () => {} } }),
    null,
  );
  assert.equal(normalizeApiBase("http://127.0.0.1:4010/"), "http://127.0.0.1:4010");

  const oauth2 = normalizeXConfig(
    { enabled: true, bearer_token: "b-tok", allowed_user_ids: ["11", 22] },
    { env: { X_ALLOWED_USER_IDS: "33, 44" }, logger: { warn: () => {} } },
  );
  assert.equal(oauth2.auth.mode, "oauth2");
  assert.equal(oauth2.accessMode, "allowlist");
  assert.equal(oauth2.allowUrlsInReplies, false);
  assert.deepEqual([...oauth2.allowedUserIds].sort(), ["11", "22", "33", "44"]);

  const clamped = normalizeXConfig(
    {
      enabled: true,
      bearer_token: "b-tok",
      poll_interval_seconds: 1,
      max_results_per_poll: 2,
      max_thread_posts: 99,
      max_post_chars: 20,
      access_mode: "public",
      allow_urls_in_replies: true,
    },
    { env: {}, logger: { warn: () => {} } },
  );
  assert.equal(clamped.pollIntervalMs, 10_000);
  assert.equal(clamped.maxResultsPerPoll, 5);
  assert.equal(clamped.maxThreadPosts, 10);
  assert.equal(clamped.maxPostChars, 100);
  assert.equal(clamped.accessMode, "public");
  assert.equal(clamped.allowUrlsInReplies, true);
});

test("format: stripLeadingMentions, defangUrls, markdownToXText, and splitForX", () => {
  assert.equal(stripLeadingMentions("@botley @alice how does this work?", "botley"), "how does this work?");
  assert.equal(stripLeadingMentions("@alice hey @botley", "botley"), "@alice hey @botley");
  assert.equal(stripLeadingMentions("@botley", "botley"), "@botley");

  assert.equal(
    defangUrls("Check https://example.com/docs?a=1 and docs.example.org — keep v2.0, Node 22.4, index.js intact."),
    "Check example[.]com/docs?a=1 and docs[.]example[.]org — keep v2.0, Node 22.4, index.js intact.",
  );

  const md = [
    "# Heading",
    "Read the **[guide](https://example.com/guide)** and visit https://other.io/path.",
    "",
    "```js",
    "const x = 1;",
    "```",
  ].join("\n");
  assert.equal(
    markdownToXText(md, { allowUrls: false }),
    "Heading\nRead the guide and visit other[.]io/path.\n\nconst x = 1;",
  );
  assert.equal(
    markdownToXText("See [guide](https://example.com/guide)", { allowUrls: true }),
    "See guide (https://example.com/guide)",
  );

  assert.equal(xWeightedLength("hello"), 5);
  assert.equal(xWeightedLength("hello 🚀"), 8);
  assert.equal(xWeightedLength("see https://example.com/very/long/path/here"), 4 + 23);

  const short = splitForX("One quick answer.", { maxChars: 280, maxPosts: 3 });
  assert.deepEqual(short, ["One quick answer."]);

  const longParagraphs = [
    "First paragraph has plenty of detail about the gateway polling loop and why cursor persistence matters across restarts in production deployments.",
    "Second paragraph explains the allowlist safety defaults and why URL defanging keeps casual replies on the lower summoned reply tier instead of the link rate.",
    "Third paragraph wraps up with parent context hydration so replies carry thread awareness without redundant API calls.",
  ].join("\n\n");
  const multi = splitForX(longParagraphs, { maxChars: 280, maxPosts: 3 });
  assert.ok(multi.length >= 2 && multi.length <= 3);
  multi.forEach((post, i) => {
    assert.ok(xWeightedLength(post) <= 280, `post ${i + 1} exceeded 280 chars: ${post.length}`);
    assert.match(post, new RegExp(` ${i + 1}/${multi.length}$`));
  });

  const capped = splitForX("word ".repeat(300), { maxChars: 140, maxPosts: 2 });
  assert.equal(capped.length, 2);
  assert.ok(capped[1].includes("… 2/2"));
  assert.ok(xWeightedLength(capped[0]) <= 140);
  assert.ok(xWeightedLength(capped[1]) <= 140);
});

test("resolveXUserProfile: resolves immutable x_ids only, never mutable handles", () => {
  const deployment = makeDeployment({
    people: {
      alice: { x_ids: { global: "1001" }, admin: true },
      bob: { x_ids: { "x-test": "1002" }, admin: false },
      x_users: { by_id: { "1003": "reviewer" } },
    },
  });

  assert.deepEqual(
    resolveXUserProfile(deployment, { id: "1001", username: "spoofed" }, { workspace: "x-test" }),
    { permissionLevel: "admin", profileName: "admin", reason: "id_match", personId: "alice" },
  );
  assert.deepEqual(
    resolveXUserProfile(deployment, { id: "1002", username: "alice" }, { workspace: "x-test" }),
    { permissionLevel: "reviewer", profileName: "reviewer", reason: "id_match+ws_group", personId: "bob" },
  );
  assert.deepEqual(
    resolveXUserProfile(deployment, { id: "1003" }, { workspace: "x-test" }),
    { permissionLevel: "chat", profileName: "reviewer", reason: "id_match", personId: null },
  );
  assert.deepEqual(
    resolveXUserProfile(deployment, { id: "9999", username: "alice" }, { workspace: "x-test" }),
    { permissionLevel: "chat", profileName: "chat", reason: "default", personId: null },
  );
});

test("prompt-builder: buildSystemPromptParts includes X platform rules with and without URLs", () => {
  const config = { identity: { assistant_name: "Botley" }, history: { enabled: false } };
  const acl = { tools: { enabled: false, allow: [], deny: [] } };
  const noUrls = buildSystemPromptParts({
    config,
    acl,
    profile: { label: "chat" },
    context: { platform: "x", workspace: "x-test", userName: "@alice", permissionLevel: "chat", xMaxPostChars: 280, xMaxThreadPosts: 3, xAllowUrls: false },
  }).dynamic;
  assert.match(noUrls, /Platform: X \(Twitter\)/);
  assert.match(noUrls, /Do NOT include URLs/);
  assert.match(noUrls, /under 280 characters/);
  assert.match(noUrls, /tag their @handle instead of writing only their name/);

  const withUrls = buildSystemPromptParts({
    config,
    acl,
    profile: { label: "chat" },
    context: { platform: "x", workspace: "x-test", userName: "@alice", permissionLevel: "chat", xAllowUrls: true },
  }).dynamic;
  assert.match(withUrls, /Links are allowed when genuinely needed/);
});

test("XClient: seeds first-run cursor, handles empty-start account, replies chronologically, persists DB & deduplicates", async () => {
  const deployment = makeDeployment({
    people: {
      alice: { x_ids: { global: "1001" }, admin: true },
      bob: { x_ids: { "x-seed": "1002" }, admin: false },
    },
    acl: {
      workspaces: {
        "x-seed": { default_group: "chat", members: { bob: "reviewer" } },
      },
    },
  });
  const requests = [];
  const posted = [];
  let pollPhase = 1;
  let nextPostId = 9000;

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    requests.push({ method: init.method, path: u.pathname, query: Object.fromEntries(u.searchParams.entries()), body: init.body });

    if (u.pathname === "/2/users/me") {
      return jsonResponse({ data: { id: "500", name: "Botley", username: "botley" } });
    }
    if (u.pathname === "/2/users/500/mentions") {
      if (pollPhase === 1) {
        return jsonResponse({
          data: [{ id: "100", text: "@botley old backlog", author_id: "1001", conversation_id: "100" }],
          includes: { users: [{ id: "1001", name: "Alice", username: "alice" }] },
          meta: { newest_id: "100" },
        });
      }
      if (pollPhase === 2) {
        // Out of order on purpose; client must process 201 before 202.
        return jsonResponse({
          data: [
            { id: "202", text: "@botley second question", author_id: "1002", conversation_id: "202" },
            { id: "201", text: "@botley first question", author_id: "1001", conversation_id: "201" },
          ],
          includes: {
            users: [
              { id: "1001", name: "Alice", username: "alice" },
              { id: "1002", name: "Bob", username: "bob" },
            ],
          },
          meta: { newest_id: "202" },
        });
      }
      // Poll phase 3: replays 201/202 — must be deduped even across restart.
      return jsonResponse({
        data: [{ id: "201", text: "@botley first question", author_id: "1001", conversation_id: "201" }],
        includes: { users: [{ id: "1001", name: "Alice", username: "alice" }] },
        meta: { newest_id: "202" },
      });
    }
    if (u.pathname === "/2/tweets" && init.method === "POST") {
      const payload = JSON.parse(init.body);
      const id = String(nextPostId++);
      posted.push({ id, ...payload });
      return jsonResponse({ data: { id, text: payload.text } }, 201);
    }
    return jsonResponse({}, 404);
  };

  const turns = [];
  const client = new XClient({
    deployment,
    settings: makeSettings({ workspace: "x-seed" }),
    fetchImpl,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    turnHandler: async ({ context, text }) => {
      turns.push({ userId: context.userId, permissionLevel: context.permissionLevel, text });
      if (context.userId === "1001") {
        // Long reply to verify multi-tweet thread chaining + URL defanging.
        return { text: `Check https://example.com/a — ${"word ".repeat(70)}`, model: "test-model" };
      }
      return { text: "Short answer for Bob.", model: "test-model" };
    },
  });

  await client.start();
  await client.whenIdle();
  assert.equal(turns.length, 0);
  assert.equal(posted.length, 0);
  assert.equal(getPlatformState({ dbPath: DB_PATH, key: "x:x-seed:since_id" }), "100");
  await client.stop();

  // Second poll processes 201 then 202.
  pollPhase = 2;
  const client2 = new XClient({
    deployment,
    settings: makeSettings({ workspace: "x-seed" }),
    fetchImpl,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    turnHandler: async ({ context, text }) => {
      turns.push({ userId: context.userId, permissionLevel: context.permissionLevel, text });
      if (context.userId === "1001") {
        return { text: `Check https://example.com/a — ${"word ".repeat(70)}`, model: "test-model" };
      }
      return { text: "Short answer for Bob.", model: "test-model" };
    },
  });
  await client2.start();
  await client2.whenIdle();
  await client2.stop();

  assert.deepEqual(
    turns.map((t) => [t.userId, t.permissionLevel, t.text]),
    [
      ["1001", "admin", "first question"],
      ["1002", "reviewer", "second question"],
    ],
  );
  assert.equal(getPlatformState({ dbPath: DB_PATH, key: "x:x-seed:since_id" }), "202");

  // 201 produced a 2-post chained thread; 202 produced 1 post.
  const alicePosts = posted.filter((p) => !p.text.includes("Bob"));
  assert.equal(alicePosts.length, 2);
  assert.equal(alicePosts[0].reply.in_reply_to_tweet_id, "201");
  assert.equal(alicePosts[1].reply.in_reply_to_tweet_id, alicePosts[0].id);
  assert.ok(alicePosts[0].text.includes("example[.]com/a"));

  const bobPosts = posted.filter((p) => p.text.includes("Bob"));
  assert.equal(bobPosts.length, 1);
  assert.equal(bobPosts[0].reply.in_reply_to_tweet_id, "202");

  // DB persisted inbound & outbound messages.
  assert.equal(hasPlatformMessage({ dbPath: DB_PATH, platform: "x", platformMessageId: "201" }), true);
  assert.equal(hasPlatformMessage({ dbPath: DB_PATH, platform: "x", platformMessageId: alicePosts[0].id }), true);

  // Restart and replay 201 — DB duplicate check suppresses it.
  pollPhase = 3;
  const beforeTurns = turns.length;
  const client3 = new XClient({
    deployment,
    settings: makeSettings({ workspace: "x-seed" }),
    fetchImpl,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    turnHandler: async () => {
      turns.push({ unexpected: true });
      return { text: "nope" };
    },
  });
  await client3.start();
  await client3.whenIdle();
  await client3.stop();
  assert.equal(turns.length, beforeTurns);
});

test("XClient: empty initial account marks seeded sentinel so first real mention IS answered", async () => {
  let phase = 1;
  const posted = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === "/2/users/500/mentions") {
      if (phase === 1) return jsonResponse({ meta: { result_count: 0 } });
      return jsonResponse({
        data: [{ id: "301", text: "@botley first ever ping", author_id: "1001", conversation_id: "301" }],
        includes: { users: [{ id: "1001", name: "Alice", username: "alice" }] },
        meta: { newest_id: "301" },
      });
    }
    if (u.pathname === "/2/tweets" && init.method === "POST") {
      const payload = JSON.parse(init.body);
      posted.push(payload);
      return jsonResponse({ data: { id: "9100", text: payload.text } }, 201);
    }
    return jsonResponse({}, 404);
  };

  const client = new XClient({
    deployment: makeDeployment(),
    settings: makeSettings({ workspace: "x-empty-start", user_id: "500", username: "botley" }),
    fetchImpl,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    turnHandler: async ({ text }) => ({ text: `Echo: ${text}` }),
  });

  await client.start();
  assert.equal(getPlatformState({ dbPath: DB_PATH, key: "x:x-empty-start:seeded" }), "1");
  assert.equal(posted.length, 0);

  phase = 2;
  await client.pollOnce();
  await client.whenIdle();
  await client.stop();

  assert.equal(posted.length, 1);
  assert.equal(posted[0].text, "Echo: first ever ping");
});

test("XClient: filters allowlist/blocked/self/retweet, hydrates parent context, enforces caps, and backs off on 429", async () => {
  const deployment = makeDeployment({
    people: {
      alice: { x_ids: { global: "1001" }, admin: true },
      bob: { x_ids: { "x-guards": "1002" }, admin: false },
    },
    acl: {
      workspaces: {
        "x-guards": { default_group: "chat", members: { bob: "reviewer" } },
      },
    },
  });

  const fetchedParents = [];
  const posted = [];
  let fakeNow = 1_000_000;
  let rateLimitOnce = false;

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === "/2/users/500/mentions") {
      if (rateLimitOnce) {
        rateLimitOnce = false;
        return jsonResponse({ detail: "Too Many Requests" }, 429, { "retry-after": "30" });
      }
      return jsonResponse({ meta: { result_count: 0 } });
    }
    if (u.pathname === "/2/tweets/400") {
      fetchedParents.push("400");
      return jsonResponse({
        data: { id: "400", text: "Root question about webhooks", author_id: "1002", conversation_id: "400" },
        includes: { users: [{ id: "1002", name: "Bob", username: "bob" }] },
      });
    }
    if (u.pathname === "/2/tweets" && init.method === "POST") {
      const payload = JSON.parse(init.body);
      const id = String(9500 + posted.length);
      posted.push({ id, ...payload });
      return jsonResponse({ data: { id, text: payload.text } }, 201);
    }
    return jsonResponse({}, 404);
  };

  const histories = [];
  const client = new XClient({
    deployment,
    settings: makeSettings({
      workspace: "x-guards",
      user_id: "500",
      username: "botley",
      access_mode: "allowlist",
      blocked_user_ids: ["1009"],
      max_replies_per_user_per_hour: 1,
      max_replies_per_hour: 3,
      max_thread_depth: 2,
      parent_context_limit: 3,
    }),
    fetchImpl,
    now: () => fakeNow,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    turnHandler: async ({ history, text }) => {
      histories.push({ text, history });
      if (text.includes("be silent")) return { silent: true, text: "" };
      return { text: `Reply to: ${text}` };
    },
  });
  setPlatformState({ dbPath: DB_PATH, key: "x:x-guards:since_id", value: "399" });
  await client.start();

  const usersById = new Map([
    ["500", { id: "500", username: "botley" }],
    ["1001", { id: "1001", name: "Alice", username: "alice" }],
    ["1002", { id: "1002", name: "Bob", username: "bob" }],
    ["1009", { id: "1009", name: "Spammer", username: "spam" }],
    ["2000", { id: "2000", name: "Stranger", username: "stranger" }],
  ]);
  const tweetsById = new Map([
    ["401", { id: "401", text: "Follow-up context", author_id: "500", conversation_id: "400", referenced_tweets: [{ type: "replied_to", id: "400" }] }],
  ]);

  // Self, retweet, blocked, unknown allowlist -> all skipped.
  assert.equal(await client.acceptMention({ id: "410", text: "@botley self", author_id: "500" }, { usersById, tweetsById }), false);
  assert.equal(
    await client.acceptMention({ id: "411", text: "RT @bob: @botley hi", author_id: "1002", referenced_tweets: [{ type: "retweeted", id: "400" }] }, { usersById, tweetsById }),
    false,
  );
  assert.equal(await client.acceptMention({ id: "412", text: "@botley spam", author_id: "1009" }, { usersById, tweetsById }), false);
  assert.equal(await client.acceptMention({ id: "413", text: "@botley stranger", author_id: "2000" }, { usersById, tweetsById }), false);

  // Bob's reply chains 402 -> 401 (from includes.tweets) -> 400 (fetched via GET /2/tweets/400).
  assert.equal(
    await client.acceptMention(
      { id: "402", text: "@botley thoughts?", author_id: "1002", conversation_id: "400", referenced_tweets: [{ type: "replied_to", id: "401" }] },
      { usersById, tweetsById },
    ),
    true,
  );
  await client.whenIdle();
  assert.deepEqual(fetchedParents, ["400"]);
  assert.equal(posted.length, 1);
  assert.deepEqual(
    histories[0].history.map((h) => [h.role, h.content]),
    [
      ["user", "Root question about webhooks"],
      ["assistant", "Follow-up context"],
    ],
  );

  // Bob's 2nd reply within 1 hour hits max_replies_per_user_per_hour = 1.
  assert.equal(
    await client.acceptMention({ id: "403", text: "@botley another", author_id: "1002", conversation_id: "400" }, { usersById, tweetsById }),
    true,
  );
  await client.whenIdle();
  assert.equal(posted.length, 1);

  // Alice (admin) is exempt from per-user cap; 1st reply succeeds, 2nd silent turn does not post, 3rd hits thread_depth=2.
  assert.equal(
    await client.acceptMention({ id: "404", text: "@botley admin 1", author_id: "1001", conversation_id: "400" }, { usersById, tweetsById }),
    true,
  );
  await client.whenIdle();
  assert.equal(posted.length, 2);

  assert.equal(
    await client.acceptMention({ id: "405", text: "@botley be silent", author_id: "1001", conversation_id: "400" }, { usersById, tweetsById }),
    true,
  );
  await client.whenIdle();
  assert.equal(posted.length, 2);

  // Thread 400 now has 2 posted replies (402 + 404); 406 is blocked by max_thread_depth=2.
  assert.equal(
    await client.acceptMention({ id: "406", text: "@botley depth 3", author_id: "1001", conversation_id: "400" }, { usersById, tweetsById }),
    true,
  );
  await client.whenIdle();
  assert.equal(posted.length, 2);

  // Global hourly cap = 3: Alice can reply in a new thread (conv 450 -> 3 total), then 451 is capped.
  assert.equal(
    await client.acceptMention({ id: "450", text: "@botley fresh thread", author_id: "1001", conversation_id: "450" }, { usersById, tweetsById }),
    true,
  );
  await client.whenIdle();
  assert.equal(posted.length, 3);

  assert.equal(
    await client.acceptMention({ id: "451", text: "@botley over global cap", author_id: "1001", conversation_id: "451" }, { usersById, tweetsById }),
    true,
  );
  await client.whenIdle();
  assert.equal(posted.length, 3);

  // Verify 429 rate-limit backoff pauses polling until retryAfterMs elapses.
  rateLimitOnce = true;
  await client.pollOnce();
  assert.equal(client.backoffUntilMs, fakeNow + 30_000);
  rateLimitOnce = true; // Would fail if pollOnce didn't skip while backed off
  await client.pollOnce();
  assert.equal(rateLimitOnce, true);

  await client.stop();
});

test("XApiClient: surfaces structured XApiError on non-2xx", async () => {
  const api = new XApiClient({
    apiBase: "https://api.x.com",
    auth: { mode: "oauth2", bearerToken: "b" },
    fetchImpl: async () => jsonResponse({ title: "Forbidden", detail: "Cannot reply to restricted post" }, 403),
  });
  await assert.rejects(
    () => api.createPost({ text: "hi", replyToTweetId: "123" }),
    (err) => err instanceof XApiError && err.status === 403 && /restricted post/.test(err.message),
  );
  assert.equal(extractTweetText({ text: "short", note_tweet: { text: "full long note tweet" } }), "full long note tweet");
});

test("store: platform_state and hasPlatformMessage behave safely", () => {
  const db = new Database(DB_PATH);
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map((r) => r.name);
  assert.ok(tables.includes("platform_state"));
  db.close();

  assert.equal(getPlatformState({ dbPath: DB_PATH, key: "missing" }), null);
  assert.equal(setPlatformState({ dbPath: DB_PATH, key: "k1", value: "v1" }), true);
  assert.equal(getPlatformState({ dbPath: DB_PATH, key: "k1" }), "v1");
  assert.equal(setPlatformState({ dbPath: DB_PATH, key: "k1", value: "v2" }), true);
  assert.equal(getPlatformState({ dbPath: DB_PATH, key: "k1" }), "v2");
  assert.equal(hasPlatformMessage({ dbPath: DB_PATH, platform: "x", platformMessageId: "nope" }), false);
});

test("oauth2: PKCE generation, authorize URL, code exchange, rotation, dedupe, and 401 retry", async () => {
  const pkce = generatePkcePair();
  assert.equal(pkce.method, "S256");
  assert.equal(createHash("sha256").update(pkce.verifier).digest("base64url"), pkce.challenge);

  const authUrl = new URL(
    buildAuthorizeUrl({
      clientId: "cid_123",
      redirectUri: "http://127.0.0.1:8799/callback",
      state: "st_abc",
      codeChallenge: pkce.challenge,
    }),
  );
  assert.equal(authUrl.searchParams.get("client_id"), "cid_123");
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
  assert.match(authUrl.searchParams.get("scope"), /\boffline\.access\b/);

  const pkceCfg = normalizeXConfig(
    { enabled: true, client_id: "cid_123", client_secret: "csec_456", token_file: "/tmp/x-tok.json" },
    { env: {}, logger: { warn: () => {} } },
  );
  assert.equal(pkceCfg.auth.mode, "oauth2_pkce");
  assert.equal(pkceCfg.auth.tokenFile, "/tmp/x-tok.json");

  const tokenPath = join(DIR, "oauth2-tokens.json");
  let fakeNow = 1_000_000;
  let refreshCalls = 0;

  const exchanged = await exchangeCodeForTokens({
    apiBase: "https://api.x.com",
    clientId: "cid_123",
    clientSecret: "csec_456",
    code: "auth_code_1",
    redirectUri: "http://127.0.0.1:8799/callback",
    codeVerifier: pkce.verifier,
    now: () => fakeNow,
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://api.x.com/2/oauth2/token");
      assert.equal(
        init.headers.Authorization,
        `Basic ${Buffer.from("cid_123:csec_456").toString("base64")}`,
      );
      assert.match(init.body, /grant_type=authorization_code/);
      return jsonResponse({
        access_token: "acc_1",
        refresh_token: "ref_1",
        expires_in: 7200,
        scope: "tweet.read tweet.write users.read offline.access",
      });
    },
  });
  writeTokenFile(tokenPath, exchanged);
  assert.equal(statSync(tokenPath).mode & 0o777, 0o600);

  const mgr = new XOAuth2TokenManager({
    apiBase: "https://api.x.com",
    clientId: "cid_123",
    clientSecret: "csec_456",
    tokenFile: tokenPath,
    now: () => fakeNow,
    fetchImpl: async (url, init) => {
      refreshCalls += 1;
      assert.equal(url, "https://api.x.com/2/oauth2/token");
      assert.match(init.body, /refresh_token=ref_1/);
      return jsonResponse({
        access_token: "acc_2",
        refresh_token: "ref_2",
        expires_in: 7200,
      });
    },
  });

  // Still fresh -> no network call.
  assert.equal(await mgr.getAccessToken(), "acc_1");
  assert.equal(refreshCalls, 0);

  // Advance within 5-min refresh buffer -> concurrent calls deduplicate to 1 refresh.
  fakeNow += 7000 * 1000;
  const [t1, t2] = await Promise.all([mgr.getAccessToken(), mgr.getAccessToken()]);
  assert.equal(t1, "acc_2");
  assert.equal(t2, "acc_2");
  assert.equal(refreshCalls, 1);

  // Rotated token was persisted and is loaded by a fresh manager instance.
  assert.equal(readTokenFile(tokenPath).refreshToken, "ref_2");
  const mgr2 = new XOAuth2TokenManager({
    apiBase: "https://api.x.com",
    clientId: "cid_123",
    clientSecret: "csec_456",
    tokenFile: tokenPath,
    now: () => fakeNow,
  });
  assert.equal(await mgr2.getAccessToken(), "acc_2");

  // XApiClient retries once on 401 by forcing a refresh.
  let meAttempts = 0;
  let forceRefreshed = false;
  const api = new XApiClient({
    apiBase: "https://api.x.com",
    auth: { mode: "oauth2_pkce" },
    tokenManager: {
      async getAccessToken({ forceRefresh = false } = {}) {
        if (forceRefresh) {
          forceRefreshed = true;
          return "acc_fresh";
        }
        return forceRefreshed ? "acc_fresh" : "acc_stale";
      },
    },
    fetchImpl: async (url, init) => {
      meAttempts += 1;
      if (meAttempts === 1) {
        assert.equal(init.headers.Authorization, "Bearer acc_stale");
        return jsonResponse({ detail: "Unauthorized" }, 401);
      }
      assert.equal(init.headers.Authorization, "Bearer acc_fresh");
      return jsonResponse({ data: { id: "500", name: "Botley", username: "botley" } });
    },
  });
  const me = await api.getMe();
  assert.equal(me.username, "botley");
  assert.equal(meAttempts, 2);
  assert.equal(forceRefreshed, true);
  assert.ok(DEFAULT_OAUTH2_SCOPES.includes("follows.read"));
  assert.ok(DEFAULT_OAUTH2_SCOPES.includes("follows.write"));
  assert.ok(DEFAULT_OAUTH2_SCOPES.includes("dm.read"));
  assert.ok(DEFAULT_OAUTH2_SCOPES.includes("dm.write"));
});

test("XClient: following access_mode caches following list and x_follow/x_unfollow update it immediately", async () => {
  const deployment = makeDeployment({
    people: {
      alice: { x_ids: { global: "1001" }, admin: true },
    },
    acl: {
      workspaces: {
        "x-follow": { default_group: "chat" },
      },
    },
  });

  let fakeNow = 1_000_000;
  let followingFetches = 0;
  let remoteFollowing = [{ id: "2001", username: "friend", name: "Friend" }];
  const posted = [];

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === "/2/users/500/following" && init.method === "GET") {
      followingFetches += 1;
      return jsonResponse({ data: remoteFollowing, meta: { result_count: remoteFollowing.length } });
    }
    if (u.pathname === "/2/users/by/username/newfriend" && init.method === "GET") {
      return jsonResponse({ data: { id: "2002", name: "New Friend", username: "newfriend" } });
    }
    if (u.pathname === "/2/users/500/following" && init.method === "POST") {
      const body = JSON.parse(init.body);
      assert.equal(body.target_user_id, "2002");
      remoteFollowing = [...remoteFollowing, { id: "2002", username: "newfriend", name: "New Friend" }];
      return jsonResponse({ data: { following: true, pending_follow: false } });
    }
    if (u.pathname === "/2/users/500/following/2001" && init.method === "DELETE") {
      remoteFollowing = remoteFollowing.filter((u2) => u2.id !== "2001");
      return jsonResponse({ data: { following: false } });
    }
    if (u.pathname === "/2/tweets" && init.method === "POST") {
      const payload = JSON.parse(init.body);
      const id = String(9600 + posted.length);
      posted.push({ id, ...payload });
      return jsonResponse({ data: { id, text: payload.text } }, 201);
    }
    return jsonResponse({}, 404);
  };

  const client = new XClient({
    deployment,
    settings: makeSettings({
      workspace: "x-follow",
      user_id: "500",
      username: "botley",
      access_mode: "following",
      following_refresh_seconds: 300,
    }),
    fetchImpl,
    now: () => fakeNow,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    turnHandler: async ({ text }) => ({ text: `Hi: ${text}` }),
  });
  setPlatformState({ dbPath: DB_PATH, key: "x:x-follow:since_id", value: "500" });
  await client.start();

  const usersById = new Map([
    ["2001", { id: "2001", username: "friend", name: "Friend" }],
    ["2002", { id: "2002", username: "newfriend", name: "New Friend" }],
    ["2003", { id: "2003", username: "stranger", name: "Stranger" }],
  ]);

  // Followed user is accepted (triggers 1 fetch); stranger is skipped; second check reuses cache.
  assert.equal(await client.acceptMention({ id: "510", text: "@botley hey", author_id: "2001", conversation_id: "510" }, { usersById }), true);
  assert.equal(await client.acceptMention({ id: "511", text: "@botley stranger", author_id: "2003", conversation_id: "511" }, { usersById }), false);
  assert.equal(followingFetches, 1);

  // New user 2002 is skipped before follow.
  assert.equal(await client.acceptMention({ id: "512", text: "@botley not yet", author_id: "2002", conversation_id: "512" }, { usersById }), false);

  // Build tools without __xClient -> clean error; with __xClient -> follow & unfollow work immediately.
  const inactiveTools = buildTools({
    context: { platform: "slack", workspace: "ws", channelId: "C1", userId: "U1", permissionLevel: "admin" },
    profile: { can_use_tools: true },
    deployment: {},
    acl: { tools: { enabled: true, allow: ["x_follow", "x_unfollow"] } },
  });
  const noClientRes = await inactiveTools.x_follow.execute({ user: "@newfriend" });
  assert.equal(noClientRes.ok, false);

  deployment.__xClient = client;
  const adminTools = buildTools({
    context: { platform: "slack", workspace: "ws", channelId: "C1", userId: "U1", permissionLevel: "admin" },
    profile: { can_use_tools: true },
    deployment,
    acl: { tools: { enabled: true, allow: ["x_follow", "x_unfollow"] } },
  });
  const followRes = await adminTools.x_follow.execute({ user: "@newfriend" });
  assert.equal(followRes.ok, true);
  assert.equal(followRes.following, true);
  assert.equal(followRes.id, "2002");

  // Cache updated immediately without waiting for TTL refresh.
  assert.equal(await client.acceptMention({ id: "513", text: "@botley now followed", author_id: "2002", conversation_id: "513" }, { usersById }), true);
  assert.equal(followingFetches, 1);

  const unfollowRes = await adminTools.x_unfollow.execute({ user: "2001" });
  assert.equal(unfollowRes.ok, true);
  assert.equal(unfollowRes.following, false);
  assert.equal(await client.acceptMention({ id: "514", text: "@botley after unfollow", author_id: "2001", conversation_id: "514" }, { usersById }), false);

  // Advance past TTL -> cache refreshes cleanly.
  fakeNow += 301 * 1000;
  assert.equal(await client.isFollowing("2002"), true);
  assert.equal(followingFetches, 2);

  await client.whenIdle();
  await client.stop();
});

test("XClient: DMs seed cursor, gate on following, preserve URLs, use dm context, and back off on 429", async () => {
  const deployment = makeDeployment({
    people: {
      alice: { x_ids: { global: "1001" }, admin: true },
    },
    acl: {
      workspaces: {
        "x-dms": { default_group: "chat" },
      },
    },
  });

  let dmPhase = 1;
  let fakeNow = 2_000_000;
  const sentDms = [];
  const contexts = [];

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === "/2/users/500/mentions") {
      return jsonResponse({ meta: { result_count: 0 } });
    }
    if (u.pathname === "/2/users/500/following") {
      return jsonResponse({ data: [{ id: "2001", username: "friend", name: "Friend" }] });
    }
    if (u.pathname === "/2/dm_events") {
      assert.equal(u.searchParams.get("since_id"), null);
      if (dmPhase === 1) {
        return jsonResponse({
          data: [{ id: "700", event_type: "MessageCreate", text: "old dm", sender_id: "2001", dm_conversation_id: "500-2001" }],
          includes: { users: [{ id: "2001", username: "friend", name: "Friend" }] },
        });
      }
      if (dmPhase === 2) {
        return jsonResponse({
          data: [
            { id: "703", event_type: "MessageCreate", text: "hi from bot", sender_id: "500", dm_conversation_id: "500-2001" },
            { id: "702", event_type: "MessageCreate", text: "stranger dm", sender_id: "2003", dm_conversation_id: "500-2003" },
            { id: "701", event_type: "MessageCreate", text: "new question", sender_id: "2001", dm_conversation_id: "500-2001" },
          ],
          includes: {
            users: [
              { id: "500", username: "botley", name: "Botley" },
              { id: "2001", username: "friend", name: "Friend" },
              { id: "2003", username: "stranger", name: "Stranger" },
            ],
          },
        });
      }
      if (dmPhase === 3) {
        return jsonResponse({ detail: "Too Many Requests" }, 429, { "retry-after": "25" });
      }
      return jsonResponse({ data: [] });
    }
    if (u.pathname === "/2/dm_conversations/500-2001/messages" && init.method === "POST") {
      const payload = JSON.parse(init.body);
      sentDms.push(payload);
      return jsonResponse({ data: { dm_event_id: "9800", dm_conversation_id: "500-2001" } }, 201);
    }
    return jsonResponse({}, 404);
  };

  const client = new XClient({
    deployment,
    settings: makeSettings({
      workspace: "x-dms",
      user_id: "500",
      username: "botley",
      access_mode: "following",
      dms: { enabled: true, access_mode: "following", allow_urls_in_replies: true },
    }),
    fetchImpl,
    now: () => fakeNow,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    turnHandler: async ({ context, text }) => {
      contexts.push(context);
      return { text: `Answer to "${text}": https://example.com/docs` };
    },
  });

  await client.start();
  await client.whenIdle();
  assert.equal(getPlatformState({ dbPath: DB_PATH, key: "x:x-dms:dm_since_id" }), "700");
  assert.equal(sentDms.length, 0);

  dmPhase = 2;
  await client.pollDmsOnce();
  await client.whenIdle();
  assert.equal(getPlatformState({ dbPath: DB_PATH, key: "x:x-dms:dm_since_id" }), "703");
  assert.equal(sentDms.length, 1);
  assert.equal(sentDms[0].text, 'Answer to "new question": https://example.com/docs');
  assert.equal(contexts[0].isDM, true);
  assert.equal(contexts[0].channelVisibility, "dm");
  assert.equal(hasPlatformMessage({ dbPath: DB_PATH, platform: "x", platformMessageId: "dm:701" }), true);
  assert.equal(hasPlatformMessage({ dbPath: DB_PATH, platform: "x", platformMessageId: "dm:9800" }), true);

  // Verify X DM prompt rules vs public mention prompt rules.
  const dmPrompt = buildSystemPromptParts({
    config: { identity: { assistant_name: "Botley" }, history: { enabled: false } },
    acl: { tools: { enabled: false, allow: [], deny: [] } },
    profile: { label: "chat" },
    context: contexts[0],
  }).dynamic;
  assert.match(dmPrompt, /Platform: X \(Twitter\) Direct Message/);
  assert.match(dmPrompt, /Links are allowed/);

  // Verify DM 429 backoff.
  dmPhase = 3;
  await client.pollDmsOnce();
  assert.equal(client.dmBackoffUntilMs, fakeNow + 25_000);

  await client.stop();
});

test("XClient: ActivityRelay mirrors mentions, DMs, replies, and skipped notices", async () => {
  const relayPosts = [];
  let seq = 0;
  const relay = new ActivityRelay({
    deployment: { identity: { assistant_name: "Botley" } },
    relayConfig: { enabled: true, platform: "ember", workspace: "ws-relay", channel: "DM_ROOM_1" },
    sourceLabel: "x",
    inboundIcon: "𝕏",
    outboundIcon: "↩️",
    logger: { log: () => {}, warn: () => {} },
    getMessengerImpl: () => ({
      chat: {
        async postMessage(payload) {
          relayPosts.push(payload);
          return { ok: true, ts: `em_${++seq}`, channel: payload.channel };
        },
      },
    }),
  });
  await relay.init();

  const deployment = makeDeployment({
    people: {
      alice: { x_ids: { global: "1001" }, admin: true },
      bob: { x_ids: { global: "1002" }, admin: false },
    },
    acl: {
      workspaces: { "x-relay-test": { default_group: "chat" } },
    },
  });

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === "/2/users/500/mentions") return jsonResponse({ meta: { result_count: 0 } });
    if (u.pathname === "/2/dm_events") return jsonResponse({ data: [] });
    if (u.pathname === "/2/tweets" && init.method === "POST") {
      const payload = JSON.parse(init.body);
      return jsonResponse({ data: { id: "9901", text: payload.text } }, 201);
    }
    if ((u.pathname === "/2/dm_conversations/500-1001/messages" || u.pathname === "/2/dm_conversations/500-1002/messages") && init.method === "POST") {
      return jsonResponse({ data: { dm_event_id: "9902", dm_conversation_id: u.pathname.split("/")[3] } }, 201);
    }
    return jsonResponse({}, 404);
  };

  const client = new XClient({
    deployment,
    settings: makeSettings({
      workspace: "x-relay-test",
      user_id: "500",
      username: "botley",
      access_mode: "allowlist",
      dms: { enabled: true, access_mode: "allowlist" },
    }),
    relay,
    fetchImpl,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    turnHandler: async ({ context, text }) => ({ text: context.isDM ? `DM reply: ${text}` : `Tweet reply: ${text}` }),
  });

  setPlatformState({ dbPath: DB_PATH, key: "x:x-relay-test:since_id", value: "800" });
  setPlatformState({ dbPath: DB_PATH, key: "x:x-relay-test:dm_since_id", value: "800" });
  await client.start();

  const usersById = new Map([
    ["1001", { id: "1001", username: "alice", name: "Alice" }],
    ["1002", { id: "1002", username: "bob", name: "Bob" }],
    ["2009", { id: "2009", username: "rando", name: "Rando" }],
  ]);

  // Unknown mention -> relayed as skipped: allowlist.
  assert.equal(await client.acceptMention({ id: "810", text: "@botley ping", author_id: "2009", conversation_id: "810" }, { usersById }), false);
  // Allowed mention -> inbound + outbound relayed in one Ember thread with status URLs.
  assert.equal(await client.acceptMention({ id: "811", text: "@botley hello there", author_id: "1001", conversation_id: "811" }, { usersById }), true);
  // Unknown DM -> relayed as skipped: allowlist.
  assert.equal(await client.acceptDmEvent({ id: "812", text: "secret", sender_id: "2009", dm_conversation_id: "500-2009" }, { usersById }), false);
  // Non-admin allowed DM -> inbound + outbound relayed in DM thread.
  assert.equal(await client.acceptDmEvent({ id: "813", text: "dm question", sender_id: "1002", dm_conversation_id: "500-1002" }, { usersById }), true);
  // Admin DM -> answered on X, NOT echoed back into the admin's relay channel by default.
  assert.equal(await client.acceptDmEvent({ id: "814", text: "admin private dm", sender_id: "1001", dm_conversation_id: "500-1001" }, { usersById }), true);

  await client.whenIdle();
  await client.stop();

  assert.equal(relayPosts.length, 6);
  assert.match(relayPosts[0].text, /@rando.*X mention · skipped: allowlist/);
  assert.match(relayPosts[0].text, /https:\/\/x\.com\/i\/status\/810/);

  assert.match(relayPosts[1].text, /@alice.*X mention/);
  assert.match(relayPosts[1].text, /https:\/\/x\.com\/i\/status\/811/);

  assert.match(relayPosts[2].text, /@rando.*X DM · skipped: allowlist/);

  assert.match(relayPosts[3].text, /@bob.*X DM/);

  const replyTexts = relayPosts.slice(4).map((p) => p.text).join("\n");
  assert.match(replyTexts, /Tweet reply: hello there/);
  assert.match(replyTexts, /https:\/\/x\.com\/i\/status\/9901/);
  assert.match(replyTexts, /DM reply: dm question/);
  assert.ok(!relayPosts.some((p) => p.text.includes("admin private dm")));

  // Mention reply threads onto mention inbound; DM reply threads onto DM inbound.
  const mentionReply = relayPosts.find((p) => p.text.includes("Tweet reply"));
  assert.equal(mentionReply.thread_ts, `DM_ROOM_1:${relayPosts.findIndex((p) => p.text.includes("811")) + 1 ? `em_${relayPosts.findIndex((p) => p.text.includes("811")) + 1}` : ""}`);
});

test("isXStopCommand matches bot/handle stop commands and ignores normal text", () => {
  assert.equal(isXStopCommand("@botley stop", { assistantName: "Botley", botUsername: "botley" }), true);
  assert.equal(isXStopCommand("@botley Botley stop", { assistantName: "Botley", botUsername: "botley" }), true);
  assert.equal(isXStopCommand("@alice @botley stop", { assistantName: "Botley", botUsername: "botley" }), true);
  assert.equal(isXStopCommand("@alice Botley, stand down", { assistantName: "Botley", botUsername: "botley" }), true);
  assert.equal(isXStopCommand("stop", { assistantName: "Botley", botUsername: "botley" }), true);
  assert.equal(isXStopCommand("Botley quit", { assistantName: "Botley", botUsername: "botley" }), true);

  assert.equal(isXStopCommand("@botley can you stop by later?", { assistantName: "Botley", botUsername: "botley" }), false);
  assert.equal(isXStopCommand("@botley tell me about stop-loss orders", { assistantName: "Botley", botUsername: "botley" }), false);
  assert.equal(isXStopCommand("@alice stop", { assistantName: "Botley", botUsername: "botley" }), false);
});

test("XClient: anyone (non-blocked) sending stop command mutes that conversation_id persistently", async () => {
  const posted = [];
  const relayPosts = [];
  const relay = new ActivityRelay({
    deployment: { identity: { assistant_name: "Botley" } },
    relayConfig: { enabled: true, platform: "ember", workspace: "ws-stop", channel: "DM_STOP" },
    sourceLabel: "x",
    inboundIcon: "𝕏",
    outboundIcon: "↩️",
    logger: { log: () => {}, warn: () => {} },
    getMessengerImpl: () => ({
      chat: {
        async postMessage(payload) {
          relayPosts.push(payload);
          return { ok: true, ts: `em_${relayPosts.length}`, channel: payload.channel };
        },
      },
    }),
  });
  await relay.init();

  const deployment = makeDeployment({
    people: { alice: { x_ids: { global: "1001" }, admin: true } },
    acl: { workspaces: { "x-stop": { default_group: "chat" } } },
  });

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === "/2/users/500/mentions") return jsonResponse({ meta: { result_count: 0 } });
    if (u.pathname === "/2/tweets" && init.method === "POST") {
      const payload = JSON.parse(init.body);
      const id = String(9950 + posted.length);
      posted.push({ id, ...payload });
      return jsonResponse({ data: { id, text: payload.text } }, 201);
    }
    return jsonResponse({}, 404);
  };

  const makeClient = () =>
    new XClient({
      deployment,
      settings: makeSettings({
        workspace: "x-stop",
        user_id: "500",
        username: "botley",
        access_mode: "allowlist",
      }),
      relay,
      fetchImpl,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
      turnHandler: async ({ text }) => ({ text: `Reply: ${text}` }),
    });

  setPlatformState({ dbPath: DB_PATH, key: "x:x-stop:since_id", value: "899" });
  const client = makeClient();
  await client.start();

  const usersById = new Map([
    ["1001", { id: "1001", username: "alice", name: "Alice" }],
    ["2009", { id: "2009", username: "bystander", name: "Bystander" }],
  ]);

  // Unfollowed / non-allowlisted bystander stops thread 7100 -> silently muted, 0 tweets posted.
  assert.equal(
    await client.acceptMention({ id: "71001", text: "@botley Botley stop", author_id: "2009", conversation_id: "7100" }, { usersById }),
    false,
  );
  // Admin follow-up in muted thread 7100 -> also skipped.
  assert.equal(
    await client.acceptMention({ id: "71002", text: "@botley keep going", author_id: "1001", conversation_id: "7100" }, { usersById }),
    false,
  );
  await client.whenIdle();
  assert.equal(posted.length, 0);
  await client.stop();

  // Persisted across restart in a fresh XClient instance; unrelated thread 7101 still works.
  const client2 = makeClient();
  await client2.start();
  assert.equal(
    await client2.acceptMention({ id: "71003", text: "@botley ping again", author_id: "1001", conversation_id: "7100" }, { usersById }),
    false,
  );
  assert.equal(
    await client2.acceptMention({ id: "71010", text: "@botley new thread", author_id: "1001", conversation_id: "7101" }, { usersById }),
    true,
  );
  await client2.whenIdle();
  await client2.stop();

  assert.equal(posted.length, 1);
  assert.equal(posted[0].reply.in_reply_to_tweet_id, "71010");
  assert.match(relayPosts[0].text, /thread muted \(stop command\)/);
  assert.match(relayPosts[1].text, /skipped: thread muted/);
  assert.match(relayPosts[2].text, /skipped: thread muted/);
});

test("XClient: max_replies_per_unfollowed_user_per_hour enforces tighter limit for unfollowed accounts", async () => {
  assert.equal(makeSettings().maxRepliesPerUnfollowedUserPerHour, null);
  assert.equal(makeSettings({ max_replies_per_unfollowed_user_per_hour: 0 }).maxRepliesPerUnfollowedUserPerHour, 0);
  assert.equal(makeSettings({ max_replies_per_unfollowed_user_per_hour: 2 }).maxRepliesPerUnfollowedUserPerHour, 2);

  let remoteFollowing = [{ id: "3001", username: "followed", name: "Followed" }];
  const posted = [];
  const relayPosts = [];

  const relay = new ActivityRelay({
    deployment: { identity: { assistant_name: "Botley" } },
    relayConfig: { enabled: true, platform: "ember", workspace: "ws-split", channel: "DM_SPLIT" },
    sourceLabel: "x",
    inboundIcon: "𝕏",
    outboundIcon: "↩️",
    logger: { log: () => {}, warn: () => {} },
    getMessengerImpl: () => ({
      chat: {
        async postMessage(payload) {
          relayPosts.push(payload);
          return { ok: true, ts: `sp_${relayPosts.length}`, channel: payload.channel };
        },
      },
    }),
  });
  await relay.init();

  const deployment = makeDeployment({
    people: { alice: { x_ids: { global: "1001" }, admin: true } },
    acl: { workspaces: { "x-split": { default_group: "chat" } } },
  });

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === "/2/users/500/mentions") return jsonResponse({ meta: { result_count: 0 } });
    if (u.pathname === "/2/users/500/following" && init.method === "GET") {
      return jsonResponse({ data: remoteFollowing, meta: { result_count: remoteFollowing.length } });
    }
    if (u.pathname === "/2/users/500/following" && init.method === "POST") {
      const body = JSON.parse(init.body);
      remoteFollowing = [...remoteFollowing, { id: body.target_user_id, username: "stranger", name: "Stranger" }];
      return jsonResponse({ data: { following: true, pending_follow: false } });
    }
    if (u.pathname === "/2/tweets" && init.method === "POST") {
      const payload = JSON.parse(init.body);
      const id = String(9980 + posted.length);
      posted.push({ id, ...payload });
      return jsonResponse({ data: { id, text: payload.text } }, 201);
    }
    return jsonResponse({}, 404);
  };

  const client = new XClient({
    deployment,
    settings: makeSettings({
      workspace: "x-split",
      user_id: "500",
      username: "botley",
      access_mode: "public",
      max_replies_per_user_per_hour: 3,
      max_replies_per_unfollowed_user_per_hour: 1,
      max_replies_per_hour: 20,
    }),
    relay,
    fetchImpl,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    turnHandler: async ({ text }) => ({ text: `Reply: ${text}` }),
  });

  setPlatformState({ dbPath: DB_PATH, key: "x:x-split:since_id", value: "72000" });
  await client.start();

  const usersById = new Map([
    ["1001", { id: "1001", username: "alice", name: "Alice" }],
    ["3001", { id: "3001", username: "followed", name: "Followed" }],
    ["3002", { id: "3002", username: "stranger", name: "Stranger" }],
  ]);

  // Unfollowed stranger gets 1 reply, 2nd is capped by unfollowed_user_hourly_cap.
  await client.acceptMention({ id: "72001", text: "@botley first ask", author_id: "3002", conversation_id: "72001" }, { usersById });
  await client.whenIdle();
  await client.acceptMention({ id: "72002", text: "@botley second ask", author_id: "3002", conversation_id: "72002" }, { usersById });
  await client.whenIdle();
  assert.equal(posted.filter((p) => p.reply.in_reply_to_tweet_id.startsWith("7200")).length, 1);
  assert.ok(relayPosts.some((p) => p.text.includes("unfollowed_user_hourly_cap")));

  // Following 3002 immediately unlocks up to 3/hr (2 more replies succeed).
  await client.followUser("3002");
  await client.acceptMention({ id: "72003", text: "@botley after follow", author_id: "3002", conversation_id: "72003" }, { usersById });
  await client.whenIdle();
  assert.equal(posted.filter((p) => p.reply.in_reply_to_tweet_id === "72003").length, 1);

  // Followed account 3001 gets 2 replies cleanly.
  await client.acceptMention({ id: "72011", text: "@botley f1", author_id: "3001", conversation_id: "72011" }, { usersById });
  await client.whenIdle();
  await client.acceptMention({ id: "72012", text: "@botley f2", author_id: "3001", conversation_id: "72012" }, { usersById });
  await client.whenIdle();
  assert.equal(posted.filter((p) => p.reply.in_reply_to_tweet_id.startsWith("7201")).length, 2);

  // Admin stays exempt even past followed user limit.
  for (let i = 0; i < 4; i += 1) {
    await client.acceptMention({ id: `7202${i}`, text: `@botley admin ${i}`, author_id: "1001", conversation_id: `7202${i}` }, { usersById });
  }
  await client.whenIdle();
  assert.equal(posted.filter((p) => p.reply.in_reply_to_tweet_id.startsWith("7202")).length, 4);

  await client.stop();
});

test("format + helpers: stripLeadingAuthorMention and hasExplicitBotMentionInReply", () => {
  assert.equal(stripLeadingAuthorMention("@alice Good morning.", "alice"), "Good morning.");
  assert.equal(stripLeadingAuthorMention("@Alice: Good morning.", "alice"), "Good morning.");
  assert.equal(stripLeadingAuthorMention("@alice, check with @bob.", "alice"), "check with @bob.");
  assert.equal(stripLeadingAuthorMention("@bob Hey @alice check this.", "alice"), "@bob Hey @alice check this.");
  assert.equal(stripLeadingAuthorMention("Ask @alice about it.", "alice"), "Ask @alice about it.");
  assert.equal(stripLeadingAuthorMention("@alice", "alice"), "@alice");

  assert.equal(hasExplicitBotMentionInReply("@botley @alice Good to know.", "botley"), false);
  assert.equal(hasExplicitBotMentionInReply("@botley @alice @botley How does that work?", "botley"), true);
  assert.equal(hasExplicitBotMentionInReply("@alice hey @botley what do you think?", "botley"), true);
  assert.equal(hasExplicitBotMentionInReply("Good to know.", "botley"), false);
});

test("XClient: responseGate suppresses reply-chain acknowledgments, respects explicit re-mentions, and strips duplicate @author", async () => {
  const posted = [];
  const relayPosts = [];
  const decideCalls = [];
  const turnTexts = [];

  const relay = new ActivityRelay({
    deployment: { identity: { assistant_name: "Botley" } },
    relayConfig: { enabled: true, platform: "ember", workspace: "ws-gate", channel: "DM_GATE" },
    sourceLabel: "x",
    inboundIcon: "𝕏",
    outboundIcon: "↩️",
    logger: { log: () => {}, warn: () => {} },
    getMessengerImpl: () => ({
      chat: {
        async postMessage(payload) {
          relayPosts.push(payload);
          return { ok: true, ts: `gt_${relayPosts.length}`, channel: payload.channel };
        },
      },
    }),
  });
  await relay.init();

  const deployment = makeDeployment({
    people: { alice: { x_ids: { global: "1001" }, admin: true } },
    acl: { workspaces: { "x-gate": { default_group: "chat" } } },
  });

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === "/2/users/500/mentions") return jsonResponse({ meta: { result_count: 0 } });
    if (u.pathname === "/2/tweets" && init.method === "POST") {
      const payload = JSON.parse(init.body);
      const id = String(9990 + posted.length);
      posted.push({ id, ...payload });
      return jsonResponse({ data: { id, text: payload.text } }, 201);
    }
    return jsonResponse({}, 404);
  };

  const client = new XClient({
    deployment,
    settings: makeSettings({
      workspace: "x-gate",
      user_id: "500",
      username: "botley",
      access_mode: "public",
    }),
    relay,
    fetchImpl,
    decide: async (input) => {
      decideCalls.push(input);
      return { respond: false, action: "ignore", reason: "acknowledgment" };
    },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    turnHandler: async ({ text }) => {
      turnTexts.push(text);
      return { text: "@alice The basement keeps a tight ledger." };
    },
  });

  setPlatformState({ dbPath: DB_PATH, key: "x:x-gate:since_id", value: "73000" });
  await client.start();

  const usersById = new Map([
    ["500", { id: "500", username: "botley", name: "Botley" }],
    ["1001", { id: "1001", username: "alice", name: "Alice" }],
  ]);

  // 1. Top-level mention bypasses decide, strips redundant leading @alice from reply.
  await client.acceptMention(
    { id: "73001", text: "@botley how does the ledger work?", author_id: "1001", conversation_id: "73001" },
    { usersById },
  );
  await client.whenIdle();
  assert.equal(decideCalls.length, 0);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].text, "The basement keeps a tight ledger.");

  // 2. Reply in thread where bot spoke, only auto-prepended @botley -> calls decide -> suppressed!
  const tweetsById = new Map([
    ["9990", { id: "9990", text: "The basement keeps a tight ledger.", author_id: "500", conversation_id: "73001", referenced_tweets: [{ type: "replied_to", id: "73001" }] }],
  ]);
  await client.acceptMention(
    {
      id: "73002",
      text: "@botley @alice Good to know.",
      author_id: "1001",
      conversation_id: "73001",
      referenced_tweets: [{ type: "replied_to", id: "9990" }],
    },
    { usersById, tweetsById },
  );
  await client.whenIdle();
  assert.equal(decideCalls.length, 1);
  assert.equal(posted.length, 1);
  assert.equal(turnTexts.length, 1);
  assert.equal(hasPlatformMessage({ dbPath: DB_PATH, platform: "x", platformMessageId: "73002" }), true);
  assert.ok(relayPosts.some((p) => p.text.includes("no reply sent — acknowledgment")));

  // 3. Reply with explicit @botley re-tag bypasses decide and responds.
  await client.acceptMention(
    {
      id: "73003",
      text: "@botley @alice @botley quick follow-up question?",
      author_id: "1001",
      conversation_id: "73001",
      referenced_tweets: [{ type: "replied_to", id: "9990" }],
    },
    { usersById, tweetsById },
  );
  await client.whenIdle();
  assert.equal(decideCalls.length, 1);
  assert.equal(posted.length, 2);

  await client.stop();
});

test("XApiClient: DEFAULT_OAUTH2_SCOPES includes media.write, chunked uploadMedia and createPost media_ids", async () => {
  assert.equal(DEFAULT_OAUTH2_SCOPES.includes("media.write"), true);
  assert.deepEqual(resolveXMediaInfo("/tmp/chart.PNG"), {
    mediaType: "image/png",
    mediaCategory: "tweet_image",
    maxBytes: 5 * 1024 * 1024,
    kind: "image",
  });
  assert.equal(resolveXMediaInfo("/tmp/notes.pdf"), null);

  const imgDir = join(DIR, "api-media");
  mkdirSync(imgDir, { recursive: true });
  const pngPath = join(imgDir, "sample.png");
  const txtPath = join(imgDir, "notes.txt");
  writeFileSync(pngPath, Buffer.from("0123456789"));
  writeFileSync(txtPath, "hello");

  const calls = [];
  const api = new XApiClient({
    apiBase: "https://api.x.com",
    auth: { mode: "oauth2", bearerToken: "bt" },
    fetchImpl: async (url, init = {}) => {
      const u = new URL(url);
      if (u.pathname === "/2/media/upload/initialize") {
        assert.equal(init.headers["Content-Type"], "application/json");
        calls.push({ step: "init", body: JSON.parse(init.body) });
        return jsonResponse({ data: { id: "med_123" } }, 200);
      }
      if (u.pathname === "/2/media/upload/med_123/append") {
        assert.equal(init.headers["Content-Type"], undefined);
        assert.ok(init.body instanceof FormData);
        const seg = init.body.get("segment_index");
        const blob = init.body.get("media");
        calls.push({ step: "append", seg, bytes: blob.size });
        return new Response(null, { status: 204 });
      }
      if (u.pathname === "/2/media/upload/med_123/finalize") {
        calls.push({ step: "finalize" });
        return jsonResponse({ data: { id: "med_123" } }, 200);
      }
      if (u.pathname === "/2/tweets") {
        calls.push({ step: "tweet", body: JSON.parse(init.body) });
        return jsonResponse({ data: { id: "tw_1", text: "" } }, 201);
      }
      return jsonResponse({}, 404);
    },
  });

  const uploaded = await api.uploadMedia({ filePath: pngPath, chunkSize: 4 });
  assert.deepEqual(uploaded, { id: "med_123", mediaType: "image/png", mediaCategory: "tweet_image" });
  assert.deepEqual(calls, [
    { step: "init", body: { media_type: "image/png", total_bytes: 10, media_category: "tweet_image" } },
    { step: "append", seg: "0", bytes: 4 },
    { step: "append", seg: "1", bytes: 4 },
    { step: "append", seg: "2", bytes: 2 },
    { step: "finalize" },
  ]);

  await assert.rejects(() => api.uploadMedia({ filePath: txtPath }), /Unsupported X media file type/);

  await api.createPost({ text: "", mediaIds: ["med_123"] });
  assert.deepEqual(calls.at(-1), { step: "tweet", body: { media: { media_ids: ["med_123"] } } });
});

test("XClient: [UPLOAD:] images attach to first tweet for permitted users, cap at 4, and degrade gracefully", async () => {
  const allowedRoot = join(DIR, "allowed-uploads");
  const blockedRoot = join(DIR, "blocked-uploads");
  mkdirSync(allowedRoot, { recursive: true });
  mkdirSync(blockedRoot, { recursive: true });

  const pngPaths = Array.from({ length: 5 }, (_, idx) => {
    const p = join(allowedRoot, `chart-${idx + 1}.png`);
    writeFileSync(p, Buffer.from(`png-${idx + 1}`));
    return p;
  });
  const txtPath = join(allowedRoot, "readme.txt");
  writeFileSync(txtPath, "skip me");
  const outsidePath = join(blockedRoot, "secret.png");
  writeFileSync(outsidePath, Buffer.from("nope"));

  const posted = [];
  const uploadedFiles = [];
  let mediaSeq = 0;
  let failNextUpload = false;

  const deployment = makeDeployment({
    uploads: { allowed_roots: [allowedRoot] },
    people: {
      alice: { x_ids: { global: "1001" }, admin: true },
      bob: { x_ids: { global: "1002" } },
    },
    acl: {
      workspaces: { "x-media": { default_group: "chat" } },
    },
  });

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === "/2/users/500/mentions") return jsonResponse({ meta: { result_count: 0 } });
    if (u.pathname === "/2/media/upload/initialize") {
      if (failNextUpload) return jsonResponse({ detail: "Upload rejected" }, 500);
      mediaSeq += 1;
      return jsonResponse({ data: { id: `m_${mediaSeq}` } }, 200);
    }
    if (/^\/2\/media\/upload\/m_\d+\/append$/.test(u.pathname)) {
      const file = init.body.get("media");
      uploadedFiles.push(file.name);
      return new Response(null, { status: 204 });
    }
    if (/^\/2\/media\/upload\/m_\d+\/finalize$/.test(u.pathname)) {
      return jsonResponse({ data: { id: u.pathname.split("/")[4] } }, 200);
    }
    if (u.pathname === "/2/tweets" && init.method === "POST") {
      const payload = JSON.parse(init.body);
      const id = String(74900 + posted.length);
      posted.push({ id, ...payload });
      return jsonResponse({ data: { id, text: payload.text || "" } }, 201);
    }
    return jsonResponse({}, 404);
  };

  let nextTurnReply = "";
  const client = new XClient({
    deployment,
    settings: makeSettings({
      workspace: "x-media",
      user_id: "500",
      username: "botley",
      access_mode: "public",
      max_post_chars: 100,
      max_thread_posts: 3,
    }),
    fetchImpl,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    turnHandler: async () => ({ text: nextTurnReply }),
  });

  setPlatformState({ dbPath: DB_PATH, key: "x:x-media:since_id", value: "74000" });
  await client.start();

  const usersById = new Map([
    ["1001", { id: "1001", username: "alice", name: "Alice" }],
    ["1002", { id: "1002", username: "bob", name: "Bob" }],
  ]);

  // 1. Admin reply spans 2 posts, has 2 allowed PNGs + 1 unsupported .txt + 1 outside-root PNG -> attaches 2 PNGs to post 1 only.
  nextTurnReply = `Here is part one with enough detail to exceed one hundred characters comfortably so X splits cleanly. And here is part two with a second clear sentence.\n[UPLOAD:${pngPaths[0]}]\n[UPLOAD:${txtPath}]\n[UPLOAD:${outsidePath}]\n[UPLOAD:${pngPaths[1]}]`;
  await client.acceptMention(
    { id: "74001", text: "@botley charts please", author_id: "1001", conversation_id: "74001" },
    { usersById },
  );
  await client.whenIdle();
  assert.equal(posted.length, 2);
  assert.deepEqual(posted[0].media, { media_ids: ["m_1", "m_2"] });
  assert.equal(posted[1].media, undefined);
  assert.doesNotMatch(posted[0].text, /\[UPLOAD:/);
  assert.deepEqual(uploadedFiles, ["chart-1.png", "chart-2.png"]);

  // 2. Admin reply with 5 valid PNGs caps at 4.
  uploadedFiles.length = 0;
  nextTurnReply = `Five charts\n${pngPaths.map((p) => `[UPLOAD:${p}]`).join("\n")}`;
  await client.acceptMention(
    { id: "74002", text: "@botley five", author_id: "1001", conversation_id: "74002" },
    { usersById },
  );
  await client.whenIdle();
  assert.deepEqual(posted[2].media, { media_ids: ["m_3", "m_4", "m_5", "m_6"] });
  assert.equal(uploadedFiles.length, 4);

  // 3. Non-elevated chat user -> marker stripped, nothing uploaded.
  uploadedFiles.length = 0;
  nextTurnReply = `Plain reply\n[UPLOAD:${pngPaths[0]}]`;
  await client.acceptMention(
    { id: "74003", text: "@botley plain", author_id: "1002", conversation_id: "74003" },
    { usersById },
  );
  await client.whenIdle();
  assert.equal(uploadedFiles.length, 0);
  assert.equal(posted[3].media, undefined);
  assert.equal(posted[3].text, "Plain reply");

  // 4. Upload error degrades gracefully: reply still posts without media.
  failNextUpload = true;
  nextTurnReply = `Still posts cleanly\n[UPLOAD:${pngPaths[0]}]`;
  await client.acceptMention(
    { id: "74004", text: "@botley fallback", author_id: "1001", conversation_id: "74004" },
    { usersById },
  );
  await client.whenIdle();
  assert.equal(posted[4].media, undefined);
  assert.equal(posted[4].text, "Still posts cleanly");

  // 5. Public X prompt advertises image uploads; DM prompt keeps no file uploads.
  const promptBase = {
    config: { identity: { assistant_name: "Botley" }, history: { enabled: false } },
    acl: { tools: { enabled: false, allow: [], deny: [] } },
    profile: { label: "admin" },
  };
  const publicPrompt = buildSystemPromptParts({ ...promptBase, context: { platform: "x", isDM: false } }).dynamic;
  const dmPrompt = buildSystemPromptParts({ ...promptBase, context: { platform: "x", isDM: true } }).dynamic;
  assert.match(publicPrompt, /Image attachments via `\[UPLOAD:\/absolute\/path\]`/);
  assert.match(dmPrompt, /no file uploads/i);

  await client.stop();
});

test("splitForX: balances slight overflows to avoid tiny trailing stubs and supports long posts", () => {
  // Real-world 281-char reply that previously orphaned "That's the scary part. 2/2".
  const barelyOver =
    "Watched it. @AlexFinn voice-prompts Claude Opus 5.6 and it codes, compiles, and textures a playable Unreal extraction shooter while he talks. First build shoots mutant waves, crashes, reads the log, fixes the camera, then adds looting and an extraction loop. That's the scary part.";
  assert.equal(xWeightedLength(barelyOver), 281);

  const balanced = splitForX(barelyOver, { maxChars: 280, maxPosts: 3 });
  assert.equal(balanced.length, 2);
  assert.ok(xWeightedLength(balanced[0]) <= 280);
  assert.ok(xWeightedLength(balanced[1]) <= 280);
  assert.ok(xWeightedLength(balanced[0]) >= 100 && xWeightedLength(balanced[1]) >= 100, `expected balanced split, got: ${JSON.stringify(balanced)}`);
  assert.match(balanced[0], /while he talks\. 1\/2$/);
  assert.match(balanced[1], /That's the scary part\. 2\/2$/);

  // Two paragraphs totaling 310 chars split cleanly on the paragraph boundary.
  const twoParas = `${"Alpha sentence with enough detail to fill out the opening paragraph cleanly. ".repeat(2).trim()}\n\n${"Beta paragraph wraps up with the second half of the explanation neatly. ".repeat(2).trim()}`;
  const paraSplit = splitForX(twoParas, { maxChars: 280, maxPosts: 3 });
  assert.equal(paraSplit.length, 2);
  assert.match(paraSplit[0], /cleanly\. 1\/2$/);
  assert.match(paraSplit[1], /^Beta paragraph/);

  // Long-post mode (X Plus): 900-char reply stays one post; 1650-char reply splits evenly.
  const mediumLong = `${"Detailed summary point covering the build, tests, and tradeoffs cleanly. ".repeat(12).trim()}`;
  assert.ok(xWeightedLength(mediumLong) > 600 && xWeightedLength(mediumLong) < 1500);
  assert.deepEqual(splitForX(mediumLong, { maxChars: 1500, maxPosts: 3 }), [mediumLong]);

  const veryLong = `${"Paragraph explaining one key finding from the report in clear plain text. ".repeat(23).trim()}`;
  assert.ok(xWeightedLength(veryLong) > 1500 && xWeightedLength(veryLong) < 2500);
  const longSplit = splitForX(veryLong, { maxChars: 1500, maxPosts: 3 });
  assert.equal(longSplit.length, 2);
  assert.ok(xWeightedLength(longSplit[0]) >= 600 && xWeightedLength(longSplit[1]) >= 600);
  assert.ok(xWeightedLength(longSplit[0]) <= 1500 && xWeightedLength(longSplit[1]) <= 1500);
});

test("config & prompt-builder: long-post max_post_chars clamping and X Plus prompt guidance", () => {
  const plusCfg = normalizeXConfig(
    { enabled: true, bearer_token: "b", max_post_chars: 1500 },
    { env: {}, logger: { warn: () => {} } },
  );
  assert.equal(plusCfg.maxPostChars, 1500);

  const upperClamped = normalizeXConfig(
    { enabled: true, bearer_token: "b", max_post_chars: 99999 },
    { env: {}, logger: { warn: () => {} } },
  );
  assert.equal(upperClamped.maxPostChars, 25000);

  const zeroFallback = normalizeXConfig(
    { enabled: true, bearer_token: "b", max_post_chars: 0 },
    { env: {}, logger: { warn: () => {} } },
  );
  assert.equal(zeroFallback.maxPostChars, 280);

  const base = {
    config: { identity: { assistant_name: "Botley" }, history: { enabled: false } },
    acl: { tools: { enabled: false, allow: [], deny: [] } },
    profile: { label: "chat" },
  };
  const stdPrompt = buildSystemPromptParts({
    ...base,
    context: { platform: "x", workspace: "x-test", userName: "@alice", permissionLevel: "chat", xMaxPostChars: 280, xMaxThreadPosts: 3 },
  }).dynamic;
  assert.match(stdPrompt, /under 280 characters/);
  assert.match(stdPrompt, /~240 chars for headroom/);

  const plusPrompt = buildSystemPromptParts({
    ...base,
    context: { platform: "x", workspace: "x-test", userName: "@alice", permissionLevel: "chat", xMaxPostChars: 1500, xMaxThreadPosts: 3 },
  }).dynamic;
  assert.match(plusPrompt, /under 250 characters/);
  assert.match(plusPrompt, /one long post up to 1500 characters/);
  assert.match(plusPrompt, /Show more/);
});

test("XClient: posts single long reply on X Plus, and falls back to balanced 280-char split if rejected for length", async () => {
  const deployment = makeDeployment({
    acl: {
      workspaces: {
        "x-long": { default_group: "chat" },
      },
    },
  });

  const posted = [];
  let rejectMode = "none"; // "none" | "length" | "forbidden"
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === "/2/users/500/mentions") return jsonResponse({ data: [], meta: {} });
    if (u.pathname === "/2/tweets" && init.method === "POST") {
      const payload = JSON.parse(init.body);
      if (rejectMode === "length" && xWeightedLength(payload.text) > 280) {
        return jsonResponse({ title: "Forbidden", detail: "Your post exceeds the 280 character limit for this account." }, 403);
      }
      if (rejectMode === "forbidden") {
        return jsonResponse({ title: "Forbidden", detail: "Reply to this conversation is not allowed." }, 403);
      }
      const id = String(76900 + posted.length);
      posted.push({ id, ...payload });
      return jsonResponse({ data: { id, text: payload.text } }, 201);
    }
    return jsonResponse({}, 404);
  };

  const longReply =
    "Watched the stream. @AlexFinn voice-prompts Claude Opus 5.6 and it builds a playable Unreal extraction shooter live.\n\nFirst iteration spawns mutant waves, hits a crash, reads the UE crash log, and fixes the camera. Second iteration adds looting, inventory, and an extraction loop while he keeps talking to chat.";
  assert.ok(xWeightedLength(longReply) > 280 && xWeightedLength(longReply) < 400);

  let nextReply = longReply;
  const warnings = [];
  const client = new XClient({
    deployment,
    settings: makeSettings({
      workspace: "x-long",
      user_id: "500",
      username: "botley",
      access_mode: "public",
      max_post_chars: 1500,
      max_thread_posts: 3,
    }),
    fetchImpl,
    logger: { log: () => {}, warn: (m) => warnings.push(m), error: () => {} },
    turnHandler: async () => ({ text: nextReply }),
  });

  setPlatformState({ dbPath: DB_PATH, key: "x:x-long:since_id", value: "76000" });
  await client.start();

  const usersById = new Map([["1001", { id: "1001", username: "alice", name: "Alice" }]]);

  // 1. X Plus active: single long post succeeds cleanly.
  await client.acceptMention(
    { id: "76001", text: "@botley summarize", author_id: "1001", conversation_id: "76001" },
    { usersById },
  );
  await client.whenIdle();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].text, longReply);

  // 2. Account not yet upgraded: 403 length rejection falls back to balanced 280-char thread.
  posted.length = 0;
  rejectMode = "length";
  await client.acceptMention(
    { id: "76002", text: "@botley summarize again", author_id: "1001", conversation_id: "76002" },
    { usersById },
  );
  await client.whenIdle();
  assert.equal(posted.length, 2);
  assert.ok(xWeightedLength(posted[0].text) <= 280);
  assert.ok(xWeightedLength(posted[1].text) <= 280);
  assert.equal(posted[0].reply.in_reply_to_tweet_id, "76002");
  assert.equal(posted[1].reply.in_reply_to_tweet_id, posted[0].id);
  assert.ok(warnings.some((w) => /falling back to 280-char split/.test(w)));

  // 3. Unrelated 403 (conversation reply restriction) does NOT trigger length fallback.
  posted.length = 0;
  warnings.length = 0;
  rejectMode = "forbidden";
  await client.acceptMention(
    { id: "76003", text: "@botley restricted", author_id: "1001", conversation_id: "76003" },
    { usersById },
  );
  await client.whenIdle();
  assert.equal(posted.length, 0);
  assert.equal(warnings.length, 0);

  await client.stop();
});

test("XClient: an oversized image is refused from its size before being read into memory", async (t) => {
  const allowedRoot = join(DIR, "oversized-uploads");
  mkdirSync(allowedRoot, { recursive: true });
  const big = join(allowedRoot, "huge.png");
  writeFileSync(big, "");
  truncateSync(big, 64 * 1024 * 1024); // sparse: no real disk use
  const small = join(allowedRoot, "small.png");
  writeFileSync(small, Buffer.from("png"));

  const uploads = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === "/2/media/upload/initialize") return jsonResponse({ data: { id: `m_${uploads.push(init.body) }` } });
    if (/\/append$/.test(u.pathname)) return new Response(null, { status: 204 });
    if (/\/finalize$/.test(u.pathname)) return jsonResponse({ data: { id: u.pathname.split("/")[4] } });
    return jsonResponse({}, 404);
  };
  const warnings = [];
  const client = new XClient({
    deployment: makeDeployment({ uploads: { allowed_roots: [allowedRoot] } }),
    settings: makeSettings({ workspace: "x-media", user_id: "500", username: "botley" }),
    fetchImpl,
    logger: { log: () => {}, warn: (line) => warnings.push(line), error: () => {} },
    turnHandler: async () => ({ text: "" }),
  });
  const allocations = [];
  for (const method of ["alloc", "allocUnsafe", "allocUnsafeSlow"]) {
    const original = Buffer[method];
    t.mock.method(Buffer, method, (size, ...rest) => { allocations.push(size); return original.call(Buffer, size, ...rest); });
  }
  const mediaIds = await client.uploadReplyImages({
    uploadPaths: [big, small], conversationId: "c1", resolution: { permissionLevel: "admin" }, profile: {},
  });
  t.mock.restoreAll();
  assert.deepEqual(mediaIds, ["m_1"]);
  assert.equal(uploads.length, 1, "only the small image reached the API");
  assert.ok(warnings.some((line) => /huge\.png.*exceeds 5 MB limit/.test(line)), warnings.join("\n"));
  assert.ok(allocations.every((size) => size <= 5 * 1024 * 1024 + 1), `largest allocation ${Math.max(...allocations)}`);
});

test("XApiClient: video uploadMedia supports MP4/MOV (tweet_video & dm_video), 512MB cap, >5 polls, timeout & failure XApiError", async () => {
  assert.ok(X_IMAGE_MIME_BY_EXT[".png"], "X_IMAGE_MIME_BY_EXT remains exported");
  assert.ok(X_MEDIA_MIME_BY_EXT[".mp4"] && X_MEDIA_MIME_BY_EXT[".mov"], "X_MEDIA_MIME_BY_EXT includes video formats");

  assert.deepEqual(resolveXMediaInfo("/tmp/clip.MP4"), {
    mediaType: "video/mp4",
    mediaCategory: "tweet_video",
    maxBytes: 512 * 1024 * 1024,
    kind: "video",
  });
  assert.deepEqual(resolveXMediaInfo("/tmp/clip.mov"), {
    mediaType: "video/quicktime",
    mediaCategory: "tweet_video",
    maxBytes: 512 * 1024 * 1024,
    kind: "video",
  });
  assert.deepEqual(resolveXMediaInfo("/tmp/clip.mp4", { dm: true }), {
    mediaType: "video/mp4",
    mediaCategory: "dm_video",
    maxBytes: 512 * 1024 * 1024,
    kind: "video",
  });
  assert.deepEqual(resolveXMediaInfo("/tmp/pic.png", { dm: true }), {
    mediaType: "image/png",
    mediaCategory: "dm_image",
    maxBytes: 5 * 1024 * 1024,
    kind: "image",
  });
  assert.deepEqual(resolveXMediaInfo("/tmp/anim.gif", { dm: true }), {
    mediaType: "image/gif",
    mediaCategory: "dm_gif",
    maxBytes: 15 * 1024 * 1024,
    kind: "gif",
  });

  const vidDir = join(DIR, "api-video");
  mkdirSync(vidDir, { recursive: true });
  const mp4Path = join(vidDir, "render.mp4");
  const movPath = join(vidDir, "render.mov");
  const hugeMp4 = join(vidDir, "huge.mp4");
  writeFileSync(mp4Path, Buffer.from("mp4-bytes-0123456789"));
  writeFileSync(movPath, Buffer.from("mov-bytes-0123"));
  writeFileSync(hugeMp4, "");
  truncateSync(hugeMp4, 513 * 1024 * 1024);

  // 1. Video polling >5 polls succeeds cleanly (default video poll limit is 60) and waits check_after_secs capped at 15s.
  let statusPolls = 0;
  const sleptMs = [];
  const initBodies = [];
  const api = new XApiClient({
    apiBase: "https://api.x.com",
    auth: { mode: "oauth2", bearerToken: "bt" },
    fetchImpl: async (url, init = {}) => {
      const u = new URL(url);
      if (u.pathname === "/2/media/upload/initialize") {
        initBodies.push(JSON.parse(init.body));
        return jsonResponse({ data: { id: "vid_1" } });
      }
      if (u.pathname === "/2/media/upload/vid_1/append") return new Response(null, { status: 204 });
      if (u.pathname === "/2/media/upload/vid_1/finalize") {
        return jsonResponse({ data: { id: "vid_1", processing_info: { state: "pending", check_after_secs: 2 } } });
      }
      if (u.pathname === "/2/media/upload" && u.searchParams.get("command") === "STATUS") {
        statusPolls += 1;
        if (statusPolls < 8) {
          return jsonResponse({
            data: { id: "vid_1", processing_info: { state: "in_progress", check_after_secs: statusPolls === 2 ? 30 : 3 } },
          });
        }
        return jsonResponse({ data: { id: "vid_1", processing_info: { state: "succeeded" } } });
      }
      return jsonResponse({}, 404);
    },
  });

  const mp4Res = await api.uploadMedia({
    filePath: mp4Path,
    sleepImpl: async (ms) => { sleptMs.push(ms); },
  });
  assert.deepEqual(mp4Res, { id: "vid_1", mediaType: "video/mp4", mediaCategory: "tweet_video" });
  assert.equal(statusPolls, 8, "video polling continues past the old 5-poll cap");
  assert.equal(sleptMs[0], 2000);
  assert.equal(sleptMs[2], 15000, "check_after_secs capped at 15s");
  assert.equal(initBodies[0].media_category, "tweet_video");

  // 2. MOV with dm: true uses dm_video + video/quicktime.
  statusPolls = 7; // next poll succeeds immediately
  const movRes = await api.uploadMedia({
    filePath: movPath,
    dm: true,
    sleepImpl: async () => {},
  });
  assert.deepEqual(movRes, { id: "vid_1", mediaType: "video/quicktime", mediaCategory: "dm_video" });
  assert.equal(initBodies[1].media_category, "dm_video");
  assert.equal(initBodies[1].media_type, "video/quicktime");

  // 3. Over 512 MB limit throws XApiError before reading.
  await assert.rejects(
    () => api.uploadMedia({ filePath: hugeMp4, sleepImpl: async () => {} }),
    (err) => err instanceof XApiError && /512 MB limit/.test(err.message),
  );

  // 4. Polling timeout (still in_progress after maxStatusPolls) throws XApiError instead of returning unready id.
  let timeoutPolls = 0;
  const timeoutApi = new XApiClient({
    apiBase: "https://api.x.com",
    auth: { mode: "oauth2", bearerToken: "bt" },
    fetchImpl: async (url) => {
      const u = new URL(url);
      if (u.pathname === "/2/media/upload/initialize") return jsonResponse({ data: { id: "vid_slow" } });
      if (u.pathname === "/2/media/upload/vid_slow/append") return new Response(null, { status: 204 });
      if (u.pathname === "/2/media/upload/vid_slow/finalize") {
        return jsonResponse({ data: { id: "vid_slow", processing_info: { state: "pending", check_after_secs: 1 } } });
      }
      if (u.pathname === "/2/media/upload") {
        timeoutPolls += 1;
        return jsonResponse({ data: { id: "vid_slow", processing_info: { state: "in_progress", check_after_secs: 1 } } });
      }
      return jsonResponse({}, 404);
    },
  });
  await assert.rejects(
    () => timeoutApi.uploadMedia({ filePath: mp4Path, maxStatusPolls: 3, sleepImpl: async () => {} }),
    (err) => err instanceof XApiError && /timed out.*3 poll/i.test(err.message),
  );
  assert.equal(timeoutPolls, 3);

  // 5. Failed processing throws XApiError with detail.
  const failApi = new XApiClient({
    apiBase: "https://api.x.com",
    auth: { mode: "oauth2", bearerToken: "bt" },
    fetchImpl: async (url) => {
      const u = new URL(url);
      if (u.pathname === "/2/media/upload/initialize") return jsonResponse({ data: { id: "vid_bad" } });
      if (u.pathname === "/2/media/upload/vid_bad/append") return new Response(null, { status: 204 });
      if (u.pathname === "/2/media/upload/vid_bad/finalize") {
        return jsonResponse({ data: { id: "vid_bad", processing_info: { state: "pending", check_after_secs: 1 } } });
      }
      if (u.pathname === "/2/media/upload") {
        return jsonResponse({ data: { id: "vid_bad", processing_info: { state: "failed", error: { message: "Unsupported codec" } } } });
      }
      return jsonResponse({}, 404);
    },
  });
  await assert.rejects(
    () => failApi.uploadMedia({ filePath: mp4Path, sleepImpl: async () => {} }),
    (err) => err instanceof XApiError && /Unsupported codec/.test(err.message),
  );
});

test("XApiClient: sendDm attaches optional mediaId as attachments array", async () => {
  const bodies = [];
  const api = new XApiClient({
    apiBase: "https://api.x.com",
    auth: { mode: "oauth2", bearerToken: "bt" },
    fetchImpl: async (url, init) => {
      const u = new URL(url);
      if (u.pathname === "/2/dm_conversations/conv_1/messages" && init.method === "POST") {
        bodies.push(JSON.parse(init.body));
        return jsonResponse({ data: { dm_event_id: `ev_${bodies.length}`, dm_conversation_id: "conv_1" } }, 201);
      }
      return jsonResponse({}, 404);
    },
  });

  await api.sendDm({ conversationId: "conv_1", text: "plain text" });
  await api.sendDm({ conversationId: "conv_1", text: "here is the render", mediaId: "med_77" });
  await api.sendDm({ conversationId: "conv_1", text: "", mediaId: "med_88" });

  assert.deepEqual(bodies, [
    { text: "plain text" },
    { text: "here is the render", attachments: [{ media_id: "med_77" }] },
    { attachments: [{ media_id: "med_88" }] },
  ]);
});

test("XClient: admin-only platformClient gate, video upload gate, media mixing, and X DM media uploads", async () => {
  const allowedRoot = join(DIR, "admin-media-uploads");
  mkdirSync(allowedRoot, { recursive: true });
  const vidPath = join(allowedRoot, "render.mp4");
  const img1 = join(allowedRoot, "frame1.png");
  const img2 = join(allowedRoot, "frame2.png");
  writeFileSync(vidPath, Buffer.from("mp4-data"));
  writeFileSync(img1, Buffer.from("png-1"));
  writeFileSync(img2, Buffer.from("png-2"));

  const initPayloads = [];
  const postedTweets = [];
  const sentDms = [];
  let mediaSeq = 0;

  const deployment = makeDeployment({
    uploads: { allowed_roots: [allowedRoot] },
    people: {
      alice: { x_ids: { global: "1001" }, admin: true },
      bob: { x_ids: { global: "1002" }, admin: false },
    },
    profiles: {
      defaults: { admin: { label: "admin" }, chat: { label: "chat" } },
      named: { uploader: { label: "uploader", can_upload_files: true } },
    },
    acl: {
      workspaces: {
        "x-admin-gate": { default_group: "chat", members: { bob: "uploader" } },
      },
    },
  });

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === "/2/users/500/mentions") return jsonResponse({ meta: { result_count: 0 } });
    if (u.pathname === "/2/dm_events") return jsonResponse({ data: [] });
    if (u.pathname === "/2/media/upload/initialize") {
      mediaSeq += 1;
      initPayloads.push(JSON.parse(init.body));
      return jsonResponse({ data: { id: `am_${mediaSeq}` } });
    }
    if (/\/append$/.test(u.pathname)) return new Response(null, { status: 204 });
    if (/\/finalize$/.test(u.pathname)) return jsonResponse({ data: { id: u.pathname.split("/")[4] } });
    if (u.pathname === "/2/tweets" && init.method === "POST") {
      const body = JSON.parse(init.body);
      const id = String(77000 + postedTweets.length);
      postedTweets.push({ id, ...body });
      return jsonResponse({ data: { id, text: body.text || "" } }, 201);
    }
    if (/^\/2\/dm_conversations\/.*\/messages$/.test(u.pathname) && init.method === "POST") {
      const body = JSON.parse(init.body);
      sentDms.push({ path: u.pathname, ...body });
      return jsonResponse({ data: { dm_event_id: `dm_${sentDms.length}`, dm_conversation_id: "500-1001" } }, 201);
    }
    return jsonResponse({}, 404);
  };

  const turnCaptures = [];
  let nextReply = "ok";
  const client = new XClient({
    deployment,
    settings: makeSettings({
      workspace: "x-admin-gate",
      user_id: "500",
      username: "botley",
      access_mode: "public",
      dms: { enabled: true, access_mode: "public" },
    }),
    fetchImpl,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    turnHandler: async ({ context, platformClient }) => {
      turnCaptures.push({ userId: context.userId, isDM: context.isDM, permissionLevel: context.permissionLevel, platformClient });
      return { text: nextReply };
    },
  });

  setPlatformState({ dbPath: DB_PATH, key: "x:x-admin-gate:since_id", value: "77000" });
  setPlatformState({ dbPath: DB_PATH, key: "x:x-admin-gate:dm_since_id", value: "77000" });
  await client.start();

  const usersById = new Map([
    ["1001", { id: "1001", username: "alice", name: "Alice" }],
    ["1002", { id: "1002", username: "bob", name: "Bob" }],
  ]);

  // 1. Admin mention receives a non-null platformClient and can upload video; mixing video + image drops extra images cleanly.
  nextReply = `Video ready!\n[UPLOAD:${vidPath}]\n[UPLOAD:${img1}]\n[UPLOAD:${img2}]`;
  await client.acceptMention(
    { id: "77101", text: "@botley render clip", author_id: "1001", conversation_id: "77101" },
    { usersById },
  );
  await client.whenIdle();
  assert.ok(turnCaptures[0].platformClient, "admin mention passes platformClient");
  assert.equal(postedTweets.length, 1);
  assert.deepEqual(postedTweets[0].media, { media_ids: ["am_1"] });
  assert.equal(initPayloads[0].media_category, "tweet_video");

  // 2. Non-admin (even with can_upload_files: true) receives platformClient: null, video is blocked, image still attaches.
  nextReply = `Trying video + image\n[UPLOAD:${vidPath}]\n[UPLOAD:${img1}]`;
  await client.acceptMention(
    { id: "77102", text: "@botley try video", author_id: "1002", conversation_id: "77102" },
    { usersById },
  );
  await client.whenIdle();
  assert.equal(turnCaptures[1].platformClient, null, "non-admin mention gets platformClient: null");
  assert.deepEqual(postedTweets[1].media, { media_ids: ["am_2"] });
  assert.equal(initPayloads[1].media_category, "tweet_image");

  // 3. Admin X DM receives platformClient and can attach 1 media file with dm: true (dm_video); extra attachments dropped.
  nextReply = `DM clip attached\n[UPLOAD:${vidPath}]\n[UPLOAD:${img1}]`;
  await client.acceptDmEvent(
    { id: "77201", text: "send me the video", sender_id: "1001", dm_conversation_id: "500-1001" },
    { usersById },
  );
  await client.whenIdle();
  assert.ok(turnCaptures[2].platformClient, "admin DM passes platformClient");
  assert.equal(sentDms.length, 1);
  assert.deepEqual(sentDms[0].attachments, [{ media_id: "am_3" }]);
  assert.equal(initPayloads[2].media_category, "dm_video");

  // 4. Non-admin X DM gets platformClient: null and cannot upload any media (even with can_upload_files: true).
  nextReply = `No DM upload for non-admin\n[UPLOAD:${img1}]`;
  await client.acceptDmEvent(
    { id: "77202", text: "send me an image", sender_id: "1002", dm_conversation_id: "500-1002" },
    { usersById },
  );
  await client.whenIdle();
  assert.equal(turnCaptures[3].platformClient, null, "non-admin DM gets platformClient: null");
  assert.equal(sentDms.length, 2);
  assert.equal(sentDms[1].attachments, undefined);
  assert.equal(initPayloads.length, 3, "no media upload API call for non-admin DM");

  await client.stop();
});

test("prompt-builder: admin X prompt advertises run_skill (imgen/videogen) and video uploads; non-admin X prompt blocks skills", () => {
  const config = { identity: { assistant_name: "Botley" }, history: { enabled: false } };
  const adminAcl = {
    tools: { enabled: true, allow: ["run_skill"], deny: [] },
    skills: { enabled: true, allowed: ["*"], concurrency_limit: 4 },
  };
  const chatAcl = {
    tools: { enabled: false, allow: [], deny: [] },
    skills: { enabled: false, allowed: [], concurrency_limit: 0 },
  };

  const adminPublic = buildSystemPromptParts({
    config,
    acl: adminAcl,
    profile: { label: "admin" },
    context: { platform: "x", isDM: false, permissionLevel: "admin", userName: "@alice", workspace: "x-test" },
  }).dynamic;
  assert.match(adminPublic, /CAN run permitted admin skills for this admin on X via the `run_skill` tool/);
  assert.match(adminPublic, /`imgen`/);
  assert.match(adminPublic, /`videogen`/);
  assert.match(adminPublic, /`stock-research-x` \/ `stock-research`/);
  assert.match(adminPublic, /NEVER via `run_command`/);
  assert.match(adminPublic, /MP4\/MOV video/);
  assert.match(adminPublic, /NEVER claim image\/video generation or permitted admin skills can't run on X for an admin/);

  const adminDm = buildSystemPromptParts({
    config,
    acl: adminAcl,
    profile: { label: "admin" },
    context: { platform: "x", isDM: true, permissionLevel: "admin", userName: "@alice", workspace: "x-test" },
  }).dynamic;
  assert.match(adminDm, /CAN run permitted admin skills for this admin on X via the `run_skill` tool/);
  assert.match(adminDm, /`stock-research-x` \/ `stock-research`/);
  assert.match(adminDm, /1 attachment per DM/);

  const nonAdminPublic = buildSystemPromptParts({
    config,
    acl: chatAcl,
    profile: { label: "chat" },
    context: { platform: "x", isDM: false, permissionLevel: "chat", userName: "@bob", workspace: "x-test" },
  }).dynamic;
  assert.match(nonAdminPublic, /no non-image file uploads, emoji reactions, skill runs, or media generation on X for non-admins/i);
  assert.doesNotMatch(nonAdminPublic, /CAN run permitted admin skills/);

  const nonAdminDm = buildSystemPromptParts({
    config,
    acl: chatAcl,
    profile: { label: "chat" },
    context: { platform: "x", isDM: true, permissionLevel: "chat", userName: "@bob", workspace: "x-test" },
  }).dynamic;
  assert.match(nonAdminDm, /no file uploads, emoji reactions, or skill runs on X/i);
  assert.doesNotMatch(nonAdminDm, /CAN run permitted admin skills/);
});
