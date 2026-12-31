import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SlackThreadWatcher } from "../src/platforms/slack/thread-watcher.js";
import { getWatchedThread } from "../src/history/store.js";

const BOT = "U_BOT_001";
const HUMAN = "U_TEST_001";
const CHANNEL = "C_TEST_001";
const THREAD = "1700000000.000100";

test("watched thread: progress edits use the progress client and settle before the reply", async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "watched-progress-")), "history.db");
  const order = [];
  const messages = [
    { ts: THREAD, user: HUMAN, text: "Can someone check the example report?" },
    { ts: "1700000001.000100", user: BOT, text: "Sure, what should I look at?" },
    { ts: "1700000002.000100", user: HUMAN, text: "the totals look off" },
  ];
  const slackClient = {
    conversations: {
      replies: async (args) => ({ messages: args.oldest ? [messages[0]] : messages }),
      info: async () => ({ ok: true, channel: { id: CHANNEL, name: "test-channel" } }),
    },
    chat: {
      postMessage: async () => { order.push("placeholder"); return { ts: "1700000009.000100" }; },
      update: async ({ text }) => { order.push(`reply: ${text}`); return { ok: true }; },
      delete: async () => ({ ok: true }),
    },
    reactions: { add: async () => ({}), remove: async () => ({}) },
  };
  let landEdit;
  const progressClient = { chat: { update: () => new Promise((resolve) => {
    order.push("progress edit sent");
    landEdit = () => { order.push("progress edit landed"); resolve({ ok: true }); };
  }) } };

  const watcher = new SlackThreadWatcher({
    deployment: { history: { db_path: dbPath }, identity: { assistant_name: "Assistant" } },
    slackClient,
    progressClient,
    botUserId: BOT,
    botToken: "xoxb-test",
    workspace: "test-workspace",
    logger: { log() {}, warn() {}, error() {} },
    responseDecider: async () => ({ respond: true, reason: "test" }),
    helpers: {
      normalizeSlackText: (text) => text,
      lookupUser: async () => ({ id: HUMAN, name: "Alice" }),
      resolveUser: () => ({ permissionLevel: "chat", profileName: "chat", reason: "test" }),
      getProfile: () => ({ label: "chat" }),
      extractUploads: (text) => ({ cleanOutput: text, uploadPaths: [] }),
      fetchThreadHistory: async () => [],
    },
    turnHandler: async ({ onToolEvent }) => {
      for (let i = 0; i < 50; i += 1) await onToolEvent({ name: "lookup", status: "running" });
      const deadline = Date.now() + 5000;
      while (!landEdit && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
      if (!landEdit) return { text: "no progress edit was sent" };
      await onToolEvent({ name: "lookup", status: "done" });
      setTimeout(landEdit, 50);
      return { text: "the answer" };
    },
  });
  watcher.registerThread({ threadTs: THREAD, channelId: CHANNEL, workspace: "test-workspace", botMessageTs: "1700000001.000100" });
  await watcher.checkThread(getWatchedThread({ dbPath, threadTs: THREAD, channelId: CHANNEL }));
  await new Promise((resolve) => setTimeout(resolve, 1100));

  assert.deepEqual(order.slice(0, 3), ["placeholder", "progress edit sent", "progress edit landed"]);
  assert.equal(order.length, 4);
  assert.match(order[3], /the answer/);
});
