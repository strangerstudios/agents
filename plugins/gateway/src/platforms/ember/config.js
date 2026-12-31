import { validateEmberPeerHandoffSettings } from "./peer-handoff.js";

const DEFAULT_PORT = 8792;
const DEFAULT_TURN_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_PEER_COOLDOWN_MS = 300_000;
const DEFAULT_PEER_MAX_PER_WINDOW = 3;
const DEFAULT_PEER_MAX_BOT_TURNS = 1;

// Ember posts with the bot key in the URL, so only https (or loopback http for local testing) is accepted.
export function normalizeEmberOrigin(value) {
  let url;
  try {
    url = new URL(String(value || "").trim());
  } catch {
    return null;
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
  return url.origin;
}

function positive(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// 0 is meaningful for settle windows: it skips settling entirely.
function nonNegative(value, fallback) {
  if (value === null || value === undefined || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * Normalize platforms.ember into runnable settings. Returns null when the
 * platform is disabled, has no usable webhook secret, or has no valid origin,
 * so a half-configured overlay is a logged no-op rather than an open listener.
 */
export function normalizeEmberConfig(emberConfig, { logger = console, deployment = null } = {}) {
  if (!emberConfig || emberConfig.enabled !== true) return null;
  const secret = String(
    emberConfig.webhook_secret
      || (emberConfig.webhook_secret_env ? process.env[emberConfig.webhook_secret_env] : "")
      || "",
  ).trim();
  if (secret.length < 16 || !/^[A-Za-z0-9_-]+$/.test(secret)) {
    logger.warn?.("[agents-gateway][ember] platform enabled but no URL-safe webhook secret (>=16 chars of A-Z a-z 0-9 _ -) configured — skipping");
    return null;
  }
  const origin = normalizeEmberOrigin(emberConfig.origin);
  if (!origin) {
    logger.warn?.("[agents-gateway][ember] platform enabled but `origin` is not an https URL — skipping");
    return null;
  }
  const port = Number(emberConfig.port);
  const peers = [];
  const seenPeerSlugs = new Set();
  for (const entry of Array.isArray(emberConfig.peers) ? emberConfig.peers : []) {
    const slug = String(entry?.slug || "").trim().toLowerCase();
    const emberUserId = String(entry?.ember_user_id ?? entry?.emberUserId ?? "").trim();
    if (!slug || !emberUserId || seenPeerSlugs.has(slug)) continue;
    seenPeerSlugs.add(slug);
    peers.push({
      slug,
      name: String(entry?.name || "").trim() || slug,
      ember_user_id: emberUserId,
      specialty: String(entry?.specialty || "").trim(),
    });
  }
  const rawHandoff = emberConfig.peer_handoff && typeof emberConfig.peer_handoff === "object" ? emberConfig.peer_handoff : {};
  if (rawHandoff.enabled === true) {
    validateEmberPeerHandoffSettings({ emberConfig, deployment });
  }
  const modelTierCap = rawHandoff.model_tier_cap === undefined || rawHandoff.model_tier_cap === null || rawHandoff.model_tier_cap === ""
    ? "mid"
    : String(rawHandoff.model_tier_cap).trim().toLowerCase();
  const peerHandoff = {
    enabled: rawHandoff.enabled === true,
    rooms: (Array.isArray(rawHandoff.rooms) ? rawHandoff.rooms : [])
      .map((room) => String(room || "").trim())
      .filter(Boolean),
    allowedBotSenders: (Array.isArray(rawHandoff.allowed_bot_senders) ? rawHandoff.allowed_bot_senders : [])
      .map((id) => String(id || "").trim())
      .filter(Boolean),
    profile: String(rawHandoff.profile || "peer-bot").trim() || "peer-bot",
    maxHops: 1,
    modelTierCap: modelTierCap === "base" ? "base" : "mid",
    maxBotTurnsPerThread: positive(rawHandoff.max_bot_turns_per_thread, DEFAULT_PEER_MAX_BOT_TURNS),
    cooldownMs: positive(rawHandoff.cooldown_ms, DEFAULT_PEER_COOLDOWN_MS),
    maxPerWindow: positive(rawHandoff.max_per_window, DEFAULT_PEER_MAX_PER_WINDOW),
  };
  return {
    host: emberConfig.host || "127.0.0.1",
    port: Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT,
    origin,
    secret,
    workspace: String(emberConfig.workspace || "ember"),
    workspaceLabel: String(emberConfig.workspace_label || "Ember"),
    historyLimit: positive(emberConfig.history_limit, 30),
    maxBodyBytes: positive(emberConfig.max_body_bytes, 1024 * 1024),
    maxQueuePerRoom: positive(emberConfig.max_queue_per_room, 5),
    turnTimeoutMs: positive(emberConfig.turn_timeout_ms, DEFAULT_TURN_TIMEOUT_MS),
    dedupeTtlMs: positive(emberConfig.dedupe_ttl_ms, 60 * 60_000),
    fileSettleInitialMs: Math.min(6000, nonNegative(emberConfig.file_settle_initial_ms, 1800)),
    fileSettleMaxMs: Math.min(6000, nonNegative(emberConfig.file_settle_max_ms, 6000)),
    fileSettlePollMs: Math.min(1000, positive(emberConfig.file_settle_poll_ms, 400)),
    progressEditMs: positive(emberConfig.progress_edit_ms, 1500),
    // Optional: lets the thread watcher read threads before the first delivery after a restart.
    botKey: String(emberConfig.bot_key || (emberConfig.bot_key_env ? process.env[emberConfig.bot_key_env] : "") || "").trim() || null,
    // Rooms to read (history, room context, ambient replies): [{ id, name }]. The bot API can't list them.
    rooms: (Array.isArray(emberConfig.rooms) ? emberConfig.rooms : [])
      .map((room) => ({ id: String(room?.id || "").trim(), name: String(room?.name || "").replace(/^#/, "").trim() }))
      .filter((room) => room.id && room.name),
    roomPollMs: positive(emberConfig.room_poll_seconds, 60) * 1000,
    // Room for refused-DM / non-admin-DM notices (the Slack DM to the admin, on Ember). Unset: none.
    ...(() => {
      const rawOrigin = emberConfig.notify_origin === undefined || emberConfig.notify_origin === null ? "" : String(emberConfig.notify_origin).trim();
      const notifyOrigin = rawOrigin ? normalizeEmberOrigin(rawOrigin) : null;
      if (rawOrigin && !notifyOrigin) {
        logger.warn?.("[agents-gateway][ember] notify_origin is not a valid https URL — disabling admin DM notices");
      }
      const notifyBotKey = String(
        emberConfig.notify_bot_key
          || (emberConfig.notify_bot_key_env ? process.env[emberConfig.notify_bot_key_env] : "")
          || "",
      ).trim() || null;
      const rawRoom = String(emberConfig.notify_room || "").trim() || null;
      return {
        notifyRoom: rawOrigin && !notifyOrigin ? null : rawRoom,
        notifyOrigin,
        notifyBotKey,
      };
    })(),
    dmRefusedNotify: emberConfig.dm_refused_notify !== false,
    dmAdminNotify: emberConfig.dm_admin_notify !== false,
    ackBoost: emberConfig.ack_boost === false ? null : String(emberConfig.ack_boost || "👀"),
    threadReplies: emberConfig.thread_replies !== false,
    watchThreads: emberConfig.watch_threads !== false,
    // Escape hatch for legacy deployments that intentionally rely on bot-to-bot mentions.
    botGuard: emberConfig.bot_guard !== false,
    peers,
    peerHandoff,
  };
}
