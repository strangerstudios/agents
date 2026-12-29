/**
 * POST /api/transcribe — speech-to-text for composer dictation (`chat.dictation`)
 * and inline voice mode (`chat.voice`).
 * Body: multipart form with `file` (the recorded clip) and optional `prompt` (vocabulary hint). Returns { text }.
 */

import { appConfig } from "@/config/app";
import { getApiSession } from "@/lib/api-auth";
import { isFeatureEnabled } from "@/lib/features";
import {
  DICTATION_MAX_BYTES,
  TranscribeError,
  isTranscribeEnabled,
  sanitizeTranscribePrompt,
  transcribeClip,
} from "@/lib/transcribe";

// Room for the multipart envelope around the clip.
const FORM_OVERHEAD_BYTES = 64 * 1024;

export async function POST(request: Request) {
  if (!isTranscribeEnabled(isFeatureEnabled)) return Response.json({ error: "Not found" }, { status: 404 });
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });

  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > DICTATION_MAX_BYTES + FORM_OVERHEAD_BYTES) {
    return Response.json({ error: "That recording is too long to transcribe. Try a shorter one." }, { status: 413 });
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return Response.json({ error: "Expected a multipart form with a file" }, { status: 400 });
  }
  const file = formData.get("file");
  if (!(file instanceof Blob)) return Response.json({ error: "No audio file provided" }, { status: 400 });
  const rawPrompt = formData.get("prompt");
  const prompt = typeof rawPrompt === "string" ? sanitizeTranscribePrompt(rawPrompt) : undefined;

  try {
    const text = await transcribeClip(file, {
      apiKey: appConfig.llm.openaiApiKey,
      model: appConfig.llm.openaiTranscribeModel,
      prompt,
      signal: request.signal,
    });
    return Response.json({ text });
  } catch (err) {
    if (err instanceof TranscribeError) {
      if (err.status >= 500) console.error("[transcribe]", err.message, err.detail ?? "");
      return Response.json({ error: err.message }, { status: err.status });
    }
    console.error("[transcribe]", err);
    return Response.json({ error: "Transcription failed" }, { status: 500 });
  }
}
