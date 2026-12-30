import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import { buildAuthHeader } from "./oauth.js";
import { XOAuth2TokenManager } from "./oauth2.js";

const TWEET_FIELDS = "id,text,author_id,conversation_id,created_at,in_reply_to_user_id,referenced_tweets,entities,note_tweet";
const EXPANSIONS = "author_id,referenced_tweets.id,referenced_tweets.id.author_id";
const USER_FIELDS = "id,name,username";
const DEFAULT_MEDIA_CHUNK_BYTES = 4 * 1024 * 1024;

// X API v2 media_category values: tweet_video is the standard category for
// tweet/reply video attachments (up to 512 MB); dm_video is used for DMs.
// (amplify_video is reserved for Amplify / publisher monetization videos.)
export const X_IMAGE_MIME_BY_EXT = {
  ".png": { mediaType: "image/png", mediaCategory: "tweet_image", dmCategory: "dm_image", maxBytes: 5 * 1024 * 1024, kind: "image" },
  ".jpg": { mediaType: "image/jpeg", mediaCategory: "tweet_image", dmCategory: "dm_image", maxBytes: 5 * 1024 * 1024, kind: "image" },
  ".jpeg": { mediaType: "image/jpeg", mediaCategory: "tweet_image", dmCategory: "dm_image", maxBytes: 5 * 1024 * 1024, kind: "image" },
  ".webp": { mediaType: "image/webp", mediaCategory: "tweet_image", dmCategory: "dm_image", maxBytes: 5 * 1024 * 1024, kind: "image" },
  ".gif": { mediaType: "image/gif", mediaCategory: "tweet_gif", dmCategory: "dm_gif", maxBytes: 15 * 1024 * 1024, kind: "gif" },
};

export const X_MEDIA_MIME_BY_EXT = {
  ...X_IMAGE_MIME_BY_EXT,
  ".mp4": { mediaType: "video/mp4", mediaCategory: "tweet_video", dmCategory: "dm_video", maxBytes: 512 * 1024 * 1024, kind: "video" },
  ".mov": { mediaType: "video/quicktime", mediaCategory: "tweet_video", dmCategory: "dm_video", maxBytes: 512 * 1024 * 1024, kind: "video" },
};

export function resolveXMediaInfo(filePath, { dm = false } = {}) {
  const ext = extname(String(filePath || "")).toLowerCase();
  const entry = X_MEDIA_MIME_BY_EXT[ext];
  if (!entry) return null;
  return {
    mediaType: entry.mediaType,
    mediaCategory: dm ? entry.dmCategory : entry.mediaCategory,
    maxBytes: entry.maxBytes,
    kind: entry.kind,
  };
}

export class XApiError extends Error {
  constructor(message, { status = 0, code = null, detail = null, retryAfterMs = null } = {}) {
    super(message);
    this.name = "XApiError";
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.retryAfterMs = retryAfterMs;
  }
}

export function extractTweetText(tweet) {
  if (!tweet || typeof tweet !== "object") return "";
  return String(tweet.note_tweet?.text ?? tweet.text ?? "").trim();
}

function parseRetryAfterMs(headers, nowMs = Date.now()) {
  const retryAfter = headers?.get?.("retry-after");
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs >= 0) return Math.max(5_000, secs * 1000);
    const at = Date.parse(retryAfter);
    if (Number.isFinite(at)) return Math.max(5_000, at - nowMs);
  }
  const reset = headers?.get?.("x-rate-limit-reset");
  if (reset) {
    const epochSec = Number(reset);
    if (Number.isFinite(epochSec) && epochSec > 0) {
      return Math.max(5_000, epochSec * 1000 - nowMs);
    }
  }
  return 60_000;
}

function indexIncludes(includes) {
  const usersById = new Map();
  const tweetsById = new Map();
  for (const user of includes?.users || []) {
    if (user?.id) usersById.set(String(user.id), user);
  }
  for (const tweet of includes?.tweets || []) {
    if (tweet?.id) tweetsById.set(String(tweet.id), tweet);
  }
  return { usersById, tweetsById };
}

export class XApiClient {
  constructor({ apiBase, auth, tokenManager = null, fetchImpl = fetch, timeoutMs = 20_000 }) {
    this.apiBase = String(apiBase || "https://api.x.com").replace(/\/+$/, "");
    this.auth = auth;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.tokenManager = tokenManager || (
      auth?.mode === "oauth2_pkce"
        ? new XOAuth2TokenManager({
            apiBase: this.apiBase,
            clientId: auth.clientId,
            clientSecret: auth.clientSecret,
            accessToken: auth.accessToken,
            refreshToken: auth.refreshToken,
            tokenFile: auth.tokenFile,
            fetchImpl: this.fetchImpl,
          })
        : null
    );
  }

  async request(method, path, { query = null, body = null, timeoutMs = this.timeoutMs, _retried401 = false } = {}) {
    const urlObj = new URL(`${this.apiBase}${path}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== "") {
          urlObj.searchParams.set(k, String(v));
        }
      }
    }
    const url = urlObj.toString();
    const authHeader = this.tokenManager
      ? `Bearer ${await this.tokenManager.getAccessToken()}`
      : buildAuthHeader(this.auth, { method, url });
    const headers = {
      Authorization: authHeader,
      Accept: "application/json",
    };
    const init = {
      method,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (body instanceof FormData) {
      init.body = body;
    } else if (body !== null && body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    const res = await this.fetchImpl(url, init);
    if (res.status === 401 && this.tokenManager && !_retried401) {
      await this.tokenManager.getAccessToken({ forceRefresh: true });
      return this.request(method, path, { query, body, timeoutMs, _retried401: true });
    }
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
      const firstErr = Array.isArray(parsed?.errors) ? parsed.errors[0] : null;
      const detail = parsed?.detail || firstErr?.message || parsed?.title || raw.slice(0, 200) || `HTTP ${res.status}`;
      const code = parsed?.title || firstErr?.type || null;
      const retryAfterMs = res.status === 429 ? parseRetryAfterMs(res.headers) : null;
      throw new XApiError(`X API ${method} ${path} failed (${res.status}): ${detail}`, {
        status: res.status,
        code,
        detail,
        retryAfterMs,
      });
    }

    return parsed || {};
  }

  async getMe() {
    const res = await this.request("GET", "/2/users/me", {
      query: { "user.fields": USER_FIELDS },
    });
    const user = res?.data;
    if (!user?.id) throw new XApiError("X API /2/users/me returned no user id");
    return {
      id: String(user.id),
      name: String(user.name || user.username || user.id),
      username: String(user.username || ""),
    };
  }

  async getMentions({ userId, sinceId = null, maxResults = 20 }) {
    const clampedMax = Math.max(5, Math.min(100, Number(maxResults) || 20));
    const res = await this.request("GET", `/2/users/${encodeURIComponent(userId)}/mentions`, {
      query: {
        max_results: clampedMax,
        ...(sinceId ? { since_id: String(sinceId) } : {}),
        "tweet.fields": TWEET_FIELDS,
        expansions: EXPANSIONS,
        "user.fields": USER_FIELDS,
      },
    });
    const { usersById, tweetsById } = indexIncludes(res?.includes);
    return {
      tweets: Array.isArray(res?.data) ? res.data : [],
      usersById,
      tweetsById,
      newestId: res?.meta?.newest_id ? String(res.meta.newest_id) : null,
    };
  }

  async getTweet(tweetId) {
    const res = await this.request("GET", `/2/tweets/${encodeURIComponent(tweetId)}`, {
      query: {
        "tweet.fields": TWEET_FIELDS,
        expansions: EXPANSIONS,
        "user.fields": USER_FIELDS,
      },
    });
    const { usersById, tweetsById } = indexIncludes(res?.includes);
    return {
      tweet: res?.data || null,
      usersById,
      tweetsById,
    };
  }

  async uploadMedia({
    filePath,
    data = null,
    mediaType = null,
    mediaCategory = null,
    dm = false,
    chunkSize = DEFAULT_MEDIA_CHUNK_BYTES,
    maxStatusPolls = null,
    sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }) {
    const info = resolveXMediaInfo(filePath, { dm });
    if (!info && !mediaType) {
      throw new XApiError(`Unsupported X media file type: ${basename(String(filePath || ""))}`);
    }
    const resolvedType = mediaType || info.mediaType;
    const resolvedCategory = mediaCategory || info?.mediaCategory || (dm ? "dm_image" : "tweet_image");
    const isVideo = info?.kind === "video" || /(^|_)video$/i.test(resolvedCategory);
    const maxBytes = info?.maxBytes || (isVideo ? 512 * 1024 * 1024 : 5 * 1024 * 1024);
    const pollLimit = maxStatusPolls ?? (isVideo ? 60 : 5);
    const uploadTimeoutMs = Math.max(this.timeoutMs, 60_000);

    // `data`: bytes the caller already read from a verified fd (see openVerifiedUpload).
    let size = data?.length;
    if (data === null) {
      const stat = statSync(filePath);
      if (!stat.isFile()) {
        throw new XApiError(`X media path is not a regular file: ${filePath}`);
      }
      size = stat.size;
    }
    if (size <= 0) {
      throw new XApiError(`X media file is empty: ${basename(filePath)}`);
    }
    if (size > maxBytes) {
      throw new XApiError(`X media file exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit: ${basename(filePath)}`);
    }

    const bytes = data ?? readFileSync(filePath);
    const initRes = await this.request("POST", "/2/media/upload/initialize", {
      body: {
        media_type: resolvedType,
        total_bytes: bytes.length,
        media_category: resolvedCategory,
      },
    });
    const mediaId = String(initRes?.data?.id || "");
    if (!mediaId) {
      throw new XApiError("X API /2/media/upload/initialize returned no media id");
    }

    const step = Math.max(1, Number(chunkSize) || DEFAULT_MEDIA_CHUNK_BYTES);
    let segmentIndex = 0;
    for (let offset = 0; offset < bytes.length; offset += step) {
      const form = new FormData();
      form.append("segment_index", String(segmentIndex));
      form.append(
        "media",
        new Blob([bytes.subarray(offset, Math.min(offset + step, bytes.length))], { type: resolvedType }),
        basename(filePath),
      );
      await this.request("POST", `/2/media/upload/${encodeURIComponent(mediaId)}/append`, {
        body: form,
        timeoutMs: uploadTimeoutMs,
      });
      segmentIndex += 1;
    }

    const finalRes = await this.request("POST", `/2/media/upload/${encodeURIComponent(mediaId)}/finalize`, {
      timeoutMs: uploadTimeoutMs,
    });
    let processing = finalRes?.data?.processing_info || null;
    for (let poll = 0; poll < pollLimit && processing && (processing.state === "pending" || processing.state === "in_progress"); poll += 1) {
      const waitSecs = Math.min(15, Math.max(1, Number(processing.check_after_secs) || (isVideo ? 5 : 1)));
      await sleepImpl(waitSecs * 1000);
      const statusRes = await this.request("GET", "/2/media/upload", {
        query: { command: "STATUS", media_id: mediaId },
      });
      processing = statusRes?.data?.processing_info || null;
    }
    if (processing?.state === "failed") {
      const detail = processing?.error?.message || processing?.error?.name || "media processing failed";
      throw new XApiError(`X media processing failed (${mediaId}): ${detail}`);
    }
    if (processing && (processing.state === "pending" || processing.state === "in_progress")) {
      throw new XApiError(`X media processing timed out (${mediaId}) after ${pollLimit} poll(s) (state: ${processing.state})`);
    }
    if (processing?.state && processing.state !== "succeeded") {
      throw new XApiError(`X media processing ended in unexpected state (${mediaId}): ${processing.state}`);
    }

    return {
      id: mediaId,
      mediaType: resolvedType,
      mediaCategory: resolvedCategory,
    };
  }

  async createPost({ text = "", replyToTweetId = null, mediaIds = null }) {
    const ids = Array.isArray(mediaIds) ? mediaIds.map((id) => String(id || "").trim()).filter(Boolean) : [];
    const payload = {};
    const bodyText = String(text ?? "");
    if (bodyText.length > 0 || ids.length === 0) {
      payload.text = bodyText;
    }
    if (replyToTweetId) {
      payload.reply = { in_reply_to_tweet_id: String(replyToTweetId) };
    }
    if (ids.length > 0) {
      payload.media = { media_ids: ids };
    }
    const res = await this.request("POST", "/2/tweets", { body: payload });
    const data = res?.data || {};
    return {
      id: data.id ? String(data.id) : null,
      text: String(data.text ?? bodyText),
    };
  }

  async getUserByUsername(username) {
    const handle = String(username || "").trim().replace(/^@/, "");
    if (!handle) return null;
    const res = await this.request("GET", `/2/users/by/username/${encodeURIComponent(handle)}`, {
      query: { "user.fields": USER_FIELDS },
    });
    const user = res?.data;
    if (!user?.id) return null;
    return {
      id: String(user.id),
      name: String(user.name || user.username || user.id),
      username: String(user.username || handle),
    };
  }

  async getFollowing({ userId, maxResults = 1000, paginationToken = null }) {
    const clampedMax = Math.max(1, Math.min(1000, Number(maxResults) || 1000));
    const res = await this.request("GET", `/2/users/${encodeURIComponent(userId)}/following`, {
      query: {
        max_results: clampedMax,
        ...(paginationToken ? { pagination_token: String(paginationToken) } : {}),
        "user.fields": USER_FIELDS,
      },
    });
    return {
      users: Array.isArray(res?.data) ? res.data : [],
      nextToken: res?.meta?.next_token ? String(res.meta.next_token) : null,
    };
  }

  async followUser({ sourceUserId, targetUserId }) {
    const res = await this.request("POST", `/2/users/${encodeURIComponent(sourceUserId)}/following`, {
      body: { target_user_id: String(targetUserId) },
    });
    return {
      following: Boolean(res?.data?.following),
      pendingFollow: Boolean(res?.data?.pending_follow),
    };
  }

  async unfollowUser({ sourceUserId, targetUserId }) {
    const res = await this.request(
      "DELETE",
      `/2/users/${encodeURIComponent(sourceUserId)}/following/${encodeURIComponent(targetUserId)}`,
    );
    return {
      following: Boolean(res?.data?.following),
    };
  }

  async getDmEvents({ maxResults = 20, paginationToken = null } = {}) {
    const clampedMax = Math.max(1, Math.min(100, Number(maxResults) || 20));
    const res = await this.request("GET", "/2/dm_events", {
      query: {
        event_types: "MessageCreate",
        max_results: clampedMax,
        ...(paginationToken ? { pagination_token: String(paginationToken) } : {}),
        "dm_event.fields": "id,text,sender_id,dm_conversation_id,created_at,referenced_tweets",
        expansions: "sender_id",
        "user.fields": USER_FIELDS,
      },
    });
    const { usersById } = indexIncludes(res?.includes);
    return {
      events: Array.isArray(res?.data) ? res.data : [],
      usersById,
      nextToken: res?.meta?.next_token ? String(res.meta.next_token) : null,
    };
  }

  async sendDm({ conversationId, text = "", mediaId = null }) {
    const body = {};
    const bodyText = String(text ?? "");
    if (bodyText.length > 0 || !mediaId) {
      body.text = bodyText;
    }
    if (mediaId) {
      body.attachments = [{ media_id: String(mediaId) }];
    }
    const res = await this.request(
      "POST",
      `/2/dm_conversations/${encodeURIComponent(conversationId)}/messages`,
      { body },
    );
    const data = res?.data || {};
    return {
      id: data.dm_event_id ? String(data.dm_event_id) : null,
      conversationId: data.dm_conversation_id ? String(data.dm_conversation_id) : String(conversationId),
    };
  }
}
