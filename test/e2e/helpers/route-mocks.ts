/**
 * Playwright `page.route` interceptors for Voice UX E2E tests.
 *
 * Intercepts external/vendor AI endpoints (`/api/transcribe`,
 * `/api/voice/speak`, `/api/voice/realtime/session`, `/api/voice/live/session`,
 * `/api/chat`, `/api/chat/stop`, plus `/api/sessions/*` in the Orchestrator
 * scenario) so every browser hook, AudioWorklet, VAD, React component, and CSS
 * rule runs live.
 */

import type { Page, Route } from "playwright-core";
import {
  extractMultipartFileBytes,
  generateTtsWav,
  inspectWavBuffer,
  type WavInspection,
} from "./wav-fixtures";

export type TranscribeRecord = {
  index: number;
  text: string;
  wav: WavInspection | null;
  byteLength: number;
};

export type SpeakRecord = {
  index: number;
  text: string;
  durationMs: number;
};

export type ChatRecord = {
  index: number;
  userText: string;
  replyText: string;
};

export type ScriptedTranscribeEntry =
  | string
  | {
      text: string;
      /** Optional delay before returning transcription (ms). */
      delayMs?: number;
      /** Optional gate promise; route waits until resolved (lets tests assert in-flight UI). */
      gate?: Promise<void>;
    };

export type VoiceRouteHarnessOptions = {
  /** Queue of transcripts returned by successive `POST /api/transcribe` calls. */
  transcriptions?: ScriptedTranscribeEntry[];
  /** Reply text returned by `POST /api/chat` (or dynamic function of the user prompt). */
  chatReply?: string | ((userText: string, turnIndex: number) => string);
  /** Artificial thinking delay before `POST /api/chat` streams its assistant reply (ms). */
  chatThinkingDelayMs?: number;
  /** Duration of synthesized TTS WAV returned by `POST /api/voice/speak` (ms). */
  ttsDurationMs?: number | ((text: string, index: number) => number);
};

export type VoiceRouteHarness = {
  transcribeCalls: TranscribeRecord[];
  speakCalls: SpeakRecord[];
  chatCalls: ChatRecord[];
  pushTranscription: (entry: ScriptedTranscribeEntry) => void;
  setChatReply: (reply: string | ((userText: string, turnIndex: number) => string)) => void;
  setTtsDurationMs: (ms: number) => void;
  waitForTranscribeCall: (index: number, timeoutMs?: number) => Promise<TranscribeRecord>;
};

/** Format a valid AI SDK v6 UIMessageStream SSE response body. */
export function buildUiMessageSseBody(messageId: string, text: string): string {
  const textId = `txt_${messageId}`;
  const events = [
    { type: "start", messageId },
    { type: "start-step" },
    { type: "text-start", id: textId },
    { type: "text-delta", id: textId, delta: text },
    { type: "text-end", id: textId },
    { type: "finish-step" },
    { type: "finish" },
  ];
  return `${events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join("")}data: [DONE]\n\n`;
}

function extractLastUserTextFromChatBody(raw: string | null): string {
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw) as {
      messages?: Array<{ role?: string; content?: string; parts?: Array<{ type?: string; text?: string }> }>;
    };
    const msgs = parsed.messages ?? [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const msg = msgs[i];
      if (!msg || msg.role !== "user") continue;
      if (typeof msg.content === "string" && msg.content.trim()) return msg.content.trim();
      const parts = msg.parts ?? [];
      const text = parts
        .filter((p) => p?.type === "text" && typeof p.text === "string")
        .map((p) => p.text)
        .join("")
        .trim();
      if (text) return text;
    }
  } catch {
    // Ignore malformed payload.
  }
  return "";
}

export async function installVoiceRouteMocks(
  page: Page,
  opts: VoiceRouteHarnessOptions = {},
): Promise<VoiceRouteHarness> {
  const queue: ScriptedTranscribeEntry[] = [...(opts.transcriptions ?? [])];
  const transcribeCalls: TranscribeRecord[] = [];
  const speakCalls: SpeakRecord[] = [];
  const chatCalls: ChatRecord[] = [];
  const transcribeWaiters = new Map<number, Array<(rec: TranscribeRecord) => void>>();

  let chatReply = opts.chatReply ?? "All systems are green and ready for your next step.";
  const chatThinkingDelayMs = opts.chatThinkingDelayMs ?? 450;
  let ttsDurationMs: number | ((text: string, index: number) => number) = opts.ttsDurationMs ?? 1_600;

  const notifyTranscribe = (rec: TranscribeRecord) => {
    const list = transcribeWaiters.get(rec.index);
    if (!list) return;
    transcribeWaiters.delete(rec.index);
    for (const resolve of list) resolve(rec);
  };

  // Offline stubs for vendor Realtime / Live session routes (no live OpenAI/Gemini/xAI traffic).
  await page.route("**/api/voice/realtime/session", async (route: Route) => {
    await route.fulfill({
      status: 501,
      contentType: "application/json",
      body: JSON.stringify({ error: "Realtime streaming disabled in offline E2E harness" }),
    });
  });

  await page.route("**/api/voice/live/session", async (route: Route) => {
    await route.fulfill({
      status: 501,
      contentType: "application/json",
      body: JSON.stringify({ error: "Live session disabled in offline E2E harness" }),
    });
  });

  await page.route("**/api/transcribe", async (route: Route) => {
    const req = route.request();
    const ct = req.headers()["content-type"] || "";
    const rawBuf = req.postDataBuffer() ?? Buffer.alloc(0);
    const wavBytes = extractMultipartFileBytes(rawBuf, ct);
    const wav = wavBytes ? inspectWavBuffer(wavBytes) : null;

    const entry = queue.shift() ?? "";
    const text = typeof entry === "string" ? entry : entry.text;
    const record: TranscribeRecord = {
      index: transcribeCalls.length,
      text,
      wav,
      byteLength: wavBytes?.byteLength ?? rawBuf.byteLength,
    };
    transcribeCalls.push(record);
    notifyTranscribe(record);

    if (typeof entry !== "string") {
      if (entry.gate) await entry.gate;
      if (entry.delayMs && entry.delayMs > 0) {
        await new Promise((r) => setTimeout(r, entry.delayMs));
      }
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ text }),
    });
  });

  await page.route("**/api/voice/speak", async (route: Route) => {
    let text = "";
    try {
      const payload = route.request().postDataJSON() as { text?: string };
      text = String(payload?.text ?? "");
    } catch {
      text = "";
    }
    const index = speakCalls.length;
    const durationMs = typeof ttsDurationMs === "function" ? ttsDurationMs(text, index) : ttsDurationMs;
    speakCalls.push({ index, text, durationMs });

    const wavBytes = generateTtsWav({ durationMs });
    await route.fulfill({
      status: 200,
      contentType: "audio/wav",
      body: Buffer.from(wavBytes),
    });
  });

  await page.route("**/api/chat", async (route: Route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    const userText = extractLastUserTextFromChatBody(route.request().postData());
    const index = chatCalls.length;
    const replyText = typeof chatReply === "function" ? chatReply(userText, index) : chatReply;
    chatCalls.push({ index, userText, replyText });

    if (chatThinkingDelayMs > 0) {
      await new Promise((r) => setTimeout(r, chatThinkingDelayMs));
    }

    const msgId = `e2e_asst_${index + 1}_${Date.now()}`;
    await route.fulfill({
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "x-vercel-ai-ui-message-stream": "v1",
      },
      body: buildUiMessageSseBody(msgId, replyText),
    });
  });

  // Never let stop-chat or steer routes fail in offline tests.
  await page.route("**/api/chat/stop", async (route: Route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true }),
    });
  });

  return {
    transcribeCalls,
    speakCalls,
    chatCalls,
    pushTranscription: (entry) => {
      queue.push(entry);
    },
    setChatReply: (reply) => {
      chatReply = reply;
    },
    setTtsDurationMs: (ms) => {
      ttsDurationMs = ms;
    },
    waitForTranscribeCall: (index, timeoutMs = 15_000) => {
      const existing = transcribeCalls[index];
      if (existing) return Promise.resolve(existing);
      return new Promise<TranscribeRecord>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for /api/transcribe call #${index} (saw ${transcribeCalls.length})`));
        }, timeoutMs);
        timer.unref();
        const list = transcribeWaiters.get(index) ?? [];
        list.push((rec) => {
          clearTimeout(timer);
          resolve(rec);
        });
        transcribeWaiters.set(index, list);
      });
    },
  };
}
