"use client";

/**
 * Live-streaming composer dictation hook:
 * Uses the continuous 16 kHz AudioWorklet pre-roll capture (`lib/voice-capture.ts`)
 * + `OpenAiRealtimeSttAdapter` (`gpt-live-transcribe` over WebRTC) to stream words
 * directly into the composer textarea as you speak, with ordered clause commits,
 * drop/idle-hangup recovery, Pause/Resume, free local WAV `/api/transcribe` safety
 * net, and seamless MediaRecorder fallback when AudioWorklet or running AudioContext
 * is unavailable.
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { pickRecorderMimeType } from "@/lib/dictation";
import { createVadState, stepVad, type VadConfig, type VadState } from "@/lib/voice";
import {
  attachWorkletCapture,
  DEFAULT_PRE_ROLL_MS,
  type AttachedWorkletCapture,
} from "@/lib/voice-capture";
import {
  OpenAiRealtimeSttAdapter,
  type StreamingSttAdapter,
  type StreamingSttItemInterim,
  type StreamingSttStatus,
} from "@/lib/voice-live-transcribe";

export type DictationState = "idle" | "recording" | "paused" | "transcribing";
export type DictationMode = "streaming" | "batch";

/** Auto-stop so a forgotten recording (or paused mic) can't run indefinitely. */
export const DICTATION_MAX_MS = 5 * 60 * 1000;
const AUDIO_BITS_PER_SECOND = 48_000;
const VAD_POLL_MS = 60;
const DRAIN_RTP_SETTLE_MS = 180;
const STREAMING_RECONNECT_SAFETY_MARGIN_MS = 150;
const STREAMING_TAIL_PAD_MS = 250;
const MIN_USER_STOP_UTTERANCE_MS = 180;
const AUDIO_CTX_RESUME_TIMEOUT_MS = 400;

const DICTATION_VAD_CONFIG: VadConfig = {
  speechThreshold: 0.025,
  minSpeechMs: 250,
  silenceCommitMs: 1_800,
  chunkPauseMs: null,
  maxTurnMs: 45_000,
};

const noopSubscribe = () => () => {};
// getUserMedia only exists in secure contexts (https or localhost).
const browserSupports = () =>
  typeof window !== "undefined" &&
  !!navigator.mediaDevices?.getUserMedia &&
  (typeof MediaRecorder !== "undefined" || typeof AudioWorkletNode !== "undefined");

function micErrorMessage(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "Microphone access is blocked. Allow it in your browser's site settings.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone found.";
  if (name === "NotReadableError") return "The microphone is in use by another app.";
  return "Couldn't start recording.";
}

function sampleAnalyserRms(analyser: AnalyserNode | null, buf: Uint8Array<ArrayBuffer> | null): { rms: number; buf: Uint8Array<ArrayBuffer> | null } {
  if (!analyser) return { rms: 0, buf };
  const target = buf && buf.length === analyser.fftSize ? buf : new Uint8Array(analyser.fftSize);
  analyser.getByteTimeDomainData(target);
  let sum = 0;
  for (let i = 0; i < target.length; i++) {
    const v = (target[i] - 128) / 128;
    sum += v * v;
  }
  return { rms: Math.sqrt(sum / target.length), buf: target };
}

function computeTrimTrailingMs(lastVoicedAt: number | null, nowMs: number = Date.now()): number {
  if (lastVoicedAt === null) return 0;
  return Math.max(0, nowMs - lastVoicedAt - STREAMING_TAIL_PAD_MS);
}

type BufferedSlotResult =
  | { kind: "commit"; text: string }
  | { kind: "error" }
  | { kind: "skip" };

export type DictationCallbacks = {
  /** Fired as live streaming interim text arrives for a speaking utterance slot. */
  onInterimText?: (slotId: number, text: string) => void;
  /** Fired in strict slot order when an utterance commits its finalized text. */
  onSegmentCommit: (slotId: number, text: string) => void;
  /** Fired in strict slot order when a slot fails transcription (preserves any already-visible live text). */
  onSegmentError?: (slotId: number) => void;
  /** Fired when explicit Done completes so the composer can restore focus. */
  onSessionDone?: () => void;
  /** Fired when Cancel discards the active dictation session. */
  onCancelSession?: () => void;
};

export type UseDictationOptions = {
  /** Enable live WebRTC streaming transcription when supported (default true). */
  streamingEnabled?: boolean;
  /** Max paused inactivity duration before auto-finalizing to release the mic (ms). Default DICTATION_MAX_MS. */
  maxPausedMs?: number;
  /** Injectable dependencies for deterministic unit/hook tests. */
  fetchImpl?: typeof fetch;
  attachWorklet?: typeof attachWorkletCapture;
  createStreamingAdapter?: (opts: {
    onInterimText: (text: string) => void;
    onItemInterimText: (info: StreamingSttItemInterim) => void;
    onStatusChange: (status: StreamingSttStatus) => void;
    transcribeFallbackWav: (wav: Blob, signal: AbortSignal) => Promise<string>;
  }) => StreamingSttAdapter;
  vadConfig?: Partial<VadConfig>;
};

export function useDictation(
  callbacksOrOnTranscript: ((text: string) => void) | DictationCallbacks,
  options: UseDictationOptions = {},
) {
  const supported = useSyncExternalStore(noopSubscribe, browserSupports, () => false);
  const [state, setState] = useState<DictationState>("idle");
  const [streamingStatus, setStreamingStatus] = useState<StreamingSttStatus>("idle");
  const [canPause, setCanPause] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);

  const callbacksRef = useRef<DictationCallbacks>(
    typeof callbacksOrOnTranscript === "function"
      ? { onSegmentCommit: (_slotId, text) => callbacksOrOnTranscript(text) }
      : callbacksOrOnTranscript,
  );
  callbacksRef.current =
    typeof callbacksOrOnTranscript === "function"
      ? { onSegmentCommit: (_slotId, text) => callbacksOrOnTranscript(text) }
      : callbacksOrOnTranscript;

  const streamingEnabledRef = useRef<boolean>(options.streamingEnabled ?? true);
  streamingEnabledRef.current = options.streamingEnabled ?? true;
  const maxPausedMsRef = useRef<number>(options.maxPausedMs ?? DICTATION_MAX_MS);
  maxPausedMsRef.current = options.maxPausedMs ?? DICTATION_MAX_MS;
  const fetchImplRef = useRef<typeof fetch>(options.fetchImpl ?? ((...args) => fetch(...args)));
  fetchImplRef.current = options.fetchImpl ?? ((...args) => fetch(...args));
  const attachWorkletRef = useRef<typeof attachWorkletCapture>(options.attachWorklet ?? attachWorkletCapture);
  attachWorkletRef.current = options.attachWorklet ?? attachWorkletCapture;
  const createAdapterRef = useRef(options.createStreamingAdapter);
  createAdapterRef.current = options.createStreamingAdapter;
  const vadConfigRef = useRef<VadConfig>({ ...DICTATION_VAD_CONFIG, ...(options.vadConfig ?? {}) });
  vadConfigRef.current = { ...DICTATION_VAD_CONFIG, ...(options.vadConfig ?? {}) };

  const stateRef = useRef<DictationState>("idle");
  const sessionGenRef = useRef(0);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  /** Live input analyser while recording/paused (null when idle), for level meters and VAD. */
  const analyserRef = useRef<AnalyserNode | null>(null);
  const workletRef = useRef<AttachedWorkletCapture | null>(null);
  const adapterRef = useRef<StreamingSttAdapter | null>(null);

  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const vadTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pausedTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const vadStateRef = useRef<VadState>(createVadState(0));
  const vadBufRef = useRef<Uint8Array<ArrayBuffer> | null>(null);

  const accumulatedElapsedRef = useRef(0);
  const segmentTimerStartRef = useRef<number | null>(null);

  const nextSlotIdRef = useRef(1);
  const activeSlotIdRef = useRef(1);
  const gateSlotIdRef = useRef(1);
  const nextReleaseSlotRef = useRef(1);
  const bufferedResultsRef = useRef<Map<number, BufferedSlotResult>>(new Map());
  const itemSlotMapRef = useRef<Map<string, number>>(new Map());
  const sawItemInterimRef = useRef(false);

  const utteranceStartedAtRef = useRef(0);
  const speechOnsetAtRef = useRef<number | null>(null);
  const utteranceStreamingDisabledRef = useRef(false);
  const lastVoicedAtRef = useRef<number | null>(null);
  const gateOpenRef = useRef(false);
  const drainingRef = useRef(false);
  const drainChainRef = useRef<Promise<void>>(Promise.resolve());
  const pendingCommitsRef = useRef<Set<Promise<void>>>(new Set());
  const activeControllersRef = useRef<Set<AbortController>>(new Set());
  const sessionHadSpeechRef = useRef(false);
  const sessionHadErrorRef = useRef(false);
  const cancelledRef = useRef(false);
  const stopInFlightRef = useRef(false);

  const updateState = useCallback((next: DictationState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const clearPausedTimeout = useCallback(() => {
    if (pausedTimeoutRef.current !== null) {
      clearTimeout(pausedTimeoutRef.current);
      pausedTimeoutRef.current = null;
    }
  }, []);

  const stopTimers = useCallback(() => {
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = null;
    if (vadTimerRef.current) clearInterval(vadTimerRef.current);
    vadTimerRef.current = null;
    clearPausedTimeout();
    if (segmentTimerStartRef.current !== null) {
      accumulatedElapsedRef.current += Math.max(0, Date.now() - segmentTimerStartRef.current);
      segmentTimerStartRef.current = null;
    }
  }, [clearPausedTimeout]);

  const abortPendingFetches = useCallback(() => {
    for (const c of activeControllersRef.current) {
      try { c.abort(); } catch { /* noop */ }
    }
    activeControllersRef.current.clear();
  }, []);

  const releaseMicAndWorklet = useCallback(() => {
    stopTimers();
    gateOpenRef.current = false;
    drainingRef.current = false;
    try { workletRef.current?.dispose(); } catch { /* noop */ }
    workletRef.current = null;
    try { sourceNodeRef.current?.disconnect(); } catch { /* noop */ }
    sourceNodeRef.current = null;
    analyserRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    void audioCtxRef.current?.close().catch(() => {});
    audioCtxRef.current = null;
    setCanPause(false);
  }, [stopTimers]);

  const disconnectStreaming = useCallback(() => {
    const adapter = adapterRef.current;
    adapterRef.current = null;
    gateOpenRef.current = false;
    itemSlotMapRef.current.clear();
    setStreamingStatus("idle");
    if (adapter) {
      void adapter.disconnect().catch(() => {});
    }
  }, []);

  /** Release completed or failed slots strictly in slotId order so fast/slow paths never invert text. */
  const enqueueSlotResult = useCallback((gen: number, slotId: number, result: BufferedSlotResult) => {
    if (gen !== sessionGenRef.current) return;
    bufferedResultsRef.current.set(slotId, result);
    while (
      gen === sessionGenRef.current &&
      bufferedResultsRef.current.has(nextReleaseSlotRef.current)
    ) {
      const id = nextReleaseSlotRef.current;
      const entry = bufferedResultsRef.current.get(id)!;
      bufferedResultsRef.current.delete(id);
      nextReleaseSlotRef.current = id + 1;
      if (entry.kind === "commit") {
        if (entry.text) sessionHadSpeechRef.current = true;
        callbacksRef.current.onSegmentCommit(id, entry.text);
      } else if (entry.kind === "error") {
        sessionHadErrorRef.current = true;
        callbacksRef.current.onSegmentError?.(id);
      }
    }
  }, []);

  const transcribeViaApi = useCallback(async (clip: Blob, signal?: AbortSignal): Promise<string> => {
    const controller = new AbortController();
    activeControllersRef.current.add(controller);
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    try {
      const form = new FormData();
      form.append("file", clip, "dictation");
      const res = await fetchImplRef.current("/api/transcribe", {
        method: "POST",
        body: form,
        signal: controller.signal,
      });
      const data = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
      if (!res.ok) throw new Error(data.error || `Transcription failed (HTTP ${res.status})`);
      return typeof data.text === "string" ? data.text.trim() : "";
    } finally {
      if (signal) signal.removeEventListener("abort", onExternalAbort);
      activeControllersRef.current.delete(controller);
    }
  }, []);

  const openStreamingGateForCurrentUtterance = useCallback(async (gen: number, adapter: StreamingSttAdapter) => {
    if (gen !== sessionGenRef.current || stateRef.current !== "recording") return;
    if (drainingRef.current || gateOpenRef.current || utteranceStreamingDisabledRef.current) return;
    const worklet = workletRef.current;
    if (!worklet?.delayTrack) return;
    if (!adapter.isConnected()) return;

    const budgetMs = Math.max(0, worklet.ringCapacityMs - STREAMING_RECONNECT_SAFETY_MARGIN_MS);
    const originMs = speechOnsetAtRef.current ?? utteranceStartedAtRef.current;
    const elapsedSinceOrigin = Math.max(0, Date.now() - originMs);
    // If speech has already outgrown the delay ring (slow initial connect or mid-utterance drop),
    // finish this utterance from M1's full-length local WAV so opening words are never clipped.
    if (elapsedSinceOrigin > budgetMs) {
      utteranceStreamingDisabledRef.current = true;
      return;
    }

    const attachedOk = await adapter.openAudioGate(worklet.delayTrack);
    if (!attachedOk) return;
    if (
      gen !== sessionGenRef.current ||
      stateRef.current !== "recording" ||
      drainingRef.current ||
      gateOpenRef.current ||
      utteranceStreamingDisabledRef.current
    ) {
      void adapter.closeAudioGate();
      return;
    }

    const postAttachElapsed = Math.max(0, Date.now() - (speechOnsetAtRef.current ?? utteranceStartedAtRef.current));
    if (postAttachElapsed > budgetMs) {
      utteranceStreamingDisabledRef.current = true;
      void adapter.closeAudioGate();
      return;
    }

    const preRollMs = Math.min(budgetMs, postAttachElapsed + 150);
    gateSlotIdRef.current = activeSlotIdRef.current;
    gateOpenRef.current = true;
    worklet.openGate(preRollMs);
  }, []);

  const commitActiveUtterance = useCallback((opts: {
    reason: "pause_vad" | "max_turn" | "pause_btn" | "done";
    pauseWorkletAfterDrain?: boolean;
  }) => {
    const gen = sessionGenRef.current;
    const worklet = workletRef.current;
    if (!worklet) return;

    const slotId = activeSlotIdRef.current;
    const wasGateOpen = gateOpenRef.current;
    const adapter = adapterRef.current;
    const vad = vadStateRef.current;
    const lastVoicedAt = lastVoicedAtRef.current;
    const utteranceElapsed = Math.max(0, Date.now() - utteranceStartedAtRef.current);
    const isUserStop = opts.reason === "done" || opts.reason === "pause_btn";

    const hasLikelySpeech =
      vad.speechDetected ||
      (isUserStop && utteranceElapsed >= MIN_USER_STOP_UTTERANCE_MS);

    const clip = hasLikelySpeech
      ? worklet.capture.takeSegment({
          keepCapturing: opts.reason === "max_turn",
          trimSilence: opts.reason !== "max_turn",
          includeRingFallback: isUserStop,
        })
      : null;

    // Reset per-utterance capture tracking for the next clause when staying active.
    const nowMs = Date.now();
    vadStateRef.current = createVadState(nowMs);
    lastVoicedAtRef.current = null;
    speechOnsetAtRef.current = null;
    utteranceStreamingDisabledRef.current = false;
    utteranceStartedAtRef.current = nowMs;
    if (opts.reason === "pause_vad" || opts.reason === "max_turn") {
      activeSlotIdRef.current = nextSlotIdRef.current++;
      // On pause_vad, stay in continuous pre-roll ring mode until speech resumes (zero idle silence buffered).
      // On max_turn, keep capturing continuously from the watermark with zero gap.
      if (opts.reason === "max_turn" && !worklet.capture.isCapturing) {
        worklet.capture.beginUtterance({ preRollMs: 0 });
      }
    }

    // Never commit pure silence (even if the gate was open before speech started) to avoid hallucinated text.
    const hasSpokenEvidence = vad.speechDetected || Boolean(clip);
    if (!hasSpokenEvidence) {
      if (wasGateOpen) {
        gateOpenRef.current = false;
        worklet.closeGate({ advanceWatermark: true });
        adapter?.discardUncommitted();
        void adapter?.closeAudioGate();
      }
      if (opts.pauseWorkletAfterDrain) {
        worklet.setPaused(true);
      }
      enqueueSlotResult(gen, slotId, { kind: "skip" });
      return;
    }

    if (wasGateOpen && adapter?.isConnected()) {
      gateOpenRef.current = false;
      const trimTrailingMs =
        opts.reason === "pause_vad" ? computeTrimTrailingMs(lastVoicedAt) : 0;

      let resolveCommitDone!: () => void;
      const trackPromise = new Promise<void>((resolve) => {
        resolveCommitDone = resolve;
      });
      pendingCommitsRef.current.add(trackPromise);

      const prevDrain = drainChainRef.current;
      const drainAndCommit = prevDrain.then(async () => {
        if (gen !== sessionGenRef.current) return null;
        drainingRef.current = true;
        let drainSamples = 0;
        let drainCancelled = false;
        try {
          const drain = await worklet.drainGate(
            trimTrailingMs > 0 ? { trimTrailingMs } : undefined,
          );
          drainSamples = drain.samplesEmitted;
          drainCancelled = Boolean(drain.cancelled);
          if (drainSamples > 0 && !drainCancelled && gen === sessionGenRef.current) {
            await new Promise((r) => setTimeout(r, DRAIN_RTP_SETTLE_MS));
          }
        } finally {
          drainingRef.current = false;
        }

        if (gen !== sessionGenRef.current) {
          void adapter.closeAudioGate();
          return null;
        }

        if (drainCancelled || drainSamples <= 0) {
          adapter.discardUncommitted();
        }

        const commitPromise = adapter.commitSlot({
          slotId,
          fallbackWav: clip,
          emittedSamples: drainCancelled ? 0 : drainSamples,
        });

        const stayLive = gen === sessionGenRef.current && stateRef.current === "recording";
        if (stayLive && opts.reason === "max_turn" && adapter.isConnected()) {
          gateSlotIdRef.current = activeSlotIdRef.current;
          gateOpenRef.current = true;
          worklet.openGate({ resumeFromWatermark: true });
        } else {
          await adapter.closeAudioGate();
          if (opts.pauseWorkletAfterDrain && stateRef.current === "paused") {
            worklet.setPaused(true);
          }
        }

        return { commitPromise };
      });

      drainChainRef.current = drainAndCommit.then(() => undefined, () => undefined);

      void drainAndCommit
        .then(async (out) => {
          if (!out) return;
          const res = await out.commitPromise;
          if (gen !== sessionGenRef.current) return;
          enqueueSlotResult(gen, slotId, { kind: "commit", text: res.text });
        })
        .catch((err) => {
          if (gen !== sessionGenRef.current) return;
          setError(err instanceof Error ? err.message : "Transcription failed");
          enqueueSlotResult(gen, slotId, { kind: "error" });
        })
        .finally(() => {
          pendingCommitsRef.current.delete(trackPromise);
          resolveCommitDone();
        });

      return;
    }

    // Gate wasn't open: transcribe the local WAV safety-net clip directly via /api/transcribe.
    if (opts.pauseWorkletAfterDrain) {
      worklet.setPaused(true);
      void adapter?.closeAudioGate();
    }
    if (!clip) {
      enqueueSlotResult(gen, slotId, { kind: "skip" });
      return;
    }

    const p = transcribeViaApi(clip)
      .then((text) => {
        if (gen !== sessionGenRef.current) return;
        enqueueSlotResult(gen, slotId, { kind: "commit", text });
      })
      .catch((err) => {
        if (gen !== sessionGenRef.current) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setError(err instanceof Error ? err.message : "Transcription failed");
        enqueueSlotResult(gen, slotId, { kind: "error" });
      })
      .finally(() => {
        pendingCommitsRef.current.delete(p);
      });
    pendingCommitsRef.current.add(p);
  }, [enqueueSlotResult, transcribeViaApi]);

  const stopRef = useRef<() => void>(() => {});

  const startTimersAndVad = useCallback((gen: number) => {
    stopTimers();
    segmentTimerStartRef.current = Date.now();
    timerRef.current = setInterval(() => {
      if (gen !== sessionGenRef.current || stateRef.current !== "recording") return;
      const cur =
        accumulatedElapsedRef.current +
        (segmentTimerStartRef.current !== null ? Math.max(0, Date.now() - segmentTimerStartRef.current) : 0);
      setElapsedMs(cur);
      if (cur >= DICTATION_MAX_MS) {
        stopRef.current();
      }
    }, 250);

    if (!workletRef.current) return;

    vadTimerRef.current = setInterval(() => {
      if (gen !== sessionGenRef.current || stateRef.current !== "recording") return;
      const worklet = workletRef.current;
      if (!worklet) return;

      const nowMs = Date.now();
      const sampled = sampleAnalyserRms(analyserRef.current, vadBufRef.current);
      vadBufRef.current = sampled.buf;
      const cfg = vadConfigRef.current;
      if (sampled.rms >= cfg.speechThreshold) {
        lastVoicedAtRef.current = nowMs;
      }

      const stepped = stepVad(vadStateRef.current, sampled.rms, nowMs, cfg);
      vadStateRef.current = stepped.next;

      // Arm local PCM capture and lazy-open (or reconnect) the WebRTC gate on speech onset.
      if (stepped.next.speechDetected) {
        if (speechOnsetAtRef.current === null) {
          speechOnsetAtRef.current = stepped.next.speechStartedAt ?? nowMs;
        }
        if (!worklet.capture.isCapturing) {
          utteranceStartedAtRef.current = speechOnsetAtRef.current;
          worklet.capture.beginUtterance({ preRollMs: DEFAULT_PRE_ROLL_MS });
        }
        if (
          !gateOpenRef.current &&
          !drainingRef.current &&
          !utteranceStreamingDisabledRef.current &&
          streamingEnabledRef.current
        ) {
          const budgetMs = Math.max(0, worklet.ringCapacityMs - STREAMING_RECONNECT_SAFETY_MARGIN_MS);
          const elapsed = Math.max(0, nowMs - speechOnsetAtRef.current);
          if (elapsed > budgetMs) {
            utteranceStreamingDisabledRef.current = true;
          } else {
            const adapter = adapterRef.current;
            if (adapter?.isConnected()) {
              void openStreamingGateForCurrentUtterance(gen, adapter);
            } else if (adapter && adapter.getStatus() === "idle") {
              void adapter.ensureConnected(null).then((ok) => {
                if (!ok || gen !== sessionGenRef.current || stateRef.current !== "recording") return;
                void openStreamingGateForCurrentUtterance(gen, adapter);
              });
            }
          }
        }
      }

      if (stepped.shouldCommit) {
        const hitMaxTurn =
          stepped.next.speechStartedAt !== null &&
          nowMs - stepped.next.speechStartedAt >= cfg.maxTurnMs;
        commitActiveUtterance({ reason: hitMaxTurn ? "max_turn" : "pause_vad" });
      }
    }, VAD_POLL_MS);
  }, [commitActiveUtterance, openStreamingGateForCurrentUtterance, stopTimers]);

  const start = useCallback(async () => {
    if (stateRef.current !== "idle" || stopInFlightRef.current) return;
    const gen = ++sessionGenRef.current;
    setError(null);
    cancelledRef.current = false;
    sessionHadSpeechRef.current = false;
    sessionHadErrorRef.current = false;
    accumulatedElapsedRef.current = 0;
    nextSlotIdRef.current = 1;
    activeSlotIdRef.current = 1;
    gateSlotIdRef.current = 1;
    nextReleaseSlotRef.current = 1;
    bufferedResultsRef.current.clear();
    itemSlotMapRef.current.clear();
    sawItemInterimRef.current = false;
    setElapsedMs(0);

    // Create & unlock AudioContext synchronously inside the user gesture before awaiting getUserMedia (iOS Safari).
    let audioCtx: AudioContext | null = null;
    if (typeof AudioContext !== "undefined") {
      try {
        audioCtx = new AudioContext();
        if (audioCtx.state === "suspended") void audioCtx.resume().catch(() => {});
      } catch {
        audioCtx = null;
      }
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
    } catch (err) {
      void audioCtx?.close().catch(() => {});
      if (gen === sessionGenRef.current) setError(micErrorMessage(err));
      return;
    }

    if (gen !== sessionGenRef.current) {
      void audioCtx?.close().catch(() => {});
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    streamRef.current = stream;

    // Ensure AudioContext is actually running before depending on AudioWorklet capture (bounded timeout for iOS Safari).
    if (audioCtx && audioCtx.state === "suspended") {
      await Promise.race([
        audioCtx.resume().catch(() => {}),
        new Promise((r) => setTimeout(r, AUDIO_CTX_RESUME_TIMEOUT_MS)),
      ]);
    }
    if (gen !== sessionGenRef.current) {
      void audioCtx?.close().catch(() => {});
      stream.getTracks().forEach((t) => t.stop());
      return;
    }

    let sourceNode: MediaStreamAudioSourceNode | null = null;
    let workletAudioReady = false;
    if (audioCtx && audioCtx.state === "running") {
      try {
        sourceNode = audioCtx.createMediaStreamSource(stream);
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 512;
        sourceNode.connect(analyser);
        audioCtxRef.current = audioCtx;
        sourceNodeRef.current = sourceNode;
        analyserRef.current = analyser;
        workletAudioReady = true;
      } catch {
        void audioCtx.close().catch(() => {});
        audioCtx = null;
        sourceNode = null;
      }
    } else if (audioCtx) {
      void audioCtx.close().catch(() => {});
      audioCtx = null;
    }

    // Attempt continuous AudioWorklet pre-roll + WebRTC live streaming path first.
    let worklet: AttachedWorkletCapture | null = null;
    if (workletAudioReady && audioCtx && sourceNode) {
      worklet = await attachWorkletRef.current({ audioCtx, sourceNode });
      if (gen !== sessionGenRef.current) {
        worklet?.dispose();
        stream.getTracks().forEach((t) => t.stop());
        void audioCtx.close().catch(() => {});
        return;
      }
    }

    if (worklet) {
      workletRef.current = worklet;
      setCanPause(true);
      const startedNow = Date.now();
      vadStateRef.current = createVadState(startedNow);
      lastVoicedAtRef.current = null;
      speechOnsetAtRef.current = null;
      utteranceStreamingDisabledRef.current = false;
      activeSlotIdRef.current = nextSlotIdRef.current++;
      gateSlotIdRef.current = activeSlotIdRef.current;
      utteranceStartedAtRef.current = startedNow;
      worklet.capture.beginUtterance({ preRollMs: DEFAULT_PRE_ROLL_MS });
      updateState("recording");
      startTimersAndVad(gen);

      // Connect live streaming STT in parallel while the 1.5s pre-roll buffers from t=0.
      // Omit threadId: transcription mode authenticates by user session and works on unsaved new chats.
      const canWebRtc =
        streamingEnabledRef.current &&
        Boolean(worklet.delayTrack) &&
        (Boolean(createAdapterRef.current) || typeof RTCPeerConnection !== "undefined");

      if (canWebRtc) {
        const adapterCallbacks = {
          onItemInterimText: (info: StreamingSttItemInterim) => {
            if (gen !== sessionGenRef.current) return;
            if (stateRef.current !== "recording" && stateRef.current !== "transcribing") return;
            sawItemInterimRef.current = true;
            const targetSlot =
              info.slotId ?? itemSlotMapRef.current.get(info.itemId) ?? gateSlotIdRef.current;
            itemSlotMapRef.current.set(info.itemId, targetSlot);
            // Never deliver a late delta for a slot that has already been released.
            if (targetSlot < nextReleaseSlotRef.current) return;
            callbacksRef.current.onInterimText?.(targetSlot, info.text);
          },
          onInterimText: (text: string) => {
            if (gen !== sessionGenRef.current) return;
            if (sawItemInterimRef.current) return;
            if (stateRef.current !== "recording" && stateRef.current !== "transcribing") return;
            const targetSlot = gateSlotIdRef.current;
            if (targetSlot < nextReleaseSlotRef.current) return;
            callbacksRef.current.onInterimText?.(targetSlot, text);
          },
          onStatusChange: (nextStatus: StreamingSttStatus) => {
            if (gen !== sessionGenRef.current) return;
            if (nextStatus !== "connected") {
              if (gateOpenRef.current) {
                gateOpenRef.current = false;
                workletRef.current?.closeGate();
              }
              // Lock mid-speech utterance to local WAV on a drop/fallback (never on an active reconnect's "connecting" status).
              if (
                (nextStatus === "idle" || nextStatus === "fallback") &&
                (speechOnsetAtRef.current !== null || vadStateRef.current.speechDetected)
              ) {
                utteranceStreamingDisabledRef.current = true;
              }
            }
            setStreamingStatus(nextStatus);
          },
          transcribeFallbackWav: (wav: Blob, signal: AbortSignal) => transcribeViaApi(wav, signal),
        };
        const adapter = createAdapterRef.current
          ? createAdapterRef.current(adapterCallbacks)
          : new OpenAiRealtimeSttAdapter({
              callbacks: {
                onInterimText: adapterCallbacks.onInterimText,
                onItemInterimText: adapterCallbacks.onItemInterimText,
                onStatusChange: adapterCallbacks.onStatusChange,
              },
              transcribeFallbackWav: adapterCallbacks.transcribeFallbackWav,
              fetchImpl: fetchImplRef.current,
            });
        adapterRef.current = adapter;

        void adapter.ensureConnected(null).then((ok) => {
          if (!ok || gen !== sessionGenRef.current || stateRef.current !== "recording") return;
          void openStreamingGateForCurrentUtterance(gen, adapter);
        });
      }
      return;
    }

    // Fallback path when AudioWorklet or running AudioContext is unavailable: MediaRecorder -> /api/transcribe.
    if (typeof MediaRecorder === "undefined") {
      releaseMicAndWorklet();
      setError("This browser can't record audio.");
      return;
    }

    const mimeType = pickRecorderMimeType((t) => MediaRecorder.isTypeSupported(t));
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, {
        ...(mimeType ? { mimeType } : {}),
        audioBitsPerSecond: AUDIO_BITS_PER_SECOND,
      });
    } catch {
      releaseMicAndWorklet();
      setError("This browser can't record audio.");
      return;
    }

    const chunks: Blob[] = [];
    const fallbackSlotId = nextSlotIdRef.current++;
    recorderRef.current = recorder;
    recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
    recorder.onstop = () => {
      recorderRef.current = null;
      releaseMicAndWorklet();
      if (cancelledRef.current || gen !== sessionGenRef.current) {
        if (gen === sessionGenRef.current) updateState("idle");
        return;
      }
      const clip = new Blob(chunks, { type: recorder.mimeType || mimeType || chunks[0]?.type || "" });
      if (clip.size === 0) {
        updateState("idle");
        setError("No audio was recorded.");
        return;
      }
      updateState("transcribing");
      void transcribeViaApi(clip)
        .then((text) => {
          if (gen !== sessionGenRef.current) return;
          if (text) {
            enqueueSlotResult(gen, fallbackSlotId, { kind: "commit", text });
            callbacksRef.current.onSessionDone?.();
          } else {
            setError("Didn't catch any speech.");
          }
        })
        .catch((err) => {
          if (gen !== sessionGenRef.current) return;
          if (err instanceof DOMException && err.name === "AbortError") return;
          setError(err instanceof Error ? err.message : "Transcription failed");
          enqueueSlotResult(gen, fallbackSlotId, { kind: "error" });
        })
        .finally(() => {
          if (gen === sessionGenRef.current) updateState("idle");
        });
    };

    updateState("recording");
    startTimersAndVad(gen);
    recorder.start();
  }, [
    enqueueSlotResult,
    openStreamingGateForCurrentUtterance,
    releaseMicAndWorklet,
    startTimersAndVad,
    transcribeViaApi,
    updateState,
  ]);

  const pause = useCallback(() => {
    if (stateRef.current !== "recording" || !workletRef.current) return;
    const gen = sessionGenRef.current;
    stopTimers();
    updateState("paused");
    commitActiveUtterance({ reason: "pause_btn", pauseWorkletAfterDrain: true });
    // Release the mic automatically if the user leaves dictation paused past the cap.
    pausedTimeoutRef.current = setTimeout(() => {
      if (gen === sessionGenRef.current && stateRef.current === "paused") {
        stopRef.current();
      }
    }, Math.max(100, maxPausedMsRef.current));
  }, [commitActiveUtterance, stopTimers, updateState]);

  const resume = useCallback(() => {
    if (stateRef.current !== "paused" || !workletRef.current) return;
    const gen = sessionGenRef.current;
    const worklet = workletRef.current;
    clearPausedTimeout();
    worklet.setPaused(false);
    const resumedNow = Date.now();
    vadStateRef.current = createVadState(resumedNow);
    lastVoicedAtRef.current = null;
    speechOnsetAtRef.current = null;
    utteranceStreamingDisabledRef.current = false;
    activeSlotIdRef.current = nextSlotIdRef.current++;
    gateSlotIdRef.current = activeSlotIdRef.current;
    utteranceStartedAtRef.current = resumedNow;
    worklet.capture.beginUtterance({ preRollMs: 0 });
    updateState("recording");
    startTimersAndVad(gen);

    const adapter = adapterRef.current;
    if (streamingEnabledRef.current && adapter) {
      if (adapter.isConnected()) {
        void openStreamingGateForCurrentUtterance(gen, adapter);
      } else if (adapter.getStatus() === "idle") {
        void adapter.ensureConnected(null).then((ok) => {
          if (!ok || gen !== sessionGenRef.current || stateRef.current !== "recording") return;
          void openStreamingGateForCurrentUtterance(gen, adapter);
        });
      }
    }
  }, [clearPausedTimeout, openStreamingGateForCurrentUtterance, startTimersAndVad, updateState]);

  const stop = useCallback(() => {
    if (stopInFlightRef.current) return;
    if (recorderRef.current?.state === "recording") {
      recorderRef.current.stop();
      return;
    }
    if (stateRef.current !== "recording" && stateRef.current !== "paused") return;

    const gen = sessionGenRef.current;
    stopInFlightRef.current = true;
    stopTimers();

    if (stateRef.current === "recording") {
      commitActiveUtterance({ reason: "done" });
    }

    const finalize = async () => {
      if (pendingCommitsRef.current.size > 0) {
        updateState("transcribing");
      }
      // Loop in case a chained drain adds or settles commits asynchronously.
      while (pendingCommitsRef.current.size > 0 && gen === sessionGenRef.current) {
        await Promise.allSettled([...pendingCommitsRef.current]);
      }
      await drainChainRef.current.catch(() => {});

      stopInFlightRef.current = false;
      if (gen !== sessionGenRef.current) return;

      releaseMicAndWorklet();
      disconnectStreaming();
      updateState("idle");

      if (!sessionHadSpeechRef.current && !sessionHadErrorRef.current) {
        setError("Didn't catch any speech.");
      } else {
        callbacksRef.current.onSessionDone?.();
      }
    };

    void finalize();
  }, [commitActiveUtterance, disconnectStreaming, releaseMicAndWorklet, stopTimers, updateState]);

  stopRef.current = stop;

  const cancel = useCallback((opts?: { silent?: boolean }) => {
    cancelledRef.current = true;
    stopInFlightRef.current = false;
    sessionGenRef.current += 1;
    bufferedResultsRef.current.clear();
    abortPendingFetches();
    pendingCommitsRef.current.clear();
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      recorderRef.current.stop();
    }
    releaseMicAndWorklet();
    adapterRef.current?.resetTurn({ clearBuffer: true });
    disconnectStreaming();
    updateState("idle");
    if (!opts?.silent) {
      callbacksRef.current.onCancelSession?.();
    }
  }, [abortPendingFetches, disconnectStreaming, releaseMicAndWorklet, updateState]);

  const clearError = useCallback(() => setError(null), []);

  // Page unload / bfcache hide must tear down the WebRTC call and reset UI state cleanly.
  useEffect(() => {
    const onPageHide = () => {
      if (stateRef.current === "idle" && !adapterRef.current) return;
      sessionGenRef.current += 1;
      stopInFlightRef.current = false;
      bufferedResultsRef.current.clear();
      abortPendingFetches();
      releaseMicAndWorklet();
      disconnectStreaming();
      updateState("idle");
    };
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, [abortPendingFetches, disconnectStreaming, releaseMicAndWorklet, updateState]);

  // Leaving the page or switching composers mid-recording must release the mic and server call.
  useEffect(() => () => {
    cancelledRef.current = true;
    sessionGenRef.current += 1;
    abortPendingFetches();
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      recorderRef.current.stop();
    }
    releaseMicAndWorklet();
    disconnectStreaming();
  }, [abortPendingFetches, disconnectStreaming, releaseMicAndWorklet]);

  const mode: DictationMode =
    streamingStatus === "connected" && state === "recording" ? "streaming" : "batch";

  return {
    supported,
    state,
    mode,
    canPause,
    error,
    elapsedMs,
    analyserRef,
    start,
    stop,
    pause,
    resume,
    cancel,
    clearError,
  };
}
