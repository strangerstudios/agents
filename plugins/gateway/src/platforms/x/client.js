import { basename } from "node:path";
import { resolveXUserProfile, getProfileDefinition } from "../../config/resolve-profile.js";
import { handleTurn } from "../../runtime/turn-handler.js";
import { isDmAllowed } from "../../runtime/acl.js";
import { classifyErrorMessage, detectStopCommand } from "../../runtime/thread-utils.js";
import { readVerifiedUpload, screenUploadPaths } from "../../runtime/upload-paths.js";
import {
  getOrCreateConversationSession,
  getPlatformState,
  hasPlatformMessage,
  setPlatformState,
  storeMessage,
  trackSessionActivity,
} from "../../history/store.js";
import { getThreadHistory } from "../../history/messages.js";
import { buildAssistantTurnMetadata } from "../../history/tool-trace.js";
import { extractUploads } from "../discord/helpers.js";
import { shouldRespond } from "../slack/response-decision.js";
import { XApiClient, XApiError, extractTweetText, resolveXMediaInfo } from "./api.js";
import { markdownToXText, splitForX, stripLeadingAuthorMention, stripLeadingMentions, xWeightedLength } from "./format.js";
import { createXMessenger } from "./messenger.js";

const MAX_SEEN = 5000;
const ONE_HOUR_MS = 60 * 60_000;
const MAX_X_MEDIA_PER_POST = 4;
const STANDARD_X_POST_CHARS = 280;
const LONG_POST_REJECTED_RE = /\b(280|char(?:acter)?s?|length|too long|longer|exceed(?:s|ed)?|premium|subscription)\b/i;

function isLongPostRejectedError(err) {
  if (!(err instanceof XApiError)) return false;
  if (err.status !== 400 && err.status !== 403) return false;
  return LONG_POST_REJECTED_RE.test(`${err.detail || ""} ${err.message || ""}`);
}

function compareSnowflakes(a, b) {
  try {
    const ba = BigInt(a);
    const bb = BigInt(b);
    return ba < bb ? -1 : ba > bb ? 1 : 0;
  } catch {
    return String(a).localeCompare(String(b));
  }
}

function maxSnowflake(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return compareSnowflakes(a, b) >= 0 ? a : b;
}

function pruneWindow(timestamps, cutoffMs) {
  while (timestamps.length && timestamps[0] < cutoffMs) {
    timestamps.shift();
  }
}

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Detect a thread stop command in an X mention (e.g. "Assistant stop",
 * "@handle stop", or bare "stop" when @handle opens the post).
 */
export function isXStopCommand(rawText, { assistantName = "Assistant", botUsername = null } = {}) {
  const text = String(rawText || "").trim();
  if (!text) return false;
  const cleaned = stripLeadingMentions(text, botUsername);
  if (detectStopCommand(cleaned, assistantName) || detectStopCommand(text, assistantName)) {
    return true;
  }
  if (botUsername) {
    const handle = escapeRegex(String(botUsername).replace(/^@/, ""));
    const handlePatterns = [
      new RegExp(`@${handle},?\\s+(?:stop|quit|stand\\s+down|shut\\s+up)\\b`, "i"),
      new RegExp(`\\bstop,?\\s+@${handle}\\b`, "i"),
    ];
    if (handlePatterns.some((p) => p.test(text))) return true;
  }
  return false;
}

/**
 * Distinguish an explicit `@bot` mention in an X reply from the `@bot` handle X
 * prepends automatically in reply headers. Explicit if `@bot` appears in the
 * post body after the leading mention cluster, or appears 2+ times at the top.
 */
export function hasExplicitBotMentionInReply(rawText, botUsername) {
  const handle = String(botUsername || "").trim().replace(/^@/, "").toLowerCase();
  const text = String(rawText || "").trim();
  if (!handle || !text) return false;
  const leadingCluster = text.match(/^(?:@[A-Za-z0-9_]+\s*)+/);
  const leading = leadingCluster ? leadingCluster[0] : "";
  const body = leadingCluster ? text.slice(leading.length) : text;
  const botMentionRe = new RegExp(`(?:^|[^\\w.])@${escapeRegex(handle)}(?!\\w)`, "gi");
  if (botMentionRe.test(body)) return true;
  const leadingMatches = leading.match(new RegExp(`@${escapeRegex(handle)}(?!\\w)`, "gi")) || [];
  return leadingMatches.length >= 2;
}

function normalizeXSpeaker(name) {
  const s = String(name || "").trim();
  const handle = s.match(/@[A-Za-z0-9_]+/);
  return (handle ? handle[0] : s || "unknown").toLowerCase();
}

function parseHistoryTsMs(raw, fallbackMs) {
  if (raw == null || raw === "") return fallbackMs;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const s = String(raw).trim();
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(" ", "T")}Z` : s;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : fallbackMs;
}

/**
 * Polling X (Twitter) mentions client for Stranger Agents Gateway.
 *
 * Polls `/2/users/:id/mentions` with persisted `since_id`, gates inbound
 * authors by immutable numeric user ID (defaulting to `allowlist` mode),
 * enforces per-user, global, and thread-depth caps, formats replies to avoid
 * Markdown and X's $0.20 URL link tax, and chains multi-post replies.
 */
export class XClient {
  constructor({
    deployment,
    settings,
    relay = null,
    logger = console,
    turnHandler = handleTurn,
    decide = shouldRespond,
    api = null,
    fetchImpl = fetch,
    now = () => Date.now(),
  }) {
    this.deployment = deployment;
    this.settings = settings;
    this.relay = relay;
    this.logger = logger;
    this.turnHandler = turnHandler;
    this.decide = decide;
    this.now = now;
    this.api = api || new XApiClient({ apiBase: settings.apiBase, auth: settings.auth, fetchImpl });

    this.botUserId = settings.userId || null;
    this.botUsername = settings.username || null;
    this.running = false;
    this.timer = null;
    this.polling = false;
    this.backoffUntilMs = 0;

    this.cursorKey = `x:${settings.workspace}:since_id`;
    this.seededKey = `x:${settings.workspace}:seeded`;
    this.sinceId = null;
    this.seeded = false;

    this.dmCursorKey = `x:${settings.workspace}:dm_since_id`;
    this.dmSeededKey = `x:${settings.workspace}:dm_seeded`;
    this.dmSinceId = null;
    this.dmSeeded = false;
    this.dmTimer = null;
    this.dmPolling = false;
    this.dmBackoffUntilMs = 0;

    this.followingIds = new Set();
    this.followingLoadedAtMs = 0;
    this.followingPromise = null;

    this.seen = new Map();
    this.conversations = new Map();
    this.mutedConversations = new Set();
    this.idle = new Set();

    this.replyTimestamps = [];
    this.userReplyTimestamps = new Map();
    this.threadReplyCounts = new Map();
  }

  get dbPath() {
    return this.deployment.history?.db_path || null;
  }

  async start() {
    if (this.running) return;
    if (this.dbPath) {
      this.sinceId = getPlatformState({ dbPath: this.dbPath, key: this.cursorKey });
      this.seeded = Boolean(this.sinceId) || getPlatformState({ dbPath: this.dbPath, key: this.seededKey }) === "1";
      this.dmSinceId = getPlatformState({ dbPath: this.dbPath, key: this.dmCursorKey });
      this.dmSeeded = Boolean(this.dmSinceId) || getPlatformState({ dbPath: this.dbPath, key: this.dmSeededKey }) === "1";
    }
    if (!this.botUserId || !this.botUsername) {
      const me = await this.api.getMe();
      this.botUserId ||= me.id;
      this.botUsername ||= me.username;
    }
    this.running = true;
    this.logger.log?.(
      `[agents-gateway][x] started ws=${this.settings.workspace} user=@${this.botUsername || this.botUserId} (${this.botUserId}) access=${this.settings.accessMode} dms=${this.settings.dms?.enabled ? this.settings.dms.accessMode : "off"} poll=${Math.round(this.settings.pollIntervalMs / 1000)}s`,
    );
    await this.pollOnce().catch((err) => {
      this.logger.warn?.(`[agents-gateway][x] initial poll failed: ${err.message}`);
    });
    this.scheduleNext();
    if (this.settings.dms?.enabled) {
      await this.pollDmsOnce().catch((err) => {
        this.logger.warn?.(`[agents-gateway][x] initial DM poll failed: ${err.message}`);
      });
      this.scheduleNextDm();
    }
  }

  async stop() {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.dmTimer) {
      clearTimeout(this.dmTimer);
      this.dmTimer = null;
    }
    await this.whenIdle();
  }

  scheduleNext() {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.pollOnce()
        .catch((err) => this.logger.warn?.(`[agents-gateway][x] poll failed: ${err.message}`))
        .finally(() => this.scheduleNext());
    }, this.settings.pollIntervalMs);
    this.timer.unref?.();
  }

  scheduleNextDm() {
    if (!this.running || !this.settings.dms?.enabled) return;
    this.dmTimer = setTimeout(() => {
      this.pollDmsOnce()
        .catch((err) => this.logger.warn?.(`[agents-gateway][x] DM poll failed: ${err.message}`))
        .finally(() => this.scheduleNextDm());
    }, this.settings.dms.pollIntervalMs);
    this.dmTimer.unref?.();
  }

  markFollowed(userId) {
    if (userId) this.followingIds.add(String(userId));
  }

  markUnfollowed(userId) {
    if (userId) this.followingIds.delete(String(userId));
  }

  async refreshFollowing() {
    if (this.followingPromise) return this.followingPromise;
    this.followingPromise = (async () => {
      if (!this.botUserId) {
        const me = await this.api.getMe();
        this.botUserId = me.id;
        this.botUsername ||= me.username;
      }
      const nextIds = new Set();
      let paginationToken = null;
      const maxPages = this.settings.followingMaxPages || 5;
      for (let page = 0; page < maxPages; page += 1) {
        const res = await this.api.getFollowing({
          userId: this.botUserId,
          maxResults: 1000,
          paginationToken,
        });
        for (const u of res?.users || []) {
          if (u?.id) nextIds.add(String(u.id));
        }
        paginationToken = res?.nextToken || null;
        if (!paginationToken) break;
      }
      this.followingIds = nextIds;
      this.followingLoadedAtMs = this.now();
      return this.followingIds;
    })().finally(() => {
      this.followingPromise = null;
    });
    return this.followingPromise;
  }

  async isFollowing(userId) {
    const id = String(userId || "");
    if (!id) return false;
    const stale =
      this.followingLoadedAtMs <= 0 ||
      this.now() - this.followingLoadedAtMs >= (this.settings.followingRefreshMs || 300_000);
    if (stale) {
      try {
        await this.refreshFollowing();
      } catch (err) {
        this.logger.warn?.(`[agents-gateway][x] following refresh failed: ${err.message}`);
      }
    }
    return this.followingIds.has(id);
  }

  async resolveTargetUser(handleOrId) {
    const clean = String(handleOrId || "").trim().replace(/^@/, "");
    if (!clean) throw new Error("Target X @handle or numeric user ID is required.");
    if (/^\d+$/.test(clean)) {
      return { id: clean, username: null, name: null };
    }
    const user = await this.api.getUserByUsername(clean);
    if (!user?.id) {
      throw new Error(`X user @${clean} not found.`);
    }
    return user;
  }

  async followUser(handleOrId) {
    if (!this.botUserId) {
      const me = await this.api.getMe();
      this.botUserId = me.id;
      this.botUsername ||= me.username;
    }
    const target = await this.resolveTargetUser(handleOrId);
    const res = await this.api.followUser({ sourceUserId: this.botUserId, targetUserId: target.id });
    if (res.following) this.markFollowed(target.id);
    return { ok: true, ...target, ...res };
  }

  async unfollowUser(handleOrId) {
    if (!this.botUserId) {
      const me = await this.api.getMe();
      this.botUserId = me.id;
      this.botUsername ||= me.username;
    }
    const target = await this.resolveTargetUser(handleOrId);
    const res = await this.api.unfollowUser({ sourceUserId: this.botUserId, targetUserId: target.id });
    if (!res.following) this.markUnfollowed(target.id);
    return { ok: true, ...target, ...res };
  }

  advanceCursor(newestId) {
    if (!newestId) return;
    this.sinceId = maxSnowflake(this.sinceId, String(newestId));
    this.seeded = true;
    if (this.dbPath) {
      setPlatformState({ dbPath: this.dbPath, key: this.cursorKey, value: this.sinceId });
      setPlatformState({ dbPath: this.dbPath, key: this.seededKey, value: "1" });
    }
  }

  markSeededEmpty() {
    this.seeded = true;
    if (this.dbPath) {
      setPlatformState({ dbPath: this.dbPath, key: this.seededKey, value: "1" });
    }
  }

  async pollOnce() {
    if (this.polling) return;
    if (this.now() < this.backoffUntilMs) return;
    if (!this.botUserId) {
      const me = await this.api.getMe();
      this.botUserId = me.id;
      this.botUsername ||= me.username;
    }

    this.polling = true;
    try {
      let res;
      try {
        res = await this.api.getMentions({
          userId: this.botUserId,
          sinceId: this.sinceId,
          maxResults: this.settings.maxResultsPerPoll,
        });
      } catch (err) {
        if (err instanceof XApiError && err.status === 429) {
          const waitMs = err.retryAfterMs || 60_000;
          this.backoffUntilMs = this.now() + waitMs;
          this.logger.warn?.(`[agents-gateway][x] rate limited (429), backing off ${Math.round(waitMs / 1000)}s`);
          return;
        }
        throw err;
      }

      const tweets = Array.isArray(res?.tweets) ? res.tweets : [];
      const newestId = res?.newestId || (tweets.length ? tweets.reduce((m, t) => maxSnowflake(m, t.id), null) : null);

      if (!this.sinceId && !this.seeded && this.settings.seedCursorOnFirstRun) {
        if (newestId) {
          this.advanceCursor(newestId);
          this.logger.log?.(
            `[agents-gateway][x] seeded initial cursor since_id=${newestId} skipped=${tweets.length}`,
          );
        } else {
          this.markSeededEmpty();
          this.logger.log?.("[agents-gateway][x] seeded initial cursor on empty mentions timeline");
        }
        return;
      }

      if (newestId) this.advanceCursor(newestId);
      if (!tweets.length) return;

      const sorted = [...tweets].sort((a, b) => compareSnowflakes(a.id, b.id));
      for (const tweet of sorted) {
        await this.acceptMention(tweet, {
          usersById: res.usersById || new Map(),
          tweetsById: res.tweetsById || new Map(),
        });
      }
    } finally {
      this.polling = false;
    }
  }

  advanceDmCursor(newestId) {
    if (!newestId) return;
    this.dmSinceId = maxSnowflake(this.dmSinceId, String(newestId));
    this.dmSeeded = true;
    if (this.dbPath) {
      setPlatformState({ dbPath: this.dbPath, key: this.dmCursorKey, value: this.dmSinceId });
      setPlatformState({ dbPath: this.dbPath, key: this.dmSeededKey, value: "1" });
    }
  }

  markDmSeededEmpty() {
    this.dmSeeded = true;
    if (this.dbPath) {
      setPlatformState({ dbPath: this.dbPath, key: this.dmSeededKey, value: "1" });
    }
  }

  async pollDmsOnce() {
    if (!this.settings.dms?.enabled) return;
    if (this.dmPolling) return;
    if (this.now() < this.dmBackoffUntilMs) return;
    if (!this.botUserId) {
      const me = await this.api.getMe();
      this.botUserId = me.id;
      this.botUsername ||= me.username;
    }

    this.dmPolling = true;
    try {
      let res;
      try {
        res = await this.api.getDmEvents({ maxResults: this.settings.dms.maxResultsPerPoll });
      } catch (err) {
        if (err instanceof XApiError && err.status === 429) {
          const waitMs = err.retryAfterMs || 60_000;
          this.dmBackoffUntilMs = this.now() + waitMs;
          this.logger.warn?.(`[agents-gateway][x] DM rate limited (429), backing off ${Math.round(waitMs / 1000)}s`);
          return;
        }
        throw err;
      }

      const events = (Array.isArray(res?.events) ? res.events : []).filter(
        (ev) => ev?.id && (!ev.event_type || ev.event_type === "MessageCreate"),
      );
      const newestId = events.length ? events.reduce((m, ev) => maxSnowflake(m, ev.id), null) : null;

      if (!this.dmSinceId && !this.dmSeeded && this.settings.seedCursorOnFirstRun) {
        if (newestId) {
          this.advanceDmCursor(newestId);
          this.logger.log?.(
            `[agents-gateway][x] seeded initial DM cursor since_id=${newestId} skipped=${events.length}`,
          );
        } else {
          this.markDmSeededEmpty();
          this.logger.log?.("[agents-gateway][x] seeded initial DM cursor on empty inbox");
        }
        return;
      }

      const fresh = events.filter((ev) => !this.dmSinceId || compareSnowflakes(ev.id, this.dmSinceId) > 0);
      if (newestId) this.advanceDmCursor(newestId);
      if (!fresh.length) return;

      const sorted = [...fresh].sort((a, b) => compareSnowflakes(a.id, b.id));
      for (const ev of sorted) {
        await this.acceptDmEvent(ev, { usersById: res.usersById || new Map() });
      }
    } finally {
      this.dmPolling = false;
    }
  }

  isDuplicate(tweetId) {
    const t = this.now();
    for (const [id, expiry] of this.seen) {
      if (expiry > t && this.seen.size <= MAX_SEEN) break;
      this.seen.delete(id);
    }
    const key = String(tweetId);
    if (this.seen.has(key)) return true;
    this.seen.set(key, t + this.settings.dedupeTtlMs);
    return false;
  }

  mutedKey(conversationId) {
    return `x:${this.settings.workspace}:muted:${conversationId}`;
  }

  isConversationMuted(conversationId) {
    const id = String(conversationId || "");
    if (!id) return false;
    if (this.mutedConversations.has(id)) return true;
    if (this.dbPath && getPlatformState({ dbPath: this.dbPath, key: this.mutedKey(id) })) {
      this.mutedConversations.add(id);
      return true;
    }
    return false;
  }

  muteConversation(conversationId, meta = {}) {
    const id = String(conversationId || "");
    if (!id) return;
    this.mutedConversations.add(id);
    const state = this.conversations.get(id);
    if (state) state.queue.length = 0;
    if (this.dbPath) {
      setPlatformState({
        dbPath: this.dbPath,
        key: this.mutedKey(id),
        value: JSON.stringify({ ...meta, at: new Date(this.now()).toISOString() }),
      });
    }
  }

  async acceptMention(tweet, { usersById = new Map(), tweetsById = new Map() } = {}) {
    if (!tweet?.id || !tweet?.author_id) return false;
    const tweetId = String(tweet.id);
    const authorId = String(tweet.author_id);

    if (this.botUserId && authorId === String(this.botUserId)) return false;

    if (
      this.settings.ignoreRetweets &&
      Array.isArray(tweet.referenced_tweets) &&
      tweet.referenced_tweets.some((ref) => ref?.type === "retweeted")
    ) {
      return false;
    }

    if (this.isDuplicate(tweetId)) return false;
    if (this.dbPath && hasPlatformMessage({ dbPath: this.dbPath, platform: "x", platformMessageId: tweetId })) {
      return false;
    }
    if (this.settings.blockedUserIds.has(authorId)) {
      this.logger.log?.(`[agents-gateway][x] blocked user skipped author=${authorId} tweet=${tweetId}`);
      return false;
    }

    const user = usersById.get(authorId) || null;
    const username = user?.username ? String(user.username) : null;
    const resolution = resolveXUserProfile(
      this.deployment,
      { id: authorId, username },
      { workspace: this.settings.workspace },
    );
    const conversationId = String(tweet.conversation_id || tweetId);
    const rawText = extractTweetText(tweet);
    const senderLabel = username ? `@${username}` : authorId;
    const tweetUrl = `https://x.com/i/status/${tweetId}`;
    const relayKey = `x:mention:${conversationId}`;

    const assistantName = this.deployment.identity?.assistant_name || "Assistant";
    if (isXStopCommand(rawText, { assistantName, botUsername: this.botUsername })) {
      this.muteConversation(conversationId, { by: senderLabel, authorId, tweetId });
      this.logger.log?.(
        `[agents-gateway][x] thread muted by stop command conv=${conversationId} author=${authorId}${username ? ` (@${username})` : ""} tweet=${tweetId}`,
      );
      await this.relay?.relayInbound(relayKey, rawText, {
        sender: senderLabel,
        label: "X mention",
        note: "thread muted (stop command)",
        url: tweetUrl,
      });
      return false;
    }

    if (this.isConversationMuted(conversationId)) {
      this.logger.log?.(
        `[agents-gateway][x] muted thread skip conv=${conversationId} author=${authorId}${username ? ` (@${username})` : ""} tweet=${tweetId}`,
      );
      await this.relay?.relayInbound(relayKey, rawText, {
        sender: senderLabel,
        label: "X mention",
        note: "skipped: thread muted",
        url: tweetUrl,
      });
      return false;
    }

    const explicitlyAllowed = this.settings.allowedUserIds.has(authorId) || resolution.reason !== "default";
    if (this.settings.accessMode === "allowlist" && !explicitlyAllowed) {
      this.logger.log?.(
        `[agents-gateway][x] allowlist skip author=${authorId}${username ? ` (@${username})` : ""} tweet=${tweetId}`,
      );
      await this.relay?.relayInbound(relayKey, rawText, {
        sender: senderLabel,
        label: "X mention",
        note: "skipped: allowlist",
        url: tweetUrl,
      });
      return false;
    }
    if (this.settings.accessMode === "following" && !explicitlyAllowed) {
      const follows = await this.isFollowing(authorId);
      if (!follows) {
        this.logger.log?.(
          `[agents-gateway][x] following-only skip author=${authorId}${username ? ` (@${username})` : ""} tweet=${tweetId}`,
        );
        await this.relay?.relayInbound(relayKey, rawText, {
          sender: senderLabel,
          label: "X mention",
          note: "skipped: not following",
          url: tweetUrl,
        });
        return false;
      }
    }

    await this.relay?.relayInbound(relayKey, rawText, {
      sender: senderLabel,
      label: "X mention",
      url: tweetUrl,
    });
    this.enqueue({
      kind: "mention",
      tweet,
      tweetId,
      authorId,
      authorUsername: username,
      authorName: user?.name ? String(user.name) : null,
      conversationId,
      queueKey: conversationId,
      resolution,
      usersById,
      tweetsById,
    });
    return true;
  }

  async acceptDmEvent(ev, { usersById = new Map() } = {}) {
    if (!ev?.id || !ev?.sender_id || !ev?.dm_conversation_id) return false;
    const eventId = String(ev.id);
    const senderId = String(ev.sender_id);
    const dmConversationId = String(ev.dm_conversation_id);
    const dedupeKey = `dm:${eventId}`;

    if (this.botUserId && senderId === String(this.botUserId)) return false;
    if (this.isDuplicate(dedupeKey)) return false;
    if (this.dbPath && hasPlatformMessage({ dbPath: this.dbPath, platform: "x", platformMessageId: dedupeKey })) {
      return false;
    }
    if (this.settings.blockedUserIds.has(senderId)) {
      this.logger.log?.(`[agents-gateway][x] blocked DM user skipped sender=${senderId} event=${eventId}`);
      return false;
    }

    const user = usersById.get(senderId) || null;
    const username = user?.username ? String(user.username) : null;
    const resolution = resolveXUserProfile(
      this.deployment,
      { id: senderId, username },
      { workspace: this.settings.workspace },
    );
    const rawText = String(ev?.text || "").trim();
    const senderLabel = username ? `@${username}` : senderId;
    const relayKey = `x:dm:${dmConversationId}`;
    const relayDm = this.shouldRelayDm(resolution);

    if (!isDmAllowed(this.deployment, this.settings.workspace, resolution)) {
      this.logger.log?.(`[agents-gateway][x] DM ACL refused sender=${senderId} profile=${resolution.profileName}`);
      if (relayDm) {
        await this.relay?.relayInbound(relayKey, rawText, {
          sender: senderLabel,
          label: "X DM",
          note: "skipped: dm acl",
        });
      }
      return false;
    }

    const explicitlyAllowed = this.settings.allowedUserIds.has(senderId) || resolution.reason !== "default";
    const dmMode = this.settings.dms?.accessMode || "following";
    if (dmMode === "allowlist" && !explicitlyAllowed) {
      this.logger.log?.(
        `[agents-gateway][x] DM allowlist skip sender=${senderId}${username ? ` (@${username})` : ""} event=${eventId}`,
      );
      if (relayDm) {
        await this.relay?.relayInbound(relayKey, rawText, {
          sender: senderLabel,
          label: "X DM",
          note: "skipped: allowlist",
        });
      }
      return false;
    }
    if (dmMode === "following" && !explicitlyAllowed) {
      const follows = await this.isFollowing(senderId);
      if (!follows) {
        this.logger.log?.(
          `[agents-gateway][x] DM following-only skip sender=${senderId}${username ? ` (@${username})` : ""} event=${eventId}`,
        );
        if (relayDm) {
          await this.relay?.relayInbound(relayKey, rawText, {
            sender: senderLabel,
            label: "X DM",
            note: "skipped: not following",
          });
        }
        return false;
      }
    }

    if (relayDm) {
      await this.relay?.relayInbound(relayKey, rawText, {
        sender: senderLabel,
        label: "X DM",
      });
    }
    this.enqueue({
      kind: "dm",
      event: ev,
      eventId,
      authorId: senderId,
      authorUsername: username,
      authorName: user?.name ? String(user.name) : null,
      dmConversationId,
      queueKey: `dm:${dmConversationId}`,
      resolution,
    });
    return true;
  }

  shouldRelayDm(resolution) {
    return resolution?.permissionLevel !== "admin" || this.settings.dms?.relayAdminDms === true;
  }

  enqueue(item) {
    const key = item.queueKey || item.conversationId;
    let state = this.conversations.get(key);
    if (!state) {
      state = { active: null, queue: [] };
      this.conversations.set(key, state);
    }
    if (state.queue.length >= this.settings.maxQueuePerConversation) {
      this.logger.warn?.(
        `[agents-gateway][x] conversation queue full, dropping key=${key} id=${item.tweetId || item.eventId}`,
      );
      return;
    }
    state.queue.push(item);
    this.pump(key);
  }

  pump(key) {
    const state = this.conversations.get(key);
    if (!state || state.active || !state.queue.length) return;
    const item = state.queue.shift();
    const runner = item.kind === "dm" ? this.runDmTurn(item) : this.runTurn(item);
    state.active = runner
      .catch((err) => {
        this.logger.error?.(
          `[agents-gateway][x] turn crashed key=${key} id=${item.tweetId || item.eventId}: ${err.stack || err.message}`,
        );
      })
      .finally(() => {
        state.active = null;
        if (!state.queue.length) {
          this.conversations.delete(key);
          if (!this.conversations.size) {
            for (const resolve of this.idle) resolve();
            this.idle.clear();
          }
        } else {
          this.pump(key);
        }
      });
  }

  whenIdle() {
    if (!this.conversations.size) return Promise.resolve();
    return new Promise((resolve) => this.idle.add(() => (this.conversations.size ? this.whenIdle().then(resolve) : resolve())));
  }

  async checkBudgetAndDepth({ authorId, conversationId = null, resolution, checkThreadDepth = true }) {
    const currentMs = this.now();
    const cutoff = currentMs - ONE_HOUR_MS;

    pruneWindow(this.replyTimestamps, cutoff);
    if (this.settings.maxRepliesPerHour > 0 && this.replyTimestamps.length >= this.settings.maxRepliesPerHour) {
      return { allowed: false, reason: "global_hourly_cap" };
    }

    const exemptAdmin = this.settings.exemptAdminsFromRateLimit && resolution.permissionLevel === "admin";
    if (!exemptAdmin) {
      const explicitlyAllowed = this.settings.allowedUserIds.has(authorId) || resolution.reason !== "default";
      const unfollowedCap = this.settings.maxRepliesPerUnfollowedUserPerHour;
      let effectiveCap = this.settings.maxRepliesPerUserPerHour;
      let capReason = "user_hourly_cap";

      if (unfollowedCap !== null && !explicitlyAllowed) {
        const follows = await this.isFollowing(authorId);
        if (!follows) {
          effectiveCap = unfollowedCap;
          capReason = "unfollowed_user_hourly_cap";
        }
      }

      if (effectiveCap === 0 && capReason === "unfollowed_user_hourly_cap") {
        return { allowed: false, reason: capReason };
      }
      if (effectiveCap > 0) {
        const userWindow = this.userReplyTimestamps.get(authorId) || [];
        pruneWindow(userWindow, cutoff);
        this.userReplyTimestamps.set(authorId, userWindow);
        if (userWindow.length >= effectiveCap) {
          return { allowed: false, reason: capReason };
        }
      }
    }

    if (checkThreadDepth && conversationId) {
      const threadDepth = this.threadReplyCounts.get(conversationId) || 0;
      if (threadDepth >= this.settings.maxThreadDepth) {
        return { allowed: false, reason: "thread_depth_cap" };
      }
    }

    return { allowed: true };
  }

  recordReplySent({ authorId, conversationId = null }) {
    const currentMs = this.now();
    this.replyTimestamps.push(currentMs);
    const userWindow = this.userReplyTimestamps.get(authorId) || [];
    userWindow.push(currentMs);
    this.userReplyTimestamps.set(authorId, userWindow);
    if (conversationId) {
      this.threadReplyCounts.set(conversationId, (this.threadReplyCounts.get(conversationId) || 0) + 1);
    }
  }

  async syncParentContext({ item, store, usersById, tweetsById }) {
    const limit = this.settings.parentContextLimit;
    if (!limit) return;

    const ancestors = [];
    const visited = new Set([item.tweetId]);
    let current = item.tweet;

    for (let hop = 0; hop < limit; hop += 1) {
      const ref = Array.isArray(current?.referenced_tweets)
        ? (current.referenced_tweets.find((r) => r?.type === "replied_to")
          || current.referenced_tweets.find((r) => r?.type === "quoted"))
        : null;
      const parentId = ref?.id ? String(ref.id) : null;
      if (!parentId || visited.has(parentId)) break;
      visited.add(parentId);

      let parentTweet = tweetsById.get(parentId) || null;
      if (!parentTweet) {
        try {
          const fetched = await this.api.getTweet(parentId);
          parentTweet = fetched?.tweet || null;
          for (const [uid, u] of fetched?.usersById || []) usersById.set(uid, u);
          for (const [tid, t] of fetched?.tweetsById || []) tweetsById.set(tid, t);
        } catch (err) {
          this.logger.warn?.(`[agents-gateway][x] parent fetch failed parent=${parentId}: ${err.message}`);
          break;
        }
      }
      if (!parentTweet) break;
      ancestors.push(parentTweet);
      current = parentTweet;
    }

    // Store oldest ancestor first so thread history reads chronologically.
    for (const parent of ancestors.reverse()) {
      const pid = String(parent.id);
      if (this.dbPath && hasPlatformMessage({ dbPath: this.dbPath, platform: "x", platformMessageId: pid })) {
        continue;
      }
      const parentText = extractTweetText(parent);
      if (!parentText) continue;
      const pAuthorId = parent.author_id ? String(parent.author_id) : "unknown";
      const pUser = usersById.get(pAuthorId);
      const isBot = Boolean(this.botUserId && pAuthorId === String(this.botUserId));
      const pName = isBot
        ? (this.deployment.identity?.assistant_name || "Assistant")
        : (pUser?.username ? `@${pUser.username}` : pAuthorId);
      store({
        userId: isBot ? "assistant" : pAuthorId,
        userName: pName,
        role: isBot ? "assistant" : "user",
        content: parentText,
        metadata: { threadSync: true },
        platformMessageId: pid,
      });
    }
  }

  async executeTurnWithTimeout({ context, text, history, logLabel, platformClient = null }) {
    const controller = new AbortController();
    let timer = null;
    const timedOut = new Promise((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({ timedOut: true });
      }, this.settings.turnTimeoutMs);
      timer.unref?.();
    });

    let result;
    try {
      result = await Promise.race([
        this.turnHandler({
          deployment: this.deployment,
          context,
          text,
          images: [],
          history,
          platformClient,
          abortSignal: controller.signal,
        }),
        timedOut,
      ]);
    } catch (err) {
      this.logger.error?.(`[agents-gateway][x] ${logLabel} handleTurn failed: ${classifyErrorMessage(err)}`);
      return null;
    } finally {
      clearTimeout(timer);
    }

    if (result?.timedOut) {
      this.logger.error?.(
        `[agents-gateway][x] ${logLabel} turn timed out after ${this.settings.turnTimeoutMs}ms`,
      );
      return null;
    }
    return result;
  }

  async uploadReplyMedia({ uploadPaths, conversationId, resolution, profile, dm = false, extraRoots = [] }) {
    if (!uploadPaths?.length) return [];
    const isAdmin = resolution?.permissionLevel === "admin";
    if (dm) {
      if (!isAdmin) {
        this.logger.log?.(`[agents-gateway][x] DM upload skipped for non-admin requester: ${uploadPaths.length} path(s)`);
        return [];
      }
    } else if (!isAdmin && profile?.can_upload_files !== true) {
      this.logger.log?.(`[agents-gateway][x] upload skipped for non-elevated requester: ${uploadPaths.length} path(s)`);
      return [];
    }

    const { valid, missing, placeholders, denied } = screenUploadPaths(uploadPaths, {
      allowedRoots: this.deployment.uploads?.allowed_roots,
      extraRoots,
    });
    for (const entry of denied) {
      this.logger.warn?.(`[agents-gateway][x] upload denied conv=${conversationId} file=${basename(entry.path)} reason=${entry.reason}`);
    }
    for (const filePath of missing) {
      this.logger.warn?.(`[agents-gateway][x] upload missing conv=${conversationId} file=${basename(filePath)}`);
    }
    for (const filePath of placeholders) {
      this.logger.warn?.(`[agents-gateway][x] upload placeholder skipped conv=${conversationId} file=${basename(filePath)}`);
    }

    // X media rules: DM allows 1 attachment (image, GIF, or video); posts allow
    // either 1 video, 1 GIF, or up to 4 static images (no mixing). Videos are admin-only.
    const selected = [];
    let selectedKind = null;
    for (const filePath of valid) {
      const mediaInfo = resolveXMediaInfo(filePath, { dm });
      if (!mediaInfo) {
        this.logger.warn?.(`[agents-gateway][x] unsupported upload type skipped conv=${conversationId} file=${basename(filePath)}`);
        continue;
      }
      if (mediaInfo.kind === "video" && !isAdmin) {
        this.logger.warn?.(`[agents-gateway][x] video upload skipped for non-admin conv=${conversationId} file=${basename(filePath)}`);
        continue;
      }
      if (dm) {
        if (selected.length >= 1) {
          this.logger.warn?.(`[agents-gateway][x] X DM supports 1 attachment, skipping file=${basename(filePath)}`);
          continue;
        }
        selected.push({ filePath, mediaInfo });
        selectedKind = mediaInfo.kind;
        continue;
      }
      if (selectedKind === "video" || selectedKind === "gif") {
        this.logger.warn?.(`[agents-gateway][x] cannot attach extra media alongside ${selectedKind}, skipping file=${basename(filePath)}`);
        continue;
      }
      if (mediaInfo.kind === "video" || mediaInfo.kind === "gif") {
        if (selected.length === 0) {
          selected.push({ filePath, mediaInfo });
          selectedKind = mediaInfo.kind;
        } else {
          this.logger.warn?.(`[agents-gateway][x] cannot mix ${mediaInfo.kind} with static images, skipping file=${basename(filePath)}`);
        }
        continue;
      }
      if (selected.length >= MAX_X_MEDIA_PER_POST) {
        this.logger.warn?.(`[agents-gateway][x] capped at ${MAX_X_MEDIA_PER_POST} images, skipping file=${basename(filePath)}`);
        continue;
      }
      selected.push({ filePath, mediaInfo });
      selectedKind = "image";
    }

    const mediaIds = [];
    for (const { filePath, mediaInfo } of selected) {
      try {
        // Same per-type cap uploadMedia enforces, applied before reading.
        const data = readVerifiedUpload(filePath, { maxBytes: mediaInfo.maxBytes });
        const uploaded = await this.api.uploadMedia({ filePath, data, dm });
        if (uploaded?.id) mediaIds.push(uploaded.id);
      } catch (err) {
        this.logger.warn?.(
          `[agents-gateway][x] media upload failed conv=${conversationId} file=${basename(filePath)}: ${err.message}`,
        );
      }
    }
    return mediaIds;
  }

  async uploadReplyImages(args) {
    return this.uploadReplyMedia(args);
  }

  async postMentionReply({
    text = "",
    uploadPaths = [],
    extraRoots = [],
    conversationId,
    replyToTweetId,
    authorId,
    authorUsername = null,
    resolution,
    profile = null,
    session = null,
    store = null,
    assistantName = "Assistant",
    metadataExtra = {},
    turnResult = null,
    allowUrls = null,
    maxPosts = null,
    requireMedia = false,
  }) {
    const { workspace } = this.settings;
    if (this.isConversationMuted(conversationId)) {
      return { posted: false, postedIds: [], mediaCount: 0, muted: true };
    }

    const mediaIds = await this.uploadReplyMedia({
      uploadPaths,
      extraRoots,
      conversationId,
      resolution,
      profile,
      dm: false,
    });
    if (requireMedia && uploadPaths.length > 0 && mediaIds.length === 0) {
      return { posted: false, postedIds: [], mediaCount: 0, mediaUploadFailed: true };
    }

    const effectiveAllowUrls = allowUrls === null || allowUrls === undefined
      ? this.settings.allowUrlsInReplies
      : Boolean(allowUrls);
    const effectiveMaxPosts = Number.isFinite(maxPosts) && maxPosts > 0
      ? Math.min(this.settings.maxThreadPosts, Math.floor(maxPosts))
      : this.settings.maxThreadPosts;

    const formatted = stripLeadingAuthorMention(
      markdownToXText(text, { allowUrls: effectiveAllowUrls }),
      authorUsername,
    );
    const splitPosts = splitForX(formatted, {
      maxChars: this.settings.maxPostChars,
      maxPosts: effectiveMaxPosts,
    });
    let posts = splitPosts.length ? splitPosts : (mediaIds.length ? [""] : []);
    if (!posts.length) return { posted: false, postedIds: [], mediaCount: 0 };

    let replyTargetId = replyToTweetId;
    const postedIds = [];
    let fellBackToStandard = false;
    for (let idx = 0; idx < posts.length; idx += 1) {
      if (this.isConversationMuted(conversationId)) break;
      try {
        const posted = await this.api.createPost({
          text: posts[idx],
          replyToTweetId: replyTargetId,
          mediaIds: idx === 0 && mediaIds.length ? mediaIds : null,
        });
        if (posted?.id) {
          postedIds.push(posted.id);
          replyTargetId = posted.id;
        }
      } catch (err) {
        if (
          idx === 0 &&
          !fellBackToStandard &&
          this.settings.maxPostChars > STANDARD_X_POST_CHARS &&
          xWeightedLength(posts[0]) > STANDARD_X_POST_CHARS &&
          isLongPostRejectedError(err)
        ) {
          fellBackToStandard = true;
          const fallbackPosts = splitForX(formatted, {
            maxChars: STANDARD_X_POST_CHARS,
            maxPosts: effectiveMaxPosts,
          });
          if (fallbackPosts.length) {
            this.logger.warn?.(
              `[agents-gateway][x] long post rejected (${err.status}), falling back to ${STANDARD_X_POST_CHARS}-char split ws=${workspace} conv=${conversationId}: ${err.detail || err.message}`,
            );
            posts = fallbackPosts;
            idx = -1;
            continue;
          }
        }
        this.logger.error?.(
          `[agents-gateway][x] reply failed ws=${workspace} conv=${conversationId} target=${replyTargetId}: ${err.message}`,
        );
        break;
      }
    }

    if (!postedIds.length) return { posted: false, postedIds: [], mediaCount: 0 };

    const textSummary = posts.filter(Boolean).join("\n\n");
    const attachmentNote = mediaIds.length ? `_[attached ${mediaIds.length} media file(s)]_` : "";
    const storedContent = [textSummary, attachmentNote].filter(Boolean).join("\n");

    this.recordReplySent({ authorId, conversationId });
    await this.relay?.relayOutbound(`x:mention:${conversationId}`, storedContent, {
      recipient: authorUsername ? `@${authorUsername}` : authorId,
      label: "X mention",
      url: `https://x.com/i/status/${postedIds[0]}`,
    });
    this.logger.log?.(
      `[agents-gateway] x reply ws=${workspace} conv=${conversationId} posts=${postedIds.length} media=${mediaIds.length} session=${session?.id || "-"} model=${turnResult?.model || "-"} tier=${turnResult?.tier || "fixed"}`,
    );

    const extraMeta = {
      ...metadataExtra,
      ...(postedIds.length < posts.length ? { deliveryIncomplete: true, postedIds } : { postedIds }),
      ...(mediaIds.length ? { mediaIds } : {}),
    };
    store?.({
      userId: "assistant",
      userName: assistantName,
      role: "assistant",
      content: storedContent,
      metadata: turnResult ? buildAssistantTurnMetadata(turnResult, extraMeta) : extraMeta,
      platformMessageId: postedIds[0],
    });
    if (session?.id) trackSessionActivity({ dbPath: this.dbPath, sessionId: session.id, increment: 2 });
    return { posted: true, postedIds, mediaCount: mediaIds.length };
  }

  async postDmReply({
    text = "",
    uploadPaths = [],
    extraRoots = [],
    dmConversationId,
    authorId,
    authorUsername = null,
    resolution,
    profile = null,
    session = null,
    store = null,
    assistantName = "Assistant",
    metadataExtra = {},
    turnResult = null,
    allowUrls = null,
    maxPosts = null,
    requireMedia = false,
  }) {
    const { workspace } = this.settings;
    const dmSettings = this.settings.dms;

    const mediaIds = await this.uploadReplyMedia({
      uploadPaths,
      extraRoots,
      conversationId: dmConversationId,
      resolution,
      profile,
      dm: true,
    });
    if (requireMedia && uploadPaths.length > 0 && mediaIds.length === 0) {
      return { posted: false, postedIds: [], mediaCount: 0, mediaUploadFailed: true };
    }

    const effectiveAllowUrls = allowUrls === null || allowUrls === undefined
      ? dmSettings.allowUrlsInReplies
      : Boolean(allowUrls);
    const effectiveMaxPosts = Number.isFinite(maxPosts) && maxPosts > 0
      ? Math.min(dmSettings.maxMessagesPerReply, Math.floor(maxPosts))
      : dmSettings.maxMessagesPerReply;

    const formatted = markdownToXText(text, { allowUrls: effectiveAllowUrls });
    const splitChunks = splitForX(formatted, {
      maxChars: dmSettings.maxMessageChars,
      maxPosts: effectiveMaxPosts,
    });
    const chunks = splitChunks.length ? splitChunks : (mediaIds.length ? [""] : []);
    if (!chunks.length) return { posted: false, postedIds: [], mediaCount: 0 };

    const sentIds = [];
    for (let idx = 0; idx < chunks.length; idx += 1) {
      try {
        const sent = await this.api.sendDm({
          conversationId: dmConversationId,
          text: chunks[idx],
          mediaId: idx === 0 && mediaIds.length ? mediaIds[0] : null,
        });
        if (sent?.id) sentIds.push(sent.id);
      } catch (err) {
        this.logger.error?.(
          `[agents-gateway][x] DM send failed ws=${workspace} conv=${dmConversationId}: ${err.message}`,
        );
        break;
      }
    }

    if (!sentIds.length) return { posted: false, postedIds: [], mediaCount: 0 };

    const textSummary = chunks.filter(Boolean).join("\n\n");
    const attachmentNote = mediaIds.length ? `_[attached ${mediaIds.length} media file(s)]_` : "";
    const storedContent = [textSummary, attachmentNote].filter(Boolean).join("\n");

    this.recordReplySent({ authorId });
    if (this.shouldRelayDm(resolution)) {
      await this.relay?.relayOutbound(`x:dm:${dmConversationId}`, storedContent, {
        recipient: authorUsername ? `@${authorUsername}` : authorId,
        label: "X DM",
      });
    }
    this.logger.log?.(
      `[agents-gateway] x dm reply ws=${workspace} conv=${dmConversationId} chunks=${sentIds.length} media=${mediaIds.length} session=${session?.id || "-"} model=${turnResult?.model || "-"} tier=${turnResult?.tier || "fixed"}`,
    );

    const extraMeta = {
      ...metadataExtra,
      ...(sentIds.length < chunks.length ? { deliveryIncomplete: true, sentIds } : { sentIds }),
      ...(mediaIds.length ? { mediaIds } : {}),
    };
    store?.({
      userId: "assistant",
      userName: assistantName,
      role: "assistant",
      content: storedContent,
      metadata: turnResult ? buildAssistantTurnMetadata(turnResult, extraMeta) : extraMeta,
      platformMessageId: sentIds[0],
    });
    if (session?.id) trackSessionActivity({ dbPath: this.dbPath, sessionId: session.id, increment: 2 });
    return { posted: true, postedIds: sentIds, mediaCount: mediaIds.length };
  }

  async runTurn(item) {
    const { workspace, workspaceLabel } = this.settings;
    const { tweet, tweetId, authorId, authorUsername, authorName, conversationId, resolution, usersById, tweetsById } = item;

    if (this.isConversationMuted(conversationId)) return;

    const guard = await this.checkBudgetAndDepth({ authorId, conversationId, resolution });
    if (!guard.allowed) {
      this.logger.log?.(
        `[agents-gateway][x] skipped ${guard.reason} author=${authorId} conv=${conversationId} tweet=${tweetId}`,
      );
      await this.relay?.relayOutbound(`x:mention:${conversationId}`, `(no reply sent — ${guard.reason})`, {
        recipient: authorUsername ? `@${authorUsername}` : authorId,
        label: "X mention",
      });
      return;
    }

    const rawText = extractTweetText(tweet);
    const cleanedText = stripLeadingMentions(rawText, this.botUsername);
    if (!cleanedText) return;

    const profile = getProfileDefinition(this.deployment, resolution.profileName, resolution.permissionLevel);
    const authorDisplay = authorUsername
      ? (authorName && authorName !== authorUsername ? `${authorName} (@${authorUsername})` : `@${authorUsername}`)
      : authorId;

    const context = {
      platform: "x",
      workspace,
      workspaceLabel,
      channelType: "public",
      channelVisibility: "public",
      personId: resolution.personId,
      channelId: conversationId,
      channelName: "mentions",
      threadId: conversationId,
      userId: authorId,
      userName: authorDisplay,
      userEmail: null,
      permissionLevel: resolution.permissionLevel,
      permissionReason: resolution.reason,
      profileName: resolution.profileName,
      profile,
      isDM: false,
      isBotMention: true,
      messageTs: tweetId,
      xMaxPostChars: this.settings.maxPostChars,
      xMaxThreadPosts: this.settings.maxThreadPosts,
      xAllowUrls: this.settings.allowUrlsInReplies,
    };

    const session = this.dbPath
      ? getOrCreateConversationSession({
          dbPath: this.dbPath,
          platform: "x",
          workspace,
          channelId: conversationId,
          channelName: "mentions",
          threadId: conversationId,
          userId: authorId,
          userName: authorDisplay,
          isDM: false,
          metadata: { source: "x-mention" },
        })
      : null;
    context.sessionId = session?.id;
    context.conversationKey = session?.conversation_key;

    const assistantName = this.deployment.identity?.assistant_name || "Assistant";
    const store = ({ platformMessageId, ...fields }) => {
      if (!this.dbPath) return;
      storeMessage({
        dbPath: this.dbPath,
        sessionId: session?.id,
        platform: "x",
        workspace,
        channelId: conversationId,
        channelName: "mentions",
        threadId: conversationId,
        channelType: "public",
        platformMessageId: platformMessageId ? String(platformMessageId) : null,
        ...fields,
      });
    };

    await this.syncParentContext({ item, store, usersById, tweetsById });

    const history = this.dbPath
      ? getThreadHistory({
          dbPath: this.dbPath,
          platform: "x",
          workspace,
          threadId: conversationId,
          limit: this.settings.historyLimit,
        }).map((row) => ({
          role: row.role === "assistant" ? "assistant" : "user",
          content: row.content,
          user_name: row.user_name,
          ts: row.timestamp,
        }))
      : [];

    store({
      userId: authorId,
      userName: authorDisplay,
      role: "user",
      content: rawText,
      metadata: { permissionLevel: resolution.permissionLevel, permissionReason: resolution.reason },
      platformMessageId: tweetId,
    });

    const isReply = Array.isArray(tweet.referenced_tweets) && tweet.referenced_tweets.some((r) => r?.type === "replied_to");
    const hasBotHistory = history.some((h) => h.role === "assistant");
    const explicitBotMention = !isReply || !hasBotHistory || hasExplicitBotMentionInReply(rawText, this.botUsername);

    if (this.settings.responseGate && !explicitBotMention) {
      const botId = String(this.botUserId || "assistant");
      const baseNow = this.now();
      let lastTs = 0;
      const nextUniqueTs = (rawTs) => {
        const parsed = parseHistoryTsMs(rawTs, baseNow);
        lastTs = parsed > lastTs ? parsed : lastTs + 1;
        return lastTs;
      };
      const threadMessages = history.map((row) => ({
        user: row.role === "assistant" ? botId : normalizeXSpeaker(row.user_name),
        text: row.role === "assistant" ? row.content : stripLeadingMentions(row.content, this.botUsername),
        ts: nextUniqueTs(row.ts),
      }));
      const currentMsg = {
        user: normalizeXSpeaker(authorDisplay),
        text: cleanedText,
        ts: nextUniqueTs(tweet.created_at),
      };
      threadMessages.push(currentMsg);
      const lastBotMessage = [...history].reverse().find((h) => h.role === "assistant")?.content || null;

      let decision = null;
      try {
        decision = await this.decide({
          newMessages: [currentMsg],
          lastBotMessage,
          threadMessages,
          botId,
          assistantName,
          ...(this.settings.threadWatchClassifierModel
            ? { modelId: this.settings.threadWatchClassifierModel }
            : {}),
        });
      } catch (err) {
        this.logger.warn?.(`[agents-gateway][x] response decision error conv=${conversationId}: ${err.message}`);
      }

      if (decision?.action === "stop") {
        this.muteConversation(conversationId, { by: authorDisplay, authorId, tweetId });
        this.logger.log?.(`[agents-gateway][x] thread muted by classifier conv=${conversationId} tweet=${tweetId}`);
        await this.relay?.relayOutbound(`x:mention:${conversationId}`, `(thread muted — ${decision.reason || "stop"})`, {
          recipient: authorUsername ? `@${authorUsername}` : authorId,
          label: "X mention",
        });
        return;
      }

      if (decision && !decision.respond) {
        this.logger.log?.(
          `[agents-gateway][x] response decision ignore ws=${workspace} conv=${conversationId} tweet=${tweetId} reason=${decision.reason || "ignored"}`,
        );
        await this.relay?.relayOutbound(
          `x:mention:${conversationId}`,
          `(no reply sent — ${decision.reason || "ignored"})`,
          { recipient: authorUsername ? `@${authorUsername}` : authorId, label: "X mention" },
        );
        return;
      }
    }

    // Admin-only skill messenger: non-admins always receive platformClient: null
    // so run_skill is structurally impossible for non-admins on X.
    const xMessenger = resolution.permissionLevel === "admin"
      ? createXMessenger(this, {
          isDM: false,
          conversationId,
          replyToTweetId: tweetId,
          authorId,
          authorUsername,
          authorDisplay,
          resolution,
          profile,
          session,
          store,
          assistantName,
        })
      : null;

    const result = await this.executeTurnWithTimeout({
      context,
      text: cleanedText,
      history,
      logLabel: `ws=${workspace} conv=${conversationId}`,
      platformClient: xMessenger,
    });
    if (!result || result.silent) return;

    const { cleanOutput, uploadPaths } = extractUploads(result?.text || "");
    await this.postMentionReply({
      text: cleanOutput,
      uploadPaths,
      conversationId,
      replyToTweetId: tweetId,
      authorId,
      authorUsername,
      resolution,
      profile,
      session,
      store,
      assistantName,
      turnResult: result,
    });
  }

  async runDmTurn(item) {
    const { workspace, workspaceLabel } = this.settings;
    const dmSettings = this.settings.dms;
    const { event, eventId, authorId, authorUsername, authorName, dmConversationId, resolution } = item;

    const guard = await this.checkBudgetAndDepth({ authorId, resolution, checkThreadDepth: false });
    if (!guard.allowed) {
      this.logger.log?.(
        `[agents-gateway][x] DM skipped ${guard.reason} sender=${authorId} conv=${dmConversationId} event=${eventId}`,
      );
      if (this.shouldRelayDm(resolution)) {
        await this.relay?.relayOutbound(`x:dm:${dmConversationId}`, `(no DM reply sent — ${guard.reason})`, {
          recipient: authorUsername ? `@${authorUsername}` : authorId,
          label: "X DM",
        });
      }
      return;
    }

    const rawText = String(event?.text || "").trim();
    if (!rawText) return;

    const profile = getProfileDefinition(this.deployment, resolution.profileName, resolution.permissionLevel);
    const authorDisplay = authorUsername
      ? (authorName && authorName !== authorUsername ? `${authorName} (@${authorUsername})` : `@${authorUsername}`)
      : authorId;

    const context = {
      platform: "x",
      workspace,
      workspaceLabel,
      channelType: "dm",
      channelVisibility: "dm",
      personId: resolution.personId,
      channelId: dmConversationId,
      channelName: "dm",
      threadId: dmConversationId,
      userId: authorId,
      userName: authorDisplay,
      userEmail: null,
      permissionLevel: resolution.permissionLevel,
      permissionReason: resolution.reason,
      profileName: resolution.profileName,
      profile,
      isDM: true,
      isBotMention: false,
      messageTs: eventId,
      xMaxPostChars: dmSettings.maxMessageChars,
      xMaxThreadPosts: dmSettings.maxMessagesPerReply,
      xAllowUrls: dmSettings.allowUrlsInReplies,
    };

    const session = this.dbPath
      ? getOrCreateConversationSession({
          dbPath: this.dbPath,
          platform: "x",
          workspace,
          channelId: dmConversationId,
          channelName: "dm",
          threadId: dmConversationId,
          userId: authorId,
          userName: authorDisplay,
          isDM: true,
          metadata: { source: "x-dm" },
        })
      : null;
    context.sessionId = session?.id;
    context.conversationKey = session?.conversation_key;

    const assistantName = this.deployment.identity?.assistant_name || "Assistant";
    const store = ({ platformMessageId, ...fields }) => {
      if (!this.dbPath) return;
      storeMessage({
        dbPath: this.dbPath,
        sessionId: session?.id,
        platform: "x",
        workspace,
        channelId: dmConversationId,
        channelName: "dm",
        threadId: dmConversationId,
        channelType: "dm",
        platformMessageId: platformMessageId ? `dm:${platformMessageId}` : null,
        ...fields,
      });
    };

    const history = this.dbPath
      ? getThreadHistory({
          dbPath: this.dbPath,
          platform: "x",
          workspace,
          threadId: dmConversationId,
          limit: this.settings.historyLimit,
        }).map((row) => ({
          role: row.role === "assistant" ? "assistant" : "user",
          content: row.content,
          user_name: row.user_name,
          ts: row.timestamp,
        }))
      : [];

    store({
      userId: authorId,
      userName: authorDisplay,
      role: "user",
      content: rawText,
      metadata: { permissionLevel: resolution.permissionLevel, permissionReason: resolution.reason },
      platformMessageId: eventId,
    });

    const xMessenger = resolution.permissionLevel === "admin"
      ? createXMessenger(this, {
          isDM: true,
          conversationId: dmConversationId,
          replyToTweetId: null,
          authorId,
          authorUsername,
          authorDisplay,
          resolution,
          profile,
          session,
          store,
          assistantName,
        })
      : null;

    const result = await this.executeTurnWithTimeout({
      context,
      text: rawText,
      history,
      logLabel: `DM ws=${workspace} conv=${dmConversationId}`,
      platformClient: xMessenger,
    });
    if (!result || result.silent) return;

    const { cleanOutput, uploadPaths } = extractUploads(result?.text || "");
    await this.postDmReply({
      text: cleanOutput,
      uploadPaths,
      dmConversationId,
      authorId,
      authorUsername,
      resolution,
      profile,
      session,
      store,
      assistantName,
      turnResult: result,
    });
  }
}
