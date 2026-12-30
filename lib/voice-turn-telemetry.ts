/**
 * Pure voice turn telemetry schema, fail-open Smart Turn v3.2 shadow scorer client,
 * metrics aggregator, and bounded server route handler helper.
 *
 * Zero React/DOM dependencies; stores no raw audio blobs or transcript text by default.
 */

import { LIVE_CADENCE_SILENCE_MS, VOICE_CADENCE_SILENCE_MS, type VoiceCadence } from "./voice";

export type VoiceTurnTelemetryMode = "dictate" | "live";

export type VoiceTurnTelemetryCadence = "fast" | "normal" | "thoughtful" | "manual";

export type VoiceTurnTelemetryVerdict =
  | "accepted"
  | "dropped_noise"
  | "dropped_echo"
  | "dropped_wake"
  | "barge_in"
  | "false_cutoff";

export type VoiceTurnTelemetryRecord = {
  ts: number;
  mode: VoiceTurnTelemetryMode;
  cadence: VoiceTurnTelemetryCadence;
  ambientMode: boolean;
  speechDurationMs: number;
  silenceDurationMs: number;
  avgLogprob: number | null;
  rmsPeak: number;
  noiseFloor: number;
  bargeInTriggered: boolean;
  wakeWordMatched: boolean;
  verdict: VoiceTurnTelemetryVerdict;
  transcriptChars: number;
  wordCount: number;
  bargeInLatencyMs?: number;
  smartTurnProb?: number;
  smartTurnComplete?: boolean;
  smartTurnLatencyMs?: number;
};

export const DEFAULT_SMART_TURN_TIMEOUT_MS = 400;
export const MIN_SMART_TURN_TIMEOUT_MS = 50;
export const MAX_SMART_TURN_TIMEOUT_MS = 5_000;
export const SERVER_MAX_SMART_TURN_TIMEOUT_MS = 1_500;
export const SMART_TURN_COMPLETE_THRESHOLD = 0.5;
export const SMART_TURN_MAX_RESPONSE_BYTES = 16 * 1024;
export const SHADOW_TURN_MAX_BODY_BYTES = 512 * 1024;
export const SHADOW_TURN_MIN_SAMPLE_RATE = 8_000;
export const SHADOW_TURN_MAX_SAMPLE_RATE = 48_000;
export const SHADOW_TURN_MAX_AUDIO_BASE64_CHARS = 480 * 1024;

function mapCadenceTable(
  source: Record<VoiceCadence, number | null>,
): Record<VoiceTurnTelemetryCadence, number | null> {
  return {
    fast: source.quick,
    normal: source.normal,
    thoughtful: source.thoughtful,
    manual: source.manual,
  };
}

/** Mode-aware silence-duration thresholds derived directly from `lib/voice.ts`. */
export const TELEMETRY_CADENCE_SILENCE_MS_BY_MODE: Record<
  VoiceTurnTelemetryMode,
  Record<VoiceTurnTelemetryCadence, number | null>
> = {
  dictate: mapCadenceTable(VOICE_CADENCE_SILENCE_MS),
  live: mapCadenceTable(LIVE_CADENCE_SILENCE_MS),
};

const VALID_MODES = new Set<string>(["dictate", "live"]);
const VALID_CADENCES = new Set<string>(["fast", "normal", "thoughtful", "manual"]);
const VALID_VERDICTS = new Set<string>([
  "accepted",
  "dropped_noise",
  "dropped_echo",
  "dropped_wake",
  "barge_in",
  "false_cutoff",
]);
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** Map app `VoiceCadence` values (including `"quick"`) onto telemetry cadence names. */
export function normalizeTelemetryCadence(cadence: string): VoiceTurnTelemetryCadence {
  if (cadence === "quick" || cadence === "fast") return "fast";
  if (cadence === "thoughtful") return "thoughtful";
  if (cadence === "manual") return "manual";
  return "normal";
}

function isFiniteNonNegative(val: unknown): val is number {
  return typeof val === "number" && Number.isFinite(val) && val >= 0;
}

/** Validate an unknown value as a safe, anonymized `VoiceTurnTelemetryRecord`. */
export function isVoiceTurnTelemetryRecord(value: unknown): value is VoiceTurnTelemetryRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (!isFiniteNonNegative(r.ts)) return false;
  if (typeof r.mode !== "string" || !VALID_MODES.has(r.mode)) return false;
  if (typeof r.cadence !== "string" || !VALID_CADENCES.has(r.cadence)) return false;
  if (typeof r.ambientMode !== "boolean") return false;
  if (!isFiniteNonNegative(r.speechDurationMs)) return false;
  if (!isFiniteNonNegative(r.silenceDurationMs)) return false;
  if (r.avgLogprob !== null && (typeof r.avgLogprob !== "number" || !Number.isFinite(r.avgLogprob))) {
    return false;
  }
  if (!isFiniteNonNegative(r.rmsPeak)) return false;
  if (!isFiniteNonNegative(r.noiseFloor)) return false;
  if (typeof r.bargeInTriggered !== "boolean") return false;
  if (typeof r.wakeWordMatched !== "boolean") return false;
  if (typeof r.verdict !== "string" || !VALID_VERDICTS.has(r.verdict)) return false;
  if (!isFiniteNonNegative(r.transcriptChars) || !Number.isInteger(r.transcriptChars)) return false;
  if (!isFiniteNonNegative(r.wordCount) || !Number.isInteger(r.wordCount)) return false;

  if (r.bargeInLatencyMs !== undefined && !isFiniteNonNegative(r.bargeInLatencyMs)) return false;
  if (
    r.smartTurnProb !== undefined &&
    (typeof r.smartTurnProb !== "number" || !Number.isFinite(r.smartTurnProb) || r.smartTurnProb < 0 || r.smartTurnProb > 1)
  ) {
    return false;
  }
  if (r.smartTurnComplete !== undefined && typeof r.smartTurnComplete !== "boolean") return false;
  if (r.smartTurnLatencyMs !== undefined && !isFiniteNonNegative(r.smartTurnLatencyMs)) return false;
  return true;
}

/** Serialize one anonymized telemetry record to a single JSONL line (strips unknown extra fields). */
export function serializeTelemetryRecord(record: VoiceTurnTelemetryRecord): string {
  const clean: VoiceTurnTelemetryRecord = {
    ts: record.ts,
    mode: record.mode,
    cadence: record.cadence,
    ambientMode: record.ambientMode,
    speechDurationMs: record.speechDurationMs,
    silenceDurationMs: record.silenceDurationMs,
    avgLogprob: record.avgLogprob,
    rmsPeak: record.rmsPeak,
    noiseFloor: record.noiseFloor,
    bargeInTriggered: record.bargeInTriggered,
    wakeWordMatched: record.wakeWordMatched,
    verdict: record.verdict,
    transcriptChars: record.transcriptChars,
    wordCount: record.wordCount,
  };
  if (record.bargeInLatencyMs !== undefined) clean.bargeInLatencyMs = record.bargeInLatencyMs;
  if (record.smartTurnProb !== undefined) clean.smartTurnProb = record.smartTurnProb;
  if (record.smartTurnComplete !== undefined) clean.smartTurnComplete = record.smartTurnComplete;
  if (record.smartTurnLatencyMs !== undefined) clean.smartTurnLatencyMs = record.smartTurnLatencyMs;
  return JSON.stringify(clean);
}

/** Parse JSONL telemetry lines, collecting valid records and per-line parse/validation errors. */
export function parseTelemetryJsonl(text: string): {
  records: VoiceTurnTelemetryRecord[];
  errors: Array<{ line: number; error: string }>;
} {
  const records: VoiceTurnTelemetryRecord[] = [];
  const errors: Array<{ line: number; error: string }> = [];
  const lines = String(text || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isVoiceTurnTelemetryRecord(parsed)) {
        errors.push({ line: i + 1, error: "Invalid VoiceTurnTelemetryRecord shape" });
        continue;
      }
      records.push(parsed);
    } catch {
      errors.push({ line: i + 1, error: "Malformed JSON" });
    }
  }
  return { records, errors };
}

export type SmartTurnShadowInput = {
  /** Overrides `process.env.VOICE_SMART_TURN_URL`; empty/unset skips scoring cleanly. */
  url?: string;
  audioPcm16Base64: string;
  sampleRate: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
};

export type SmartTurnShadowResult =
  | { configured: false; ok: false; skipped: true; reason: "unconfigured" }
  | {
      configured: true;
      ok: true;
      probability: number;
      isComplete: boolean;
      latencyMs: number;
    }
  | {
      configured: true;
      ok: false;
      reason:
        | "invalid_url"
        | "invalid_input"
        | "timeout"
        | "http_error"
        | "network_error"
        | "invalid_response";
      status?: number;
      latencyMs: number;
    };

/** Accept only http(s) URLs without embedded credentials for Smart Turn shadow calls. */
export function isSafeSmartTurnUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

function normalizeSmartTurnPayload(data: unknown): { probability: number; isComplete: boolean } | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const obj = data as Record<string, unknown>;
  const prob = obj.probability;
  if (typeof prob !== "number" || !Number.isFinite(prob) || prob < 0 || prob > 1) {
    return null;
  }
  let isComplete: boolean;
  if (obj.is_complete !== undefined) {
    if (typeof obj.is_complete !== "boolean") return null;
    isComplete = obj.is_complete;
  } else if (obj.complete !== undefined) {
    if (typeof obj.complete !== "boolean") return null;
    isComplete = obj.complete;
  } else {
    isComplete = prob >= SMART_TURN_COMPLETE_THRESHOLD;
  }
  return { probability: prob, isComplete };
}

function isValidPcmBase64(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const clean = raw.trim();
  if (!clean || clean.length > SHADOW_TURN_MAX_AUDIO_BASE64_CHARS) return false;
  if (clean.length % 4 !== 0) return false;
  return BASE64_RE.test(clean);
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(res.headers.get("content-length") || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    return null;
  }
  if (!res.body) {
    const text = await res.text();
    return Buffer.byteLength(text, "utf8") <= maxBytes ? text : null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * Optional, strictly fail-open HTTP client for a Smart Turn v3.2 endpoint.
 * Never throws; returns `{ configured: false, ok: false, skipped: true, reason: "unconfigured" }`
 * when `url` and `VOICE_SMART_TURN_URL` are unset.
 */
export async function scoreSmartTurnShadow(
  input: SmartTurnShadowInput,
): Promise<SmartTurnShadowResult> {
  const rawUrl = (input.url !== undefined ? input.url : process.env.VOICE_SMART_TURN_URL ?? "").trim();
  if (!rawUrl) {
    return { configured: false, ok: false, skipped: true, reason: "unconfigured" };
  }

  const now = input.nowMs ?? (() => Date.now());
  const startedAt = now();
  const elapsed = () => Math.max(0, Math.round(now() - startedAt));

  if (!isSafeSmartTurnUrl(rawUrl)) {
    return { configured: true, ok: false, reason: "invalid_url", latencyMs: elapsed() };
  }

  if (
    !isValidPcmBase64(input.audioPcm16Base64) ||
    typeof input.sampleRate !== "number" ||
    !Number.isInteger(input.sampleRate) ||
    input.sampleRate < SHADOW_TURN_MIN_SAMPLE_RATE ||
    input.sampleRate > SHADOW_TURN_MAX_SAMPLE_RATE
  ) {
    return { configured: true, ok: false, reason: "invalid_input", latencyMs: elapsed() };
  }

  const rawTimeout =
    typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
      ? input.timeoutMs
      : DEFAULT_SMART_TURN_TIMEOUT_MS;
  const timeoutMs = Math.min(MAX_SMART_TURN_TIMEOUT_MS, Math.max(MIN_SMART_TURN_TIMEOUT_MS, Math.round(rawTimeout)));

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const fetchImpl = input.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(rawUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      redirect: "error",
      body: JSON.stringify({
        audio_pcm16_base64: input.audioPcm16Base64.trim(),
        sample_rate: input.sampleRate,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        configured: true,
        ok: false,
        reason: "http_error",
        status: res.status,
        latencyMs: elapsed(),
      };
    }
    const rawBody = await readBoundedResponseText(res, SMART_TURN_MAX_RESPONSE_BYTES);
    if (rawBody === null) {
      return { configured: true, ok: false, reason: "invalid_response", latencyMs: elapsed() };
    }
    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return { configured: true, ok: false, reason: "invalid_response", latencyMs: elapsed() };
    }
    const normalized = normalizeSmartTurnPayload(body);
    if (!normalized) {
      return { configured: true, ok: false, reason: "invalid_response", latencyMs: elapsed() };
    }
    return {
      configured: true,
      ok: true,
      probability: normalized.probability,
      isComplete: normalized.isComplete,
      latencyMs: elapsed(),
    };
  } catch (err) {
    const isAbort =
      timedOut ||
      (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"));
    return {
      configured: true,
      ok: false,
      reason: isAbort ? "timeout" : "network_error",
      latencyMs: elapsed(),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Nearest-rank percentile over a list of finite numbers, or null if empty. */
export function percentile(values: ReadonlyArray<number>, p: number): number | null {
  const clean = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (clean.length === 0) return null;
  const clampedP = Math.min(100, Math.max(0, p));
  const idx = Math.max(0, Math.min(clean.length - 1, Math.ceil((clampedP / 100) * clean.length) - 1));
  return clean[idx];
}

function roundRatio(num: number, den: number): number | null {
  if (den <= 0) return null;
  return Math.round((num / den) * 10_000) / 10_000;
}

export type TurnGroundTruthLabel = "accept" | "drop" | "barge_in";

export type TurnMetricsSummary = {
  total: number;
  verdictCounts: Record<VoiceTurnTelemetryVerdict, number>;
  acceptedRate: number | null;
  noiseDropRate: number | null;
  echoDropRate: number | null;
  wakeDropRate: number | null;
  droppedRate: number | null;
  falseCutoffRate: number | null;
  precision: number | null;
  recall: number | null;
  labeled: boolean;
  bargeIn: {
    count: number;
    latencyP50Ms: number | null;
    latencyP95Ms: number | null;
  };
  smartTurn: {
    scoredCount: number;
    comparedCount: number;
    agreementCount: number;
    agreementRate: number | null;
    disagreementCount: number;
    smartTurnEarlierCount: number;
    smartTurnLaterCount: number;
    avgLatencyMs: number | null;
    p95LatencyMs: number | null;
  };
};

/**
 * Aggregate anonymized voice telemetry records into quality, drop, latency,
 * and Smart Turn vs. mode-specific silence-cadence agreement metrics.
 *
 * When `opts.groundTruthLabels` is omitted, `precision` and `recall` are `null`
 * (only `falseCutoffRate` is computed from verdicts). Passing a label array whose
 * length does not match `records.length` throws a `RangeError`.
 * When `opts.smartTurnThreshold` is explicitly supplied, `smartTurnProb >= threshold`
 * takes precedence over `smartTurnComplete` whenever `smartTurnProb` is present.
 */
export function evaluateTurnMetrics(
  records: ReadonlyArray<VoiceTurnTelemetryRecord>,
  opts: {
    smartTurnThreshold?: number;
    groundTruthLabels?: ReadonlyArray<TurnGroundTruthLabel>;
    cadenceThresholdsMs?: Partial<Record<VoiceTurnTelemetryCadence, number | null>>;
  } = {},
): TurnMetricsSummary {
  if (opts.groundTruthLabels !== undefined && opts.groundTruthLabels.length !== records.length) {
    throw new RangeError(
      `groundTruthLabels length (${opts.groundTruthLabels.length}) must match records length (${records.length})`,
    );
  }

  const verdictCounts: Record<VoiceTurnTelemetryVerdict, number> = {
    accepted: 0,
    dropped_noise: 0,
    dropped_echo: 0,
    dropped_wake: 0,
    barge_in: 0,
    false_cutoff: 0,
  };

  const bargeInLatencies: number[] = [];
  const smartTurnLatencies: number[] = [];
  const hasExplicitThreshold = opts.smartTurnThreshold !== undefined;
  const smartTurnThreshold = opts.smartTurnThreshold ?? SMART_TURN_COMPLETE_THRESHOLD;

  let smartTurnScoredCount = 0;
  let comparedCount = 0;
  let agreementCount = 0;
  let smartTurnEarlierCount = 0;
  let smartTurnLaterCount = 0;

  let tp = 0;
  let fp = 0;
  let fn = 0;
  const hasLabels = opts.groundTruthLabels !== undefined;

  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    verdictCounts[r.verdict] += 1;

    if (r.bargeInTriggered && typeof r.bargeInLatencyMs === "number" && Number.isFinite(r.bargeInLatencyMs)) {
      bargeInLatencies.push(r.bargeInLatencyMs);
    }

    if (hasLabels) {
      const truth = opts.groundTruthLabels![i];
      const predPositive = r.verdict === "accepted" || r.verdict === "barge_in";
      const truthPositive = truth === "accept" || truth === "barge_in";
      if (predPositive && truthPositive) tp += 1;
      else if (predPositive && !truthPositive) fp += 1;
      else if (!predPositive && truthPositive) fn += 1;
    }

    const hasSmartComplete = typeof r.smartTurnComplete === "boolean";
    const hasSmartProb = typeof r.smartTurnProb === "number" && Number.isFinite(r.smartTurnProb);
    if (hasSmartComplete || hasSmartProb) {
      smartTurnScoredCount += 1;
      if (typeof r.smartTurnLatencyMs === "number" && Number.isFinite(r.smartTurnLatencyMs)) {
        smartTurnLatencies.push(r.smartTurnLatencyMs);
      }
      const modeThresholds = TELEMETRY_CADENCE_SILENCE_MS_BY_MODE[r.mode];
      const cadenceThreshold =
        opts.cadenceThresholdsMs && Object.prototype.hasOwnProperty.call(opts.cadenceThresholdsMs, r.cadence)
          ? opts.cadenceThresholdsMs[r.cadence]
          : modeThresholds[r.cadence];
      if (typeof cadenceThreshold === "number") {
        comparedCount += 1;
        const smartComplete =
          hasExplicitThreshold && hasSmartProb
            ? r.smartTurnProb! >= smartTurnThreshold
            : hasSmartComplete
              ? r.smartTurnComplete!
              : r.smartTurnProb! >= smartTurnThreshold;
        const cadenceComplete = r.silenceDurationMs >= cadenceThreshold;
        if (smartComplete === cadenceComplete) {
          agreementCount += 1;
        } else if (smartComplete && !cadenceComplete) {
          smartTurnEarlierCount += 1;
        } else {
          smartTurnLaterCount += 1;
        }
      }
    }
  }

  const total = records.length;
  const droppedTotal =
    verdictCounts.dropped_noise + verdictCounts.dropped_echo + verdictCounts.dropped_wake;
  const completedPlusCutoff = verdictCounts.accepted + verdictCounts.false_cutoff;

  const avgSmartTurnLatency =
    smartTurnLatencies.length > 0
      ? Math.round((smartTurnLatencies.reduce((a, b) => a + b, 0) / smartTurnLatencies.length) * 100) / 100
      : null;

  return {
    total,
    verdictCounts,
    acceptedRate: roundRatio(verdictCounts.accepted, total),
    noiseDropRate: roundRatio(verdictCounts.dropped_noise, total),
    echoDropRate: roundRatio(verdictCounts.dropped_echo, total),
    wakeDropRate: roundRatio(verdictCounts.dropped_wake, total),
    droppedRate: roundRatio(droppedTotal, total),
    falseCutoffRate: roundRatio(verdictCounts.false_cutoff, completedPlusCutoff),
    precision: hasLabels ? roundRatio(tp, tp + fp) : null,
    recall: hasLabels ? roundRatio(tp, tp + fn) : null,
    labeled: hasLabels,
    bargeIn: {
      count: verdictCounts.barge_in,
      latencyP50Ms: percentile(bargeInLatencies, 50),
      latencyP95Ms: percentile(bargeInLatencies, 95),
    },
    smartTurn: {
      scoredCount: smartTurnScoredCount,
      comparedCount,
      agreementCount,
      agreementRate: roundRatio(agreementCount, comparedCount),
      disagreementCount: comparedCount - agreementCount,
      smartTurnEarlierCount,
      smartTurnLaterCount,
      avgLatencyMs: avgSmartTurnLatency,
      p95LatencyMs: percentile(smartTurnLatencies, 95),
    },
  };
}

export type ShadowTurnRouteDeps = {
  isVoiceEnabled: () => boolean;
  getSession: (request: Request) => Promise<{ userId: number } | null>;
  smartTurnUrl?: string;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
};

function noStoreJson(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

async function readBoundedText(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; status: number; error: string }> {
  const declared = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, status: 413, error: "Request body is too large." };
  }
  if (!request.body) {
    const text = await request.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      return { ok: false, status: 413, error: "Request body is too large." };
    }
    return { ok: true, text };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return { ok: false, status: 413, error: "Request body is too large." };
    }
    chunks.push(value);
  }
  return { ok: true, text: Buffer.concat(chunks, total).toString("utf8") };
}

/**
 * Shared handler for POST /api/voice/shadow-turn.
 * Gates on `chat.voice` (404), authenticated session (401), and bounded payload (413).
 * Returns `{ configured: false }` with HTTP 200 when `VOICE_SMART_TURN_URL` is unset.
 */
export async function handleShadowTurnPost(
  request: Request,
  deps: ShadowTurnRouteDeps,
): Promise<Response> {
  if (!deps.isVoiceEnabled()) {
    return noStoreJson({ error: "Voice mode is disabled." }, 404);
  }
  const session = await deps.getSession(request);
  if (!session) {
    return noStoreJson({ error: "Not authenticated." }, 401);
  }

  const bodyResult = await readBoundedText(request, SHADOW_TURN_MAX_BODY_BYTES);
  if (!bodyResult.ok) {
    return noStoreJson({ error: bodyResult.error }, bodyResult.status);
  }

  const smartTurnUrl = (
    deps.smartTurnUrl !== undefined ? deps.smartTurnUrl : process.env.VOICE_SMART_TURN_URL ?? ""
  ).trim();
  if (!smartTurnUrl) {
    return noStoreJson({ configured: false }, 200);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyResult.text);
  } catch {
    return noStoreJson({ error: "Invalid JSON body." }, 400);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return noStoreJson({ error: "Expected a JSON object." }, 400);
  }
  const obj = parsed as Record<string, unknown>;
  if (!isValidPcmBase64(obj.audioPcm16Base64)) {
    return noStoreJson({ error: "Missing or invalid audioPcm16Base64." }, 400);
  }
  if (
    typeof obj.sampleRate !== "number" ||
    !Number.isInteger(obj.sampleRate) ||
    obj.sampleRate < SHADOW_TURN_MIN_SAMPLE_RATE ||
    obj.sampleRate > SHADOW_TURN_MAX_SAMPLE_RATE
  ) {
    return noStoreJson(
      { error: `sampleRate must be an integer between ${SHADOW_TURN_MIN_SAMPLE_RATE} and ${SHADOW_TURN_MAX_SAMPLE_RATE}.` },
      400,
    );
  }
  const requestedTimeout =
    typeof obj.timeoutMs === "number" && Number.isFinite(obj.timeoutMs)
      ? Math.min(SERVER_MAX_SMART_TURN_TIMEOUT_MS, obj.timeoutMs)
      : undefined;

  const result = await scoreSmartTurnShadow({
    url: smartTurnUrl,
    audioPcm16Base64: obj.audioPcm16Base64,
    sampleRate: obj.sampleRate,
    timeoutMs: requestedTimeout,
    fetchImpl: deps.fetchImpl,
    nowMs: deps.nowMs,
  });
  return noStoreJson(result, 200);
}
