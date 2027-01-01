// Chunked recording upload routes: proxy.ts skips them, so CSRF, the flag, and chat ownership are enforced here.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as DbModule from "../lib/db";
import type * as FeaturesModule from "../lib/features";

const dataDir = mkdtempSync(join(tmpdir(), "recording-uploads-route-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-recording-uploads-0123456789";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { NextRequest } = await import("next/server.js");
const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { createThread, getDb }: typeof DbModule = await import("../lib/db" + ".ts");
const { setFeatureOverride }: typeof FeaturesModule = await import("../lib/features" + ".ts");
const { SESSION_COOKIE } = await import("../lib/session-cookie" + ".ts");
const startRoute = await import("../app/api/threads/[id]/recording-uploads/route" + ".ts");
const uploadRoute = await import("../app/api/threads/[id]/recording-uploads/[uploadId]/route" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
const addUser = db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, ?)");
addUser.run(1, "admin@example.com", "Admin", "admin");
addUser.run(2, "member@example.com", "Member", "member");
addUser.run(3, "botley@example.com", "Botley", "member");
const owner = generateApiKey(2, "cli").rawKey;
const intruders = [generateApiKey(1, "cli").rawKey, generateApiKey(3, "cli").rawKey];
const threadId = createThread({ userId: 2, title: "Demo" }).id;
const threadDir = join(dataDir, "agents-uploads", threadId);

beforeEach(() => setFeatureOverride("chat.screen_record", true, "admin@example.com"));

type Opts = { query?: string; body?: string; headers?: Record<string, string> };
const request = (method: string, token: string, { query = "", body, headers = {} }: Opts = {}) =>
  new NextRequest(`http://example.com/upload${query}`, { method, headers: { Authorization: `Bearer ${token}`, ...headers }, body });
const META = { name: "demo.webm", type: "video/webm", size: 10, quality: "quick" };
const start = (token: string, opts: Opts = {}): Promise<Response> => {
  const body = opts.body ?? JSON.stringify(META);
  const headers = { "content-length": String(body.length), ...opts.headers };
  return startRoute.POST(request("POST", token, { ...opts, body, headers }), { params: Promise.resolve({ id: threadId }) });
};
const on = (method: "PUT" | "POST" | "DELETE", token: string, uploadId: string, opts?: Opts): Promise<Response> =>
  uploadRoute[method](request(method, token, opts), { params: Promise.resolve({ id: threadId, uploadId }) });
const begin = async () => ((await (await start(owner)).json()) as { uploadId: string }).uploadId;
const files = () => (existsSync(threadDir) ? readdirSync(threadDir) : []);

test("a cookie request from another site is refused on every method", async () => {
  const headers = { cookie: `${SESSION_COOKIE}=x`, origin: "https://evil.example", host: "example.com" };
  const crossSite = [start(owner, { headers }), on("PUT", owner, "u1", { headers, query: "?offset=0", body: "x" }), on("POST", owner, "u1", { headers }), on("DELETE", owner, "u1", { headers })];
  for (const res of await Promise.all(crossSite)) {
    assert.equal(res.status, 403);
    assert.match(((await res.json()) as { error: string }).error, /cross-site/i);
  }
  assert.deepEqual(files(), []);
});

test("nothing can be uploaded while screen recording is switched off", async () => {
  setFeatureOverride("chat.screen_record", false, "admin@example.com");
  assert.equal((await start(owner)).status, 404);
  assert.equal((await on("PUT", owner, "u1", { query: "?offset=0", body: "x" })).status, 404);
  assert.deepEqual(files(), []);
});

test("the start request must be a small, valid JSON body", async () => {
  assert.equal((await start(owner, { body: JSON.stringify({ ...META, name: "x".repeat(5000) }) })).status, 413);
  assert.equal((await start(owner, { body: "{" })).status, 400);
  assert.equal((await start(owner, { body: JSON.stringify({ ...META, type: "text/html" }) })).status, 415);
  assert.deepEqual(files(), []);
});

test("only the chat's owner can start, add to, finish, or abandon an upload", async () => {
  const id = await begin();
  assert.equal((await on("PUT", owner, id, { query: "?offset=0", body: "01234" })).status, 200);
  for (const token of intruders) {
    assert.equal((await start(token)).status, 403);
    assert.equal((await on("PUT", token, id, { query: "?offset=5", body: "XXXXX" })).status, 403);
    assert.equal((await on("POST", token, id)).status, 403);
    assert.equal((await on("DELETE", token, id)).status, 403);
  }
  assert.equal(readFileSync(join(threadDir, `${id}.part`), "utf8"), "01234");
  assert.equal((await on("DELETE", owner, id)).status, 200);
  assert.deepEqual(files(), []);
});

test("upload ids that could name another path and bad offsets are refused", async () => {
  for (const id of ["../other", "a/b", "", "x".repeat(65)]) assert.equal((await on("DELETE", owner, id)).status, 404, id);
  const id = await begin();
  for (const query of ["?offset=-1", "?offset=1.5", "?offset=abc"]) assert.equal((await on("PUT", owner, id, { query, body: "x" })).status, 400, query);
  const ahead = await on("PUT", owner, id, { query: "?offset=4", body: "x" });
  assert.equal(ahead.status, 409);
  assert.equal(((await ahead.json()) as { received: number }).received, 0, "tells the client where to resume");
  await on("DELETE", owner, id);
});

test("a finished upload that isn't really a video is deleted and never attached", async () => {
  const id = await begin();
  assert.equal((await on("POST", owner, id)).status, 409, "can't finish before all bytes arrive");
  await on("PUT", owner, id, { query: "?offset=0", body: "not-a-vide" });
  // 415 from ffprobe, or 503 on a host without ffmpeg.
  assert.ok([415, 503].includes((await on("POST", owner, id)).status));
  assert.deepEqual(files(), []);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM attachments").get() as { n: number }).n, 0);
});
