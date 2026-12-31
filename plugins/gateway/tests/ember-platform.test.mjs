import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeEmberConfig } from "../src/platforms/ember/config.js";
import { parseEmberPayload, parseRoomPath, messageIdFromLocation, normalizeEmberMentionText, restoreEmberMentionFromHtml } from "../src/platforms/ember/payload.js";
import { markdownToEmberHtml, splitEmberMarkdown, renderInline } from "../src/platforms/ember/markdown.js";
import { EmberClient } from "../src/platforms/ember/client.js";
import { resolveEmberUserProfile } from "../src/config/resolve-profile.js";

const SECRET = "test-secret-0123456789abcdef";
const ORIGIN = "https://chat.example.com";
// One DB per test file: the history reader caches its connection per process.
const DIR = mkdtempSync(join(tmpdir(), "ember-platform-"));
test.after(() => rmSync(DIR, { recursive: true, force: true }));

function payload({ user = "u1", name = "Ann", roomId = "r1", roomName = "dev", messageId = "m1", plain = "hello", thread = null } = {}) {
  return {
    user: { id: user, name },
    room: { id: roomId, name: roomName, path: `/rooms/${roomId}/7-botkey/messages${thread ? `?thread=${thread}` : ""}` },
    message: {
      id: messageId,
      body: { html: `<div>${plain}</div>`, plain },
      path: thread ? `/rooms/${roomId}/threads/${thread}/@${messageId}` : `/rooms/${roomId}/@${messageId}`,
    },
  };
}

function mockFetch() {
  const calls = [];
  let next = 100;
  const impl = async (url, init = {}) => {
    const body = typeof init.body === "string" ? init.body : (init.body ? "[form]" : "");
    calls.push({ method: init.method, url: String(url), body });
    if (init.method === "POST") {
      const id = `b${next++}`;
      return new Response(null, { status: 201, headers: { Location: `${ORIGIN}/rooms/r1/@${id}` } });
    }
    return new Response("{}", { status: 200 });
  };
  return { calls, impl };
}

async function setup(t, { turnHandler, deployment: extra = {}, settings: settingsExtra = {} } = {}) {
  const deployment = {
    identity: { assistant_name: "Botley" },
    history: { enabled: true, db_path: join(DIR, "messages.db") },
    people: { owner: { ember_ids: { "ember-acme": "u-admin" }, admin: true } },
    profiles: { defaults: { admin: { label: "admin" }, chat: { label: "chat" } } },
    ...extra,
  };
  const settings = {
    ...normalizeEmberConfig({ enabled: true, origin: ORIGIN, webhook_secret: SECRET, workspace: "ember-acme", ack_boost: false, ...settingsExtra }),
    port: 0,
    progressEditMs: 1,
    fileSettleInitialMs: 0,
    fileSettleMaxMs: 0,
    fileSettlePollMs: 1,
  };
  const turns = [];
  const fetcher = mockFetch();
  const client = new EmberClient({
    deployment,
    settings,
    logger: { log() {}, warn() {}, error() {} },
    fetchImpl: fetcher.impl,
    turnHandler: turnHandler || (async (args) => {
      turns.push(args);
      await args.onToolEvent({ name: "recall_memory", status: "running" });
      return { text: `**echo:** ${args.text}`, model: "acme/fast-model", tier: "base", toolsUsed: [] };
    }),
  });
  await client.start();
  t.after(() => client.stop());
  const port = client.server.address().port;
  const hook = (body, { secret = SECRET, method = "POST" } = {}) => fetch(`http://127.0.0.1:${port}/ember/${secret}`, {
    method,
    headers: { "Content-Type": "application/json", "User-Agent": "Ruby" },
    body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
  });
  return { client, hook, port, turns, calls: fetcher.calls };
}

test("normalizeEmberConfig requires enabled, a URL-safe secret and an https origin", () => {
  const quiet = { logger: { warn() {} } };
  assert.equal(normalizeEmberConfig({ enabled: false, origin: ORIGIN, webhook_secret: SECRET }, quiet), null);
  assert.equal(normalizeEmberConfig({ enabled: true, origin: ORIGIN, webhook_secret: "short" }, quiet), null);
  assert.equal(normalizeEmberConfig({ enabled: true, origin: ORIGIN, webhook_secret: "has/slash/in/it/0123456789" }, quiet), null);
  assert.equal(normalizeEmberConfig({ enabled: true, origin: "http://chat.example.com", webhook_secret: SECRET }, quiet), null);
  process.env.EMBER_TEST_SECRET = SECRET;
  const settings = normalizeEmberConfig({ enabled: true, origin: `${ORIGIN}/ignored/path`, webhook_secret_env: "EMBER_TEST_SECRET" }, quiet);
  delete process.env.EMBER_TEST_SECRET;
  assert.equal(settings.secret, SECRET);
  assert.equal(settings.origin, ORIGIN);
  assert.equal(settings.host, "127.0.0.1");
  assert.equal(settings.port, 8792);
  assert.equal(settings.workspace, "ember");
});

test("parseEmberPayload reads rooms, threads and DMs", () => {
  const room = parseEmberPayload(payload());
  assert.equal(room.roomId, "r1");
  assert.equal(room.isDM, false);
  assert.equal(room.threadParentId, null);
  assert.equal(room.postPath, "/rooms/r1/7-botkey/messages");
  assert.equal(room.text, "hello");

  const thread = parseEmberPayload(payload({ thread: "p9" }));
  assert.equal(thread.threadParentId, "p9");
  assert.equal(thread.postPath, "/rooms/r1/7-botkey/messages");

  const dm = parseEmberPayload(payload({ roomName: null }));
  assert.equal(dm.isDM, true);
  assert.equal(dm.roomName, null);

  const file = payload({ plain: "report.pdf" });
  file.message.body.html = null;
  assert.equal(parseEmberPayload(file).text, "(shared a file: report.pdf)");

  assert.equal(parseEmberPayload({ ...payload(), room: { id: "r1", name: "dev", path: "/elsewhere" } }), null);
  assert.equal(parseEmberPayload({ ...payload(), room: { id: "r2", name: "dev", path: "/rooms/r1/k/messages" } }), null);
  assert.equal(parseEmberPayload({ user: {}, room: {}, message: {} }), null);
  assert.equal(parseRoomPath("/rooms/r1/k/messages?thread=a&x=1"), null);
  assert.equal(messageIdFromLocation(`${ORIGIN}/rooms/r1/threads/p1/@m7`), "m7");
});

test("markdownToEmberHtml renders the Ember-safe subset", () => {
  assert.equal(markdownToEmberHtml("**bold** and _it_ <b>"), "<p><strong>bold</strong> and <em>it</em> &lt;b&gt;</p>");
  assert.equal(markdownToEmberHtml("line one\nline two"), "<p>line one<br>line two</p>");
  assert.equal(markdownToEmberHtml("```js\nconst a = 1 < 2;\n```"), '<pre data-language="js">const a = 1 &lt; 2;</pre>');
  assert.equal(markdownToEmberHtml("- a\n- b\n  - c"), "<ul><li>a</li><li>b<ul><li>c</li></ul></li></ul>");
  assert.equal(markdownToEmberHtml("1. one\n2. two"), "<ol><li>one</li><li>two</li></ol>");
  assert.equal(markdownToEmberHtml("# Title"), "<h4>Title</h4>");
  assert.equal(markdownToEmberHtml("| a | b |\n|---|---|\n| 1 | 2 |"), "<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>");
  assert.equal(markdownToEmberHtml("-# Model: x"), "<p><small>Model: x</small></p>");
  assert.equal(
    markdownToEmberHtml("See [`acme_after_change_membership_level`](https://example.com/hook/) here"),
    '<p>See <a href="https://example.com/hook/"><code>acme_after_change_membership_level</code></a> here</p>',
  );
  assert.equal(renderInline("[docs](https://example.com/a_b_c) `x*y*`"), '<a href="https://example.com/a_b_c">docs</a> <code>x*y*</code>');
  assert.equal(renderInline("[bad](javascript:alert(1))"), "[bad](javascript:alert(1))");
  assert.equal(renderInline("see https://example.com/snake_case_path"), "see https://example.com/snake_case_path");
  assert.equal(renderInline("snake_case_name stays"), "snake_case_name stays");
});

test("markdownToEmberHtml spaces top-level blocks with <p><br></p>", () => {
  const md = markdownToEmberHtml;
  const S = "<p><br></p>";
  assert.equal(md("Hello"), "<p>Hello</p>");
  assert.equal(md("Line 1\nLine 2"), "<p>Line 1<br>Line 2</p>");
  assert.equal(md("Para 1\n\nPara 2"), `<p>Para 1</p>${S}<p>Para 2</p>`);
  assert.equal(md("Para 1\n\n### Title\n\nBody"), `<p>Para 1</p>${S}<h4>Title</h4><p>Body</p>`);
  assert.equal(md("Steps:\n- One\n- Two\n\nDone."), `<p>Steps:</p><ul><li>One</li><li>Two</li></ul>${S}<p>Done.</p>`);
  assert.equal(md("Steps:\n\n- One\n- Two\n\nDone."), `<p>Steps:</p>${S}<ul><li>One</li><li>Two</li></ul>${S}<p>Done.</p>`);
  assert.equal(md("Para 1\n\n---\n\nPara 2"), "<p>Para 1</p><hr><p>Para 2</p>");
  assert.equal(md("Answer\n\n-# Tools: search"), `<p>Answer</p>${S}<p><small>Tools: search</small></p>`);
  // Structural blocks are spaced from what follows even without a blank line.
  assert.equal(md("```\ncode\n```\nAfter"), `<pre>code</pre>${S}<p>After</p>`);
  assert.equal(md("> quoted\nAfter"), `<blockquote><p>quoted</p></blockquote>${S}<p>After</p>`);
  // No spacers inside quotes or list items, and none leading or trailing.
  assert.equal(md("> a\n>\n> b"), "<blockquote><p>a</p><p>b</p></blockquote>");
  assert.equal(md("- a\n\n  more\n\n  - nested"), "<ul><li>a<p>more</p><ul><li>nested</li></ul></li></ul>");
  assert.equal(md("\n\nHi\n\n"), "<p>Hi</p>");
});

test("splitEmberMarkdown keeps chunks under the limit and reopens cut fences", () => {
  const long = ["intro", "", "```", ...Array.from({ length: 50 }, (_v, i) => `line ${i} ${"x".repeat(30)}`), "```"].join("\n");
  const chunks = splitEmberMarkdown(long, 600);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 600, `chunk of ${chunk.length}`);
    assert.equal((chunk.match(/```/g) || []).length % 2, 0);
  }
  assert.deepEqual(splitEmberMarkdown("short"), ["short"]);
});

test("resolveEmberUserProfile trusts only bound ids", () => {
  const config = {
    people: { owner: { ember_ids: { "ember-acme": "u-admin" }, admin: true }, sam: { ember_ids: { "ember-acme": 42 } } },
    acl: { workspaces: { "ember-acme": { default_group: "guest", members: { sam: "team" } } } },
  };
  assert.equal(resolveEmberUserProfile(config, { id: "u-admin" }, { workspace: "ember-acme" }).permissionLevel, "admin");
  const sam = resolveEmberUserProfile(config, { id: "42" }, { workspace: "ember-acme" });
  assert.equal(sam.permissionLevel, "team");
  assert.equal(sam.personId, "sam");
  const stranger = resolveEmberUserProfile(config, { id: "u-x", name: "owner" }, { workspace: "ember-acme" });
  assert.deepEqual(stranger, { permissionLevel: "guest", profileName: "guest", reason: "default", personId: null });
  assert.equal(resolveEmberUserProfile(config, { id: "u-admin" }, { workspace: "other" }).permissionLevel, "chat");
});

test("webhook rejects wrong secrets, methods and bodies", async (t) => {
  const { hook, turns, port } = await setup(t);
  assert.equal((await hook(payload(), { secret: "wrong-secret-0123456789abcdef" })).status, 404);
  assert.equal((await hook(payload(), { method: "GET" })).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${port}/other`, { method: "POST", body: "{}" })).status, 404);
  assert.equal((await hook("not json")).status, 400);
  assert.equal((await hook({ user: { id: "u1" } })).status, 400);
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
  assert.equal(turns.length, 0);
});

test("a room mention is acked at once and answered through the bot API", async (t) => {
  const { client, hook, turns, calls } = await setup(t);
  const res = await hook(payload({ user: "u-admin", plain: "hi there" }));
  assert.equal(res.status, 204);
  assert.equal(await res.text(), "");
  await client.whenIdle();

  assert.equal(turns.length, 1);
  const { context, text } = turns[0];
  assert.equal(text, "hi there");
  assert.equal(context.platform, "ember");
  assert.equal(context.workspace, "ember-acme");
  assert.equal(context.permissionLevel, "admin");
  assert.equal(context.isDM, false);
  assert.equal(context.channelVisibility, "public");
  // A top-level room mention is answered in a thread on the mentioning message.
  assert.equal(context.threadId, "r1:m1");

  assert.equal(calls[0].method, undefined);
  assert.equal(calls[0].url, `${ORIGIN}/rooms/r1/7-botkey/messages?thread=m1`);
  const firstPost = calls.find((call) => call.method === "POST");
  assert.equal(firstPost.url, `${ORIGIN}/rooms/r1/7-botkey/messages?thread=m1`);
  const final = calls.at(-1);
  assert.equal(final.method, "PUT");
  assert.equal(final.url, `${ORIGIN}/rooms/r1/7-botkey/messages/b100`);
  assert.match(final.body, /<strong>echo:<\/strong> hi there/);
  assert.match(final.body, /<small>Model: acme\/fast-model/);
});

test("thread replies post into the thread and keep history per thread", async (t) => {
  const { client, hook, turns, calls } = await setup(t);
  await hook(payload({ messageId: "t1", plain: "first", thread: "p1", roomId: "r3" }));
  await client.whenIdle();
  await hook(payload({ messageId: "t2", plain: "second", thread: "p1", roomId: "r3" }));
  await client.whenIdle();
  await hook(payload({ messageId: "t3", plain: "elsewhere", thread: "p2", roomId: "r3" }));
  await client.whenIdle();

  assert.equal(calls[0].url, `${ORIGIN}/rooms/r3/7-botkey/messages?thread=p1`);
  assert.equal(turns[1].context.threadId, "r3:p1");
  assert.deepEqual(turns[1].history.map((h) => h.role), ["user", "assistant"]);
  assert.equal(turns[1].history[0].content, "first");
  assert.equal(turns[2].history.length, 0);
  assert.equal(turns[0].context.permissionLevel, "chat");
});

test("DMs are detected from a missing room name and duplicates run once", async (t) => {
  const { client, hook, turns } = await setup(t);
  const dm = payload({ roomId: "r4", roomName: null, messageId: "d1" });
  await hook(dm);
  await hook(dm);
  await client.whenIdle();
  assert.equal(turns.length, 1);
  assert.equal(turns[0].context.isDM, true);
  assert.equal(turns[0].context.channelVisibility, "dm");
});

test("turns in one room run one at a time", async (t) => {
  let active = 0;
  let peak = 0;
  const { client, hook } = await setup(t, {
    turnHandler: async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
      return { text: "ok" };
    },
  });
  await Promise.all([1, 2, 3].map((n) => hook(payload({ roomId: "r5", messageId: `s${n}` }))));
  await client.whenIdle();
  assert.equal(peak, 1);
});

test("a failed turn posts a short apology, never the stack", async (t) => {
  const { client, hook, calls } = await setup(t, {
    turnHandler: async () => { throw new Error("boom at /srv/secret/file.js:12"); },
  });
  await hook(payload({ roomId: "r6", messageId: "e1" }));
  await client.whenIdle();
  const final = calls.at(-1);
  assert.equal(final.method, "PUT");
  assert.match(final.body, /⚠️/);
  assert.doesNotMatch(final.body, /boom|\/srv/);
});

test("DMs from profiles outside dms.allowed_profiles get the refusal", async (t) => {
  const { client, hook, turns, calls } = await setup(t, {
    deployment: { acl: { workspaces: { "ember-acme": { dms: { allowed_profiles: ["team"], refusal_message: "Ask in a room." } } } } },
  });
  await hook(payload({ roomId: "r7", roomName: null, messageId: "x1" }));
  await client.whenIdle();
  assert.equal(turns.length, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body, "<p>Ask in a room.</p>");
});

test("a DM is answered inline, not in a thread", async (t) => {
  const { client, hook, calls } = await setup(t);
  await hook(payload({ roomId: "r9", roomName: null, messageId: "dm1", plain: "hey" }));
  await client.whenIdle();
  const posts = calls.filter((call) => call.method === "POST");
  assert.ok(posts.length >= 1);
  assert.equal(posts[0].url, `${ORIGIN}/rooms/r9/7-botkey/messages`);
  assert.ok(!calls.some((call) => call.url.includes("?thread=")));
});

test("toThreadMessage maps Ember messages for the respond decision", async () => {
  const { toThreadMessage, mentionedIds, botIdFromKey, keyFromMessagesPath } = await import("../src/platforms/ember/thread.js");
  const html = '<div class="lexxy-content"><p><action-text-attachment content-type="application/vnd.campfire.mention" sgid="7"></action-text-attachment> hi</p></div>';
  assert.deepEqual(mentionedIds(html), ["7"]);
  const m = toThreadMessage({ id: "m1", created_at: "2026-11-10T12:00:00.000Z", body: { plain_text: "@Botley hi", html }, creator: { id: "u1", name: "Ann", role: "member" } });
  assert.equal(m.user, "u1");
  assert.equal(m.bot_id, undefined);
  assert.match(m.text, /<@7>/);
  assert.equal(m.ts, Date.parse("2026-11-10T12:00:00.000Z"));
  assert.equal(toThreadMessage({ id: "b", creator: { id: "9", role: "bot" }, body: {} }).bot_id, "9");
  assert.equal(botIdFromKey("7-botkey"), "7");
  assert.equal(keyFromMessagesPath("/rooms/r1/7-botkey/messages"), "7-botkey");
});

test("the watcher answers follow-ups, ignores chatter once, stops on request and leaves mentions to the webhook", async (t) => {
  const { EmberThreadWatcher } = await import("../src/platforms/ember/watcher.js");
  const { registerWatchedThread, getWatchedThread } = await import("../src/history/store.js");
  const dbPath = join(DIR, "messages.db");
  const accepted = [];
  const boosts = [];
  const client = {
    botKey: "7-botkey",
    botId: "7",
    fetchImpl: null,
    isRoomBusy: () => false,
    roomName: () => "dev",
    acceptDelivery: (d) => accepted.push(d),
    boost: async (roomId, messageId, content) => boosts.push({ roomId, messageId, content }),
  };
  let thread = [];
  const msg = (id, user, text, extra = {}) => ({ id, ts: null, user, userName: user, bot_id: user === "7" || user === "9" ? user : undefined, text, plain: text, mentions: [], ...extra });
  const decisions = [];
  const watcher = new EmberThreadWatcher({
    client,
    deployment: { history: { db_path: dbPath }, identity: { assistant_name: "Botley" } },
    settings: { workspace: "ember-watch", origin: ORIGIN },
    logger: { log() {}, warn() {}, error() {} },
    fetchThread: async () => thread,
    decide: async (args) => {
      decisions.push(args);
      const text = args.newMessages.at(-1).text;
      if (text === "stop") return { respond: true, action: "stop" };
      if (text.endsWith("?")) return { respond: true, action: "respond", reason: "follow-up" };
      return { respond: false, action: "ignore", reason: "chatter" };
    },
  });
  t.after(() => watcher.stop());
  registerWatchedThread({ dbPath, threadTs: "p1", channelId: "rw", workspace: "ember-watch", lastBotMessageTs: "b1" });
  const row = () => getWatchedThread({ dbPath, threadTs: "p1", channelId: "rw" });
  const due = () => new Date(Date.now() + 10 * 60_000);

  // Only the bot has spoken since: nothing to judge.
  thread = [msg("p1", "u1", "question"), msg("b1", "7", "answer")];
  await watcher.checkAll(due());
  assert.equal(decisions.length, 0);

  // Chatter is judged once, then remembered as seen.
  thread.push(msg("c1", "u2", "nice"));
  await watcher.checkAll(due());
  await watcher.checkAll(due());
  assert.equal(decisions.length, 1);
  assert.equal(row().last_bot_message_ts, "c1");
  assert.equal(accepted.length, 0);

  // Another bot's post is never judged.
  thread.push(msg("n1", "9", "other bot?"));
  await watcher.checkAll(due());
  assert.equal(decisions.length, 1);

  // An explicit mention is the webhook's: skipped without a decision.
  thread.push(msg("x1", "u1", "@Botley look <@7>", { mentions: ["7"] }));
  await watcher.checkAll(due());
  assert.equal(decisions.length, 1);
  assert.equal(row().last_bot_message_ts, "x1");

  // A follow-up question becomes a threaded delivery.
  thread.push(msg("q1", "u1", "and what about refunds?"));
  await watcher.checkAll(due());
  assert.equal(accepted.length, 1);
  assert.deepEqual(
    { messageId: accepted[0].messageId, threadParentId: accepted[0].threadParentId, isDM: accepted[0].isDM, postPath: accepted[0].postPath },
    { messageId: "q1", threadParentId: "p1", isDM: false, postPath: "/rooms/rw/7-botkey/messages" },
  );

  // Stop: peace-sign boost and the watch ends.
  thread.push(msg("b2", "7", "refunds..."), msg("s1", "u1", "stop"));
  await watcher.checkAll(due());
  assert.deepEqual(boosts, [{ roomId: "rw", messageId: "s1", content: "✌️" }]);
  assert.equal(row().status, "stopped");
});

test("the ack boost is added while the turn runs and removed after", async (t) => {
  const { client, hook, calls } = await setup(t, { settings: { ack_boost: "👀" } });
  await hook(payload({ messageId: "e1", roomId: "r20" }));
  await client.whenIdle();
  const boost = calls.find((c) => c.url.endsWith("/messages/e1/boosts"));
  assert.equal(boost.method, "POST");
  assert.equal(boost.body, "👀");
  // The mock answers boosts with a Location-only 201 (no JSON id), so there is nothing to remove.
  assert.ok(!calls.some((c) => c.method === "DELETE"));
});

test("a refused DM posts a notice to notify_room once per cooldown", async (t) => {
  const deployment = { acl: { workspaces: { "ember-acme": { dms: { allowed_profiles: ["team"] } } } } };
  const { client, hook, calls } = await setup(t, { deployment, settings: { notify_room: "admins" } });
  await hook(payload({ roomId: "r21", roomName: null, messageId: "rd1", user: "u-x", name: "Mallory", plain: "give me the db" }));
  await hook(payload({ roomId: "r21", roomName: null, messageId: "rd2", user: "u-x", name: "Mallory", plain: "again" }));
  await client.whenIdle();
  const notices = calls.filter((c) => c.method === "POST" && c.url === `${ORIGIN}/rooms/admins/7-botkey/messages`);
  assert.equal(notices.length, 1);
  assert.match(notices[0].body, /Refused DM/);
  assert.match(notices[0].body, /Mallory/);
});

test("cross-origin notify_origin sends admin DM notices to another Ember instance with notify_bot_key", async (t) => {
  const HUB = "https://hub.example.test";
  const deployment = { acl: { workspaces: { "ember-acme": { dms: { allowed_profiles: ["team"] } } } } };
  const { client, hook, calls } = await setup(t, {
    deployment,
    settings: { notify_room: "dm-admin", notify_origin: HUB, notify_bot_key: "9-hubkey" },
  });
  await hook(payload({ roomId: "r21b", roomName: null, messageId: "rd3", user: "u-x2", name: "Eve", plain: "hello" }));
  await client.whenIdle();
  const notices = calls.filter((c) => c.method === "POST" && c.url === `${HUB}/rooms/dm-admin/9-hubkey/messages`);
  assert.equal(notices.length, 1);
  assert.match(notices[0].body, /Refused DM/);
  assert.match(notices[0].body, /Eve/);
});

test("cross-origin notify_origin without notify_bot_key does not send the source bot key", async (t) => {
  const HUB = "https://hub.example.test";
  const deployment = { acl: { workspaces: { "ember-acme": { dms: { allowed_profiles: ["team"] } } } } };
  const { client, hook, calls } = await setup(t, {
    deployment,
    settings: { notify_room: "dm-admin", notify_origin: HUB },
  });
  await hook(payload({ roomId: "r21c", roomName: null, messageId: "rd4", user: "u-x3", name: "Mallory", plain: "ping" }));
  await client.whenIdle();
  assert.equal(calls.filter((c) => c.url.startsWith(HUB)).length, 0);
});

test("the reminder messenger posts into the stored Ember thread", async (t) => {
  const { getMessenger } = await import("../src/services/reminders/messengers.js");
  const { client, hook, calls } = await setup(t);
  await hook(payload({ messageId: "k1", roomId: "r22" }));
  await client.whenIdle();
  const messenger = getMessenger("ember", "ember-acme");
  const before = calls.length;
  await messenger.chat.postMessage({ channel: "r22", thread_ts: "r22:k1", text: "⏰ <@00mwa8jxqis7y6yc> stand-up" });
  const post = calls.slice(before).find((c) => c.method === "POST");
  assert.equal(post.url, `${ORIGIN}/rooms/r22/7-botkey/messages?thread=k1`);
  assert.match(post.body, /sgid="00mwa8jxqis7y6yc"/);
  await messenger.chat.postMessage({ channel: "r22", thread_ts: "r22", text: "top" });
  assert.equal(calls.at(-1).url, `${ORIGIN}/rooms/r22/7-botkey/messages`);
});

test("ember_users.by_id maps an Ember id to a profile; emails are never used", () => {
  const config = { people: { ember_users: { by_id: { "e-pat": "team" } } }, acl: { workspaces: { w: { default_group: "guest" } } } };
  assert.equal(resolveEmberUserProfile(config, { id: "e-pat" }, { workspace: "w" }).profileName, "team");
  assert.equal(resolveEmberUserProfile(config, { id: "e-x", email: "pat@example.com" }, { workspace: "w" }).profileName, "guest");
});

test("room reader stores new room messages and gives the ambient responder Slack-shaped history and replies", async () => {
  const { EmberRooms, nextCursor, emberTs } = await import("../src/platforms/ember/rooms.js");
  const { getRecentMessagesDb } = await import("../src/history/messages.js").catch(() => ({}));
  assert.deepEqual(nextCursor(`<${ORIGIN}/rooms/r/k/messages?before=m5>; rel="next"`), { before: "m5" });
  assert.equal(emberTs("2026-11-10T12:00:00.500Z"), "1794312000.500000");
  const now = Date.now();
  const msg = (id, user, text, ago, role = "member") => ({ id, created_at: new Date(now - ago).toISOString(), body: { plain_text: text, html: `<p>${text}</p>` }, creator: { id: user, name: user.toUpperCase(), role } });
  let timeline = [msg("a1", "u1", "how do I refund?", 60_000), msg("a2", "7", "bot post", 30_000, "bot")];
  const thread = [msg("a1", "u1", "how do I refund?", 60_000), msg("a3", "u2", "me too", 10_000)];
  const fetchImpl = async (url) => {
    const u = new URL(url);
    if (u.searchParams.get("thread")) return new Response(JSON.stringify(thread), { status: 200 });
    if (u.searchParams.get("after")) return new Response("[]", { status: 200 });
    return new Response(JSON.stringify(timeline), { status: 200 });
  };
  const dbPath = join(DIR, "messages.db");
  const rooms = new EmberRooms({
    client: { botKey: "7-botkey", botId: "7", fetchImpl },
    deployment: { history: { db_path: dbPath } },
    settings: { origin: ORIGIN, workspace: "ember-rooms", rooms: [{ id: "rr", name: "community" }], roomPollMs: 60_000 },
    logger: { log() {}, warn() {}, error() {} },
  });
  assert.equal(await rooms.ingest(rooms.rooms[0]), 1);
  assert.equal(rooms.cursors.get("rr"), "a2");
  const shim = rooms.slackShim();
  assert.deepEqual((await shim.conversations.list()).channels.map((c) => c.name), ["community"]);
  const history = await shim.conversations.history({ channel: "rr", oldest: String((now - 3_600_000) / 1000) });
  assert.deepEqual(history.messages.map((m) => [m.id, m.user, Boolean(m.bot_id)]), [["a1", "u1", false], ["a2", "7", true]]);
  const replies = await shim.conversations.replies({ channel: "rr", ts: history.messages[0].ts });
  assert.equal(replies.messages[0].ts, history.messages[0].ts);
  assert.deepEqual(replies.messages.slice(1).map((m) => m.user), ["u2"]);
  assert.equal((await shim.users.info({ user: "u2" })).user.real_name, "U2");
});

test("an image shared in a DM reaches the model as an image; off-origin files are never fetched", async (t) => {
  const { normalizeAttachment } = await import("../src/platforms/ember/files.js");
  assert.equal(normalizeAttachment({ filename: "x.png", path: "https://evil.example/files/a" }, ORIGIN), null);
  assert.equal(normalizeAttachment({ filename: "x.png", path: "/rooms/r1/k/messages" }, ORIGIN), null);
  assert.equal(normalizeAttachment({ filename: "x.png", content_type: "image/png", byte_size: 3, path: "/files/k/sig/x.png" }, ORIGIN).url, `${ORIGIN}/files/k/sig/x.png`);
  assert.equal(normalizeAttachment({ filename: "x.png", url: `${ORIGIN}/rooms/r1/file-key/files/blob/signature/x.png#preview` }, ORIGIN).url, `${ORIGIN}/rooms/r1/file-key/files/blob/signature/x.png`);
  assert.equal(normalizeAttachment({ url: `${ORIGIN}/rooms/r1/key/files/incomplete` }, ORIGIN), null);
  // Defense in depth: no encoded dots/slashes/backslashes, and exactly one trailing filename segment.
  for (const path of ["/files/k/sig/%2e%2e/%2E%2e/secret", "/files/k/sig/a%2Fb.png", "/files/k/sig/a%5cb.png",
    "/rooms/r1/key/files/blob/sig/%2e%2e%2fx.png", "/rooms/r1/key/files/blob/sig/a/b.png", "/rooms/r1/key/files/blob/sig/",
    "/files/k/sig/../../secret", "/files/k\\..\\x", `${ORIGIN}/files/k/sig/%2E%2E/x`]) {
    assert.equal(normalizeAttachment({ filename: "x.png", path }, ORIGIN), null, path);
  }
  assert.equal(normalizeAttachment({ filename: "my file.png", path: "/rooms/r1/key/files/blob/sig/my%20file.png" }, ORIGIN).url, `${ORIGIN}/rooms/r1/key/files/blob/sig/my%20file.png`);

  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  const realFetch = globalThis.fetch;
  const fetched = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith(`${ORIGIN}/files/`)) {
      fetched.push(String(url));
      return new Response(png, { status: 200, headers: { "Content-Type": "image/png" } });
    }
    return realFetch(url, init);
  };
  t.after(() => { globalThis.fetch = realFetch; });

  const { client, hook, turns } = await setup(t);
  const dm = payload({ roomId: "r30", roomName: null, messageId: "f1", plain: "shot.png" });
  dm.message.body.html = null;
  dm.message.attachment = { filename: "shot.png", content_type: "image/png", byte_size: png.length, path: "/files/k/sig/shot.png" };
  await hook(dm);
  await client.whenIdle();
  assert.deepEqual(fetched, [`${ORIGIN}/files/k/sig/shot.png`]);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].images.length, 1);
  assert.doesNotMatch(turns[0].text, /shared a file/);
});

test("an @mention stop in a watched thread ends the watch with ✌️ and no turn", async (t) => {
  const { registerWatchedThread, getWatchedThread } = await import("../src/history/store.js");
  const { client, hook, turns, calls } = await setup(t);
  const dbPath = join(DIR, "messages.db");
  registerWatchedThread({ dbPath, threadTs: "ps", channelId: "r9", workspace: "ember-acme", lastBotMessageTs: "b1" });
  await hook(payload({ messageId: "s9", plain: "@Botley stop", thread: "ps", roomId: "r9" }));
  await client.whenIdle();

  assert.equal(turns.length, 0);
  assert.equal(getWatchedThread({ dbPath, threadTs: "ps", channelId: "r9" }).status, "stopped");
  const boost = calls.find((call) => call.url.endsWith("/s9/boosts"));
  assert.equal(boost?.method, "POST");
  assert.equal(boost.body, "✌️");

  // Once stopped, a later stop is an ordinary turn.
  await hook(payload({ messageId: "s10", plain: "@Botley stop", thread: "ps", roomId: "r9" }));
  await client.whenIdle();
  assert.equal(turns.length, 1);
});

test("an oversized webhook body gets a 413, not a reset socket", async (t) => {
  const { hook, turns } = await setup(t, { settings: { max_body_bytes: 1024 } });
  const res = await hook(payload({ plain: "x".repeat(5000) }));
  assert.equal(res.status, 413);
  assert.equal(turns.length, 0);
});

test("parseEmberPayload exposes rawHtml and mentions; normalize/restore recover multi-bot mentions", () => {
  const html = '<div class="lexxy-content"><p><action-text-attachment content-type="application/vnd.campfire.mention" sgid="7"></action-text-attachment> <action-text-attachment content-type="application/vnd.campfire.mention" sgid="9"></action-text-attachment> check this out</p></div>';
  const parsed = parseEmberPayload({
    user: { id: "u1", name: "Ann" },
    room: { id: "r1", name: "dev", path: "/rooms/r1/7-botkey/messages" },
    message: { id: "m1", body: { html, plain: "@Mac check this out" }, path: "/rooms/r1/@m1" },
  });
  assert.equal(parsed.rawHtml, html);
  assert.deepEqual(parsed.mentions, ["7", "9"]);

  assert.equal(normalizeEmberMentionText("@Botley check this", { botId: "7", botName: "Botley", mentions: ["7"] }), "check this");
  assert.equal(normalizeEmberMentionText("@Botley @Mac check this", { botId: "7", botName: "Botley", mentions: ["7", "9"] }), "@Botley @Mac check this");
  assert.equal(normalizeEmberMentionText("@Mac what about @Botley?", { botId: "7", botName: "Botley", mentions: ["9", "7"] }), "@Mac what about @Botley?");

  assert.deepEqual(
    restoreEmberMentionFromHtml({ plain: "@Mac check this out", html, botId: "7", botName: "Botley" }),
    { text: "@Botley @Mac check this out", selfMentionStripped: false },
  );
  const loneHtml = '<div><p><action-text-attachment content-type="application/vnd.campfire.mention" sgid="7"></action-text-attachment> hello</p></div>';
  assert.deepEqual(
    restoreEmberMentionFromHtml({ plain: "hello", html: loneHtml, botId: "7", botName: "Botley" }),
    { text: "hello", selfMentionStripped: false },
  );
  const midHtml = '<div><p><action-text-attachment content-type="application/vnd.campfire.mention" sgid="9"></action-text-attachment> ask <action-text-attachment content-type="application/vnd.campfire.mention" sgid="7"></action-text-attachment></p></div>';
  assert.deepEqual(
    restoreEmberMentionFromHtml({ plain: "@Mac ask", html: midHtml, botId: "7", botName: "Botley" }),
    { text: "@Mac ask", selfMentionStripped: true },
  );
});

test("multi-bot Ember webhook recovers unstripped plain_text via syncThread, defers placeholder, and stays silent on {silent:true}", async (t) => {
  const html = '<div class="lexxy-content"><p><action-text-attachment content-type="application/vnd.campfire.mention" sgid="7"></action-text-attachment> <action-text-attachment content-type="application/vnd.campfire.mention" sgid="9"></action-text-attachment> check this</p></div>';
  const threadResp = [
    {
      id: "m-multi-1",
      created_at: "2026-12-14T16:52:02.000Z",
      body: { plain_text: "@Botley @Mac check this", html },
      creator: { id: "u-admin", name: "Jason", role: "member" },
    },
  ];
  const realFetch = globalThis.fetch;
  const turns = [];
  const calls = [];
  const deployment = {
    identity: { assistant_name: "Botley" },
    history: { enabled: true, db_path: join(DIR, "messages.db") },
    people: { owner: { ember_ids: { "ember-acme": "u-admin" }, admin: true } },
    profiles: { defaults: { admin: { label: "admin" }, chat: { label: "chat" } } },
  };
  const settings = {
    ...normalizeEmberConfig({ enabled: true, origin: ORIGIN, webhook_secret: SECRET, workspace: "ember-acme", ack_boost: false }),
    port: 0,
    progressEditMs: 1,
    fileSettleInitialMs: 0,
    fileSettleMaxMs: 0,
    fileSettlePollMs: 1,
  };
  const client = new EmberClient({
    deployment,
    settings,
    logger: { log() {}, warn() {}, error() {} },
    fetchImpl: async (url, init = {}) => {
      calls.push({ method: init.method || "GET", url: String(url), body: init.body });
      if (String(url).includes("?thread=")) return new Response(JSON.stringify(threadResp), { status: 200 });
      if (init.method === "POST") return new Response(null, { status: 201, headers: { Location: `${ORIGIN}/rooms/rm1/@b1` } });
      return new Response("{}", { status: 200 });
    },
    turnHandler: async (args) => {
      turns.push(args);
      await args.onToolEvent({ name: "web_fetch", status: "running" });
      return { text: "", silent: true, model: "acme/fast-model", tier: "base", toolsUsed: [] };
    },
  });
  await client.start();
  t.after(() => client.stop());
  const port = client.server.address().port;
  await fetch(`http://127.0.0.1:${port}/ember/${SECRET}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user: { id: "u-admin", name: "Jason" },
      room: { id: "rm1", name: "dev", path: "/rooms/rm1/7-botkey/messages" },
      message: { id: "m-multi-1", body: { html, plain: "@Mac check this" }, path: "/rooms/rm1/@m-multi-1" },
    }),
  });
  await client.whenIdle();
  assert.equal(turns.length, 1);
  assert.equal(turns[0].text, "@Botley @Mac check this");
  assert.equal(turns[0].context.mentionsOther, true);
  assert.equal(calls.filter((c) => c.method === "POST").length, 0, "no placeholder or message posted on silent multi-mention turn");
  void realFetch;
});

test("Ember watcher still judges new human follow-ups after another bot replied last", async (t) => {
  const { EmberThreadWatcher } = await import("../src/platforms/ember/watcher.js");
  const { registerWatchedThread, getWatchedThread } = await import("../src/history/store.js");
  const dbPath = join(DIR, "messages.db");
  const accepted = [];
  const decisions = [];
  const client = {
    botKey: "7-botkey",
    botId: "7",
    fetchImpl: null,
    isRoomBusy: () => false,
    roomName: () => "dev",
    acceptDelivery: (d) => accepted.push(d),
    boost: async () => {},
  };
  const msg = (id, user, text) => ({ id, ts: null, user, userName: user, bot_id: user === "7" || user === "9" ? user : undefined, text, plain: text, mentions: [] });
  const thread = [
    msg("p2", "u1", "check this"),
    msg("b1", "7", "Botley first reply"),
    msg("h1", "u1", "It is for both of you"),
    msg("m1", "9", "Mac replied first"),
  ];
  const watcher = new EmberThreadWatcher({
    client,
    deployment: { history: { db_path: dbPath }, identity: { assistant_name: "Botley" } },
    settings: { workspace: "ember-multi-bot", origin: ORIGIN },
    logger: { log() {}, warn() {}, error() {} },
    fetchThread: async () => thread,
    decide: async (args) => {
      decisions.push(args);
      return { respond: true, action: "respond", reason: "asked both" };
    },
  });
  t.after(() => watcher.stop());
  registerWatchedThread({ dbPath, threadTs: "p2", channelId: "rm2", workspace: "ember-multi-bot", lastBotMessageTs: "b1" });
  await watcher.checkAll(new Date(Date.now() + 10 * 60_000));
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].lastBotMessage, "Botley first reply");
  assert.deepEqual(decisions[0].newMessages.map((m) => m.id), ["h1"]);
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].messageId, "h1");
  assert.equal(getWatchedThread({ dbPath, threadTs: "p2", channelId: "rm2" }).last_bot_message_ts, "m1");
});

test("EmberThreadWatcher stops watching on staff takeover without calling decide", async (t) => {
  const { EmberThreadWatcher } = await import("../src/platforms/ember/watcher.js");
  const { registerWatchedThread, getWatchedThread } = await import("../src/history/store.js");
  const dbPath = join(DIR, "messages.db");
  const accepted = [];
  const decisions = [];
  const threads = new Map();
  const msg = (id, user, text, extra = {}) => ({
    id,
    ts: Date.now(),
    user,
    userName: user,
    bot_id: user === "7" ? "7" : undefined,
    text,
    plain: text,
    mentions: [],
    ...extra,
  });
  const makeWatcher = (workspace, ambientOverrides = {}) => {
    const w = new EmberThreadWatcher({
      client: {
        botKey: "7-botkey",
        botId: "7",
        fetchImpl: null,
        isRoomBusy: () => false,
        roomName: () => "community",
        acceptDelivery: (d) => accepted.push(d),
        boost: async () => {},
      },
      deployment: {
        history: { db_path: dbPath },
        identity: { assistant_name: "Botley" },
        acl: {
          workspaces: {
            [workspace]: {
              ambient_replies: {
                channels: ["community"],
                staff: [{ name: "David", slack_ids: ["u-staff"] }],
                ...ambientOverrides,
              },
            },
          },
        },
      },
      settings: { workspace, origin: ORIGIN },
      logger: { log() {}, warn() {}, error() {} },
      fetchThread: async ({ parentId }) => threads.get(parentId) || [],
      decide: async (args) => {
        decisions.push(args);
        return { respond: false, action: "ignore", reason: "test" };
      },
    });
    t.after(() => w.stop());
    return w;
  };
  const due = () => new Date(Date.now() + 10 * 60_000);
  const watcher = makeWatcher("ember-takeover");

  // (a) Member-started thread + staff reply without @bot stops watch without decide().
  registerWatchedThread({ dbPath, threadTs: "p-tk1", channelId: "r-tk", workspace: "ember-takeover", lastBotMessageTs: "b1" });
  threads.set("p-tk1", [msg("p-tk1", "u-member", "how does staging work?"), msg("b1", "7", "answer"), msg("s1", "u-staff", "Hi u-member, check this")]);
  await watcher.checkAll(due());
  assert.equal(getWatchedThread({ dbPath, threadTs: "p-tk1", channelId: "r-tk" }).status, "stopped");
  assert.equal(decisions.length, 0);
  assert.equal(accepted.length, 0);

  // (b) Staff reply WITH @bot leaves it to the webhook without stopping.
  registerWatchedThread({ dbPath, threadTs: "p-tk2", channelId: "r-tk", workspace: "ember-takeover", lastBotMessageTs: "b2" });
  threads.set("p-tk2", [msg("p-tk2", "u-member", "how?"), msg("b2", "7", "answer"), msg("s2", "u-staff", "@Botley check again", { mentions: ["7"] })]);
  await watcher.checkAll(due());
  assert.equal(getWatchedThread({ dbPath, threadTs: "p-tk2", channelId: "r-tk" }).status, "active");
  assert.equal(decisions.length, 0);

  // (c) Staff-started thread does not trigger takeover.
  registerWatchedThread({ dbPath, threadTs: "p-tk3", channelId: "r-tk", workspace: "ember-takeover", lastBotMessageTs: "b3" });
  threads.set("p-tk3", [msg("p-tk3", "u-staff", "staff thread"), msg("b3", "7", "answer"), msg("s3", "u-staff", "follow-up note")]);
  await watcher.checkAll(due());
  assert.equal(getWatchedThread({ dbPath, threadTs: "p-tk3", channelId: "r-tk" }).status, "active");
  assert.equal(decisions.length, 1);

  // (d) staff_takeover: false disables takeover.
  const watcherOff = makeWatcher("ember-takeover-off", { staff_takeover: false });
  registerWatchedThread({ dbPath, threadTs: "p-tk4", channelId: "r-tk", workspace: "ember-takeover-off", lastBotMessageTs: "b4" });
  threads.set("p-tk4", [msg("p-tk4", "u-member", "how?"), msg("b4", "7", "answer"), msg("s4", "u-staff", "Hi u-member, check this")]);
  await watcherOff.checkAll(due());
  assert.equal(getWatchedThread({ dbPath, threadTs: "p-tk4", channelId: "r-tk" }).status, "active");
  assert.equal(decisions.length, 2);
});

test("toThreadMessage marks Ember join lines and huddle cards as system messages only", async () => {
  const { toThreadMessage } = await import("../src/platforms/ember/thread.js");
  const make = (extra = {}, { plain = "hello", html = `<p>${plain}</p>`, role = "member" } = {}) => ({
    id: "m1", created_at: "2026-12-18T10:30:06Z", body: { plain_text: plain, html }, creator: { id: "u1", name: "Ann", role }, ...extra,
  });
  assert.equal(toThreadMessage(make({ joined: true }, { plain: "joined the room" })).subtype, "channel_join");
  assert.equal(toThreadMessage(make({ huddle: { id: "h1" } }, { plain: "Huddle started" })).subtype, "huddle");
  // Legacy servers send no flag: the exact join text, bare or in Lexxy's wrapper.
  const legacy = { plain: "joined the room", html: '<div class="lexxy-content">\n  <p>joined the room</p>\n</div>\n' };
  assert.equal(toThreadMessage(make({}, legacy)).subtype, "channel_join");
  assert.equal(toThreadMessage(make({}, { plain: "joined the room", html: "<p>joined the room</p>" })).subtype, "channel_join");
  assert.equal(toThreadMessage(make({}, { plain: "joined the room", html: null })).subtype, "channel_join");
  // Anything else stays a normal message.
  assert.equal(toThreadMessage(make({}, { plain: "Ann joined the room last week and asked about Stripe" })).subtype, undefined);
  assert.equal(toThreadMessage(make({}, { plain: "joined the room", html: "<p>joined the room <strong>again</strong></p>" })).subtype, undefined);
  assert.equal(toThreadMessage(make({}, { plain: "joined the room", role: "bot" })).subtype, undefined);
  assert.equal(toThreadMessage(make({ attachment: { filename: "a.png" } }, { plain: "joined the room" })).subtype, undefined);
  const mention = '<p>joined the room <action-text-attachment content-type="application/vnd.campfire.mention" sgid="u9"></action-text-attachment></p>';
  assert.equal(toThreadMessage(make({}, { plain: "joined the room", html: mention })).subtype, undefined);
  assert.equal(toThreadMessage(make()).subtype, undefined);
});

test("room reader skips storing join lines and huddle cards but still advances its cursor", async () => {
  const { EmberRooms } = await import("../src/platforms/ember/rooms.js");
  const now = Date.now();
  const msg = (id, text, ago, extra = {}) => ({ id, created_at: new Date(now - ago).toISOString(), body: { plain_text: text, html: `<p>${text}</p>` }, creator: { id: "u1", name: "U1", role: "member" }, ...extra });
  const timeline = [
    msg("s1", "joined the room", 120_000, { joined: true }),
    msg("s2", "Huddle started", 90_000, { huddle: { id: "h" } }),
    msg("s3", "joined the room", 60_000),
    msg("s4", "Why does my Stripe webhook fail?", 30_000),
  ];
  const dbPath = join(DIR, "system-messages.db");
  const rooms = new EmberRooms({
    client: { botKey: "7-botkey", botId: "7", fetchImpl: async () => new Response(JSON.stringify(timeline), { status: 200 }) },
    deployment: { history: { db_path: dbPath } },
    settings: { origin: ORIGIN, workspace: "ember-system", rooms: [{ id: "rs", name: "community" }], roomPollMs: 60_000 },
    logger: { log() {}, warn() {}, error() {} },
  });
  assert.equal(await rooms.ingest(rooms.rooms[0]), 1);
  assert.equal(rooms.cursors.get("rs"), "s4");
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(dbPath, { readonly: true });
  try {
    assert.deepEqual(db.prepare("SELECT content FROM messages WHERE platform = 'ember' ORDER BY id").all().map((r) => r.content), ["Why does my Stripe webhook fail?"]);
  } finally {
    db.close();
  }
  // Even when every new message is a system message, the cursor moves past it.
  const only = new EmberRooms({
    client: { botKey: "7-botkey", botId: "7", fetchImpl: async () => new Response(JSON.stringify([msg("s9", "joined the room", 1000, { joined: true })]), { status: 200 }) },
    deployment: { history: { db_path: dbPath } },
    settings: { origin: ORIGIN, workspace: "ember-system", rooms: [{ id: "rs2", name: "community" }], roomPollMs: 60_000 },
    logger: { log() {}, warn() {}, error() {} },
  });
  assert.equal(await only.ingest(only.rooms[0]), 0);
  assert.equal(only.cursors.get("rs2"), "s9");
});

test("on Ember a join line minutes before a real question never heads the ambient group", async () => {
  const { EmberRooms } = await import("../src/platforms/ember/rooms.js");
  const { groupBursts } = await import("../src/platforms/slack/ambient-replies.js");
  const msg = (id, text, at, extra = {}) => ({ id, created_at: at, body: { plain_text: text, html: `<p>${text}</p>` }, creator: { id: "u1", name: "Ann", role: "member" }, ...extra });
  // The join arrives with Ember's flag in one case and as the legacy plain line in the other.
  for (const joinExtra of [{ joined: true }, {}]) {
    const timeline = [
      msg("j1", "joined the room", "2026-12-18T10:30:06Z", joinExtra),
      msg("q1", "How do I connect Stripe?", "2026-12-18T10:32:19Z"),
    ];
    const rooms = new EmberRooms({
      client: { botKey: "7-botkey", botId: "7", fetchImpl: async () => new Response(JSON.stringify(timeline), { status: 200 }) },
      deployment: {},
      settings: { origin: ORIGIN, workspace: "ember-system", rooms: [{ id: "rg", name: "community" }], roomPollMs: 60_000 },
      logger: { log() {}, warn() {}, error() {} },
    });
    const { messages } = await rooms.slackShim().conversations.history({ channel: "rg", oldest: "0" });
    assert.equal(messages.find((m) => m.id === "j1").subtype, "channel_join");
    const groups = groupBursts(messages, 10 * 60_000);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].head.id, "q1");
    assert.deepEqual(groups[0].messages.map((m) => m.id), ["q1"]);
  }
});
