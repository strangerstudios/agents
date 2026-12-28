import { basename } from "node:path";
import { buildUploadSkippedNotice, PLACEHOLDER_ONLY_NOTICE, screenUploadPaths, uploadDisplayName } from "../../runtime/upload-paths.js";

export async function sendFilesInBatches(channel, files, { content, allowedMentions, logger = console } = {}) {
  const sent = [];
  // A comment-only upload still posts one message.
  for (let index = 0; index < Math.max(files.length, 1); index += 10) {
    try {
      sent.push(await channel.send({
        ...(index === 0 && content ? { content } : {}),
        files: files.slice(index, index + 10),
        allowedMentions: index === 0 && allowedMentions ? allowedMentions : { parse: [], repliedUser: false },
      }));
    } catch (error) {
      logger.error?.(`[agents-gateway] discord upload failed: ${error.message}`);
    }
  }
  return sent;
}

export async function publishDiscordUploads({ channel, uploadPaths = [], allowedRoots, logger = console }) {
  const { valid, missing, placeholders, denied } = screenUploadPaths(uploadPaths, { allowedRoots });
  const send = async (payload) => {
    try {
      await channel.send({ ...payload, allowedMentions: { parse: [], repliedUser: false } });
    } catch (error) {
      logger.error?.(`[agents-gateway] discord upload failed: ${error.message}`);
    }
  };

  for (const { path, reason } of denied) {
    logger.warn?.(`[agents-gateway] discord upload skipped: ${path} (${reason})`);
    await send({ content: buildUploadSkippedNotice(path, reason) });
  }
  for (const path of missing) {
    await send({ content: `_Attachment failed: \`${basename(path)}\` was referenced but doesn't exist on disk._` });
  }
  if (placeholders.length) {
    logger.warn?.(`[agents-gateway] dropped placeholder upload path(s): ${placeholders.join(", ")}`);
    if (!valid.length && !missing.length && !denied.length) await send({ content: PLACEHOLDER_ONLY_NOTICE });
  }

  if (valid.length) {
    await sendFilesInBatches(channel, valid.map((path) => ({ attachment: path, name: uploadDisplayName(path) })), { logger });
  }
}
