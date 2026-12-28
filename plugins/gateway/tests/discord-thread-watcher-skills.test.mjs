import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { buildTranscript } from "../src/runtime/thread-summarizer.js";
import { DiscordThreadWatcher } from "../src/platforms/discord/thread-watcher.js";
import { createDiscordMessenger } from "../src/platforms/discord/messenger.js";
import Database from "better-sqlite3";

// Uploads arrive as fd-backed streams; compare them by the path they were opened from.
const byPath = (payload) => (payload?.files
  ? { ...payload, files: payload.files.map((file) => ({ ...file, attachment: file.attachment?.uploadPath ?? file.attachment })) }
  : payload);
import { getWatchedThread, updateWatchedThread } from "../src/history/store.js";

const BOT = "900";
const HUMAN = "901";
const THREAD = "100";
const PARENT = "99";
const logger = { log() {}, warn() {}, error() {} };

function setup(t, runTurn, { admin = true, canUpload = false } = {}) {
  const dir = mkdtempSync(fileURLToPath(new URL("discord-skills-", import.meta.url)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "history.db");
  const calls = { sent: [], turns: [], channelIds: [], logs: [], errors: [], decisions: 0 };
  const latest = { id: "102", author: { id: HUMAN, username: "Example User" }, content: "Please run the example skill", createdTimestamp: Date.now(), attachments: new Map() };
  const initial = [{ id: "101", author: { id: BOT, bot: true }, content: "How can I help?", attachments: new Map() }, latest];
  const placeholder = { id: "109", deleted: false, edits: [], async delete() { this.deleted = true; }, async edit(text) { this.edits.push(text); } };
  let gateMessages = [];
  let tailFetched = false;
  const channel = {
    id: THREAD,
    name: "Example thread",
    parent: { name: "general" },
    messages: {
      async fetch(args) {
        if (args.after) { tailFetched = true; return new Map(); }
        const messages = args.before ? initial.filter((msg) => BigInt(msg.id) < BigInt(args.before)) : tailFetched ? gateMessages : initial;
        return new Map(messages.map((msg) => [msg.id, msg]));
      },
    },
    async send(payload) {
      calls.sent.push(byPath(payload));
      return calls.sent.length === 1 ? placeholder : { id: String(109 + calls.sent.length) };
    },
  };
  const discordClient = { channels: { async fetch(id) { calls.channelIds.push(id); return channel; } } };
  const messenger = createDiscordMessenger(discordClient, { botUserId: BOT, logger });
  const watcher = new DiscordThreadWatcher({
    deployment: { uploads: { allowed_roots: [dir] }, history: { db_path: dbPath }, platforms: { discord: { admin_id: admin ? HUMAN : "999" } }, profiles: { defaults: { chat: { can_upload_files: canUpload } } } },
    discordClient,
    messenger,
    botUserId: BOT,
    logger: { log(line) { calls.logs.push(line); }, warn() {}, error(line) { calls.errors.push(line); } },
    responseDecider: async () => { calls.decisions += 1; return { respond: true }; },
    turnHandler: async (args) => {
      calls.turns.push(args);
      return runTurn ? runTurn(args) : { silent: true };
    },
  });
  watcher.registerThread({ threadId: THREAD, channelId: PARENT, workspace: "acme", botMessageId: "101" });
  const thread = getWatchedThread({ dbPath, threadTs: THREAD, channelId: PARENT });
  const readThread = () => getWatchedThread({ dbPath, threadTs: THREAD, channelId: PARENT });
  const readHistory = () => {
    const db = new Database(dbPath, { readonly: true });
    try {
      return { messages: db.prepare("SELECT * FROM messages").all(), sessions: db.prepare("SELECT * FROM conversation_sessions").all() };
    } finally { db.close(); }
  };
  return { watcher, thread, readThread, readHistory, messenger, calls, placeholder, latest, channel, dir, setGateMessages(messages) { gateMessages = messages; } };
}

test("watched turns carry user identity and the Discord messenger", async (t) => {
  const { watcher, thread, calls, messenger } = setup(t);
  await watcher.checkThread(thread);
  assert.equal(calls.turns.length, 1);
  assert.equal(calls.turns[0].context.userId, HUMAN);
  assert.equal(calls.turns[0].platformClient, messenger);
  assert.equal(calls.turns[0].context.channelId, thread.channel_id);
  assert.equal(thread.channel_id, PARENT);
  assert.equal(calls.turns[0].context.channelName, "general");
  assert.equal(calls.turns[0].context.threadId, thread.thread_ts);
  assert.deepEqual(calls.channelIds, [thread.thread_ts]);
  assert.equal(calls.turns[0].context.permissionLevel, "admin");
});

test("watched progress sends, progress edits, and error edits suppress mentions", async (t) => {
  const { watcher, thread, calls, placeholder } = setup(t, async ({ onToolEvent }) => {
    await onToolEvent({ name: "example_tool", phase: "start" });
    throw new Error("Request failed for @everyone <@901>");
  });
  await watcher.checkThread(thread);
  assert.equal(calls.sent[0].content, "💭 Thinking…");
  assert.equal(placeholder.edits.length, 2);
  for (const payload of [calls.sent[0], ...placeholder.edits]) {
    assert.deepEqual(payload.allowedMentions, { parse: [], repliedUser: false });
  }
});

test("silent skill output lands in the thread, deletes progress, and keeps watching", async (t) => {
  const { watcher, thread, calls, placeholder, readThread, readHistory } = setup(t, async ({ platformClient, context }) => {
    await platformClient.chat.postMessage({ channel: context.channelId, thread_ts: context.threadId, text: "Skill completed" });
    return { silent: true };
  });
  await watcher.checkThread(thread);
  assert.deepEqual(calls.channelIds, [THREAD, THREAD]);
  assert.deepEqual(calls.sent, [{ content: "💭 Thinking…", allowedMentions: { parse: [], repliedUser: false } }, { content: "Skill completed", allowedMentions: { parse: [], users: [], repliedUser: false } }]);
  const stored = readHistory().messages.filter((message) => message.platform_message_id === "102");
  assert.equal(stored.length, 1);
  assert.equal(stored[0].role, "user");
  assert.equal(stored[0].content, "Please run the example skill");
  assert.equal(stored[0].thread_id, THREAD);
  assert.equal(stored[0].channel_id, THREAD);
  assert.equal(stored[0].channel_name, "Example thread");
  assert.equal(placeholder.deleted, true);
  assert.deepEqual(placeholder.edits, []);
  assert.equal(readThread().status, "active");
  assert.equal(readThread().last_bot_message_ts, "102");
  assert.ok(readThread().next_check_at);
});

test("non-silent turns deliver the final reply and then chat uploads", async (t) => {
  t.mock.method(globalThis, "setTimeout", () => ({ unref() {} }));
  let path;
  const { watcher, thread, calls, placeholder, readThread, dir } = setup(t, async () => ({ text: `Example answer\n[UPLOAD:${path}]`, toolsUsed: [] }));
  path = join(dir, "report.txt");
  writeFileSync(path, "example totals");
  await watcher.checkThread(thread);
  assert.equal(calls.turns.length, 1);
  assert.deepEqual(calls.sent[1], { content: "Example answer", allowedMentions: { parse: [], repliedUser: false } });
  assert.deepEqual(calls.sent[2], { files: [{ attachment: path, name: "report.txt" }], allowedMentions: { parse: [], repliedUser: false } });
  assert.equal(placeholder.deleted, true);
  assert.equal(readThread().status, "active");
  assert.equal(readThread().last_bot_message_ts, "102");
});

test("model text and the relevance gate render third-party mentions", async (t) => {
  let gate;
  const { watcher, thread, calls, latest, setGateMessages } = setup(t, async ({ onBeforePost }) => {
    gate = await onBeforePost();
    return { silent: true };
  });
  const mentions = { users: new Map([["902", { username: "Example Colleague" }]]) };
  latest.content = "Ask <@902> about the totals";
  latest.mentions = mentions;
  setGateMessages([{ id: "103", author: { id: HUMAN, username: "Example User" }, content: `<@${BOT}> please ask <@902>`, mentions }]);
  await watcher.checkThread(thread);
  assert.equal(calls.turns[0].text, "Ask @Example Colleague (902) about the totals");
  assert.deepEqual(gate, [{ user_name: "Example User", content: "please ask @Example Colleague (902)" }]);
});

test("failed intake keeps attachment-only watched messages model-visible", async (t) => {
  const { watcher, thread, calls, latest } = setup(t);
  latest.content = "";
  latest.attachments = { size: 1, values() { throw new Error("intake failed"); } };
  await watcher.checkThread(thread);
  assert.equal(calls.turns.length, 1);
  assert.match(calls.turns[0].text, /file|attachment/i);
  assert.match(calls.turns[0].text, /fail|unable|could not/i);
});

test("transcript entries name mentions while decider entries keep raw tokens", () => {
  const watcher = new DiscordThreadWatcher({ deployment: {}, discordClient: {}, botUserId: BOT, logger });
  const messages = [{
    id: "102",
    author: { id: HUMAN, username: "Example User" },
    content: `<@${BOT}> ask <@902> in <#903>`,
    mentions: {
      users: new Map([["902", { username: "Example Colleague" }]]),
      channels: new Map([["903", { name: "general" }]]),
    },
  }];
  assert.equal(watcher.toEntry(messages[0]).content, messages[0].content);
  const entries = messages.map((message) => watcher.toEntry(message, { normalized: true }));
  assert.equal(entries[0].content, "ask @Example Colleague (902) in #general");
  const transcript = buildTranscript(entries);
  assert.match(transcript, /Example User: ask @Example Colleague \(902\) in #general/);
  assert.doesNotMatch(transcript, /<[@#]/);
});


test("watched turns fall back to the thread name when the parent is unavailable", async (t) => {
  const { watcher, thread, calls, channel } = setup(t);
  channel.parent = null;
  await watcher.checkThread(thread);
  assert.equal(calls.turns[0].context.channelName, "Example thread");
});

for (const canUpload of [false, true]) {
  test(`watched non-admin uploads require a profile grant (${canUpload})`, async (t) => {
    t.mock.method(globalThis, "setTimeout", () => ({ unref() {} }));
    let path;
    const { watcher, thread, calls, dir } = setup(t, async () => ({ text: `Answer [UPLOAD:${path}]`, toolsUsed: [] }), { admin: false, canUpload });
    path = join(dir, "report.txt");
    writeFileSync(path, "example report");
    await watcher.checkThread(thread);
    assert.equal(calls.sent.filter((payload) => payload.files).length, canUpload ? 1 : 0);
    assert.doesNotMatch(calls.sent[1].content, /UPLOAD/);
    assert.equal(calls.logs.filter((line) => line === "[agents-gateway] discord upload skipped for non-elevated requester: 1 path(s)").length, canUpload ? 0 : 1);
  });
}

test("failed watched delivery preserves the cursor and skips uploads, history, and activity", async (t) => {
  let path;
  const { watcher, thread, readThread, readHistory, calls, channel, placeholder, dir } = setup(t, async () => ({ text: `Answer [UPLOAD:${path}]`, toolsUsed: [] }));
  path = join(dir, "report.txt");
  writeFileSync(path, "example report");
  placeholder.edit = async () => { throw new Error("edit failed"); };
  channel.send = async (payload) => {
    calls.sent.push(byPath(payload));
    if (calls.sent.length === 1) return placeholder;
    throw new Error("send failed");
  };
  await watcher.checkThread(thread);
  assert.equal(readThread().status, "active");
  assert.equal(readThread().last_bot_message_ts, thread.last_bot_message_ts);
  assert.ok(readThread().next_check_at);
  assert.equal(calls.sent.filter((payload) => payload.files).length, 0);
  assert.equal(calls.turns.length, 1);
  assert.equal(watcher.pendingDeliveries.get(THREAD).attempts, 1);
  const history = readHistory();
  assert.ok(history.messages.every((message) => message.content !== "Answer" && message.platform_message_id !== "102"));
  assert.equal(history.sessions[0].message_count, 0);
});

test("watched delivery passes the requester when progress could not send", async (t) => {
  t.mock.method(globalThis, "setTimeout", () => ({ unref() {} }));
  const { watcher, thread, calls, channel } = setup(t, async () => ({ text: `Ask <@${HUMAN}> @everyone`, toolsUsed: [] }));
  channel.send = async (payload) => {
    calls.sent.push(byPath(payload));
    if (calls.sent.length === 1) throw new Error("progress failed");
    return { id: "110" };
  };
  await watcher.checkThread(thread);
  assert.deepEqual(calls.sent[1].allowedMentions, { parse: [], users: [HUMAN], repliedUser: false });
});

function injectFailedDelivery(fixture, { progress = true, failDelete = false } = {}) {
  const { channel, placeholder, latest, calls } = fixture;
  let livePlaceholder = false;
  const previous = { id: "101", author: { id: BOT, bot: true }, content: "How can I help?", attachments: new Map() };
  channel.messages.fetch = async (args) => {
    const placeholders = livePlaceholder ? [{ ...placeholder, author: { id: BOT, bot: true }, content: "Thinking…", attachments: new Map() }] : [];
    const messages = args.after ? placeholders : args.before ? [previous] : [previous, latest, ...placeholders];
    return new Map(messages.map((message) => [message.id, message]));
  };
  placeholder.delete = async () => {
    if (failDelete) throw new Error("delete failed");
    placeholder.deleted = true;
    livePlaceholder = false;
  };
  placeholder.edit = async () => { throw new Error("edit failed"); };
  channel.send = async (payload) => {
    calls.sent.push(byPath(payload));
    if (payload.content === "💭 Thinking…" && progress) {
      livePlaceholder = true;
      placeholder.deleted = false;
      return placeholder;
    }
    throw new Error("send failed");
  };
}

test("watched failed delivery deletes progress and retries delivery on the second poll", async (t) => {
  const fixture = setup(t, async () => ({ text: "Answer", toolsUsed: [] }));
  const { watcher, thread, readThread, calls, placeholder } = fixture;
  injectFailedDelivery(fixture);
  thread.started_at = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  await watcher.checkThread(thread);
  assert.equal(placeholder.deleted, true);
  assert.equal(watcher.pendingDeliveries.get(THREAD)?.attempts, 1);
  assert.equal(readThread().check_interval_ms, 5 * 60 * 1000);
  await watcher.checkThread(readThread());
  assert.equal(calls.turns.length, 1);
  assert.equal(calls.decisions, 1);
  assert.equal(calls.sent.filter((payload) => payload.content === "💭 Thinking…").length, 1);
  assert.deepEqual(calls.sent.filter((payload) => payload.content && payload.content !== "💭 Thinking…").map((payload) => payload.content), ["Answer", "Answer", `<@${HUMAN}> Answer`]);
  assert.equal(placeholder.deleted, true);
  assert.equal(watcher.pendingDeliveries.get(THREAD)?.attempts, 2);
  assert.equal(readThread().last_bot_message_ts, "101");
});

test("pending delivery counts fetch errors without discarding or rerunning the turn", async (t) => {
  const fixture = setup(t, async () => ({ text: "Answer", toolsUsed: [] }));
  const { watcher, thread, readThread, calls, channel } = fixture;
  injectFailedDelivery(fixture);
  await watcher.checkThread(thread);
  const pending = watcher.pendingDeliveries.get(THREAD);
  const sends = calls.sent.length;
  channel.messages.fetch = async (args) => {
    assert.deepEqual(args, { after: "102", limit: 30 });
    throw new Error("rate limited");
  };
  await watcher.checkThread(readThread());
  assert.equal(watcher.pendingDeliveries.get(THREAD), pending);
  assert.equal(pending.attempts, 2);
  assert.equal(readThread().status, "active");
  assert.equal(readThread().last_bot_message_ts, "101");
  assert.equal(calls.sent.length, sends);
  assert.equal(calls.turns.length, 1);
  assert.equal(calls.decisions, 1);
});

test("pending delivery redelivers past a leftover bot placeholder", async (t) => {
  t.mock.method(globalThis, "setTimeout", () => ({ unref() {} }));
  const fixture = setup(t, async () => ({ text: "Answer", toolsUsed: [] }));
  const { watcher, thread, readThread, readHistory, calls, channel, placeholder } = fixture;
  injectFailedDelivery(fixture, { failDelete: true });
  await watcher.checkThread(thread);
  const pending = watcher.pendingDeliveries.get(THREAD);
  assert.equal(pending.attempts, 1);
  assert.equal(placeholder.deleted, false);
  const sends = calls.sent.length;
  channel.send = async (payload) => { calls.sent.push(byPath(payload)); return { id: "110" }; };
  await watcher.checkThread(readThread());
  assert.deepEqual(calls.sent.slice(sends).map((payload) => payload.content), pending.messages.map((content, index) => index ? content : `<@${HUMAN}> ${content}`));
  assert.equal(watcher.pendingDeliveries.has(THREAD), false);
  assert.equal(readThread().last_bot_message_ts, "102");
  assert.equal(readHistory().sessions[0].message_count, 2);
  assert.equal(calls.turns.length, 1);
  assert.equal(calls.decisions, 1);
});

for (const progress of [true, false]) {
  test(`third consecutive delivery failure stops watching (${progress ? "with" : "without"} progress)`, async (t) => {
    const fixture = setup(t, async () => ({ text: "Answer", toolsUsed: [] }));
    const { watcher, readThread, calls } = fixture;
    injectFailedDelivery(fixture, { progress });
    for (let index = 0; index < 3; index++) await watcher.checkThread(readThread());
    assert.equal(readThread().status, "stopped");
    assert.equal(calls.turns.length, 1);
    assert.equal(calls.decisions, 1);
    assert.equal(watcher.pendingDeliveries.has(THREAD), false);
    assert.equal(calls.errors.filter((line) => line.includes("stopped watching")).length, 1);
    await watcher.checkAllThreads();
    assert.equal(calls.turns.length, 1);
    assert.equal(calls.errors.filter((line) => line.includes("stopped watching")).length, 1);
  });
}

for (const canUpload of [false, true]) {
  test(`pending delivery retries the same reply and stores the original turn (uploads: ${canUpload})`, async (t) => {
    t.mock.method(globalThis, "setTimeout", () => ({ unref() {} }));
    let path;
    const fixture = setup(t, async () => ({
      text: `${"a".repeat(2400)}\n[UPLOAD:${path}]`, toolsUsed: ["example_tool"],
      model: "example/model", tier: "mid", reason: "example reason", usage: { inputTokens: 10 },
      toolTrace: [{ phase: "result", name: "example_tool", output: "done" }],
    }), { admin: false, canUpload });
    const { watcher, thread, readThread, readHistory, channel, calls, dir } = fixture;
    path = join(dir, "report.txt");
    writeFileSync(path, "example report");
    injectFailedDelivery(fixture);
    await watcher.checkThread(thread);
    const pending = watcher.pendingDeliveries.get(THREAD);
    assert.equal(pending.attempts, 1);
    assert.equal(calls.turns.length, 1);
    assert.equal(readThread().last_bot_message_ts, "101");
    assert.equal(readHistory().sessions[0].message_count, 0);
    const before = calls.sent.length;
    channel.messages.fetch = async (args) => {
      assert.equal(args.after, "102");
      return new Map();
    };
    channel.send = async (payload) => { calls.sent.push(byPath(payload)); return { id: String(110 + calls.sent.length) }; };
    await watcher.checkThread(readThread());
    const sent = calls.sent.slice(before);
    assert.deepEqual(sent.slice(0, pending.messages.length).map((payload) => payload.content), pending.messages.map((content, index) => index ? content : `<@${HUMAN}> ${content}`));
    assert.deepEqual(sent[0].allowedMentions, { parse: [], users: [HUMAN], repliedUser: false });
    assert.equal(sent.filter((payload) => payload.files).length, canUpload ? 1 : 0);
    assert.equal(calls.turns.length, 1);
    assert.equal(calls.decisions, 1);
    assert.equal(watcher.pendingDeliveries.has(THREAD), false);
    assert.equal(readThread().status, "active");
    assert.equal(readThread().last_bot_message_ts, "102");
    assert.ok(readThread().next_check_at);
    const history = readHistory();
    const user = history.messages.find((message) => message.platform_message_id === "102");
    assert.equal(user.content, "Please run the example skill");
    assert.equal(user.user_id, HUMAN);
    const assistant = history.messages.find((message) => message.content === pending.responseText);
    assert.equal(assistant.role, "assistant");
    assert.deepEqual(JSON.parse(assistant.metadata), pending.resultMeta);
    assert.equal(history.sessions[0].message_count, 2);
  });
}

test("pending deliveries expire after thirty minutes without rerunning the turn", async (t) => {
  const fixture = setup(t, async () => ({ text: "Answer", toolsUsed: [] }));
  const { watcher, thread, readThread, readHistory, calls } = fixture;
  injectFailedDelivery(fixture);
  await watcher.checkThread(thread);
  watcher.pendingDeliveries.get(THREAD).createdAt = Date.now() - 30 * 60 * 1000;
  const sends = calls.sent.length;
  await watcher.checkThread(readThread());
  assert.equal(readThread().status, "stopped");
  assert.equal(readThread().last_bot_message_ts, "101");
  assert.equal(watcher.pendingDeliveries.has(THREAD), false);
  assert.equal(calls.sent.length, sends);
  assert.equal(calls.turns.length, 1);
  assert.equal(calls.decisions, 1);
  assert.equal(readHistory().sessions[0].message_count, 0);
  assert.equal(calls.errors.filter((line) => line.includes("stopped watching")).length, 1);
});

test("polling expires pending delivery before its next scheduled check", async (t) => {
  const fixture = setup(t, async () => ({ text: "Answer", toolsUsed: [] }));
  const { watcher, thread, readThread, calls } = fixture;
  injectFailedDelivery(fixture);
  await watcher.checkThread(thread);
  watcher.pendingDeliveries.get(THREAD).createdAt = Date.now() - 31 * 60 * 1000;
  updateWatchedThread({
    dbPath: watcher.deployment.history.db_path, threadTs: THREAD, channelId: PARENT,
    updates: { nextCheckAt: new Date(Date.now() + 60 * 60 * 1000).toISOString() },
  });
  await watcher.checkAllThreads();
  assert.equal(readThread().status, "stopped");
  assert.equal(watcher.pendingDeliveries.has(THREAD), false);
  assert.equal(calls.turns.length, 1);
  assert.equal(calls.errors.filter((line) => line.includes("stopped watching")).length, 1);
});

test("watched partial delivery records incomplete metadata and advances normally", async (t) => {
  t.mock.method(globalThis, "setTimeout", () => ({ unref() {} }));
  const { watcher, thread, calls, readThread, readHistory, channel } = setup(t, async () => ({ text: "a".repeat(5000), toolsUsed: [] }));
  const send = channel.send;
  channel.send = async (payload) => {
    if (calls.sent.length === 2) {
      calls.sent.push(byPath(payload));
      throw new Error("second reply rejected");
    }
    return send(payload);
  };
  await watcher.checkThread(thread);
  const assistant = readHistory().messages.find((msg) => msg.role === "assistant" && msg.content === "a".repeat(5000));
  assert.equal(JSON.parse(assistant.metadata).deliveryIncomplete, true);
  assert.equal(readHistory().sessions[0].message_count, 2);
  assert.equal(readThread().status, "active");
  assert.equal(readThread().last_bot_message_ts, "102");
  assert.equal(watcher.pendingDeliveries.has(THREAD), false);
  assert.equal(calls.sent.length, 4);
  assert.ok(calls.errors.some((line) => line.includes("delivery incomplete")));
});

test("watched uploads honor the deployment allowlist", async (t) => {
  t.mock.method(globalThis, "setTimeout", () => ({ unref() {} }));
  let path;
  const { watcher, thread, dir, calls } = setup(t, async () => ({ text: `Answer [UPLOAD:${path}]`, toolsUsed: [] }));
  path = join(dir, "report.txt");
  writeFileSync(path, "example report");
  watcher.deployment.uploads.allowed_roots = [];
  await watcher.checkThread(thread);
  assert.equal(calls.sent.filter((payload) => payload.files).length, 0);
  assert.match(calls.sent.at(-1).content, /Attachment skipped/);
});


test("pending reply is discarded and newer messages get a fresh turn", async (t) => {
  t.mock.method(globalThis, "setTimeout", () => ({ unref() {} }));
  const fixture = setup(t, async ({ text }) => ({ text: `Answer to: ${text}`, toolsUsed: [] }));
  const { watcher, thread, channel, calls, readThread, latest, readHistory } = fixture;
  injectFailedDelivery(fixture);
  await watcher.checkThread(thread);
  const pending = watcher.pendingDeliveries.get(THREAD);
  const before = calls.sent.length;
  const newer = { ...latest, id: "103", content: "A newer request" };
  const previous = { id: "101", author: { id: BOT, bot: true }, content: "How can I help?", attachments: new Map() };
  channel.messages.fetch = async (args) => {
    assert.equal(args.after, "102");
    return new Map([[newer.id, newer]]);
  };
  await watcher.checkThread(readThread());
  assert.equal(watcher.pendingDeliveries.has(THREAD), false);
  assert.equal(readThread().status, "active");
  assert.equal(readThread().last_bot_message_ts, "101");
  assert.ok(new Date(readThread().next_check_at).getTime() <= Date.now());
  assert.equal(calls.sent.length, before);
  assert.equal(calls.logs.filter((line) => line === "[agents-gateway] discord pending reply discarded; thread moved on ws=acme thread=100").length, 1);
  channel.messages.fetch = async (args) => {
    if (args.after) return new Map();
    const messages = args.before ? [previous, latest] : [previous, latest, newer];
    return new Map(messages.map((message) => [message.id, message]));
  };
  channel.send = async (payload) => { calls.sent.push(byPath(payload)); return { id: "110", async delete() {} }; };
  await watcher.checkAllThreads();
  assert.equal(calls.turns.length, 2);
  assert.equal(calls.turns[1].text, newer.content);
  assert.ok(calls.turns[1].history.some((entry) => entry.content === latest.content));
  assert.ok(calls.sent.slice(before).every((payload) => !pending.messages.includes(payload.content)));
  assert.ok(readHistory().messages.some((message) => message.content === "Answer to: A newer request"));
});
