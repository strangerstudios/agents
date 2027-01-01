import { getApiSession } from "@/lib/api-auth";
import { resolveDecisionAtomic } from "@/lib/orchestrator/store";
import { decisionOffResponse, decisionsOffResponse } from "@/lib/orchestrator/enabled";

/**
 * Resolve a pending decision atomically (CAS pending -> resolving -> resolved).
 * Returns 202 when delivery into a live orchestrator session runs detached,
 * 200 when recorded inline, 409 on double-tap/replay, and 410 if expired.
 * `outcome: "handoff"` closes an action card as the user's to finish (400 on a choice card).
 * `via: "chat"` (unscoped API key only) is the agent closing a card it settled in chat, including
 * one waiting on it after a "Re: Decision #N" reply; it never prompts the agent back.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const off = decisionsOffResponse();
  if (off) return off;
  const session = await getApiSession(request, { scope: "inbox:write" });
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  const { id } = await params;
  const offDecision = decisionOffResponse(id);
  if (offDecision) return offDecision;

  let body: Record<string, unknown> = {};
  try { body = await request.json(); } catch { /* empty body picks recommended option */ }

  const rawVia = typeof body.via === "string" ? body.via : "card";
  // "chat" is the orchestrator closing a card it settled in chat (its briefing says to POST via:"chat").
  // Only an unscoped API key, the agent's own, may claim it: phone and inbox clients hold scoped keys
  // and the web app uses cookies, so they still get answered_in_chat for a card the agent owns now.
  const agentKey = session.authMethod === "api-key" && !session.scopes?.length;
  const via = rawVia === "chat" && agentKey ? "chat" : rawVia === "swipe" || rawVia === "api" || rawVia === "voice" ? rawVia : "card";

  const result = resolveDecisionAtomic({
    id,
    userId: session.userId,
    chosenIndex: typeof body.chosenIndex === "number" ? body.chosenIndex : null,
    chosenLabel: typeof body.chosenLabel === "string" ? body.chosenLabel : null,
    note: typeof body.note === "string" ? body.note : null,
    via,
    notifyThread: body.notifyThread !== false,
    clientDelivery: body.clientDelivery === true,
    rationale: typeof body.rationale === "string" ? body.rationale : null,
    // Action cards: Dismiss (handoff) closes the card without claiming Done.
    handoff: body.outcome === "handoff",
  });

  if (!result.ok) {
    return Response.json(
      { error: result.code, alreadyResolved: result.code === "already_resolved", decision: result.decision ?? null },
      { status: result.status },
    );
  }

  return Response.json(
    {
      ok: true,
      detached: result.detached,
      delivered: result.delivered,
      pendingClientDelivery: !!result.pendingClientDelivery,
      deliveryMessage: result.deliveryMessage,
      decision: result.decision,
    },
    { status: result.detached ? 202 : 200 },
  );
}
