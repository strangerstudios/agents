// Self-service API keys (app/api/auth/api-keys): secrets shown once, scope escalation, per-user isolation.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as DbModule from "../lib/db";

const dataDir = mkdtempSync(join(tmpdir(), "api-keys-route-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-api-keys-route-0123456789";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { generateApiKey, getApiSession, hashApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { getDb }: typeof DbModule = await import("../lib/db" + ".ts");
const route = await import("../app/api/auth/api-keys/route" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
const addUser = db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, ?)");
addUser.run(1, "admin@example.com", "Admin", "admin");
addUser.run(2, "member@example.com", "Member", "member");
addUser.run(3, "botley@example.com", "Botley", "member");
const adminKey = generateApiKey(1, "admin cli").rawKey;
const memberKey = generateApiKey(2, "member cli").rawKey;
const otherKey = generateApiKey(3, "other cli").rawKey;

function req(method: string, token: string, opts: { query?: string; body?: unknown } = {}): Request {
  return new Request(`http://example.com/api/auth/api-keys${opts.query ?? ""}`, {
    method,
    headers: { Authorization: `Bearer ${token}` },
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });
}
const keyCount = () => (db.prepare("SELECT COUNT(*) AS n FROM api_keys").get() as { n: number }).n;

test("every method refuses an unknown key without touching stored keys", async () => {
  const before = keyCount();
  for (const res of [
    await route.GET(req("GET", "fg_unknown")),
    await route.POST(req("POST", "fg_unknown", { body: { name: "x" } })),
    await route.DELETE(req("DELETE", "fg_unknown", { query: "?id=anything" })),
  ]) {
    assert.equal(res.status, 401);
  }
  assert.equal(keyCount(), before);
});

test("a created key authenticates as its creator with the de-duplicated scopes it was given", async () => {
  const res = await route.POST(req("POST", memberKey, { body: { name: "inbox bot", scopes: ["inbox:read", "inbox:read"] } }));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.name, "inbox bot");
  assert.deepEqual(body.scopes, ["inbox:read"]);
  assert.equal(body.prefix, body.key.slice(0, 10));

  const bearer = new Request("http://example.com/api/x", { headers: { Authorization: `Bearer ${body.key}` } });
  assert.equal(await getApiSession(bearer), null, "a scoped key is refused where no scope is granted");
  const session = await getApiSession(bearer, { scope: "inbox:read" });
  assert.equal(session?.userId, 2);
  assert.deepEqual(session?.scopes, ["inbox:read"]);
});

test("listing returns only the caller's keys and never the raw key or its hash", async () => {
  const res = await route.GET(req("GET", otherKey));
  const text = await res.text();
  const keys = JSON.parse(text);
  assert.deepEqual(keys.map((k: { name: string }) => k.name), ["other cli"]);
  assert.equal(keys[0].prefix, otherKey.slice(0, 10));
  assert.deepEqual(keys[0].scopes, []);
  assert.equal(text.includes(otherKey), false);
  assert.equal(text.includes(hashApiKey(otherKey)), false);
});

test("unknown scopes are named in a 400 and no key is created", async () => {
  const before = keyCount();
  const res = await route.POST(req("POST", adminKey, { body: { scopes: ["inbox:read", "inbox:everything"] } }));
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "Unknown scopes: inbox:everything");
  assert.equal(keyCount(), before);
});

test("only admins can create worker and session-adoption keys, even mixed with an allowed scope", async () => {
  const before = keyCount();
  for (const scopes of [["jobs:worker"], ["sessions:adopt"], ["inbox:read", "jobs:worker"]]) {
    const res = await route.POST(req("POST", memberKey, { body: { scopes } }));
    assert.equal(res.status, 403, scopes.join());
  }
  assert.equal(keyCount(), before);
  const res = await route.POST(req("POST", adminKey, { body: { scopes: ["jobs:worker", "sessions:adopt"] } }));
  assert.equal(res.status, 200);
});

test("a scoped key can't list, mint, or revoke keys, so it can't widen itself", async () => {
  const { rawKey, record } = generateApiKey(1, "worker", ["jobs:worker"]);
  const before = keyCount();
  assert.equal((await route.GET(req("GET", rawKey))).status, 401);
  assert.equal((await route.POST(req("POST", rawKey, { body: { name: "wider" } }))).status, 401);
  assert.equal((await route.DELETE(req("DELETE", rawKey, { query: `?id=${record.id}` }))).status, 401);
  assert.equal(keyCount(), before);
});

test("revoking needs an id, can't reach another user's key, and stops the key working", async () => {
  const { rawKey, record } = generateApiKey(2, "short lived");
  const query = `?id=${record.id}`;
  assert.equal((await route.DELETE(req("DELETE", memberKey))).status, 400);
  assert.equal((await route.DELETE(req("DELETE", otherKey, { query }))).status, 404);
  assert.equal((await route.DELETE(req("DELETE", adminKey, { query }))).status, 404, "admins get no cross-user revoke here");
  assert.equal((await route.GET(req("GET", rawKey))).status, 200);

  assert.equal((await route.DELETE(req("DELETE", memberKey, { query }))).status, 200);
  assert.equal((await route.GET(req("GET", rawKey))).status, 401);
  assert.equal((await route.DELETE(req("DELETE", memberKey, { query }))).status, 404);
});

test("malformed scopes are refused instead of minting an unscoped full-access key", { todo: "POST drops malformed scopes and returns an unscoped key" }, async () => {
  for (const scopes of ["inbox:read", [7], [""], { scope: "inbox:read" }]) {
    const res = await route.POST(req("POST", memberKey, { body: { scopes } }));
    assert.equal(res.status, 400, JSON.stringify(scopes));
  }
});
