import { buildSystemPrompt } from "@/lib/system-prompt";
import { getSessionFromCookie } from "@/lib/auth";
import { getMessagesForThread, getThread } from "@/lib/db";
import { storedMessageText } from "@/lib/message-text";
import { requireThreadAccess } from "@/lib/thread-auth";
import { requireAdminResponse } from "@/lib/admin";
import "@/lib/plugins/registry";
import { applyFilters } from "@/lib/plugins/hooks";
import {
  filterPromptSectionsForWorkspacePolicy,
  getWorkspace,
  resolveWorkspacePolicy,
  type PluginPromptSection,
  type WorkspacePolicyContext,
} from "@/lib/workspaces";

export async function GET(request: Request) {
  const rawSession = await getSessionFromCookie();
  // Debug prompt inspection is admin-only (exposes full system prompt)
  const denied = requireAdminResponse(rawSession);
  if (denied) return denied;
  // After requireAdminResponse passes, session is guaranteed non-null
  const session = rawSession!;

  const url = new URL(request.url);
  const threadId = url.searchParams.get("threadId") || "debug";
  // Optional: simulate the prompt as if a skill were active. Lets us verify
  // skill manifest `requires:` resolution (persona, force-loaded refs)
  // without having to create a real chat thread.
  const skillId = url.searchParams.get("skillId");
  if (threadId !== "debug") {
    const auth = await requireThreadAccess(threadId, false, request);
    if (!auth.ok) return auth.response;
  }
  const latestUserQuery =
    threadId !== "debug"
      ? [...getMessagesForThread(threadId)]
          .reverse()
          .find((message) => message.role === "user")
      : null;

  // Mirror the chat route's per-thread agent resolution so the inspector
  // shows the same identity the chat actually loads. Query param overrides
  // the thread's stored agent_id (useful for debug "what would Expert see").
  const queryAgentId = url.searchParams.get("agentId");
  const threadAgentId =
    threadId !== "debug" ? getThread(threadId)?.agent_id ?? null : null;
  const agentSlug = queryAgentId ?? threadAgentId;
  const thread = threadId !== "debug" ? getThread(threadId) : null;
  const workspace = thread?.workspace_id ? getWorkspace(thread.workspace_id) : null;
  const workspacePolicy = resolveWorkspacePolicy(workspace);
  const pluginContext: WorkspacePolicyContext = {
    workspace,
    workspacePolicy,
    activeAgentSlug: agentSlug,
    threadId: threadId !== "debug" ? threadId : null,
    user: { userId: session.userId, email: session.email, role: session.role, capabilities: session.capabilities },
    voiceId: url.searchParams.get("voiceId"),
  };

  // Build the system prompt the same way the chat route does
  const systemSections = await buildSystemPrompt(
    latestUserQuery ? storedMessageText(latestUserQuery.parts) || "debug prompt viewer" : "debug prompt viewer",
    {
      userId: session.userId,
      email: session.email,
      name: session.name,
      role: session.role,
    },
    {
      skillId,
      threadId: threadId !== "debug" ? threadId : undefined,
      agentSlug,
      workspace,
    },
  );
  const pluginSections = filterPromptSectionsForWorkspacePolicy(
    applyFilters("system:promptSections", [] as PluginPromptSection[], pluginContext),
    workspacePolicy,
  );
  if (pluginSections.length > 0) {
    systemSections.push({ role: "system", content: pluginSections.join("\n\n") });
  }

  const sections = systemSections.map((s, i) => {
    const charCount = s.content.length;
    const estimatedTokens = Math.ceil(charCount / 4); // rough estimate
    const cached = !!s.providerOptions?.anthropic?.cacheControl;
    return {
      label: i === 0 ? "Stable (identity + rules + context)" : "Volatile (memories + metadata)",
      charCount,
      estimatedTokens,
      cached,
      preview: s.content.slice(0, 200) + (s.content.length > 200 ? "..." : ""),
    };
  });

  const totalChars = sections.reduce((sum, s) => sum + s.charCount, 0);
  const totalEstimatedTokens = sections.reduce((sum, s) => sum + s.estimatedTokens, 0);

  return Response.json({
    debug: { sections, totalChars, totalEstimatedTokens },
    fullSections: systemSections.map((s) => s.content),
    threadId,
  });
}
