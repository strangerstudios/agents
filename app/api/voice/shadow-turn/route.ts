/**
 * POST /api/voice/shadow-turn — opt-in Smart Turn v3.2 shadow scoring endpoint
 * (feature `chat.voice`). Returns `{ configured: false }` with HTTP 200 when
 * `VOICE_SMART_TURN_URL` is unset so clients can feature-detect without errors.
 */

import { getApiSession } from "@/lib/api-auth";
import { isFeatureEnabled } from "@/lib/features";
import { handleShadowTurnPost } from "@/lib/voice-turn-telemetry";

export async function POST(request: Request) {
  return handleShadowTurnPost(request, {
    isVoiceEnabled: () => isFeatureEnabled("chat.voice"),
    getSession: (req) => getApiSession(req),
  });
}
