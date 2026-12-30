// Unit tests for lib/voice-replay.ts and the starter golden fixture dataset.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import type * as VoiceReplayModule from "../lib/voice-replay";

register("./fixtures/tsx-loader.mjs", import.meta.url);

const replay: typeof VoiceReplayModule = await import("../lib/voice-replay" + ".ts");

test("golden voice-replay-gauntlet fixture passes 100% against production voice gates", () => {
  const raw = readFileSync("tests/fixtures/voice-replay-gauntlet.jsonl", "utf8");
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

test("runVoiceReplayGauntlet reports false positives, false negatives, and threshold failures", () => {
  const cases: VoiceReplayModule.VoiceReplayCase[] = [
    {
      id: "fp-case",
      transcript: "Check the deploy status",
      expectedAction: "drop_noise",
      avgLogprob: -0.1,
    },
    {
      id: "fn-case",
      transcript: "uhh hmm",
      expectedAction: "accept",
      avgLogprob: -0.1,
    },
    {
      id: "ok-case",
      transcript: "Run the build",
      expectedAction: "accept",
      avgLogprob: -0.1,
    },
  ];

  const strictReport = replay.runVoiceReplayGauntlet(cases, { thresholdPct: 80 });
  assert.equal(strictReport.passed, 1);
  assert.equal(strictReport.failed, 2);
  assert.equal(strictReport.falsePositives, 1);
  assert.equal(strictReport.falseNegatives, 1);
  assert.equal(strictReport.meetsThreshold, false);

  const relaxedReport = replay.runVoiceReplayGauntlet(cases, { thresholdPct: 30 });
  assert.equal(relaxedReport.meetsThreshold, true);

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
      JSON.stringify({ id: "t1", transcript: "hello", expectedAction: "accept" }),
    ].join("\n"),
  );
  assert.equal(valid.length, 1);

  assert.throws(() => replay.parseReplayFixtureJsonl("not-json"), /malformed JSON/);
  assert.throws(
    () => replay.parseReplayFixtureJsonl(JSON.stringify({ id: "", transcript: "x", expectedAction: "accept" })),
    /missing non-empty string id/,
  );
  assert.throws(
    () => replay.parseReplayFixtureJsonl(JSON.stringify({ id: "t2", transcript: "x", expectedAction: "bogus" })),
    /invalid expectedAction/,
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

test("replayVoiceTurn catches wake strippedText mismatch and stripMarkdown assertion failures", () => {
  const wakeMismatch = replay.replayVoiceTurn({
    id: "wake-bad-strip",
    transcript: "Hey Botley run tests",
    expectedAction: "accept",
    ambientMode: true,
    wakeWord: "Botley",
    expectedStrippedText: "wrong text",
  });
  assert.equal(wakeMismatch.passed, false);
  assert.equal(wakeMismatch.actualAction, "claim_flag");

  const stripFail = replay.replayVoiceTurn({
    id: "strip-fail",
    kind: "strip_markdown",
    transcript: "Visit https://example.com/secret",
    expectedAction: "accept",
    expectedContains: ["missing phrase"],
  });
  assert.equal(stripFail.passed, false);
  assert.match(stripFail.detail, /missing "missing phrase"/);
});
