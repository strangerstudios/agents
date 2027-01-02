import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import Database from "better-sqlite3";
import { DiscordClient } from "../src/platforms/discord/client.js";
import { DiscordThreadWatcher } from "../src/platforms/discord/thread-watcher.js";
import { getWatchedThread, registerWatchedThread } from "../src/history/store.js";

const BOT = "900";
const HUMAN = "901";
const THREAD = "100";

function setup(t, { admin = true, canUpload = false, failDelivery = false, failProgress = false, failErrorEdit = false, answer } = {}) {
  const dir = mkdtempSync(fileURLToPath(new URL("discord-client-", import.meta.url)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "history.db");
  const path = join(dir, "report.txt");
  writeFileSync(path, "example report");
  const calls = { sent: [], turns: [], registered: [], logs: [], errors: [], edits: [], deletes: 0 };
  const placeholder = {
    id: "109",
    async edit(payload) {
      calls.edits.push(payload);
      if (failDelivery && (failErrorEdit || !payload.content.startsWith("⚠️"))) throw new Error("edit failed");
    },
    async delete() { calls.deletes++; },
  };
  const channel = {
    id: THREAD,
    name: "Example thread",
    parent: { id: "99", name: "general" },
    isThread() { return true; },
    messages: { async fetch() { return new Map(); } },
    async sendTyping() {},
    async send(payload) {
      calls.sent.push(payload);
      if (calls.sent.length === 1) {
        if (failProgress) throw new Error("progress failed");
        return placeholder;
      }
      if (failDelivery) throw new Error("send failed");
      return { id: String(109 + calls.sent.length) };
    },
  };
  const client = new DiscordClient({
    deployment: { uploads: { allowed_roots: [dir] }, history: { db_path: dbPath }, profiles: { defaults: { chat: { can_upload_files: canUpload } } } },
    adminId: admin ? HUMAN : "999",
    logger: { log(line) { calls.logs.push(line); }, warn() {}, error(line) { calls.errors.push(line); } },
    turnHandler: async (args) => {
      calls.turns.push(args);
      return { text: answer ?? `Example answer [UPLOAD:${path}]`, toolsUsed: [] };
    },
  });
  client.botUserId = BOT;
  client.threadWatcher = { registerThread(args) { calls.registered.push(args); } };
  const message = {
    id: "102", guildId: "acme", channelId: THREAD, channel,
    author: { id: HUMAN, username: "Example User" }, content: `<@${BOT}> please help`,
    attachments: new Map(), mentions: { users: new Map([[BOT, { username: "Assistant" }]]) },
  };
  const readHistory = () => {
    const db = new Database(dbPath, { readonly: true });
    try {
      return { messages: db.prepare("SELECT * FROM messages").all(), sessions: db.prepare("SELECT * FROM conversation_sessions").all() };
    } finally { db.close(); }
  };
  return { client, message, calls, path, readHistory };
}

test("direct Discord context keeps the thread ID for both channelId and threadId", async (t) => {
  const { client, message, calls } = setup(t);
  await client.processMessage(message);
  assert.equal(calls.turns[0].context.channelId, THREAD);
  assert.equal(calls.turns[0].context.threadId, THREAD);
  assert.equal(calls.turns[0].context.channelName, "Example thread");
});

test("direct progress sends, progress edits, and interim edits suppress mentions", async (t) => {
  const { client, message, calls } = setup(t);
  const send = message.channel.send;
  message.channel.send = async (payload) => {
    const sent = await send(payload);
    return calls.sent.length === 1 ? sent : { ...sent, async edit() {}, async delete() {} };
  };
  client.turnHandler = async ({ onToolEvent, onInterim }) => {
    await onToolEvent({ name: "example_tool", phase: "start" });
    await onInterim("Ask @everyone <@901>");
    return { text: "Answer", toolsUsed: [] };
  };
  await client.processMessage(message);
  assert.equal(calls.sent[0].content, "💭 Thinking…");
  assert.equal(calls.sent[1].content, "💭 Thinking…");
  for (const payload of [...calls.sent.slice(0, 2), ...calls.edits]) {
    assert.deepEqual(payload.allowedMentions, { parse: [], repliedUser: false });
  }
  assert.equal(calls.edits.length, 2);
  assert.match(calls.edits[1].content, /@everyone <@901>/);
});

test("direct and watched turns share one session and replace the legacy watch row", async (t) => {
  t.mock.method(globalThis, "setTimeout", () => ({ unref() {} }));
  const { client, message, calls, readHistory } = setup(t, { answer: "Example answer" });
  const dbPath = client.deployment.history.db_path;
  const watcher = new DiscordThreadWatcher({
    deployment: client.deployment,
    discordClient: { channels: { async fetch() { return message.channel; } } },
    botUserId: BOT,
    logger: { log() {}, warn() {}, error(...errors) { assert.fail(errors.join(" ")); } },
    responseDecider: async () => ({ respond: true }),
    turnHandler: client.turnHandler,
  });
  client.threadWatcher = watcher;
  registerWatchedThread({ dbPath, threadTs: THREAD, channelId: THREAD, workspace: "acme", lastBotMessageTs: "101" });
  await client.processMessage(message);
  const thread = getWatchedThread({ dbPath, threadTs: THREAD, channelId: "99" });
  assert.ok(thread);
  assert.equal(getWatchedThread({ dbPath, threadTs: THREAD, channelId: THREAD }), undefined);
  const db = new Database(dbPath, { readonly: true });
  try {
    assert.deepEqual(db.prepare("SELECT channel_id FROM watched_threads WHERE thread_ts = ?").all(THREAD), [{ channel_id: "99" }]);
  } finally { db.close(); }
  const ordered = [message, {
    id: "111", author: { id: BOT, bot: true }, content: "Example answer", attachments: new Map(),
  }, {
    id: "112", author: { id: HUMAN, username: "Example User" }, content: "Please continue", attachments: new Map(),
  }];
  message.channel.messages.fetch = async ({ before, after } = {}) => new Map(ordered
    .filter((msg) => (!before || BigInt(msg.id) < BigInt(before)) && (!after || BigInt(msg.id) > BigInt(after)))
    .map((msg) => [msg.id, msg]));
  const send = message.channel.send;
  message.channel.send = async (payload) => ({ ...await send(payload), async edit() {}, async delete() {} });
  await watcher.checkThread(thread);
  assert.equal(calls.turns.length, 2);
  assert.equal(calls.turns[1].context.channelId, "99");
  assert.equal(calls.turns[1].context.channelName, "general");
  assert.equal(calls.turns[1].context.threadId, THREAD);
  assert.equal(calls.turns[1].context.sessionId, calls.turns[0].context.sessionId);
  assert.equal(calls.turns[1].context.conversationKey, calls.turns[0].context.conversationKey);
  const history = readHistory();
  assert.equal(history.sessions.length, 1);
  assert.equal(history.sessions[0].conversation_key, `discord:acme:${THREAD}:${THREAD}`);
  assert.equal(history.sessions[0].channel_name, "Example thread");
  assert.equal(history.sessions[0].message_count, 4);
  assert.ok(history.messages.some((msg) => msg.content === "Please continue"));
  assert.ok(history.messages.every((msg) => msg.channel_id === THREAD && msg.channel_name === "Example thread"));
});

for (const { shape, parent, expected } of [
  { shape: "parentId", parent: { parentId: "98", parent: { id: "99" } }, expected: "98" },
  { shape: "parent.id", parent: { parent: { id: "99" } }, expected: "99" },
  { shape: "no parent", parent: { parent: null }, expected: THREAD },
]) {
  test(`watched thread registration resolves the parent ID (${shape})`, async (t) => {
    const { client, message, calls } = setup(t);
    Object.assign(message.channel, parent);
    await client.processMessage(message);
    assert.deepEqual(calls.registered, [{
      threadId: THREAD,
      channelId: expected,
      workspace: "acme",
      botMessageId: "111",
    }]);
    assert.equal(calls.turns[0].context.channelId, THREAD);
    assert.equal(calls.turns[0].context.threadId, THREAD);
  });
}

for (const options of [{ admin: false }, { admin: true }, { admin: false, canUpload: true }]) {
  test(`direct chat uploads require admin or profile grant ${JSON.stringify(options)}`, async (t) => {
    const { client, message, calls, path } = setup(t, options);
    await client.processMessage(message);
    const permitted = options.admin || options.canUpload;
    const uploads = calls.sent.filter((payload) => payload.files);
    assert.equal(uploads.length, permitted ? 1 : 0);
    if (permitted) assert.equal(uploads[0].files[0].attachment.uploadPath, path);
    assert.doesNotMatch(calls.sent[1].content, /UPLOAD/);
    assert.equal(calls.logs.filter((line) => line === "[agents-gateway] discord upload skipped for non-elevated requester: 1 path(s)").length, permitted ? 0 : 1);
  });
}

test("failed direct delivery skips uploads, assistant history, activity, and watcher registration", async (t) => {
  const { client, message, calls, readHistory } = setup(t, { failDelivery: true });
  await client.processMessage(message);
  assert.equal(calls.sent.filter((payload) => payload.files).length, 0);
  assert.deepEqual(calls.registered, []);
  assert.ok(calls.errors.some((line) => line.includes("reply delivery failed")));
  const history = readHistory();
  assert.equal(history.messages.length, 1);
  assert.equal(history.messages[0].role, "user");
  assert.equal(history.sessions[0].message_count, 0);
});

test("direct delivery passes the requester when progress could not send", async (t) => {
  const { client, message, calls } = setup(t, { failProgress: true });
  await client.processMessage(message);
  assert.deepEqual(calls.sent[1].allowedMentions, { parse: [], users: [HUMAN], repliedUser: false });
});

for (const failErrorEdit of [false, true]) {
  test(`failed direct delivery replaces progress with a warning or deletes it (${failErrorEdit})`, async (t) => {
    const { client, message, calls } = setup(t, { failDelivery: true, failErrorEdit });
    await client.processMessage(message);
    assert.deepEqual(calls.edits.at(-1), {
      content: "⚠️ I couldn't post my reply here. Please try again.",
      allowedMentions: { parse: [], repliedUser: false },
    });
    assert.equal(calls.deletes, failErrorEdit ? 1 : 0);
  });
}

test("direct partial delivery records incomplete metadata and still registers the watcher", async (t) => {
  const { client, message, calls, readHistory } = setup(t, { answer: "a".repeat(5000) });
  const send = message.channel.send;
  message.channel.send = async (payload) => {
    if (calls.sent.length === 2) {
      calls.sent.push(payload);
      throw new Error("second reply rejected");
    }
    return send(payload);
  };
  await client.processMessage(message);
  const assistant = readHistory().messages.find((msg) => msg.role === "assistant");
  assert.equal(JSON.parse(assistant.metadata).deliveryIncomplete, true);
  assert.equal(assistant.content, "a".repeat(5000));
  assert.equal(readHistory().sessions[0].message_count, 2);
  assert.equal(calls.registered.length, 1);
  assert.equal(calls.sent.length, 4);
  assert.ok(calls.errors.some((line) => line.includes("delivery incomplete")));
});

test("message updates remove bot mentions and resolve user, role, and channel mentions", async (t) => {
  const { client, message, readHistory } = setup(t);
  await client.processMessage(message);
  const assistant = readHistory().messages.find((msg) => msg.role === "assistant");
  await client.handleMessageUpdate({
    id: assistant.platform_message_id,
    author: { id: BOT, bot: true },
    content: `<@${BOT}> ask <@902> and <@&903> in <#904>`,
    mentions: {
      users: new Map([["902", { username: "Example Colleague" }]]),
      roles: new Map([["903", { name: "Reviewers" }]]),
      channels: new Map([["904", { name: "general" }]]),
    },
  });
  assert.equal(readHistory().messages.find((msg) => msg.id === assistant.id).content, "ask @Example Colleague (902) and @Reviewers in #general");
});

test("direct uploads honor the deployment allowlist", async (t) => {
  const { client, message, calls } = setup(t);
  client.deployment.uploads.allowed_roots = [];
  await client.processMessage(message);
  assert.equal(calls.sent.filter((payload) => payload.files).length, 0);
  assert.match(calls.sent.at(-1).content, /Attachment skipped/);
  assert.deepEqual(calls.sent.at(-1).allowedMentions, { parse: [], repliedUser: false });
});


for (const failProgress of [false, true]) {
  test(`turn-handler error notices suppress mentions (${failProgress ? "send" : "edit"})`, async (t) => {
    const { client, message, calls } = setup(t, { failProgress });
    client.turnHandler = async () => { throw new Error("Request failed for @everyone <@901>"); };
    await client.processMessage(message);
    const notice = failProgress ? calls.sent.at(-1) : calls.edits.at(-1);
    assert.match(notice.content, /⚠️/);
    assert.deepEqual(notice.allowedMentions, { parse: [], repliedUser: false });
    assert.ok(calls.errors.some((line) => line.includes("handleTurn failed")));
  });
}
