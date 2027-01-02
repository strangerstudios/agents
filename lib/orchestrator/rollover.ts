/**
 * A pane that rolls over (/clear, /new, /resume) moves to a fresh chat and the old one is archived
 * (lib/sessions/service.ts splitSessionChat). Orchestration belongs to the conversation the pane
 * carries on, so it moves too: a worker's link to its orchestrator, an orchestrator's workers,
 * decision cards, undelivered wake events, nudges and hand-backs, the task ledger, and the inbox pin.
 *
 * The pane keeps the env and briefing it was launched with, which name the old thread, so API
 * calls naming an archived, continued thread are resolved to the chat that continued it.
 */
import { getDb } from "@/lib/db";
import { orchestratorEnabled } from "./enabled";
import { carryTaskLedgerOnSplit } from "./tasks";

const MAX_HOPS = 20;

/** Move orchestration from a split chat to the chat that continues its pane. Runs inside the split's transaction. */
export function carryOrchestrationOnSplit(oldThreadId: string, newThreadId: string, userId: number): void {
  if (!orchestratorEnabled() || oldThreadId === newThreadId) return;
  const db = getDb();
  // Links: as a worker (to its orchestrator) and as an orchestrator (to its workers). A link the new chat already has wins.
  db.prepare("UPDATE OR IGNORE orchestrator_workers SET worker_thread_id = ? WHERE worker_thread_id = ?").run(newThreadId, oldThreadId);
  db.prepare("UPDATE OR IGNORE orchestrator_workers SET orchestrator_thread_id = ? WHERE orchestrator_thread_id = ?").run(newThreadId, oldThreadId);
  db.prepare("DELETE FROM orchestrator_workers WHERE worker_thread_id = ? OR orchestrator_thread_id = ?").run(oldThreadId, oldThreadId);
  // Cards keep their numbers: the new chat has none of its own yet.
  db.prepare("UPDATE orchestrator_decisions SET thread_id = ? WHERE thread_id = ?").run(newThreadId, oldThreadId);
  db.prepare("UPDATE orchestrator_decisions SET worker_thread_id = ? WHERE worker_thread_id = ?").run(newThreadId, oldThreadId);
  db.prepare("UPDATE orchestrator_events SET orchestrator_thread_id = ? WHERE orchestrator_thread_id = ? AND delivered_at IS NULL").run(newThreadId, oldThreadId);
  db.prepare("UPDATE orchestrator_events SET worker_thread_id = ? WHERE worker_thread_id = ? AND delivered_at IS NULL").run(newThreadId, oldThreadId);
  // 'sending' too: a send in flight that fails is released by row id and must retry on the new chat.
  db.prepare("UPDATE orchestrator_compactions SET thread_id = ? WHERE thread_id = ? AND handback_status IN ('pending', 'retry', 'sending')").run(newThreadId, oldThreadId);
  db.prepare("UPDATE OR IGNORE orchestrator_ask_nudges SET thread_id = ? WHERE thread_id = ? AND delivered_at IS NULL").run(newThreadId, oldThreadId);
  // The heartbeat setting follows the orchestrator (a row the new chat already has wins).
  db.prepare(`
    INSERT OR IGNORE INTO orchestrator_settings (thread_id, heartbeat_minutes, last_heartbeat_at)
    SELECT ?, heartbeat_minutes, last_heartbeat_at FROM orchestrator_settings WHERE thread_id = ?
  `).run(newThreadId, oldThreadId);
  // Tasks (through their event path), the current objective, and artifacts.
  carryTaskLedgerOnSplit(oldThreadId, newThreadId);
  // The pin follows the conversation.
  const mark = db.prepare("SELECT pinned_at FROM thread_marks WHERE user_id = ? AND thread_id = ?").get(userId, oldThreadId) as { pinned_at: string | null } | undefined;
  if (mark?.pinned_at) {
    db.prepare("INSERT INTO thread_marks (user_id, thread_id) VALUES (?, ?) ON CONFLICT DO NOTHING").run(userId, newThreadId);
    db.prepare("UPDATE thread_marks SET pinned_at = ? WHERE user_id = ? AND thread_id = ?").run(mark.pinned_at, userId, newThreadId);
    db.prepare("UPDATE thread_marks SET pinned_at = NULL WHERE user_id = ? AND thread_id = ?").run(userId, oldThreadId);
  }
}

/** The chat that now carries this thread's pane (itself when it never rolled over). */
export function continuedThreadId(threadId: string): string {
  if (!threadId || !orchestratorEnabled()) return threadId;
  const stmt = getDb().prepare("SELECT continued_in FROM agent_sessions WHERE thread_id = ?");
  const seen = new Set([threadId]);
  let at = threadId;
  for (let i = 0; i < MAX_HOPS; i++) {
    const next = (stmt.get(at) as { continued_in: string | null } | undefined)?.continued_in;
    if (!next || seen.has(next)) break;
    seen.add(next);
    at = next;
  }
  return at;
}
