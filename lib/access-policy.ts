/**
 * Pure access rules for invited users (outside collaborators). No `@/` imports
 * so node:test can load this file directly.
 */

export type FolderAccess = "none" | "read" | "write";

export type GoogleAllowlistOptions = {
  allowedDomains?: string[];
  allowedEmails?: string[];
  rawAllowedDomains?: string | null;
  rawAllowedEmails?: string | null;
};

function isValidEmailAddress(value: string): boolean {
  const at = value.indexOf("@");
  return at > 0 && at === value.lastIndexOf("@") && at < value.length - 1 && !/\s/.test(value);
}

/** Parses GOOGLE_ALLOWED_DOMAINS ("a.com, B.com") into lowercase domains. */
export function parseAllowedDomains(raw: string | undefined | null): string[] {
  return (raw || "")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
}

/** Parses GOOGLE_ALLOWED_EMAILS ("Alice@Acme.com, bob@example.com") into lowercase emails. */
export function parseAllowedEmails(raw: string | undefined | null): string[] {
  return (raw || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

/** True when a domain allowlist is set and the email's domain is not on it. */
export function isOutsideAllowedDomains(email: string, allowedDomains: string[]): boolean {
  if (!allowedDomains.length) return false;
  const at = email.lastIndexOf("@");
  const domain = at >= 0 ? email.slice(at + 1).trim().toLowerCase() : "";
  return !allowedDomains.includes(domain);
}

/**
 * True when Google sign-in restrictions are configured and the email is outside them.
 *
 * When both domain and email allowlists are configured, the email must match BOTH
 * (strict intersection) so adding GOOGLE_ALLOWED_EMAILS always narrows access.
 * Non-empty allowlist inputs with zero valid entries fail closed (return true).
 */
export function isOutsideGoogleAllowlist(email: string, opts: GoogleAllowlistOptions): boolean {
  const normalizedEmail = (email || "").trim().toLowerCase();

  const hasRawDomains = typeof opts.rawAllowedDomains === "string" && opts.rawAllowedDomains.length > 0;
  const hasArrayDomains = Array.isArray(opts.allowedDomains) && opts.allowedDomains.length > 0;
  const parsedDomains = opts.allowedDomains !== undefined
    ? opts.allowedDomains.map((d) => d.trim().toLowerCase()).filter(Boolean)
    : parseAllowedDomains(opts.rawAllowedDomains);
  const domainsActive = hasRawDomains || hasArrayDomains;

  const hasRawEmails = typeof opts.rawAllowedEmails === "string" && opts.rawAllowedEmails.length > 0;
  const hasArrayEmails = Array.isArray(opts.allowedEmails) && opts.allowedEmails.length > 0;
  const parsedEmails = opts.allowedEmails !== undefined
    ? opts.allowedEmails.map((e) => e.trim().toLowerCase()).filter(Boolean)
    : parseAllowedEmails(opts.rawAllowedEmails);
  const emailsActive = hasRawEmails || hasArrayEmails;

  if (!domainsActive && !emailsActive) return false;
  if (!isValidEmailAddress(normalizedEmail)) return true;

  if (domainsActive) {
    if (!parsedDomains.length) return true;
    if (isOutsideAllowedDomains(normalizedEmail, parsedDomains)) return true;
  }

  if (emailsActive) {
    const validEmails = parsedEmails.filter(isValidEmailAddress);
    if (!validEmails.length) return true;
    if (!validEmails.includes(normalizedEmail)) return true;
  }

  return false;
}

/** An invited user is only treated as an outsider while their email is outside the Google allowlist. */
export function isEffectivelyInvited(
  invitedFlag: number | undefined | null,
  email: string,
  allowedDomainsOrPolicy: string[] | GoogleAllowlistOptions,
  allowedEmails?: string[],
): boolean {
  if (invitedFlag !== 1) return false;
  if (Array.isArray(allowedDomainsOrPolicy)) {
    return isOutsideGoogleAllowlist(email, {
      allowedDomains: allowedDomainsOrPolicy,
      allowedEmails,
    });
  }
  return isOutsideGoogleAllowlist(email, allowedDomainsOrPolicy);
}

/**
 * What a caller may do with a folder. Admins write everything. A user-scoped folder is
 * writable by its owner and readable by users in sharedWith; others can't see it.
 * Shared-scope folders are writable by team members and read-only for invited users.
 */
export function decideFolderAccess(
  meta: { scope: string; ownerId: number | null; sharedWith?: number[] },
  session: { userId: number; role: string } | null | undefined,
  isInvited: () => boolean,
): FolderAccess {
  if (!session) return "none";
  if (session.role === "admin") return "write";
  if (meta.scope !== "user") return isInvited() ? "read" : "write";
  if (meta.ownerId === session.userId) return "write";
  if ((meta.sharedWith ?? []).includes(session.userId)) return "read";
  return "none";
}

/** Deployment-wide memory auto-recall is withheld from non-admin invited users. */
export function shouldAutoRecall(user: { role?: string } | undefined, isInvited: () => boolean): boolean {
  if (!user || user.role === "admin") return true;
  return !isInvited();
}
