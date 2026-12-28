const COMMON_TLDS =
  "com|org|net|io|dev|ai|app|co|to|gg|me|us|uk|ca|edu|gov|info|xyz|site|network|blog|cloud|so|tv|cc|ly|sh|fm|page|link";

const FULL_URL_RE = /\bhttps?:\/\/([^\s<>()]+?)([.,!?;:)\]]*)(?=\s|$)/gi;
const BARE_DOMAIN_RE = new RegExp(
  `(?<![@/\\w.])((?:[a-z0-9-]+\\.)+(?:${COMMON_TLDS}))(?=$|[\\s/:#?.,!?;:)])`,
  "gi",
);

/**
 * Remove leading @mentions when the bot's own @handle appears in the initial
 * mention cluster, while preserving non-mention content. If nothing remains
 * (e.g. a bare "@bot"), keep the original text so the model still sees a prompt.
 */
export function stripLeadingMentions(text, botUsername) {
  const raw = String(text || "").trim();
  if (!raw) return "";
  const handle = String(botUsername || "").trim().replace(/^@/, "").toLowerCase();
  const leadingCluster = raw.match(/^(?:@[A-Za-z0-9_]+\s*)+/);
  if (!leadingCluster) return raw;
  const tokens = leadingCluster[0].trim().split(/\s+/);
  const includesBot = !handle || tokens.some((t) => t.slice(1).toLowerCase() === handle);
  if (!includesBot) return raw;
  const remainder = raw.slice(leadingCluster[0].length).trim();
  return remainder || raw;
}

/**
 * Remove a redundant leading `@author` mention from a generated X reply when
 * replying to that author (X addresses the replied-to account automatically).
 * Preserves mid-sentence mentions, other users' handles, and handle-only text.
 */
export function stripLeadingAuthorMention(text, authorUsername) {
  const raw = String(text || "").trim();
  const handle = String(authorUsername || "").trim().replace(/^@/, "");
  if (!raw || !handle) return raw;
  const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^@${escaped}(?:[:,])?\\s+`, "i");
  if (!re.test(raw)) return raw;
  const remainder = raw.replace(re, "").trim();
  return remainder || raw;
}

/**
 * Neutralize URLs and bare web domains (`https://example.com` -> `example[.]com`)
 * so X's t.co link parser does not classify them as URL entities ($0.20 link tax),
 * while leaving version numbers (`v2.0`, `22.4`) and filenames (`index.js`) intact.
 */
export function defangUrls(text) {
  let out = String(text || "");
  out = out.replace(FULL_URL_RE, (_, rest, trailing) => {
    const slashIdx = rest.search(/[/?#]/);
    const host = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
    const path = slashIdx === -1 ? "" : rest.slice(slashIdx);
    return `${host.replace(/\./g, "[.]")}${path}${trailing}`;
  });
  out = out.replace(BARE_DOMAIN_RE, (domain) => domain.replace(/\./g, "[.]"));
  return out;
}

/**
 * Convert model Markdown into clean plain text suitable for X posts.
 */
export function markdownToXText(markdown, { allowUrls = false } = {}) {
  let out = String(markdown || "").replace(/\r\n?/g, "\n");

  // Unwrap fenced code blocks while keeping code contents.
  out = out.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, code) => code.trimEnd());

  // Markdown links: [label](url)
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/gi, (_, label, url) => {
    if (allowUrls) {
      return label.trim().toLowerCase() === url.trim().toLowerCase() ? url : `${label} (${url})`;
    }
    const cleanLabel = label.trim();
    if (/^https?:\/\//i.test(cleanLabel)) return defangUrls(cleanLabel);
    return cleanLabel;
  });

  // Strip Markdown headings, bold/italic/strike, inline code backticks.
  out = out.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "");
  out = out.replace(/(\*\*|__)(.*?)\1/g, "$2");
  out = out.replace(/~~(.*?)~~/g, "$1");
  out = out.replace(/(?<!\w)\*([^*\n]+)\*(?!\w)/g, "$1");
  out = out.replace(/`([^`\n]+)`/g, "$1");

  if (!allowUrls) {
    out = defangUrls(out);
  }

  return out.replace(/\n{3,}/g, "\n\n").trim();
}

function isDoubleWeightCodePoint(cp) {
  // Astral code points (emoji, etc.) and CJK / fullwidth ranges count as 2 in X's weighted length.
  if (cp > 0xffff) return true;
  if (
    (cp >= 0x1100 && cp <= 0x11ff) ||
    (cp >= 0x2e80 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xffef)
  ) {
    return true;
  }
  return false;
}

/**
 * Conservative weighted character length matching X's 280-char rules
 * (URLs count as 23 chars; emoji/CJK count as 2; standard ASCII/Latin as 1).
 */
export function xWeightedLength(text) {
  const str = String(text || "");
  if (!str) return 0;
  let total = 0;
  let idx = 0;
  const urlRe = /https?:\/\/[^\s<>()]+/gi;
  let match;
  while ((match = urlRe.exec(str)) !== null) {
    total += countRawWeighted(str.slice(idx, match.index));
    total += 23;
    idx = match.index + match[0].length;
  }
  total += countRawWeighted(str.slice(idx));
  return total;
}

function countRawWeighted(segment) {
  let sum = 0;
  for (const ch of segment) {
    const cp = ch.codePointAt(0);
    sum += isDoubleWeightCodePoint(cp) ? 2 : 1;
  }
  return sum;
}

function takeFittingPrefix(text, maxWeighted) {
  let used = 0;
  let end = 0;
  const chars = Array.from(text);
  for (const ch of chars) {
    const w = isDoubleWeightCodePoint(ch.codePointAt(0)) ? 2 : 1;
    if (used + w > maxWeighted) break;
    used += w;
    end += ch.length;
  }
  return text.slice(0, end);
}

function findSplitPoint(text, limitWeighted) {
  if (xWeightedLength(text) <= limitWeighted) return text.length;
  const prefix = takeFittingPrefix(text, limitWeighted);
  const minBreak = Math.floor(prefix.length * 0.45);

  for (const sep of ["\n\n", "\n"]) {
    const idx = prefix.lastIndexOf(sep);
    if (idx >= minBreak) return idx + sep.length;
  }
  for (const sep of [". ", "! ", "? "]) {
    const idx = prefix.lastIndexOf(sep);
    if (idx >= minBreak) return idx + 1;
  }
  const spaceIdx = prefix.lastIndexOf(" ");
  if (spaceIdx >= minBreak) return spaceIdx;

  // Hard break on codepoint boundary, never splitting inside an https:// URL if avoidable.
  return Math.max(1, prefix.length);
}

function truncateToWeighted(text, maxWeighted) {
  const trimmed = text.trim();
  if (xWeightedLength(trimmed) <= maxWeighted) return trimmed;
  const room = Math.max(1, maxWeighted - 1);
  let cut = takeFittingPrefix(trimmed, room);
  const lastSpace = cut.lastIndexOf(" ");
  if (lastSpace > Math.floor(cut.length * 0.5)) {
    cut = cut.slice(0, lastSpace);
  }
  return `${cut.trimEnd()}…`;
}

function collectNaturalBoundaries(text, maxWeighted) {
  const prefix = takeFittingPrefix(text, maxWeighted);
  const paragraphs = [];
  const lines = [];
  const sentences = [];
  const spaces = [];

  for (let i = 0; i < prefix.length; i += 1) {
    if (prefix[i] === "\n") {
      if (prefix[i + 1] === "\n") {
        paragraphs.push(i + 2);
        i += 1;
      } else {
        lines.push(i + 1);
      }
    } else if (prefix[i] === " ") {
      spaces.push(i);
    }
  }

  // Match sentence endings followed by whitespace (including closing quotes/brackets).
  const sentRe = /[.!?]["')\]]*(?=\s)/g;
  let m;
  while ((m = sentRe.exec(prefix)) !== null) {
    sentences.push(m.index + m[0].length);
  }

  return { paragraphs, lines, sentences, spaces };
}

function pickClosestBoundary(text, candidates, { idealWeighted, maxWeighted, maxTailWeighted, minHeadWeighted = 1, maxHeadWeighted = maxWeighted, minTailWeighted = 1 }) {
  let bestIdx = -1;
  let bestDist = Infinity;

  for (const idx of candidates) {
    const head = text.slice(0, idx).trim();
    const tail = text.slice(idx).trim();
    if (!head || !tail) continue;
    const headLen = xWeightedLength(head);
    if (headLen < minHeadWeighted || headLen > maxHeadWeighted || headLen > maxWeighted) continue;
    const tailLen = xWeightedLength(tail);
    if (tailLen < minTailWeighted || (maxTailWeighted !== null && tailLen > maxTailWeighted)) continue;
    const dist = Math.abs(headLen - idealWeighted);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = idx;
    }
  }

  return bestIdx;
}

function findBalancedSplitPoint(text, { idealWeighted, maxWeighted, maxTailWeighted }) {
  const { paragraphs, lines, sentences, spaces } = collectNaturalBoundaries(text, maxWeighted);
  const softMin = Math.max(30, Math.floor(idealWeighted * 0.55));
  const softMax = Math.min(maxWeighted, Math.ceil(idealWeighted * 1.45));
  const minOrphan = Math.min(45, Math.max(20, Math.floor(idealWeighted * 0.35)));

  // First try natural boundaries within the balanced window around idealWeighted.
  for (const group of [paragraphs, lines, sentences]) {
    const idx = pickClosestBoundary(text, group, {
      idealWeighted,
      maxWeighted,
      maxTailWeighted,
      minHeadWeighted: softMin,
      maxHeadWeighted: softMax,
      minTailWeighted: minOrphan,
    });
    if (idx !== -1) return idx;
  }

  // Next accept any non-orphan natural boundary that still fits the remaining chunk budget.
  for (const group of [paragraphs, lines, sentences]) {
    const idx = pickClosestBoundary(text, group, {
      idealWeighted,
      maxWeighted,
      maxTailWeighted,
      minHeadWeighted: minOrphan,
      maxHeadWeighted: maxWeighted,
      minTailWeighted: minOrphan,
    });
    if (idx !== -1) return idx;
  }

  // Fall back to the word boundary closest to idealWeighted.
  const spaceIdx = pickClosestBoundary(text, spaces, {
    idealWeighted,
    maxWeighted,
    maxTailWeighted,
    minHeadWeighted: 1,
    maxHeadWeighted: maxWeighted,
    minTailWeighted: 1,
  });
  if (spaceIdx !== -1) return spaceIdx;

  return findSplitPoint(text, maxWeighted);
}

/**
 * Split plain text into at most `maxPosts` X posts, each <= `maxChars` weighted chars.
 * Adds ` i/N` numbering when 2+ posts are produced, balancing chunk sizes to avoid
 * tiny trailing stubs when the full text fits within `maxPosts`, and truncating the
 * final post with `…` if the input exceeds `maxPosts`.
 */
export function splitForX(text, { maxChars = 280, maxPosts = 3 } = {}) {
  const normalized = String(text || "").trim();
  if (!normalized) return [];
  if (xWeightedLength(normalized) <= maxChars) return [normalized];

  const cap = Math.max(1, maxPosts);
  if (cap === 1) return [truncateToWeighted(normalized, maxChars)];

  // Reserve room for ` 1/10` suffix (up to 6 chars) during chunking.
  const bodyBudget = Math.max(40, maxChars - 6);
  const chunks = [];
  let remaining = normalized;

  while (remaining && chunks.length < cap) {
    const remainingLen = xWeightedLength(remaining);
    if (remainingLen <= bodyBudget) {
      chunks.push(remaining);
      break;
    }
    const slotsLeft = cap - chunks.length;
    if (slotsLeft === 1) {
      chunks.push(truncateToWeighted(remaining, bodyBudget));
      break;
    }

    let splitAt;
    const neededChunks = Math.ceil(remainingLen / bodyBudget);
    if (neededChunks <= slotsLeft) {
      const idealWeighted = Math.ceil(remainingLen / neededChunks);
      const maxTailWeighted = (neededChunks - 1) * bodyBudget;
      splitAt = findBalancedSplitPoint(remaining, {
        idealWeighted,
        maxWeighted: bodyBudget,
        maxTailWeighted,
      });
    } else {
      // Input exceeds maxPosts * bodyBudget; pack greedily to keep maximum text before truncation.
      splitAt = findSplitPoint(remaining, bodyBudget);
    }

    const head = remaining.slice(0, splitAt).trim();
    const tail = remaining.slice(splitAt).trim();
    if (!head) {
      chunks.push(truncateToWeighted(remaining, bodyBudget));
      break;
    }
    chunks.push(head);
    remaining = tail;
  }

  if (chunks.length <= 1) {
    return chunks.map((c) => truncateToWeighted(c, maxChars));
  }
  const total = chunks.length;
  return chunks.map((chunk, index) => {
    const suffix = ` ${index + 1}/${total}`;
    const fitted = truncateToWeighted(chunk, Math.max(1, maxChars - suffix.length));
    return `${fitted}${suffix}`;
  });
}
