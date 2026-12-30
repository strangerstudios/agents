/**
 * Shared server-side thread context builder for Live Realtime endpoints
 * (`/api/voice/realtime/session` and `/api/voice/realtime/instructions`).
 */

import { appConfig } from "@/config/app";
import { getAgent } from "@/lib/agents";
import { getMessagesForThread, getThread } from "@/lib/db";
import { decisionModeOf } from "@/lib/orchestrator/enabled";
import { parseAgentVoiceMap, readAgentVoiceMeta } from "@/lib/voice-tts";
import type { LiveRecapLine, LiveSessionContext } from "@/lib/voice-realtime";
import { checkThreadWorkspaceFilesAccess } from "@/lib/workspace-ui-actions";
import { getWorkspace } from "@/lib/workspaces";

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

/** Resolve thread persona, per-agent voice/style, workspace name, tools, and recent recap. */
export function resolveThreadLiveContext(
  threadId: string,
  userId: number,
  isAdmin: boolean,
): LiveSessionContext {
  const thread = getThread(threadId);
  const agentId = thread?.agent_id ?? null;
  const agent = agentId ? getAgent(agentId) : null;
  const agentName = agent?.name || appConfig.name || "Assistant";
  const decisionMode = decisionModeOf(threadId);
  const hasOrchestratorTools = decisionMode !== null;
  const isOrchestratorThread = decisionMode === "orchestrator";
  const hasWorkspaceFiles = checkThreadWorkspaceFilesAccess(threadId, { userId, isAdmin }).ok;
  const workspace = thread?.workspace_id ? getWorkspace(thread.workspace_id) : null;
  const workspaceName = workspace?.name ?? null;

  let agentVoice: string | null = null;
  let agentVoiceInstructions: string | null = null;
  if (agentId) {
    const agentMap = parseAgentVoiceMap(appConfig.llm.voiceTtsAgentVoices);
    const meta = readAgentVoiceMeta(agentId, appConfig.paths.dataDir);
    agentVoice = agentMap[agentId.trim().toLowerCase()] ?? meta.voice ?? null;
    agentVoiceInstructions = meta.voiceInstructions;
  }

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
    agentVoice,
    agentVoiceInstructions,
    workspaceName,
    appName: appConfig.name || null,
    appUrl: appConfig.url || null,
    hasOrchestratorTools,
    isOrchestratorThread,
    hasWorkspaceFiles,
    recapLines: recapLines.slice(-6),
  };
}
