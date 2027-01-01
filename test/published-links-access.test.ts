// Linking published bundles to chats (lib/published-links.ts and its routes): only the caller's own chat is ever linked.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as DbModule from "../lib/db";
import type * as FeaturesModule from "../lib/features";
import type * as LinksModule from "../lib/published-links";

const dataDir = mkdtempSync(join(tmpdir(), "published-links-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-published-links-0123456789";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { createPublishedArtifact, createThread, getDb }: typeof DbModule = await import("../lib/db" + ".ts");
const { setFeatureOverride }: typeof FeaturesModule = await import("../lib/features" + ".ts");
const links: typeof LinksModule = await import("../lib/published-links" + ".ts");
const linkRoute = await import("../app/api/published-artifacts/[code]/link/route" + ".ts");
const threadRoute = await import("../app/api/threads/[id]/published-links/route" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
const addUser = db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, ?)");
addUser.run(1, "admin@example.com", "Admin", "admin");
addUser.run(2, "member@example.com", "Member", "member");
addUser.run(3, "botley@example.com", "Botley", "member");
const keys = { admin: generateApiKey(1, "cli").rawKey, member: generateApiKey(2, "cli").rawKey };
const mine = createThread({ userId: 2, title: "Mine" }).id;
const theirs = createThread({ userId: 3, title: "Theirs" }).id;
const code = createPublishedArtifact({ title: "Report", createdBy: 2 }).short_code;
const linked = (threadId: string) => links.listLinkedPublished(threadId).map((l) => l.short_code);

beforeEach(() => {
  setFeatureOverride("artifacts.published_links", true, "admin@example.com");
  db.prepare("DELETE FROM thread_published_links").run();
});

const headers = (token: string, extra: Record<string, string> = {}) => ({ Authorization: `Bearer ${token}`, ...extra });
const post = (token: string, opts: { thread?: string; body?: unknown; code?: string } = {}): Promise<Response> =>
  linkRoute.POST(
    new Request("http://example.com/link", {
      method: "POST",
      headers: headers(token, opts.thread ? { "X-Agents-Thread": opts.thread } : {}),
      body: JSON.stringify(opts.body ?? {}),
    }),
    { params: Promise.resolve({ code: opts.code ?? code }) },
  );

test("a caller links a bundle to their own chat by header or body, once", async () => {
  assert.deepEqual(await (await post(keys.member, { thread: mine })).json(), { ok: true, threadId: mine });
  assert.equal((await post(keys.member, { body: { threadId: mine } })).status, 200);
  assert.deepEqual(linked(mine), [code]);
});

test("naming someone else's chat links nothing, even for an admin", async () => {
  for (const token of [keys.member, keys.admin]) {
    assert.equal((await post(token, { thread: theirs })).status, 404);
    assert.equal((await post(token, { body: { threadId: theirs } })).status, 404);
  }
  // The header wins: a refused chat doesn't fall through to the one in the body.
  assert.equal((await post(keys.member, { thread: theirs, body: { threadId: mine } })).status, 404);
  assert.deepEqual([...linked(theirs), ...linked(mine)], []);
});

test("unknown callers, unknown bundles, and a switched-off feature link nothing", async () => {
  assert.equal((await post("fg_unknown", { thread: mine })).status, 401);
  assert.equal((await post(keys.member, { thread: mine, code: "nope" })).status, 404);
  setFeatureOverride("artifacts.published_links", false, "admin@example.com");
  assert.equal((await post(keys.member, { thread: mine })).status, 404);
  links.linkToThread(mine, code);
  setFeatureOverride("artifacts.published_links", true, "admin@example.com");
  assert.deepEqual(linked(mine), []);
});

test("updating a bundle links the caller's chat only when the write succeeded", async () => {
  const request = new Request("http://example.com/", { headers: { "X-Agents-Thread": mine } });
  const failed = Response.json({ error: "no" }, { status: 409 });
  assert.equal(await links.linkAfterWrite(request, failed, code, 2), failed);
  assert.deepEqual(linked(mine), []);
  // Another user's request naming this chat succeeds as a write but adds no link.
  await links.linkAfterWrite(request, Response.json({}), code, 3);
  assert.deepEqual(linked(mine), []);
  await links.linkAfterWrite(request, Response.json({}), code, 2);
  assert.deepEqual(linked(mine), [code]);
});

test("only the chat's owner can add or remove links from the chat side", async () => {
  const ctx = { params: Promise.resolve({ id: theirs }) };
  const url = `http://example.com/links?code=${code}`;
  links.linkPublished(theirs, code, 3);
  for (const token of [keys.member, keys.admin]) {
    assert.equal((await threadRoute.DELETE(new Request(url, { method: "DELETE", headers: headers(token) }), ctx)).status, 403);
    const add = new Request(url, { method: "POST", headers: headers(token), body: JSON.stringify({ shortCode: code }) });
    assert.equal((await threadRoute.POST(add, ctx)).status, 403);
  }
  assert.deepEqual(linked(theirs), [code]);
});
