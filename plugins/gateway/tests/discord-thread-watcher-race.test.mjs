import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { DiscordThreadWatcher } from "../src/platforms/discord/thread-watcher.js";
import { getWatchedThread } from "../src/history/store.js";

const BOT = "900";
const HUMAN = "901";
const THREAD = "100";
const CHANNEL = "99";
const logger = { log() {}, warn() {}, error() {} };

function message(id, authorId, content, bot = false) {
  return { id, author: { id: authorId, username: "Example User", bot }, content, createdTimestamp: Date.now(), attachments: new Map() };
}

function setup(t, { recheckMessages = [], recheckError = null } = {}) {
  const dir = mkdtempSync(fileURLToPath(new URL(".discord-race-", import.meta.url)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "history.db");
  const calls = { fetch: [], sent: [], decider: [], turns: [] };
  const initialMessages = [message(THREAD, HUMAN, "Check the example report?"), message("101", BOT, "Which totals?", true), message("102", HUMAN, "the totals look off")];
  const channel = {
    id: THREAD,
    name: "Example thread",
    messages: {
      async fetch(args) {
        calls.fetch.push(args);
        if (args.after) {
          if (recheckError) throw recheckError;
          return new Map(recheckMessages.map((msg) => [msg.id, msg]));
        }
        return new Map(initialMessages.map((msg) => [msg.id, msg]));
      },
    },
    async send(payload) {
      calls.sent.push(payload);
      return { id: "109", async delete() {}, async edit() {} };
    },
  };
  const watcher = new DiscordThreadWatcher({
    deployment: { history: { db_path: dbPath } },
    discordClient: { channels: { async fetch() { return channel; } } },
    botUserId: BOT,
    logger,
    responseDecider: async (args) => {
      calls.decider.push(args);
      return { respond: true };
    },
    turnHandler: async (args) => { calls.turns.push(args); return { silent: true }; },
  });
  watcher.registerThread({ threadId: THREAD, channelId: CHANNEL, workspace: "acme", botMessageId: "101" });
  const thread = getWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL });
  return { watcher, thread, calls, dbPath, initialMessages };
}

test("watcher defers when a human mention arrives during the decision", async (t) => {
  const { watcher, thread, calls, dbPath } = setup(t, { recheckMessages: [message("103", HUMAN, `<@${BOT}> please check this`)] });
  thread.started_at = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  await watcher.checkThread(thread);
  assert.equal(calls.decider.length, 1);
  assert.deepEqual(calls.fetch.find((args) => args.after), { after: "102", limit: 30 });
  assert.equal(calls.sent.length, 0);
  assert.equal(calls.turns.length, 0);
  const after = getWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL });
  assert.equal(after.status, "active");
  assert.ok(after.next_check_at);
  assert.equal(after.last_bot_message_ts, "101");
  assert.equal(after.check_interval_ms, 20000);
});

for (const [authorId, bot] of [[BOT, false], ["902", true]]) {
  test(`watcher ignores newer bot messages during the decision (${authorId})`, async (t) => {
    const { watcher, thread, calls } = setup(t, { recheckMessages: [message("103", authorId, "Thinking…", bot)] });
    await watcher.checkThread(thread);
    assert.equal(calls.sent.length, 1);
    assert.equal(calls.turns.length, 1);
  });
}

test("watcher preserves elapsed backoff when the pre-turn fetch fails", async (t) => {
  const { watcher, thread, calls, dbPath } = setup(t, { recheckError: new Error("rate limited") });
  thread.started_at = new Date(Date.now() - 40 * 60 * 1000).toISOString();
  await watcher.checkThread(thread);
  assert.equal(calls.sent.length, 0);
  assert.equal(calls.turns.length, 0);
  const after = getWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL });
  assert.equal(after.check_interval_ms, 5 * 60 * 1000);
  assert.equal(after.last_bot_message_ts, "101");
});

test("watcher starts a turn when the tail is unchanged", async (t) => {
  const { watcher, thread, calls } = setup(t, { recheckMessages: [message("102", HUMAN, "the totals look off")] });
  await watcher.checkThread(thread);
  assert.equal(calls.decider.length, 1);
  assert.equal(calls.sent.length, 1);
  assert.equal(calls.turns.length, 1);
});

test("response decider receives raw third-party mentions", async (t) => {
  const { watcher, thread, calls, initialMessages } = setup(t);
  initialMessages[2].content = "<@902> can you check?";
  await watcher.checkThread(thread);
  assert.equal(calls.decider[0].newMessages[0].content, "<@902> can you check?");
  assert.equal(calls.decider[0].threadMessages.at(-1).content, "<@902> can you check?");
});

test("explicit bot mentions back off before deciding", async (t) => {
  const { watcher, thread, calls, initialMessages } = setup(t);
  initialMessages[2].content = `<@!${BOT}> check this`;
  await watcher.checkThread(thread);
  assert.equal(calls.decider.length, 0);
  assert.equal(calls.sent.length, 0);
  assert.equal(calls.turns.length, 0);
});
