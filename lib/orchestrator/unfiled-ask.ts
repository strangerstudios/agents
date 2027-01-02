/**
 * Unfiled-ask detector: finds questions and soft asks aimed at the user in an orchestrator
 * reply that didn't file a decision card. Pure and import-free so the server watcher and the
 * Claude Code Stop hook (scripts/orchestrator-ask-check.mjs, run with --experimental-strip-types)
 * share it. Heuristics only, tuned to miss rather than nag.
 *
 * Two modes. "orchestrator" flags any ask. "session" (a plain agent chat with decision cards, where
 * the user is usually there) keeps only the asks that block the work: a choice between options, a
 * go/no-go on a consequential step, "your call", or a task the user must do; optional offers
 * ("want me to also…?", "if you want") and chit-chat pass. It is a strict subset of orchestrator mode.
 */

/** Prefix on every nudge (platform prompt and Stop hook reason); a turn started by one is never nudged again. */
export const NUDGE_MARKER = "[Unfiled ask]";
/** Opening of the platform nudge (the Stop hook's reason opens differently). */
export const NUDGE_LEAD = `${NUDGE_MARKER} Your last reply asked the user something without a decision card`;
/** Opening of the Stop hook's block reason. */
export const STOP_REASON_LEAD = `${NUDGE_MARKER} Your reply asks the user something without a decision card`;
/** Fence language the agent answers a nudge with when the ask was rhetorical; the platform hides it from chat and speech. */
export const DISMISS_FENCE = "decision-none";
export const ASK_QUOTE_MAX = 200;
export const NUDGE_QUOTES_MAX = 3;

export type OrchestratorTurn = {
  /** The prompt that started the turn (user message, wake digest, nudge, hook feedback). */
  prompt?: string | null;
  /** Assistant text written after the turn's last tool call: what the user reads. */
  finalTexts: string[];
  /** Every assistant text in the turn (a ```decision fence anywhere counts as filed). */
  allTexts?: string[];
  /** Tool call inputs in the turn (commands, request bodies) to spot a decisions API POST. */
  toolTexts?: string[];
};

export type AskMode = "orchestrator" | "session";

export type TurnVerdict =
  | { nudge: true; asks: string[] }
  | { nudge: false; reason: "no_ask" | "decision_filed" | "nudge_turn" };

// Inline reason ("```decision-none why```"), reason on the opening line and/or in the body, or none.
const DISMISS_RE = /(?:^|\n)[ \t]*```decision-none(?:[ \t]+([^\n`]*?)[ \t]*|(?:[ \t]+([^\n`]*?))?[ \t]*\r?\n([\s\S]*?)|[ \t]*)```[ \t]*(?=\r?\n|$)/g;

/** The reasons inside each closed ```decision-none fence in `text` ("" when a fence has none). */
export function dismissalReasons(text: string): string[] {
  if (!text || !text.includes("```decision-none")) return [];
  return [...text.matchAll(DISMISS_RE)].map((m) => [m[1], m[2], m[3]].filter(Boolean).join(" ").replace(/\s+/g, " ").trim().slice(0, ASK_QUOTE_MAX));
}

/** `text` without its ```decision-none fences. */
export function stripDismissals(text: string): string {
  return text && text.includes("```decision-none") ? text.replace(DISMISS_RE, "") : text;
}

/** A reply that is only a ```decision-none fence (the agent telling the detector the ask was rhetorical); `partial` also counts one still streaming. */
export function isDismissalOnly(text: string, { partial = false }: { partial?: boolean } = {}): boolean {
  if (typeof text !== "string") return false;
  const t = text.trim();
  if (partial && /^```decision-none(?=[ \t\r\n]|$)/.test(t) && t.indexOf("```", 3) < 0) return true;
  return dismissalReasons(t).length > 0 && !stripDismissals(t).trim();
}

const SOFT_ASKS: RegExp[] = [
  // Imperative only (sentence start or after a dash/comma), so "the worker will let me know when" stays an FYI.
  /(?:^|[,;:\u2014\u2013]\s*|\s-\s+)(?:(?:just|please|and|so|or|otherwise|but)\s+)?(?:say|tell me|let me know|lmk|holler|shout)\b[^.?!\n]{0,40}?\b(?:if|whether|which|when|once)\b/i,
  /(?:^|[,;:\u2014\u2013]\s*|\s-\s+)(?:(?:just|please|and|so|or)\s+)?say (?:the word|go|so)\b/i,
  /(?<!\b(?:per|by|after|with|following|made|on|of|was|were)\s+)\b(?:your call|up to you)\b(?!\s+(?:earlier|yesterday|last \w+|this morning|from (?:yesterday|earlier|last \w+|this morning))\b)/i,
  /\bif you(?:'d| would)? (?:like|want|prefer)\b/i,
  /\bwant me to\b/i,
  /\b(?:do|would) you (?:want|like|prefer)\b/i,
  /^(?:should|shall) I\b/,
  // Asking the user to do something themselves.
  /\byou(?:'ll| will)? need to\b/i,
  /\bneeds? you to\b/i,
  // Imperatives need an object, so "Post-merge CI is green" or "Restart completed" stay FYIs.
  /^(?:please\s+)?(?:rotate|paste|click|post|install|restart|approve|enable|run)(?!-)\s+(?:the|it|a|an|this|that|these|those|your|my|our|in|on|through|`)\b/i,
  /^(?:please\s+)?(?:(?:log|sign) (?:\w+ )?(?:back )?in|re-?log(?: ?in)?|re-?auth(?:enticate)?)(?!-)\s+(?:to|on|as|with|at|there|again|the|it|your|via|through)\b/i,
];

// A task for the user (an action card), not a choice (a 1-3-1 card).
const ACTION_ASK_RE = /\b(?:log (?:\w+ )?(?:back )?in|login|sign (?:\w+ )?(?:back )?in|re-?log\w*|re-?auth\w*|rotate|paste|click|post (?:the|an?|it)\b|install|restart|approve (?:it )?in|in the (?:\w+ )?dashboard|on your (?:phone|machine|laptop|mac)|run `)/i;

/** True when an ask is for the user to do something themselves rather than pick an option. */
export function isActionAsk(ask: string): boolean {
  return ACTION_ASK_RE.test(ask) && !/\bor\b[^.?!]*\?\s*$/.test(ask);
}

// Headings that open an end-of-turn "still open / waiting on you" list.
const OPEN_LIST_RE = /^(?:#{1,6}\s*|\*\*|__)?\s*(?:still open|open (?:items|questions|asks|decisions)|waiting on you|waiting for you|needs? (?:your|you)\b|pending (?:your|you)\b|questions for you|decisions? for you|for you to (?:decide|pick|confirm)|your (?:call|calls|input|decision|decisions)\b(?!\s+(?:earlier|yesterday|last \w+|this morning|from (?:yesterday|earlier|last \w+|this morning))\b))/i;

// "Still open" / "Open items" only say something is unfinished, so a line that goes on to state a fact
// ("Still open before members: demo sites share one storage origin.") is a status, not an ask. The bar is
// high because a missed ask costs more than a false alarm: the text after the heading must carry a verb
// that makes it a statement, none of the ask words, and no list may follow. Everything else still counts.
// Obligations ("needs a quick yes", "has to be rotated", "gated on a thumbs-up") are asks. No names here: the
// detector is pure and the Stop hook has no app context, so "you" / "the user" stand in for the user's name.
const STATUS_HEAD_RE = /^(?:#{1,6}\s*|\*\*|__)?\s*(?:still open|open items)\b/i;
const STATEMENT_VERB_RE = /\b(?:is|are|isn't|aren't|was|were|has|have|hasn't|haven't|does|doesn't|don't|can't|cannot|could|won't|would|still|stays?|remains?|shares?|uses?|points?|fails?|breaks?|runs?|returns?|shows?|lacks?|lingers?|goes|reach(?:es)?|leaks?)\b/i;
const OPEN_ASK_WORD_RE = /\?|\b(?:you|your|yours|we|us|whether|which|who|should|shall|ok(?:ay)?|decid\w*|decisions?|pick\w*|choos\w*|choice|confirm\w*|approv\w*|sign-?off|go\/no-go|go-ahead|green ?light|call|input|wait\w*|block\w*|pending|gated|need\w*|must|requir\w*|(?:has|have|had) to|thumbs?-?up|a (?:quick )?(?:yes|ok|nod)|the user|or)\b/i;

/** An open-items heading: always, unless it is "Still open"/"Open items" followed by a plain statement. */
function isOpenListHead(line: string, listFollows: boolean): boolean {
  if (!OPEN_LIST_RE.test(line)) return false;
  const head = STATUS_HEAD_RE.exec(line);
  if (!head || listFollows) return true;
  const rest = clean(line.slice(head[0].length));
  return !rest.replace(/^[\s:\-\u2013\u2014]+/, "") || !STATEMENT_VERB_RE.test(rest) || OPEN_ASK_WORD_RE.test(rest);
}

// Pointing at a card already filed ("waiting on your pick on the card") isn't a new ask.
const FILED_CARD_RE = /\b(?:cards?|decisions panel)\b/i;
const ADDRESSED_RE = /\b(?:you|your|yours)\b/i;
const SELF_ASK_RE = /^(?:should|shall|can|could|may) (?:i|we)\b/i;
const GO_ASK_RE = /^(?:want|ok|okay|good|sound good|sounds good|ready|go|proceed|merge|ship|deploy|continue|approve|agreed|cool|fine|green light|all good)\b/i;
const WH_RE = /^(?:why|how|what|who|whom|where|when|which)\b/i;
const RHETORICAL_RE = /^(?:guess what|you know what|ever wonder|know what|want to know|the (?:catch|problem|question|result|fix|upshot|twist)\b)/i;
// An open conversational prompt ("What did you want to ask about X?"): no options to put on a card.
const OPEN_PROMPT_RE = /^what (?:did|do|would|were) you (?:mean\b|(?:want(?:ing)?|like) to (?:ask|know|say|talk|discuss|chat|hear|cover|go over|tell me)\b)/i;
// Options ("…first, billing or security?") or a consequential step ("…before I push to prod?") make it an ask again.
const isOpenPrompt = (q: string) => OPEN_PROMPT_RE.test(q) && !/\bor\b|\bfirst\b|,/i.test(q) && !CONSEQUENTIAL_RE.test(q);
const WORKER_QUOTE_RE = /^\s*(?:[-*]\s*)?(?:the |a |one )?(?:worker|sub-?worker)\b[^:\n]{0,60}\b(?:asks?|asked|asking|wants to know|wonders|raised)\b/i;

/** Remove the parts of a reply that are never the orchestrator asking the user. */
export function stripNonProse(markdown: string): string {
  return markdown
    .replace(/(^|\n)\s*(```|~~~)[^\n]*\n[\s\S]*?(?:\n\s*\2[^\n]*|$)/g, "\n")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/"[^"\n]*"|“[^”\n]*”/g, "\"…\"")
    .split("\n")
    .filter((line) => !/^\s*>/.test(line) && !/^\s*\[Worker updates?\b/i.test(line) && !line.includes(NUDGE_MARKER) && !WORKER_QUOTE_RE.test(line))
    .join("\n");
}

function clean(s: string): string {
  return s.replace(/[*_~]+/g, "").replace(/^\s*#{1,6}\s+/, "").replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").replace(/\s+/g, " ").trim();
}

function quote(s: string): string {
  const flat = clean(s);
  return flat.length > ASK_QUOTE_MAX ? `${flat.slice(0, ASK_QUOTE_MAX - 1).trimEnd()}…` : flat;
}

function words(s: string): number {
  return s.split(/\s+/).filter(Boolean).length;
}

function isAskQuestion(q: string, answerFollows: boolean, heading: boolean): boolean {
  const s = clean(q);
  if (!s.endsWith("?") || RHETORICAL_RE.test(s)) return false;
  const addressed = ADDRESSED_RE.test(s);
  // "Why did you see a 500? The cache." — a question the reply answers itself.
  if (answerFollows && (WH_RE.test(s) || (!addressed && !SELF_ASK_RE.test(s)))) return false;
  if (addressed || SELF_ASK_RE.test(s) || GO_ASK_RE.test(s)) return true;
  // "Go?" / "Merge it?" — a bare go/no-go; a heading like "## Next steps?" isn't one.
  return !heading && words(s) <= 5 && !WH_RE.test(s);
}

type Sentence = { text: string; heading: boolean };

// Hand-offs: the agent's part is done and the rest belongs to the user or someone else. Said in prose, not filed.
const HANDOFF_RE = /\b(?:is|are|it's|that's) (?:all )?(?:yours|on you|in your hands)\b|\byours (?:to (?:finish|do|handle|publish|post|ship|run|take)|from here|now)\b|\bwhen(?:ever)? you get (?:to it|to that|to this|around to it|a (?:chance|minute|moment))\b|\bnothing (?:left |more |else )?(?:for me|on my (?:side|end)|from me|needed from me)\b|\b(?:my|our) (?:part|job|work)(?: here)? is (?:done|finished|complete)\b|\bdone on my (?:side|end)\b|\bno (?:card|check-?in|follow-?up)(?: needed)?\b|\b(?:sent|handed|passed|forwarded)\b[^.?!]{0,40}?\bto (?!you\b|me\b)(?:the |our |a |an )?\w+/i;
// Someone else picks it up: "Alex will review and publish it", "the marketing team will post it".
const THIRD_PARTY_RE = /\b(?:(?!I\b|You\b|We\b)[A-Z][a-z]+|someone|somebody|they|the (?:\w+ )?team)\s+(?:will|'ll|can)\s+(?:\w+ )?(?:review|publish|post|merge|handle|ship|approve|take (?:it|this|that|over)|pick (?:it|this|that) up)\b/;
// The agent is waiting on the step, so it's still an ask: "before I can test", "and then I'll redeploy".
const WAIT_BACK_RE = /\bbefore (?:i|we) (?:can|could)\b|\buntil you\b|\b(?:i'm|i am) (?:blocked|stuck|waiting)\b|\bonce (?:that's|it's|you've)\b[^.?!]*\bi(?:'ll| will| can)\b/i;

/** A hand-off (the rest is the user's or someone else's, nothing to wait on), not an ask. Real questions never are. */
export function isHandoff(ask: string, paragraph = ""): boolean {
  const s = clean(ask);
  if (s.endsWith("?") || YOUR_CALL_RE.test(s) || HAND_BACK_RE.test(s) || WAIT_BACK_RE.test(s)) return false;
  if (HANDOFF_RE.test(s) || THIRD_PARTY_RE.test(s)) return true;
  // A task put to the user in a paragraph that says the agent's part is done.
  const task = isActionAsk(s) || /\byou(?:'ll| will)? need to\b|\bneeds? you to\b/i.test(s) || OPEN_LIST_RE.test(s);
  return task && (HANDOFF_RE.test(paragraph) || THIRD_PARTY_RE.test(paragraph)) && !WAIT_BACK_RE.test(paragraph) && !HAND_BACK_RE.test(paragraph);
}

/** Questions and soft asks aimed at the user, quoted (deduped, in order). Fenced code, quotes and worker echoes are skipped. */
export function findUnfiledAsks(markdown: string): string[] {
  if (!markdown) return [];
  const asks: string[] = [];
  let paragraph = "";
  const add = (s: string) => {
    const q = quote(s);
    if (!q || FILED_CARD_RE.test(q) || isOpenPrompt(q) || isHandoff(q, paragraph) || asks.some((a) => a.includes(q) || q.includes(a))) return;
    asks.push(q);
  };
  const paragraphs = stripNonProse(markdown).split(/\n\s*\n/);
  for (const para of paragraphs) {
    paragraph = clean(para);
    const lines = para.split("\n").filter((l) => l.trim());
    for (let i = 0; i < lines.length; i++) {
      const first = lines.slice(i + 1).find((l) => /^\s*(?:[-*+]|\d+[.)])\s+/.test(l));
      if (isOpenListHead(lines[i].trim(), !!first)) {
        add(first ? `${clean(lines[i]).replace(/:$/, "")}: ${clean(first)}` : lines[i]);
      }
    }
    // Sentences: each line is its own unit (list items), split further on terminal punctuation.
    const sentences: Sentence[] = lines.flatMap((l) => {
      const heading = /^\s*#{1,6}\s/.test(l) || /^\s*(\*\*|__)[^*_]+\1\s*:?\s*$/.test(l);
      return l.split(/(?<=[.?!])\s+(?=\S)/).map((t) => ({ text: t.trim(), heading })).filter((t) => t.text);
    });
    sentences.forEach((s, i) => {
      if (s.text.includes("?")) {
        const next = sentences[i + 1];
        const answerFollows = !!next && !next.heading && !clean(next.text).endsWith("?");
        if (isAskQuestion(s.text, answerFollows, s.heading)) return add(s.text);
        // Answered in the reply itself: not an ask, whatever words it uses.
        if (answerFollows && WH_RE.test(clean(s.text))) return;
      }
      if (SOFT_ASKS.some((re) => re.test(clean(s.text)))) add(s.text);
    });
  }
  return asks;
}

// Session mode: an optional offer is not a blocking ask.
const OFFER_RE = /\bif you(?:'d| would)? (?:like|want|prefer|need)\b|\bif (?:that'?s |it'?s )?(?:useful|helpful|needed|wanted)\b|\bhappy to\b|\bif (?:that|this|it) helps\b|\bwhenever you(?:'re| are)? ready\b/i;
// A heading or line that hands the user a decision, not a status list ("Still open: PR not merged").
const DECISION_HEAD_RE = /^(?:decisions? for you|questions? for you|for you to (?:decide|pick|confirm|choose)|your (?:call|calls|decision|decisions)\b(?!\s+(?:earlier|yesterday|last \w+|this morning|from (?:yesterday|earlier|last \w+|this morning))\b)|waiting on (?:you|your)\b|needs? your (?:call|decision|ok|okay|approval|go|pick)\b)/i;
// Leads of a question that asks the user to approve or choose the agent's next step.
const ASK_LEAD_RE = /^(?:should|shall) (?:i|we)\b|^(?:do|would) you (?:want|like|prefer|rather)\b|\bwant me to\b|^(?:ok|okay|good|safe) to\b|^(?:can|may) (?:i|we) go ahead\b|^go ahead\b|^ready (?:for me )?to\b|^which (?:one|option|way|approach|of (?:these|those|the))\b|^which\b[^?]*\b(?:do you|would you|should (?:i|we))\b/i;
// "Say go and I'll …", "give me the go" — a soft go/no-go.
const SOFT_GO_RE = /\b(?:say (?:go|the word|when|yes)|give me (?:the|a) (?:go|green light|ok)|green ?light|confirm (?:and|then) i(?:'ll| will))\b/i;
// Steps whose go/no-go is the user's call: they change something live, shared, or hard to undo.
const CONSEQUENTIAL_RE = /\b(?:deploy\w*|merg\w*|ship\w*|push\w*|publish\w*|releas\w*|send(?:ing)? (?:it|this|that|them|these|those|out|the (?:email|emails|message|reply|note|invites?|newsletter|broadcast|announcement|notice))\b|post(?:ing|ed)?\b|delet\w*|remov\w*|drop\w*|cut ?(?:it |them |\w+ )?over|cutover|roll ?back|revert\w*|restart\w*|reboot\w*|migrat\w*|enabl\w*|disabl\w*|turn (?:it |that |this |\w+ )?(?:on|off)\b|email\w*|announc\w*|archiv\w*|rotat\w*|revok\w*|refund\w*|charg\w*|purchas\w*|buy\w*|wip\w*|overwrit\w*|force\w*|upgrad\w*|uninstall\w*|live\b|prod(?:uction)?\b|go live|close (?:it|the|this|that)\b|cancel\w*)/i;
// "Your call on X" hands over a decision; "matches your call to…", "that was your call" or "your call yesterday" points at one already made.
const YOUR_CALL_RE = /(?<!\b(?:per|by|after|with|following|made|on|of|matches|matching|match|needed|needs|need|against|from|was|were)\s+)\b(?:your call|up to you)\b(?!\s+(?:earlier|yesterday|last \w+|this morning|from (?:yesterday|earlier|last \w+|this morning))\b)/i;
const BARE_GO_RE = /^(?:go|ok|okay|proceed|merge(?: it)?|ship(?: it)?|deploy(?: it)?|send(?: it)?|push(?: it)?|publish(?: it)?|go ahead|good to go|green light)\s*\??$/i;

// The agent hands control back and waits: "…and I'll deploy it", "tell me when it's saved".
const HAND_BACK_RE = /\b(?:and|then) i(?:'ll| will| can)\b|\bso (?:that )?i can\b|\bback here\b|\b(?:tell|let) me (?:when|once|which|who|what|whether|if (?:it|they|this|that) should)\b|\bsay (?:which|whether|who)\b/i;
// Asking the user to pick: "Which do you want?", "Who should get it?", "whether I should delete…".
const PICK_RE = /^(?:which|who|whom|what)\b[^?]*\b(?:do you|would you|should (?:i|we|it|they)|you(?:'d| would)? (?:want|like|prefer))\b|\bwhether (?:i|we) should\b|\bwhether to\b/i;
// "Want me to go ahead?", "Should I start on the PRs?": the agent waits before starting the work.
const START_RE = /\b(?:go ahead|go now|proceed|start|begin|kick (?:it|that|this) off|build (?:it|that|this|them|those)|make the change|do (?:it|that|this|them|those|both|all|items?|steps?|the (?:move|change|rest))\b|set (?:it|that|this|them) up)\b/i;

/** Session mode: whether an ask blocks the work on the user (see the module comment). */
export function isBlockingAsk(ask: string): boolean {
  const s = clean(ask);
  if (DECISION_HEAD_RE.test(s)) return true;
  if (YOUR_CALL_RE.test(s)) return true;
  if (OFFER_RE.test(s)) return false;
  // A task for the user counts when it's put to them ("you'll need to…") or the agent waits on it; a how-to step doesn't.
  if (isActionAsk(s) && (/\byou(?:'ll| will)? need to\b|\bneeds? you to\b/i.test(s) || HAND_BACK_RE.test(s))) return true;
  const question = s.endsWith("?");
  if (question && BARE_GO_RE.test(s)) return true;
  if (PICK_RE.test(s) && (question || HAND_BACK_RE.test(s) || /^(?:still open|open (?:items|questions))\b/i.test(s))) return true;
  // "Tell me which one and I'll do it on live", "tell me when it's merged and I'll deploy it".
  if (/^(?:just )?(?:tell me|let me know|say)\b/i.test(s) && HAND_BACK_RE.test(s)) return true;
  const lead = (question && ASK_LEAD_RE.test(s)) || /^(?:still open|open (?:items|questions))\b[^:]*:\s*(?:say whether|ok(?:ay)? to|should (?:i|we))\b/i.test(s);
  // A choice between options ("…now, or wait for the release?").
  if (lead && /\bor\b(?! so\b)/i.test(s)) return true;
  // A go/no-go on starting the work, or on a step that changes something live, shared, or hard to undo.
  if (lead && START_RE.test(s)) return true;
  return (lead || SOFT_GO_RE.test(s)) && CONSEQUENTIAL_RE.test(s);
}

const DECISION_FENCE_RE = /```decision[ \t]*\r?\n/;
// The create endpoint (not /decisions/<id>/resolve), called with POST semantics: a GET or a code search isn't filing.
const DECISION_URL_RE = /\/api\/orchestrator\/decisions(?![\w/-])/;
const POST_RE = /(?:-X\s*POST\b|--request[\s=]+POST\b|(?:^|\s)(?:-d|--data(?:-raw|-binary|-urlencode)?|--json|-F|--form)(?=[\s=@'"]|$)|["']?method["']?\s*:\s*["']POST["'])/i;

/** A ```decision fence in any assistant text, or a call to the decisions create endpoint. */
export function turnFiledDecision(turn: Pick<OrchestratorTurn, "allTexts" | "finalTexts" | "toolTexts">): boolean {
  const all = turn.allTexts ?? turn.finalTexts;
  return all.some((t) => DECISION_FENCE_RE.test(t)) || (turn.toolTexts ?? []).some((t) => DECISION_URL_RE.test(t) && POST_RE.test(t));
}

/** Whether a finished turn should be nudged, and with which asks (session mode keeps only blocking asks). */
export function evaluateOrchestratorTurn(turn: OrchestratorTurn, opts: { mode?: AskMode } = {}): TurnVerdict {
  // Only a prompt that is just a nudge is exempt; a nudge merged into a worker digest still gets its reply checked.
  if (turn.prompt && turn.prompt.trimStart().startsWith(NUDGE_MARKER)) return { nudge: false, reason: "nudge_turn" };
  if (turnFiledDecision(turn)) return { nudge: false, reason: "decision_filed" };
  const asks: string[] = [];
  for (const t of turn.finalTexts) for (const a of findUnfiledAsks(t)) if (!asks.includes(a) && (opts.mode !== "session" || isBlockingAsk(a))) asks.push(a);
  return asks.length ? { nudge: true, asks } : { nudge: false, reason: "no_ask" };
}

/** How the agent answers a nudge it judges rhetorical, so the user never sees or hears the exchange. */
export const DISMISS_HINT = "If it was rhetorical, answer this reminder with only a ```decision-none code block (one short reason inside is optional), never prose about it: the user never sees or hears it. Still handle anything else in this message as usual.";

function quotedList(asks: string[]): string {
  const shown = asks.slice(0, NUDGE_QUOTES_MAX).map((a) => `"${a}"`).join("; ");
  return asks.length > NUDGE_QUOTES_MAX ? `${shown} (+${asks.length - NUDGE_QUOTES_MAX} more)` : shown;
}

function kindHint(asks: string[]): string {
  return asks.some(isActionAsk) ? " Something the user has to do themselves goes in an action card (kind \"action\" + steps) only when you can't go on until they do it; if your part is finished and the rest is theirs, say so and end the turn with no card. A choice goes in a 1-3-1 card." : "";
}

/** The platform nudge sent to the orchestrator (or decision-card chat) on its next wake. */
export function formatNudge(asks: string[], mode: AskMode = "orchestrator"): string {
  const how = mode === "session" ? " (a fenced ```decision block)" : "";
  return `${NUDGE_LEAD}: ${quotedList(asks)}. File it as a card${how}.${kindHint(asks)} ${DISMISS_HINT}`;
}

/** The Stop hook's block reason. */
export function formatStopReason(asks: string[], mode: AskMode = "orchestrator"): string {
  const how = mode === "session" ? "a fenced \`\`\`decision block" : "a fenced \`\`\`decision block or POST /api/orchestrator/decisions";
  return `${STOP_REASON_LEAD}: ${quotedList(asks)}. File each ask as a 1-3-1 card first (${how}), one card per ask; FYIs can stay as prose.${kindHint(asks)} ${DISMISS_HINT}`;
}
