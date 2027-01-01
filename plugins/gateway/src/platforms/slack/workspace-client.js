import { App, webApi } from "@slack/bolt";
import { createOwnPostTracker } from "./own-posts.js";
import { resolveSlackUserProfile, getProfileDefinition } from "../../config/resolve-profile.js";
import { isDmAllowed, slackChannelVisibility } from "../../runtime/acl.js";
import { handleTurn } from "../../runtime/turn-handler.js";
import { classifyErrorMessage, detectStopCommand, errorDetailLine } from "../../runtime/thread-utils.js";
import { formatVerificationLog } from "../../runtime/verification.js";
import { getOrCreateConversationSession, getWatchedThread, stopWatchingThread, storeMessage, trackSessionActivity } from "../../history/store.js";
import { buildAssistantTurnMetadata } from "../../history/tool-trace.js";
import { SlackThreadWatcher } from "./thread-watcher.js";
import { SlackUserIdentities, checkChannelMembership, isSlackDmChannel, isSlackDmEvent } from "./user-identities.js";
import { appendSlackFooters, buildModelFooter, buildProgressLine, buildSlackBlocks, buildToolsFooter, planSlackReply } from "./status-formatter.js";
import { handleReaction } from "../../runtime/skills/index.js";
import { handleWatchdogReply } from "../../runtime/skills/watchdog.js";
import { loadSkill } from "../../runtime/skills/discover.js";
import { start as startSkillRunner } from "../../runtime/skills/runner.js";
import { buildSlackObservers } from "./observer-plugins.js";
import { SlackAmbientResponder, checkStaffMention, slackTsMs } from "./ambient-replies.js";
import { loadSlackAppHome, publishSlackHomeErrorSafely, resolveSlackAppHomeAccess } from "./app-home.js";
import { registerMessenger, unregisterMessenger } from "../../services/reminders/messengers.js";
import { ackReminderByMessage, ackRemindersOnReply } from "../../services/reminders/store.js";
import { isReminderAckReaction } from "../../services/reminders/ack-reactions.js";
import { baseReactionName } from "./reaction-name.js";
import {
  lookupUser,
  normalizeSlackText,
  normalizeSlackTextWithLookups,
  extractUploads,
  uploadFilesToThread,
  fetchThreadHistory,
  attachThreadImages,
  attachThreadTextFiles,
  storeSlackHistoryMessages,
  addReaction,
  removeReaction,
  slackifyMarkdown,
  resolveSlackChannelName,
  flattenMessageText,
  chunkSlackMessage,
  slackTableBlocksText,
} from "./helpers.js";
import { buildSlackFallbackText } from "./status-formatter.js";
import { processSlackFiles } from "./file-download.js";
import { SlackNativeStatus } from "./native-status.js";
import { formatFilesBlock, buildFileFailureNote, FILE_SAVE_PERMISSION_LEVELS } from "../../runtime/file-intake.js";
import {
  createSlackBridgeIo,
  normalizeSlackBridgeEvent,
  postSessionBridgeError,
  resolveSessionBridgeIdentity,
} from "./session-bridge-seam.js";

const DEFAULT_DM_REFUSAL = "Sorry, I don't reply to direct messages here. Please ask in a public channel.";

function renderReactionPrompt(template, values) {
  return String(template || "").replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, key) => values[key] ?? "");
}

function matchesAnyPattern(text, patterns = []) {
  if (!Array.isArray(patterns) || patterns.length === 0) return true;
  return patterns.some((pattern) => {
    try {
      return new RegExp(String(pattern), "i").test(text);
    } catch {
      return false;
    }
  });
}

// Legacy normalization (every `<@…>` removed) that trigger patterns are also matched against.
function stripSlackUserMentions(text = "") {
  return String(text).replace(/<@[^>]+>/g, "").trim();
}

// Whether the reacted message was posted by this bot. `item_user` on the
// reaction event is the fallback when the message itself could not be fetched.
export function isOwnReactedMessage({ reacted, itemUser, botUserId, botId }) {
  const author = reacted?.user || itemUser;
  if (botUserId && author === botUserId) return true;
  return Boolean(botId && reacted?.bot_id === botId);
}

export function findConfiguredReactionTrigger({ deployment, reaction, messageText, legacyMessageText, fromBot = false }) {
  const triggers = Array.isArray(deployment?.reactions?.triggers)
    ? deployment.reactions.triggers
    : [];
  if (!triggers.length) return null;

  const normalized = baseReactionName(reaction);
  return triggers.find((candidate) => {
    const emojis = Array.isArray(candidate?.emojis) ? candidate.emojis.map(baseReactionName) : [];
    if (!emojis.includes(normalized)) return false;
    if (candidate.only_bot_messages && !fromBot) return false;
    return matchesAnyPattern(messageText || "", candidate.message_text_matches)
      || (legacyMessageText != null && matchesAnyPattern(legacyMessageText, candidate.message_text_matches));
  }) || null;
}

// Messages a `once_per_message` trigger already fired on, keyed by
// trigger/channel/ts. In-memory: a gateway restart forgets them, which only
// re-allows one extra turn per message. Bounded by age and size.
const FIRED_TRIGGER_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const FIRED_TRIGGER_MAX = 10_000;
const firedTriggers = new Map();

/**
 * Returns true when `trigger` may fire on the reacted message, and records the
 * claim. A trigger with `once_per_message: true` fires at most once per
 * message: later reactions on it (a second 👍, another user agreeing) are
 * ignored instead of opening a turn that has nothing left to act on.
 */
export function claimReactionTrigger({ trigger, channel, ts, now = Date.now() }) {
  if (trigger?.once_per_message !== true) return true;
  const key = `${trigger.name || "unnamed"}:${channel}:${ts}`;
  const firedAt = firedTriggers.get(key);
  if (firedAt != null && now - firedAt < FIRED_TRIGGER_TTL_MS) return false;
  firedTriggers.delete(key);
  firedTriggers.set(key, now);
  while (firedTriggers.size > FIRED_TRIGGER_MAX) {
    firedTriggers.delete(firedTriggers.keys().next().value);
  }
  return true;
}

export function resetReactionTriggerClaims() {
  firedTriggers.clear();
}

async function fetchReactedMessage(client, channel, ts) {
  try {
    const result = await client.reactions.get({
      channel,
      timestamp: ts,
      full: true,
    });
    if (result?.message) return result.message;
  } catch {}

  try {
    const result = await client.conversations.history({
      channel,
      latest: ts,
      inclusive: true,
      limit: 1,
    });
    return result?.messages?.[0] || null;
  } catch {
    return null;
  }
}

/**
 * One Slack workspace's worth of Bolt App, thread watcher, and message
 * processing. The coordinator (SlackGatewayAdapter) constructs one of these
 * per entry in platforms.slack.workspaces.
 *
 * Every event handler closes over `this.workspace` so the runtime contract
 * (platform, workspace, channel, thread, user, ...) stays consistent regardless
 * of which workspace produced the event.
 */
const SELF_POST_SETTLE_MS = 1500;
const SELF_POST_SUBTYPES = new Set(["file_share", "thread_broadcast", "bot_message"]);

// Bolt drops the bot's own events by default; the gateway wants them so it can
// record posts made on the bot token from outside a conversation.
export function buildBoltAppOptions({ botToken, appToken, socketMode }) {
  return { token: botToken, appToken, socketMode, ignoreSelf: false };
}

function describeEventFiles(event) {
  const files = Array.isArray(event?.files) ? event.files : [];
  if (!files.length) return "";
  const names = files.map((file) => [file.name || file.title || "file", file.mimetype].filter(Boolean).join(" "));
  return `[shared ${files.length === 1 ? "file" : "files"}: ${names.join(", ")}]`;
}

export class SlackWorkspaceClient {
  constructor({ deployment, workspace, botToken, appToken, userIdentities = [], sharedSettings = {}, sessionBridge = null, logger = console, turnHandler = handleTurn }) {
    this.deployment = deployment;
    this.turnHandler = turnHandler;
    this.workspace = workspace;
    this.botToken = botToken;
    this.appToken = appToken;
    this.sharedSettings = sharedSettings;
    this.sessionBridge = sessionBridge;
    this.logger = logger;
    this.userIdentityConfig = userIdentities;
    this.userIdentities = new SlackUserIdentities({
      identities: this.userIdentityConfig,
      botClient: null,
      botUserId: "",
      createClient: (token) => new webApi.WebClient(token),
      workspace: this.workspace,
      logger: this.logger,
    });
    this.app = null;
    this.botUserId = null;
    this.botId = null;
    this.ownPosts = createOwnPostTracker();
    this.nativeStatus = new SlackNativeStatus({ deployment, workspace, logger });
    // Echoes can beat the post call's own response; give the tracker a moment.
    this.selfPostSettleMs = SELF_POST_SETTLE_MS;
    this.workspaceId = null;
    this.threadWatcher = null;
    this.appHome = null;
    // Deployment-registered observers (platforms.slack.observer_dirs), built
    // per workspace in start() so a factory can opt out of workspaces it
    // doesn't watch — e.g. a custom hosting-alerts watcher.
    this.observers = [];
    // Admin DM-notify state: per-user cooldown (userId → lastNotifiedMs) plus a
    // lazily resolved admin user id (undefined = unresolved, null = none found).
    this.dmNotifyCooldowns = new Map();
    this.adminUserId = undefined;
  }

  // Find the admin person's Slack user id for this workspace: `people.*` config
  // slack_ids first, then users.lookupByEmail on their emails. Resolved once
  // per process; null result is cached too so a workspace with no reachable
  // admin doesn't retry every DM.
  async resolveAdminUserId(client) {
    if (this.adminUserId !== undefined) return this.adminUserId;
    this.adminUserId = null;
    const people = this.deployment.people || {};
    for (const [personId, person] of Object.entries(people)) {
      if (personId === "admins" || personId === "slack_users") continue;
      if (!person || typeof person !== "object" || !person.admin) continue;
      const mapped = person.slack_ids?.[this.workspace];
      if (mapped) {
        this.adminUserId = mapped;
        return mapped;
      }
      const emails = Array.isArray(person.emails) ? person.emails : (person.email ? [person.email] : []);
      for (const email of emails.filter(Boolean)) {
        try {
          const res = await client.users.lookupByEmail({ email });
          if (res?.user?.id) {
            this.adminUserId = res.user.id;
            return this.adminUserId;
          }
        } catch {
          // users_not_found or missing scope — try the next email.
        }
      }
    }
    return this.adminUserId;
  }

  async refuseDm(client, event) {
    const message = this.deployment.acl?.workspaces?.[this.workspace]?.dms?.refusal_message || DEFAULT_DM_REFUSAL;
    try {
      await client.chat.postMessage({
        channel: event.channel,
        text: message,
        ...(event.thread_ts ? { thread_ts: event.thread_ts } : {}),
      });
    } catch (err) {
      this.logger.warn?.(`[agents-gateway] Slack DM refusal failed ws=${this.workspace}: ${err.message}`);
    }
  }

  // DM the admin when a non-admin DMs the bot. 5-min cooldown per user so a
  // chatty stranger can't spam the admin's DMs. Mirrors the Discord client's
  // notifyAdminOfDM. Best-effort throughout. Refused DMs have their own toggle.
  async notifyAdminOfDM(client, userId, userName, text, { refused = false } = {}) {
    const setting = refused ? "dm_refused_notify" : "dm_admin_notify";
    if (this.sharedSettings[setting] === false) return;
    const COOLDOWN_MS = 5 * 60 * 1000;
    const last = this.dmNotifyCooldowns.get(userId) || 0;
    if (Date.now() - last < COOLDOWN_MS) return;
    this.dmNotifyCooldowns.set(userId, Date.now());
    try {
      const adminId = await this.resolveAdminUserId(client);
      if (!adminId || adminId === userId) return;
      const preview = String(text || "").slice(0, 300).replace(/\n/g, "\n> ");
      await client.chat.postMessage({
        channel: adminId,
        text: `${refused ? ":no_entry: Refused DM" : ":incoming_envelope: Non-admin DM"} from *${userName}* (\`${userId}\`) in \`${this.workspace}\` Slack:\n> ${preview}`,
      });
    } catch (err) {
      this.logger.warn?.(`[agents-gateway] admin DM notify failed ws=${this.workspace}: ${err.message}`);
    }
  }

  async start() {
    if (!this.botToken) throw new Error(`Slack bot token missing for workspace "${this.workspace}"`);
    if (!this.appToken) throw new Error(`Slack app token missing for workspace "${this.workspace}"`);

    this.app = new App(buildBoltAppOptions({
      botToken: this.botToken,
      appToken: this.appToken,
      socketMode: this.sharedSettings.socket_mode !== false,
    }));

    const auth = await this.app.client.auth.test();
    this.botUserId = auth.user_id;
    this.botId = auth.bot_id || null;
    this.workspaceId = auth.team_id;
    this.userIdentities = new SlackUserIdentities({
      identities: this.userIdentityConfig,
      botClient: this.app.client,
      botUserId: this.botUserId,
      createClient: (token) => new webApi.WebClient(token),
      workspace: this.workspace,
      logger: this.logger,
    });
    await this.userIdentities.start();
    await this.sessionBridge?.registerSlackWorkspace?.({ workspace: this.workspace, workspaceId: this.workspaceId, client: this.app.client, botToken: this.botToken, botUserId: this.botUserId });
    this.threadWatcher = new SlackThreadWatcher({
      deployment: this.deployment,
      slackClient: this.app.client,
      botUserId: this.botUserId,
      botToken: this.botToken,
      workspace: this.workspace,
      workspaceId: this.workspaceId,
      sessionBridge: this.sessionBridge,
      rememberOwnPost: (ts) => this.ownPosts.remember(ts),
      nativeStatus: this.nativeStatus,
      logger: this.logger,
      helpers: {
        normalizeSlackText,
        normalizeSlackTextWithLookups,
        extractUploads,
        uploadFilesToThread,
        lookupUser,
        resolveUser: resolveSlackUserProfile,
        getProfile: getProfileDefinition,
        fetchThreadHistory,
        storeSlackHistoryMessages,
        slackifyMarkdown,
      },
    });
    this.threadWatcher.start();
    this.ambientResponder = new SlackAmbientResponder({
      deployment: this.deployment,
      workspace: this.workspace,
      client: this.app.client,
      botUserId: this.botUserId,
      logger: this.logger,
      onReply: ({ channel, group, text, replyNote }) => this.processMessage({
        event: {
          channel: channel.id,
          channel_type: channel.isPrivate ? "group" : "channel",
          ts: group.head.ts,
          user: group.head.user,
          text,
          files: group.messages.flatMap((m) => m.files || []),
        },
        client: this.app.client,
        say: (message) => this.app.client.chat.postMessage({ channel: channel.id, ...message }),
        forceReply: true,
        ambientNote: replyNote,
      }),
    });
    this.ambientResponder.start();
    this.appHome = await loadSlackAppHome(this.deployment, {
      workspace: this.workspace,
      logger: this.logger,
    });
    if (this.appHome) {
      this.logger.log(`[agents-gateway] Slack App Home loaded for ${this.workspace}: ${this.appHome.name}`);
    }

    this.observers = buildSlackObservers({
      factories: this.deployment.__slackObservers,
      api: {
        deployment: this.deployment,
        workspace: this.workspace,
        logger: this.logger,
        gateway: { resolveSlackUserProfile, getProfileDefinition, loadSkill, startSkillRunner },
      },
    });

    this.app.event("app_mention", async ({ event }) => {
      // Slack emits both `app_mention` and `message` for channel mentions.
      // The `message` handler already covers mention-gated replies, so keep
      // this as a no-op (receipt log only) to avoid duplicate responses.
      this.logger.log(`[slack-recv] event=app_mention ws=${this.workspace} channel=${event.channel} ts=${event.ts} thread=${event.thread_ts || "-"} user=${event.user || "?"}`);
    });

    this.app.event("message", async ({ event, client, say }) => {
      this.logger.log(`[slack-recv] event=message ws=${this.workspace} channel=${event.channel} ts=${event.ts} thread=${event.thread_ts || "-"} user=${event.user || event.bot_id || "?"} subtype=${event.subtype || "-"}`);
      await this.onMessage({ event, client, say });
    });

    if (this.appHome) {
      const appHomeAccess = (client, userId) => resolveSlackAppHomeAccess({
        deployment: this.deployment,
        client,
        userId,
        workspace: this.workspace,
        allowedProfiles: this.appHome.allowedProfiles,
        logger: this.logger,
      });

      this.app.event("app_home_opened", async ({ event, client }) => {
        if (event.tab && event.tab !== "home") return;
        this.logger.log(`[slack-recv] event=app_home_opened ws=${this.workspace} user=${event.user || "?"}`);
        try {
          const { allowed, access } = await appHomeAccess(client, event.user);
          if (!allowed) {
            this.logger.log(`[agents-gateway] Slack App Home denied ws=${this.workspace} user=${event.user || "?"} profile=${access?.profileName || "?"}`);
            await publishSlackHomeErrorSafely(client, event.user, "This App Home is not available for your account.", this.logger);
            return;
          }
          await this.appHome.handleOpened({ event, client, user: event.user, access });
        } catch (err) {
          this.logger.error?.(`[agents-gateway] Slack App Home failed ws=${this.workspace} user=${event.user || "?"}: ${err.stack || err.message}`);
          await publishSlackHomeErrorSafely(client, event.user, "This App Home could not be rendered right now. Try opening it again in a moment.", this.logger);
        }
      });

      if (this.appHome.handleAction) {
        this.app.action(this.appHome.actionPattern, async ({ ack, body, action, client }) => {
          // Only Home-view actions belong to the App Home module; leave the
          // same action_id in a message or modal to whoever owns it.
          if (body?.view?.type !== "home") return;
          await ack();
          const userId = body?.user?.id;
          try {
            const { allowed, access } = await appHomeAccess(client, userId);
            if (!allowed) {
              this.logger.log(`[agents-gateway] Slack App Home action denied ws=${this.workspace} user=${userId || "?"} action=${action?.action_id || "?"} profile=${access?.profileName || "?"}`);
              return;
            }
            await this.appHome.handleAction({ body, action, client, user: userId, access });
          } catch (err) {
            this.logger.error?.(`[agents-gateway] Slack App Home action failed ws=${this.workspace} action=${action?.action_id || "?"}: ${err.stack || err.message}`);
            await publishSlackHomeErrorSafely(client, userId, "This App Home could not be refreshed right now. Try again in a moment.", this.logger);
          }
        });
      }
    }

    this.app.event("reaction_added", async ({ event, client }) => {
      await this.onReactionAdded({ event, client });
    });

    await this.app.start();
    registerMessenger("slack", this.workspace, this.app.client);
    this.logger.log(`[agents-gateway] Slack workspace client started: ${this.workspace}`);
  }

  async onReactionAdded({ event, client }) {
    if (!event || event.user === this.botUserId) return;
    const itemChannel = event.item?.channel;
    const isDM = isSlackDmChannel(itemChannel);
    if (isDM && !(await this.isBotDmChannel(itemChannel, client))) {
      this.logger.log(`[slack-identities] ws=${this.workspace} channel=${itemChannel} ts=${event.item?.ts || "-"} ignored reaction: bot is not a member of DM`);
      return;
    }
    if (isReminderAckReaction(event.reaction, this.deployment.reminders)) {
      const acked = ackReminderByMessage({
        dbPath: this.deployment.history?.db_path,
        platform: "slack",
        messageTs: event.item?.ts,
        userId: event.user,
      });
      if (acked) {
        this.logger.log(`[reminders] #${acked.id} acknowledged via reaction ws=${this.workspace} user=${event.user}`);
        try { await client.reactions.add({ channel: event.item.channel, timestamp: event.item.ts, name: "v" }); } catch {}
        return;
      }
    }
    if (this.observers.some((observer) => typeof observer.onReaction === "function") && itemChannel) {
      const channelName = await resolveSlackChannelName(client, itemChannel, { isDM });
      for (const observer of this.observers) {
        if (typeof observer.onReaction !== "function") continue;
        try {
          const handled = await observer.onReaction({ event, client, channelName });
          if (handled) return;
        } catch (err) {
          this.logger.warn?.(`[slack-observers] ${observer.name} onReaction failed:`, err.message);
        }
      }
    }
    const skillReactionHandled = await handleReaction({
      deployment: this.deployment,
      workspace: this.workspace,
      client,
      userId: event.user,
      ackTs: event.item?.ts,
      channelId: itemChannel,
      threadTs: event.item?.thread_ts || event.item?.ts,
      emoji: event.reaction,
    }).catch((err) => {
      this.logger.error("[skills] reaction handler error:", err.message);
      return false;
    });
    if (skillReactionHandled) return;

    await this.handleConfiguredReactionTrigger({ event, client }).catch((err) => {
      this.logger.error("[reactions] trigger handler error:", err.message);
    });
  }

  async routeMessage(event, client) {
    if (this.userIdentities) {
      return this.userIdentities.route(event, { botClient: client });
    }
    if (!isSlackDmEvent(event)) return { kind: "bot" };
    const { status, code } = await checkChannelMembership(client, event?.channel);
    if (status === "member") return { kind: "bot" };
    if (status === "error") {
      this.logger.warn?.(`[slack-identities] ws=${this.workspace} DM membership check failed actor=bot channel=${event?.channel || "-"} error=${code} (failing closed)`);
    }
    return {
      kind: "ignore",
      reason: status === "error" ? "DM membership check failed" : "DM of neither the bot nor a user identity",
    };
  }

  async isBotDmChannel(channel, client) {
    if (!isSlackDmChannel(channel)) return false;
    if (this.userIdentities) {
      if (typeof this.userIdentities.isBotDm === "function") {
        return this.userIdentities.isBotDm(channel, { botClient: client });
      }
      const route = await this.userIdentities.route({ channel, channel_type: "im" }, { botClient: client });
      return route?.kind === "bot";
    }
    const { status, code } = await checkChannelMembership(client, channel);
    if (status === "error") {
      this.logger.warn?.(`[slack-identities] ws=${this.workspace} DM membership check failed actor=bot channel=${channel} error=${code} (failing closed)`);
    }
    return status === "member";
  }

  // A DM to a delegated user identity, or a channel message that mentions it,
  // runs as that identity; the identity's own DMs and DMs that belong to
  // nobody here never start a turn.
  async onMessage({ event, client, say }) {
    if (!event) return;
    // Our own posts are never turns: not for identities, the session bridge,
    // observers, or a reply. History still records them.
    if (this.isOwnEvent(event)) {
      await this.storeSelfPost({ event, client });
      return;
    }
    const route = await this.routeMessage(event, client);
    if (route.kind === "ignore") {
      this.logger.log(`[slack-identities] ws=${this.workspace} channel=${event.channel} ts=${event.ts} ignored: ${route.reason}`);
      return;
    }
    if (route.kind === "identity") {
      const { identity } = route;
      await this.processMessage({
        event,
        client: identity.client,
        say: (message) => identity.client.chat.postMessage({ channel: event.channel, ...message }),
        forceReply: false,
        identity,
      });
      return;
    }
    await this.processMessage({ event, client, say, forceReply: false });
  }

  async stop() {
    this.ambientResponder?.stop();
    unregisterMessenger("slack", this.workspace);
    try { await this.app?.stop?.(); } catch {}
  }

  /** A stop request in a watched thread ends the watch with ✌️ and no model turn, whichever path delivered it. */
  async handleThreadStop({ client, event, isDM, text, assistantName }) {
    if (isDM || !event.thread_ts || !detectStopCommand(text, assistantName)) return false;
    const dbPath = this.deployment.history?.db_path;
    const watched = getWatchedThread({ dbPath, threadTs: event.thread_ts, channelId: event.channel });
    if (!watched || watched.status !== "active") return false;
    stopWatchingThread({ dbPath, threadTs: event.thread_ts, channelId: event.channel });
    this.logger.log(`[agents-gateway] watch stopped by mention ws=${this.workspace} thread=${event.thread_ts} user=${event.user || "?"}`);
    try { await client.reactions.add({ channel: event.channel, timestamp: event.ts, name: "v" }); } catch {}
    return true;
  }

  async handleConfiguredReactionTrigger({ event, client }) {
    if (!event?.item?.channel || !event?.item?.ts) return false;
    const isDM = isSlackDmChannel(event.item.channel);
    if (isDM && !(await this.isBotDmChannel(event.item.channel, client))) return false;

    const reacted = await fetchReactedMessage(client, event.item.channel, event.item.ts);
    const reactedText = await normalizeSlackTextWithLookups(client, reacted?.text || "", { botUserId: this.botUserId, botName: this.deployment.identity?.assistant_name });
    const reaction = baseReactionName(event.reaction);
    const trigger = findConfiguredReactionTrigger({
      deployment: this.deployment,
      reaction,
      messageText: reactedText,
      legacyMessageText: stripSlackUserMentions(reacted?.text || ""),
      fromBot: isOwnReactedMessage({ reacted, itemUser: event.item_user, botUserId: this.botUserId, botId: this.botId }),
    });
    if (!trigger?.prompt) return false;

    const channelName = await resolveSlackChannelName(client, event.item.channel, { isDM });
    const threadTs = reacted?.thread_ts || reacted?.ts || event.item.ts;
    const prompt = renderReactionPrompt(trigger.prompt, {
      emoji: reaction,
      channel: channelName,
      user: event.user,
      message_ts: event.item.ts,
      message_text: reactedText.slice(0, 3000),
    }).trim();
    if (!prompt) return false;

    // Claimed before the turn runs, so two reactions arriving together cannot both fire.
    if (!claimReactionTrigger({ trigger, channel: event.item.channel, ts: event.item.ts })) {
      this.logger.log(`[reactions] skip trigger=${trigger.name || "unnamed"} reason=already_fired emoji=${reaction} ws=${this.workspace} channel=${event.item.channel} message=${event.item.ts}`);
      return false;
    }

    await this.processMessage({
      event: {
        channel: event.item.channel,
        ...(isDM ? { channel_type: "im" } : {}),
        thread_ts: threadTs,
        ts: event.event_ts || `${Date.now() / 1000}`,
        user: event.user,
        text: prompt,
        subtype: undefined,
      },
      client,
      say: (message) => client.chat.postMessage({ channel: event.item.channel, ...message }),
      forceReply: true,
    });
    this.logger.log(`[reactions] trigger=${trigger.name || "unnamed"} emoji=${reaction} ws=${this.workspace} channel=${event.item.channel} thread=${threadTs}`);
    return true;
  }

  isOwnEvent(event) {
    if (!event) return false;
    if (event.user && event.user === this.botUserId) return true;
    return event.subtype === "bot_message" && Boolean(this.botId) && event.bot_id === this.botId;
  }

  rememberPosted(result) {
    this.ownPosts.remember(result?.ts);
    return result;
  }

  // Records a message posted as the bot by something other than this gateway
  // (crons, scripts on the bot token). Same bot user, so Slack vouches for the
  // author. Echoes of this gateway's own posts are claimed from the tracker
  // and skipped; the unique platform message id catches any that slip past.
  async storeSelfPost({ event, client }) {
    // System subtypes (channel_join, channel_topic, ...) are not things we said.
    if (event.subtype && !SELF_POST_SUBTYPES.has(event.subtype)) return;
    const dbPath = this.deployment.history?.db_path;
    if (!dbPath) return;
    if (this.selfPostSettleMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.selfPostSettleMs));
    }
    if (this.ownPosts.has(event.ts)) return;
    const content = flattenMessageText(event) || event.text || describeEventFiles(event);
    if (!content) return;
    const isDM = isSlackDmEvent(event);
    const channelName = await resolveSlackChannelName(client, event.channel, { isDM });
    storeMessage({
      dbPath,
      platform: "slack",
      workspace: this.workspace,
      channelId: event.channel,
      channelName,
      threadId: event.thread_ts || (isDM ? undefined : event.ts),
      userId: this.botUserId,
      userName: this.deployment.identity?.assistant_name || "Assistant",
      role: "assistant",
      content,
      metadata: { source: "self-event" },
      platformMessageId: event.ts,
      channelType: event.channel_type,
    });
    this.logger.log(`[slack-self-post] stored ws=${this.workspace} channel=${event.channel} ts=${event.ts} thread=${event.thread_ts || "-"}`);
  }

  // `identity`: set when the message is a DM to a delegated user identity or a
  // channel message that mentions it (user-identities.js). The turn is the
  // same; the account's user id takes the bot's place (mentions, history roles,
  // stored assistant rows) and its token reads files and posts the reply, since
  // the bot may not be in that conversation.
  // Staff top-level posts that only mention the bot ("you can tag @Bot") get no reply.
  async isPassingStaffMention({ client, event, user, resolution, assistantName, selfUserId }) {
    const config = this.ambientResponder?.config;
    if (!config?.staffMentionCheck) return false;
    const mention = new RegExp(`<@${selfUserId}(?:\\|[^>]*)?>`, "g");
    let verdict;
    try {
      verdict = await checkStaffMention({
        config,
        person: { userId: event.user, email: user.email, profileName: resolution.profileName, permissionLevel: resolution.permissionLevel },
        atMs: slackTsMs(event.ts),
        text: await normalizeSlackTextWithLookups(client, String(event.text || "").replace(mention, `@${assistantName}`), { botUserId: selfUserId }),
        userName: user.name,
        channelName: await resolveSlackChannelName(client, event.channel, { isDM: false }),
        assistantName,
      });
    } catch (error) {
      // Fails open like the classifier: a lookup failure answers the mention.
      this.logger.warn?.(`[mention-check] failed ws=${this.workspace} channel=${event.channel} ts=${event.ts}: ${error.message}`);
      return false;
    }
    if (!verdict) return false;
    this.logger.log(`[mention-check] ${verdict.reply ? "reply" : "skip"} ws=${this.workspace} channel=${event.channel} ts=${event.ts} user=${event.user} category=${verdict.category} reason=${JSON.stringify(verdict.reason)}`);
    return !verdict.reply;
  }

  /** Offers a channel message to each observer in order; true when one consumed it. */
  async notifyObservers({ event, client }) {
    if (!this.observers.some((observer) => typeof observer.onMessage === "function")) return false;
    const channelName = await resolveSlackChannelName(client, event.channel, { isDM: false });
    for (const observer of this.observers) {
      if (typeof observer.onMessage !== "function") continue;
      try {
        if (await observer.onMessage({ event, client, channelName })) return true;
      } catch (err) {
        this.logger.warn?.(`[slack-observers] ${observer.name} onMessage failed:`, err.message);
      }
    }
    return false;
  }

  // Whatever path a turn leaves by, its native status (if one was set) is cleared.
  async processMessage(args) {
    const turnStatus = { handle: null };
    try {
      return await this.runMessage({ ...args, turnStatus });
    } finally {
      turnStatus.handle?.clear();
    }
  }

  async runMessage({ event, client, say, forceReply, identity = null, ambientNote = null, turnStatus = { handle: null } }) {
    if (!event) return;
    const selfUserId = identity?.userId || this.botUserId;
    const slackToken = identity?.token || this.botToken;
    const assistantName = identity?.name || this.deployment.identity?.assistant_name || "Assistant";
    // Integration posts (Alertmanager webhooks) arrive as bot_message, often with
    // attachments and no text; observers see them, they never start a turn.
    if (event.subtype === "bot_message") {
      if (!isSlackDmEvent(event) && !ambientNote) await this.notifyObservers({ event, client });
      return;
    }
    // Allow file uploads with no caption to flow through. Slack still emits a
    // regular `message` event for file uploads in most cases; legacy file_share
    // is the explicit allow-listed subtype.
    if (event.subtype && event.subtype !== "file_share") return;
    const hasFiles = Array.isArray(event.files) && event.files.length > 0;
    if (!event.text && !hasFiles) return;

    const isDM = isSlackDmEvent(event);
    // An answer to a background job's watchdog ask ("keep going" / "stop") is consumed here, never a chat turn.
    if (event.user && event.user !== selfUserId && !event.bot_id && !identity) {
      const watchdogHandled = await handleWatchdogReply({
        channelId: event.channel,
        threadTs: event.thread_ts || null,
        userId: event.user,
        text: event.text || "",
        ts: event.ts,
        isAdmin: async () => resolveSlackUserProfile(this.deployment, await lookupUser(client, event.user), { workspace: this.workspace }).permissionLevel === "admin",
      });
      if (watchdogHandled) return;
    }
    // Live-session ingress stays on the bot's own DMs; an identity's DM is not a canonical admin DM.
    // Ambient turns re-run a message the bridge and observers already saw.
    if (this.sessionBridge && event.user && !identity && !ambientNote) {
      const bridgeEvent = normalizeSlackBridgeEvent(event, {
        workspaceId: this.workspaceId,
        isDm: isDM,
      });
      const identity = resolveSessionBridgeIdentity(
        this.deployment,
        this.workspace,
        event.user,
      );
      const io = createSlackBridgeIo(client, {
        channelId: bridgeEvent.channelId,
        threadTs: bridgeEvent.threadTs,
        botUserId: selfUserId,
      });
      try {
        const result = await this.sessionBridge.routeInbound({
          event: bridgeEvent,
          identity,
          io,
          workspace: this.workspace,
        });
        if (result?.handled === true) return;
        if (result?.handled !== false) {
          throw new Error("session bridge returned an invalid ingress disposition");
        }
      } catch {
        this.logger.error?.('[session-bridge] Slack ingress failed');
        await postSessionBridgeError(io);
        return;
      }
    }
    if (!isDM && !ambientNote && await this.notifyObservers({ event, client })) return;

    if (!event.user) return;
    // Any message from a reminder's owner in the channel where it fired counts
    // as acknowledgment — runs before the mention gate so unmentioned channel
    // replies still ack. Bots never own reminders, so no bot check needed.
    ackRemindersOnReply({
      dbPath: this.deployment.history?.db_path,
      platform: "slack",
      channelId: event.channel,
      userId: event.user,
    });
    const isInThread = Boolean(event.thread_ts);
    // A table posted with the message lives only in its blocks. The mention
    // gate still reads only the typed text: a bot listed in a cell is not a
    // request.
    const eventText = [event.text || "", slackTableBlocksText(event.blocks)].filter(Boolean).join("\n\n");
    const isBotMention = selfUserId && (event.text || "").includes(`<@${selfUserId}>`);
    const escapedSelfId = selfUserId ? selfUserId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "";
    const mentionsOther = Boolean(
      !isDM && isBotMention && selfUserId && new RegExp(`<@(?!${escapedSelfId}[|>])[A-Za-z0-9_-]+(?:\\|[^>]*)?>`).test(event.text || ""),
    );
    if (!isDM && !forceReply && this.sharedSettings.mention_required_in_channels !== false && !isBotMention) {
      return;
    }

    // DM threading: stay inline by default. @-mention the bot at the top level
    // of a DM to start a new thread; subsequent in-thread replies continue
    // there without needing the tag.
    const dmThreadTs = isInThread
      ? event.thread_ts
      : (isBotMention ? event.ts : undefined);

    const user = await lookupUser(client, event.user);
    if (user.isBot) return;

    const resolution = resolveSlackUserProfile(this.deployment, user, { workspace: this.workspace });
    // Refused DMs get a canned reply and an admin notice, then stop: no model or history.
    if ((isDM || event.channel_type === "mpim") && !isDmAllowed(this.deployment, this.workspace, resolution)) {
      this.logger.log(`[agents-gateway] Slack DM refused ws=${this.workspace} user=${event.user} profile=${resolution.profileName}`);
      await this.refuseDm(client, event);
      this.notifyAdminOfDM(client, event.user, user.name, normalizeSlackText(eventText), { refused: true }).catch(() => {});
      return;
    }
    if (!isDM && event.channel_type !== "mpim" && !forceReply && !identity && !isInThread && isBotMention
      && await this.isPassingStaffMention({ client, event, user, resolution, assistantName, selfUserId })) {
      return;
    }
    const profile = getProfileDefinition(this.deployment, resolution.profileName, resolution.permissionLevel);
    const channelName = await resolveSlackChannelName(client, event.channel, { isDM });

    const normalizedText = await normalizeSlackTextWithLookups(client, eventText, { botUserId: selfUserId, botName: assistantName });
    if (await this.handleThreadStop({ client, event, isDM, text: normalizedText, assistantName })) return;
    if (isDM && resolution.permissionLevel !== "admin") {
      // The notice is the bot's, even for a DM to a delegated identity.
      this.notifyAdminOfDM(identity ? this.app.client : client, event.user, user.name, normalizedText).catch(() => {});
    }

    const context = {
      platform: "slack",
      workspace: this.workspace,
      channelType: isDM ? "dm" : "channel",
      channelVisibility: slackChannelVisibility(event.channel_type),
      personId: resolution.personId,
      channelId: event.channel,
      channelName,
      threadId: isDM ? dmThreadTs : (event.thread_ts || event.ts),
      // A reply inside an existing thread; a top-level message only opens one.
      isThread: Boolean(event.thread_ts),
      userId: event.user,
      userName: user.name,
      userEmail: user.email,
      timeZone: user.timeZone,
      permissionLevel: resolution.permissionLevel,
      permissionReason: resolution.reason,
      profileName: resolution.profileName,
      profile,
      isDM,
      isBotMention: Boolean(isBotMention),
      mentionsOther,
      // Set when the ambient responder picked this message up unprompted.
      ...(ambientNote ? { ambientNote } : {}),
      // Slack thread the session bridge would bind for this message.
      messageTs: event.ts,
      bridgeThreadTs: event.thread_ts || event.ts,
      // Private: lets transcribe_audio auth Slack url_private downloads. Never
      // surfaced to the model — kept off tool inputs/outputs.
      slackBotToken: slackToken,
      // Set when replying as a delegated user identity instead of the bot.
      ...(identity ? { replyingAs: { userId: identity.userId, name: identity.name } } : {}),
    };

    let text = normalizedText;
    // Prose of the user's own message; attached-file text must not drive memory recall.
    const userText = text;
    let savedFiles = [];
    let images = [];
    if (hasFiles) {
      try {
        const fileResult = await processSlackFiles({
          files: event.files,
          botToken: slackToken,
          workspace: this.workspace,
          threadTs: event.thread_ts || event.ts,
          saveAllowed: FILE_SAVE_PERMISSION_LEVELS.has(resolution.permissionLevel) || profile?.can_read_files === true,
          downscaleFactor: this.deployment.images?.downscale_factor,
        });
        savedFiles = fileResult.savedFiles;
        images = fileResult.images || [];
        const block = formatFilesBlock(fileResult);
        if (block) text = text ? `${text}\n\n${block}` : block;
        if (savedFiles.length > 0) {
          this.logger.log(`[agents-gateway] slack files ws=${this.workspace} user=${user.name} saved=${savedFiles.length} (${savedFiles.map((f) => f.path).join(", ")})`);
        }
        if (images.length > 0) {
          this.logger.log(`[agents-gateway] slack images ws=${this.workspace} user=${user.name} attached=${images.length}`);
        }
        if (fileResult.notes?.length) {
          this.logger.log(`[agents-gateway] slack file notes ws=${this.workspace} user=${user.name}: ${fileResult.notes.join(" | ")}`);
        }
      } catch (err) {
        this.logger.warn?.(`[agents-gateway] file processing failed: ${err.message}`);
        // Never let a processing failure look like no attachment at all.
        const failNote = buildFileFailureNote(event.files.length);
        text = text ? `${text}\n\n${failNote}` : failNote;
      }
    }
    if (!text && images.length > 0) text = "(image attached — see image input)";
    if (!text) return;
    const channelType = isDM
      ? "dm"
      : event.channel_type === "mpim"
        ? "group_dm"
        : ((event.channel_type === "group" || event.channel_type === "private_channel") ? "private" : "public");
    const threadId = isDM ? dmThreadTs : (event.thread_ts || event.ts);
    const session = getOrCreateConversationSession({
      dbPath: this.deployment.history?.db_path,
      platform: "slack",
      workspace: this.workspace,
      channelId: event.channel,
      channelName,
      threadId,
      userId: event.user,
      userName: user.name,
      isDM,
      metadata: { source: "slack-message" },
    });
    context.sessionId = session.id;
    context.conversationKey = session.conversation_key;

    const history = await fetchThreadHistory(client, event, selfUserId, { botName: assistantName });
    if (history.threadSyncFailed) context.threadSyncFailed = true;
    await attachThreadImages(history, {
      botToken: slackToken,
      downscaleFactor: this.deployment.images?.downscale_factor,
    });
    storeSlackHistoryMessages({
      deployment: this.deployment,
      workspace: this.workspace,
      event,
      history,
      threadId,
      channelType,
      sessionId: session.id,
    });
    // After storing: the DB keeps message text only, not a budget-cut file slice.
    await attachThreadTextFiles(history, { botToken: slackToken });

    storeMessage({
      dbPath: this.deployment.history?.db_path,
      sessionId: session.id,
      platform: "slack",
      workspace: this.workspace,
      channelId: event.channel,
      channelName,
      threadId,
      userId: event.user,
      userName: user.name,
      role: "user",
      content: text,
      metadata: { permissionLevel: resolution.permissionLevel, permissionReason: resolution.reason },
      platformMessageId: event.ts,
      channelType,
    });

    await addReaction(client, event, "eyes");

    let result;
    let progressTs = null;
    const toolEvents = [];
    const replyThreadTs = isDM ? dmThreadTs : ((this.sharedSettings.thread_replies !== false) ? (event.thread_ts || event.ts) : undefined);
    // Native status needs a thread; a DM gets one only when the turn is already in a thread.
    const statusThreadTs = isDM ? event.thread_ts : replyThreadTs;
    if (!identity) {
      turnStatus.handle = this.nativeStatus.start({
        client,
        channelId: event.channel,
        threadTs: statusThreadTs,
        isSynced: typeof this.sessionBridge?.hasBinding === "function"
          ? () => this.sessionBridge.hasBinding({ workspaceId: this.workspaceId, channelId: event.channel, threadTs: statusThreadTs })
          : null,
      });
    }
    const deferPlaceholder = Boolean(mentionsOther);
    const updateProgress = async (toolEvent) => {
      toolEvents.push(toolEvent);
      if (deferPlaceholder) return;
      try {
        if (!progressTs) {
          const posted = await client.chat.postMessage({
            channel: event.channel,
            thread_ts: replyThreadTs,
            text: buildProgressLine(toolEvents),
          });
          progressTs = posted.ts;
          this.ownPosts.remember(posted.ts);
          return;
        }
        await client.chat.update({
          channel: event.channel,
          ts: progressTs,
          text: buildProgressLine(toolEvents),
        });
      } catch {
        // Progress display is best-effort.
      }
    };
    if (!deferPlaceholder) {
      try {
        const posted = await client.chat.postMessage({
          channel: event.channel,
          thread_ts: replyThreadTs,
          text: buildProgressLine(toolEvents),
        });
        progressTs = posted.ts;
        this.ownPosts.remember(posted.ts);
      } catch {
        // Progress display is best-effort.
      }
    }
    // Verification interim: when the claims reviewer blocks the draft and a
    // regen is about to run, the current placeholder becomes a standing short
    // message (human "quick first reply" rhythm) and a fresh placeholder
    // carries the continuing progress. Best-effort throughout.
    const sendInterim = async (interimText) => {
      const formatted = slackifyMarkdown(interimText);
      let interimTs = progressTs;
      if (progressTs) {
        await client.chat.update({ channel: event.channel, ts: progressTs, text: formatted });
      } else {
        const posted = await client.chat.postMessage({ channel: event.channel, thread_ts: replyThreadTs, text: formatted });
        interimTs = posted?.ts || null;
        this.ownPosts.remember(interimTs);
      }
      progressTs = null;
      toolEvents.length = 0;
      try {
        const placeholder = await client.chat.postMessage({
          channel: event.channel,
          thread_ts: replyThreadTs,
          text: buildProgressLine(toolEvents),
        });
        progressTs = placeholder.ts;
        this.ownPosts.remember(placeholder.ts);
      } catch {
        // Progress display is best-effort; the final reply posts fresh.
      }
      // The interim is a real assistant message — keep history coherent so
      // follow-up turns know it was said.
      storeMessage({
        dbPath: this.deployment.history?.db_path,
        sessionId: session.id,
        platform: "slack",
        workspace: this.workspace,
        channelId: event.channel,
        channelName,
        threadId: isDM ? dmThreadTs : (event.thread_ts || event.ts),
        userId: selfUserId,
        userName: assistantName,
        role: "assistant",
        content: interimText,
        metadata: { interim: true },
        platformMessageId: interimTs,
        channelType,
      });
    };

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
        slackClient: client,
      });
    } catch (err) {
      this.logger.error?.(`[agents-gateway] handleTurn failed ws=${this.workspace} thread=${threadId}: ${err.stack || err.message}`);
      const detail = errorDetailLine(err);
      const errorText = `:warning: ${classifyErrorMessage(err)}${detail ? `\n_${detail}_` : ""}`;
      if (progressTs) {
        await client.chat.update({ channel: event.channel, ts: progressTs, text: errorText }).catch(() => {});
      } else {
        this.rememberPosted(await client.chat.postMessage({ channel: event.channel, thread_ts: replyThreadTs, text: errorText }).catch(() => null));
      }
      return;
    } finally {
      await removeReaction(client, event, "eyes");
    }

    // Silent result: skill runner already posted the visible reply directly
    // (suggestion or auto-run announcement). Clean up the "thinking" placeholder
    // and skip the normal post path so we don't emit an empty footer-only bubble.
    if (result.silent) {
      if (progressTs) {
        await client.chat.delete({ channel: event.channel, ts: progressTs }).catch(() => {});
      }
      return;
    }

    const { cleanOutput: rawCleanOutput, uploadPaths } = extractUploads(result.text);
    const cleanOutput = slackifyMarkdown(rawCleanOutput);
    const footerParts = [
      buildToolsFooter(result.toolsUsed),
      result.adminFooter || (result.showModelFooter === false ? "" : buildModelFooter(result)),
    ];
    const responseText = appendSlackFooters(
      cleanOutput,
      ...footerParts,
    );
    // One Slack message per planned chunk: prose is chunked by length, and
    // every table gets a message of its own so each renders natively.
    const chunks = planSlackReply(cleanOutput);
    let firstReplyTs = null;
    for (const [index, chunk] of chunks.entries()) {
      const isLastChunk = index === chunks.length - 1;
      const chunkText = isLastChunk ? appendSlackFooters(chunk, ...footerParts) : chunk;
      const blocks = isLastChunk
        ? buildSlackBlocks(chunk, ...footerParts)
        : buildSlackBlocks(chunk);
      // With blocks, `text` is only the notification/fallback copy and must
      // stay under Slack's 4000-char cap; a serialized table can be far longer.
      const text = blocks
        ? buildSlackFallbackText(chunk, ...(isLastChunk ? footerParts : []))
        : chunkText;
      let posted;
      try {
        if (index === 0 && progressTs) {
          posted = await client.chat.update({
            channel: event.channel,
            ts: progressTs,
            text,
            blocks,
          });
        } else {
          posted = this.rememberPosted(await say({
            text,
            blocks,
            thread_ts: replyThreadTs,
            reply_broadcast: false,
          }));
        }
      } catch (error) {
        this.logger.error(
          `[agents-gateway] failed to post Slack reply: ${error?.data?.error || error.message}`,
          error?.data?.needed ? `(needed scope: ${error.data.needed})` : "",
        );
        // A malformed block (e.g. a table cell Slack's validator rejects) or
        // an oversized payload must not eat the reply — the model already
        // answered. Retry as plain text, split to Slack's length limit.
        if (blocks && ["invalid_blocks", "msg_too_long"].includes(error?.data?.error)) {
          this.logger.error("[agents-gateway] retrying reply as plain text");
          for (const [pieceIndex, piece] of chunkSlackMessage(chunkText).entries()) {
            const result = index === 0 && pieceIndex === 0 && progressTs
              ? await client.chat.update({ channel: event.channel, ts: progressTs, text: piece })
              : this.rememberPosted(await say({ text: piece, thread_ts: replyThreadTs, reply_broadcast: false }));
            if (pieceIndex === 0) posted = result;
          }
        } else {
          throw error;
        }
      }
      if (index === 0) {
        firstReplyTs = posted?.ts || null;
        this.logger.log(
          `[agents-gateway] slack reply ws=${this.workspace} session=${session.id} model=${result.model} tier=${result.tier || "fixed"} reason=${result.reason}${result.cache ? ` cache_read=${result.cache.read} cache_create=${result.cache.create}` : ""}${formatVerificationLog(result.verification)}`,
        );
      }
    }

    if (uploadPaths.length > 0) {
      const threadTs = replyThreadTs;
      await uploadFilesToThread(client, event.channel, threadTs, [...new Set(uploadPaths)], {
        rememberOwnPost: (ts) => this.ownPosts.remember(ts),
        allowedRoots: this.deployment.uploads?.allowed_roots,
      });
    }

    storeMessage({
      dbPath: this.deployment.history?.db_path,
      sessionId: session.id,
      platform: "slack",
      workspace: this.workspace,
      channelId: event.channel,
      channelName,
      threadId: isDM ? dmThreadTs : (event.thread_ts || event.ts),
      userId: selfUserId,
      userName: assistantName,
      role: "assistant",
      content: responseText,
      metadata: buildAssistantTurnMetadata(result),
      platformMessageId: firstReplyTs,
      channelType,
    });
    trackSessionActivity({
      dbPath: this.deployment.history?.db_path,
      sessionId: session.id,
      increment: 2,
    });

    // The watcher follows up as the bot; an identity's thread is not the bot's.
    // Gated group DMs aren't followed: the watcher would answer later senders without the DM gate.
    const gatedGroupDm = event.channel_type === "mpim" && Boolean(this.deployment.acl?.workspaces?.[this.workspace]?.dms);
    if (!isDM && !identity && !gatedGroupDm && (event.thread_ts || event.ts)) {
      this.threadWatcher?.registerThread({
        threadTs: event.thread_ts || event.ts,
        channelId: event.channel,
        workspace: this.workspace,
        botMessageTs: firstReplyTs || event.ts,
      });
    }
  }
}
