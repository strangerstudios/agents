// Composer dictation: clip validation and the OpenAI request (lib/transcribe.ts), plus the pure client helpers (lib/dictation.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import type * as TranscribeModule from "../lib/transcribe";
import type * as DictationModule from "../lib/dictation";
import type * as VoiceModule from "../lib/voice";

const {
  DICTATION_MAX_BYTES,
  DEFAULT_TRANSCRIBE_MODEL,
  MAX_TRANSCRIBE_PROMPT_CHARS,
  TranscribeError,
  buildWakeTranscribePrompt,
  dictationFileName,
  isTranscribePromptEcho,
  sanitizeTranscribePrompt,
  transcribeClip,
}: typeof TranscribeModule = await import("../lib/transcribe" + ".ts");
const { insertTranscript, pickRecorderMimeType, formatElapsed, composerActionMode }: typeof DictationModule = await import("../lib/dictation" + ".ts");
const { matchAmbientSpeechStop, matchWakeWord }: typeof VoiceModule = await import("../lib/voice" + ".ts");

type Captured = { url: string; init: RequestInit };

function fakeFetch(response: Response, captured: Captured[] = []): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    captured.push({ url: String(url), init: init ?? {} });
    return response;
  }) as typeof fetch;
}

const clip = (type = "audio/webm;codecs=opus", bytes = 1024) => new Blob([new Uint8Array(bytes)], { type });

async function rejectsWithStatus(p: Promise<unknown>, status: number) {
  await assert.rejects(p, (err: unknown) => err instanceof TranscribeError && err.status === status);
}

test("recorder MIME types map to an extension OpenAI accepts", () => {
  assert.equal(dictationFileName("audio/webm;codecs=opus"), "dictation.webm");
  assert.equal(dictationFileName("audio/mp4"), "dictation.mp4");
  assert.equal(dictationFileName("audio/ogg; codecs=opus"), "dictation.ogg");
  assert.equal(dictationFileName("AUDIO/WAV"), "dictation.wav");
  assert.equal(dictationFileName("application/octet-stream"), null);
  assert.equal(dictationFileName(""), null);
});

test("sends the clip and default model to the transcriptions endpoint", async () => {
  const captured: Captured[] = [];
  const text = await transcribeClip(clip(), {
    apiKey: "sk-test",
    fetchImpl: fakeFetch(Response.json({ text: "  hello there \n" }), captured),
  });
  assert.equal(text, "hello there");
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, "https://api.openai.com/v1/audio/transcriptions");
  assert.equal((captured[0].init.headers as Record<string, string>).Authorization, "Bearer sk-test");
  const form = captured[0].init.body as FormData;
  assert.equal(form.get("model"), DEFAULT_TRANSCRIBE_MODEL);
  const file = form.get("file") as File;
  assert.equal(file.name, "dictation.webm");
  assert.equal(file.size, 1024);
});

test("honors a configured model", async () => {
  const captured: Captured[] = [];
  await transcribeClip(clip("audio/mp4"), { apiKey: "k", model: "custom-model", fetchImpl: fakeFetch(Response.json({ text: "x" }), captured) });
  const form = captured[0].init.body as FormData;
  assert.equal(form.get("model"), "custom-model");
  assert.equal((form.get("file") as File).name, "dictation.mp4");
  assert.equal(form.get("prompt"), null);
});

test("sanitizeTranscribePrompt strips control/zero-width/bidi chars, collapses whitespace, caps at 80 code points without splitting surrogates, and returns undefined when empty", () => {
  assert.equal(MAX_TRANSCRIBE_PROMPT_CHARS, 80);
  assert.equal(sanitizeTranscribePrompt(undefined), undefined);
  assert.equal(sanitizeTranscribePrompt(null), undefined);
  assert.equal(sanitizeTranscribePrompt(123), undefined);
  assert.equal(sanitizeTranscribePrompt(""), undefined);
  assert.equal(sanitizeTranscribePrompt("   \n\t\r  "), undefined);
  assert.equal(sanitizeTranscribePrompt("\u0000\u0007\u001b\u007f"), undefined);
  assert.equal(sanitizeTranscribePrompt("\u200B\u200F\u202A\u202E\u2066\u2069\uFEFF"), undefined);
  assert.equal(sanitizeTranscribePrompt("  Flint  "), "Flint");
  assert.equal(sanitizeTranscribePrompt("Hey\u0000  Flint\u200B\u202E\n\tnow\u001b\uFEFF!"), "Hey Flint now!");
  const longPrompt = `Flint ${"a".repeat(120)}`;
  const sanitized = sanitizeTranscribePrompt(longPrompt);
  assert.ok(sanitized);
  assert.equal(Array.from(sanitized).length, 80);
  assert.equal(sanitized, `Flint ${"a".repeat(74)}`);
  // Surrogate pair at the 80th code point must stay intact (never produce a lone surrogate)
  const withEmojiAtBoundary = `${"a".repeat(79)}🔥extra`;
  const cappedEmoji = sanitizeTranscribePrompt(withEmojiAtBoundary);
  assert.equal(cappedEmoji, `${"a".repeat(79)}🔥`);
  assert.equal(Array.from(cappedEmoji!).length, 80);
  assert.equal(cappedEmoji!.isWellFormed(), true);
});

test("buildWakeTranscribePrompt builds a non-wake-matching sentence and isTranscribePromptEcho catches verbatim and partial echoes", () => {
  assert.equal(buildWakeTranscribePrompt(null), undefined);
  assert.equal(buildWakeTranscribePrompt("   "), undefined);
  const flintPrompt = buildWakeTranscribePrompt("Flint");
  assert.equal(flintPrompt, "Speaker may address Flint (Hey Flint) or say stop.");
  const heyBuddyPrompt = buildWakeTranscribePrompt("Hey Buddy");
  assert.equal(heyBuddyPrompt, "Speaker may address Hey Buddy or say stop.");
  const longWake = "Supercalifragilistic WakePhrase";
  const longPrompt = buildWakeTranscribePrompt(longWake);
  assert.equal(longPrompt, `Speaker may address ${longWake} or say stop.`);
  assert.ok(Array.from(longPrompt!).length <= MAX_TRANSCRIBE_PROMPT_CHARS);

  // Verbatim echoes of the hint sentence must NEVER trigger matchWakeWord or matchAmbientSpeechStop
  assert.equal(matchWakeWord(flintPrompt!, "Flint").matched, false);
  assert.equal(matchWakeWord(heyBuddyPrompt!, "Hey Buddy").matched, false);
  assert.equal(matchAmbientSpeechStop(flintPrompt!), false);

  // Explicit echo guard catches verbatim and partial prompt echoes (including punctuation/case variations)
  assert.equal(isTranscribePromptEcho("Speaker may address Flint (Hey Flint) or say stop.", flintPrompt), true);
  assert.equal(isTranscribePromptEcho("  speaker may address flint (hey flint) or say stop  ", flintPrompt), true);
  assert.equal(isTranscribePromptEcho("Speaker may address Flint.", flintPrompt), true);
  assert.equal(isTranscribePromptEcho("Speaker may address Flint (Hey Flint)", flintPrompt), true);
  assert.equal(isTranscribePromptEcho("(Hey Flint) or say stop.", flintPrompt), true);
  assert.equal(isTranscribePromptEcho("Speaker may address Dr. Who (Hey Dr. Who) or say stop.", buildWakeTranscribePrompt("Dr. Who")), true);

  // Real utterances (including short wakes and stops) must NEVER be flagged as prompt echoes
  assert.equal(isTranscribePromptEcho("Hey Flint", flintPrompt), false);
  assert.equal(isTranscribePromptEcho("stop", flintPrompt), false);
  assert.equal(isTranscribePromptEcho("Hey Flint, stop", flintPrompt), false);
  assert.equal(isTranscribePromptEcho("Okay, Flint.", flintPrompt), false);
  assert.equal(isTranscribePromptEcho("Flint check the build", flintPrompt), false);
  assert.equal(isTranscribePromptEcho("Speaker may address Flint (Hey Flint) or say stop.", undefined), false);
});

test("transcribeClip appends sanitized prompt to FormData when provided and omits when empty", async () => {
  const captured: Captured[] = [];
  await transcribeClip(clip("audio/wav"), {
    apiKey: "k",
    prompt: "  Flint\u0000  ",
    fetchImpl: fakeFetch(Response.json({ text: "Okay, Flint." }), captured),
  });
  const formWithPrompt = captured[0].init.body as FormData;
  assert.equal(formWithPrompt.get("prompt"), "Flint");

  await transcribeClip(clip("audio/wav"), {
    apiKey: "k",
    prompt: "   \u0007\n  ",
    fetchImpl: fakeFetch(Response.json({ text: "hi" }), captured),
  });
  const formWithoutPrompt = captured[1].init.body as FormData;
  assert.equal(formWithoutPrompt.get("prompt"), null);
});

test("rejects before calling OpenAI when the request can't succeed", async () => {
  const captured: Captured[] = [];
  const f = fakeFetch(Response.json({ text: "never" }), captured);
  await rejectsWithStatus(transcribeClip(clip(), { apiKey: "", fetchImpl: f }), 503);
  await rejectsWithStatus(transcribeClip(clip("audio/webm", 0), { apiKey: "k", fetchImpl: f }), 400);
  await rejectsWithStatus(transcribeClip(clip("audio/webm", DICTATION_MAX_BYTES + 1), { apiKey: "k", fetchImpl: f }), 413);
  await rejectsWithStatus(transcribeClip(clip("text/plain"), { apiKey: "k", fetchImpl: f }), 415);
  assert.equal(captured.length, 0);
});

test("upstream failures become 502 with the body kept for the server log only", async () => {
  await assert.rejects(
    transcribeClip(clip(), { apiKey: "k", fetchImpl: fakeFetch(new Response('{"error":"bad key"}', { status: 401 })) }),
    (err: unknown) => err instanceof TranscribeError && err.status === 502 && !err.message.includes("bad key") && !!err.detail?.includes("bad key"),
  );
  await rejectsWithStatus(transcribeClip(clip(), { apiKey: "k", fetchImpl: fakeFetch(Response.json({ nope: 1 })) }), 502);
  const throwing = (async () => { throw new Error("ECONNRESET"); }) as unknown as typeof fetch;
  await rejectsWithStatus(transcribeClip(clip(), { apiKey: "k", fetchImpl: throwing }), 502);
});

test("insertTranscript pads with spaces only where words would touch", () => {
  assert.deepEqual(insertTranscript("", "hello", 0, 0), { value: "hello", caret: 5 });
  assert.deepEqual(insertTranscript("say", " hi ", 3, 3), { value: "say hi", caret: 6 });
  assert.deepEqual(insertTranscript("say ", "hi", 4, 4), { value: "say hi", caret: 6 });
  assert.deepEqual(insertTranscript("ab", "x", 1, 1), { value: "a x b", caret: 4 });
  assert.deepEqual(insertTranscript("one two three", "2", 4, 7), { value: "one 2 three", caret: 5 });
  assert.deepEqual(insertTranscript("keep", "   ", 2, 2), { value: "keep", caret: 2 });
  assert.deepEqual(insertTranscript("end", "more", 99, 99), { value: "end more", caret: 8 });
});

test("pickRecorderMimeType prefers webm/opus, falls back to mp4 for Safari", () => {
  assert.equal(pickRecorderMimeType(() => true), "audio/webm;codecs=opus");
  assert.equal(pickRecorderMimeType((t) => t === "audio/mp4"), "audio/mp4");
  assert.equal(pickRecorderMimeType(() => false), "");
  assert.equal(pickRecorderMimeType(() => { throw new Error("no"); }), "");
});

test("formatElapsed renders m:ss", () => {
  assert.equal(formatElapsed(0), "0:00");
  assert.equal(formatElapsed(65_400), "1:05");
});

test("composer controls: Send pinned right, mic beside it, Stop added on the outside left", () => {
  const base = { dictating: false, running: false, hasContent: false, dictationAvailable: true };
  assert.deepEqual(composerActionMode(base), { recording: false, controls: ["mic", "send"], canSend: false });
  assert.deepEqual(composerActionMode({ ...base, hasContent: true }), { recording: false, controls: ["mic", "send"], canSend: true });
  assert.deepEqual(composerActionMode({ ...base, running: true }), { recording: false, controls: ["stop", "mic", "send"], canSend: false });
  assert.deepEqual(composerActionMode({ ...base, running: true, hasContent: true, dictating: true }), { recording: true, controls: ["stop", "mic", "send"], canSend: true });
});

test("composer controls without dictation: Send, and while running Stop alone until there's text", () => {
  const base = { dictating: false, running: false, hasContent: false, dictationAvailable: false };
  assert.deepEqual(composerActionMode(base).controls, ["send"]);
  assert.deepEqual(composerActionMode({ ...base, running: true }).controls, ["stop"]);
  assert.deepEqual(composerActionMode({ ...base, running: true, hasContent: true }).controls, ["stop", "send"]);
});
