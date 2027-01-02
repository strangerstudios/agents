/**
 * Real-Chromium Playwright synthetic-human Voice UX E2E test suite.
 *
 * Drives the real rendered Stranger Agents web UI with programmatically
 * generated PCM WAV audio through Chromium's real AudioContext, AnalyserNode,
 * AudioWorklet (/audio/voice-ring-worklet.js), VoiceCaptureController,
 * useVoiceMode hook, and VoiceOrbDock component.
 *
 * Runs 100% offline, deterministic, and isolated on an ephemeral localhost
 * port with a temporary SQLite DATA_DIR (never touches live data or port 3018).
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { startVoiceE2eServer, type VoiceE2eServer } from "./helpers/voice-e2e-server";
import { generateSilenceWav, generateSpeechWav } from "./helpers/wav-fixtures";
import { SYNTHETIC_MIC_INIT_SCRIPT, SyntheticHumanMic } from "./helpers/synthetic-mic";
import { installVoiceRouteMocks, type VoiceRouteHarness, type VoiceRouteHarnessOptions } from "./helpers/route-mocks";
import { VoiceDiagnosticTracer } from "./helpers/voice-diagnostics";

let server: VoiceE2eServer;
let browser: Browser;
let audioTempDir: string;

before(async () => {
  server = await startVoiceE2eServer();
  audioTempDir = mkdtempSync(join(tmpdir(), "agents-voice-e2e-wav-"));
  const silentWavPath = join(audioTempDir, "baseline-silence.wav");
  writeFileSync(silentWavPath, generateSilenceWav(1_000, 16_000));

  browser = await chromium.launch({
    headless: true,
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      `--use-file-for-fake-audio-capture=${silentWavPath}`,
      "--autoplay-policy=no-user-gesture-required",
      "--mute-audio",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
    ],
  });
});

after(async () => {
  await browser?.close().catch(() => {});
  await server?.stop().catch(() => {});
  if (audioTempDir) {
    rmSync(audioTempDir, { recursive: true, force: true });
  }
});

type ScenarioHandle = {
  context: BrowserContext;
  page: Page;
  mic: SyntheticHumanMic;
  routes: VoiceRouteHarness;
  diag: VoiceDiagnosticTracer;
  cleanup: () => Promise<void>;
};

async function openVoiceScenario(opts: {
  name: string;
  threadId: string;
  voicePrefs?: Record<string, unknown>;
  routeOpts?: VoiceRouteHarnessOptions;
  beforeGoto?: (page: Page) => Promise<void>;
}): Promise<ScenarioHandle> {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    permissions: ["microphone"],
  });

  await context.addCookies([
    {
      name: server.cookieName,
      value: server.sessionToken,
      url: server.baseUrl,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);

  await context.addInitScript(SYNTHETIC_MIC_INIT_SCRIPT);
  await context.addInitScript(VoiceDiagnosticTracer.initScript);
  if (opts.voicePrefs) {
    const serialized = JSON.stringify(opts.voicePrefs);
    await context.addInitScript((raw: string) => {
      window.localStorage.setItem("fg:voice:prefs:v1", raw);
    }, serialized);
  }

  const page = await context.newPage();
  const diag = new VoiceDiagnosticTracer(page, opts.name);
  const routes = await installVoiceRouteMocks(page, opts.routeOpts);

  if (opts.beforeGoto) {
    await opts.beforeGoto(page);
  }

  await page.goto(`${server.baseUrl}/#chat/${opts.threadId}`, { waitUntil: "domcontentloaded" });
  const startBtn = page.locator('button[aria-label="Start voice chat"]');
  await startBtn.waitFor({ state: "visible", timeout: 20_000 });

  const mic = new SyntheticHumanMic(page);
  return {
    context,
    page,
    mic,
    routes,
    diag,
    cleanup: async () => {
      await mic.stopSpeaking().catch(() => {});
      await context.close().catch(() => {});
    },
  };
}

async function waitForOrbMode(page: Page, expectedMode: string, timeoutMs = 15_000): Promise<void> {
  await page.waitForFunction(
    (mode) => {
      const region = document.querySelector('[role="region"][aria-label="Voice chat"]');
      const orb = region?.querySelector("[data-orb-mode]");
      return orb?.getAttribute("data-orb-mode") === mode;
    },
    expectedMode,
    { timeout: timeoutMs },
  );
}

async function waitForDockText(page: Page, substring: string, timeoutMs = 15_000): Promise<void> {
  await page.waitForFunction(
    (needle) => {
      const region = document.querySelector('[role="region"][aria-label="Voice chat"]');
      return Boolean(region?.textContent?.includes(needle));
    },
    substring,
    { timeout: timeoutMs },
  );
}

async function assertDockControlsDoNotOverlap(page: Page): Promise<void> {
  const layout = await page.evaluate(() => {
    const region = document.querySelector('[role="region"][aria-label="Voice chat"]');
    if (!region) return { ok: false, reason: "Voice chat region not mounted" };
    const orb = region.querySelector("[data-orb-mode]");
    const buttons = [...region.querySelectorAll("button")].filter((btn) => {
      const rect = btn.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
    const orbRect = orb?.getBoundingClientRect();
    if (!orbRect || orbRect.width === 0) return { ok: false, reason: "Orb has zero dimensions" };

    // Verify no visible button overlaps the TalkingOrb or another sibling button.
    const rects = [
      { label: "orb", r: orbRect },
      ...buttons.map((b) => ({
        label: b.getAttribute("aria-label") || (b.textContent || "").trim() || "button",
        r: b.getBoundingClientRect(),
      })),
    ];

    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i].r;
        const b = rects[j].r;
        const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (overlapX > 2 && overlapY > 2) {
          return {
            ok: false,
            reason: `Overlap (${Math.round(overlapX)}x${Math.round(overlapY)}px) between "${rects[i].label}" and "${rects[j].label}"`,
          };
        }
      }
    }
    return { ok: true, reason: "" };
  });
  assert.equal(layout.ok, true, layout.reason);
}

async function runWithFailureCapture(
  handle: ScenarioHandle,
  fn: () => Promise<void>,
): Promise<void> {
  try {
    await fn();
  } catch (err) {
    const artifacts = await handle.diag.captureFailureArtifacts(err);
    const wrapped = new Error(
      `${err instanceof Error ? err.message : String(err)}\n` +
        `Diagnostic screenshot: ${artifacts.screenshotPath}\n` +
        `Diagnostic timeline:   ${artifacts.timelinePath}`,
    );
    if (err instanceof Error && err.stack) wrapped.stack = err.stack;
    throw wrapped;
  } finally {
    await handle.cleanup();
  }
}

// ─── Scenario 1: 5-State TalkingOrb Grammar (PR #88) ───

test("Scenario 1: 5-state TalkingOrb grammar transitions cleanly across standby, standby-hearing, thinking, speaking, and listening", async () => {
  let releaseChat!: () => void;
  const chatGate = new Promise<void>((resolve) => {
    releaseChat = resolve;
  });

  const handle = await openVoiceScenario({
    name: "scenario-1-five-state-orb-grammar",
    threadId: server.plainThreadId,
    voicePrefs: {
      mode: "dictate",
      dictateEngine: "batch",
      ambientMode: true,
      ambientWakeWord: "Botley",
      cadence: "quick",
      earcons: false,
      responseStyle: "direct",
    },
    routeOpts: {
      transcriptions: ["Botley, check the deployment status"],
      chatThinkingDelayMs: 0,
      ttsDurationMs: 1_400,
    },
    beforeGoto: async (page) => {
      // Intercept /api/chat with an explicit gate so we reliably assert the `thinking` state.
      await page.route("**/api/chat", async (route) => {
        if (route.request().method() !== "POST") {
          await route.continue();
          return;
        }
        await chatGate;
        await route.fulfill({
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            "x-vercel-ai-ui-message-stream": "v1",
          },
          body: [
            `data: ${JSON.stringify({ type: "start", messageId: "e2e_s1_msg" })}`,
            `data: ${JSON.stringify({ type: "start-step" })}`,
            `data: ${JSON.stringify({ type: "text-start", id: "e2e_s1_txt" })}`,
            `data: ${JSON.stringify({ type: "text-delta", id: "e2e_s1_txt", delta: "Deployment is green and healthy." })}`,
            `data: ${JSON.stringify({ type: "text-end", id: "e2e_s1_txt" })}`,
            `data: ${JSON.stringify({ type: "finish-step" })}`,
            `data: ${JSON.stringify({ type: "finish" })}`,
            "data: [DONE]",
          ].join("\n\n") + "\n\n",
        });
      });
    },
  });

  await runWithFailureCapture(handle, async () => {
    const { page, mic, routes, diag } = handle;

    await page.locator('button[aria-label="Start voice chat"]').click();
    diag.mark("clicked-start-voice");

    // 0. Clicking Voice in Ambient Dictate starts awake immediately (Listening · Ns, 5 mic bars, no Wake button).
    await waitForOrbMode(page, "listening");
    await waitForDockText(page, "Listening ·");
    assert.equal(await page.locator('button[aria-label="Wake Botley"]').count(), 0, "Wake button must not show while start-awake listening");
    assert.equal(await page.locator('[data-orb-visual="mic-bars"]').count(), 1);
    await assertDockControlsDoNotOverlap(page);
    diag.mark("observed-start-awake");

    // Put into Standby via Alt+Shift+V so we verify the full standby -> standby-hearing -> wake-word -> thinking -> speaking -> listening cycle.
    await page.keyboard.press("Alt+Shift+KeyV");

    // 1. Standby state
    await waitForOrbMode(page, "standby");
    await waitForDockText(page, "Standing by");
    await waitForDockText(page, 'Say "Botley" or tap Wake');
    const standbyVisibleText = await page.locator('[role="region"][aria-label="Voice chat"]').innerText();
    assert.equal((standbyVisibleText.match(/Standing by/gi) ?? []).length, 1, `Standby should appear once, got: ${standbyVisibleText}`);
    assert.equal((standbyVisibleText.match(/Botley/g) ?? []).length, 1, `Wake phrase should appear once, got: ${standbyVisibleText}`);
    assert.equal(await page.locator('[data-orb-visual="standby-dots"]').count(), 1);
    assert.equal(await page.locator('[data-orb-visual="mic-bars"]').count(), 0);
    await assertDockControlsDoNotOverlap(page);

    // 2. Capturing state (standby-hearing) while synthetic speech plays
    diag.mark("speaking-wake-command");
    const speechPromise = mic.speak({ durationMs: 800, amplitude: 0.5, waitForEnd: true });
    await waitForOrbMode(page, "standby-hearing");
    await waitForDockText(page, 'Checking for "Botley"…');
    await waitForDockText(page, "Tap Wake to talk directly");
    await speechPromise;

    // 3. After cadence silence (1.4s in quick), transcribe finishes and chat enters thinking
    const tr = await routes.waitForTranscribeCall(0, 12_000);
    assert.ok(tr.wav?.valid, "Uploaded /api/transcribe clip must be a valid PCM WAV");
    assert.ok((tr.wav?.rms ?? 0) > 0.02, `Uploaded WAV must contain real speech energy, got rms=${tr.wav?.rms}`);

    await waitForOrbMode(page, "thinking");
    await waitForDockText(page, "Thinking…");
    assert.equal(await page.locator('[data-orb-visual="thinking-ring"]').count(), 1);
    assert.equal(await page.locator('[data-orb-visual="mic-bars"]').count(), 0);
    await assertDockControlsDoNotOverlap(page);
    diag.mark("observed-thinking");

    // 4. Release assistant reply -> speaking state driven by real decoded PCM WAV TTS
    releaseChat();
    await waitForOrbMode(page, "speaking");
    await waitForDockText(page, "speaking");
    assert.equal(await page.locator('[data-orb-visual="speaking-wave"]').count(), 1);
    assert.equal(await page.locator('[data-orb-visual="mic-bars"]').count(), 0);
    await assertDockControlsDoNotOverlap(page);
    diag.mark("observed-speaking");

    // 5. TTS finishes -> enters awake follow-up listening state with 5 mic equalizer bars
    await waitForOrbMode(page, "listening");
    await waitForDockText(page, "Listening ·");
    const followUpVisibleText = await page.locator('[role="region"][aria-label="Voice chat"]').innerText();
    assert.equal(
      (followUpVisibleText.match(/Listening · \d+s/g) ?? []).length,
      1,
      `Follow-up countdown should appear once, got: ${followUpVisibleText}`,
    );
    assert.equal(await page.locator('[data-orb-visual="mic-bars"]').count(), 1);
    assert.equal(await page.locator('[data-orb-visual="mic-bars"] > span').count(), 5);
    await assertDockControlsDoNotOverlap(page);
    diag.mark("observed-listening");

    // Verify real Web Audio RMS animates the center equalizer bar above its 34% resting height
    const liveListeningSpeech = mic.speak({ durationMs: 650, amplitude: 0.55, waitForEnd: true });
    await page.waitForFunction(
      () => {
        const bars = document.querySelectorAll('[data-orb-visual="mic-bars"] > span');
        const center = bars[2] as HTMLElement | undefined;
        return center ? parseInt(center.style.height || "0", 10) > 45 : false;
      },
      null,
      { timeout: 3_000 },
    );
    await mic.stopSpeaking();
    await liveListeningSpeech.catch(() => {});

    // 6. Mute toggle -> distinct muted state, then unmute cleanly
    const muteBtn = page.locator('[role="region"][aria-label="Voice chat"] button[aria-label="Mute microphone"]');
    await muteBtn.click();
    await waitForOrbMode(page, "muted");
    await waitForDockText(page, "Mic muted");
    assert.equal(await page.locator('[data-orb-visual="muted-mic"]').count(), 1);
    diag.mark("observed-muted");

    // Verify full state progression was observed in the real DOM timeline
    const modes = (await diag.getTransitions()).map((e) => e.orbMode).filter(Boolean);
    for (const required of ["standby", "standby-hearing", "thinking", "speaking", "listening", "muted"]) {
      assert.ok(modes.includes(required), `Timeline should include "${required}", got: ${modes.join(" -> ")}`);
    }
    assert.deepEqual(diag.getPageErrors(), [], "Expected zero uncaught page errors");
  });
});

// ─── Scenario 2: Honest Ambient Wake / Recording Feedback (PR #88) ───

test("Scenario 2: Ambient Dictate softens Wake without layout jump during capture/check, returns cleanly on discard, and hides Wake once awake", async () => {
  let releaseUnaddressedTranscribe!: () => void;
  const unaddressedGate = new Promise<void>((resolve) => {
    releaseUnaddressedTranscribe = resolve;
  });

  const handle = await openVoiceScenario({
    name: "scenario-2-ambient-wake-feedback",
    threadId: server.plainThreadId,
    voicePrefs: {
      mode: "dictate",
      dictateEngine: "batch",
      ambientMode: true,
      ambientWakeWord: "Botley",
      cadence: "quick",
      earcons: false,
      responseStyle: "direct",
    },
    routeOpts: {
      transcriptions: [
        { text: "just talking to someone else in the room", gate: unaddressedGate },
        { text: "Botley, summarize the test status" },
      ],
      chatReply: "All checks are green.",
      chatThinkingDelayMs: 250,
      ttsDurationMs: 900,
    },
  });

  await runWithFailureCapture(handle, async () => {
    const { page, mic, routes, diag } = handle;
    const dock = page.locator('[role="region"][aria-label="Voice chat"]');
    const wakeBtn = dock.locator('button[aria-label="Wake Botley"]');

    await page.locator('button[aria-label="Start voice chat"]').click();
    // Clicking Voice starts awake (no Wake button); press Alt+Shift+V to enter Standby cleanly.
    await waitForOrbMode(page, "listening");
    await waitForDockText(page, "Listening ·");
    assert.equal(await wakeBtn.count(), 0, "Wake button must not show while start-awake listening");
    await page.keyboard.press("Alt+Shift+KeyV");
    await waitForOrbMode(page, "standby");
    await waitForDockText(page, "Standing by");
    await waitForDockText(page, 'Say "Botley" or tap Wake');

    // Baseline standby geometry (prominent Wake button, no data-wake-busy)
    await wakeBtn.waitFor({ state: "visible" });
    assert.equal(await wakeBtn.getAttribute("data-wake-busy"), null);
    const baselineWakeBox = await wakeBtn.boundingBox();
    const baselineDockBox = await dock.boundingBox();
    assert.ok(baselineWakeBox && baselineDockBox, "Standby Wake button and dock must have valid geometry");

    // 1. Unaddressed speech starts -> standby-hearing, NO visible "Standing by" / "Hearing you", Wake softened with zero layout jump
    diag.mark("unaddressed-speech-start");
    const chatterSpeech = mic.speak({ durationMs: 750, amplitude: 0.48, waitForEnd: true });
    await waitForOrbMode(page, "standby-hearing");
    await waitForDockText(page, 'Checking for "Botley"…');
    await waitForDockText(page, "Tap Wake to talk directly");
    assert.equal((await dock.innerText()).includes("Standing by"), false, "Must NOT show 'Standing by' while capturing");
    assert.equal((await dock.innerText()).includes("Hearing you"), false, "Must NOT show 'Hearing you' in standby");
    assert.equal(await wakeBtn.getAttribute("data-wake-busy"), "true", "Wake must be softened with data-wake-busy='true' while capturing");
    assert.equal(await wakeBtn.getAttribute("title"), 'Checking for "Botley" — click to wake immediately');

    const captureWakeBox = await wakeBtn.boundingBox();
    assert.ok(captureWakeBox, "Wake button remains mounted to prevent layout jump");
    assert.ok(
      Math.abs(captureWakeBox.x - baselineWakeBox.x) <= 2 &&
        Math.abs(captureWakeBox.width - baselineWakeBox.width) <= 2,
      `Wake button must not jump during capture (before=${JSON.stringify(baselineWakeBox)}, during=${JSON.stringify(captureWakeBox)})`,
    );
    await chatterSpeech;

    // 2. Silence commits clip -> /api/transcribe is gated in-flight -> Checking for "Botley"…, still NO visible "Standing by"
    await routes.waitForTranscribeCall(0, 10_000);
    await waitForDockText(page, 'Checking for "Botley"…');
    assert.equal(await dock.locator("[data-orb-mode]").getAttribute("data-orb-mode"), "standby-hearing");
    assert.equal((await dock.innerText()).includes("Standing by"), false, "Must NOT show 'Standing by' while checking wake word");
    assert.equal(await wakeBtn.getAttribute("data-wake-busy"), "true", "Wake stays softened while checking wake word");
    diag.mark("unaddressed-checking-wake");

    // 3. Release unaddressed transcript -> discarded silently, cleanly returns to quiet standby without layout jump
    releaseUnaddressedTranscribe();
    await waitForOrbMode(page, "standby");
    await waitForDockText(page, "Standing by");
    await waitForDockText(page, 'Say "Botley" or tap Wake');
    assert.equal(await wakeBtn.getAttribute("data-wake-busy"), null, "Wake returns to prominent state on quiet standby");
    assert.equal(routes.chatCalls.length, 0, "Unaddressed chatter must never submit a chat prompt");

    const returnedWakeBox = await wakeBtn.boundingBox();
    const returnedDockBox = await dock.boundingBox();
    assert.ok(returnedWakeBox && returnedDockBox);
    assert.ok(
      Math.abs(returnedWakeBox.x - baselineWakeBox.x) <= 2 &&
        Math.abs(returnedWakeBox.y - baselineWakeBox.y) <= 2 &&
        Math.abs(returnedDockBox.height - baselineDockBox.height) <= 2,
      "Returning to quiet standby must not introduce layout jumps",
    );

    // 4. Addressed speech -> wakes into thinking -> speaking -> awake listening; Wake MUST NOT be visible once awake
    diag.mark("addressed-speech-start");
    await mic.speak({ durationMs: 700, amplitude: 0.48, waitForEnd: true });
    await routes.waitForTranscribeCall(1, 10_000);

    await waitForOrbMode(page, "thinking");
    assert.equal(await wakeBtn.count(), 0, "Wake button must NOT be visible while thinking");

    await waitForOrbMode(page, "speaking");
    assert.equal(await wakeBtn.count(), 0, "Wake button must NOT be visible while speaking");

    await waitForOrbMode(page, "listening");
    assert.equal(await wakeBtn.count(), 0, "Wake button must NOT be visible during awake follow-up listening");
    assert.equal(routes.chatCalls.length, 1);
    assert.deepEqual(diag.getPageErrors(), [], "Expected zero uncaught page errors");
  });
});

// ─── Scenario 3: Ambient Stop-Word Interruption (PR #85) ───

test("Scenario 3: Ambient Dictate 'Stop' during active TTS playback interrupts immediately without submitting 'Stop' as a new prompt", async () => {
  const handle = await openVoiceScenario({
    name: "scenario-3-stop-word-interruption",
    threadId: server.plainThreadId,
    voicePrefs: {
      mode: "dictate",
      dictateEngine: "batch",
      ambientMode: true,
      ambientWakeWord: "Botley",
      cadence: "quick",
      earcons: false,
      responseStyle: "direct",
    },
    routeOpts: {
      transcriptions: [
        "read me the long deployment report",
        "Stop",
      ],
      chatReply: "Here is the detailed deployment report covering build artifacts, migrations, and post-deploy checks across every environment.",
      chatThinkingDelayMs: 200,
      // Long 6-second TTS clip so interruption is unmistakably faster than natural end.
      ttsDurationMs: 6_000,
    },
  });

  await runWithFailureCapture(handle, async () => {
    const { page, mic, routes, diag } = handle;

    await page.locator('button[aria-label="Start voice chat"]').click();
    // Ambient Dictate starts awake immediately: user can speak without saying "Botley".
    await waitForOrbMode(page, "listening");
    await waitForDockText(page, "Listening ·");

    // 1. Trigger a long spoken reply immediately without needing the wake word
    diag.mark("requesting-long-tts");
    await mic.speak({ durationMs: 700, amplitude: 0.48, waitForEnd: true });
    await routes.waitForTranscribeCall(0, 10_000);
    await waitForOrbMode(page, "speaking");
    const speakingStartedAt = Date.now();
    assert.equal(routes.chatCalls.length, 1);
    assert.equal(routes.speakCalls.length, 1);
    diag.mark("tts-speaking-active");

    // Wait briefly so Ambient speaking-watch is armed, then speak "Stop" mid-playback
    await page.waitForTimeout(350);
    diag.mark("speaking-stop-word");
    await mic.speakWav(generateSpeechWav({ durationMs: 420, amplitude: 0.55 }), { waitForEnd: true });

    // 2. Ambient speaking-watch commits after AMBIENT_SPEAKING_WATCH_MAX_SILENCE_MS (650ms) and transcribes "Stop"
    const stopTr = await routes.waitForTranscribeCall(1, 10_000);
    assert.ok(stopTr.wav?.valid && (stopTr.wav?.rms ?? 0) > 0.02, "Stop utterance must be captured as valid voiced WAV");

    // 3. Playback must halt promptly (far earlier than the 6s TTS duration) and show honest stop feedback
    await page.waitForFunction(
      () => {
        const region = document.querySelector('[role="region"][aria-label="Voice chat"]');
        const mode = region?.querySelector("[data-orb-mode]")?.getAttribute("data-orb-mode");
        return mode === "standby" || mode === "listening";
      },
      null,
      { timeout: 5_000 },
    );
    const interruptedAfterMs = Date.now() - speakingStartedAt;
    assert.ok(
      interruptedAfterMs < 4_500,
      `Stop word should interrupt 6s TTS well before natural end (interrupted after ${interruptedAfterMs}ms)`,
    );
    await waitForDockText(page, "Stopped reading", 3_000);
    diag.mark("tts-interrupted", { interruptedAfterMs });

    // 4. Confirm quiet stability: zero TTS echo submitted as a new user prompt and zero follow-up TTS calls
    await page.waitForTimeout(1_600);
    assert.equal(routes.chatCalls.length, 1, "Stop interruption must NOT echo TTS tail or 'Stop' as a new chat prompt");
    assert.equal(routes.speakCalls.length, 1, "No additional TTS playback should start after stop interruption");
    assert.deepEqual(diag.getPageErrors(), [], "Expected zero uncaught page errors");
  });
});

// ─── Scenario 4: Non-Interrupting Attention Queue + Orchestrator Quiet Default (PR #89) ───

test("Scenario 4: Orchestrator defaults to Quiet, queues unsolicited worker updates mid-speech without interrupting TTS, and verbosity popover cycles cleanly", async () => {
  type SessionItem = { id: string; role: "user" | "assistant"; text: string; ts: string };
  const transcriptItems: SessionItem[] = [
    {
      id: "sess_asst_0",
      role: "assistant",
      text: "Orchestrator standing by.",
      ts: new Date(Date.now() - 5_000).toISOString(),
    },
  ];
  let liveCursor = "c1";

  const handle = await openVoiceScenario({
    name: "scenario-4-orchestrator-attention-queue",
    threadId: server.orchestratorThreadId,
    voicePrefs: {
      mode: "dictate",
      dictateEngine: "batch",
      ambientMode: false,
      cadence: "thoughtful",
      verbosity: "auto",
      earcons: false,
    },
    routeOpts: {
      transcriptions: ["hold on, checking the release notes"],
      ttsDurationMs: 1_200,
    },
    beforeGoto: async (page) => {
      await page.route(`**/api/sessions/${server.orchestratorThreadId}`, async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            session: {
              harness: "claude",
              model: "claude-sonnet-4-6",
              cwd: server.workspaceRoot,
              closed_at: null,
            },
            pane: { live: null },
          }),
        });
      });

      await page.route(`**/api/sessions/${server.orchestratorThreadId}/transcript*`, async (route) => {
        const url = new URL(route.request().url());
        const after = url.searchParams.get("after");
        const items = after && after === liveCursor ? [] : transcriptItems;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            items,
            before_cursor: null,
            live_cursor: liveCursor,
          }),
        });
      });

      await page.route(`**/api/sessions/${server.orchestratorThreadId}/prompt`, async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true }),
        });
      });
    },
  });

  await runWithFailureCapture(handle, async () => {
    const { page, mic, routes, diag } = handle;
    const dock = page.locator('[role="region"][aria-label="Voice chat"]');

    // Wait for SessionView to mount its initial transcript before starting Voice Mode.
    await page.getByText("Orchestrator standing by.").waitFor({ state: "visible", timeout: 15_000 });

    await page.locator('button[aria-label="Start voice chat"]').click();
    await waitForOrbMode(page, "listening");
    diag.mark("orchestrator-voice-started");

    // 1. Verify Orchestrator default verbosity is Quiet in VoiceOrbDock popover
    const settingsBtn = dock.locator('button[aria-label="Voice settings"]');
    await settingsBtn.click();
    const dialog = page.locator('[role="dialog"][aria-label="Voice settings"]');
    await dialog.waitFor({ state: "visible" });
    await dialog.getByText("Orchestrator: Quiet").waitFor({ state: "visible" });

    const verbosityGroup = dialog.locator('[role="group"][aria-label="Voice verbosity"]');
    assert.equal(await verbosityGroup.getByRole("button", { name: "Auto" }).getAttribute("aria-pressed"), "true");
    await dialog.locator('button[aria-label="Close voice settings"]').click();
    await dialog.waitFor({ state: "hidden" });
    diag.mark("verified-orchestrator-quiet-default");

    // 2. User begins actively speaking (sustained 6s clip, stopped right after queue assertion so CI load never races)
    const activeSpeechPromise = mic.speak({ durationMs: 6_000, amplitude: 0.45, waitForEnd: true });
    await waitForDockText(page, "Listening… pause to send", 6_000);
    diag.mark("user-actively-capturing-speech");

    // 3. While user is mid-speech, push a real /api/inbox/stream SSE change (via POST /api/threads/:id/messages)
    // so SessionView fetches the mocked /api/sessions/:id/transcript containing the unsolicited P0 worker update.
    transcriptItems.push({
      id: "sess_asst_worker_1",
      role: "assistant",
      text: "Worker alpha is blocked waiting for API credentials.",
      ts: new Date().toISOString(),
    });
    liveCursor = "c2";

    const pushRes = await fetch(`${server.baseUrl}/api/threads/${server.orchestratorThreadId}/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `${server.cookieName}=${server.sessionToken}`,
        Origin: server.baseUrl,
      },
      body: JSON.stringify({
        messages: [
          {
            id: "e2e_orch_worker_update_1",
            role: "assistant",
            parts: [{ type: "text", text: "Worker alpha is blocked waiting for API credentials." }],
          },
        ],
      }),
    });
    assert.equal(pushRes.ok, true, `Inbox push message POST failed with HTTP ${pushRes.status}`);
    diag.mark("pushed-unsolicited-worker-update");

    // 4. Assert TTS does NOT interrupt mid-speech and queued-update badge surfaces cleanly
    const queuedBadge = dock.locator('span[aria-label="1 update queued"]');
    await queuedBadge.waitFor({ state: "visible", timeout: 8_000 });
    const micDuringQueue = await mic.getState();
    assert.ok(
      micDuringQueue.activeSources >= 1,
      `User must still be actively speaking when unsolicited update queues (activeSources=${micDuringQueue.activeSources})`,
    );
    assert.equal(await dock.locator("[data-orb-mode]").getAttribute("data-orb-mode"), "listening");
    assert.equal(routes.speakCalls.length, 0, "Unsolicited update MUST NOT interrupt user speech with TTS");
    await assertDockControlsDoNotOverlap(page);
    diag.mark("verified-non-interrupting-queue-badge");

    // Stop speech and discard the in-progress draft so we can cleanly test the verbosity dial
    await mic.stopSpeaking();
    await activeSpeechPromise.catch(() => {});
    const cancelBtn = dock.locator('button[aria-label="Cancel voice draft"]');
    if (await cancelBtn.isVisible().catch(() => false)) {
      await cancelBtn.click();
    }

    // 5. Cycle verbosity (Quiet / Summary / Full) via the VoiceOrbDock popover
    await settingsBtn.click();
    await dialog.waitFor({ state: "visible" });

    for (const tier of ["Quiet", "Summary", "Full"] as const) {
      const btn = verbosityGroup.getByRole("button", { name: tier });
      await btn.click();
      assert.equal(await btn.getAttribute("aria-pressed"), "true", `Verbosity "${tier}" button should be pressed`);
      assert.equal(
        await dock.locator('button[aria-label*="Voice output overrides"]').count(),
        0,
        "Inline Voice output overrides pill must not clutter the dock header",
      );
      await page.waitForFunction(
        (expected) => {
          const trigger = document.querySelector('[role="region"][aria-label="Voice chat"] button[aria-label="Voice settings"]');
          return trigger?.getAttribute("title")?.includes(expected) ?? false;
        },
        `Voice settings — ${tier}`,
        { timeout: 5_000 },
      );
    }

    await dialog.locator('button[aria-label="Close voice settings"]').click();
    await dialog.waitFor({ state: "hidden" });
    await assertDockControlsDoNotOverlap(page);
    assert.deepEqual(diag.getPageErrors(), [], "Expected zero uncaught page errors");
  });
});

// ─── Scenario 5: Diagnostic Failure Capture ───

test("Scenario 5: Diagnostic tracer records timestamped DOM/orb-state transitions and saves failure screenshot + JSON timeline", async () => {
  const diagDir = mkdtempSync(join(tmpdir(), "agents-voice-e2e-diag-verify-"));
  const handle = await openVoiceScenario({
    name: "scenario-5-diagnostic-capture",
    threadId: server.plainThreadId,
    voicePrefs: {
      mode: "dictate",
      dictateEngine: "batch",
      ambientMode: true,
      ambientWakeWord: "Botley",
      cadence: "quick",
      earcons: false,
    },
    routeOpts: {
      transcriptions: ["unaddressed background chatter"],
    },
  });

  try {
    const { page, mic, routes, diag } = handle;
    await page.locator('button[aria-label="Start voice chat"]').click();
    await waitForOrbMode(page, "listening");
    await page.keyboard.press("Alt+Shift+KeyV");
    await waitForOrbMode(page, "standby");
    diag.mark("entered-standby");

    // Drive a real audio transition standby -> standby-hearing -> standby
    await mic.speak({ durationMs: 650, amplitude: 0.45, waitForEnd: true });
    await routes.waitForTranscribeCall(0, 10_000);
    await waitForOrbMode(page, "standby");
    diag.mark("returned-to-standby");

    // Trigger a deliberate diagnostic failure capture into our isolated temp directory
    const result = await diag.captureFailureArtifacts(
      new Error("Synthetic diagnostic verification error"),
      diagDir,
    );

    assert.equal(existsSync(result.screenshotPath), true, "Failure screenshot file must exist");
    assert.equal(existsSync(result.timelinePath), true, "Failure JSON timeline file must exist");

    // Validate PNG signature (89 50 4E 47 0D 0A 1A 0A)
    const pngBytes = readFileSync(result.screenshotPath);
    assert.ok(pngBytes.byteLength > 1_000, `Screenshot should be a real rendered PNG, got ${pngBytes.byteLength} bytes`);
    assert.deepEqual(
      [...pngBytes.subarray(0, 8)],
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      "Failure screenshot must have valid PNG magic bytes",
    );

    // Validate structured JSON timeline contents
    const parsed = JSON.parse(readFileSync(result.timelinePath, "utf8")) as typeof result.timeline;
    assert.equal(parsed.scenario, "scenario-5-diagnostic-capture");
    assert.match(parsed.error ?? "", /Synthetic diagnostic verification error/);
    assert.ok(Array.isArray(parsed.transitions) && parsed.transitions.length >= 2, "Timeline must capture DOM/orb transitions");
    const observedModes = parsed.transitions.map((t) => t.orbMode).filter(Boolean);
    assert.ok(observedModes.includes("standby"), `Timeline must include standby, got ${observedModes.join(", ")}`);
    assert.ok(observedModes.includes("standby-hearing"), `Timeline must include standby-hearing, got ${observedModes.join(", ")}`);
    assert.deepEqual(
      parsed.markers.map((m) => m.label),
      ["entered-standby", "returned-to-standby"],
    );
    assert.ok(Array.isArray(parsed.consoleErrors), "Timeline must include consoleErrors array");
    assert.ok(Array.isArray(parsed.pageErrors), "Timeline must include pageErrors array");
  } finally {
    await handle.cleanup();
    rmSync(diagDir, { recursive: true, force: true });
  }
});
