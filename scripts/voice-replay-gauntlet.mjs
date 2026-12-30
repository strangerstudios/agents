#!/usr/bin/env node
/**
 * Voice Replay Gauntlet CLI.
 *
 * Replays a JSONL fixture/capture file deterministically against production
 * voice gates in `lib/voice.ts` and `lib/voice-live.ts`, printing a summary
 * table (or `--json` output) and exiting non-zero when pass rate drops below
 * `--threshold <pct>` (default 100).
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HAS_STRIP_TYPES =
  process.execArgv.some((a) => a.startsWith("--experimental-strip-types")) ||
  Number(process.versions.node.split(".")[0]) >= 23;

if (!HAS_STRIP_TYPES && process.env.VOICE_GAUNTLET_REEXEC !== "1") {
  const res = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    {
      stdio: "inherit",
      env: { ...process.env, VOICE_GAUNTLET_REEXEC: "1" },
    },
  );
  process.exit(res.status ?? 1);
}

register("./test-ts-loader.mjs", import.meta.url);

const {
  formatGauntletSummaryTable,
  parseReplayFixtureJsonl,
  runVoiceReplayGauntlet,
} = await import("../lib/voice-replay.ts");

function printUsage() {
  console.log(
    [
      "Usage: node scripts/voice-replay-gauntlet.mjs [options] [fixture.jsonl]",
      "",
      "Options:",
      "  --fixture <path>     JSONL fixture path (default: tests/fixtures/voice-replay-gauntlet.jsonl)",
      "  --threshold <pct>    Minimum pass rate percentage 0..100 (default: 100)",
      "  --json               Emit JSON report instead of summary table",
      "  -h, --help           Show this help",
    ].join("\n"),
  );
}

function parseArgs(argv) {
  let fixturePath = null;
  let thresholdPct = 100;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      return { help: true };
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--fixture") {
      const val = argv[++i];
      if (!val) throw new Error("--fixture requires a file path");
      fixturePath = val;
      continue;
    }
    if (arg === "--threshold") {
      const raw = argv[++i];
      const num = Number(raw);
      if (raw === undefined || !Number.isFinite(num) || num < 0 || num > 100) {
        throw new Error("--threshold requires a number between 0 and 100");
      }
      thresholdPct = num;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    if (!fixturePath) {
      fixturePath = arg;
      continue;
    }
    throw new Error(`Unexpected positional argument: ${arg}`);
  }

  return {
    help: false,
    fixturePath: fixturePath ?? "tests/fixtures/voice-replay-gauntlet.jsonl",
    thresholdPct,
    json,
  };
}

try {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    process.exit(0);
  }
  const absFixture = resolve(process.cwd(), opts.fixturePath);
  const raw = readFileSync(absFixture, "utf8");
  const cases = parseReplayFixtureJsonl(raw);
  const report = runVoiceReplayGauntlet(cases, { thresholdPct: opts.thresholdPct });

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatGauntletSummaryTable(report));
  }
  process.exit(report.meetsThreshold ? 0 : 1);
} catch (err) {
  console.error(`voice-replay-gauntlet error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
