import { requireOwnedSessionThreadCaller, sessionErrorResponse, startKeyShellRefusal } from "@/lib/sessions/guard";
import { getSession, promptSession } from "@/lib/sessions/service";
import { getThread, updateThread } from "@/lib/db";
import { publishInboxChange } from "@/lib/inbox-events";
import { sessionTitleChange } from "@/lib/session-titles";
import { runSmartTitlesPass } from "@/lib/smart-titles-pass";
import { parseAttachmentIds } from "@/lib/sessions/attachments";
import { noteDecisionChatReply } from "@/lib/orchestrator/store";
import { decisionsEnabled, threadServesDecisions } from "@/lib/orchestrator/enabled";

/** Type a prompt into the session (steers if the harness is mid-turn). A `sessions:start` key may call this. */
export async function POST(request: Request, ctx: { params: Promise<{ threadId: string }> }) {
  const owned = await requireOwnedSessionThreadCaller(request, ctx.params, { scope: "sessions:start" });
  if (owned instanceof Response) return owned;
  const { threadId, caller } = owned;
  const shellRefused = startKeyShellRefusal(caller, getSession(threadId)?.harness);
  if (shellRefused) return shellRefused;
  let body: { text?: unknown; clientId?: unknown; attachmentIds?: unknown };
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  if (typeof body.text !== "string") return Response.json({ error: "text is required" }, { status: 400 });
  try {
    const ids = parseAttachmentIds(body.attachmentIds);
    if (!body.text.trim() && !ids.length) return Response.json({ error: "text is required" }, { status: 400 });
    // A start key reaches agents only, never the shell an exited agent leaves behind.
    const result = await promptSession(threadId, body.text, typeof body.clientId === "string" ? body.clientId : null, caller.userId, ids, { agentOnly: caller.startKey === true });
    retitle(threadId, body.text);
    if (decisionsEnabled() && threadServesDecisions(threadId)) {
      try { noteDecisionChatReply(threadId, caller.userId, body.text); } catch (err) { console.error("[orchestrator] chat reply mark failed:", err); }
    }
    return Response.json(result);
  } catch (err) {
    return sessionErrorResponse(err);
  }
}

// The prompt is already delivered: a failed title write is logged, never reported as a failed send.
function retitle(threadId: string, text: string) {
  try {
    const thread = getThread(threadId);
    const title = thread ? sessionTitleChange(thread.title, thread.title_manual, text) : null;
    if (!title) return;
    updateThread(threadId, { title, titleManual: false });
    publishInboxChange(threadId);
    // The prompt that titles an untitled chat is its first; "New chat" is a reset, not a prompt.
    if (title !== "New chat") runSmartTitlesPass(threadId, text);
  } catch (err) {
    console.error("[sessions] retitle failed:", err);
  }
}
