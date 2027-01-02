import { shouldRespond } from "../slack/response-decision.js";
import { BackoffSchedule, watchElapsedMs } from "../../runtime/thread-utils.js";
import {
  dropOldestWatchedThread,
  getActiveWatchedThreads,
  getWatchedThreadsCount,
  registerWatchedThread,
  stopWatchingThread,
  updateWatchedThread,
} from "../../history/store.js";
import { ackRemindersOnReply } from "../../services/reminders/store.js";
import { resolveEmberUserProfile } from "../../config/resolve-profile.js";
import { isStaffAt, resolveAmbientConfig } from "../slack/ambient-replies.js";
import { fetchEmberThread, isSystemMessage, readWithClientKeys } from "./thread.js";

const MAX_WATCHED_THREADS = 10;
const MIN_POLL_MS = 15_000;
const MAX_POLL_MS = 30_000;

/**
 * Follows the room threads the bot has answered in, as the Slack watcher
 * does: Ember only delivers @mentions and DMs, so the rest of a thread is
 * read through the bot API (GET messages?thread=). New human messages go
 * through the same respond/ignore/stop decision as Slack; a reply starts a
 * turn through the client's room queue. Explicit @mentions are left to the
 * webhook, which delivers them anyway.
 */
export class EmberThreadWatcher {
  constructor({ client, deployment, settings, logger = console, decide = shouldRespond, fetchThread = fetchEmberThread, random = Math.random }) {
    this.client = client;
    this.deployment = deployment;
    this.settings = settings;
    this.logger = logger;
    this.decide = decide;
    this.fetchThread = fetchThread;
    this.random = random;
    this.schedule = new BackoffSchedule();
    this.timer = null;
    this.running = false;
  }

  get dbPath() {
    return this.deployment.history?.db_path;
  }

  get workspace() {
    return this.settings.workspace;
  }

  start() {
    if (this.running || !this.dbPath) return;
    this.running = true;
    this.loop();
  }

  stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  loop() {
    if (!this.running) return;
    this.checkAll()
      .catch((err) => this.logger.error?.(`[agents-gateway][ember] watcher poll failed: ${err.message}`))
      .finally(() => {
        if (!this.running) return;
        this.timer = setTimeout(() => this.loop(), Math.floor(MIN_POLL_MS + this.random() * (MAX_POLL_MS - MIN_POLL_MS)));
        this.timer.unref?.();
      });
  }

  /** Watch (or re-arm) a room thread after the bot replied in it. */
  register({ roomId, parentId, botMessageId }) {
    if (!this.dbPath || !roomId || !parentId) return;
    if (getWatchedThreadsCount({ dbPath: this.dbPath, workspace: this.workspace }) >= MAX_WATCHED_THREADS) {
      dropOldestWatchedThread({ dbPath: this.dbPath, workspace: this.workspace });
    }
    registerWatchedThread({ dbPath: this.dbPath, threadTs: parentId, channelId: roomId, workspace: this.workspace, lastBotMessageTs: botMessageId || null });
  }

  async checkAll(now = new Date()) {
    const threads = getActiveWatchedThreads({ dbPath: this.dbPath, workspace: this.workspace, limit: MAX_WATCHED_THREADS });
    for (const thread of threads) {
      if (thread.status !== "active") continue;
      if (thread.next_check_at && new Date(thread.next_check_at) > now) continue;
      try {
        await this.check(thread);
      } catch (err) {
        this.logger.warn?.(`[agents-gateway][ember] watched check failed room=${thread.channel_id} thread=${thread.thread_ts}: ${err.message}`);
        this.reschedule(thread);
      }
    }
  }

  reschedule(thread, seenId = null) {
    const intervalMs = this.schedule.getInterval(watchElapsedMs(thread));
    if (!intervalMs) {
      stopWatchingThread({ dbPath: this.dbPath, threadTs: thread.thread_ts, channelId: thread.channel_id });
      return;
    }
    const wait = intervalMs <= MAX_POLL_MS ? Math.floor(MIN_POLL_MS + this.random() * (MAX_POLL_MS - MIN_POLL_MS)) : intervalMs;
    updateWatchedThread({
      dbPath: this.dbPath,
      threadTs: thread.thread_ts,
      channelId: thread.channel_id,
      updates: {
        nextCheckAt: new Date(Date.now() + wait).toISOString(),
        checkIntervalMs: intervalMs,
        lastCheckAt: new Date().toISOString(),
        ...(seenId ? { lastBotMessageTs: seenId } : {}),
      },
    });
  }

  isStaffMessage(message, ambientConfig) {
    if (!message?.user || message.bot_id || message.user === this.client.botId) return false;
    const { profileName, permissionLevel } = resolveEmberUserProfile(
      this.deployment,
      { id: message.user },
      { workspace: this.workspace },
    );
    const atMs = Number.isFinite(message.ts) ? message.ts : Date.now();
    return isStaffAt(ambientConfig, { userId: message.user, profileName, permissionLevel }, atMs);
  }

  async check(thread) {
    const roomId = thread.channel_id;
    const parentId = thread.thread_ts;
    const key = this.client.botKey;
    const botId = this.client.botId;
    // Without the key there is nothing to read with; the next delivery teaches it.
    if (!key || !botId) return this.reschedule(thread);
    // A turn already running or queued in the room will answer or has answered.
    if (this.client.isRoomBusy(roomId)) {
      this.logger.log?.(`[agents-gateway][ember] watched skip (room busy) ws=${this.workspace} room=${roomId} thread=${parentId}`);
      return this.reschedule(thread);
    }

    const messages = await readWithClientKeys(this.client, roomId, (roomKey) => this.fetchThread({ origin: this.settings.origin, roomId, key: roomKey, parentId, fetchImpl: this.client.fetchImpl }));
    if (!messages) {
      stopWatchingThread({ dbPath: this.dbPath, threadTs: parentId, channelId: roomId });
      return;
    }
    const isBot = (m) => m.user === botId || Boolean(m.bot_id);
    let lastBotIdx = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].user === botId) {
        lastBotIdx = i;
        break;
      }
    }
    // last_bot_message_ts doubles as "considered up to here", so an ignored message is judged once.
    const seenIdx = thread.last_bot_message_ts ? messages.findIndex((m) => m.id === thread.last_bot_message_ts) : -1;
    const fromIdx = Math.max(lastBotIdx, seenIdx) + 1;
    const newMessages = messages.slice(fromIdx).filter((m) => !isBot(m) && !isSystemMessage(m));
    const latest = messages[messages.length - 1];
    if (!newMessages.length || !latest || latest.user === botId) return this.reschedule(thread);

    // Any reply from a reminder's owner in the room dismisses its follow-up, as on Slack.
    for (const userId of new Set(newMessages.map((m) => m.user))) {
      ackRemindersOnReply({ dbPath: this.dbPath, platform: "ember", channelId: roomId, userId });
    }
    const newest = newMessages[newMessages.length - 1];
    if (newest.mentions.includes(botId)) return this.reschedule(thread, latest.id);

    const ambientConfig = resolveAmbientConfig(this.deployment, this.workspace);
    if (ambientConfig?.staffTakeover && !this.isStaffMessage(messages[0], ambientConfig)) {
      const staffReply = newMessages.find((m) => !m.mentions?.includes(botId) && this.isStaffMessage(m, ambientConfig));
      if (staffReply) {
        this.logger.log?.(`[agents-gateway][ember] watched stop (staff takeover) ws=${this.workspace} room=${roomId} thread=${parentId} staff=${staffReply.user}`);
        stopWatchingThread({ dbPath: this.dbPath, threadTs: parentId, channelId: roomId });
        return;
      }
    }

    const assistantName = this.deployment.identity?.assistant_name || "Assistant";
    const decision = await this.decide({
      newMessages,
      lastBotMessage: lastBotIdx >= 0 ? messages[lastBotIdx].plain : null,
      threadMessages: messages,
      botId,
      assistantName,
      ...(this.deployment?.platforms?.ember?.thread_watch?.classifier_model
        ? { modelId: this.deployment.platforms.ember.thread_watch.classifier_model }
        : {}),
    });

    if (decision.action === "stop") {
      this.logger.log?.(`[agents-gateway][ember] watched stop ws=${this.workspace} room=${roomId} thread=${parentId}`);
      await this.client.boost(roomId, newest.id, "✌️").catch(() => {});
      stopWatchingThread({ dbPath: this.dbPath, threadTs: parentId, channelId: roomId });
      return;
    }
    if (!decision.respond) {
      this.logger.log?.(`[agents-gateway][ember] watched ignore ws=${this.workspace} room=${roomId} thread=${parentId} new=${newMessages.length} reason=${decision.reason || "unknown"}`);
      return this.reschedule(thread, latest.id);
    }

    // The decision took seconds; if the thread moved on, let the next poll judge the current tail.
    const fresh = await readWithClientKeys(this.client, roomId, (roomKey) => this.fetchThread({ origin: this.settings.origin, roomId, key: roomKey, parentId, fetchImpl: this.client.fetchImpl })).catch(() => null);
    if (!fresh || fresh[fresh.length - 1]?.id !== latest.id) {
      updateWatchedThread({ dbPath: this.dbPath, threadTs: parentId, channelId: roomId, updates: { nextCheckAt: new Date().toISOString() } });
      return;
    }

    this.logger.log?.(`[agents-gateway][ember] watched reply ws=${this.workspace} room=${roomId} thread=${parentId} reason=${decision.reason || "-"}`);
    updateWatchedThread({
      dbPath: this.dbPath,
      threadTs: parentId,
      channelId: roomId,
      // The window restarts only when the reply posts (register() in runAnswer); a silent turn leaves it.
      updates: { lastBotMessageTs: latest.id, nextCheckAt: new Date(Date.now() + MIN_POLL_MS).toISOString() },
    });
    this.client.acceptDelivery({
      userId: newest.user,
      userName: newest.userName,
      roomId,
      roomName: this.client.roomName(roomId),
      isDM: false,
      messageId: newest.id,
      text: newest.plain,
      threadParentId: parentId,
      rawAttachments: newMessages.filter((m) => m.user === newest.user && m.rawAttachment).map((m) => m.rawAttachment).slice(-3),
      postPath: `/rooms/${encodeURIComponent(roomId)}/${encodeURIComponent(key)}/messages`,
      source: "watcher",
    });
  }
}
