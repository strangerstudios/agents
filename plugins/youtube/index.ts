import { isOutsideAllowedDomains, parseAllowedDomains } from "@/lib/access-policy";
import { isFeatureEnabled } from "@/lib/features";
import {
  GOOGLE_OAUTH_ENDPOINTS, GoogleConnectionError, createGoogleConnection, fakeOAuthEndpoints, loopbackFakeBase, parseAccessGroups,
  type GoogleOAuthEndpoints,
} from "@/lib/google-connection";
import { addFilter } from "@/lib/plugins/hooks";
import type {
  PluginSharedSecretForm,
  PluginWorkspaceProxy,
  StrangerAgentsPlugin,
  WorkspaceProxyRequest,
} from "@/lib/plugins/types";

// Shared admin-managed YouTube channel connection ("Connect YouTube") paired with a
// workspace-scoped session proxy (`sessions:proxies`, id "youtube", env AGENTS_YOUTUBE_API).
//
// Ownership model:
// - An admin connects the company/channel YouTube account once under Settings > General >
//   Shared connections (stored encrypted in shared_plugin_secrets, not per user).
// - Selected workspaces opt in via `sessions.proxies: ["youtube"]` (Workspaces > Settings).
// - Sessions never see OAuth tokens; all writes go through the proxy with explicit visibility
//   ceilings (default "private") and audit logging identifying the Stranger Agents user.
//
// Config (admin, env):
//   YOUTUBE_CONNECTION_CLIENT_ID / YOUTUBE_CONNECTION_CLIENT_SECRET (Web application OAuth client)
//   Redirect URI: <app>/api/manage/shared-secrets/youtube/callback
//   YOUTUBE_CONNECTION_ACCESS=youtube,youtube-analytics (default)
//   YOUTUBE_CONNECTION_CHANNELS=UC... (optional comma-separated allowed channel IDs)
//   YOUTUBE_CONNECTION_MAX_VISIBILITY=private|unlisted|public (default private)
//   YOUTUBE_CONNECTION_ALLOWED_DOMAINS=... (optional email domain restriction when no channel list)

type Values = Record<string, string>;

export type YouTubeVisibility = "private" | "unlisted" | "public";

const VISIBILITY_RANK: Record<YouTubeVisibility, number> = {
  private: 0,
  unlisted: 1,
  public: 2,
};

export type YouTubeEndpoints = GoogleOAuthEndpoints & {
  data: string;
  upload: string;
  analytics: string;
};

const YOUTUBE: YouTubeEndpoints = {
  ...GOOGLE_OAUTH_ENDPOINTS,
  data: "https://www.googleapis.com/youtube/v3",
  upload: "https://www.googleapis.com/upload/youtube/v3",
  analytics: "https://youtubeanalytics.googleapis.com/v2",
};

/** A stand-in YouTube/Google for local testing: loopback only, never routes real tokens elsewhere. */
export function endpointsFor(fakeBase: string | undefined): YouTubeEndpoints {
  const b = loopbackFakeBase(fakeBase, "youtube", "YOUTUBE_CONNECTION_FAKE_BASE");
  if (!b) return YOUTUBE;
  return {
    ...fakeOAuthEndpoints(b),
    data: `${b}/youtube/v3`,
    upload: `${b}/upload/youtube/v3`,
    analytics: `${b}/youtubeAnalytics/v2`,
  };
}

export const ACCESS: Record<string, { label: string; scopes: string[] }> = {
  youtube: { label: "YouTube", scopes: ["https://www.googleapis.com/auth/youtube.force-ssl"] },
  "youtube-analytics": { label: "YouTube Analytics", scopes: ["https://www.googleapis.com/auth/yt-analytics.readonly"] },
};

const CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/;

/** Parse YOUTUBE_CONNECTION_CHANNELS (comma/whitespace-separated `UC…` IDs). Empty = any channel. */
export function parseYouTubeChannels(raw: string | undefined): string[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [];
  const ids: string[] = [];
  for (const part of trimmed.split(/[,\s]+/)) {
    const id = part.trim();
    if (!id) continue;
    if (CHANNEL_ID_RE.test(id) && !ids.includes(id)) ids.push(id);
    else if (!CHANNEL_ID_RE.test(id)) console.warn(`[youtube] Ignoring invalid channel id "${id}" in YOUTUBE_CONNECTION_CHANNELS`);
  }
  return ids;
}

/** Parse YOUTUBE_CONNECTION_ACCESS (defaults to `["youtube", "youtube-analytics"]`). */
export function parseYouTubeAccess(raw: string | undefined): string[] {
  return parseAccessGroups(raw, { groups: ACCESS, defaults: ["youtube", "youtube-analytics"], plugin: "youtube", envName: "YOUTUBE_CONNECTION_ACCESS" });
}

/** Parse YOUTUBE_CONNECTION_MAX_VISIBILITY (defaults to `"private"`). */
export function parseYouTubeMaxVisibility(raw: string | undefined): YouTubeVisibility {
  const v = raw?.trim().toLowerCase();
  if (!v) return "private";
  if (v === "private" || v === "unlisted" || v === "public") return v;
  console.warn(`[youtube] YOUTUBE_CONNECTION_MAX_VISIBILITY="${raw}" is invalid; defaulting to private`);
  return "private";
}

export type YouTubeConfig = {
  clientId: string;
  clientSecret: string;
  endpoints: YouTubeEndpoints;
  access: string[];
  allowedDomains: string[];
  channels: string[];
  maxVisibility: YouTubeVisibility;
};

export function youtubeConfig(env: NodeJS.ProcessEnv = process.env): YouTubeConfig | null {
  const clientId = (env.YOUTUBE_CONNECTION_CLIENT_ID || "").trim();
  const clientSecret = (env.YOUTUBE_CONNECTION_CLIENT_SECRET || "").trim();
  if (!clientId || !clientSecret) return null;
  // Shared YouTube is admin-connected and often uses Brand Accounts or personal channel emails.
  const allowedDomains = parseAllowedDomains(env.YOUTUBE_CONNECTION_ALLOWED_DOMAINS ?? "");
  return {
    clientId,
    clientSecret,
    endpoints: endpointsFor(env.YOUTUBE_CONNECTION_FAKE_BASE?.trim()),
    access: parseYouTubeAccess(env.YOUTUBE_CONNECTION_ACCESS),
    allowedDomains,
    channels: parseYouTubeChannels(env.YOUTUBE_CONNECTION_CHANNELS),
    maxVisibility: parseYouTubeMaxVisibility(env.YOUTUBE_CONNECTION_MAX_VISIBILITY),
  };
}

const connection = createGoogleConnection({
  groups: ACCESS,
  messages: {
    notConnected: "Nothing saved for YouTube; an admin can connect it in Settings.",
    expired: "YouTube access was revoked or has expired. If this happened ~7 days after connecting, your Google Cloud OAuth app is likely still in Testing mode — switch it to Production and have an admin reconnect YouTube in Settings.",
    refreshFailed: (status) => `Google answered ${status} when refreshing YouTube access.`,
  },
});
const { accessGranted, accessToken, userInfo, userEmail, revokeToken } = connection;

/** The YouTube channel a token acts as (e.g. a Brand Account picked at Google's chooser), or null. */
async function youtubeChannel(cfg: YouTubeConfig, token: string, fetchImpl: typeof fetch): Promise<{ id: string; title: string } | null> {
  const res = await fetchImpl(`${cfg.endpoints.data}/channels?part=snippet&mine=true`, { headers: { authorization: `Bearer ${token}`, accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(15_000) });
  const body = (await res.json().catch(() => null)) as { items?: Array<{ id?: unknown; snippet?: { title?: unknown } }> } | null;
  if (!res.ok) throw new GoogleConnectionError(`YouTube answered ${res.status} when asked which channel this is.`);
  const ch = body?.items?.[0];
  return ch && typeof ch.id === "string" ? { id: ch.id, title: typeof ch.snippet?.title === "string" ? ch.snippet.title : ch.id } : null;
}

const youtubeAllowed = (cfg: YouTubeConfig, channelId: string | undefined) =>
  !cfg.channels.length || (!!channelId && cfg.channels.includes(channelId));

export function authorizeUrl(cfg: YouTubeConfig, p: { state: string; codeChallenge: string; redirectUri: string; values: Values | null }): string {
  return connection.authorizeUrl(cfg, { ...p, loginHint: p.values?.youtubeChannelId ? undefined : p.values?.email });
}

/** The callback's code to { refreshToken, scopes, email, connectedAt[, youtubeChannelId, youtubeChannel] }. */
export async function exchangeCode(cfg: YouTubeConfig, p: { code: string; codeVerifier: string; redirectUri: string; values: Values | null }, fetchImpl: typeof fetch = fetch): Promise<Values> {
  const grant = await connection.redeemCode(cfg, p, fetchImpl);
  const { refuse } = grant;
  const values: Values = {
    refreshToken: grant.refreshToken,
    scopes: grant.scopes,
    email: "",
    connectedAt: new Date().toISOString(),
  };
  const granted = accessGranted(values).filter((id) => cfg.access.includes(id));
  if (!granted.length) {
    const wanted = cfg.access.map((id) => ACCESS[id]?.label ?? id).join(" or ");
    return refuse(`${wanted} access wasn't granted. Connect again and allow the requested YouTube permissions.`);
  }
  if (cfg.channels.length > 0 && !granted.includes("youtube")) {
    return refuse("YouTube channel access is required to verify the allowed channel. Connect again and allow YouTube.");
  }
  // Brand Account channels have no verified domain email; an allowlisted channel id proves identity.
  const channelListed = cfg.channels.length > 0;
  if (granted.includes("youtube")) {
    let ch: { id: string; title: string } | null;
    try {
      ch = await youtubeChannel(cfg, grant.accessToken, fetchImpl);
    } catch (err) {
      return refuse(err instanceof Error ? err.message : "Couldn't tell which YouTube channel this is. Try Connect again.");
    }
    if (ch) {
      values.youtubeChannelId = ch.id;
      values.youtubeChannel = ch.title;
    }
    if (!youtubeAllowed(cfg, ch?.id)) {
      return refuse(ch
        ? `You connected the YouTube channel "${ch.title}" (${ch.id}), which doesn't match YOUTUBE_CONNECTION_CHANNELS. Connect again and pick the right channel at "Choose an account".`
        : `This Google account has no YouTube channel. Connect again and pick the channel at "Choose an account".`);
    }
  }
  try {
    const me = await userInfo(cfg, grant.accessToken, fetchImpl);
    if (!channelListed && !me.verified) return refuse("Google hasn't verified this account's email address, so it can't be connected.");
    values.email = me.email;
  } catch (err) {
    if (!channelListed) return refuse(err instanceof Error ? err.message : "Couldn't tell which Google account this is. Try Connect again.");
  }
  if (!channelListed && isOutsideAllowedDomains(values.email, cfg.allowedDomains)) {
    return refuse(`Connect a Google account from ${cfg.allowedDomains.join(" or ")}.`);
  }
  const previousAccount = p.values ? accountKey(p.values) : "";
  const differentAccount = !!previousAccount && previousAccount !== accountKey(values);
  await connection.adoptGrant(cfg, grant, { previous: p.values, differentAccount }, fetchImpl);
  return values;
}

const accountKey = (v: Values) => (v.youtubeChannelId ? `yt:${v.youtubeChannelId}` : v.email || "");

export async function testYouTube(cfg: YouTubeConfig, values: Values, fetchImpl: typeof fetch = fetch): Promise<{ account: string }> {
  const token = await accessToken(cfg, values, fetchImpl);
  const granted = accessGranted(values);
  let channel: { id: string; title: string } | null = null;
  if (granted.includes("youtube")) channel = await youtubeChannel(cfg, token, fetchImpl);
  let email: string;
  if (channel && cfg.channels.length) {
    email = await userInfo(cfg, token, fetchImpl).then((me) => me.email, () => channel!.title);
  } else {
    email = await userEmail(cfg, token, fetchImpl);
  }
  const access = granted.map((id) => {
    if (id !== "youtube") return ACCESS[id].label;
    if (!channel) return "YouTube (no channel)";
    return youtubeAllowed(cfg, channel.id) ? `YouTube (${channel.title})` : `YouTube (${channel.title}, not an allowed channel)`;
  });
  return { account: `${email}${access.length ? ` · ${access.join(", ")}` : ""}` };
}

export function youtubeConnectionSummary(values: Values, maxVisibility: YouTubeVisibility): string | null {
  const ch = values.youtubeChannel
    ? (values.youtubeChannelId ? `${values.youtubeChannel} (${values.youtubeChannelId})` : values.youtubeChannel)
    : values.email || null;
  if (!ch) return `Max upload/edit visibility: ${maxVisibility}`;
  return `Channel: ${ch} · Max visibility: ${maxVisibility}`;
}

const YT_VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const YT_RESOURCE = /^[A-Za-z]{2,40}$/;
const YT_ITEM_ID = /^[A-Za-z0-9_.-]{1,128}$/;
const YT_WRITE_QUERY = new Set(["part", "fields", "prettyPrint"]);
const YT_VIDEO_INSERT_QUERY = new Set(["part", "uploadType", "notifySubscribers", "autoLevels", "stabilize", "fields", "prettyPrint"]);
const YT_VIDEO_PUT_QUERY = new Set(["uploadType", "upload_id", "fields", "prettyPrint"]);
const YT_THUMBNAIL_QUERY = new Set(["videoId", "uploadType", "fields", "prettyPrint"]);
const YT_CAPTION_QUERY = new Set(["part", "uploadType", "fields", "prettyPrint"]);
const YTA_REPORT_QUERY = new Set([
  "ids", "startDate", "endDate", "metrics", "dimensions", "filters", "sort",
  "maxResults", "startIndex", "currency", "includeHistoricalChannelData", "fields", "prettyPrint",
]);
const YTA_GROUP_QUERY = new Set(["id", "mine", "groupId", "pageToken", "fields", "prettyPrint"]);
const YT_STUDIO = "Channel settings and deletes stay in YouTube Studio.";

/** Refusal for a YouTube grant that is missing, or that belongs to a channel the deployment doesn't allow. */
function youtubeGrantRefusal(
  req: Pick<WorkspaceProxyRequest, "search" | "values">,
  access: string,
  enabledAccess: string[],
  channels: string[],
): string | null {
  const label = ACCESS[access].label;
  if (!enabledAccess.includes(access)) return `${label} isn't enabled here.`;
  if (!req.values || !accessGranted(req.values).includes(access)) {
    return `${label} access isn't granted yet. Ask an admin to connect YouTube under Settings → General.`;
  }
  if (channels.length && !channels.includes(req.values?.youtubeChannelId ?? "")) {
    return "This YouTube connection isn't for the allowed YouTube channel. Ask an admin to reconnect YouTube and pick the configured channel.";
  }
  const keys = [...new URLSearchParams(req.search).keys()];
  if (keys.some((k) => k.toLowerCase().startsWith("onbehalfof"))) return "Content-owner (onBehalfOf…) requests aren't allowed.";
  const dup = keys.find((k, i) => keys.indexOf(k) !== i);
  return dup ? `Send the query parameter "${dup}" once.` : null;
}

/** The part= values of a write, which must all be in `allowed`. Returns parsed parts or an error string. */
function parseWriteParts(params: URLSearchParams, allowed: string[]): { parts: string[]; error: null } | { error: string; parts: null } {
  const all = params.getAll("part");
  const parts = all.join(",").split(",").map((x) => x.trim()).filter(Boolean);
  if (all.length > 1 || !parts.length) return { error: `Send one part= parameter (${allowed.join(" or ")}).`, parts: null };
  const bad = parts.find((x) => !allowed.includes(x));
  return bad ? { error: `part=${bad} isn't allowed here; only ${allowed.join(", ")}. ${YT_STUDIO}`, parts: null } : { parts, error: null };
}

function parseJsonBody(req: Pick<WorkspaceProxyRequest, "contentType" | "body">, allowedKeys: Set<string>): { body: Record<string, unknown>; error: null } | { error: string; body: null } {
  if (!/^application\/json\s*(;|$)/i.test(req.contentType ?? "")) return { error: "Send a JSON body (Content-Type: application/json).", body: null };
  let parsed: unknown;
  try { parsed = JSON.parse(req.body?.toString("utf8") || ""); } catch { return { error: "The request body isn't valid JSON.", body: null }; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { error: "The request body must be a JSON object.", body: null };
  const obj = parsed as Record<string, unknown>;
  const bad = Object.keys(obj).find((k) => !allowedKeys.has(k));
  if (bad) return { error: `The field "${bad}" isn't allowed. ${YT_STUDIO}`, body: null };
  return { body: obj, error: null };
}

/**
 * Enforce an explicit privacyStatus at or below `maxVisibility` (required on video insert and any
 * status update because Google no longer forces unverified API uploads to private).
 */
function checkVisibility(
  body: Record<string, unknown>,
  maxVisibility: YouTubeVisibility,
  requireStatus: boolean,
): string | null {
  const raw = body.status;
  if (raw === undefined) {
    return requireStatus
      ? `Set status.privacyStatus explicitly (up to "${maxVisibility}").`
      : null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "status must be a JSON object.";
  const status = raw as Record<string, unknown>;
  const priv = status.privacyStatus;
  if (typeof priv !== "string" || !Object.hasOwn(VISIBILITY_RANK, priv)) {
    return 'Set status.privacyStatus to "private", "unlisted", or "public".';
  }
  if (VISIBILITY_RANK[priv as YouTubeVisibility] > VISIBILITY_RANK[maxVisibility]) {
    return `YouTube max visibility is "${maxVisibility}" here; cannot set "${priv}". Change visibility in YouTube Studio or ask an admin to raise YOUTUBE_CONNECTION_MAX_VISIBILITY.`;
  }
  if (status.publishAt !== undefined && maxVisibility !== "public") {
    return `Scheduled publishing (status.publishAt) requires max visibility "public" (currently "${maxVisibility}").`;
  }
  return null;
}

/**
 * YouTube Data API (`data` service): reads, video metadata/status updates (within maxVisibility),
 * playlists & playlist items, and comments on the connected channel's own videos. Never deletes.
 */
function checkYouTubeDataRequest(
  req: Pick<WorkspaceProxyRequest, "method" | "path" | "search" | "contentType" | "body" | "values">,
  enabledAccess: string[],
  channels: string[],
  maxVisibility: YouTubeVisibility,
): string | null {
  const grant = youtubeGrantRefusal(req, "youtube", enabledAccess, channels);
  if (grant) return grant;
  const seg = req.path.split("/");
  const params = new URLSearchParams(req.search);
  if (req.method === "GET") {
    if (!YT_RESOURCE.test(seg[0]) || seg.length > 2 || (seg.length === 2 && !YT_ITEM_ID.test(seg[1]))) {
      return "Read a YouTube resource: GET <resource>?part=… (videos, channels, playlistItems, captions, commentThreads, …).";
    }
    return null;
  }
  if (req.method === "DELETE") return `Sessions can't delete anything on YouTube. ${YT_STUDIO}`;
  const bad = [...params.keys()].find((k) => !YT_WRITE_QUERY.has(k));
  if (bad) return `The query parameter "${bad}" isn't allowed on YouTube writes.`;
  const route = `${req.method} ${req.path}`;
  if (route === "PUT videos") {
    const p = parseWriteParts(params, ["snippet", "status", "localizations"]);
    if (p.error !== null) return p.error;
    const j = parseJsonBody(req, new Set(["id", ...p.parts]));
    if (j.error !== null) return j.error;
    if (typeof j.body.id !== "string" || !YT_VIDEO_ID.test(j.body.id)) return "Update a video with body id=<11-character video id>.";
    if (p.parts.includes("status") || j.body.status !== undefined) {
      return checkVisibility(j.body, maxVisibility, p.parts.includes("status"));
    }
    return null;
  }
  if (route === "POST playlists" || route === "PUT playlists") {
    const p = parseWriteParts(params, ["snippet", "status", "localizations"]);
    if (p.error !== null) return p.error;
    const allowed = new Set([...(req.method === "PUT" ? ["id"] : []), ...p.parts]);
    const j = parseJsonBody(req, allowed);
    if (j.error !== null) return j.error;
    if (req.method === "PUT" && (typeof j.body.id !== "string" || !YT_ITEM_ID.test(j.body.id))) {
      return "Update a playlist with body id=<playlist id>.";
    }
    return checkVisibility(j.body, maxVisibility, false);
  }
  if (route === "POST playlistItems" || route === "PUT playlistItems") {
    const p = parseWriteParts(params, ["snippet", "contentDetails"]);
    if (p.error !== null) return p.error;
    const allowed = new Set([...(req.method === "PUT" ? ["id"] : []), ...p.parts]);
    const j = parseJsonBody(req, allowed);
    if (j.error !== null) return j.error;
    if (req.method === "PUT" && (typeof j.body.id !== "string" || !YT_ITEM_ID.test(j.body.id))) {
      return "Update a playlist item with body id=<playlistItem id>.";
    }
    return null;
  }
  if (route === "POST commentThreads") {
    const p = parseWriteParts(params, ["snippet"]);
    if (p.error !== null) return p.error;
    const j = parseJsonBody(req, new Set(["snippet"]));
    if (j.error !== null) return j.error;
    const sn = j.body.snippet as { videoId?: unknown; channelId?: unknown } | undefined;
    if (!sn || typeof sn.videoId !== "string" || !YT_VIDEO_ID.test(sn.videoId)) return "Comment on a video: snippet.videoId (11 characters).";
    if (sn.channelId !== undefined && sn.channelId !== req.values?.youtubeChannelId) return "Comments can only be posted on the connected channel's own videos.";
    return null; // Video ownership is verified against youtubeChannelId in checkYouTubeVideoOwnership.
  }
  return `Allowed writes on YouTube Data API: PUT videos, POST/PUT playlists and playlistItems, and POST commentThreads. ${YT_STUDIO}`;
}

/** Verify a video belongs to the connected channel (used before commentThreads / PUT videos writes). */
async function checkYouTubeVideoOwnership(cfg: YouTubeConfig, values: Values, videoId: string, fetchImpl: typeof fetch, targetLabel: string): Promise<string | null> {
  const own = values.youtubeChannelId;
  if (!own) return null;
  const token = await accessToken(cfg, values, fetchImpl);
  const res = await fetchImpl(`${cfg.endpoints.data}/videos?part=snippet&id=${encodeURIComponent(videoId)}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => null)) as { items?: Array<{ snippet?: { channelId?: unknown } }> } | null;
  if (!res.ok) return `YouTube answered ${res.status} when checking whose video this is.`;
  const owner = body?.items?.[0]?.snippet?.channelId;
  return owner === own ? null : `${targetLabel} can only target the connected channel's own videos.`;
}

/**
 * YouTube media uploads (`upload` service): resumable video uploads (visibility capped by
 * `maxVisibility`), video thumbnails, and captions.
 */
function checkYouTubeUploadRequest(
  req: Pick<WorkspaceProxyRequest, "method" | "path" | "search" | "contentType" | "body" | "values">,
  enabledAccess: string[],
  channels: string[],
  maxVisibility: YouTubeVisibility,
): string | null {
  const grant = youtubeGrantRefusal(req, "youtube", enabledAccess, channels);
  if (grant) return grant;
  const params = new URLSearchParams(req.search);
  if (req.path === "videos") {
    if (req.method === "POST") {
      const bad = [...params.keys()].find((k) => !YT_VIDEO_INSERT_QUERY.has(k));
      if (bad) return `The query parameter "${bad}" isn't allowed on video uploads.`;
      if (params.get("uploadType") !== "resumable") {
        return "Start a video upload with ?part=snippet,status&uploadType=resumable and JSON metadata (then PUT the video bytes to ?uploadType=resumable&upload_id=...).";
      }
      const p = parseWriteParts(params, ["snippet", "status", "recordingDetails", "localizations"]);
      if (p.error !== null) return p.error;
      const j = parseJsonBody(req, new Set(p.parts));
      if (j.error !== null) return j.error;
      return checkVisibility(j.body, maxVisibility, true);
    }
    if (req.method === "PUT") {
      const bad = [...params.keys()].find((k) => !YT_VIDEO_PUT_QUERY.has(k));
      if (bad) return `The query parameter "${bad}" isn't allowed on resumable upload chunks.`;
      if (params.get("uploadType") !== "resumable" || !params.get("upload_id")?.trim()) {
        return "Send video media bytes via PUT videos?uploadType=resumable&upload_id=<id from Location header>.";
      }
      return null;
    }
    return "Upload videos using resumable upload: POST videos?part=snippet,status&uploadType=resumable, then PUT videos?uploadType=resumable&upload_id=…";
  }
  if (req.path === "thumbnails/set") {
    if (req.method !== "POST") return "Set a thumbnail with POST thumbnails/set?videoId=<id>&uploadType=media.";
    const bad = [...params.keys()].find((k) => !YT_THUMBNAIL_QUERY.has(k));
    if (bad) return `The query parameter "${bad}" isn't allowed.`;
    if (!YT_VIDEO_ID.test(params.get("videoId") ?? "")) return "Set a thumbnail with ?videoId=<11-character video id>.";
    if ((params.get("uploadType") ?? "media") !== "media") return "Send the thumbnail as the request body (uploadType=media).";
    return /^image\/(jpeg|png)\s*(;|$)/i.test(req.contentType ?? "") ? null : "Send a JPEG or PNG thumbnail (Content-Type: image/jpeg or image/png).";
  }
  if (req.path === "captions") {
    if (req.method !== "POST" && req.method !== "PUT") return "Upload or update captions with POST/PUT captions?part=snippet&uploadType=multipart.";
    const bad = [...params.keys()].find((k) => !YT_CAPTION_QUERY.has(k));
    if (bad) return `The query parameter "${bad}" isn't allowed.`;
    const p = parseWriteParts(params, ["snippet"]);
    if (p.error !== null) return p.error;
    if (params.get("uploadType") !== "multipart") return "Upload captions with ?part=snippet&uploadType=multipart.";
    return /^multipart\/related\s*;/i.test(req.contentType ?? "") ? null : "Send captions as multipart/related (snippet JSON, then the caption file).";
  }
  return `Allowed upload endpoints: videos (resumable), thumbnails/set, and captions. ${YT_STUDIO}`;
}

/** YouTube Analytics API (`analytics` service): read the connected channel's reports and groups. */
function checkYouTubeAnalyticsRequest(
  req: Pick<WorkspaceProxyRequest, "method" | "path" | "search" | "values">,
  enabledAccess: string[],
  channels: string[],
): string | null {
  const grant = youtubeGrantRefusal(req, "youtube-analytics", enabledAccess, channels);
  if (grant) return grant;
  if (req.method !== "GET") return "YouTube Analytics is read-only for sessions.";
  const params = new URLSearchParams(req.search);
  const allowed = req.path === "reports" ? YTA_REPORT_QUERY : req.path === "groups" || req.path === "groupItems" ? YTA_GROUP_QUERY : null;
  if (!allowed) return "Only GET reports, groups and groupItems are open on analytics.";
  const bad = [...params.keys()].find((k) => !allowed.has(k));
  if (bad) return `The query parameter "${bad}" isn't allowed.`;
  if (req.path === "reports" && params.get("ids") !== "channel==MINE") return "Reports are for the connected channel only: ids=channel==MINE.";
  return null;
}

/**
 * Session rules for YouTube services (`data`, `upload`, `analytics`). Enforces visibility caps on
 * uploads/updates, blocks deletes/channel-settings changes, and keeps Analytics read-only.
 */
export function checkYouTubeRequest(
  req: Pick<WorkspaceProxyRequest, "method" | "path" | "service" | "search" | "contentType" | "body" | "values">,
  enabledAccess: string[] = ["youtube", "youtube-analytics"],
  channels: string[] = [],
  maxVisibility: YouTubeVisibility = "private",
): string | null {
  if (req.service === "data") return checkYouTubeDataRequest(req, enabledAccess, channels, maxVisibility);
  if (req.service === "upload") return checkYouTubeUploadRequest(req, enabledAccess, channels, maxVisibility);
  if (req.service === "analytics") return checkYouTubeAnalyticsRequest(req, enabledAccess, channels);
  return `Only these YouTube services are open to sessions: ${enabledAccess.map((id) => ACCESS[id]?.label ?? id).join(", ")}.`;
}

function youtubeFormDescription(cfg: YouTubeConfig): string {
  const hasYouTube = cfg.access.includes("youtube");
  const hasAnalytics = cfg.access.includes("youtube-analytics");
  const scopeNote = hasYouTube
    ? `Allowed workspaces can upload drafts (max visibility: ${cfg.maxVisibility}), edit metadata, thumbnails, captions, playlists and comments${hasAnalytics ? ", and read YouTube Analytics" : ""}.`
    : "Allowed workspaces can read this channel's YouTube Analytics.";
  const channelNote = cfg.channels.length ? ` Pinned to channel ${cfg.channels.join(", ")}.` : "";
  return `Connect the YouTube channel once as an admin (at Google's "Choose an account", pick the channel or Brand Account). ${scopeNote}${channelNote} Deletes stay in YouTube Studio.`;
}

export function youtubeSharedForm(cfg: YouTubeConfig, fetchImpl: typeof fetch = fetch): PluginSharedSecretForm {
  return {
    plugin: "youtube",
    proxyId: "youtube",
    label: "YouTube",
    description: youtubeFormDescription(cfg),
    fields: [],
    connect: {
      label: "Connect YouTube",
      authorizeUrl: (p) => authorizeUrl(cfg, p),
      exchange: (p) => exchangeCode(cfg, p, fetchImpl),
    },
    test: (values) => testYouTube(cfg, values, fetchImpl),
    disconnect: (values) => disconnectYouTube(cfg.endpoints, values, fetchImpl),
    summary: (values) => youtubeConnectionSummary(values, cfg.maxVisibility),
  };
}

export function youtubeWorkspaceProxy(cfg: YouTubeConfig, fetchImpl: typeof fetch = fetch): PluginWorkspaceProxy {
  const upstream: Record<string, string> = {};
  if (cfg.access.includes("youtube")) {
    upstream.data = cfg.endpoints.data;
    upstream.upload = cfg.endpoints.upload;
  }
  if (cfg.access.includes("youtube-analytics")) upstream.analytics = cfg.endpoints.analytics;

  return {
    id: "youtube",
    label: "YouTube",
    sharedSecretPlugin: "youtube",
    upstream,
    forwardRequestHeaders: ["x-upload-content-type", "x-upload-content-length", "content-range"],
    forwardResponseHeaders: ["location", "range"],
    maxBodyBytes: 64 * 1024 * 1024,
    headers: async ({ values }) => ({ authorization: `Bearer ${await accessToken(cfg, values ?? {}, fetchImpl)}` }),
    check: async (req) => {
      const refusal = checkYouTubeRequest(req, cfg.access, cfg.channels, cfg.maxVisibility);
      if (refusal) return refusal;
      if (req.service === "data" && req.method === "POST" && req.path === "commentThreads") {
        if (!req.values?.youtubeChannelId) return "This connection has no YouTube channel saved. Ask an admin to reconnect YouTube.";
        const videoId = (JSON.parse(req.body!.toString("utf8")) as { snippet: { videoId: string } }).snippet.videoId;
        try {
          return await checkYouTubeVideoOwnership(cfg, req.values, videoId, fetchImpl, "Comments");
        } catch (err) {
          return err instanceof GoogleConnectionError ? err.message : "Couldn't check whose video this is. Try again.";
        }
      }
      if (req.service === "data" && req.method === "PUT" && req.path === "videos" && req.values?.youtubeChannelId) {
        const videoId = (JSON.parse(req.body!.toString("utf8")) as { id: string }).id;
        try {
          return await checkYouTubeVideoOwnership(cfg, req.values, videoId, fetchImpl, "Video updates");
        } catch (err) {
          return err instanceof GoogleConnectionError ? err.message : "Couldn't check whose video this is. Try again.";
        }
      }
      return null;
    },
    onResult: (req, status) => {
      if (req.method === "GET" || req.method === "HEAD") return;
      console.info(
        `[youtube-audit] user=${req.email} thread=${req.threadId} workspace=${req.workspaceId} channel=${req.values?.youtubeChannelId ?? "unknown"} ${req.method} ${req.service ?? "-"}/${req.path} -> ${status}`,
      );
    },
  };
}

function disconnectYouTube(endpoints: YouTubeEndpoints, values: Values, fetchImpl: typeof fetch): Promise<void> {
  return values.refreshToken ? revokeToken(endpoints, values.refreshToken, fetchImpl) : Promise.resolve();
}

/**
 * YouTube switched off here (no `sessions.connections`, or no client configured): if an admin
 * connected earlier, show only Remove so they can revoke this app's grant at Google.
 */
export function youtubeRemoveOnlySharedForm(endpoints: YouTubeEndpoints, fetchImpl: typeof fetch = fetch): PluginSharedSecretForm {
  return {
    plugin: "youtube",
    proxyId: "youtube",
    label: "YouTube",
    description: "YouTube connections are turned off here. Remove to revoke this app's access at Google.",
    fields: [],
    removeOnly: true,
    disconnect: (values) => disconnectYouTube(endpoints, values, fetchImpl),
  };
}

const youtubePlugin: StrangerAgentsPlugin = {
  name: "youtube",
  label: "YouTube",
  description: "Admin-connected shared YouTube channel connection; opted-in workspaces upload drafts and manage metadata, thumbnails, captions, playlists, comments and analytics",

  register() {
    const cfg = youtubeConfig();
    const sharedForm = cfg && youtubeSharedForm(cfg);
    const removeOnly = youtubeRemoveOnlySharedForm(endpointsFor(process.env.YOUTUBE_CONNECTION_FAKE_BASE?.trim()));
    addFilter("settings:sharedSecrets", (list: PluginSharedSecretForm[]) => [
      ...list,
      sharedForm && isFeatureEnabled("sessions.connections") ? sharedForm : removeOnly,
    ]);
    if (cfg && isFeatureEnabled("sessions.connections")) {
      const proxy = youtubeWorkspaceProxy(cfg);
      addFilter("sessions:proxies", (list: PluginWorkspaceProxy[]) => [...list, proxy]);
    }
  },
};

export default youtubePlugin;
