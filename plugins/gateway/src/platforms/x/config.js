const DEFAULT_API_BASE = "https://api.x.com";

function positive(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function nonNegative(value, fallback) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function resolveEnvValue(directValue, envKey, defaultEnvKey, env) {
  const direct = String(directValue || "").trim();
  if (direct) return direct;
  const key = String(envKey || defaultEnvKey || "").trim();
  return key ? String(env[key] || "").trim() : "";
}

function parseIdList(arr, envVal) {
  const out = new Set();
  if (Array.isArray(arr)) {
    for (const item of arr) {
      const s = String(item ?? "").trim();
      if (s) out.add(s);
    }
  }
  if (envVal) {
    for (const part of String(envVal).split(",")) {
      const s = part.trim();
      if (s) out.add(s);
    }
  }
  return out;
}

export function normalizeApiBase(value) {
  let parsed;
  try {
    parsed = new URL(String(value || DEFAULT_API_BASE).trim());
  } catch {
    return null;
  }
  const loopback =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    return null;
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
}

/**
 * Normalize `platforms.x` config into runnable settings.
 * Returns null when disabled, missing valid credentials, or given a non-HTTPS api_base.
 */
export function normalizeXConfig(xConfig, { logger = console, env = process.env } = {}) {
  if (!xConfig || xConfig.enabled !== true) return null;

  const apiBase = normalizeApiBase(xConfig.api_base || DEFAULT_API_BASE);
  if (!apiBase) {
    logger.warn?.("[agents-gateway][x] platform enabled but `api_base` is not an https URL — skipping");
    return null;
  }

  const clientId = resolveEnvValue(xConfig.client_id, xConfig.client_id_env, "X_CLIENT_ID", env);
  const clientSecret = resolveEnvValue(xConfig.client_secret, xConfig.client_secret_env, "X_CLIENT_SECRET", env);
  const refreshToken = resolveEnvValue(xConfig.refresh_token, xConfig.refresh_token_env, "X_REFRESH_TOKEN", env);
  const oauth2AccessToken = resolveEnvValue(
    xConfig.oauth2_access_token,
    xConfig.oauth2_access_token_env,
    "X_OAUTH2_ACCESS_TOKEN",
    env,
  );
  const tokenFile = resolveEnvValue(xConfig.token_file, xConfig.token_file_env, "X_TOKEN_FILE", env);

  const apiKey = resolveEnvValue(xConfig.api_key, xConfig.api_key_env, "X_API_KEY", env);
  const apiSecret = resolveEnvValue(xConfig.api_secret, xConfig.api_secret_env, "X_API_SECRET", env);
  const accessToken = resolveEnvValue(xConfig.access_token, xConfig.access_token_env, "X_ACCESS_TOKEN", env);
  const accessTokenSecret = resolveEnvValue(
    xConfig.access_token_secret,
    xConfig.access_token_secret_env,
    "X_ACCESS_TOKEN_SECRET",
    env,
  );
  const bearerToken = resolveEnvValue(xConfig.bearer_token, xConfig.bearer_token_env, "X_BEARER_TOKEN", env);

  let auth = null;
  if (clientId && (tokenFile || refreshToken)) {
    auth = {
      mode: "oauth2_pkce",
      clientId,
      clientSecret: clientSecret || null,
      refreshToken: refreshToken || null,
      accessToken: oauth2AccessToken || null,
      tokenFile: tokenFile || null,
    };
  } else if (apiKey && apiSecret && accessToken && accessTokenSecret) {
    auth = { mode: "oauth1", apiKey, apiSecret, accessToken, accessTokenSecret };
  } else if (bearerToken) {
    auth = { mode: "oauth2", bearerToken };
  } else {
    logger.warn?.("[agents-gateway][x] platform enabled but credentials are missing (set OAuth 2.0 client_id + token_file/refresh_token, OAuth 1.0a keys, or bearer_token) — skipping");
    return null;
  }

  const allowedIdsEnv = resolveEnvValue(null, xConfig.allowed_user_ids_env, "X_ALLOWED_USER_IDS", env);
  const allowedUserIds = parseIdList(xConfig.allowed_user_ids, allowedIdsEnv);
  const blockedUserIds = parseIdList(xConfig.blocked_user_ids, null);
  const accessMode = ["allowlist", "following", "public"].includes(xConfig.access_mode)
    ? xConfig.access_mode
    : "allowlist";
  const dmsRaw = xConfig.dms && typeof xConfig.dms === "object" ? xConfig.dms : {};
  const rawUnfollowedCap = xConfig.max_replies_per_unfollowed_user_per_hour;
  const maxRepliesPerUnfollowedUserPerHour =
    rawUnfollowedCap === undefined || rawUnfollowedCap === null || rawUnfollowedCap === ""
      ? null
      : Math.max(0, Math.round(nonNegative(rawUnfollowedCap, 0)));

  return {
    apiBase,
    auth,
    workspace: String(xConfig.workspace || "x").trim() || "x",
    workspaceLabel: String(xConfig.workspace_label || "X").trim() || "X",
    userId: String(xConfig.user_id || "").trim() || null,
    username: String(xConfig.username || "").trim().replace(/^@/, "") || null,
    accessMode,
    allowedUserIds,
    blockedUserIds,
    followingRefreshMs: Math.max(30, positive(xConfig.following_refresh_seconds, 300)) * 1000,
    followingMaxPages: clampInt(xConfig.following_max_pages, 5, 1, 20),
    pollIntervalMs: Math.max(10, positive(xConfig.poll_interval_seconds, 60)) * 1000,
    maxResultsPerPoll: clampInt(xConfig.max_results_per_poll, 20, 5, 100),
    seedCursorOnFirstRun: xConfig.seed_cursor_on_first_run !== false,
    ignoreRetweets: xConfig.ignore_retweets !== false,
    allowUrlsInReplies: xConfig.allow_urls_in_replies === true,
    responseGate: xConfig.response_gate !== false,
    threadWatchClassifierModel: String(xConfig.thread_watch?.classifier_model || "").trim() || null,
    maxPostChars: Math.min(25000, Math.max(100, Math.round(positive(xConfig.max_post_chars, 280)))),
    maxThreadPosts: clampInt(xConfig.max_thread_posts, 3, 1, 10),
    maxThreadDepth: Math.max(1, Math.round(positive(xConfig.max_thread_depth, 6))),
    maxRepliesPerUserPerHour: Math.max(0, Math.round(nonNegative(xConfig.max_replies_per_user_per_hour, 5))),
    maxRepliesPerUnfollowedUserPerHour,
    maxRepliesPerHour: Math.max(0, Math.round(nonNegative(xConfig.max_replies_per_hour, 30))),
    exemptAdminsFromRateLimit: xConfig.exempt_admins_from_rate_limit !== false,
    parentContextLimit: clampInt(xConfig.parent_context_limit, 3, 0, 10),
    historyLimit: Math.max(1, Math.round(positive(xConfig.history_limit, 20))),
    turnTimeoutMs: positive(xConfig.turn_timeout_ms, 120_000),
    maxQueuePerConversation: Math.max(1, Math.round(positive(xConfig.max_queue_per_conversation, 5))),
    dedupeTtlMs: positive(xConfig.dedupe_ttl_ms, 60 * 60_000),
    relay: xConfig.relay && typeof xConfig.relay === "object" ? xConfig.relay : null,
    dms: {
      enabled: dmsRaw.enabled === true,
      accessMode: ["allowlist", "following", "public"].includes(dmsRaw.access_mode) ? dmsRaw.access_mode : "following",
      pollIntervalMs: Math.max(15, positive(dmsRaw.poll_interval_seconds, 60)) * 1000,
      maxResultsPerPoll: clampInt(dmsRaw.max_results_per_poll, 20, 1, 100),
      maxMessageChars: Math.max(200, Math.round(positive(dmsRaw.max_message_chars, 4000))),
      maxMessagesPerReply: clampInt(dmsRaw.max_messages_per_reply, 3, 1, 10),
      allowUrlsInReplies: dmsRaw.allow_urls_in_replies !== false,
      relayAdminDms: dmsRaw.relay_admin_dms === true,
    },
  };
}
