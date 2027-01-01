import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeSlackWorkspaces } from "../src/platforms/slack/config.js";
import { SlackUserIdentities, turnClient } from "../src/platforms/slack/user-identities.js";
import { SlackWorkspaceClient } from "../src/platforms/slack/workspace-client.js";
import { buildSystemPromptParts } from "../src/runtime/prompt-builder.js";

const quiet = { log() {}, warn() {}, error() {} };

// A fake Slack client: `readable` is the set of channels this token is a member of.
function fakeClient({ auth = { ok: true, user_id: "U_HELPER", user: "helper" }, readable = [], calls = [] } = {}) {
  return {
    calls,
    auth: { test: async () => { if (auth instanceof Error) throw auth; return auth; } },
    conversations: {
      history: async ({ channel }) => {
        calls.push(`history:${channel}`);
        if (readable.includes(channel)) return { ok: true, messages: [] };
        const err = new Error("An API error occurred: channel_not_found");
        err.data = { ok: false, error: "channel_not_found" };
        throw err;
      },
    },
    users: { info: async () => ({ ok: true, user: { id: "U_REQ", real_name: "from-this-client" } }) },
    chat: { postMessage: async (args) => { calls.push(`post:${args.channel}`); return { ok: true, ts: "2.000" }; } },
  };
}

async function makeIdentities({ bot = fakeClient({ readable: ["D_BOT"] }), helperReadable = ["D_HELPER"], now } = {}) {
  const helper = fakeClient({ readable: helperReadable });
  const identities = new SlackUserIdentities({
    identities: [{ token: "xoxp-helper", name: "Helper" }],
    botClient: bot,
    botUserId: "U_BOT",
    createClient: () => helper,
    workspace: "test-workspace",
    logger: quiet,
    ...(now ? { now } : {}),
  });
  await identities.start();
  return { identities, bot, helper };
}

test("config: user_identities resolve per workspace and in the legacy shape", () => {
  process.env.TEST_HELPER_USER_TOKEN = "xoxp-from-env";
  try {
    const [ws] = normalizeSlackWorkspaces({
      workspaces: [{
        id: "test-workspace",
        bot_token: "xoxb-test",
        app_token: "xapp-test",
        user_identities: [
          { token_env: "TEST_HELPER_USER_TOKEN", name: "Helper" },
          { token: "xoxp-inline" },
          { token_env: "TEST_UNSET_USER_TOKEN" },
          null,
        ],
      }],
    });
    assert.deepEqual(ws.user_identities, [
      { token: "xoxp-from-env", name: "Helper" },
      { token: "xoxp-inline", name: "" },
    ]);

    const [legacy] = normalizeSlackWorkspaces({
      workspace: "test-workspace",
      bot_token: "xoxb-test",
      app_token: "xapp-test",
      user_identities: [{ token_env: "TEST_HELPER_USER_TOKEN" }],
    });
    assert.deepEqual(legacy.user_identities, [{ token: "xoxp-from-env", name: "" }]);

    const [none] = normalizeSlackWorkspaces({ workspace: "test-workspace", bot_token: "b", app_token: "a" });
    assert.deepEqual(none.user_identities, []);
  } finally {
    delete process.env.TEST_HELPER_USER_TOKEN;
  }
});

test("start: bot tokens and refused tokens are skipped, never fatal", async () => {
  const clients = {
    "xoxp-good": fakeClient(),
    "xoxb-bot": fakeClient({ auth: { ok: true, user_id: "U_BOT", bot_id: "B_BOT" } }),
    "xoxp-revoked": fakeClient({ auth: Object.assign(new Error("invalid_auth"), { data: { error: "invalid_auth" } }) }),
  };
  const identities = new SlackUserIdentities({
    identities: Object.keys(clients).map((token) => ({ token })),
    botClient: fakeClient(),
    createClient: (token) => clients[token],
    logger: quiet,
  });
  const ready = await identities.start();
  assert.deepEqual(ready.map((identity) => identity.userId), ["U_HELPER"]);
  assert.equal(ready[0].name, "helper");
});

test("route: without identities, channel messages stay on the bot with no API call", async () => {
  const bot = fakeClient({ readable: ["D_BOT"] });
  const identities = new SlackUserIdentities({ identities: [], botClient: bot, createClient: () => fakeClient(), logger: quiet });
  await identities.start();
  assert.deepEqual(await identities.route({ channel_type: "channel", channel: "C_TEST_001", user: "U_REQ", text: "hi" }), { kind: "bot" });
  assert.deepEqual(await identities.route({ channel_type: "group", channel: "G_TEST_001", user: "U_REQ", text: "hi" }), { kind: "bot" });
  assert.deepEqual(bot.calls, []);
});

test("route: 0 configured identities + non-bot DM (channel_not_found / not_in_channel) is ignored, never routed to bot", async () => {
  let clock = 0;
  const bot = fakeClient({ readable: [] });
  const identities = new SlackUserIdentities({ identities: [], botClient: bot, createClient: () => fakeClient(), logger: quiet, now: () => clock });
  await identities.start();

  const event = { channel_type: "im", channel: "D_OTHER_PEOPLE", user: "U_REQ", text: "private dm" };
  assert.equal((await identities.route(event)).kind, "ignore");
  // Confirmed negative result is cached for the TTL.
  assert.equal((await identities.route(event)).kind, "ignore");
  assert.deepEqual(bot.calls, ["history:D_OTHER_PEOPLE"]);

  clock = 11 * 60 * 1000;
  assert.equal((await identities.route(event)).kind, "ignore");
  assert.deepEqual(bot.calls, ["history:D_OTHER_PEOPLE", "history:D_OTHER_PEOPLE"]);

  // Also test explicit not_in_channel error and missing channel_type on D... channel.
  const notInChannelBot = fakeClient();
  notInChannelBot.conversations.history = async ({ channel }) => {
    notInChannelBot.calls.push(`history:${channel}`);
    throw Object.assign(new Error("An API error occurred: not_in_channel"), { data: { ok: false, error: "not_in_channel" } });
  };
  const ids2 = new SlackUserIdentities({ identities: [], botClient: notInChannelBot, createClient: () => fakeClient(), logger: quiet });
  await ids2.start();
  assert.equal((await ids2.route({ channel: "D_PRIVATE_NO_TYPE", user: "U_REQ" })).kind, "ignore");
  assert.equal((await ids2.route({ channel: "D_PRIVATE_NO_TYPE", user: "U_REQ" })).kind, "ignore");
  assert.deepEqual(notInChannelBot.calls, ["history:D_PRIVATE_NO_TYPE"]);
});

test("route: all configured user_identities revoked/invalid at startup + non-bot DM is ignored, never routed to bot", async () => {
  const bot = fakeClient({ readable: ["D_BOT"] });
  const revokedClient = fakeClient({
    auth: Object.assign(new Error("token_revoked"), { data: { error: "token_revoked" } }),
    readable: ["D_HELPER"],
  });
  const identities = new SlackUserIdentities({
    identities: [{ token: "xoxp-revoked", name: "Helper" }],
    botClient: bot,
    createClient: () => revokedClient,
    logger: quiet,
  });
  const ready = await identities.start();
  assert.equal(ready.length, 0);
  assert.equal(identities.enabled, false);

  assert.equal((await identities.route({ channel_type: "im", channel: "D_OTHER_PEOPLE", user: "U_REQ" })).kind, "ignore");
  assert.equal((await identities.route({ channel_type: "im", channel: "D_HELPER", user: "U_REQ" })).kind, "ignore");
  assert.deepEqual(await identities.route({ channel_type: "im", channel: "D_BOT", user: "U_REQ" }), { kind: "bot" });
});

test("route: 0 configured identities + real bot DM routes to bot and caches (1 API call across multiple messages)", async () => {
  const bot = fakeClient({ readable: ["D_BOT"] });
  const identities = new SlackUserIdentities({ identities: [], botClient: bot, createClient: () => fakeClient(), logger: quiet });
  await identities.start();

  const event = { channel_type: "im", channel: "D_BOT", user: "U_REQ" };
  assert.deepEqual(await identities.route(event), { kind: "bot" });
  assert.deepEqual(await identities.route(event), { kind: "bot" });
  assert.deepEqual(await identities.route({ ...event, ts: "2.0" }), { kind: "bot" });
  assert.deepEqual(bot.calls, ["history:D_BOT"]);
});

test("route: transient Slack API errors fail closed and are NOT cached, so recovery succeeds immediately", async () => {
  const transientErrors = [
    Object.assign(new Error("ratelimited"), { code: "slack_webapi_rate_limited_error", data: { ok: false, error: "ratelimited" } }),
    Object.assign(new Error("HTTP 503"), { code: "slack_webapi_http_error", statusCode: 503 }),
    new Error("ECONNRESET"),
    { ok: false, error: "internal_error" },
  ];

  for (const failure of transientErrors) {
    let fail = true;
    const calls = [];
    const bot = {
      calls,
      conversations: {
        history: async ({ channel }) => {
          calls.push(`history:${channel}`);
          if (fail) {
            if (failure instanceof Error) throw failure;
            return failure;
          }
          return { ok: true, messages: [] };
        },
      },
    };
    const identities = new SlackUserIdentities({ identities: [], botClient: bot, createClient: () => fakeClient(), logger: quiet });
    await identities.start();

    const event = { channel_type: "im", channel: "D_BOT", user: "U_REQ" };
    // First attempt fails closed (ignored) and is NOT cached.
    assert.equal((await identities.route(event)).kind, "ignore");
    assert.equal((await identities.route(event)).kind, "ignore");
    assert.deepEqual(calls, ["history:D_BOT", "history:D_BOT"]);

    // Once Slack recovers, the very next message re-checks, succeeds, and caches.
    fail = false;
    assert.deepEqual(await identities.route(event), { kind: "bot" });
    assert.deepEqual(await identities.route(event), { kind: "bot" });
    assert.deepEqual(calls, ["history:D_BOT", "history:D_BOT", "history:D_BOT"]);
  }

  // Missing client also fails closed and never caches.
  const noClient = new SlackUserIdentities({ identities: [], botClient: null, createClient: () => fakeClient(), logger: quiet });
  await noClient.start();
  assert.equal((await noClient.route({ channel_type: "im", channel: "D_BOT", user: "U_REQ" })).kind, "ignore");
  assert.deepEqual(await noClient.route({ channel_type: "im", channel: "D_BOT", user: "U_REQ" }, { botClient: fakeClient({ readable: ["D_BOT"] }) }), { kind: "bot" });
});

test("route: transient bot error with active identities does not poison cache for bot DM", async () => {
  let failBot = true;
  const botCalls = [];
  const bot = {
    calls: botCalls,
    conversations: {
      history: async ({ channel }) => {
        botCalls.push(`history:${channel}`);
        if (failBot) throw Object.assign(new Error("service_unavailable"), { data: { ok: false, error: "service_unavailable" } });
        return { ok: true, messages: [] };
      },
    },
    users: { info: async () => ({ ok: true, user: { id: "U_REQ" } }) },
  };
  const { identities } = await makeIdentities({ bot, helperReadable: ["D_HELPER"] });

  const botDm = { channel_type: "im", channel: "D_BOT", user: "U_REQ" };
  assert.equal((await identities.route(botDm)).kind, "ignore");
  failBot = false;
  assert.deepEqual(await identities.route(botDm), { kind: "bot" });
  assert.deepEqual(botCalls, ["history:D_BOT", "history:D_BOT"]);
});

test("route: channel messages without an identity mention stay on the bot, with no API call", async () => {
  const { identities, bot, helper } = await makeIdentities();
  const calls = helper.calls.length;
  assert.deepEqual(await identities.route({ channel_type: "channel", channel: "C_TEST_001", user: "U_REQ", text: "hello" }), { kind: "bot" });
  assert.deepEqual(await identities.route({ channel_type: "channel", channel: "C_TEST_001", user: "U_REQ", text: "<@U_BOT> hello" }), { kind: "bot" });
  assert.deepEqual(await identities.route({ channel_type: "group", channel: "C_TEST_002", user: "U_REQ", text: "<@U_OTHER> hello" }), { kind: "bot" });
  assert.deepEqual(bot.calls, []);
  assert.equal(helper.calls.length, calls);
});

test("route: a channel message that mentions the identity runs as the identity", async () => {
  const { identities, bot } = await makeIdentities();
  for (const channel_type of ["channel", "group"]) {
    const route = await identities.route({ channel_type, channel: "C_TEST_001", user: "U_REQ", thread_ts: "1.000", text: "<@U_HELPER> what did I do today?" });
    assert.equal(route.kind, "identity");
    assert.equal(route.identity.userId, "U_HELPER");
  }
  assert.deepEqual(bot.calls, []);
});

test("route: in channels the bot wins when both are mentioned, and the identity's own messages stay on the bot", async () => {
  const { identities } = await makeIdentities();
  assert.deepEqual(await identities.route({ channel_type: "channel", channel: "C_TEST_001", user: "U_REQ", text: "<@U_HELPER> <@U_BOT> hi" }), { kind: "bot" });
  assert.deepEqual(await identities.route({ channel_type: "channel", channel: "C_TEST_001", user: "U_HELPER", text: "<@U_HELPER> note to self" }), { kind: "bot" });
});

test("route: the bot's own DM stays on the bot, checked once per channel", async () => {
  const { identities, bot, helper } = await makeIdentities();
  const event = { channel_type: "im", channel: "D_BOT", user: "U_REQ" };
  assert.deepEqual(await identities.route(event), { kind: "bot" });
  assert.deepEqual(await identities.route(event), { kind: "bot" });
  assert.deepEqual(bot.calls, ["history:D_BOT"]);
  assert.deepEqual(helper.calls, []);
});

test("route: a DM to the identity runs as the identity", async () => {
  const { identities } = await makeIdentities();
  const route = await identities.route({ channel_type: "im", channel: "D_HELPER", user: "U_REQ" });
  assert.equal(route.kind, "identity");
  assert.equal(route.identity.userId, "U_HELPER");
  assert.equal(route.identity.token, "xoxp-helper");
});

test("route: the identity's own messages never start a turn", async () => {
  const { identities } = await makeIdentities();
  const route = await identities.route({ channel_type: "im", channel: "D_HELPER", user: "U_HELPER" });
  assert.equal(route.kind, "ignore");
});

test("route: a DM of neither the bot nor an identity is ignored, and re-checked after the TTL", async () => {
  let clock = 0;
  const { identities, bot } = await makeIdentities({ now: () => clock });
  const event = { channel_type: "im", channel: "D_OTHER_PEOPLE", user: "U_REQ" };
  assert.equal((await identities.route(event)).kind, "ignore");
  assert.equal((await identities.route(event)).kind, "ignore");
  assert.deepEqual(bot.calls, ["history:D_OTHER_PEOPLE"]);
  clock = 11 * 60 * 1000;
  assert.equal((await identities.route(event)).kind, "ignore");
  assert.deepEqual(bot.calls, ["history:D_OTHER_PEOPLE", "history:D_OTHER_PEOPLE"]);
});

test("turnClient: user lookups go through the bot, everything else through the identity", async () => {
  const identity = fakeClient({ readable: ["D_HELPER"] });
  const bot = fakeClient();
  bot.users = { info: async () => ({ ok: true, user: { id: "U_REQ", real_name: "from-bot" } }) };
  const client = turnClient(identity, bot);
  assert.equal((await client.users.info({ user: "U_REQ" })).user.real_name, "from-bot");
  await client.chat.postMessage({ channel: "D_HELPER", text: "hi" });
  assert.deepEqual(identity.calls, ["post:D_HELPER"]);
});

function workspaceWith(route) {
  const workspace = new SlackWorkspaceClient({
    deployment: {},
    workspace: "test-workspace",
    botToken: "xoxb-test",
    appToken: "xapp-test",
    logger: quiet,
  });
  workspace.userIdentities = { route: async () => route };
  const calls = [];
  workspace.processMessage = async (args) => { calls.push(args); };
  return { workspace, calls };
}

test("onMessage: an identity DM is processed with the identity's client and reply path", async () => {
  const helper = fakeClient();
  const identity = { userId: "U_HELPER", name: "Helper", token: "xoxp-helper", client: helper };
  const { workspace, calls } = workspaceWith({ kind: "identity", identity });
  const botClient = fakeClient();
  const event = { channel_type: "im", channel: "D_HELPER", user: "U_REQ", ts: "1.000", text: "hello" };
  await workspace.onMessage({ event, client: botClient, say: async () => { throw new Error("bot say must not be used"); } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].client, helper);
  assert.equal(calls[0].identity, identity);
  await calls[0].say({ text: "reply", thread_ts: "1.000" });
  assert.deepEqual(helper.calls, ["post:D_HELPER"]);
  assert.deepEqual(botClient.calls, []);
});

test("onMessage: ignored events never reach processMessage; bot events are unchanged", async () => {
  const ignored = workspaceWith({ kind: "ignore", reason: "test" });
  await ignored.workspace.onMessage({ event: { channel: "D_X", ts: "1.0" }, client: fakeClient(), say: async () => {} });
  assert.equal(ignored.calls.length, 0);

  const bot = workspaceWith({ kind: "bot" });
  const client = fakeClient();
  const say = async () => {};
  await bot.workspace.onMessage({ event: { channel: "D_BOT", ts: "1.0" }, client, say });
  assert.equal(bot.calls.length, 1);
  assert.equal(bot.calls[0].client, client);
  assert.equal(bot.calls[0].say, say);
  assert.equal(bot.calls[0].identity, undefined);
});

test("processMessage: an identity DM never enters the live-session bridge; the bot's DM still does", async () => {
  const bridgeCalls = [];
  const sessionBridge = { routeInbound: async () => { bridgeCalls.push("routeInbound"); return { handled: true }; } };
  const workspace = new SlackWorkspaceClient({
    deployment: {},
    workspace: "test-workspace",
    botToken: "xoxb-test",
    appToken: "xapp-test",
    sessionBridge,
    logger: quiet,
  });
  workspace.workspaceId = "T_TEST_001";
  workspace.botUserId = "U_BOT";
  const event = { channel_type: "im", channel: "D_HELPER", user: "U_REQ", ts: "1700000000.000100", text: "session list" };
  const identity = { userId: "U_HELPER", name: "Helper", token: "xoxp-helper", client: fakeClient() };
  // The identity turn continues past the bridge into the normal path, which this
  // bare fixture cannot finish; only the bridge call matters here.
  await workspace.processMessage({ event, client: identity.client, say: async () => {}, forceReply: false, identity }).catch(() => {});
  assert.deepEqual(bridgeCalls, []);
  await workspace.processMessage({ event: { ...event, channel: "D_BOT" }, client: fakeClient(), say: async () => {}, forceReply: false });
  assert.deepEqual(bridgeCalls, ["routeInbound"]);
});

test("prompt: Current Context names the identity only when replying as one", () => {
  const base = { platform: "slack", permissionLevel: "admin", userName: "Requester", workspace: "test-workspace" };
  const args = { config: { identity: { assistant_name: "Assistant" }, deployment: { name: "test" } }, profile: null, memories: [], history: [] };
  const as = buildSystemPromptParts({ ...args, context: { ...base, replyingAs: { userId: "U_HELPER", name: "Helper" } } }).dynamic;
  assert.ok(as.includes("- Replying as: Helper"));
  const plain = buildSystemPromptParts({ ...args, context: base }).dynamic;
  assert.ok(!plain.includes("Replying as"));
});

test("onMessage: DM membership guard runs unconditionally even with 0 identities, before start(), or if userIdentities is null", async () => {
  const ws = new SlackWorkspaceClient({
    deployment: {},
    workspace: "test-workspace",
    botToken: "xoxb-test",
    appToken: "xapp-test",
    logger: quiet,
  });
  const processed = [];
  ws.processMessage = async (args) => { processed.push(args.event); };

  const botClient = fakeClient({ readable: ["D_BOT"] });
  const say = async () => {};

  // Non-bot DM events (plain message, file_share, message_changed, message_deleted, thread reply) are all dropped.
  for (const event of [
    { channel_type: "im", channel: "D_OTHER", user: "U_REQ", ts: "1.0", text: "secret" },
    { channel_type: "im", channel: "D_OTHER", user: "U_REQ", ts: "1.1", subtype: "file_share", files: [{ id: "F1", name: "doc.pdf" }] },
    { channel_type: "im", channel: "D_OTHER", ts: "1.2", subtype: "message_changed", message: { user: "U_REQ", text: "edited" } },
    { channel_type: "im", channel: "D_OTHER", ts: "1.3", subtype: "message_deleted" },
    { channel_type: "im", channel: "D_OTHER", user: "U_REQ", ts: "1.4", thread_ts: "1.0", text: "thread reply" },
    { channel: "D_OTHER_NO_TYPE", user: "U_REQ", ts: "1.5", text: "missing channel_type" },
  ]) {
    await ws.onMessage({ event, client: botClient, say });
  }
  assert.equal(processed.length, 0);

  // Real bot DM passes through and caches membership.
  await ws.onMessage({ event: { channel_type: "im", channel: "D_BOT", user: "U_REQ", ts: "2.0", text: "hi bot" }, client: botClient, say });
  await ws.onMessage({ event: { channel_type: "im", channel: "D_BOT", user: "U_REQ", ts: "2.1", text: "again" }, client: botClient, say });
  assert.equal(processed.length, 2);
  assert.deepEqual(botClient.calls.filter((c) => c === "history:D_BOT"), ["history:D_BOT"]);

  // Even if userIdentities is explicitly cleared to null, DMs still fail closed.
  ws.userIdentities = null;
  await ws.onMessage({ event: { channel_type: "im", channel: "D_OTHER", user: "U_REQ", ts: "3.0", text: "secret" }, client: botClient, say });
  await ws.onMessage({ event: { channel_type: "im", channel: "D_BOT", user: "U_REQ", ts: "3.1", text: "hi" }, client: null, say });
  assert.equal(processed.length, 2);
  await ws.onMessage({ event: { channel_type: "im", channel: "D_BOT", user: "U_REQ", ts: "3.2", text: "hi" }, client: botClient, say });
  assert.equal(processed.length, 3);
});

test("onReactionAdded and handleConfiguredReactionTrigger: non-bot DM reactions are dropped before observers or triggers", async () => {
  const observerCalls = [];
  const processed = [];
  const ws = new SlackWorkspaceClient({
    deployment: {
      reactions: {
        triggers: [{
          name: "always-match-emoji",
          emojis: ["red_circle"],
          prompt: "feedback from {user}",
        }],
      },
    },
    workspace: "test-workspace",
    botToken: "xoxb-test",
    appToken: "xapp-test",
    logger: quiet,
  });
  ws.botUserId = "U_BOT";
  ws.observers = [{
    name: "probe",
    onReaction: async ({ event }) => { observerCalls.push(event); return false; },
  }];
  ws.processMessage = async (args) => { processed.push(args.event); };

  const botClient = fakeClient({ readable: ["D_BOT"] });
  botClient.reactions = {
    get: async ({ channel, timestamp }) => {
      if (channel === "D_BOT") return { message: { ts: timestamp, text: "hello" } };
      throw Object.assign(new Error("channel_not_found"), { data: { ok: false, error: "channel_not_found" } });
    },
  };

  // Reaction in a private person-to-person DM must be dropped before observers and triggers.
  const privateReaction = {
    user: "U_REQ",
    reaction: "red_circle",
    event_ts: "200.0",
    item: { type: "message", channel: "D_OTHER_PEOPLE", ts: "100.0" },
  };
  await ws.onReactionAdded({ event: privateReaction, client: botClient });
  assert.equal(observerCalls.length, 0);
  assert.equal(processed.length, 0);

  // Direct call to handleConfiguredReactionTrigger on a non-bot DM is also blocked.
  assert.equal(await ws.handleConfiguredReactionTrigger({ event: privateReaction, client: botClient }), false);
  assert.equal(processed.length, 0);

  // Reaction in a real bot DM is allowed (and tags channel_type: "im").
  const botDmReaction = {
    user: "U_REQ",
    reaction: "red_circle",
    event_ts: "201.0",
    item: { type: "message", channel: "D_BOT", ts: "101.0" },
  };
  await ws.onReactionAdded({ event: botDmReaction, client: botClient });
  assert.equal(observerCalls.length, 1);
  assert.equal(processed.length, 1);
  assert.equal(processed[0].channel, "D_BOT");
  assert.equal(processed[0].channel_type, "im");
  // Membership check for D_BOT was cached and only called once.
  assert.deepEqual(botClient.calls.filter((c) => c === "history:D_BOT"), ["history:D_BOT"]);
});

test("onReactionAdded: identity-owned DM reaction is ignored by bot handlers, and transient errors fail closed without caching", async () => {
  let failBot = true;
  const botCalls = [];
  const botClient = {
    calls: botCalls,
    conversations: {
      history: async ({ channel }) => {
        botCalls.push(`history:${channel}`);
        if (failBot) throw new Error("ETIMEDOUT");
        if (channel === "D_BOT") return { ok: true, messages: [] };
        throw Object.assign(new Error("channel_not_found"), { data: { ok: false, error: "channel_not_found" } });
      },
    },
    reactions: { get: async ({ timestamp }) => ({ message: { ts: timestamp, text: "hi" } }) },
    users: { info: async () => ({ ok: true, user: { id: "U_REQ", real_name: "Req" } }) },
  };
  const { identities } = await makeIdentities({ bot: botClient, helperReadable: ["D_HELPER"] });

  const processed = [];
  const ws = new SlackWorkspaceClient({
    deployment: {
      reactions: {
        triggers: [{ name: "t", emojis: ["red_circle"], prompt: "go" }],
      },
    },
    workspace: "test-workspace",
    botToken: "xoxb-test",
    appToken: "xapp-test",
    logger: quiet,
  });
  ws.botUserId = "U_BOT";
  ws.userIdentities = identities;
  ws.processMessage = async (args) => { processed.push(args.event); };

  // Transient error on D_BOT fails closed and is NOT cached.
  await ws.onReactionAdded({
    event: { user: "U_REQ", reaction: "red_circle", event_ts: "1.0", item: { channel: "D_BOT", ts: "0.5" } },
    client: botClient,
  });
  assert.equal(processed.length, 0);

  // Recovery succeeds on the very next reaction.
  failBot = false;
  await ws.onReactionAdded({
    event: { user: "U_REQ", reaction: "red_circle", event_ts: "2.0", item: { channel: "D_BOT", ts: "0.6" } },
    client: botClient,
  });
  assert.equal(processed.length, 1);

  // Identity-owned DM (D_HELPER) is not a bot DM, so bot reaction handler drops it.
  await ws.onReactionAdded({
    event: { user: "U_REQ", reaction: "red_circle", event_ts: "3.0", item: { channel: "D_HELPER", ts: "0.7" } },
    client: botClient,
  });
  assert.equal(processed.length, 1);
});

test("route: persistent auth/scope errors (missing_scope, invalid_auth) log warn with code, fail closed, and back off for 60s before retrying", async () => {
  for (const errorCode of ["missing_scope", "invalid_auth", "token_revoked", "account_inactive"]) {
    let clock = 1000;
    let fail = true;
    const calls = [];
    const warns = [];
    const bot = {
      conversations: {
        history: async ({ channel }) => {
          calls.push(`history:${channel}`);
          if (fail) {
            throw Object.assign(new Error(`An API error occurred: ${errorCode}`), { data: { ok: false, error: errorCode } });
          }
          return { ok: true, messages: [] };
        },
      },
    };
    const identities = new SlackUserIdentities({
      identities: [],
      botClient: bot,
      createClient: () => fakeClient(),
      workspace: "test-workspace",
      logger: { log() {}, warn: (msg) => warns.push(msg), error() {} },
      now: () => clock,
    });
    await identities.start();

    const event = { channel_type: "im", channel: "D_BOT", user: "U_REQ" };
    assert.equal((await identities.route(event)).kind, "ignore");
    assert.equal(warns.length, 1);
    assert.match(warns[0], new RegExp(`actor=bot.*channel=D_BOT.*error=${errorCode}`));

    // Immediate repeats within 60s hit the short fail-closed backoff (no extra Slack API calls or log spam).
    clock += 30 * 1000;
    assert.equal((await identities.route(event)).kind, "ignore");
    assert.equal((await identities.route(event)).kind, "ignore");
    assert.deepEqual(calls, ["history:D_BOT"]);
    assert.equal(warns.length, 1);

    // After 60s backoff expires, retries automatically; still throttled on warn within 5 min if still failing.
    clock += 31 * 1000;
    assert.equal((await identities.route(event)).kind, "ignore");
    assert.deepEqual(calls, ["history:D_BOT", "history:D_BOT"]);
    assert.equal(warns.length, 1);

    // After 5 min log throttle window + 60s backoff, warn logs again.
    clock += 6 * 60 * 1000;
    assert.equal((await identities.route(event)).kind, "ignore");
    assert.deepEqual(calls, ["history:D_BOT", "history:D_BOT", "history:D_BOT"]);
    assert.equal(warns.length, 2);

    // Once token/scope is fixed and backoff expires, succeeds and caches.
    fail = false;
    clock += 61 * 1000;
    assert.deepEqual(await identities.route(event), { kind: "bot" });
    assert.deepEqual(await identities.route(event), { kind: "bot" });
    assert.deepEqual(calls, ["history:D_BOT", "history:D_BOT", "history:D_BOT", "history:D_BOT"]);
  }
});

test("route: concurrent burst of 3 messages for the same uncached DM channel coalesces to 1 conversations.history call", async () => {
  // Member case: 3 concurrent messages to D_BOT share 1 in-flight API call and all resolve to bot.
  {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const calls = [];
    const bot = {
      conversations: {
        history: async ({ channel }) => {
          calls.push(`history:${channel}`);
          await gate;
          return { ok: true, messages: [] };
        },
      },
    };
    const identities = new SlackUserIdentities({ identities: [], botClient: bot, createClient: () => fakeClient(), logger: quiet });
    await identities.start();

    const p1 = identities.route({ channel_type: "im", channel: "D_BURST_BOT", user: "U_REQ", ts: "1.0" });
    const p2 = identities.route({ channel_type: "im", channel: "D_BURST_BOT", user: "U_REQ", ts: "1.1" });
    const p3 = identities.route({ channel_type: "im", channel: "D_BURST_BOT", user: "U_REQ", ts: "1.2" });
    release();
    const results = await Promise.all([p1, p2, p3]);
    assert.deepEqual(results, [{ kind: "bot" }, { kind: "bot" }, { kind: "bot" }]);
    assert.deepEqual(calls, ["history:D_BURST_BOT"]);
    assert.equal(identities.inflight.size, 0);
  }

  // Non-member case: 3 concurrent messages to D_OTHER share 1 in-flight API call and all resolve to ignore.
  {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const calls = [];
    const bot = {
      conversations: {
        history: async ({ channel }) => {
          calls.push(`history:${channel}`);
          await gate;
          throw Object.assign(new Error("An API error occurred: channel_not_found"), { data: { ok: false, error: "channel_not_found" } });
        },
      },
    };
    const identities = new SlackUserIdentities({ identities: [], botClient: bot, createClient: () => fakeClient(), logger: quiet });
    await identities.start();

    const p1 = identities.route({ channel_type: "im", channel: "D_BURST_OTHER", user: "U_REQ", ts: "2.0" });
    const p2 = identities.route({ channel_type: "im", channel: "D_BURST_OTHER", user: "U_REQ", ts: "2.1" });
    const p3 = identities.route({ channel_type: "im", channel: "D_BURST_OTHER", user: "U_REQ", ts: "2.2" });
    release();
    const results = await Promise.all([p1, p2, p3]);
    assert.deepEqual(results.map((r) => r.kind), ["ignore", "ignore", "ignore"]);
    assert.deepEqual(calls, ["history:D_BURST_OTHER"]);
    assert.equal(identities.inflight.size, 0);
  }
});

test("SlackWorkspaceClient constructor wires custom logger into pre-start userIdentities", async () => {
  const warns = [];
  const ws = new SlackWorkspaceClient({
    deployment: {},
    workspace: "test-workspace",
    botToken: "xoxb-test",
    appToken: "xapp-test",
    logger: { log() {}, warn: (msg) => warns.push(msg), error() {} },
  });
  ws.processMessage = async () => { throw new Error("must not process failed membership check"); };
  const failingClient = {
    conversations: {
      history: async () => {
        throw Object.assign(new Error("missing_scope"), { data: { ok: false, error: "missing_scope" } });
      },
    },
  };
  await ws.onMessage({ event: { channel_type: "im", channel: "D_PRE_START", user: "U_REQ", ts: "1.0", text: "hi" }, client: failingClient, say: async () => {} });
  assert.equal(warns.length, 1);
  assert.match(warns[0], /error=missing_scope/);
});
