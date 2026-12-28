/**
 * Skill runs — public entry point.
 *
 * Wired into:
 *   - runtime/turn-handler.js (one early call before chat)
 *   - platforms/slack/adapter.js (one new event handler for reaction_added)
 */

import { readFile } from "fs/promises";
import { handleBang, isBangCommand, coerceSkillParams } from "./bang-commands.js";
import { handleReaction as reactionHandler } from "./reactions.js";
import { discoverSkills } from "./discover.js";
import { passesCheapGate, detectSkillIntent, stripInlinedAttachments } from "./intent.js";
import { canRunSkill, isSkillAllowed, isAutoRunCombo } from "./acl-skills.js";
import { isToolAllowed } from "../acl.js";
import { startSweep, getPending, getUndoWindow } from "./registry.js";
import { start as startRunner } from "./runner.js";

const SUGGESTION_TTL_MS = 10 * 60 * 1000;
const RECENT_THREAD_LIMIT = 5;

let sweepInitialized = false;
function ensureSweep() {
  if (sweepInitialized) return;
  sweepInitialized = true;
  startSweep();
}

function reReplyResult(text, { silent = false } = {}) {
  return {
    text,
    silent,
    model: "skill-suggest",
    tier: null,
    reason: "skill-detection",
    method: "deterministic",
    toolsUsed: [],
    adminFooter: "",
  };
}

export function recentlyRanSkill(history = [], skillName) {
  const tail = history.slice(-RECENT_THREAD_LIMIT);
  for (const msg of tail) {
    if (msg.role !== "assistant") continue;
    if (typeof msg.content !== "string") continue;
    if (msg.content.includes(`Running \`${skillName}\``)) {
      return true;
    }
  }
  return false;
}

function getMainParam(skill, params) {
  if (!skill?.params?.length) return null;
  for (const key of skill.params) {
    if (params?.[key]) return { name: key, value: params[key] };
  }
  return null;
}

function isPlaceholderFileParam(param) {
  if (!param) return false;
  const name = String(param.name || "").toUpperCase();
  if (!/(^|_)(FILE|PATH)(_|$)/.test(name)) return false;
  const value = String(param.value || "")
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ");
  return [
    "attached file",
    "attached mp3",
    "attached audio",
    "the file",
    "the mp3",
    "the audio",
    "this file",
    "this mp3",
    "this audio",
    "audio file",
    "mp3 file",
  ].includes(value);
}

function filterParamsToSkill(skill, params) {
  if (!skill?.params?.length) return params;
  const allowed = new Set(skill.params.map((p) => p.toUpperCase()));
  const out = {};
  for (const [k, v] of Object.entries(params || {})) {
    if (allowed.has(k.toUpperCase())) out[k.toUpperCase()] = v;
  }
  return out;
}

/**
 * Derive an episode title from an attached transcript file when the user
 * didn't type one. Tries the first H1 in the file; falls back to a humanized
 * filename (minus the ISO timestamp prefix the Slack file-download stage adds).
 * Returns null if nothing usable can be derived — caller falls through to the
 * usual "couldn't pull a clear param" reply.
 */
async function deriveEpisodeTitleFromTranscript(filePath) {
  try {
    const head = (await readFile(filePath, { encoding: "utf-8" })).slice(0, 5000);
    const h1 = head.match(/^#\s+(.+?)\s*$/m);
    if (h1 && h1[1].trim().length >= 3) return h1[1].trim();
  } catch {
    // fall through to basename derivation
  }
  const base = (String(filePath).split("/").pop() || "").replace(/\.[^.]+$/, "");
  if (!base) return null;
  const stripped = base.replace(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-/, "");
  if (!stripped || stripped.length < 3) return null;
  return stripped
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Deterministic fallback when the classifier matched a skill but extracted no
 * usable main param ("run the stock-research skill on QQQ" → flash-lite
 * returned params:{}). Captures the remainder after
 * the directive + skill name and maps it positionally via coerceSkillParams,
 * mirroring the legacy service's parseWorkflowParams behavior (single param →
 * full remainder, multi → tokens). Returns {} when the message doesn't have
 * the directive shape — the caller falls through to its no-param handling.
 */
export function extractFallbackParams(text, skill) {
  if (!skill?.params?.length) return {};
  const namePattern = skill.name
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/-/g, "[-\\s]");
  const re = new RegExp(
    `(?:run|use|kick\\s*off|execute|start|try)\\b[^.!?]*?${namePattern}(?:\\s+skill|\\s+workflow)?(?:\\s+(?:on|for|with|about|against|to))?\\s+(.+)$`,
    "i",
  );
  const match = String(text || "").trim().match(re);
  if (!match) return {};
  // Backtracking can push the optional "skill"/"workflow" suffix into the
  // capture when nothing follows it ("run the stock-research skill" →
  // remainder "skill"). Strip it; an empty result means no params.
  const remainder = match[1]
    .trim()
    .replace(/^(?:skill|workflow)\b\s*/i, "")
    .replace(/[.!?]+$/, "")
    .trim();
  if (!remainder || remainder.length > 300) return {};
  return coerceSkillParams(skill.name, remainder, skill.params || []);
}

export function canDelegateSkillFromChat(acl) {
  return isToolAllowed("run_skill", acl);
}

// Multi-paragraph replies where the first paragraph has no skill trigger carry
// other work ahead of a side mention — let chat handle the full message.
export function isBuriedSkillMention(text, skills) {
  const paragraphs = String(stripInlinedAttachments(text) || "")
    .split(/\n\s*\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paragraphs.length < 2) return false;
  return !passesCheapGate(paragraphs[0], skills);
}

/**
 * Top-of-handleTurn hook. Returns a turn-result-shaped object to short-circuit
 * the chat path, or null to fall through.
 */
export async function detectAndRoute({ deployment, context, acl, text, history, client }) {
  ensureSweep();
  if (!deployment?.skills?.dir) return null;
  if (!text) return null;

  if (isBangCommand(text)) {
    return handleBang({ deployment, context, acl, text, client, history });
  }

  const skills = await discoverSkills(deployment.skills?.dir);
  if (!skills.length) return null;

  // NL path only. Skills marked `explicit: true` stay bang/!skill-only — the
  // classifier must not offer them from casual chat (cron/utility skills
  // were getting suggested and then failing on thumbs-up).
  const nlSkills = skills.filter((s) => !s.explicit);
  if (!nlSkills.length) return null;

  // 1. Cheap gate.
  if (!passesCheapGate(text, nlSkills)) return null;
  console.log(`[skills] gate=hit user=${context.userId || "?"}`);

  if (canDelegateSkillFromChat(acl) && isBuriedSkillMention(text, nlSkills)) {
    console.log(`[skills] buried-mention fallthrough user=${context.userId || "?"}`);
    return null;
  }

  // 2. Re-trigger guard. Skip if we already announced a run for any skill in
  // this thread recently. Keeps follow-up questions in the same thread from
  // re-triggering the same skill.
  for (const skill of nlSkills) {
    if (recentlyRanSkill(history, skill.name)) {
      return null;
    }
  }

  // 3. Classifier.
  const t0 = Date.now();
  const detection = await detectSkillIntent({
    text,
    skills: nlSkills,
    recentContext: history?.slice(-5),
  });
  const latency = Date.now() - t0;
  if (!detection) {
    console.log(`[skills] classifier=null latency=${latency}ms`);
    return null;
  }
  console.log(`[skills] classifier=hit skill=${detection.skillName} latency=${latency}ms`);

  const skill = skills.find((s) => s.name === detection.skillName);
  if (!skill) return null;

  const userId = context.userId || context.user?.id;
  const isAmbient = !context.isDM;

  // 4. ACL allow.
  if (!isSkillAllowed(skill.name, acl)) {
    if (isAmbient) return null; // silent fall-through in channel
    return reReplyResult(`You don't have access to \`${skill.name}\`.`);
  }

  // 5. Param filter (drop hallucinated params) + main param check.
  const filtered = filterParamsToSkill(skill, detection.params || {});
  let finalParams = { ...filtered };
  // pr-review specific: derive REPO/PR from URL (or extract URL from raw text)
  // and let those derived values win — classifier sometimes hallucinates
  // REPO=the / PR=pr style garbage.
  if (skill.name === "pr-review") {
    const fromText = coerceSkillParams("pr-review", text, skill.params || []);
    const url = filtered.URL || fromText.URL;
    if (url) {
      const fromUrl = coerceSkillParams("pr-review", url, skill.params || []);
      finalParams = { ...filtered, ...fromUrl };
    } else {
      finalParams = { ...fromText, ...filtered };
    }
  }
  // For episode/show-notes skills that declare EPISODE_TITLE: if the user attached a transcript
  // without typing a title, derive a working title from the file (first H1 or humanized basename)
  // so the propose-then-confirm flow opens pre-populated.
  const declaresEpisodeTitle = Boolean(skill.params?.includes("EPISODE_TITLE") || skill.required_params?.includes("EPISODE_TITLE"));
  if (declaresEpisodeTitle && !finalParams.EPISODE_TITLE && finalParams.TRANSCRIPT_PATH) {
    const derived = await deriveEpisodeTitleFromTranscript(finalParams.TRANSCRIPT_PATH);
    if (derived) finalParams.EPISODE_TITLE = derived;
  }
  // Only require a main param for skills that actually declare one. A skill
  // with no declared params (cron/standup/journal-style) has nothing to
  // extract — its absence isn't a "probably conversation" signal, so it must
  // fall straight through to run/suggest rather than getting dropped here.
  let main = getMainParam(skill, finalParams);
  if (!main && skill.params?.length) {
    // Classifier matched the skill but extracted no main param — try the
    // deterministic remainder extraction before giving up.
    const fallback = filterParamsToSkill(skill, extractFallbackParams(text, skill));
    finalParams = { ...fallback, ...finalParams };
    main = getMainParam(skill, finalParams);
  }
  if (!main && skill.required_params?.length) {
    // A skill with REQUIRED params and no extractable param: in channels a
    // skill-shaped message with no param is far more often conversation than
    // an invocation (e.g. "can you update our SOP on X" — 2026-06-09 replay,
    // reproduced across models). Fall through to normal chat instead of
    // hijacking the turn. DMs keep an explicit follow-up as a natural
    // question; the chat model's skill catalog teaches the exact phrasing and
    // the !skill run form (superseding earlier DM heuristics).
    //
    // Skills whose params are all OPTIONAL flags fall through to suggest/run:
    // "give me the internal projects report" is complete without any flag,
    // and silently dropping it burned a full ad-hoc tool loop instead of a
    // one-line suggestion (2026-07-19).
    if (isAmbient) return null;
    return reReplyResult(
      `Sounds like you want \`${skill.name}\` — what ${(skill.required_params?.[0] || "input").toLowerCase().replace(/_/g, " ")} should I run it on?`,
    );
  }
  if (isPlaceholderFileParam(main)) {
    return reReplyResult(
      `I found the \`${skill.name}\` request, but I don't have an actual saved file path for the attachment. Re-upload the file with this request or point me at the saved file path.`,
    );
  }

  // 6. Concurrency check.
  const aclCheck = canRunSkill({ acl, deployment, skillName: skill.name, userId, isAmbient });
  if (!aclCheck.ok) {
    if (isAmbient && aclCheck.reason === "not_allowed") return null;
    return reReplyResult(aclCheck.message);
  }

  const channelId = context.channelId;
  const threadTs = context.threadId || context.threadTs;
  const isAutoRun = isAutoRunCombo({ acl, skillName: skill.name, channelId, isDM: context.isDM });

  // 7. Auto-run path.
  if (isAutoRun) {
    const announcement = await client.chat.postMessage({
      channel: channelId,
      thread_ts: threadTs,
      text: context.platform === "android"
        ? `Running \`${skill.name}\` in the background — tap stop to cancel.`
        : `Running \`${skill.name}\` — :x: to undo (kill anytime).`,
    });
    const ackTs = announcement?.ts;
    const handle = await startRunner({
      deployment,
      userId, userName: context.userName,
      timeZone: context.timeZone,
      workspace: context.workspace,
      skillName: skill.name, params: finalParams,
      channelId, threadTs, client,
      frontmatter: skill.frontmatter, body: skill.body, skillFile: skill.filename,
      threadContext: history,
      platform: context.platform,
    });
    if (ackTs && handle?.id) {
      getUndoWindow().set(ackTs, {
        ackTs, jobId: handle.id, userId, skillName: skill.name, startedAt: Date.now(),
      });
    }
    return reReplyResult("", { silent: true });
  }

  // 8. Suggestion path. Offer + 👍 to confirm.
  const paramStr = Object.entries(finalParams).map(([k, v]) => `${k}=${v}`).join(" ");
  // Android has no reactions; the adapter maps a "yes"/"no" reply onto 👍/❌.
  const confirmHint = context.platform === "android" ? "Reply **yes** to run it." : "React with :+1: to run it.";
  const suggestionText = `Sounds like you want the \`${skill.name}\` skill${paramStr ? ` (${paramStr})` : ""}. ${confirmHint}`;
  const posted = await client.chat.postMessage({
    channel: channelId,
    thread_ts: threadTs,
    text: suggestionText,
  });
  const ackTs = posted?.ts;
  if (ackTs) {
    getPending().set(ackTs, {
      ackTs, channelId, threadTs,
      userId, userName: context.userName,
      timeZone: context.timeZone,
      workspace: context.workspace,
      skillName: skill.name, params: finalParams,
      threadContext: history,
      frontmatter: skill.frontmatter, body: skill.body, skillFile: skill.filename,
      platform: context.platform,
      expiresAt: Date.now() + SUGGESTION_TTL_MS,
    });
  }
  return reReplyResult("", { silent: true });
}

export async function handleReaction(args) {
  return reactionHandler(args);
}
