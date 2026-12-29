/**
 * POST & DELETE /api/voice/realtime/session — server-side OpenAI Realtime WebRTC
 * SDP relay & call hangup (feature `chat.voice`).
 *
 * Exchanges browser SDP offers against OpenAI /v1/realtime/calls with server-pinned
 * session config so zero OpenAI credentials or ephemeral keys ever reach the browser.
 */

import { appConfig } from "@/config/app";
import { getAgent } from "@/lib/agents";
import { getApiSession } from "@/lib/api-auth";
import { getMessagesForThread, getThread } from "@/lib/db";
import { isFeatureEnabled } from "@/lib/features";
import { decisionModeOf } from "@/lib/orchestrator/enabled";
import { requireThreadAccess } from "@/lib/thread-auth";
import { checkThreadWorkspaceFilesAccess } from "@/lib/workspace-ui-actions";
import {
  handleVoiceRealtimeSessionDelete,
  handleVoiceRealtimeSessionPost,
  type LiveRecapLine,
  type LiveSessionContext,
  type VoiceRealtimeRouteDeps,
} from "@/lib/voice-realtime";

function extractMessageText(partsJson: string): string {
  try {
    const parsed = JSON.parse(partsJson) as unknown;
    if (!Array.isArray(parsed)) return "";
    const out: string[] = [];
    for (const part of parsed) {
      if (
        part &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string"
      ) {
        const t = (part as { text: string }).text.trim();
        if (t) out.push(t);
      }
    }
    return out.join(" ").trim();
  } catch {
    return "";
  }
}

function resolveThreadLiveContext(threadId: string, userId: number, isAdmin: boolean): LiveSessionContext {
  const thread = getThread(threadId);
  const agent = thread?.agent_id ? getAgent(thread.agent_id) : null;
  const agentName = agent?.name || appConfig.name || "Assistant";
  const hasOrchestratorTools = decisionModeOf(threadId) !== null;
  const hasWorkspaceFiles = checkThreadWorkspaceFilesAccess(threadId, { userId, isAdmin }).ok;

  const messages = getMessagesForThread(threadId);
  const recapLines: LiveRecapLine[] = [];
  for (const msg of messages) {
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    const text = extractMessageText(msg.parts);
    if (!text) continue;
    recapLines.push({ role: msg.role, text });
  }

  return {
    agentName,
    hasOrchestratorTools,
    hasWorkspaceFiles,
    recapLines: recapLines.slice(-6),
  };
}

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
