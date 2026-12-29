/**
 * POST /api/voice/realtime/instructions — return freshly server-composed Live
 * Realtime instructions for an owned thread + requested delivery tone/style note
 * so mid-call `session.update` never wipes server-pinned persona/leash/safety rules.
 */

import { isFeatureEnabled } from "@/lib/features";
import { requireThreadAccess } from "@/lib/thread-auth";
import { handleVoiceRealtimeInstructionsPost } from "@/lib/voice-realtime";
import { resolveThreadLiveContext } from "@/lib/voice-realtime-context";

export async function POST(request: Request) {
  return handleVoiceRealtimeInstructionsPost(request, {
    isVoiceEnabled: () => isFeatureEnabled("chat.voice"),
    requireThreadOwner: (threadId, req) => requireThreadAccess(threadId, true, req),
    resolveLiveContext: (threadId, userId, isAdmin) =>
      resolveThreadLiveContext(threadId, userId, Boolean(isAdmin)),
  });
}
