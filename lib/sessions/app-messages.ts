/**
 * Messages the app itself sends into a session chat (unfiled-ask reminders, worker digests, card
 * pings, compaction hand-backs). The chat view folds them into a one-line row like a tool call.
 * Matching is by the exact shapes the senders build, anchored at the start of the message, so a
 * message a person typed stays a normal bubble. The transcript has already moved any "[From <name>]"
 * tag into `from`: wakes are sent with no sender, so only a card ping (a person tapped the card) has one.
 */
import { findUnfiledAsks, isDismissalOnly, NUDGE_LEAD, NUDGE_MARKER, STOP_REASON_LEAD } from "../orchestrator/unfiled-ask";
import { BOARD_LEAD, DECISION_DONE_TAIL, DECISION_HANDOFF_TAIL, HANDBACK_INTRO, HEARTBEAT_LEAD, HEARTBEAT_NEXT, HEARTBEAT_QUIET_REPLY, WAKE_ACTION_BLOCKED, WAKE_ACTION_DONE, WORKER_EVENT_VERBS, WORKER_UPDATE_LEAD, WORKER_UPDATES_LEAD } from "../orchestrator/app-message-markers";

export type AppMessageKind = "unfiled_ask" | "worker_update" | "card" | "handback" | "heartbeat" | "board";
export type AppMessage = { kinds: AppMessageKind[]; label: string };

const STOP_HOOK = /^Stop hook(?: feedback)?:\s*/;
const CARD = /^\[Decision #(\d+) (resolved|done|handed off|reopened)\] /;
const WORKER_DIGEST_ENDS = [WAKE_ACTION_BLOCKED, WAKE_ACTION_DONE].map((a) => ` — ${a}`);
const WORKER_NEXT = [WAKE_ACTION_BLOCKED, WAKE_ACTION_DONE].map((a) => `Next: ${a}`);
const NUDGE_LABEL = "Reminder: unfiled question";

/** A digest line for a blocked worker, as workerEventSummary() builds it. */
const BLOCKED_SUMMARY = new RegExp(`^".*" \\([^()\\s]+\\) ${WORKER_EVENT_VERBS.worker_blocked}(?:: ".*")?$`);

/** The leading block (up to the first blank line) and what follows it. */
function splitBlock(text: string): [string, string] {
  const i = text.indexOf("\n\n");
  return i < 0 ? [text, ""] : [text.slice(0, i), text.slice(i + 2)];
}

/** A worker digest at the start of `text`: its label and the text after it, or null. */
function workerDigest(text: string): { label: string; rest: string } | null {
  const [block, rest] = splitBlock(text);
  const end = block.startsWith(`${WORKER_UPDATE_LEAD} `) && !block.includes("\n") ? WORKER_DIGEST_ENDS.find((e) => block.endsWith(e)) : undefined;
  if (end) {
    const summary = block.slice(WORKER_UPDATE_LEAD.length + 1, block.length - end.length);
    return { label: BLOCKED_SUMMARY.test(summary) ? "Worker blocked" : "Worker update", rest };
  }
  const lines = block.split("\n");
  const count = lines[0].startsWith(WORKER_UPDATES_LEAD) ? /^ (\d+)\]$/.exec(lines[0].slice(WORKER_UPDATES_LEAD.length)) : null;
  if (count && lines.length >= 3 && lines[1].startsWith("- ") && WORKER_NEXT.includes(lines[lines.length - 1])) {
    const blocked = lines.filter((l) => l.startsWith("- ") && BLOCKED_SUMMARY.test(l.slice(2))).length;
    if (!blocked) return { label: `Worker updates (${count[1]})`, rest };
    return { label: `${blocked === 1 ? "Worker" : "Workers"} blocked (${blocked} of ${count[1]} updates)`, rest };
  }
  return null;
}

/** The unfiled-ask nudge at the start of `text` (it is always the last part of a wake). */
function isNudge(text: string): boolean {
  return text.startsWith(`${NUDGE_LEAD}: `);
}

function cardPing(text: string): string | null {
  const m = CARD.exec(text);
  if (!m) return null;
  const body = text.slice(m[0].length);
  const shaped = m[2] === "resolved" ? body.startsWith("Choice: ")
    : m[2] === "done" ? body.includes(DECISION_DONE_TAIL)
    : m[2] === "handed off" ? body.includes(DECISION_HANDOFF_TAIL)
    : body.startsWith("Hold previous choice (");
  return shaped && !body.includes("\n") ? `Card #${m[1]} ${m[2]}` : null;
}

/** A heartbeat check-in: its first line, then worker lines, ending with the fixed Next line. */
function heartbeat(text: string): string | null {
  if (!text.startsWith(`${HEARTBEAT_LEAD} `) || !text.endsWith(`Next: ${HEARTBEAT_NEXT}`)) return null;
  const m = /^\[Heartbeat\] (\d+) workers? running(?:, (\d+) flagged)?/.exec(text);
  if (!m) return null;
  const extra = /\n(?:Never got their first prompt|Finished, not wrapped up)/.test(text);
  return `Heartbeat (${m[1]} running${m[2] ? `, ${m[2]} flagged` : ""}${extra ? ", needs a look" : ""})`;
}

/** Where a wake's next part starts: the first blank line followed by a worker digest or a nudge. */
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const NEXT_PART = new RegExp(`\\n\\n(?=${escapeRe(WORKER_UPDATE_LEAD.slice(0, -1))}|${escapeRe(NUDGE_MARKER)})`, "g");

/**
 * If `text` is a message the app sent (role "user" for prompts, "system" for a Stop hook's
 * reason), a short label for its folded row; otherwise null. `from` is the item's sender tag.
 */
export function appMessageOf(text: string, role: "user" | "system" = "user", from: string | null = null): AppMessage | null {
  if (typeof text !== "string") return null;
  if (role === "system") {
    const hook = STOP_HOOK.exec(text);
    return hook && text.slice(hook[0].length).startsWith(STOP_REASON_LEAD) ? { kinds: ["unfiled_ask"], label: NUDGE_LABEL } : null;
  }
  const card = cardPing(text);
  if (card) return { kinds: ["card"], label: card };
  // A board notice goes out on the user's behalf (it carries their tag), one line.
  if (text.startsWith(`${BOARD_LEAD} The user `) && !text.includes("\n")) return { kinds: ["board"], label: "Board: suggestion started" };
  if (from) return null;
  const beat = heartbeat(text);
  if (beat) return { kinds: ["heartbeat"], label: beat };
  // A wake is [hand-back] [worker digest] [nudge], blank-line separated, at least one present.
  const kinds: AppMessageKind[] = [];
  const labels: string[] = [];
  let rest = text;
  if (rest.startsWith(HANDBACK_INTRO)) {
    // The hand-back's state digest is free text, so only a digest or nudge right after it is named.
    kinds.push("handback");
    labels.push("Context hand-back");
    let after = "";
    for (const m of rest.matchAll(NEXT_PART)) {
      const r = rest.slice(m.index + 2);
      if (workerDigest(r) || isNudge(r)) { after = r; break; }
    }
    rest = after;
  }
  const digest = workerDigest(rest);
  if (digest) {
    kinds.push("worker_update");
    labels.push(digest.label);
    rest = digest.rest;
  }
  if (isNudge(rest)) {
    kinds.push("unfiled_ask");
    labels.push(NUDGE_LABEL);
  } else if (rest && kinds.length && !kinds.includes("handback")) {
    return null;
  }
  return kinds.length ? { kinds, label: labels.join(" · ") } : null;
}

/** The longest reply (in characters) that still folds into its reminder. */
const FOLDED_REPLY_MAX = 280;
// A reply folds only when it says the flagged line wasn't an ask: "Rhetorical: …", "That was an FYI, not an ask", "no card needed".
// "No card" needs its "needed/to file/required" so "no card API is back" style text doesn't fold.
const DISMISSAL_RE = /\b(?:rhetorical|an? fyi|status (?:note|update|line)|not an? (?:ask|question|request)|no (?:card|decision) (?:needed|to file|required)|nothing (?:new )?to file|nothing (?:is )?waiting on (?:you|the user))\b/i;
// "Not rhetorical", "wasn't rhetorical", "a real ask": the opposite, so it stays a bubble.
const NOT_DISMISSAL_RE = /(?:\bnot|n't|\bnever)\s+(?:\w+\s+)?rhetorical\b|\breal (?:ask|question|to-?do|decision)\b/i;

/**
 * Whether an assistant reply to an unfiled-ask reminder is only the "it was rhetorical" dismissal:
 * a lone ```decision-none fence, or one line of at most two sentences, no question, no code, list, heading or decision block, worded
 * as a dismissal, and not an ask itself. When in doubt it is not, so a real answer stays a bubble.
 */
export function isDismissalReply(text: string): boolean {
  const t = text.trim();
  if (isDismissalOnly(t)) return true;
  if (!t || t.length > FOLDED_REPLY_MAX || t.includes("\n") || t.includes("?") || t.includes("```") || /^\s*(?:[-*+>#]|\d+[.)])\s/.test(t)) return false;
  if (t.split(/(?<=[.!])\s+(?=\S)/).filter(Boolean).length > 2) return false;
  return DISMISSAL_RE.test(t) && !NOT_DISMISSAL_RE.test(t) && findUnfiledAsks(t).length === 0;
}

/**
 * For a chat's items in order, the index of each reminder row mapped to the index of the dismissal
 * that follows it directly, so the view renders that reply inside the reminder's box. Only a wake that
 * is nothing but the reminder counts (a worker update or hand-back in the same wake gets a real reply).
 * The reply must be the whole turn's output: a tool call or a second message after it means a real
 * answer. A reply that ends the list folds only once the turn has finished (`finished`), so a reply
 * still streaming never folds and then pops back out.
 */
export function foldedReminderReplies(items: Array<{ role: string; text: string; from?: string | null }>, { finished }: { finished: boolean }): Map<number, number> {
  const out = new Map<number, number>();
  items.forEach((it, i) => {
    if (it.role !== "user" && it.role !== "system") return;
    const kinds = appMessageOf(it.text, it.role, it.from ?? null)?.kinds;
    if (kinds?.length !== 1 || (kinds[0] !== "unfiled_ask" && kinds[0] !== "heartbeat")) return;
    const reply = items[i + 1];
    const after = items[i + 2];
    const turnOver = after ? after.role === "user" || after.role === "system" : finished;
    // A quiet heartbeat's reply is one fixed line; anything else is news and stays a bubble.
    const quiet = kinds[0] === "heartbeat" ? reply?.text.trim() === HEARTBEAT_QUIET_REPLY : isDismissalReply(reply?.text ?? "");
    if (reply?.role === "assistant" && turnOver && quiet) out.set(i, i + 1);
  });
  return out;
}
