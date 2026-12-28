import { spawn } from "node:child_process";

/**
 * Ensure a single shared walkie daemon is running before any `walkie watch`
 * children spawn. walkie-sh's client auto-spawns a daemon when no ping answers,
 * and unlinks the socket first — so N watch children starting at once each race
 * to spawn their own daemon, fragmenting channel delivery (a `walkie send` and
 * the watch end up on different daemons, so nothing crosses in either
 * direction). Running one blocking command up front creates/confirms the daemon
 * they all attach to via ping. Idempotent: a no-op when a daemon is healthy.
 *
 * Resolves true when a daemon is ready, false on failure/timeout. Never rejects
 * — a failure just degrades to the previous (racy) behavior, no worse than now.
 */
export function ensureWalkieDaemon({ bin = "walkie", timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => { if (!settled) { settled = true; resolve(ok); } };
    let child;
    try {
      child = spawn(bin, ["status"], { stdio: "ignore" });
    } catch {
      return finish(false);
    }
    const timer = setTimeout(() => { try { child.kill("SIGTERM"); } catch {} finish(false); }, timeoutMs);
    child.on("error", () => { clearTimeout(timer); finish(false); });
    child.on("close", (code) => { clearTimeout(timer); finish(code === 0); });
  });
}

/**
 * Walkie message size guard. The walkie-sh CLI accepts arbitrarily long
 * messages on stdin, but very large frames can be rejected by the swarm
 * layer or truncate awkwardly at the peer. Stay well under typical limits
 * and chunk anything bigger across messages with a (continued) marker.
 */
export const WALKIE_MAX_MESSAGE_BYTES = 3500;

/**
 * Send one walkie message via `walkie send <channel>` (text via stdin).
 * stdin avoids shell-escaping issues on long messages with quotes/newlines.
 * Resolves with the trimmed stdout for logging.
 */
export function sendWalkieMessage({ bin = "walkie", channel, secret, text, walkieId = null }) {
  return new Promise((resolve, reject) => {
    if (!channel) return reject(new Error("walkie send: missing channel"));
    if (!text) return resolve("");

    const args = ["send"];
    args.push(secret ? `${channel}:${secret}` : channel);

    // Stamp our identity so replies show our name AND so our own watch child
    // skips them as self-echoes (fromId === botUserId) instead of looping.
    const env = walkieId ? { ...process.env, WALKIE_ID: walkieId } : process.env;
    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"], env });
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });

    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) return resolve(stdout.trim());
      reject(new Error(`walkie send exited ${code}: ${stderr.trim() || stdout.trim()}`));
    });

    child.stdin.end(text, "utf8");
  });
}

/**
 * Split a long reply into walkie-sized chunks. Tries to break at paragraph
 * boundaries first, then sentence-ish boundaries, then hard byte cutoff.
 */
export function chunkWalkieMessage(text, maxBytes = WALKIE_MAX_MESSAGE_BYTES) {
  if (!text) return [];
  const bytesOf = (s) => Buffer.byteLength(s, "utf8");
  if (bytesOf(text) <= maxBytes) return [text];

  const chunks = [];
  let remaining = text;

  while (bytesOf(remaining) > maxBytes) {
    let split = -1;
    const window = remaining.slice(0, Math.floor(maxBytes * 1.4));
    const candidates = [
      window.lastIndexOf("\n\n"),
      window.lastIndexOf("\n"),
      window.lastIndexOf(". "),
      window.lastIndexOf("? "),
      window.lastIndexOf("! "),
    ];
    for (const c of candidates) {
      if (c > 0 && bytesOf(remaining.slice(0, c)) <= maxBytes) { split = c; break; }
    }
    if (split === -1) {
      let approx = maxBytes;
      while (approx > 1 && bytesOf(remaining.slice(0, approx)) > maxBytes) approx -= 50;
      split = approx;
    }
    chunks.push(remaining.slice(0, split).trim());
    remaining = remaining.slice(split).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

/**
 * Normalize text coming off the walkie wire. Strip @bot mentions and zero-width
 * junk so the model isn't reasoning about its own address bar. Leaves the rest
 * of the text alone — peer agents may quote code, paths, etc. literally.
 */
export function normalizeWalkieText(text, { selfId = null } = {}) {
  if (!text) return "";
  let normalized = String(text).replace(/​/g, "").trim();
  if (selfId) {
    const pattern = new RegExp(`(?:^|\\s)@${selfId}\\b[:,]?\\s*`, "gi");
    normalized = normalized.replace(pattern, " ").trim();
  }
  // walkie prepends sender metadata like "@<daemonId> @from:<sender> ..." — the
  // announced sender label can differ from the wire id, so strip any @from: marker.
  normalized = normalized
    .replace(/(?:^|\s)@from:[^\s,:]+[:,]?\s*/gi, " ")
    .trim();
  return normalized.replace(/^@[a-z0-9]{4,}\s+/i, "").trim();
}

/**
 * True for a walkie join/leave notice ("peer joined", "peer left"). walkie
 * emits these locally from "system", but some peers forward them as ordinary
 * messages under their own daemon id.
 */
export function isWalkiePresenceNotice(text) {
  const normalized = normalizeWalkieText(text);
  return /^@?[\w.-]{1,64} (?:joined|left)(?: the channel)?\.?$/i.test(normalized);
}

/**
 * Parse a JSONL line from `walkie watch`. Returns { from, ts, channel, text }
 * or null if the line isn't a parseable message. walkie also emits non-JSON
 * banner lines on startup which we ignore.
 */
export function parseWalkieLine(line) {
  if (!line || typeof line !== "string") return null;
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith("{")) return null;
  try {
    const obj = JSON.parse(trimmed);
    if (!obj || typeof obj !== "object") return null;
    // walkie-sh v1.4.0 carries the message body in `data`; accept text/message too.
    const body = obj.data ?? obj.text ?? obj.message;
    if (body == null || body === "") return null;
    // Self-declared handle: senders may stamp `@from:<handle>`. It
    // survives daemon-id rotation, so it's the preferred display name on group
    // channels with no configured peer label. Cosmetic only — never used for
    // trust (tier is bound to the channel, not this spoofable handle).
    const declaredMatch = String(body).match(/@from:([^\s,:]+)/i);
    return {
      from: obj.from || obj.sender || null,
      declaredSender: declaredMatch ? declaredMatch[1] : null,
      ts: obj.ts || obj.timestamp || Date.now(),
      channel: obj.channel || null,
      text: body,
      raw: obj,
    };
  } catch {
    return null;
  }
}
