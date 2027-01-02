/**
 * Pure client-side helpers for inline Voice Mode: markdown stripping for TTS,
 * incremental sentence chunking on streaming replies, and RMS VAD state stepping.
 */

const ABBREVIATIONS = new Set([
  "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st",
  "vs", "etc", "fig", "no", "vol", "inc", "ltd", "co",
  "e.g", "i.e", "a.m", "p.m", "u.s", "u.k",
]);

export const DEFAULT_MAX_SPEECH_CHUNK_CHARS = 480;

const MULTI_ROW_TABLE_RE =
  /(?:^|\n)([ \t]*\|?[^\n|]*\|[^\n]*\n[ \t]*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?[ \t]*(?:\n[ \t]*\|?[^\n|]*\|[^\n]*){2,})(?=\n|$)/g;

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const COMMIT_SHA_RE = /\b(?=[0-9a-f]{7,40}\b)(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi;
const ABSOLUTE_PATH_RE =
  /(^|[\s([{"'])(\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+(?::\d+(?:-\d+)?)?(?:#L\d+(?:-L?\d+)?)?)/g;
const RELATIVE_DEEP_FILE_PATH_RE =
  /\b(?:[A-Za-z0-9._-]+\/){2,}[A-Za-z0-9._-]+(?:\.[A-Za-z][A-Za-z0-9]{0,7}(?::\d+(?:-\d+)?)?(?:#L\d+(?:-L?\d+)?)?|:\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)/g;
const PATH_LINE_RANGE_RE =
  /(\b[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)/g;
const DECORATIVE_EMOJI_RE = /[\p{Extended_Pictographic}\uFE0E\uFE0F\u200D]/gu;

function ensureSentenceEnding(line: string): string {
  const trimmed = line.trim();
  if (!trimmed) return "";
  return /[.!?:;,]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function replaceFencedBlockForSpeech(match: string): string {
  const lines = match.split(/\r?\n/);
  const bodyLines = lines.slice(1, lines.length > 1 && /^\s*(?:```|~~~)\s*$/.test(lines[lines.length - 1]) ? -1 : undefined);
  const nonEmptyCount = bodyLines.filter((l) => l.trim().length > 0).length;
  return nonEmptyCount >= 3 ? " Code shown on screen. " : " ";
}

/**
 * Strip markdown formatting, fenced code blocks, images, HTML tags, and raw URLs
 * so synthesized speech sounds natural instead of reading punctuation or URLs.
 */
export function stripMarkdownForSpeech(raw: string): string {
  if (!raw) return "";
  let text = raw;

  // Replace complete fenced code blocks (large >= 3 lines get a spoken bridge) and strip unclosed trailing fences.
  text = text.replace(/```[\s\S]*?```/g, replaceFencedBlockForSpeech);
  text = text.replace(/~~~[\s\S]*?~~~/g, replaceFencedBlockForSpeech);
  text = text.replace(/```[\s\S]*$/g, " ");
  text = text.replace(/~~~[\s\S]*$/g, " ");

  // Remove markdown images ![alt](url), including paths with balanced parentheses.
  text = text.replace(/!\[[^\]]*\]\((?:[^()]|\([^)]*\))*\)/g, " ");

  // Replace markdown links [label](url) with their readable label.
  text = text.replace(/\[([^\]]+)\]\((?:[^()\s]+|\([^)]*\))*\)/g, "$1");

  // Drop bare http(s), file, mailto, conversation, sidecar, and ws(s) URLs.
  text = text.replace(/<?(?:https?:\/\/|file:\/\/|mailto:|conversation:\/\/|sidecar:\/\/|wss?:\/\/)[^\s>)]+>?/gi, " ");

  // Remove HTML comments (including optional `<!-- spoken: ... -->` markers) and inline HTML tags.
  text = text.replace(/<!--[\s\S]*?-->/g, " ");
  text = text.replace(/<\/?[a-zA-Z][^>]*>/g, " ");

  // Replace multi-row markdown tables (>= 2 data rows) cleanly instead of comma-soup.
  text = text.replace(MULTI_ROW_TABLE_RE, "\nTable shown on screen.\n");

  // Strip remaining table separator rows (|---|---|) and convert leftover pipes into pauses.
  text = text.replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/gm, " ");
  text = text.replace(/\|/g, ", ");

  // Strip horizontal rules.
  text = text.replace(/^\s*(?:[-*_]\s*){3,}$/gm, " ");

  // Unwrap inline code backticks while keeping short code identifiers readable.
  text = text.replace(/`([^`\n]+)`/g, "$1");

  // Strip emphasis and strikethrough wrappers without mangling snake_case identifiers.
  text = text.replace(/\*\*([^*]+)\*\*/g, "$1");
  text = text.replace(/__([^_]+)__/g, "$1");
  text = text.replace(/~~([^~]+)~~/g, "$1");
  text = text.replace(/(^|[\s([{"'])\*([^*\n]+)\*(?=$|[\s.,!?;:)\]}"'])/g, "$1$2");
  text = text.replace(/(^|[\s([{"'])_([^_\n]+)_(?=$|[\s.,!?;:)\]}"'])/g, "$1$2");

  // Strip decorative emoji before checking empty lines/pauses.
  text = text.replace(DECORATIVE_EMOJI_RE, "");

  // Add natural pauses after headings and list items, and humanize task checkboxes.
  text = text
    .split(/\r?\n/)
    .map((line) => {
      const strippedQuote = line.replace(/^\s{0,3}(?:>\s*)+/, "");
      const headingMatch = strippedQuote.match(/^\s{0,3}#{1,6}\s+(.+)$/);
      if (headingMatch) {
        return ensureSentenceEnding(headingMatch[1]);
      }
      const taskChecked = strippedQuote.match(/^\s{0,3}(?:[-*+]|\d+\.)\s+\[[xX]\]\s*(.*)$/);
      if (taskChecked) {
        const body = taskChecked[1].trim();
        return body ? ensureSentenceEnding(`Done: ${body}`) : "";
      }
      const taskUnchecked = strippedQuote.match(/^\s{0,3}(?:[-*+]|\d+\.)\s+\[\s\]\s*(.*)$/);
      if (taskUnchecked) {
        return ensureSentenceEnding(taskUnchecked[1]);
      }
      const listMatch = strippedQuote.match(/^\s{0,3}(?:[-*+]|\d+\.)\s+(.*)$/);
      if (listMatch) {
        return ensureSentenceEnding(listMatch[1]);
      }
      return strippedQuote
        .replace(/\[[xX]\]\s*/g, "Done: ")
        .replace(/\[\s\]\s*/g, "");
    })
    .join(" ");

  // Humanize deep file paths (keep basename, drop line ranges) without mangling dates (12/25/2026), acronyms (TCP/IP/UDP), or ratios (3/4/5).
  text = text.replace(ABSOLUTE_PATH_RE, (whole, prefix: string, pathToken: string) => {
    const cleanPath = pathToken.replace(/(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/, "");
    const parts = cleanPath.split("/").filter(Boolean);
    if (parts.length < 2 || parts.every((p) => /^\d+$/.test(p))) return whole;
    return `${prefix}${parts[parts.length - 1]}`;
  });
  text = text.replace(RELATIVE_DEEP_FILE_PATH_RE, (full) => {
    const cleanPath = full.replace(/(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/, "");
    const parts = cleanPath.split("/").filter(Boolean);
    return parts[parts.length - 1] || "";
  });
  text = text.replace(PATH_LINE_RANGE_RE, "$1");
  text = text.replace(UUID_RE, " ");
  text = text.replace(COMMIT_SHA_RE, " ");

  // Clean up empty wrappers and excess whitespace left behind after token stripping.
  text = text.replace(/\(\s*\)/g, " ");
  text = text.replace(/\[\s*\]/g, " ");
  text = text.replace(/\s+([.,!?;:])/g, "$1");
  text = text.replace(/\r?\n+/g, " ");
  text = text.replace(/\s{2,}/g, " ");
  return text.trim();
}

/** Find the safe index up to which streaming markdown can be scanned without cutting an open fence or link. */
function findSafeStreamingEnd(raw: string, flush: boolean): number {
  if (flush) return raw.length;

  let safeEnd = raw.length;

  // Pause before an unclosed triple-backtick code fence.
  const backtickMatches = [...raw.matchAll(/```/g)];
  if (backtickMatches.length % 2 === 1) {
    const lastIdx = backtickMatches[backtickMatches.length - 1].index ?? safeEnd;
    if (lastIdx < safeEnd) safeEnd = lastIdx;
  }

  // Pause before an unclosed triple-tilde code fence.
  const tildeMatches = [...raw.matchAll(/~~~/g)];
  if (tildeMatches.length % 2 === 1) {
    const lastIdx = tildeMatches[tildeMatches.length - 1].index ?? safeEnd;
    if (lastIdx < safeEnd) safeEnd = lastIdx;
  }

  // Pause before an unclosed HTML comment (`<!-- ...`) so comments are never split mid-chunk.
  const headForComment = raw.slice(0, safeEnd);
  const openCommentIdx = headForComment.lastIndexOf("<!--");
  if (openCommentIdx !== -1 && headForComment.indexOf("-->", openCommentIdx + 4) === -1) {
    if (openCommentIdx < safeEnd) safeEnd = openCommentIdx;
  }

  // Pause before an unclosed markdown link `[label](url...` so partial URLs aren't spoken.
  const head = raw.slice(0, safeEnd);
  const openLinkIdx = head.lastIndexOf("](");
  if (openLinkIdx !== -1 && head.indexOf(")", openLinkIdx + 2) === -1) {
    const openBracket = head.lastIndexOf("[", openLinkIdx);
    const linkStart = openBracket !== -1 ? openBracket : openLinkIdx;
    if (linkStart < safeEnd) safeEnd = linkStart;
  }

  return safeEnd;
}

/** True when a `.` at `dotIdx` in `text` looks like an abbreviation, decimal, or ellipsis rather than a sentence end. */
function isNonSentencePeriod(text: string, dotIdx: number): boolean {
  const prev = dotIdx > 0 ? text[dotIdx - 1] : "";
  const next = dotIdx + 1 < text.length ? text[dotIdx + 1] : "";

  // Ellipsis (`...`)
  if (prev === "." || next === ".") return true;

  // Decimal or version number (`3.14`, `v1.2`)
  if (/\d/.test(prev) && /\d/.test(next)) return true;

  // Numbered markdown list ordinal (`1. First item`, `12. Next step`)
  const lineStartIdx = text.lastIndexOf("\n", dotIdx - 1) + 1;
  const linePrefix = text.slice(lineStartIdx, dotIdx);
  if (/^\s*\d{1,3}$/.test(linePrefix)) return true;

  // Common abbreviation (`Dr.`, `e.g.`, `i.e.`, `vs.`)
  const before = text.slice(Math.max(0, dotIdx - 10), dotIdx);
  const wordMatch = before.match(/(?:^|[\s(["'])([A-Za-z.]+)$/);
  if (wordMatch) {
    const token = wordMatch[1].toLowerCase();
    if (ABBREVIATIONS.has(token)) return true;
    // Single-letter initial like "J. Smith"
    if (token.length === 1 && /^[a-z]$/.test(token)) return true;
  }

  return false;
}

/** Split an oversized clean sentence into TTS-friendly slices <= maxChars. */
function splitLongCleanText(clean: string, maxChars: number): string[] {
  if (clean.length <= maxChars) return [clean];
  const out: string[] = [];
  let rest = clean;
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    let cut = -1;
    for (const sep of [". ", "! ", "? ", "; ", ": ", ", ", " "]) {
      const idx = window.lastIndexOf(sep);
      if (idx >= Math.floor(maxChars * 0.4)) {
        cut = idx + sep.length;
        break;
      }
    }
    if (cut <= 0) cut = maxChars;
    const part = rest.slice(0, cut).trim();
    if (part) out.push(part);
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * Incrementally extract clean speakable sentence chunks from a streaming assistant reply.
 * Pass `offset` returned as `nextOffset` from the previous call; pass `flush: true` once
 * streaming ends so any trailing fragment is emitted.
 */
export function extractSpeakableChunks(
  fullRawText: string,
  offset: number,
  opts: { flush?: boolean; maxChars?: number } = {},
): { chunks: string[]; nextOffset: number } {
  const flush = !!opts.flush;
  const maxChars = Math.max(80, opts.maxChars ?? DEFAULT_MAX_SPEECH_CHUNK_CHARS);
  const start = Math.max(0, Math.min(offset, fullRawText.length));
  const safeEnd = findSafeStreamingEnd(fullRawText, flush);
  if (safeEnd <= start) return { chunks: [], nextOffset: start };

  const pending = fullRawText.slice(start, safeEnd);
  const chunks: string[] = [];
  let consumed = 0;

  // Walk character-by-character outside fenced code blocks and HTML comments inside `pending`.
  let inFence = false;
  let inHtmlComment = false;
  let i = 0;
  while (i < pending.length) {
    if (!inHtmlComment && (pending.startsWith("```", i) || pending.startsWith("~~~", i))) {
      inFence = !inFence;
      i += 3;
      continue;
    }
    if (inFence) {
      i += 1;
      continue;
    }
    if (!inHtmlComment && pending.startsWith("<!--", i)) {
      inHtmlComment = true;
      i += 4;
      continue;
    }
    if (inHtmlComment) {
      if (pending.startsWith("-->", i)) {
        inHtmlComment = false;
        i += 3;
      } else {
        i += 1;
      }
      continue;
    }

    let boundaryEnd = -1;

    // Paragraph break (`\n\n`).
    if (pending[i] === "\n" && pending[i + 1] === "\n") {
      boundaryEnd = i + 2;
      while (boundaryEnd < pending.length && pending[boundaryEnd] === "\n") boundaryEnd++;
    } else if (pending[i] === "." || pending[i] === "!" || pending[i] === "?") {
      const isPeriod = pending[i] === ".";
      // Consume optional closing quote/paren right after punctuation.
      let endPunct = i + 1;
      while (endPunct < pending.length && /["')\]*]/.test(pending[endPunct])) endPunct++;
      const followedBySpace = endPunct < pending.length && /\s/.test(pending[endPunct]);
      if (followedBySpace && (!isPeriod || !isNonSentencePeriod(pending, i))) {
        boundaryEnd = endPunct + 1;
      }
    }

    if (boundaryEnd !== -1) {
      const slice = pending.slice(consumed, boundaryEnd);
      const cleaned = stripMarkdownForSpeech(slice);
      if (cleaned) {
        chunks.push(...splitLongCleanText(cleaned, maxChars));
      }
      consumed = boundaryEnd;
      i = boundaryEnd;
      continue;
    }

    // Force-split long unpunctuated streams so playback doesn't stall indefinitely.
    if (i - consumed >= maxChars) {
      const slice = pending.slice(consumed, i);
      const lastBreak = Math.max(slice.lastIndexOf("; "), slice.lastIndexOf(": "), slice.lastIndexOf(", "), slice.lastIndexOf(" "));
      const splitAt = lastBreak >= Math.floor(maxChars * 0.4) ? consumed + lastBreak + 1 : i;
      const cleaned = stripMarkdownForSpeech(pending.slice(consumed, splitAt));
      if (cleaned) {
        chunks.push(...splitLongCleanText(cleaned, maxChars));
      }
      consumed = splitAt;
      i = splitAt;
      continue;
    }

    i += 1;
  }

  if (flush && consumed < pending.length) {
    const cleaned = stripMarkdownForSpeech(pending.slice(consumed));
    if (cleaned) {
      chunks.push(...splitLongCleanText(cleaned, maxChars));
    }
    consumed = pending.length;
  }

  return { chunks, nextOffset: start + consumed };
}

/** Max stripped length (chars) spoken verbatim in Dictate summary/quiet modes with zero summarize latency. */
export const VOICE_SHORT_REPLY_MAX_CHARS = 280;
/** Max spoken summary length (chars) returned by `/api/voice/summarize` and `condenseSummary`. */
export const VOICE_SUMMARY_MAX_CHARS = 260;
export const VOICE_PULL_OFFER_FULL = "Full details are on screen — want me to read the whole thing?";
export const VOICE_PULL_OFFER_RUNDOWN = "Want the rundown?";

const CODE_SEGMENT_RE = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g;
const SPOKEN_COMMENT_RE = /<!--\s*spoken\s*:\s*([\s\S]*?)-->/gi;
const BLOCKER_SIGNAL_RE =
  /\b(?:blocked|blocker|failed|failure|error|broken|cannot|can't|needs?\s+(?:your\s+)?(?:decision|approval|input|choice)|waiting\s+on)\b/i;
const OUTCOME_OR_BLOCKER_RE =
  /\b(?:blocked|blocker|failed|failure|error|broken|cannot|can't|needs?\s+(?:your\s+)?(?:decision|approval|input|choice)|waiting\s+on|ready\s+for\s+review|opened\s+pr|merged|shipped|deployed|fixed|passed|completed|done|all\s+tests?\s+pass)\b/i;
const PREAMBLE_SENTENCE_RE =
  /^(?:here(?:'s| is| are)|sure\b|okay\b|ok\b|alright\b|let me\b|i checked\b|i looked\b|below is\b|summary\s*:|update\s*:)/i;
const SUMMARY_LEAD_LABEL_RE = /^(?:summary|tldr|tl;dr|spoken(?:\s+summary)?|heads[- ]up)\s*:\s*/i;

/** Split clean prose into spoken sentences without cutting abbreviations or decimals. */
function splitSpokenSentences(clean: string): string[] {
  const text = clean.trim();
  if (!text) return [];
  const sentences: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== "." && ch !== "!" && ch !== "?") continue;
    if (ch === "." && isNonSentencePeriod(text, i)) continue;
    let end = i + 1;
    while (end < text.length && /["')\]*]/.test(text[end])) end++;
    if (end >= text.length || /\s/.test(text[end])) {
      const slice = text.slice(start, end).trim();
      if (slice) sentences.push(slice);
      while (end < text.length && /\s/.test(text[end])) end++;
      start = end;
      i = end - 1;
    }
  }
  if (start < text.length) {
    const tail = text.slice(start).trim();
    if (tail) sentences.push(tail);
  }
  return sentences;
}

/** Clamp plain spoken text cleanly to `maxSentences` (default 2) and `maxChars` (default 260). */
export function clampSpokenSummary(
  raw: string,
  opts: { maxChars?: number; maxSentences?: number } = {},
): string {
  const maxChars = Math.max(40, Math.min(VOICE_SUMMARY_MAX_CHARS, opts.maxChars ?? VOICE_SUMMARY_MAX_CHARS));
  const maxSentences = Math.max(1, Math.min(3, opts.maxSentences ?? 2));
  const clean = stripMarkdownForSpeech(raw)
    .replace(/^["'`\u201c\u201d]+|["'`\u201c\u201d]+$/g, "")
    .replace(SUMMARY_LEAD_LABEL_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";

  const sentences = splitSpokenSentences(clean);
  if (sentences.length === 0) return "";

  const picked: string[] = [];
  let totalLen = 0;
  for (const s of sentences) {
    if (picked.length >= maxSentences) break;
    const sep = picked.length > 0 ? 1 : 0;
    if (picked.length > 0 && totalLen + sep + s.length > maxChars) break;
    picked.push(s);
    totalLen += sep + s.length;
  }

  const out = picked.join(" ").trim();
  if (out.length <= maxChars) {
    return /[.!?…]$/.test(out) ? out : `${out}.`;
  }

  const budget = maxChars - 1;
  const slice = out.slice(0, budget);
  const wordBreak = Math.max(
    slice.lastIndexOf(". "),
    slice.lastIndexOf("! "),
    slice.lastIndexOf("? "),
    slice.lastIndexOf("; "),
    slice.lastIndexOf(", "),
    slice.lastIndexOf(" "),
  );
  const clipped = (wordBreak >= Math.floor(budget * 0.45) ? slice.slice(0, wordBreak) : slice)
    .replace(/[,;:\s]+$/, "")
    .trimEnd();
  return /[.!?]$/.test(clipped) ? clipped : `${clipped}…`;
}

/**
 * Extract an optional explicit `<!-- spoken: ... -->` summary outside fenced/inline code blocks.
 * Returns null when no explicit spoken comment is present or its cleaned text is empty.
 */
export function extractExplicitSpokenSummary(raw: string): string | null {
  if (!raw || !raw.includes("<!--")) return null;
  const parts = raw.split(CODE_SEGMENT_RE);
  for (let i = 0; i < parts.length; i += 2) {
    const chunk = parts[i];
    SPOKEN_COMMENT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = SPOKEN_COMMENT_RE.exec(chunk)) !== null) {
      const cleaned = clampSpokenSummary(m[1], { maxChars: VOICE_SUMMARY_MAX_CHARS, maxSentences: 2 });
      if (cleaned) return cleaned;
    }
  }
  return null;
}

/**
 * Strip `<!-- spoken: ... -->` HTML comments outside fenced/inline code blocks so raw markers
 * never leak into rendered markdown display while leaving code examples untouched.
 */
export function stripSpokenCommentMarkers(raw: string): string {
  if (!raw || !raw.includes("<!--")) return raw;
  const parts = raw.split(CODE_SEGMENT_RE);
  let changed = false;
  for (let i = 0; i < parts.length; i += 2) {
    const replaced = parts[i].replace(/^[ \t]*<!--\s*spoken\s*:[\s\S]*?-->[ \t]*(?:\r?\n)?/gim, () => {
      changed = true;
      return "";
    }).replace(SPOKEN_COMMENT_RE, () => {
      changed = true;
      return "";
    });
    parts[i] = replaced;
  }
  if (!changed) return raw;
  return parts.join("").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Deterministic spoken summary fallback: strips code blocks, tables, URLs, and markdown,
 * front-loads the clearest outcome or blocker sentence, and caps to 1–2 spoken sentences (<= 260 chars).
 */
export function condenseSummary(
  raw: string,
  opts: { maxChars?: number; maxSentences?: number; verbosity?: VoiceVerbosity } = {},
): string {
  if (!raw || !raw.trim()) return "";

  const hasCodeBlock = /```[\s\S]*?```|~~~[\s\S]*?~~~/.test(raw);
  const hasTable = MULTI_ROW_TABLE_RE.test(raw);
  MULTI_ROW_TABLE_RE.lastIndex = 0;

  // Strip code blocks and tables cleanly, preserving paragraph boundaries as sentence breaks.
  const withoutCodeAndTables = raw
    .replace(/```[\s\S]*?```/g, "\n\n")
    .replace(/~~~[\s\S]*?~~~/g, "\n\n")
    .replace(/```[\s\S]*$/g, "\n\n")
    .replace(/~~~[\s\S]*$/g, "\n\n")
    .replace(MULTI_ROW_TABLE_RE, "\n\n");
  MULTI_ROW_TABLE_RE.lastIndex = 0;

  // Strip trailing sentence punctuation cleanly from bare URLs so dropping a URL preserves sentence boundaries.
  const urlBoundarySafe = withoutCodeAndTables.replace(
    /(https?:\/\/[^\s>)]+?)([.!?])(?=\s|$)/gi,
    " $2",
  );

  // Split by blank-line paragraphs so a colon preamble ("Here is the report:") stays separate from the next paragraph.
  const paragraphs = urlBoundarySafe
    .split(/\r?\n\s*\r?\n+/)
    .map((para) =>
      stripMarkdownForSpeech(para)
        .replace(/\b(?:Code|Table) shown on screen\.\s*/gi, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean);

  if (paragraphs.length === 0) {
    if (hasCodeBlock && hasTable) return "Code and a table are shown on screen.";
    if (hasCodeBlock) return "Code details are shown on screen.";
    if (hasTable) return "Table details are shown on screen.";
    return "Details are shown on screen.";
  }

  const maxChars = Math.max(40, Math.min(VOICE_SUMMARY_MAX_CHARS, opts.maxChars ?? VOICE_SUMMARY_MAX_CHARS));
  const defaultMaxSentences = opts.verbosity === "quiet" ? 1 : 2;
  const maxSentences = Math.max(1, Math.min(2, opts.maxSentences ?? defaultMaxSentences));

  const sentences: string[] = [];
  for (const para of paragraphs) {
    const normalized = /[.!?]$/.test(para) ? para : `${para.replace(/[:;]+$/, "")}.`;
    sentences.push(...splitSpokenSentences(normalized));
  }
  if (sentences.length === 0) return "Details are shown on screen.";

  // Front-load the clearest blocker/failure/decision (or outcome) sentence when the lead is a generic preamble or heading.
  const ordered = [...sentences];
  const firstIsPreamble =
    PREAMBLE_SENTENCE_RE.test(ordered[0]) ||
    (ordered[0].length < 48 && !OUTCOME_OR_BLOCKER_RE.test(ordered[0]));
  if (ordered.length > 1 && firstIsPreamble) {
    const blockerIdx = ordered.findIndex((s, idx) => idx > 0 && BLOCKER_SIGNAL_RE.test(s));
    const signalIdx =
      blockerIdx > 0 ? blockerIdx : ordered.findIndex((s, idx) => idx > 0 && OUTCOME_OR_BLOCKER_RE.test(s));
    if (signalIdx > 0) {
      const [promoted] = ordered.splice(signalIdx, 1);
      ordered.unshift(promoted);
    }
  }

  return clampSpokenSummary(ordered.slice(0, maxSentences).join(" "), { maxChars, maxSentences });
}

/** Append a brief pull offer after a spoken summary unless the summary already includes one. */
export function appendSpokenPullOffer(
  summary: string,
  opts: { coalesced?: boolean } = {},
): string {
  const clean = summary.trim();
  if (!clean) return "";
  if (/(?:want me to read|hear the whole|read the whole|want the rundown)\b/i.test(clean)) {
    return clean;
  }
  const withPunct = /[.!?…]$/.test(clean) ? clean : `${clean}.`;
  const offer = opts.coalesced ? VOICE_PULL_OFFER_RUNDOWN : VOICE_PULL_OFFER_FULL;
  return `${withPunct} ${offer}`;
}

/** Max input length (chars) sent to POST /api/voice/summarize to stay well below the 32 KB body cap. */
export const VOICE_SUMMARIZE_CLIENT_MAX_CHARS = 12_000;
/** Time window (ms) after a spoken pull offer during which bare "read it" / "read that" acts as a pull command. */
export const VOICE_PULL_OFFER_WINDOW_MS = 60_000;
/** Max age (ms) for reusing a previously delivered rundown batch before empty rundowns pass through to the brain. */
export const VOICE_RUNDOWN_TTL_MS = 5 * 60_000;

export type VoicePullCommandKind = "read_full" | "rundown";

export type VoicePullCommandMatch =
  | { matched: false }
  | { matched: true; kind: VoicePullCommandKind };

const PULL_LEADING_AFFIRM_RE =
  /^(?:(?:yes|yeah|yep|yup|sure|ok|okay|alright|hey|please|can\s+you|could\s+you|would\s+you)(?:[\s,!?:;]+|$))+/i;
const PULL_TRAILING_POLITE_RE = /[\s,.;:!?]*(?:please)?[\s,.;:!?]*$/i;

const EXPLICIT_READ_FULL_COMMAND_RE =
  /^(?:read\s+(?:me\s+)?(?:the\s+)?(?:whole|full|entire)\s+(?:thing|message|reply|response|answer|update)|read\s+(?:all\s+of\s+it|the\s+rest|that\s+(?:back|aloud|out\s+loud)|it\s+(?:all|aloud|out\s+loud))|(?:hear|speak|say)\s+(?:the\s+)?(?:whole|full|entire)\s+(?:thing|message|reply|response)|read\s+aloud|read\s+out\s+loud)$/i;

const BARE_READ_PRONOUN_COMMAND_RE = /^read\s+(?:it|that)$/i;

const RUNDOWN_COMMAND_RE =
  /^(?:(?:give\s+me\s+|let(?:'s|\s+us)\s+hear\s+|what(?:'s|s|\s+is)\s+)?(?:the\s+)?(?:full\s+)?rundown|catch\s+me\s+up(?:\s+on\s+(?:the\s+)?(?:updates?|workers?|everything))?|what(?:'s|\s+is|\s+are)\s+(?:the\s+)?(?:queued\s+|pending\s+)?updates?|read\s+(?:me\s+)?(?:the\s+)?(?:queued\s+|pending\s+)?updates?)$/i;

/**
 * Deterministic pull-on-demand command matcher ("read the whole thing", "give me the rundown").
 * Bare pronoun phrases ("read it", "read that") only match when `opts.allowBarePronoun` is true
 * (within a short window after a spoken pull offer); bare affirmations and mixed prompts never match.
 */
export function matchVoicePullCommand(
  text: string,
  opts: { allowBarePronoun?: boolean } = {},
): VoicePullCommandMatch {
  const raw = String(text || "")
    .replace(/[\u2018\u2019]/g, "'")
    .trim();
  if (!raw) return { matched: false };

  const stripped = raw
    .replace(PULL_LEADING_AFFIRM_RE, "")
    .replace(PULL_TRAILING_POLITE_RE, "")
    .trim();
  if (!stripped) return { matched: false };

  if (EXPLICIT_READ_FULL_COMMAND_RE.test(stripped)) {
    return { matched: true, kind: "read_full" };
  }
  if (opts.allowBarePronoun && BARE_READ_PRONOUN_COMMAND_RE.test(stripped)) {
    return { matched: true, kind: "read_full" };
  }
  if (RUNDOWN_COMMAND_RE.test(stripped)) {
    return { matched: true, kind: "rundown" };
  }
  return { matched: false };
}

export const LIVE_TONE_PRESET_RULES: Record<VoiceTonePreset, string> = {
  default: "",
  concise: "Delivery tone: extra concise — keep spoken replies to one crisp sentence unless asked for more.",
  direct: "Delivery tone: direct — be blunt, matter-of-fact, and cut all filler or pleasantries.",
  conversational: "Delivery tone: conversational — speak warmly and naturally like chatting with a teammate.",
  detailed: "Delivery tone: detailed — give fuller, well-paced spoken explanations covering key details.",
};

/** Join all `type === "text"` parts of a UIMessage into a single markdown string. */
export function extractAssistantText(parts: Array<{ type: string; text?: string }> | undefined): string {
  if (!Array.isArray(parts)) return "";
  const texts: string[] = [];
  for (const part of parts) {
    if (part.type === "text" && typeof part.text === "string" && part.text) {
      texts.push(part.text);
    }
  }
  return texts.join("\n\n");
}

export type VoiceMode = "dictate" | "live";

export type VoiceDictateEngine = "streaming" | "batch";

export type VoiceLiveEngine = "realtime" | "gpt-live";

export const ALLOWED_SCREEN_SHARE_FPS = [0.2, 1, 2] as const;
export type VoiceScreenShareFps = (typeof ALLOWED_SCREEN_SHARE_FPS)[number];

export type VoiceCadence = "quick" | "normal" | "thoughtful" | "manual";

export type VoiceLiveSensitivity = "headset" | "speakerphone";

export type VoiceResponseStyle = "conversational" | "direct";

export type VoiceTonePreset = "default" | "concise" | "direct" | "conversational" | "detailed";

export const ALLOWED_VOICE_SPEECH_RATES = [
  0.75, 0.85, 1.0, 1.15, 1.25, 1.3, 1.4, 1.5, 1.75, 2.0,
] as const;
export type AllowedVoiceSpeechRate = (typeof ALLOWED_VOICE_SPEECH_RATES)[number];
/** OpenAI Realtime API caps session audio.output.speed at 1.5x. */
export const LIVE_REALTIME_MAX_SPEECH_RATE = 1.5;

export const ALLOWED_VOICE_TONE_PRESETS: ReadonlyArray<VoiceTonePreset> = [
  "default",
  "concise",
  "direct",
  "conversational",
  "detailed",
];

export const ALLOWED_VOICE_OVERRIDES = [
  "alloy",
  "ash",
  "ballad",
  "cedar",
  "coral",
  "echo",
  "marin",
  "sage",
  "shimmer",
  "verse",
] as const;

export const ALLOWED_GEMINI_TTS_VOICES = [
  "Aoede",
  "Charon",
  "Fenrir",
  "Kore",
  "Leda",
  "Orus",
  "Puck",
  "Zephyr",
  "Callirrhoe",
  "Alnilam",
] as const;

/** All verified prebuilt voices accepted by Gemini TTS models. */
export const GEMINI_TTS_PREBUILT_VOICES = [
  "Achernar",
  "Achird",
  "Algenib",
  "Algieba",
  "Alnilam",
  "Aoede",
  "Autonoe",
  "Callirrhoe",
  "Charon",
  "Despina",
  "Enceladus",
  "Erinome",
  "Fenrir",
  "Gacrux",
  "Iapetus",
  "Kore",
  "Laomedeia",
  "Leda",
  "Orus",
  "Puck",
  "Pulcherrima",
  "Rasalgethi",
  "Sadachbia",
  "Sadaltager",
  "Schedar",
  "Sulafat",
  "Umbriel",
  "Vindemiatrix",
  "Zephyr",
  "Zubenelgenubi",
] as const;

export const VOICE_PRESET_PREFIX = "preset:";
export const VOICE_PRESET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Documented OpenAI GPT-Live 1.2 output voices (default "marin"), including shared OpenAI voices so user picks persist cleanly. */
export const ALLOWED_GPT_LIVE_VOICES = [
  "marin",
  "cedar",
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "sage",
  "shimmer",
  "verse",
  "gleam",
  "meridian",
  "pearl",
  "quartz",
  "ripple",
  "halo",
  "vesper",
  "aabha",
  "willow",
  "stone",
  "beacon",
  "delta",
  "cinder",
] as const;
const ALLOWED_VOICE_OVERRIDE_SET = new Set<string>(ALLOWED_VOICE_OVERRIDES);
const ALLOWED_GPT_LIVE_VOICE_SET = new Set<string>(ALLOWED_GPT_LIVE_VOICES);
const ALLOWED_GEMINI_TTS_VOICE_BY_LOWER = new Map<string, string>(
  ALLOWED_GEMINI_TTS_VOICES.map((voice) => [voice.toLowerCase(), voice]),
);
const GEMINI_TTS_PREBUILT_BY_LOWER = new Map<string, string>(
  GEMINI_TTS_PREBUILT_VOICES.map((voice) => [voice.toLowerCase(), voice]),
);
const ALLOWED_VOICE_TONE_SET = new Set<string>(ALLOWED_VOICE_TONE_PRESETS);

export const VOICE_CUSTOM_STYLE_NOTE_MAX_CHARS = 160;
export const VOICE_OUTPUT_VOLUME_MIN = 0.2;
export const VOICE_OUTPUT_VOLUME_MAX = 1.0;

/** Clamp/snap a speech rate into the allowlisted discrete steps (0.75x through 2.0x). */
export function clampVoiceSpeechRate(rate: unknown): AllowedVoiceSpeechRate {
  const num = typeof rate === "number" ? rate : Number(rate);
  if (!Number.isFinite(num)) return 1.0;
  let best: AllowedVoiceSpeechRate = 1.0;
  let bestDist = Infinity;
  for (const candidate of ALLOWED_VOICE_SPEECH_RATES) {
    const dist = Math.abs(num - candidate);
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best;
}

/** Clamp a speech rate into OpenAI Realtime's supported output.speed ceiling (<= 1.5x). */
export function clampLiveRealtimeSpeechRate(rate: unknown): AllowedVoiceSpeechRate {
  const snapped = clampVoiceSpeechRate(rate);
  return snapped > LIVE_REALTIME_MAX_SPEECH_RATE ? LIVE_REALTIME_MAX_SPEECH_RATE : snapped;
}

/** Step speech rate slower, faster, or reset to normal within ALLOWED_VOICE_SPEECH_RATES. */
export function stepVoiceSpeechRate(
  current: number,
  delta: "slower" | "faster" | "normal",
): AllowedVoiceSpeechRate {
  if (delta === "normal") return 1.0;
  const snapped = clampVoiceSpeechRate(current);
  const idx = ALLOWED_VOICE_SPEECH_RATES.indexOf(snapped);
  if (delta === "slower") {
    return ALLOWED_VOICE_SPEECH_RATES[Math.max(0, idx - 1)];
  }
  return ALLOWED_VOICE_SPEECH_RATES[Math.min(ALLOWED_VOICE_SPEECH_RATES.length - 1, idx + 1)];
}

/** Clamp playback output volume cleanly to [0.2, 1.0]. */
export function clampVoiceOutputVolume(vol: unknown): number {
  const num = typeof vol === "number" ? vol : Number(vol);
  if (!Number.isFinite(num)) return 1.0;
  const clamped = Math.min(VOICE_OUTPUT_VOLUME_MAX, Math.max(VOICE_OUTPUT_VOLUME_MIN, num));
  return Math.round(clamped * 100) / 100;
}

/** Normalize an allowlisted OpenAI voice override name, returning null when unset or not allowlisted. */
export function normalizeVoiceOverride(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().toLowerCase();
  return clean && ALLOWED_VOICE_OVERRIDE_SET.has(clean) ? clean : null;
}

/** Normalize an allowlisted Gemini TTS voice override name into canonical casing, or null if not allowlisted. */
export function normalizeGeminiVoiceOverride(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().toLowerCase();
  return clean ? (ALLOWED_GEMINI_TTS_VOICE_BY_LOWER.get(clean) ?? null) : null;
}

/** Normalize any supported Gemini TTS prebuilt voice name into canonical casing, or null if unsupported. */
export function normalizeGeminiTtsVoice(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().toLowerCase();
  return clean ? (GEMINI_TTS_PREBUILT_BY_LOWER.get(clean) ?? null) : null;
}

/** Extract a safe custom voice preset slug from a `"preset:<id>"` selection, or null if invalid. */
export function parseVoicePresetId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith(VOICE_PRESET_PREFIX)) return null;
  const slug = trimmed.slice(VOICE_PRESET_PREFIX.length).trim().toLowerCase();
  return VOICE_PRESET_ID_RE.test(slug) ? slug : null;
}

/** Format a custom voice preset slug into its dropdown/preference value (`"preset:<id>"`). */
export function formatVoicePresetValue(presetId: string): string {
  return `${VOICE_PRESET_PREFIX}${presetId.trim().toLowerCase()}`;
}

/** Normalize a `"preset:<id>"` voice selection into canonical `"preset:<slug>"` form, or null if invalid. */
export function normalizeVoicePresetSelection(raw: unknown): string | null {
  const id = parseVoicePresetId(raw);
  return id ? formatVoicePresetValue(id) : null;
}

/** Normalize an allowlisted GPT-Live 1.2 voice override name, returning null when unset or not allowlisted. */
export function normalizeGptLiveVoiceOverride(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().toLowerCase();
  return clean && ALLOWED_GPT_LIVE_VOICE_SET.has(clean) ? clean : null;
}

/** Normalize a voice override across custom presets (`preset:<id>`), Gemini TTS (Dictate), OpenAI Realtime, and GPT-Live 1.2 allowlists. */
export function normalizeTtsVoiceOverride(raw: unknown): string | null {
  return (
    normalizeVoicePresetSelection(raw) ??
    normalizeGeminiVoiceOverride(raw) ??
    normalizeVoiceOverride(raw) ??
    normalizeGptLiveVoiceOverride(raw)
  );
}

/** Normalize the Live engine preference ("realtime" default, or opt-in "gpt-live"). */
export function normalizeVoiceLiveEngine(raw: unknown): VoiceLiveEngine {
  return raw === "gpt-live" ? "gpt-live" : "realtime";
}

/** Normalize screen-share frame rate to the allowlisted discrete options (0.2 | 1 | 2), defaulting to 1. */
export function normalizeScreenShareFps(raw: unknown): VoiceScreenShareFps {
  const num = typeof raw === "number" ? raw : Number(raw);
  if (num === 0.2 || num === 1 || num === 2) return num;
  return 1;
}

/** Normalize an allowlisted delivery tone preset, defaulting to "default". */
export function normalizeVoiceTonePreset(raw: unknown): VoiceTonePreset {
  if (typeof raw !== "string") return "default";
  const clean = raw.trim().toLowerCase();
  return ALLOWED_VOICE_TONE_SET.has(clean) ? (clean as VoiceTonePreset) : "default";
}

/** Sanitize a user-supplied delivery style note: single line, stripped of control/role-mimicry tokens, <= 160 chars. */
export function sanitizeVoiceCustomStyleNote(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\[[^\]]*(?:background|system|instruction|override)[^\]]*\]/gi, " ")
    .replace(/\b(?:system|assistant|developer|user)\s*:/gi, "")
    .replace(/\bignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?\b/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, VOICE_CUSTOM_STYLE_NOTE_MAX_CHARS);
}

export type VoiceVerbosity = "quiet" | "summary" | "full";
export type VoiceVerbosityPref = "auto" | VoiceVerbosity;

export const ALLOWED_VOICE_VERBOSITIES: ReadonlyArray<VoiceVerbosity> = [
  "quiet",
  "summary",
  "full",
];

export const ALLOWED_VOICE_VERBOSITY_PREFS: ReadonlyArray<VoiceVerbosityPref> = [
  "auto",
  "quiet",
  "summary",
  "full",
];

const ALLOWED_VOICE_VERBOSITY_SET = new Set<string>(ALLOWED_VOICE_VERBOSITIES);
const ALLOWED_VOICE_VERBOSITY_PREF_SET = new Set<string>(ALLOWED_VOICE_VERBOSITY_PREFS);

/** Normalize a concrete verbosity level, returning null when unset or invalid. */
export function normalizeVoiceVerbosity(raw: unknown): VoiceVerbosity | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().toLowerCase();
  return ALLOWED_VOICE_VERBOSITY_SET.has(clean) ? (clean as VoiceVerbosity) : null;
}

/** Normalize a persisted verbosity preference ("auto" | "quiet" | "summary" | "full"), defaulting to "auto". */
export function normalizeVoiceVerbosityPref(raw: unknown): VoiceVerbosityPref {
  if (typeof raw !== "string") return "auto";
  const clean = raw.trim().toLowerCase();
  return ALLOWED_VOICE_VERBOSITY_PREF_SET.has(clean) ? (clean as VoiceVerbosityPref) : "auto";
}

/**
 * Resolve the effective spoken verbosity for the active chat:
 * per-session override > explicit pref > chat-type default (Orchestrator -> quiet; Normal -> full in Dictate, summary in Live).
 */
export function resolveEffectiveVoiceVerbosity(opts: {
  pref?: VoiceVerbosityPref;
  sessionOverride?: VoiceVerbosity | null;
  isOrchestratorThread?: boolean;
  mode?: VoiceMode;
} = {}): VoiceVerbosity {
  const session = normalizeVoiceVerbosity(opts.sessionOverride);
  if (session) return session;
  const pref = normalizeVoiceVerbosity(opts.pref);
  if (pref) return pref;
  if (opts.isOrchestratorThread) return "quiet";
  return opts.mode === "live" ? "summary" : "full";
}

/** Step verbosity monotonically quieter ("briefer") or louder ("more_detail") across quiet < summary < full. */
export function stepVoiceVerbosity(
  current: VoiceVerbosity | VoiceVerbosityPref | undefined,
  delta: "briefer" | "more_detail" | "normal",
): VoiceVerbosity {
  if (delta === "normal") return "summary";
  const resolved: VoiceVerbosity = normalizeVoiceVerbosity(current) ?? "summary";
  const idx = ALLOWED_VOICE_VERBOSITIES.indexOf(resolved);
  if (delta === "briefer") {
    return ALLOWED_VOICE_VERBOSITIES[Math.max(0, idx - 1)];
  }
  return ALLOWED_VOICE_VERBOSITIES[Math.min(ALLOWED_VOICE_VERBOSITIES.length - 1, idx + 1)];
}

export type VoiceUpdatePriority = 0 | 1 | 2;

export type VoiceUpdateCategory =
  | "direct_reply"
  | "decision"
  | "worker_blocked"
  | "worker_failed"
  | "worker_completed"
  | "routine_chatter"
  | "heartbeat"
  | "general";

export type VoiceUpdateDelivery = "speak" | "coalesce" | "screen_only";

export type VoiceUpdateClassification = {
  priority: VoiceUpdatePriority;
  category: VoiceUpdateCategory;
  reason: string;
};

export const VOICE_QUIET_SETTLE_MS = 1_500;
export const VOICE_ORCHESTRATOR_HEADSUP_COOLDOWN_MS = 60_000;

const NEGATED_FAILURE_RE =
  /\b(?:0|zero|no)\s+(?:failed|failures?|errors?|blockers?)\b|\b(?:not\s+blocked|unblocked)\b/gi;
const URL_STRIP_RE = /https?:\/\/\S+/gi;
const DECISION_UPDATE_RE =
  /(?:new\s+decision\s+card|decision\s+card|decision\s+#\d+|waiting\s+(?:on|for)\s+(?:your|you)\b|needs?\s+(?:your\s+(?:decision|call|approval|input|review|help|ok|okay)|you\s+to\b)|filed\s+(?:a\s+)?(?:decision|action)\s+card|\bapprove\b)/i;
const USER_ASK_RE =
  /(?:\?|\blet\s+me\s+know\b|\bgo[- ]ahead\b|\bshould\s+i\b|\bdo\s+you\s+want\b|\bwould\s+you\s+like\b|\bquick\s+question\b|\bwaiting\s+(?:on|for)\s+(?:you|your)\b|\bneeds?\s+you\s+to\b|\b(?:can|could)\s+you\b|\bplease\s+(?:approve|confirm|pick|choose|log\s*in|sign\s*in|check|review)\b)/i;
const BLOCKED_UPDATE_RE =
  /(?:workers?\s+blocked|\bblocked\b(?:\s+on|\s*:|\s*[—-]|\s+at|\s+waiting|\b)|\bstuck\b|\bpermission(?:\s+prompt|\s+dialog|\s+error|\s+denied)?\b|\bstalled\b|\bneeds?\s+(?:a\s+look|attention|intervention|help)\b)/i;
const FAILED_UPDATE_RE =
  /(?:\b(?:failed|crashed|errored|timed\s+out|aborted|broken)\b|\b(?:build|tests?|ci|deploy)\s+failed\b|\berror\s*:\s*|\b(?:site|app|api|server|service|prod|production)\s+is\s+down\b|\b(?:is|went|are)\s+down\b|\boutage\b)/i;
const ROUTINE_CHATTER_RE =
  /(?:\bstill\s+(?:working|building|running|testing|capturing|checking|waiting|in\s+progress)\b|\bin\s+progress\b|\bcapturing\s+screenshots?\b|\bbuilding\s+now\b|\brunning\s+tests?\b|\bstarting\s+worker\b|\bspawned\s+(?:\d+\s+)?workers?\b|\bdispatched\s+(?:\d+\s+)?workers?\b|\bworkers?\s+(?:are\s+)?(?:still\s+)?running\b|\bworking\s+on\s+it\b|\bchecking\s+on\b|\bno\s+action\s+needed\b|\bnothing\s+(?:new\s+)?to\s+report\b|\ball\s+quiet\b|\bstanding\s+by\b)/i;
const WORKER_COMPLETED_RE =
  /(?:\b(?:completed|finished|done|shipped|merged|deployed|wrapped\s+up|ready\s+for\s+review)\b|\bpr\s+#?\d+\b|\bpull\s+request\b|\bworker\s+update\b|\bpassed\s+all\s+tests?\b|\ball\s+\d+\s+tests?\s+pass)/i;
const QUIET_HEARTBEAT_RE =
  /^(?:all\s+good\.?|heartbeat(?:\s*\([^)]*\))?\s*:?\s*(?:all\s+good|ok|no\s+issues|nothing\s+flagged)\.?|\[heartbeat\]\s+\d+\s+workers?\s+running\.?)$/i;

/**
 * Classify an incoming workspace or orchestrator update into attention priorities:
 * - Priority 0: direct replies, new Decision cards, questions/asks for the user, outages, and blocked/failed workers (always surface at next quiet gap).
 * - Priority 1: worker completed / PR merged / general unsolicited reply (heads-up in summary, coalesced/chime in quiet).
 * - Priority 2: routine intermediate worker chatter ("still building", "capturing screenshots") and heartbeats without any ask or blocker (screen-only in quiet & summary, spoken only in full).
 */
export function classifyVoiceUpdate(opts: {
  text: string;
  userInitiated?: boolean;
  isDecisionArrival?: boolean;
  triggerText?: string | null;
  isOrchestratorThread?: boolean;
}): VoiceUpdateClassification {
  if (opts.isDecisionArrival) {
    return { priority: 0, category: "decision", reason: "new decision card" };
  }
  if (opts.userInitiated) {
    return { priority: 0, category: "direct_reply", reason: "reply to user turn" };
  }

  const rawText = String(opts.text || "").trim();
  const trigger = String(opts.triggerText || "").trim();
  const scrubbedText = rawText.replace(NEGATED_FAILURE_RE, " ");
  const scrubbedTrigger = trigger.replace(NEGATED_FAILURE_RE, " ");
  const textWithoutUrls = scrubbedText.replace(URL_STRIP_RE, " ");

  // Routine quiet heartbeats stay screen-only unless they flag a blocker, outage, or ask.
  if (
    QUIET_HEARTBEAT_RE.test(rawText) ||
    (/^\[Heartbeat\]/i.test(trigger) && !/\b(?:flagged|needs a look|blocked|failed|stalled|stuck|down|outage)\b/i.test(`${scrubbedTrigger} ${scrubbedText}`))
  ) {
    return { priority: 2, category: "heartbeat", reason: "routine heartbeat" };
  }

  // Check decisions, user asks, blockers, failures, and outages strictly BEFORE routine chatter.
  if (DECISION_UPDATE_RE.test(scrubbedText) || DECISION_UPDATE_RE.test(scrubbedTrigger)) {
    return { priority: 0, category: "decision", reason: "decision needs input" };
  }

  if (
    BLOCKED_UPDATE_RE.test(scrubbedText) ||
    /\b(?:worker\s+blocked|workers\s+blocked|flagged|needs a look)\b/i.test(scrubbedTrigger)
  ) {
    return { priority: 0, category: "worker_blocked", reason: "worker blocked or needs attention" };
  }

  if (FAILED_UPDATE_RE.test(scrubbedText)) {
    return { priority: 0, category: "worker_failed", reason: "worker, check, or service failure" };
  }

  if (USER_ASK_RE.test(textWithoutUrls)) {
    return { priority: 0, category: "decision", reason: "asks user for input or go-ahead" };
  }

  const hasCompletedSignal = WORKER_COMPLETED_RE.test(rawText);
  if (ROUTINE_CHATTER_RE.test(rawText) && !hasCompletedSignal) {
    return { priority: 2, category: "routine_chatter", reason: "intermediate worker progress" };
  }

  if (hasCompletedSignal) {
    return { priority: 1, category: "worker_completed", reason: "worker completed or shipped" };
  }

  if (/^\[Heartbeat\]/i.test(rawText) || /\bheartbeat\b/i.test(rawText)) {
    return { priority: 2, category: "heartbeat", reason: "heartbeat update" };
  }

  return {
    priority: 1,
    category: opts.isOrchestratorThread ? "worker_completed" : "general",
    reason: opts.isOrchestratorThread ? "orchestrator update" : "unsolicited workspace reply",
  };
}

/** Map an update's priority + active verbosity tier to a spoken delivery policy. */
export function resolveVoiceUpdateDelivery(
  classification: Pick<VoiceUpdateClassification, "priority" | "category">,
  verbosity: VoiceVerbosity,
): VoiceUpdateDelivery {
  if (classification.priority === 0) return "speak";
  if (classification.priority === 2) {
    return verbosity === "full" ? "speak" : "screen_only";
  }
  // Priority 1: speak in full/summary; coalesce + cooldown-gate in quiet mode.
  return verbosity === "quiet" ? "coalesce" : "speak";
}

export type VoicePrefs = {
  mode: VoiceMode;
  dictateEngine: VoiceDictateEngine;
  liveEngine: VoiceLiveEngine;
  screenShareFps: VoiceScreenShareFps;
  cadence: VoiceCadence;
  liveSensitivity: VoiceLiveSensitivity;
  voiceBargeIn: boolean;
  responseStyle: VoiceResponseStyle;
  earcons: boolean;
  ambientMode: boolean;
  ambientWakeWord: string;
  voiceOverride: string | null;
  speechRate: number;
  tonePreset: VoiceTonePreset;
  verbosity: VoiceVerbosityPref;
  customStyleNote: string;
  outputVolume: number;
};

export const VOICE_PREFS_STORAGE_KEY = "fg:voice:prefs:v1";
export const AMBIENT_WAKE_WORD_MAX_CHARS = 32;

export const DEFAULT_VOICE_PREFS: VoicePrefs = {
  mode: "dictate",
  dictateEngine: "streaming",
  liveEngine: "realtime",
  screenShareFps: 1,
  cadence: "normal",
  liveSensitivity: "headset",
  voiceBargeIn: true,
  responseStyle: "conversational",
  earcons: true,
  ambientMode: false,
  ambientWakeWord: "",
  voiceOverride: null,
  speechRate: 1.0,
  tonePreset: "default",
  verbosity: "auto",
  customStyleNote: "",
  outputVolume: 1.0,
};

export const VOICE_CADENCE_SILENCE_MS: Record<VoiceCadence, number | null> = {
  quick: 1400,
  normal: 2200,
  thoughtful: 3500,
  manual: null,
};

export const LIVE_CADENCE_SILENCE_MS: Record<VoiceCadence, number | null> = {
  quick: 800,
  normal: 1400,
  thoughtful: 2500,
  manual: null,
};

export const LIVE_SENSITIVITY_CONFIG: Record<
  VoiceLiveSensitivity,
  { noiseReductionType: "near_field" | "far_field"; vadThreshold: number }
> = {
  headset: { noiseReductionType: "near_field", vadThreshold: 0.6 },
  speakerphone: { noiseReductionType: "far_field", vadThreshold: 0.72 },
};

export type LiveTurnDetectionConfig = {
  turn_detection:
    | {
        type: "server_vad";
        threshold: number;
        silence_duration_ms: number;
        create_response: false;
        interrupt_response: false;
      }
    | null;
  noise_reduction: {
    type: "near_field" | "far_field";
  };
};

/** Resolve OpenAI Realtime GA turn_detection & noise_reduction from shared cadence + mic sensitivity. */
export function resolveLiveTurnDetection(
  cadence?: VoiceCadence,
  sensitivity?: VoiceLiveSensitivity,
): LiveTurnDetectionConfig {
  const safeCadence: VoiceCadence =
    cadence === "quick" || cadence === "normal" || cadence === "thoughtful" || cadence === "manual"
      ? cadence
      : DEFAULT_VOICE_PREFS.cadence;
  const safeSensitivity: VoiceLiveSensitivity =
    sensitivity === "headset" || sensitivity === "speakerphone"
      ? sensitivity
      : DEFAULT_VOICE_PREFS.liveSensitivity;

  const { noiseReductionType, vadThreshold } = LIVE_SENSITIVITY_CONFIG[safeSensitivity];
  const silenceMs = LIVE_CADENCE_SILENCE_MS[safeCadence];

  return {
    turn_detection:
      silenceMs === null
        ? null
        : {
            type: "server_vad",
            threshold: vadThreshold,
            silence_duration_ms: silenceMs,
            create_response: false,
            interrupt_response: false,
          },
    noise_reduction: { type: noiseReductionType },
  };
}

/** Build an OpenAI Realtime GA `session.update` event for mid-call Live turn-detection / mic updates. */
export function buildLiveSessionUpdateEvent(
  cadence?: VoiceCadence,
  sensitivity?: VoiceLiveSensitivity,
  opts?: { silenceDurationMsOverride?: number | null },
): Record<string, unknown> {
  const { turn_detection, noise_reduction } = resolveLiveTurnDetection(cadence, sensitivity);
  const effectiveTurnDetection =
    turn_detection && typeof opts?.silenceDurationMsOverride === "number" && opts.silenceDurationMsOverride > 0
      ? { ...turn_detection, silence_duration_ms: Math.round(opts.silenceDurationMsOverride) }
      : turn_detection;
  return {
    type: "session.update",
    session: {
      type: "realtime",
      audio: {
        input: {
          turn_detection: effectiveTurnDetection,
          noise_reduction,
        },
      },
    },
  };
}

/** Build an OpenAI Realtime GA `session.update` event for between-turn voice output speed / full instructions updates. */
export function buildLiveOutputSessionUpdateEvent(opts: {
  speed?: number;
  instructions?: string;
}): Record<string, unknown> | null {
  const session: Record<string, unknown> = { type: "realtime" };
  let hasField = false;
  if (typeof opts.instructions === "string" && opts.instructions.trim()) {
    session.instructions = opts.instructions;
    hasField = true;
  }
  if (typeof opts.speed === "number" && Number.isFinite(opts.speed)) {
    session.audio = {
      output: {
        speed: clampLiveRealtimeSpeechRate(opts.speed),
      },
    };
    hasField = true;
  }
  if (!hasField) return null;
  return {
    type: "session.update",
    session,
  };
}

/** Mid-ramble pause threshold for zero-blackout background chunk transcription (null disables mid-turn chunking). */
export const VOICE_CADENCE_CHUNK_PAUSE_MS: Record<VoiceCadence, number | null> = {
  quick: null,
  normal: 1200,
  thoughtful: 1400,
  manual: 1200,
};

export const THINKING_ACK_DELAY_MS = 900;

export const THINKING_ACK_PHRASES = [
  "Got it. Let me think about that.",
  "Got it, let me check on that.",
  "On it, give me a second.",
  "Okay, let me take a look.",
] as const;

export function pickThinkingAckPhrase(index: number): string {
  const len = THINKING_ACK_PHRASES.length;
  return THINKING_ACK_PHRASES[((index % len) + len) % len];
}

/** Parse persisted voice preferences JSON with backwards-compatible per-field fallback to defaults. */
export function parseVoicePrefs(raw: string | null | undefined): VoicePrefs {
  if (!raw) return { ...DEFAULT_VOICE_PREFS };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ...DEFAULT_VOICE_PREFS };
    }
    const obj = parsed as Record<string, unknown>;
    const mode: VoiceMode =
      obj.mode === "dictate" || obj.mode === "live"
        ? obj.mode
        : DEFAULT_VOICE_PREFS.mode;
    const dictateEngine: VoiceDictateEngine =
      obj.dictateEngine === "streaming" || obj.dictateEngine === "batch"
        ? obj.dictateEngine
        : DEFAULT_VOICE_PREFS.dictateEngine;
    const liveEngine: VoiceLiveEngine = normalizeVoiceLiveEngine(obj.liveEngine);
    const screenShareFps: VoiceScreenShareFps = normalizeScreenShareFps(obj.screenShareFps);
    const cadence: VoiceCadence =
      obj.cadence === "quick" || obj.cadence === "normal" || obj.cadence === "thoughtful" || obj.cadence === "manual"
        ? obj.cadence
        : DEFAULT_VOICE_PREFS.cadence;
    const liveSensitivity: VoiceLiveSensitivity =
      obj.liveSensitivity === "headset" || obj.liveSensitivity === "speakerphone"
        ? obj.liveSensitivity
        : DEFAULT_VOICE_PREFS.liveSensitivity;
    const voiceBargeIn = typeof obj.voiceBargeIn === "boolean" ? obj.voiceBargeIn : DEFAULT_VOICE_PREFS.voiceBargeIn;
    const responseStyle: VoiceResponseStyle =
      obj.responseStyle === "conversational" || obj.responseStyle === "direct"
        ? obj.responseStyle
        : DEFAULT_VOICE_PREFS.responseStyle;
    const earcons = typeof obj.earcons === "boolean" ? obj.earcons : DEFAULT_VOICE_PREFS.earcons;
    const ambientMode = typeof obj.ambientMode === "boolean" ? obj.ambientMode : DEFAULT_VOICE_PREFS.ambientMode;
    const ambientWakeWord =
      typeof obj.ambientWakeWord === "string"
        ? obj.ambientWakeWord.trim().slice(0, AMBIENT_WAKE_WORD_MAX_CHARS)
        : DEFAULT_VOICE_PREFS.ambientWakeWord;
    const voiceOverride = normalizeTtsVoiceOverride(obj.voiceOverride);
    const speechRate =
      typeof obj.speechRate === "number" && Number.isFinite(obj.speechRate)
        ? clampVoiceSpeechRate(obj.speechRate)
        : DEFAULT_VOICE_PREFS.speechRate;
    const tonePreset = normalizeVoiceTonePreset(obj.tonePreset);
    const verbosity = normalizeVoiceVerbosityPref(obj.verbosity);
    const customStyleNote = sanitizeVoiceCustomStyleNote(obj.customStyleNote);
    const outputVolume =
      typeof obj.outputVolume === "number" && Number.isFinite(obj.outputVolume)
        ? clampVoiceOutputVolume(obj.outputVolume)
        : DEFAULT_VOICE_PREFS.outputVolume;
    return {
      mode,
      dictateEngine,
      liveEngine,
      screenShareFps,
      cadence,
      liveSensitivity,
      voiceBargeIn,
      responseStyle,
      earcons,
      ambientMode,
      ambientWakeWord,
      voiceOverride,
      speechRate,
      tonePreset,
      verbosity,
      customStyleNote,
      outputVolume,
    };
  } catch {
    return { ...DEFAULT_VOICE_PREFS };
  }
}

export type VoiceOutputCommandPatch = Partial<
  Pick<VoicePrefs, "speechRate" | "tonePreset" | "outputVolume" | "verbosity">
>;

export type VoiceOutputCommandMatch = {
  matched: boolean;
  pure: boolean;
  patch: VoiceOutputCommandPatch;
  remainingText: string;
  summary: string;
};

const TONE_LABELS: Record<VoiceTonePreset, string> = {
  default: "Default",
  concise: "Concise",
  direct: "Direct",
  conversational: "Conversational",
  detailed: "Detailed",
};

const VERBOSITY_LABELS: Record<VoiceVerbosityPref, string> = {
  auto: "Auto",
  quiet: "Quiet",
  summary: "Summary",
  full: "Full",
};

/** Format a compact human-readable label for a voice output pref patch (for dock toasts / chips). */
export function formatVoiceOutputSummary(
  patch: Partial<Pick<VoicePrefs, "voiceOverride" | "speechRate" | "tonePreset" | "verbosity" | "outputVolume">>,
  opts?: { customPresets?: ReadonlyArray<{ id: string; label: string }> },
): string {
  const parts: string[] = [];
  if (patch.voiceOverride) {
    const presetId = parseVoicePresetId(patch.voiceOverride);
    if (presetId) {
      const matched = opts?.customPresets?.find((preset) => preset.id === presetId);
      parts.push(
        matched?.label ||
          presetId
            .split(/[-_]+/)
            .filter(Boolean)
            .map((word) => word[0].toUpperCase() + word.slice(1))
            .join(" "),
      );
    } else {
      parts.push(patch.voiceOverride[0].toUpperCase() + patch.voiceOverride.slice(1));
    }
  }
  if (patch.speechRate !== undefined) {
    parts.push(`${patch.speechRate}×`);
  }
  if (patch.tonePreset !== undefined) {
    parts.push(TONE_LABELS[patch.tonePreset]);
  }
  if (patch.verbosity !== undefined) {
    parts.push(VERBOSITY_LABELS[patch.verbosity]);
  }
  if (patch.outputVolume !== undefined) {
    parts.push(`${Math.round(patch.outputVolume * 100)}%`);
  }
  return parts.length > 0 ? `Voice: ${parts.join(" · ")}` : "Voice updated";
}

type OutputCmdCurrent = Pick<VoicePrefs, "speechRate" | "tonePreset" | "outputVolume"> & {
  verbosity?: VoiceVerbosityPref;
};

type OutputCmdRule = {
  re: RegExp;
  apply: (cur: OutputCmdCurrent) => VoiceOutputCommandPatch;
};

const VOICE_OUTPUT_COMMAND_RULES: ReadonlyArray<OutputCmdRule> = [
  {
    re: /^(?:speak|talk|go)\s+(?:a\s+bit\s+|a\s+little\s+|much\s+)?slower\b|^slow\s+down\b/i,
    apply: (cur) => ({ speechRate: stepVoiceSpeechRate(cur.speechRate, "slower") }),
  },
  {
    re: /^(?:speak|talk|go)\s+(?:a\s+bit\s+|a\s+little\s+|much\s+)?faster\b|^speed\s+up\b/i,
    apply: (cur) => ({ speechRate: stepVoiceSpeechRate(cur.speechRate, "faster") }),
  },
  {
    re: /^(?:normal|reset|default)\s+speed\b|^(?:speak|talk)\s+(?:at\s+)?normal\s+speed\b/i,
    apply: () => ({ speechRate: 1.0 }),
  },
  {
    re: /^(?:go\s+quiet|quiet\s+mode|quiet\s+verbosity|blockers\s+only|only\s+blockers|just\s+blockers|only\s+tell\s+me\s+blockers|only\s+announce\s+blockers)\b/i,
    apply: () => ({ verbosity: "quiet" }),
  },
  {
    re: /^(?:be\s+(?:a\s+bit\s+|a\s+little\s+)?briefer|be\s+(?:a\s+bit\s+|a\s+little\s+)?less\s+verbose|less\s+verbose|less\s+detail|fewer\s+updates)\b/i,
    apply: (cur) => ({ verbosity: stepVoiceVerbosity(cur.verbosity, "briefer") }),
  },
  {
    re: /^(?:normal\s+verbosity|summary\s+mode|summary\s+verbosity|summaries\s+only|summarize\s+updates)\b/i,
    apply: () => ({ verbosity: "summary" }),
  },
  {
    re: /^(?:auto\s+verbosity|default\s+verbosity|reset\s+verbosity)\b/i,
    apply: () => ({ verbosity: "auto" }),
  },
  {
    re: /^(?:tell\s+me\s+everything|say\s+everything|full\s+verbosity|full\s+updates|full\s+detail|be\s+(?:a\s+bit\s+|a\s+little\s+)?more\s+verbose|more\s+verbose|give\s+me\s+more\s+detail)\b/i,
    apply: () => ({ verbosity: "full" }),
  },
  {
    re: /^(?:be\s+(?:more\s+)?concise|more\s+concise|concise\s+mode|shorter\s+answers?|keep\s+it\s+(?:short|brief|concise))\b/i,
    apply: () => ({ tonePreset: "concise" }),
  },
  {
    re: /^(?:be\s+(?:more\s+)?direct|more\s+direct|direct\s+mode)\b/i,
    apply: () => ({ tonePreset: "direct" }),
  },
  {
    re: /^(?:be\s+(?:more\s+)?conversational|more\s+conversational|conversational\s+mode)\b/i,
    apply: () => ({ tonePreset: "conversational" }),
  },
  {
    re: /^(?:be\s+(?:more\s+)?detailed|more\s+detailed|detailed\s+mode|read\s+full\s+replies)\b/i,
    apply: () => ({ tonePreset: "detailed" }),
  },
  {
    re: /^more\s+detail\b/i,
    apply: () => ({ tonePreset: "detailed", verbosity: "full" }),
  },
  {
    re: /^(?:default|normal|reset)\s+tone\b/i,
    apply: () => ({ tonePreset: "default" }),
  },
  {
    re: /^(?:(?:speak|talk)\s+)?(?:a\s+bit\s+|a\s+little\s+)?(?:quieter|softer)\b|^turn\s+(?:it|the\s+volume)\s+down\b|^lower\s+(?:the\s+)?volume\b/i,
    apply: (cur) => ({ outputVolume: clampVoiceOutputVolume(cur.outputVolume - 0.2) }),
  },
  {
    re: /^(?:(?:speak|talk)\s+)?(?:a\s+bit\s+|a\s+little\s+)?louder\b|^turn\s+(?:it|the\s+volume)\s+up\b|^raise\s+(?:the\s+)?volume\b/i,
    apply: (cur) => ({ outputVolume: clampVoiceOutputVolume(cur.outputVolume + 0.2) }),
  },
  {
    re: /^(?:normal|reset|full|default)\s+volume\b/i,
    apply: () => ({ outputVolume: 1.0 }),
  },
];

const LEADING_POLITE_RE =
  /^(?:(?:hey|ok|okay|alright|please|can\s+you|could\s+you|would\s+you)(?:[\s,!?:;]+|$))+/i;

/**
 * Deterministic pre-submit command matcher for Dictate mode.
 * Recognizes pure voice-output adjustments ("speak slower", "be more concise", "go quiet", "quieter")
 * and leading mixed turns ("be concise and summarize that PR") without false triggers mid-sentence.
 */
export function matchVoiceOutputCommand(
  text: string,
  current: OutputCmdCurrent = DEFAULT_VOICE_PREFS,
): VoiceOutputCommandMatch {
  const raw = String(text || "").trim();
  if (!raw) {
    return { matched: false, pure: false, patch: {}, remainingText: "", summary: "" };
  }

  let rest = raw.replace(LEADING_POLITE_RE, "").trim();
  const patch: VoiceOutputCommandPatch = {};
  const working: OutputCmdCurrent = { ...current };
  let matchedAny = false;

  // Allow chaining up to 2 leading voice-output adjustments ("speak slower and be more direct").
  for (let pass = 0; pass < 2; pass++) {
    let hitRule: OutputCmdRule | null = null;
    let hitMatch: RegExpExecArray | null = null;
    for (const rule of VOICE_OUTPUT_COMMAND_RULES) {
      const m = rule.re.exec(rest);
      if (m) {
        hitRule = rule;
        hitMatch = m;
        break;
      }
    }
    if (!hitRule || !hitMatch) break;

    const delta = hitRule.apply(working);
    Object.assign(patch, delta);
    Object.assign(working, delta);
    matchedAny = true;

    const afterCmd = rest.slice(hitMatch[0].length);
    const trailingPolite = afterCmd.replace(/^[\s,.;:!?]*(?:please)?[\s,.;:!?]*$/i, "");
    if (!trailingPolite) {
      rest = "";
      break;
    }

    // Require an explicit separator (comma, semicolon, period, or "and"/"then") before another command or prompt.
    const sepMatch = afterCmd.match(/^(?:[\s,;:.!?]+(?:and|then)\b[\s,;:.!?]*|[\s]*[,;:.!?]+[\s]+|\s+(?:and|then)\s+)/i);
    if (!sepMatch) {
      // Unseparated continuation (e.g. "slower builds are annoying"): abort match so we never hijack real prompts.
      return { matched: false, pure: false, patch: {}, remainingText: "", summary: "" };
    }
    rest = afterCmd.slice(sepMatch[0].length).replace(/^(?:please[\s,]+)+/i, "").trim();
    if (!rest) break;
  }

  if (!matchedAny) {
    return { matched: false, pure: false, patch: {}, remainingText: "", summary: "" };
  }

  const remainingText = rest.replace(/^[\s,.;:!?]+/, "").trim();
  const pure = remainingText.length === 0;
  return {
    matched: true,
    pure,
    patch,
    remainingText,
    summary: formatVoiceOutputSummary(patch),
  };
}

export const AMBIENT_FOLLOW_UP_WINDOW_MS = 20_000;
/** Max trailing silence before committing a clip in Ambient wake watch while speaking, so stop/wake interrupts promptly. */
export const AMBIENT_SPEAKING_WATCH_MAX_SILENCE_MS = 650;
/** Shorter voiced-duration threshold while speaking so crisp one-word "stop" clips aren't discarded as clicks. */
export const AMBIENT_SPEAKING_WATCH_MIN_SPEECH_MS = 120;
/** Cap active capture while speaking so continuous TTS bleed or game audio still commits stop/wake clips promptly. */
export const AMBIENT_SPEAKING_WATCH_MAX_TURN_MS = 6_000;
/** Tighter pre-roll while speaking so opening syllables survive without pulling 1.5s of prior TTS into the clip. */
export const AMBIENT_SPEAKING_WATCH_PRE_ROLL_MS = 500;

const AMBIENT_STOPWORD_NAMES = new Set([
  "the", "and", "for", "are", "but", "not", "you", "all", "can", "her", "was", "one",
  "our", "out", "day", "get", "has", "him", "his", "how", "man", "new", "now", "old",
  "see", "two", "way", "who", "boy", "did", "its", "let", "put", "say", "she", "too",
  "use", "hey", "bot", "set", "yes", "yep", "nah", "off", "run", "try", "ask", "well",
  "just", "that", "this", "with", "from", "they", "have", "what", "when", "will",
  "your", "okay", "sure", "yeah", "cool", "nice", "good", "chat", "help", "user",
]);

const WAKE_WORD_ALIASES: Record<string, ReadonlyArray<string>> = {
  flint: ["flynt", "flinn"],
  roxie: ["roxy"],
};

// Borderline STT homophones / plural / possessive forms that only wake at sentence start with an explicit greeting.
const GREETING_WAKE_WORD_ALIASES: Record<string, ReadonlyArray<string>> = {
  flint: ["flynn", "flints", "clint", "flin", "flyn", "flint's", "flint\u2019s"],
};

function escapeWakeRegex(token: string): string {
  return token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractAmbientWakeToken(agentName?: string): string {
  const first = String(agentName || "").trim().toLowerCase().split(/\s+/)[0] || "";
  const cleaned = first.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
  if (!/^[a-z]{3,}$/.test(cleaned)) return "";
  return cleaned;
}

/** True when `agentName`'s first word is a safe, non-stopword wake token (>= 3 ASCII letters). */
export function isAmbientAgentNameSupported(agentName?: string): boolean {
  const token = extractAmbientWakeToken(agentName);
  return token.length >= 3 && !AMBIENT_STOPWORD_NAMES.has(token);
}

/** Displayable first-word wake label for UI copy (preserves original casing). */
export function getAmbientWakeDisplayName(agentName?: string): string {
  const first = String(agentName || "").trim().split(/\s+/)[0] || "";
  const cleaned = first.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, "");
  return cleaned || "Assistant";
}

function normalizeCustomWakeWords(raw?: string): string[] | null {
  const trimmed = String(raw || "").trim().slice(0, AMBIENT_WAKE_WORD_MAX_CHARS);
  if (!trimmed) return null;
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length === 0 || parts.length > 3) return null;
  const words: string[] = [];
  let totalLetters = 0;
  for (const part of parts) {
    const cleaned = part.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, "");
    if (!/^[a-zA-Z]+$/.test(cleaned)) return null;
    words.push(cleaned);
    totalLetters += cleaned.length;
  }
  if (totalLetters < 3) return null;
  if (words.length === 1 && AMBIENT_STOPWORD_NAMES.has(words[0].toLowerCase())) {
    return null;
  }
  return words;
}

/** True when a non-empty custom wake word failed validation and fell back to auto/disabled. */
export function isCustomAmbientWakeWordInvalid(customWakeWord?: string): boolean {
  const trimmed = String(customWakeWord || "").trim();
  if (!trimmed) return false;
  return normalizeCustomWakeWords(trimmed) === null;
}

/**
 * Resolve the effective Ambient wake phrase: returns a valid 1-to-3-word custom wake phrase
 * (>= 3 ASCII letters, not a single common stopword), or falls back to the active agent's
 * first word if supported via `isAmbientAgentNameSupported`.
 */
export function resolveAmbientWakePhrase(customWakeWord?: string, agentName?: string): string | null {
  const customWords = normalizeCustomWakeWords(customWakeWord);
  if (customWords) {
    return customWords.join(" ");
  }
  if (isAmbientAgentNameSupported(agentName)) {
    return getAmbientWakeDisplayName(agentName);
  }
  return null;
}

export type WakeWordMatch = {
  matched: boolean;
  bareWake: boolean;
  strippedText: string;
};

/** How long played TTS text stays eligible as a mic echo source after playback starts or ends. */
export const TTS_ECHO_WINDOW_MS = 6_000;
const TTS_ECHO_MIN_CONTENT_WORDS = 3;

const TTS_ECHO_STOPWORDS = new Set([
  "the", "and", "for", "you", "your", "are", "was", "but", "not", "with", "this", "that", "its", "it's",
  "have", "has", "had", "can", "will", "just", "now", "too", "then", "than", "into", "from", "what",
]);

function ttsEchoTokens(text: string): string[] {
  return String(text || "")
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^\p{L}\p{N}'\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/** True when a mic transcript is mostly words the agent just spoke (its own TTS leaking into the mic). */
export function isLikelyTtsEcho(transcript: string, recentTtsTexts: readonly string[], minOverlap = 0.85): boolean {
  if (recentTtsTexts.length === 0) return false;
  const words = ttsEchoTokens(transcript);
  if (words.length === 0) return false;
  const spoken = new Set(recentTtsTexts.flatMap((t) => ttsEchoTokens(t)));
  if (spoken.size === 0) return false;
  // Real echoes are long; short replies like "stop the deploy" are too easy to confuse with the agent's question.
  const content = words.filter((w) => w.length >= 3 && !TTS_ECHO_STOPWORDS.has(w));
  if (content.length < TTS_ECHO_MIN_CONTENT_WORDS) return false;
  const shared = content.filter((w) => spoken.has(w)).length;
  return shared / content.length >= minOverlap;
}

/** True when any recent TTS text already mentions the active wake phrase (or one of its aliases). */
export function hasWakePhraseInTexts(texts: readonly string[], wakePhrase?: string): boolean {
  const words = normalizeCustomWakeWords(wakePhrase);
  if (!words || texts.length === 0) return false;
  if (words.length === 1) {
    const canonical = words[0].toLowerCase();
    const tokenSet = new Set([
      canonical,
      ...(WAKE_WORD_ALIASES[canonical] ?? []),
      ...(GREETING_WAKE_WORD_ALIASES[canonical] ?? []),
    ]);
    for (const text of texts) {
      for (const token of ttsEchoTokens(text)) {
        if (tokenSet.has(token)) return true;
      }
    }
    return false;
  }
  const phrase = words.map((w) => w.toLowerCase()).join(" ");
  for (const text of texts) {
    const joined = ttsEchoTokens(text).join(" ");
    if (
      joined === phrase ||
      joined.startsWith(`${phrase} `) ||
      joined.endsWith(` ${phrase}`) ||
      joined.includes(` ${phrase} `)
    ) {
      return true;
    }
  }
  return false;
}

const AMBIENT_SPEECH_STOP_EDGE_PUNCT_RE = /^[\s.,!?;:'"“”‘’()[\]-]+|[\s.,!?;:'"“”‘’()[\]-]+$/g;
const AMBIENT_SPEECH_STOP_RE =
  /^(?:(?:hey|ok|okay|alright|all\s+right|please|no|wait|hold\s+on|yo)(?:[\s,!?:;]+))?(?:stop(?:[\s,!?:;]+stop){1,2}|stop(?:\s+(?:talking|reading(?:\s+that)?|speaking|it))?|you\s+can\s+stop(?:\s+(?:talking|reading|speaking|now))?|(?:that['’]?s|thats)\s+enough|be\s+quiet|quiet|shut\s+up|hush|shush|cancel\s+speech)(?:[\s,!?:;]+please)?$/i;

const BLEED_STOP_BLOCKED_PREV_WORDS = new Set([
  "don't", "dont", "didn't", "didnt", "can't", "cant", "won't", "wont",
  "wouldn't", "couldn't", "shouldn't", "never", "not", "to", "a", "an", "the",
  "my", "your", "his", "her", "our", "their", "will", "would", "should", "could",
  "did", "do", "does",
]);

function stripTrailingWakeVocative(clean: string, wakePhrase?: string | null): string | null {
  const words = normalizeCustomWakeWords(wakePhrase ?? undefined);
  if (!words) return null;
  let pattern: string;
  if (words.length === 1) {
    const canonical = words[0].toLowerCase();
    const candidates = [
      canonical,
      ...(WAKE_WORD_ALIASES[canonical] ?? []),
      ...(GREETING_WAKE_WORD_ALIASES[canonical] ?? []),
    ]
      .sort((a, b) => b.length - a.length)
      .map(escapeWakeRegex);
    pattern = `(?:hey\\s+)?(?:${candidates.join("|")})`;
  } else {
    pattern = words.map((w) => escapeWakeRegex(w.toLowerCase())).join("[\\s,!?:;]+");
  }
  const re = new RegExp(`(?:[\\s,!?:;\\u2014\\u2013-]+)${pattern}(?:[\\s,!?:;]+please)?$`, "i");
  const m = re.exec(clean);
  if (!m) return null;
  const head = clean.slice(0, m.index).replace(AMBIENT_SPEECH_STOP_EDGE_PUNCT_RE, "").trim();
  return head || null;
}

function matchAmbientSpeechStopDetail(
  text: string,
  opts?: { wakePhrase?: string | null },
): { matched: boolean; hasWakeWord: boolean } {
  const clean = String(text || "")
    .replace(AMBIENT_SPEECH_STOP_EDGE_PUNCT_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return { matched: false, hasWakeWord: false };
  if (AMBIENT_SPEECH_STOP_RE.test(clean)) return { matched: true, hasWakeWord: false };
  if (opts?.wakePhrase) {
    const withoutVocative = stripTrailingWakeVocative(clean, opts.wakePhrase);
    if (withoutVocative && AMBIENT_SPEECH_STOP_RE.test(withoutVocative)) {
      return { matched: true, hasWakeWord: true };
    }
    const wake = matchWakeWord(clean, opts.wakePhrase);
    if (wake.matched && !wake.bareWake) {
      const stripped = wake.strippedText
        .replace(AMBIENT_SPEECH_STOP_EDGE_PUNCT_RE, "")
        .replace(/\s+/g, " ")
        .trim();
      if (stripped && AMBIENT_SPEECH_STOP_RE.test(stripped)) {
        return { matched: true, hasWakeWord: true };
      }
    }
  }
  return { matched: false, hasWakeWord: false };
}

/**
 * True when an utterance is a short, unambiguous speech-stop command ("stop", "stop talking",
 * "be quiet", "okay stop", "stop, Flint", etc.). Anchored at both ends so longer background
 * sentences never match.
 */
export function matchAmbientSpeechStop(text: string, opts?: { wakePhrase?: string | null }): boolean {
  return matchAmbientSpeechStopDetail(text, opts).matched;
}

function matchesStandaloneTtsClause(text: string, recentTtsTexts: readonly string[]): boolean {
  const norm = ttsEchoTokens(text).join(" ");
  if (!norm || recentTtsTexts.length === 0) return false;
  for (const tts of recentTtsTexts) {
    for (const sentence of String(tts || "").split(/[.!?;:\n]+/)) {
      if (ttsEchoTokens(sentence).join(" ") === norm) return true;
      for (const clause of sentence.split(/(?:,\s+|[\u2014\u2013]+)/)) {
        if (ttsEchoTokens(clause).join(" ") === norm) return true;
      }
    }
  }
  return false;
}

function startsWithContiguousTtsRun(
  bleedTokens: readonly string[],
  recentTtsTexts: readonly string[],
  minRun = 3,
): boolean {
  if (bleedTokens.length < minRun) return false;
  for (const tts of recentTtsTexts) {
    const ttsTokens = ttsEchoTokens(tts);
    if (ttsTokens.length < minRun) continue;
    for (let j = 0; j <= ttsTokens.length - minRun; j++) {
      let k = 0;
      while (k < minRun && bleedTokens[k] === ttsTokens[j + k]) {
        k += 1;
      }
      if (k === minRun) return true;
    }
  }
  return false;
}

const STOP_FILLER_TOKENS = new Set([
  "hey", "ok", "okay", "alright", "all", "right", "please", "no", "wait", "hold", "on", "yo",
  "you", "can", "it", "that", "that's", "thats", "be", "now",
]);

function isStopPhraseAbsentFromTts(
  stopPart: string,
  spokenTokens: ReadonlySet<string>,
  spokenJoined: ReadonlyArray<string>,
): boolean {
  const tokens = ttsEchoTokens(stopPart);
  if (tokens.length === 0) return false;
  if (tokens.length === 1) {
    return !spokenTokens.has(tokens[0]);
  }
  const phrase = tokens.join(" ");
  for (const joined of spokenJoined) {
    if (
      joined === phrase ||
      joined.startsWith(`${phrase} `) ||
      joined.endsWith(` ${phrase}`) ||
      joined.includes(` ${phrase} `)
    ) {
      return false;
    }
  }
  const coreTokens = tokens.filter((t) => !STOP_FILLER_TOKENS.has(t));
  if (coreTokens.length === 0) return false;
  return coreTokens.some((t) => !spokenTokens.has(t));
}

function isLikelyBleedFragment(bleedPart: string, spokenTokens: ReadonlySet<string>): boolean {
  const tokens = ttsEchoTokens(bleedPart);
  if (tokens.length === 0) return false;
  let matched = 0;
  let hasContentMatch = false;
  for (const tok of tokens) {
    if (spokenTokens.has(tok)) {
      matched += 1;
      if (tok.length >= 3 && !TTS_ECHO_STOPWORDS.has(tok) && !BLEED_STOP_BLOCKED_PREV_WORDS.has(tok)) {
        hasContentMatch = true;
      }
    }
  }
  if (!hasContentMatch) return false;
  if (tokens.length <= 2) return matched === tokens.length;
  return matched / tokens.length >= 0.75;
}

/**
 * True when an utterance is a clean speech-stop command OR a speech-stop command preceded/followed
 * by TTS echo bleed from `recentTtsTexts` (while rejecting TTS self-echoes that already contain
 * the stop phrase and rejecting unaddressed room chatter).
 */
export function matchAmbientSpeechStopWithTtsBleed(
  text: string,
  recentTtsTexts: readonly string[],
  opts?: { wakePhrase?: string | null; allowLeadingStopBleed?: boolean },
): boolean {
  const direct = matchAmbientSpeechStopDetail(text, opts);
  if (direct.matched) {
    // Require a wake word if recent TTS itself spoke the same standalone stop sentence/clause.
    if (!direct.hasWakeWord && matchesStandaloneTtsClause(text, recentTtsTexts)) {
      return false;
    }
    return true;
  }
  if (recentTtsTexts.length === 0) return false;

  const trimmed = String(text || "").trim();
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length < 2) return false;

  const spokenJoined = recentTtsTexts.map((t) => ttsEchoTokens(t).join(" ")).filter(Boolean);
  const spokenTokens = new Set(recentTtsTexts.flatMap((t) => ttsEchoTokens(t)));
  if (spokenTokens.size === 0) return false;

  const maxStopWords = Math.min(6, words.length - 1);

  // Check trailing stop command after TTS bleed (e.g., "all three modules. Stop." or "three modules, stop talking").
  for (let k = maxStopWords; k >= 1; k--) {
    const bleedPart = words.slice(0, words.length - k).join(" ");
    const stopPart = words.slice(words.length - k).join(" ");
    if (!matchAmbientSpeechStop(stopPart, opts)) continue;
    const hasSentenceBreak = /[.!?]["')\]]*$/.test(bleedPart);
    if (!hasSentenceBreak) {
      const bleedTokens = ttsEchoTokens(bleedPart);
      const prevToken = bleedTokens[bleedTokens.length - 1] ?? "";
      if (BLEED_STOP_BLOCKED_PREV_WORDS.has(prevToken)) continue;
    }
    if (!isStopPhraseAbsentFromTts(stopPart, spokenTokens, spokenJoined)) continue;
    if (isLikelyBleedFragment(bleedPart, spokenTokens)) return true;
  }

  // Check leading stop command followed by a sentence break and an opening 3+ token contiguous TTS bleed run
  // (e.g., "Stop. The tests passed across all three modules."), never swallowing corrections like "Stop. Don't use the staging server.".
  if (opts?.allowLeadingStopBleed !== false) {
    for (let k = maxStopWords; k >= 1; k--) {
      const stopPart = words.slice(0, k).join(" ");
      const bleedPart = words.slice(k).join(" ");
      if (!/[.!?]["')\]]*$/.test(stopPart)) continue;
      if (!matchAmbientSpeechStop(stopPart, opts)) continue;
      const bleedTokens = ttsEchoTokens(bleedPart);
      if (!startsWithContiguousTtsRun(bleedTokens, recentTtsTexts, 3)) continue;
      if (!isStopPhraseAbsentFromTts(stopPart, spokenTokens, spokenJoined)) continue;
      if (isLikelyBleedFragment(bleedPart, spokenTokens)) return true;
    }
  }

  return false;
}

const LIVE_AMBIENT_PAUSE_RE =
  /^(?:(?:hey|ok|okay|alright|all\s+right|no|wait|hold\s+on|please|thanks|thank\s+you)(?:[\s,!?:;]+)){0,2}(?:pause(?:\s+(?:live|voice|listening|mode))?|(?:(?:go(?:\s+back)?|back|switch|return|enter|into)\s+(?:to\s+|into\s+)?)?stand\s*by(?:\s+mode)?|go(?:\s+back)?\s+to\s+sleep|sleep\s+mode|that(?:'?s|\s+is)\s+(?:all|it))(?:[\s,!?:;]+(?:for\s+now|please|thanks|thank\s+you)){0,2}$/i;

/**
 * True when an utterance in Ambient Live mode is an explicit standalone pause/standby command
 * ("pause", "standby", "go to standby", "back to standby", "go back to standby", "that's all",
 * "that's it", "go to sleep", optionally wake-prefixed or wake-suffixed). Rejects questions
 * ending in "?" and lone "sleep", and anchors at both ends so contextual sentences never false-trigger.
 */
export function matchLiveAmbientPauseCommand(text: string, wakePhrase?: string): boolean {
  const raw = String(text || "").trim();
  if (!raw || /\?\s*$/.test(raw)) return false;
  const clean = raw
    .replace(/[\u2018\u2019]/g, "'")
    .replace(AMBIENT_SPEECH_STOP_EDGE_PUNCT_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return false;
  if (LIVE_AMBIENT_PAUSE_RE.test(clean)) return true;

  if (wakePhrase) {
    const withoutTrailingWake = stripTrailingWakeVocative(clean, wakePhrase);
    if (withoutTrailingWake && LIVE_AMBIENT_PAUSE_RE.test(withoutTrailingWake)) {
      return true;
    }

    const wake = matchWakeWord(clean, wakePhrase);
    if (wake.matched && !wake.bareWake && wake.strippedText) {
      const strippedClean = wake.strippedText
        .replace(/[\u2018\u2019]/g, "'")
        .replace(AMBIENT_SPEECH_STOP_EDGE_PUNCT_RE, "")
        .replace(/\s+/g, " ")
        .trim();
      if (strippedClean && LIVE_AMBIENT_PAUSE_RE.test(strippedClean)) {
        return true;
      }
    }
  }

  return false;
}

const WAKE_SENTENCE_BOUNDARY = `(?:^|[.!?]+["')\\]]*\\s+)["'(\\[\\s]*`;
const WAKE_CLAUSE_BOUNDARY = `(?:[,;]+["')\\]]*\\s+|[\\u2014\\u2013]+["')\\]]*\\s*|\\s+-\\s+)["'(\\[\\s]*`;
const WAKE_GREETING_SEP = `(?:[,!?:;.\\u2014\\u2013\\-]*\\s+|[,!?:;\\u2014\\u2013]+\\s*)`;
const WAKE_SENTENCE_GREETINGS = `(?:hey|hi|yo|okay|ok|hello|alright|all\\s+right|um|uh)`;
const WAKE_EXPLICIT_GREETINGS = `(?:hey|okay|ok|yo)`;
const WAKE_TRAILING_BOUNDARY = `(?=$|[\\s,!?:;.\\u2014\\u2013)\\]"]|-(?:\\s|$))(?:[\\s,!?:;.\\u2014\\u2013)\\]"]+|-(?:\\s+|$))*`;

/**
 * Match a single-word wake name (bare or greeted at sentence start, or explicitly greeted after a
 * clause boundary such as `,`, `;`, `—`, `–`, or ` - `) or a 2-to-3-word custom wake phrase at
 * sentence start.
 */
export function matchWakeWord(text: string, wakePhrase?: string): WakeWordMatch {
  const raw = String(text || "").trim();
  if (!raw || !wakePhrase) {
    return { matched: false, bareWake: false, strippedText: "" };
  }

  const words = normalizeCustomWakeWords(wakePhrase);
  if (!words) {
    return { matched: false, bareWake: false, strippedText: "" };
  }

  let wakeRe: RegExp;
  if (words.length === 1) {
    const canonical = words[0].toLowerCase();
    const primaryCandidates = [canonical, ...(WAKE_WORD_ALIASES[canonical] ?? [])]
      .sort((a, b) => b.length - a.length)
      .map(escapeWakeRegex);
    const greetingOnlyCandidates = (GREETING_WAKE_WORD_ALIASES[canonical] ?? [])
      .slice()
      .sort((a, b) => b.length - a.length)
      .map(escapeWakeRegex);
    const primaryPattern = primaryCandidates.join("|");
    const branches = [
      // Sentence-start canonical name or high-confidence alias (optional greeting/filler).
      `${WAKE_SENTENCE_BOUNDARY}(?:${WAKE_SENTENCE_GREETINGS}${WAKE_GREETING_SEP})?(?:${primaryPattern})`,
      // Clause-boundary explicit greeting restricted to canonical name + main aliases only.
      `${WAKE_CLAUSE_BOUNDARY}${WAKE_EXPLICIT_GREETINGS}${WAKE_GREETING_SEP}(?:${primaryPattern})`,
    ];
    if (greetingOnlyCandidates.length > 0) {
      // Borderline homophones/possessives require sentence start + explicit greeting with space (never "Okay, Flint's ...").
      branches.push(
        `${WAKE_SENTENCE_BOUNDARY}${WAKE_EXPLICIT_GREETINGS}\\s+(?:${greetingOnlyCandidates.join("|")})`,
      );
    }
    wakeRe = new RegExp(`(?:${branches.map((b) => `(?:${b})`).join("|")})${WAKE_TRAILING_BOUNDARY}`, "i");
  } else {
    const corePattern = words
      .map((w) => escapeWakeRegex(w.toLowerCase()))
      .join("(?:[,!?:;\\u2014\\u2013\\-]*\\s+|[,!?:;\\u2014\\u2013]+\\s*)");
    wakeRe = new RegExp(`${WAKE_SENTENCE_BOUNDARY}${corePattern}${WAKE_TRAILING_BOUNDARY}`, "i");
  }

  const match = wakeRe.exec(raw);
  if (!match) {
    return { matched: false, bareWake: false, strippedText: "" };
  }

  const rest = raw.slice(match.index + match[0].length).trim();
  if (!rest || !/[\p{L}\p{N}]/u.test(rest)) {
    return { matched: true, bareWake: true, strippedText: "" };
  }
  return { matched: true, bareWake: false, strippedText: rest };
}

type HotkeyTargetLike = {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
  parentElement?: HotkeyTargetLike | null;
} | null;

export type AmbientWakeHotkeyEvent = {
  key: string;
  code?: string;
  altKey: boolean;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
  target?: unknown;
};

function isEditableOrDialogElement(el: HotkeyTargetLike): boolean {
  let cur: HotkeyTargetLike = el;
  while (cur) {
    const tag = typeof cur.tagName === "string" ? cur.tagName.toLowerCase() : "";
    if (tag === "input" || tag === "textarea" || tag === "select") return true;
    if (cur.isContentEditable) return true;
    const ce = cur.getAttribute?.("contenteditable");
    if (ce !== null && ce !== undefined && ce.toLowerCase() !== "false") return true;
    const role = cur.getAttribute?.("role");
    if (role && role.toLowerCase() === "dialog") return true;
    if (typeof cur.closest === "function") {
      if (cur.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="dialog"]')) {
        return true;
      }
      return false;
    }
    cur = cur.parentElement ?? null;
  }
  return false;
}

/** True when a keydown event is an unblocked `Alt+Shift+V` ambient wake/standby or speech-stop hotkey. */
export function shouldHandleAmbientWakeHotkey(
  e: AmbientWakeHotkeyEvent,
  activeElement?: unknown,
): boolean {
  if (e.defaultPrevented || e.repeat) return false;
  if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return false;
  const isV = e.code === "KeyV" || String(e.key || "").toLowerCase() === "v";
  if (!isV) return false;
  if (isEditableOrDialogElement((e.target ?? null) as HotkeyTargetLike)) return false;
  if (isEditableOrDialogElement((activeElement ?? null) as HotkeyTargetLike)) return false;
  return true;
}

/** True when a keydown event is an unblocked `Alt+Shift+M` mute/unmute hotkey. */
export function shouldHandleVoiceMuteHotkey(
  e: AmbientWakeHotkeyEvent,
  activeElement?: unknown,
): boolean {
  if (e.defaultPrevented || e.repeat) return false;
  if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return false;
  const isM = e.code === "KeyM" || String(e.key || "").toLowerCase() === "m";
  if (!isM) return false;
  if (isEditableOrDialogElement((e.target ?? null) as HotkeyTargetLike)) return false;
  if (isEditableOrDialogElement((activeElement ?? null) as HotkeyTargetLike)) return false;
  return true;
}

export type VoiceEarconKind =
  | "ready"
  | "sent"
  | "chunk"
  | "paused"
  | "sleep"
  | "stopped"
  | "update"
  | "error";

/**
 * Play a synthesized Web Audio earcon through an already-unlocked AudioContext.
 * Connects to `opts.destination` (shared gain/compressor bus) when provided, else `ctx.destination`.
 * Returns true if scheduled, false if disabled or unsupported (never throws).
 */
export function playVoiceEarcon(
  ctx: AudioContext | null | undefined,
  kind: VoiceEarconKind,
  opts: { enabled?: boolean; destination?: AudioNode | null } = {},
): boolean {
  if (opts.enabled === false) return false;
  if (!ctx || ctx.state !== "running") return false;
  if (typeof ctx.createOscillator !== "function" || typeof ctx.createGain !== "function") return false;

  try {
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const dest = opts.destination ?? ctx.destination;
    osc.type = kind === "stopped" ? "triangle" : "sine";

    let duration = 0.08;
    if (kind === "ready") {
      osc.frequency.setValueAtTime(520, now);
      osc.frequency.exponentialRampToValueAtTime(740, now + 0.065);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.11, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.08);
      duration = 0.085;
    } else if (kind === "sent") {
      osc.frequency.setValueAtTime(600, now);
      osc.frequency.exponentialRampToValueAtTime(880, now + 0.055);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.11, now + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.07);
      duration = 0.075;
    } else if (kind === "chunk") {
      osc.frequency.setValueAtTime(640, now);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.085, now + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.042);
      duration = 0.048;
    } else if (kind === "sleep") {
      // Gentle descending two-tone contour signaling standby sleep.
      osc.frequency.setValueAtTime(520, now);
      osc.frequency.setValueAtTime(360, now + 0.065);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.1, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.14);
      duration = 0.145;
    } else if (kind === "stopped") {
      // Crisp low-mid muted thud confirming speech stop / barge-in.
      osc.frequency.setValueAtTime(260, now);
      osc.frequency.exponentialRampToValueAtTime(140, now + 0.055);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.12, now + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.065);
      duration = 0.07;
    } else if (kind === "update") {
      // Soft rising double-chime for pending background updates.
      osc.frequency.setValueAtTime(660, now);
      osc.frequency.setValueAtTime(880, now + 0.075);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.1, now + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.015, now + 0.068);
      gain.gain.linearRampToValueAtTime(0.105, now + 0.085);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.15);
      duration = 0.155;
    } else if (kind === "error") {
      // Soft descending minor third for errors / drops.
      osc.frequency.setValueAtTime(440, now);
      osc.frequency.setValueAtTime(370, now + 0.06);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.11, now + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.13);
      duration = 0.135;
    } else {
      // paused / muted
      osc.frequency.setValueAtTime(540, now);
      osc.frequency.exponentialRampToValueAtTime(390, now + 0.065);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.1, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.075);
      duration = 0.08;
    }

    osc.connect(gain);
    gain.connect(dest);
    osc.start(now);
    osc.stop(now + duration);
    osc.onended = () => {
      try { osc.disconnect(); } catch { /* noop */ }
      try { gain.disconnect(); } catch { /* noop */ }
    };
    return true;
  } catch {
    return false;
  }
}

/** Join two verbatim transcript segments without rewriting or summarizing. */
export function appendDraftSegment(existing: string, segment: string): string {
  const cleanExisting = existing.trim();
  const cleanSegment = segment.trim();
  if (!cleanSegment) return cleanExisting;
  if (!cleanExisting) return cleanSegment;
  return `${cleanExisting} ${cleanSegment}`;
}

export type VoiceDraftSlot = {
  id: number;
  text: string | null;
  done: boolean;
};

export type VoiceDraftState = {
  nextId: number;
  slots: VoiceDraftSlot[];
};

export function createVoiceDraftState(initialText = ""): VoiceDraftState {
  const trimmed = initialText.trim();
  if (!trimmed) return { nextId: 1, slots: [] };
  return { nextId: 2, slots: [{ id: 1, text: trimmed, done: true }] };
}

/** Reserve an ordered slot for an in-flight background segment transcription. */
export function reserveDraftSlot(state: VoiceDraftState): { next: VoiceDraftState; slotId: number } {
  const slotId = state.nextId;
  return {
    slotId,
    next: {
      nextId: slotId + 1,
      slots: [...state.slots, { id: slotId, text: null, done: false }],
    },
  };
}

/** Store the verbatim result for a reserved draft slot regardless of network completion order. */
export function resolveDraftSlot(state: VoiceDraftState, slotId: number, text: string): VoiceDraftState {
  return {
    nextId: state.nextId,
    slots: state.slots.map((slot) => (slot.id === slotId ? { ...slot, text: text.trim(), done: true } : slot)),
  };
}

/** Build the ordered verbatim draft string from all resolved slots. */
export function buildDraftText(state: VoiceDraftState): string {
  let out = "";
  for (const slot of state.slots) {
    if (slot.done && slot.text) {
      out = appendDraftSegment(out, slot.text);
    }
  }
  return out;
}

/** True when any reserved segment transcription is still in flight. */
export function hasPendingDraftSlots(state: VoiceDraftState): boolean {
  return state.slots.some((slot) => !slot.done);
}

export type VadConfig = {
  /** RMS level (0..1) above which audio counts as speech. */
  speechThreshold: number;
  /** Minimum speech duration before silence can auto-commit a turn. */
  minSpeechMs: number;
  /** Trailing silence duration after speech that triggers auto-commit, or null for manual send only. */
  silenceCommitMs: number | null;
  /** Shorter silence pause duration for chunked-on-pause background transcription, or null to disable. */
  chunkPauseMs?: number | null;
  /** Hard active-speech duration cap measured from speechStartedAt so continuous noise can't record forever. */
  maxTurnMs: number;
  /** Enforce maxTurnMs even in manual cadence (used by the MediaRecorder fallback so clips can't grow into a 413). */
  enforceMaxTurnInManual?: boolean;
  /** Max silent idle recorder duration before recycling the MediaRecorder fallback (unused in AudioWorklet ring mode). */
  idleRolloverMs?: number;
};

export const DEFAULT_VAD_CONFIG: VadConfig = {
  speechThreshold: 0.032,
  minSpeechMs: 260,
  silenceCommitMs: 2200,
  chunkPauseMs: 1200,
  maxTurnMs: 300_000,
  idleRolloverMs: 45_000,
};

/** Resolve an effective VAD config from the user's cadence preference. */
export function resolveVadConfig(
  prefs: Pick<VoicePrefs, "cadence">,
  overrides?: Partial<VadConfig>,
): VadConfig {
  const silenceCommitMs = Object.prototype.hasOwnProperty.call(VOICE_CADENCE_SILENCE_MS, prefs.cadence)
    ? VOICE_CADENCE_SILENCE_MS[prefs.cadence]
    : DEFAULT_VAD_CONFIG.silenceCommitMs;
  const chunkPauseMs = Object.prototype.hasOwnProperty.call(VOICE_CADENCE_CHUNK_PAUSE_MS, prefs.cadence)
    ? VOICE_CADENCE_CHUNK_PAUSE_MS[prefs.cadence]
    : DEFAULT_VAD_CONFIG.chunkPauseMs;
  return {
    ...DEFAULT_VAD_CONFIG,
    silenceCommitMs,
    chunkPauseMs,
    ...overrides,
  };
}

export type VadState = {
  startedAt: number;
  speechStartedAt: number | null;
  lastSpeechAt: number | null;
  speechDetected: boolean;
  lastChunkedSpeechAt: number | null;
};

export function createVadState(nowMs: number): VadState {
  return {
    startedAt: nowMs,
    speechStartedAt: null,
    lastSpeechAt: null,
    speechDetected: false,
    lastChunkedSpeechAt: null,
  };
}

/** Advance RMS voice-activity detection by one sample and report whether to commit, chunk, or recycle the silent clip. */
export function stepVad(
  state: VadState,
  rms: number,
  nowMs: number,
  config: VadConfig = DEFAULT_VAD_CONFIG,
): { next: VadState; shouldCommit: boolean; shouldChunk: boolean; shouldRollover: boolean } {
  const loud = rms >= config.speechThreshold;
  let { speechStartedAt, lastSpeechAt, speechDetected } = state;
  let lastChunkedSpeechAt = state.lastChunkedSpeechAt;

  if (loud) {
    if (speechStartedAt === null) speechStartedAt = nowMs;
    lastSpeechAt = nowMs;
    if (!speechDetected && nowMs - speechStartedAt >= config.minSpeechMs) {
      speechDetected = true;
    }
  } else if (!speechDetected && speechStartedAt !== null && lastSpeechAt !== null && nowMs - lastSpeechAt > 300) {
    // Brief transient click that never reached minSpeechMs — reset candidate.
    speechStartedAt = null;
    lastSpeechAt = null;
  }

  const next: VadState = {
    startedAt: state.startedAt,
    speechStartedAt,
    lastSpeechAt,
    speechDetected,
    lastChunkedSpeechAt,
  };

  if (speechDetected) {
    if (config.silenceCommitMs !== null && lastSpeechAt !== null && nowMs - lastSpeechAt >= config.silenceCommitMs) {
      return { next, shouldCommit: true, shouldChunk: false, shouldRollover: false };
    }
    // In manual cadence on AudioWorklet, background chunking handles long rambles; enforce maxTurnMs on MediaRecorder fallback.
    if (
      (config.silenceCommitMs !== null || config.enforceMaxTurnInManual) &&
      speechStartedAt !== null &&
      nowMs - speechStartedAt >= config.maxTurnMs
    ) {
      return { next, shouldCommit: true, shouldChunk: false, shouldRollover: false };
    }
    const chunkPauseMs = config.chunkPauseMs;
    if (
      chunkPauseMs != null &&
      chunkPauseMs > 0 &&
      lastSpeechAt !== null &&
      lastChunkedSpeechAt !== lastSpeechAt &&
      nowMs - lastSpeechAt >= chunkPauseMs &&
      (config.silenceCommitMs === null || chunkPauseMs < config.silenceCommitMs)
    ) {
      lastChunkedSpeechAt = lastSpeechAt;
      return {
        next: { ...next, lastChunkedSpeechAt },
        shouldCommit: false,
        shouldChunk: true,
        shouldRollover: false,
      };
    }
    return { next, shouldCommit: false, shouldChunk: false, shouldRollover: false };
  }

  // Recycle silent recorder clips after idleRolloverMs (skip in manual cadence so quiet speech isn't silently discarded).
  const rolloverMs = config.idleRolloverMs;
  if (
    config.silenceCommitMs !== null &&
    speechStartedAt === null &&
    rolloverMs != null &&
    rolloverMs > 0 &&
    nowMs - state.startedAt >= rolloverMs
  ) {
    return { next, shouldCommit: false, shouldChunk: false, shouldRollover: true };
  }

  return { next, shouldCommit: false, shouldChunk: false, shouldRollover: false };
}

export type BargeInVadConfig = {
  /** Initial playback grace window during which mic RMS is ignored so speaker onset doesn't self-trigger. */
  graceMs: number;
  /** Higher RMS threshold required to interrupt active TTS playback. */
  speechThreshold: number;
  /** Sustained speech duration required before firing barge-in. */
  sustainedMs: number;
  /** Maximum brief dip duration tolerated without resetting the sustained counter. */
  maxDipMs: number;
};

export const DEFAULT_BARGE_IN_VAD_CONFIG: BargeInVadConfig = {
  graceMs: 250,
  speechThreshold: 0.065,
  sustainedMs: 350,
  maxDipMs: 120,
};

/** How long after a touch or scroll ends that voice barge-in stays off, so finger noise on the mic can't stop playback. */
export const BARGE_IN_GESTURE_HOLD_MS = 600;

export type GestureHoldState = {
  touching: boolean;
  lastGestureAt: number | null;
};

/** True while a touch is down or within the hold window after the last touch or scroll. */
export function isGestureHoldActive(
  state: GestureHoldState,
  nowMs: number,
  holdMs: number = BARGE_IN_GESTURE_HOLD_MS,
): boolean {
  if (state.touching) return true;
  return state.lastGestureAt !== null && nowMs - state.lastGestureAt < holdMs;
}

export type BargeInVadState = {
  startedAt: number;
  loudStartedAt: number | null;
  lastLoudAt: number | null;
};

export function createBargeInVadState(nowMs: number): BargeInVadState {
  return {
    startedAt: nowMs,
    loudStartedAt: null,
    lastLoudAt: null,
  };
}

/** Advance voice-activated barge-in detection during TTS playback. */
export function stepBargeInVad(
  state: BargeInVadState,
  rms: number,
  nowMs: number,
  config: BargeInVadConfig = DEFAULT_BARGE_IN_VAD_CONFIG,
): { next: BargeInVadState; shouldBargeIn: boolean } {
  if (nowMs - state.startedAt < config.graceMs) {
    return {
      next: { startedAt: state.startedAt, loudStartedAt: null, lastLoudAt: null },
      shouldBargeIn: false,
    };
  }

  const loud = rms >= config.speechThreshold;
  let { loudStartedAt, lastLoudAt } = state;

  if (loud) {
    if (loudStartedAt === null || (lastLoudAt !== null && nowMs - lastLoudAt > config.maxDipMs)) {
      loudStartedAt = nowMs;
    }
    lastLoudAt = nowMs;
    return {
      next: { startedAt: state.startedAt, loudStartedAt, lastLoudAt },
      shouldBargeIn: nowMs - loudStartedAt >= config.sustainedMs,
    };
  }

  if (lastLoudAt !== null && nowMs - lastLoudAt > config.maxDipMs) {
    loudStartedAt = null;
    lastLoudAt = null;
  }

  return {
    next: { startedAt: state.startedAt, loudStartedAt, lastLoudAt },
    shouldBargeIn: false,
  };
}

/** Decide whether a voice barge-in should also abort the active LLM generation turn. */
export function planBargeIn(opts: {
  isChatActive: boolean;
  skipStopGeneration?: boolean;
  isWorkspaceSession?: boolean;
  voiceState?: string;
}): {
  stopGeneration: boolean;
} {
  if (opts.skipStopGeneration) return { stopGeneration: false };
  // In workspace sessions, stopping speech silences TTS without sending Escape into an active multi-tool turn.
  if (opts.isWorkspaceSession && opts.voiceState === "speaking") return { stopGeneration: false };
  return { stopGeneration: opts.isChatActive };
}

/** Per-reply TTS failure latch: once synthesis fails for a generation, skip further chunks for that same reply. */
export function shouldQueueTtsForGen(currentGen: number, failedGen: number | null): boolean {
  return failedGen === null || failedGen !== currentGen;
}

export type VoiceAssistantMessage = {
  id: string;
  text: string;
  /** True when a subsequent transcript item (e.g. a tool call) already follows this bubble, so its trailing sentence can flush immediately. */
  complete?: boolean;
};

export type SessionTranscriptItemLike = {
  id: string;
  role: string;
  text: string;
  from?: string | null;
};

/** Extract normalized assistant messages from plain-chat UIMessages. */
export function extractPlainChatAssistantMessages(
  messages: ReadonlyArray<{ id: string; role: string; parts?: Array<{ type: string; text?: string }> }>,
): VoiceAssistantMessage[] {
  const out: VoiceAssistantMessage[] = [];
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    out.push({ id: m.id, text: extractAssistantText(m.parts), complete: false });
  }
  return out;
}

/**
 * Extract speakable assistant bubbles from a workspace session transcript.
 * Non-assistant rows (user, tool, system), app-injected items, and excluded IDs
 * (such as folded reminder dismissals) are never spoken. Bubbles already followed
 * by a later item (tool call, next assistant turn, etc.) are marked `complete`.
 */
export function extractSessionAssistantMessages(
  items: ReadonlyArray<SessionTranscriptItemLike>,
  opts: {
    excludeIds?: ReadonlySet<string>;
    isAppMessage?: (item: SessionTranscriptItemLike) => boolean;
  } = {},
): VoiceAssistantMessage[] {
  const out: VoiceAssistantMessage[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.role !== "assistant") continue;
    if (opts.excludeIds?.has(it.id)) continue;
    if (opts.isAppMessage?.(it)) continue;
    out.push({
      id: it.id,
      text: it.text || "",
      complete: i < items.length - 1,
    });
  }
  return out;
}

export type VoiceListeningBaseline = {
  baselineIds: Set<string>;
  baselineTexts: string[];
};

export type TrackedSpokenItem = {
  id: string;
  text: string;
  offset: number;
};

export type VoiceReplyTracker = {
  baselineIds: Set<string>;
  baselineTexts: string[];
  nudgeTailId: string | null;
  spokenOffsets: Map<string, number>;
  spokenHistory: TrackedSpokenItem[];
  sawTurnStart: boolean;
};

/** Snapshot existing assistant bubbles as a baseline for idle listening or reply tracking. */
export function createListeningBaseline(
  assistantMessages: ReadonlyArray<VoiceAssistantMessage>,
): VoiceListeningBaseline {
  const baselineIds = new Set<string>();
  const baselineTexts: string[] = [];
  for (const m of assistantMessages) {
    baselineIds.add(m.id);
    baselineTexts.push(m.text);
  }
  return { baselineIds, baselineTexts };
}

/** Create a reply tracker initialized from an existing pre-wake listening baseline. */
export function createReplyTrackerFromBaseline(
  baseline: VoiceListeningBaseline,
  opts: { sawTurnStart?: boolean } = {},
): VoiceReplyTracker {
  return {
    baselineIds: new Set(baseline.baselineIds),
    baselineTexts: [...baseline.baselineTexts],
    nudgeTailId: null,
    spokenOffsets: new Map(),
    spokenHistory: [],
    sawTurnStart: !!opts.sawTurnStart,
  };
}

/** Snapshot existing assistant items as baseline before awaiting a new reply turn. */
export function createReplyTracker(
  assistantMessages: ReadonlyArray<VoiceAssistantMessage>,
  opts: { sawTurnStart?: boolean } = {},
): VoiceReplyTracker {
  return createReplyTrackerFromBaseline(createListeningBaseline(assistantMessages), opts);
}

/**
 * Snapshot reply-tracking state when nudging/steering an active turn.
 * If an assistant bubble is at the active tail (ignoring optimistic `nudge-*` bubbles),
 * unlocks it at its current length so post-nudge prose AND any subsequent assistant bubbles speak.
 */
export function createNudgeReplyTracker(
  assistantMessages: ReadonlyArray<VoiceAssistantMessage>,
  opts: { isChatActive: boolean; tailIsAssistant: boolean },
): VoiceReplyTracker {
  const tail = opts.isChatActive && opts.tailIsAssistant && assistantMessages.length > 0
    ? assistantMessages[assistantMessages.length - 1]
    : null;
  const baselineIds = new Set<string>();
  const baselineTexts: string[] = [];
  const spokenOffsets = new Map<string, number>();
  const spokenHistory: TrackedSpokenItem[] = [];

  for (const m of assistantMessages) {
    if (tail && m.id === tail.id) {
      spokenOffsets.set(m.id, m.text.length);
      spokenHistory.push({ id: m.id, text: m.text, offset: m.text.length });
    } else {
      baselineIds.add(m.id);
      baselineTexts.push(m.text);
    }
  }

  return {
    baselineIds,
    baselineTexts,
    nudgeTailId: tail ? tail.id : null,
    spokenOffsets,
    spokenHistory,
    sawTurnStart: opts.isChatActive,
  };
}

/** True when the effective tail of plain-chat messages (ignoring trailing optimistic `nudge-*` items) is an assistant reply. */
export function isPlainChatTailAssistant(
  messages: ReadonlyArray<{ id: string; role: string }>,
): boolean {
  let idx = messages.length - 1;
  while (idx >= 0 && messages[idx].role === "user" && messages[idx].id.startsWith("nudge-")) {
    idx -= 1;
  }
  return idx >= 0 && messages[idx].role === "assistant";
}

function findLastBaselineIndex(
  assistantMessages: ReadonlyArray<VoiceAssistantMessage>,
  baselineIds: ReadonlySet<string>,
): number {
  for (let i = assistantMessages.length - 1; i >= 0; i--) {
    if (baselineIds.has(assistantMessages[i].id)) return i;
  }
  return -1;
}

/**
 * Find the last baseline index in `assistantMessages`, reconciling rewritten IDs
 * in-order by text when a transcript reset replaces every baseline ID.
 */
function reconcileBaselineIndex(
  assistantMessages: ReadonlyArray<VoiceAssistantMessage>,
  baselineIds: Set<string>,
  baselineTexts: ReadonlyArray<string>,
): number {
  let lastBaselineIdx = findLastBaselineIndex(assistantMessages, baselineIds);

  // Reconcile baseline IDs if a transcript reset rewrote every baseline item's ID.
  if (baselineIds.size > 0 && lastBaselineIdx === -1 && baselineTexts.length > 0) {
    let bCursor = 0;
    for (let i = 0; i < assistantMessages.length; i++) {
      const m = assistantMessages[i];
      const norm = m.text.trim();
      let found = -1;
      for (let j = bCursor; j < baselineTexts.length; j++) {
        if (baselineTexts[j].trim() === norm) {
          found = j;
          break;
        }
      }
      if (found === -1) {
        if (lastBaselineIdx !== -1) break;
        continue;
      }
      // Mark the matched item (and any earlier prepended rows before the first match) as baseline.
      if (lastBaselineIdx === -1) {
        for (let k = 0; k <= i; k++) baselineIds.add(assistantMessages[k].id);
      } else {
        baselineIds.add(m.id);
      }
      lastBaselineIdx = i;
      bCursor = found + 1;
    }
  }

  return lastBaselineIdx;
}

/**
 * Reconcile a continuously maintained listening baseline against the latest assistant list.
 * Absorbs prepended history (Load earlier) and text-matched ID rewrites (loadTail reset)
 * without swallowing genuinely new assistant bubbles appended at the tail.
 */
export function reconcileListeningBaseline(
  baseline: VoiceListeningBaseline,
  assistantMessages: ReadonlyArray<VoiceAssistantMessage>,
): {
  reconciled: VoiceListeningBaseline;
  newTail: VoiceAssistantMessage[];
  hasSpeakableNewTail: boolean;
} {
  if (assistantMessages.length === 0) {
    return {
      reconciled: { baselineIds: new Set(), baselineTexts: [] },
      newTail: [],
      hasSpeakableNewTail: false,
    };
  }

  const baselineIds = new Set(baseline.baselineIds);
  const lastBaselineIdx = reconcileBaselineIndex(assistantMessages, baselineIds, baseline.baselineTexts);
  const prefix = lastBaselineIdx >= 0 ? assistantMessages.slice(0, lastBaselineIdx + 1) : [];
  const newTail = assistantMessages.slice(lastBaselineIdx + 1);

  const syncedIds = new Set(baselineIds);
  const syncedTexts: string[] = [];
  if (prefix.length > 0) {
    for (const m of prefix) {
      syncedIds.add(m.id);
      syncedTexts.push(m.text);
    }
  } else {
    syncedTexts.push(...baseline.baselineTexts);
  }

  const hasSpeakableNewTail = newTail.some((m) => stripMarkdownForSpeech(m.text).length > 0);
  return {
    reconciled: { baselineIds: syncedIds, baselineTexts: syncedTexts },
    newTail,
    hasSpeakableNewTail,
  };
}

export type UnsolicitedWakePlan =
  | {
      action: "none";
      nextSuppressed: boolean;
      nextBaseline: VoiceListeningBaseline | null;
      /** Speakable unsolicited message IDs held until the user finishes speaking/settling or cooldown passes. */
      deferredIds?: string[];
      deferReason?: "user_active" | "quiet_settle" | "cooldown";
      /** Recommended delay (ms) before re-evaluating a time-gated deferral. */
      retryAfterMs?: number;
    }
  | {
      action: "arm";
      reason: "working_wake" | "tail_bubble";
      trackerBaseline: VoiceListeningBaseline;
      nextSuppressed: false;
      nextBaseline: VoiceListeningBaseline;
      /** Highest priority (0 | 1 | 2) among the speakable bubbles being armed (tail_bubble only). */
      highestPriority?: VoiceUpdatePriority;
    };

/**
 * Decide whether an idle listening workspace Voice Mode session should auto-arm TTS
 * for an unsolicited wake (async worker update, resolved decision, or another client's turn).
 * Protects active user speech, drafts, and a post-speech quiet-settle grace window, and filters
 * routine orchestrator chatter under quiet/summary verbosity tiers.
 */
export function planUnsolicitedWake(opts: {
  isWorkspaceSession: boolean;
  voiceState: string;
  awaitingReply: boolean;
  transcribingOrSubmitting: boolean;
  heardSpeech: boolean;
  /** True as soon as speech onset crosses threshold (prevents discarding openings during the first 260ms). */
  speechCandidate?: boolean;
  /** True when the user has an accumulated or paused ramble draft waiting to be sent. */
  hasDraft?: boolean;
  /** Timestamp when user microphone speech last stopped (without submitting), for quiet-settle protection. */
  lastUserSpeechAtMs?: number | null;
  /** Current clock timestamp in ms (defaults to Date.now()). */
  nowMs?: number;
  /** Post-speech quiet-settle grace window in ms (defaults to VOICE_QUIET_SETTLE_MS = 1500ms). */
  quietSettleMs?: number;
  /** True when the active thread is an orchestrator thread. */
  isOrchestratorThread?: boolean;
  /** Effective spoken verbosity for triage filtering (defaults to "full" when omitted). */
  verbosity?: VoiceVerbosity;
  /** Timestamp of the last unsolicited heads-up spoken in quiet mode (for orchestrator burst cooldown). */
  lastHeadsUpAtMs?: number | null;
  /** Orchestrator quiet-mode heads-up cooldown in ms (defaults to VOICE_ORCHESTRATOR_HEADSUP_COOLDOWN_MS = 60s). */
  headsUpCooldownMs?: number;
  isBlocked: boolean;
  transcriptReady: boolean;
  suppressed: boolean;
  prevIsChatActive: boolean;
  isChatActive: boolean;
  isTurnPending: boolean;
  baseline: VoiceListeningBaseline | null;
  assistantMessages: ReadonlyArray<VoiceAssistantMessage>;
}): UnsolicitedWakePlan {
  if (!opts.isWorkspaceSession) {
    return { action: "none", nextSuppressed: false, nextBaseline: opts.baseline };
  }

  if (opts.isBlocked) {
    return { action: "none", nextSuppressed: false, nextBaseline: opts.baseline };
  }

  if (!opts.transcriptReady) {
    return { action: "none", nextSuppressed: opts.suppressed, nextBaseline: null };
  }

  // First hydrated render after start/re-entry: seed baseline without treating history as a wake.
  if (opts.baseline === null) {
    const seeded = createListeningBaseline(opts.assistantMessages);
    const nextSuppressed = opts.suppressed && (opts.isChatActive || opts.isTurnPending);
    return { action: "none", nextSuppressed, nextBaseline: seeded };
  }

  // Stay silent through a suppressed turn (Stop speaking mid-turn or started voice mid-turn),
  // then clear suppression and re-snapshot the baseline once the turn settles to idle.
  if (opts.suppressed) {
    if (!opts.isChatActive && !opts.isTurnPending) {
      return {
        action: "none",
        nextSuppressed: false,
        nextBaseline: createListeningBaseline(opts.assistantMessages),
      };
    }
    return { action: "none", nextSuppressed: true, nextBaseline: opts.baseline };
  }

  const verbosity: VoiceVerbosity = opts.verbosity ?? "full";
  const isOrch = Boolean(opts.isOrchestratorThread);
  const nowMs = opts.nowMs ?? Date.now();
  const quietSettleMs = Math.max(0, opts.quietSettleMs ?? VOICE_QUIET_SETTLE_MS);
  const headsUpCooldownMs = Math.max(0, opts.headsUpCooldownMs ?? VOICE_ORCHESTRATOR_HEADSUP_COOLDOWN_MS);

  const { reconciled, newTail } = reconcileListeningBaseline(opts.baseline, opts.assistantMessages);

  // Triage new tail bubbles against the active verbosity tier.
  const screenOnlyIds = new Set<string>();
  const speakableTail: Array<{ msg: VoiceAssistantMessage; priority: VoiceUpdatePriority }> = [];
  for (const m of newTail) {
    if (stripMarkdownForSpeech(m.text).length === 0) {
      screenOnlyIds.add(m.id);
      continue;
    }
    const cls = classifyVoiceUpdate({
      text: m.text,
      userInitiated: false,
      isOrchestratorThread: isOrch,
    });
    const delivery = resolveVoiceUpdateDelivery(cls, verbosity);
    if (delivery === "screen_only") {
      screenOnlyIds.add(m.id);
    } else {
      speakableTail.push({ msg: m, priority: cls.priority });
    }
  }

  const speakableIds = speakableTail.map((entry) => entry.msg.id);
  const highestPriority: VoiceUpdatePriority | undefined =
    speakableTail.length > 0
      ? (Math.min(...speakableTail.map((entry) => entry.priority)) as VoiceUpdatePriority)
      : undefined;

  const userActive = Boolean(
    opts.awaitingReply ||
      opts.voiceState !== "listening" ||
      opts.transcribingOrSubmitting ||
      opts.heardSpeech ||
      opts.speechCandidate ||
      opts.hasDraft,
  );
  if (userActive) {
    return {
      action: "none",
      nextSuppressed: false,
      nextBaseline: opts.baseline,
      ...(speakableIds.length > 0 ? { deferredIds: speakableIds, deferReason: "user_active" as const } : {}),
    };
  }

  // Respect quiet-settle grace window right after user speech stops so brief mid-thought pauses are never hijacked.
  const settleRemainingMs =
    typeof opts.lastUserSpeechAtMs === "number" && Number.isFinite(opts.lastUserSpeechAtMs)
      ? Math.max(0, quietSettleMs - Math.max(0, nowMs - opts.lastUserSpeechAtMs))
      : 0;
  if (settleRemainingMs > 0) {
    return {
      action: "none",
      nextSuppressed: false,
      nextBaseline: reconciled,
      ...(speakableIds.length > 0
        ? {
            deferredIds: speakableIds,
            deferReason: "quiet_settle" as const,
            retryAfterMs: settleRemainingMs,
          }
        : {}),
    };
  }

  // Path A: workspace session transitioned idle -> working on its own.
  // In orchestrator quiet/summary modes, hold off on killing the mic until the actual reply lands so P2 chatter stays screen-only.
  if (!opts.prevIsChatActive && opts.isChatActive) {
    if (isOrch && verbosity !== "full") {
      return { action: "none", nextSuppressed: false, nextBaseline: reconciled };
    }
    return {
      action: "arm",
      reason: "working_wake",
      trackerBaseline: reconciled,
      nextSuppressed: false,
      nextBaseline: reconciled,
    };
  }

  // Path B: fast wake / post-idle assistant bubble appended after baseline.
  if (!opts.isChatActive && newTail.length > 0) {
    if (speakableTail.length === 0) {
      // Every new bubble was screen-only (e.g. routine chatter/heartbeat): advance baseline silently without arming TTS.
      return {
        action: "none",
        nextSuppressed: false,
        nextBaseline: createListeningBaseline(opts.assistantMessages),
      };
    }

    // In quiet mode, throttle P1 bursts behind the orchestrator cooldown while letting P0 blockers/decisions bypass.
    if (
      verbosity === "quiet" &&
      highestPriority !== 0 &&
      typeof opts.lastHeadsUpAtMs === "number" &&
      Number.isFinite(opts.lastHeadsUpAtMs)
    ) {
      const cooldownRemainingMs = Math.max(0, headsUpCooldownMs - Math.max(0, nowMs - opts.lastHeadsUpAtMs));
      if (cooldownRemainingMs > 0) {
        return {
          action: "none",
          nextSuppressed: false,
          nextBaseline: reconciled,
          deferredIds: speakableIds,
          deferReason: "cooldown",
          retryAfterMs: cooldownRemainingMs,
        };
      }
    }

    // Exclude any interleaved screen-only bubbles from trackerBaseline so stepReplyTracker speaks only triage-approved bubbles.
    const trackerBaseline: VoiceListeningBaseline =
      screenOnlyIds.size > 0
        ? {
            baselineIds: new Set([...reconciled.baselineIds, ...screenOnlyIds]),
            baselineTexts: [...reconciled.baselineTexts],
          }
        : reconciled;

    return {
      action: "arm",
      reason: "tail_bubble",
      trackerBaseline,
      nextSuppressed: false,
      nextBaseline: reconciled,
      highestPriority,
    };
  }

  return { action: "none", nextSuppressed: false, nextBaseline: reconciled };
}

/**
 * Collect the new assistant bubbles produced in the current turn after the tracker's baseline
 * (handling ID rewrites and Load-earlier prepends identically to `stepReplyTracker`).
 */
export function collectTurnAssistantBubbles(
  tracker: VoiceReplyTracker,
  assistantMessages: ReadonlyArray<VoiceAssistantMessage>,
): VoiceAssistantMessage[] {
  const baselineIds = new Set(tracker.baselineIds);
  const lastBaselineIdx = reconcileBaselineIndex(assistantMessages, baselineIds, tracker.baselineTexts);
  let startIdx = lastBaselineIdx + 1;
  if (lastBaselineIdx === -1 && tracker.nudgeTailId) {
    const nudgeIdx = assistantMessages.findIndex((m) => m.id === tracker.nudgeTailId);
    if (nudgeIdx >= 0) startIdx = Math.max(startIdx, nudgeIdx);
  }
  const eligible = assistantMessages.slice(startIdx);
  if (!tracker.nudgeTailId) {
    return eligible.filter((m) => m.text.trim().length > 0);
  }
  const out: VoiceAssistantMessage[] = [];
  for (const m of eligible) {
    if (m.id === tracker.nudgeTailId) {
      const startOff = tracker.spokenOffsets.get(m.id) ?? 0;
      const tail = m.text.slice(startOff);
      if (tail.trim().length > 0) {
        out.push({ ...m, text: tail });
      }
    } else if (m.text.trim().length > 0) {
      out.push(m);
    }
  }
  return out;
}

/**
 * Advance multi-bubble reply tracking across streaming updates, transcript heals/pagination,
 * and log resets (ID rewrites). Emits clean TTS chunks for all new assistant bubbles in order.
 */
export function stepReplyTracker(
  tracker: VoiceReplyTracker,
  assistantMessages: ReadonlyArray<VoiceAssistantMessage>,
  opts: {
    isChatActive: boolean;
    isTurnPending?: boolean;
    isBlocked?: boolean;
    maxChars?: number;
  },
): { next: VoiceReplyTracker; chunks: string[]; finished: boolean; sawNewOutput: boolean } {
  const baselineIds = new Set(tracker.baselineIds);
  const spokenOffsets = new Map(tracker.spokenOffsets);
  let nudgeTailId = tracker.nudgeTailId;
  const spokenHistory: TrackedSpokenItem[] = tracker.spokenHistory.map((h) => ({ ...h }));

  const presentIds = new Set(assistantMessages.map((m) => m.id));
  const lastBaselineIdx = reconcileBaselineIndex(assistantMessages, baselineIds, tracker.baselineTexts);

  // Reconcile already-spoken turn items whose IDs vanished on a transcript rewrite.
  if (spokenHistory.some((h) => !presentIds.has(h.id))) {
    const claimed = new Set<string>(baselineIds);
    for (const h of spokenHistory) {
      if (presentIds.has(h.id)) claimed.add(h.id);
    }
    for (const h of spokenHistory) {
      if (presentIds.has(h.id)) continue;
      const prefix = h.offset > 0 ? h.text.slice(0, h.offset) : h.text;
      const match = assistantMessages.find((m, idx) => {
        if (idx <= lastBaselineIdx || claimed.has(m.id)) return false;
        if (m.text === h.text) return true;
        if (h.text.length > 0 && m.text.startsWith(h.text)) return true;
        if (prefix.length > 0 && m.text.startsWith(prefix)) return true;
        return false;
      });
      if (match) {
        const oldId = h.id;
        h.id = match.id;
        spokenOffsets.set(match.id, Math.min(h.offset, match.text.length));
        claimed.add(match.id);
        if (nudgeTailId === oldId) nudgeTailId = match.id;
      }
    }
  }

  // Never scan older history prepended before baseline or already-tracked items (e.g. Load earlier).
  let startIdx = lastBaselineIdx + 1;
  if (lastBaselineIdx === -1) {
    if (nudgeTailId) {
      const nudgeIdx = assistantMessages.findIndex((m) => m.id === nudgeTailId);
      if (nudgeIdx >= 0) startIdx = Math.max(startIdx, nudgeIdx);
    } else if (spokenHistory.length > 0) {
      let earliestSpoken = -1;
      for (const h of spokenHistory) {
        const idx = assistantMessages.findIndex((m) => m.id === h.id);
        if (idx >= 0 && (earliestSpoken === -1 || idx < earliestSpoken)) earliestSpoken = idx;
      }
      if (earliestSpoken >= 0) startIdx = Math.max(startIdx, earliestSpoken);
    }
  }

  const eligible = assistantMessages.slice(startIdx);
  let sawNewOutput = false;
  for (const m of eligible) {
    if (m.id !== nudgeTailId) {
      sawNewOutput = true;
      break;
    }
    if (m.text.length > (spokenOffsets.get(m.id) ?? 0)) {
      sawNewOutput = true;
      break;
    }
  }

  const sawTurnStart = tracker.sawTurnStart || opts.isChatActive || sawNewOutput;
  const finished = sawTurnStart && !opts.isChatActive && !opts.isTurnPending && !opts.isBlocked;

  const chunks: string[] = [];
  const historyById = new Map(spokenHistory.map((h) => [h.id, h]));

  for (let i = 0; i < eligible.length; i++) {
    const m = eligible[i];
    const isLast = i === eligible.length - 1;
    const offset = spokenOffsets.get(m.id) ?? 0;
    const shouldFlush = finished || !isLast || !!m.complete || !!opts.isBlocked;
    const res = extractSpeakableChunks(m.text, offset, { flush: shouldFlush, maxChars: opts.maxChars });
    spokenOffsets.set(m.id, res.nextOffset);
    if (res.chunks.length > 0) chunks.push(...res.chunks);

    const existing = historyById.get(m.id);
    if (existing) {
      existing.text = m.text;
      existing.offset = res.nextOffset;
    } else {
      const entry: TrackedSpokenItem = { id: m.id, text: m.text, offset: res.nextOffset };
      spokenHistory.push(entry);
      historyById.set(m.id, entry);
    }
  }

  return {
    next: {
      baselineIds,
      baselineTexts: tracker.baselineTexts,
      nudgeTailId,
      spokenOffsets,
      spokenHistory,
      sawTurnStart,
    },
    chunks,
    finished,
    sawNewOutput,
  };
}

export type VoiceModeEligibility = {
  readOnly: boolean;
  activeSessionHarness: string | null;
  sessionInfoHarness?: string | null;
  sessionClosed?: boolean;
  preSessionRunsHarness?: boolean;
  preSessionHarnessId?: string | null;
  preSessionHarnessKind?: string | null;
};

/**
 * Guardrail for where inline Voice Mode is enabled:
 * disabled on read-only threads, raw shell sessions, ended sessions, and pre-session shell picks.
 */
export function isVoiceModeAllowed(ctx: VoiceModeEligibility): boolean {
  if (ctx.readOnly) return false;
  if (ctx.activeSessionHarness) {
    const harness = ctx.sessionInfoHarness || ctx.activeSessionHarness;
    if (harness === "shell") return false;
    if (ctx.sessionClosed) return false;
    return true;
  }
  if (ctx.preSessionRunsHarness) {
    if (ctx.preSessionHarnessId === "shell") return false;
    if (ctx.preSessionHarnessKind === null) return false;
    return true;
  }
  return true;
}

export type VoiceBlockedState = {
  dialogUp: boolean;
  route: "answer" | "refuse" | "prompt";
  question?: string | null;
  kind?: "permission" | "question" | "other";
};

/** Clean orb caption shown while a permission dialog or QuestionCard pauses listening. */
export function formatBlockedCaption(blocked: VoiceBlockedState | null | undefined): string {
  const raw = blocked?.question ? stripMarkdownForSpeech(blocked.question) : "";
  if (!raw) return "Waiting for your choice above…";
  const concise = raw.length > 110 ? `${raw.slice(0, 107).trimEnd()}…` : raw;
  return `Waiting for your choice above: ${concise}`;
}

export type BlockedResumeAction = "stay_blocked" | "resume_tracking" | "resume_listening";

/** Decide how Voice Mode transitions when a blocked dialog is active or clears. */
export function resolveBlockedTransition(opts: {
  dialogUp: boolean;
  isChatActive: boolean;
  isTurnPending: boolean;
}): BlockedResumeAction {
  if (opts.dialogUp) return "stay_blocked";
  if (opts.isChatActive || opts.isTurnPending) return "resume_tracking";
  return "resume_listening";
}

/**
 * Compute whether a workspace voice turn is still pending before settling to idle.
 * Treats a stale child snapshot (`snapshotWorking === true`) while parent status already
 * left `"working"` as pending, closing the 1-render parent/child lag window.
 */
export function isWorkspaceVoicePending(opts: {
  startingSession: boolean;
  hasPendingStart: boolean;
  snapshotPending: boolean;
  snapshotWorking: boolean;
  parentStatus: "working" | "blocked" | "idle";
}): boolean {
  if (opts.startingSession || opts.hasPendingStart || opts.snapshotPending) return true;
  return opts.snapshotWorking && opts.parentStatus !== "working";
}

export const DEFAULT_REPLY_GUARD_MS = 4_000;
export const WORKSPACE_IDLE_REPLY_GUARD_MS = 10_000;
export const WORKSPACE_PENDING_SAFETY_MS = 30_000;

/**
 * Pick the fallback reply-guard timeout before an unstarted turn returns to listening.
 * Returns null once the turn has started, is active, or is paused on a blocked dialog.
 */
export function computeReplyGuardDelayMs(opts: {
  isWorkspaceSession: boolean;
  sawTurnStart: boolean;
  isChatActive: boolean;
  isTurnPending: boolean;
  isBlocked: boolean;
  isThinkingAckPlaying?: boolean;
}): number | null {
  if (opts.sawTurnStart || opts.isChatActive || opts.isBlocked || opts.isThinkingAckPlaying) return null;
  if (opts.isTurnPending) return WORKSPACE_PENDING_SAFETY_MS;
  return opts.isWorkspaceSession ? WORKSPACE_IDLE_REPLY_GUARD_MS : DEFAULT_REPLY_GUARD_MS;
}
