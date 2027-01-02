/**
 * Server-side OpenAI GPT-Live 1.2 WebRTC SDP relay (`POST /v1/live/sessions`) with
 * client delegation (`delegation: { type: "client" }`).
 *
 * Keeps OPENAI_API_KEY strictly on the server while enforcing the exact same security,
 * ownership, body-cap, rate-limit, and daily live-minutes quota bar as `/api/voice/realtime/session`.
 * Route: app/api/voice/live/session/route.ts.
 */

import { randomUUID } from "node:crypto";
import {
  ALLOWED_GPT_LIVE_VOICES,
  normalizeGptLiveVoiceOverride,
  normalizeVoiceTonePreset,
  normalizeVoiceVerbosity,
  sanitizeVoiceCustomStyleNote,
  type VoiceCadence,
  type VoiceTonePreset,
  type VoiceVerbosity,
} from "./voice";
import {
  buildLiveSessionInstructions,
  getSharedVoiceLiveMinutesLimiter,
  getSharedVoiceRealtimeRateLimiter,
  getSharedVoiceRealtimeRegistry,
  hangupOpenAiRealtimeCall,
  readBoundedRealtimeBody,
  sanitizeAmbientWakeWord,
  sanitizeRealtimeLogDetail,
  VoiceRealtimeError,
  type ActiveRealtimeCall,
  type LiveSessionContext,
  type ThreadAccessResult,
  type VoiceRealtimeCallRegistry,
} from "./voice-realtime";
import type { VoiceLiveMinutesLimiter, VoiceUserRateLimiter } from "./voice-rate-limit";

export const OPENAI_LIVE_SESSIONS_URL = "https://api.openai.com/v1/live/sessions";
export const VOICE_LIVE_MAX_BODY_BYTES = 24 * 1024;
export const VOICE_LIVE_DELETE_MAX_BODY_BYTES = 4 * 1024;
export const VOICE_LIVE_UPSTREAM_TIMEOUT_MS = 15_000;
export const VOICE_LIVE_MAX_DURATION_MS = 15 * 60 * 1000;

export const DEFAULT_GPT_LIVE_MODEL = "gpt-live-1.2";
export const ALLOWED_GPT_LIVE_MODELS = new Set<string>([DEFAULT_GPT_LIVE_MODEL]);

export const DEFAULT_GPT_LIVE_VOICE = "marin";
export const ALLOWED_GPT_LIVE_VOICE_SET = new Set<string>(ALLOWED_GPT_LIVE_VOICES);

const SAFE_CALL_ID_RE = /^[A-Za-z0-9_-]{4,160}$/;
const MAX_THREAD_ID_CHARS = 128;
const ALLOWED_GPT_LIVE_PACES = new Set<VoiceCadence>(["quick", "normal", "thoughtful", "manual"]);

// Marks ActiveRealtimeCall entries created by GPT-Live so DELETE /api/voice/live/session
// never touches or drops Realtime entries without hanging them up on OpenAI.
const globalGptLiveStore = globalThis as typeof globalThis & {
  __fgVoiceGptLiveEntries?: WeakSet<ActiveRealtimeCall>;
};

function getGptLiveEntryTagSet(): WeakSet<ActiveRealtimeCall> {
  if (!globalGptLiveStore.__fgVoiceGptLiveEntries) {
    globalGptLiveStore.__fgVoiceGptLiveEntries = new WeakSet<ActiveRealtimeCall>();
  }
  return globalGptLiveStore.__fgVoiceGptLiveEntries;
}

export type LiveEngineSessionRequestInput = {
  threadId: string;
  sdp: string;
  pace?: VoiceCadence;
  voiceOverride?: string;
  tonePreset?: VoiceTonePreset;
  verbosity?: VoiceVerbosity;
  customStyleNote?: string;
  ambientMode?: boolean;
  ambientWakeWord?: string;
};

export type VoiceLiveRouteDeps = {
  isVoiceEnabled: () => boolean;
  requireThreadOwner: (threadId: string, request: Request) => Promise<ThreadAccessResult>;
  getSession: (request: Request) => Promise<{ userId: number } | null>;
  resolveLiveContext?: (
    threadId: string,
    userId: number,
    isAdmin?: boolean,
  ) => Promise<LiveSessionContext> | LiveSessionContext;
  config: {
    openaiApiKey?: string;
    liveModel?: string;
    liveVoice?: string;
    liveDailyMinutes?: number;
    maxDurationMs?: number;
    upstreamTimeoutMs?: number;
  };
  rateLimiter?: VoiceUserRateLimiter;
  liveMinutesLimiter?: VoiceLiveMinutesLimiter;
  callRegistry?: VoiceRealtimeCallRegistry;
  fetchImpl?: typeof fetch;
  logError?: (...args: unknown[]) => void;
  now?: () => number;
};

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

function jsonNoStore(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return Response.json(data, {
    status,
    headers: {
      ...NO_STORE_HEADERS,
      ...(extraHeaders ?? {}),
    },
  });
}

/** Detect whether a WebRTC SDP offer/answer negotiates an active video media section. */
export function sdpHasVideoMedia(sdp: string): boolean {
  return /(?:^|\r?\n)m=video\s+[1-9]\d*\b/i.test(sdp);
}

/**
 * Validate POST /api/voice/live/session JSON body strictly.
 * Accepts ONLY { threadId, sdp } plus allowlisted optional delivery fields, and
 * silently ignores any client-supplied model, instructions, delegation, or tool fields.
 */
export function validateLiveEngineSessionRequest(body: unknown): LiveEngineSessionRequestInput {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new VoiceRealtimeError("Expected a JSON object.", 400);
  }
  const obj = body as Record<string, unknown>;

  if (typeof obj.threadId !== "string") {
    throw new VoiceRealtimeError("Missing or invalid threadId.", 400);
  }
  const threadId = obj.threadId.trim();
  if (!threadId || threadId.length > MAX_THREAD_ID_CHARS) {
    throw new VoiceRealtimeError("Invalid threadId.", 400);
  }

  if (typeof obj.sdp !== "string" || obj.sdp.length < 4 || !obj.sdp.startsWith("v=0")) {
    throw new VoiceRealtimeError("Invalid SDP offer.", 400);
  }

  const pace =
    typeof obj.pace === "string" && ALLOWED_GPT_LIVE_PACES.has(obj.pace as VoiceCadence)
      ? (obj.pace as VoiceCadence)
      : undefined;
  const voiceOverride = normalizeGptLiveVoiceOverride(obj.voiceOverride) ?? undefined;
  let tonePreset: VoiceTonePreset | undefined;
  if (typeof obj.tonePreset === "string") {
    const normalizedTone = normalizeVoiceTonePreset(obj.tonePreset);
    if (normalizedTone !== "default") tonePreset = normalizedTone;
  }
  const verbosity = normalizeVoiceVerbosity(obj.verbosity) ?? undefined;
  const customStyleNote = sanitizeVoiceCustomStyleNote(obj.customStyleNote) || undefined;
  const ambientMode = typeof obj.ambientMode === "boolean" ? obj.ambientMode : undefined;
  const ambientWakeWord = sanitizeAmbientWakeWord(obj.ambientWakeWord);

  return {
    threadId,
    sdp: obj.sdp,
    ...(pace ? { pace } : {}),
    ...(voiceOverride ? { voiceOverride } : {}),
    ...(tonePreset ? { tonePreset } : {}),
    ...(verbosity ? { verbosity } : {}),
    ...(customStyleNote ? { customStyleNote } : {}),
    ...(ambientMode !== undefined ? { ambientMode } : {}),
    ...(ambientWakeWord ? { ambientWakeWord } : {}),
  };
}

/** Enforce server allowlist for OPENAI_LIVE_MODEL (defaults to "gpt-live-1.2"). */
export function resolveGptLiveModel(raw?: string): string {
  const trimmed = (raw || "").trim();
  if (!trimmed) return DEFAULT_GPT_LIVE_MODEL;
  if (!ALLOWED_GPT_LIVE_MODELS.has(trimmed)) {
    throw new VoiceRealtimeError(
      "GPT-Live voice model is not allowlisted on this server.",
      503,
    );
  }
  return trimmed;
}

/**
 * Enforce server allowlist for GPT-Live output voice (`audio.output.voice`).
 * Priority: allowlisted client override > allowlisted agent voice > explicit OPENAI_LIVE_VOICE
 * (503 if unallowlisted) > DEFAULT_GPT_LIVE_VOICE ("marin").
 */
export function resolveGptLiveVoice(
  liveVoice?: string,
  opts?: { voiceOverride?: string | null; agentVoice?: string | null },
): string {
  const explicit = (liveVoice || "").trim().toLowerCase();
  if (explicit && !ALLOWED_GPT_LIVE_VOICE_SET.has(explicit)) {
    throw new VoiceRealtimeError(
      "GPT-Live voice is not allowlisted on this server.",
      503,
    );
  }
  const clientOverride = normalizeGptLiveVoiceOverride(opts?.voiceOverride);
  if (clientOverride) return clientOverride;
  const agentVoice = normalizeGptLiveVoiceOverride(opts?.agentVoice);
  if (agentVoice) return agentVoice;
  if (explicit) return explicit;
  return DEFAULT_GPT_LIVE_VOICE;
}

/**
 * Build server-pinned instructions for GPT-Live 1.2 with `delegation: { type: "client" }`.
 * Reuses `buildLiveSessionInstructions` (persona, clock, Ambient wake-word self-avoidance,
 * delivery style, and untrusted thread recap) and appends the client-delegation & screen-vision contract.
 */
export function buildGptLiveInstructions(ctx: LiveSessionContext = {}): string {
  const base = buildLiveSessionInstructions({ ...ctx, liveEngine: "gpt-live" });
  const delegationRules = [
    "GPT-Live 1.2 client-delegation and screen-vision rules:",
    "- Your only action tool in this session is `delegate`, which routes the user's request directly to your main workspace brain (full access to files, code, terminals, browsers, APIs, workers, and decisions).",
    "- Delegate immediately whenever the user asks to investigate, look into, debug, check, change, fix, verify, or act on anything — including coding, file edits, opening files or toggling full-screen mode, lookups, research, terminal commands, checking workers/decisions, or questions/bugs about Voice Mode, settings, Ambient mode, or models. Never try to troubleshoot or figure it out yourself.",
    "- When delegating, briefly acknowledge in first person and wait for commentary updates from the workspace brain; never claim an action was completed before commentary confirms it.",
    "- When the user shares a browser tab or window, you receive live video frames and may describe or answer questions about what is on screen directly. When they stop sharing, treat earlier frames as history and do not pretend you still have a live view.",
  ].join("\n");
  return `${base}\n\n${delegationRules}`;
}

/** Build the verified POST https://api.openai.com/v1/live/sessions request payload. */
export function buildGptLiveSessionPayload(opts: {
  sdp: string;
  liveModel?: string;
  liveVoice?: string;
  voiceOverride?: string | null;
  liveContext?: LiveSessionContext;
}): {
  payload: Record<string, unknown>;
  model: string;
  voice: string;
} {
  const model = resolveGptLiveModel(opts.liveModel);
  const voice = resolveGptLiveVoice(opts.liveVoice, {
    voiceOverride: opts.voiceOverride,
    agentVoice: opts.liveContext?.agentVoice,
  });
  const instructions = buildGptLiveInstructions(opts.liveContext);

  const session: Record<string, unknown> = {
    model,
    instructions,
    audio: {
      output: {
        voice,
      },
    },
    delegation: {
      type: "client",
    },
  };

  return {
    model,
    voice,
    payload: {
      session,
      transport: {
        type: "webrtc",
        sdp: opts.sdp,
      },
    },
  };
}

function recordEndedLiveCall(
  entry: ActiveRealtimeCall,
  limiter: VoiceLiveMinutesLimiter,
  nowMs: number,
  maxDurationMs?: number,
): void {
  if (entry.mode !== "live") return;
  const elapsed = Math.max(0, nowMs - entry.startedAt);
  const durationMs =
    typeof maxDurationMs === "number" && maxDurationMs > 0
      ? Math.min(elapsed, maxDurationMs)
      : elapsed;
  if (durationMs > 0) {
    limiter.record(entry.userId, durationMs, nowMs);
  }
}

/** Full POST /api/voice/live/session handler with injectable deps for unit testing. */
export async function handleVoiceLiveSessionPost(
  request: Request,
  deps: VoiceLiveRouteDeps,
): Promise<Response> {
  if (!deps.isVoiceEnabled()) return jsonNoStore({ error: "Not found" }, 404);

  let rawText: string;
  try {
    rawText = await readBoundedRealtimeBody(request, VOICE_LIVE_MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof VoiceRealtimeError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Could not read request body." }, 400);
  }

  let rawBody: unknown;
  try {
    rawBody = JSON.parse(rawText);
  } catch {
    return jsonNoStore({ error: "Expected a JSON request body." }, 400);
  }

  let input: LiveEngineSessionRequestInput;
  try {
    input = validateLiveEngineSessionRequest(rawBody);
  } catch (err) {
    if (err instanceof VoiceRealtimeError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Invalid request." }, 400);
  }

  const auth = await deps.requireThreadOwner(input.threadId, request);
  if (!auth.ok) {
    const res = auth.response;
    res.headers.set("Cache-Control", "no-store");
    return res;
  }
  const userId = auth.userId;
  const isAdmin = Boolean(auth.isAdmin);

  const apiKey = (deps.config.openaiApiKey || "").trim();
  if (!apiKey) {
    return jsonNoStore(
      { error: "GPT-Live voice is not configured on this server (OPENAI_API_KEY is missing)." },
      503,
    );
  }

  const nowFn = deps.now ?? Date.now;
  const nowMs = nowFn();

  const resolved = deps.resolveLiveContext
    ? await deps.resolveLiveContext(input.threadId, userId, isAdmin)
    : {};
  const liveContext: LiveSessionContext = {
    ...resolved,
    ...(input.pace ? { livePace: input.pace } : {}),
    ...(input.tonePreset ? { tonePreset: input.tonePreset } : {}),
    ...(input.verbosity ? { verbosity: input.verbosity } : {}),
    ...(input.customStyleNote ? { customStyleNote: input.customStyleNote } : {}),
    ...(input.ambientMode !== undefined ? { ambientMode: input.ambientMode } : {}),
    ...(input.ambientWakeWord ? { ambientWakeWord: input.ambientWakeWord } : {}),
    now: resolved.now ?? new Date(nowMs),
  };

  let built: { payload: Record<string, unknown>; model: string; voice: string };
  try {
    built = buildGptLiveSessionPayload({
      sdp: input.sdp,
      liveModel: deps.config.liveModel,
      liveVoice: deps.config.liveVoice,
      voiceOverride: input.voiceOverride,
      liveContext,
    });
  } catch (err) {
    if (err instanceof VoiceRealtimeError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "GPT-Live voice configuration is invalid." }, 503);
  }

  const registry = deps.callRegistry ?? getSharedVoiceRealtimeRegistry();
  const liveMinutesLimiter =
    deps.liveMinutesLimiter ?? getSharedVoiceLiveMinutesLimiter(deps.config.liveDailyMinutes);

  // Check shared daily live-minutes cap BEFORE consuming a rate-limit token.
  const activeLiveElapsedMs = registry
    .getByUser(userId)
    .filter((c) => c.mode === "live")
    .reduce((sum, c) => sum + Math.max(0, nowMs - c.startedAt), 0);
  const liveCap = liveMinutesLimiter.check(userId, nowMs, activeLiveElapsedMs);
  if (!liveCap.allowed) {
    return jsonNoStore(
      { error: "Daily live voice limit reached. Try again later or switch to Dictate mode." },
      429,
      { "Retry-After": String(liveCap.retryAfterSec) },
    );
  }

  const limiter = deps.rateLimiter ?? getSharedVoiceRealtimeRateLimiter();
  const limit = limiter.consume(userId, nowMs);
  if (!limit.allowed) {
    return jsonNoStore(
      { error: "Too many live voice sessions. Please wait a moment and try again." },
      429,
      { "Retry-After": String(limit.retryAfterSec) },
    );
  }

  const doFetch = deps.fetchImpl ?? fetch;
  const log = deps.logError ?? console.error;

  // Enforce max 1 active live call per user across Realtime & GPT-Live engines.
  const priorCalls = registry.removeForUser(userId);
  for (const prior of priorCalls) {
    recordEndedLiveCall(prior, liveMinutesLimiter, nowMs);
    if (prior.remoteCallId) {
      void hangupOpenAiRealtimeCall(prior.remoteCallId, { apiKey, fetchImpl: doFetch }).catch(() => {});
    }
  }

  const timeoutMs = deps.config.upstreamTimeoutMs ?? VOICE_LIVE_UPSTREAM_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;

  let upstreamRes: Response;
  try {
    upstreamRes = await doFetch(OPENAI_LIVE_SESSIONS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(built.payload),
      signal,
    });
  } catch (err) {
    if (request.signal.aborted) return new Response(null, { status: 499, headers: NO_STORE_HEADERS });
    if (timeout.aborted) return jsonNoStore({ error: "GPT-Live voice session timed out." }, 504);
    log(
      "[voice/live]",
      "Could not reach OpenAI live service.",
      sanitizeRealtimeLogDetail(err instanceof Error ? err.message : String(err)),
    );
    return jsonNoStore({ error: "Could not reach the live voice service." }, 502);
  }

  if (!upstreamRes.ok) {
    const rawDetail = await upstreamRes.text().catch(() => "");
    log(
      "[voice/live]",
      `Upstream session creation failed (HTTP ${upstreamRes.status}).`,
      sanitizeRealtimeLogDetail(rawDetail),
    );
    return jsonNoStore({ error: "Live voice session could not be created." }, 502);
  }

  const upstreamJson = (await upstreamRes.json().catch(() => null)) as {
    session?: { id?: unknown };
    transport?: { type?: unknown; sdp?: unknown };
  } | null;

  const answerSdp = typeof upstreamJson?.transport?.sdp === "string" ? upstreamJson.transport.sdp : "";
  if (!answerSdp || !answerSdp.startsWith("v=0")) {
    log("[voice/live]", "Upstream returned an invalid SDP answer.");
    return jsonNoStore({ error: "Live voice service returned an invalid response." }, 502);
  }

  const rawSessionId = typeof upstreamJson?.session?.id === "string" ? upstreamJson.session.id.trim() : "";
  const sessionId = rawSessionId && SAFE_CALL_ID_RE.test(rawSessionId) ? rawSessionId : null;
  const callId = sessionId ?? `live_${randomUUID().replace(/-/g, "")}`;
  const maxDurationMs = deps.config.maxDurationMs ?? VOICE_LIVE_MAX_DURATION_MS;
  const callStartedAt = nowFn();

  // Guard against two concurrent POSTs racing past the earlier sweep.
  const racedPrior = registry.removeForUser(userId);
  for (const prior of racedPrior) {
    recordEndedLiveCall(prior, liveMinutesLimiter, callStartedAt);
    if (prior.remoteCallId) {
      void hangupOpenAiRealtimeCall(prior.remoteCallId, { apiKey, fetchImpl: doFetch }).catch(() => {});
    }
  }

  // Register with remoteCallId: null so expiry settles daily minutes (capped at maxDurationMs,
  // enforced on the client timer) without hitting the Realtime-only /hangup URL.
  const entry = registry.register({
    callId,
    remoteCallId: null,
    userId,
    threadId: input.threadId,
    mode: "live",
    startedAt: callStartedAt,
    maxDurationMs,
    onExpire: (expired) => {
      recordEndedLiveCall(expired, liveMinutesLimiter, nowFn(), maxDurationMs);
    },
  });
  getGptLiveEntryTagSet().add(entry);

  const quota = {
    ...limiter.getQuota(userId, callStartedAt),
    usedLiveMinutes: Math.round((liveCap.usedMs / 60_000) * 10) / 10,
    maxLiveMinutes: Math.round((liveCap.limitMs / 60_000) * 10) / 10,
  };

  return jsonNoStore({
    sdp: answerSdp,
    callId,
    ...(sessionId ? { sessionId } : {}),
    maxDurationMs,
    model: built.model,
    voice: built.voice,
    hasVideo: sdpHasVideoMedia(answerSdp),
    quota,
    isOrchestratorThread: Boolean(liveContext.isOrchestratorThread),
  });
}

/** Full DELETE /api/voice/live/session handler to settle elapsed GPT-Live minutes on disconnect. */
export async function handleVoiceLiveSessionDelete(
  request: Request,
  deps: VoiceLiveRouteDeps,
): Promise<Response> {
  if (!deps.isVoiceEnabled()) return jsonNoStore({ error: "Not found" }, 404);
  const session = await deps.getSession(request);
  if (!session) return jsonNoStore({ error: "Not authenticated" }, 401);

  let requestedCallId: string | null = null;
  try {
    const url = new URL(request.url);
    const fromQuery = url.searchParams.get("callId")?.trim() || null;
    if (fromQuery) requestedCallId = fromQuery;
  } catch {
    // Ignore non-standard request URLs in tests.
  }

  if (!requestedCallId) {
    let rawText = "";
    try {
      rawText = await readBoundedRealtimeBody(request, VOICE_LIVE_DELETE_MAX_BODY_BYTES);
    } catch (err) {
      if (err instanceof VoiceRealtimeError) return jsonNoStore({ error: err.message }, err.status);
      return jsonNoStore({ error: "Could not read request body." }, 400);
    }
    if (rawText.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return jsonNoStore({ error: "Expected a JSON request body." }, 400);
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rawId = (parsed as Record<string, unknown>).callId;
        if (rawId !== undefined && rawId !== null) {
          if (typeof rawId !== "string" || !rawId.trim()) {
            return jsonNoStore({ error: "Invalid callId." }, 400);
          }
          requestedCallId = rawId.trim();
        }
      }
    }
  }

  if (requestedCallId && !SAFE_CALL_ID_RE.test(requestedCallId)) {
    return jsonNoStore({ error: "Invalid callId." }, 400);
  }

  const registry = deps.callRegistry ?? getSharedVoiceRealtimeRegistry();
  const liveMinutesLimiter =
    deps.liveMinutesLimiter ?? getSharedVoiceLiveMinutesLimiter(deps.config.liveDailyMinutes);
  const gptLiveTags = getGptLiveEntryTagSet();
  const nowMs = (deps.now ?? Date.now)();

  if (requestedCallId) {
    const existing = registry.get(requestedCallId);
    // Only remove entries created by GPT-Live so Realtime entries are never dropped without upstream hangup.
    if (!existing || existing.userId !== session.userId || !gptLiveTags.has(existing)) {
      return jsonNoStore({ ok: true, hungUp: false });
    }
    registry.remove(requestedCallId);
    recordEndedLiveCall(existing, liveMinutesLimiter, nowMs);
    return jsonNoStore({ ok: true, hungUp: true });
  }

  const activeGptLive = registry
    .getByUser(session.userId)
    .filter((entry) => gptLiveTags.has(entry));
  for (const entry of activeGptLive) {
    registry.remove(entry.callId);
    recordEndedLiveCall(entry, liveMinutesLimiter, nowMs);
  }
  return jsonNoStore({ ok: true, hungUp: activeGptLive.length > 0 });
}
