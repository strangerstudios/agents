import assert from "node:assert/strict";
import test from "node:test";
import {
  decideFolderAccess,
  isEffectivelyInvited,
  isOutsideAllowedDomains,
  isOutsideGoogleAllowlist,
  parseAllowedDomains,
  parseAllowedEmails,
  shouldAutoRecall,
} from "../lib/access-policy.ts";

const allowed = parseAllowedDomains(" Acme.com, botley.example ,");
const allowedEmails = parseAllowedEmails(" Alice@Acme.com, bob@personal.example ,");

test("parseAllowedDomains lowercases, trims and drops empties", () => {
  assert.deepEqual(allowed, ["acme.com", "botley.example"]);
  assert.deepEqual(parseAllowedDomains(""), []);
  assert.deepEqual(parseAllowedDomains(undefined), []);
});

test("parseAllowedEmails lowercases, trims and drops empties", () => {
  assert.deepEqual(allowedEmails, ["alice@acme.com", "bob@personal.example"]);
  assert.deepEqual(parseAllowedEmails(""), []);
  assert.deepEqual(parseAllowedEmails(undefined), []);
  assert.deepEqual(parseAllowedEmails(null), []);
  assert.deepEqual(parseAllowedEmails(" ,  , "), []);
});

test("isOutsideAllowedDomains: allowlisted domains are inside, case-insensitive", () => {
  assert.equal(isOutsideAllowedDomains("pat@acme.com", allowed), false);
  assert.equal(isOutsideAllowedDomains("Pat@ACME.com", allowed), false);
  assert.equal(isOutsideAllowedDomains("sam@botley.example", allowed), false);
});

test("isOutsideAllowedDomains: other domains and lookalikes are outside", () => {
  assert.equal(isOutsideAllowedDomains("guest@example.com", allowed), true);
  assert.equal(isOutsideAllowedDomains("guest@sub.acme.com", allowed), true);
  assert.equal(isOutsideAllowedDomains("guest@acme.com.evil.example", allowed), true);
  assert.equal(isOutsideAllowedDomains("no-at-sign", allowed), true);
});

test("isOutsideGoogleAllowlist: neither list configured allows any email", () => {
  assert.equal(isOutsideGoogleAllowlist("anyone@example.com", {}), false);
  assert.equal(isOutsideGoogleAllowlist("anyone@example.com", { rawAllowedDomains: "", rawAllowedEmails: "" }), false);
  assert.equal(isOutsideGoogleAllowlist("anyone@example.com", { allowedDomains: [], allowedEmails: [] }), false);
});

test("isOutsideGoogleAllowlist: emails-only allows exact emails across any domain", () => {
  const opts = { rawAllowedDomains: "", rawAllowedEmails: " Alice@Acme.com , bob@personal.example " };
  assert.equal(isOutsideGoogleAllowlist("alice@acme.com", opts), false);
  assert.equal(isOutsideGoogleAllowlist("ALICE@ACME.COM", opts), false);
  assert.equal(isOutsideGoogleAllowlist("  bob@personal.example  ", opts), false);
  assert.equal(isOutsideGoogleAllowlist("other@acme.com", opts), true);
  assert.equal(isOutsideGoogleAllowlist("alice+tag@acme.com", opts), true);
  assert.equal(isOutsideGoogleAllowlist("guest@example.com", opts), true);
});

test("isOutsideGoogleAllowlist: domains-only preserves domain allowlist behavior", () => {
  const opts = { rawAllowedDomains: "Acme.com, botley.example", rawAllowedEmails: "" };
  assert.equal(isOutsideGoogleAllowlist("pat@acme.com", opts), false);
  assert.equal(isOutsideGoogleAllowlist("Pat@BOTLEY.example", opts), false);
  assert.equal(isOutsideGoogleAllowlist("guest@example.com", opts), true);
  assert.equal(isOutsideGoogleAllowlist("guest@sub.acme.com", opts), true);
  assert.equal(isOutsideGoogleAllowlist("@acme.com", opts), true);
});

test("isOutsideGoogleAllowlist: both configured enforces strict intersection", () => {
  const opts = {
    rawAllowedDomains: "acme.com",
    rawAllowedEmails: "alice@acme.com, bob@personal.example",
  };
  assert.equal(isOutsideGoogleAllowlist("alice@acme.com", opts), false);
  assert.equal(isOutsideGoogleAllowlist("Alice@ACME.com", opts), false);
  // Same domain, not in email list -> outside
  assert.equal(isOutsideGoogleAllowlist("pat@acme.com", opts), true);
  // In email list, not in domain list -> outside
  assert.equal(isOutsideGoogleAllowlist("bob@personal.example", opts), true);
  // In neither -> outside
  assert.equal(isOutsideGoogleAllowlist("guest@example.com", opts), true);
});

test("isOutsideGoogleAllowlist: non-empty malformed or whitespace allowlists fail closed", () => {
  for (const bad of ["   ", ",,,", " , , ", "foo", "@acme.com", "alice@", "a@b@c.com", "alice @acme.com"]) {
    assert.equal(
      isOutsideGoogleAllowlist("alice@acme.com", { rawAllowedEmails: bad }),
      true,
      `rawAllowedEmails=${JSON.stringify(bad)} must fail closed`,
    );
    assert.equal(
      isOutsideGoogleAllowlist(bad, { rawAllowedEmails: bad }),
      true,
      `matching raw garbage ${JSON.stringify(bad)} must fail closed`,
    );
  }
  assert.equal(isOutsideGoogleAllowlist("alice@acme.com", { allowedEmails: ["foo"] }), true);
  assert.equal(isOutsideGoogleAllowlist("alice@acme.com", { allowedEmails: ["   "] }), true);
  assert.equal(
    isOutsideGoogleAllowlist("alice@acme.com", { rawAllowedDomains: "acme.com", rawAllowedEmails: "foo" }),
    true,
  );
  assert.equal(
    isOutsideGoogleAllowlist("alice@acme.com", { rawAllowedDomains: "   ", rawAllowedEmails: "alice@acme.com" }),
    true,
  );
  assert.equal(isOutsideGoogleAllowlist("alice@acme.com", { rawAllowedDomains: ",,," }), true);
  // Mixed garbage + valid email: valid email still works, garbage entry is ignored.
  assert.equal(isOutsideGoogleAllowlist("alice@acme.com", { rawAllowedEmails: "foo, alice@acme.com" }), false);
  assert.equal(isOutsideGoogleAllowlist("foo", { rawAllowedEmails: "foo, alice@acme.com" }), true);
});

test("isEffectivelyInvited: a teammate on an allowed domain is never an outsider", () => {
  assert.equal(isEffectivelyInvited(1, "pat@acme.com", allowed), false);
  assert.equal(isEffectivelyInvited(1, "guest@example.com", allowed), true);
  assert.equal(isEffectivelyInvited(0, "guest@example.com", allowed), false);
  assert.equal(isEffectivelyInvited(undefined, "guest@example.com", allowed), false);
  assert.equal(isEffectivelyInvited(1, "guest@example.com", []), false);
});

test("isEffectivelyInvited: respects GOOGLE_ALLOWED_EMAILS via 4th arg and options object", () => {
  // Emails-only (empty domains): allowlisted email is NOT an outsider even if invited=1
  assert.equal(isEffectivelyInvited(1, "bob@personal.example", [], allowedEmails), false);
  assert.equal(isEffectivelyInvited(1, "guest@example.com", [], allowedEmails), true);
  assert.equal(isEffectivelyInvited(0, "guest@example.com", [], allowedEmails), false);

  // Intersection: alice@acme.com is inside; pat@acme.com and bob@personal.example are outside
  assert.equal(isEffectivelyInvited(1, "alice@acme.com", allowed, allowedEmails), false);
  assert.equal(isEffectivelyInvited(1, "pat@acme.com", allowed, allowedEmails), true);
  assert.equal(isEffectivelyInvited(1, "bob@personal.example", allowed, allowedEmails), true);

  // Options object with raw strings including fail-closed malformed input
  assert.equal(
    isEffectivelyInvited(1, "alice@acme.com", { rawAllowedDomains: "", rawAllowedEmails: "Alice@Acme.com" }),
    false,
  );
  assert.equal(
    isEffectivelyInvited(1, "alice@acme.com", { rawAllowedDomains: "", rawAllowedEmails: "foo" }),
    true,
  );
});

const member = { userId: 2, role: "member" };
const admin = { userId: 1, role: "admin" };
const notInvited = () => false;
const invited = () => true;
const sharedAgent = { scope: "shared", ownerId: null, sharedWith: [] };
const personal = { scope: "user", ownerId: 2, sharedWith: [7] };

test("decideFolderAccess: no session sees nothing", () => {
  assert.equal(decideFolderAccess(sharedAgent, null, notInvited), "none");
  assert.equal(decideFolderAccess(personal, undefined, notInvited), "none");
});

test("decideFolderAccess: admins write everything, invited or not", () => {
  assert.equal(decideFolderAccess(personal, admin, invited), "write");
  assert.equal(decideFolderAccess(sharedAgent, admin, invited), "write");
});

test("decideFolderAccess: shared-scope folders are writable by members, read-only for invitees", () => {
  assert.equal(decideFolderAccess(sharedAgent, member, notInvited), "write");
  assert.equal(decideFolderAccess(sharedAgent, { userId: 7, role: "member" }, invited), "read");
});

test("decideFolderAccess: user-scoped folders — owner writes, sharedWith reads, others none", () => {
  assert.equal(decideFolderAccess(personal, member, notInvited), "write");
  assert.equal(decideFolderAccess(personal, { userId: 7, role: "member" }, invited), "read");
  assert.equal(decideFolderAccess(personal, { userId: 7, role: "member" }, notInvited), "read");
  assert.equal(decideFolderAccess(personal, { userId: 9, role: "member" }, notInvited), "none");
  assert.equal(decideFolderAccess({ scope: "user", ownerId: 2 }, { userId: 9, role: "member" }, notInvited), "none");
});

test("decideFolderAccess: invited lookup is skipped when it can't matter", () => {
  let calls = 0;
  const counting = () => {
    calls++;
    return true;
  };
  decideFolderAccess(personal, member, counting);
  decideFolderAccess(personal, admin, counting);
  assert.equal(calls, 0);
});

test("shouldAutoRecall: withheld only from non-admin invitees", () => {
  assert.equal(shouldAutoRecall({ role: "member" }, invited), false);
  assert.equal(shouldAutoRecall({ role: "member" }, notInvited), true);
  assert.equal(shouldAutoRecall({ role: "admin" }, invited), true);
  assert.equal(shouldAutoRecall(undefined, invited), true);
});
