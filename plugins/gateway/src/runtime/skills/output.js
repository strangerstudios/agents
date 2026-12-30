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

export const X_SKILL_FAILURE_REPLY = "Couldn't finish that one — try again in a bit.";

const X_SELF_REPORTED_FAILURE_RE = /\b[A-Z0-9_]+_FAILED\b/;
const X_LEAKY_LINE_PATTERNS = [
  /(?:^|[\s"'`(=:])\/(?:home|tmp|etc|usr|var|srv|opt|root|proc|sys)\/[^\s"'`)]*/,
  /^\s*Traceback \(most recent call last\):/i,
  /^\s*File "[^"]+", line \d+/i,
  /^\s*at\s+.*:\d+:\d+\)?\s*$/,
  /\b[A-Z][A-Z0-9_]{3,}(?:KEY|TOKEN|SECRET|PASS(?:WORD)?)\b/,
];

/**
 * Defense-in-depth sanitizer for skill prose headed to public X. Flags
 * self-reported wrapper failure markers (`*_FAILED`) and strips lines carrying
 * local Unix paths, Python/Node tracebacks, or env-var/secret identifiers.
 */
export function sanitizeXSkillText(text) {
  const raw = String(text || "");
  if (X_SELF_REPORTED_FAILURE_RE.test(raw)) {
    return { failed: true, text: "", strippedCount: 0, reason: "self-reported failure marker" };
  }
  const lines = raw.split(/\r?\n/);
  const kept = [];
  let strippedCount = 0;
  for (const line of lines) {
    if (X_LEAKY_LINE_PATTERNS.some((re) => re.test(line))) {
      strippedCount += 1;
      continue;
    }
    kept.push(line);
  }
  const cleaned = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { failed: false, text: cleaned, strippedCount, reason: null };
}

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

  // X bundles each section's caption + media into a single reply, chains
  // [REPLY_BREAK] sections sequentially (starting from the triggering tweet),
  // respects per-skill x_allow_urls, sanitizes tracebacks/paths/secrets, and
  // refuses to post orphaned captions when requested media uploads fail.
  if (platform === "x") {
    const allowUrls = frontmatter?.x_allow_urls === true
      || String(frontmatter?.x_allow_urls || "").trim().toLowerCase() === "true";
    const xSections = sections.length ? sections : [String(rawOutput || "")];

    // Pre-screen for self-reported wrapper failures across the full output before posting anything.
    const fullCheck = sanitizeXSkillText(rawOutput);
    if (fullCheck.failed) {
      const reason = `${skillName || "skill"}: ${fullCheck.reason} | tail: ${String(rawOutput || "").trim().slice(-400)}`;
      console.error(`[skills][x] ${reason}`);
      if (typeof client.postFailure === "function") {
        await client.postFailure({
          channel: channelId,
          thread_ts: threadTs,
          publicText: X_SKILL_FAILURE_REPLY,
          internalReason: reason,
          skillName,
        });
      }
      return { sectionsPosted: 0, filesUploaded: 0 };
    }

    let remainingPosts = Number.isFinite(client.maxThreadPosts) && client.maxThreadPosts > 0
      ? client.maxThreadPosts
      : Infinity;
    let nextReplyTo = null;
    let sectionsPosted = 0;
    let filesUploaded = 0;
    let muted = false;
    let failureReason = null;

    for (const section of xSections) {
      if (remainingPosts <= 0) break;
      const { cleanOutput: rawCaption, uploadPaths } = extractUploadMarkers(section);
      const sanitized = sanitizeXSkillText(rawCaption);
      if (sanitized.strippedCount > 0) {
        console.warn(`[skills] x sanitized ${sanitized.strippedCount} internal line(s) from ${skillName || "skill"} output`);
      }
      const cleanOutput = sanitized.text;

      const { valid, missing, placeholders, denied } = screenUploadPaths(uploadPaths, { allowedRoots, extraRoots });
      for (const { path, reason } of denied) {
        console.warn(`[skills] x upload skipped: ${path} (${reason})`);
      }
      for (const filePath of missing) {
        console.warn(`[skills] x upload missing: ${filePath}`);
      }
      if (placeholders.length) {
        console.warn(`[skills] x dropped placeholder upload path(s): ${placeholders.join(", ")}`);
      }

      // Never post an orphaned caption when this section requested media and none resolved.
      if (uploadPaths.length > 0 && valid.length === 0) {
        failureReason ||= `${skillName || "skill"}: no valid upload files (missing=${missing.length}, denied=${denied.length}, placeholders=${placeholders.length})`;
        continue;
      }
      if (!cleanOutput && !valid.length) {
        if (sanitized.strippedCount > 0) {
          failureReason ||= `${skillName || "skill"}: output contained only internal paths/tracebacks/secrets`;
        }
        continue;
      }

      if (typeof client.postCombined === "function") {
        const delivered = await client.postCombined({
          channel: channelId,
          thread_ts: threadTs,
          text: cleanOutput,
          filePaths: valid,
          extraRoots,
          skillName,
          allowUrls,
          replyToTweetId: nextReplyTo,
          maxPosts: Number.isFinite(remainingPosts) ? remainingPosts : undefined,
          requireMedia: uploadPaths.length > 0,
        });
        if (delivered?.muted) {
          muted = true;
          break;
        }
        if (delivered?.mediaUploadFailed) {
          failureReason ||= `${skillName || "skill"}: X media upload failed for ${valid.length} file(s)`;
          continue;
        }
        if (delivered?.posted) {
          sectionsPosted += 1;
          filesUploaded += delivered.mediaCount || 0;
          const ids = Array.isArray(delivered.postedIds) ? delivered.postedIds : [];
          if (ids.length) {
            nextReplyTo = ids[ids.length - 1];
            if (Number.isFinite(remainingPosts)) remainingPosts -= ids.length;
          } else if (Number.isFinite(remainingPosts)) {
            remainingPosts -= 1;
          }
        }
      } else if (cleanOutput) {
        await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text: cleanOutput });
        sectionsPosted += 1;
        if (Number.isFinite(remainingPosts)) remainingPosts -= 1;
      }
    }

    if (sectionsPosted === 0 && !muted && failureReason) {
      console.error(`[skills][x] ${failureReason}`);
      if (typeof client.postFailure === "function") {
        await client.postFailure({
          channel: channelId,
          thread_ts: threadTs,
          publicText: X_SKILL_FAILURE_REPLY,
          internalReason: failureReason,
          skillName,
        });
      }
    }

    return { sectionsPosted, filesUploaded };
  }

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
