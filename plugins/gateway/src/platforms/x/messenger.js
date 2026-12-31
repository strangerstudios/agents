/**
 * X (Twitter) messenger — a duck-typed Slack-client surface for admin-only
 * background skill runs on X (public mentions and DMs).
 *
 * Unlike Slack/Discord, X replies must be concise, non-spammy, and bundle
 * caption + media into a single reply. `output.js` calls `postCombined` when
 * `platform === "x"`, and `runner.js` calls `postFailure` to send one clean
 * public notice while logging and relaying full failure details privately.
 */

export function createXMessenger(xClient, {
  isDM = false,
  conversationId,
  replyToTweetId = null,
  authorId,
  authorUsername = null,
  authorDisplay = null,
  resolution,
  profile = null,
  session = null,
  store = null,
  assistantName = "Assistant",
} = {}) {
  if (resolution?.permissionLevel !== "admin") {
    throw new Error("X skill messenger is restricted to admins.");
  }

  const recipient = authorUsername ? `@${authorUsername}` : authorId;
  const relayKey = isDM ? `x:dm:${conversationId}` : `x:mention:${conversationId}`;
  const relayLabel = isDM ? "X DM" : "X mention";
  const maxThreadPosts = isDM
    ? (xClient.settings?.dms?.maxMessagesPerReply ?? 3)
    : (xClient.settings?.maxThreadPosts ?? 3);

  async function deliver({
    text = "",
    filePaths = [],
    extraRoots = [],
    skillName = null,
    allowUrls = false,
    replyToTweetId: overrideReplyTo = null,
    maxPosts = null,
    requireMedia = false,
  } = {}) {
    if (!isDM && xClient.isConversationMuted(conversationId)) {
      xClient.logger?.log?.(
        `[agents-gateway][x] skill output suppressed (muted) conv=${conversationId}${skillName ? ` skill=${skillName}` : ""}`,
      );
      await xClient.relay?.relayOutbound(
        relayKey,
        `(skill output suppressed — thread muted${skillName ? `, skill=${skillName}` : ""})`,
        { recipient, label: relayLabel },
      );
      return { posted: false, postedIds: [], mediaCount: 0, muted: true };
    }

    const metadataExtra = skillName ? { source: "skill", skillName } : { source: "skill" };
    // Per-skill x_allow_urls: true enables links for this delivery only;
    // otherwise fall back to the X platform setting.
    const effectiveAllowUrls = allowUrls === true ? true : null;

    if (isDM) {
      return xClient.postDmReply({
        text,
        uploadPaths: filePaths,
        extraRoots,
        dmConversationId: conversationId,
        authorId,
        authorUsername,
        resolution,
        profile,
        session,
        store,
        assistantName,
        metadataExtra,
        allowUrls: effectiveAllowUrls,
        maxPosts,
        requireMedia,
      });
    }

    return xClient.postMentionReply({
      text,
      uploadPaths: filePaths,
      extraRoots,
      conversationId,
      replyToTweetId: overrideReplyTo || replyToTweetId,
      authorId,
      authorUsername,
      resolution,
      profile,
      session,
      store,
      assistantName,
      metadataExtra,
      allowUrls: effectiveAllowUrls,
      maxPosts,
      requireMedia,
    });
  }

  return {
    isDM,
    conversationId,
    replyToTweetId,
    maxThreadPosts,

    async postCombined({
      text = "",
      filePaths = [],
      extraRoots = [],
      skillName = null,
      allowUrls = false,
      replyToTweetId: overrideReplyTo = null,
      maxPosts = null,
      requireMedia = false,
    } = {}) {
      return deliver({
        text,
        filePaths,
        extraRoots,
        skillName,
        allowUrls,
        replyToTweetId: overrideReplyTo,
        maxPosts,
        requireMedia,
      });
    },

    async relayPrivate(message) {
      if (isDM && !xClient.shouldRelayDm?.(resolution)) return;
      await xClient.relay?.relayOutbound(relayKey, String(message || ""), { recipient, label: relayLabel });
    },

    async postFailure({ publicText, internalReason = "", skillName = null } = {}) {
      if (internalReason && (!isDM || xClient.shouldRelayDm?.(resolution))) {
        await xClient.relay?.relayOutbound(
          relayKey,
          `(skill ${skillName || "job"} failed — ${internalReason})`,
          { recipient, label: relayLabel },
        );
      }
      return deliver({ text: publicText, filePaths: [], skillName });
    },

    chat: {
      async postMessage({ channel, text }) {
        const res = await deliver({ text });
        return { ok: res.posted, ts: res.postedIds?.[0] || null, channel };
      },
      async update({ channel, ts }) {
        return { ok: true, ts, channel };
      },
      async delete({ channel, ts }) {
        return { ok: true, ts, channel };
      },
    },

    reactions: {
      async add() { return { ok: true }; },
      async remove() { return { ok: true }; },
    },

    users: {
      async info({ user }) {
        const display = authorDisplay || recipient || user;
        return {
          user: {
            id: user,
            name: authorUsername || display,
            real_name: display,
            profile: { email: null },
            is_bot: false,
          },
        };
      },
    },

    files: {
      async uploadV2({ file_uploads = [], initial_comment = "" }) {
        const paths = file_uploads
          .map((u) => u?.file?.uploadPath)
          .filter(Boolean);
        return deliver({ text: initial_comment, filePaths: paths });
      },
    },
  };
}
