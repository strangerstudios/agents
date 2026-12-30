/**
 * Composer dictation, server side: validate a recorded clip and send it to
 * OpenAI's /v1/audio/transcriptions endpoint. The clip is never written to disk.
 * Route: app/api/transcribe/route.ts. Client: lib/use-dictation.ts.
 */

/** Well under OpenAI's 25 MB cap and the proxy body limit; ~25 minutes of opus at 48 kbps. */
export const DICTATION_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_TRANSCRIBE_MODEL = "gpt-transcribe";
export const MAX_TRANSCRIBE_PROMPT_CHARS = 80;

const STRIP_CONTROL_CHARS_RE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const EDGE_PUNCTUATION_RE = /^[\s.,!?;:'"“”‘’()[\]-]+|[\s.,!?;:'"“”‘’()[\]-]+$/g;

/**
 * Sanitize an optional vocabulary hint prompt for OpenAI transcription:
 * strips control/zero-width/bidi characters, collapses whitespace, trims,
 * and caps at 80 Unicode code points without splitting surrogate pairs.
 */
export function sanitizeTranscribePrompt(raw?: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const collapsed = raw
    .replace(STRIP_CONTROL_CHARS_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!collapsed) return undefined;
  const capped = Array.from(collapsed).slice(0, MAX_TRANSCRIBE_PROMPT_CHARS).join("").trim();
  return capped.length > 0 ? capped : undefined;
}

const WAKE_GREETING_PREFIX_RE = /^(?:hey|hi|yo|okay|ok)\b/i;

/**
 * Build a non-wake-matching STT vocabulary hint sentence for Ambient standby and mid-turn wake checks.
 * Includes the wake name and greeted form while keeping them mid-sentence so verbatim echoes do not
 * trigger start-of-sentence or clause-boundary wake rules (and omits "stop" so noisy clips never
 * hallucinate a speech-stop command).
 */
export function buildWakeTranscribePrompt(wakePhrase?: string | null): string | undefined {
  const cleanWake = sanitizeTranscribePrompt(wakePhrase);
  if (!cleanWake) return undefined;
  const full = WAKE_GREETING_PREFIX_RE.test(cleanWake)
    ? `Speaker may address ${cleanWake}.`
    : `Speaker may address ${cleanWake} (Hey ${cleanWake}).`;
  if (Array.from(full).length <= MAX_TRANSCRIBE_PROMPT_CHARS) {
    return sanitizeTranscribePrompt(full);
  }
  return sanitizeTranscribePrompt(`Speaker may address ${cleanWake}.`);
}

function normalizeForPromptEcho(text: string): string {
  return text
    .replace(STRIP_CONTROL_CHARS_RE, "")
    .replace(/[()[\]]/g, " ")
    .replace(/\s+/g, " ")
    .replace(EDGE_PUNCTUATION_RE, "")
    .toLowerCase();
}

/** True when a transcript is a verbatim or distinctive partial echo of the sent STT vocabulary hint prompt. */
export function isTranscribePromptEcho(transcript: string, sentPrompt?: string | null): boolean {
  if (!sentPrompt) return false;
  const normPrompt = normalizeForPromptEcho(sentPrompt);
  if (!normPrompt) return false;
  const normTranscript = normalizeForPromptEcho(transcript);
  if (!normTranscript) return false;
  if (normTranscript === normPrompt) return true;

  // Catch truncated or partial echoes that reproduce the boilerplate prefix or a >=4-word span of the prompt.
  const promptWords = normPrompt.split(" ").filter(Boolean);
  const transcriptWords = normTranscript.split(" ").filter(Boolean);
  if (promptWords.length >= 3 && transcriptWords.length >= 3) {
    const boilerplatePrefix = promptWords.slice(0, 3).join(" ");
    if (normTranscript.startsWith(boilerplatePrefix)) return true;
  }
  if (transcriptWords.length >= 4 && normPrompt.includes(normTranscript)) {
    return true;
  }
  return false;
}

/** True when either dictation or inline voice mode allows calling /api/transcribe. */
export function isTranscribeEnabled(isEnabled: (id: string) => boolean): boolean {
  return isEnabled("chat.dictation") || isEnabled("chat.voice");
}

const OPENAI_TRANSCRIBE_URL = "https://api.openai.com/v1/audio/transcriptions";
const TRANSCRIBE_TIMEOUT_MS = 60_000;

// OpenAI picks the decoder from the filename extension, so map the recorder's MIME type to one.
const EXT_BY_MIME: Record<string, string> = {
  "audio/webm": "webm",
  "video/webm": "webm",
  "audio/mp4": "mp4",
  "video/mp4": "mp4",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "audio/aac": "m4a",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/ogg": "ogg",
};

export class TranscribeError extends Error {
  readonly status: number;
  /** Upstream detail for the server log; never sent to the client. */
  readonly detail?: string;
  constructor(message: string, status: number, detail?: string) {
    super(message);
    this.name = "TranscribeError";
    this.status = status;
    this.detail = detail;
  }
}

/** `dictation.<ext>` for a supported recorder MIME type (codec params ignored), else null. */
export function dictationFileName(mimeType: string): string | null {
  const base = mimeType.split(";")[0].trim().toLowerCase();
  const ext = EXT_BY_MIME[base];
  return ext ? `dictation.${ext}` : null;
}

export type TranscribeOptions = {
  apiKey: string;
  model?: string;
  prompt?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
};

/** Transcribe one recorded clip; returns the trimmed text (may be empty for silence). */
export async function transcribeClip(clip: Blob, opts: TranscribeOptions): Promise<string> {
  if (!opts.apiKey) throw new TranscribeError("Dictation is not configured on this server (OPENAI_API_KEY is missing).", 503);
  if (clip.size === 0) throw new TranscribeError("No audio was recorded.", 400);
  if (clip.size > DICTATION_MAX_BYTES) throw new TranscribeError("That recording is too long to transcribe. Try a shorter one.", 413);
  const fileName = dictationFileName(clip.type || "");
  if (!fileName) throw new TranscribeError(`Unsupported audio format${clip.type ? ` (${clip.type})` : ""}.`, 415);

  const form = new FormData();
  form.append("file", clip, fileName);
  form.append("model", opts.model || DEFAULT_TRANSCRIBE_MODEL);
  const cleanPrompt = sanitizeTranscribePrompt(opts.prompt);
  if (cleanPrompt) form.append("prompt", cleanPrompt);

  const timeout = AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const doFetch = opts.fetchImpl ?? fetch;

  let res: Response;
  try {
    res = await doFetch(OPENAI_TRANSCRIBE_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${opts.apiKey}` },
      body: form,
      signal,
    });
  } catch (err) {
    if (timeout.aborted) throw new TranscribeError("Transcription timed out.", 504);
    throw new TranscribeError("Could not reach the transcription service.", 502, err instanceof Error ? err.message : String(err));
  }

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new TranscribeError(`Transcription failed (HTTP ${res.status}).`, 502, body.slice(0, 500));
  }
  const data = (await res.json().catch(() => null)) as { text?: unknown } | null;
  if (!data || typeof data.text !== "string") throw new TranscribeError("Transcription service returned no text.", 502);
  return data.text.trim();
}
