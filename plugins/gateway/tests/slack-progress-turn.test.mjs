import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SlackWorkspaceClient } from "../src/platforms/slack/workspace-client.js";

const BOT = "U0BOTLEY1";
const dir = mkdtempSync(join(tmpdir(), "slack-progress-turn-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function fakeClient() {
  const edits = [];
  let posted = 0;
  return {
    edits,
    apiCall: async () => ({ ok: true }),
    users: { info: async ({ user }) => ({ ok: true, user: { id: user, real_name: "Alice", profile: {} } }) },
    conversations: {
      info: async ({ channel }) => ({ ok: true, channel: { id: channel, name: "general" } }),
      replies: async () => ({ ok: true, messages: [] }),
      history: async () => ({ ok: true, messages: [] }),
    },
    chat: {
      postMessage: async () => { posted += 1; return { ok: true, ts: `9.${posted}` }; },
      update: async ({ text }) => { edits.push(text); return { ok: true }; },
      delete: async () => ({ ok: true }),
    },
    reactions: { add: async () => ({ ok: true }), remove: async () => ({ ok: true }) },
  };
}

function runTurn({ client, progressClient, turn }) {
  const ws = new SlackWorkspaceClient({
    deployment: {
      identity: { assistant_name: "Botley" },
      history: { db_path: join(dir, `history-${Math.random().toString(36).slice(2)}.db`) },
      acl: { workspaces: { acme: {} } },
    },
    workspace: "acme",
    botToken: "xoxb-test",
    appToken: "xapp-test",
    logger: { log() {}, warn() {}, error() {} },
    turnHandler: turn,
  });
  ws.workspaceId = "T_TEST";
  ws.botUserId = BOT;
  ws.progressClient = progressClient;
  return ws.processMessage({
    event: { type: "app_mention", channel: "C_TEST_001", channel_type: "channel", user: "U0ALICE01", ts: "1763300000.000100", text: `<@${BOT}> hello` },
    client,
    say: async () => ({ ts: "9.9" }),
    forceReply: false,
  });
}

test("a slow progress edit does not hold tool calls and never lands after the reply", async () => {
  const order = [];
  const client = fakeClient();
  const update = client.chat.update;
  client.chat.update = async (args) => { order.push(`reply: ${args.text}`); return update(args); };
  let releaseEdit;
  const progressClient = { chat: { update: () => {
    order.push("progress edit sent");
    return new Promise((resolve) => { releaseEdit = () => { order.push("progress edit landed"); resolve({ ok: true }); }; });
  } } };

  await runTurn({
    client,
    progressClient,
    turn: async ({ onToolEvent }) => {
      for (let i = 0; i < 200; i += 1) await onToolEvent({ name: "lookup", status: "running" });
      const deadline = Date.now() + 5000;
      while (!releaseEdit && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
      if (!releaseEdit) return { text: "no progress edit was sent" };
      for (let i = 0; i < 200; i += 1) await onToolEvent({ name: "lookup", status: "done" });
      setTimeout(releaseEdit, 50);
      return { text: "the answer" };
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 1100));

  assert.deepEqual(order.slice(0, 2), ["progress edit sent", "progress edit landed"]);
  assert.equal(order.length, 3, "400 events became one edit, then the reply");
  assert.match(order[2], /the answer/);
});

test("a rejected progress edit still ends in the reply", async () => {
  const client = fakeClient();
  await runTurn({
    client,
    progressClient: { chat: { update: async () => { throw new Error("ratelimited"); } } },
    turn: async ({ onToolEvent }) => {
      await onToolEvent({ name: "lookup", status: "running" });
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { text: "the answer" };
    },
  });
  assert.equal(client.edits.length, 1);
  assert.match(client.edits[0], /the answer/);
});
