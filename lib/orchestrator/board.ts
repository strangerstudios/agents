/**
 * Session board: the orchestrator thread's task ledger seen as a small kanban, grouped by project.
 * No store of its own: columns are derived from task status and open cards, and "Suggested next"
 * is the queued tasks the orchestrator proposed (suggested = 1). It lives as long as the
 * orchestrator thread does (and moves with it on a rollover, like the rest of the ledger).
 */
import { getDb } from "@/lib/db";
import { openCardsByTask } from "./store";
import { UNASSIGNED_MODEL, type OrchestratorTask, type TaskStatus } from "./tasks";

export const BOARD_COLUMNS = ["todo", "doing", "waiting", "done"] as const;
export type BoardColumn = (typeof BOARD_COLUMNS)[number];
export const BOARD_COLUMN_LABELS: Record<BoardColumn, string> = { todo: "To do", doing: "Doing", waiting: "Waiting on you", done: "Done" };
/** Done cards shown per board, newest first; the rest are counted. */
export const BOARD_DONE_SHOWN = 20;
export const NO_PROJECT = "Other";

export type BoardCard = {
  id: string;
  title: string;
  status: TaskStatus;
  project: string | null;
  workerThreadId: string | null;
  /** null while a suggestion has no pin yet. */
  model: string | null;
  effort: string | null;
  lastNote: string | null;
  /** Cards on this task still waiting on the user. */
  openCards: number;
  /** Volume (depth-2) tasks under it; they don't get cards of their own. */
  subtasks: number;
  updatedAt: string;
};

export type BoardProject = { name: string; columns: Record<BoardColumn, BoardCard[]>; counts: Record<BoardColumn, number> };
export type SessionBoard = {
  projects: BoardProject[];
  suggested: BoardCard[];
  counts: Record<BoardColumn | "suggested", number>;
};

/** Which column a task sits in, or null when it's off the board (cancelled, or a pending suggestion). */
export function boardColumnOf(task: Pick<OrchestratorTask, "status" | "suggested">, openCards = 0): BoardColumn | "suggested" | null {
  if (task.status === "cancelled") return null;
  if (task.status === "done") return "done";
  if (task.suggested && task.status === "queued") return "suggested";
  if (openCards > 0 || task.status === "blocked" || task.status === "budget_stopped") return "waiting";
  if (task.status === "running" || task.status === "verifying") return "doing";
  return "todo"; // queued, or failed (the lead still has to re-run or drop it)
}

type Row = {
  id: string; parent_id: string | null; title: string; depth: number; status: TaskStatus; project: string | null; suggested: number;
  worker_thread_id: string | null; model: string; effort: string; updated_at: string; last_note: string | null;
};

const emptyColumns = <T,>(make: () => T): Record<BoardColumn, T> => ({ todo: make(), doing: make(), waiting: make(), done: make() });

export function buildSessionBoard(threadId: string, userId: number, opts: { doneShown?: number } = {}): SessionBoard {
  const rows = getDb().prepare(`
    SELECT t.id, t.parent_id, t.title, t.depth, t.status, t.project, t.suggested, t.worker_thread_id, t.model, t.effort, t.updated_at,
           (SELECT e.note FROM orchestrator_task_events e WHERE e.task_id = t.id AND e.note IS NOT NULL ORDER BY e.seq DESC LIMIT 1) AS last_note
      FROM orchestrator_tasks t
     WHERE t.orchestrator_thread_id = ?
     ORDER BY t.updated_at DESC, t.rowid DESC
  `).all(threadId) as Row[];
  const byId = new Map(rows.map((r) => [r.id, r]));
  // A task without a project shows under its nearest ancestor's.
  const projectOf = (r: Row): string | null => {
    for (let at: Row | undefined = r, hops = 0; at && hops < 4; at = at.parent_id ? byId.get(at.parent_id) : undefined, hops++) {
      if (at.project) return at.project;
    }
    return null;
  };
  const subtasks = new Map<string, number>();
  for (const r of rows) if (r.depth >= 2 && r.parent_id && r.status !== "cancelled") subtasks.set(r.parent_id, (subtasks.get(r.parent_id) ?? 0) + 1);
  const cards = openCardsByTask(threadId, userId);

  const projects = new Map<string, BoardProject>();
  const suggested: BoardCard[] = [];
  const counts: SessionBoard["counts"] = { todo: 0, doing: 0, waiting: 0, done: 0, suggested: 0 };
  const doneShown = opts.doneShown ?? BOARD_DONE_SHOWN;
  for (const r of rows) {
    if (r.depth >= 2) continue;
    const openCards = cards.get(r.id) ?? 0;
    const column = boardColumnOf({ status: r.status, suggested: r.suggested === 1 }, openCards);
    if (!column) continue;
    const project = projectOf(r);
    const card: BoardCard = {
      id: r.id,
      title: r.title,
      status: r.status,
      project,
      workerThreadId: r.worker_thread_id,
      model: r.model === UNASSIGNED_MODEL ? null : r.model,
      effort: r.model === UNASSIGNED_MODEL ? null : r.effort,
      lastNote: r.last_note,
      openCards,
      subtasks: subtasks.get(r.id) ?? 0,
      updatedAt: r.updated_at,
    };
    counts[column]++;
    if (column === "suggested") { suggested.push(card); continue; }
    const name = project ?? NO_PROJECT;
    let p = projects.get(name);
    if (!p) projects.set(name, p = { name, columns: emptyColumns(() => [] as BoardCard[]), counts: emptyColumns(() => 0) });
    p.counts[column]++;
    if (column !== "done" || counts.done <= doneShown) p.columns[column].push(card);
  }
  // Rows came newest first, so projects are in order of their latest change; "Other" goes last.
  const list = [...projects.values()].sort((a, b) => Number(a.name === NO_PROJECT) - Number(b.name === NO_PROJECT));
  return { projects: list, suggested, counts };
}

/** One line for wake prompts: "Board: 2 to do · 1 doing · 1 waiting on you · 3 suggested". */
export function boardSummaryLine(board: Pick<SessionBoard, "counts">): string | null {
  const c = board.counts;
  if (!c.todo && !c.doing && !c.waiting && !c.suggested) return null;
  return `Board: ${c.todo} to do · ${c.doing} doing · ${c.waiting} waiting on the user · ${c.suggested} suggested next.`;
}
