/**
 * POST & DELETE /api/voice/realtime/session — server-side OpenAI Realtime WebRTC
 * SDP relay & call hangup (feature `chat.voice`).
 *
 * Exchanges browser SDP offers against OpenAI /v1/realtime/calls with server-pinned
 * session config so zero OpenAI credentials or ephemeral keys ever reach the browser.
 */

import { appConfig } from "@/config/app";
import { getApiSession } from "@/lib/api-auth";
import { isFeatureEnabled } from "@/lib/features";
import { requireThreadAccess } from "@/lib/thread-auth";
import { resolveThreadLiveContext } from "@/lib/voice-realtime-context";
import {
  handleVoiceRealtimeSessionDelete,
  handleVoiceRealtimeSessionPost,
  type VoiceRealtimeRouteDeps,
} from "@/lib/voice-realtime";

function buildRouteDeps(): VoiceRealtimeRouteDeps {
  return {
    isVoiceEnabled: () => isFeatureEnabled("chat.voice"),
    isDictationEnabled: () => isFeatureEnabled("chat.dictation"),
    requireThreadOwner: (threadId, req) => requireThreadAccess(threadId, true, req),
    getSession: (req) => getApiSession(req),
    resolveLiveContext: (threadId, userId, isAdmin) => resolveThreadLiveContext(threadId, userId, Boolean(isAdmin)),
    config: {
      openaiApiKey: appConfig.llm.openaiApiKey,
      transcribeModel: appConfig.llm.openaiRealtimeTranscribeModel,
      transcribeLanguage: appConfig.llm.openaiRealtimeTranscribeLanguage,
      liveModel: appConfig.llm.openaiRealtimeLiveModel,
      liveTranscribeModel: appConfig.llm.openaiRealtimeLiveTranscribeModel,
      liveVoice: appConfig.llm.openaiRealtimeLiveVoice,
      ttsVoice: appConfig.llm.voiceTtsVoice,
      asrVocabHints: process.env.VOICE_ASR_VOCAB_HINTS || "",
      liveDailyMinutes: appConfig.llm.openaiRealtimeLiveDailyMinutes,
    },
  };
}

export async function POST(request: Request) {
  return handleVoiceRealtimeSessionPost(request, buildRouteDeps());
}

export async function DELETE(request: Request) {
  return handleVoiceRealtimeSessionDelete(request, buildRouteDeps());
}
