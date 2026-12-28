#!/usr/bin/env node
/**
 * Claude Code hooks for orchestrator sessions around compaction (opt-in; docs/orchestrator.md):
 *
 *   pre-compact    PreCompact hook. Prints what the compaction summary must keep (worker ids,
 *                  decision numbers, limits given to workers, the user's standing rulings);
 *                  Claude Code uses a PreCompact hook's stdout as summary instructions.
 *   session-start  SessionStart hook, matcher "compact". Claims the compaction hand-back from the
 *                  app (POST /api/orchestrator/compactions) and injects the state digest as
 *                  additionalContext before the next step; the app then skips its own wake for it.
 *
 *   agy-pre-invocation
 *                  Antigravity PreInvocation hook. Antigravity has no compaction hook and runs no
 *                  SessionStart after one, so before each model call this looks for a compaction
 *                  (a finished CHECKPOINT step) in the last few minutes that no hand-back followed
 *                  yet, claims it the same way, and injects the digest as a system message.
 *
 * All do nothing unless ORCHESTRATOR_THREAD_ID is set and WORKER_THREAD_ID is not (only top
 * orchestrator panes), and fail open: any error prints nothing and exits 0, and the app's wake
 * delivers the digest instead.
 */
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const TIMEOUT_MS = 5000;
/** Claude Code caps hook output at 10,000 characters. */
const MAX_CONTEXT = 9500;
/** Starts the hand-back text (lib/orchestrator/compaction.ts HANDBACK_LEAD), whether the hook or the wake sent it. */
const HANDBACK_LEAD = "[Compaction hand-back]";
/**
 * The app matches a hook claim to a transcript marker up to 3 minutes after it
 * (HOOK_MATCH_AFTER_MS); a later claim would be a second delivery, so the wake keeps those.
 */
export const AGY_CLAIM_WINDOW_MS = 150_000;
/** One claim attempt per compaction: a claim the server took but agy never showed must not repeat (the wake treats it as delivered). */
const AGY_ATTEMPTS_DIR = join(tmpdir(), "stranger-agents-agy-handback");
const AGY_TAIL_BYTES = 512 * 1024;

export function compactGuidance(threadId) {
  return [
    `This is a Stranger Agents orchestrator chat (orchestrator threadId "${threadId}"). In the summary, keep these exactly:`,
    "- every managed worker's thread id, with its task, its harness/model, and where it stands;",
    "- every decision card's number (#N) and id, what it asks, and the answer if there is one;",
    "- every limit or rule given to a worker (scope, files or branches not to touch, budgets, deadlines, \"do not merge/deploy\");",
    "- the user's standing rulings and preferences stated in this chat, in their words;",
    "- anything you promised the user and haven't done yet.",
    "The app sends live worker and decision state after the compaction, so keep ids exact rather than describing state at length.",
  ].join("\n");
}

function readStdin() {
  try { return JSON.parse(readFileSync(0, "utf8") || "{}"); } catch { return {}; }
}

/**
 * The orchestrator thread this pane runs, or null for any other session.
 * @param {Record<string, string | undefined>} [env]
 */
export function orchestratorThread(env = process.env) {
  const id = env.ORCHESTRATOR_THREAD_ID?.trim();
  if (!id || env.WORKER_THREAD_ID?.trim()) return null;
  return id;
}

/**
 * Claim the hand-back for the compaction that just happened; the text to inject, or null.
 * @param {{ env?: Record<string, string | undefined>, fetchImpl?: (url: string, init: RequestInit) => Promise<Response>, harness?: string | null }} [opts]
 */
export async function claimHandback({ env = process.env, fetchImpl = fetch, harness = null } = {}) {
  const threadId = orchestratorThread(env);
  const base = env.STRANGER_AGENTS_API_BASE?.trim().replace(/\/+$/, "");
  const key = env.STRANGER_AGENTS_API_KEY?.trim();
  if (!threadId || !base || !key) return null;
  const res = await fetchImpl(`${base}/api/orchestrator/compactions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ threadId, ...(harness ? { harness } : {}) }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const body = await res.json();
  return typeof body?.text === "string" && body.text ? body.text : null;
}

/**
 * SessionStart output for Claude Code, or null to print nothing.
 * @param {string | null | undefined} text
 */
export function sessionStartOutput(text) {
  if (!text) return null;
  const additionalContext = text.length > MAX_CONTEXT ? `${text.slice(0, MAX_CONTEXT - 1)}…` : text;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } });
}

/**
 * The newest finished compaction in an Antigravity transcript (one step per line), and whether a
 * hand-back (this hook's system message or the app's wake prompt) already followed it; null if none.
 * @param {string} jsonl
 */
export function agyLastCompaction(jsonl) {
  let found = null;
  for (const line of String(jsonl).split("\n")) {
    // Most steps are neither: skip them without parsing.
    if (!line.includes("CHECKPOINT") && !line.includes(HANDBACK_LEAD)) continue;
    let s;
    try { s = JSON.parse(line); } catch { continue; }
    if (s?.type === "CHECKPOINT") {
      if (!s.status || s.status === "DONE") found = { step: s.step_index ?? null, at: Date.parse(s.created_at ?? ""), handedBack: false };
    } else if (found && (s?.type === "SYSTEM_MESSAGE" || s?.type === "USER_INPUT") && typeof s.content === "string" && s.content.includes(HANDBACK_LEAD)) {
      found.handedBack = true;
    }
  }
  return found;
}

/** The last `bytes` of a file, from the first whole line. */
function readTail(path, bytes = AGY_TAIL_BYTES) {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    if (size <= bytes) return readFileSync(fd, "utf8");
    const buf = Buffer.alloc(bytes);
    readSync(fd, buf, 0, bytes, size - bytes);
    return buf.toString("utf8").replace(/^[^\n]*\n/, "");
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether this Antigravity model call should claim a hand-back: a compaction finished within the
 * claim window and nothing has handed back state since.
 * @param {{ step: number | null, at: number, handedBack: boolean } | null} compaction
 */
export function agyShouldClaim(compaction, now = Date.now()) {
  if (!compaction || compaction.handedBack || !Number.isFinite(compaction.at)) return false;
  return now - compaction.at <= AGY_CLAIM_WINDOW_MS;
}

/**
 * PreInvocation output for Antigravity, or null to print nothing. Not cut: agy documents no cap,
 * and the digest's own cap keeps it to a few thousand characters.
 * @param {string | null | undefined} text
 */
export function agyInjectOutput(text) {
  if (!text) return null;
  return JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] });
}

/**
 * Record a claim attempt for this conversation's compaction; false when it was already tried
 * (whatever came of it) or can't be recorded, so each compaction is claimed at most once.
 * @param {string} conversationId
 * @param {{ step: number | null, at: number }} compaction
 */
export function agyMarkAttempt(conversationId, compaction, dir = AGY_ATTEMPTS_DIR) {
  const key = String(conversationId || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
  if (!key) return false;
  const id = `${compaction.step ?? ""}@${compaction.at}`;
  const file = join(dir, key);
  try { if (readFileSync(file, "utf8") === id) return false; } catch { /* not tried yet */ }
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, id, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

async function main(mode) {
  const threadId = orchestratorThread();
  if (!threadId) return;
  const input = readStdin();
  if (mode === "pre-compact") {
    process.stdout.write(`${compactGuidance(threadId)}\n`);
    return;
  }
  if (mode === "agy-pre-invocation") {
    if (input.hookEventName !== "PreInvocation") return;
    const path = typeof input.transcriptPath === "string" ? input.transcriptPath : "";
    if (!path) return;
    const compaction = agyLastCompaction(readTail(path));
    if (!compaction || !agyShouldClaim(compaction) || !agyMarkAttempt(input.conversationId, compaction)) return;
    const out = agyInjectOutput(await claimHandback({ harness: "agy" }));
    if (out) process.stdout.write(`${out}\n`);
    return;
  }
  if (mode === "session-start") {
    if (input.source && input.source !== "compact") return;
    const out = sessionStartOutput(await claimHandback());
    if (out) process.stdout.write(`${out}\n`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv[2]).catch(() => { /* fail open */ }).finally(() => process.exit(0));
}
