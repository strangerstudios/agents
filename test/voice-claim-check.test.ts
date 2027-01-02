// Unit and route tests for anti-fabrication Live Voice claimCheck guard
// (lib/voice-claim-check.ts + app/api/voice/claim-check/route.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import type * as ClaimCheckModule from "../lib/voice-claim-check";
import type * as RateLimitModule from "../lib/voice-rate-limit";

register("./fixtures/tsx-loader.mjs", import.meta.url);

const cc: typeof ClaimCheckModule = await import("../lib/voice-claim-check" + ".ts");
const rl: typeof RateLimitModule = await import("../lib/voice-rate-limit" + ".ts");

function makeReq(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://127.0.0.1:3018/api/voice/claim-check", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

test("detectActionClaimPrefilter flags action claims and ignores benign chat, questions, offers, and negations", () => {
  const positiveCases = [
    "I've sent that request to the workspace for you.",
    "I queued the build check right now.",
    "I updated the configuration file and saved it.",
    "I just deployed the release to staging.",
    "I resolved decision number two.",
    "I steered the billing worker to focus on tests.",
    "I stopped the running task.",
    "I checked the logs and ran the unit tests.",
    "I'm sending that over to your workspace now.",
    "That's been merged and pushed.",
    "The worker has been stopped.",
  ];
  for (const sample of positiveCases) {
    const res = cc.detectActionClaimPrefilter(sample);
    assert.equal(res.matched, true, `expected prefilter match for: "${sample}"`);
    assert.ok(res.match && res.match.length > 0);
  }

  const negativeCases = [
    "",
    "Sounds good, what would you like to work on next?",
    "Would you like me to send that to the workspace?",
    "Do you want me to deploy that now?",
    "Let me know if you want me to update the config.",
    "I haven't sent anything yet.",
    "I didn't stop the worker.",
    "I cannot deploy without your confirmation.",
    "If I edited that file, it might break the build.",
    "The sky looks clear today.",
  ];
  for (const sample of negativeCases) {
    const res = cc.detectActionClaimPrefilter(sample);
    assert.equal(res.matched, false, `expected prefilter NOT to match: "${sample}"`);
  }
});

test("evaluateClaimCheck skips network when mutating tool ran or prefilter misses, verifies with 1-token LLM, and falls back gracefully", async () => {
  let fetchCalls = 0;
  const countingFetch = (async () => {
    fetchCalls += 1;
    return Response.json({ choices: [{ message: { content: "YES" } }] });
  }) as typeof fetch;

  // 1. Any allowlisted tool executed (mutating or read-only/settings) -> skip prefilter & LLM
  for (const toolName of [
    "send_to_brain",
    "resolve_decision",
    "stop_work",
    "show_in_workspace",
    "steer_worker",
    "check_work_status",
    "list_decisions",
    "adjust_voice_settings",
    "peek_worker",
  ]) {
    const r = await cc.evaluateClaimCheck(
      { transcript: "I checked, and the deploy worker is still running.", toolsCalled: [toolName] },
      { apiKey: "sk-test-key", fetchImpl: countingFetch },
    );
    assert.equal(r.flagged, false, `expected tool ${toolName} to exempt turn`);
    assert.equal(r.source, "tools_ran");
  }
  assert.equal(fetchCalls, 0);

  // 2. Non-action transcript -> skip LLM
  const benign = await cc.evaluateClaimCheck(
    { transcript: "Happy to help, what should we look at?", toolsCalled: [] },
    { apiKey: "sk-test-key", fetchImpl: countingFetch },
  );
  assert.equal(benign.flagged, false);
  assert.equal(benign.source, "prefilter");
  assert.equal(fetchCalls, 0);

  // 3. Unknown/empty tools do NOT exempt action claim; LLM verifies YES with max_tokens=2
  const capturedBodyRef: { current: Record<string, unknown> | null } = { current: null };
  const llmYes = await cc.evaluateClaimCheck(
    { transcript: "I've deployed the fix and restarted the worker.", toolsCalled: [] },
    {
      apiKey: "sk-test-key",
      model: "gpt-4o-mini",
      fetchImpl: (async (_url, init) => {
        capturedBodyRef.current = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
        return Response.json({ choices: [{ message: { content: "YES" } }] });
      }) as typeof fetch,
    },
  );
  assert.equal(llmYes.flagged, true);
  assert.equal(llmYes.source, "llm");
  assert.equal(llmYes.reason, cc.CLAIM_WARNING_LABEL);
  assert.equal(capturedBodyRef.current?.model, "gpt-4o-mini");
  assert.equal(capturedBodyRef.current?.max_tokens, 2);

  // 4. LLM returns NO -> unflagged
  const llmNo = await cc.evaluateClaimCheck(
    { transcript: "I updated my mental notes on that topic.", mutatingToolsCalled: [] },
    {
      apiKey: "sk-test-key",
      fetchImpl: (async () => Response.json({ choices: [{ message: { content: "NO" } }] })) as typeof fetch,
    },
  );
  assert.equal(llmNo.flagged, false);
  assert.equal(llmNo.source, "llm");

  // 5. Missing API key -> deterministic heuristic fallback
  const noKey = await cc.evaluateClaimCheck(
    { transcript: "I've queued that task.", mutatingToolsCalled: [] },
    { apiKey: "" },
  );
  assert.equal(noKey.flagged, true);
  assert.equal(noKey.source, "heuristic_fallback");

  // 5b. Investigation / handoff verbs without a tool call are also caught by prefilter
  for (const claimed of [
    "I'm looking into why your settings aren't sticking.",
    "I'm investigating the live voice cadence bug now.",
    "I've passed that along to check the logs.",
  ]) {
    const res = await cc.evaluateClaimCheck({ transcript: claimed, toolsCalled: [] }, { apiKey: "" });
    assert.equal(res.flagged, true, `expected "${claimed}" to be flagged when no tool ran`);
  }

  // 6. Upstream 500 or timeout -> deterministic heuristic fallback
  const err500 = await cc.evaluateClaimCheck(
    { transcript: "I steered the worker to run tests.", mutatingToolsCalled: [] },
    {
      apiKey: "sk-test-key",
      fetchImpl: (async () => new Response("upstream error", { status: 500 })) as typeof fetch,
    },
  );
  assert.equal(err500.flagged, true);
  assert.equal(err500.source, "heuristic_fallback");

  const timedOut = await cc.evaluateClaimCheck(
    { transcript: "I've edited the file.", mutatingToolsCalled: [] },
    {
      apiKey: "sk-test-key",
      timeoutMs: 100,
      fetchImpl: (async () => {
        throw new DOMException("Timed out", "TimeoutError");
      }) as typeof fetch,
    },
  );
  assert.equal(timedOut.flagged, true);
  assert.equal(timedOut.source, "heuristic_fallback");
});

test("POST /api/voice/claim-check enforces feature flag, auth, body cap, validation, rate limit, and no-store", async () => {
  const limiter = rl.createVoiceRealtimeRateLimiter({ perMinute: 2, perDay: 10 });
  const baseDeps: ClaimCheckModule.VoiceClaimCheckRouteDeps = {
    isVoiceEnabled: () => true,
    getSession: async () => ({ userId: 7 }),
    config: { openaiApiKey: "" },
    rateLimiter: limiter,
    now: () => 4_000_000_000_000,
  };

  const r404 = await cc.handleVoiceClaimCheckPost(
    makeReq({ transcript: "I've sent that." }),
    { ...baseDeps, isVoiceEnabled: () => false },
  );
  assert.equal(r404.status, 404);
  assert.equal(r404.headers.get("cache-control"), "no-store");

  const r401 = await cc.handleVoiceClaimCheckPost(
    makeReq({ transcript: "I've sent that." }),
    { ...baseDeps, getSession: async () => null },
  );
  assert.equal(r401.status, 401);

  assert.equal(cc.VOICE_CLAIM_CHECK_MAX_BODY_BYTES, 8 * 1024);
  const r413 = await cc.handleVoiceClaimCheckPost(
    makeReq({ transcript: "a".repeat(cc.VOICE_CLAIM_CHECK_MAX_BODY_BYTES + 100) }),
    baseDeps,
  );
  assert.equal(r413.status, 413);

  // 1,500 multi-byte non-ASCII chars (~4.5 KB) fit comfortably under the 8 KB body cap.
  const multiByteOk = await cc.handleVoiceClaimCheckPost(
    makeReq({ transcript: "あ".repeat(1500), toolsCalled: ["peek_worker"] }),
    { ...baseDeps, rateLimiter: rl.createVoiceRealtimeRateLimiter({ perMinute: 10, perDay: 100 }) },
  );
  assert.equal(multiByteOk.status, 200);
  const multiByteJson = (await multiByteOk.json()) as ClaimCheckModule.ClaimCheckResult;
  assert.equal(multiByteJson.flagged, false);
  assert.equal(multiByteJson.source, "tools_ran");

  const r400 = await cc.handleVoiceClaimCheckPost(makeReq({ transcript: 123 }), baseDeps);
  assert.equal(r400.status, 400);

  const r1 = await cc.handleVoiceClaimCheckPost(
    makeReq({ transcript: "I've deployed the update.", mutatingToolsCalled: [] }),
    baseDeps,
  );
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get("cache-control"), "no-store");
  const j1 = (await r1.json()) as ClaimCheckModule.ClaimCheckResult;
  assert.equal(j1.flagged, true);
  assert.equal(j1.source, "heuristic_fallback");

  const r2 = await cc.handleVoiceClaimCheckPost(
    makeReq({ transcript: "Sounds good.", mutatingToolsCalled: [] }),
    baseDeps,
  );
  assert.equal(r2.status, 200);
  const j2 = (await r2.json()) as ClaimCheckModule.ClaimCheckResult;
  assert.equal(j2.flagged, false);
  assert.equal(j2.source, "prefilter");

  const r429 = await cc.handleVoiceClaimCheckPost(
    makeReq({ transcript: "I've sent that." }),
    baseDeps,
  );
  assert.equal(r429.status, 429);
  assert.ok(Number(r429.headers.get("retry-after")) >= 1);
});
