import { buildUploadSkippedNotice, closeUploadStreams, openUploadStreams, PLACEHOLDER_ONLY_NOTICE, screenUploadPaths, writeBuiltinExport } from "../upload-paths.js";
import { buildSlackBlocks, buildSlackFallbackText, planSlackReply } from "../../platforms/slack/status-formatter.js";
import { slackifyMarkdown } from "../../platforms/slack/helpers.js";
import { discordifyMarkdown } from "../../platforms/discord/helpers.js";
import { planDiscordReply } from "../../platforms/discord/reply-planner.js";

/**
 * Skill output rendering. Handles:
 * - [REPLY_BREAK]: splits raw output into multiple thread replies
 * - [UPLOAD:/path]: per-section file attachments
 * - frontmatter.output: snippet — upload the whole result as a .md file with a short comment
 *
 * Transport is platform-agnostic (the runner is handed a messenger whose
 * chat/files surface matches the Slack client). Formatting differs per
 * platform, so a `platform` arg selects mrkdwn+Block Kit (Slack) vs
 * CommonMark+table-fencing (Discord) vs plain CommonMark (Android).
 */

const SLACK_CHAR_LIMIT = 3800;
const DISCORD_CHAR_LIMIT = 1900;

// Per-platform formatting: markdown dialect, optional Block Kit, chunk size.
const FORMATTERS = {
  slack: { markdownify: slackifyMarkdown, buildBlocks: buildSlackBlocks, fallbackText: buildSlackFallbackText, chunk: planSlackReply, limit: SLACK_CHAR_LIMIT },
  discord: { markdownify: discordifyMarkdown, buildBlocks: () => undefined, chunk: (text, limit) => planDiscordReply(text, { limit }), limit: DISCORD_CHAR_LIMIT },
  // Android app renders standard Markdown and has no message-length cap.
  android: { markdownify: discordifyMarkdown, buildBlocks: () => undefined, chunk: (text) => [text], limit: Infinity },
};

function getFormatter(platform) {
  return FORMATTERS[platform] || FORMATTERS.slack;
}

export function splitReplyBreaks(rawOutput) {
  return String(rawOutput || "")
    .split(/\[REPLY_BREAK\]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function extractUploadMarkers(text) {
  const uploadPaths = [];
  const cleanOutput = String(text || "")
    .replace(/\[UPLOAD:(\/[^\]]+)\]/g, (_, p) => {
      uploadPaths.push(p.trim());
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { cleanOutput, uploadPaths };
}

export function deriveSnippetFilename(skillName, params = {}) {
  const date = new Date().toISOString().split("T")[0];
  const firstVal = Object.values(params).find((v) => v);
  const slug = firstVal
    ? String(firstVal).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40)
    : "";
  return slug ? `${skillName}-${slug}-${date}.md` : `${skillName}-${date}.md`;
}

async function uploadFiles({ client, channelId, threadTs, paths, initialComment, platform, allowedRoots, extraRoots }) {
  const { valid, missing, placeholders, denied } = screenUploadPaths(paths, { allowedRoots, extraRoots });
  const postSkipped = async (entries) => {
    for (const { path, reason } of entries) {
      console.warn(`[skills] ${platform} upload skipped: ${path} (${reason})`);
      await client.chat.postMessage({
        channel: channelId,
        thread_ts: threadTs,
        text: buildUploadSkippedNotice(path, reason),
      }).catch(() => {});
    }
  };
  await postSkipped(denied);

  for (const filePath of missing) {
    await client.chat.postMessage({
      channel: channelId,
      thread_ts: threadTs,
      text: `_Attachment failed: \`${filePath.split("/").pop()}\` was referenced but doesn't exist on disk._`,
    }).catch(() => {});
  }

  if (placeholders.length) {
    console.warn(`[skills] dropped placeholder upload path(s): ${placeholders.join(", ")}`);
    // A placeholder-only result would otherwise fail silently — surface one notice.
    if (!valid.length && !missing.length && !denied.length) {
      await client.chat.postMessage({
        channel: channelId,
        thread_ts: threadTs,
        text: PLACEHOLDER_ONLY_NOTICE,
      }).catch(() => {});
    }
  }

  if (!valid.length) return;
  const { opened, changed } = openUploadStreams(valid);
  await postSkipped(changed);
  if (!opened.length) return;
  await client.files.uploadV2({
    channel_id: channelId,
    thread_ts: threadTs,
    initial_comment: initialComment || undefined,
    file_uploads: opened.map(({ name, stream }) => ({ filename: name, file: stream })),
  }).catch((err) => {
    console.error(`[skills] upload failed: ${err?.data?.error || err.message}`);
  }).finally(() => closeUploadStreams(opened));
}

async function postTextSection({ client, channelId, threadTs, text, formatter }) {
  const formatted = formatter.markdownify(text);
  // Slack chunks are planned around table and block limits (see planSlackReply).
  const chunks = formatter.chunk(formatted, formatter.limit);
  for (const chunk of chunks) {
    const blocks = formatter.buildBlocks(chunk);
    await client.chat.postMessage({
      channel: channelId,
      thread_ts: threadTs,
      // With blocks, `text` is only the fallback and must stay under Slack's 4000-char cap.
      text: blocks && formatter.fallbackText ? formatter.fallbackText(chunk) : chunk,
      blocks,
    });
  }
}

/**
 * Post a complete skill result. Returns { sectionsPosted, filesUploaded }.
 *
 * @param {object} args
 * @param {object} args.client - Slack WebClient
 * @param {string} args.channelId
 * @param {string} args.threadTs
 * @param {string} args.rawOutput - Raw stdout from the worker (markers preserved)
 * @param {object} args.frontmatter
 * @param {string} args.skillName
 * @param {object} args.params
 */
export async function postSkillOutput({ client, channelId, threadTs, rawOutput, frontmatter = {}, skillName, params = {}, platform = "slack", allowedRoots, extraRoots }) {
  const formatter = getFormatter(platform);
  const sections = splitReplyBreaks(rawOutput);
  const isMultiReply = sections.length > 1;
  const isSnippet = String(frontmatter.output || "").toLowerCase() === "snippet";

  if (isSnippet && !isMultiReply) {
    const filename = deriveSnippetFilename(skillName, params);
    const { cleanOutput, uploadPaths } = extractUploadMarkers(sections[0] || rawOutput || "");
    const tmpPath = writeBuiltinExport(filename, cleanOutput);
    await uploadFiles({
      client, channelId, threadTs, platform, allowedRoots, extraRoots,
      paths: [tmpPath, ...uploadPaths],
      initialComment: frontmatter.snippet_comment || `\`${skillName}\` finished.`,
    });
    return { sectionsPosted: 0, filesUploaded: 1 + uploadPaths.length };
  }

  let sectionsPosted = 0;
  let filesUploaded = 0;
  for (const section of sections) {
    const { cleanOutput, uploadPaths } = extractUploadMarkers(section);
    if (cleanOutput) {
      await postTextSection({ client, channelId, threadTs, text: cleanOutput, formatter });
      sectionsPosted += 1;
    }
    if (uploadPaths.length > 0) {
      await uploadFiles({ client, channelId, threadTs, paths: uploadPaths, platform, allowedRoots, extraRoots });
      filesUploaded += uploadPaths.length;
    }
  }
  return { sectionsPosted, filesUploaded };
}
