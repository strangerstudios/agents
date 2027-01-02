/**
 * Deterministic Voice Replay Gauntlet engine.
 *
 * Replays JSONL fixture turns directly against production voice pipelines in
 * `lib/voice.ts` and `lib/voice-live.ts` (`live_turn`, `standby_turn`, 50ms-stepped
 * `barge_in`, `strip_markdown`, `voice_command`, and `strict_confirm`).
 *
 * Zero React/DOM dependencies so unit tests and the CLI invoke it directly.
 */

import {
  DEFAULT_VOICE_PREFS,
  extractSpeakableChunks,
  isLikelyTtsEcho,
  matchVoiceOutputCommand,
  matchWakeWord,
  stripMarkdownForSpeech,
} from "./voice";
import {
  checkBarge,
  computeBargeFloor,
  isStrictVoiceConfirmation,
  junkVerdict,
  LIVE_BARGE_CONFIRM_MS,
  LIVE_BARGE_SAMPLE_MS,
  turnIgnoreVerdict,
  type RmsFrame,
} from "./voice-live";

export type VoiceReplayExpectedAction =
  | "accept"
  | "drop_echo"
  | "drop_noise"
  | "drop_wake"
  | "barge_in"
  | "confirm_rejected"
  | "assertion_failed";

export type VoiceReplayCaseKind =
  | "live_turn"
  | "standby_turn"
  | "barge_in"
  | "strip_markdown"
  | "voice_command"
  | "strict_confirm";

export type VoiceReplayCase = {
  id: string;
  category?: string;
  kind?: VoiceReplayCaseKind;
  transcript: string;
  expectedAction: VoiceReplayExpectedAction;
  avgLogprob?: number | null;
  minLogprob?: number;
  assistantSpeaking?: boolean;
  responseActive?: boolean;
  pendingDecisionProposal?: boolean;
  inFollowUp?: boolean;
  agentName?: string;
  vocabTerms?: string[];
  lastAssistantText?: string;
  ambientMode?: boolean;
  wakeWord?: string;
  ttsRecentText?: string[];
  ttsMinOverlap?: number;
  rmsSamples?: RmsFrame[];
  preSpeechFloor?: number;
  speechStartedAtMs?: number;
  nowMs?: number;
  preSpeechWindowMs?: number;
  confirmMs?: number;
  minRms?: number;
  expectedContains?: string[];
  expectedNotContains?: string[];
  expectedChunksMin?: number;
  expectedCommandMatched?: boolean;
  expectedStrippedText?: string;
  expectedBareWake?: boolean;
};

export type VoiceReplayResult = {
  id: string;
  category: string;
  kind: VoiceReplayCaseKind;
  expectedAction: VoiceReplayExpectedAction;
  actualAction: VoiceReplayExpectedAction;
  passed: boolean;
  detail: string;
  fnUsed: string[];
};

export type VoiceReplayActionSummary = {
  expectedAction: VoiceReplayExpectedAction;
  total: number;
  passed: number;
  failed: number;
  falsePositives: number;
  falseNegatives: number;
};

export type VoiceReplayGauntletReport = {
  total: number;
  passed: number;
  failed: number;
  passRate: number;
  thresholdPct: number;
  meetsThreshold: boolean;
  falsePositives: number;
  falseNegatives: number;
  byAction: VoiceReplayActionSummary[];
  mismatches: Array<{
    id: string;
    category: string;
    expectedAction: VoiceReplayExpectedAction;
    actualAction: VoiceReplayExpectedAction;
    detail: string;
  }>;
  results: VoiceReplayResult[];
};

const ALL_ACTIONS: ReadonlyArray<VoiceReplayExpectedAction> = [
  "accept",
  "drop_echo",
  "drop_noise",
  "drop_wake",
  "barge_in",
  "confirm_rejected",
  "assertion_failed",
];
const VALID_ACTIONS = new Set<string>(ALL_ACTIONS);
const VALID_KINDS = new Set<string>([
  "live_turn",
  "standby_turn",
  "barge_in",
  "strip_markdown",
  "voice_command",
  "strict_confirm",
]);

function isPositiveAction(action: VoiceReplayExpectedAction): boolean {
  return action === "accept" || action === "barge_in";
}

function inferKind(tc: VoiceReplayCase): VoiceReplayCaseKind {
  if (tc.kind) return tc.kind;
  if (Array.isArray(tc.rmsSamples) && tc.rmsSamples.length > 0) return "barge_in";
  if (
    Array.isArray(tc.expectedContains) ||
    Array.isArray(tc.expectedNotContains) ||
    typeof tc.expectedChunksMin === "number"
  ) {
    return "strip_markdown";
  }
  if (tc.expectedAction === "confirm_rejected") return "strict_confirm";
  if (Array.isArray(tc.ttsRecentText) && tc.ttsRecentText.length > 0) return "standby_turn";
  return "live_turn";
}

/** Parse and validate a JSONL fixture file of `VoiceReplayCase` objects. */
export function parseReplayFixtureJsonl(text: string): VoiceReplayCase[] {
  const cases: VoiceReplayCase[] = [];
  const lines = String(text || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(trimmed);
    } catch {
      throw new Error(`Fixture line ${i + 1}: malformed JSON`);
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`Fixture line ${i + 1}: expected a JSON object`);
    }
    const obj = raw as Record<string, unknown>;
    if (typeof obj.id !== "string" || !obj.id.trim()) {
      throw new Error(`Fixture line ${i + 1}: missing non-empty string id`);
    }
    if (typeof obj.transcript !== "string") {
      throw new Error(`Fixture line ${i + 1}: missing string transcript`);
    }
    if (typeof obj.expectedAction !== "string" || !VALID_ACTIONS.has(obj.expectedAction)) {
      throw new Error(
        `Fixture line ${i + 1}: invalid expectedAction "${String(obj.expectedAction)}"`,
      );
    }
    if (obj.kind !== undefined && (typeof obj.kind !== "string" || !VALID_KINDS.has(obj.kind))) {
      throw new Error(`Fixture line ${i + 1}: invalid kind "${String(obj.kind)}"`);
    }
    if (obj.rmsSamples !== undefined) {
      if (
        !Array.isArray(obj.rmsSamples) ||
        obj.rmsSamples.some(
          (f) =>
            !f ||
            typeof f !== "object" ||
            typeof (f as Record<string, unknown>).t !== "number" ||
            !Number.isFinite((f as Record<string, unknown>).t) ||
            typeof (f as Record<string, unknown>).rms !== "number" ||
            !Number.isFinite((f as Record<string, unknown>).rms),
        )
      ) {
        throw new Error(`Fixture line ${i + 1}: invalid rmsSamples entries`);
      }
    }
    cases.push(obj as VoiceReplayCase);
  }
  return cases;
}

/** Replay a single voice turn deterministically against real `lib/voice.ts` and `lib/voice-live.ts` functions. */
export function replayVoiceTurn(tc: VoiceReplayCase): VoiceReplayResult {
  const kind = inferKind(tc);
  const category = tc.category || kind;
  const fnUsed: string[] = [];

  if (kind === "strip_markdown") {
    fnUsed.push("stripMarkdownForSpeech", "extractSpeakableChunks");
    const stripped = stripMarkdownForSpeech(tc.transcript);
    const { chunks } = extractSpeakableChunks(tc.transcript, 0, { flush: true });
    const failures: string[] = [];
    for (const token of tc.expectedContains ?? []) {
      if (!stripped.includes(token)) failures.push(`missing "${token}"`);
    }
    for (const token of tc.expectedNotContains ?? []) {
      if (stripped.includes(token)) failures.push(`unexpected "${token}"`);
    }
    if (typeof tc.expectedChunksMin === "number" && chunks.length < tc.expectedChunksMin) {
      failures.push(`chunks ${chunks.length} < ${tc.expectedChunksMin}`);
    }
    const ok = failures.length === 0;
    const actualAction: VoiceReplayExpectedAction = ok ? tc.expectedAction : "assertion_failed";
    return {
      id: tc.id,
      category,
      kind,
      expectedAction: tc.expectedAction,
      actualAction,
      passed: ok && actualAction === tc.expectedAction,
      detail: ok
        ? `stripped="${stripped.slice(0, 80)}" chunks=${chunks.length}`
        : `${failures.join("; ")} (stripped="${stripped.slice(0, 80)}")`,
      fnUsed,
    };
  }

  if (kind === "voice_command") {
    fnUsed.push("matchVoiceOutputCommand");
    const match = matchVoiceOutputCommand(tc.transcript, DEFAULT_VOICE_PREFS);
    const wantMatched = tc.expectedCommandMatched ?? tc.expectedAction === "accept";
    const failures: string[] = [];
    if (match.matched !== wantMatched) {
      failures.push(`matched=${match.matched} expected=${wantMatched}`);
    }
    if (tc.expectedStrippedText !== undefined && match.remainingText !== tc.expectedStrippedText) {
      failures.push(`remaining="${match.remainingText}" expected="${tc.expectedStrippedText}"`);
    }
    const ok = failures.length === 0;
    const actualAction: VoiceReplayExpectedAction = ok ? tc.expectedAction : "assertion_failed";
    return {
      id: tc.id,
      category,
      kind,
      expectedAction: tc.expectedAction,
      actualAction,
      passed: ok,
      detail: ok ? `matched=${match.matched} summary="${match.summary}"` : failures.join("; "),
      fnUsed,
    };
  }

  if (kind === "strict_confirm") {
    fnUsed.push("isStrictVoiceConfirmation");
    const confirmed = isStrictVoiceConfirmation(tc.transcript);
    const actualAction: VoiceReplayExpectedAction = confirmed ? "accept" : "confirm_rejected";
    return {
      id: tc.id,
      category,
      kind,
      expectedAction: tc.expectedAction,
      actualAction,
      passed: actualAction === tc.expectedAction,
      detail: confirmed ? "strict confirmation accepted" : "rejected: not a strict confirmation",
      fnUsed,
    };
  }

  if (kind === "barge_in") {
    const frames = tc.rmsSamples ?? [];
    const startedAtMs = tc.speechStartedAtMs ?? 1_000;
    const confirmMs = tc.confirmMs ?? LIVE_BARGE_CONFIRM_MS;
    const maxTickMs =
      tc.nowMs ?? (frames.length > 0 ? frames[frames.length - 1].t : startedAtMs + confirmMs);

    let floor = tc.preSpeechFloor;
    if (floor === undefined) {
      fnUsed.push("computeBargeFloor");
      floor = computeBargeFloor(frames, startedAtMs, tc.preSpeechWindowMs);
    }
    fnUsed.push("checkBarge");

    // Step every LIVE_BARGE_SAMPLE_MS (50ms) matching lib/use-live-voice.ts, exposing only frames <= tickMs.
    let finalVerdict: "wait" | "barge" | "stop" = "wait";
    let decidedAtMs = maxTickMs;
    const firstTickMs = startedAtMs + confirmMs;
    if (maxTickMs < firstTickMs) {
      finalVerdict = checkBarge({
        startedAtMs,
        floor,
        frames: frames.filter((f) => f.t <= maxTickMs),
        nowMs: maxTickMs,
        confirmMs,
        minRms: tc.minRms,
        preSpeechWindowMs: tc.preSpeechWindowMs,
      });
    } else {
      for (let tickMs = firstTickMs; tickMs <= maxTickMs; tickMs += LIVE_BARGE_SAMPLE_MS) {
        const visible = frames.filter((f) => f.t <= tickMs);
        const verdict = checkBarge({
          startedAtMs,
          floor,
          frames: visible,
          nowMs: tickMs,
          confirmMs,
          minRms: tc.minRms,
          preSpeechWindowMs: tc.preSpeechWindowMs,
        });
        decidedAtMs = tickMs;
        finalVerdict = verdict;
        if (verdict === "barge" || verdict === "stop") break;
      }
      if (finalVerdict === "wait" && decidedAtMs < maxTickMs) {
        finalVerdict = checkBarge({
          startedAtMs,
          floor,
          frames: frames.filter((f) => f.t <= maxTickMs),
          nowMs: maxTickMs,
          confirmMs,
          minRms: tc.minRms,
          preSpeechWindowMs: tc.preSpeechWindowMs,
        });
        decidedAtMs = maxTickMs;
      }
    }

    const actualAction: VoiceReplayExpectedAction = finalVerdict === "barge" ? "barge_in" : "drop_noise";
    return {
      id: tc.id,
      category,
      kind,
      expectedAction: tc.expectedAction,
      actualAction,
      passed: actualAction === tc.expectedAction,
      detail: `checkBarge="${finalVerdict}" at=${decidedAtMs}ms floor=${floor.toFixed(4)} frames=${frames.length}`,
      fnUsed,
    };
  }

  if (kind === "standby_turn") {
    // Mirrors ambient Dictate standby (lib/use-voice-mode.ts): TTS echo -> follow-up -> wake word.
    if (Array.isArray(tc.ttsRecentText) && tc.ttsRecentText.length > 0) {
      fnUsed.push("isLikelyTtsEcho");
      if (isLikelyTtsEcho(tc.transcript, tc.ttsRecentText, tc.ttsMinOverlap)) {
        return {
          id: tc.id,
          category,
          kind,
          expectedAction: tc.expectedAction,
          actualAction: "drop_echo",
          passed: tc.expectedAction === "drop_echo",
          detail: "matched recent TTS output echo",
          fnUsed,
        };
      }
    }

    if (tc.inFollowUp) {
      const steer = tc.transcript.trim();
      const actualAction: VoiceReplayExpectedAction = steer ? "accept" : "drop_noise";
      return {
        id: tc.id,
        category,
        kind,
        expectedAction: tc.expectedAction,
        actualAction,
        passed: actualAction === tc.expectedAction,
        detail: steer ? "accepted during standby follow-up window" : "empty transcript in follow-up",
        fnUsed,
      };
    }

    fnUsed.push("matchWakeWord");
    const wake = matchWakeWord(tc.transcript, tc.wakeWord);
    if (!wake.matched) {
      return {
        id: tc.id,
        category,
        kind,
        expectedAction: tc.expectedAction,
        actualAction: "drop_wake",
        passed: tc.expectedAction === "drop_wake",
        detail: `wake word "${tc.wakeWord ?? ""}" not matched at utterance/sentence start`,
        fnUsed,
      };
    }
    if (tc.expectedBareWake !== undefined && wake.bareWake !== tc.expectedBareWake) {
      return {
        id: tc.id,
        category,
        kind,
        expectedAction: tc.expectedAction,
        actualAction: "assertion_failed",
        passed: false,
        detail: `bareWake=${wake.bareWake} expected=${tc.expectedBareWake}`,
        fnUsed,
      };
    }
    if (tc.expectedStrippedText !== undefined && wake.strippedText !== tc.expectedStrippedText) {
      return {
        id: tc.id,
        category,
        kind,
        expectedAction: tc.expectedAction,
        actualAction: "assertion_failed",
        passed: false,
        detail: `strippedText="${wake.strippedText}" expected="${tc.expectedStrippedText}"`,
        fnUsed,
      };
    }
    return {
      id: tc.id,
      category,
      kind,
      expectedAction: tc.expectedAction,
      actualAction: "accept",
      passed: tc.expectedAction === "accept",
      detail: wake.bareWake
        ? "bare wake word accepted (opens follow-up)"
        : `accepted after wake match ("${wake.strippedText.slice(0, 60)}")`,
      fnUsed,
    };
  }

  // live_turn mirrors lib/use-live-voice.ts: junkVerdict -> wake/follow-up/confirm -> bare wake -> turnIgnoreVerdict.
  const ambientGating = Boolean(tc.ambientMode && tc.wakeWord);
  const junkAgentName = ambientGating ? tc.wakeWord : tc.agentName;

  fnUsed.push("junkVerdict");
  const junk = junkVerdict(tc.transcript, tc.avgLogprob ?? null, {
    assistantSpeaking: tc.assistantSpeaking,
    minLogprob: tc.minLogprob,
    agentName: junkAgentName,
    vocabTerms: Array.isArray(tc.vocabTerms) ? new Set(tc.vocabTerms.map((s) => s.toLowerCase())) : undefined,
  });
  if (junk.code === "echo") {
    return {
      id: tc.id,
      category,
      kind,
      expectedAction: tc.expectedAction,
      actualAction: "drop_echo",
      passed: tc.expectedAction === "drop_echo",
      detail: `junkVerdict=${junk.reason}`,
      fnUsed,
    };
  }
  if (junk.code !== "ok") {
    return {
      id: tc.id,
      category,
      kind,
      expectedAction: tc.expectedAction,
      actualAction: "drop_noise",
      passed: tc.expectedAction === "drop_noise",
      detail: `junkVerdict=${junk.reason}`,
      fnUsed,
    };
  }

  let canConfirmByVoice = false;
  if (tc.pendingDecisionProposal) {
    fnUsed.push("isStrictVoiceConfirmation");
    canConfirmByVoice = isStrictVoiceConfirmation(tc.transcript);
  }

  let wake: ReturnType<typeof matchWakeWord> | null = null;
  if (ambientGating) {
    fnUsed.push("matchWakeWord");
    wake = matchWakeWord(tc.transcript, tc.wakeWord);
  }

  const isResponseBusy = Boolean(tc.assistantSpeaking || tc.responseActive);
  const inFollowUp = ambientGating ? Boolean(tc.inFollowUp) || isResponseBusy : false;

  if (ambientGating && !inFollowUp && !wake?.matched && !canConfirmByVoice) {
    return {
      id: tc.id,
      category,
      kind,
      expectedAction: tc.expectedAction,
      actualAction: "drop_wake",
      passed: tc.expectedAction === "drop_wake",
      detail: `wake word "${tc.wakeWord}" not matched (follow-up inactive)`,
      fnUsed,
    };
  }

  if (wake?.matched) {
    if (tc.expectedBareWake !== undefined && wake.bareWake !== tc.expectedBareWake) {
      return {
        id: tc.id,
        category,
        kind,
        expectedAction: tc.expectedAction,
        actualAction: "assertion_failed",
        passed: false,
        detail: `bareWake=${wake.bareWake} expected=${tc.expectedBareWake}`,
        fnUsed,
      };
    }
    if (tc.expectedStrippedText !== undefined && wake.strippedText !== tc.expectedStrippedText) {
      return {
        id: tc.id,
        category,
        kind,
        expectedAction: tc.expectedAction,
        actualAction: "assertion_failed",
        passed: false,
        detail: `strippedText="${wake.strippedText}" expected="${tc.expectedStrippedText}"`,
        fnUsed,
      };
    }
  }

  if (canConfirmByVoice) {
    return {
      id: tc.id,
      category,
      kind,
      expectedAction: tc.expectedAction,
      actualAction: "accept",
      passed: tc.expectedAction === "accept",
      detail: "accepted as strict pending-decision confirmation",
      fnUsed,
    };
  }

  if (ambientGating && wake?.bareWake) {
    return {
      id: tc.id,
      category,
      kind,
      expectedAction: tc.expectedAction,
      actualAction: "accept",
      passed: tc.expectedAction === "accept",
      detail: "bare wake word accepted (opens follow-up)",
      fnUsed,
    };
  }

  fnUsed.push("turnIgnoreVerdict");
  const ignore = turnIgnoreVerdict(tc.transcript, {
    lastAssistantText: tc.lastAssistantText,
    agentName: tc.agentName,
    ambientMode: ambientGating,
    wakeMatched: Boolean(wake?.matched),
  });
  if (ignore.ignore) {
    return {
      id: tc.id,
      category,
      kind,
      expectedAction: tc.expectedAction,
      actualAction: "drop_noise",
      passed: tc.expectedAction === "drop_noise",
      detail: `turnIgnoreVerdict=${ignore.reason}`,
      fnUsed,
    };
  }

  return {
    id: tc.id,
    category,
    kind,
    expectedAction: tc.expectedAction,
    actualAction: "accept",
    passed: tc.expectedAction === "accept",
    detail: wake?.matched
      ? `accepted after wake match ("${wake.strippedText.slice(0, 60)}")`
      : inFollowUp
        ? "accepted during live follow-up / active response"
        : "accepted",
    fnUsed,
  };
}

/** Run the full gauntlet across all cases and compute summary + threshold status. */
export function runVoiceReplayGauntlet(
  cases: ReadonlyArray<VoiceReplayCase>,
  opts: { thresholdPct?: number } = {},
): VoiceReplayGauntletReport {
  const thresholdPct =
    typeof opts.thresholdPct === "number" && Number.isFinite(opts.thresholdPct)
      ? Math.min(100, Math.max(0, opts.thresholdPct))
      : 100;

  const actionMap = new Map<VoiceReplayExpectedAction, VoiceReplayActionSummary>();
  for (const action of ALL_ACTIONS) {
    actionMap.set(action, {
      expectedAction: action,
      total: 0,
      passed: 0,
      failed: 0,
      falsePositives: 0,
      falseNegatives: 0,
    });
  }

  const results: VoiceReplayResult[] = [];
  const mismatches: VoiceReplayGauntletReport["mismatches"] = [];
  let passed = 0;
  let falsePositives = 0;
  let falseNegatives = 0;

  for (const tc of cases) {
    const res = replayVoiceTurn(tc);
    results.push(res);
    const bucket = actionMap.get(res.expectedAction)!;
    bucket.total += 1;
    if (res.passed) {
      passed += 1;
      bucket.passed += 1;
    } else {
      bucket.failed += 1;
      const expectedPos = isPositiveAction(res.expectedAction);
      const actualPos = isPositiveAction(res.actualAction);
      if (!expectedPos && actualPos) {
        falsePositives += 1;
        bucket.falsePositives += 1;
      } else if (expectedPos && !actualPos) {
        falseNegatives += 1;
        bucket.falseNegatives += 1;
      }
      mismatches.push({
        id: res.id,
        category: res.category,
        expectedAction: res.expectedAction,
        actualAction: res.actualAction,
        detail: res.detail,
      });
    }
  }

  const total = cases.length;
  const failed = total - passed;
  const rawPassRate = total === 0 ? 0 : (passed / total) * 100;
  const passRate = Math.round(rawPassRate * 100) / 100;
  const byAction = ALL_ACTIONS.map((a) => actionMap.get(a)!).filter((b) => b.total > 0);

  return {
    total,
    passed,
    failed,
    passRate,
    thresholdPct,
    meetsThreshold: total > 0 && rawPassRate >= thresholdPct,
    falsePositives,
    falseNegatives,
    byAction,
    mismatches,
    results,
  };
}

/** Render a crisp terminal summary table for a gauntlet report. */
export function formatGauntletSummaryTable(report: VoiceReplayGauntletReport): string {
  const lines: string[] = [];
  const header = `${"ACTION".padEnd(18)} ${"PASS".padStart(5)} ${"FAIL".padStart(5)} ${"TOTAL".padStart(6)} ${"FP".padStart(4)} ${"FN".padStart(4)}`;
  lines.push("Voice Replay Gauntlet Summary");
  lines.push("=".repeat(header.length));
  lines.push(header);
  lines.push("-".repeat(header.length));
  for (const row of report.byAction) {
    lines.push(
      `${row.expectedAction.padEnd(18)} ${String(row.passed).padStart(5)} ${String(row.failed).padStart(5)} ${String(row.total).padStart(6)} ${String(row.falsePositives).padStart(4)} ${String(row.falseNegatives).padStart(4)}`,
    );
  }
  lines.push("-".repeat(header.length));
  lines.push(
    `${"TOTAL".padEnd(18)} ${String(report.passed).padStart(5)} ${String(report.failed).padStart(5)} ${String(report.total).padStart(6)} ${String(report.falsePositives).padStart(4)} ${String(report.falseNegatives).padStart(4)}`,
  );
  lines.push(
    `Pass rate: ${report.passRate.toFixed(2)}% (threshold: ${report.thresholdPct.toFixed(2)}%) — ${report.meetsThreshold ? "PASS" : "FAIL"}`,
  );
  if (report.mismatches.length > 0) {
    lines.push("");
    lines.push("Mismatches:");
    for (const m of report.mismatches) {
      lines.push(
        `  - [${m.id}] expected=${m.expectedAction} actual=${m.actualAction} (${m.detail})`,
      );
    }
  }
  return lines.join("\n");
}
