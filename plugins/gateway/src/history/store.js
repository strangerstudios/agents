import Database from "better-sqlite3";
import { mkdirSync } from "fs";
import { dirname } from "path";

const stores = new Map();

function initDb(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");

  // Pre-migration: databases created before the session_id column existed must
  // gain it BEFORE the schema block below, which builds an index on
  // messages(session_id). CREATE TABLE IF NOT EXISTS is a no-op on a
  // pre-existing table, so without this the column would never appear and the
  // index DDL would throw "no such column: session_id". Guarded on table
  // existence so fresh databases (no messages table yet) skip it and get the
  // column from CREATE TABLE instead.
  const messagesTableExists = db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'`)
    .get();
  if (messagesTableExists) {
    const existingColumns = db.prepare(`PRAGMA table_info(messages)`).all().map((row) => row.name);
    if (!existingColumns.includes("session_id")) {
      db.prepare(`ALTER TABLE messages ADD COLUMN session_id TEXT`).run();
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      platform TEXT NOT NULL,
      workspace TEXT,
      channel_id TEXT,
      channel_name TEXT,
      thread_id TEXT,
      user_id TEXT NOT NULL,
      user_name TEXT,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
      metadata TEXT,
      platform_message_id TEXT,
      channel_type TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_messages_channel
      ON messages(platform, channel_id, timestamp);
    CREATE INDEX IF NOT EXISTS idx_messages_thread
      ON messages(thread_id, timestamp);
    CREATE INDEX IF NOT EXISTS idx_messages_user
      ON messages(user_id, timestamp);
    CREATE INDEX IF NOT EXISTS idx_messages_recent
      ON messages(timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_session
      ON messages(session_id, timestamp) WHERE session_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_messages_channel_type
      ON messages(channel_type) WHERE channel_type IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_platform_id
      ON messages(platform, platform_message_id) WHERE platform_message_id IS NOT NULL;

    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      content,
      user_name,
      channel_name,
      content='messages',
      content_rowid='id'
    );

    CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, content, user_name, channel_name)
      VALUES (new.id, new.content, new.user_name, new.channel_name);
    END;

    CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF content ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, content, user_name, channel_name)
      VALUES ('delete', old.id, old.content, old.user_name, old.channel_name);
      INSERT INTO messages_fts(rowid, content, user_name, channel_name)
      VALUES (new.id, new.content, new.user_name, new.channel_name);
    END;

    CREATE TABLE IF NOT EXISTS watched_threads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_ts TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      workspace TEXT NOT NULL,
      started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      last_check_at DATETIME,
      next_check_at DATETIME,
      check_interval_ms INTEGER DEFAULT 20000,
      watch_until_at DATETIME,
      last_bot_message_ts TEXT,
      status TEXT DEFAULT 'active',
      UNIQUE(thread_ts, channel_id)
    );

    CREATE TABLE IF NOT EXISTS conversation_sessions (
      id TEXT PRIMARY KEY,
      conversation_key TEXT NOT NULL UNIQUE,
      platform TEXT NOT NULL,
      workspace TEXT,
      channel_id TEXT,
      channel_name TEXT,
      thread_id TEXT,
      user_id TEXT,
      user_name TEXT,
      is_dm INTEGER DEFAULT 0,
      status TEXT DEFAULT 'active',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      last_activity_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      message_count INTEGER DEFAULT 0,
      metadata TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_sessions_recent
      ON conversation_sessions(last_activity_at DESC);

    CREATE TABLE IF NOT EXISTS ambient_decisions (
      workspace TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      message_ts TEXT NOT NULL,
      decision TEXT NOT NULL,
      category TEXT,
      reason TEXT,
      decided_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      quiet INTEGER NOT NULL DEFAULT 0,
      last_ts TEXT,
      PRIMARY KEY (workspace, channel_id, message_ts)
    );

    CREATE TABLE IF NOT EXISTS platform_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS silent_turn_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT,
      workspace TEXT,
      channel_id TEXT,
      thread_id TEXT,
      reason TEXT,
      model TEXT,
      usage TEXT NOT NULL,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_silent_turn_usage_recent
      ON silent_turn_usage(timestamp);
  `);

  // Databases made before the quiet and last_ts columns existed get them here.
  const decisionColumns = db.prepare(`PRAGMA table_info(ambient_decisions)`).all().map((row) => row.name);
  if (!decisionColumns.includes("quiet")) {
    db.prepare(`ALTER TABLE ambient_decisions ADD COLUMN quiet INTEGER NOT NULL DEFAULT 0`).run();
  }
  if (!decisionColumns.includes("last_ts")) {
    db.prepare(`ALTER TABLE ambient_decisions ADD COLUMN last_ts TEXT`).run();
  }

  return db;
}

function getDb(dbPath) {
  if (!dbPath) throw new Error("history.db_path is required");
  if (!stores.has(dbPath)) {
    stores.set(dbPath, initDb(dbPath));
  }
  return stores.get(dbPath);
}

function makeSessionId() {
  return `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function deriveConversationKey({ platform, workspace, channelId, threadId, userId, isDM }) {
  const ws = workspace || "unknown";
  if (isDM) return `${platform}:${ws}:dm:${userId || "unknown"}`;
  return `${platform}:${ws}:${channelId || "unknown"}:${threadId || channelId || "unknown"}`;
}

export function getOrCreateConversationSession({
  dbPath,
  platform,
  workspace,
  channelId,
  channelName,
  threadId,
  userId,
  userName,
  isDM = false,
  metadata,
}) {
  const db = getDb(dbPath);
  const conversationKey = deriveConversationKey({ platform, workspace, channelId, threadId, userId, isDM });
  const existing = db.prepare(`
    SELECT * FROM conversation_sessions
    WHERE conversation_key = ? AND status = 'active'
  `).get(conversationKey);
  if (existing) return existing;

  const id = makeSessionId();
  db.prepare(`
    INSERT INTO conversation_sessions (
      id, conversation_key, platform, workspace, channel_id, channel_name,
      thread_id, user_id, user_name, is_dm, metadata
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    conversationKey,
    platform,
    workspace || null,
    channelId || null,
    channelName || null,
    threadId || null,
    userId || null,
    userName || null,
    isDM ? 1 : 0,
    metadata ? JSON.stringify(metadata) : null,
  );

  return db.prepare(`SELECT * FROM conversation_sessions WHERE id = ?`).get(id);
}

/** Delete a platform's conversation sessions (metadata and checkpoints included) for these channel ids; returns the count. */
export function deleteConversationSessions({ dbPath, platform, channelIds = [] }) {
  if (!platform || !channelIds.length) return 0;
  const db = getDb(dbPath);
  const remove = db.prepare(`DELETE FROM conversation_sessions WHERE platform = ? AND channel_id = ?`);
  return db.transaction(() => channelIds.reduce((count, id) => count + remove.run(platform, String(id)).changes, 0))();
}

export function trackSessionActivity({ dbPath, sessionId, increment = 1 }) {
  if (!sessionId) return;
  try {
    const db = getDb(dbPath);
    db.prepare(`
      UPDATE conversation_sessions
      SET last_activity_at = CURRENT_TIMESTAMP,
          message_count = message_count + ?
      WHERE id = ?
    `).run(increment, sessionId);
  } catch (error) {
    console.error("[gateway-sessions] Failed to track session activity:", error.message);
  }
}

function parseMetadata(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const MODEL_TIER_ORDER = ["base", "mid", "top"];

function modelTierIndex(tier) {
  return MODEL_TIER_ORDER.indexOf(tier || "base");
}

export function getConversationSessionMetadata({ dbPath, sessionId }) {
  if (!dbPath || !sessionId) return {};
  try {
    const db = getDb(dbPath);
    const row = db.prepare(`SELECT metadata FROM conversation_sessions WHERE id = ?`).get(sessionId);
    return parseMetadata(row?.metadata);
  } catch (error) {
    console.error("[gateway-sessions] Failed to read session metadata:", error.message);
    return {};
  }
}

export function updateConversationSessionMetadata({ dbPath, sessionId, patch }) {
  if (!dbPath || !sessionId || !patch || typeof patch !== "object") return {};
  try {
    const db = getDb(dbPath);
    const row = db.prepare(`SELECT metadata FROM conversation_sessions WHERE id = ?`).get(sessionId);
    if (!row) return {};
    const next = { ...parseMetadata(row.metadata), ...patch };
    db.prepare(`
      UPDATE conversation_sessions
      SET metadata = ?
      WHERE id = ?
    `).run(JSON.stringify(next), sessionId);
    return next;
  } catch (error) {
    console.error("[gateway-sessions] Failed to update session metadata:", error.message);
    return {};
  }
}

export const STICKY_TIER_TTL_MS = 6 * 60 * 60 * 1000;

// A floor only counts while fresh: DM sessions never expire (one session per
// user forever), so an unexpired floor from weeks ago would pin every casual
// turn to the top model.
function effectiveTierFloor(metadata, ttlMs) {
  if (!MODEL_TIER_ORDER.includes(metadata.model_tier_floor)) return null;
  if (ttlMs != null) {
    const updatedAt = Date.parse(metadata.model_tier_floor_updated_at || "");
    if (!Number.isFinite(updatedAt) || Date.now() - updatedAt > ttlMs) return null;
  }
  return metadata.model_tier_floor;
}

export function getStickyModelTier({ dbPath, sessionId, ttlMs = STICKY_TIER_TTL_MS }) {
  const metadata = getConversationSessionMetadata({ dbPath, sessionId });
  return effectiveTierFloor(metadata, ttlMs);
}

export function promoteStickyModelTier({ dbPath, sessionId, tier, reason, ttlMs = STICKY_TIER_TTL_MS }) {
  if (!sessionId || !MODEL_TIER_ORDER.includes(tier)) return null;
  const metadata = getConversationSessionMetadata({ dbPath, sessionId });
  const current = effectiveTierFloor(metadata, ttlMs);
  if (current && modelTierIndex(current) > modelTierIndex(tier)) return current;

  // Equal-tier promotions refresh the timestamp: a conversation that keeps
  // earning its floor stays sticky; one riding the floor ages out.
  const patch = {
    model_tier_floor: tier,
    model_tier_floor_updated_at: new Date().toISOString(),
  };
  if (reason) patch.model_tier_floor_reason = reason;
  updateConversationSessionMetadata({ dbPath, sessionId, patch });
  return tier;
}

export function clearStickyModelTier({ dbPath, sessionId }) {
  if (!dbPath || !sessionId) return;
  updateConversationSessionMetadata({
    dbPath,
    sessionId,
    patch: {
      model_tier_floor: null,
      model_tier_floor_updated_at: null,
      model_tier_floor_reason: null,
    },
  });
}

// No ceiling here means a single mis-decoded tool result (e.g. binary bytes
// force-read as text) can persist as one giant row and get replayed forever
// by fetchThreadHistory/formatHistory (see MAX_HISTORY_ITEM_CHARS in
// history/messages.js, which caps at render time — this caps at write time
// so the row itself never grows unbounded on disk).
const MAX_STORED_CONTENT_CHARS = 20000;

function capStoredContent(content) {
  const text = String(content ?? "");
  if (text.length <= MAX_STORED_CONTENT_CHARS) return text;
  return `${text.slice(0, MAX_STORED_CONTENT_CHARS)}\n... (truncated, was ${text.length} chars)`;
}

/**
 * A platform time (ISO string, Date or epoch ms) as the UTC "YYYY-MM-DD HH:MM:SS" text CURRENT_TIMESTAMP
 * writes, so rows stored with a real time sort with the rest (an ISO "T" would sort after every space).
 */
export function sqliteTimestamp(value) {
  if (value === null || value === undefined || value === "") return null;
  const ms = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(String(value));
  // ±8.64e15 ms is the Date range; beyond it toISOString throws.
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString().replace("T", " ").slice(0, 19) : null;
}

/**
 * Keep the usage of a turn that ran the model and then posted nothing. Such a turn stores no assistant
 * message, so its cost would be lost. Numbers only: no message text and no user. It has a table of its
 * own so conversation history never shows a reply nobody saw. Never throws: accounting must not fail a turn.
 */
export function storeSilentTurnUsage({ dbPath, platform, workspace, channelId, threadId, reason, model, usage }) {
  if (!dbPath || !usage) return false;
  try {
    getDb(dbPath).prepare(`
      INSERT INTO silent_turn_usage (platform, workspace, channel_id, thread_id, reason, model, usage)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(platform || null, workspace || null, channelId || null, threadId || null, reason || null, model || null, JSON.stringify(usage));
    return true;
  } catch (error) {
    console.error(`[history] could not store the usage of a silent turn: ${String(error?.message || "").slice(0, 200)}`);
    return false;
  }
}

// `refresh`: a re-read of a message already stored (a chat server's thread fetch) updates its text, author
// name and time, so edits land, and moves a channel-timeline row (thread_id = channel_id) into the thread
// it now heads. channel_id is untouched, so channel history still lists it.
export function storeMessage({ dbPath, sessionId, platform, workspace, channelId, channelName, threadId, userId, userName, role, content, metadata, platformMessageId, channelType, timestamp = null, refresh = false }) {
  try {
    content = capStoredContent(content);
    const db = getDb(dbPath);
    if (platformMessageId) {
      // COALESCE keeps the column default when no platform timestamp is given.
      const inserted = db.prepare(`
        INSERT OR IGNORE INTO messages (session_id, platform, workspace, channel_id, channel_name, thread_id, user_id, user_name, role, content, metadata, platform_message_id, channel_type, timestamp)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP))
      `).run(
        sessionId || null,
        platform,
        workspace || null,
        channelId || null,
        channelName || null,
        threadId || null,
        userId,
        userName || null,
        role,
        content,
        metadata ? JSON.stringify(metadata) : null,
        platformMessageId || null,
        channelType || null,
        timestamp || null,
      );
      if (inserted.changes === 0 && refresh) {
        db.prepare(`
          UPDATE messages SET content = ?, user_name = COALESCE(?, user_name), timestamp = COALESCE(?, timestamp),
            thread_id = CASE WHEN ? IS NOT NULL AND thread_id IS channel_id THEN ? ELSE thread_id END
          WHERE platform = ? AND platform_message_id = ? AND workspace IS ?
        `).run(content, userName || null, timestamp || null, threadId || null, threadId || null, platform, platformMessageId, workspace || null);
        return;
      }
      // The platform event for our own post can land before the session stores it;
      // adopt that self-event row into the session instead of dropping the turn.
      // A context re-fetch is not our post landing late; it must keep the self-event row.
      if (inserted.changes === 0 && sessionId && !metadata?.fetchedForContext) {
        db.prepare(`
          UPDATE messages SET session_id = ?, user_name = ?, content = ?, metadata = ?, thread_id = ?, channel_name = ?
          WHERE platform = ? AND platform_message_id = ? AND workspace IS ? AND session_id IS NULL
            AND json_extract(metadata, '$.source') = 'self-event'
        `).run(
          sessionId,
          userName || null,
          content,
          metadata ? JSON.stringify(metadata) : null,
          threadId || null,
          channelName || null,
          platform,
          platformMessageId,
          workspace || null,
        );
      }
      return;
    }

    db.prepare(`
      INSERT INTO messages (session_id, platform, workspace, channel_id, channel_name, thread_id, user_id, user_name, role, content, metadata, channel_type)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      sessionId || null,
      platform,
      workspace || null,
      channelId || null,
      channelName || null,
      threadId || null,
      userId,
      userName || null,
      role,
      content,
      metadata ? JSON.stringify(metadata) : null,
      channelType || null,
    );
  } catch (error) {
    console.error("[gateway-messages] Failed to store message:", error.message);
  }
}

/**
 * Update a stored message's content by its platform message id. Used when a
 * platform edit (e.g. another bot swapping a placeholder for real content)
 * changes a message we already recorded. No-op if the row isn't found.
 */
export function updateMessageContent({ dbPath, platform, platformMessageId, content }) {
  if (!platformMessageId || content == null) return false;
  try {
    const db = getDb(dbPath);
    const res = db.prepare(
      `UPDATE messages SET content = ? WHERE platform = ? AND platform_message_id = ?`,
    ).run(content, platform, platformMessageId);
    return res.changes > 0;
  } catch (error) {
    console.error("[gateway-messages] Failed to update message content:", error.message);
    return false;
  }
}

export function registerWatchedThread({ dbPath, threadTs, channelId, workspace, lastBotMessageTs }) {
  try {
    const db = getDb(dbPath);
    const startedAt = new Date().toISOString();
    const nextCheckAt = new Date(Date.now() + 15000).toISOString();
    const watchUntilAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    // A new bot reply restarts the backoff schedule along with the watch window.
    db.prepare(`
      INSERT INTO watched_threads (thread_ts, channel_id, workspace, started_at, next_check_at, watch_until_at, last_bot_message_ts)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_ts, channel_id) DO UPDATE SET
        workspace = excluded.workspace,
        started_at = excluded.started_at,
        next_check_at = excluded.next_check_at,
        watch_until_at = excluded.watch_until_at,
        last_bot_message_ts = excluded.last_bot_message_ts,
        status = 'active'
    `).run(threadTs, channelId, workspace, startedAt, nextCheckAt, watchUntilAt, lastBotMessageTs || null);
  } catch (error) {
    console.error("[gateway-messages] Failed to register watched thread:", error.message);
  }
}

export function getActiveWatchedThreads({ dbPath, workspace, limit = 10 }) {
  try {
    const db = getDb(dbPath);
    if (workspace) {
      return db.prepare(`
        SELECT * FROM watched_threads
        WHERE status IN ('active', 'processing') AND datetime(watch_until_at) > datetime('now') AND workspace = ?
        ORDER BY next_check_at ASC
        LIMIT ?
      `).all(workspace, limit);
    }
    return db.prepare(`
      SELECT * FROM watched_threads
      WHERE status IN ('active', 'processing') AND datetime(watch_until_at) > datetime('now')
      ORDER BY next_check_at ASC
      LIMIT ?
    `).all(limit);
  } catch {
    return [];
  }
}

export function getWatchedThread({ dbPath, threadTs, channelId }) {
  try {
    const db = getDb(dbPath);
    return db.prepare(`SELECT * FROM watched_threads WHERE thread_ts = ? AND channel_id = ?`).get(threadTs, channelId);
  } catch {
    return null;
  }
}

export function updateWatchedThread({ dbPath, threadTs, channelId, updates }) {
  try {
    const db = getDb(dbPath);
    const sets = [];
    const values = [];
    const mapping = {
      status: "status",
      lastCheckAt: "last_check_at",
      nextCheckAt: "next_check_at",
      checkIntervalMs: "check_interval_ms",
      watchUntilAt: "watch_until_at",
      lastBotMessageTs: "last_bot_message_ts",
      startedAt: "started_at",
    };
    for (const [key, column] of Object.entries(mapping)) {
      if (updates[key] !== undefined) {
        sets.push(`${column} = ?`);
        values.push(updates[key]);
      }
    }
    if (!sets.length) return;
    values.push(threadTs, channelId);
    db.prepare(`UPDATE watched_threads SET ${sets.join(", ")} WHERE thread_ts = ? AND channel_id = ?`).run(...values);
  } catch (error) {
    console.error("[gateway-messages] Failed to update watched thread:", error.message);
  }
}

export function stopWatchingThread({ dbPath, threadTs, channelId, remove = false }) {
  try {
    const db = getDb(dbPath);
    const sql = remove
      ? "DELETE FROM watched_threads WHERE thread_ts = ? AND channel_id = ?"
      : "UPDATE watched_threads SET status = 'stopped' WHERE thread_ts = ? AND channel_id = ?";
    db.prepare(sql).run(threadTs, channelId);
  } catch (error) {
    console.error("[gateway-messages] Failed to stop watching thread:", error.message);
  }
}

export function getWatchedThreadsCount({ dbPath, workspace }) {
  try {
    const db = getDb(dbPath);
    if (workspace) {
      return db.prepare(`SELECT COUNT(*) as count FROM watched_threads WHERE status = 'active' AND datetime(watch_until_at) > datetime('now') AND workspace = ?`).get(workspace).count;
    }
    return db.prepare(`SELECT COUNT(*) as count FROM watched_threads WHERE status = 'active' AND datetime(watch_until_at) > datetime('now')`).get().count;
  } catch {
    return 0;
  }
}

export function dropOldestWatchedThread({ dbPath, workspace }) {
  try {
    const db = getDb(dbPath);
    const oldest = workspace
      ? db.prepare(`SELECT * FROM watched_threads WHERE status = 'active' AND datetime(watch_until_at) > datetime('now') AND workspace = ? ORDER BY datetime(started_at) ASC LIMIT 1`).get(workspace)
      : db.prepare(`SELECT * FROM watched_threads WHERE status = 'active' AND datetime(watch_until_at) > datetime('now') ORDER BY datetime(started_at) ASC LIMIT 1`).get();
    if (!oldest) return null;
    db.prepare(`UPDATE watched_threads SET status = 'dropped' WHERE id = ?`).run(oldest.id);
    return oldest;
  } catch {
    return null;
  }
}

export function getAmbientDecision({ dbPath, workspace, channelId, messageTs }) {
  try {
    return getDb(dbPath).prepare(`
      SELECT * FROM ambient_decisions WHERE workspace = ? AND channel_id = ? AND message_ts = ?
    `).get(workspace, channelId, messageTs) || null;
  } catch (error) {
    console.error("[gateway-messages] Failed to read ambient decision:", error.message);
    return null;
  }
}

// First decision wins, so a crash between recording "reply" and posting never double-posts.
// `quiet` marks a classifier decision made under a quiet wait, which may land while the author's burst is open;
// `lastTs` is the newest message ts the decision covered.
export function recordAmbientDecision({ dbPath, workspace, channelId, messageTs, decision, category = null, reason = null, quiet = false, lastTs = null }) {
  try {
    const result = getDb(dbPath).prepare(`
      INSERT OR IGNORE INTO ambient_decisions (workspace, channel_id, message_ts, decision, category, reason, quiet, last_ts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(workspace, channelId, messageTs, decision, category, reason, quiet ? 1 : 0, lastTs);
    return result.changes > 0;
  } catch (error) {
    console.error("[gateway-messages] Failed to record ambient decision:", error.message);
    return false;
  }
}

export function countAmbientReplies({ dbPath, workspace, sinceIso }) {
  try {
    return getDb(dbPath).prepare(`
      SELECT COUNT(*) AS n FROM ambient_decisions WHERE workspace = ? AND decision = 'reply' AND decided_at >= ?
    `).get(workspace, sinceIso.replace("T", " ").replace(/\.\d+Z$/, "")).n;
  } catch (error) {
    console.error("[gateway-messages] Failed to count ambient replies:", error.message);
    return 0;
  }
}

export function getPlatformState({ dbPath, key }) {
  try {
    const row = getDb(dbPath).prepare(`SELECT value FROM platform_state WHERE key = ?`).get(key);
    return row?.value ?? null;
  } catch (error) {
    console.error("[gateway-messages] Failed to read platform state:", error.message);
    return null;
  }
}

export function setPlatformState({ dbPath, key, value }) {
  try {
    getDb(dbPath).prepare(`
      INSERT INTO platform_state (key, value, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `).run(key, String(value));
    return true;
  } catch (error) {
    console.error("[gateway-messages] Failed to write platform state:", error.message);
    return false;
  }
}

export function hasPlatformMessage({ dbPath, platform, platformMessageId }) {
  if (!platform || !platformMessageId) return false;
  try {
    return Boolean(
      getDb(dbPath)
        .prepare(`SELECT 1 FROM messages WHERE platform = ? AND platform_message_id = ? LIMIT 1`)
        .get(platform, String(platformMessageId)),
    );
  } catch (error) {
    console.error("[gateway-messages] Failed to check platform message:", error.message);
    return false;
  }
}
