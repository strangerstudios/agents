/**
 * POST /api/voice/speak — inline Voice Mode TTS proxy (feature `chat.voice`).
 * Body: JSON { text, agentId? }. Streams synthesized audio back.
 */

import { appConfig } from "@/config/app";
import { getApiSession } from "@/lib/api-auth";
import { isFeatureEnabled } from "@/lib/features";
import { handleVoiceSpeakPost, readAgentVoiceMeta } from "@/lib/voice-tts";

export async function POST(request: Request) {
  return handleVoiceSpeakPost(request, {
    isVoiceEnabled: () => isFeatureEnabled("chat.voice"),
    getSession: (req) => getApiSession(req),
    config: {
      baseUrl: appConfig.llm.voiceTtsBaseUrl,
      voiceTtsApiKey: appConfig.llm.voiceTtsApiKey,
      geminiApiKey: appConfig.llm.geminiApiKey,
      openaiApiKey: appConfig.llm.openaiApiKey,
      model: appConfig.llm.voiceTtsModel,
      defaultVoice: appConfig.llm.voiceTtsVoice,
      responseFormat: appConfig.llm.voiceTtsFormat,
      language: appConfig.llm.voiceTtsLanguage,
      agentVoicesRaw: appConfig.llm.voiceTtsAgentVoices,
      voicePresetsPath: appConfig.llm.voicePresetsPath,
    },
    readAgentVoiceMeta: (agentId) => readAgentVoiceMeta(agentId, appConfig.paths.dataDir),
  });
}
