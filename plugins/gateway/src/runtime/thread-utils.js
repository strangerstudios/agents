const STOP_EXACT = [
  /^stop[.!]?\s*$/i,
  /^quit[.!]?\s*$/i,
  /^leave\s+it[.!]?\s*$/i,
  /^never\s*mind[.!]?\s*$/i,
  /^nvm[.!]?\s*$/i,
];

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function detectStopCommand(text, assistantName = "assistant") {
  if (!text) return false;
  const name = escapeRegex(assistantName || "assistant");
  // "stop @Botley" arrives with the bot's mention rendered in place; drop it before matching.
  const trimmed = text.replace(new RegExp(`\\s*@${name}(?!\\w)`, "gi"), " ").replace(/\s+([.!?,])/g, "$1").replace(/\s+/g, " ").trim();
  const namedStopPatterns = [
    new RegExp(`\\b${name},?\\s+stop\\b`, "i"),
    new RegExp(`\\b${name},?\\s+quit\\b`, "i"),
    new RegExp(`\\b${name},?\\s+stand\\s+down\\b`, "i"),
    new RegExp(`\\b${name},?\\s+shut\\s+up\\b`, "i"),
    new RegExp(`\\bstop,?\\s+${name}\\b`, "i"),
  ];
  return namedStopPatterns.some((p) => p.test(trimmed)) || STOP_EXACT.some((p) => p.test(trimmed));
}

export const WATCH_WINDOW_MS = 24 * 60 * 60 * 1000;

// Fields that restart a watched thread's backoff and its window after a bot reply.
export function restartWatchWindow(now = Date.now()) {
  return { startedAt: new Date(now).toISOString(), watchUntilAt: new Date(now + WATCH_WINDOW_MS).toISOString() };
}

// Milliseconds since a watched thread's started_at. Legacy rows hold SQLite's
// "YYYY-MM-DD HH:MM:SS" (UTC, no zone), which Date would read as local time.
export function watchElapsedMs(thread, now = Date.now()) {
  const raw = String(thread?.started_at || "");
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw) ? `${raw.replace(" ", "T")}Z` : raw;
  const started = new Date(iso).getTime();
  return Number.isFinite(started) ? Math.max(0, now - started) : 0;
}

export class BackoffSchedule {
  constructor() {
    this.phases = [
      { maxMs: 5 * 60 * 1000, intervalMs: 20000 },
      { maxMs: 25 * 60 * 1000, intervalMs: 60 * 1000 },
      { maxMs: WATCH_WINDOW_MS - 30 * 60 * 1000, intervalMs: 5 * 60 * 1000 },
    ];
  }

  getInterval(elapsedMs) {
    let cumulative = 0;
    for (const phase of this.phases) {
      cumulative += phase.maxMs;
      if (elapsedMs < cumulative) return phase.intervalMs;
    }
    return null;
  }
}

export function classifyErrorMessage(error) {
  const msg = error?.message || "";
  const status = error?.status || error?.statusCode || 0;

  if (status === 529 || /overloaded/i.test(msg)) return "The AI is overloaded right now. Give it a minute.";
  if (status === 402 || /insufficient\s+(credit|quota|fund)s?|exceeded your current quota|out of credits?|billing.{0,40}(quota|limit|exceeded)/i.test(msg)) return "The AI backend is out of credits or over its quota. An admin needs to check the provider account.";
  if (status === 429 || /rate.?limit/i.test(msg)) return "Hit a rate limit. Try again in a sec.";
  if (status >= 500 && status < 600) return "The AI service had a server error. Try again shortly.";
  if (status === 401 || status === 403) return "Authentication issue with the AI backend.";
  if (/timeout|ETIMEDOUT|ECONNREFUSED|network/i.test(msg)) return "Lost connection to something I needed. Try once more.";
  if (/too long|context.*length|max.*input/i.test(msg)) return "This thread got too long for me to hold in my head. Start a new one and I'll be sharp again.";

  return "Something went sideways that I didn't expect. If it keeps happening, let an admin know.";
}

// One-line sanitized provider detail for surfacing under a classified error.
// Strips anything that looks like an API key and collapses whitespace.
export function errorDetailLine(error, maxLen = 200) {
  const raw = String(error?.message || error || "").replace(/\s+/g, " ").trim()
    .replace(/\b(sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/g, "[key]")
    .replace(/\b(Bearer|token|key|secret)\s+[A-Za-z0-9._-]{12,}/gi, "$1 [redacted]")
    .replace(/@(everyone|here)/g, "@\u200b$1")
    .replace(/<@[!&]?\d+>/g, "[mention]");
  if (!raw) return "";
  return raw.length > maxLen ? raw.slice(0, maxLen) + "…" : raw;
}
