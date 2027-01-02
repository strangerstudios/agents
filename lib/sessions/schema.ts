/** agent_sessions: one harness session (a herdr pane) bound to a chat thread. No imports, so db.ts can call it. */
import type Database from "better-sqlite3";

export function ensureSessionsSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_sessions (
      thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
      pane_id TEXT NOT NULL,
      tab_id TEXT,
      herdr_workspace_id TEXT,
      harness TEXT NOT NULL,
      model TEXT,
      cwd TEXT NOT NULL,
      workspace_id TEXT,
      agent_id TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      closed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_agent_sessions_pane ON agent_sessions(pane_id);
  `);
  // A first prompt waiting for the harness to get past a startup dialog (folder trust, updates).
  const cols = db.prepare("PRAGMA table_info(agent_sessions)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "pending_prompt")) db.exec("ALTER TABLE agent_sessions ADD COLUMN pending_prompt TEXT");
  // The harness's session log, saved once known, so the transcript outlives the pane.
  if (!cols.some((c) => c.name === "transcript_source")) db.exec("ALTER TABLE agent_sessions ADD COLUMN transcript_source TEXT");
  if (!cols.some((c) => c.name === "transcript_path")) db.exec("ALTER TABLE agent_sessions ADD COLUMN transcript_path TEXT");
  // Last pane status the watcher saw; survives restarts so a finished turn is noticed once.
  if (!cols.some((c) => c.name === "last_status")) db.exec("ALTER TABLE agent_sessions ADD COLUMN last_status TEXT");
  // When last_status last changed (the orchestrator heartbeat's "working for N min").
  if (!cols.some((c) => c.name === "status_since")) db.exec("ALTER TABLE agent_sessions ADD COLUMN status_since TEXT");
  // 0 when a session started without an initial prompt (so heartbeat never flags it as unprompted).
  if (!cols.some((c) => c.name === "prompt_expected")) db.exec("ALTER TABLE agent_sessions ADD COLUMN prompt_expected INTEGER NOT NULL DEFAULT 1");
  // herdr's unique terminal id: pane ids like "w1:p1" are reused, terminal ids aren't.
  if (!cols.some((c) => c.name === "terminal_id")) db.exec("ALTER TABLE agent_sessions ADD COLUMN terminal_id TEXT");
  // The start attempt that owns the row, so a retried request gets its own session back.
  if (!cols.some((c) => c.name === "client_id")) db.exec("ALTER TABLE agent_sessions ADD COLUMN client_id TEXT");
  // The harness's own session id last seen in the pane; it changes on /clear or /resume, from any client.
  if (!cols.some((c) => c.name === "native_session_id")) db.exec("ALTER TABLE agent_sessions ADD COLUMN native_session_id TEXT");
  // Whether the harness was launched with its permission prompts bypassed (NULL: unknown, rows from before).
  if (!cols.some((c) => c.name === "skip_permissions")) db.exec("ALTER TABLE agent_sessions ADD COLUMN skip_permissions INTEGER");
  // The chat a /clear or /new moved this pane to; the old chat keeps its transcript and is archived.
  if (!cols.some((c) => c.name === "continued_in")) db.exec("ALTER TABLE agent_sessions ADD COLUMN continued_in TEXT");
  // The herdr server (config/sessions.json `servers` key) the pane runs on; NULL is the default server.
  if (!cols.some((c) => c.name === "herdr_server")) db.exec("ALTER TABLE agent_sessions ADD COLUMN herdr_server TEXT");
  // 'session' when the pane launched with the decisions-only briefing (orchestrator.session_decisions); NULL otherwise.
  if (!cols.some((c) => c.name === "decision_mode")) db.exec("ALTER TABLE agent_sessions ADD COLUMN decision_mode TEXT");
  // Reasoning effort the harness launched with (low…max); NULL = the harness default.
  if (!cols.some((c) => c.name === "effort")) db.exec("ALTER TABLE agent_sessions ADD COLUMN effort TEXT");
  // The Terminal view's herdr shell pane, one per user and workspace (workspaces on another herdr server, and non-admins).
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_terminals (
      workspace_id TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      herdr_server TEXT,
      pane_id TEXT NOT NULL,
      terminal_id TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      PRIMARY KEY (workspace_id, user_id)
    );
  `);
}

