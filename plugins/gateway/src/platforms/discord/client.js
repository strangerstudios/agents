import { Client, GatewayIntentBits, Partials, Events, ChannelType } from "discord.js";
import { resolveDiscordUserProfile, getProfileDefinition } from "../../config/resolve-profile.js";
import { handleTurn } from "../../runtime/turn-handler.js";
import { classifyErrorMessage, errorDetailLine } from "../../runtime/thread-utils.js";
import { formatVerificationLog } from "../../runtime/verification.js";
import { getOrCreateConversationSession, storeMessage, trackSessionActivity, updateMessageContent } from "../../history/store.js";
import { buildAssistantTurnMetadata } from "../../history/tool-trace.js";
import { DiscordThreadWatcher } from "./thread-watcher.js";
import { planDiscordReply, deliverDiscordReply, suppressed } from "./reply-planner.js";
import { publishDiscordUploads } from "./uploads.js";
import { appendFooters, buildModelFooter, buildProgressLine, buildToolsFooter } from "./status-formatter.js";
import {
  normalizeDiscordText,
  normalizeDiscordMessageText,
  discordifyMarkdown,
  extractUploads,
  extractMessageText,
  isBotMentioned,
  fetchThreadHistory,
  attachThreadImages,
  attachThreadTextFiles,
  storeDiscordHistoryMessages,
  addEyesReaction,
} from "./helpers.js";
import { processDiscordFiles } from "./file-download.js";
import { formatFilesBlock, buildFileFailureNote, FILE_SAVE_PERMISSION_LEVELS } from "../../runtime/file-intake.js";
import { createDiscordMessenger } from "./messenger.js";
import { handleReaction } from "../../runtime/skills/index.js";
import { handleWatchdogReply } from "../../runtime/skills/watchdog.js";
import { registerMessenger, unregisterMessenger } from "../../services/reminders/messengers.js";
import { ackReminderByMessage, ackRemindersOnReply } from "../../services/reminders/store.js";
import { buildTranscript, summarizeAndStore } from "../../runtime/thread-summarizer.js";

// Inbound Discord reactions arrive as unicode; map the ones the skills layer
// (suggestions, watchdog asks) cares about back to the Slack-style names handleReaction expects.
const REACTION_NAME_BY_UNICODE = {
  "👍": "thumbsup", "👎": "thumbsdown", "❌": "x", "✖️": "x",
  "✅": "white_check_mark", "✔️": "heavy_check_mark", "☑️": "ballot_box_with_check", "🛑": "octagonal_sign", "⛔": "no_entry",
};

// Memory-capture emoji names → unicode (config lists names; Discord emits unicode).
const MEMORY_EMOJI_BY_NAME = {
  bookmark: "🔖", memo: "📝", floppy_disk: "💾", pushpin: "📌", brain: "🧠",
};

// Unicode reactions that acknowledge a fired reminder.
const REMINDER_ACK_UNICODE = new Set(["✅", "✔️", "☑️", "👍"]);

// Bot-to-bot disengagement (only relevant when DISCORD_BOT_WHITELIST is set):
// after a grace period of back-and-forth, the bot probabilistically bows out so
// two bots don't loop forever. Reset whenever a human speaks in the channel.
const BOT_EXCHANGE_GRACE = 3;
const DISENGAGE_CHANCE_PER_ROUND = 0.25;
const DISENGAGE_LINES = [
  "I'll let you take it from here. 🪨",
  "Tapping out — ping me if a human needs something.",
  "I'll let you two hash this out.",
  "Bowing out of the bot loop. 🫡",
];
const THREAD_NAME_MAX = 90;

/**
 * One Discord gateway connection (one bot token, all guilds + DMs). The
 * coordinator (DiscordGatewayAdapter) constructs exactly one of these. Mirrors
 * SlackWorkspaceClient: every event builds the same runtime context shape
 * (platform, workspace, channel, thread, user, ...) and routes through
 * handleTurn.
 *
 * Skills run via a Discord messenger (messenger.js) that mimics the Slack
 * client surface the skills subsystem was written against; output.js formats
 * per-platform. Skills only fire for admins — the chat tier has
 * skills.enabled:false — so on public Discord servers non-admins can't invoke
 * them. 👍 on a skill suggestion confirms it (reaction handler below).
 */
export class DiscordClient {
  constructor({ deployment, botToken, adminId, botWhitelist = [], guildAllowlist = [], sharedSettings = {}, logger = console, turnHandler = handleTurn }) {
    this.deployment = deployment;
    this.botToken = botToken;
    this.adminId = adminId;
    this.botWhitelist = new Set(botWhitelist);
    this.guildAllowlist = new Set(guildAllowlist);
    this.sharedSettings = sharedSettings;
    // "repost" (default): final reply is a fresh message, the progress
    // placeholder is deleted. "edit": edit the placeholder in place.
    this.finalDelivery = sharedSettings.final_delivery === "edit" ? "edit" : "repost";
    this.logger = logger;
    this.turnHandler = turnHandler;
    this.client = null;
    this.botUserId = null;
    this.threadWatcher = null;
    this.messenger = null;
    // Configured memory-capture emojis, resolved to unicode for matching.
    this.memoryEmojiUnicode = new Set(
      (sharedSettings.memory_emojis || [])
        .map((name) => MEMORY_EMOJI_BY_NAME[name])
        .filter(Boolean),
    );
    // Per-user cooldown for admin DM notifications (userId → lastNotifiedMs).
    this.dmNotifyCooldowns = new Map();
    // Per-channel consecutive bot-to-bot exchange counter (channelId → n).
    this.botExchangeCounts = new Map();
  }

  async start() {
    if (!this.botToken) throw new Error("Discord bot token missing");

    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.DirectMessageReactions,
      ],
      partials: [Partials.Channel, Partials.Message, Partials.Reaction],
    });

    this.client.once(Events.ClientReady, (c) => {
      this.botUserId = c.user.id;
      this.messenger = createDiscordMessenger(this.client, { botUserId: this.botUserId, logger: this.logger });
      // One Discord connection serves every guild + DM, so register under the
      // wildcard workspace for reminder delivery.
      registerMessenger("discord", "*", this.messenger);
      this.threadWatcher = new DiscordThreadWatcher({
        deployment: this.deployment,
        discordClient: this.client,
        messenger: this.messenger,
        botUserId: this.botUserId,
        sharedSettings: this.sharedSettings,
        logger: this.logger,
      });
      this.threadWatcher.start();
      this.logger.log(`[agents-gateway] Discord client ready as ${c.user.tag} (${this.botUserId})`);
    });

    this.client.on(Events.MessageCreate, (message) => {
      this.processMessage(message).catch((err) => {
        this.logger.error(`[agents-gateway] discord message handler error: ${err.message}`);
      });
    });

    this.client.on(Events.MessageReactionAdd, (reaction, user) => {
      this.handleReactionAdd(reaction, user).catch((err) => {
        this.logger.error(`[agents-gateway] discord reaction handler error: ${err.message}`);
      });
    });

    // Other bots edit placeholders → real content; keep stored history current.
    this.client.on(Events.MessageUpdate, (_oldMsg, newMsg) => {
      this.handleMessageUpdate(newMsg).catch(() => {});
    });

    this.client.on("error", (err) => this.logger.error(`[agents-gateway] discord client error: ${err.message}`));

    await this.client.login(this.botToken);
  }

  async stop() {
    unregisterMessenger("discord", "*");
    try { this.threadWatcher?.stop(); } catch {}
    try { await this.client?.destroy(); } catch {}
  }

  // Reaction router: memory-capture emoji → summarize+store (admin only);
  // 👍/❌ on a skill suggestion → confirm/cancel via the shared skills handler.
  async handleReactionAdd(reaction, user) {
    if (!user || user.id === this.botUserId || user.bot) return;
    if (!this.messenger) return;
    try {
      if (reaction.partial) reaction = await reaction.fetch();
    } catch { return; }

    const unicode = reaction.emoji?.name;
    if (REMINDER_ACK_UNICODE.has(unicode)) {
      const acked = ackReminderByMessage({
        dbPath: this.deployment.history?.db_path,
        platform: "discord",
        messageTs: reaction.message.id,
        userId: user.id,
      });
      if (acked) {
        this.logger.log(`[reminders] #${acked.id} acknowledged via reaction user=${user.id}`);
        try { await reaction.message.react("✌️"); } catch {}
        return;
      }
    }
    if (this.memoryEmojiUnicode.has(unicode)) {
      await this.captureMemory(reaction, user);
      return;
    }

    const emojiName = REACTION_NAME_BY_UNICODE[unicode];
    if (!emojiName) return; // not an accept/cancel emoji we care about

    const message = reaction.message;
    const workspace = message.guildId || "dm";
    await handleReaction({
      deployment: this.deployment,
      workspace,
      client: this.messenger,
      userId: user.id,
      ackTs: message.id,
      channelId: message.channelId,
      threadTs: message.channelId,
      emoji: emojiName,
      platform: "discord",
      adminId: this.adminId,
    });
  }

  // Memory-emoji capture: summarize the thread/channel and store to AutoMem.
  // Admin-only — memory writes are an admin-tier action, and on public servers
  // non-admins must not be able to plant memories.
  async captureMemory(reaction, user) {
    const resolution = resolveDiscordUserProfile(
      this.deployment,
      { id: user.id, name: user.username, email: null },
      { workspace: reaction.message.guildId || "dm", adminId: this.adminId },
    );
    if (resolution.permissionLevel !== "admin") return;

    let channel = reaction.message.channel;
    try { if (channel?.partial) channel = await channel.fetch(); } catch { return; }

    const history = await fetchThreadHistory(channel, this.botUserId, { limit: 30 });
    const transcript = buildTranscript(history, { botName: this.deployment.identity?.assistant_name || "Assistant" });
    if (!transcript) return; // bot-only / nothing worth storing

    const channelName = channel.name || channel.id;
    const result = await summarizeAndStore({
      transcript,
      channelName,
      threadId: channel.id,
      platform: "discord",
      triggerType: "emoji",
      workspace: reaction.message.guildId || "dm",
      tags: this.deployment.memory?.tags || [],
    });
    if (result?.stored) {
      try { await reaction.message.react("✅"); } catch {}
    }
    this.logger.log(`[agents-gateway] discord memory-emoji capture by ${user.username} in #${channelName} → ${result?.stored ? "stored" : "skipped"}`);
  }

  // DM the admin when a non-admin DMs the bot. 5-min cooldown per user so a chatty
  // stranger can't spam the admin's DMs.
  async notifyAdminOfDM(userInfo, text) {
    if (this.sharedSettings.dm_admin_notify === false || !this.adminId || userInfo.id === this.adminId) return;
    const COOLDOWN_MS = 5 * 60 * 1000;
    const last = this.dmNotifyCooldowns.get(userInfo.id) || 0;
    if (Date.now() - last < COOLDOWN_MS) return;
    this.dmNotifyCooldowns.set(userInfo.id, Date.now());
    try {
      const admin = await this.client.users.fetch(this.adminId);
      const preview = String(text || "").slice(0, 300).split("\n").map((line) => `> ${line}`).join("\n");
      await admin.send({
        content: `📨 Non-admin DM from **${userInfo.name}** (\`${userInfo.id}\`):\n${preview}`,
        allowedMentions: { parse: [], repliedUser: false },
      });
    } catch (err) {
      this.logger.warn?.(`[agents-gateway] admin DM notify failed: ${err.message}`);
    }
  }

  // Keep stored content in sync when a bot edits a message we recorded (e.g. a
  // placeholder swapped for the real answer). Only bot edits — humans rarely
  // edit, and it's low signal. No-op if we never stored the message.
  async handleMessageUpdate(newMsg) {
    try { if (newMsg.partial) newMsg = await newMsg.fetch(); } catch { return; }
    if (!newMsg?.author?.bot) return;
    const content = extractMessageText(newMsg);
    if (!content) return;
    updateMessageContent({
      dbPath: this.deployment.history?.db_path,
      platform: "discord",
      platformMessageId: newMsg.id,
      content: normalizeDiscordMessageText(newMsg, { botUserId: this.botUserId }),
    });
  }

  // Increment the channel's bot-exchange count and decide whether to bow out.
  // Never disengages within the grace window; past it the chance ramps up.
  shouldDisengageFromBot(channelId) {
    const n = (this.botExchangeCounts.get(channelId) || 0) + 1;
    this.botExchangeCounts.set(channelId, n);
    if (n <= BOT_EXCHANGE_GRACE) return false;
    const chance = Math.min(1, DISENGAGE_CHANCE_PER_ROUND * (n - BOT_EXCHANGE_GRACE));
    if (Math.random() < chance) {
      this.botExchangeCounts.delete(channelId);
      return true;
    }
    return false;
  }

  shouldIgnore(message) {
    if (!message?.author) return true;
    if (message.author.id === this.botUserId) return true;
    // Ignore other bots unless explicitly whitelisted (bot-to-bot is tier-2).
    if (message.author.bot && !this.botWhitelist.has(message.author.id)) return true;
    if (message.guildId && this.guildAllowlist.size && !this.guildAllowlist.has(message.guildId)) return true;
    return false;
  }

  async processMessage(message) {
    // Partial messages (uncached DMs) need a fetch before content is readable.
    if (message.partial) {
      try { message = await message.fetch(); } catch { return; }
    }
    if (this.shouldIgnore(message)) return;

    // A human speaking resets the bot-exchange counter for the channel.
    if (!message.author.bot) this.botExchangeCounts.delete(message.channelId);

    // Any message from a reminder's owner in the channel where it fired counts
    // as acknowledgment — runs before the mention gate so unmentioned replies
    // still ack.
    if (!message.author.bot) {
      ackRemindersOnReply({
        dbPath: this.deployment.history?.db_path,
        platform: "discord",
        channelId: message.channelId,
        userId: message.author.id,
      });
    }

    const isDM = !message.guildId || message.channel?.type === ChannelType.DM;
    const channel = message.channel;
    const isThread = channel?.isThread?.() === true;
    const hasAttachments = (message.attachments?.size || 0) > 0;
    const rawText = extractMessageText(message);
    if (!rawText && !hasAttachments) return;

    // An answer to a background job's watchdog ask ("keep going" / "stop") is consumed here, never a chat turn.
    if (!message.author.bot && rawText) {
      const watchdogHandled = await handleWatchdogReply({
        channelId: message.channelId,
        threadTs: message.channelId,
        userId: message.author.id,
        text: rawText,
        ts: message.id,
        isAdmin: async () => resolveDiscordUserProfile(
          this.deployment,
          { id: message.author.id, name: message.member?.displayName || message.author.username, email: null },
          { workspace: isDM ? "dm" : message.guildId, adminId: this.adminId },
        ).permissionLevel === "admin",
      });
      if (watchdogHandled) return;
    }

    const isBotMention = isBotMentioned(message, this.botUserId);

    // In guild channels, require a mention unless we're already inside a thread
    // the watcher owns (the watcher handles passive thread replies).
    if (!isDM && !isThread && this.sharedSettings.mention_required_in_channels !== false && !isBotMention) {
      return;
    }
    // Inside a thread without a mention: let the thread-watcher decide. Only the
    // explicit-mention path responds inline here, to avoid double replies.
    if (!isDM && isThread && !isBotMention) {
      return;
    }

    // The thread watcher skips this thread while the inline turn runs.
    const releaseInlineTurn = !isDM && isThread ? this.threadWatcher?.beginInlineTurn?.(channel.id) : null;
    try {
      await this.respondToMessage(message, { isDM, isThread, isBotMention, rawText, hasAttachments });
    } finally {
      releaseInlineTurn?.();
    }
  }

  async respondToMessage(message, { isDM, isThread, isBotMention, rawText, hasAttachments }) {
    const channel = message.channel;
    // Committed to engaging. If the sender is a whitelisted bot, bow out once
    // the back-and-forth runs long so two bots don't loop forever.
    if (message.author.bot && this.shouldDisengageFromBot(channel.id)) {
      try { await channel.send(DISENGAGE_LINES[Math.floor(Math.random() * DISENGAGE_LINES.length)]); } catch {}
      return;
    }

    const workspace = isDM ? "dm" : message.guildId;
    const workspaceLabel = isDM ? "Direct Message" : (message.guild?.name || message.guildId);
    const userInfo = { id: message.author.id, name: message.member?.displayName || message.author.username, email: null };
    const resolution = resolveDiscordUserProfile(this.deployment, userInfo, { workspace, adminId: this.adminId });
    const profile = getProfileDefinition(this.deployment, resolution.profileName);

    // Heads-up DM to the admin when a non-admin DMs the bot (public-server
    // awareness). Cooldown-gated per user; fire-and-forget.
    if (isDM && resolution.permissionLevel !== "admin") {
      this.notifyAdminOfDM(userInfo, rawText).catch(() => {});
    }

    // Resolve the channel we'll actually reply in. A top-level @mention in a
    // guild text channel spins up a thread (mirrors the legacy Discord bot);
    // DMs and existing threads reply in place.
    let targetChannel = channel;
    let createdThread = false;
    if (!isDM && !isThread && this.sharedSettings.auto_thread_on_mention !== false) {
      try {
        const botLabel = this.deployment.identity?.assistant_name || "Chat";
        const nameText = rawText.replace(/<(?:@!?|@&|#)\d+>/g, "").replace(/@(?:everyone|here)\b/g, "");
        const name = (normalizeDiscordText(nameText) || botLabel).slice(0, THREAD_NAME_MAX) || botLabel;
        targetChannel = await message.startThread({ name, autoArchiveDuration: 1440 });
        createdThread = true;
      } catch (err) {
        this.logger.warn?.(`[agents-gateway] thread create failed, replying inline: ${err.message}`);
        targetChannel = channel;
      }
    }

    // On Discord the thread/DM channel IS where we converse and post — use its
    // id for both channelId and threadId so skill output (which posts via the
    // messenger to context.channelId) lands in the right place and history
    // scopes per-thread. Slack keeps these distinct (channel vs thread_ts).
    const channelId = targetChannel.id;
    const threadId = targetChannel.id;
    const channelName = (isDM ? "dm" : (targetChannel.name || channel.name)) || channelId;
    const channelType = isDM ? "dm" : "public";
    const parentChannelName = createdThread ? channel.name : (isThread ? channel.parent?.name : undefined);

    const botRoleIds = new Set(
      [...(message.mentions?.roles?.values?.() || [])]
        .filter((role) => role?.tags?.botId === this.botUserId && role?.id)
        .map((role) => role.id),
    );
    const otherUserInMentions = [...(message.mentions?.users?.keys?.() || [])].some((id) => id !== this.botUserId);
    const otherMentionInText = [...String(rawText || "").matchAll(/<@!?(\d+)>|<@&(\d+)>/g)].some((m) =>
      m[1] ? m[1] !== this.botUserId : !botRoleIds.has(m[2]),
    );
    const mentionsOther = Boolean(!isDM && isBotMention && (otherUserInMentions || otherMentionInText));

    const context = {
      platform: "discord",
      workspace,
      workspaceLabel,
      channelType,
      personId: resolution.personId,
      channelId,
      channelName,
      parentChannelName,
      threadId,
      // Discord threads are channels of their own (channelId = threadId), so say so; the parent channel
      // supplies background context.
      isThread: !isDM && (isThread || createdThread),
      ...(!isDM && (isThread || createdThread) ? { parentChannelId: createdThread ? channel.id : (channel.parentId ?? channel.parent?.id ?? null) } : {}),
      userId: message.author.id,
      userName: userInfo.name,
      userEmail: null,
      permissionLevel: resolution.permissionLevel,
      permissionReason: resolution.reason,
      profileName: resolution.profileName,
      profile,
      isDM,
      isBotMention,
      mentionsOther,
    };

    let text = normalizeDiscordMessageText(message, { botUserId: this.botUserId, botName: this.deployment.identity?.assistant_name || "" });
    // Prose of the user's own message; attached-file text must not drive memory recall.
    const userText = text;
    let images = [];
    if (hasAttachments) {
      try {
        const fileResult = await processDiscordFiles({
          attachments: message.attachments,
          workspace,
          threadId,
          saveAllowed: FILE_SAVE_PERMISSION_LEVELS.has(resolution.permissionLevel) || profile?.can_read_files === true,
          downscaleFactor: this.deployment.images?.downscale_factor,
        });
        images = fileResult.images || [];
        const block = formatFilesBlock(fileResult);
        if (block) text = text ? `${text}\n\n${block}` : block;
        if (fileResult.savedFiles?.length) {
          this.logger.log(`[agents-gateway] discord files ws=${workspace} user=${userInfo.name} saved=${fileResult.savedFiles.length}`);
        }
      } catch (err) {
        this.logger.warn?.(`[agents-gateway] file processing failed: ${err.message}`);
        const note = buildFileFailureNote(message.attachments.size);
        text = text ? `${text}\n\n${note}` : note;
      }
    }
    if (!text && images.length > 0) text = "(image attached — see image input)";
    if (!text) return;

    const eyesPromise = addEyesReaction(message, this.botUserId);
    try {
      const session = getOrCreateConversationSession({
        dbPath: this.deployment.history?.db_path,
        platform: "discord",
        workspace,
        channelId,
        channelName,
        threadId,
        userId: message.author.id,
        userName: userInfo.name,
        isDM,
        metadata: { source: "discord-message" },
      });
      context.sessionId = session.id;
      context.conversationKey = session.conversation_key;

      // New thread has no prior history; existing thread/DM pulls recent context.
      const history = createdThread ? [] : await fetchThreadHistory(targetChannel, this.botUserId, { beforeId: message.id });
      await attachThreadImages(history, { downscaleFactor: this.deployment.images?.downscale_factor });
      await attachThreadTextFiles(history);
      storeDiscordHistoryMessages({
        deployment: this.deployment,
        workspace,
        channelId,
        channelName,
        history,
        threadId,
        channelType,
        sessionId: session.id,
      });

      storeMessage({
        dbPath: this.deployment.history?.db_path,
        sessionId: session.id,
        platform: "discord",
        workspace,
        channelId,
        channelName,
        threadId,
        userId: message.author.id,
        userName: userInfo.name,
        role: "user",
        content: text,
        metadata: { permissionLevel: resolution.permissionLevel, permissionReason: resolution.reason },
        platformMessageId: message.id,
        channelType,
      });

      try { await targetChannel.sendTyping(); } catch {}

      let placeholder = null;
      const toolEvents = [];
      if (!mentionsOther) {
        try { placeholder = await targetChannel.send(suppressed(buildProgressLine(toolEvents))); } catch {}
      }

      const updateProgress = async (toolEvent) => {
        toolEvents.push(toolEvent);
        if (!placeholder) return;
        try { await placeholder.edit(suppressed(buildProgressLine(toolEvents))); } catch {}
      };
      // Verification interim: the current placeholder becomes a standing short
      // reply; a fresh placeholder carries continuing progress.
      const sendInterim = async (interimText) => {
        const formatted = discordifyMarkdown(interimText);
        // The current placeholder becomes the standing interim reply; capture its
        // id for history before spinning up a fresh progress placeholder.
        const interimId = placeholder?.id || null;
        try {
          if (placeholder) await placeholder.edit(suppressed(formatted.slice(0, 2000)));
        } catch {}
        placeholder = null;
        toolEvents.length = 0;
        try { placeholder = await targetChannel.send(suppressed(buildProgressLine(toolEvents))); } catch {}
        storeMessage({
          dbPath: this.deployment.history?.db_path,
          sessionId: session.id,
          platform: "discord",
          workspace,
          channelId,
          channelName,
          threadId,
          userId: this.botUserId,
          userName: this.deployment.identity?.assistant_name || "Assistant",
          role: "assistant",
          content: interimText,
          metadata: { interim: true },
          platformMessageId: interimId,
          channelType,
        });
      };

      let result;
      try {
        result = await this.turnHandler({
          deployment: this.deployment,
          context,
          text,
          userText,
          images,
          history,
          onToolEvent: updateProgress,
          onInterim: sendInterim,
          // Skills run via the Discord messenger; only admins can invoke them
          // (chat tier has skills.enabled:false).
          platformClient: this.messenger,
        });
      } catch (err) {
        this.logger.error(`[agents-gateway] discord handleTurn failed ws=${workspace}: ${err.stack || err.message}`);
        const detail = errorDetailLine(err);
        const notice = `⚠️ ${classifyErrorMessage(err)}${detail ? `\n-# ${detail}` : ""}`;
        if (placeholder) {
          await placeholder.edit({ content: notice.slice(0, 2000), allowedMentions: { parse: [], repliedUser: false } }).catch(() => {});
        } else {
          await targetChannel.send({ content: notice.slice(0, 2000), allowedMentions: { parse: [], repliedUser: false } }).catch(() => {});
        }
        return;
      }

      if (result.silent) {
        if (placeholder) await placeholder.delete().catch(() => {});
        return;
      }

      const { cleanOutput: rawCleanOutput, uploadPaths } = extractUploads(result.text);
      const cleanOutput = discordifyMarkdown(rawCleanOutput);
      // adminFooter comes from the platform-neutral runtime without Discord
      // subtext markup — style it like the tools footer instead of full-size.
      const adminFooter = result.adminFooter
        ? (result.adminFooter.startsWith("-# ") ? result.adminFooter : `-# ${result.adminFooter}`)
        : (result.showModelFooter === false ? "" : buildModelFooter(result));
      const footerParts = [buildToolsFooter(result.toolsUsed), adminFooter];
      const responseText = appendFooters(cleanOutput, ...footerParts);
      const messages = planDiscordReply(cleanOutput, { footers: footerParts });
      const { firstReplyId, incomplete } = await deliverDiscordReply({
        channel: targetChannel,
        placeholder,
        finalDelivery: this.finalDelivery,
        messages,
        notifyUserId: message.author.id,
        logger: this.logger,
      });
      if (firstReplyId === null) {
        this.logger.error?.(`[agents-gateway] discord reply delivery failed ws=${workspace} thread=${threadId}`);
        if (placeholder) {
          try {
            await placeholder.edit({ content: "⚠️ I couldn't post my reply here. Please try again.", allowedMentions: { parse: [], repliedUser: false } });
          } catch {
            await placeholder.delete().catch(() => {});
          }
        }
        return;
      }
      if (incomplete) this.logger.error?.(`[agents-gateway] discord reply delivery incomplete ws=${workspace} thread=${threadId}`);
      if (uploadPaths.length) {
        if (resolution.permissionLevel === "admin" || profile?.can_upload_files === true) {
          await publishDiscordUploads({ channel: targetChannel, uploadPaths, allowedRoots: this.deployment.uploads?.allowed_roots, logger: this.logger });
        } else {
          this.logger.log?.(`[agents-gateway] discord upload skipped for non-elevated requester: ${uploadPaths.length} path(s)`);
        }
      }
      this.logger.log(
        `[agents-gateway] discord reply ws=${workspace} session=${session.id} model=${result.model} tier=${result.tier || "fixed"} reason=${result.reason}${result.cache ? ` cache_read=${result.cache.read} cache_create=${result.cache.create}` : ""}${formatVerificationLog(result.verification)}`,
      );

      storeMessage({
        dbPath: this.deployment.history?.db_path,
        sessionId: session.id,
        platform: "discord",
        workspace,
        channelId,
        channelName,
        threadId,
        userId: this.botUserId,
        userName: this.deployment.identity?.assistant_name || "Assistant",
        role: "assistant",
        content: responseText,
        metadata: buildAssistantTurnMetadata(result, incomplete ? { deliveryIncomplete: true } : {}),
        platformMessageId: firstReplyId,
        channelType,
      });
      trackSessionActivity({ dbPath: this.deployment.history?.db_path, sessionId: session.id, increment: 2 });

      // Register the thread for passive watching (guild threads only — DMs and
      // top-level channels aren't polled).
      if (!isDM && (createdThread || isThread)) {
        this.threadWatcher?.registerThread({
          threadId,
          channelId: targetChannel.parentId ?? targetChannel.parent?.id ?? channelId,
          workspace,
          botMessageId: firstReplyId,
        });
      }
    } finally {
      await (await eyesPromise)();
    }
  }
}
