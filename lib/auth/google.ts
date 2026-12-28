/**
 * Google OAuth provider for Stranger Agents.
 *
 * Flow:
 * 1. User clicks "Sign in with Google" → redirect to Google consent screen
 * 2. Google redirects back to /api/auth/callback?code=...
 * 3. Exchange code for tokens, verify email, create session
 *
 * Optionally restricts to specific Google Workspace domains via GOOGLE_ALLOWED_DOMAINS.
 */
import { OAuth2Client } from "google-auth-library";
import { appConfig } from "@/config/app";
import { getUserByEmail } from "@/lib/auth";
import { isOutsideAllowedDomains, parseAllowedDomains } from "@/lib/access-policy";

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
export function getGoogleAuthUrl(): string {
  const client = getClient();
  return client.generateAuthUrl({
    access_type: "online",
    scope: ["openid", "email", "profile"],
    prompt: "select_account",
    state: "",
  });
}

/**
 * Exchange authorization code for user info.
 * Returns email and name, or null if verification fails.
 */
export async function verifyGoogleCode(code: string): Promise<{
  email: string;
  name: string;
} | null> {
  const client = getClient();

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

    // Domain restriction
    const allowedDomains = parseAllowedDomains(appConfig.auth.googleAllowedDomains);

    if (isOutsideAllowedDomains(payload.email, allowedDomains)) {
      const emailDomain = payload.email.split("@")[1]?.toLowerCase();
      // Users an admin invited (Manage → Users) may sign in from any domain.
      if (getUserByEmail(payload.email)?.invited !== 1) {
        console.error(`[google-auth] Domain '${emailDomain}' not in allowed list`);
        return null;
      }
    }

    return {
      email: payload.email.toLowerCase(),
      name: payload.name || payload.email.split("@")[0],
    };
  } catch (e) {
    console.error("[google-auth] Token verification failed:", e);
    return null;
  }
}
