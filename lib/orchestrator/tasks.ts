/**
 * Orchestrator task ledger (v2 state object): objectives, tasks, task events, artifacts.
 *
 * - orchestrator_tasks is the current-state projection. Every write to it goes through
 *   applyTaskChange(), which appends an orchestrator_task_events row in the same transaction,
 *   so replaying a task's events rebuilds its row exactly (replayTaskEvents).
 * - Objectives, task events, and artifacts are append-only: this file only INSERTs them,
 *   and schema triggers refuse UPDATEs of their columns.
 */
import { createId, getDb, getThread } from "@/lib/db";
import { publishInboxChange } from "@/lib/inbox-events";

export const TASK_STATUSES = ["queued", "running", "blocked", "verifying", "done", "failed", "cancelled", "budget_stopped"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set(["done", "failed", "cancelled"]);
/** Statuses the open tree hides: failed stays visible because the lead still has to act on it. */
const CLOSED_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set(["done", "cancelled"]);
/** Statuses a worker wrap-up leaves alone: terminal ones, and budget_stopped (its decision card is still open). */
const WRAP_UP_KEEPS: readonly TaskStatus[] = [...TERMINAL_TASK_STATUSES, "budget_stopped"];
export const TASK_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type TaskEffort = (typeof TASK_EFFORTS)[number];
export const TASK_SEATS = ["lead", "worker", "volume", "advisor", "council"] as const;
export type TaskSeat = (typeof TASK_SEATS)[number];
export const MAX_TASK_DEPTH = 2;
export const OBJECTIVE_SOURCES = ["user", "orchestrator", "decision"] as const;
export type ObjectiveSource = (typeof OBJECTIVE_SOURCES)[number];
export const ARTIFACT_KINDS = ["file", "pr", "commit", "branch", "artifact", "note", "other"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

/** Event kinds this PR writes; PR 4 adds retry / budget / advisor. */
export type TaskEventKind = "created" | "status" | "escalate" | "pin" | "worker" | "carry" | "note" | "project" | "suggest";

export type OrchestratorTask = {
  id: string;
  orchestratorThreadId: string;
  parentId: string | null;
  title: string;
  depth: number;
  seat: TaskSeat;
  status: TaskStatus;
  ownerAgent: string | null;
  workerThreadId: string | null;
  model: string;
  effort: TaskEffort;
  pinned: boolean;
  attempt: number;
  retries: number;
  infraRetries: number;
  budgetCapUsd: number | null;
  spentUsd: number;
  /** Board grouping (e.g. "Agents app", "Website"); a child task without one shows under its parent's. */
  project: string | null;
  /** A "Suggested next" item the orchestrator proposed; it stays queued and off the To do column until accepted. */
  suggested: boolean;
  createdAt: string;
  updatedAt: string;
};

export type TaskNode = OrchestratorTask & { lastNote: string | null; children: TaskNode[] };

export type TaskEvent = {
  id: string;
  taskId: string;
  seq: number;
  kind: string;
  fromValue: string | null;
  toValue: string | null;
  note: string | null;
  createdAt: string;
};

export type Objective = {
  id: string;
  orchestratorThreadId: string;
  userId: number;
  seq: number;
  text: string;
  source: ObjectiveSource;
  decisionId: string | null;
  supersedesId: string | null;
  createdAt: string;
};

export type Artifact = {
  id: string;
  orchestratorThreadId: string;
  taskId: string | null;
  path: string;
  kind: ArtifactKind;
  createdAt: string;
};

type TaskRow = {
  id: string;
  orchestrator_thread_id: string;
  parent_id: string | null;
  title: string;
  depth: number;
  seat: TaskSeat;
  status: TaskStatus;
  owner_agent: string | null;
  worker_thread_id: string | null;
  model: string;
  effort: TaskEffort;
  pinned: number;
  attempt: number;
  retries: number;
  infra_retries: number;
  budget_cap_usd: number | null;
  spent_usd: number;
  project: string | null;
  suggested: number;
  created_at: string;
  updated_at: string;
};

function toTask(r: TaskRow): OrchestratorTask {
  return {
    id: r.id,
    orchestratorThreadId: r.orchestrator_thread_id,
    parentId: r.parent_id,
    title: r.title,
    depth: r.depth,
    seat: r.seat,
    status: r.status,
    ownerAgent: r.owner_agent,
    workerThreadId: r.worker_thread_id,
    model: r.model,
    effort: r.effort,
    pinned: r.pinned === 1,
    attempt: r.attempt,
    retries: r.retries,
    infraRetries: r.infra_retries,
    budgetCapUsd: r.budget_cap_usd,
    spentUsd: r.spent_usd,
    project: r.project,
    suggested: r.suggested === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Same format as SQLite's strftime('%Y-%m-%d %H:%M:%f', 'now'), so a row and its event share one stamp. */
function nowStamp(): string {
  return new Date().toISOString().replace("T", " ").slice(0, 23);
}

function clip(s: string | null | undefined, max: number): string | null {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t ? t.slice(0, max) : null;
}

export const isTaskStatus = (v: unknown): v is TaskStatus => typeof v === "string" && (TASK_STATUSES as readonly string[]).includes(v);
export const isTaskEffort = (v: unknown): v is TaskEffort => typeof v === "string" && (TASK_EFFORTS as readonly string[]).includes(v);
export const isTaskSeat = (v: unknown): v is TaskSeat => typeof v === "string" && (TASK_SEATS as readonly string[]).includes(v);
export const isObjectiveSource = (v: unknown): v is ObjectiveSource => typeof v === "string" && (OBJECTIVE_SOURCES as readonly string[]).includes(v);
export const isArtifactKind = (v: unknown): v is ArtifactKind => typeof v === "string" && (ARTIFACT_KINDS as readonly string[]).includes(v);

function getTaskRow(id: string): TaskRow | null {
  return (getDb().prepare("SELECT * FROM orchestrator_tasks WHERE id = ?").get(id) as TaskRow | undefined) ?? null;
}

export function getTask(id: string): OrchestratorTask | null {
  const row = getTaskRow(id);
  return row ? toTask(row) : null;
}

/** The user who owns a task's orchestrator thread. */
export function taskOwnerId(task: Pick<OrchestratorTask, "orchestratorThreadId">): number | null {
  return getThread(task.orchestratorThreadId)?.user_id ?? null;
}

function appendEvent(taskId: string, kind: TaskEventKind, fromValue: string | null, toValue: string | null, note: string | null, at: string): void {
  const db = getDb();
  const { next } = db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM orchestrator_task_events WHERE task_id = ?").get(taskId) as { next: number };
  db.prepare(
    "INSERT INTO orchestrator_task_events (id, task_id, seq, kind, from_value, to_value, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(`ote_${createId(12)}`, taskId, next, kind, fromValue, toValue, note, at);
}

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

export type CreateTaskInput = {
  orchestratorThreadId: string;
  parentId?: string | null;
  title: string;
  seat?: TaskSeat;
  status?: TaskStatus;
  ownerAgent?: string | null;
  workerThreadId?: string | null;
  model: string;
  effort: TaskEffort;
  pinned?: boolean;
  budgetCapUsd?: number | null;
  note?: string | null;
  project?: string | null;
  /** A "Suggested next" item: queued, and model/effort may wait until a worker takes it. */
  suggested?: boolean;
};

export type TaskError = { ok: false; code: string; status: number; message: string };
const fail = (code: string, status: number, message: string): TaskError => ({ ok: false, code, status, message });

/** Fields the `created` event carries; replay starts from them. */
type CreatedPayload = {
  orchestratorThreadId: string;
  parentId: string | null;
  title: string;
  depth: number;
  seat: TaskSeat;
  status: TaskStatus;
  ownerAgent: string | null;
  workerThreadId: string | null;
  model: string;
  effort: TaskEffort;
  pinned: boolean;
  budgetCapUsd: number | null;
  /** Absent in events written before the session board. */
  project?: string | null;
  suggested?: boolean;
};

/** Model recorded on a suggestion that has no pin yet; the worker that takes it fills in its own. */
export const UNASSIGNED_MODEL = "";

/**
 * Create a task (projection row + `created` event, one transaction). Depth follows the parent
 * (parent depth + 1, at most 2); a root task is depth 0 for the lead's own seat, else 1.
 */
export function createTask(input: CreateTaskInput): { ok: true; task: OrchestratorTask } | TaskError {
  const title = clip(input.title, 120);
  if (!title) return fail("title_required", 400, "title is required");
  const suggested = input.suggested === true;
  if (suggested && input.status && input.status !== "queued") return fail("invalid_status", 400, "a suggestion is queued until it is accepted");
  // A suggestion is only an idea: its pin waits for the worker that takes it (attach fills it in).
  const model = clip(input.model, 120) ?? (suggested ? UNASSIGNED_MODEL : null);
  if (model === null) return fail("model_required", 400, "model is required");
  const effort: TaskEffort | null = isTaskEffort(input.effort) ? input.effort : suggested && !input.effort ? "medium" : null;
  if (!effort) return fail("effort_required", 400, `effort must be one of ${TASK_EFFORTS.join(", ")}`);
  const thread = getThread(input.orchestratorThreadId);
  if (!thread) return fail("not_found", 404, "Thread not found");

  let depth: number;
  const parentId = input.parentId || null;
  if (parentId) {
    const parent = getTaskRow(parentId);
    if (!parent || parent.orchestrator_thread_id !== input.orchestratorThreadId) return fail("parent_not_found", 400, "parentId is not a task on this thread");
    depth = parent.depth + 1;
    if (depth > MAX_TASK_DEPTH) return fail("too_deep", 409, `Tasks nest at most ${MAX_TASK_DEPTH} levels under the lead`);
  } else {
    depth = input.seat === "lead" ? 0 : 1;
  }
  const seat: TaskSeat = input.seat ?? (depth === 2 ? "volume" : depth === 0 ? "lead" : "worker");
  const workerThreadId = input.workerThreadId || null;
  if (workerThreadId && getThread(workerThreadId)?.user_id !== thread.user_id) return fail("worker_not_found", 400, "workerThreadId is not a chat you own");
  const budgetCapUsd = typeof input.budgetCapUsd === "number" && Number.isFinite(input.budgetCapUsd) && input.budgetCapUsd >= 0 ? input.budgetCapUsd : null;
  const project = clip(input.project, 60);

  const payload: CreatedPayload = {
    orchestratorThreadId: input.orchestratorThreadId,
    parentId,
    title,
    depth,
    seat,
    status: input.status && isTaskStatus(input.status) ? input.status : "queued",
    ownerAgent: clip(input.ownerAgent, 120),
    workerThreadId,
    model,
    effort,
    pinned: !!input.pinned,
    budgetCapUsd,
    project,
    suggested,
  };
  const id = `otk_${createId(12)}`;
  const at = nowStamp();
  const db = getDb();
  db.transaction(() => {
    db.prepare(`
      INSERT INTO orchestrator_tasks (id, orchestrator_thread_id, parent_id, title, depth, seat, status, owner_agent,
        worker_thread_id, model, effort, pinned, budget_cap_usd, project, suggested, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, payload.orchestratorThreadId, payload.parentId, payload.title, payload.depth, payload.seat, payload.status, payload.ownerAgent,
      payload.workerThreadId, payload.model, payload.effort, payload.pinned ? 1 : 0, payload.budgetCapUsd, payload.project, payload.suggested ? 1 : 0, at, at);
    appendEvent(id, "created", null, JSON.stringify(payload), clip(input.note, 300), at);
  })();
  publishInboxChange(input.orchestratorThreadId);
  return { ok: true, task: getTask(id)! };
}

export type TaskChange = {
  status?: TaskStatus;
  model?: string;
  effort?: TaskEffort;
  pinned?: boolean;
  workerThreadId?: string | null;
  orchestratorThreadId?: string;
  /** Board grouping; null or "" clears it. */
  project?: string | null;
  /** false accepts a suggestion onto the board's To do column. */
  suggested?: boolean;
  note?: string | null;
};

const pair = (model: string, effort: string) => `${model}·${effort}`;

/**
 * The one write path for orchestrator_tasks: updates the row and appends one event per changed
 * field in a single transaction. A note with nothing else changed appends a `note` event; a
 * change with neither writes nothing. `guard` runs inside the transaction and can refuse it.
 * `publish: false` skips the inbox notice (callers inside an outer transaction publish after commit).
 */
export function applyTaskChange(
  taskId: string,
  change: TaskChange,
  opts: { guard?: (task: OrchestratorTask) => TaskError | null; publish?: boolean } = {},
): { ok: true; task: OrchestratorTask; changed: boolean } | TaskError {
  const db = getDb();
  const note = clip(change.note, 300);
  // Validate everything first: an early return inside the transaction would commit the events already appended.
  if (change.status !== undefined && !isTaskStatus(change.status)) return fail("invalid_status", 400, `status must be one of ${TASK_STATUSES.join(", ")}`);
  if (change.effort !== undefined && !isTaskEffort(change.effort)) return fail("invalid_effort", 400, `effort must be one of ${TASK_EFFORTS.join(", ")}`);
  const newModel = change.model !== undefined ? clip(change.model, 120) : undefined;
  if (change.model !== undefined && !newModel) return fail("model_required", 400, "model can't be empty");
  let changed = false;
  let threadId: string | null = null;
  const result = db.transaction((): TaskError | null => {
    const cur = getTaskRow(taskId);
    if (!cur) return fail("not_found", 404, "Task not found");
    const refused = opts.guard?.(toTask(cur));
    if (refused) return refused;
    threadId = cur.orchestrator_thread_id;
    const at = nowStamp();
    const sets: string[] = [];
    const args: unknown[] = [];
    const events: Array<[TaskEventKind, string | null, string | null]> = [];

    if (change.status !== undefined && change.status !== cur.status) {
      sets.push("status = ?"); args.push(change.status);
      events.push(["status", cur.status, change.status]);
    }
    const model = newModel ?? cur.model;
    const effort = change.effort ?? cur.effort;
    if (model !== cur.model || effort !== cur.effort) {
      sets.push("model = ?", "effort = ?"); args.push(model, effort);
      events.push(["escalate", pair(cur.model, cur.effort), pair(model, effort)]);
    }
    if (change.pinned !== undefined && (change.pinned ? 1 : 0) !== cur.pinned) {
      sets.push("pinned = ?"); args.push(change.pinned ? 1 : 0);
      events.push(["pin", String(cur.pinned), change.pinned ? "1" : "0"]);
    }
    if (change.workerThreadId !== undefined && (change.workerThreadId || null) !== cur.worker_thread_id) {
      sets.push("worker_thread_id = ?"); args.push(change.workerThreadId || null);
      events.push(["worker", cur.worker_thread_id, change.workerThreadId || null]);
    }
    if (change.project !== undefined) {
      const project = clip(change.project, 60);
      if (project !== cur.project) {
        sets.push("project = ?"); args.push(project);
        events.push(["project", cur.project, project]);
      }
    }
    if (change.suggested !== undefined && (change.suggested ? 1 : 0) !== cur.suggested) {
      sets.push("suggested = ?"); args.push(change.suggested ? 1 : 0);
      events.push(["suggest", String(cur.suggested), change.suggested ? "1" : "0"]);
    }
    if (change.orchestratorThreadId !== undefined && change.orchestratorThreadId !== cur.orchestrator_thread_id) {
      sets.push("orchestrator_thread_id = ?"); args.push(change.orchestratorThreadId);
      events.push(["carry", cur.orchestrator_thread_id, change.orchestratorThreadId]);
      threadId = change.orchestratorThreadId;
    }
    if (events.length === 0 && note) events.push(["note", null, null]);
    if (events.length === 0) return null;
    sets.push("updated_at = ?"); args.push(at);
    db.prepare(`UPDATE orchestrator_tasks SET ${sets.join(", ")} WHERE id = ?`).run(...args, taskId);
    for (const [kind, from, to] of events) appendEvent(taskId, kind, from, to, note, at);
    changed = true;
    return null;
  })();
  if (result) return result;
  if (changed && threadId && opts.publish !== false) publishInboxChange(threadId);
  return { ok: true, task: getTask(taskId)!, changed };
}

/** A task's events, oldest first. */
export function listTaskEvents(taskId: string): TaskEvent[] {
  const rows = getDb().prepare("SELECT * FROM orchestrator_task_events WHERE task_id = ? ORDER BY seq").all(taskId) as Array<{
    id: string; task_id: string; seq: number; kind: string; from_value: string | null; to_value: string | null; note: string | null; created_at: string;
  }>;
  return rows.map((r) => ({ id: r.id, taskId: r.task_id, seq: r.seq, kind: r.kind, fromValue: r.from_value, toValue: r.to_value, note: r.note, createdAt: r.created_at }));
}

/** Rebuild a task's projection from its events alone (null when there's no `created` event). */
export function replayTaskEvents(taskId: string, events: TaskEvent[]): OrchestratorTask | null {
  const first = events[0];
  if (!first || first.kind !== "created" || !first.toValue) return null;
  const p = JSON.parse(first.toValue) as CreatedPayload;
  const t: OrchestratorTask = {
    id: taskId,
    orchestratorThreadId: p.orchestratorThreadId,
    parentId: p.parentId,
    title: p.title,
    depth: p.depth,
    seat: p.seat,
    status: p.status,
    ownerAgent: p.ownerAgent,
    workerThreadId: p.workerThreadId,
    model: p.model,
    effort: p.effort,
    pinned: p.pinned,
    attempt: 1,
    retries: 0,
    infraRetries: 0,
    budgetCapUsd: p.budgetCapUsd,
    spentUsd: 0,
    project: p.project ?? null,
    suggested: p.suggested ?? false,
    createdAt: first.createdAt,
    updatedAt: first.createdAt,
  };
  for (const e of events.slice(1)) {
    switch (e.kind) {
      case "status": t.status = e.toValue as TaskStatus; break;
      case "escalate": {
        const i = (e.toValue ?? "").lastIndexOf("·");
        t.model = (e.toValue ?? "").slice(0, i);
        t.effort = (e.toValue ?? "").slice(i + 1) as TaskEffort;
        break;
      }
      case "pin": t.pinned = e.toValue === "1"; break;
      case "worker": t.workerThreadId = e.toValue; break;
      case "carry": t.orchestratorThreadId = e.toValue ?? t.orchestratorThreadId; break;
      case "project": t.project = e.toValue; break;
      case "suggest": t.suggested = e.toValue === "1"; break;
    }
    t.updatedAt = e.createdAt;
  }
  return t;
}

const STATUS_RANK: Record<TaskStatus, number> = {
  blocked: 0, failed: 1, budget_stopped: 2, running: 3, verifying: 4, queued: 5, done: 6, cancelled: 7,
};

/**
 * A thread's tasks as a tree. `open` drops done and cancelled tasks; a kept task whose parent was
 * filtered out becomes a root. Blocked/failed first, then running, then queued, newest first within each.
 */
export function listTaskTree(orchestratorThreadId: string, opts: { status?: "open" | "all" } = {}): TaskNode[] {
  const db = getDb();
  const rows = db.prepare(`
    SELECT t.*,
           (SELECT e.note FROM orchestrator_task_events e WHERE e.task_id = t.id AND e.note IS NOT NULL ORDER BY e.seq DESC LIMIT 1) AS last_note
      FROM orchestrator_tasks t
     WHERE t.orchestrator_thread_id = ?
     ORDER BY t.rowid
  `).all(orchestratorThreadId) as Array<TaskRow & { last_note: string | null }>;
  const keep = opts.status === "all" ? rows : rows.filter((r) => !CLOSED_TASK_STATUSES.has(r.status));
  const nodes = new Map<string, TaskNode>(keep.map((r) => [r.id, { ...toTask(r), lastNote: r.last_note, children: [] }]));
  // Insertion order breaks created_at ties (same-millisecond inserts).
  const inserted = new Map(keep.map((r, i) => [r.id, i]));
  const roots: TaskNode[] = [];
  for (const n of nodes.values()) {
    const parent = n.parentId ? nodes.get(n.parentId) : undefined;
    if (parent) parent.children.push(n);
    else roots.push(n);
  }
  const order = (list: TaskNode[]) => {
    list.sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.createdAt.localeCompare(a.createdAt) || inserted.get(b.id)! - inserted.get(a.id)!);
    for (const n of list) order(n.children);
  };
  order(roots);
  return roots;
}

/** Cancel a wrapped-up worker's open tasks (all but WRAP_UP_KEEPS). Returns the ids cancelled. */
export function cancelOpenTasksForWorker(workerThreadId: string, note = "worker wrapped up"): string[] {
  const ids = (getDb().prepare(
    `SELECT id FROM orchestrator_tasks WHERE worker_thread_id = ? AND status NOT IN (${WRAP_UP_KEEPS.map(() => "?").join(", ")})`,
  ).all(workerThreadId, ...WRAP_UP_KEEPS) as Array<{ id: string }>).map((r) => r.id);
  for (const id of ids) applyTaskChange(id, { status: "cancelled", note });
  return ids;
}

/**
 * Whether a worker may take a task for a session start. Refuses tasks on another tree, closed
 * tasks (done/cancelled), and tasks assigned to another worker unless that attempt failed.
 */
function attachRefusalFor(task: OrchestratorTask | null, orchestratorThreadIds: string[], workerThreadId: string, userId: number): TaskError | null {
  if (!task || taskOwnerId(task) !== userId) return fail("task_not_found", 404, "Task not found");
  if (!orchestratorThreadIds.includes(task.orchestratorThreadId)) return fail("task_thread_mismatch", 409, "That task belongs to another orchestrator thread");
  if (task.status === "done" || task.status === "cancelled") return fail("task_closed", 409, `That task is ${task.status}`);
  if (task.workerThreadId && task.workerThreadId !== workerThreadId && task.status !== "failed") {
    return fail("task_busy", 409, "That task is assigned to another worker");
  }
  return null;
}

export function taskAttachRefusal(taskId: string, orchestratorThreadIds: string[], workerThreadId: string, userId: number): TaskError | null {
  return attachRefusalFor(getTask(taskId), orchestratorThreadIds, workerThreadId, userId);
}

/**
 * Point a task at the worker whose session just started and mark it running. Re-checks the
 * refusal inside the write, so a task closed or taken while the session launched is left alone.
 */
export function attachWorkerToTask(
  taskId: string,
  orchestratorThreadIds: string[],
  workerThreadId: string,
  userId: number,
  pin?: { model?: string | null; effort?: string | null },
): { ok: true; task: OrchestratorTask; changed: boolean } | TaskError {
  // A suggestion taken straight from the board has no pin yet: it gets the worker's. A pinned task keeps its own.
  const unassigned = getTask(taskId)?.model === UNASSIGNED_MODEL;
  const model = unassigned ? clip(pin?.model, 120) ?? undefined : undefined;
  const effort = unassigned && model && isTaskEffort(pin?.effort) ? pin.effort : undefined;
  return applyTaskChange(taskId, { workerThreadId, status: "running", suggested: false, model, effort, note: "session started" }, {
    guard: (task) => attachRefusalFor(task, orchestratorThreadIds, workerThreadId, userId),
  });
}

// ---------------------------------------------------------------------------
// Objectives (append-only)
// ---------------------------------------------------------------------------

type ObjectiveRow = {
  id: string; orchestrator_thread_id: string; user_id: number; seq: number; text: string; source: ObjectiveSource;
  decision_id: string | null; supersedes_id: string | null; created_at: string;
};
const toObjective = (r: ObjectiveRow): Objective => ({
  id: r.id, orchestratorThreadId: r.orchestrator_thread_id, userId: r.user_id, seq: r.seq, text: r.text, source: r.source,
  decisionId: r.decision_id, supersedesId: r.supersedes_id, createdAt: r.created_at,
});

/** A thread's objectives, oldest first. */
export function listObjectives(orchestratorThreadId: string): Objective[] {
  return (getDb().prepare("SELECT * FROM orchestrator_objectives WHERE orchestrator_thread_id = ? ORDER BY seq").all(orchestratorThreadId) as ObjectiveRow[]).map(toObjective);
}

/** Current objective: the thread's highest seq (supersedes_id records lineage only). */
export function currentObjective(orchestratorThreadId: string): Objective | null {
  const row = getDb().prepare(
    "SELECT * FROM orchestrator_objectives WHERE orchestrator_thread_id = ? ORDER BY seq DESC LIMIT 1",
  ).get(orchestratorThreadId) as ObjectiveRow | undefined;
  return row ? toObjective(row) : null;
}

/** Append an objective; it supersedes the current one unless `supersedesId` names another row on the thread. */
export function createObjective(input: {
  orchestratorThreadId: string;
  userId: number;
  text: string;
  source: ObjectiveSource;
  decisionId?: string | null;
  supersedesId?: string | null;
}): { ok: true; objective: Objective } | TaskError {
  const text = clip(input.text, 500);
  if (!text) return fail("text_required", 400, "text is required");
  if (!isObjectiveSource(input.source)) return fail("invalid_source", 400, `source must be one of ${OBJECTIVE_SOURCES.join(", ")}`);
  const db = getDb();
  if (input.decisionId) {
    const d = db.prepare("SELECT thread_id FROM orchestrator_decisions WHERE id = ?").get(input.decisionId) as { thread_id: string } | undefined;
    if (!d || d.thread_id !== input.orchestratorThreadId) return fail("decision_not_found", 400, "decisionId is not a card on this thread");
  }
  if (input.supersedesId) {
    const s = db.prepare("SELECT orchestrator_thread_id FROM orchestrator_objectives WHERE id = ?").get(input.supersedesId) as { orchestrator_thread_id: string } | undefined;
    if (!s || s.orchestrator_thread_id !== input.orchestratorThreadId) return fail("objective_not_found", 400, "supersedesId is not an objective on this thread");
  }
  const id = `oob_${createId(12)}`;
  db.transaction(() => {
    const supersedes = input.supersedesId ?? currentObjective(input.orchestratorThreadId)?.id ?? null;
    const { next } = db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM orchestrator_objectives WHERE orchestrator_thread_id = ?").get(input.orchestratorThreadId) as { next: number };
    db.prepare(
      "INSERT INTO orchestrator_objectives (id, orchestrator_thread_id, user_id, seq, text, source, decision_id, supersedes_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, input.orchestratorThreadId, input.userId, next, text, input.source, input.decisionId || null, supersedes);
  })();
  publishInboxChange(input.orchestratorThreadId);
  const row = db.prepare("SELECT * FROM orchestrator_objectives WHERE id = ?").get(id) as ObjectiveRow;
  return { ok: true, objective: toObjective(row) };
}

// ---------------------------------------------------------------------------
// Artifacts (append-only)
// ---------------------------------------------------------------------------

type ArtifactRow = { id: string; orchestrator_thread_id: string; task_id: string | null; path: string; kind: ArtifactKind; created_at: string };
const toArtifact = (r: ArtifactRow): Artifact => ({ id: r.id, orchestratorThreadId: r.orchestrator_thread_id, taskId: r.task_id, path: r.path, kind: r.kind, createdAt: r.created_at });

/** Record an artifact; a path already recorded on the thread returns the existing row. */
export function createArtifact(input: { orchestratorThreadId: string; taskId?: string | null; path: string; kind: ArtifactKind }): { ok: true; artifact: Artifact; created: boolean } | TaskError {
  const path = (input.path ?? "").trim().slice(0, 1000);
  if (!path) return fail("path_required", 400, "path is required");
  if (!isArtifactKind(input.kind)) return fail("invalid_kind", 400, `kind must be one of ${ARTIFACT_KINDS.join(", ")}`);
  const db = getDb();
  if (input.taskId) {
    const t = getTaskRow(input.taskId);
    if (!t || t.orchestrator_thread_id !== input.orchestratorThreadId) return fail("task_not_found", 400, "taskId is not a task on this thread");
  }
  const id = `oar_${createId(12)}`;
  const res = db.prepare(
    "INSERT OR IGNORE INTO orchestrator_artifacts (id, orchestrator_thread_id, task_id, path, kind) VALUES (?, ?, ?, ?, ?)",
  ).run(id, input.orchestratorThreadId, input.taskId || null, path, input.kind);
  const row = db.prepare("SELECT * FROM orchestrator_artifacts WHERE orchestrator_thread_id = ? AND path = ?").get(input.orchestratorThreadId, path) as ArtifactRow;
  if (res.changes > 0) publishInboxChange(input.orchestratorThreadId);
  return { ok: true, artifact: toArtifact(row), created: res.changes > 0 };
}

/** A thread's artifacts, newest first. */
export function listArtifacts(orchestratorThreadId: string, opts: { taskId?: string | null; limit?: number } = {}): Artifact[] {
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)));
  const rows = opts.taskId
    ? getDb().prepare("SELECT * FROM orchestrator_artifacts WHERE orchestrator_thread_id = ? AND task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(orchestratorThreadId, opts.taskId, limit)
    : getDb().prepare("SELECT * FROM orchestrator_artifacts WHERE orchestrator_thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(orchestratorThreadId, limit);
  return (rows as ArtifactRow[]).map(toArtifact);
}

// ---------------------------------------------------------------------------
// Rollover
// ---------------------------------------------------------------------------

/**
 * Carry the ledger to the chat that continues a rolled-over pane: tasks move through their
 * event path (`carry` / `worker` events); the current objective and the artifacts are copied
 * as new rows (the originals stay, append-only). The copied objective's supersedes_id names
 * the archived chat's row on purpose (lineage). Runs inside the split's transaction, which
 * publishes both chats once it commits.
 */
export function carryTaskLedgerOnSplit(oldThreadId: string, newThreadId: string): void {
  if (oldThreadId === newThreadId) return;
  const db = getDb();
  const note = "chat rolled over";
  for (const { id } of db.prepare("SELECT id FROM orchestrator_tasks WHERE orchestrator_thread_id = ?").all(oldThreadId) as Array<{ id: string }>) {
    applyTaskChange(id, { orchestratorThreadId: newThreadId, note }, { publish: false });
  }
  for (const { id } of db.prepare("SELECT id FROM orchestrator_tasks WHERE worker_thread_id = ?").all(oldThreadId) as Array<{ id: string }>) {
    applyTaskChange(id, { workerThreadId: newThreadId, note }, { publish: false });
  }
  const cur = currentObjective(oldThreadId);
  if (cur && !currentObjective(newThreadId)) {
    db.prepare(
      "INSERT INTO orchestrator_objectives (id, orchestrator_thread_id, user_id, seq, text, source, decision_id, supersedes_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(`oob_${createId(12)}`, newThreadId, cur.userId, cur.seq, cur.text, cur.source, cur.decisionId, cur.id, cur.createdAt);
  }
  db.prepare(`
    INSERT OR IGNORE INTO orchestrator_artifacts (id, orchestrator_thread_id, task_id, path, kind, created_at)
    SELECT 'oar_' || lower(hex(randomblob(6))), ?, task_id, path, kind, created_at FROM orchestrator_artifacts WHERE orchestrator_thread_id = ?
  `).run(newThreadId, oldThreadId);
}
