// The gate in front of instance-wide plugin credentials (lib/shared-secret-routes.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as AuthModule from "../lib/auth";
import type * as DbModule from "../lib/db";
import type * as HooksModule from "../lib/plugins/hooks";
import type * as SharedModule from "../lib/shared-secret-routes";

const dataDir = mkdtempSync(join(tmpdir(), "shared-secret-routes-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-shared-secret-routes-0123";
process.env.STRANGER_AGENTS_URL = "https://agents.example.com";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { createSessionToken }: typeof AuthModule = await import("../lib/auth" + ".ts");
const { getDb }: typeof DbModule = await import("../lib/db" + ".ts");
const { addFilter }: typeof HooksModule = await import("../lib/plugins/hooks" + ".ts");
const { requireAdminSharedPlugin }: typeof SharedModule = await import("../lib/shared-secret-routes" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

addFilter("settings:sharedSecrets", (forms: unknown[]) => [
  ...forms,
  { plugin: "typed", label: "Typed", fields: [{ key: "apiKey", label: "API key" }] },
  {
    plugin: "oauth",
    label: "OAuth",
    fields: [],
    connect: { label: "Connect", authorizeUrl: () => "https://auth.example.com", exchange: async () => ({}) },
  },
  { plugin: "broken", label: "Broken", fields: [] },
]);

const addUser = getDb().prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, ?)");
addUser.run(1, "admin@example.com", "Admin", "admin");
addUser.run(2, "member@example.com", "Member", "member");
const adminKey = generateApiKey(1, "cli").rawKey;
const memberKey = generateApiKey(2, "cli").rawKey;
const scopedAdminKey = generateApiKey(1, "worker", ["jobs:worker"]).rawKey;
const adminJwt = await createSessionToken(1, "admin@example.com", "admin", "admin", []);
const memberJwt = await createSessionToken(2, "member@example.com", "member", "chat", []);

const gate = (token: string, plugin: string, opts?: Parameters<typeof requireAdminSharedPlugin>[2]) =>
  requireAdminSharedPlugin(
    new Request("https://agents.example.com/api/x", { headers: { Authorization: `Bearer ${token}` } }),
    Promise.resolve({ plugin }),
    opts,
  );

test("an admin gets the registered form and their own session", async () => {
  const auth = await gate(adminKey, "typed");
  assert.equal(auth.error, undefined);
  assert.equal(auth.plugin, "typed");
  assert.equal(auth.form?.label, "Typed");
  assert.equal(auth.session?.userId, 1);
});

test("members, unknown callers, and an admin's scoped key are refused", async () => {
  assert.equal((await gate(memberKey, "typed")).error?.status, 403);
  assert.equal((await gate("fg_unknown", "typed")).error?.status, 401);
  assert.equal((await gate(scopedAdminKey, "typed")).error?.status, 401);
});

test("a member can't tell registered plugins from unregistered ones", async () => {
  assert.equal((await gate(memberKey, "no-such-plugin")).error?.status, 403);
});

test("unregistered and invalidly registered plugins are 404", async () => {
  for (const plugin of ["no-such-plugin", "broken", "", "__proto__"]) {
    assert.equal((await gate(adminKey, plugin)).error?.status, 404, plugin);
  }
});

test("requireConnect only accepts plugins with a sign-in flow", async () => {
  assert.equal((await gate(adminKey, "typed", { requireConnect: true })).error?.status, 404);
  assert.equal((await gate(adminKey, "oauth", { requireConnect: true })).form?.plugin, "oauth");
});

test("cookieOnly sends API keys and signed-out callers to login, and still requires an admin", async () => {
  for (const token of [adminKey, "fg_unknown"]) {
    const { error } = await gate(token, "oauth", { cookieOnly: true });
    assert.equal(error?.status, 302);
    assert.equal(error?.headers.get("Location"), "https://agents.example.com/login");
  }
  assert.equal((await gate(memberJwt, "oauth", { cookieOnly: true })).error?.status, 403);
  assert.equal((await gate(adminJwt, "oauth", { cookieOnly: true })).session?.authMethod, "cookie");
});
