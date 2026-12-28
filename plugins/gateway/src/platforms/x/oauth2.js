import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const DEFAULT_OAUTH2_SCOPES = [
  "tweet.read",
  "tweet.write",
  "users.read",
  "follows.read",
  "follows.write",
  "dm.read",
  "dm.write",
  "media.write",
  "offline.access",
];

/**
 * Generate a PKCE S256 verifier + challenge pair.
 */
export function generatePkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge, method: "S256" };
}

/**
 * Build the X OAuth 2.0 Authorization Code Flow + PKCE authorize URL.
 */
export function buildAuthorizeUrl({
  clientId,
  redirectUri,
  scopes = DEFAULT_OAUTH2_SCOPES,
  state,
  codeChallenge,
  authorizeBase = "https://x.com/i/oauth2/authorize",
}) {
  const url = new URL(authorizeBase);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", String(clientId));
  url.searchParams.set("redirect_uri", String(redirectUri));
  url.searchParams.set("scope", Array.isArray(scopes) ? scopes.join(" ") : String(scopes));
  url.searchParams.set("state", String(state));
  url.searchParams.set("code_challenge", String(codeChallenge));
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

export function readTokenFile(tokenPath) {
  if (!tokenPath || !existsSync(tokenPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(tokenPath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function writeTokenFile(tokenPath, tokens) {
  if (!tokenPath) return;
  const dir = dirname(tokenPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${tokenPath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify(tokens, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmpPath, tokenPath);
  chmodSync(tokenPath, 0o600);
}

async function postTokenForm({ apiBase, clientId, clientSecret = null, params, fetchImpl = fetch, now = () => Date.now() }) {
  const url = `${String(apiBase || "https://api.x.com").replace(/\/+$/, "")}/2/oauth2/token`;
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== "") form.set(k, String(v));
  }
  const headers = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  };
  if (clientSecret) {
    headers.Authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
  } else if (clientId) {
    form.set("client_id", String(clientId));
  }

  const res = await fetchImpl(url, {
    method: "POST",
    headers,
    body: form.toString(),
    signal: AbortSignal.timeout(20_000),
  });
  const raw = await res.text();
  let parsed = null;
  if (raw) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const detail = parsed?.error_description || parsed?.detail || parsed?.error || raw.slice(0, 200) || `HTTP ${res.status}`;
    throw new Error(`X OAuth2 token request failed (${res.status}): ${detail}`);
  }
  const expiresInSec = Number(parsed?.expires_in);
  return {
    accessToken: String(parsed?.access_token || ""),
    refreshToken: parsed?.refresh_token ? String(parsed.refresh_token) : null,
    expiresAtMs: Number.isFinite(expiresInSec) && expiresInSec > 0 ? now() + expiresInSec * 1000 : null,
    scope: parsed?.scope ? String(parsed.scope) : null,
  };
}

export async function exchangeCodeForTokens({
  apiBase = "https://api.x.com",
  clientId,
  clientSecret = null,
  code,
  redirectUri,
  codeVerifier,
  fetchImpl = fetch,
  now = () => Date.now(),
}) {
  return postTokenForm({
    apiBase,
    clientId,
    clientSecret,
    fetchImpl,
    now,
    params: {
      code,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    },
  });
}

export async function refreshAccessToken({
  apiBase = "https://api.x.com",
  clientId,
  clientSecret = null,
  refreshToken,
  fetchImpl = fetch,
  now = () => Date.now(),
}) {
  const result = await postTokenForm({
    apiBase,
    clientId,
    clientSecret,
    fetchImpl,
    now,
    params: {
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    },
  });
  return {
    ...result,
    refreshToken: result.refreshToken || refreshToken,
  };
}

/**
 * Manages an X OAuth 2.0 access/refresh token pair, auto-refreshing before
 * expiry, deduplicating concurrent refreshes, and persisting rotated tokens.
 */
export class XOAuth2TokenManager {
  constructor({
    apiBase = "https://api.x.com",
    clientId,
    clientSecret = null,
    accessToken = null,
    refreshToken = null,
    expiresAtMs = null,
    tokenFile = null,
    refreshBufferMs = 5 * 60_000,
    fetchImpl = fetch,
    now = () => Date.now(),
    logger = console,
  }) {
    this.apiBase = String(apiBase || "https://api.x.com").replace(/\/+$/, "");
    this.clientId = clientId;
    this.clientSecret = clientSecret || null;
    this.tokenFile = tokenFile || null;
    this.refreshBufferMs = refreshBufferMs;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.logger = logger;
    this.refreshPromise = null;

    const saved = this.tokenFile ? readTokenFile(this.tokenFile) : null;
    this.accessToken = saved?.accessToken || accessToken || null;
    this.refreshToken = saved?.refreshToken || refreshToken || null;
    this.expiresAtMs = typeof saved?.expiresAtMs === "number" ? saved.expiresAtMs : expiresAtMs;
    this.scope = saved?.scope || null;
  }

  isFresh() {
    if (!this.accessToken) return false;
    if (!this.expiresAtMs) return true;
    return this.now() < this.expiresAtMs - this.refreshBufferMs;
  }

  async getAccessToken({ forceRefresh = false } = {}) {
    if (!forceRefresh && this.isFresh()) {
      return this.accessToken;
    }
    if (!this.refreshToken) {
      if (!forceRefresh && this.accessToken) return this.accessToken;
      throw new Error("X OAuth 2.0 refresh token missing; re-run x-oauth-login.mjs");
    }
    if (!this.refreshPromise) {
      this.refreshPromise = this.performRefresh().finally(() => {
        this.refreshPromise = null;
      });
    }
    return this.refreshPromise;
  }

  async performRefresh() {
    const next = await refreshAccessToken({
      apiBase: this.apiBase,
      clientId: this.clientId,
      clientSecret: this.clientSecret,
      refreshToken: this.refreshToken,
      fetchImpl: this.fetchImpl,
      now: this.now,
    });
    if (!next.accessToken) {
      throw new Error("X OAuth 2.0 refresh returned no access_token");
    }
    this.accessToken = next.accessToken;
    this.refreshToken = next.refreshToken || this.refreshToken;
    this.expiresAtMs = next.expiresAtMs;
    this.scope = next.scope || this.scope;

    if (this.tokenFile) {
      writeTokenFile(this.tokenFile, {
        accessToken: this.accessToken,
        refreshToken: this.refreshToken,
        expiresAtMs: this.expiresAtMs,
        scope: this.scope,
        updatedAt: new Date(this.now()).toISOString(),
      });
    }
    return this.accessToken;
  }
}
