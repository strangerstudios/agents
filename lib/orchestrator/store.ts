/**
 * Server-side orchestrator decision queue and managed worker links.
 *
 * Uses atomic compare-and-swap (pending -> resolving -> resolved) so double-taps
 * and concurrent callers are idempotent. For live harness sessions, rows stay in
 * `resolving` until detached `promptSession()` succeeds (reverting to `pending`
 * on failure) so the HTTP handler returns 202 Accepted without silently dropping
 * failed deliveries.
 */
import { createId, getDb, getThread } from "@/lib/db";
import { publishInboxChange } from "@/lib/inbox-events";
import { isArchived, parseStamp } from "@/lib/inbox-state";
import { closeSession, getSession, promptSession } from "@/lib/sessions/service";
import { sessionLive } from "@/lib/sessions/watcher";
import { noteCardFiled } from "./nudges";
import { DECISION_DONE_TAIL, DECISION_HANDOFF_TAIL, decisionPingLead } from "./app-message-markers";
import { extractDecisionBlocks, normalizeSteps, type DecisionOption, type ParsedDecisionBlock } from "./parser";
export { normalizeSteps };
import { parentOrchestratorOf, topOrchestratorOf, workerDepth, MAX_WORKER_DEPTH } from "./links";
import { decisionModeOf } from "./enabled";
import { getTask } from "./tasks";

export type DecisionStatus = "pending" | "resolving" | "resolved" | "resolved_in_chat" | "dismissed" | "expired";
export type DecisionPriority = "high" | "normal" | "low";
export type DecisionReversibility = "reversible" | "irreversible" | "unknown";
/** "choice": a 1-3-1 pick. "action": a task the user does themselves, answered with Done. */
export type DecisionKind = "choice" | "action";
export type DecisionAction = "choose" | "done" | "snooze" | "help" | "handoff" | "unsnooze" | "dismiss" | "chat" | "reopen";
export const ACTION_DONE_LABEL = "Done";
/** Stored as the chosen label when the user closes an action card as theirs to finish. */
export const ACTION_HANDOFF_LABEL = "I'll take it from here";
export const ACTION_SNOOZE_MINUTES = 120;
export const CHOICE_SNOOZE_MINUTES = 30;
/** A card answered in chat waits on the orchestrator this long, then counts as pending again. */
export const CHAT_ANSWER_HOLD_HOURS = 24;
/** An action card whose "I'll do it later" snooze is still running: out of the deck and the counts. */
const snoozedSql = (p: string) => `${p}kind = 'action' AND ${p}snoozed_until IS NOT NULL AND ${p}snoozed_until > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;
const awaitingSql = (col: string) => `${col} IS NOT NULL AND ${col} > strftime('%Y-%m-%d %H:%M:%f', 'now', '-${CHAT_ANSWER_HOLD_HOURS} hours')`;

function chatAnswerHolding(at: string | null): boolean {
  if (!at) return false;
  const ms = Date.parse(`${at.replace(" ", "T")}Z`);
  return Number.isFinite(ms) && ms > Date.now() - CHAT_ANSWER_HOLD_HOURS * 3_600_000;
}

export type OrchestratorDecision = {
  id: string;
  threadId: string;
  userId: number;
  workerThreadId: string | null;
  workerTitle: string | null;
  workerStatus: string | null;
  sourceKey: string | null;
  seq: number;
  title: string;
  problem: string;
  options: DecisionOption[];
  recommendedIndex: number | null;
  recommendationReason: string | null;
  priority: DecisionPriority;
  reversibility: DecisionReversibility;
  category: string | null;
  confidence: number | null;
  evidence: string[];
  status: DecisionStatus;
  chosenIndex: number | null;
  chosenLabel: string | null;
  matchedRecommendation: boolean | null;
  resolutionNote: string | null;
  resolvedVia: string | null;
  snoozedUntil: string | null;
  /** Action card snoozed with "I'll do it later": hidden from the deck and the counts until snoozedUntil. */
  snoozed: boolean;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  /** Derived predicate: true only while this decision can actually be answered and routed. */
  canRespond: boolean;
  kind: DecisionKind;
  /** Action cards: short steps for the user (commands in backticks). */
  steps: string[];
  /** What a client may offer on this card. */
  allowedActions: DecisionAction[];
  /** The user answered from chat; pending until the orchestrator resolves or reopens it. */
  awaitingOrchestrator: boolean;
  chatAnsweredAt: string | null;
  /** Action cards: last outcome (done / snoozed / help / handed_off). */
  actionOutcome: string | null;
  snoozeCount: number;
  helpCount: number;
  /** Action cards: ms from creation to Done. */
  doneAfterMs: number | null;
  /** Task-ledger task this card is about. */
  taskId: string | null;
  /** What the orchestrator did with the answer and why; written once at resolve. */
  rationale: string | null;
};

export type ManagedWorker = {
  orchestratorThreadId: string;
  workerThreadId: string;
  title: string;
  roleLabel: string | null;
  harness: string | null;
  model: string | null;
  /** Reasoning effort the worker's session launched with (low…max); null = harness default or no session. */
  effort: string | null;
  /** The worker's ledger task (its open one, else the latest), that task's attempt number, and its spend so far; null without one. */
  taskId: string | null;
  attempt: number | null;
  spentUsd: number | null;
  status: "working" | "blocked" | "idle" | "ended" | "chat";
  sessionOpen: boolean;
  archived: boolean;
  pendingArchive: boolean;
  preview: string;
  pendingDecisions: number;
  /** Active managed workers this worker spawned itself (they nest under it). */
  subWorkers: number;
  updatedAt: string;
  linkedAt: string;
  /** How long the orchestrator expected this run to take (minutes), or null. */
  expectedMinutes: number | null;
  /** When the session's status last changed (e.g. started working), or null. */
  statusSince: string | null;
};

type DecisionRow = {
  id: string;
  thread_id: string;
  user_id: number;
  worker_thread_id: string | null;
  worker_title: string | null;
  worker_closed_at: string | null;
  worker_archived_at: string | null;
  worker_last_reply_at: string | null;
  worker_harness: string | null;
  worker_last_status: string | null;
  source_key: string | null;
  seq: number;
  title: string;
  problem: string;
  options_json: string;
  recommended_index: number | null;
  recommendation_reason: string | null;
  priority: DecisionPriority;
  reversibility: DecisionReversibility;
  category: string | null;
  confidence: number | null;
  evidence_json: string;
  status: DecisionStatus;
  chosen_index: number | null;
  chosen_label: string | null;
  matched_recommendation: number | null;
  resolution_note: string | null;
  resolved_via: string | null;
  snoozed_until: string | null;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
  kind: string | null;
  steps_json: string | null;
  chat_answered_at: string | null;
  snooze_count: number | null;
  help_count: number | null;
  action_outcome: string | null;
  done_after_ms: number | null;
  task_id: string | null;
  rationale: string | null;
};

const DECISION_SELECT = `
  SELECT d.*,
         wt.title AS worker_title,
         wt.last_reply_at AS worker_last_reply_at,
         wm.archived_at AS worker_archived_at,
         ws.harness AS worker_harness,
         ws.closed_at AS worker_closed_at,
         ws.last_status AS worker_last_status
    FROM orchestrator_decisions d
    LEFT JOIN threads wt ON wt.id = d.worker_thread_id
    LEFT JOIN thread_marks wm ON wm.thread_id = d.worker_thread_id AND wm.user_id = d.user_id
    LEFT JOIN agent_sessions ws ON ws.thread_id = d.worker_thread_id
`;

function safeJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/** Strip newlines and control chars before injecting user/decision text into a harness prompt. */
function singleLine(s: string, max = 240): string {
  return s.replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function workerLiveStatus(r: Pick<DecisionRow, "worker_thread_id" | "worker_harness" | "worker_closed_at" | "worker_last_status">): string | null {
  if (!r.worker_thread_id) return null;
  if (!r.worker_harness) return "chat";
  if (r.worker_closed_at) return "ended";
  const live = sessionLive(r.worker_thread_id);
  const st = live?.status ?? r.worker_last_status ?? "idle";
  if (st === "done") return "idle";
  return st;
}

function workerIsArchived(r: Pick<DecisionRow, "worker_thread_id" | "worker_archived_at" | "worker_last_reply_at">): boolean {
  return !!r.worker_thread_id && isArchived({ archived_at: r.worker_archived_at, last_reply_at: r.worker_last_reply_at });
}

/** Single derived answerability predicate so unroutable cards never stay actionable. */
export function canRespondToDecision(r: Pick<DecisionRow, "status" | "worker_thread_id" | "worker_archived_at" | "worker_last_reply_at"> & { chat_answered_at?: string | null }): boolean {
  if (r.status !== "pending") return false;
  // Answered in chat: the orchestrator closes it from that answer, not a card tap.
  if (chatAnswerHolding(r.chat_answered_at ?? null)) return false;
  if (workerIsArchived(r)) return false;
  return true;
}

function toDecision(r: DecisionRow): OrchestratorDecision {
  const kind: DecisionKind = r.kind === "action" ? "action" : "choice";
  const snoozed = kind === "action" && r.status === "pending" && !!r.snoozed_until && r.snoozed_until > new Date().toISOString();
  return {
    id: r.id,
    threadId: r.thread_id,
    userId: r.user_id,
    workerThreadId: r.worker_thread_id,
    workerTitle: r.worker_title,
    workerStatus: workerLiveStatus(r),
    sourceKey: r.source_key,
    seq: r.seq,
    title: r.title,
    problem: r.problem,
    options: safeJsonArray<DecisionOption>(r.options_json),
    recommendedIndex: r.recommended_index,
    recommendationReason: r.recommendation_reason,
    priority: r.priority,
    reversibility: r.reversibility,
    category: r.category,
    confidence: r.confidence,
    evidence: safeJsonArray<string>(r.evidence_json),
    status: r.status,
    chosenIndex: r.chosen_index,
    chosenLabel: r.chosen_label,
    matchedRecommendation: r.matched_recommendation === null ? null : r.matched_recommendation === 1,
    resolutionNote: r.resolution_note,
    resolvedVia: r.resolved_via,
    snoozedUntil: r.snoozed_until,
    snoozed,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    resolvedAt: r.resolved_at,
    canRespond: canRespondToDecision(r),
    kind,
    steps: safeJsonArray<string>(r.steps_json),
    // Waiting on the orchestrator: the only thing a client can do is put it back.
    allowedActions: r.status === "pending" && chatAnswerHolding(r.chat_answered_at)
      ? ["reopen"]
      : kind === "action"
        ? (snoozed ? ["done", "handoff", "help", "unsnooze"] : ["done", "snooze", "help", "handoff"])
        : ["choose", "snooze", "dismiss", "chat"],
    awaitingOrchestrator: r.status === "pending" && chatAnswerHolding(r.chat_answered_at),
    chatAnsweredAt: r.chat_answered_at,
    actionOutcome: r.action_outcome,
    snoozeCount: r.snooze_count ?? 0,
    helpCount: r.help_count ?? 0,
    doneAfterMs: r.done_after_ms,
    taskId: r.task_id ?? null,
    rationale: r.rationale ?? null,
  };
}

function getDecisionRow(id: string): DecisionRow | null {
  return (getDb().prepare(`${DECISION_SELECT} WHERE d.id = ?`).get(id) as DecisionRow | undefined) ?? null;
}

export function getDecision(id: string): OrchestratorDecision | null {
  const row = getDecisionRow(id);
  return row ? toDecision(row) : null;
}

/** Priority + snooze + recency ordering matching the decision deck. */
const PRIORITY_RANK: Record<DecisionPriority, number> = { high: 0, normal: 1, low: 2 };

export function countResolvedDecisions(threadId: string, userId: number): number {
  const row = getDb()
    .prepare(
      "SELECT COUNT(*) AS n FROM orchestrator_decisions WHERE thread_id = ? AND user_id = ? AND status IN ('resolved', 'resolved_in_chat', 'dismissed', 'expired')",
    )
    .get(threadId, userId) as { n?: number } | undefined;
  return Number(row?.n ?? 0);
}

export function listDecisions(opts: {
  threadId: string;
  userId: number;
  status?: "open" | "pending" | "awaiting" | "resolved" | "all";
}): OrchestratorDecision[] {
  const db = getDb();
  const where = ["d.thread_id = ?", "d.user_id = ?"];
  // Answered in chat leaves the pending list until the orchestrator resolves or reopens it.
  if (opts.status === "open") where.push("d.status IN ('pending', 'resolving')");
  else if (opts.status === "pending") where.push(`d.status IN ('pending', 'resolving') AND NOT (d.status = 'pending' AND ${awaitingSql("d.chat_answered_at")})`);
  else if (opts.status === "awaiting") where.push(`d.status = 'pending' AND ${awaitingSql("d.chat_answered_at")}`);
  else if (opts.status === "resolved") where.push("d.status IN ('resolved', 'resolved_in_chat', 'dismissed', 'expired')");
  const rows = db.prepare(`${DECISION_SELECT} WHERE ${where.join(" AND ")}`).all(opts.threadId, opts.userId) as DecisionRow[];
  const list = rows.map(toDecision);
  const nowIso = new Date().toISOString();
  return list.sort((a, b) => {
    if ((a.status === "pending" || a.status === "resolving") && (b.status === "pending" || b.status === "resolving")) {
      // Snoozed cards move to the back of the pending queue while snooze is active.
      const aSnoozed = a.snoozedUntil && a.snoozedUntil > nowIso ? 1 : 0;
      const bSnoozed = b.snoozedUntil && b.snoozedUntil > nowIso ? 1 : 0;
      if (aSnoozed !== bSnoozed) return aSnoozed - bSnoozed;
      const pr = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
      if (pr !== 0) return pr;
      return b.createdAt.localeCompare(a.createdAt);
    }
    const at = a.resolvedAt ?? a.updatedAt;
    const bt = b.resolvedAt ?? b.updatedAt;
    return bt.localeCompare(at);
  });
}

export type CreateDecisionInput = {
  threadId: string;
  userId: number;
  workerThreadId?: string | null;
  sourceKey?: string | null;
  title: string;
  problem: string;
  options: DecisionOption[];
  recommendedIndex?: number | null;
  recommendationReason?: string | null;
  priority?: DecisionPriority;
  reversibility?: DecisionReversibility;
  category?: string | null;
  confidence?: number | null;
  evidence?: string[];
  kind?: DecisionKind;
  steps?: string[];
  /** Task-ledger task on this thread; dropped when it names another thread's task. */
  taskId?: string | null;
};


/** Create or idempotently upsert a decision (deduped by threadId + sourceKey when supplied). */
export function createOrUpsertDecision(input: CreateDecisionInput): { decision: OrchestratorDecision; created: boolean } {
  const db = getDb();
  const workerThreadId = input.workerThreadId && getThread(input.workerThreadId)?.user_id === input.userId
    ? input.workerThreadId
    : null;
  const taskId = input.taskId && getTask(input.taskId)?.orchestratorThreadId === input.threadId ? input.taskId : null;

  if (input.sourceKey) {
    const existing = db.prepare(
      "SELECT id FROM orchestrator_decisions WHERE thread_id = ? AND source_key = ?",
    ).get(input.threadId, input.sourceKey) as { id: string } | undefined;
    if (existing) {
      return { decision: getDecision(existing.id)!, created: false };
    }
  }

  const nextSeqRow = db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM orchestrator_decisions WHERE thread_id = ?").get(input.threadId) as { next_seq: number };
  const id = `dec_${createId(10)}`;
  const kind: DecisionKind = input.kind === "action" ? "action" : "choice";
  // An action card has one answer, Done, so a client that only knows options can still answer it.
  const options = kind === "action" ? [{ label: ACTION_DONE_LABEL }] : input.options;
  const recIdx = kind === "action"
    ? 0
    : typeof input.recommendedIndex === "number" && input.recommendedIndex >= 0 && input.recommendedIndex < options.length
      ? input.recommendedIndex
      : null;

  db.prepare(`
    INSERT INTO orchestrator_decisions (
      id, thread_id, user_id, worker_thread_id, source_key, seq,
      title, problem, options_json, recommended_index, recommendation_reason,
      priority, reversibility, category, confidence, evidence_json, kind, steps_json, task_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.threadId,
    input.userId,
    workerThreadId,
    input.sourceKey ?? null,
    nextSeqRow.next_seq,
    input.title.trim().slice(0, 240),
    input.problem.trim().slice(0, 1600),
    JSON.stringify(options),
    recIdx,
    input.recommendationReason?.trim().slice(0, 1000) ?? null,
    input.priority ?? "normal",
    input.reversibility ?? "reversible",
    input.category?.trim().slice(0, 60) ?? null,
    typeof input.confidence === "number" ? Math.max(0, Math.min(100, Math.round(input.confidence))) : null,
    JSON.stringify(input.evidence ?? []),
    kind,
    JSON.stringify(kind === "action" ? normalizeSteps(input.steps) : []),
    taskId,
  );

  // A sub-worker filing with the top orchestrator stays under its own parent.
  if (workerThreadId && topOrchestratorOf(workerThreadId) !== input.threadId) {
    linkWorker(input.threadId, workerThreadId, input.userId);
  }
  // A worker's card isn't the orchestrator filing its own ask.
  if (!input.workerThreadId) noteCardFiled(input.threadId, id);
  publishInboxChange(input.threadId);
  return { decision: getDecision(id)!, created: true };
}

export type ResolveResult =
  | {
      ok: true;
      decision: OrchestratorDecision;
      detached: boolean;
      /** True if delivered to a live harness session (or notifyThread=false/chat); false if plain Chat client must send `deliveryMessage`. */
      delivered: boolean;
      /** True when the row is held in `resolving` awaiting client confirmation after `sendMessage`. */
      pendingClientDelivery?: boolean;
      deliveryMessage: string | null;
    }
  | { ok: false; code: "not_found" | "forbidden" | "voice_resolve_not_allowed" | "already_resolved" | "expired" | "invalid_choice" | "session_closed" | "client_delivery_required" | "answered_in_chat"; status: number; decision?: OrchestratorDecision };

/** Build a sanitized, single-line resolution prompt (never injects model-written multi-line text). */
export function buildResolutionPrompt(seq: number, chosenLabel: string, note: string | null, askedBy?: { workerThreadId: string; nested: boolean } | null, action?: { title: string } | null): string {
  const cleanChoice = singleLine(chosenLabel, 240);
  const cleanNote = note ? ` Note: ${singleLine(note, 400)}` : "";
  const asker = askedBy ? ` Asked by ${askedBy.nested ? "sub-worker" : "worker"} ${singleLine(askedBy.workerThreadId, 240)}${askedBy.nested ? "; its session gets the answer directly while it's open" : ""}.` : "";
  if (action) return `${decisionPingLead(seq, "done")} ${singleLine(action.title, 240)}${DECISION_DONE_TAIL}${cleanNote}${asker}`;
  return `${decisionPingLead(seq, "resolved")} Choice: ${cleanChoice}.${cleanNote}${asker}`;
}

/** The single-line message telling a chat the user took over an action card: distinct from Done, and final. */
export function buildHandoffPrompt(seq: number, title: string, askedBy?: { workerThreadId: string; nested: boolean } | null): string {
  const asker = askedBy ? ` Asked by ${askedBy.nested ? "sub-worker" : "worker"} ${singleLine(askedBy.workerThreadId, 240)}.` : "";
  return `${decisionPingLead(seq, "handed off")} ${singleLine(title, 240)}${DECISION_HANDOFF_TAIL}${asker}`;
}

/** The single-line message telling a chat that a resolved card was reopened. */
export function buildReopenPrompt(seq: number, chosenLabel: string | null): string {
  return `${decisionPingLead(seq, "reopened")} Hold previous choice (${singleLine(chosenLabel || "", 180)}); awaiting updated answer.`;
}

/** Whether the asking worker sits below a direct child of the decision's thread. */
function askerIsNested(d: Pick<OrchestratorDecision, "threadId" | "workerThreadId">): boolean {
  return !!d.workerThreadId && parentOrchestratorOf(d.workerThreadId) !== d.threadId;
}

/** A nested asking worker with a live session to tell. */
function nestedAskerSession(d: Pick<OrchestratorDecision, "threadId" | "workerThreadId">): string | null {
  if (!d.workerThreadId || !askerIsNested(d)) return null;
  const s = getSession(d.workerThreadId);
  return s && !s.closed_at && s.pane_id ? d.workerThreadId : null;
}

/** A nested worker hears its answer directly; direct workers hear it through their orchestrator. */
function relayToNestedAsker(decisionId: string): void {
  const d = getDecision(decisionId);
  if (!d || !d.chosenLabel || (d.status !== "resolved" && d.status !== "resolved_in_chat")) return;
  const worker = nestedAskerSession(d);
  if (!worker) return;
  const message = d.kind === "action" && d.actionOutcome === "handed_off"
    ? buildHandoffPrompt(d.seq, d.title)
    : buildResolutionPrompt(d.seq, d.chosenLabel, d.resolutionNote ?? null, null, d.kind === "action" ? d : null);
  void promptSession(worker, message, null, d.userId)
    .catch((err) => console.error("[orchestrator] relaying a decision to its nested worker failed:", err));
}

/**
 * Resolve a decision with atomic CAS (pending -> resolving -> resolved).
 * Double-taps get 409 already_resolved; archived/expired workers get 410 expired.
 * On live harness sessions, keeps the row in `resolving` until detached `promptSession()`
 * succeeds, reverting to `pending` on delivery failure. On plain Chat threads, returns
 * `delivered: false` with `deliveryMessage` so the web client sends it into `useChat`.
 */
export function resolveDecisionAtomic(opts: {
  id: string;
  userId: number;
  chosenIndex?: number | null;
  chosenLabel?: string | null;
  note?: string | null;
  via?: "card" | "swipe" | "chat" | "api" | "voice";
  notifyThread?: boolean;
  /** True when the web client will send `deliveryMessage` via useChat and confirm/abort. */
  clientDelivery?: boolean;
  /** What the orchestrator did with the answer and why (≤ 500 chars); kept only if the resolve sticks. */
  rationale?: string | null;
  /** Action cards: the user dismisses/takes over the task instead of reporting it done. */
  handoff?: boolean;
}): ResolveResult {
  const db = getDb();
  const row = getDecisionRow(opts.id);
  if (!row) return { ok: false, code: "not_found", status: 404 };
  const current = toDecision(row);
  if (current.userId !== opts.userId) return { ok: false, code: "forbidden", status: 403 };
  if (
    opts.via === "voice" &&
    (current.kind === "action" || current.reversibility === "irreversible" || current.priority === "high")
  ) {
    return { ok: false, code: "voice_resolve_not_allowed", status: 403, decision: current };
  }
  if (current.status === "expired") return { ok: false, code: "expired", status: 410, decision: current };
  if (current.status !== "pending") return { ok: false, code: "already_resolved", status: 409, decision: current };
  // The user already answered in chat; only the orchestrator (via chat) closes it now.
  if (current.awaitingOrchestrator && opts.via !== "chat") return { ok: false, code: "answered_in_chat", status: 409, decision: current };
  if (!canRespondToDecision({ ...row, chat_answered_at: null })) {
    expireDecisionsForWorker(row.worker_thread_id!, opts.userId);
    return { ok: false, code: "expired", status: 410, decision: getDecision(opts.id) ?? current };
  }

  let chosenIndex: number | null = null;
  let chosenLabel: string | null = opts.chosenLabel?.trim().slice(0, 240) || null;
  const handoff = opts.handoff === true;
  if (handoff && (current.kind !== "action" || opts.via === "chat")) return { ok: false, code: "invalid_choice", status: 400 };
  if (handoff) {
    // Handed off: no option was picked; the card closes for good.
    chosenIndex = null;
    chosenLabel = ACTION_HANDOFF_LABEL;
  } else if (current.kind === "action") {
    // Done is the only answer to an action card, however a client phrases it.
    chosenIndex = 0;
    chosenLabel = ACTION_DONE_LABEL;
  } else if (typeof opts.chosenIndex === "number" && Number.isInteger(opts.chosenIndex)) {
    if (opts.chosenIndex < 0 || opts.chosenIndex >= current.options.length) {
      return { ok: false, code: "invalid_choice", status: 400 };
    }
    chosenIndex = opts.chosenIndex;
    chosenLabel = (chosenLabel || current.options[chosenIndex].label).slice(0, 240);
  } else if (chosenLabel) {
    const idx = current.options.findIndex((o) => o.value === chosenLabel || o.label.toLowerCase() === chosenLabel!.toLowerCase());
    if (idx >= 0) chosenIndex = idx;
  } else if (current.recommendedIndex !== null && current.options[current.recommendedIndex]) {
    chosenIndex = current.recommendedIndex;
    chosenLabel = current.options[chosenIndex].label.slice(0, 240);
  } else {
    return { ok: false, code: "invalid_choice", status: 400 };
  }

  const via = opts.via ?? "card";
  // The user's own Done (card, swipe, client API) vs. the orchestrator closing it from chat.
  const userDone = via !== "chat";
  const shouldNotify = opts.notifyThread !== false && via !== "chat";
  const session = shouldNotify ? getSession(current.threadId) : null;
  if (shouldNotify && session && (session.closed_at || !session.pane_id)) {
    return { ok: false, code: "session_closed", status: 409, decision: current };
  }
  // A plain Chat orchestrator only hears a choice through the web client's send; API callers can't deliver it.
  if (shouldNotify && !session && !opts.clientDelivery) {
    return { ok: false, code: "client_delivery_required", status: 409, decision: current };
  }

  const matchedRec = current.recommendedIndex !== null && chosenIndex !== null
    ? (chosenIndex === current.recommendedIndex ? 1 : 0)
    : null;
  const note = opts.note?.trim().slice(0, 1000) ?? null;
  const rationale = opts.rationale?.replace(/\s+/g, " ").trim().slice(0, 500) || null;
  const now = "strftime('%Y-%m-%d %H:%M:%f', 'now')";

  // Atomic compare-and-swap prevents duplicate execution on concurrent taps.
  const claim = db.prepare(`
    UPDATE orchestrator_decisions
       SET status = 'resolving',
           chosen_index = ?,
           chosen_label = ?,
           matched_recommendation = ?,
           resolution_note = ?,
           resolved_via = ?,
           snoozed_until = NULL,
           action_outcome = CASE WHEN kind = 'action' THEN ? ELSE action_outcome END,
           done_after_ms = CASE WHEN kind = 'action' AND ? = 1 THEN CAST((julianday('now') - julianday(created_at)) * 86400000 AS INTEGER) ELSE done_after_ms END,
           rationale = ?,
           updated_at = ${now}
     WHERE id = ? AND user_id = ? AND status = 'pending'
  `).run(chosenIndex, chosenLabel, matchedRec, note, via, handoff ? "handed_off" : userDone ? "done" : "closed_in_chat", userDone && !handoff ? 1 : 0, rationale, opts.id, opts.userId);

  if (claim.changes === 0) {
    const latest = getDecision(opts.id);
    if (latest?.status === "expired") return { ok: false, code: "expired", status: 410, decision: latest };
    return { ok: false, code: "already_resolved", status: 409, decision: latest ?? current };
  }

  const askedBy = current.workerThreadId ? { workerThreadId: current.workerThreadId, nested: askerIsNested(current) } : null;
  const deliveryMessage = !shouldNotify ? null
    : handoff ? buildHandoffPrompt(current.seq, current.title, askedBy)
    : buildResolutionPrompt(current.seq, chosenLabel!, note, askedBy, current.kind === "action" ? current : null);
  const hasLiveSession = !!session && !session.closed_at && !!session.pane_id;

  if (hasLiveSession && deliveryMessage) {
    // Stay in `resolving` until promptSession confirms delivery; revert to `pending` on error.
    publishInboxChange(current.threadId);
    void promptSession(current.threadId, deliveryMessage, null, opts.userId)
      .then(() => {
        getDb().prepare(`
          UPDATE orchestrator_decisions
             SET status = 'resolved',
                 resolved_at = ${now},
                 updated_at = ${now}
           WHERE id = ? AND user_id = ? AND status = 'resolving'
        `).run(opts.id, opts.userId);
        publishInboxChange(current.threadId);
        relayToNestedAsker(opts.id);
      })
      .catch((err) => {
        console.error("[orchestrator] detached decision delivery failed, reverting to pending:", err);
        getDb().prepare(`
          UPDATE orchestrator_decisions
             SET status = 'pending',
                 chosen_index = NULL,
                 chosen_label = NULL,
                 matched_recommendation = NULL,
                 resolution_note = NULL,
                 resolved_via = NULL,
                 action_outcome = NULL,
                 done_after_ms = NULL,
                 rationale = NULL,
                 updated_at = ${now}
           WHERE id = ? AND user_id = ? AND status = 'resolving'
        `).run(opts.id, opts.userId);
        publishInboxChange(current.threadId);
        relayToNestedAsker(opts.id);
      });
    return { ok: true, decision: getDecision(opts.id)!, detached: true, delivered: true, deliveryMessage };
  }

  // Plain Chat web UI: hold in `resolving` until client sends via useChat and calls confirm_delivery / abort_delivery.
  if (shouldNotify && opts.clientDelivery && deliveryMessage) {
    db.prepare("UPDATE orchestrator_decisions SET awaiting_client = 1 WHERE id = ? AND status = 'resolving'").run(opts.id);
    publishInboxChange(current.threadId);
    return {
      ok: true,
      decision: getDecision(opts.id)!,
      detached: true,
      delivered: false,
      pendingClientDelivery: true,
      deliveryMessage,
    };
  }

  const finalStatus: DecisionStatus = via === "chat" ? "resolved_in_chat" : "resolved";
  db.prepare(`
    UPDATE orchestrator_decisions
       SET status = ?,
           resolved_at = ${now},
           updated_at = ${now}
     WHERE id = ? AND user_id = ? AND status = 'resolving'
  `).run(finalStatus, opts.id, opts.userId);

  const resolved = getDecision(opts.id)!;
  publishInboxChange(resolved.threadId);
  relayToNestedAsker(opts.id);
  return {
    ok: true,
    decision: resolved,
    detached: false,
    delivered: !shouldNotify,
    deliveryMessage,
  };
}

export function mutateDecision(opts: {
  id: string;
  userId: number;
  action: "undo" | "snooze" | "unsnooze" | "dismiss" | "reopen" | "confirm_delivery" | "abort_delivery" | "help";
  snoozeMinutes?: number;
  /** Tell the orchestrator a dispatched choice is back open. Default: true for undo, false for reopen. */
  notifyThread?: boolean;
}): { ok: true; decision: OrchestratorDecision; reopenMessage?: string | null; sessionNotice?: string | null } | { ok: false; status: number; error: string } {
  const db = getDb();
  const row = getDecisionRow(opts.id);
  if (!row) return { ok: false, status: 404, error: "Not found" };
  if (row.user_id !== opts.userId) return { ok: false, status: 403, error: "Forbidden" };

  const now = "strftime('%Y-%m-%d %H:%M:%f', 'now')";
  let reopenMessage: string | null = null;
  let sessionNotice: string | null = null;

  if (opts.action === "confirm_delivery") {
    const res = db.prepare(`
      UPDATE orchestrator_decisions
         SET status = 'resolved',
             awaiting_client = 0,
             resolved_at = ${now},
             updated_at = ${now}
       WHERE id = ? AND user_id = ? AND status = 'resolving' AND awaiting_client = 1
    `).run(opts.id, opts.userId);
    if (res.changes === 0) return { ok: false, status: 409, error: `Decision is not awaiting client delivery (${row.status})` };
    relayToNestedAsker(opts.id);
  } else if (opts.action === "abort_delivery") {
    const res = db.prepare(`
      UPDATE orchestrator_decisions
         SET status = 'pending',
             chosen_index = NULL,
             chosen_label = NULL,
             matched_recommendation = NULL,
             resolution_note = NULL,
             resolved_via = NULL,
             awaiting_client = 0,
             action_outcome = NULL,
             done_after_ms = NULL,
             rationale = NULL,
             updated_at = ${now}
       WHERE id = ? AND user_id = ? AND status = 'resolving' AND awaiting_client = 1
    `).run(opts.id, opts.userId);
    if (res.changes === 0) return { ok: false, status: 409, error: `Decision is not awaiting client delivery (${row.status})` };
  } else if (opts.action === "undo" || opts.action === "reopen") {
    if (row.status === "expired" || workerIsArchived(row)) {
      return { ok: false, status: 410, error: "Cannot reopen an expired or archived-worker decision" };
    }
    const res = db.prepare(`
      UPDATE orchestrator_decisions
         SET status = 'pending',
             chosen_index = NULL,
             chosen_label = NULL,
             matched_recommendation = NULL,
             resolution_note = NULL,
             resolved_via = NULL,
             resolved_at = NULL,
             snoozed_until = NULL,
             chat_answered_at = NULL,
             action_outcome = NULL,
             done_after_ms = NULL,
             rationale = NULL,
             updated_at = ${now}
       WHERE id = ? AND user_id = ? AND (status IN ('resolved', 'resolved_in_chat', 'dismissed') OR (? = 'reopen' AND status = 'pending' AND chat_answered_at IS NOT NULL))
    `).run(opts.id, opts.userId, opts.action);
    if (res.changes === 0) {
      return { ok: false, status: 409, error: `Cannot reopen decision in status ${row.status}` };
    }
    // Undo right after a dispatched choice tells the orchestrator; a later reopen from Resolved is silent unless asked.
    const notify = opts.notifyThread ?? opts.action === "undo";
    if (row.status === "resolved" && notify) {
      reopenMessage = buildReopenPrompt(row.seq, row.chosen_label);
      const session = getSession(row.thread_id);
      // A live session is told by the caller (it awaits promptSession); plain Chat sends reopenMessage itself.
      if (session && !session.closed_at && session.pane_id) {
        sessionNotice = reopenMessage;
        reopenMessage = null;
      }
    }
  } else if (opts.action === "dismiss") {
    const res = db.prepare(`
      UPDATE orchestrator_decisions
         SET status = 'dismissed',
             chosen_index = NULL,
             chosen_label = NULL,
             matched_recommendation = NULL,
             resolution_note = NULL,
             resolved_via = 'card',
             resolved_at = ${now},
             updated_at = ${now}
       WHERE id = ? AND user_id = ? AND status IN ('pending', 'resolving')
    `).run(opts.id, opts.userId);
    if (res.changes === 0) {
      return { ok: false, status: 409, error: `Cannot dismiss decision in status ${row.status}` };
    }
  } else if (opts.action === "snooze") {
    const mins = Math.max(1, Math.min(24 * 60, opts.snoozeMinutes ?? (row.kind === "action" ? ACTION_SNOOZE_MINUTES : CHOICE_SNOOZE_MINUTES)));
    const until = new Date(Date.now() + mins * 60_000).toISOString();
    const res = db.prepare(`
      UPDATE orchestrator_decisions
         SET snoozed_until = ?,
             snooze_count = snooze_count + 1,
             action_outcome = CASE WHEN kind = 'action' THEN 'snoozed' ELSE action_outcome END,
             updated_at = ${now}
       WHERE id = ? AND user_id = ? AND status = 'pending'
    `).run(until, opts.id, opts.userId);
    if (res.changes === 0) {
      return { ok: false, status: 409, error: `Cannot snooze decision in status ${row.status}` };
    }
    // A snoozed action card leaves the counts; recount when it comes back.
    if (row.kind === "action") scheduleSnoozeReturn(row.id, row.thread_id, mins);
  } else if (opts.action === "unsnooze") {
    const res = db.prepare(`
      UPDATE orchestrator_decisions
         SET snoozed_until = NULL,
             updated_at = ${now}
       WHERE id = ? AND user_id = ? AND status = 'pending' AND snoozed_until IS NOT NULL
    `).run(opts.id, opts.userId);
    if (res.changes === 0) {
      return { ok: false, status: 409, error: `Decision is not snoozed (${row.status})` };
    }
  } else if (opts.action === "help") {
    // The user asked for help from the card; the chat message itself is the request.
    const res = db.prepare(`
      UPDATE orchestrator_decisions
         SET help_count = help_count + 1,
             action_outcome = CASE WHEN kind = 'action' THEN 'help' ELSE action_outcome END,
             updated_at = ${now}
       WHERE id = ? AND user_id = ? AND status = 'pending' AND kind = 'action'
    `).run(opts.id, opts.userId);
    if (res.changes === 0) {
      return { ok: false, status: 409, error: row.kind === "action" ? `Cannot ask for help on decision in status ${row.status}` : "Help is only for action cards" };
    }
  }

  publishInboxChange(row.thread_id);
  return { ok: true, decision: getDecision(opts.id)!, reopenMessage, sessionNotice };
}

const snoozeReturnTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Republish the thread's inbox row when a snooze ends, so counts and badges pick the card back up. */
function scheduleSnoozeReturn(decisionId: string, threadId: string, mins: number): void {
  const key = decisionId;
  const prev = snoozeReturnTimers.get(key);
  if (prev) clearTimeout(prev);
  const t = setTimeout(() => {
    snoozeReturnTimers.delete(key);
    publishInboxChange(threadId);
  }, mins * 60_000 + 1_000);
  t.unref?.();
  snoozeReturnTimers.set(key, t);
}

const CHAT_REPLY_RE = /^\s*Re: Decision #(\d+)\b/;
// Legacy "Need help" prefix asks about the task; keep the card open for older clients.
const NEED_HELP_RE = /^\s*Re: Decision #\d+\b[^\n]*?\u2014\s*Need help:/;

/**
 * The user replied to a card from chat ("Re: Decision #N (...) — ..."): the card leaves the pending
 * list as answered in chat until the orchestrator resolves or reopens it. Returns the card's id.
 */
export function noteDecisionChatReply(threadId: string, userId: number, text: string): string | null {
  const m = CHAT_REPLY_RE.exec(text);
  if (!m || NEED_HELP_RE.test(text)) return null;
  const db = getDb();
  const row = db.prepare("SELECT id FROM orchestrator_decisions WHERE thread_id = ? AND user_id = ? AND seq = ? AND status = 'pending'")
    .get(threadId, userId, Number(m[1])) as { id: string } | undefined;
  if (!row) return null;
  db.prepare(`
    UPDATE orchestrator_decisions SET chat_answered_at = strftime('%Y-%m-%d %H:%M:%f', 'now'), snoozed_until = NULL, updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
     WHERE id = ? AND status = 'pending'
  `).run(row.id);
  publishInboxChange(threadId);
  return row.id;
}

/** Auto-expire pending decisions tied to a worker thread when that worker is archived. */
export function expireDecisionsForWorker(workerThreadId: string, userId?: number): number {
  const db = getDb();
  const hasUser = typeof userId === "number";
  const affected = (hasUser
    ? db.prepare("SELECT DISTINCT thread_id FROM orchestrator_decisions WHERE worker_thread_id = ? AND user_id = ? AND status = 'pending'").all(workerThreadId, userId)
    : db.prepare("SELECT DISTINCT thread_id FROM orchestrator_decisions WHERE worker_thread_id = ? AND status = 'pending'").all(workerThreadId)
  ) as Array<{ thread_id: string }>;
  if (affected.length === 0) return 0;

  const res = hasUser
    ? db.prepare(`
        UPDATE orchestrator_decisions
           SET status = 'expired',
               resolved_via = 'auto_expired',
               resolved_at = strftime('%Y-%m-%d %H:%M:%f', 'now'),
               updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
         WHERE worker_thread_id = ? AND user_id = ? AND status = 'pending'
      `).run(workerThreadId, userId)
    : db.prepare(`
        UPDATE orchestrator_decisions
           SET status = 'expired',
               resolved_via = 'auto_expired',
               resolved_at = strftime('%Y-%m-%d %H:%M:%f', 'now'),
               updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
         WHERE worker_thread_id = ? AND status = 'pending'
      `).run(workerThreadId);
  for (const row of affected) publishInboxChange(row.thread_id);
  return res.changes;
}

/**
 * Ingest ```decision and ```decision-resolve blocks emitted in an assistant reply.
 * When `messageId` is supplied, records it in `orchestrator_applied_fences` so
 * reloads and message batch re-posts never re-apply fences or re-resolve undone cards,
 * and scopes auto-generated keys to the message so repeated prompts create new cards.
 */
export function syncDecisionsFromText(threadId: string, markdown: string, messageId?: string | null): { created: number; resolved: number } {
  const { decisions, resolutions } = extractDecisionBlocks(markdown);
  if (decisions.length === 0 && resolutions.length === 0) return { created: 0, resolved: 0 };
  const thread = getThread(threadId);
  if (!thread) return { created: 0, resolved: 0 };

  const db = getDb();
  const msgKey = messageId?.trim() || null;

  // Run claim + all mutations atomically so a mid-sync failure never strands the fence claim.
  const apply = db.transaction(() => {
    if (msgKey) {
      const claimed = db.prepare(
        "INSERT OR IGNORE INTO orchestrator_applied_fences (thread_id, message_id) VALUES (?, ?)",
      ).run(threadId, msgKey);
      if (claimed.changes === 0) return { created: 0, resolved: 0 };
    }

    let created = 0;
    let resolved = 0;
    // A decision-card session chat files its own asks; only an orchestrator files for workers.
    const takesWorkers = decisionModeOf(threadId) !== "session";
    for (const block of decisions) {
      const sourceKey = !block.hasExplicitKey && msgKey ? `msg_${msgKey}_${block.sourceKey}` : block.sourceKey;
      const res = createOrUpsertDecision({
        threadId,
        userId: thread.user_id,
        workerThreadId: takesWorkers ? block.workerThreadId : null,
        sourceKey,
        title: block.title,
        problem: block.problem,
        options: block.options,
        recommendedIndex: block.recommendedIndex,
        recommendationReason: block.recommendationReason,
        priority: block.priority,
        reversibility: block.reversibility,
        category: block.category,
        confidence: block.confidence,
        evidence: block.evidence,
        kind: block.kind,
        steps: block.steps,
      });
      if (res.created) created++;
    }

    for (const r of resolutions) {
      let target: { id: string } | undefined;
      if (r.id) {
        target = db.prepare("SELECT id FROM orchestrator_decisions WHERE id = ? AND thread_id = ?").get(r.id, threadId) as { id: string } | undefined;
      } else if (r.sourceKey) {
        target = db.prepare("SELECT id FROM orchestrator_decisions WHERE source_key = ? AND thread_id = ?").get(r.sourceKey, threadId) as { id: string } | undefined;
      } else if (r.seq !== null) {
        target = db.prepare("SELECT id FROM orchestrator_decisions WHERE seq = ? AND thread_id = ?").get(r.seq, threadId) as { id: string } | undefined;
      }
      if (!target) continue;

      if (r.status === "dismissed") {
        const m = mutateDecision({ id: target.id, userId: thread.user_id, action: "dismiss" });
        if (m.ok) resolved++;
      } else {
        const res = resolveDecisionAtomic({
          id: target.id,
          userId: thread.user_id,
          chosenIndex: r.chosenIndex,
          chosenLabel: r.chosenLabel,
          note: r.note,
          via: "chat",
          notifyThread: false,
        });
        if (res.ok) resolved++;
      }
    }
    return { created, resolved };
  });

  return apply();
}

// ─── Managed Workers ───

export type WorkerLinkRefusal = { reason: "not_found" | "cycle" | "too_deep" | "not_orchestrator"; message: string };

/**
 * Why a worker can't be linked under an orchestrator, or null when it can. `workerThreadId`
 * null checks a worker that doesn't exist yet (a thread about to be created).
 */
export function workerLinkRefusal(orchestratorThreadId: string, workerThreadId: string | null, userId: number): WorkerLinkRefusal | null {
  const orch = getThread(orchestratorThreadId);
  if (!orch || orch.user_id !== userId || orchestratorThreadId === workerThreadId) return { reason: "not_found", message: "Orchestrator thread not found" };
  if (workerThreadId && getThread(workerThreadId)?.user_id !== userId) return { reason: "not_found", message: "Worker thread not found" };
  // A decision-card chat was never briefed on workers: it can't take any.
  if (decisionModeOf(orchestratorThreadId) === "session") return { reason: "not_orchestrator", message: "That chat files its own decision cards and doesn't manage workers" };
  const depth = workerDepth(orchestratorThreadId, workerThreadId ?? undefined);
  if (depth === null) return { reason: "cycle", message: "That worker already sits above this orchestrator" };
  if (depth >= MAX_WORKER_DEPTH) return { reason: "too_deep", message: `Workers nest at most ${MAX_WORKER_DEPTH} levels under a top orchestrator; do this task yourself` };
  return null;
}

export function linkWorker(orchestratorThreadId: string, workerThreadId: string, userId: number, roleLabel?: string | null): boolean {
  if (!orchestratorThreadId || !workerThreadId || orchestratorThreadId === workerThreadId) return false;
  const orch = getThread(orchestratorThreadId);
  const worker = getThread(workerThreadId);
  if (!orch || !worker || orch.user_id !== userId || worker.user_id !== userId) return false;
  if (workerLinkRefusal(orchestratorThreadId, workerThreadId, userId)) return false;
  const cleanRole = roleLabel?.trim().slice(0, 80) || null;
  getDb().prepare(`
    INSERT INTO orchestrator_workers (orchestrator_thread_id, worker_thread_id, user_id, role_label)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(orchestrator_thread_id, worker_thread_id)
    DO UPDATE SET role_label = COALESCE(excluded.role_label, orchestrator_workers.role_label)
  `).run(orchestratorThreadId, workerThreadId, userId, cleanRole);
  publishInboxChange(orchestratorThreadId);
  return true;
}

/** Whether this exact link already exists. */
export function isWorkerOf(orchestratorThreadId: string, workerThreadId: string): boolean {
  return !!getDb().prepare("SELECT 1 FROM orchestrator_workers WHERE orchestrator_thread_id = ? AND worker_thread_id = ?").get(orchestratorThreadId, workerThreadId);
}

export function unlinkWorker(orchestratorThreadId: string, workerThreadId: string, userId: number): boolean {
  const res = getDb().prepare(
    "DELETE FROM orchestrator_workers WHERE orchestrator_thread_id = ? AND worker_thread_id = ? AND user_id = ?",
  ).run(orchestratorThreadId, workerThreadId, userId);
  if (res.changes > 0) publishInboxChange(orchestratorThreadId);
  return res.changes > 0;
}

/** Mark a live worker to be closed + archived automatically once its /done turn completes. */
export function markWorkerPendingArchive(orchestratorThreadId: string, workerThreadId: string, userId: number, pending = true): void {
  getDb().prepare(
    "UPDATE orchestrator_workers SET pending_archive_after_done = ? WHERE orchestrator_thread_id = ? AND worker_thread_id = ? AND user_id = ?",
  ).run(pending ? 1 : 0, orchestratorThreadId, workerThreadId, userId);
  publishInboxChange(orchestratorThreadId);
}

/** Called by the session watcher after a /done turn finishes; closes and archives only if close succeeds. */
export async function completePendingWorkerArchive(workerThreadId: string): Promise<boolean> {
  const db = getDb();
  const rows = db.prepare(
    "SELECT orchestrator_thread_id, user_id FROM orchestrator_workers WHERE worker_thread_id = ? AND pending_archive_after_done = 1",
  ).all(workerThreadId) as Array<{ orchestrator_thread_id: string; user_id: number }>;
  if (rows.length === 0) return false;

  try {
    await closeSession(workerThreadId, { confirmed: true });
  } catch (err) {
    // Only proceed if the pane/session is already gone; leave the flag set on transient close errors.
    const status = (err as { status?: number })?.status;
    if (status !== 404 && status !== 410) {
      console.error("[orchestrator] auto-close after /done failed (keeping pending flag):", err);
      return false;
    }
  }

  const now = "strftime('%Y-%m-%d %H:%M:%f', 'now')";
  db.transaction(() => {
    db.prepare("UPDATE orchestrator_workers SET pending_archive_after_done = 0 WHERE worker_thread_id = ?").run(workerThreadId);
    for (const row of rows) {
      db.prepare("INSERT INTO thread_marks (user_id, thread_id) VALUES (?, ?) ON CONFLICT DO NOTHING").run(row.user_id, workerThreadId);
      db.prepare(
        `UPDATE thread_marks SET archived_at = ${now}, seen_at = ${now}, unread = 0, pinned_at = NULL WHERE user_id = ? AND thread_id = ?`,
      ).run(row.user_id, workerThreadId);
      expireDecisionsForWorker(workerThreadId, row.user_id);
    }
  })();
  for (const row of rows) publishInboxChange(row.orchestrator_thread_id);
  publishInboxChange(workerThreadId);
  return true;
}

type WorkerRow = {
  orchestrator_thread_id: string;
  worker_thread_id: string;
  role_label: string | null;
  pending_archive_after_done: number;
  linked_at: string;
  title: string | null;
  last_preview: string | null;
  last_reply_at: string | null;
  updated_at: string;
  archived_at: string | null;
  s_harness: string | null;
  s_model: string | null;
  s_effort: string | null;
  task_id: string | null;
  task_attempt: number | null;
  task_spent_usd: number | null;
  s_closed: string | null;
  s_pane: string | null;
  s_status: string | null;
  s_status_since: string | null;
  s_created: string | null;
  expected_minutes: number | null;
  pending_decisions: number;
};

export function listManagedWorkers(orchestratorThreadId: string, userId: number): ManagedWorker[] {
  const rows = getDb().prepare(`
    SELECT ow.orchestrator_thread_id, ow.worker_thread_id, ow.role_label, ow.pending_archive_after_done, ow.created_at AS linked_at, ow.expected_minutes,
           t.title, t.last_preview, t.last_reply_at, t.updated_at,
           m.archived_at,
           s.harness AS s_harness, s.model AS s_model, s.effort AS s_effort, s.closed_at AS s_closed, s.pane_id AS s_pane, s.last_status AS s_status, s.status_since AS s_status_since, s.created_at AS s_created,
           tk.id AS task_id, tk.attempt AS task_attempt, tk.spent_usd AS task_spent_usd,
           (SELECT COUNT(*) FROM orchestrator_decisions d
             WHERE d.thread_id = ow.orchestrator_thread_id
               AND d.worker_thread_id = ow.worker_thread_id
               AND d.status IN ('pending', 'resolving')
               AND NOT (d.status = 'pending' AND ${snoozedSql("d.")})) AS pending_decisions
      FROM orchestrator_workers ow
      JOIN threads t ON t.id = ow.worker_thread_id
      LEFT JOIN thread_marks m ON m.thread_id = ow.worker_thread_id AND m.user_id = ow.user_id
      LEFT JOIN agent_sessions s ON s.thread_id = ow.worker_thread_id
      -- The worker's ledger task: its open one, else the latest it ran.
      LEFT JOIN orchestrator_tasks tk ON tk.id = (
        SELECT t2.id FROM orchestrator_tasks t2 WHERE t2.worker_thread_id = ow.worker_thread_id
         ORDER BY t2.status IN ('done', 'failed', 'cancelled', 'budget_stopped'), t2.updated_at DESC, t2.rowid DESC LIMIT 1)
     WHERE ow.orchestrator_thread_id = ? AND ow.user_id = ?
     ORDER BY ow.created_at DESC
  `).all(orchestratorThreadId, userId) as WorkerRow[];
  const subs = countActiveWorkersByThread(userId, rows.map((r) => r.worker_thread_id));

  return rows.map((r) => {
    const sessionOpen = !!r.s_harness && !r.s_closed && !!r.s_pane;
    const live = sessionOpen ? sessionLive(r.worker_thread_id) : null;
    let status: ManagedWorker["status"] = "chat";
    if (r.s_harness) {
      if (r.s_closed) status = "ended";
      else {
        const raw = live?.status ?? r.s_status ?? "idle";
        status = raw === "blocked" ? "blocked" : raw === "working" ? "working" : "idle";
      }
    }
    return {
      orchestratorThreadId: r.orchestrator_thread_id,
      workerThreadId: r.worker_thread_id,
      title: r.title || "Untitled chat",
      roleLabel: r.role_label,
      harness: r.s_harness,
      model: r.s_model,
      effort: r.s_effort ?? null,
      taskId: r.task_id ?? null,
      attempt: r.task_attempt ?? null,
      spentUsd: r.task_spent_usd ?? null,
      status,
      sessionOpen,
      archived: isArchived({ archived_at: r.archived_at, last_reply_at: r.last_reply_at }),
      pendingArchive: r.pending_archive_after_done === 1,
      preview: (live?.status === "blocked" ? live.dialog?.split("\n").find((l) => l.trim()) : live?.line) || r.last_preview || "",
      pendingDecisions: r.pending_decisions ?? 0,
      subWorkers: subs.get(r.worker_thread_id) ?? 0,
      updatedAt: r.last_reply_at ?? r.updated_at,
      linkedAt: r.linked_at,
      expectedMinutes: r.expected_minutes ?? null,
      statusSince: r.s_status_since ?? r.s_created ?? null,
    };
  });
}

/** Cards still waiting on the user, per ledger task on this thread (answered-in-chat cards wait on the orchestrator, so they don't count). */
export function openCardsByTask(threadId: string, userId: number): Map<string, number> {
  const rows = getDb().prepare(`
    SELECT task_id, COUNT(*) AS cnt FROM orchestrator_decisions
     WHERE thread_id = ? AND user_id = ? AND task_id IS NOT NULL AND status IN ('pending', 'resolving')
       AND NOT (status = 'pending' AND ${awaitingSql("chat_answered_at")})
     GROUP BY task_id
  `).all(threadId, userId) as Array<{ task_id: string; cnt: number }>;
  return new Map(rows.map((r) => [r.task_id, r.cnt]));
}

// ─── Inbox Aggregations ───

/** Open decisions per thread; `sessionChatsOnly` limits it to decision-card session chats (not managed workers). */
export function countPendingDecisionsByThread(userId: number, ids?: string[], opts: { sessionChatsOnly?: boolean } = {}): Map<string, number> {
  if (ids && ids.length === 0) return new Map();
  const onlySessions = opts.sessionChatsOnly
    ? " AND thread_id IN (SELECT s.thread_id FROM agent_sessions s WHERE s.decision_mode = 'session') AND thread_id NOT IN (SELECT worker_thread_id FROM orchestrator_workers)"
    : "";
  const sql = ids
    ? `SELECT thread_id, COUNT(*) AS cnt FROM orchestrator_decisions WHERE user_id = ? AND status IN ('pending', 'resolving') AND NOT (status = 'pending' AND ${awaitingSql("chat_answered_at")}) AND NOT (status = 'pending' AND ${snoozedSql("")})${onlySessions} AND thread_id IN (${ids.map(() => "?").join(",")}) GROUP BY thread_id`
    : `SELECT thread_id, COUNT(*) AS cnt FROM orchestrator_decisions WHERE user_id = ? AND status IN ('pending', 'resolving') AND NOT (status = 'pending' AND ${awaitingSql("chat_answered_at")}) AND NOT (status = 'pending' AND ${snoozedSql("")})${onlySessions} GROUP BY thread_id`;
  const rows = (ids ? getDb().prepare(sql).all(userId, ...ids) : getDb().prepare(sql).all(userId)) as Array<{ thread_id: string; cnt: number }>;
  return new Map(rows.map((r) => [r.thread_id, r.cnt]));
}

export function countActiveWorkersByThread(userId: number, ids?: string[]): Map<string, number> {
  if (ids && ids.length === 0) return new Map();
  const idFilter = ids ? ` AND ow.orchestrator_thread_id IN (${ids.map(() => "?").join(",")})` : "";
  const sql = `
    SELECT ow.orchestrator_thread_id AS thread_id, COUNT(*) AS cnt
      FROM orchestrator_workers ow
      JOIN threads t ON t.id = ow.worker_thread_id
      LEFT JOIN thread_marks m ON m.thread_id = ow.worker_thread_id AND m.user_id = ow.user_id
     WHERE ow.user_id = ?${idFilter}
       AND (m.archived_at IS NULL OR (t.last_reply_at IS NOT NULL AND t.last_reply_at > m.archived_at))
     GROUP BY ow.orchestrator_thread_id
  `;
  const rows = (ids ? getDb().prepare(sql).all(userId, ...ids) : getDb().prepare(sql).all(userId)) as Array<{ thread_id: string; cnt: number }>;
  return new Map(rows.map((r) => [r.thread_id, r.cnt]));
}

/**
 * Orchestrator handling state for linked workers:
 * - `open`: workers with at least one unarchived orchestrator whose session is open.
 * - `cutoffs`: latest close/archive timestamp (epoch ms) across linked orchestrators,
 *   so pre-close replies stay quiet while replies after close/archive resurface normally.
 */
export function workerOrchestratorState(userId: number, ids?: string[]): { open: Set<string>; cutoffs: Map<string, number> } {
  const open = new Set<string>();
  const cutoffs = new Map<string, number>();
  if (ids && ids.length === 0) return { open, cutoffs };
  const idFilter = ids ? ` AND ow.worker_thread_id IN (${ids.map(() => "?").join(",")})` : "";
  const rows = getDb().prepare(`
    SELECT ow.worker_thread_id AS id,
           ot.last_reply_at AS orch_last_reply_at,
           om.archived_at AS orch_archived_at,
           os.closed_at AS orch_closed_at,
           os.pane_id AS orch_pane_id
      FROM orchestrator_workers ow
      JOIN threads ot ON ot.id = ow.orchestrator_thread_id
      LEFT JOIN agent_sessions os ON os.thread_id = ow.orchestrator_thread_id
      LEFT JOIN thread_marks om ON om.thread_id = ow.orchestrator_thread_id AND om.user_id = ow.user_id
     WHERE ow.user_id = ?${idFilter}
  `).all(userId, ...(ids ?? [])) as Array<{
    id: string;
    orch_last_reply_at: string | null;
    orch_archived_at: string | null;
    orch_closed_at: string | null;
    orch_pane_id: string | null;
  }>;
  for (const r of rows) {
    const orchArchived = isArchived({ archived_at: r.orch_archived_at, last_reply_at: r.orch_last_reply_at });
    if (!r.orch_closed_at && r.orch_pane_id && !orchArchived) {
      open.add(r.id);
      continue;
    }
    let cutoff = 0;
    if (r.orch_closed_at) cutoff = Math.max(cutoff, parseStamp(r.orch_closed_at));
    if (orchArchived && r.orch_archived_at) cutoff = Math.max(cutoff, parseStamp(r.orch_archived_at));
    if (cutoff > 0) {
      const prev = cutoffs.get(r.id) ?? 0;
      if (cutoff > prev) cutoffs.set(r.id, cutoff);
    }
  }
  return { open, cutoffs };
}

/** Worker threads linked to an unarchived orchestrator whose session is open. */
export function workersWithOpenOrchestrator(userId: number, ids?: string[]): Set<string> {
  return workerOrchestratorState(userId, ids).open;
}

/** How long a blocked worker stays out of Blocked after its orchestrator was told about it. */
export const BLOCKED_HANDOFF_MS = 10 * 60_000;

/**
 * Workers whose latest block was recorded for their orchestrator within BLOCKED_HANDOFF_MS and
 * didn't expire or fail delivery: the orchestrator is handling them, so they may stay out of Blocked.
 */
export function workersWithRecentBlockHandoff(userId: number, ids?: string[], now = Date.now()): Set<string> {
  if (ids && ids.length === 0) return new Set();
  const idFilter = ids ? ` AND e.worker_thread_id IN (${ids.map(() => "?").join(",")})` : "";
  const rows = getDb().prepare(`
    SELECT e.worker_thread_id AS id, e.outcome
      FROM orchestrator_events e
     WHERE e.user_id = ? AND e.event_type = 'worker_blocked' AND e.created_at >= ?${idFilter}
       AND e.created_at = (SELECT MAX(x.created_at) FROM orchestrator_events x
                            WHERE x.worker_thread_id = e.worker_thread_id AND x.event_type = 'worker_blocked')
  `).all(userId, now - BLOCKED_HANDOFF_MS, ...(ids ?? [])) as Array<{ id: string; outcome: string | null }>;
  return new Set(rows.filter((r) => r.outcome !== "expired" && r.outcome !== "failed" && r.outcome !== "stale").map((r) => r.id));
}

export type { ParsedDecisionBlock };
