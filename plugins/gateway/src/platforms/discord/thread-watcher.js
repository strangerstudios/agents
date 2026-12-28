import { handleTurn } from "../../runtime/turn-handler.js";
import { BackoffSchedule, classifyErrorMessage, restartWatchWindow, watchElapsedMs } from "../../runtime/thread-utils.js";
import { shouldRespond } from "./response-decision.js";
import { isWatchdogReplyConsumed } from "../../runtime/skills/watchdog.js";
import {
  getActiveWatchedThreads,
  getOrCreateConversationSession,
  getWatchedThread,
  getWatchedThreadsCount,
  dropOldestWatchedThread,
  registerWatchedThread,
  stopWatchingThread,
  storeMessage,
  trackSessionActivity,
  updateWatchedThread,
} from "../../history/store.js";
import { buildAssistantTurnMetadata } from "../../history/tool-trace.js";
import { planDiscordReply, deliverDiscordReply, suppressed } from "./reply-planner.js";
import { publishDiscordUploads } from "./uploads.js";
import { appendFooters, buildModelFooter, buildProgressLine, buildToolsFooter } from "./status-formatter.js";
import {
  normalizeDiscordMessageText,
  discordifyMarkdown,
  extractUploads,
  extractMessageText,
  isBotMentioned,
  fetchThreadHistory,
  storeDiscordHistoryMessages,
  attachThreadImages,
  attachThreadTextFiles,
  addEyesReaction,
} from "./helpers.js";
import { processDiscordFiles } from "./file-download.js";
import { formatFilesBlock, buildFileFailureNote, FILE_SAVE_PERMISSION_LEVELS } from "../../runtime/file-intake.js";
import { resolveDiscordUserProfile, getProfileDefinition } from "../../config/resolve-profile.js";
import { buildTranscript, summarizeAndStore } from "../../runtime/thread-summarizer.js";

const MAX_WATCHED_THREADS = 10;
const PENDING_DELIVERY_TTL_MS = 30 * 60 * 1000;
const MIN_POLL_INTERVAL_MS = 15000;
const MAX_POLL_INTERVAL_MS = 30000;

/**
 * Passive watcher for Discord threads the bot has replied in. Mirrors
 * SlackThreadWatcher: polls each watched thread on a backoff schedule, decides
 * via shouldRespond() whether a new human message warrants a reply, and runs a
 * turn (with the relevance gate) if so. Watched-thread rows reuse the shared
 * store: channel_id holds the parent channel id, thread_ts the Discord thread id.
 */
export class DiscordThreadWatcher {
  constructor({ deployment, discordClient, botUserId, sharedSettings = {}, messenger = null, logger = console, responseDecider = shouldRespond, turnHandler = handleTurn }) {
    this.deployment = deployment;
    this.client = discordClient;
    this.botUserId = botUserId;
    this.sharedSettings = sharedSettings;
    this.messenger = messenger;
    this.responseDecider = responseDecider;
    this.turnHandler = turnHandler;
    this.finalDelivery = sharedSettings.final_delivery === "edit" ? "edit" : "repost";
    this.logger = logger;
    this.schedule = new BackoffSchedule();
    // Pending deliveries live in memory; a restart re-runs the turn within the three-strike or thirty-minute retry window.
    this.pendingDeliveries = new Map();
    // Discord thread id -> count of inline (mention) turns currently running there.
    this.inlineTurns = new Map();
    this.isRunning = false;
    this.pollTimer = null;
  }

  start() {
    if (this.isRunning) return;
    this.isRunning = true;
    this.poll();
  }

  stop() {
    this.isRunning = false;
    if (this.pollTimer) clearTimeout(this.pollTimer);
  }

  registerThread({ threadId, channelId, workspace, botMessageId }) {
    const dbPath = this.deployment.history?.db_path;
    // Remove the legacy thread-keyed watch before registering its parent-keyed replacement.
    if (channelId !== threadId) stopWatchingThread({ dbPath, threadTs: threadId, channelId: threadId, remove: true });
    if (getWatchedThreadsCount({ dbPath, workspace }) >= MAX_WATCHED_THREADS) {
      dropOldestWatchedThread({ dbPath, workspace });
    }
    registerWatchedThread({ dbPath, threadTs: threadId, channelId, workspace, lastBotMessageTs: botMessageId });
    this.pendingDeliveries.delete(threadId);
  }

  // Marks an inline turn in flight for the thread; call the returned function when it ends.
  beginInlineTurn(threadId) {
    if (!threadId) return () => {};
    this.inlineTurns.set(threadId, (this.inlineTurns.get(threadId) || 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.inlineTurns.get(threadId) || 1) - 1;
      if (remaining > 0) this.inlineTurns.set(threadId, remaining);
      else this.inlineTurns.delete(threadId);
    };
  }

  hasInlineTurn(threadId) {
    return this.inlineTurns.has(threadId);
  }

  async poll() {
    if (!this.isRunning) return;
    try {
      await this.checkAllThreads();
    } catch (error) {
      this.logger.error("[discord-thread-watcher] Poll error:", error.message);
    }
    const nextPoll = Math.floor(Math.random() * (MAX_POLL_INTERVAL_MS - MIN_POLL_INTERVAL_MS) + MIN_POLL_INTERVAL_MS);
    this.pollTimer = setTimeout(() => this.poll(), nextPoll);
    this.pollTimer.unref?.();
  }

  async checkAllThreads() {
    const dbPath = this.deployment.history?.db_path;
    for (const [threadId, pending] of this.pendingDeliveries) {
      if (Date.now() - pending.createdAt < PENDING_DELIVERY_TTL_MS) continue;
      const thread = getWatchedThread({ dbPath, threadTs: threadId, channelId: pending.watchChannelId });
      if (thread) {
        pending.attempts = 2;
        this.recordDeliveryFailure(thread, pending);
      } else {
        this.pendingDeliveries.delete(threadId);
      }
    }
    // One Discord client serves every guild, so we poll all watched threads
    // (no workspace filter — unlike Slack's per-workspace client). Each row
    // carries its own workspace=guildId, and checkThread scopes session/
    // context/storage to thread.workspace, so guilds never cross-contaminate.
    const threads = getActiveWatchedThreads({ dbPath, limit: MAX_WATCHED_THREADS });
    const now = new Date();
    for (const thread of threads) {
      if (thread.next_check_at && new Date(thread.next_check_at) > now) continue;
      await this.checkThread(thread);
    }
  }

  toEntry(msg, { normalized = false } = {}) {
    const isBot = msg.author?.id === this.botUserId;
    return {
      role: isBot ? "assistant" : "user",
      content: normalized ? normalizeDiscordMessageText(msg, { botUserId: this.botUserId }) : extractMessageText(msg),
      user_id: msg.author?.id || "unknown",
      user_name: isBot ? "Assistant" : (msg.member?.displayName || msg.author?.username || msg.author?.id || "Unknown"),
      // Wall-clock ms for cooldown/timing. msg.id is a snowflake, not a timestamp —
      // using it broke isThreadBusy (5-min window became ~0.07ms of snowflake space).
      ts: msg.createdTimestamp ?? msg.createdAt?.getTime?.() ?? null,
      // Keep snowflake for identity/dedup callers that need the message id.
      id: msg.id,
      isBot: Boolean(isBot || msg.author?.bot),
    };
  }

  async fetchThreadChannel(thread) {
    try {
      const channel = await this.client.channels.fetch(thread.thread_ts);
      if (!channel?.messages?.fetch) return null;
      return channel;
    } catch {
      return null;
    }
  }

  // Opt-in: summarize a thread that has gone idle (last message older than the
  // configured threshold) with enough messages. Deduped in summarizeAndStore,
  // so it fires at most once per idle window. Fire-and-forget.
  async maybeAutoSummarize(channel, ordered, thread) {
    const cfg = this.sharedSettings.auto_summarize;
    if (!cfg?.enabled) return;
    if (ordered.length < (cfg.min_messages || 6)) return;
    const lastTs = ordered[ordered.length - 1]?.createdTimestamp || 0;
    const idleMs = (cfg.idle_minutes || 30) * 60 * 1000;
    if (Date.now() - lastTs < idleMs) return; // still active

    const transcript = buildTranscript(ordered.map((m) => this.toEntry(m, { normalized: true })), {
      botName: this.deployment.identity?.assistant_name || "Assistant",
    });
    if (!transcript) return;
    await summarizeAndStore({
      transcript,
      channelName: channel.name || thread.channel_id,
      threadId: thread.thread_ts,
      platform: "discord",
      triggerType: "idle",
      workspace: thread.workspace,
      tags: this.deployment.memory?.tags || [],
    });
  }

  async checkThread(thread) {
    if (thread.status === "processing") return;
    const dbPath = this.deployment.history?.db_path;
    let turnChannel = null;
    let eyesPromise = null;
    if (this.hasInlineTurn(thread.thread_ts)) { this.scheduleNextCheck(thread, watchElapsedMs(thread)); return; }

    try {
      const pending = this.pendingDeliveries.get(thread.thread_ts);
      if (pending) {
        await this.retryPendingDelivery(thread, pending);
        return;
      }
      const channel = await this.fetchThreadChannel(thread);
      if (!channel) { this.scheduleNextCheck(thread, watchElapsedMs(thread)); return; }
      if (channel.archived) {
        stopWatchingThread({ dbPath, threadTs: thread.thread_ts, channelId: thread.channel_id });
        return;
      }

      const fetched = await channel.messages.fetch({ limit: 30 });
      const ordered = [...fetched.values()].sort((a, b) => Number(BigInt(a.id) - BigInt(b.id)));
      if (ordered.length === 0) { this.scheduleNextCheck(thread, watchElapsedMs(thread)); return; }

      // Opt-in idle auto-summarize: if the thread has gone quiet past the
      // threshold with enough messages, capture a summary once (deduped).
      this.maybeAutoSummarize(channel, ordered, thread).catch(() => {});

      const lastMsg = ordered[ordered.length - 1];
      if (lastMsg.author?.id === this.botUserId) { this.scheduleNextCheck(thread, watchElapsedMs(thread)); return; }

      // Last bot reply marks the cutoff for "new" messages.
      let lastBotReplyId = null;
      let lastBotReplyText = null;
      for (let i = ordered.length - 1; i >= 0; i -= 1) {
        if (ordered[i].author?.id === this.botUserId) {
          lastBotReplyId = ordered[i].id;
          lastBotReplyText = extractMessageText(ordered[i]);
          break;
        }
      }

      const newMessages = ordered.filter((m) => {
        if (m.author?.id === this.botUserId) return false;
        if (m.author?.bot) return false;
        if (isWatchdogReplyConsumed(m.id)) return false;
        if (lastBotReplyId && BigInt(m.id) <= BigInt(lastBotReplyId)) return false;
        return true;
      });
      if (!newMessages.length) { this.scheduleNextCheck(thread, watchElapsedMs(thread)); return; }

      // A bot mention (including reply-pings and role mentions) is handled inline; back off to avoid a double reply.
      if (isBotMentioned(newMessages[newMessages.length - 1], this.botUserId)) {
        const elapsedMs = watchElapsedMs(thread);
        this.scheduleNextCheck(thread, elapsedMs, lastMsg.id);
        return;
      }

      const decision = await this.responseDecider({
        newMessages: newMessages.map((m) => this.toEntry(m)),
        lastBotMessage: lastBotReplyText,
        threadMessages: ordered.map((m) => this.toEntry(m)),
        botId: this.botUserId,
        assistantName: this.deployment.identity?.assistant_name || "Assistant",
      });

      if (decision.action === "stop") {
        const stopMsg = newMessages[newMessages.length - 1];
        try { await stopMsg.react("✌️"); } catch {}
        stopWatchingThread({ dbPath, threadTs: thread.thread_ts, channelId: thread.channel_id });
        return;
      }
      if (!decision.respond) {
        const elapsedMs = watchElapsedMs(thread);
        this.scheduleNextCheck(thread, elapsedMs, lastMsg.id);
        return;
      }

      const decidedId = lastMsg.id;
      const tailState = await this.threadAdvancedSince(channel, decidedId);
      if (tailState === "advanced") {
        this.scheduleNextCheck(thread, 0);
        return;
      }
      if (tailState === "error") {
        const elapsedMs = watchElapsedMs(thread);
        this.scheduleNextCheck(thread, elapsedMs);
        return;
      }
      if (this.hasInlineTurn(thread.thread_ts)) { this.scheduleNextCheck(thread, watchElapsedMs(thread)); return; }

      updateWatchedThread({ dbPath, threadTs: thread.thread_ts, channelId: thread.channel_id, updates: { status: "processing" } });
      turnChannel = channel;

      const latestMsg = newMessages[newMessages.length - 1];
      eyesPromise = addEyesReaction(latestMsg, this.botUserId);
      let cleanText = normalizeDiscordMessageText(latestMsg, { botUserId: this.botUserId });
      // Prose of the user's own message; attached-file text must not drive memory recall.
      const userText = cleanText;
      const userInfo = { id: latestMsg.author.id, name: latestMsg.member?.displayName || latestMsg.author.username, email: null };
      const resolution = resolveDiscordUserProfile(this.deployment, userInfo, { workspace: thread.workspace, adminId: this.deployment.platforms?.discord?.admin_id || process.env.DISCORD_ADMIN_ID });
      const profile = getProfileDefinition(this.deployment, resolution.profileName);
      let images = [];
      if ((latestMsg.attachments?.size || 0) > 0) {
        try {
          const fileResult = await processDiscordFiles({
            attachments: latestMsg.attachments,
            workspace: thread.workspace,
            threadId: thread.thread_ts,
            saveAllowed: FILE_SAVE_PERMISSION_LEVELS.has(resolution.permissionLevel) || profile?.can_read_files === true,
            downscaleFactor: this.deployment.images?.downscale_factor,
          });
          images = fileResult.images || [];
          const block = formatFilesBlock(fileResult);
          if (block) cleanText = cleanText ? `${cleanText}\n\n${block}` : block;
          if (images.length > 0) {
            this.logger.log?.(`[agents-gateway] watched images ws=${thread.workspace} user=${userInfo.name} attached=${images.length}`);
          }
        } catch (err) {
          this.logger.warn?.(`[agents-gateway] watched file processing failed: ${err.message}`);
          const note = buildFileFailureNote(latestMsg.attachments.size);
          cleanText = cleanText ? `${cleanText}\n\n${note}` : note;
        }
      }
      if (!cleanText && images.length > 0) cleanText = "(image attached — see image input)";
      const history = await fetchThreadHistory(channel, this.botUserId, { beforeId: latestMsg.id });
      await attachThreadImages(history, { downscaleFactor: this.deployment.images?.downscale_factor });
      await attachThreadTextFiles(history);
      const channelName = channel.parent?.name || channel.name || thread.channel_id;
      const threadName = channel.name || thread.thread_ts;

      const session = getOrCreateConversationSession({
        dbPath,
        platform: "discord",
        workspace: thread.workspace,
        // Conversation storage uses the thread ID to match direct turns.
        channelId: thread.thread_ts,
        channelName: threadName,
        threadId: thread.thread_ts,
        userId: latestMsg.author.id,
        userName: userInfo.name,
        isDM: false,
        metadata: { source: "discord-thread-watcher" },
      });
      storeDiscordHistoryMessages({
        deployment: this.deployment,
        workspace: thread.workspace,
        channelId: thread.thread_ts,
        channelName: threadName,
        history,
        threadId: thread.thread_ts,
        channelType: "public",
        sessionId: session.id,
      });

      const composeAnchorId = lastMsg.id;
      let placeholder = null;
      try { placeholder = await channel.send(suppressed(buildProgressLine([]))); } catch {}

      const context = {
        platform: "discord",
        workspace: thread.workspace,
        workspaceLabel: channel.guild?.name || thread.workspace,
        channelType: "public",
        personId: resolution.personId,
        // ACL context uses the parent channel ID.
        channelId: thread.channel_id,
        channelName,
        threadName,
        threadId: thread.thread_ts,
        isThread: true,
        userId: latestMsg.author.id,
        userName: userInfo.name,
        userEmail: null,
        permissionLevel: resolution.permissionLevel,
        permissionReason: resolution.reason,
        profileName: resolution.profileName,
        profile,
        isDM: false,
        sessionId: session.id,
        conversationKey: session.conversation_key,
      };

      try {
        const toolEvents = [];
        const updateProgress = async (toolEvent) => {
          toolEvents.push(toolEvent);
          if (!placeholder) return;
          try { await placeholder.edit(suppressed(buildProgressLine(toolEvents))); } catch {}
        };
        const result = await this.turnHandler({
          deployment: this.deployment,
          context,
          platformClient: this.messenger,
          text: cleanText,
          userText,
          images,
          history,
          onToolEvent: updateProgress,
          onBeforePost: async () => {
            try {
              const fresh = await channel.messages.fetch({ limit: 30 });
              return [...fresh.values()]
                .filter((m) => !(m.author?.id === this.botUserId || m.author?.bot))
                .filter((m) => BigInt(m.id) > BigInt(composeAnchorId))
                .map((m) => ({ user_name: m.author?.username || m.author?.id, content: normalizeDiscordMessageText(m, { botUserId: this.botUserId }) }));
            } catch {
              return [];
            }
          },
        });

        if (result.gate?.action === "skip") {
          if (placeholder) await placeholder.delete().catch(() => {});
          this.logger.log?.(`[agents-gateway] discord gate skipped reply ws=${thread.workspace} thread=${thread.thread_ts} new=${result.gate.new_message_count} reason=${result.gate.reason || "relevance"}`);
          updateWatchedThread({ dbPath, threadTs: thread.thread_ts, channelId: thread.channel_id, updates: { status: "active", lastBotMessageTs: lastMsg.id } });
          const elapsedMs = watchElapsedMs(thread);
          this.scheduleNextCheck(thread, elapsedMs, lastMsg.id);
          return;
        }
        const userTurn = {
          dbPath, sessionId: session.id, platform: "discord", workspace: thread.workspace,
          channelId: thread.thread_ts, channelName: threadName, threadId: thread.thread_ts,
          userId: latestMsg.author.id, userName: userInfo.name, role: "user", content: cleanText,
          metadata: { permissionLevel: resolution.permissionLevel, watchedThread: true },
          platformMessageId: latestMsg.id, channelType: "public",
          canUploadFiles: resolution.permissionLevel === "admin" || profile?.can_upload_files === true,
        };
        if (result.silent) {
          storeMessage(userTurn);
          if (placeholder) await placeholder.delete().catch(() => {});
          updateWatchedThread({ dbPath, threadTs: thread.thread_ts, channelId: thread.channel_id, updates: { status: "active", lastBotMessageTs: latestMsg.id, ...restartWatchWindow() } });
          this.scheduleNextCheck(thread, 0, latestMsg.id);
          return;
        }
        this.logger.log?.(
          `[agents-gateway] discord watched reply ws=${thread.workspace} session=${session.id} model=${result.model} tier=${result.tier || "fixed"} reason=${result.reason}`,
        );

        const { cleanOutput: rawCleanOutput, uploadPaths } = extractUploads(result.text);
        let cleanOutput = discordifyMarkdown(rawCleanOutput);
        if (result.gate?.revised) {
          cleanOutput = `_(new messages arrived while I was drafting — updated reply)_\n\n${cleanOutput}`;
        }
        const watcherAdminFooter = result.adminFooter
          ? (result.adminFooter.startsWith("-# ") ? result.adminFooter : `-# ${result.adminFooter}`)
          : (result.showModelFooter === false ? "" : buildModelFooter(result));
        const footerParts = [buildToolsFooter(result.toolsUsed), watcherAdminFooter];
        const responseText = appendFooters(cleanOutput, ...footerParts);
        const messages = planDiscordReply(cleanOutput, { footers: footerParts });
        const delivery = {
          messages, uploadPaths, responseText, userTurn,
          // Pending delivery expiry looks up the parent-keyed watch row.
          watchChannelId: thread.channel_id,
          resultMeta: buildAssistantTurnMetadata(result, { permissionLevel: resolution.permissionLevel, watchedThread: true }),
          attempts: 0,
          createdAt: Date.now(),
        };
        const { firstReplyId, incomplete } = await deliverDiscordReply({
          channel,
          placeholder,
          finalDelivery: this.finalDelivery,
          messages,
          notifyUserId: latestMsg.author.id,
          logger: this.logger,
          placeholderDeleteLogPrefix: "[discord-thread-watcher]",
        });
        if (firstReplyId === null) {
          this.pendingDeliveries.set(thread.thread_ts, delivery);
          await placeholder?.delete().catch(() => {});
          this.recordDeliveryFailure(thread, delivery);
          return;
        }
        await this.completeDelivery(thread, channel, delivery, incomplete, firstReplyId);
      } catch (error) {
        const errMsg = classifyErrorMessage(error);
        if (placeholder) await placeholder.edit(suppressed(errMsg.slice(0, 2000))).catch(() => {});
        else await channel.send(suppressed(errMsg.slice(0, 2000))).catch(() => {});
        updateWatchedThread({ dbPath, threadTs: thread.thread_ts, channelId: thread.channel_id, updates: { status: "active", lastBotMessageTs: latestMsg.id } });
        this.scheduleNextCheck(thread, watchElapsedMs(thread), latestMsg.id);
      }
    } catch (error) {
      this.logger.error("[discord-thread-watcher] Error checking thread:", error.message);
      // Post the failure so the thread gets a bot message and later polls don't retry the same turn.
      if (turnChannel) await turnChannel.send(suppressed(classifyErrorMessage(error).slice(0, 2000))).catch(() => {});
      updateWatchedThread({ dbPath, threadTs: thread.thread_ts, channelId: thread.channel_id, updates: { status: "active" } });
      this.scheduleNextCheck(thread, watchElapsedMs(thread));
    } finally {
      if (eyesPromise) await (await eyesPromise)();
    }
  }

  recordDeliveryFailure(thread, pending) {
    pending.attempts += 1;
    if (pending.attempts >= 3) {
      this.pendingDeliveries.delete(thread.thread_ts);
      stopWatchingThread({ dbPath: this.deployment.history?.db_path, threadTs: thread.thread_ts, channelId: thread.channel_id });
      this.logger.error?.(`[agents-gateway] discord watched reply delivery failed three times; stopped watching ws=${thread.workspace} thread=${thread.thread_ts}`);
      return;
    }
    updateWatchedThread({ dbPath: this.deployment.history?.db_path, threadTs: thread.thread_ts, channelId: thread.channel_id, updates: { status: "active" } });
    const elapsedMs = watchElapsedMs(thread);
    this.scheduleNextCheck(thread, elapsedMs);
  }

  async retryPendingDelivery(thread, pending) {
    if (Date.now() - pending.createdAt >= PENDING_DELIVERY_TTL_MS) {
      pending.attempts = 2;
      this.recordDeliveryFailure(thread, pending);
      return;
    }
    const channel = await this.fetchThreadChannel(thread);
    if (!channel || channel.archived) {
      this.recordDeliveryFailure(thread, pending);
      return;
    }
    const tailState = await this.threadAdvancedSince(channel, pending.userTurn.platformMessageId);
    if (tailState === "advanced") {
      this.pendingDeliveries.delete(thread.thread_ts);
      this.logger.log?.(`[agents-gateway] discord pending reply discarded; thread moved on ws=${thread.workspace} thread=${thread.thread_ts}`);
      updateWatchedThread({
        dbPath: this.deployment.history?.db_path, threadTs: thread.thread_ts, channelId: thread.channel_id,
        updates: { status: "active", nextCheckAt: new Date().toISOString() },
      });
      return;
    }
    if (tailState === "error") {
      this.recordDeliveryFailure(thread, pending);
      return;
    }
    const { firstReplyId, incomplete } = await deliverDiscordReply({
      channel,
      messages: pending.messages,
      notifyUserId: pending.userTurn.userId,
      logger: this.logger,
    });
    if (firstReplyId === null) {
      this.recordDeliveryFailure(thread, pending);
      return;
    }
    await this.completeDelivery(thread, channel, pending, incomplete, firstReplyId);
  }

  async completeDelivery(thread, channel, delivery, incomplete, firstReplyId = null) {
    const dbPath = this.deployment.history?.db_path;
    const { uploadPaths, responseText, resultMeta, userTurn } = delivery;
    if (incomplete) this.logger.error?.(`[agents-gateway] discord watched reply delivery incomplete ws=${thread.workspace} thread=${thread.thread_ts}`);
    if (uploadPaths.length) {
      if (userTurn.canUploadFiles) {
        await publishDiscordUploads({ channel, uploadPaths, allowedRoots: this.deployment.uploads?.allowed_roots, logger: this.logger });
      } else {
        this.logger.log?.(`[agents-gateway] discord upload skipped for non-elevated requester: ${uploadPaths.length} path(s)`);
      }
    }
    storeMessage(userTurn);
    storeMessage({
      dbPath, sessionId: userTurn.sessionId, platform: "discord", workspace: thread.workspace,
      channelId: thread.thread_ts, channelName: userTurn.channelName, threadId: thread.thread_ts,
      userId: this.botUserId, userName: this.deployment.identity?.assistant_name || "Assistant",
      role: "assistant", content: responseText,
      metadata: { ...resultMeta, ...(incomplete ? { deliveryIncomplete: true } : {}) },
      platformMessageId: firstReplyId,
      channelType: "public",
    });
    trackSessionActivity({ dbPath, sessionId: userTurn.sessionId, increment: 2 });
    updateWatchedThread({ dbPath, threadTs: thread.thread_ts, channelId: thread.channel_id, updates: { status: "active", lastBotMessageTs: userTurn.platformMessageId, ...restartWatchWindow() } });
    this.pendingDeliveries.delete(thread.thread_ts);
    this.scheduleNextCheck(thread, 0, userTurn.platformMessageId);
    setTimeout(async () => {
      const fresh = getWatchedThread({ dbPath, threadTs: thread.thread_ts, channelId: thread.channel_id });
      if (fresh && fresh.status === "active") await this.checkThread(fresh).catch(() => {});
    }, 8000).unref?.();
  }

  // Bot messages do not advance the human-message cursor.
  async threadAdvancedSince(channel, sinceId) {
    try {
      const fresh = await channel.messages.fetch({ after: sinceId, limit: 30 });
      const advanced = [...fresh.values()].some((message) =>
        message.author?.id !== this.botUserId && !message.author?.bot && BigInt(message.id) > BigInt(sinceId));
      return advanced ? "advanced" : "idle";
    } catch (error) {
      this.logger.warn?.(`[discord-thread-watcher] pre-turn re-check failed: ${error?.message || error}`);
      return "error";
    }
  }

  scheduleNextCheck(thread, elapsedMs, latestId = null) {
    const dbPath = this.deployment.history?.db_path;
    const intervalMs = this.schedule.getInterval(elapsedMs);
    if (!intervalMs) {
      this.pendingDeliveries.delete(thread.thread_ts);
      stopWatchingThread({ dbPath, threadTs: thread.thread_ts, channelId: thread.channel_id });
      return;
    }
    const randomized = Math.floor(Math.random() * (30000 - 15000) + 15000);
    const nextCheck = new Date(Date.now() + (intervalMs === 20000 ? randomized : intervalMs)).toISOString();
    updateWatchedThread({
      dbPath,
      threadTs: thread.thread_ts,
      channelId: thread.channel_id,
      updates: {
        nextCheckAt: nextCheck,
        checkIntervalMs: intervalMs,
        lastCheckAt: new Date().toISOString(),
        ...(latestId ? { lastBotMessageTs: latestId } : {}),
      },
    });
  }
}
