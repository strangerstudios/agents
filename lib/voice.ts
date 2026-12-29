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

/**
 * Strip markdown formatting, fenced code blocks, images, HTML tags, and raw URLs
 * so synthesized speech sounds natural instead of reading punctuation or URLs.
 */
export function stripMarkdownForSpeech(raw: string): string {
  if (!raw) return "";
  let text = raw;

  // Remove complete fenced code blocks (``` or ~~~) and any unclosed trailing fence.
  text = text.replace(/```[\s\S]*?(?:```|$)/g, " ");
  text = text.replace(/~~~[\s\S]*?(?:~~~|$)/g, " ");

  // Remove markdown images ![alt](url).
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");

  // Replace markdown links [label](url) with their readable label.
  text = text.replace(/\[([^\]]+)\]\((?:[^()\s]+|\([^)]*\))*\)/g, "$1");

  // Drop bare http(s) and mailto URLs (including angle-bracketed links).
  text = text.replace(/<?(?:https?:\/\/|mailto:)[^\s>)]+>?/gi, " ");

  // Remove inline HTML tags.
  text = text.replace(/<\/?[a-zA-Z][^>]*>/g, " ");

  // Strip table separator rows (|---|---|) and convert remaining pipes into pauses.
  text = text.replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/gm, " ");
  text = text.replace(/\|/g, ", ");

  // Strip horizontal rules.
  text = text.replace(/^\s*(?:[-*_]\s*){3,}$/gm, " ");

  // Strip heading hashes, blockquotes, and list bullets/numbers at line starts.
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  text = text.replace(/^\s{0,3}(?:>\s*)+/gm, "");
  text = text.replace(/^\s{0,3}(?:[-*+]\s+|\d+\.\s+)/gm, "");

  // Unwrap inline code backticks while keeping short code identifiers readable.
  text = text.replace(/`([^`\n]+)`/g, "$1");

  // Strip emphasis and strikethrough wrappers without mangling snake_case identifiers.
  text = text.replace(/\*\*([^*]+)\*\*/g, "$1");
  text = text.replace(/__([^_]+)__/g, "$1");
  text = text.replace(/~~([^~]+)~~/g, "$1");
  text = text.replace(/(^|[\s([{"'])\*([^*\n]+)\*(?=$|[\s.,!?;:)\]}"'])/g, "$1$2");
  text = text.replace(/(^|[\s([{"'])_([^_\n]+)_(?=$|[\s.,!?;:)\]}"'])/g, "$1$2");

  // Normalize blank lines and excess whitespace.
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

  // Walk character-by-character outside fenced code blocks inside `pending`.
  let inFence = false;
  let i = 0;
  while (i < pending.length) {
    if (pending.startsWith("```", i) || pending.startsWith("~~~", i)) {
      inFence = !inFence;
      i += 3;
      continue;
    }
    if (inFence) {
      i += 1;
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

export type VoiceCadence = "quick" | "normal" | "thoughtful" | "manual";

export type VoiceLiveSensitivity = "headset" | "speakerphone";

export type VoiceResponseStyle = "conversational" | "direct";

export type VoicePrefs = {
  mode: VoiceMode;
  dictateEngine: VoiceDictateEngine;
  cadence: VoiceCadence;
  liveSensitivity: VoiceLiveSensitivity;
  voiceBargeIn: boolean;
  responseStyle: VoiceResponseStyle;
  earcons: boolean;
  ambientMode: boolean;
  ambientWakeWord: string;
};

export const VOICE_PREFS_STORAGE_KEY = "fg:voice:prefs:v1";
export const AMBIENT_WAKE_WORD_MAX_CHARS = 32;

export const DEFAULT_VOICE_PREFS: VoicePrefs = {
  mode: "dictate",
  dictateEngine: "streaming",
  cadence: "normal",
  liveSensitivity: "headset",
  voiceBargeIn: true,
  responseStyle: "conversational",
  earcons: true,
  ambientMode: false,
  ambientWakeWord: "",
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
): Record<string, unknown> {
  const { turn_detection, noise_reduction } = resolveLiveTurnDetection(cadence, sensitivity);
  return {
    type: "session.update",
    session: {
      type: "realtime",
      audio: {
        input: {
          turn_detection,
          noise_reduction,
        },
      },
    },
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
    return { mode, dictateEngine, cadence, liveSensitivity, voiceBargeIn, responseStyle, earcons, ambientMode, ambientWakeWord };
  } catch {
    return { ...DEFAULT_VOICE_PREFS };
  }
}

export const AMBIENT_FOLLOW_UP_WINDOW_MS = 20_000;

const AMBIENT_STOPWORD_NAMES = new Set([
  "the", "and", "for", "are", "but", "not", "you", "all", "can", "her", "was", "one",
  "our", "out", "day", "get", "has", "him", "his", "how", "man", "new", "now", "old",
  "see", "two", "way", "who", "boy", "did", "its", "let", "put", "say", "she", "too",
  "use", "hey", "bot", "set", "yes", "yep", "nah", "off", "run", "try", "ask", "well",
  "just", "that", "this", "with", "from", "they", "have", "what", "when", "will",
  "your", "okay", "sure", "yeah", "cool", "nice", "good", "chat", "help", "user",
]);

const WAKE_WORD_ALIASES: Record<string, ReadonlyArray<string>> = {
  flint: ["flynt"],
  roxie: ["roxy"],
};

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

/**
 * Match a single-word wake name (with optional leading greeting + small alias map) or a
 * 2-to-3-word custom wake phrase ONLY at the start of an utterance or start of a sentence.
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

  let corePattern: string;
  if (words.length === 1) {
    const canonical = words[0].toLowerCase();
    const candidates = [canonical, ...(WAKE_WORD_ALIASES[canonical] ?? [])];
    const namesPattern = candidates.join("|");
    corePattern = `(?:(?:hey|hi|yo|okay|ok|hello|alright|all\\s+right|um|uh|oh|so)(?:[,!?:;.\\u2014\\u2013\\-]*\\s+|[,!?:;\\u2014\\u2013]+\\s*))?(?:${namesPattern})`;
  } else {
    corePattern = words
      .map((w) => w.toLowerCase())
      .join("(?:[,!?:;\\u2014\\u2013\\-]*\\s+|[,!?:;\\u2014\\u2013]+\\s*)");
  }

  const wakeRe = new RegExp(
    `(?:^|[.!?]+["')\\]]*\\s+)["'(\\[\\s]*${corePattern}(?=$|[\\s,!?:;.\\u2014\\u2013)\\]"]|-(?:\\s|$))(?:[\\s,!?:;.\\u2014\\u2013)\\]"]+|-(?:\\s+|$))*`,
    "i",
  );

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

/** True when a keydown event is an unblocked `Alt+Shift+V` ambient wake/standby toggle. */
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

export type VoiceEarconKind = "ready" | "sent" | "chunk" | "paused";

/**
 * Play a tiny synthesized Web Audio earcon through an already-unlocked AudioContext.
 * Returns true if scheduled, false if disabled or unsupported (never throws).
 */
export function playVoiceEarcon(
  ctx: AudioContext | null | undefined,
  kind: VoiceEarconKind,
  opts: { enabled?: boolean } = {},
): boolean {
  if (opts.enabled === false) return false;
  if (!ctx || ctx.state !== "running") return false;
  if (typeof ctx.createOscillator !== "function" || typeof ctx.createGain !== "function") return false;

  try {
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";

    let duration = 0.065;
    if (kind === "ready") {
      osc.frequency.setValueAtTime(520, now);
      osc.frequency.exponentialRampToValueAtTime(680, now + 0.06);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.045, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.075);
      duration = 0.08;
    } else if (kind === "sent") {
      osc.frequency.setValueAtTime(580, now);
      osc.frequency.exponentialRampToValueAtTime(840, now + 0.055);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.05, now + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.07);
      duration = 0.075;
    } else if (kind === "chunk") {
      osc.frequency.setValueAtTime(640, now);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.025, now + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.04);
      duration = 0.045;
    } else {
      // paused / muted
      osc.frequency.setValueAtTime(540, now);
      osc.frequency.exponentialRampToValueAtTime(390, now + 0.065);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.04, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.075);
      duration = 0.08;
    }

    osc.connect(gain);
    gain.connect(ctx.destination);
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
    }
  | {
      action: "arm";
      reason: "working_wake" | "tail_bubble";
      trackerBaseline: VoiceListeningBaseline;
      nextSuppressed: false;
      nextBaseline: VoiceListeningBaseline;
    };

/**
 * Decide whether an idle listening workspace Voice Mode session should auto-arm TTS
 * for an unsolicited wake (async worker update, resolved decision, or another client's turn).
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

  if (
    opts.awaitingReply ||
    opts.voiceState !== "listening" ||
    opts.transcribingOrSubmitting ||
    opts.heardSpeech ||
    opts.speechCandidate ||
    opts.hasDraft
  ) {
    return { action: "none", nextSuppressed: false, nextBaseline: opts.baseline };
  }

  const { reconciled, hasSpeakableNewTail } = reconcileListeningBaseline(opts.baseline, opts.assistantMessages);

  // Path A: workspace session transitioned idle -> working on its own.
  if (!opts.prevIsChatActive && opts.isChatActive) {
    return {
      action: "arm",
      reason: "working_wake",
      trackerBaseline: reconciled,
      nextSuppressed: false,
      nextBaseline: reconciled,
    };
  }

  // Path B: fast wake / post-idle assistant bubble appended after baseline without observing working.
  if (!opts.isChatActive && hasSpeakableNewTail) {
    return {
      action: "arm",
      reason: "tail_bubble",
      trackerBaseline: reconciled,
      nextSuppressed: false,
      nextBaseline: reconciled,
    };
  }

  return { action: "none", nextSuppressed: false, nextBaseline: reconciled };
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
