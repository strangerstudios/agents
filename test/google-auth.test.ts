// Google OAuth allowlist enforcement (GOOGLE_ALLOWED_EMAILS + GOOGLE_ALLOWED_DOMAINS),
// Manage -> Users invite flagging, context invited checks, and artifact publish gating.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type * as AccessPolicyModule from "../lib/access-policy";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as ContextModule from "../lib/context";
import type * as DbModule from "../lib/db";
import type * as GoogleAuthModule from "../lib/auth/google";
import type * as PublishAuthModule from "../lib/published-artifacts-auth";

const dataDir = mkdtempSync(join(tmpdir(), "google-auth-allowlist-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-google-auth-allowlist-0123456789";
process.env.GOOGLE_CLIENT_ID = "test-client-id.apps.googleusercontent.com";
process.env.GOOGLE_CLIENT_SECRET = "test-client-secret";
process.env.GOOGLE_ALLOWED_DOMAINS = "";
process.env.GOOGLE_ALLOWED_EMAILS = " Alice@Acme.com , bob@personal.example ";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { shouldAutoRecall }: typeof AccessPolicyModule =
  await import("../lib/access-policy" + ".ts");
const { getDb }: typeof DbModule = await import("../lib/db" + ".ts");
const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { canSignInWithGoogle, verifyGoogleCode }: typeof GoogleAuthModule =
  await import("../lib/auth/google" + ".ts");
const ctx: typeof ContextModule = await import("../lib/context" + ".ts");
const { requireArtifactPublishSession }: typeof PublishAuthModule =
  await import("../lib/published-artifacts-auth" + ".ts");
const manageUsersRoute = await import("../app/api/manage/users/route" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
const insertUser = (id: number, email: string, role: string, invited = 0) =>
  db
    .prepare("INSERT INTO users (id, email, name, role, tool_profile, invited) VALUES (?, ?, ?, ?, 'team', ?)")
    .run(id, email, email.split("@")[0], role, invited);

insertUser(1, "alice@acme.com", "admin", 0);
insertUser(2, "bob@personal.example", "member", 1); // flagged invited in DB, but in GOOGLE_ALLOWED_EMAILS
insertUser(3, "former@acme.com", "member", 0); // existing row (invited=0), NOT in GOOGLE_ALLOWED_EMAILS
insertUser(4, "guest@example.com", "member", 1); // invited outsider (invited=1), NOT in GOOGLE_ALLOWED_EMAILS

const adminKey = generateApiKey(1, "admin-test-key", []).rawKey;

function fakeGoogleClient(payload: { email?: string; email_verified?: boolean; name?: string } | undefined) {
  return {
    getToken: async () => ({ tokens: { id_token: "fake-id-token" } }),
    verifyIdToken: async () => ({ getPayload: () => payload }),
  } as unknown as Parameters<typeof verifyGoogleCode>[1];
}

test("verifyGoogleCode allows exact emails from GOOGLE_ALLOWED_EMAILS (case- and whitespace-insensitive)", async () => {
  const res = await verifyGoogleCode(
    "code-1",
    fakeGoogleClient({ email: "  Alice@ACME.com ", email_verified: true, name: "Alice" }),
  );
  assert.deepEqual(res, { email: "alice@acme.com", name: "Alice" });

  const personal = await verifyGoogleCode(
    "code-2",
    fakeGoogleClient({ email: "BOB@personal.example", email_verified: true, name: "Bob" }),
  );
  assert.deepEqual(personal, { email: "bob@personal.example", name: "Bob" });
});

test("verifyGoogleCode rejects unverified emails and non-allowlisted users including existing invited=0 rows", async () => {
  assert.equal(
    await verifyGoogleCode(
      "code-unverified",
      fakeGoogleClient({ email: "alice@acme.com", email_verified: false, name: "Alice" }),
    ),
    null,
  );

  // Brand-new email outside GOOGLE_ALLOWED_EMAILS
  assert.equal(
    await verifyGoogleCode(
      "code-stranger",
      fakeGoogleClient({ email: "stranger@acme.com", email_verified: true, name: "Stranger" }),
    ),
    null,
  );

  // Existing DB row with invited=0 whose email is NOT in GOOGLE_ALLOWED_EMAILS must be rejected
  assert.equal(
    await verifyGoogleCode(
      "code-former",
      fakeGoogleClient({ email: "former@acme.com", email_verified: true, name: "Former Member" }),
    ),
    null,
  );
});

test("verifyGoogleCode allows invited=1 outsider explicitly added via Manage -> Users", async () => {
  const res = await verifyGoogleCode(
    "code-guest",
    fakeGoogleClient({ email: "Guest@Example.com", email_verified: true, name: "Guest" }),
  );
  assert.deepEqual(res, { email: "guest@example.com", name: "Guest" });
});

test("canSignInWithGoogle enforces domain/email intersection, fail-closed typos, and invited=1 bypass", () => {
  const lookup = (email: string) => {
    const map: Record<string, { invited: number }> = {
      "former@acme.com": { invited: 0 },
      "guest@example.com": { invited: 1 },
      "invited-same-domain@acme.com": { invited: 1 },
    };
    return map[email];
  };

  // Both set: strict AND intersection
  const both = {
    rawAllowedDomains: "acme.com",
    rawAllowedEmails: "alice@acme.com, bob@personal.example",
    lookupUser: lookup,
  };
  assert.equal(canSignInWithGoogle("alice@acme.com", both), true);
  assert.equal(canSignInWithGoogle("former@acme.com", both), false);
  assert.equal(canSignInWithGoogle("bob@personal.example", both), false);
  assert.equal(canSignInWithGoogle("guest@example.com", both), true);
  assert.equal(canSignInWithGoogle("invited-same-domain@acme.com", both), true);

  // Domains-only
  const domainsOnly = { rawAllowedDomains: "acme.com", rawAllowedEmails: "", lookupUser: lookup };
  assert.equal(canSignInWithGoogle("former@acme.com", domainsOnly), true);
  assert.equal(canSignInWithGoogle("bob@personal.example", domainsOnly), false);
  assert.equal(canSignInWithGoogle("guest@example.com", domainsOnly), true);

  // Neither set: any verified Google account allowed
  const open = { rawAllowedDomains: "", rawAllowedEmails: "", lookupUser: lookup };
  assert.equal(canSignInWithGoogle("anyone@example.com", open), true);

  // Malformed non-empty GOOGLE_ALLOWED_EMAILS fails closed for non-invited accounts
  for (const bad of ["foo", "   ", ",,,"]) {
    const badOpts = { rawAllowedDomains: "acme.com", rawAllowedEmails: bad, lookupUser: lookup };
    assert.equal(canSignInWithGoogle("alice@acme.com", badOpts), false);
    assert.equal(canSignInWithGoogle("former@acme.com", badOpts), false);
    assert.equal(canSignInWithGoogle("guest@example.com", badOpts), true);
  }
});

test("isInvitedUser, folderAccess, auto-recall, and artifact publishing respect GOOGLE_ALLOWED_EMAILS", () => {
  ctx.saveFolderFile("agents", "shared-helper", "identity", "Shared Helper", "# Shared Helper\n");

  // bob@personal.example has invited=1 in DB, but is listed in GOOGLE_ALLOWED_EMAILS -> full team member
  assert.equal(ctx.isInvitedUser(2), false);
  assert.equal(ctx.folderAccess("agents", "shared-helper", { userId: 2, role: "member" }), "write");
  assert.equal(shouldAutoRecall({ role: "member" }, () => ctx.isInvitedUser(2)), true);
  assert.equal(
    requireArtifactPublishSession({
      userId: 2,
      email: "bob@personal.example",
      name: "bob",
      role: "member",
      toolProfile: "team",
      capabilities: [],
      authMethod: "cookie",
    }),
    null,
  );

  // guest@example.com has invited=1 and is outside GOOGLE_ALLOWED_EMAILS -> invited outsider
  assert.equal(ctx.isInvitedUser(4), true);
  assert.equal(ctx.folderAccess("agents", "shared-helper", { userId: 4, role: "member" }), "read");
  assert.equal(shouldAutoRecall({ role: "member" }, () => ctx.isInvitedUser(4)), false);
  const blocked = requireArtifactPublishSession({
    userId: 4,
    email: "guest@example.com",
    name: "guest",
    role: "member",
    toolProfile: "team",
    capabilities: [],
    authMethod: "cookie",
  });
  assert.equal(blocked?.status, 403);
});

test("POST /api/manage/users marks only outside-GOOGLE_ALLOWED_EMAILS users as invited=1", async () => {
  // Remove bob@personal.example first so we can add an allowlisted email via POST /api/manage/users
  db.prepare("DELETE FROM users WHERE email = ?").run("bob@personal.example");

  const reqAllowlisted = new Request("http://localhost/api/manage/users", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${adminKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ email: "Bob@Personal.Example", name: "Bob" }),
  });
  const resAllowlisted = await manageUsersRoute.POST(reqAllowlisted);
  assert.equal(resAllowlisted.status, 201);
  const createdAllowlisted = (await resAllowlisted.json()) as { email: string; invited: number };
  assert.equal(createdAllowlisted.email, "bob@personal.example");
  assert.equal(createdAllowlisted.invited, 0);

  const reqOutsider = new Request("http://localhost/api/manage/users", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${adminKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ email: "Contractor@Example.com", name: "Contractor" }),
  });
  const resOutsider = await manageUsersRoute.POST(reqOutsider);
  assert.equal(resOutsider.status, 201);
  const createdOutsider = (await resOutsider.json()) as { email: string; invited: number };
  assert.equal(createdOutsider.email, "contractor@example.com");
  assert.equal(createdOutsider.invited, 1);

  // Newly invited outsider can now sign in via Google OAuth
  const googleSignIn = await verifyGoogleCode(
    "code-contractor",
    fakeGoogleClient({ email: "contractor@example.com", email_verified: true, name: "Contractor" }),
  );
  assert.deepEqual(googleSignIn, { email: "contractor@example.com", name: "Contractor" });
});
