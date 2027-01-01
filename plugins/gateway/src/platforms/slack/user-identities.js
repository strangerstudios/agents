/**
 * Delegated Slack user identities (platforms.slack.user_identities).
 *
 * A deployment can give the assistant a second Slack voice: a real user
 * account that installed this same app and whose user token the gateway holds.
 * Messages posted with that token come from the account, not from the bot, so
 * people answer them in a DM with the account, where the bot is not a member.
 *
 * With the user scope `im:history` and the user event `message.im`, Slack
 * delivers DMs of every user who authorized the app — including private
 * person-to-person DMs where the bot is not a member. This module decides, per
 * IM event, who owns the conversation, unconditionally (even when zero user
 * identities are configured or active):
 *
 *   - "bot": the bot's own DM (confirmed via the bot client);
 *   - "identity": the DM of a configured account, answered with its token;
 *   - "ignore": the account's own message, a DM that belongs to neither, or
 *     any DM whose membership check failed (fail-closed). Those never start a
 *     turn.
 *
 * Ownership is checked once per channel with a one-message history read,
 * using the scope the feature already requires, and cached: confirmed owners
 * are cached indefinitely (bounded), confirmed non-members (`channel_not_found`
 * / `not_in_channel`) are cached for a bounded TTL, and transient errors (rate
 * limits, 5xx, network failures, missing client) are never cached.
 *
 * In channels, people address the account the way they address anyone:
 * `<@account>`. A channel message that mentions an identity and not the bot
 * runs as that identity (it needs `channels:history` / `groups:history` to read
 * the thread and must be a member to reply). Everything else in channels stays
 * on the bot, including the identity's own messages, exactly as before.
 */

const OWNER_CACHE_LIMIT = 1000;
// Confirmed non-membership is cached for a bounded TTL so unrelated human DMs
// do not hit the Slack API on every message. Transient failures are never cached.
const NO_OWNER_TTL_MS = 10 * 60 * 1000;
const DEFINITIVE_NON_MEMBER_ERRORS = new Set(["channel_not_found", "not_in_channel"]);

export function isSlackDmChannel(channel) {
  return typeof channel === "string" && channel.startsWith("D");
}

export function isSlackDmEvent(event) {
  return event?.channel_type === "im" || isSlackDmChannel(event?.channel);
}

export class SlackUserIdentities {
  constructor({ identities = [], botClient, botUserId = "", createClient, workspace = "default", logger = console, now = Date.now }) {
    this.configured = identities;
    this.botClient = botClient;
    this.botUserId = botUserId;
    this.createClient = createClient;
    this.workspace = workspace;
    this.logger = logger;
    this.identities = [];
    this.owners = new Map();
    this.now = now;
  }

  get enabled() {
    return this.identities.length > 0;
  }

  /** Resolve each token's user id. A token Slack refuses is skipped, never fatal. */
  async start() {
    for (const entry of this.configured) {
      const client = this.createClient(entry.token);
      try {
        const auth = await client.auth.test();
        if (!auth?.ok || !auth.user_id || auth.bot_id) {
          this.logger.warn?.(`[slack-identities] ws=${this.workspace} skipped a user identity: token is not a user token`);
          continue;
        }
        this.identities.push({
          userId: auth.user_id,
          name: entry.name || auth.user || auth.user_id,
          token: entry.token,
          client: turnClient(client, this.botClient),
        });
        this.logger.log?.(`[slack-identities] ws=${this.workspace} user identity ready: ${auth.user_id}`);
      } catch (err) {
        this.logger.warn?.(`[slack-identities] ws=${this.workspace} skipped a user identity: ${err?.data?.error || err.message}`);
      }
    }
    return this.identities;
  }

  isIdentityUser(userId) {
    return Boolean(userId) && this.identities.some((identity) => identity.userId === userId);
  }

  /**
   * @returns {Promise<{ kind: "bot" } | { kind: "identity", identity: object } | { kind: "ignore", reason: string }>}
   */
  async route(event, { botClient = this.botClient } = {}) {
    if (!isSlackDmEvent(event)) {
      if (!this.enabled) return { kind: "bot" };
      return this.routeChannelMessage(event);
    }
    if (this.isIdentityUser(event?.user)) return { kind: "ignore", reason: "own message of a user identity" };
    const { owner, status } = await this.resolveOwner(event?.channel, { botClient: this.botClient || botClient });
    if (owner === "bot") return { kind: "bot" };
    if (owner) return { kind: "identity", identity: owner };
    return {
      kind: "ignore",
      reason: status === "error" ? "DM membership check failed" : "DM of neither the bot nor a user identity",
    };
  }

  // Only an explicit mention hands a channel message to an identity. When the
  // bot is mentioned too, the bot answers, as it always did.
  routeChannelMessage(event) {
    const text = String(event?.text || "");
    if (!text.includes("<@") || this.isIdentityUser(event?.user)) return { kind: "bot" };
    if (this.botUserId && text.includes(`<@${this.botUserId}>`)) return { kind: "bot" };
    const identity = this.identities.find((entry) => text.includes(`<@${entry.userId}>`));
    return identity ? { kind: "identity", identity } : { kind: "bot" };
  }

  async isBotDm(channel, { botClient = this.botClient } = {}) {
    if (!isSlackDmChannel(channel)) return false;
    const { owner } = await this.resolveOwner(channel, { botClient: this.botClient || botClient });
    return owner === "bot";
  }

  async ownerOf(channel, { botClient = this.botClient } = {}) {
    const { owner } = await this.resolveOwner(channel, { botClient: this.botClient || botClient });
    return owner;
  }

  async resolveOwner(channel, { botClient = this.botClient } = {}) {
    if (!channel) return { owner: null, status: "error" };
    const cached = this.owners.get(channel);
    if (cached) {
      if (cached.owner || this.now() - cached.at < NO_OWNER_TTL_MS) {
        return { owner: cached.owner, status: cached.owner ? "member" : "not_member" };
      }
      this.owners.delete(channel);
    }

    let owner = null;
    let hadTransientError = false;
    const botCheck = await checkChannelMembership(botClient, channel);
    if (botCheck === "member") {
      owner = "bot";
    } else {
      if (botCheck === "error") hadTransientError = true;
      for (const identity of this.identities) {
        const identityCheck = await checkChannelMembership(identity.client, channel);
        if (identityCheck === "member") {
          owner = identity;
          break;
        }
        if (identityCheck === "error") hadTransientError = true;
      }
    }

    if (!hadTransientError) {
      this.owners.delete(channel);
      if (this.owners.size >= OWNER_CACHE_LIMIT) this.owners.delete(this.owners.keys().next().value);
      this.owners.set(channel, { owner, at: this.now() });
    }

    if (owner) return { owner, status: "member" };
    return { owner: null, status: hadTransientError ? "error" : "not_member" };
  }
}

// The client a delegated turn runs with: the account's token for everything
// that happens in its DM (history, replies, reactions, uploads), the bot's for
// user lookups. Profile resolution reads the requester's email from
// users.info, and the bot holds users:read.email while the account may not.
export function turnClient(identityClient, botClient) {
  const client = Object.create(identityClient);
  client.users = botClient.users;
  return client;
}

// Returns "member", "not_member" (confirmed channel_not_found / not_in_channel),
// or "error" (transient failure or missing client — fail closed, never cache).
export async function checkChannelMembership(client, channel) {
  if (!client?.conversations?.history || !channel) return "error";
  try {
    const result = await client.conversations.history({ channel, limit: 1 });
    if (result?.ok) return "member";
    return DEFINITIVE_NON_MEMBER_ERRORS.has(result?.error) ? "not_member" : "error";
  } catch (err) {
    const errorCode = err?.data?.error || err?.error;
    return DEFINITIVE_NON_MEMBER_ERRORS.has(errorCode) ? "not_member" : "error";
  }
}
