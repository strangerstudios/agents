// Unit tests for lib/voice-replay.ts and the starter golden fixture dataset.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import type * as VoiceReplayModule from "../lib/voice-replay";

register("./fixtures/tsx-loader.mjs", import.meta.url);

const replay: typeof VoiceReplayModule = await import("../lib/voice-replay" + ".ts");

test("golden voice-replay-gauntlet fixture passes 100% against production voice pipelines", () => {
  const raw = readFileSync("test/fixtures/voice-replay-gauntlet.jsonl", "utf8");
  const cases = replay.parseReplayFixtureJsonl(raw);
  assert.ok(cases.length >= 25, `expected >= 25 cases, got ${cases.length}`);

  const report = replay.runVoiceReplayGauntlet(cases, { thresholdPct: 100 });
  assert.equal(
    report.failed,
    0,
    `Expected 0 failures, got:\n${replay.formatGauntletSummaryTable(report)}`,
  );
  assert.equal(report.passRate, 100);
  assert.equal(report.meetsThreshold, true);
  assert.equal(report.falsePositives, 0);
  assert.equal(report.falseNegatives, 0);

  const table = replay.formatGauntletSummaryTable(report);
  assert.match(table, /Voice Replay Gauntlet Summary/);
  assert.match(table, /Pass rate: 100\.00%/);
});

test("barge_in replay steps every 50ms over frames <= tickMs", () => {
  // (a) Sustained speech followed by silence must barge at ~1350ms, not drop_noise at 2000ms.
  const sustainedThenSilence = replay.replayVoiceTurn({
    id: "barge-sustained-then-silence-reg",
    kind: "barge_in",
    transcript: "",
    expectedAction: "barge_in",
    speechStartedAtMs: 1_000,
    preSpeechFloor: 0.01,
    rmsSamples: [
      { t: 750, rms: 0.05 },
      { t: 850, rms: 0.06 },
      { t: 950, rms: 0.07 },
      { t: 1_050, rms: 0.068 },
      { t: 1_150, rms: 0.072 },
      { t: 1_250, rms: 0.065 },
      { t: 1_350, rms: 0.06 },
      { t: 1_450, rms: 0.005 },
      { t: 1_650, rms: 0.005 },
      { t: 1_850, rms: 0.005 },
      { t: 2_000, rms: 0.005 },
    ],
  });
  assert.equal(sustainedThenSilence.passed, true, sustainedThenSilence.detail);
  assert.equal(sustainedThenSilence.actualAction, "barge_in");
  assert.match(sustainedThenSilence.detail, /at=1350ms/);

  // (b) Trace > 4s with an early barge must return barge_in before maxWatchMs triggers "stop".
  const longTraceEarlyBarge = replay.replayVoiceTurn({
    id: "barge-long-trace-early",
    kind: "barge_in",
    transcript: "",
    expectedAction: "barge_in",
    speechStartedAtMs: 1_000,
    preSpeechFloor: 0.01,
    rmsSamples: [
      { t: 750, rms: 0.05 },
      { t: 850, rms: 0.06 },
      { t: 950, rms: 0.07 },
      { t: 1_050, rms: 0.068 },
      { t: 1_150, rms: 0.072 },
      { t: 1_250, rms: 0.065 },
      { t: 1_350, rms: 0.06 },
      { t: 6_000, rms: 0.002 },
    ],
  });
  assert.equal(longTraceEarlyBarge.passed, true, longTraceEarlyBarge.detail);
  assert.equal(longTraceEarlyBarge.actualAction, "barge_in");

  // (c) Loud frames only AFTER nowMs must NOT barge early.
  const futureLoudOnly = replay.replayVoiceTurn({
    id: "barge-future-loud-only",
    kind: "barge_in",
    transcript: "",
    expectedAction: "drop_noise",
    speechStartedAtMs: 1_000,
    nowMs: 1_400,
    preSpeechFloor: 0.01,
    rmsSamples: [
      { t: 750, rms: 0.005 },
      { t: 900, rms: 0.005 },
      { t: 1_050, rms: 0.005 },
      { t: 1_200, rms: 0.005 },
      { t: 1_350, rms: 0.005 },
      { t: 1_450, rms: 0.09 },
      { t: 1_550, rms: 0.09 },
      { t: 1_650, rms: 0.09 },
    ],
  });
  assert.equal(futureLoudOnly.passed, true, futureLoudOnly.detail);
  assert.equal(futureLoudOnly.actualAction, "drop_noise");
});

test("runVoiceReplayGauntlet uses raw pass rate, fails empty fixtures, and tracks FP/FN", () => {
  const emptyReport = replay.runVoiceReplayGauntlet([], { thresholdPct: 0 });
  assert.equal(emptyReport.total, 0);
  assert.equal(emptyReport.passRate, 0);
  assert.equal(emptyReport.meetsThreshold, false);

  const cases: VoiceReplayModule.VoiceReplayCase[] = [
    {
      id: "fp-case",
      kind: "live_turn",
      transcript: "Check the deploy status",
      expectedAction: "drop_noise",
      avgLogprob: -0.1,
    },
    {
      id: "fn-case",
      kind: "live_turn",
      transcript: "uhh hmm",
      expectedAction: "accept",
      avgLogprob: -0.1,
    },
    {
      id: "ok-case",
      kind: "live_turn",
      transcript: "Run the build",
      expectedAction: "accept",
      avgLogprob: -0.1,
    },
  ];

  // Raw pass rate is 1/3 = 33.3333...%, so threshold 33.34 must fail (not round up!).
  const boundaryReport = replay.runVoiceReplayGauntlet(cases, { thresholdPct: 33.34 });
  assert.equal(boundaryReport.meetsThreshold, false);

  const strictReport = replay.runVoiceReplayGauntlet(cases, { thresholdPct: 80 });
  assert.equal(strictReport.passed, 1);
  assert.equal(strictReport.failed, 2);
  assert.equal(strictReport.falsePositives, 1);
  assert.equal(strictReport.falseNegatives, 1);
  assert.equal(strictReport.meetsThreshold, false);

  const table = replay.formatGauntletSummaryTable(strictReport);
  assert.match(table, /Mismatches:/);
  assert.match(table, /fp-case/);
  assert.match(table, /fn-case/);
});

test("parseReplayFixtureJsonl skips comments/blank lines and rejects invalid entries", () => {
  const valid = replay.parseReplayFixtureJsonl(
    [
      "# header",
      "",
      JSON.stringify({ id: "t1", kind: "live_turn", transcript: "hello", expectedAction: "accept" }),
    ].join("\n"),
  );
  assert.equal(valid.length, 1);

  assert.throws(() => replay.parseReplayFixtureJsonl("not-json"), /malformed JSON/);
  assert.throws(
    () => replay.parseReplayFixtureJsonl(JSON.stringify({ id: "", transcript: "x", expectedAction: "accept" })),
    /missing non-empty string id/,
  );
  assert.throws(
    () => replay.parseReplayFixtureJsonl(JSON.stringify({ id: "t2", transcript: "x", expectedAction: "claim_flag" })),
    /invalid expectedAction/,
  );
  assert.throws(
    () =>
      replay.parseReplayFixtureJsonl(
        JSON.stringify({ id: "t2", kind: "turn", transcript: "x", expectedAction: "accept" }),
      ),
    /invalid kind/,
  );
  assert.throws(
    () =>
      replay.parseReplayFixtureJsonl(
        JSON.stringify({
          id: "t3",
          transcript: "x",
          expectedAction: "barge_in",
          rmsSamples: [{ t: "bad", rms: 0.1 }],
        }),
      ),
    /invalid rmsSamples/,
  );
});

test("replayVoiceTurn emits distinct assertion_failed and confirm_rejected actions and separates live_turn vs standby_turn", () => {
  const wakeMismatch = replay.replayVoiceTurn({
    id: "wake-bad-strip",
    kind: "standby_turn",
    transcript: "Hey Botley run tests",
    expectedAction: "accept",
    wakeWord: "Botley",
    expectedStrippedText: "wrong text",
  });
  assert.equal(wakeMismatch.passed, false);
  assert.equal(wakeMismatch.actualAction, "assertion_failed");

  const stripFail = replay.replayVoiceTurn({
    id: "strip-fail",
    kind: "strip_markdown",
    transcript: "Visit https://example.com/secret",
    expectedAction: "accept",
    expectedContains: ["missing phrase"],
  });
  assert.equal(stripFail.passed, false);
  assert.equal(stripFail.actualAction, "assertion_failed");
  assert.match(stripFail.detail, /missing "missing phrase"/);

  const confirmReject = replay.replayVoiceTurn({
    id: "confirm-reject",
    kind: "strict_confirm",
    transcript: "yes maybe",
    expectedAction: "confirm_rejected",
  });
  assert.equal(confirmReject.passed, true);
  assert.equal(confirmReject.actualAction, "confirm_rejected");

  // live_turn never invokes isLikelyTtsEcho; standby_turn never invokes junkVerdict/turnIgnoreVerdict.
  const liveNoEcho = replay.replayVoiceTurn({
    id: "live-no-tts-echo",
    kind: "live_turn",
    transcript: "I finished checking the deployment status and everything looks healthy now.",
    expectedAction: "accept",
    ttsRecentText: ["I finished checking the deployment status and everything looks healthy now."],
  });
  assert.equal(liveNoEcho.actualAction, "accept");
  assert.ok(!liveNoEcho.fnUsed.includes("isLikelyTtsEcho"));

  const standbyNoJunk = replay.replayVoiceTurn({
    id: "standby-no-junk",
    kind: "standby_turn",
    transcript: "Hey Botley run the build",
    expectedAction: "accept",
    wakeWord: "Botley",
    avgLogprob: -1.5,
  });
  assert.equal(standbyNoJunk.actualAction, "accept");
  assert.ok(!standbyNoJunk.fnUsed.includes("junkVerdict"));
  assert.ok(!standbyNoJunk.fnUsed.includes("turnIgnoreVerdict"));
});
