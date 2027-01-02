/**
 * GET /api/voice/config — returns the instance's active Dictate TTS provider
 * and validated, provider-compatible custom DSP voice presets (feature `chat.voice`).
 */

import { appConfig } from "@/config/app";
import { getApiSession } from "@/lib/api-auth";
import { isFeatureEnabled } from "@/lib/features";
import { handleVoiceConfigGet, loadVoicePresets } from "@/lib/voice-presets";
import { buildTtsSpeechUrl, resolveTtsProvider } from "@/lib/voice-tts";

export async function GET(request: Request) {
  let serverProvider: "gemini" | "xai" | "openai-compat" = "gemini";
  try {
    const url = buildTtsSpeechUrl(appConfig.llm.voiceTtsBaseUrl, appConfig.llm.voiceTtsModel);
    serverProvider = resolveTtsProvider(url);
  } catch {
    serverProvider = "gemini";
  }

  return handleVoiceConfigGet(request, {
    isVoiceEnabled: () => isFeatureEnabled("chat.voice"),
    getSession: (req) => getApiSession(req),
    serverProvider,
    loadPresets: () => loadVoicePresets({ filePath: appConfig.llm.voicePresetsPath || undefined }),
  });
}
