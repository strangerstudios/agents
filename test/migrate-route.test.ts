// localStorage import (app/api/migrate): ids come from the browser, so ownership decides what each row may touch.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as DbModule from "../lib/db";

const dataDir = mkdtempSync(join(tmpdir(), "migrate-route-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-migrate-route-0123456789";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { getDb, createThread, createProject, getThread, getMessagesForThread, getArtifactByPath, upsertArtifactByPath, upsertMessage }: typeof DbModule =
  await import("../lib/db" + ".ts");
const route = await import("../app/api/migrate/route" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
const addUser = db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, ?)");
addUser.run(1, "admin@example.com", "Admin", "admin");
addUser.run(2, "member@example.com", "Member", "member");
addUser.run(3, "botley@example.com", "Botley", "member");
const adminKey = generateApiKey(1, "cli").rawKey;
const memberKey = generateApiKey(2, "cli").rawKey;

const say = (id: string, text: string, role = "user") => ({ id, role, parts: [{ type: "text", text }] });
const texts = (threadId: string) =>
  getMessagesForThread(threadId).map((m) => (JSON.parse(String(m.parts)) as Array<{ text: string }>)[0].text);

async function migrate(body: unknown, token = memberKey) {
  const res: Response = await route.POST(
    new Request("http://example.com/api/migrate", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, body: await res.json() };
}

test("an unknown caller is refused and nothing is imported", async () => {
  const r = await migrate({ threads: [{ id: "anon" }] }, "fg_unknown");
  assert.equal(r.status, 401);
  assert.equal(getThread("anon"), null);
});

test("a new chat is created for the caller whatever owner the payload claims", async () => {
  const r = await migrate({ threads: [{ id: "fresh", title: "Launch plan", model: "acme-1", userId: 3, user_id: 3, messages: [say("f1", "hello")] }] });
  assert.deepEqual(r.body, { ok: true, created: 1, updated: 0, skipped: 0, artifactsImported: 0 });
  const thread = getThread("fresh")!;
  assert.equal(thread.user_id, 2);
  assert.equal(thread.title, "Launch plan");
  assert.equal(thread.model, "acme-1");
  assert.deepEqual(texts("fresh"), ["hello"]);
});

test("re-importing updates messages in place rather than duplicating the chat", async () => {
  const thread = { id: "again", title: "Again", messages: [say("a1", "first")] };
  await migrate({ threads: [thread] });
  const r = await migrate({ threads: [{ ...thread, messages: [say("a1", "first, edited"), say("a2", "second")] }] });
  assert.deepEqual([r.body.created, r.body.updated], [0, 1]);
  assert.deepEqual(texts("again").sort(), ["first, edited", "second"]);
});

test("another user's chat is skipped untouched, even for an admin", async () => {
  createThread({ id: "theirs", title: "New chat", model: "acme-1", userId: 3 });
  upsertMessage({ id: "t1", threadId: "theirs", role: "user", parts: [{ type: "text", text: "private" }] });
  for (const token of [memberKey, adminKey]) {
    const r = await migrate({ threads: [{ id: "theirs", title: "Taken", model: "acme-2", messages: [say("t1", "hijacked"), say("t2", "added")] }] }, token);
    assert.deepEqual([r.body.created, r.body.updated, r.body.skipped], [0, 0, 1]);
  }
  const thread = getThread("theirs")!;
  assert.deepEqual([thread.user_id, thread.title, thread.model], [3, "New chat", "acme-1"]);
  assert.deepEqual(texts("theirs"), ["private"]);
});

test("reusing another chat's message id inside your own chat can't rewrite that message", async (t) => {
  t.mock.method(console, "warn", () => {});
  createThread({ id: "victim", title: "Victim", userId: 3 });
  upsertMessage({ id: "v1", threadId: "victim", role: "user", parts: [{ type: "text", text: "original" }] });
  const r = await migrate({ threads: [{ id: "mine", messages: [say("v1", "hijacked"), say("mine1", "ok")] }] });
  assert.equal(r.status, 200);
  assert.deepEqual(texts("victim"), ["original"]);
  assert.deepEqual(texts("mine"), ["ok"]);
});

test("ids that aren't plain folder-safe names are skipped and the rest still import", async () => {
  const bad = ["../escape", "a/b", "", "x".repeat(65), 42, null, "nul\u0000"].map((id) => ({ id, title: "bad" }));
  const r = await migrate({ threads: [...bad, null, { id: "good-one" }] });
  assert.deepEqual([r.body.created, r.body.skipped], [1, bad.length + 1]);
  assert.equal(getThread("good-one")?.user_id, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM threads WHERE title = 'bad'").pluck().get(), 0);
});

test("a local title replaces only the placeholder, never a title the server already has", async () => {
  createThread({ id: "untitled", title: "New chat", userId: 2 });
  createThread({ id: "titled", title: "Server title", userId: 2 });
  await migrate({ threads: [{ id: "untitled", title: "Local title" }, { id: "titled", title: "Stale title" }] });
  assert.equal(getThread("untitled")?.title, "Local title");
  assert.equal(getThread("titled")?.title, "Server title");
});

test("artifacts import only into the caller's own chats", async () => {
  createThread({ id: "own-doc", userId: 2 });
  createThread({ id: "their-doc", userId: 3 });
  upsertArtifactByPath("their-doc", "notes.md", { title: "Notes", content: "theirs" });
  const r = await migrate({
    artifacts: [
      { threadId: "own-doc", path: "notes.md", title: "Mine", content: "mine" },
      { threadId: "own-doc", content: "no path" },
      { threadId: "their-doc", path: "notes.md", title: "Taken", content: "hijacked" },
      { threadId: "no-such-chat", path: "notes.md", content: "lost" },
      { path: "notes.md", content: "no chat" },
    ],
  });
  assert.deepEqual([r.body.artifactsImported, r.body.skipped], [2, 3]);
  assert.equal(getArtifactByPath("own-doc", "notes.md")?.content, "mine");
  assert.equal(getArtifactByPath("own-doc", "document.md")?.content, "no path");
  assert.equal(getArtifactByPath("their-doc", "notes.md")?.content, "theirs");
});

test("missing or non-array collections import nothing instead of failing", async () => {
  for (const body of [{}, { threads: "x", artifacts: { a: 1 } }]) {
    const r = await migrate(body);
    assert.deepEqual([r.status, r.body], [200, { ok: true, created: 0, updated: 0, skipped: 0, artifactsImported: 0 }]);
  }
});

test("a chat filed under the caller's project keeps its project", async () => {
  const project = createProject({ name: "Acme", userId: 2 });
  await migrate({ threads: [{ id: "filed", projectId: project.id }] });
  assert.equal(getThread("filed")?.project_id, project.id);
});

test("a chat whose project no longer exists doesn't abort the import", { todo: "an unknown projectId throws a foreign-key error and drops every later chat" }, async () => {
  const r = await migrate({ threads: [{ id: "orphan", projectId: "deleted-project" }, { id: "after-orphan" }] });
  assert.equal(r.status, 200);
  assert.equal(getThread("after-orphan")?.user_id, 2);
});

test("a chat can't be filed under another user's project", { todo: "projectId ownership isn't checked" }, async () => {
  const project = createProject({ name: "Theirs", userId: 3 });
  await migrate({ threads: [{ id: "misfiled", projectId: project.id }] });
  assert.equal(getThread("misfiled")?.project_id, null);
});
