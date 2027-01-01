import { generateText } from "ai";

// Reason-first pre-post check for multi-mention channel turns: after the model
// has read links, taken notes, or drafted a reply, confirm in the same session
// whether the speaker actually wanted a reply from this assistant.

const MAX_DRAFT_CHARS = 4000;

/**
 * Returns true when the model's entire trimmed output is the silent-exit token
 * `[NO_REPLY]` or `NO_REPLY`.
 */
export function isNoReplyToken(text) {
  return /^\[?NO_REPLY\]?$/i.test(String(text || "").trim());
}

function buildMentionCheckInstruction(draftText, assistantName, userName) {
  return `[SYSTEM CHECK — not from the user]

You (${assistantName}) just finished reading and reasoning about ${userName}'s message above, and produced this draft reply (not yet sent):
---
${draftText}
---

Before posting to chat, decide whether ${userName} actually wanted a reply from ${assistantName} here:
- Reply \`POST\` if ${userName} addressed ${assistantName}, invited ${assistantName} to look/comment, or asked ${assistantName} alongside others (for example "@${assistantName} @Other check this out" or "@Other @${assistantName} thoughts?").
- Reply \`SKIP\` if ${userName} was only talking ABOUT ${assistantName} to someone else (for example "@Other do you think this looks like @${assistantName}?"), or if your draft is just deferring ("leaving it to them", "staying out of their lane") because nobody asked ${assistantName} to reply.

Bias toward \`POST\` when unsure. Reply with ONLY \`POST\` or \`SKIP\`.`;
}

/**
 * Decides in-session whether a multi-mention draft should be posted or dropped
 * silently. Fails open (`post`) on empty input, empty output, or provider errors.
 */
export async function evaluateMentionReplyGate({
  model,
  messages,
  draftText,
  assistantName = "Assistant",
  userName = "the user",
  threadId,
  temperature,
  maxOutputTokens,
  providerOptions,
  timeout,
  onUsage = null,
  logger = console,
  generate = generateText,
}) {
  if (!Array.isArray(messages) || messages.length === 0 || !draftText) {
    return { action: "post" };
  }

  const truncatedDraft =
    draftText.length > MAX_DRAFT_CHARS ? `${draftText.slice(0, MAX_DRAFT_CHARS)}\n...(truncated)` : draftText;

  const extended = [
    ...messages,
    { role: "assistant", content: draftText },
    { role: "user", content: buildMentionCheckInstruction(truncatedDraft, assistantName, userName) },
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
    if (/^SKIP\b/i.test(trimmed)) {
      logger.log?.(`[mention-gate] thread=${threadId} action=skip`);
      return { action: "skip" };
    }
    return { action: "post" };
  } catch (err) {
    logger.warn?.(`[mention-gate] thread=${threadId} failed (${err.message}) — posting original`);
    return { action: "post" };
  }
}
