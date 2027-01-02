/**
 * Did a managed worker's first prompt land? A spawn can report success while the prompt never
 * reaches the harness: herdr not recognizing the agent (its status stuck at unknown, so a queued
 * prompt never flushes), or a paste swallowed by a startup screen. Then the worker sits at an empty
 * composer, shows as idle, and nothing wakes anyone.
 *
 * FIRST_PROMPT_CHECK_MS after the start, the prompt counts as landed when nothing is still queued
 * and the pane is (or was) busy, or its session file holds a user prompt. If not, it is sent once
 * more (only when herdr sees an agent in the pane, so text never goes to a bare shell), checked
 * again, and if it still hasn't landed the worker's orchestrator gets a worker_stalled wake.
 * In-process timers: a restart in that window skips the check, and the heartbeat's
 * "idle, never got its prompt" flag is the backstop.
 */
import { getDb, getThread } from "@/lib/db";
import * as herdr from "@/lib/sessions/herdr.js";
import { claimPendingPrompt, getSession, type AgentSession } from "@/lib/sessions/service";
import { sessionLive } from "@/lib/sessions/watcher";

export const FIRST_PROMPT_CHECK_MS = 60_000;

type Pending = { prompt: string; attempt: number; timer: ReturnType<typeof setTimeout>; createdAt: string };
const pending = new Map<string, Pending>();
/** Sessions observed entering a busy/done status since their created_at, so fast turns count as landed even without a readable transcript. */
const seenActive = new Set<string>();

const sessionKey = (threadId: string, createdAt: string | null | undefined) => `${threadId}:${createdAt ?? ""}`;

function stampMs(stamp: string | null | undefined): number | null {
  if (!stamp) return null;
  const ms = Date.parse(stamp.includes("T") ? stamp : `${stamp.replace(" ", "T")}Z`);
  return Number.isFinite(ms) ? ms : null;
}

/** Record that a session reached a non-idle/non-unknown status (working, blocked, done) since its start. */
export function noteFirstPromptActivity(threadId: string, createdAt: string | null | undefined, status: string | null | undefined): void {
  if (status === "working" || status === "blocked" || status === "done") {
    seenActive.add(sessionKey(threadId, createdAt));
  }
}

export type LandedCheck = (s: AgentSession) => Promise<boolean>;

/** Whether the session's first prompt reached the harness. */
export async function firstPromptLanded(s: AgentSession): Promise<boolean> {
  if (s.pending_prompt) return false;
  const status = sessionLive(s.thread_id)?.status ?? s.last_status;
  if (status === "working" || status === "blocked" || status === "done") return true;
  if (seenActive.has(sessionKey(s.thread_id, s.created_at))) return true;
  // A fast turn that already went working -> idle records last_reply_at even if the transcript isn't readable.
  const replyMs = stampMs(getThread(s.thread_id)?.last_reply_at);
  const createdMs = stampMs(s.created_at);
  if (replyMs !== null && (createdMs === null || replyMs >= createdMs)) return true;
  try {
    const file = s.transcript_path ? { source: s.transcript_source, path: s.transcript_path } : await herdr.paneSessionFile(s.pane_id, s.herdr_server);
    if (file?.path && await herdr.firstUserPrompt(file, s.herdr_server)) return true;
  } catch { /* unknown: treat as not landed */ }
  return false;
}

export type FirstPromptOutcome = "landed" | "resent" | "stalled" | "gone";
type Deps = {
  landed?: LandedCheck;
  /** Is a harness agent running in the pane (so a resend goes to it, not a shell)? */
  agentInPane?: (s: AgentSession) => Promise<boolean>;
  resend?: (s: AgentSession, prompt: string) => Promise<void>;
  stalled?: (threadId: string, detail: string) => Promise<void> | void;
  delayMs?: number;
};

async function defaultAgentInPane(s: AgentSession): Promise<boolean> {
  const { panes } = await herdr.listPanes({ enrich: false, paneIds: [s.pane_id], server: s.herdr_server, fresh: true });
  return !!panes.find((p) => p.pane_id === s.pane_id)?.agent;
}

type PromptPaster = (paneId: string, prompt: string, clientId: string, server: string | null) => Promise<unknown>;
const defaultPaste: PromptPaster = (paneId, prompt, clientId, server) => herdr.promptPane(paneId, prompt, clientId, server);

/**
 * Resend a session's first prompt, atomically claiming any queued pending_prompt first so
 * flushPendingPrompt and the 60s watchdog can never both paste the same queued brief.
 * Returns false if pending_prompt was already claimed by another caller.
 */
export async function resendFirstPrompt(s: AgentSession, prompt: string, paste: PromptPaster = defaultPaste): Promise<boolean> {
  const claimed = claimPendingPrompt(s.thread_id);
  // If the prompt was still queued when we checked, only the caller that atomically claims it may paste.
  if (s.pending_prompt && !claimed) return false;
  const text = claimed ?? prompt;
  try {
    await paste(s.pane_id, text, `first-prompt-retry:${s.thread_id}`, s.herdr_server);
    return true;
  } catch (err) {
    if (claimed) {
      getDb().prepare("UPDATE agent_sessions SET pending_prompt = ? WHERE thread_id = ? AND pending_prompt IS NULL").run(claimed, s.thread_id);
    }
    throw err;
  }
}

async function defaultResend(s: AgentSession, prompt: string): Promise<void> {
  await resendFirstPrompt(s, prompt);
}

async function defaultStalled(threadId: string, detail: string): Promise<void> {
  // Dynamic: the orchestrator's event module imports the session service, which imports this file.
  const { noteWorkerEdge } = await import("@/lib/orchestrator/events");
  noteWorkerEdge({ workerThreadId: threadId, type: "worker_stalled", key: `first-prompt:${Date.now()}`, detail });
}

/** One check: landed, resend once, or report it stalled. Exported for tests. */
export async function checkFirstPrompt(threadId: string, prompt: string, attempt: number, createdAt: string | null, deps: Deps = {}): Promise<FirstPromptOutcome> {
  const s = getSession(threadId);
  // Closed, or the pane moved on to another session (restart, /clear): not this prompt's business any more.
  if (!s || s.closed_at || !s.pane_id || (createdAt && s.created_at !== createdAt)) return "gone";
  if (await (deps.landed ?? firstPromptLanded)(s)) return "landed";
  if (attempt === 1) {
    let note = "";
    try {
      if (await (deps.agentInPane ?? defaultAgentInPane)(s)) {
        await (deps.resend ?? defaultResend)(s, prompt);
        schedule(threadId, prompt, 2, createdAt, deps);
        return "resent";
      }
      note = "no agent detected in its pane, so it wasn't resent";
    } catch (err) {
      note = `resend failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    await (deps.stalled ?? defaultStalled)(threadId, `never got its first prompt (${note}); it's sitting idle`);
    return "stalled";
  }
  await (deps.stalled ?? defaultStalled)(threadId, "never got its first prompt, even after one resend; it's sitting idle");
  return "stalled";
}

function schedule(threadId: string, prompt: string, attempt: number, createdAt: string | null, deps: Deps): void {
  const prev = pending.get(threadId);
  if (prev) clearTimeout(prev.timer);
  const timer = setTimeout(() => {
    pending.delete(threadId);
    void checkFirstPrompt(threadId, prompt, attempt, createdAt, deps).catch((err) => console.error("[sessions] first-prompt check failed:", err));
  }, deps.delayMs ?? FIRST_PROMPT_CHECK_MS);
  timer.unref?.();
  pending.set(threadId, { prompt, attempt, timer, createdAt: createdAt ?? "" });
}

/** Watch a just-started managed worker's first prompt. */
export function watchFirstPrompt(threadId: string, prompt: string, deps: Deps = {}): void {
  if (!prompt.trim()) return;
  schedule(threadId, prompt, 1, getSession(threadId)?.created_at ?? null, deps);
}

/** Stop watching (tests, or the session closed). */
export function forgetFirstPrompt(threadId?: string): void {
  for (const [id, p] of pending) {
    if (threadId && id !== threadId) continue;
    clearTimeout(p.timer);
    pending.delete(id);
  }
  if (!threadId) {
    seenActive.clear();
  } else {
    const prefix = `${threadId}:`;
    for (const k of seenActive) if (k.startsWith(prefix)) seenActive.delete(k);
  }
}
