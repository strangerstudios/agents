// Unit tests for POST /api/voice/shadow-turn handler (feature flag, auth,
// bounded payload, timeout cap, unconfigured feature-detect, and fail-open Smart Turn proxy).
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import type * as TelemetryModule from "../lib/voice-turn-telemetry";

register("./fixtures/tsx-loader.mjs", import.meta.url);

const tel: typeof TelemetryModule = await import("../lib/voice-turn-telemetry" + ".ts");

const VALID_PCM_B64 = Buffer.from(new Int16Array([0, 250, -250, 900]).buffer).toString("base64");

function makePost(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://127.0.0.1:3018/api/voice/shadow-turn", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

test("POST /api/voice/shadow-turn enforces chat.voice flag (404), auth (401), and Cache-Control: no-store", async () => {
  const r404 = await tel.handleShadowTurnPost(makePost({}), {
    isVoiceEnabled: () => false,
    getSession: async () => ({ userId: 1 }),
  });
  assert.equal(r404.status, 404);
  assert.equal(r404.headers.get("cache-control"), "no-store");

  const r401 = await tel.handleShadowTurnPost(makePost({}), {
    isVoiceEnabled: () => true,
    getSession: async () => null,
  });
  assert.equal(r401.status, 401);
  assert.equal(r401.headers.get("cache-control"), "no-store");
});

test("POST /api/voice/shadow-turn returns { configured: false } with HTTP 200 when VOICE_SMART_TURN_URL is unset", async () => {
  const res = await tel.handleShadowTurnPost(makePost({}), {
    isVoiceEnabled: () => true,
    getSession: async () => ({ userId: 1 }),
    smartTurnUrl: "",
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(await res.json(), { configured: false });
});

test("POST /api/voice/shadow-turn enforces bounded payload (413) and input validation (400)", async () => {
  const huge = "x".repeat(tel.SHADOW_TURN_MAX_BODY_BYTES + 10);
  const r413 = await tel.handleShadowTurnPost(makePost(huge), {
    isVoiceEnabled: () => true,
    getSession: async () => ({ userId: 1 }),
    smartTurnUrl: "http://127.0.0.1:8080/predict",
  });
  assert.equal(r413.status, 413);

  const rBadJson = await tel.handleShadowTurnPost(makePost("{bad"), {
    isVoiceEnabled: () => true,
    getSession: async () => ({ userId: 1 }),
    smartTurnUrl: "http://127.0.0.1:8080/predict",
  });
  assert.equal(rBadJson.status, 400);

  const rBadAudio = await tel.handleShadowTurnPost(
    makePost({ audioPcm16Base64: "***", sampleRate: 16_000 }),
    {
      isVoiceEnabled: () => true,
      getSession: async () => ({ userId: 1 }),
      smartTurnUrl: "http://127.0.0.1:8080/predict",
    },
  );
  assert.equal(rBadAudio.status, 400);

  const rBadRate = await tel.handleShadowTurnPost(
    makePost({ audioPcm16Base64: VALID_PCM_B64, sampleRate: 1_000 }),
    {
      isVoiceEnabled: () => true,
      getSession: async () => ({ userId: 1 }),
      smartTurnUrl: "http://127.0.0.1:8080/predict",
    },
  );
  assert.equal(rBadRate.status, 400);
});

test("POST /api/voice/shadow-turn scores via configured Smart Turn URL, caps server timeout, and fails open without leaking URL", async () => {
  const okRes = await tel.handleShadowTurnPost(
    makePost({ audioPcm16Base64: VALID_PCM_B64, sampleRate: 16_000, timeoutMs: 250 }),
    {
      isVoiceEnabled: () => true,
      getSession: async () => ({ userId: 1 }),
      smartTurnUrl: "http://127.0.0.1:8080/internal-secret-path",
      fetchImpl: (async () => Response.json({ probability: 0.93, is_complete: true })) as typeof fetch,
    },
  );
  assert.equal(okRes.status, 200);
  const okJson = (await okRes.json()) as Record<string, unknown>;
  assert.equal(okJson.configured, true);
  assert.equal(okJson.ok, true);
  assert.equal(okJson.probability, 0.93);
  assert.equal(okJson.isComplete, true);
  assert.ok(!JSON.stringify(okJson).includes("internal-secret-path"));

  const started = Date.now();
  const cappedRes = await tel.handleShadowTurnPost(
    makePost({ audioPcm16Base64: VALID_PCM_B64, sampleRate: 16_000, timeoutMs: 99_999 }),
    {
      isVoiceEnabled: () => true,
      getSession: async () => ({ userId: 1 }),
      smartTurnUrl: "http://127.0.0.1:8080/internal-secret-path",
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
    },
  );
  const elapsed = Date.now() - started;
  const cappedJson = (await cappedRes.json()) as Record<string, unknown>;
  assert.equal(cappedJson.ok, false);
  assert.equal(cappedJson.reason, "timeout");
  assert.ok(elapsed < 2_500, `expected server timeout cap <= 1500ms, took ${elapsed}ms`);

  const failRes = await tel.handleShadowTurnPost(
    makePost({ audioPcm16Base64: VALID_PCM_B64, sampleRate: 16_000 }),
    {
      isVoiceEnabled: () => true,
      getSession: async () => ({ userId: 1 }),
      smartTurnUrl: "http://127.0.0.1:8080/internal-secret-path",
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED http://127.0.0.1:8080/internal-secret-path");
      }) as typeof fetch,
    },
  );
  assert.equal(failRes.status, 200);
  const failText = await failRes.text();
  assert.ok(!failText.includes("internal-secret-path"));
  const failJson = JSON.parse(failText) as Record<string, unknown>;
  assert.equal(failJson.configured, true);
  assert.equal(failJson.ok, false);
  assert.equal(failJson.reason, "network_error");
});
