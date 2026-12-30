/**
 * POST & DELETE /api/voice/live/session — server-side OpenAI GPT-Live 1.2 WebRTC
 * SDP relay & usage settlement (feature `chat.voice`).
 *
 * Exchanges browser SDP offers against OpenAI POST /v1/live/sessions with server-pinned
 * `delegation: { type: "client" }` config so zero credentials ever reach the browser.
 */

import { appConfig } from "@/config/app";
import { getApiSession } from "@/lib/api-auth";
import { isFeatureEnabled } from "@/lib/features";
import { requireThreadAccess } from "@/lib/thread-auth";
import { resolveThreadLiveContext } from "@/lib/voice-realtime-context";
import {
  handleVoiceLiveSessionDelete,
  handleVoiceLiveSessionPost,
  type VoiceLiveRouteDeps,
} from "@/lib/voice-live-engine";

function buildRouteDeps(): VoiceLiveRouteDeps {
  return {
    isVoiceEnabled: () => isFeatureEnabled("chat.voice"),
    requireThreadOwner: (threadId, req) => requireThreadAccess(threadId, true, req),
    getSession: (req) => getApiSession(req),
    resolveLiveContext: (threadId, userId, isAdmin) =>
      resolveThreadLiveContext(threadId, userId, Boolean(isAdmin)),
    config: {
      openaiApiKey: appConfig.llm.openaiApiKey,
      liveModel: appConfig.llm.openaiLiveModel,
      liveVoice: appConfig.llm.openaiLiveVoice,
      liveDailyMinutes: appConfig.llm.openaiRealtimeLiveDailyMinutes,
    },
  };
}

export async function POST(request: Request) {
  return handleVoiceLiveSessionPost(request, buildRouteDeps());
}

export async function DELETE(request: Request) {
  return handleVoiceLiveSessionDelete(request, buildRouteDeps());
}
