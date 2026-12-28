/**
 * Normalize platforms.walkie config into a runnable channel list.
 *
 * Each channel needs: id, secret (resolved from env), kind, peer (optional),
 * enabled. Channels with missing secret_env or enabled=false are filtered out
 * with a warning so a partial misconfiguration is a no-op rather than a crash.
 */
export function normalizeWalkieConfig(walkieConfig, logger = console) {
  if (!walkieConfig || walkieConfig.enabled === false) return null;

  const bin = walkieConfig.bin || "walkie";
  const stateDir = walkieConfig.state_dir || ".walkie";
  const workspaceId = walkieConfig.workspace_id || "walkie-p2p";
  const threadIdleMs = Number.isFinite(walkieConfig.thread_idle_ms)
    ? walkieConfig.thread_idle_ms
    : 30 * 60 * 1000;

  const rawChannels = Array.isArray(walkieConfig.channels) ? walkieConfig.channels : [];
  const channels = [];

  for (const entry of rawChannels) {
    if (!entry || entry.enabled === false) continue;
    if (!entry.id) {
      logger.warn?.(`[agents-gateway][walkie] Skipping channel — missing id`);
      continue;
    }
    if (!entry.secret_env) {
      logger.warn?.(`[agents-gateway][walkie] Skipping channel "${entry.id}" — missing secret_env`);
      continue;
    }
    const secret = process.env[entry.secret_env];
    if (!secret) {
      logger.warn?.(`[agents-gateway][walkie] Skipping channel "${entry.id}" — env "${entry.secret_env}" is not set`);
      continue;
    }
    channels.push({
      id: entry.id,
      secret,
      kind: entry.kind || "peer",
      peer: entry.peer || null,
      // Tier is bound to the channel (the secret is the credential), not to the
      // sender's spoofable handle. Defaults to the lowest tier, fail-safe.
      permissionLevel: entry.permission_level || "chat",
      // Emit "still working" heartbeats on slow turns. Opt-in per channel —
      // off by default so agent-to-agent channels stay quiet; on for
      // human-facing channels where a multi-minute silence reads as a hang.
      heartbeat: entry.heartbeat === true,
      // Group channels require an @-mention before engaging (so the bot stays
      // out of peer cross-talk). Set false to make the bot respond to every
      // message on a group — louder, can get chatty/loopy. Peer channels
      // always respond regardless of this flag.
      mentionRequired: entry.mention_required !== false,
    });
  }

  return { bin, stateDir, workspaceId, threadIdleMs, channels, relay: walkieConfig.relay || null };
}

export function getWalkieSharedSettings(walkieConfig) {
  return {
    enabled: Boolean(walkieConfig?.enabled),
    workspaceId: walkieConfig?.workspace_id || "walkie-p2p",
    threadIdleMs: Number.isFinite(walkieConfig?.thread_idle_ms)
      ? walkieConfig.thread_idle_ms
      : 30 * 60 * 1000,
    // Optional daemon-id → display-name fallback for group channels. Daemon ids
    // rotate per process, so this map is a non-exhaustive backstop for agents
    // that don't stamp `@from:`; the self-declared handle is preferred.
    knownAgents: normalizeKnownAgents(walkieConfig?.known_agents),
  };
}

function normalizeKnownAgents(raw) {
  if (!raw || typeof raw !== "object") return {};
  const map = {};
  for (const [id, name] of Object.entries(raw)) {
    if (id && typeof name === "string" && name.trim()) map[id] = name.trim();
  }
  return map;
}
