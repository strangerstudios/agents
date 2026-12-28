import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { AndroidChannelClient, activityLabel, replyToolCalls, isSessionResetCommand } from "../src/platforms/android/client.js";
import { normalizeAndroidConfig } from "../src/platforms/android/config.js";
import { classifyPost, normalizeOutgoingText } from "../src/platforms/android/messenger.js";
import { resolveAndroidProfile } from "../src/config/resolve-profile.js";
import { postSkillOutput } from "../src/runtime/skills/output.js";
import { getPending } from "../src/runtime/skills/registry.js";
import { writeBuiltinExport } from "../src/runtime/upload-paths.js";

const SECRET = "test-secret-0123456789abcdef";

async function setup(t, { turnHandler, uploadRoots } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "android-channel-"));
  const calls = { turns: [], logs: [] };
  const deployment = {
    identity: { assistant_name: "Botley" },
    history: { enabled: true, db_path: join(dir, "messages.db") },
    people: { owner: { emails: ["owner@example.com"], admin: true } },
    profiles: { defaults: { admin: { label: "admin" }, chat: { label: "chat" } } },
    ...(uploadRoots ? { uploads: { allowed_roots: uploadRoots(dir) } } : {}),
  };
  const settings = {
    ...normalizeAndroidConfig({ enabled: true, secret: SECRET, person: "owner" }, { historyDbPath: deployment.history.db_path }),
    port: 0,
  };
  const client = new AndroidChannelClient({
    deployment,
    settings,
    logger: { log(line) { calls.logs.push(line); }, warn() {}, error(line) { calls.logs.push(line); } },
    turnHandler: turnHandler || (async (args) => {
      calls.turns.push(args);
      await args.onToolEvent({ name: "recall_memory", status: "running" });
      await args.onToolEvent({ name: "recall_memory", status: "done" });
      return { text: `echo: ${args.text}`, model: "acme/fast-model", tier: "base", toolsUsed: ["recall_memory"] };
    }),
  });
  await client.start();
  const port = client.server.address().port;
  t.after(async () => {
    await client.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const api = async (method, path, body, { auth = SECRET } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const type = res.headers.get("content-type") || "";
    return { status: res.status, body: type.includes("json") ? await res.json() : await res.text(), headers: res.headers };
  };
  return { client, api, port, dir, calls, deployment };
}

// Minimal SSE reader: collects parsed frames until `until(frames)` is true.
function readEvents(port, path, { lastEventId, until, timeoutMs = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    const frames = [];
    const req = http.get({
      host: "127.0.0.1", port, path,
      headers: { Authorization: `Bearer ${SECRET}`, ...(lastEventId ? { "Last-Event-ID": String(lastEventId) } : {}) },
    }, (res) => {
      let buffer = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const raw = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const frame = {};
          for (const line of raw.split("\n")) {
            const [key, ...rest] = line.split(": ");
            if (key === "id") frame.id = Number(rest.join(": "));
            if (key === "event") frame.event = rest.join(": ");
            if (key === "data") frame.data = JSON.parse(rest.join(": "));
          }
          if (frame.event) frames.push(frame);
          if (until?.(frames)) {
            req.destroy();
            resolve(frames);
            return;
          }
        }
      });
    });
    req.on("error", (err) => { if (err.code !== "ECONNRESET") reject(err); });
    setTimeout(() => { req.destroy(); resolve(frames); }, timeoutMs).unref();
  });
}

test("auth: health is open, everything else needs the bearer secret", async (t) => {
  const { api } = await setup(t);
  assert.deepEqual((await api("GET", "/health", null, { auth: null })).body, { ok: true });
  assert.equal((await api("GET", "/chat/health", null, { auth: null })).status, 200);
  assert.equal((await api("GET", "/threads", null, { auth: null })).status, 401);
  assert.equal((await api("GET", "/threads", null, { auth: "wrong" })).status, 401);
  assert.equal((await api("GET", "/threads")).status, 200);
});

test("thread CRUD: create, list newest first, rename, mark read, delete", async (t) => {
  const { api } = await setup(t);
  const a = (await api("POST", "/threads", { title: "First" })).body.thread;
  const b = (await api("POST", "/chat/threads", {})).body.thread;
  assert.match(a.id, /^t_/);
  assert.equal(a.busy, false);
  assert.equal(a.unread, 0);
  await api("PATCH", `/threads/${b.id}`, { title: "Renamed" });
  const list = (await api("GET", "/threads")).body.threads;
  assert.deepEqual(list.map((x) => x.id), [b.id, a.id]);
  assert.equal(list[0].title, "Renamed");
  assert.deepEqual((await api("DELETE", `/threads/${a.id}`)).body, { ok: true });
  assert.equal((await api("GET", `/threads/${a.id}/messages`)).status, 404);
});

test("POST message with wait returns the final reply; turn context is admin android", async (t) => {
  const { api, calls, deployment } = await setup(t);
  const thread = (await api("POST", "/threads", {})).body.thread;
  const res = await api("POST", `/threads/${thread.id}/messages`, { text: "what time is it?", wait: true, client_id: "c1", time_zone: "America/Chicago" });
  assert.equal(res.status, 200);
  assert.equal(res.body.reply, "echo: what time is it?");
  assert.equal(res.body.user_message.role, "user");
  assert.match(res.body.turn_id, /^turn_/);
  assert.deepEqual(res.body.messages.map((m) => [m.role, m.kind]), [["assistant", "reply"]]);
  assert.equal(res.body.messages[0].meta.model, "acme/fast-model");

  const { context, platformClient, abortSignal } = calls.turns[0];
  assert.equal(context.platform, "android");
  assert.equal(context.workspace, "android");
  assert.equal(context.permissionLevel, "admin");
  assert.equal(context.permissionReason, "shared_secret");
  assert.equal(context.personId, "owner");
  assert.equal(context.isDM, true);
  assert.equal(context.timeZone, "America/Chicago");
  assert.equal(context.threadId, thread.id);
  assert.ok(context.sessionId, "session id drives checkpoints");
  assert.ok(platformClient?.chat?.postMessage, "skills get a messenger");
  assert.ok(abortSignal instanceof AbortSignal);

  // Retry with the same client_id is idempotent: no second turn.
  const dup = await api("POST", `/threads/${thread.id}/messages`, { text: "what time is it?", client_id: "c1" });
  assert.equal(dup.body.duplicate, true);
  assert.equal(calls.turns.length, 1);

  // Title auto-set from the first message; unread counts the assistant reply.
  const listed = (await api("GET", "/threads")).body.threads[0];
  assert.equal(listed.title, "what time is it?");
  assert.equal(listed.unread, 1);
  await api("PATCH", `/threads/${thread.id}`, { read: true });
  assert.equal((await api("GET", "/threads")).body.threads[0].unread, 0);

  // Both sides mirrored into the gateway history DB for search_messages.
  const db = new Database(deployment.history.db_path, { readonly: true });
  const rows = db.prepare("SELECT role, content, platform, thread_id FROM messages ORDER BY id").all();
  db.close();
  assert.deepEqual(rows.map((r) => [r.role, r.platform, r.thread_id]), [["user", "android", thread.id], ["assistant", "android", thread.id]]);
});

test("history passed to handleTurn comes from the thread, oldest first", async (t) => {
  const { api, calls } = await setup(t);
  const thread = (await api("POST", "/threads", {})).body.thread;
  await api("POST", `/threads/${thread.id}/messages`, { text: "one", wait: true });
  await api("POST", `/threads/${thread.id}/log`, { role: "assistant", text: "spoken aside", source: "voice" });
  await api("POST", `/threads/${thread.id}/messages`, { text: "two", wait: true });
  const history = calls.turns[1].history;
  assert.deepEqual(history.map((h) => [h.role, h.content]), [["user", "one"], ["assistant", "echo: one"], ["assistant", "spoken aside"]]);
  assert.ok(history.every((h) => h.ts && h.user_name));
});

test("voice mode sets replyMode and kind voice; /log records without a turn", async (t) => {
  const { api, calls } = await setup(t);
  const thread = (await api("POST", "/threads", {})).body.thread;
  const res = await api("POST", `/threads/${thread.id}/messages`, { text: "hey", mode: "voice", wait: true });
  assert.equal(res.body.user_message.kind, "voice");
  assert.equal(calls.turns[0].context.replyMode, "voice");
  const logged = await api("POST", `/threads/${thread.id}/log`, { role: "user", text: "transcript", source: "voice" });
  assert.equal(logged.body.message.kind, "voice");
  assert.equal(calls.turns.length, 1);
  assert.equal((await api("POST", `/threads/${thread.id}/log`, { role: "system", text: "x" })).status, 400);
});

test("SSE streams turn lifecycle + messages and replays from Last-Event-ID", async (t) => {
  const { api, port } = await setup(t);
  const thread = (await api("POST", "/threads", {})).body.thread;
  const live = readEvents(port, `/events?thread=${thread.id}`, { until: (f) => f.some((x) => x.event === "turn.done") });
  await new Promise((r) => setTimeout(r, 50));
  await api("POST", `/threads/${thread.id}/messages`, { text: "hi", wait: true });
  const frames = await live;
  const names = frames.map((f) => f.event);
  for (const name of ["message.created", "turn.started", "turn.activity", "turn.done", "thread.updated"]) {
    assert.ok(names.includes(name), `${name} in ${names.join(",")}`);
  }
  assert.equal(frames.find((f) => f.event === "turn.activity").data.label, "Searching memory");
  const ids = frames.map((f) => f.id);
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b), "ids increase");

  const firstId = frames[0].id;
  const replay = await readEvents(port, "/events", { lastEventId: firstId, until: (f) => f.some((x) => x.event === "turn.done") });
  assert.ok(replay.every((f) => f.id > firstId));
  assert.ok(replay.some((f) => f.event === "message.created" && f.data.message.role === "assistant"));
});

test("messenger: background posts and in-place updates become message events", async (t) => {
  const { api, client, port } = await setup(t);
  const thread = (await api("POST", "/threads", {})).body.thread;
  const live = readEvents(port, "/events", { until: (f) => f.filter((x) => x.event.startsWith("message.")).length >= 3 });
  await new Promise((r) => setTimeout(r, 50));
  const m = client.messenger;
  const note = await m.chat.postMessage({ channel: "android", thread_ts: thread.id, text: "_Still working on `research` (1m)._" });
  await m.chat.update({ channel: "android", ts: note.ts, text: "_Worked on `research` for 2m._" });
  await m.chat.postMessage({ channel: "android", thread_ts: thread.id, text: "*Summary* :white_check_mark: <@U123> done", blocks: [{}] });
  const frames = (await live).filter((f) => f.event.startsWith("message."));
  assert.deepEqual(frames.map((f) => f.event), ["message.created", "message.updated", "message.created"]);
  assert.equal(frames[0].data.message.role, "status");
  assert.equal(frames[0].data.message.kind, "progress");
  assert.equal(frames[1].data.message.id, note.ts);
  assert.equal(frames[1].data.message.text, "_Worked on `research` for 2m._");
  assert.equal(frames[2].data.message.role, "assistant");
  assert.equal(frames[2].data.message.text, "*Summary* ✅ done");
  const listed = (await api("GET", `/threads/${thread.id}/messages?after=0`)).body;
  assert.equal(listed.messages.length, 2);
  assert.equal(listed.busy, false);
  assert.equal((await api("GET", `/threads/${thread.id}/messages?after=1`)).body.messages.length, 1);
  assert.equal((await api("GET", "/threads")).body.threads[0].unread, 1, "only the assistant post counts as unread");
});

test("messenger: files.uploadV2 stores the file and serves it at /files/:id", async (t) => {
  const { api, client, dir } = await setup(t);
  const thread = (await api("POST", "/threads", {})).body.thread;
  const src = join(dir, "report.html");
  writeFileSync(src, "<h1>report</h1>");
  const { createReadStream } = await import("node:fs");
  await client.messenger.files.uploadV2({ channel_id: "android", thread_ts: thread.id, initial_comment: "`research` finished.", file_uploads: [{ filename: "report.html", file: createReadStream(src) }] });
  const [message] = (await api("GET", `/threads/${thread.id}/messages`)).body.messages;
  assert.equal(message.text, "`research` finished.");
  assert.equal(message.files.length, 1);
  assert.equal(message.files[0].mime, "text/html");
  assert.match(message.files[0].url, /^\/chat\/files\/f_/);
  const file = await api("GET", message.files[0].url);
  assert.equal(file.status, 200);
  assert.equal(file.body, "<h1>report</h1>");
  assert.equal(file.headers.get("content-security-policy"), "sandbox");
});

test("[UPLOAD:] markers in a turn reply become stored files on the reply message", async (t) => {
  let uploadPath;
  const { api, dir } = await setup(t, {
    uploadRoots: (dir) => [join(dir, "uploads")],
    turnHandler: async () => ({ text: `Here you go [UPLOAD:${uploadPath}]`, model: "acme/fast-model" }),
  });
  mkdirSync(join(dir, "uploads"));
  uploadPath = join(dir, "uploads", "notes.md");
  writeFileSync(uploadPath, "# notes");
  const thread = (await api("POST", "/threads", {})).body.thread;
  const res = await api("POST", `/threads/${thread.id}/messages`, { text: "send it", wait: true });
  assert.equal(res.body.reply, "Here you go");
  const reply = res.body.messages[0];
  assert.equal(reply.files[0].name, "notes.md");
  assert.equal((await api("GET", reply.files[0].url)).body, "# notes");
});

test("[UPLOAD:] markers outside upload roots, secrets, traversal, and symlink escapes are not attached", async (t) => {
  let markers = [];
  const { api, dir } = await setup(t, {
    uploadRoots: (dir) => [join(dir, "uploads")],
    turnHandler: async () => ({ text: `Here you go ${markers.map((path) => `[UPLOAD:${path}]`).join(" ")}`, model: "acme/fast-model" }),
  });
  const root = join(dir, "uploads");
  mkdirSync(root);
  const outside = join(dir, "private-notes.md");
  writeFileSync(outside, "outside");
  writeFileSync(join(root, ".env"), "API_KEY=synthetic");
  writeFileSync(join(root, "credentials.json"), "{}");
  symlinkSync(outside, join(root, "escape.md"));
  markers = [outside, join(root, ".env"), join(root, "credentials.json"), `${root}/../private-notes.md`, join(root, "escape.md"), "/etc/hosts"];
  const thread = (await api("POST", "/threads", {})).body.thread;
  const res = await api("POST", `/threads/${thread.id}/messages`, { text: "send it", wait: true });
  const reply = res.body.messages[0];
  assert.deepEqual(reply.files, []);
  assert.equal(res.body.reply, [
    "Here you go",
    "_Attachment skipped: `private-notes.md` is outside the allowed upload locations._",
    "_Attachment skipped: `.env` looks like a sensitive file and was not attached._",
    "_Attachment skipped: `credentials.json` looks like a sensitive file and was not attached._",
    "_Attachment skipped: `private-notes.md` is outside the allowed upload locations._",
    "_Attachment skipped: `escape.md` is outside the allowed upload locations._",
    "_Attachment skipped: `hosts` is a system file and was not attached._",
  ].join("\n\n"));
  assert.ok(!JSON.stringify(res.body).includes("synthetic"), "file contents never reach the reply");
});

test("[UPLOAD:] markers fall back to default roots when none are configured, still allowing built-in exports", async (t) => {
  let markers = [];
  const { api, dir } = await setup(t, {
    turnHandler: async () => ({ text: `Done ${markers.map((path) => `[UPLOAD:${path}]`).join(" ")}`, model: "acme/fast-model" }),
  });
  const exported = writeBuiltinExport("notes.md", "# exported");
  t.after(() => rmSync(dirname(exported), { recursive: true, force: true }));
  const stray = join(dir, "stray.md");
  writeFileSync(stray, "stray");
  markers = [exported, stray];
  const thread = (await api("POST", "/threads", {})).body.thread;
  const res = await api("POST", `/threads/${thread.id}/messages`, { text: "send it", wait: true });
  const reply = res.body.messages[0];
  assert.deepEqual(reply.files.map((file) => file.name), ["notes.md"]);
  assert.equal((await api("GET", reply.files[0].url)).body, "# exported");
  assert.equal(res.body.reply, "Done\n\n_Attachment skipped: `stray.md` is outside the allowed upload locations._");
});

test("one turn per thread: a second message queues behind the first", async (t) => {
  const order = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const { api } = await setup(t, {
    turnHandler: async ({ text }) => {
      order.push(`start ${text}`);
      if (text === "first") await gate;
      order.push(`end ${text}`);
      return { text: `done ${text}` };
    },
  });
  const thread = (await api("POST", "/threads", {})).body.thread;
  const first = api("POST", `/threads/${thread.id}/messages`, { text: "first", wait: true });
  await new Promise((r) => setTimeout(r, 30));
  const second = api("POST", `/threads/${thread.id}/messages`, { text: "second", wait: true });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal((await api("GET", `/threads/${thread.id}/messages`)).body.busy, true);
  assert.deepEqual(order, ["start first"]);
  release();
  assert.equal((await first).body.reply, "done first");
  assert.equal((await second).body.reply, "done second");
  assert.deepEqual(order, ["start first", "end first", "start second", "end second"]);
});

test("stop aborts the in-flight turn through the abort signal and drops its result", async (t) => {
  const { api } = await setup(t, {
    turnHandler: ({ abortSignal }) => new Promise((_, reject) => {
      abortSignal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    }),
  });
  const thread = (await api("POST", "/threads", {})).body.thread;
  const pending = api("POST", `/threads/${thread.id}/messages`, { text: "long job", wait: true });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual((await api("POST", `/threads/${thread.id}/stop`)).body, { ok: true, stopped: true });
  const res = (await pending).body;
  assert.equal(res.stopped, true);
  assert.equal(res.reply, null);
  const messages = (await api("GET", `/threads/${thread.id}/messages`)).body.messages;
  assert.deepEqual(messages.map((m) => [m.role, m.text]), [["user", "long job"], ["status", "Stopped."]]);
  assert.deepEqual((await api("POST", `/threads/${thread.id}/stop`)).body, { ok: true, stopped: false });
});

test("wait_ms caps the wait and reports timed_out", async (t) => {
  const { api } = await setup(t, { turnHandler: () => new Promise((r) => setTimeout(() => r({ text: "late" }), 300)) });
  const thread = (await api("POST", "/threads", {})).body.thread;
  const res = (await api("POST", `/threads/${thread.id}/messages`, { text: "slow", wait: true, wait_ms: 50 })).body;
  assert.equal(res.timed_out, true);
  assert.equal(res.reply, null);
});

test("a plain 'no' answers a pending skill suggestion instead of starting a turn", async (t) => {
  const { api, calls } = await setup(t);
  const thread = (await api("POST", "/threads", {})).body.thread;
  getPending().set("m_suggestion", {
    ackTs: "m_suggestion", channelId: "android", threadTs: thread.id, userId: "owner", skillName: "research-report",
    params: {}, platform: "android", expiresAt: Date.now() + 60_000,
  });
  t.after(() => getPending().delete("m_suggestion"));
  const res = (await api("POST", `/threads/${thread.id}/messages`, { text: "no", wait: true })).body;
  assert.equal(res.handled, "skill_declined");
  assert.equal(calls.turns.length, 0);
  assert.equal(getPending().has("m_suggestion"), false);
  assert.match(res.reply, /not running `research-report`/);
});

test("images are decoded from base64 and passed through to handleTurn", async (t) => {
  const { api, calls } = await setup(t);
  const thread = (await api("POST", "/threads", {})).body.thread;
  const png = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
  await api("POST", `/threads/${thread.id}/messages`, { text: "look", images: [{ mime: "image/png", data_base64: png }], wait: true });
  const [image] = calls.turns[0].images;
  assert.equal(image.mediaType, "image/png");
  assert.ok(Buffer.isBuffer(image.buffer));
  assert.equal((await api("POST", `/threads/${thread.id}/messages`, { images: [{ mime: "text/plain", data_base64: "eA==" }] })).status, 400);
});

test("skill output formats as plain markdown for android, unchunked", async () => {
  const posts = [];
  const client = { chat: { async postMessage(a) { posts.push(a); return { ts: String(posts.length) }; } } };
  const long = `**bold** [link](https://example.com/x)\n\n${"word ".repeat(1200)}`;
  await postSkillOutput({ client, channelId: "android", threadTs: "t_1", rawOutput: long, skillName: "t", platform: "android" });
  assert.equal(posts.length, 1);
  assert.ok(posts[0].text.includes("**bold**"));
  assert.ok(posts[0].text.includes("[link](https://example.com/x)"));
  assert.equal(posts[0].blocks, undefined);
});

test("normalizeOutgoingText / classifyPost / activityLabel", () => {
  assert.equal(normalizeOutgoingText("Running `x` — :x: to undo <@U1> <https://a.example|site> 10:30:45"), "Running `x` — ❌ to undo [site](https://a.example) 10:30:45");
  assert.deepEqual(classifyPost("Running `research` in the background — tap stop to cancel."), { role: "status", kind: "skill" });
  assert.deepEqual(classifyPost("_Still working on `research` (3m)._"), { role: "status", kind: "progress" });
  assert.deepEqual(classifyPost("Here is the report"), { role: "assistant", kind: "skill" });
  assert.equal(activityLabel("recall_memory"), "Searching memory");
  assert.equal(activityLabel("trello_list_cards"), "Running Trello List Cards");
});

test("resolveAndroidProfile: configured admin person, fail-safe to chat", () => {
  const config = { people: { owner: { admin: true }, guest: { admin: false } } };
  assert.deepEqual(resolveAndroidProfile(config, { personId: "owner" }), { permissionLevel: "admin", profileName: "admin", reason: "shared_secret", personId: "owner" });
  assert.equal(resolveAndroidProfile(config, { personId: "guest" }).permissionLevel, "chat");
  assert.equal(resolveAndroidProfile(config, { personId: null }).permissionLevel, "chat");
  assert.equal(resolveAndroidProfile(config, { personId: "missing" }).personId, null);
});

test("normalizeAndroidConfig: disabled or secretless config is a no-op", () => {
  assert.equal(normalizeAndroidConfig({ enabled: false, secret: SECRET }), null);
  assert.equal(normalizeAndroidConfig({ enabled: true, secret: "short" }, { logger: { warn() {} } }), null);
  const s = normalizeAndroidConfig({ enabled: true, secret: SECRET }, { historyDbPath: "/data/x/messages.db" });
  assert.equal(s.host, "127.0.0.1");
  assert.equal(s.port, 8791);
  assert.equal(s.dbPath, "/data/x/android/android.db");
  assert.equal(s.personId, null);
  assert.equal(s.timeZone, null);
  assert.equal(normalizeAndroidConfig({ enabled: true, secret: SECRET, time_zone: "Europe/Rome" }).timeZone, "Europe/Rome");
  assert.equal(normalizeAndroidConfig({ enabled: true, secret: SECRET, time_zone: "Not/AZone" }).timeZone, null);
});

test("runWithTurnTimeout rethrows a caller abort instead of finalizing it as a timeout", async () => {
  const { runWithTurnTimeout } = await import("../src/runtime/turn-handler.js");
  const controller = new AbortController();
  controller.abort();
  let finalized = false;
  const abortError = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
  await assert.rejects(
    runWithTurnTimeout(async () => { throw abortError; }, {
      abortSignal: controller.signal,
      completedSteps: [{ toolResults: [{}] }],
      finalize: async () => { finalized = true; return { text: "x" }; },
    }),
    (err) => err === abortError,
  );
  assert.equal(finalized, false);
  // Without a caller abort the same error is still a timeout.
  const timedOut = await runWithTurnTimeout(async () => { throw abortError; }, {});
  assert.equal(timedOut.timedOut, true);
});

// 1x1 transparent PNG.
const TINY_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

async function upload(port, threadId, buffer, { type, name, auth = SECRET } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/chat/threads/${threadId}/attachments`, {
    method: "POST",
    headers: { Authorization: `Bearer ${auth}`, ...(type ? { "Content-Type": type } : {}), ...(name ? { "X-Filename": encodeURIComponent(name) } : {}) },
    body: buffer,
  });
  return { status: res.status, body: await res.json() };
}

test("attachments: upload raw bytes, reference by id, model gets vision input + path notes", async (t) => {
  const { api, port, calls } = await setup(t);
  const thread = (await api("POST", "/threads", {})).body.thread;

  const img = await upload(port, thread.id, TINY_PNG, { type: "image/png", name: "red dot.png" });
  assert.equal(img.status, 200);
  assert.match(img.body.attachment.id, /^a_/);
  assert.deepEqual({ ...img.body.attachment, id: undefined }, { id: undefined, name: "red dot.png", mime: "image/png", size: TINY_PNG.length, url: `/chat/files/${img.body.attachment.id}`, kind: "image" });

  const audio = await upload(port, thread.id, Buffer.from("fake-m4a-bytes"), { type: "audio/mp4", name: "memo.m4a" });
  assert.equal(audio.body.attachment.kind, "audio");
  const doc = await upload(port, thread.id, Buffer.from("hello from a text file"), { type: "text/plain", name: "notes.txt" });
  const bin = await upload(port, thread.id, Buffer.from([1, 2, 3]), { name: "blob.bin" });
  assert.equal(bin.body.attachment.mime, "application/octet-stream");
  assert.equal(bin.body.attachment.kind, "file");

  // Served back at /files/:id.
  const served = await fetch(`http://127.0.0.1:${port}${img.body.attachment.url}`, { headers: { Authorization: `Bearer ${SECRET}` } });
  assert.equal(served.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), TINY_PNG);

  const ids = [img, audio, doc, bin].map((r) => r.body.attachment.id);
  const res = await api("POST", `/threads/${thread.id}/messages`, { text: "what's in these?", attachment_ids: ids, wait: true });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.user_message.files.map((f) => f.id), ids);
  assert.equal(res.body.user_message.text, "what's in these?");

  const turn = calls.turns[0];
  assert.equal(turn.images.length, 1);
  assert.equal(turn.images[0].mediaType, "image/png");
  assert.match(turn.text, /^what's in these\?/);
  assert.match(turn.text, /--- Attached file: notes\.txt ---\nhello from a text file/);
  assert.match(turn.text, /Attached files saved on disk:/);
  assert.match(turn.text, /transcribe_audio/);
  for (const name of ["red dot.png", "memo.m4a", "blob.bin"]) assert.ok(turn.text.includes(`- ${name} (`), name);
  // Absolute paths under the adapter's files dir.
  const paths = [...turn.text.matchAll(/→ `([^`]+)`/g)].map((m) => m[1]);
  assert.equal(paths.length, 4);
  for (const p of paths) assert.ok(p.startsWith("/") && p.includes(`${join("android", "files")}/a_`), p);

  // A later turn's history keeps the attachment paths.
  await api("POST", `/threads/${thread.id}/messages`, { text: "and now?", wait: true });
  const earlier = calls.turns[1].history.find((m) => m.role === "user" && m.content.startsWith("what's in these?"));
  assert.match(earlier.content, /\[Files attached to this message: red dot\.png → `\/.+a_/);
});

test("attachments: attachment-only message, legacy images still work, bad ids and caps rejected", async (t) => {
  const { api, port, calls, client } = await setup(t);
  const thread = (await api("POST", "/threads", {})).body.thread;
  const other = (await api("POST", "/threads", {})).body.thread;
  const img = (await upload(port, thread.id, TINY_PNG, { type: "image/png", name: "x.png" })).body.attachment;

  const only = await api("POST", `/threads/${thread.id}/messages`, { attachment_ids: [img.id], wait: true });
  assert.equal(only.status, 200);
  assert.equal(only.body.user_message.text, "");
  assert.equal(only.body.user_message.files[0].kind, "image");
  assert.match(calls.turns[0].text, /attachment sent with no message/);

  const legacy = await api("POST", `/threads/${thread.id}/messages`, { text: "legacy", images: [{ mime: "image/png", data_base64: TINY_PNG.toString("base64") }], attachment_ids: [img.id], wait: true });
  assert.equal(legacy.status, 200);
  assert.equal(calls.turns[1].images.length, 2);

  assert.equal((await api("POST", `/threads/${other.id}/messages`, { text: "x", attachment_ids: [img.id] })).status, 400);
  assert.equal((await api("POST", `/threads/${thread.id}/messages`, { text: "x", attachment_ids: ["a_nope"] })).status, 400);
  assert.equal((await api("POST", `/threads/${thread.id}/messages`, { text: "x", attachment_ids: "a_x" })).status, 400);
  assert.equal((await upload(port, thread.id, Buffer.alloc(0), { type: "image/png" })).status, 400);
  assert.equal((await upload(port, thread.id, TINY_PNG, { type: "image/png", auth: "wrong" })).status, 401);

  client.settings.maxAttachmentBytes = 1024;
  const big = await upload(port, thread.id, Buffer.alloc(4096, 1), { type: "application/pdf", name: "big.pdf" });
  assert.equal(big.status, 413);
  // Deleting the thread removes its attachment files from disk.
  const row = client.store.getFile(img.id);
  await api("DELETE", `/threads/${thread.id}`);
  assert.equal(client.store.getFile(img.id), null);
  assert.throws(() => readFileSync(row.path));
});

test("uploadIdentity: decodes X-Filename, strips paths, fills name/mime from each other", async () => {
  const { uploadIdentity, attachmentKind } = await import("../src/platforms/android/client.js");
  assert.deepEqual(uploadIdentity(encodeURIComponent("../../etc/Résumé 1.pdf"), "application/pdf; charset=binary"), { name: "Résumé 1.pdf", mime: "application/pdf" });
  assert.deepEqual(uploadIdentity("", "image/jpeg"), { name: "attachment.jpg", mime: "image/jpeg" });
  assert.deepEqual(uploadIdentity("voice", "audio/mp4"), { name: "voice.m4a", mime: "audio/mp4" });
  assert.deepEqual(uploadIdentity("clip.mp3", ""), { name: "clip.mp3", mime: "audio/mpeg" });
  assert.equal(attachmentKind("image/svg+xml"), "file");
});

test("GET /capabilities reports the owner's tool categories and skills", async (t) => {
  const { api, deployment } = await setup(t);
  deployment.acl = { defaults: { tools: { enabled: true, allow: ["recall_memory", "find_trello_card"] }, skills: { enabled: false, allowed: [] } } };
  deployment.prompts = { tool_categories: { Trello: ["find_trello_card", "create_trello_card"] } };
  const res = await api("GET", "/capabilities");
  assert.equal(res.status, 200);
  assert.equal(res.body.profile, "admin");
  assert.equal(res.body.tools.all, false);
  assert.deepEqual(res.body.tools.categories, [
    { label: "memory recall/store", tools: ["recall_memory"] },
    { label: "Trello", tools: ["find_trello_card"] },
  ]);
  assert.deepEqual(res.body.skills, []);
  assert.equal((await api("GET", "/capabilities", null, { auth: "" })).status, 401);
});

test("a delegate turn that outlives wait_ms lands as a normal reply", async (t) => {
  const { api } = await setup(t, { turnHandler: () => new Promise((r) => setTimeout(() => r({ text: "late answer" }), 200)) });
  const thread = (await api("POST", "/threads", {})).body.thread;
  const res = (await api("POST", `/threads/${thread.id}/messages`, { text: "slow", delegate: true, wait: true, wait_ms: 50 })).body;
  assert.equal(res.timed_out, true);
  assert.equal(res.user_message.kind, "delegate");
  await new Promise((r) => setTimeout(r, 400));
  const messages = (await api("GET", `/threads/${thread.id}/messages`)).body.messages;
  const reply = messages.find((m) => m.role === "assistant");
  assert.equal(reply.kind, "reply");
  assert.equal(reply.text, "late answer");
});

test("replyToolCalls pairs trace calls with their results and falls back to names", () => {
  const trace = [
    { step: 0, phase: "call", name: "recall_memory" },
    { step: 0, phase: "call", name: "web_fetch" },
    { step: 0, phase: "result", name: "recall_memory", isError: false },
    { step: 0, phase: "result", name: "web_fetch", isError: true },
    { step: 1, phase: "call", name: "web_fetch" },
  ];
  assert.deepEqual(replyToolCalls(trace, ["recall_memory", "web_fetch"]), [
    { name: "recall_memory", ok: true },
    { name: "web_fetch", ok: false },
    { name: "web_fetch", ok: null },
  ]);
  assert.deepEqual(replyToolCalls(null, ["search_code", "search_code"]), [{ name: "search_code", ok: null }]);
  assert.deepEqual(replyToolCalls([{ phase: "meta", name: "tool_trace_omitted", tools: ["a"] }], []), []);
});

test("auto title: slash commands never title; /clear on a bound session drops an auto title only", async (t) => {
  const { client } = await setup(t);
  const thread = client.store.createThread();
  client.maybeAutoTitle(thread.id, "/model");
  assert.equal(client.store.getThread(thread.id).title, "");
  client.maybeAutoTitle(thread.id, "fix the login bug");
  assert.equal(client.store.getThread(thread.id).title, "fix the login bug");

  // Unbound: /clear goes to the model, title stays.
  client.maybeAutoTitle(thread.id, "/clear");
  assert.equal(client.store.getThread(thread.id).title, "fix the login bug");

  // Bound but the session lane is off (orphaned): /clear reaches no harness, title stays.
  client.store.updateThreadMeta(thread.id, { session: { pane_id: "p1" } });
  client.maybeAutoTitle(thread.id, "/clear");
  assert.equal(client.store.getThread(thread.id).title, "fix the login bug");

  // Bound with the lane on: /clear resets, the next message retitles.
  client.sessionBridge = { androidSessions: { enabled: true } };
  client.maybeAutoTitle(thread.id, " /clear ");
  assert.equal(client.store.getThread(thread.id).title, "");
  client.maybeAutoTitle(thread.id, "now write the release notes");
  assert.equal(client.store.getThread(thread.id).title, "now write the release notes");

  // A manual rename survives /clear.
  client.store.updateThread(thread.id, { title: "Release work" });
  client.store.updateThreadMeta(thread.id, { title_auto: false });
  client.maybeAutoTitle(thread.id, "/new");
  assert.equal(client.store.getThread(thread.id).title, "Release work");

  // A title from before the flag existed is treated as manual.
  const legacy = client.store.createThread({ title: "Old rename" });
  client.store.updateThreadMeta(legacy.id, { session: { pane_id: "p2" } });
  client.maybeAutoTitle(legacy.id, "/clear");
  assert.equal(client.store.getThread(legacy.id).title, "Old rename");
});

test("isSessionResetCommand matches bare reset commands only", () => {
  for (const s of ["/clear", "/NEW", " /reset "]) assert.equal(isSessionResetCommand(s), true, s);
  for (const s of ["/clear now", "clear", "/clearance", "/model"]) assert.equal(isSessionResetCommand(s), false, s);
});
