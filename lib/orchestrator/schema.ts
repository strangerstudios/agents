/** Orchestrator decision queue and managed worker links. No runtime imports so db.ts can call it. */
import type Database from "better-sqlite3";

export function ensureOrchestratorSchema(db: Database.Database): void {
  const markCols = db.prepare("PRAGMA table_info(thread_marks)").all() as Array<{ name: string }>;
  if (markCols.length > 0 && !markCols.some((c) => c.name === "pinned_at")) {
    db.exec("ALTER TABLE thread_marks ADD COLUMN pinned_at TEXT");
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS orchestrator_decisions (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      worker_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
      source_key TEXT,
      seq INTEGER NOT NULL,
      title TEXT NOT NULL,
      problem TEXT NOT NULL,
      options_json TEXT NOT NULL,
      recommended_index INTEGER,
      recommendation_reason TEXT,
      priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('high', 'normal', 'low')),
      reversibility TEXT NOT NULL DEFAULT 'reversible' CHECK (reversibility IN ('reversible', 'irreversible', 'unknown')),
      category TEXT,
      confidence INTEGER,
      evidence_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolving', 'resolved', 'resolved_in_chat', 'dismissed', 'expired')),
      chosen_index INTEGER,
      chosen_label TEXT,
      matched_recommendation INTEGER,
      resolution_note TEXT,
      resolved_via TEXT,
      snoozed_until TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      resolved_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_orch_decisions_thread_status
      ON orchestrator_decisions(thread_id, status);
    CREATE INDEX IF NOT EXISTS idx_orch_decisions_user_status
      ON orchestrator_decisions(user_id, status);
    CREATE INDEX IF NOT EXISTS idx_orch_decisions_worker
      ON orchestrator_decisions(worker_thread_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_orch_decisions_source
      ON orchestrator_decisions(thread_id, source_key)
      WHERE source_key IS NOT NULL;

    CREATE TABLE IF NOT EXISTS orchestrator_workers (
      orchestrator_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      worker_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      role_label TEXT,
      pending_archive_after_done INTEGER NOT NULL DEFAULT 0,
      expected_minutes INTEGER,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      PRIMARY KEY (orchestrator_thread_id, worker_thread_id)
    );
    CREATE INDEX IF NOT EXISTS idx_orch_workers_worker
      ON orchestrator_workers(worker_thread_id);

    CREATE TABLE IF NOT EXISTS orchestrator_events (
      id TEXT PRIMARY KEY,
      orchestrator_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      worker_thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      event_type TEXT NOT NULL CHECK (event_type IN ('worker_done', 'worker_blocked', 'worker_gone', 'worker_stalled')),
      summary TEXT NOT NULL,
      source_key TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      delivered_at INTEGER,
      expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      outcome TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_orch_events_pending
      ON orchestrator_events(orchestrator_thread_id, delivered_at);

    CREATE TABLE IF NOT EXISTS orchestrator_ask_nudges (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      turn_key TEXT NOT NULL,
      asks_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      delivered_at INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      result TEXT,
      card_decision_id TEXT,
      result_at INTEGER,
      dismiss_reason TEXT,
      UNIQUE (thread_id, turn_key)
    );
    CREATE INDEX IF NOT EXISTS idx_orch_ask_nudges_pending
      ON orchestrator_ask_nudges(thread_id, delivered_at);

    CREATE TABLE IF NOT EXISTS orchestrator_compactions (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      harness TEXT,
      compaction_key TEXT NOT NULL,
      trig TEXT,
      compacted_at INTEGER NOT NULL,
      detected_at INTEGER NOT NULL,
      pre_tokens INTEGER,
      post_tokens INTEGER,
      handback_status TEXT NOT NULL DEFAULT 'pending',
      handback_via TEXT,
      digest_chars INTEGER,
      delivered_at INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      claimed_at INTEGER,
      error TEXT,
      UNIQUE (thread_id, compaction_key)
    );
    CREATE INDEX IF NOT EXISTS idx_orch_compactions_pending
      ON orchestrator_compactions(thread_id, handback_status);

    CREATE TABLE IF NOT EXISTS orchestrator_applied_fences (
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      message_id TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      PRIMARY KEY (thread_id, message_id)
    );
  `);
  widenEventTypes(db);
  const workerCols = db.prepare("PRAGMA table_info(orchestrator_workers)").all() as Array<{ name: string }>;
  if (workerCols.length > 0 && !workerCols.some((c) => c.name === "pending_archive_after_done")) {
    db.exec("ALTER TABLE orchestrator_workers ADD COLUMN pending_archive_after_done INTEGER NOT NULL DEFAULT 0");
  }
  // How long the orchestrator expects the worker's run to take (minutes); the heartbeat flags it past that.
  if (workerCols.length > 0 && !workerCols.some((c) => c.name === "expected_minutes")) {
    db.exec("ALTER TABLE orchestrator_workers ADD COLUMN expected_minutes INTEGER");
  }
  // Per-orchestrator heartbeat: minutes between check-ins while workers run (NULL: default, 0: off).
  db.exec(`
    CREATE TABLE IF NOT EXISTS orchestrator_settings (
      thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
      heartbeat_minutes INTEGER,
      last_heartbeat_at INTEGER,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
    );
  `);
  const nudgeCols = db.prepare("PRAGMA table_info(orchestrator_ask_nudges)").all() as Array<{ name: string }>;
  if (nudgeCols.length > 0 && !nudgeCols.some((c) => c.name === "dismiss_reason")) {
    db.exec("ALTER TABLE orchestrator_ask_nudges ADD COLUMN dismiss_reason TEXT");
  }
  const decisionCols = db.prepare("PRAGMA table_info(orchestrator_decisions)").all() as Array<{ name: string }>;
  if (decisionCols.length > 0 && !decisionCols.some((c) => c.name === "awaiting_client")) {
    // 1 while a `resolving` row waits on the web client's confirm_delivery / abort_delivery.
    db.exec("ALTER TABLE orchestrator_decisions ADD COLUMN awaiting_client INTEGER NOT NULL DEFAULT 0");
  }
  // Action cards (a task the user does themselves), chat answers, and outcome counters for evals.
  const decisionAdds: Array<[string, string]> = [
    ["kind", "TEXT NOT NULL DEFAULT 'choice'"],
    ["steps_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["chat_answered_at", "TEXT"],
    ["snooze_count", "INTEGER NOT NULL DEFAULT 0"],
    ["help_count", "INTEGER NOT NULL DEFAULT 0"],
    ["action_outcome", "TEXT"],
    ["done_after_ms", "INTEGER"],
    // Task ledger: the task a card is about (validated in the store; ALTER can't add the FK) and the orchestrator's rationale, written once at resolve.
    ["task_id", "TEXT"],
    ["rationale", "TEXT"],
  ];
  const haveDecisionCols = new Set((db.prepare("PRAGMA table_info(orchestrator_decisions)").all() as Array<{ name: string }>).map((c) => c.name));
  for (const [name, def] of decisionAdds) {
    if (haveDecisionCols.size > 0 && !haveDecisionCols.has(name)) db.exec(`ALTER TABLE orchestrator_decisions ADD COLUMN ${name} ${def}`);
  }
  ensureTaskLedgerSchema(db);
  // Recover any in-flight `resolving` rows orphaned by a previous server restart.
  db.exec(`
    UPDATE orchestrator_decisions
       SET status = 'pending',
           chosen_index = NULL,
           chosen_label = NULL,
           matched_recommendation = NULL,
           resolution_note = NULL,
           resolved_via = NULL,
           awaiting_client = 0,
           rationale = NULL,
           updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
     WHERE status = 'resolving'
  `);
}

/**
 * Task ledger (orchestrator v2 state object). Objectives, task events, and artifacts are
 * append-only: triggers refuse UPDATEs of their own columns (FK SET NULL actions still run).
 * orchestrator_tasks is the current-state projection, written only through lib/orchestrator/tasks.ts.
 */
function ensureTaskLedgerSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS orchestrator_objectives (
      id TEXT PRIMARY KEY,
      orchestrator_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      text TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('user', 'orchestrator', 'decision')),
      decision_id TEXT REFERENCES orchestrator_decisions(id) ON DELETE SET NULL,
      supersedes_id TEXT REFERENCES orchestrator_objectives(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      UNIQUE (orchestrator_thread_id, seq)
    );

    CREATE TABLE IF NOT EXISTS orchestrator_tasks (
      id TEXT PRIMARY KEY,
      orchestrator_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      parent_id TEXT REFERENCES orchestrator_tasks(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      depth INTEGER NOT NULL CHECK (depth BETWEEN 0 AND 2),
      seat TEXT NOT NULL DEFAULT 'worker' CHECK (seat IN ('lead', 'worker', 'volume', 'advisor', 'council')),
      status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'blocked', 'verifying', 'done', 'failed', 'cancelled', 'budget_stopped')),
      owner_agent TEXT,
      -- No FK: an FK action would change the row without a task event; checked in the store instead.
      worker_thread_id TEXT,
      model TEXT NOT NULL,
      effort TEXT NOT NULL CHECK (effort IN ('low', 'medium', 'high', 'xhigh', 'max')),
      pinned INTEGER NOT NULL DEFAULT 0,
      attempt INTEGER NOT NULL DEFAULT 1,
      retries INTEGER NOT NULL DEFAULT 0,
      infra_retries INTEGER NOT NULL DEFAULT 0,
      budget_cap_usd REAL,
      spent_usd REAL NOT NULL DEFAULT 0,
      project TEXT,
      suggested INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_orch_tasks_thread_status ON orchestrator_tasks(orchestrator_thread_id, status);
    CREATE INDEX IF NOT EXISTS idx_orch_tasks_worker ON orchestrator_tasks(worker_thread_id);

    CREATE TABLE IF NOT EXISTS orchestrator_task_events (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES orchestrator_tasks(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      from_value TEXT,
      to_value TEXT,
      note TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      UNIQUE (task_id, seq)
    );

    CREATE TABLE IF NOT EXISTS orchestrator_artifacts (
      id TEXT PRIMARY KEY,
      orchestrator_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      task_id TEXT REFERENCES orchestrator_tasks(id) ON DELETE SET NULL,
      path TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('file', 'pr', 'commit', 'branch', 'artifact', 'note', 'other')),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now')),
      UNIQUE (orchestrator_thread_id, path)
    );
    CREATE INDEX IF NOT EXISTS idx_orch_artifacts_task ON orchestrator_artifacts(task_id);

    CREATE TRIGGER IF NOT EXISTS orch_objectives_append_only
      BEFORE UPDATE OF id, orchestrator_thread_id, user_id, seq, text, source, created_at ON orchestrator_objectives
      BEGIN SELECT RAISE(ABORT, 'orchestrator_objectives is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS orch_task_events_append_only
      BEFORE UPDATE ON orchestrator_task_events
      BEGIN SELECT RAISE(ABORT, 'orchestrator_task_events is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS orch_artifacts_append_only
      BEFORE UPDATE OF id, orchestrator_thread_id, path, kind, created_at ON orchestrator_artifacts
      BEGIN SELECT RAISE(ABORT, 'orchestrator_artifacts is append-only'); END;
  `);
  // Session board: tasks group by project, and the orchestrator's "Suggested next" items are queued tasks with suggested = 1.
  const taskCols = new Set((db.prepare("PRAGMA table_info(orchestrator_tasks)").all() as Array<{ name: string }>).map((c) => c.name));
  if (!taskCols.has("project")) db.exec("ALTER TABLE orchestrator_tasks ADD COLUMN project TEXT");
  if (!taskCols.has("suggested")) db.exec("ALTER TABLE orchestrator_tasks ADD COLUMN suggested INTEGER NOT NULL DEFAULT 0");
}

/**
 * worker_stalled (a worker that never got its first prompt) joined the event types. SQLite can't
 * change a CHECK, so an older orchestrator_events is rebuilt once; nothing references the table.
 */
function widenEventTypes(db: Database.Database): void {
  const cols = "id, orchestrator_thread_id, worker_thread_id, user_id, event_type, summary, source_key, created_at, delivered_at, expires_at, attempts, next_attempt_at, outcome";
  db.transaction(() => {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'orchestrator_events'").get() as { sql: string } | undefined;
    if (!row || row.sql.includes("worker_stalled")) return;
    db.exec(`
      CREATE TABLE orchestrator_events_new (
        id TEXT PRIMARY KEY,
        orchestrator_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        worker_thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL,
        event_type TEXT NOT NULL CHECK (event_type IN ('worker_done', 'worker_blocked', 'worker_gone', 'worker_stalled')),
        summary TEXT NOT NULL,
        source_key TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER,
        expires_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        outcome TEXT
      );
      INSERT INTO orchestrator_events_new (${cols})
      SELECT ${cols} FROM orchestrator_events
       WHERE orchestrator_thread_id IN (SELECT id FROM threads)
         AND (worker_thread_id IS NULL OR worker_thread_id IN (SELECT id FROM threads));
      DROP TABLE orchestrator_events;
      ALTER TABLE orchestrator_events_new RENAME TO orchestrator_events;
      CREATE INDEX IF NOT EXISTS idx_orch_events_pending ON orchestrator_events(orchestrator_thread_id, delivered_at);
    `);
  })();
}
