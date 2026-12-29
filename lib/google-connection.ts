import { createHash } from "node:crypto";

// The OAuth client behind every "Connect with Google" plugin (Docs/Drive, YouTube): consent URL,
// code exchange, refresh, account lookup, and revoke. App sign-in is separate (lib/auth/google.ts).

export type GoogleConnectionValues = Record<string, string>;
export type GoogleAccessGroups = Record<string, { label: string; scopes: string[] }>;
export type GoogleOAuthEndpoints = { auth: string; token: string; revoke: string; userinfo: string };
export type GoogleClientConfig = { clientId: string; clientSecret: string; endpoints: GoogleOAuthEndpoints; access: string[] };

export const GOOGLE_OAUTH_ENDPOINTS: GoogleOAuthEndpoints = {
  auth: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  revoke: "https://oauth2.googleapis.com/revoke",
  userinfo: "https://openidconnect.googleapis.com/v1/userinfo",
};

/** A stand-in Google's base URL for local testing: loopback only, so it can never point real tokens elsewhere. */
export function loopbackFakeBase(fakeBase: string | undefined, plugin: string, envName: string): string | null {
  if (!fakeBase) return null;
  let u: URL;
  try { u = new URL(fakeBase); } catch { return null; }
  if (u.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) {
    console.warn(`[${plugin}] ${envName} must be a loopback http URL; using Google`);
    return null;
  }
  return fakeBase.replace(/\/+$/, "");
}

export function fakeOAuthEndpoints(base: string): GoogleOAuthEndpoints {
  return { auth: `${base}/o/oauth2/v2/auth`, token: `${base}/token`, revoke: `${base}/revoke`, userinfo: `${base}/v1/userinfo` };
}

/** Parse a comma/whitespace-separated list of access group ids, falling back to `defaults`. */
export function parseAccessGroups(raw: string | undefined, opts: { groups: GoogleAccessGroups; defaults: string[]; plugin: string; envName: string }): string[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [...opts.defaults];
  const picked: string[] = [];
  for (const part of trimmed.split(/[,\s]+/)) {
    const key = part.toLowerCase();
    if (key && Object.hasOwn(opts.groups, key) && !picked.includes(key)) picked.push(key);
  }
  if (picked.length) return picked;
  console.warn(`[${opts.plugin}] ${opts.envName}="${trimmed}" had no valid entries; defaulting to ${opts.defaults.join(",")}`);
  return [...opts.defaults];
}

export class GoogleConnectionError extends Error {}

const IDENTITY_SCOPES = ["openid", "email"];
const cacheKey = (token: string) => createHash("sha256").update(token).digest("hex");

async function postForm(url: string, body: Record<string, string>, fetchImpl: typeof fetch): Promise<Response> {
  return fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(body).toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
}

export type RedeemedGrant = {
  accessToken: string;
  refreshToken: string;
  scopes: string;
  /** Revoke what Google just issued, then throw `message`. */
  refuse: (message: string) => Promise<never>;
};

/** One plugin's OAuth client. `messages` is the wording people see when a refresh can't work. */
export function createGoogleConnection({ groups, messages }: {
  groups: GoogleAccessGroups;
  messages: { notConnected: string; expired: string; refreshFailed: (status: number) => string };
}) {
  // Access tokens live in memory only, keyed by a hash of the refresh token they came from.
  const accessCache = new Map<string, { token: string; until: number }>();

  /** The access groups whose scopes were all granted. */
  function accessGranted(values: GoogleConnectionValues | null): string[] {
    const have = new Set((values?.scopes ?? "").split(/\s+/).filter(Boolean));
    return Object.entries(groups).filter(([, g]) => g.scopes.every((s) => have.has(s))).map(([id]) => id);
  }

  function authorizeUrl(cfg: GoogleClientConfig, p: { state: string; codeChallenge: string; redirectUri: string; loginHint?: string }): string {
    const q = new URLSearchParams({
      client_id: cfg.clientId,
      redirect_uri: p.redirectUri,
      response_type: "code",
      scope: [...IDENTITY_SCOPES, ...cfg.access.flatMap((id) => groups[id].scopes)].join(" "),
      // A refresh token for sessions, and consent shown again so one comes back on reconnect.
      access_type: "offline",
      prompt: "consent",
      // Reconnecting adds to what was granted instead of replacing it.
      include_granted_scopes: "true",
      state: p.state,
      code_challenge: p.codeChallenge,
      code_challenge_method: "S256",
    });
    if (p.loginHint) q.set("login_hint", p.loginHint);
    return `${cfg.endpoints.auth}?${q}`;
  }

  /** A current access token for the saved refresh token, from memory or a refresh. */
  async function accessToken(cfg: GoogleClientConfig, values: GoogleConnectionValues, fetchImpl: typeof fetch): Promise<string> {
    const key = cacheKey(values.refreshToken ?? "");
    const hit = accessCache.get(key);
    if (hit && hit.until > Date.now()) return hit.token;
    if (!values.refreshToken) throw new GoogleConnectionError(messages.notConnected);
    let res: Response;
    try {
      res = await postForm(cfg.endpoints.token, {
        grant_type: "refresh_token", refresh_token: values.refreshToken, client_id: cfg.clientId, client_secret: cfg.clientSecret,
      }, fetchImpl);
    } catch {
      throw new GoogleConnectionError("Couldn't reach Google. Try again.");
    }
    const body = (await res.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown; error?: unknown } | null;
    if (!res.ok || typeof body?.access_token !== "string") {
      accessCache.delete(key);
      throw new GoogleConnectionError(body?.error === "invalid_grant" ? messages.expired : messages.refreshFailed(res.status));
    }
    const ttl = typeof body.expires_in === "number" ? body.expires_in : 3600;
    accessCache.set(key, { token: body.access_token, until: Date.now() + Math.max(60, ttl - 120) * 1000 });
    return body.access_token;
  }

  /** The Google account a token belongs to, and whether Google verified its address. */
  async function userInfo(cfg: GoogleClientConfig, token: string, fetchImpl: typeof fetch): Promise<{ email: string; verified: boolean }> {
    const res = await fetchImpl(cfg.endpoints.userinfo, { headers: { authorization: `Bearer ${token}`, accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(15_000) });
    const me = (await res.json().catch(() => null)) as { email?: unknown; email_verified?: unknown } | null;
    if (!res.ok || typeof me?.email !== "string") throw new GoogleConnectionError(`Google answered ${res.status} when asked which account this is.`);
    return { email: me.email, verified: me.email_verified === true || me.email_verified === "true" };
  }

  /** The account's address, only when Google verified it (domain allowlists trust it). */
  async function userEmail(cfg: GoogleClientConfig, token: string, fetchImpl: typeof fetch): Promise<string> {
    const me = await userInfo(cfg, token, fetchImpl);
    if (!me.verified) throw new GoogleConnectionError("Google hasn't verified this account's email address, so it can't be connected.");
    return me.email;
  }

  /** Revoke a token's grant at Google. Needs no client id, so it works after the client is gone. */
  async function revokeToken(endpoints: GoogleOAuthEndpoints, token: string, fetchImpl: typeof fetch): Promise<void> {
    accessCache.delete(cacheKey(token));
    let res: Response;
    try {
      res = await postForm(endpoints.revoke, { token }, fetchImpl);
    } catch {
      throw new Error("Couldn't reach Google to revoke access; it was removed here. Also remove it at myaccount.google.com/permissions.");
    }
    // 400 invalid_token: already revoked or expired, which is the goal.
    if (!res.ok && res.status !== 400) throw new Error(`Google answered ${res.status} to the revoke; it was removed here. Also remove it at myaccount.google.com/permissions.`);
  }

  /** Trade the callback's code for tokens. Later checks must fail through `refuse`, so nothing is left live at Google. */
  async function redeemCode(cfg: GoogleClientConfig, p: { code: string; codeVerifier: string; redirectUri: string }, fetchImpl: typeof fetch): Promise<RedeemedGrant> {
    let res: Response;
    try {
      res = await postForm(cfg.endpoints.token, {
        grant_type: "authorization_code", code: p.code, code_verifier: p.codeVerifier, redirect_uri: p.redirectUri,
        client_id: cfg.clientId, client_secret: cfg.clientSecret,
      }, fetchImpl);
    } catch {
      throw new Error("Couldn't reach Google to finish connecting. Try again.");
    }
    const body = (await res.json().catch(() => null)) as { access_token?: unknown; refresh_token?: unknown; scope?: unknown } | null;
    if (!res.ok || typeof body?.access_token !== "string") throw new Error(`Google refused the sign-in (${res.status}). Try Connect again.`);
    const issued = body.access_token;
    const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : null;
    // Revoking the refresh token ends the whole grant; without one, the access token is all there is.
    const refuse = async (message: string): Promise<never> => {
      await revokeToken(cfg.endpoints, refreshToken ?? issued, fetchImpl).catch(() => {});
      throw new Error(message);
    };
    if (!refreshToken) return refuse("Google didn't grant offline access. Remove this app at myaccount.google.com/permissions, then connect again.");
    return { accessToken: issued, refreshToken, scopes: typeof body.scope === "string" ? body.scope : "", refuse };
  }

  /**
   * Start using a redeemed grant in place of `previous`. A new token for the same account replaces
   * the old one without revoking it (a revoke ends the whole grant, new token included).
   */
  async function adoptGrant(cfg: GoogleClientConfig, grant: RedeemedGrant, p: { previous: GoogleConnectionValues | null; differentAccount: boolean }, fetchImpl: typeof fetch): Promise<void> {
    accessCache.set(cacheKey(grant.refreshToken), { token: grant.accessToken, until: Date.now() + 30 * 60_000 });
    const old = p.previous?.refreshToken;
    if (!old || old === grant.refreshToken) return;
    accessCache.delete(cacheKey(old));
    if (p.differentAccount) await revokeToken(cfg.endpoints, old, fetchImpl).catch(() => {});
  }

  return { accessGranted, authorizeUrl, accessToken, userInfo, userEmail, revokeToken, redeemCode, adoptGrant };
}
