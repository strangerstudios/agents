import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SlackThreadWatcher } from "../src/platforms/slack/thread-watcher.js";
import { DiscordThreadWatcher } from "../src/platforms/discord/thread-watcher.js";
import { BackoffSchedule, WATCH_WINDOW_MS, restartWatchWindow, watchElapsedMs } from "../src/runtime/thread-utils.js";
import { getWatchedThread, registerWatchedThread, updateWatchedThread } from "../src/history/store.js";

const BOT = "U_BOT_001";
const HUMAN = "U_TEST_001";
const CHANNEL = "C_TEST_001";
const THREAD = "1700000000.000100";
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const silentLogger = { log() {}, warn() {}, error() {} };

test("backoff: 20s for five minutes, every minute to thirty, then every five minutes, then stop", () => {
  const schedule = new BackoffSchedule();
  assert.equal(schedule.getInterval(0), 20000);
  assert.equal(schedule.getInterval(4 * MIN), 20000);
  assert.equal(schedule.getInterval(5 * MIN), MIN);
  assert.equal(schedule.getInterval(6 * MIN), MIN);
  assert.equal(schedule.getInterval(29 * MIN), MIN);
  assert.equal(schedule.getInterval(30 * MIN), 5 * MIN);
  assert.equal(schedule.getInterval(3 * HOUR), 5 * MIN);
  assert.equal(schedule.getInterval(23 * HOUR), 5 * MIN);
  assert.equal(schedule.getInterval(25 * HOUR), null);
});

test("watchElapsedMs reads legacy SQLite timestamps as UTC", () => {
  const now = Date.parse("2026-10-31T16:00:00Z");
  assert.equal(watchElapsedMs({ started_at: "2026-10-31 14:00:00" }, now), 2 * HOUR);
  assert.equal(watchElapsedMs({ started_at: "2026-10-31T14:00:00.000Z" }, now), 2 * HOUR);
  assert.equal(watchElapsedMs({ started_at: null }, now), 0);
  assert.equal(watchElapsedMs({ started_at: "2026-10-31T17:00:00.000Z" }, now), 0);
});

function quietWatcher() {
  const dbPath = join(mkdtempSync(join(tmpdir(), "thread-watch-backoff-")), "history.db");
  const deployment = { history: { db_path: dbPath }, identity: { assistant_name: "Assistant" } };
  const slackClient = {
    conversations: {
      replies: async () => ({
        messages: [
          { ts: THREAD, user: HUMAN, text: "How do I change the checkout page?" },
          { ts: "1700000001.000100", user: BOT, text: "Here's how." },
        ],
      }),
    },
  };
  const watcher = new SlackThreadWatcher({
    deployment,
    slackClient,
    botUserId: BOT,
    botToken: "xoxb-test",
    workspace: "test-workspace",
    logger: silentLogger,
    helpers: { normalizeSlackText: (text) => text },
    responseDecider: async () => { throw new Error("quiet thread should not reach the decider"); },
  });
  watcher.registerThread({ threadTs: THREAD, channelId: CHANNEL, workspace: "test-workspace", botMessageTs: "1700000001.000100" });
  return { watcher, dbPath };
}

test("a quiet thread backs off by age instead of polling every 20s", async () => {
  const { watcher, dbPath } = quietWatcher();
  const startedAt = new Date(Date.now() - 2 * HOUR).toISOString();
  updateWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL, updates: { startedAt } });
  await watcher.checkThread(getWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL }));
  const row = getWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL });
  assert.equal(row.check_interval_ms, 5 * MIN);
  assert.equal(row.status, "active");
});

test("a fresh quiet thread stays on the fast phase", async () => {
  const { watcher, dbPath } = quietWatcher();
  await watcher.checkThread(getWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL }));
  assert.equal(getWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL }).check_interval_ms, 20000);
});

test("re-registering after a new bot reply restarts the schedule", () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "thread-watch-backoff-")), "history.db");
  registerWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL, workspace: "w", lastBotMessageTs: "1" });
  updateWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL, updates: { startedAt: new Date(Date.now() - 20 * HOUR).toISOString() } });
  registerWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL, workspace: "w", lastBotMessageTs: "2" });
  const row = getWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL });
  assert.ok(watchElapsedMs(row) < MIN);
});

test("the schedule ends with the 24h watch window", () => {
  const schedule = new BackoffSchedule();
  assert.equal(schedule.getInterval(WATCH_WINDOW_MS - 1), 5 * MIN);
  assert.equal(schedule.getInterval(WATCH_WINDOW_MS), null);
});

test("restartWatchWindow resets the start and extends the window", () => {
  const now = Date.parse("2026-10-31T16:00:00Z");
  assert.deepEqual(restartWatchWindow(now), {
    startedAt: "2026-10-31T16:00:00.000Z",
    watchUntilAt: "2026-11-01T16:00:00.000Z",
  });
});

test("a failed turn does not leave the thread stuck in processing", async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "thread-watch-backoff-")), "history.db");
  const deployment = { history: { db_path: dbPath }, identity: { assistant_name: "Assistant" } };
  const posted = [];
  const messages = [
    { ts: THREAD, user: HUMAN, text: "How do I change the checkout page?" },
    { ts: "1700000001.000100", user: BOT, text: "Here's how." },
    { ts: "1700000002.000100", user: HUMAN, text: "And the confirmation page?" },
  ];
  const watcher = new SlackThreadWatcher({
    deployment,
    slackClient: {
      conversations: { replies: async (args) => ({ messages: args.oldest ? [] : messages }) },
      chat: { postMessage: async (args) => { posted.push(args); return { ts: "1700000009.000100" }; }, update: async () => ({}), delete: async () => ({}) },
    },
    botUserId: BOT,
    botToken: "xoxb-test",
    workspace: "test-workspace",
    logger: silentLogger,
    helpers: {
      normalizeSlackText: (text) => text,
      lookupUser: async () => { throw new Error("lookup failed"); },
    },
    responseDecider: async () => ({ respond: true, reason: "test" }),
  });
  watcher.registerThread({ threadTs: THREAD, channelId: CHANNEL, workspace: "test-workspace", botMessageTs: "1700000001.000100" });
  await watcher.checkThread(getWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL }));
  assert.equal(getWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL }).status, "active");
  assert.equal(posted.length, 1, "the failure is posted so the next poll sees a bot message");
  assert.equal(posted[0].thread_ts, THREAD);
});

test("a failed Discord turn resets the thread and posts the failure", async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "thread-watch-backoff-")), "history.db");
  const message = (id, authorId, content, bot = false) => ({ id, author: { id: authorId, username: "Example User", bot }, content, createdTimestamp: Date.now(), attachments: new Map() });
  const ordered = [message("100", "901", "How do I change the checkout page?"), message("101", "900", "Here's how.", true), message("102", "901", "And the confirmation page?")];
  const sent = [];
  const channel = {
    id: "100",
    name: "Example thread",
    get parent() { throw new Error("parent lookup failed"); },
    messages: { fetch: async (args) => (args.after ? new Map() : new Map(ordered.map((m) => [m.id, m]))) },
    send: async (payload) => { sent.push(payload); return { id: "109", async delete() {}, async edit() {} }; },
  };
  const watcher = new DiscordThreadWatcher({
    deployment: { history: { db_path: dbPath } },
    discordClient: { channels: { fetch: async () => channel } },
    botUserId: "900",
    logger: silentLogger,
    responseDecider: async () => ({ respond: true }),
  });
  watcher.registerThread({ threadId: "100", channelId: "99", workspace: "acme", botMessageId: "101" });
  await watcher.checkThread(getWatchedThread({ dbPath, threadTs: "100", channelId: "99" }));
  const row = getWatchedThread({ dbPath, threadTs: "100", channelId: "99" });
  assert.equal(row.status, "active");
  assert.equal(sent.length, 1);
});

test("a quiet Discord thread backs off by age", async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "thread-watch-backoff-")), "history.db");
  const message = (id, authorId, content, bot = false) => ({ id, author: { id: authorId, username: "Example User", bot }, content, createdTimestamp: Date.now(), attachments: new Map() });
  const ordered = [message("100", "901", "How do I change the checkout page?"), message("101", "900", "Here's how.", true)];
  const channel = { id: "100", name: "Example thread", messages: { fetch: async () => new Map(ordered.map((m) => [m.id, m])) } };
  const watcher = new DiscordThreadWatcher({
    deployment: { history: { db_path: dbPath } },
    discordClient: { channels: { fetch: async () => channel } },
    botUserId: "900",
    logger: silentLogger,
    responseDecider: async () => { throw new Error("quiet thread should not reach the decider"); },
  });
  watcher.registerThread({ threadId: "100", channelId: "99", workspace: "acme", botMessageId: "101" });
  updateWatchedThread({ dbPath, threadTs: "100", channelId: "99", updates: { startedAt: new Date(Date.now() - 2 * HOUR).toISOString() } });
  await watcher.checkThread(getWatchedThread({ dbPath, threadTs: "100", channelId: "99" }));
  assert.equal(getWatchedThread({ dbPath, threadTs: "100", channelId: "99" }).check_interval_ms, 5 * MIN);
});
