import { getJobs, getPending, getUndoWindow } from "./registry.js";
import { canRunSkill } from "./acl-skills.js";
import { resolveAcl } from "../acl.js";
import { resolveSlackUserProfile, resolveDiscordUserProfile, resolveAndroidProfile, getProfileDefinition } from "../../config/resolve-profile.js";
import { start as startRunner } from "./runner.js";
import { handleWatchdogReaction } from "./watchdog.js";

const ACCEPT = new Set(["+1", "thumbsup", "thumbs_up"]);
const CANCEL = new Set(["-1", "thumbsdown", "thumbs_down", "x"]);

// Slack delivers skin-toned reactions as "+1::skin-tone-3"; strip the modifier.
export function normalizeEmoji(emoji) {
  return String(emoji || "").split("::")[0];
}

async function lookupReactor(client, deployment, userId, workspace, { platform = "slack", adminId } = {}) {
  let info = { id: userId, name: userId, email: null, isBot: false };
  try {
    const result = await client.users.info({ user: userId });
    const user = result.user || {};
    info = {
      id: user.id || userId,
      name: user.real_name || user.name || userId,
      email: user.profile?.email || null,
      isBot: Boolean(user.is_bot),
    };
  } catch {
    // If lookup fails, treat as default chat-tier user.
  }
  // Resolve the reactor with the right platform's identity rules — on Discord
  // the admin matches by global user id, not a Slack workspace id.
  const resolution = platform === "discord"
    ? resolveDiscordUserProfile(deployment, info, { workspace, adminId })
    : platform === "android"
      ? resolveAndroidProfile(deployment, { personId: deployment?.platforms?.android?.person || null, workspace })
      : resolveSlackUserProfile(deployment, info, { workspace });
  const profile = getProfileDefinition(deployment, resolution.profileName);
  const acl = resolveAcl({
    deployment,
    context: { permissionLevel: resolution.permissionLevel },
    profileName: resolution.profileName,
    profile,
  });
  return { info, resolution, profile, acl };
}

/**
 * Reaction handler. A reaction on a pending watchdog ask answers it first;
 * otherwise three branches in order:
 *   1. Cancel reaction on a running auto-run → idempotent kill
 *   2. Cancel reaction on a pending suggestion → silent drop
 *   3. Accept reaction on a pending suggestion → ACL re-check, drop-before-start, run
 *
 * Cross-user / cross-thread / expired / unknown-ts reactions are silent no-ops.
 *
 */
export async function handleReaction({ deployment, workspace, client, userId, ackTs, channelId, threadTs, emoji, platform = "slack", adminId }) {
  const baseEmoji = normalizeEmoji(emoji);
  const ws = workspace || (platform === "discord" ? "dm" : deployment?.platforms?.slack?.workspace);
  const reactorOpts = { platform, adminId };

  // A reaction on a watchdog ask ("keep going?") answers it; requester or admin only.
  const watchdogHandled = await handleWatchdogReaction({
    ackTs, userId, emoji: baseEmoji,
    isAdmin: async () => (await lookupReactor(client, deployment, userId, ws, reactorOpts)).resolution.permissionLevel === "admin",
  }).catch((err) => {
    console.warn(`[reactions] watchdog reaction failed: ${err.message}`);
    return false;
  });
  if (watchdogHandled) return true;

  const isCancel = CANCEL.has(baseEmoji);
  const isAccept = ACCEPT.has(baseEmoji);
  if (!isCancel && !isAccept) return false;
  const undoEntry = getUndoWindow().get(ackTs);
  const pendingEntry = getPending().get(ackTs);

  if (isCancel && undoEntry) {
    const reactor = await lookupReactor(client, deployment, userId, ws, reactorOpts);
    const isOwner = userId === undoEntry.userId;
    const isAdmin = reactor.resolution.permissionLevel === "admin";
    if (!isOwner && !isAdmin) return false;

    getUndoWindow().delete(ackTs);
    const job = getJobs().get(undoEntry.jobId);
    const killed = job ? await job.workerHandle.kill() : false;
    const elapsedSec = Math.round((Date.now() - undoEntry.startedAt) / 1000);
    await client.chat.postMessage({
      channel: channelId,
      thread_ts: threadTs,
      text: killed
        ? `Combo breaker — stopped \`${undoEntry.skillName}\` after ${elapsedSec}s.`
        : `\`${undoEntry.skillName}\` already finished (${elapsedSec}s) — nothing to kill.`,
    }).catch(() => {});

    console.log(`[reactions] hit type=cancel ackTs=${ackTs} user=${userId} skill=${undoEntry.skillName}`);
    return true;
  }

  if (isCancel && pendingEntry) {
    const reactor = await lookupReactor(client, deployment, userId, ws, reactorOpts);
    const isOwner = userId === pendingEntry.userId;
    const isAdmin = reactor.resolution.permissionLevel === "admin";
    if (!isOwner && !isAdmin) return false;
    getPending().delete(ackTs);
    console.log(`[reactions] hit type=cancel ackTs=${ackTs} user=${userId} skill=${pendingEntry.skillName}`);
    return true;
  }

  if (!isAccept) return false;
  if (!pendingEntry) {
    const channelHits = [...getPending().values()].filter((s) => s.channelId === channelId).length;
    console.log(`[reactions] miss ackTs=${ackTs} reactor=${userId} pending_in_channel=${channelHits}`);
    return false;
  }

  if (Date.now() > pendingEntry.expiresAt) {
    getPending().delete(ackTs);
    return false;
  }

  const reactor = await lookupReactor(client, deployment, userId, ws, reactorOpts);
  const isOwner = userId === pendingEntry.userId;
  const isAdmin = reactor.resolution.permissionLevel === "admin";
  if (!isOwner && !isAdmin) return false;

  // Belt-and-suspenders: re-check ACL at confirm. Config could have flipped
  // between suggestion post (up to 10 min ago) and now. Admins are included:
  // their allowed list is "*" so the ACL half is a no-op for them, but the
  // concurrency half is not, and slots are the whole point of having a cap.
  const aclCheck = canRunSkill({
    acl: reactor.acl, deployment,
    skillName: pendingEntry.skillName, userId,
  });
  if (!aclCheck.ok) {
    console.log(`[reactions] acl-denied at confirm: user=${userId} skill=${pendingEntry.skillName} reason=${aclCheck.reason}`);
    // A confirm is a deliberate click, so never fail it silently: the user is
    // owed the reason, especially when they are simply at their slot limit.
    if (aclCheck.message) {
      await client.chat.postMessage({
        channel: channelId,
        thread_ts: pendingEntry.threadTs || ackTs,
        text: `_${aclCheck.message}_`,
      }).catch(() => {});
    }
    return true;
  }

  // One-shot: drop pending BEFORE starting to defend against duplicate
  // reaction_added events that Slack sometimes delivers on connection blips.
  getPending().delete(ackTs);

  await client.reactions.add({ channel: channelId, timestamp: ackTs, name: "gear" }).catch(() => {});

  const handle = await startRunner({
    deployment,
    userId: pendingEntry.userId,
    userName: pendingEntry.userName,
    timeZone: pendingEntry.timeZone,
    workspace: pendingEntry.workspace || ws,
    skillName: pendingEntry.skillName,
    params: pendingEntry.params,
    channelId,
    threadTs: pendingEntry.threadTs,
    client,
    frontmatter: pendingEntry.frontmatter,
    body: pendingEntry.body,
    threadContext: pendingEntry.threadContext,
    platform: pendingEntry.platform || platform,
  });

  // Same announcement as auto-run, so the thread shows the run started and the
  // re-trigger guard sees it.
  await client.chat.postMessage({
    channel: channelId,
    thread_ts: pendingEntry.threadTs || ackTs,
    text: `Running \`${pendingEntry.skillName}\`.`,
  }).catch(() => {});

  if (handle?.on) {
    handle.on("close", async () => {
      await client.reactions.remove({ channel: channelId, timestamp: ackTs, name: "gear" }).catch(() => {});
    });
  }
  console.log(`[reactions] hit type=accept ackTs=${ackTs} user=${userId} skill=${pendingEntry.skillName}`);
  return true;
}

export const _emojiSets = { ACCEPT, CANCEL };
