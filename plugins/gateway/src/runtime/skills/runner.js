import { randomUUID } from "crypto";
import { dirname, join } from "path";
import { unlinkSync } from "fs";
import { tmpdir } from "os";
import { createWorkerOfKind, resolveWorkerKind } from "./workers/index.js";
import { resolveCommand } from "./workers/exec.js";
import { loadSkill } from "./discover.js";
import { getJobs } from "./registry.js";
import { isSkillCacheEnabled, getCachePath, readCache, writeCache, cacheFilesDir } from "./cache.js";
import { postSkillOutput, X_SKILL_FAILURE_REPLY } from "./output.js";
import { claudeConfigDir, collectProgress, createProgressState, formatProgressLines, formatProgressNote, progressSettings, trackTranscript } from "./progress.js";
import { createWatchdog, wantsWatchdog, watchdogSettings } from "./watchdog.js";
import { checkClaudeAuth, detectAuthFailure, noteAuthFailure, shouldAlertThread, signedOutText } from "./claude-auth.js";
import { applyWorkspaceEnv, provisionWorkspace, teardownWorkspace, workspaceConfig, workspaceName } from "./workspace.js";
import { storeMemory } from "../../memory/automem.js";
import { prepareSkillMemory } from "../../memory/skill-memory.js";
import { buildTemporalContextBlock, getTemporalContext } from "../time-context.js";
import { usesStandardMarkdown } from "../platform-format.js";

const PROGRESS_INTERVAL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const THREAD_CONTEXT_LIMIT = 20;
const THREAD_CONTEXT_CHAR_LIMIT = 16_000;

export { X_SKILL_FAILURE_REPLY };

const X_SELF_REPORTED_FAILURE_RE = /\b[A-Z0-9_]+_FAILED\b/;

/**
 * Detect skill runs that exited 0 while reporting failure in stdout (e.g.
 * `VIDEOGEN_FAILED: ...` matching `output_must_match: "UPLOAD:/|VIDEOGEN_FAILED"`)
 * or omitting a required `[UPLOAD:/...]` marker. Never post those publicly on X.
 */
function detectXReportedFailure(trimmed, frontmatter = {}) {
  if (X_SELF_REPORTED_FAILURE_RE.test(trimmed)) {
    return "skill reported failure in output";
  }
  const mustMatch = String(frontmatter?.output_must_match || "");
  if (/UPLOAD:\//i.test(mustMatch) && !/\[UPLOAD:\/[^\]]+\]/.test(trimmed)) {
    return "skill output omitted expected [UPLOAD:/...] attachment";
  }
  return null;
}

async function postXFailure({ client, channelId, threadTs, skillName, reason }) {
  console.error(`[skills][x] ${skillName} failed: ${reason}`);
  try {
    if (typeof client.postFailure === "function") {
      await client.postFailure({
        channel: channelId,
        thread_ts: threadTs,
        publicText: X_SKILL_FAILURE_REPLY,
        internalReason: `${skillName}: ${reason}`,
        skillName,
      });
    } else {
      await client.chat.postMessage({
        channel: channelId,
        thread_ts: threadTs,
        text: X_SKILL_FAILURE_REPLY,
      });
    }
  } catch { /* best effort */ }
}

// An exhausted quota (metered API cap, or a claude.ai rate-limit window) kills
// every worker the same way, so the first one to hit it parks the rest instead
// of each burning its full runtime to reach the same wall. In-memory and capped
// at an hour so a stale or misparsed reset can never wedge skills for long.
const QUOTA_BACKOFF_CAP_MS = 60 * 60 * 1000;
let quotaBlockedUntil = 0;
let quotaBlockedReason = "";
// Worker kind whose quota ran out. With a quota_fallback configured, a run
// parked by the primary still goes straight to the fallback worker.
let quotaBlockedWorker = null;

// Single source of truth for "the worker died on quota, not on a skill bug":
// drives both run parking and the quota_fallback retry. rate_limit_error is
// included on purpose: the CLI surfaces an exhausted claude.ai window that way.
const QUOTA_PATTERNS = [
  /You have reached your specified API usage limits/i,
  /Claude (?:AI )?usage limit reached/i,
  /Credit balance is too low/i,
  /rate_limit_error/i,
  /hit your (?:session|usage) limit/i,
  /usage limit (?:reached|exceeded)/i,
  /out of credits|over its quota|exceeded your current quota/i,
];

export function detectQuotaFailure(text) {
  if (!text) return null;
  if (!QUOTA_PATTERNS.some((re) => re.test(text))) return null;
  // "regain access on 2026-09-01 at 00:00 UTC" / "resets at 2026-08-20T18:00Z"
  const stamp = text.match(/(?:regain access on|resets? at)\s+(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2})?(?:\s*(?:UTC|Z))?)/i);
  let resetAt = null;
  if (stamp) {
    const parsed = Date.parse(stamp[1].replace(" at ", " ").replace(/\s*UTC$/i, "Z").replace(" ", "T"));
    if (Number.isFinite(parsed)) resetAt = parsed;
  }
  return { resetAt, message: text.match(/API Error.*|Claude.*usage limit reached.*/i)?.[0]?.slice(0, 200) || "" };
}

function noteQuotaFailure(quota, workerKind = null) {
  const until = quota.resetAt && quota.resetAt > Date.now()
    ? Math.min(quota.resetAt, Date.now() + QUOTA_BACKOFF_CAP_MS)
    : Date.now() + 10 * 60 * 1000;
  quotaBlockedUntil = until;
  quotaBlockedReason = quota.message || "quota exhausted";
  quotaBlockedWorker = workerKind;
  console.warn(`[skills] quota exhausted — parking skill runs until ${new Date(until).toISOString()}`);
}

function quotaBlock() {
  if (Date.now() >= quotaBlockedUntil) return null;
  return { until: quotaBlockedUntil, reason: quotaBlockedReason, worker: quotaBlockedWorker };
}

function makeJobId(userId, skillName) {
  return `${userId}:${skillName}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
}

function elapsed(startedAt) {
  const seconds = Math.floor((Date.now() - startedAt) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m${s > 0 ? `${s}s` : ""}`;
}

export function buildRuntimeContext(skillName, params = {}, { workspace, timeZone, deployment } = {}) {
  const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== "");
  const lines = entries.map(([k, v]) => `- ${k.toUpperCase()}: ${v}`);
  if (workspace) lines.unshift(`- WORKSPACE: ${workspace}`);
  const paramBlock = lines.length ? [
    `Runtime context for skill "${skillName}":`,
    "The required params for this run are already provided below.",
    "Do not ask the user for these values again. Execute the task with them.",
    "",
    ...lines,
    "",
    "---",
    "",
  ].join("\n") : "";
  return [
    `${buildTemporalContextBlock({
      context: { timeZone },
      config: deployment,
    })}\n\n`,
    paramBlock,
  ].join("");
}

function recentThreadMessages(history = []) {
  return (Array.isArray(history) ? history : [])
    .filter((msg) => msg?.content)
    .filter((msg) => {
      const content = String(msg.content || "");
      return !content.startsWith("Sounds like you want the `")
        && !content.includes("_Still working on `")
        && !content.includes("_Worked on `");
    })
    .slice(-THREAD_CONTEXT_LIMIT);
}

// Structured stdin payload for exec-worker skills (see workers/exec.js).
export function buildExecInput({ skillName, params, userId, userName, workspace, platform, threadContext }) {
  return {
    skill: skillName,
    params: { ...params },
    user: { id: userId || null, name: userName || null },
    workspace: workspace || null,
    platform,
    thread: recentThreadMessages(threadContext).map((msg) => ({
      role: msg.role || "message",
      user: msg.user_name || msg.userName || null,
      content: String(msg.content || "").slice(0, THREAD_CONTEXT_CHAR_LIMIT),
    })),
  };
}

function formatThreadContext(history = []) {
  const rows = recentThreadMessages(history)
    .map((msg) => {
      const who = msg.user_name || msg.userName || msg.role || "unknown";
      const role = msg.role || "message";
      return `[${role}: ${who}] ${String(msg.content || "").trim()}`;
    });
  if (!rows.length) return "";
  const body = rows.join("\n\n").slice(-THREAD_CONTEXT_CHAR_LIMIT);
  return [
    "Recent thread context:",
    "Use this as source material when params refer to \"this\", \"above\", \"the thread\", \"the outline\", or similar.",
    "",
    body,
    "",
    "---",
    "",
  ].join("\n");
}

/**
 * Platform-specific output instructions injected before the skill body.
 *
 * Skills are context-blind: they produce plain markdown to stdout. The runner
 * tells claude how to shape that markdown for the destination — Slack inline,
 * GitHub PR review API, file, etc. Keeping this in the runner means we don't
 * need a sibling overlay file per skill.
 */
export function buildOutputContext({ platform, frontmatter }) {
  // Skills can opt out with `output_format: raw` in their frontmatter.
  if (frontmatter?.output_format === "raw") return "";

  if (platform === "x") {
    const allowUrls = frontmatter?.x_allow_urls === true
      || String(frontmatter?.x_allow_urls || "").trim().toLowerCase() === "true";
    const explicitMax = Number(frontmatter?.x_max_chars);
    const maxChars = Number.isFinite(explicitMax) && explicitMax > 0
      ? Math.round(explicitMax)
      : (allowUrls ? 1400 : 240);
    const lengthLine = maxChars > 280
      ? `   - Follow the skill's structure up to ${maxChars} characters: open with a tight ~220-character hook before X's "Show more" fold and use short plain-text paragraphs.`
      : `   - Write 1-2 tight sentences under ${maxChars} characters.`;
    const urlLine = allowUrls
      ? "   - Including the published article URL is permitted; NEVER include local filesystem paths, command output, or technical logs in the visible text."
      : "   - No URLs or bare domains, and NEVER include local filesystem paths, command output, or technical logs in the visible text.";
    return [
      "Output destination: X (Twitter) reply (public mention or DM).",
      "",
      "FORMATTING RULES (adapt the output to X plain text):",
      "",
      "1. Plain text only:",
      lengthLine,
      "   - No Markdown (`**bold**`, `#` headings, code fences, bullet lists, or pipe tables).",
      urlLine,
      "",
      "2. Attach generated media with `[UPLOAD:/absolute/path]`:",
      "   - Put each `[UPLOAD:/absolute/path]` marker on its own line for the finished image(s) (PNG/JPEG/WebP/GIF; up to 4 static images per post) or video (MP4/MOV).",
      "   - Do not repeat the file path in the prose caption; the runner strips the marker and attaches the file(s) together with your caption in a single X reply.",
      "",
      "3. Don't post anywhere yourself. Don't call any X API. Just emit the caption and `[UPLOAD:...]` marker(s) — the runner posts it.",
      "",
      "---",
      "",
    ].join("\n");
  }

  if (platform === "slack") {
    return [
      "Output destination: Slack thread.",
      "",
      "FORMATTING RULES (these override any conflicting instructions in the skill body):",
      "",
      "1. Slack-flavored markdown only:",
      "   - Bold: `*one asterisk*` — NEVER `**two asterisks**`.",
      "   - Inline code: `` `backticks` ``. Code blocks: triple backticks.",
      "   - No `#` headings, no horizontal rules (`---`), no HTML.",
      "   - Section labels are bold lines (e.g. `*Summary*`, not `## Summary`).",
      "",
      "2. Multi-reply splitting:",
      "   - Output the **literal seven-character token** `[REPLY_BREAK]` on its own line wherever you want a new thread reply to start.",
      "   - This is a sentinel string the runner splits on — it must appear verbatim. Do not write 'Reply 1:', 'Section 1:', 'Part 1:', or any other label.",
      "   - For PR reviews: 3 sections separated by 2 `[REPLY_BREAK]` tokens.",
      "   - Each section under 3500 characters.",
      "",
      "3. No preamble, no closing remarks:",
      "   - Begin the output directly with the first content line (e.g. `PR: ...`). No 'Here is the review:', no 'Ready to post:', no leading `---`.",
      "   - End with the last content line. No 'Hope this helps' / 'Let me know'.",
      "",
      "4. Don't post anywhere yourself. Don't call any Slack API. Just emit the text — the runner posts it.",
      "",
      "Example of the exact output shape (literal — copy this skeleton):",
      "",
      "```",
      "PR: org/repo#42 — Brief title",
      "author → base | N files, +X -Y lines",
      "https://github.com/org/repo/pull/42",
      "",
      "*Summary*",
      "One short paragraph.",
      "",
      "*Verdict:* Ship with nits — one sentence justifying.",
      "[REPLY_BREAK]",
      "*Issues*",
      "",
      "[Critical] file.php:42 — what's wrong, with the fix",
      "",
      "[Major] other.php:10 — what's wrong, with the fix",
      "[REPLY_BREAK]",
      "*Questions for the author*",
      "",
      "1. Question with file:line context",
      "2. Question with file:line context",
      "```",
      "",
      "---",
      "",
    ].join("\n");
  }

  // No output overlay (raw markdown) for other platforms or unknown contexts.
  return "";
}

// Date placeholders follow the run's resolved timezone (requester, then
// deployment default, then UTC), so {{TODAY}} matches the Temporal Context
// block and the worker's TZ. {{TIMESTAMP}} stays a UTC ISO instant.
export function resolveTemplate(body, params = {}, { timeZone = null, deployment = null, now = new Date() } = {}) {
  const temporal = getTemporalContext({ context: { timeZone }, config: deployment, now });
  const today = temporal.localIso.slice(0, 10);
  const [y, m, d] = today.split("-").map(Number);
  const yesterday = new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const timestamp = temporal.utcIso;

  const allParams = { ...params };
  if (allParams.URL && !allParams.REPO) {
    const gh = String(allParams.URL).match(/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/);
    if (gh) {
      allParams.REPO = gh[1];
      allParams.PR = gh[2];
    }
  }

  let result = String(body || "")
    .replace(/\{\{TODAY\}\}/g, today)
    .replace(/\{\{YESTERDAY\}\}/g, yesterday)
    .replace(/\{\{MONTH\}\}/g, month)
    .replace(/\{\{TIMESTAMP\}\}/g, timestamp);
  for (const [k, v] of Object.entries(allParams)) {
    result = result.replace(new RegExp(`\\{\\{${k.toUpperCase()}\\}\\}`, "g"), String(v ?? ""));
  }
  return result;
}

function validateOutputStructure(rawOutput, frontmatter) {
  const warnings = [];
  const sections = String(rawOutput || "").split(/\[REPLY_BREAK\]/).filter((s) => s.trim());
  const uploadMarkers = (String(rawOutput || "").match(/\[UPLOAD:[^\]]+\]/g) || []);
  const expectedSections = frontmatter.expected_sections != null ? Number(frontmatter.expected_sections) : null;
  const expectedUploads = frontmatter.expected_uploads != null ? Number(frontmatter.expected_uploads) : null;
  if (expectedSections != null && sections.length !== expectedSections) {
    warnings.push(`Expected ${expectedSections} output sections, got ${sections.length}`);
  }
  if (expectedUploads != null && uploadMarkers.length !== expectedUploads) {
    warnings.push(`Expected ${expectedUploads} file uploads, got ${uploadMarkers.length}`);
  }
  return warnings;
}

// Optional frontmatter `output_must_match: <regex>` — a success-shaped output
// must match it or the run is treated as failed (no cache, no success post).
export function outputMatchesContract(trimmed, frontmatter = {}) {
  if (!frontmatter.output_must_match) return true;
  try {
    return new RegExp(String(frontmatter.output_must_match), "m").test(trimmed);
  } catch (err) {
    console.warn(`[skills] invalid output_must_match regex: ${err.message}`);
    return true;
  }
}

// Refreshes the in-place note's elapsed time and appends at most one activity line (see progress.js).
async function postProgressNote(job) {
  try {
    await collectProgress(job.progress, { now: Date.now(), startedAt: job.startedAt, progressFile: job.progressFile });
    if (job.finishedAt) return;
    await writeProgressNote(job, formatProgressNote({
      skillName: job.skillName, elapsed: elapsed(job.startedAt), state: job.progress,
      startedAt: job.startedAt, platform: job.platform,
    }));
  } catch { /* best effort */ }
}

async function writeProgressNote(job, text) {
  const { client, channelId, threadTs } = job;
  try {
    if (job.progressTs) {
      await client.chat.update({ channel: channelId, ts: job.progressTs, text });
    } else {
      const posted = await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text });
      job.progressTs = posted.ts;
    }
  } catch { /* best effort */ }
}

// Skips a tick while the previous one (e.g. a slow summary call) is still running; the watchdog checks after the transcript read.
function tickProgress(job) {
  if (!job.progressInFlight) {
    job.progressInFlight = postProgressNote(job)
      .then(() => (job.finishedAt ? null : job.watchdog?.check()))
      .catch(() => {})
      .finally(() => { job.progressInFlight = null; });
  }
  return job.progressInFlight;
}

// Swaps the "Still working" header for a final one once the in-flight tick settles; keeps the log.
function finishProgressNote(job) {
  Promise.resolve(job.progressInFlight).then(() => {
    if (!job.progressTs) return;
    return writeProgressNote(job, formatProgressNote({
      skillName: job.skillName, elapsed: elapsed(job.startedAt), state: job.progress,
      startedAt: job.startedAt, platform: job.platform, finished: true,
    }));
  }).catch(() => {});
}

// Claude workers get a known session id so the runner can tail their transcript.
function transcriptArgs(job, kind, { cwd, env }) {
  if (kind !== "local-claude") {
    trackTranscript(job.progress, {});
    return [];
  }
  const sessionId = randomUUID();
  trackTranscript(job.progress, { sessionId, configDir: claudeConfigDir(env), cwd });
  return ["--session-id", sessionId];
}

function memoryTags(deployment, skillName, platform = "slack") {
  const now = new Date();
  const yyyymm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  return [deployment?.deployment?.id || "deployment", "skill-run", `skill:${skillName}`, platform, yyyymm];
}

export async function start(args) {
  const {
    deployment, userId, userName, params = {},
    channelId, threadTs, client,
    workspace = null, threadContext = [], timeZone = null,
  } = args;
  let { skillName, frontmatter = {}, body = "", skillFile = null } = args;
  const platform = args.platform || "slack";

  // Deployment skill aliases: skills.aliases maps an invoked name to the
  // skill that actually runs (e.g. pr-review -> pr-review-council). ACL and
  // param coercion have already run against the invoked name; the alias only
  // swaps the execution target.
  const aliasTarget = deployment?.skills?.aliases?.[skillName];
  if (aliasTarget && aliasTarget !== skillName) {
    const target = await loadSkill(deployment?.skills?.dir, aliasTarget);
    if (target) {
      skillName = target.name;
      frontmatter = target.frontmatter || {};
      body = target.body || "";
      skillFile = target.filename;
    } else {
      console.error(`[skills] alias target not found: ${args.skillName} -> ${aliasTarget}; running ${args.skillName} directly`);
    }
  }

  const refresh = params.REFRESH && params.REFRESH !== "0" && params.REFRESH !== "false";
  const { REFRESH: _r, ...workflowParams } = params;

  const cacheDir = join(deployment?.skills?.cache_dir || "data/skill-cache");
  const uploadRoots = deployment?.uploads?.allowed_roots;
  const cacheEnabled = isSkillCacheEnabled(frontmatter);
  const cachePath = cacheEnabled ? getCachePath(skillName, workflowParams, cacheDir) : null;
  // Cached replays attach the copies writeCache made for this entry, which
  // already passed the upload filter; allow only that entry's dir on top of
  // the deployment's roots (never all of files/, which may hold legacy copies).
  const cacheUploadRoots = cachePath ? [cacheFilesDir(cachePath, cacheDir)] : [];

  if (cacheEnabled && !refresh && cachePath) {
    const cached = readCache(cachePath);
    if (cached?.rawOutput) {
      const refreshCmd = `!skill run ${skillName} ${Object.entries(workflowParams).map(([k, v]) => `${k}=${v}`).join(" ")} REFRESH=1`.trim();
      const notice = `_I ran \`${skillName}\` earlier today — here's the cached result. Run \`${refreshCmd}\` for a fresh run._`;
      setImmediate(async () => {
        try {
          if (platform !== "x") {
            await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text: notice });
          }
          await postSkillOutput({
            client, channelId, threadTs,
            rawOutput: cached.rawOutput, frontmatter, skillName, params: workflowParams, platform,
            allowedRoots: uploadRoots, extraRoots: cacheUploadRoots,
          });
        } catch (err) {
          console.error(`[skills] cache replay failed: ${err.message}`);
        }
      });
      return { cached: true, skillName };
    }
  }

  // Replay/test harnesses set this to verify a skill WOULD run (resolved
  // skill, params, worker type) without ever spawning a worker.
  if (process.env.STRANGER_AGENTS_GATEWAY_SKILLS_DRY_RUN === "1") {
    const summary = `DRY RUN: skill \`${skillName}\` would run with params ${JSON.stringify(workflowParams)} (worker: ${resolveWorkerKind({ deployment, frontmatter })}, timeout: ${frontmatter.timeout || "default"}${frontmatter.workspace ? `, workspace: ${frontmatter.workspace}` : ""})`;
    if (platform === "x") {
      console.log(`[skills][x] ${summary}`);
      if (typeof client.relayPrivate === "function") {
        await client.relayPrivate(summary);
      }
    } else {
      await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text: summary });
    }
    return { dryRun: true, skillName, params: workflowParams };
  }

  const primaryKind = resolveWorkerKind({ deployment, frontmatter });
  const isExec = primaryKind === "exec";
  if (isExec) {
    try {
      resolveCommand(frontmatter.command);
    } catch (err) {
      console.error(`[skills] ${skillName}: ${err.message}`);
      if (platform === "x") {
        await postXFailure({ client, channelId, threadTs, skillName, reason: `misconfigured: ${err.message}` });
      } else {
        await client.chat.postMessage({
          channel: channelId, thread_ts: threadTs,
          text: `_\`${skillName}\` is misconfigured (${err.message}). Nothing ran._`,
        });
      }
      return { misconfigured: true, skillName };
    }
  }

  // A worker that just hit the quota wall parked every other run; fail in
  // seconds with the reason instead of spawning one to die the same way.
  // Exec skills never touch a model: no quota gate, no model-worker fallback.
  const fallback = isExec ? null : deployment?.skills?.workers?.quota_fallback;
  const blocked = isExec ? null : quotaBlock();
  // Parked by the primary's quota, with a different fallback worker
  // configured: skip the primary (it would die the same way) and start on the
  // fallback directly.
  const startOnFallback = Boolean(blocked && fallback?.worker
    && blocked.worker === primaryKind && fallback.worker !== primaryKind);
  // A signed-out claude CLI fails every run in seconds; probe (cached) and skip the spawn.
  if ((startOnFallback ? fallback.worker : primaryKind) === "local-claude") {
    const auth = await checkClaudeAuth({ deployment });
    if (auth.ok === false) {
      console.warn(`[skills] ${skillName}: skipped, claude signed out (${auth.reason})`);
      if (shouldAlertThread(channelId, threadTs)) {
        if (platform === "x") {
          await postXFailure({ client, channelId, threadTs, skillName, reason: `claude signed out (${auth.reason})` });
        } else {
          await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text: signedOutText(skillName) });
        }
      }
      return { authBlocked: true, skillName };
    }
  }
  if (blocked && !startOnFallback) {
    const when = new Date(blocked.until).toISOString().replace("T", " ").slice(0, 16);
    if (platform === "x") {
      await postXFailure({
        client, channelId, threadTs, skillName,
        reason: `quota exhausted until ${when} UTC (${blocked.reason})`,
      });
    } else {
      await client.chat.postMessage({
        channel: channelId,
        thread_ts: threadTs,
        text: `_Skipped \`${skillName}\`: Claude quota is exhausted, so the run would fail partway. Not retrying before ${when} UTC. Reason:_\n\`\`\`\n${blocked.reason}\n\`\`\``,
      });
    }
    return { blocked: true, skillName, until: blocked.until };
  }
  const wsConfig = frontmatter.workspace ? workspaceConfig(deployment) : null;
  if (wsConfig && !wsConfig.provision) {
    console.error(`[skills] ${skillName}: workspace "${frontmatter.workspace}" requested but skills.workspaces.provision is not configured`);
    if (platform === "x") {
      await postXFailure({
        client, channelId, threadTs, skillName,
        reason: `workspace "${frontmatter.workspace}" requested without skills.workspaces.provision`,
      });
    } else {
      await client.chat.postMessage({
        channel: channelId, thread_ts: threadTs,
        text: `_\`${skillName}\` needs a \`${frontmatter.workspace}\` workspace, but this deployment has no workspace provisioner configured (\`skills.workspaces.provision\`). Nothing ran._`,
      });
    }
    return { misconfigured: true, skillName };
  }

  if (startOnFallback) {
    if (platform === "x") {
      console.log(`[skills][x] ${skillName}: default worker out of quota; running on fallback worker (${fallback.worker}${fallback.model ? `, ${fallback.model}` : ""})`);
    } else {
      try {
        await client.chat.postMessage({
          channel: channelId,
          thread_ts: threadTs,
          text: `_\`${skillName}\`: the default worker is out of quota; running on the fallback worker (\`${fallback.worker}\`${fallback.model ? `, ${fallback.model}` : ""})._`,
        });
      } catch { /* best effort */ }
    }
  }

  const templateParams = workspace ? { ...workflowParams, WORKSPACE: workspace } : workflowParams;
  const prompt = [
    buildRuntimeContext(skillName, workflowParams, { workspace, timeZone, deployment }),
    formatThreadContext(threadContext),
    buildOutputContext({ platform, frontmatter }),
    resolveTemplate(body, templateParams, { timeZone, deployment }),
  ].join("");
  // A watchdog skill's hard cap is its max_timeout; `timeout` applies when the watchdog is off.
  // On X, disable watchdog (never post interactive nag tweets) and keep the skill's own timeout cap.
  const watchdog = platform === "x"
    ? null
    : watchdogSettings({ deployment, frontmatter, workerKind: startOnFallback ? fallback.worker : primaryKind });
  if (!watchdog && platform !== "x" && wantsWatchdog(frontmatter)) {
    console.log(`[skills] ${skillName}: watchdog requested but disabled for this deployment or worker; using timeout`);
  }
  const timeoutMs = watchdog?.maxTimeoutMs
    || (frontmatter.timeout ? parseInt(frontmatter.timeout, 10) * 60 * 1000 : null)
    || deployment?.skills?.default_timeout_ms
    || DEFAULT_TIMEOUT_MS;
  // Skills run from the agent's home tree. `skills.home` names the dir;
  // `skills.home_env` names the env var handed to skill processes (so a
  // deployment whose skills read e.g. MY_AGENT_HOME can keep that name).
  const agentHome = deployment?.skills?.home || process.env.AGENT_HOME || process.env.HOME || "";
  // Reassigned to the provisioned workspace's cwd/env when frontmatter.workspace is set.
  let cwd = frontmatter.cwd || agentHome;
  if (wsConfig && frontmatter.cwd) {
    console.warn(`[skills] ${skillName}: frontmatter cwd ignored because workspace "${frontmatter.workspace}" is set`);
  }
  const homeEnvName = deployment?.skills?.home_env || "AGENT_HOME";
  let skillEnv = { [homeEnvName]: agentHome };
  if (workspace) skillEnv.WORKSPACE = workspace;
  // Bundled skills ship inside the repo and can't hardcode an install path —
  // SKILL_DIR is how their SKILL.md addresses their own scripts.
  if (skillFile) skillEnv.SKILL_DIR = dirname(skillFile);
  // Config-driven vision model, shared with the analyze_image tool.
  if (deployment?.images?.analysis_model) {
    skillEnv.STRANGER_AGENTS_GATEWAY_IMAGE_ANALYSIS_MODEL = deployment.images.analysis_model;
  }
  // Claude Code caps Bash tool calls at 10 minutes regardless of the job
  // timeout; raise both limits to match so "run this and wait" skills survive.
  skillEnv.BASH_DEFAULT_TIMEOUT_MS = String(timeoutMs);
  skillEnv.BASH_MAX_TIMEOUT_MS = String(timeoutMs);
  skillEnv.TZ = getTemporalContext({
    context: { timeZone },
    config: deployment,
  }).timeZone;

  const id = makeJobId(userId, skillName);
  // Skills append one-line milestones here; each new line joins the progress note's log.
  const progressFile = join(tmpdir(), `skill-progress-${id.replace(/[^\w.-]/g, "_")}.log`);
  skillEnv.SKILL_PROGRESS_FILE = progressFile;
  // Who started the job, for every worker kind. Authoritative only for exec workers; an LLM worker's
  // shell can override it, so scripts treat it as a guardrail hint, not an auth boundary.
  skillEnv.SKILL_USER_ID = userId || "";
  skillEnv.SKILL_USER_NAME = userName || "";
  // AutoMem for the child: a per-run proxy scoped to this deployment (or no
  // access), never the gateway's own key. Closed when the job ends, however it ends.
  const skillMemory = await prepareSkillMemory({
    deployment, workspace, skillName, cwd,
    scanMcp: primaryKind === "local-claude" || fallback?.worker === "local-claude",
  });
  Object.assign(skillEnv, skillMemory.env);
  let skillMemoryClosed = false;
  const closeSkillMemory = () => {
    if (skillMemoryClosed) return;
    skillMemoryClosed = true;
    skillMemory.close().catch((err) => console.error(`[skills] memory proxy close failed: ${err.message}`));
  };
  const worker = startOnFallback
    ? createWorkerOfKind(fallback.worker, { deployment, skillName, frontmatter })
    : createWorkerOfKind(primaryKind, { deployment, skillName, frontmatter });
  const buffer = [];
  const stderrBuffer = [];

  const job = {
    id,
    deployment,
    userId, userName, timeZone,
    channelId, threadTs,
    skillName, params: workflowParams,
    status: "running",
    workerHandle: worker,
    startedAt: Date.now(),
    finishedAt: null,
    outputBuffer: buffer,
    cachePath,
    expectedSections: frontmatter.expected_sections != null ? Number(frontmatter.expected_sections) : null,
    expectedUploads: frontmatter.expected_uploads != null ? Number(frontmatter.expected_uploads) : null,
    progressTs: null,
    ackTs: args.ackTs || null,
    client,
    frontmatter,
    progressTimer: null,
    progressFile,
    progress: createProgressState(progressSettings(deployment)),
    progressInFlight: null,
    platform,
    closeListeners: [],
    workerKind: startOnFallback ? fallback.worker : primaryKind,
    fallbackAttempted: startOnFallback,
    workspace: null,
    watchdog: null,
    watchdogStop: null,
  };
  getJobs().set(id, job);

  let timedOut = false;
  let timeoutNoticePromise = null;
  const keepWorkspace = (code) => Boolean(job.workspace && wsConfig.keepOnFailure && (timedOut || job.watchdogStop || code !== 0));
  const keptLine = () => (job.workspace && wsConfig.keepOnFailure
    ? `\nWorkspace kept for inspection: \`${job.workspace.dir}\``
    : "");
  const closeWorkspace = async (code, { keep = keepWorkspace(code) } = {}) => {
    if (!job.workspace) return;
    console.log(`[skills] workspace teardown job=${id} code=${code} kept=${keep}`);
    if (keep) return;
    try {
      await teardownWorkspace({ workspace: job.workspace, config: wsConfig, cwd: agentHome, jobId: id });
    } catch (err) {
      console.error(`[skills] workspace teardown failed job=${id}: ${err.message}`);
    }
  };
  // Ends a job that never got a running worker (provision failure or cancel while provisioning).
  const finishWithoutWorker = (status, code) => {
    job.status = status;
    job.finishedAt = Date.now();
    closeSkillMemory();
    try { unlinkSync(progressFile); } catch { /* never written */ }
    for (const l of job.closeListeners) {
      try { l(code); } catch { /* ignore */ }
    }
    setTimeout(() => getJobs().delete(id), 60_000).unref?.();
  };
  const attachWorker = (w) => {
    w.on("stdout", (chunk) => buffer.push(chunk));
    w.on("stderr", (chunk) => {
      const text = String(chunk);
      console.error(`[skills] ${skillName} stderr: ${text.trim()}`);
      // Kept separate from stdout: surfaced in the failure reply only, so CLI
      // warnings (e.g. auth-source notices) never leak into successful output.
      stderrBuffer.push(text);
    });
    w.on("timeout", () => {
      timedOut = true;
      timeoutNoticePromise = (async () => {
        if (platform === "x") {
          await postXFailure({
            client, channelId, threadTs, skillName,
            reason: `timed out after ${Math.round(timeoutMs / 60_000)}m${keptLine() ? ` (${keptLine().trim()})` : ""}`,
          });
          return;
        }
        try {
          await client.chat.postMessage({
            channel: channelId,
            thread_ts: threadTs,
            text: `_\`${skillName}\` timed out after ${Math.round(timeoutMs / 60_000)} minutes. Try running it again with \`REFRESH=1\`._${keptLine()}`,
          });
        } catch { /* best effort */ }
      })();
    });
    w.on("close", onWorkerClose);
  };
  const watchdogStopText = (code) => {
    const stopInfo = job.watchdogStop;
    const why = stopInfo.timedOut
      ? `no reply within ${Math.round(watchdog.graceMs / 60_000)} min`
      : `stopped on request${stopInfo.by === userId && userName ? ` by ${userName}` : ""}`;
    const lines = formatProgressLines(job.progress, job.startedAt, { platform, limit: 5 });
    const reason = String(stopInfo.reason || "looked stuck").replace(/_/g, " ");
    const shown = usesStandardMarkdown(platform) ? reason : reason.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const parts = [`_\`${skillName}\` was stopped by the watchdog after ${elapsed(job.startedAt)} (${shown}; ${why}). No cache was written._`];
    if (lines.length) parts.push(`_Last progress:_\n${lines.join("\n")}`);
    const tail = [buffer.join("").trim(), stderrBuffer.join("").trim()].filter(Boolean).join("\n").slice(-300);
    if (tail) parts.push(`_Last output:_\n\`\`\`\n${tail}\n\`\`\``);
    let text = parts.join("\n");
    if (keepWorkspace(code)) text += keptLine();
    return text;
  };
  const onWorkerClose = async (code) => {
    const rawOutput = buffer.join("");
    const trimmed = rawOutput.trim();
    const errOutput = stderrBuffer.join("").trim();

    // Quota fallback: when the primary worker died because its subscription
    // quota is exhausted (not a skill bug), retry ONCE on the configured
    // fallback worker/model instead of failing the run. Configured as
    //   skills.workers.quota_fallback: { worker: api, model: <catalog id> }
    const primaryQuota = !timedOut && code !== 0 && !job.fallbackAttempted && fallback?.worker
      ? detectQuotaFailure([trimmed, errOutput].filter(Boolean).join("\n"))
      : null;
    if (primaryQuota) {
      job.fallbackAttempted = true;
      // Park the exhausted primary before its output is cleared, so later
      // runs go straight to the fallback instead of re-hitting the wall.
      noteQuotaFailure(primaryQuota, job.workerKind);
      buffer.length = 0;
      stderrBuffer.length = 0;
      console.log(`[skills] quota fallback id=${id} worker=${fallback.worker} model=${fallback.model || frontmatter.model || "(skill default)"}`);
      if (platform !== "x") {
        try {
          await client.chat.postMessage({
            channel: channelId,
            thread_ts: threadTs,
            text: `_\`${skillName}\`: the default worker is out of quota; retrying on the fallback worker (\`${fallback.worker}\`${fallback.model ? `, ${fallback.model}` : ""})._`,
          });
        } catch { /* best effort */ }
      }
      try {
        const fallbackWorker = createWorkerOfKind(fallback.worker, { deployment, skillName, frontmatter });
        job.workerHandle = fallbackWorker;
        job.workerKind = fallback.worker;
        attachWorker(fallbackWorker);
        await fallbackWorker.start({
          prompt,
          model: fallback.model || frontmatter.model,
          effort: frontmatter.effort,
          cwd, timeoutMs, env: skillEnv,
          args: transcriptArgs(job, fallback.worker, { cwd, env: skillEnv }),
        });
        return; // this close is superseded by the fallback attempt
      } catch (err) {
        console.error(`[skills] quota fallback spawn failed for ${id}: ${err.message}`);
        // fall through to the normal failure path with the original output
      }
    }

    if (job.progressTimer) clearInterval(job.progressTimer);
    job.watchdog?.dispose();
    try { unlinkSync(progressFile); } catch { /* never written */ }
    job.finishedAt = Date.now();
    finishProgressNote(job);
    const duration = elapsed(job.startedAt);

    console.log(`[skills] job close=${id} code=${code} duration=${duration}`);

    try {
      if (timedOut) {
        // Timeout handler already posted (or is posting) the user-facing message; await it and don't double up.
        job.status = "timed_out";
        if (timeoutNoticePromise) await timeoutNoticePromise;
      } else if (job.watchdogStop) {
        // Whatever the exit code, a watchdog stop is never a success: no cache, no output post.
        job.status = "stopped";
        if (platform === "x") {
          await postXFailure({
            client, channelId, threadTs, skillName,
            reason: `stopped by watchdog after ${duration} (${job.watchdogStop.reason || "stuck"})`,
          });
        } else {
          await client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text: watchdogStopText(code) });
        }
      } else if (code !== 0) {
        job.status = "failed";
        const failText = [trimmed, errOutput].filter(Boolean).join("\n");
        const overloaded = /API Error.*overloaded_error/i.test(failText);
        const quota = isExec ? null : detectQuotaFailure(failText);
        const authFailure = job.workerKind === "local-claude" ? detectAuthFailure(failText) : null;
        const tail = failText ? failText.slice(-400) : "";
        let text;
        if (authFailure) {
          // Park later runs until the next probe window instead of spawning each to die the same way.
          noteAuthFailure(authFailure);
          shouldAlertThread(channelId, threadTs);
          text = `_\`${skillName}\` failed after ${duration}: the skill runner is signed out of Claude. An admin needs to re-auth it. No cache was written._`;
        } else if (quota) {
          noteQuotaFailure(quota, job.workerKind);
          const back = quota.resetAt
            ? `Access returns ${new Date(quota.resetAt).toISOString().replace("T", " ").slice(0, 16)} UTC.`
            : "Retry once the current limit window rolls over.";
          text = `_\`${skillName}\` ran out of Claude quota after ${duration}, so it stopped partway. ${back} This is a billing/limit condition, not a skill bug — no cache was written. Reason:_\n\`\`\`\n${quota.message || tail}\n\`\`\``;
        } else if (overloaded) {
          text = `_\`${skillName}\` failed: Anthropic API was overloaded after ${duration}. Try again in a few minutes — no cache was written._`;
        } else if (tail) {
          text = `_\`${skillName}\` exited with code ${code} after ${duration}. No cache was written. Last output:_\n\`\`\`\n${tail}\n\`\`\``;
        } else {
          text = `_\`${skillName}\` exited with code ${code} after ${duration} with no output. Check logs._`;
        }
        if (keepWorkspace(code)) text += keptLine();
        if (platform === "x") {
          const reasonParts = [
            `exit code ${code} after ${duration}`,
            authFailure ? "claude signed out" : quota ? `quota (${quota.message || "exhausted"})` : overloaded ? "API overloaded" : null,
            tail ? `tail: ${tail}` : null,
            keepWorkspace(code) ? keptLine().trim() : null,
          ].filter(Boolean);
          await postXFailure({ client, channelId, threadTs, skillName, reason: reasonParts.join(" | ") });
        } else {
          await client.chat.postMessage({
            channel: channelId, thread_ts: threadTs, text,
          });
        }
      } else if (!outputMatchesContract(trimmed, frontmatter)) {
        // Exit 0 but the output doesn't look like this skill's deliverable
        // (e.g. a worker narrating "Still waiting..." after its Bash call
        // died). Report honestly; never cache or present junk as success.
        job.status = "failed";
        const tail = trimmed ? trimmed.slice(-400) : "(no output)";
        console.warn(`[skills] ${skillName} output failed contract /${frontmatter.output_must_match}/ — not cached`);
        if (platform === "x") {
          await postXFailure({
            client, channelId, threadTs, skillName,
            reason: `output failed contract /${frontmatter.output_must_match}/ after ${duration} | tail: ${tail}`,
          });
        } else {
          await client.chat.postMessage({
            channel: channelId, thread_ts: threadTs,
            text: `_\`${skillName}\` finished after ${duration} but produced no usable output — the run likely failed partway. No cache was written. Last output:_\n\`\`\`\n${tail}\n\`\`\``,
          });
        }
      } else if (platform === "x" && detectXReportedFailure(trimmed, frontmatter)) {
        job.status = "failed";
        const failReason = detectXReportedFailure(trimmed, frontmatter);
        const tail = trimmed ? trimmed.slice(-400) : "(no output)";
        await postXFailure({
          client, channelId, threadTs, skillName,
          reason: `${failReason} after ${duration} | tail: ${tail}`,
        });
      } else {
        job.status = "completed";
        const warnings = validateOutputStructure(rawOutput, frontmatter);
        if (warnings.length > 0) {
          console.warn(`[skills] ${skillName} validation: ${warnings.join("; ")}`);
        }
        const expectsParams = (Array.isArray(frontmatter.required_params) && frontmatter.required_params.length > 0)
          || (Array.isArray(frontmatter.params) && frontmatter.params.some((p) => typeof p === "string" || p?.required === true || p?.required === "true"));
        const hasWorkflowParams = Object.keys(workflowParams).length > 0;
        if (cacheEnabled && cachePath && (!expectsParams || hasWorkflowParams)) {
          writeCache(cachePath, rawOutput, cacheDir, { allowedRoots: uploadRoots });
        }
        await postSkillOutput({
          client, channelId, threadTs,
          rawOutput, frontmatter, skillName, params: workflowParams, platform,
          allowedRoots: uploadRoots,
        });
        if (deployment?.memory?.enabled !== false) {
          storeMemory({
            content: `Skill '${skillName}' run by ${userName || userId}. Params: ${JSON.stringify(workflowParams)}. Duration: ${duration}.`,
            tags: memoryTags(deployment, skillName, platform),
            importance: 0.5,
            type: "Context",
          }).catch(() => {});
        }
      }
    } catch (err) {
      console.error(`[skills] post-close error for ${id}:`, err.message);
    } finally {
      closeSkillMemory();
      await closeWorkspace(code);
      for (const l of job.closeListeners) {
        try { l(code); } catch { /* ignore */ }
      }
      // Keep job in Map for a brief retention so reaction handler can find it; sweep is responsible long-term.
      setTimeout(() => getJobs().delete(id), 60_000).unref?.();
    }
  };

  const startModel = isExec ? null : startOnFallback ? (fallback.model || frontmatter.model) : frontmatter.model;
  const startWatchdog = () => {
    if (!watchdog || job.watchdog) return;
    job.watchdog = createWatchdog({
      job, settings: watchdog,
      post: (text) => client.chat.postMessage({ channel: channelId, thread_ts: threadTs, text }),
      update: async (ts, text) => { if (ts) await client.chat.update({ channel: channelId, ts, text }); },
      stop: async (info) => {
        job.watchdogStop = info;
        console.log(`[skills] watchdog stopping job=${id} by=${info.by} reason=${JSON.stringify(info.reason || "")}`);
        await job.workerHandle.kill();
      },
      progressLines: () => job.progress.lines,
    });
    job.progress.observeLines = (lines) => job.watchdog.observe(lines);
    console.log(`[skills] watchdog on job=${id} cap=${Math.round(watchdog.maxTimeoutMs / 60_000)}m start=${Math.round(watchdog.startAfterMs / 60_000)}m every=${Math.round(watchdog.intervalMs / 60_000)}m model=${watchdog.model || "off"}`);
  };
  const launchWorker = async () => {
    job.workerHandle = worker;
    job.status = "running";
    startWatchdog();
    attachWorker(worker);
    if (isExec) {
      await worker.start({
        cwd, timeoutMs, agentHome,
        env: skillEnv,
        input: buildExecInput({ skillName, params: templateParams, userId, userName, workspace, platform, threadContext }),
      });
    } else {
      await worker.start({
        prompt, model: startModel, effort: frontmatter.effort, cwd, timeoutMs, env: skillEnv,
        args: transcriptArgs(job, job.workerKind, { cwd, env: skillEnv }),
      });
    }
    // A worker can fail during start() and close before we get here (e.g. an
    // unknown model); only track progress for a job that is still running.
    // On X, never post periodic "_Still working on ..._" progress tweets.
    if (platform !== "x" && job.status === "running" && !job.finishedAt) {
      // Post the progress note immediately so the user knows the worker spawned;
      // subsequent ticks update it in place every PROGRESS_INTERVAL_MS.
      setImmediate(() => {
        if (job.status === "running" && !job.finishedAt) tickProgress(job);
      });
      job.progressTimer = setInterval(() => tickProgress(job), PROGRESS_INTERVAL_MS);
      job.progressTimer.unref?.();
    }

    console.log(`[skills] job started=${id} skill=${skillName} worker=${job.workerKind}${startOnFallback ? " (quota fallback)" : ""}${isExec ? "" : ` model=${startModel || "(worker default)"}`}`);
  };

  if (wsConfig) {
    // Provisioning can take a while, so it runs after start() returns; kill() before the worker exists cancels it.
    job.status = "pending";
    job.workerHandle = {
      kill: async () => {
        if (job.status !== "pending" || job.cancelRequested) return false;
        job.cancelRequested = true;
        return true;
      },
    };
    provisionAndLaunch().catch((err) => console.error(`[skills] workspace launch error for ${id}: ${err.message}`));
  } else {
    try {
      await launchWorker();
    } catch (err) {
      // A worker that failed to start never emits close; don't leave its proxy open.
      closeSkillMemory();
      throw err;
    }
  }

  async function provisionAndLaunch() {
    const name = workspaceName({ prefix: wsConfig.namePrefix, skillName, jobId: id });
    const provisioned = await provisionWorkspace({ config: wsConfig, template: frontmatter.workspace, name, cwd: agentHome });
    if (!provisioned.ok) {
      console.error(`[skills] workspace provision failed job=${id} template=${frontmatter.workspace}: ${provisioned.error}${provisioned.stderr ? ` stderr=${provisioned.stderr}` : ""}`);
      if (platform === "x") {
        await postXFailure({
          client, channelId, threadTs, skillName,
          reason: `workspace provision failed (${frontmatter.workspace}): ${provisioned.error}${provisioned.stderr ? ` | ${provisioned.stderr}` : ""}`,
        });
      } else {
        const detail = provisioned.stderr ? `\n\`\`\`\n${provisioned.stderr}\n\`\`\`` : "";
        try {
          await client.chat.postMessage({
            channel: channelId, thread_ts: threadTs,
            text: `_\`${skillName}\` couldn't start: the \`${frontmatter.workspace}\` workspace failed to provision (${provisioned.error}). Nothing ran._${detail}`,
          });
        } catch { /* best effort */ }
      }
      finishWithoutWorker("failed", 1);
      return;
    }
    job.workspace = provisioned.workspace;
    console.log(`[skills] workspace provisioned job=${id} dir=${job.workspace.dir}`);
    if (job.cancelRequested) {
      await closeWorkspace(null, { keep: false });
      finishWithoutWorker("cancelled", null);
      return;
    }
    cwd = job.workspace.cwd;
    skillEnv = applyWorkspaceEnv(skillEnv, job.workspace);
    // Workspace env can't swap in other AutoMem credentials either.
    Object.assign(skillEnv, skillMemory.env);
    // Workspace env can't override who started the job.
    skillEnv.SKILL_USER_ID = userId || "";
    skillEnv.SKILL_USER_NAME = userName || "";
    try {
      await launchWorker();
    } catch (err) {
      console.error(`[skills] worker start failed job=${id}: ${err.message}`);
      if (platform === "x") {
        await postXFailure({ client, channelId, threadTs, skillName, reason: `worker start failed: ${err.message}` });
      } else {
        try {
          await client.chat.postMessage({
            channel: channelId, thread_ts: threadTs,
            text: `_\`${skillName}\` couldn't start its worker (${err.message}). Nothing ran._`,
          });
        } catch { /* best effort */ }
      }
      await closeWorkspace(1, { keep: false });
      finishWithoutWorker("failed", 1);
    }
  }

  return {
    id,
    started: job.startedAt,
    skillName,
    on(event, handler) {
      if (event === "close") job.closeListeners.push(handler);
    },
    async kill() {
      // job.workerHandle may have been swapped by the quota fallback.
      const killed = await job.workerHandle.kill();
      if (killed) job.status = "cancelled";
      return killed;
    },
  };
}

export async function stop({ userId, jobId, all = false } = {}) {
  const jobs = getJobs();
  const targets = [];
  if (jobId) {
    const j = jobs.get(jobId);
    if (j) targets.push(j);
  } else if (all) {
    for (const j of jobs.values()) {
      if (j.status === "running" || j.status === "pending") targets.push(j);
    }
  } else if (userId) {
    for (const j of jobs.values()) {
      if (j.userId === userId && (j.status === "running" || j.status === "pending")) targets.push(j);
    }
  }
  let stopped = 0;
  for (const j of targets) {
    const ok = await j.workerHandle.kill();
    if (ok) {
      j.status = "cancelled";
      stopped += 1;
    }
  }
  return { stopped, names: targets.map((j) => j.skillName) };
}
