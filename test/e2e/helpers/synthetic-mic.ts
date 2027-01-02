/**
 * Real-Chromium Web Audio synthetic-human microphone bridge.
 *
 * Wraps `navigator.mediaDevices.getUserMedia` inside the browser with a real
 * `AudioContext` + `MediaStreamAudioDestinationNode` graph so tests can feed
 * programmatically generated PCM WAV buffers on cue straight into the app's
 * real `AnalyserNode`, `AudioWorkletNode`, `VoiceCaptureController`, and VAD.
 */

import type { Page } from "playwright-core";
import { generateSpeechWav, type SyntheticSpeechWavOptions } from "./wav-fixtures";

export type SyntheticMicState = {
  installed: boolean;
  contextState: string;
  getUserMediaCalls: number;
  activeSources: number;
  playedClips: number;
};

/**
 * Injected via `context.addInitScript` before page scripts run.
 * Keeps a continuous zero-gain keeper connected so Chromium always clocks
 * downstream AudioWorklet / AnalyserNode frames during silence, then mixes
 * decoded PCM WAV clips into the same bus whenever the test speaks.
 */
export const SYNTHETIC_MIC_INIT_SCRIPT = `(() => {
  if (window.__voiceE2eMic) return;

  const state = {
    ctx: null,
    masterBus: null,
    keeper: null,
    getUserMediaCalls: 0,
    playedClips: 0,
    activeSources: new Set(),
  };

  function ensureGraph() {
    if (!state.ctx || state.ctx.state === "closed") {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      state.ctx = new AudioCtx();
      state.masterBus = state.ctx.createGain();
      state.masterBus.gain.value = 1;

      const osc = state.ctx.createOscillator();
      osc.frequency.value = 1;
      const silentGain = state.ctx.createGain();
      silentGain.gain.value = 0;
      osc.connect(silentGain);
      silentGain.connect(state.masterBus);
      osc.start();
      state.keeper = osc;
    }
    if (state.ctx.state === "suspended") {
      state.ctx.resume().catch(() => {});
    }
    return state.ctx;
  }

  function createLiveMicStream() {
    const ctx = ensureGraph();
    const dest = ctx.createMediaStreamDestination();
    state.masterBus.connect(dest);
    return dest.stream;
  }

  const mediaDevices = navigator.mediaDevices;
  if (mediaDevices && typeof mediaDevices.getUserMedia === "function") {
    const origGetUserMedia = mediaDevices.getUserMedia.bind(mediaDevices);
    mediaDevices.getUserMedia = async (constraints) => {
      if (constraints && constraints.audio && !constraints.video) {
        state.getUserMediaCalls += 1;
        return createLiveMicStream();
      }
      return origGetUserMedia(constraints);
    };
  }

  window.__voiceE2eMic = {
    async playWavBase64(b64, waitForEnd) {
      const ctx = ensureGraph();
      if (ctx.state === "suspended") {
        await ctx.resume();
      }
      const binary = atob(b64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const audioBuffer = await ctx.decodeAudioData(bytes.buffer.slice(0));
      const src = ctx.createBufferSource();
      src.buffer = audioBuffer;
      src.connect(state.masterBus);
      state.activeSources.add(src);
      state.playedClips += 1;

      const ended = new Promise((resolve) => {
        src.onended = () => {
          state.activeSources.delete(src);
          try { src.disconnect(); } catch {}
          resolve();
        };
      });
      src.start();
      if (waitForEnd) {
        await ended;
      }
      return { durationMs: Math.round(audioBuffer.duration * 1000) };
    },

    stopSpeaking() {
      for (const src of [...state.activeSources]) {
        try { src.stop(); } catch {}
        try { src.disconnect(); } catch {}
      }
      state.activeSources.clear();
    },

    getState() {
      return {
        installed: true,
        contextState: state.ctx ? state.ctx.state : "uninitialized",
        getUserMediaCalls: state.getUserMediaCalls,
        activeSources: state.activeSources.size,
        playedClips: state.playedClips,
      };
    },
  };
})();`;

export class SyntheticHumanMic {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  /** Feed a raw RIFF/WAVE PCM byte array into the browser's live microphone MediaStream. */
  async speakWav(wavBytes: Uint8Array, opts: { waitForEnd?: boolean } = {}): Promise<{ durationMs: number }> {
    const b64 = Buffer.from(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength).toString("base64");
    const waitForEnd = opts.waitForEnd ?? true;
    return await this.page.evaluate(
      async ({ payload, wait }) => {
        const api = (window as unknown as {
          __voiceE2eMic?: {
            playWavBase64: (b: string, w: boolean) => Promise<{ durationMs: number }>;
          };
        }).__voiceE2eMic;
        if (!api) throw new Error("Synthetic mic init script was not installed on this page.");
        return await api.playWavBase64(payload, wait);
      },
      { payload: b64, wait: waitForEnd },
    );
  }

  /** Generate a programmatic speech-like PCM WAV fixture and play it into the mic. */
  async speak(opts: SyntheticSpeechWavOptions & { waitForEnd?: boolean } = {}): Promise<{ durationMs: number }> {
    const wav = generateSpeechWav(opts);
    return await this.speakWav(wav, { waitForEnd: opts.waitForEnd ?? true });
  }

  /** Immediately stop any active synthetic speech source so the mic returns to exact silence. */
  async stopSpeaking(): Promise<void> {
    await this.page.evaluate(() => {
      const api = (window as unknown as { __voiceE2eMic?: { stopSpeaking: () => void } }).__voiceE2eMic;
      api?.stopSpeaking();
    });
  }

  async getState(): Promise<SyntheticMicState> {
    return await this.page.evaluate(() => {
      const api = (window as unknown as { __voiceE2eMic?: { getState: () => SyntheticMicState } }).__voiceE2eMic;
      if (!api) {
        return {
          installed: false,
          contextState: "missing",
          getUserMediaCalls: 0,
          activeSources: 0,
          playedClips: 0,
        };
      }
      return api.getState();
    });
  }
}
