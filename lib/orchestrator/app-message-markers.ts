/**
 * Fixed openings of the messages the app itself sends into a session (worker digests, card pings,
 * compaction hand-backs). Import-free so the senders and the chat view's fold detector
 * (lib/sessions/app-messages.ts) share the exact shapes. Unfiled-ask nudges keep theirs in unfiled-ask.ts.
 */

/** What a worker did, as each digest line states it. */
export const WORKER_EVENT_VERBS = {
  worker_done: "finished",
  worker_blocked: "is blocked",
  worker_gone: "exited unexpectedly",
  worker_stalled: "is stalled",
} as const;
export type WorkerEventType = keyof typeof WORKER_EVENT_VERBS;

/** One worker event as a digest line: `"<title>" (<worker thread id>) <verb>[: "<detail>"]`. */
export function workerEventSummary(title: string, workerThreadId: string, type: WorkerEventType, detail?: string | null): string {
  return `"${title}" (${workerThreadId}) ${WORKER_EVENT_VERBS[type]}${detail ? `: "${detail}"` : ""}`;
}

/** A one-event worker digest: `[Worker update] <summary> — <next step>`. */
export const WORKER_UPDATE_LEAD = "[Worker update]";
/** A multi-event worker digest opens `[Worker updates: N]` and ends `Next: <next step>`. */
export const WORKER_UPDATES_LEAD = "[Worker updates:";
/** The next step a worker digest ends with, when a worker is blocked or asking. */
export const WAKE_ACTION_BLOCKED = "unblock or escalate as a 1-3-1 decision; verify finished output or wrap up.";
/** The next step a worker digest ends with, when every event is a finished worker. */
export const WAKE_ACTION_DONE = "verify output, surface a 1-3-1 decision if needed, or wrap up.";

export const HANDBACK_LEAD = "[Compaction hand-back]";
export const HANDBACK_INTRO = `${HANDBACK_LEAD} Your context was just compacted. Live state from the app database follows; reply with one line and carry on.`;

/** How a card answer reaches its chat: `[Decision #N <verb>] ...`. */
export type DecisionPingVerb = "resolved" | "done" | "handed off" | "reopened";
export function decisionPingLead(seq: number, verb: DecisionPingVerb): string {
  return `[Decision #${seq} ${verb}]`;
}
/** Fixed tail of an action card's `done` ping title. */
export const DECISION_DONE_TAIL = ": user says it's done. Verify.";
/** Fixed tail of an action card's `handed off` ping: the user owns the rest, so the agent drops it. */
export const DECISION_HANDOFF_TAIL = ": the user is taking it from here. Your part is done: do not verify it, follow up on it, or schedule a check-in.";

/** A periodic check-in while workers run: `[Heartbeat] N workers running ...`, ending `Next: <HEARTBEAT_NEXT>`. */
export const HEARTBEAT_LEAD = "[Heartbeat]";
/** The whole reply to a heartbeat when nothing needs the user; the chat view folds it into the heartbeat row. */
export const HEARTBEAT_QUIET_REPLY = "Heartbeat: all on track.";
export const HEARTBEAT_NEXT = `look at the workers marked ⚠ (their screen: GET /api/sessions/<id>/transcript?limit=20). Tell the user only what is unexpected: stuck, blocked, over time, or finished and not followed up. If nothing is, reply with exactly "${HEARTBEAT_QUIET_REPLY}" and nothing else. Keep the board current and add Suggested next items for follow-up work you see.`;
/** The user moved a board item: `[Board] The user ...` (one line). */
export const BOARD_LEAD = "[Board]";
