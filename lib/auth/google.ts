/**
 * Google OAuth provider for Stranger Agents.
 *
 * Flow:
 * 1. User clicks "Sign in with Google" → redirect to Google consent screen
 * 2. Google redirects back to /api/auth/callback?code=...
 * 3. Exchange code for tokens, verify email, create session
 *
 * Optionally restricts sign-in to specific domains (GOOGLE_ALLOWED_DOMAINS)
 * and/or exact emails (GOOGLE_ALLOWED_EMAILS).
 */
import { OAuth2Client } from "google-auth-library";
import { appConfig } from "@/config/app";
import { getUserByEmail } from "@/lib/auth";
import { isOutsideGoogleAllowlist } from "@/lib/access-policy";

let _client: OAuth2Client | null = null;

function getClient(): OAuth2Client {
  if (!_client) {
    _client = new OAuth2Client(
      appConfig.auth.googleClientId,
      appConfig.auth.googleClientSecret,
      `${appConfig.url}/api/auth/callback`
    );
  }
  return _client;
}

/**
 * Generate the Google OAuth consent URL.
 */
export function getGoogleAuthUrl(state?: string): string {
  const client = getClient();
  return client.generateAuthUrl({
    access_type: "online",
    scope: ["openid", "email", "profile"],
    prompt: "select_account",
    state: state || "",
  });
}

/**
 * Check whether a verified Google email is allowed to sign in under the active
 * GOOGLE_ALLOWED_DOMAINS / GOOGLE_ALLOWED_EMAILS policy or an explicit invite.
 */
export function canSignInWithGoogle(
  email: string,
  opts: {
    rawAllowedDomains?: string;
    rawAllowedEmails?: string;
    lookupUser?: (email: string) => { invited?: number } | undefined;
  } = {},
): boolean {
  const normalizedEmail = (email || "").trim().toLowerCase();
  if (!normalizedEmail) return false;

  const rawAllowedDomains = opts.rawAllowedDomains ?? appConfig.auth.googleAllowedDomains;
  const rawAllowedEmails = opts.rawAllowedEmails ?? appConfig.auth.googleAllowedEmails;

  if (!isOutsideGoogleAllowlist(normalizedEmail, { rawAllowedDomains, rawAllowedEmails })) {
    return true;
  }

  // Users an admin invited (Manage → Users) may sign in despite allowlist restrictions.
  const lookupUser = opts.lookupUser ?? getUserByEmail;
  return lookupUser(normalizedEmail)?.invited === 1;
}

/**
 * Exchange authorization code for user info.
 * Returns email and name, or null if verification fails.
 */
export async function verifyGoogleCode(
  code: string,
  client: Pick<OAuth2Client, "getToken" | "verifyIdToken"> = getClient(),
): Promise<{
  email: string;
  name: string;
} | null> {
  try {
    const { tokens } = await client.getToken(code);
    const ticket = await client.verifyIdToken({
      idToken: tokens.id_token!,
      audience: appConfig.auth.googleClientId,
    });

    const payload = ticket.getPayload();
    if (!payload?.email || !payload.email_verified) {
      console.error("[google-auth] Email not verified");
      return null;
    }

    const normalizedEmail = payload.email.trim().toLowerCase();
    if (!canSignInWithGoogle(normalizedEmail)) {
      console.error(`[google-auth] Account '${normalizedEmail}' not in allowed list`);
      return null;
    }

    return {
      email: normalizedEmail,
      name: payload.name || normalizedEmail.split("@")[0],
    };
  } catch (e) {
    console.error("[google-auth] Token verification failed:", e);
    return null;
  }
}
