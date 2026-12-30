/**
 * Shared in-memory per-user sliding-window rate limiter for voice realtime
 * session endpoints (Mode A streaming transcription and Mode B live voice).
 */

export const DEFAULT_VOICE_REALTIME_PER_MINUTE = 6;
export const DEFAULT_VOICE_REALTIME_PER_DAY = 200;
export const DEFAULT_VOICE_LIVE_DAILY_MINUTES = 120;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * 60_000;

export type VoiceRateLimitOptions = {
  perMinute?: number;
  perDay?: number;
};

export type VoiceRateLimitResult =
  | { allowed: true }
  | { allowed: false; retryAfterSec: number; reason: "minute" | "day" };

export type VoiceDailyQuota = {
  usedSessions: number;
  maxSessions: number;
  remainingSessions: number;
  windowSec: number;
};

/** Sliding-window per-user rate limiter enforcing both per-minute and per-day ceilings. */
export class VoiceUserRateLimiter {
  readonly perMinute: number;
  readonly perDay: number;
  private readonly buckets = new Map<string, number[]>();

  constructor(opts: VoiceRateLimitOptions = {}) {
    this.perMinute = Math.max(1, Math.floor(opts.perMinute ?? DEFAULT_VOICE_REALTIME_PER_MINUTE));
    this.perDay = Math.max(1, Math.floor(opts.perDay ?? DEFAULT_VOICE_REALTIME_PER_DAY));
  }

  /** Inspect current rolling 24-hour session usage & limit metadata for `userId`. */
  getQuota(userId: number | string, nowMs: number = Date.now()): VoiceDailyQuota {
    const key = String(userId);
    const dayCutoff = nowMs - DAY_MS;
    const existing = this.buckets.get(key) ?? [];
    const pruned = existing.filter((ts) => ts > dayCutoff);
    if (pruned.length === 0) {
      this.buckets.delete(key);
    } else if (pruned.length !== existing.length) {
      this.buckets.set(key, pruned);
    }
    const usedSessions = pruned.length;
    return {
      usedSessions,
      maxSessions: this.perDay,
      remainingSessions: Math.max(0, this.perDay - usedSessions),
      windowSec: Math.round(DAY_MS / 1000),
    };
  }

  /** Attempt to consume one request token for `userId` at `nowMs`. */
  consume(userId: number | string, nowMs: number = Date.now()): VoiceRateLimitResult {
    const key = String(userId);
    const dayCutoff = nowMs - DAY_MS;
    const minCutoff = nowMs - MINUTE_MS;

    const existing = this.buckets.get(key) ?? [];
    const pruned = existing.filter((ts) => ts > dayCutoff);
    if (pruned.length === 0) {
      this.buckets.delete(key);
    }

    const inMinute = pruned.filter((ts) => ts > minCutoff);
    const hitMinute = inMinute.length >= this.perMinute;
    const hitDay = pruned.length >= this.perDay;

    if (hitMinute || hitDay) {
      if (pruned.length > 0) this.buckets.set(key, pruned);
      const minuteWaitMs = hitMinute ? Math.max(1, inMinute[0] + MINUTE_MS - nowMs) : 0;
      const dayWaitMs = hitDay ? Math.max(1, pruned[0] + DAY_MS - nowMs) : 0;
      const waitMs = Math.max(minuteWaitMs, dayWaitMs);
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil(waitMs / 1000)),
        reason: dayWaitMs >= minuteWaitMs && hitDay ? "day" : "minute",
      };
    }

    pruned.push(nowMs);
    this.buckets.set(key, pruned);
    return { allowed: true };
  }

  /** Clear all tracked buckets (for tests). */
  clear(): void {
    this.buckets.clear();
  }
}

export function createVoiceRealtimeRateLimiter(opts?: VoiceRateLimitOptions): VoiceUserRateLimiter {
  return new VoiceUserRateLimiter(opts);
}

export type VoiceLiveMinutesOptions = {
  dailyMinutes?: number;
};

export type VoiceLiveMinutesResult =
  | { allowed: true; usedMs: number; limitMs: number }
  | { allowed: false; retryAfterSec: number; usedMs: number; limitMs: number };

type DurationEntry = {
  endedAt: number;
  durationMs: number;
};

/** Rolling 24-hour per-user duration cap for Live speech-to-speech calls. */
export class VoiceLiveMinutesLimiter {
  readonly dailyLimitMs: number;
  private readonly buckets = new Map<string, DurationEntry[]>();

  constructor(opts: VoiceLiveMinutesOptions = {}) {
    const mins = Number.isFinite(opts.dailyMinutes) && (opts.dailyMinutes ?? 0) > 0
      ? Number(opts.dailyMinutes)
      : DEFAULT_VOICE_LIVE_DAILY_MINUTES;
    this.dailyLimitMs = Math.max(MINUTE_MS, Math.round(mins * MINUTE_MS));
  }

  /** Record elapsed duration for a finished/evicted live call. */
  record(userId: number | string, durationMs: number, endedAtMs: number = Date.now()): void {
    const cleanDuration = Math.max(0, Math.floor(durationMs));
    if (cleanDuration <= 0) return;
    const key = String(userId);
    const cutoff = endedAtMs - DAY_MS;
    const existing = (this.buckets.get(key) ?? []).filter((e) => e.endedAt > cutoff);
    existing.push({ endedAt: endedAtMs, durationMs: cleanDuration });
    this.buckets.set(key, existing);
  }

  /** Check whether `userId` still has daily live minutes available (including any currently active call elapsed time). */
  check(userId: number | string, nowMs: number = Date.now(), activeElapsedMs = 0): VoiceLiveMinutesResult {
    const key = String(userId);
    const cutoff = nowMs - DAY_MS;
    const pruned = (this.buckets.get(key) ?? []).filter((e) => e.endedAt > cutoff);
    if (pruned.length === 0) {
      this.buckets.delete(key);
    } else {
      this.buckets.set(key, pruned);
    }

    const recordedMs = pruned.reduce((sum, e) => sum + e.durationMs, 0);
    const usedMs = recordedMs + Math.max(0, Math.floor(activeElapsedMs));
    if (usedMs < this.dailyLimitMs) {
      return { allowed: true, usedMs, limitMs: this.dailyLimitMs };
    }

    // Compute how long until enough oldest entries expire out of the rolling 24h window.
    let remainingExcess = usedMs - this.dailyLimitMs + 1;
    let unlockAt = nowMs + 60_000;
    for (const entry of pruned) {
      remainingExcess -= entry.durationMs;
      unlockAt = entry.endedAt + DAY_MS;
      if (remainingExcess <= 0) break;
    }
    const waitMs = Math.max(1_000, unlockAt - nowMs);
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil(waitMs / 1000)),
      usedMs,
      limitMs: this.dailyLimitMs,
    };
  }

  /** Clear all tracked duration buckets (for tests). */
  clear(): void {
    this.buckets.clear();
  }
}

export function createVoiceLiveMinutesLimiter(opts?: VoiceLiveMinutesOptions): VoiceLiveMinutesLimiter {
  return new VoiceLiveMinutesLimiter(opts);
}
