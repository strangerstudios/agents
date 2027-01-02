import http from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { basename } from "node:path";
import { resolveEmberUserProfile, getProfileDefinition } from "../../config/resolve-profile.js";
import { handleTurn } from "../../runtime/turn-handler.js";
import { isDmAllowed } from "../../runtime/acl.js";
import { classifyErrorMessage, detectStopCommand } from "../../runtime/thread-utils.js";
import { readVerifiedUpload, screenUploadPaths, uploadDisplayName } from "../../runtime/upload-paths.js";
import { getOrCreateConversationSession, getWatchedThread, sqliteTimestamp, stopWatchingThread, storeMessage, trackSessionActivity } from "../../history/store.js";
import { getThreadHistory } from "../../history/messages.js";
import { buildAssistantTurnMetadata } from "../../history/tool-trace.js";
import { appendFooters, buildModelFooter, buildProgressLine, buildToolsFooter } from "../discord/status-formatter.js";
import { extractUploads } from "../discord/helpers.js";
import { parseEmberPayload, normalizeEmberMentionText, restoreEmberMentionFromHtml } from "./payload.js";
import { markdownToEmberHtml, splitEmberMarkdown } from "./markdown.js";
import { EmberPoster } from "./poster.js";
import { botIdFromKey, fetchEmberThread, isSystemMessage, keyFromMessagesPath, toThreadMessage } from "./thread.js";
import { EmberThreadWatcher } from "./watcher.js";
import { EmberRooms } from "./rooms.js";
import { processEmberFiles } from "./files.js";
import { adjacentFiles, selectFiles, settleFiles, FILE_HINT } from "./companion-files.js";
import {
  ALLOWED_PEER_MODEL_TIER_CAPS,
  buildPeerNote,
  countPriorBotTurnsSinceLastHuman,
  createPeerHandoffController,
  defuseBotMentions,
  formatPeerHandoffMessage,
  validateEmberId,
  validateEmberPeerHandoffProfile,
} from "./peer-handoff.js";
import { FILE_SAVE_PERMISSION_LEVELS, buildFileFailureNote, formatFilesBlock } from "../../runtime/file-intake.js";
import { SlackAmbientResponder, checkStaffMention, resolveAmbientConfig } from "../slack/ambient-replies.js";
import { registerMessenger, unregisterMessenger } from "../../services/reminders/messengers.js";
import { ackRemindersOnReply } from "../../services/reminders/store.js";

const DEFAULT_DM_REFUSAL = "Sorry, I don't reply to direct messages here. Please ask in a room.";
const TIMEOUT_NOTICE = "⚠️ That took longer than I'm allowed to run, so I stopped. Try a narrower request.";
const MAX_SEEN = 5000;
const KEY_WARN_INTERVAL_MS = 60 * 60_000;

function digest(value) {
  return createHash("sha256").update(String(value)).digest();
}

class BodyTooLarge extends Error {}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        // Keep draining so the 413 reaches the caller instead of a reset socket.
        if (!tooLarge) reject(new BodyTooLarge());
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res, status, body = "") {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(body);
}

/**
 * Ember webhook listener: Ember POSTs each @mention / DM of the bot to
 * /ember/<secret>. The webhook answers 204 at once (Ember gives up after 30s)
 * and the reply is posted later through the bot API at the delivery's
 * room.path, after the same handleTurn pipeline Slack and Discord use.
 */
export class EmberClient {
  constructor({ deployment, settings, logger = console, turnHandler = handleTurn, fetchImpl = fetch }) {
    this.deployment = deployment;
    this.settings = settings;
    this.logger = logger;
    this.turnHandler = turnHandler;
    this.fetchImpl = fetchImpl;
    this.server = null;
    this.secretDigest = digest(settings.secret);
    // messageId → expiry; Ember does not retry, but proxies and restarts can replay.
    this.seen = new Map();
    // roomId → { active, queue } so one room runs one turn at a time.
    this.rooms = new Map();
    this.idle = new Set();
    // The bot key from config, else learned from the first delivery (it is in every room.path).
    this.botKey = settings.botKey || null;
    // roomId → the key in that room's last webhook delivery. Ember gives a webhook a key of its own that
    // reads and posts in that room alone; reads fall back to it when Ember refuses the bot key (401),
    // as after Ember 0.8 replaced legacy direct keys while webhook posts kept working.
    this.roomKeys = new Map();
    this.keyWarnedAt = 0;
    this.roomNames = new Map(settings.rooms.map((room) => [room.id, room.name]));
    this.fileReader = new EmberRooms({ client: this, deployment, settings, logger });
    this.roomsReader = settings.rooms.length ? this.fileReader : null;
    this.ambient = null;
    this.notifyCooldowns = new Map();
    // Rooms another platform owns (webchat's site-chat room) → its delivery hook; this client doesn't answer there.
    this.claimedRooms = new Map();
    if (settings.peerHandoff?.enabled) {
      if (settings.botGuard === false) {
        throw new Error("Invalid platforms.ember config: peer_handoff.enabled cannot be combined with bot_guard: false");
      }
      validateEmberPeerHandoffProfile(deployment, settings.peerHandoff.profile);
      if (settings.peerHandoff.modelTierCap && !ALLOWED_PEER_MODEL_TIER_CAPS.has(settings.peerHandoff.modelTierCap)) {
        throw new Error(`Invalid platforms.ember.peer_handoff.model_tier_cap "${settings.peerHandoff.modelTierCap}": must be "base" or "mid"`);
      }
      for (const room of settings.peerHandoff.rooms || []) {
        validateEmberId(room, "platforms.ember.peer_handoff.rooms entry");
      }
      for (const sender of settings.peerHandoff.allowedBotSenders || []) {
        validateEmberId(sender, "platforms.ember.peer_handoff.allowed_bot_senders entry");
      }
      for (const peer of settings.peers || []) {
        validateEmberId(peer?.ember_user_id, `platforms.ember.peers[${peer?.slug || "?"}].ember_user_id`);
      }
    }
    this.peersById = new Map((settings.peers || []).map((peer) => [peer.ember_user_id, peer]));
    this.allowedBotSenderIds = new Set([
      ...(settings.peerHandoff?.allowedBotSenders || []),
      ...(settings.peers || []).map((peer) => peer.ember_user_id),
    ]);
    this.knownBotIds = new Set(this.allowedBotSenderIds);
    this.peerRoomWindows = new Map();
    this.watcher = settings.watchThreads ? new EmberThreadWatcher({ client: this, deployment, settings, logger }) : null;
  }

  get botId() {
    return botIdFromKey(this.botKey);
  }

  get dbPath() {
    return this.deployment.history?.db_path;
  }

  async start() {
    this.server = http.createServer((req, res) => {
      this.handleRequest(req, res).catch((err) => {
        this.logger.error?.(`[agents-gateway][ember] request failed: ${err.message}`);
        send(res, 500);
      });
    });
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.settings.port, this.settings.host, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    this.watcher?.start();
    this.roomsReader?.start();
    this.startAmbient();
    registerMessenger("ember", this.settings.workspace, this.messenger());
    this.logger.log?.(`[agents-gateway][ember] listening on ${this.settings.host}:${this.server.address().port} ws=${this.settings.workspace}`);
  }

  async stop() {
    this.watcher?.stop();
    this.roomsReader?.stop();
    this.ambient?.stop();
    unregisterMessenger("ember", this.settings.workspace);
    const server = this.server;
    this.server = null;
    if (server) await new Promise((resolve) => server.close(() => resolve()));
  }

  secretMatches(candidate) {
    return timingSafeEqual(digest(candidate), this.secretDigest);
  }

  async handleRequest(req, res) {
    const { pathname } = new URL(req.url || "/", "http://localhost");
    if (req.method === "GET" && pathname === "/health") return send(res, 200, "ok");
    const match = /^\/ember\/([^/]+)\/?$/.exec(pathname);
    if (!match || req.method !== "POST" || !this.secretMatches(match[1])) return send(res, 404);

    let raw;
    try {
      raw = await readBody(req, this.settings.maxBodyBytes);
    } catch (err) {
      return send(res, err instanceof BodyTooLarge ? 413 : 400);
    }
    let delivery;
    try {
      delivery = parseEmberPayload(JSON.parse(raw));
    } catch {
      delivery = null;
    }
    if (!delivery) return send(res, 400);

    // Empty 204: Ember posts nothing now; the real reply follows through the bot API.
    send(res, 204);
    const deliveredKey = keyFromMessagesPath(delivery.postPath);
    if (!this.botKey) {
      this.botKey = deliveredKey;
      // Ambient replies need the bot id, which comes from the key.
      if (this.botKey && !this.ambient) this.startAmbient();
    }
    // The secret proved Ember sent this; keep the room's key if it is this bot's.
    if (deliveredKey && botIdFromKey(deliveredKey) === this.botId) this.roomKeys.set(delivery.roomId, deliveredKey);
    if (delivery.roomName) this.roomNames.set(delivery.roomId, delivery.roomName);
    this.acceptDelivery(delivery);
  }

  /**
   * read(key) with the bot key, then with the room's webhook key when Ember answers 401. A refused bot
   * key is logged (hourly) since only a new key in the deployment's env fixes reads in other rooms.
   */
  async readWithKeys(roomId, read) {
    const keys = [...new Set([this.botKey, this.roomKeys.get(roomId)].filter(Boolean))];
    if (!keys.length) throw new Error("ember bot key not known yet");
    let lastError = null;
    for (const key of keys) {
      try {
        return await read(key);
      } catch (err) {
        if (!/\bHTTP 401\b/.test(err?.message || "")) throw err;
        lastError = err;
        if (key === this.botKey && Date.now() - this.keyWarnedAt > KEY_WARN_INTERVAL_MS) {
          this.keyWarnedAt = Date.now();
          this.logger.warn?.(`[agents-gateway][ember] bot key refused (HTTP 401) ws=${this.settings.workspace} bot=${this.botId}; copy the bot's key from Ember Admin > Chat bots into the deployment env${this.roomKeys.has(roomId) ? " (reading this room with its webhook key meanwhile)" : ""}`);
        }
      }
    }
    throw lastError;
  }

  /** Hand a room to another platform; this client stops answering in it and passes its deliveries to onDelivery. */
  claimRoom(roomId, onDelivery = null) {
    if (roomId) this.claimedRooms.set(String(roomId), typeof onDelivery === "function" ? onDelivery : null);
  }

  /** Queue a webhook delivery or a watched-thread message once per message id. */
  acceptDelivery(delivery) {
    if (this.claimedRooms.has(String(delivery.roomId))) {
      this.logger.log?.(`[agents-gateway][ember] delivery in claimed room handed off room=${delivery.roomId} message=${delivery.messageId}`);
      try {
        this.claimedRooms.get(String(delivery.roomId))?.(delivery);
      } catch (err) {
        this.logger.warn?.(`[agents-gateway][ember] claimed room hook failed: ${err.message}`);
      }
      return false;
    }
    if (this.isDuplicate(delivery.messageId)) {
      this.logger.log?.(`[agents-gateway][ember] duplicate delivery skipped room=${delivery.roomId} message=${delivery.messageId}`);
      return false;
    }
    if (!delivery.text) return false;
    this.enqueue(delivery);
    return true;
  }

  /** Whether a turn is running or queued in a room. */
  isRoomBusy(roomId) {
    return this.rooms.has(roomId);
  }

  roomName(roomId) {
    return this.roomNames.get(roomId) || null;
  }

  /** React to a message as the bot. */
  async boost(roomId, messageId, content) {
    if (!this.botKey) return;
    const poster = new EmberPoster({
      origin: this.settings.origin,
      postPath: `/rooms/${encodeURIComponent(roomId)}/${encodeURIComponent(this.botKey)}/messages`,
      fetchImpl: this.fetchImpl,
    });
    await poster.boost(messageId, content);
  }

  /**
   * Read the thread live, as Slack's fetchThreadHistory does, and return it as the turn's history: the
   * thread starter first, then replies, without the message being answered, with edits and real times.
   * history is null when there is no thread to read (a DM, or Ember has none yet), so the caller falls
   * back to stored history; threadSyncFailed says an existing thread couldn't be read.
   */
  async syncThread({ delivery, limit = 30 }) {
    const empty = { messages: [], selfMessage: null, history: null, threadSyncFailed: false };
    if (!delivery.threadParentId) return empty;
    let messages;
    try {
      messages = await this.readWithKeys(delivery.roomId, (key) => fetchEmberThread({ origin: this.settings.origin, roomId: delivery.roomId, key, parentId: delivery.threadParentId, fetchImpl: this.fetchImpl }));
    } catch (err) {
      this.logger.warn?.(`[agents-gateway][ember] thread sync failed room=${delivery.roomId}: ${err.message}`);
      // A top-level mention's thread is new and has nothing earlier to miss.
      return { ...empty, threadSyncFailed: delivery.threadParentId !== delivery.messageId };
    }
    // An existing thread must come back with its parent: a 404, an empty or malformed answer, or one
    // without the parent means its earlier messages are missing.
    const existing = delivery.threadParentId !== delivery.messageId;
    const parentMissing = existing && !(messages || []).some((m) => m.id === delivery.threadParentId);
    if (!messages) return { ...empty, threadSyncFailed: parentMissing };
    let selfMessage = null;
    const history = [];
    for (const message of messages) {
      const fromSelf = message.user === this.botId;
      if (message.id === delivery.messageId) {
        selfMessage = message;
        continue;
      }
      if (!message.plain || isSystemMessage(message)) continue;
      const timestamp = sqliteTimestamp(message.ts);
      const starter = message.id === delivery.threadParentId;
      history.push({
        role: fromSelf ? "assistant" : "user",
        content: message.plain,
        user_name: fromSelf ? "Assistant" : message.userName,
        ts: message.id,
        timestamp,
        thread_starter: starter,
      });
    }
    // Ember lists the parent first; keep it first and within the limit whatever else is cut.
    const starterIndex = history.findIndex((m) => m.thread_starter);
    const starter = starterIndex >= 0 ? history.splice(starterIndex, 1) : [];
    const room = Math.max(0, limit - starter.length);
    // slice(-0) would be the whole list, so an empty tail is spelled out.
    const kept = [...starter, ...(room ? history.slice(-room) : [])];
    return { messages, selfMessage, history: kept, threadSyncFailed: parentMissing };
  }

  /** Read both streams while Ember finishes posting the composer's separate uploads. */
  async collectTurnFiles(delivery, settleOptions = {}) {
    // An older thread's starter sits outside the latest room page. Its neighbours never change,
    // so they are fetched once rather than on every settle poll.
    let starterPages = null;
    const read = async () => {
      const readRoom = async () => {
        if (!this.botKey) return [];
        try {
          const page = await this.fileReader.page(delivery.roomId);
          return page.messages.map(toThreadMessage);
        } catch (err) {
          this.logger.warn?.(`[agents-gateway][ember] companion room read failed room=${delivery.roomId}: ${err.message}`);
          return [];
        }
      };
      const [synced, roomMessages] = await Promise.all([
        this.syncThread({ delivery, limit: this.settings.historyLimit }), readRoom(),
      ]);
      let room = roomMessages;
      const thread = synced.messages || [];
      const anchor = thread.find((m) => m.id === delivery.messageId)
        || room.find((m) => m.id === delivery.messageId);
      const starter = thread.find((m) => m.id === delivery.threadParentId)
        || room.find((m) => m.id === delivery.threadParentId);
      if (starter && room.length && room.every((m) => m.ts > starter.ts)) {
        starterPages ??= Promise.all([
          this.fileReader.page(delivery.roomId, { before: starter.id }),
          this.fileReader.page(delivery.roomId, { after: starter.id }),
        ]).then((pages) => pages.flatMap((page) => page.messages.map(toThreadMessage)), (err) => {
          this.logger.warn?.(`[agents-gateway][ember] starter files read failed room=${delivery.roomId}: ${err.message}`);
          return [];
        });
        room = [...await starterPages, ...room];
      }
      const options = { botId: this.botId };
      const current = [...adjacentFiles(thread, anchor, options), ...adjacentFiles(room, anchor, options)];
      const files = [...adjacentFiles(room, starter, options),
        ...(starter?.rawAttachment ? [starter] : []), ...current];
      return { synced, files, anchor, anchorTs: anchor?.ts, companion: current.some((m) => m.ts >= anchor.ts) };
    };
    const own = [delivery.rawAttachment, ...(delivery.rawAttachments || [])].filter(Boolean);
    const result = own.length || !this.botKey ? await read() : await settleFiles(read, {
      initialMs: this.settings.fileSettleInitialMs,
      maxMs: this.settings.fileSettleMaxMs,
      pollMs: this.settings.fileSettlePollMs,
      hint: FILE_HINT.test(delivery.text),
      ...settleOptions,
    });
    return {
      ...result.synced,
      selfMessage: result.synced.selfMessage || result.anchor || null,
      attachments: selectFiles(result.files, own, this.settings.origin, 4, result.anchorTs),
    };
  }

  isDuplicate(messageId, now = Date.now()) {
    for (const [id, expiry] of this.seen) {
      if (expiry > now && this.seen.size <= MAX_SEEN) break;
      this.seen.delete(id);
    }
    if (this.seen.has(messageId)) return true;
    this.seen.set(messageId, now + this.settings.dedupeTtlMs);
    return false;
  }

  enqueue(delivery) {
    let state = this.rooms.get(delivery.roomId);
    if (!state) {
      state = { active: null, queue: [] };
      this.rooms.set(delivery.roomId, state);
    }
    if (state.queue.length >= this.settings.maxQueuePerRoom) {
      this.logger.warn?.(`[agents-gateway][ember] room queue full, dropping room=${delivery.roomId} message=${delivery.messageId}`);
      return;
    }
    state.queue.push(delivery);
    this.pump(delivery.roomId);
  }

  pump(roomId) {
    const state = this.rooms.get(roomId);
    if (!state || state.active || !state.queue.length) return;
    const delivery = state.queue.shift();
    state.active = this.runTurn(delivery)
      .catch((err) => this.logger.error?.(`[agents-gateway][ember] turn crashed room=${roomId}: ${err.stack || err.message}`))
      .finally(() => {
        state.active = null;
        if (!state.queue.length) {
          this.rooms.delete(roomId);
          for (const resolve of this.idle) resolve();
          this.idle.clear();
        }
        this.pump(roomId);
      });
  }

  /** Resolves once no room has a turn running or queued (tests). */
  whenIdle() {
    if (!this.rooms.size) return Promise.resolve();
    return new Promise((resolve) => this.idle.add(() => (this.rooms.size ? this.whenIdle().then(resolve) : resolve())));
  }

  posterFor(delivery) {
    return new EmberPoster({
      origin: this.settings.origin,
      postPath: delivery.postPath,
      threadParentId: delivery.threadParentId,
      fetchImpl: this.fetchImpl,
    });
  }

  async postMarkdown(poster, markdown) {
    let firstId = null;
    for (const chunk of splitEmberMarkdown(markdown)) {
      const id = await poster.post(markdownToEmberHtml(chunk));
      firstId ||= id;
    }
    return firstId;
  }

  posterForRoom(roomId, threadParentId = null) {
    return new EmberPoster({
      origin: this.settings.origin,
      postPath: `/rooms/${encodeURIComponent(roomId)}/${encodeURIComponent(this.botKey)}/messages`,
      threadParentId,
      fetchImpl: this.fetchImpl,
    });
  }

  posterForNotify(roomId) {
    const targetOrigin = this.settings.notifyOrigin || this.settings.origin;
    const crossOrigin = targetOrigin !== this.settings.origin;
    const targetBotKey = crossOrigin ? this.settings.notifyBotKey : (this.settings.notifyBotKey || this.botKey);
    if (!targetBotKey) return null;
    return new EmberPoster({
      origin: targetOrigin,
      postPath: `/rooms/${encodeURIComponent(roomId)}/${encodeURIComponent(targetBotKey)}/messages`,
      threadParentId: null,
      fetchImpl: this.fetchImpl,
    });
  }

  /**
   * Unanswered member questions in configured rooms (acl.workspaces.<ws>.ambient_replies),
   * through the Slack responder and a Slack-shaped view of the Ember rooms.
   */
  startAmbient() {
    if (!this.roomsReader || !this.botId || !resolveAmbientConfig(this.deployment, this.settings.workspace)) return;
    this.ambient = new SlackAmbientResponder({
      deployment: this.deployment,
      workspace: this.settings.workspace,
      client: this.roomsReader.slackShim(),
      botUserId: this.botId,
      logger: this.logger,
      resolveProfile: (deployment, user, options) => resolveEmberUserProfile(deployment, { id: user.id }, options),
      onReply: ({ channel, group, text, replyNote }) => this.acceptDelivery({
        userId: group.head.user,
        userName: this.roomsReader.people.get(group.head.user)?.name || "Ember user",
        roomId: channel.id,
        roomName: channel.name,
        isDM: false,
        messageId: group.head.id,
        text,
        threadParentId: null,
        postPath: `/rooms/${encodeURIComponent(channel.id)}/${encodeURIComponent(this.botKey)}/messages`,
        source: "ambient",
        ambientNote: replyNote,
        rawAttachments: group.messages.flatMap((m) => m.files || []).slice(-3),
      }),
    });
    this.ambient.start();
  }

  /**
   * Slack-shaped messenger so reminders can post back into Ember rooms and DMs.
   * thread_ts is the gateway's Ember thread id: "<room>" or "<room>:<parent>".
   */
  messenger() {
    const post = async ({ channel, thread_ts, text }) => {
      if (!this.botKey) throw new Error("ember bot key not known yet");
      const parent = thread_ts && String(thread_ts).includes(":") ? String(thread_ts).split(":")[1] : null;
      const id = await this.postMarkdown(this.posterForRoom(channel, parent), text);
      // A reminder in a room thread: watch it so the owner's reply there is seen.
      if (parent && this.roomNames.has(channel)) this.watcher?.register({ roomId: channel, parentId: parent, botMessageId: id });
      return { ok: true, ts: id, channel };
    };
    return {
      chat: { postMessage: post },
      reactions: { async add() { return { ok: true }; }, async remove() { return { ok: true }; } },
      users: { async info({ user }) { return { user: { id: user, name: user, real_name: user, profile: { email: null }, is_bot: false } }; } },
    };
  }

  /** Refused-DM / non-admin-DM notice to the configured room, at most once per person per 5 minutes. */
  async notifyAdmin(delivery, { refused = false } = {}) {
    const { notifyRoom, dmRefusedNotify, dmAdminNotify } = this.settings;
    if (!notifyRoom || !(refused ? dmRefusedNotify : dmAdminNotify)) return;
    const poster = this.posterForNotify(notifyRoom);
    if (!poster) return;
    const last = this.notifyCooldowns.get(delivery.userId) || 0;
    if (Date.now() - last < 5 * 60_000) return;
    this.notifyCooldowns.set(delivery.userId, Date.now());
    // Defuse `<@id>` so a DM can't make the notice mention someone.
    const defuse = (text) => String(text || "").replace(/<@/g, "<\u200B@");
    const preview = defuse(String(delivery.text || "").slice(0, 300)).replace(/\n/g, "\n> ");
    const label = refused ? "⛔ Refused DM" : "📨 Non-admin DM";
    try {
      await this.postMarkdown(poster, `${label} from **${defuse(delivery.userName)}** (\`${delivery.userId}\`) in ${this.settings.workspaceLabel}:\n> ${preview}`);
    } catch (err) {
      this.logger.warn?.(`[agents-gateway][ember] admin notice failed: ${err.message}`);
    }
  }

  /** A stop request in a watched thread ends the watch with ✌️ and no model turn. */
  async handleThreadStop(delivery) {
    if (delivery.isDM || !delivery.threadParentId || !this.dbPath) return false;
    if (!detectStopCommand(delivery.text, this.deployment.identity?.assistant_name || "Assistant")) return false;
    const watched = getWatchedThread({ dbPath: this.dbPath, threadTs: delivery.threadParentId, channelId: delivery.roomId });
    if (!watched || watched.status !== "active") return false;
    stopWatchingThread({ dbPath: this.dbPath, threadTs: delivery.threadParentId, channelId: delivery.roomId });
    this.logger.log?.(`[agents-gateway][ember] watch stopped by mention ws=${this.settings.workspace} room=${delivery.roomId} thread=${delivery.threadParentId}`);
    const poster = this.botKey ? this.posterForRoom(delivery.roomId) : null;
    if (poster) await poster.boost(delivery.messageId, "✌️").catch(() => null);
    return true;
  }

  isPeerHandoffRoom(roomId) {
    if (!this.settings.peerHandoff?.enabled) return false;
    const rooms = this.settings.peerHandoff.rooms || [];
    const id = String(roomId || "").trim();
    return Boolean(id && rooms.includes(id));
  }

  isSelfSender(userId) {
    return Boolean(this.botId && userId !== undefined && userId !== null && String(userId) === String(this.botId));
  }

  isKnownBotSender(delivery) {
    if (!delivery?.userId) return false;
    if (delivery.senderIsBot === true) return true;
    const id = String(delivery.userId);
    if (this.isSelfSender(id)) return true;
    if (this.knownBotIds.has(id)) return true;
    return this.fileReader.people.get(id)?.isBot === true;
  }

  isAllowedPeerDelivery(delivery) {
    if (delivery.isDM) return false;
    if (!this.settings.peerHandoff?.enabled) return false;
    if (!this.isPeerHandoffRoom(delivery.roomId)) return false;
    const id = String(delivery.userId || "");
    if (!id || this.isSelfSender(id)) return false;
    return this.allowedBotSenderIds.has(id);
  }

  buildPeerTrigger(delivery) {
    const id = String(delivery.userId);
    const peer = this.peersById.get(id);
    return {
      fromId: id,
      fromSlug: peer?.slug || null,
      fromName: peer?.name || delivery.userName || "Peer bot",
      modelTierCap: this.settings.peerHandoff?.modelTierCap || "mid",
    };
  }

  resolvePeerBotProfile() {
    const profileName = this.settings.peerHandoff.profile;
    return { permissionLevel: profileName, profileName, reason: "peer_bot", personId: null };
  }

  takePeerRoomSlot(roomId, now = Date.now()) {
    const { cooldownMs, maxPerWindow } = this.settings.peerHandoff;
    const cutoff = now - cooldownMs;
    const recent = (this.peerRoomWindows.get(roomId) || []).filter((ts) => ts > cutoff);
    if (recent.length >= maxPerWindow) {
      this.peerRoomWindows.set(roomId, recent);
      return false;
    }
    recent.push(now);
    this.peerRoomWindows.set(roomId, recent);
    return true;
  }

  eligiblePeersForTurn() {
    return (this.settings.peers || []).filter((peer) => !this.isSelfSender(peer.ember_user_id));
  }

  botIdsToDefuse(syncedMessages = []) {
    const ids = new Set(this.knownBotIds);
    if (this.botId) ids.add(String(this.botId));
    for (const [id, info] of this.fileReader.people.entries()) {
      if (info?.isBot) ids.add(String(id));
    }
    for (const msg of syncedMessages || []) {
      if (msg?.bot_id) ids.add(String(msg.bot_id));
    }
    return ids;
  }

  async runTurn(delivery) {
    const { workspace } = this.settings;
    // Only a person's own top-level @mention goes through the staff mention check.
    const topLevelMention = !delivery.isDM && !delivery.threadParentId && !delivery.source;
    // A top-level @mention in a room is answered in a thread on that message, as in Slack; DMs answer inline.
    if (!delivery.isDM && !delivery.threadParentId && this.settings.threadReplies) {
      delivery = { ...delivery, threadParentId: delivery.messageId };
    }

    const botGuard = this.settings.botGuard !== false;
    if (this.isSelfSender(delivery.userId)) {
      this.logger.log?.(`[agents-gateway][ember] self delivery dropped ws=${workspace} room=${delivery.roomId} message=${delivery.messageId}`);
      return;
    }
    if (this.isKnownBotSender(delivery)) {
      if (this.isAllowedPeerDelivery(delivery)) {
        delivery = { ...delivery, peerTrigger: this.buildPeerTrigger(delivery) };
      } else if (botGuard) {
        const kind = delivery.isDM ? "bot DM" : "bot delivery";
        this.logger.log?.(`[agents-gateway][ember] ${kind} dropped (default-deny) ws=${workspace} room=${delivery.roomId} user=${delivery.userId} message=${delivery.messageId}`);
        return;
      }
    }

    const poster = this.posterFor(delivery);
    let resolution = delivery.peerTrigger
      ? this.resolvePeerBotProfile()
      : resolveEmberUserProfile(this.deployment, { id: delivery.userId }, { workspace });

    if (!delivery.peerTrigger) {
      if (delivery.isDM && !isDmAllowed(this.deployment, workspace, resolution)) {
        this.logger.log?.(`[agents-gateway][ember] DM refused ws=${workspace} user=${delivery.userId} profile=${resolution.profileName}`);
        const refusal = this.deployment.acl?.workspaces?.[workspace]?.dms?.refusal_message || DEFAULT_DM_REFUSAL;
        await this.postMarkdown(poster, refusal).catch((err) => this.logger.warn?.(`[agents-gateway][ember] DM refusal failed: ${err.message}`));
        await this.notifyAdmin(delivery, { refused: true });
        return;
      }
      // Run fast human-turn exits before collectTurnFiles so stop/staff-mention checks don't wait on file settle.
      if (await this.handleThreadStop(delivery)) return;
      if (this.dbPath) ackRemindersOnReply({ dbPath: this.dbPath, platform: "ember", channelId: delivery.roomId, userId: delivery.userId });

      const ambientConfig = topLevelMention ? resolveAmbientConfig(this.deployment, workspace) : null;
      if (ambientConfig?.staffMentionCheck) {
        let verdict = null;
        try {
          verdict = await checkStaffMention({
            config: ambientConfig,
            person: { userId: delivery.userId, profileName: resolution.profileName, permissionLevel: resolution.permissionLevel },
            atMs: Date.now(),
            text: delivery.text,
            userName: delivery.userName,
            channelName: delivery.roomName,
            assistantName: this.deployment.identity?.assistant_name || "Assistant",
          });
        } catch (err) {
          this.logger.warn?.(`[mention-check] failed ws=${workspace} room=${delivery.roomId}: ${err.message}`);
        }
        if (verdict && verdict.reply === false) {
          this.logger.log?.(`[mention-check] quiet ws=${workspace} room=${delivery.roomId} message=${delivery.messageId} reason=${JSON.stringify(verdict.reason || "")}`);
          return;
        }
      }
    }

    const synced = await this.collectTurnFiles(delivery);
    if (!delivery.peerTrigger && synced.selfMessage?.bot_id) {
      this.fileReader.people.set(String(delivery.userId), {
        name: synced.selfMessage.userName || delivery.userName,
        isBot: true,
      });
      if (this.isAllowedPeerDelivery(delivery)) {
        delivery = { ...delivery, peerTrigger: this.buildPeerTrigger(delivery) };
        resolution = this.resolvePeerBotProfile();
      } else if (botGuard) {
        const kind = delivery.isDM ? "bot DM" : "bot delivery";
        this.logger.log?.(`[agents-gateway][ember] ${kind} dropped (sync default-deny) ws=${workspace} room=${delivery.roomId} user=${delivery.userId} message=${delivery.messageId}`);
        return;
      }
    }

    if (delivery.peerTrigger) {
      if (synced.threadSyncFailed) {
        this.logger.warn?.(`[agents-gateway][ember] peer turn dropped (thread sync failed) ws=${workspace} room=${delivery.roomId} thread=${delivery.threadParentId} user=${delivery.userId}`);
        return;
      }
      const priorBotTurns = countPriorBotTurnsSinceLastHuman(synced.messages, {
        deliveryMessageId: delivery.messageId,
        triggerUserId: delivery.userId,
        selfBotId: this.botId,
        isBot: (m) => Boolean(m?.bot_id) || this.isSelfSender(m?.user) || this.knownBotIds.has(String(m?.user || "")),
        isSystem: isSystemMessage,
      });
      if (priorBotTurns >= this.settings.peerHandoff.maxBotTurnsPerThread) {
        this.logger.log?.(`[agents-gateway][ember] peer turn dropped (thread bot-turn cap ${priorBotTurns}/${this.settings.peerHandoff.maxBotTurnsPerThread}) ws=${workspace} room=${delivery.roomId} thread=${delivery.threadParentId} user=${delivery.userId}`);
        return;
      }
      if (!this.takePeerRoomSlot(delivery.roomId)) {
        this.logger.log?.(`[agents-gateway][ember] peer turn dropped (room rate limit) ws=${workspace} room=${delivery.roomId} user=${delivery.userId}`);
        return;
      }
    } else {
      if (delivery.isDM && resolution.permissionLevel !== "admin") await this.notifyAdmin(delivery);
    }

    // 👀 on the message while the turn runs, as Slack's eyes reaction.
    let ackBoostId = null;
    const ackPoster = this.settings.ackBoost && this.botKey ? this.posterForRoom(delivery.roomId) : null;
    if (ackPoster) ackBoostId = await ackPoster.boost(delivery.messageId, this.settings.ackBoost).catch(() => null);
    try {
      await this.runAnswer(delivery, { poster, resolution, synced });
    } finally {
      if (ackBoostId) await ackPoster.unboost(delivery.messageId, ackBoostId).catch(() => {});
    }
  }

  async runAnswer(delivery, { poster, resolution, synced = null }) {
    const { workspace, workspaceLabel } = this.settings;

    const profile = delivery.peerTrigger
      ? this.deployment.profiles?.named?.[resolution.profileName] || null
      : getProfileDefinition(this.deployment, resolution.profileName, resolution.permissionLevel);
    const channelId = delivery.roomId;
    // Top-level room/DM messages share the room's timeline; a thread is keyed by room + parent.
    const threadId = delivery.threadParentId ? `${delivery.roomId}:${delivery.threadParentId}` : delivery.roomId;
    const channelName = delivery.roomName || "dm";
    const channelType = delivery.isDM ? "dm" : "public";
    const context = {
      platform: "ember",
      workspace,
      workspaceLabel,
      channelType: delivery.isDM ? "dm" : "channel",
      // Ember does not say whether a room is open or closed, so rooms take the public rules.
      channelVisibility: delivery.isDM ? "dm" : "public",
      personId: resolution.personId,
      channelId,
      channelName,
      threadId,
      // An existing thread; a top-level mention only opens one (its own message is the parent).
      isThread: Boolean(!delivery.isDM && delivery.threadParentId && delivery.threadParentId !== delivery.messageId),
      userId: delivery.userId,
      userName: delivery.userName,
      userEmail: null,
      permissionLevel: resolution.permissionLevel,
      permissionReason: resolution.reason,
      profileName: resolution.profileName,
      profile,
      isDM: delivery.isDM,
      isBotMention: !delivery.isDM && !delivery.source,
      messageTs: delivery.messageId,
      ...(delivery.ambientNote ? { ambientNote: delivery.ambientNote } : {}),
      ...(delivery.peerTrigger ? { peerTrigger: delivery.peerTrigger, peerNote: buildPeerNote(delivery.peerTrigger) } : {}),
    };

    // isDM:false keys the session per room + thread (a DM key would be per user).
    const session = this.dbPath ? getOrCreateConversationSession({
      dbPath: this.dbPath,
      platform: "ember",
      workspace,
      channelId,
      channelName,
      threadId,
      userId: delivery.userId,
      userName: delivery.userName,
      isDM: false,
      metadata: { source: "ember-message" },
    }) : null;
    context.sessionId = session?.id;
    context.conversationKey = session?.conversation_key;

    const assistantName = this.deployment.identity?.assistant_name || "Assistant";

    // Message ids are namespaced by room so the platform-wide unique index never drops a row.
    const store = ({ platformMessageId, ...fields }) => {
      if (!this.dbPath) return;
      storeMessage({
        dbPath: this.dbPath, sessionId: session?.id, platform: "ember", workspace, channelId, channelName, threadId, channelType,
        platformMessageId: platformMessageId ? `${channelId}:${platformMessageId}` : null,
        ...fields,
      });
    };
    synced = synced || await this.collectTurnFiles(delivery);
    const { attachments, selfMessage = null, history: liveHistory = null } = synced;
    for (const message of synced.messages || []) {
      if (message.id !== delivery.messageId && message.user !== this.botId && message.plain && !isSystemMessage(message)) {
        store({ userId: message.user, userName: message.userName, role: "user", content: message.plain, metadata: { threadSync: true }, platformMessageId: message.id, timestamp: sqliteTimestamp(message.ts), refresh: true });
      }
    }
    if (synced.threadSyncFailed) context.threadSyncFailed = true;
    const effectiveMentions = selfMessage?.mentions?.length ? selfMessage.mentions : (delivery.mentions || []);
    let userText = delivery.text;
    let selfMentionStripped = false;
    if (!delivery.isDM && !delivery.source && delivery.plainBody !== false) {
      if (selfMessage?.plain) {
        userText = normalizeEmberMentionText(selfMessage.plain, { botId: this.botId, botName: assistantName, mentions: effectiveMentions });
      } else if (delivery.rawHtml) {
        ({ text: userText, selfMentionStripped } = restoreEmberMentionFromHtml({ plain: delivery.text, html: delivery.rawHtml, botId: this.botId, botName: assistantName }));
      }
    }
    const mentionsOther = Boolean(!delivery.isDM && !delivery.source && this.botId && effectiveMentions.some((id) => id !== this.botId));
    context.mentionsOther = mentionsOther;
    if (selfMentionStripped) context.selfMentionStripped = true;

    const canTagPeer = !delivery.isDM
      && !delivery.source
      && !delivery.peerTrigger
      && this.isPeerHandoffRoom(delivery.roomId);
    const eligiblePeers = canTagPeer ? this.eligiblePeersForTurn() : [];
    const handoffController = eligiblePeers.length
      ? createPeerHandoffController({ peers: eligiblePeers, effectiveMentions })
      : null;
    if (handoffController) {
      context.peerRoster = eligiblePeers;
      context.onTagPeer = (args) => handoffController.queue(args);
    }
    const defuseIds = this.settings.botGuard !== false ? this.botIdsToDefuse(synced.messages) : new Set();

    let turnText = userText;
    let images = [];
    if (attachments.length) {
      try {
        const result = await processEmberFiles({
          files: attachments,
          workspace,
          threadId,
          saveAllowed: !delivery.peerTrigger && (FILE_SAVE_PERMISSION_LEVELS.has(resolution.permissionLevel) || profile?.can_read_files === true),
          downscaleFactor: this.deployment.images?.downscale_factor,
        });
        images = result.images || [];
        const block = formatFilesBlock(result);
        // A file-only message arrives as "(shared a file: name)"; the files block replaces that.
        const fileOnly = Boolean(delivery.rawAttachment) && !delivery.plainBody;
        if (fileOnly) turnText = block || (images.length ? `(${delivery.userName} shared an image — see image input)` : turnText);
        else if (block) turnText = `${turnText}\n\n${block}`;
        this.logger.log?.(`[agents-gateway][ember] files room=${channelId} attached=${attachments.length} images=${images.length}`);
      } catch (err) {
        this.logger.warn?.(`[agents-gateway][ember] file processing failed room=${channelId}: ${err.message}`);
        turnText = `${turnText}\n\n${buildFileFailureNote(attachments.length)}`;
      }
    }
    // The live thread when Ember gave one; stored history for DMs, new threads and failed reads.
    const history = liveHistory?.length ? liveHistory : (this.dbPath
      ? getThreadHistory({ dbPath: this.dbPath, platform: "ember", workspace, threadId, limit: this.settings.historyLimit })
        .map((row) => ({ role: row.role === "assistant" ? "assistant" : "user", content: row.content, user_name: row.user_name, ts: row.timestamp, timestamp: row.timestamp, thread_starter: row.thread_starter }))
      : []);
    store({
      userId: delivery.userId,
      userName: delivery.userName,
      role: "user",
      content: userText,
      metadata: { permissionLevel: resolution.permissionLevel, permissionReason: resolution.reason },
      platformMessageId: delivery.messageId,
      timestamp: sqliteTimestamp(selfMessage?.ts),
    });

    const toolEvents = [];
    let placeholderId = null;
    let finished = false;
    let progressChain = Promise.resolve();
    let lastProgressAt = 0;
    let progressTimer = null;
    if (!context.mentionsOther && !delivery.peerTrigger) {
      try {
        placeholderId = await poster.post(markdownToEmberHtml(buildProgressLine(toolEvents)));
      } catch (err) {
        this.logger.warn?.(`[agents-gateway][ember] placeholder failed room=${channelId}: ${err.message}`);
      }
    }
    const flushProgress = () => {
      progressTimer = null;
      if (finished || !placeholderId) return;
      lastProgressAt = Date.now();
      const id = placeholderId;
      const html = markdownToEmberHtml(buildProgressLine(toolEvents));
      progressChain = progressChain.then(() => poster.edit(id, html)).catch(() => {});
    };
    const onToolEvent = async (event) => {
      toolEvents.push(event);
      if (finished || !placeholderId || progressTimer) return;
      const wait = Math.max(0, this.settings.progressEditMs - (Date.now() - lastProgressAt));
      progressTimer = setTimeout(flushProgress, wait);
      progressTimer.unref?.();
    };
    const settleProgress = async () => {
      finished = true;
      if (progressTimer) clearTimeout(progressTimer);
      progressTimer = null;
      await progressChain;
    };
    // The current placeholder becomes a standing interim reply; a fresh one carries on.
    const onInterim = async (interimText) => {
      await settleProgress();
      const html = markdownToEmberHtml(defuseBotMentions(interimText, defuseIds));
      let interimId = placeholderId;
      try {
        if (placeholderId) await poster.edit(placeholderId, html);
        else interimId = await poster.post(html);
      } catch {}
      toolEvents.length = 0;
      finished = false;
      if (!delivery.peerTrigger) {
        try {
          placeholderId = await poster.post(markdownToEmberHtml(buildProgressLine(toolEvents)));
        } catch {
          placeholderId = null;
        }
      } else {
        placeholderId = null;
      }
      store({ userId: "assistant", userName: assistantName, role: "assistant", content: interimText, metadata: { interim: true }, platformMessageId: interimId });
    };

    // Replace the placeholder with the first chunk, post the rest after it.
    const deliver = async (markdown) => {
      await settleProgress();
      const chunks = splitEmberMarkdown(defuseBotMentions(markdown, defuseIds));
      let firstId = null;
      for (const [index, chunk] of chunks.entries()) {
        const html = markdownToEmberHtml(chunk);
        if (index === 0 && placeholderId) {
          try {
            await poster.edit(placeholderId, html);
            firstId = placeholderId;
            continue;
          } catch {}
        }
        const id = await poster.post(html);
        firstId ||= id;
      }
      return firstId;
    };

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
          text: turnText,
          userText,
          images,
          history,
          onToolEvent,
          onInterim,
          abortSignal: controller.signal,
        }),
        timedOut,
      ]);
    } catch (err) {
      this.logger.error?.(`[agents-gateway][ember] handleTurn failed ws=${workspace} room=${channelId}: ${err.stack || err.message}`);
      await deliver(`⚠️ ${classifyErrorMessage(err)}`).catch(() => {});
      return;
    } finally {
      clearTimeout(timer);
    }

    if (result?.timedOut) {
      this.logger.error?.(`[agents-gateway][ember] turn timed out ws=${workspace} room=${channelId} after ${this.settings.turnTimeoutMs}ms`);
      await deliver(TIMEOUT_NOTICE).catch(() => {});
      return;
    }

    if (result?.silent) {
      await settleProgress();
      if (placeholderId) await poster.remove(placeholderId).catch(() => {});
      return;
    }

    const { cleanOutput, uploadPaths } = extractUploads(result?.text || "");
    const notes = [];
    const uploadable = [];
    if (uploadPaths.length) {
      if (!delivery.peerTrigger && (resolution.permissionLevel === "admin" || profile?.can_upload_files === true)) {
        const { valid, missing, denied } = screenUploadPaths(uploadPaths, { allowedRoots: this.deployment.uploads?.allowed_roots });
        uploadable.push(...valid);
        for (const { path } of denied) notes.push(`_Attachment skipped: \`${basename(path)}\` is not in an allowed upload location._`);
        for (const path of missing) notes.push(`_Attachment failed: \`${basename(path)}\` was referenced but doesn't exist on disk._`);
      } else {
        this.logger.log?.(`[agents-gateway][ember] upload skipped for non-elevated requester: ${uploadPaths.length} path(s)`);
      }
    }
    const adminFooter = result?.adminFooter
      ? (result.adminFooter.startsWith("-# ") ? result.adminFooter : `-# ${result.adminFooter}`)
      : (result?.showModelFooter === false ? "" : buildModelFooter(result || {}));
    const body = [cleanOutput, ...notes].filter(Boolean).join("\n\n");
    const responseText = appendFooters(body, buildToolsFooter(result?.toolsUsed), adminFooter);

    let firstReplyId = null;
    let incomplete = false;
    try {
      firstReplyId = await deliver(responseText || "_(no reply)_");
    } catch (err) {
      incomplete = true;
      this.logger.error?.(`[agents-gateway][ember] reply delivery failed ws=${workspace} room=${channelId}: ${err.message}`);
    }
    for (const path of uploadable) {
      try {
        // One file in memory at a time, read from a verified fd (see openVerifiedUpload).
        await poster.upload(path, { data: readVerifiedUpload(path), name: uploadDisplayName(path) });
      } catch (err) {
        this.logger.error?.(`[agents-gateway][ember] upload failed room=${channelId} file=${basename(path)}: ${err.message}`);
      }
    }

    this.logger.log?.(
      `[agents-gateway] ember reply ws=${workspace} room=${channelId} session=${session?.id || "-"} model=${result?.model} tier=${result?.tier || "fixed"} reason=${result?.reason}`,
    );
    store({
      userId: "assistant",
      userName: assistantName,
      role: "assistant",
      content: responseText,
      metadata: buildAssistantTurnMetadata(result || {}, incomplete ? { deliveryIncomplete: true } : {}),
      platformMessageId: firstReplyId,
    });
    if (session?.id) trackSessionActivity({ dbPath: this.dbPath, sessionId: session.id, increment: 2 });

    let lastBotMsgId = firstReplyId;
    const pendingHandoff = !incomplete && handoffController ? handoffController.getPending() : null;
    if (pendingHandoff) {
      const handoffMarkdown = formatPeerHandoffMessage(pendingHandoff);
      try {
        const handoffId = await poster.post(markdownToEmberHtml(handoffMarkdown));
        if (handoffId) lastBotMsgId = handoffId;
        store({
          userId: "assistant",
          userName: assistantName,
          role: "assistant",
          content: handoffMarkdown,
          metadata: {
            peerHandoff: {
              peer: pendingHandoff.peer.slug,
              peerId: pendingHandoff.peer.ember_user_id,
              angle: pendingHandoff.angle,
            },
          },
          platformMessageId: handoffId,
        });
        this.logger.log?.(
          `[agents-gateway][ember] peer handoff posted ws=${workspace} room=${channelId} thread=${delivery.threadParentId || "-"} peer=${pendingHandoff.peer.slug}`,
        );
      } catch (err) {
        this.logger.warn?.(`[agents-gateway][ember] peer handoff post failed ws=${workspace} room=${channelId} peer=${pendingHandoff.peer.slug}: ${err.message}`);
      }
    }

    if (!delivery.isDM && !delivery.peerTrigger && delivery.threadParentId && lastBotMsgId) {
      this.watcher?.register({ roomId: channelId, parentId: delivery.threadParentId, botMessageId: lastBotMsgId });
    }
  }
}
