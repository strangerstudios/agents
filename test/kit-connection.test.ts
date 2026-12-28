// Shared admin-managed Kit connection (plugins/kit, settings:sharedSecrets,
// shared-secrets PATCH toggle, sessions:proxies) and Kit proxy guardrails.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const prevCwd = process.cwd();
const tmp = mkdtempSync(join(tmpdir(), "kit-connection-"));
mkdirSync(join(tmp, "config"), { recursive: true });
writeFileSync(join(tmp, "config", "sessions.json"), JSON.stringify({
  harnesses: [{ id: "claude-team", label: "Claude Code", kind: "claude", models: [], args: [] }],
  servers: {
    marketing: { socket: join(tmp, "marketing.sock"), defaultCwd: join(tmp, "marketing"), runAs: "acme-mkt", fileHelper: "/bin/true" },
  },
}));
const FAKE = "http://127.0.0.1:9";
process.env.DATA_DIR = tmp;
process.env.STRANGER_AGENTS_FEATURES = "sessions,sessions.connections";
process.env.STRANGER_AGENTS_SECRET_KEY = randomBytes(32).toString("base64");
process.env.STRANGER_AGENTS_URL = "https://agents.example.com";
process.env.PORT = "3999";
process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY = "1";
process.env.KIT_API_BASE = FAKE;
const STAMP = "s".repeat(48);
process.env.STRANGER_AGENTS_LOOPBACK_STAMP = STAMP;
register("../scripts/test-ts-loader.mjs", import.meta.url);
process.chdir(tmp);

const kit = await import("../plugins/kit/index" + ".ts");
const conn = await import("../lib/sessions/connection-proxy" + ".ts");
const { addFilter } = await import("../lib/plugins/hooks" + ".ts");
const { getDb, insertApiKey } = await import("../lib/db" + ".ts");
const { hashApiKey } = await import("../lib/api-auth" + ".ts");
const { getSharedPluginSecret } = await import("../lib/secrets" + ".ts");
const saveRoute = await import("../app/api/manage/shared-secrets/[plugin]/route" + ".ts");
const testRoute = await import("../app/api/manage/shared-secrets/[plugin]/test/route" + ".ts");
const listRoute = await import("../app/api/manage/shared-secrets/route" + ".ts");
const proxyRoute = await import("../app/api/connection-proxy/[key]/[...path]/route" + ".ts");

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
  process.chdir(prevCwd);
  rmSync(tmp, { recursive: true, force: true });
});

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, 'admin')").run(1, "admin@acme.test", "Admin");
db.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, 'member')").run(2, "sam@acme.test", "Sam");
for (const uid of [1, 2] as const) {
  insertApiKey({ id: `k${uid}`, userId: uid, name: "t", keyHash: hashApiKey(`fg_key${uid}`), keyPrefix: "fg_key" });
}
function seedWorkspace(id: string, name: string, proxies: string[]) {
  const meta = JSON.stringify({
    sessions: {
      harnesses: [{ id: "claude-team" }],
      default: "claude-team",
      server: "marketing",
      allUsers: true,
      ...(proxies.length ? { proxies } : {}),
    },
  });
  db.prepare(`
    INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by)
    VALUES (?, ?, 'linked', '/home/acme-mkt/work', 'botley', 'ready', ?, 1)
    ON CONFLICT(id) DO UPDATE SET meta = excluded.meta
  `).run(id, name, meta);
}
seedWorkspace("ws-marketing", "Marketing", ["kit"]);
seedWorkspace("ws-other", "Engineering", []);

type Call = { url: string; method: string; apiKey: string | null; body: string | null };
let calls: Call[] = [];
let accountStatus = 200;
let broadcastLookup: Record<string, { status?: string; send_at: string | null; published_at?: string | null }> = {
  "123": { status: "draft", send_at: null, published_at: null },
  "888": { status: "draft", send_at: null, published_at: "2026-12-10T12:00:00Z" },
  "999": { status: "scheduled", send_at: "2026-12-20T12:00:00Z", published_at: null },
};

const fakeKit = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const h = new Headers(init?.headers);
  const raw = init?.body ? Buffer.from(init.body as string | Uint8Array).toString("utf8") : null;
  calls.push({ url: url.toString(), method: init?.method ?? "GET", apiKey: h.get("x-kit-api-key"), body: raw });
  const json = (v: unknown, status = 200) =>
    new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
  if (url.pathname === "/account") {
    if (accountStatus !== 200) return json({ errors: ["Invalid API key"] }, accountStatus);
    return json({ account: { id: 123456, name: "Acme", primary_email_address: "alex@acme.example" } });
  }
  if ((init?.method ?? "GET") === "GET" && /^\/broadcasts\/\d+$/.test(url.pathname)) {
    const id = url.pathname.split("/").pop()!;
    const found = broadcastLookup[id];
    if (!found) return json({ errors: ["Not found"] }, 404);
    return json({ broadcast: { id: Number(id), ...found } });
  }
  return json({ ok: true, method: init?.method ?? "GET", path: url.pathname });
}) as typeof fetch;

const activeForm = kit.kitSharedForm(FAKE, fakeKit);
const activeProxy = kit.kitWorkspaceProxy(FAKE, fakeKit);
addFilter("settings:sharedSecrets", (list: unknown[]) => [
  ...(Array.isArray(list) ? list : []).filter((f) => (f as { plugin?: string }).plugin !== "kit"),
  activeForm,
]);
addFilter("sessions:proxies", (list: unknown[]) => [
  ...(Array.isArray(list) ? list : []).filter((p) => (p as { id?: string }).id !== "kit"),
  activeProxy,
]);

const req = (uid: 1 | 2, path: string, method = "GET", body?: unknown) =>
  new Request(`https://agents.example.com${path}`, {
    method,
    headers: {
      authorization: `Bearer fg_key${uid}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
const params = { params: Promise.resolve({ plugin: "kit" }) };

beforeEach(() => {
  db.prepare("DELETE FROM shared_plugin_secrets").run();
  db.prepare("DELETE FROM session_connection_keys").run();
  db.prepare("DELETE FROM connection_proxy_log").run();
  globalThis.fetch = fakeKit;
  calls = [];
  accountStatus = 200;
});

test("testKit validates API key against /account and reports clear errors", async () => {
  const ok = await kit.testKit({ apiKey: "kit_valid" }, fakeKit, FAKE);
  assert.equal(ok.account, "Acme (alex@acme.example)");
  assert.equal(calls[0].apiKey, "kit_valid");

  accountStatus = 401;
  await assert.rejects(() => kit.testKit({ apiKey: "kit_bad" }, fakeKit, FAKE), /Kit rejected that API key/);
});

test("checkKitRequest enforces drafts-only vs allowFullEdits, normalizes drafts, and blocks send_at/public/search", () => {
  // Drafts-only mode (allowFullEdits = false)
  assert.equal(kit.checkKitRequest({ method: "GET", path: "broadcasts", search: "?per_page=10", contentType: null, body: null }, false), null);
  const postRes = kit.checkKitRequest({ method: "POST", path: "broadcasts", search: "", contentType: "application/json", body: Buffer.from('{"subject":"Hi"}') }, false);
  assert.ok(postRes && typeof postRes === "object" && "body" in postRes && postRes.body);
  assert.deepEqual(JSON.parse(postRes.body.toString("utf8")), { subject: "Hi", send_at: null, public: false });

  const putRes = kit.checkKitRequest({ method: "PUT", path: "broadcasts/123", search: "", contentType: "application/json; charset=utf-8", body: Buffer.from('{"subject":"Hi","send_at":null,"public":false}') }, false);
  assert.ok(putRes && typeof putRes === "object" && "body" in putRes && putRes.body);
  assert.deepEqual(JSON.parse(putRes.body.toString("utf8")), { subject: "Hi", send_at: null, public: false });

  assert.match(
    String(kit.checkKitRequest({ method: "POST", path: "broadcasts", search: "", contentType: "application/json", body: Buffer.from('{"subject":"Hi","send_at":"2026-12-20T12:00:00Z"}') }, false) ?? ""),
    /send_at.*blocked/,
  );
  assert.match(
    String(kit.checkKitRequest({ method: "POST", path: "broadcasts", search: "", contentType: "application/json", body: Buffer.from('{"subject":"Hi","public":true}') }, false) ?? ""),
    /public.*blocked/,
  );
  assert.match(
    String(kit.checkKitRequest({ method: "POST", path: "broadcasts", search: "?send_at=2026-12-20", contentType: "application/json", body: Buffer.from('{"subject":"Hi"}') }, false) ?? ""),
    /Query parameters/,
  );
  assert.match(
    String(kit.checkKitRequest({ method: "PUT", path: "broadcasts/123", search: "", contentType: "application/json", body: Buffer.from('{"send_at":""}') }, false) ?? ""),
    /send_at.*blocked/,
  );
  assert.match(
    String(kit.checkKitRequest({ method: "POST", path: "broadcasts", search: "", contentType: "text/plain", body: Buffer.from("{}") }, false) ?? ""),
    /application\/json/,
  );
  assert.match(
    String(kit.checkKitRequest({ method: "POST", path: "tags", search: "", contentType: "application/json", body: Buffer.from('{"name":"x"}') }, false) ?? ""),
    /full edits are disabled/i,
  );

  // Full-edits mode (allowFullEdits = true)
  const allowedEdits: Array<[string, string]> = [
    ["POST", "subscribers"],
    ["PUT", "subscribers/456"],
    ["POST", "subscribers/456/tags"],
    ["DELETE", "subscribers/456/tags/789"],
    ["POST", "tags"],
    ["PUT", "tags/789"],
    ["POST", "tags/789/subscribers"],
    ["POST", "tags/789/subscribers/456"],
    ["DELETE", "tags/789/subscribers/456"],
    ["POST", "sequences/10/subscribers"],
    ["POST", "forms/20/subscribers"],
    ["POST", "custom_fields"],
    ["PUT", "custom_fields/30"],
  ];
  for (const [method, path] of allowedEdits) {
    assert.equal(kit.checkKitRequest({ method, path, search: "", contentType: "application/json", body: Buffer.from("{}") }, true), null, `${method} ${path}`);
  }

  // Even in full-edits mode, send_at, public:true, broadcast/tag/custom-field deletes, webhooks, and unallowlisted endpoints are blocked.
  assert.match(
    String(kit.checkKitRequest({ method: "POST", path: "broadcasts", search: "", contentType: "application/json", body: Buffer.from('{"subject":"Live","send_at":"2026-12-20T12:00:00Z"}') }, true) ?? ""),
    /send_at.*blocked/,
  );
  for (const [method, path] of [
    ["DELETE", "broadcasts/123"],
    ["DELETE", "tags/789"],
    ["DELETE", "custom_fields/30"],
    ["POST", "webhooks"],
    ["DELETE", "webhooks/40"],
    ["POST", "subscribers/456/unsubscribe"],
    ["POST", "account"],
    ["DELETE", "subscribers/456"],
    ["POST", "bulk/subscribers"],
    ["PUT", "tags/not-a-number"],
    ["PATCH", "broadcasts/123"],
  ]) {
    assert.ok(kit.checkKitRequest({ method, path, search: "", contentType: "application/json", body: Buffer.from("{}") }, true), `${method} ${path} should be blocked`);
  }
});

test("shared-secrets PUT, PATCH toggle, GET visibility, and DELETE lifecycle", async () => {
  // PATCH before credentials exist returns 409.
  assert.equal((await saveRoute.PATCH(req(1, "/api/manage/shared-secrets/kit", "PATCH", { allowFullEdits: "true" }), params)).status, 409);

  // Admin saves Kit API key (validates via /account, returns default settingsValues & summary).
  const putRes = await saveRoute.PUT(req(1, "/api/manage/shared-secrets/kit", "PUT", { apiKey: "kit_secret_123" }), params);
  assert.equal(putRes.status, 200);
  const putJson = await putRes.json();
  assert.equal(putJson.configured, true);
  assert.equal(putJson.account, "Acme (alex@acme.example)");
  assert.deepEqual(putJson.settingsValues, { allowFullEdits: "false" });
  assert.equal(putJson.summary, "Access: Read + draft broadcasts only");

  // Test connection works with saved key.
  const testRes = await testRoute.POST(req(1, "/api/manage/shared-secrets/kit/test", "POST"), params);
  assert.equal(testRes.status, 200);
  assert.deepEqual(await testRes.json(), { ok: true, account: "Acme (alex@acme.example)" });

  // Member sees read-only status summary + workspace, without settings controls or key.
  const memberList = await (await listRoute.GET(req(2, "/api/manage/shared-secrets"))).json();
  const memberKit = memberList.forms.find((f: { plugin: string }) => f.plugin === "kit");
  assert.equal(memberKit.canManage, false);
  assert.equal(memberKit.summary, "Access: Read + draft broadcasts only");
  assert.equal(memberKit.settings, undefined);
  assert.equal(memberKit.settingsValues, undefined);
  assert.deepEqual(memberKit.workspaces, [{ id: "ws-marketing", name: "Marketing" }]);

  // Member cannot PATCH settings; invalid values return 400.
  assert.equal((await saveRoute.PATCH(req(2, "/api/manage/shared-secrets/kit", "PATCH", { allowFullEdits: "true" }), params)).status, 403);
  assert.equal((await saveRoute.PATCH(req(1, "/api/manage/shared-secrets/kit", "PATCH", { allowFullEdits: "yes" }), params)).status, 400);
  assert.equal((await saveRoute.PATCH(req(1, "/api/manage/shared-secrets/kit", "PATCH", { bogus: "true" }), params)).status, 400);

  // Admin flips allowFullEdits on and off.
  const patchOn = await saveRoute.PATCH(req(1, "/api/manage/shared-secrets/kit", "PATCH", { allowFullEdits: "true" }), params);
  assert.equal(patchOn.status, 200);
  assert.deepEqual(await patchOn.json(), {
    settingsValues: { allowFullEdits: "true" },
    summary: "Access: Full edits (broadcast sends blocked)",
  });

  const adminList = await (await listRoute.GET(req(1, "/api/manage/shared-secrets"))).json();
  const adminKit = adminList.forms.find((f: { plugin: string }) => f.plugin === "kit");
  assert.deepEqual(adminKit.settingsValues, { allowFullEdits: "true" });
  assert.equal(adminKit.summary, "Access: Full edits (broadcast sends blocked)");
  assert.equal(adminKit.settings?.[0]?.key, "allowFullEdits");

  // DELETE removes both credentials and settings.
  const delRes = await saveRoute.DELETE(req(1, "/api/manage/shared-secrets/kit", "DELETE"), params);
  assert.equal(delRes.status, 200);
  assert.equal(getSharedPluginSecret("kit", "credentials"), null);
  assert.equal(getSharedPluginSecret("kit", "settings"), null);
});

test("connection-proxy injects X-Kit-Api-Key, enforces live toggle immediately, and audits writes", async (t) => {
  const auditLogs: string[] = [];
  t.mock.method(console, "info", (...args: unknown[]) => { auditLogs.push(args.map(String).join(" ")); });

  const mktEnv = conn.connectionProxyEnv("t-kit", 2, {
    local: true,
    isolated: true,
    interactive: true,
    workspaceId: "ws-marketing",
    workspaceProxies: ["kit"],
    proxies: [activeProxy as never],
  });
  assert.ok(mktEnv.AGENTS_KIT_API?.endsWith("/kit"));
  const key = mktEnv.AGENTS_KIT_API.split("/")[5];

  const engEnv = conn.connectionProxyEnv("t-eng", 2, {
    local: true,
    isolated: true,
    interactive: true,
    workspaceId: "ws-other",
    workspaceProxies: [],
    proxies: [activeProxy as never],
  });
  assert.equal(engEnv.AGENTS_KIT_API, undefined);

  const callProxy = (rest: string, method = "GET", body?: string) => {
    const r = new Request(`http://127.0.0.1:3999/api/connection-proxy/${key}/kit/${rest}`, {
      method,
      headers: {
        "x-agents-loopback": STAMP,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body,
    });
    return (proxyRoute as Record<string, (req: Request, ctx: unknown) => Promise<Response>>)[method](r, {
      params: Promise.resolve({ key, path: ["kit", ...rest.split("/")] }),
    });
  };

  // Connect Kit as admin (starts in drafts-only mode).
  assert.equal((await saveRoute.PUT(req(1, "/api/manage/shared-secrets/kit", "PUT", { apiKey: "kit_live_secret" }), params)).status, 200);
  calls = [];

  // Read + draft broadcast succeed (and draft PUT checks broadcast status in Kit).
  const acctRes = await callProxy("account", "GET");
  assert.equal(acctRes.status, 200);
  assert.equal(calls.at(-1)?.apiKey, "kit_live_secret");

  const draftRes = await callProxy("broadcasts", "POST", JSON.stringify({ subject: "Draft" }));
  assert.equal(draftRes.status, 200);
  assert.deepEqual(JSON.parse(calls.at(-1)!.body!), { subject: "Draft", send_at: null, public: false });

  const draftPutRes = await callProxy("broadcasts/123", "PUT", JSON.stringify({ subject: "Updated Draft" }));
  assert.equal(draftPutRes.status, 200);

  // PUT against an already-scheduled or already-published broadcast is blocked even without send_at in body.
  const scheduledPutRes = await callProxy("broadcasts/999", "PUT", JSON.stringify({ subject: "Hijack" }));
  assert.equal(scheduledPutRes.status, 403);
  assert.match(await scheduledPutRes.text(), /already scheduled/);

  const publishedPutRes = await callProxy("broadcasts/888", "PUT", JSON.stringify({ subject: "Hijack" }));
  assert.equal(publishedPutRes.status, 403);
  assert.match(await publishedPutRes.text(), /already draft/);

  const blockedTag = await callProxy("tags", "POST", JSON.stringify({ name: "VIP" }));
  assert.equal(blockedTag.status, 403);
  assert.match(await blockedTag.text(), /Allow full edits/);

  // Flip toggle ON in Settings: same session proxy immediately allows tag creation without restart.
  assert.equal((await saveRoute.PATCH(req(1, "/api/manage/shared-secrets/kit", "PATCH", { allowFullEdits: "true" }), params)).status, 200);
  const allowedTag = await callProxy("tags", "POST", JSON.stringify({ name: "VIP" }));
  assert.equal(allowedTag.status, 200);

  // Live broadcast sends remain blocked even when full edits are enabled.
  const blockedSend = await callProxy("broadcasts", "POST", JSON.stringify({ subject: "Live", send_at: "2026-12-20T12:00:00Z" }));
  assert.equal(blockedSend.status, 403);
  assert.match(await blockedSend.text(), /send_at/);

  // Audit log captures allowed writes AND blocked attempts without leaking the API key.
  assert.ok(auditLogs.some((l) => l.includes("[kit-audit]") && l.includes("mode=drafts") && l.includes("POST broadcasts -> 200")));
  assert.ok(auditLogs.some((l) => l.includes("[kit-audit]") && l.includes("mode=drafts") && l.includes("BLOCKED PUT broadcasts/999 -> 403")));
  assert.ok(auditLogs.some((l) => l.includes("[kit-audit]") && l.includes("mode=edits") && l.includes("POST tags -> 200")));
  assert.equal(auditLogs.some((l) => l.includes("kit_live_secret")), false);
});
