// Unit tests for lib/voice-turn-telemetry.ts: JSONL schema validation/serialization,
// fail-open Smart Turn v3.2 HTTP shadow scorer, hardening, and metrics aggregation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import type * as TelemetryModule from "../lib/voice-turn-telemetry";

register("./fixtures/tsx-loader.mjs", import.meta.url);

const tel: typeof TelemetryModule = await import("../lib/voice-turn-telemetry" + ".ts");

const VALID_PCM_B64 = Buffer.from(new Int16Array([0, 500, -500, 1200]).buffer).toString("base64");

function makeRecord(
  overrides: Partial<TelemetryModule.VoiceTurnTelemetryRecord> = {},
): TelemetryModule.VoiceTurnTelemetryRecord {
  return {
    ts: 1_735_000_000_000,
    mode: "live",
    cadence: "normal",
    ambientMode: false,
    speechDurationMs: 1_800,
    silenceDurationMs: 1_500,
    avgLogprob: -0.22,
    rmsPeak: 0.14,
    noiseFloor: 0.01,
    bargeInTriggered: false,
    wakeWordMatched: false,
    verdict: "accepted",
    transcriptChars: 32,
    wordCount: 6,
    ...overrides,
  };
}

test("serializeTelemetryRecord strips extra fields and parseTelemetryJsonl validates lines cleanly", () => {
  const dirty = {
    ...makeRecord({ smartTurnProb: 0.91, smartTurnComplete: true, smartTurnLatencyMs: 85 }),
    rawAudio: "SHOULD_NOT_BE_PERSISTED",
    transcript: "secret text",
  } as TelemetryModule.VoiceTurnTelemetryRecord;

  const line = tel.serializeTelemetryRecord(dirty);
  assert.ok(!line.includes("SHOULD_NOT_BE_PERSISTED"));
  assert.ok(!line.includes("secret text"));

  const parsed = tel.parseTelemetryJsonl(
    [
      "# comment line",
      line,
      "",
      "{not json",
      JSON.stringify({ ...makeRecord(), smartTurnProb: 1.5 }),
    ].join("\n"),
  );
  assert.equal(parsed.records.length, 1);
  assert.equal(parsed.records[0].smartTurnProb, 0.91);
  assert.equal(parsed.errors.length, 2);
  assert.equal(parsed.errors[0].line, 4);
  assert.equal(parsed.errors[1].line, 5);
});

test("normalizeTelemetryCadence maps quick to fast and preserves known cadences", () => {
  assert.equal(tel.normalizeTelemetryCadence("quick"), "fast");
  assert.equal(tel.normalizeTelemetryCadence("fast"), "fast");
  assert.equal(tel.normalizeTelemetryCadence("normal"), "normal");
  assert.equal(tel.normalizeTelemetryCadence("thoughtful"), "thoughtful");
  assert.equal(tel.normalizeTelemetryCadence("manual"), "manual");
  assert.equal(tel.normalizeTelemetryCadence("unknown"), "normal");
});

test("scoreSmartTurnShadow returns unconfigured no-op when VOICE_SMART_TURN_URL is unset", async () => {
  const prev = process.env.VOICE_SMART_TURN_URL;
  delete process.env.VOICE_SMART_TURN_URL;
  try {
    const res = await tel.scoreSmartTurnShadow({
      audioPcm16Base64: VALID_PCM_B64,
      sampleRate: 16_000,
    });
    assert.deepEqual(res, {
      configured: false,
      ok: false,
      skipped: true,
      reason: "unconfigured",
    });
  } finally {
    if (prev === undefined) delete process.env.VOICE_SMART_TURN_URL;
    else process.env.VOICE_SMART_TURN_URL = prev;
  }
});

test("scoreSmartTurnShadow accepts is_complete and complete shapes, sets redirect:error, and sends expected payload", async () => {
  let seenBody: Record<string, unknown> | null = null;
  let seenRedirect: RequestRedirect | undefined;
  let clock = 100;
  const r1 = await tel.scoreSmartTurnShadow({
    url: "http://127.0.0.1:8080/predict",
    audioPcm16Base64: VALID_PCM_B64,
    sampleRate: 16_000,
    nowMs: () => {
      clock += 25;
      return clock;
    },
    fetchImpl: (async (_url, init) => {
      seenRedirect = init?.redirect;
      seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ probability: 0.87, is_complete: true });
    }) as typeof fetch,
  });
  assert.equal(r1.configured, true);
  assert.equal(r1.ok, true);
  assert.equal(seenRedirect, "error");
  if (r1.ok) {
    assert.equal(r1.probability, 0.87);
    assert.equal(r1.isComplete, true);
    assert.equal(r1.latencyMs, 25);
  }
  assert.deepEqual(seenBody, {
    audio_pcm16_base64: VALID_PCM_B64,
    sample_rate: 16_000,
  });

  const r2 = await tel.scoreSmartTurnShadow({
    url: "https://example.com/turn",
    audioPcm16Base64: VALID_PCM_B64,
    sampleRate: 16_000,
    fetchImpl: (async () => Response.json({ probability: 0.22, complete: false })) as typeof fetch,
  });
  assert.equal(r2.ok, true);
  if (r2.ok) {
    assert.equal(r2.probability, 0.22);
    assert.equal(r2.isComplete, false);
  }
});

test("scoreSmartTurnShadow fails open on invalid URL, invalid input, HTTP error, oversized/bad response, network error, and timeout", async () => {
  const badUrl = await tel.scoreSmartTurnShadow({
    url: "file:///etc/passwd",
    audioPcm16Base64: VALID_PCM_B64,
    sampleRate: 16_000,
  });
  assert.equal(badUrl.ok, false);
  assert.equal(badUrl.reason, "invalid_url");

  const credUrl = await tel.scoreSmartTurnShadow({
    url: "http://user:pass@127.0.0.1:8080/predict",
    audioPcm16Base64: VALID_PCM_B64,
    sampleRate: 16_000,
  });
  assert.equal(credUrl.ok, false);
  assert.equal(credUrl.reason, "invalid_url");

  const badInput = await tel.scoreSmartTurnShadow({
    url: "http://127.0.0.1:8080/predict",
    audioPcm16Base64: "not-base64!!!",
    sampleRate: 16_000,
  });
  assert.equal(badInput.ok, false);
  assert.equal(badInput.reason, "invalid_input");

  const httpErr = await tel.scoreSmartTurnShadow({
    url: "http://127.0.0.1:8080/predict",
    audioPcm16Base64: VALID_PCM_B64,
    sampleRate: 16_000,
    fetchImpl: (async () => new Response("boom", { status: 503 })) as typeof fetch,
  });
  assert.equal(httpErr.ok, false);
  if (!httpErr.ok && httpErr.configured) {
    assert.equal(httpErr.reason, "http_error");
    assert.equal(httpErr.status, 503);
  }

  const oversized = await tel.scoreSmartTurnShadow({
    url: "http://127.0.0.1:8080/predict",
    audioPcm16Base64: VALID_PCM_B64,
    sampleRate: 16_000,
    fetchImpl: (async () =>
      new Response(JSON.stringify({ probability: 0.9, pad: "x".repeat(tel.SMART_TURN_MAX_RESPONSE_BYTES + 10) }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch,
  });
  assert.equal(oversized.ok, false);
  assert.equal(oversized.reason, "invalid_response");

  const badShape = await tel.scoreSmartTurnShadow({
    url: "http://127.0.0.1:8080/predict",
    audioPcm16Base64: VALID_PCM_B64,
    sampleRate: 16_000,
    fetchImpl: (async () => Response.json({ probability: 2.5, is_complete: "yes" })) as typeof fetch,
  });
  assert.equal(badShape.ok, false);
  assert.equal(badShape.reason, "invalid_response");

  const netErr = await tel.scoreSmartTurnShadow({
    url: "http://127.0.0.1:8080/predict",
    audioPcm16Base64: VALID_PCM_B64,
    sampleRate: 16_000,
    fetchImpl: (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch,
  });
  assert.equal(netErr.ok, false);
  assert.equal(netErr.reason, "network_error");

  const timeoutErr = await tel.scoreSmartTurnShadow({
    url: "http://127.0.0.1:8080/predict",
    audioPcm16Base64: VALID_PCM_B64,
    sampleRate: 16_000,
    timeoutMs: 50,
    fetchImpl: (async (_url, init) => {
      await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const e = new Error("aborted");
          e.name = "AbortError";
          reject(e);
        });
      });
      return Response.json({ probability: 0.9, is_complete: true });
    }) as typeof fetch,
  });
  assert.equal(timeoutErr.ok, false);
  assert.equal(timeoutErr.reason, "timeout");
});

test("evaluateTurnMetrics uses mode-specific cadence thresholds, explicit smartTurnThreshold precedence, and null precision/recall when unlabeled", () => {
  const records: TelemetryModule.VoiceTurnTelemetryRecord[] = [
    // live normal threshold = 1400ms; silence=1600 -> cadence=true, smart=true (agree)
    makeRecord({
      mode: "live",
      verdict: "accepted",
      cadence: "normal",
      silenceDurationMs: 1_600,
      smartTurnProb: 0.88,
      smartTurnComplete: true,
      smartTurnLatencyMs: 60,
    }),
    // dictate normal threshold = 2200ms (NOT 1400!); silence=1600 -> cadence=false, smart=true (earlier)
    makeRecord({
      mode: "dictate",
      verdict: "accepted",
      cadence: "normal",
      silenceDurationMs: 1_600,
      smartTurnProb: 0.79,
      smartTurnComplete: true,
      smartTurnLatencyMs: 80,
    }),
    // live thoughtful threshold = 2500ms; silence=2700 -> cadence=true, smart=false (later)
    makeRecord({
      mode: "live",
      verdict: "false_cutoff",
      cadence: "thoughtful",
      silenceDurationMs: 2_700,
      smartTurnComplete: false,
      smartTurnLatencyMs: 120,
    }),
    // manual cadence skipped from cadence comparison
    makeRecord({
      verdict: "dropped_noise",
      cadence: "manual",
      silenceDurationMs: 1_000,
      smartTurnComplete: false,
      smartTurnLatencyMs: 40,
    }),
    makeRecord({ verdict: "dropped_echo" }),
    makeRecord({ verdict: "dropped_wake", ambientMode: true }),
    makeRecord({ verdict: "barge_in", bargeInTriggered: true, bargeInLatencyMs: 360 }),
    makeRecord({ verdict: "barge_in", bargeInTriggered: true, bargeInLatencyMs: 410 }),
    makeRecord({ verdict: "barge_in", bargeInTriggered: true, bargeInLatencyMs: 520 }),
  ];

  const summary = tel.evaluateTurnMetrics(records);
  assert.equal(summary.total, 9);
  assert.equal(summary.labeled, false);
  assert.equal(summary.precision, null);
  assert.equal(summary.recall, null);
  assert.equal(summary.falseCutoffRate, 0.3333);
  assert.equal(summary.bargeIn.count, 3);
  assert.equal(summary.bargeIn.latencyP50Ms, 410);
  assert.equal(summary.bargeIn.latencyP95Ms, 520);
  assert.equal(summary.smartTurn.scoredCount, 4);
  assert.equal(summary.smartTurn.comparedCount, 3);
  assert.equal(summary.smartTurn.agreementCount, 1);
  assert.equal(summary.smartTurn.disagreementCount, 2);
  assert.equal(summary.smartTurn.smartTurnEarlierCount, 1);
  assert.equal(summary.smartTurn.smartTurnLaterCount, 1);
  assert.equal(summary.smartTurn.avgLatencyMs, 75);
  assert.equal(summary.smartTurn.p95LatencyMs, 120);

  // Explicit smartTurnThreshold overrides smartTurnComplete when smartTurnProb is present.
  const thresholdOverride = tel.evaluateTurnMetrics(
    [
      makeRecord({
        mode: "live",
        cadence: "normal",
        silenceDurationMs: 1_600, // cadence = true
        smartTurnProb: 0.65,
        smartTurnComplete: true,
      }),
    ],
    { smartTurnThreshold: 0.8 },
  );
  assert.equal(thresholdOverride.smartTurn.agreementCount, 0);
  assert.equal(thresholdOverride.smartTurn.smartTurnLaterCount, 1);

  // Explicit ground truth labels compute exact TP/FP/FN and mismatched length throws.
  const labeled = tel.evaluateTurnMetrics(
    [
      makeRecord({ verdict: "accepted" }),
      makeRecord({ verdict: "accepted" }),
      makeRecord({ verdict: "dropped_noise" }),
      makeRecord({ verdict: "dropped_noise" }),
    ],
    { groundTruthLabels: ["accept", "drop", "accept", "drop"] },
  );
  assert.equal(labeled.labeled, true);
  assert.equal(labeled.precision, 0.5);
  assert.equal(labeled.recall, 0.5);

  assert.throws(
    () => tel.evaluateTurnMetrics([makeRecord()], { groundTruthLabels: [] }),
    RangeError,
  );
});
