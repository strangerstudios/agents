// The OAuth client shared by the Google and YouTube plugins (lib/google-connection.ts), against a fake Google.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

const { createGoogleConnection, fakeOAuthEndpoints, GOOGLE_OAUTH_ENDPOINTS, GoogleConnectionError, loopbackFakeBase, parseAccessGroups } =
  await import("../lib/google-connection" + ".ts");

const groups = {
  notes: { label: "Notes", scopes: ["scope/notes"] },
  files: { label: "Files", scopes: ["scope/files.read", "scope/files.write"] },
};
const messages = { notConnected: "not connected", expired: "expired", refreshFailed: (status: number) => `refresh failed ${status}` };
const endpoints = fakeOAuthEndpoints("http://127.0.0.1:9");
const cfg = { clientId: "client", clientSecret: "shh", endpoints, access: ["notes"] };
const redeem = { code: "4/code", codeVerifier: "verifier", redirectUri: "https://agents.example.com/callback" };

let calls: Array<{ path: string; form: Record<string, string> }> = [];
let replies: Record<string, { status?: number; body: unknown }> = {};
const fakeFetch = (async (input: string, init?: RequestInit) => {
  const path = new URL(input).pathname;
  calls.push({ path, form: Object.fromEntries(new URLSearchParams(String(init?.body ?? ""))) });
  const reply = replies[path];
  if (!reply) throw new Error("unreachable");
  return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
}) as unknown as typeof fetch;
const revoked = () => calls.filter((c) => c.path === "/revoke").map((c) => c.form.token);

beforeEach(() => {
  calls = [];
  replies = {
    "/token": { body: { access_token: "ya29.new", refresh_token: "1//new", scope: "openid scope/notes", expires_in: 3600 } },
    "/revoke": { body: {} },
  };
});

test("loopbackFakeBase accepts only loopback http and trims trailing slashes", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  assert.equal(loopbackFakeBase("http://localhost:9//", "acme", "ACME_FAKE"), "http://localhost:9");
  assert.equal(loopbackFakeBase(undefined, "acme", "ACME_FAKE"), null);
  assert.equal(loopbackFakeBase("not a url", "acme", "ACME_FAKE"), null);
  assert.equal(warn.mock.callCount(), 0);
  for (const bad of ["https://localhost:9", "http://10.0.0.5:9", "http://localhost.example.com"]) {
    assert.equal(loopbackFakeBase(bad, "acme", "ACME_FAKE"), null, bad);
  }
  assert.equal(warn.mock.calls[0].arguments[0], "[acme] ACME_FAKE must be a loopback http URL; using Google");
  assert.deepEqual(Object.keys(endpoints), Object.keys(GOOGLE_OAUTH_ENDPOINTS));
});

test("parseAccessGroups dedupes known ids and falls back to a fresh copy of the defaults", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const defaults = ["notes", "files"];
  const parse = (raw?: string) => parseAccessGroups(raw, { groups, defaults, plugin: "acme", envName: "ACME_ACCESS" });
  assert.deepEqual(parse("Files, notes files,bogus"), ["files", "notes"]);
  parse(undefined).push("mutated");
  assert.deepEqual(parse("  "), ["notes", "files"]);
  assert.equal(warn.mock.callCount(), 0);
  assert.deepEqual(parse("bogus toString"), defaults);
  assert.equal(warn.mock.calls[0].arguments[0], '[acme] ACME_ACCESS="bogus toString" had no valid entries; defaulting to notes,files');
});

test("accessGranted needs every scope in a group", () => {
  const { accessGranted } = createGoogleConnection({ groups, messages });
  assert.deepEqual(accessGranted(null), []);
  assert.deepEqual(accessGranted({ scopes: "scope/notes scope/files.read" }), ["notes"]);
  assert.deepEqual(accessGranted({ scopes: "scope/files.write scope/files.read" }), ["files"]);
});

test("accessToken caches per client, and reports each failure in the plugin's words", async () => {
  const a = createGoogleConnection({ groups, messages });
  const b = createGoogleConnection({ groups, messages });
  const values = { refreshToken: "1//saved" };
  assert.equal(await a.accessToken(cfg, values, fakeFetch), "ya29.new");
  assert.equal(await a.accessToken(cfg, values, fakeFetch), "ya29.new");
  assert.equal(calls.length, 1);
  await b.accessToken(cfg, values, fakeFetch);
  assert.equal(calls.length, 2, "one plugin's cached token is never served to another");

  const fails = (message: string, v: Record<string, string> = { refreshToken: "1//other" }) =>
    assert.rejects(a.accessToken(cfg, v, fakeFetch), (err: Error) => err instanceof GoogleConnectionError && err.message === message);
  await fails("not connected", {});
  replies["/token"] = { status: 400, body: { error: "invalid_grant" } };
  await fails("expired");
  replies["/token"] = { status: 503, body: {} };
  await fails("refresh failed 503");
  delete replies["/token"];
  await fails("Couldn't reach Google. Try again.");
});

test("redeemCode's refuse revokes the refresh token; without one, the access token", async () => {
  const c = createGoogleConnection({ groups, messages });
  const grant = await c.redeemCode(cfg, redeem, fakeFetch);
  assert.equal(calls[0].form.code_verifier, "verifier");
  await assert.rejects(grant.refuse("no thanks"), /no thanks/);
  assert.deepEqual(revoked(), ["1//new"]);

  calls = [];
  replies["/token"] = { body: { access_token: "ya29.only" } };
  await assert.rejects(c.redeemCode(cfg, redeem, fakeFetch), /offline access/);
  assert.deepEqual(revoked(), ["ya29.only"]);
});

test("adoptGrant caches the new token and revokes the old grant only for a different account", async () => {
  const c = createGoogleConnection({ groups, messages });
  const grant = await c.redeemCode(cfg, redeem, fakeFetch);
  const previous = { refreshToken: "1//old" };

  await c.adoptGrant(cfg, grant, { previous, differentAccount: false }, fakeFetch);
  assert.deepEqual(revoked(), [], "revoking the same account's old token would end the new grant too");
  calls = [];
  assert.equal(await c.accessToken(cfg, { refreshToken: "1//new" }, fakeFetch), "ya29.new");
  assert.equal(calls.length, 0);

  await c.adoptGrant(cfg, grant, { previous: { refreshToken: "1//new" }, differentAccount: true }, fakeFetch);
  assert.deepEqual(revoked(), [], "an unchanged token is never revoked");
  await c.adoptGrant(cfg, grant, { previous, differentAccount: true }, fakeFetch);
  assert.deepEqual(revoked(), ["1//old"]);
});

test("revokeToken treats an already revoked token as done, and says so when Google fails", async () => {
  const c = createGoogleConnection({ groups, messages });
  replies["/revoke"] = { status: 400, body: { error: "invalid_token" } };
  await c.revokeToken(endpoints, "1//gone", fakeFetch);
  replies["/revoke"] = { status: 503, body: {} };
  await assert.rejects(c.revokeToken(endpoints, "1//gone", fakeFetch), /answered 503.*myaccount\.google\.com\/permissions/);
});
