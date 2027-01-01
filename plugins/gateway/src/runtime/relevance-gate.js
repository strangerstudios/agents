import { generateText } from "ai";

// --- Relevance gate ---
//
// Pre-post reconsideration for passive (watched-thread) replies. When human
// messages land in a thread WHILE the model is composing, ask the same model —
// in the same session, with the full conversation + tool history still in
// context — to reconsider its draft before it is posted. Three outcomes:
//   POST_ORIGINAL — draft still applies, post as-is
//   SKIP          — a human already answered or the thread moved on, don't post
//   <new text>    — rewrite the reply with the new context in mind
//
// Same-session, not a fresh classifier: a throwaway model handed only the draft
// + new messages produces generic non-answers on "revise". Extending the existing
// messages array keeps the original question, tool results, and the model's own
// reasoning in context (and earns prefix-cache hits).
//
// Opt-in via STRANGER_AGENTS_GATEWAY_RELEVANCE_GATE=on. Fail-open: any error
// or empty response resolves to post_original — the gate never silently drops
// a reply.

const GATE_ENABLED =
  String(process.env.STRANGER_AGENTS_GATEWAY_RELEVANCE_GATE || "").toLowerCase() === "on";

export function relevanceGateEnabled() {
  return GATE_ENABLED;
}

const MAX_DRAFT_CHARS = 4000;

function buildReconsiderInstruction(newMessagesBlock, draftText, count) {
  return `[SYSTEM CHECK — not from the user]

While you were drafting your reply, ${count} new message(s) arrived in this thread:

${newMessagesBlock}

Your draft (currently shown as a "thinking..." placeholder, not yet sent):
---
${draftText}
---

Decide what to do now. Reply with EXACTLY one of:

- The literal token \`POST_ORIGINAL\` (no other text) — if your draft still applies as-is.
- The literal token \`SKIP\` (no other text) — if a human already answered, the conversation moved on, or posting your draft would be unwelcome pile-on.
- The full revised reply text — if the new context should change what you say. Write the entire reply, not a diff or a partial. Don't include POST_ORIGINAL or SKIP if you're revising.

Bias toward POST_ORIGINAL when in doubt. Don't suppress a useful reply just because more messages exist. Don't revise just to add throat-clearing or acknowledgments.`;
}

/**
 * Reconsider a draft against messages that arrived during composition.
 *
 * @returns {Promise<{action: "post_original"|"skip"|"post_revised", text: string}>}
 */
export async function evaluateRelevanceGate({
  model,
  messages,
  draftText,
  newMessages,
  threadId,
  temperature,
  maxOutputTokens,
  providerOptions,
  timeout,
  onUsage = null,
  logger = console,
  generate = generateText,
}) {
  if (!Array.isArray(newMessages) || newMessages.length === 0) {
    return { action: "post_original", text: draftText };
  }
  if (!Array.isArray(messages) || messages.length === 0 || !draftText) {
    return { action: "post_original", text: draftText };
  }

  const newMessagesBlock = newMessages
    .map((m) => `[${m.user_name || "?"}]: ${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`)
    .join("\n");

  const truncatedDraft =
    draftText.length > MAX_DRAFT_CHARS ? `${draftText.slice(0, MAX_DRAFT_CHARS)}\n...(truncated)` : draftText;

  const extended = [
    ...messages,
    { role: "assistant", content: draftText },
    { role: "user", content: buildReconsiderInstruction(newMessagesBlock, truncatedDraft, newMessages.length) },
  ];

  try {
    const { text, usage } = await generate({
      model,
      messages: extended,
      temperature,
      maxOutputTokens: maxOutputTokens ?? 1200,
      providerOptions,
      ...(timeout ? { timeout } : {}),
    });
    if (usage) {
      try { onUsage?.(usage); } catch { /* accounting is best-effort */ }
    }
    const trimmed = (text || "").trim();

    if (!trimmed || /^POST_ORIGINAL\b/.test(trimmed)) {
      logger.log?.(`[gate] thread=${threadId} action=post_original`);
      return { action: "post_original", text: draftText };
    }
    if (/^SKIP\b/.test(trimmed)) {
      logger.log?.(`[gate] thread=${threadId} action=skip`);
      return { action: "skip", text: "" };
    }
    logger.log?.(`[gate] thread=${threadId} action=post_revised (${trimmed.length} chars)`);
    return { action: "post_revised", text: trimmed };
  } catch (err) {
    logger.warn?.(`[gate] thread=${threadId} failed (${err.message}) — posting original`);
    return { action: "post_original", text: draftText };
  }
}
