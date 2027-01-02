/**
 * POST /api/voice/claim-check — lightweight anti-fabrication guard for Live Voice
 * spoken replies when zero mutating tools executed on a turn (feature `chat.voice`).
 */

import { appConfig } from "@/config/app";
import { getApiSession } from "@/lib/api-auth";
import { isFeatureEnabled } from "@/lib/features";
import {
  DEFAULT_VOICE_CLAIM_CHECK_MODEL,
  handleVoiceClaimCheckPost,
} from "@/lib/voice-claim-check";

export async function POST(request: Request) {
  return handleVoiceClaimCheckPost(request, {
    isVoiceEnabled: () => isFeatureEnabled("chat.voice"),
    getSession: (req) => getApiSession(req),
    config: {
      openaiApiKey: appConfig.llm.openaiApiKey,
      model: process.env.VOICE_CLAIM_CHECK_MODEL || DEFAULT_VOICE_CLAIM_CHECK_MODEL,
    },
  });
}
