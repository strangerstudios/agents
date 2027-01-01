/**
 * POST /api/voice/summarize — fast small-model spoken summary endpoint for long
 * Dictate replies (feature `chat.voice`), with 1.2s timeout, deterministic fallback,
 * and optional `<!-- spoken: ... -->` zero-LLM fast path.
 */

import { appConfig } from "@/config/app";
import { getApiSession } from "@/lib/api-auth";
import { isFeatureEnabled } from "@/lib/features";
import { handleVoiceSummarizePost } from "@/lib/voice-summarize";

export async function POST(request: Request) {
  return handleVoiceSummarizePost(request, {
    isVoiceEnabled: () => isFeatureEnabled("chat.voice"),
    getSession: (req) => getApiSession(req),
    config: {
      geminiApiKey: appConfig.llm.geminiApiKey,
      openaiApiKey: appConfig.llm.openaiApiKey,
      model: process.env.VOICE_SUMMARIZE_MODEL || "",
    },
  });
}
