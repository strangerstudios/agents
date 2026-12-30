/**
 * Pure protocol helpers for OpenAI GPT-Live 1.2 (`oai-events` data channel)
 * with client delegation (`delegation: { type: "client" }`).
 *
 * Zero React or DOM dependencies so unit tests exercise every server event parser,
 * client event builder, transcript-to-delegation prompt accumulator, and usage tracker.
 */

import { estimateGptLiveUsage, type GptLiveUsageEstimate } from "./voice-debug";

/** Stay well below OpenAI's 500-token per-append ceiling for commentary/thinking events. */
export const GPT_LIVE_MAX_APPEND_CHARS = 1_600;
const MAX_TRANSCRIPT_TURNS = 24;

export type GptLiveRawUsage = {
  seconds?: number;
  activeSeconds?: number;
  videoSeconds?: number;
  standbySeconds?: number;
};

export type GptLiveServerEvent =
  | {
      kind: "session_started";
      sessionId: string | null;
      model: string | null;
      voice: string | null;
    }
  | {
      kind: "session_closed";
      reason: string | null;
      usage: GptLiveRawUsage | null;
    }
  | {
      kind: "input_transcript_delta";
      delta: string;
      startMs: number | null;
      endMs: number | null;
    }
  | {
      kind: "output_transcript_delta";
      delta: string;
      startMs: number | null;
      endMs: number | null;
    }
  | {
      kind: "delegation_created";
      delegationId: string;
      target: string;
      offsetMs: number | null;
      /** Optional explicit request text if ever included by upstream; standard client delegation omits it. */
      explicitPrompt: string | null;
    }
  | {
      kind: "usage_updated";
      usage: GptLiveRawUsage | null;
      contextUsageRatio: number | null;
    }
  | { kind: "session_paused" }
  | { kind: "session_resumed" }
  | {
      kind: "error";
      code: string;
      message: string;
      clientEventId: string | null;
    }
  | { kind: "unknown"; type: string };

function optString(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function optNumber(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

function parseRawUsage(raw: unknown): GptLiveRawUsage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const seconds = optNumber(obj.seconds);
  const activeSeconds = optNumber(obj.active_seconds);
  const videoSeconds = optNumber(obj.video_seconds) ?? optNumber(obj.active_video_seconds);
  const standbySeconds = optNumber(obj.standby_seconds) ?? optNumber(obj.paused_seconds);
  if (
    seconds === null &&
    activeSeconds === null &&
    videoSeconds === null &&
    standbySeconds === null
  ) {
    return null;
  }
  return {
    ...(seconds !== null ? { seconds } : {}),
    ...(activeSeconds !== null ? { activeSeconds } : {}),
    ...(videoSeconds !== null ? { videoSeconds } : {}),
    ...(standbySeconds !== null ? { standbySeconds } : {}),
  };
}

/** Parse a raw JSON object from the GPT-Live 1.2 `oai-events` data channel into a typed event. */
export function parseGptLiveServerEvent(ev: Record<string, unknown>): GptLiveServerEvent {
  const type = typeof ev.type === "string" ? ev.type : "";
  switch (type) {
    case "session.started": {
      const session =
        ev.session && typeof ev.session === "object" && !Array.isArray(ev.session)
          ? (ev.session as Record<string, unknown>)
          : null;
      const audio =
        session?.audio && typeof session.audio === "object" && !Array.isArray(session.audio)
          ? (session.audio as Record<string, unknown>)
          : null;
      const output =
        audio?.output && typeof audio.output === "object" && !Array.isArray(audio.output)
          ? (audio.output as Record<string, unknown>)
          : null;
      return {
        kind: "session_started",
        sessionId: optString(session?.id),
        model: optString(session?.model),
        voice: optString(output?.voice),
      };
    }

    case "session.closed": {
      return {
        kind: "session_closed",
        reason: optString(ev.reason),
        usage: parseRawUsage(ev.usage),
      };
    }

    case "session.input_transcript.delta": {
      return {
        kind: "input_transcript_delta",
        delta: typeof ev.delta === "string" ? ev.delta : "",
        startMs: optNumber(ev.start_ms),
        endMs: optNumber(ev.end_ms),
      };
    }

    case "session.output_transcript.delta": {
      return {
        kind: "output_transcript_delta",
        delta: typeof ev.delta === "string" ? ev.delta : "",
        startMs: optNumber(ev.start_ms),
        endMs: optNumber(ev.end_ms),
      };
    }

    case "session.delegation.created": {
      const delegation =
        ev.delegation && typeof ev.delegation === "object" && !Array.isArray(ev.delegation)
          ? (ev.delegation as Record<string, unknown>)
          : null;
      const delegationId = optString(delegation?.id) ?? optString(ev.delegation_id) ?? "";
      const target = optString(delegation?.target) ?? "client";
      const explicitPrompt =
        optString(delegation?.prompt) ??
        optString(delegation?.request) ??
        optString(delegation?.task) ??
        optString(delegation?.query) ??
        optString(ev.prompt) ??
        optString(ev.request) ??
        null;
      return {
        kind: "delegation_created",
        delegationId,
        target,
        offsetMs: optNumber(ev.offset_ms),
        explicitPrompt,
      };
    }

    case "session.usage.updated": {
      const ctxWin =
        ev.context_window && typeof ev.context_window === "object" && !Array.isArray(ev.context_window)
          ? (ev.context_window as Record<string, unknown>)
          : null;
      return {
        kind: "usage_updated",
        usage: parseRawUsage(ev.usage),
        contextUsageRatio: optNumber(ctxWin?.usage_ratio),
      };
    }

    case "session.paused":
      return { kind: "session_paused" };

    case "session.resumed":
      return { kind: "session_resumed" };

    case "error": {
      const err =
        ev.error && typeof ev.error === "object" && !Array.isArray(ev.error)
          ? (ev.error as Record<string, unknown>)
          : null;
      return {
        kind: "error",
        code: optString(err?.code) ?? "",
        message: optString(err?.message) ?? optString(ev.message) ?? "",
        clientEventId: optString(err?.client_event_id),
      };
    }

    default:
      return { kind: "unknown", type };
  }
}

/** Clip appended content cleanly so every commentary/thinking append stays below OpenAI's 500-token cap. */
export function truncateGptLiveAppendContent(
  raw: string,
  maxChars: number = GPT_LIVE_MAX_APPEND_CHARS,
): string {
  const clean = String(raw || "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

let eventCounter = 0;

function nextClientEventId(prefix: string): string {
  eventCounter += 1;
  return `${prefix}_${Date.now()}_${eventCounter}`;
}

/**
 * Build a `session.commentary.append` client event so GPT-Live 1.2 speaks the result aloud.
 * Pass the active client `delegationId` when replying to a delegation, or `null` for unsolicited updates.
 */
export function buildGptLiveCommentaryAppendEvent(opts: {
  delegationId: string | null;
  content: string;
  eventId?: string;
}): Record<string, unknown> {
  return {
    type: "session.commentary.append",
    event_id: opts.eventId || nextClientEventId("commentary"),
    delegation_id: opts.delegationId ?? null,
    content: truncateGptLiveAppendContent(opts.content),
  };
}

/**
 * Build a `session.thinking.append` client event for silent background context
 * (e.g. screen-share state changes, typed input, or quiet progress updates).
 */
export function buildGptLiveThinkingAppendEvent(opts: {
  delegationId: string | null;
  content: string;
  eventId?: string;
}): Record<string, unknown> {
  return {
    type: "session.thinking.append",
    event_id: opts.eventId || nextClientEventId("thinking"),
    delegation_id: opts.delegationId ?? null,
    content: truncateGptLiveAppendContent(opts.content),
  };
}

/** Build a graceful `session.close` client event before tearing down the WebRTC peer connection. */
export function buildGptLiveCloseEvent(): Record<string, unknown> {
  return { type: "session.close" };
}

export type GptLiveTranscriptTurn = {
  id: number;
  role: "user" | "assistant";
  text: string;
  ts: number;
};

/**
 * Accumulates streaming `session.input_transcript.delta` and `session.output_transcript.delta`
 * chunks into bounded turns so `session.delegation.created` (which carries metadata only) can
 * submit the exact verbatim recent user request to our workspace brain.
 */
export class GptLiveTranscriptBuffer {
  private readonly turns: GptLiveTranscriptTurn[] = [];
  private nextId = 1;
  private lastDelegatedTurnId = 0;

  appendDelta(role: "user" | "assistant", delta: string, nowMs: number = Date.now()): string {
    if (!delta) return this.getLatestText(role);
    const last = this.turns[this.turns.length - 1];
    if (last && last.role === role) {
      last.text += delta;
      last.ts = nowMs;
    } else {
      this.turns.push({
        id: this.nextId++,
        role,
        text: delta,
        ts: nowMs,
      });
      if (this.turns.length > MAX_TRANSCRIPT_TURNS) {
        this.turns.splice(0, this.turns.length - MAX_TRANSCRIPT_TURNS);
      }
    }
    return this.getLatestText(role);
  }

  recordFullTurn(role: "user" | "assistant", text: string, nowMs: number = Date.now()): void {
    const clean = text.trim();
    if (!clean) return;
    this.turns.push({
      id: this.nextId++,
      role,
      text: clean,
      ts: nowMs,
    });
    if (this.turns.length > MAX_TRANSCRIPT_TURNS) {
      this.turns.splice(0, this.turns.length - MAX_TRANSCRIPT_TURNS);
    }
  }

  getLatestText(role: "user" | "assistant"): string {
    for (let i = this.turns.length - 1; i >= 0; i--) {
      if (this.turns[i].role === role) {
        return this.turns[i].text.trim();
      }
    }
    return "";
  }

  /**
   * Build the workspace-brain prompt when `session.delegation.created` fires.
   * Preserves verbatim unsubmitted user utterances since the previous delegation and attaches
   * brief preceding assistant context when the latest user turn is short/referential.
   */
  buildDelegationPrompt(opts?: {
    explicitPrompt?: string | null;
    screenSharing?: boolean;
  }): string | null {
    const explicit = opts?.explicitPrompt?.trim() || "";
    const freshUserTurns = this.turns.filter(
      (t) => t.role === "user" && t.id > this.lastDelegatedTurnId && t.text.trim().length > 0,
    );

    const latestUserTurn =
      freshUserTurns[freshUserTurns.length - 1] ??
      [...this.turns].reverse().find((t) => t.role === "user" && t.text.trim().length > 0) ??
      null;

    if (latestUserTurn) {
      this.lastDelegatedTurnId = Math.max(this.lastDelegatedTurnId, latestUserTurn.id);
    }

    const userText =
      freshUserTurns.length > 0
        ? freshUserTurns.map((t) => t.text.trim()).join(" ").trim()
        : latestUserTurn?.text.trim() ?? "";

    const primary = explicit && userText && !explicit.toLowerCase().includes(userText.toLowerCase())
      ? `${explicit}\n\n[Verbatim user request from live voice]: ${userText}`
      : explicit || userText;

    if (!primary) return null;

    // For short referential turns ("yes, do that"), include the prior assistant line for disambiguation.
    const wordCount = primary.split(/\s+/).filter(Boolean).length;
    if (wordCount <= 6 && latestUserTurn) {
      const idx = this.turns.findIndex((t) => t.id === latestUserTurn.id);
      const prevAssistant =
        idx > 0
          ? [...this.turns.slice(0, idx)].reverse().find((t) => t.role === "assistant" && t.text.trim())
          : null;
      if (prevAssistant) {
        return `${primary}\n\n[Prior voice context — assistant said]: ${prevAssistant.text.trim().slice(0, 320)}`;
      }
    }

    return primary;
  }

  clear(): void {
    this.turns.length = 0;
    this.lastDelegatedTurnId = 0;
  }
}

/**
 * Tracks cumulative GPT-Live 1.2 billed seconds across audio-only ($0.05/min),
 * audio+video ($0.07/min), and standby ($0.02/min) plus `context_window.usage_ratio`.
 */
export class GptLiveUsageTracker {
  private readonly model: string;
  private lastCumulativeActiveSeconds = 0;
  private audioOnlySeconds = 0;
  private videoSeconds = 0;
  private standbySeconds = 0;
  private contextUsageRatio = 0;

  constructor(model: string = "gpt-live-1.2") {
    this.model = model;
  }

  applyUpdate(opts: {
    usage: GptLiveRawUsage | null;
    contextUsageRatio: number | null;
    screenSharing: boolean;
  }): GptLiveUsageEstimate {
    if (typeof opts.contextUsageRatio === "number" && Number.isFinite(opts.contextUsageRatio)) {
      this.contextUsageRatio = Math.min(1, Math.max(0, opts.contextUsageRatio));
    }

    const u = opts.usage;
    if (u) {
      if (typeof u.standbySeconds === "number" && u.standbySeconds >= 0) {
        this.standbySeconds = Math.max(this.standbySeconds, u.standbySeconds);
      }
      const totalActive =
        typeof u.activeSeconds === "number"
          ? u.activeSeconds
          : typeof u.seconds === "number"
            ? u.seconds
            : null;

      if (typeof u.videoSeconds === "number" && u.videoSeconds >= 0 && totalActive !== null) {
        this.videoSeconds = Math.max(this.videoSeconds, Math.min(totalActive, u.videoSeconds));
        this.audioOnlySeconds = Math.max(0, totalActive - this.videoSeconds);
        this.lastCumulativeActiveSeconds = Math.max(this.lastCumulativeActiveSeconds, totalActive);
      } else if (totalActive !== null) {
        const delta = Math.max(0, totalActive - this.lastCumulativeActiveSeconds);
        this.lastCumulativeActiveSeconds = Math.max(this.lastCumulativeActiveSeconds, totalActive);
        if (opts.screenSharing) {
          this.videoSeconds += delta;
        } else {
          this.audioOnlySeconds += delta;
        }
      }
    }

    return estimateGptLiveUsage({
      audioOnlySeconds: this.audioOnlySeconds,
      videoSeconds: this.videoSeconds,
      standbySeconds: this.standbySeconds,
      contextUsageRatio: this.contextUsageRatio,
      model: this.model,
    });
  }

  reset(): void {
    this.lastCumulativeActiveSeconds = 0;
    this.audioOnlySeconds = 0;
    this.videoSeconds = 0;
    this.standbySeconds = 0;
    this.contextUsageRatio = 0;
  }
}
