"use client";

/**
 * Mode B Live Speech-to-Speech voice hook over the mode-agnostic WebRTC transport
 * (`lib/webrtc-realtime.ts`).
 *
 * Enforces:
 * - hidden <audio autoplay playsinline> remote playback (preserves Chrome hardware AEC),
 * - analyser-only remote stream tap for orb visualization (NEVER connected to audioCtx.destination),
 * - strict input gate (junkReason + turn-policy) before response.create,
 * - 350ms sustained-speech barge-in confirmation (response.cancel + output_audio_buffer.clear + clamped truncate),
 * - single browser-side tool dispatcher with pinned-thread guard, fixed proposal read-back,
 *   fail-closed strict spoken confirmation after read-back playback finishes, and 20s TTL,
 * - untrusted role:"user" + tool_choice:"none" background update injection with watermark dedupe,
 * - response queue watchdog + error recovery,
 * - 60s gated/away hangup, 5-min idle hangup, and keepalive DELETE on pagehide/teardown.
 */

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  connectRealtimeWebRtc,
  type ConnectRealtimeWebRtcOptions,
  type RealtimeWebRtcClient,
} from "./webrtc-realtime";
import {
  buildAttentionFlushResponseEvent,
  buildBackgroundUpdateEvents,
  buildBargeInEvents,
  buildCoalescedBackgroundUpdateEvents,
  buildDecisionProposalReadbackEvent,
  buildProgressAsideEvent,
  buildReadAloudResponseEvents,
  buildReadAloudToolFollowupResponseEvent,
  buildSilentBackgroundContextEvent,
  checkBarge,
  computeBargeFloor,
  formatCoalescedAttentionDigest,
  hasAffirmative,
  invitesReply,
  isStrictVoiceConfirmation,
  junkVerdict,
  LIVE_BARGE_CONFIRM_MS,
  LIVE_BARGE_FLOOR_MULTIPLIER,
  LIVE_BARGE_MIN_RMS,
  LIVE_BARGE_SAMPLE_MS,
  LIVE_PENDING_TRANSCRIPT_SAFETY_MS,
  LIVE_SPEECH_SETTLE_MS,
  LiveAttentionQueue,
  LiveResponseQueue,
  StatusDeduper,
  turnIgnoreVerdict,
  UNTRUSTED_BACKGROUND_PREFIX,
  type AttentionQueueItem,
  type LiveAttentionGateState,
  type RealtimeLogprobEntry,
  type RmsFrame,
} from "./voice-live";
import {
  DEFAULT_REALTIME_CONTEXT_WINDOW_TOKENS,
  estimateRealtimeTurnUsage,
  perfNow,
  type VoiceDebugBus,
} from "./voice-debug";
import {
  CLAIM_WARNING_LABEL,
  detectActionClaimPrefilter,
} from "./voice-claim-check";
import {
  LiveToolDispatcher,
  type PendingVoiceDecision,
} from "./voice-live-tools";
import type { WorkspaceUiActionEvent } from "./workspace-ui-events";
import {
  buildGptLiveCloseEvent,
  buildGptLiveCommentaryAppendEvent,
  buildGptLiveCommentaryAppendEvents,
  buildGptLiveReadAloudEvents,
  buildGptLiveThinkingAppendEvent,
  GptLiveTranscriptBuffer,
  GptLiveUsageTracker,
  matchVoiceFullscreenCommand,
  parseGptLiveServerEvent,
} from "./voice-gpt-live";
import {
  isScreenShareSupported,
  startScreenShare as acquireScreenShare,
  type ScreenShareSession,
} from "./voice-screen-share";
import {
  buildLiveOutputSessionUpdateEvent,
  buildLiveSessionUpdateEvent,
  clampVoiceOutputVolume,
  clampVoiceSpeechRate,
  classifyVoiceUpdate,
  formatVoiceOutputSummary,
  isGestureHoldActive,
  LIVE_CADENCE_SILENCE_MS,
  matchAmbientSpeechStop,
  matchLiveAmbientPauseCommand,
  matchVoicePullCommand,
  matchWakeWord,
  normalizeScreenShareFps,
  normalizeVoiceLiveEngine,
  playVoiceEarcon,
  resolveAmbientWakePhrase,
  resolveEffectiveVoiceVerbosity,
  resolveLiveTurnDetection,
  resolveVoiceUpdateDelivery,
  stepVoiceSpeechRate,
  stepVoiceVerbosity,
  stripMarkdownForSpeech,
  VOICE_PULL_OFFER_WINDOW_MS,
  VOICE_RUNDOWN_TTL_MS,
  type GestureHoldState,
  type VoiceAssistantMessage,
  type VoiceCadence,
  type VoiceLiveEngine,
  type VoiceLiveSensitivity,
  type VoicePrefs,
  type VoiceScreenShareFps,
  type VoiceTonePreset,
  type VoiceVerbosity,
  type VoiceVerbosityPref,
} from "./voice";

export const LIVE_GATED_HANGUP_MS = 60_000;
export const LIVE_IDLE_HANGUP_MS = 5 * 60_000;
export const LIVE_AMBIENT_IDLE_HANGUP_MS = 120_000;
export const LIVE_AMBIENT_INTERRUPT_SILENCE_MS = 500;
export const LIVE_VERBATIM_MAX_TURNS = 10;
export const LIVE_VERBATIM_WINDOW_MS = 120_000;
export { LIVE_BARGE_CONFIRM_MS };
export const LIVE_PROGRESS_FIRST_MS = 10_000;
export const LIVE_PROGRESS_EVERY_MS = 15_000;
export const GPT_LIVE_CLOSE_FLUSH_MS = 250;
export const GPT_LIVE_DELEGATION_FLUSH_MS = 180;
export const GPT_LIVE_PAUSE_CHECK_DEBOUNCE_MS = 1_000;
const GPT_LIVE_BARGE_MUTE_MS = 600;
const GPT_LIVE_DEFAULT_MAX_DURATION_MS = 15 * 60 * 1000;
const LIVE_RMS_HISTORY_MS = 4_000;
const MAX_SPEECH_STARTED_MAP = 50;

function resolveGptLivePauseDebounceMs(cadence: VoiceCadence | undefined): number {
  if (cadence === "quick") return 800;
  if (cadence === "thoughtful" || cadence === "manual") return 1_200;
  return GPT_LIVE_PAUSE_CHECK_DEBOUNCE_MS;
}

function formatIdleHangupDuration(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000} min`;
  if (ms >= 1_000) return `${Math.round(ms / 1000)}s`;
  return `${Math.max(0, Math.round(ms))}ms`;
}

function sampleAnalyserRms(analyser: AnalyserNode, buf: Uint8Array<ArrayBuffer>): number {
  analyser.getByteTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = (buf[i] - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / buf.length);
}

export type LiveVoiceStateCallback = (
  next: "idle" | "connecting" | "listening" | "thinking" | "speaking" | "blocked",
) => void;

export type UseLiveVoiceOptions = {
  activeThreadId: string;
  voiceThreadIdRef: RefObject<string | null>;
  agentName?: string;
  assistantMessages: ReadonlyArray<VoiceAssistantMessage>;
  isChatActive: boolean;
  pendingDecisionsCount?: number;
  cadence?: VoiceCadence;
  liveEngine?: VoiceLiveEngine;
  screenShareFps?: VoiceScreenShareFps;
  liveSensitivity?: VoiceLiveSensitivity;
  voiceBargeIn?: boolean;
  ambientMode?: boolean;
  ambientWakeWord?: string;
  voiceOverride?: string | null;
  speechRate?: number;
  tonePreset?: VoiceTonePreset;
  verbosity?: VoiceVerbosity;
  isOrchestratorThread?: boolean;
  /** Optional ID of the most recently summarized assistant message for pull-on-demand read-aloud. */
  lastSummarizedMessageId?: string | null;
  customStyleNote?: string;
  outputVolume?: number;
  earconsEnabled: boolean;
  onSubmitMessage: (text: string) => void | Promise<void>;
  onUpdatePrefs?: (patch: Partial<VoicePrefs>) => void;
  onSetSessionVerbosity?: (verbosity: VoiceVerbosityPref) => void;
  onVoiceToast?: (message: string) => void;
  onStopGeneration?: () => void;
  onSendChatMessage?: (text: string) => void | Promise<void>;
  onRefreshDecisions?: () => void;
  hasWorkspaceFiles?: boolean;
  onWorkspaceUiAction?: (ev: WorkspaceUiActionEvent) => void;
  onStateChange: LiveVoiceStateCallback;
  onCaptionChange: (caption: string) => void;
  onErrorChange: (error: string | null) => void;
  onHeardSpeechChange: (heard: boolean) => void;
  isAmbientFollowUpActive?: () => boolean;
  onAmbientWake?: () => void;
  onAmbientSpeechStopped?: () => void;
  onAmbientUserReplyFinished?: () => void;
  onAmbientIdleSleep?: () => void;
  inputAnalyserRef: RefObject<AnalyserNode | null>;
  outputAnalyserRef: RefObject<AnalyserNode | null>;
  gestureHoldRef?: RefObject<GestureHoldState>;
  debugBus?: VoiceDebugBus;
  /** Optional dependency overrides for tests. */
  fetchImpl?: typeof fetch;
  connectWebRtc?: (opts: ConnectRealtimeWebRtcOptions) => Promise<RealtimeWebRtcClient>;
  startScreenShareImpl?: typeof acquireScreenShare;
  screenShareSupportedOverride?: boolean;
  gatedHangupMs?: number;
  idleHangupMs?: number;
  ambientIdleHangupMs?: number;
  bargeConfirmMs?: number;
  gptLiveCloseFlushMs?: number;
  gptLiveDelegationFlushMs?: number;
  gptLivePauseCheckDebounceMs?: number;
  attentionSpeechSettleMs?: number;
  attentionTurnSettleMs?: number;
  attentionWakeFloorMs?: number;
  attentionOrchestratorCooldownMs?: number;
  attentionPendingTranscriptSafetyMs?: number;
};

export type LiveVoiceController = {
  connected: boolean;
  isConnected: () => boolean;
  suspended: boolean;
  pendingUpdatesCount: number;
  activeLiveEngine: VoiceLiveEngine;
  liveModel: string | null;
  liveVoice: string | null;
  liveUserTranscript: string;
  liveAssistantTranscript: string;
  liveClaimWarning: string | null;
  pendingDecision: PendingVoiceDecision | null;
  screenSharing: boolean;
  screenShareLabel: string | null;
  screenShareSupported: boolean;
  connect: (opts: {
    threadId: string;
    stream: MediaStream;
    audioCtx: AudioContext | null;
    muted?: boolean;
    initialUserText?: string;
    preserveWatermarks?: boolean;
    engineOverride?: VoiceLiveEngine;
    initialVideoTrack?: MediaStreamTrack | null;
  }) => Promise<boolean>;
  disconnect: (opts?: {
    keepalive?: boolean;
    preserveSuspended?: boolean;
    preserveScreenShare?: boolean;
    immediate?: boolean;
  }) => void;
  setGated: (gated: boolean, reason: "muted" | "pausedAway" | "readAloud") => void;
  updateSessionConfig: (cadence: VoiceCadence, sensitivity: VoiceLiveSensitivity) => boolean;
  sendNow: () => boolean;
  sendUserText: (text: string) => boolean;
  seedWatermarks: () => void;
  bargeIn: () => void;
  confirmPendingDecision: () => Promise<void>;
  cancelPendingDecision: () => void;
  startScreenShare: () => Promise<boolean>;
  stopScreenShare: () => Promise<void>;
  toggleScreenShare: () => Promise<void>;
};

function sendHangupKeepalive(
  callId: string | null,
  fetchImpl: typeof fetch,
  keepalive: boolean,
  engine: VoiceLiveEngine = "realtime",
): void {
  if (!callId) return;
  const endpoint = engine === "gpt-live" ? "/api/voice/live/session" : "/api/voice/realtime/session";
  try {
    void fetchImpl(endpoint, {
      method: "DELETE",
      keepalive,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callId }),
    }).catch(() => {});
  } catch {
    // Ignore unload fetch errors.
  }
}

export function useLiveVoice(opts: UseLiveVoiceOptions): LiveVoiceController {
  const fetchImpl = opts.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const connectWebRtc = opts.connectWebRtc ?? connectRealtimeWebRtc;
  const gatedHangupMs = opts.gatedHangupMs ?? LIVE_GATED_HANGUP_MS;
  const idleHangupMs = opts.idleHangupMs ?? LIVE_IDLE_HANGUP_MS;
  const ambientIdleHangupMs = opts.ambientIdleHangupMs ?? LIVE_AMBIENT_IDLE_HANGUP_MS;
  const bargeConfirmMs = opts.bargeConfirmMs ?? LIVE_BARGE_CONFIRM_MS;
  const gptLiveCloseFlushMs = opts.gptLiveCloseFlushMs ?? GPT_LIVE_CLOSE_FLUSH_MS;
  const gptLiveDelegationFlushMs = opts.gptLiveDelegationFlushMs ?? GPT_LIVE_DELEGATION_FLUSH_MS;
  const gptLivePauseCheckDebounceOverrideMs = opts.gptLivePauseCheckDebounceMs;

  const [connected, setConnected] = useState(false);
  const [suspended, setSuspended] = useState(false);
  const [pendingUpdatesCount, setPendingUpdatesCount] = useState(0);
  const [activeLiveEngine, setActiveLiveEngine] = useState<VoiceLiveEngine>(() =>
    normalizeVoiceLiveEngine(opts.liveEngine),
  );
  const [liveModel, setLiveModel] = useState<string | null>(null);
  const [liveVoice, setLiveVoice] = useState<string | null>(null);
  const [liveUserTranscript, setLiveUserTranscript] = useState("");
  const [liveAssistantTranscript, setLiveAssistantTranscript] = useState("");
  const [liveClaimWarning, setLiveClaimWarning] = useState<string | null>(null);
  const [pendingDecision, setPendingDecision] = useState<PendingVoiceDecision | null>(null);
  const [screenSharing, setScreenSharing] = useState(false);
  const [screenShareLabel, setScreenShareLabel] = useState<string | null>(null);
  const screenShareSupported =
    opts.screenShareSupportedOverride !== undefined
      ? opts.screenShareSupportedOverride
      : isScreenShareSupported();

  const clientRef = useRef<RealtimeWebRtcClient | null>(null);
  const callIdRef = useRef<string | null>(null);
  const activeEngineRef = useRef<VoiceLiveEngine>(normalizeVoiceLiveEngine(opts.liveEngine));
  const screenShareSessionRef = useRef<ScreenShareSession | null>(null);
  const screenSharingRef = useRef(false);
  const screenShareStartingRef = useRef(false);
  const negotiatedHasVideoRef = useRef(false);
  const gptLiveTranscriptRef = useRef<GptLiveTranscriptBuffer>(new GptLiveTranscriptBuffer());
  const gptLiveUsageRef = useRef<GptLiveUsageTracker>(new GptLiveUsageTracker());
  const gptLiveCostBaseRef = useRef(0);
  const pendingDelegationIdsRef = useRef<string[]>([]);
  const pendingDelegationFlushRef = useRef<{
    client: RealtimeWebRtcClient;
    delegationId: string;
    explicitPrompt: string | null;
    offsetMs: number | null;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const gptLiveSpeakingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gptLiveBargeMuteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gptLivePauseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const maxDurationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closingClientsRef = useRef<
    Map<RealtimeWebRtcClient, { timer: ReturnType<typeof setTimeout> }>
  >(new Map());
  const connectAbortRef = useRef<AbortController | null>(null);
  const connectGenRef = useRef(0);
  const connectedRef = useRef(false);
  const gatedRef = useRef(false);
  const gatedReasonRef = useRef<"muted" | "pausedAway" | "readAloud" | null>(null);
  const watermarksSeededRef = useRef(false);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const remoteAudioElRef = useRef<HTMLAudioElement | null>(null);
  const remoteSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);

  const responseQueueRef = useRef<LiveResponseQueue | null>(null);
  const attentionQueueRef = useRef<LiveAttentionQueue | null>(null);
  if (!attentionQueueRef.current) {
    attentionQueueRef.current = new LiveAttentionQueue({
      speechSettleMs: opts.attentionSpeechSettleMs,
      turnSettleMs: opts.attentionTurnSettleMs,
      wakeFloorMs: opts.attentionWakeFloorMs,
      orchestratorCooldownMs: opts.attentionOrchestratorCooldownMs,
    });
  }
  const statusDeduperRef = useRef<StatusDeduper>(new StatusDeduper());
  const dispatcherRef = useRef<LiveToolDispatcher | null>(null);

  // Playback / turn state tracking for strict gate, local RMS barge-in watch, and proposal read-back timing
  const activeAssistantItemIdRef = useRef<string | null>(null);
  const playbackStartedAtRef = useRef<number | null>(null);
  const wasSpeakingAtSpeechStartRef = useRef(false);
  const userSpeakingRef = useRef(false);
  const latestSpeechStartedAtRef = useRef<number | null>(null);
  const speechStartedByItemRef = useRef<Map<string, number>>(new Map());
  const lastAssistantTextRef = useRef("");
  const assistantDeltaByItemRef = useRef<Map<string, string>>(new Map());
  const asideResponseIdsRef = useRef<Set<string>>(new Set());
  const proposalReadbackStateRef = useRef<"idle" | "queued" | "playing">("idle");
  const activeProposalResponseIdRef = useRef<string | null>(null);
  const lastSentSessionConfigRef = useRef<{ cadence: VoiceCadence; sensitivity: VoiceLiveSensitivity } | null>(null);
  const pendingTurnAfterPlaybackRef = useRef(false);
  const pendingManualCommitRef = useRef(false);
  const manualBufferWindowStartMsRef = useRef<number | null>(null);
  const pendingManualSpeechStartMsRef = useRef<number | null>(null);
  const activeResponseUserInitiatedRef = useRef(false);
  const activeResponseKindRef = useRef<"user_turn" | "tool_output" | "background_update" | "progress_aside" | null>(null);
  const toolsCalledThisTurnRef = useRef<Set<string>>(new Set());
  const turnSeqRef = useRef(0);
  const claimCheckGenRef = useRef(0);
  const responseTranscriptByIdRef = useRef<Map<string, string>>(new Map());
  const lastResponseTranscriptRef = useRef<string>("");
  const isOrchestratorThreadRef = useRef(false);
  const liveModelRef = useRef<string | null>(null);
  const sessionCostUsdRef = useRef(0);

  // Q5: Rolling verbatim buffer of accepted user turns (max 10 turns / 120s) + ASR echo vocab terms
  const recentUserTurnsRef = useRef<Array<{ id: string; text: string; ts: number }>>([]);
  const lastBrainHandoffTsRef = useRef<number>(0);
  const asrVocabTermsRef = useRef<Set<string>>(new Set());

  // M1: Dynamic 500ms interrupt VAD state while Ambient Live is actively speaking
  const ambientInterruptVadActiveRef = useRef(false);

  // M2: Between-turn buffered output updates (speed + server-rendered full instructions)
  const pendingOutputUpdateRef = useRef<{ speed?: number; instructions?: string } | null>(null);
  const lastAppliedOutputRef = useRef<{
    speechRate: number;
    tonePreset: VoiceTonePreset;
    verbosity: VoiceVerbosity;
    customStyleNote: string;
    ambientMode: boolean;
    ambientWakeWord: string;
  } | null>(null);
  const instructionsFetchGenRef = useRef(0);

  // Local mic RMS rolling history & barge-in watcher
  const rmsFramesRef = useRef<RmsFrame[]>([]);
  const rmsSampleBufRef = useRef<Uint8Array<ArrayBuffer> | null>(null);
  const rmsSamplerTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const bargeWatchRef = useRef<{ startedAtMs: number; floor: number; timer: ReturnType<typeof setInterval> } | null>(null);
  // Client-observed latency marks (performance.now())
  const lastSpeechStoppedPerfRef = useRef<number | null>(null);
  const lastTurnAcceptedPerfRef = useRef<number | null>(null);
  const lastTurnIdRef = useRef<string | undefined>(undefined);

  // Timers
  const gatedHangupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const idleHangupTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDecisionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const progressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attentionFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingUserTranscriptCountRef = useRef(0);
  const pendingUserTranscriptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gptLiveUserSpeakingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastDeliveredRundownRef = useRef<AttentionQueueItem[]>([]);
  const lastDeliveredRundownAtRef = useRef<number | null>(null);
  const lastLivePullOfferAtRef = useRef<number | null>(null);

  // Attention queue gate timestamps (ms)
  const lastSpeechStoppedAtMsRef = useRef<number | null>(null);
  const lastUserTurnFinishedAtMsRef = useRef<number | null>(null);
  const lastAmbientWakeAtMsRef = useRef<number | null>(null);

  // Watermarks for Pin 5 untrusted background update injection
  const spokenLengthsRef = useRef<Map<string, number>>(new Map());
  const prevIsChatActiveRef = useRef(opts.isChatActive);
  const pendingDecisionsWatermarkRef = useRef(opts.pendingDecisionsCount ?? 0);
  const brainSubmittedAtRef = useRef<number | null>(null);

  // Keep latest callbacks/props in refs so data-channel closures never go stale.
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const fetchImplRef = useRef(fetchImpl);
  fetchImplRef.current = fetchImpl;
  const connectWebRtcRef = useRef(connectWebRtc);
  connectWebRtcRef.current = connectWebRtc;

  const clearTimer = (ref: RefObject<ReturnType<typeof setTimeout> | null>) => {
    if (ref.current !== null) {
      clearTimeout(ref.current);
      ref.current = null;
    }
  };

  const stopBargeWatch = useCallback(() => {
    const watch = bargeWatchRef.current;
    bargeWatchRef.current = null;
    if (watch) {
      clearInterval(watch.timer);
      optsRef.current.debugBus?.setGauges({ bargeWatchActive: false });
      optsRef.current.debugBus?.updateStatus({ bargeWatchActive: false });
    }
  }, []);

  const stopMicRmsSampler = useCallback(() => {
    if (rmsSamplerTimerRef.current !== null) {
      clearInterval(rmsSamplerTimerRef.current);
      rmsSamplerTimerRef.current = null;
    }
    rmsFramesRef.current = [];
    rmsSampleBufRef.current = null;
  }, []);

  const sampleMicRmsNow = useCallback((nowMs: number = Date.now()): RmsFrame | null => {
    const analyser = optsRef.current.inputAnalyserRef.current;
    if (!analyser) return null;
    if (!rmsSampleBufRef.current || rmsSampleBufRef.current.length !== analyser.fftSize) {
      rmsSampleBufRef.current = new Uint8Array(analyser.fftSize);
    }
    const rms = sampleAnalyserRms(analyser, rmsSampleBufRef.current);
    optsRef.current.debugBus?.setGauges({ micRms: rms });
    const frame: RmsFrame = { t: nowMs, rms };
    const frames = rmsFramesRef.current;
    frames.push(frame);
    const cutoff = nowMs - LIVE_RMS_HISTORY_MS;
    while (frames.length > 0 && frames[0].t < cutoff) {
      frames.shift();
    }
    return frame;
  }, []);

  const ensureMicRmsSampler = useCallback(() => {
    if (rmsSamplerTimerRef.current !== null) return;
    if (!optsRef.current.inputAnalyserRef.current) return;
    sampleMicRmsNow();
    rmsSamplerTimerRef.current = setInterval(() => {
      if (!connectedRef.current || gatedRef.current) {
        stopMicRmsSampler();
        return;
      }
      sampleMicRmsNow();
    }, LIVE_BARGE_SAMPLE_MS);
  }, [sampleMicRmsNow, stopMicRmsSampler]);

  const cleanupRemoteAudio = useCallback(() => {
    if (remoteSourceRef.current) {
      try { remoteSourceRef.current.disconnect(); } catch { /* noop */ }
      remoteSourceRef.current = null;
    }
    optsRef.current.outputAnalyserRef.current = null;
    const el = remoteAudioElRef.current;
    remoteAudioElRef.current = null;
    if (el) {
      try {
        el.pause();
        el.srcObject = null;
        el.remove();
      } catch {
        /* noop */
      }
    }
  }, []);

  const syncPendingDecisionUi = useCallback((next: PendingVoiceDecision | null) => {
    clearTimer(pendingDecisionTimerRef);
    setPendingDecision(next);
    if (next) {
      const remaining = Math.max(50, next.expiresAt - Date.now());
      pendingDecisionTimerRef.current = setTimeout(() => {
        pendingDecisionTimerRef.current = null;
        proposalReadbackStateRef.current = "idle";
        activeProposalResponseIdRef.current = null;
        dispatcherRef.current?.cancelPendingDecision();
      }, remaining);
    }
  }, []);

  const recordVerbatimUserTurn = useCallback((id: string, text: string, ts: number = Date.now()) => {
    const clean = text.trim();
    if (!clean) return;
    const cutoff = ts - LIVE_VERBATIM_WINDOW_MS;
    const list = recentUserTurnsRef.current;
    while (list.length > 0 && list[0].ts < cutoff) {
      list.shift();
    }
    list.push({ id, text: clean, ts });
    if (list.length > LIVE_VERBATIM_MAX_TURNS) {
      list.splice(0, list.length - LIVE_VERBATIM_MAX_TURNS);
    }
  }, []);

  const flushPendingOutputUpdate = useCallback(() => {
    const client = clientRef.current;
    const queue = responseQueueRef.current;
    const pending = pendingOutputUpdateRef.current;
    if (!connectedRef.current || !client || !pending) return;
    // OpenAI Realtime GA rejects speed/instruction mutations mid-response; flush strictly between turns.
    if (queue?.isActive || playbackStartedAtRef.current !== null) return;
    const ev = buildLiveOutputSessionUpdateEvent(pending);
    pendingOutputUpdateRef.current = null;
    if (ev) {
      client.send(ev);
    }
  }, []);

  const ensureDispatcher = useCallback((): LiveToolDispatcher => {
    if (!dispatcherRef.current) {
      dispatcherRef.current = new LiveToolDispatcher({
        getThreadId: () => optsRef.current.voiceThreadIdRef.current ?? optsRef.current.activeThreadId,
        isPinnedThreadActive: () =>
          optsRef.current.voiceThreadIdRef.current !== null &&
          optsRef.current.voiceThreadIdRef.current === optsRef.current.activeThreadId,
        onSubmitMessage: async (text) => {
          brainSubmittedAtRef.current = Date.now();
          await optsRef.current.onSubmitMessage(text);
        },
        getRecentVerbatimTurns: () => {
          const cutoff = Date.now() - LIVE_VERBATIM_WINDOW_MS;
          const afterTs = lastBrainHandoffTsRef.current;
          return recentUserTurnsRef.current
            .filter((t) => t.ts >= cutoff && t.ts > afterTs)
            .map(({ text, ts }) => ({ text, ts }));
        },
        onMarkBrainHandoff: (tsMs) => {
          if (tsMs > lastBrainHandoffTsRef.current) {
            lastBrainHandoffTsRef.current = tsMs;
          }
        },
        onAdjustVoiceSettings: (args) => {
          const curRate = clampVoiceSpeechRate(optsRef.current.speechRate ?? 1.0);
          const curVol = clampVoiceOutputVolume(optsRef.current.outputVolume ?? 1.0);
          const patch: Partial<VoicePrefs> = {};
          const summaryPatch: Partial<VoicePrefs> = {};
          if (args.speechRate !== undefined) {
            patch.speechRate = clampVoiceSpeechRate(args.speechRate);
            summaryPatch.speechRate = patch.speechRate;
          } else if (args.speedDelta) {
            patch.speechRate = stepVoiceSpeechRate(curRate, args.speedDelta);
            summaryPatch.speechRate = patch.speechRate;
          }
          if (args.tonePreset) {
            patch.tonePreset = args.tonePreset;
            summaryPatch.tonePreset = args.tonePreset;
          }
          let nextVerbosityPref: VoiceVerbosityPref | undefined;
          if (args.verbosity) {
            nextVerbosityPref = args.verbosity;
          } else if (args.verbosityDelta) {
            const curEffectiveVerbosity =
              optsRef.current.verbosity ??
              resolveEffectiveVoiceVerbosity({
                isOrchestratorThread: Boolean(optsRef.current.isOrchestratorThread || isOrchestratorThreadRef.current),
                mode: "live",
              });
            nextVerbosityPref = stepVoiceVerbosity(curEffectiveVerbosity, args.verbosityDelta);
          }
          if (nextVerbosityPref !== undefined) {
            summaryPatch.verbosity = nextVerbosityPref;
          }
          if (args.volumeDelta === "quieter") {
            patch.outputVolume = clampVoiceOutputVolume(curVol - 0.2);
            summaryPatch.outputVolume = patch.outputVolume;
          } else if (args.volumeDelta === "louder") {
            patch.outputVolume = clampVoiceOutputVolume(curVol + 0.2);
            summaryPatch.outputVolume = patch.outputVolume;
          } else if (args.volumeDelta === "normal") {
            patch.outputVolume = 1.0;
            summaryPatch.outputVolume = patch.outputVolume;
          }
          if (Object.keys(summaryPatch).length === 0) {
            return { ok: false, error: "no_setting_specified" };
          }
          if (patch.outputVolume !== undefined && remoteAudioElRef.current) {
            remoteAudioElRef.current.volume = patch.outputVolume;
          }
          if (nextVerbosityPref !== undefined) {
            if (optsRef.current.onSetSessionVerbosity) {
              optsRef.current.onSetSessionVerbosity(nextVerbosityPref);
            } else {
              patch.verbosity = nextVerbosityPref;
            }
          }
          if (Object.keys(patch).length > 0) {
            optsRef.current.onUpdatePrefs?.(patch);
          }
          const summary = formatVoiceOutputSummary(summaryPatch);
          optsRef.current.onVoiceToast?.(summary);
          playVoiceEarcon(audioCtxRef.current, "ready", { enabled: optsRef.current.earconsEnabled });
          return { ok: true, applied: summaryPatch, summary };
        },
        onReadMessageAloud: (args) => {
          return resolveReadAloudPayloadRef.current(args);
        },
        onStopGeneration: () => {
          brainSubmittedAtRef.current = null;
          optsRef.current.onStopGeneration?.();
        },
        getOnSendChatMessage: () => optsRef.current.onSendChatMessage,
        onPendingDecisionChange: (pending) => syncPendingDecisionUi(pending),
        onDecisionsRefresh: () => optsRef.current.onRefreshDecisions?.(),
        hasWorkspaceFiles: () => optsRef.current.hasWorkspaceFiles !== false,
        isOrchestratorThread: () => isOrchestratorThreadRef.current,
        onWorkspaceUiAction: (ev) => optsRef.current.onWorkspaceUiAction?.(ev),
        fetchImpl: (...args) => fetchImplRef.current(...args),
      });
    }
    return dispatcherRef.current;
  }, [syncPendingDecisionUi]);

  const stopActiveScreenShareSession = useCallback((notifyModel: boolean) => {
    const existing = screenShareSessionRef.current;
    screenShareSessionRef.current = null;
    const wasSharing = screenSharingRef.current;
    screenSharingRef.current = false;
    setScreenSharing(false);
    setScreenShareLabel(null);
    if (existing) {
      existing.stop();
    }
    if (wasSharing) {
      optsRef.current.debugBus?.emit({
        kind: "lifecycle",
        code: "screen_share_stopped",
        label: "Screen share stopped",
      });
    }
    if (notifyModel && connectedRef.current && activeEngineRef.current === "gpt-live" && clientRef.current) {
      void clientRef.current.setVideoTrack?.(null).catch(() => {});
      if (wasSharing) {
        clientRef.current.send(
          buildGptLiveThinkingAppendEvent({
            delegationId: null,
            content:
              "The user stopped sharing their screen. Treat earlier frames as history; if asked what is visible now, say you no longer have a live screen view.",
          }),
        );
      }
    }
  }, []);

  const disconnect = useCallback((disconnectOpts?: {
    keepalive?: boolean;
    preserveSuspended?: boolean;
    preserveScreenShare?: boolean;
    immediate?: boolean;
  }) => {
    connectGenRef.current += 1;
    connectAbortRef.current?.abort();
    connectAbortRef.current = null;

    clearTimer(gatedHangupTimerRef);
    clearTimer(idleHangupTimerRef);
    clearTimer(pendingDecisionTimerRef);
    clearTimer(progressTimerRef);
    clearTimer(attentionFlushTimerRef);
    clearTimer(pendingUserTranscriptTimerRef);
    pendingUserTranscriptCountRef.current = 0;
    lastDeliveredRundownRef.current = [];
    lastDeliveredRundownAtRef.current = null;
    lastLivePullOfferAtRef.current = null;
    clearTimer(gptLiveUserSpeakingTimerRef);
    clearTimer(gptLiveSpeakingTimerRef);
    clearTimer(gptLiveBargeMuteTimerRef);
    clearTimer(gptLivePauseTimerRef);
    clearTimer(maxDurationTimerRef);
    if (pendingDelegationFlushRef.current) {
      clearTimeout(pendingDelegationFlushRef.current.timer);
      pendingDelegationFlushRef.current = null;
    }
    stopBargeWatch();
    stopMicRmsSampler();

    if (!disconnectOpts?.preserveScreenShare) {
      stopActiveScreenShareSession(false);
    }

    const activeCallId = callIdRef.current;
    callIdRef.current = null;
    const disconnectedEngine = activeEngineRef.current;

    const wasConnected = connectedRef.current;
    const client = clientRef.current;
    clientRef.current = null;
    connectedRef.current = false;
    setConnected(false);

    if (wasConnected) {
      optsRef.current.debugBus?.emit({
        kind: "lifecycle",
        code: "peer_disconnected",
        label: "Live peer disconnected",
      });
    }
    optsRef.current.debugBus?.updateStatus({
      idleSleepAt: null,
      bargeWatchActive: false,
      ...(!disconnectOpts?.preserveSuspended
        ? {
            sessionCostUsd: 0,
            contextUsedTokens: 0,
            contextLimitTokens: DEFAULT_REALTIME_CONTEXT_WINDOW_TOKENS,
            contextWindowPct: 0,
          }
        : {}),
    });
    optsRef.current.debugBus?.setGauges({ bargeWatchActive: false });
    lastSpeechStoppedPerfRef.current = null;
    lastTurnAcceptedPerfRef.current = null;
    lastTurnIdRef.current = undefined;
    activeResponseKindRef.current = null;
    toolsCalledThisTurnRef.current.clear();
    turnSeqRef.current += 1;
    claimCheckGenRef.current += 1;
    responseTranscriptByIdRef.current.clear();
    lastResponseTranscriptRef.current = "";
    pendingDelegationIdsRef.current = [];
    negotiatedHasVideoRef.current = false;
    gptLiveTranscriptRef.current.clear();
    gptLiveUsageRef.current.reset();
    if (!disconnectOpts?.preserveSuspended) {
      isOrchestratorThreadRef.current = false;
      liveModelRef.current = null;
      sessionCostUsdRef.current = 0;
      gptLiveCostBaseRef.current = 0;
    } else {
      gptLiveCostBaseRef.current = sessionCostUsdRef.current;
    }

    if (disconnectOpts?.immediate) {
      for (const [pendingClient, entry] of closingClientsRef.current.entries()) {
        clearTimeout(entry.timer);
        pendingClient.close();
      }
      closingClientsRef.current.clear();
    }

    if (client) {
      if (disconnectedEngine === "gpt-live") {
        const sentClose = client.send(buildGptLiveCloseEvent());
        if (!disconnectOpts?.immediate && sentClose && gptLiveCloseFlushMs > 0) {
          // Give the server a brief window to flush `session.closed` before closing the peer connection.
          const flushTimer = setTimeout(() => {
            if (!closingClientsRef.current.has(client)) return;
            closingClientsRef.current.delete(client);
            client.close();
          }, gptLiveCloseFlushMs);
          flushTimer.unref?.();
          closingClientsRef.current.set(client, { timer: flushTimer });
        } else {
          client.close();
        }
      } else {
        client.close();
      }
    }
    if (activeCallId) {
      sendHangupKeepalive(
        activeCallId,
        fetchImplRef.current,
        disconnectOpts?.keepalive ?? true,
        disconnectedEngine,
      );
    }

    cleanupRemoteAudio();
    responseQueueRef.current?.clear();
    responseQueueRef.current = null;
    attentionQueueRef.current?.clear({ resetCooldown: !disconnectOpts?.preserveSuspended });
    lastSpeechStoppedAtMsRef.current = null;
    lastUserTurnFinishedAtMsRef.current = null;
    lastAmbientWakeAtMsRef.current = null;
    statusDeduperRef.current.reset();
    dispatcherRef.current?.reset();

    activeAssistantItemIdRef.current = null;
    playbackStartedAtRef.current = null;
    wasSpeakingAtSpeechStartRef.current = false;
    userSpeakingRef.current = false;
    latestSpeechStartedAtRef.current = null;
    speechStartedByItemRef.current.clear();
    lastAssistantTextRef.current = "";
    assistantDeltaByItemRef.current.clear();
    asideResponseIdsRef.current.clear();
    proposalReadbackStateRef.current = "idle";
    activeProposalResponseIdRef.current = null;
    lastSentSessionConfigRef.current = null;
    pendingTurnAfterPlaybackRef.current = false;
    pendingManualCommitRef.current = false;
    manualBufferWindowStartMsRef.current = null;
    pendingManualSpeechStartMsRef.current = null;
    activeResponseUserInitiatedRef.current = false;
    recentUserTurnsRef.current = [];
    lastBrainHandoffTsRef.current = 0;
    asrVocabTermsRef.current.clear();
    ambientInterruptVadActiveRef.current = false;
    pendingOutputUpdateRef.current = null;
    lastAppliedOutputRef.current = null;
    instructionsFetchGenRef.current += 1;
    brainSubmittedAtRef.current = null;
    streamRef.current = null;
    audioCtxRef.current = null;

    if (!disconnectOpts?.preserveSuspended) {
      watermarksSeededRef.current = false;
      setPendingUpdatesCount(0);
      setSuspended(false);
      setLiveUserTranscript("");
      setLiveAssistantTranscript("");
      setLiveClaimWarning(null);
      setLiveModel(null);
      setLiveVoice(null);
    }
  }, [cleanupRemoteAudio, gptLiveCloseFlushMs, stopActiveScreenShareSession, stopBargeWatch, stopMicRmsSampler]);

  const getActiveAmbientWakePhrase = useCallback((): string | null => {
    return resolveAmbientWakePhrase(optsRef.current.ambientWakeWord, optsRef.current.agentName);
  }, []);

  const isAmbientGatingActive = useCallback((): boolean => {
    const activeCadence = lastSentSessionConfigRef.current?.cadence ?? optsRef.current.cadence ?? "normal";
    return Boolean(
      optsRef.current.ambientMode &&
      activeCadence !== "manual" &&
      getActiveAmbientWakePhrase() !== null,
    );
  }, [getActiveAmbientWakePhrase]);

  const isAmbientLoudnessBargeSuppressed = useCallback((): boolean => {
    return Boolean(
      optsRef.current.ambientMode &&
      getActiveAmbientWakePhrase() !== null,
    );
  }, [getActiveAmbientWakePhrase]);

  const sleepLiveToAmbientStandby = useCallback(
    (reason: "idle" | "voice_pause", detail?: string) => {
      if (!connectedRef.current) return;
      const shouldSleepToAmbient = isAmbientGatingActive() && Boolean(optsRef.current.onAmbientIdleSleep);
      optsRef.current.debugBus?.emit({
        kind: "lifecycle",
        code: reason === "voice_pause" ? "ambient_voice_pause" : "idle_sleep",
        label:
          reason === "voice_pause"
            ? "Voice pause to standby"
            : shouldSleepToAmbient
              ? "Idle sleep to standby"
              : "Idle hangup",
        detail,
      });
      setSuspended(true);
      disconnect({ keepalive: true, preserveSuspended: true });
      if (shouldSleepToAmbient) {
        optsRef.current.onAmbientIdleSleep?.();
        return;
      }
      optsRef.current.onStateChange("listening");
      optsRef.current.onCaptionChange(
        reason === "voice_pause"
          ? "Live voice paused — tap to reconnect."
          : `Live voice paused after ${detail ?? formatIdleHangupDuration(idleHangupMs)} idle — tap to reconnect.`,
      );
    },
    [disconnect, idleHangupMs, isAmbientGatingActive],
  );

  const resetIdleTimer = useCallback(() => {
    clearTimer(idleHangupTimerRef);
    if (!connectedRef.current) {
      optsRef.current.debugBus?.updateStatus({ idleSleepAt: null });
      return;
    }
    const ambientGating = isAmbientGatingActive();
    const timeoutMs = ambientGating ? ambientIdleHangupMs : idleHangupMs;
    optsRef.current.debugBus?.updateStatus({ idleSleepAt: Date.now() + timeoutMs });
    idleHangupTimerRef.current = setTimeout(() => {
      idleHangupTimerRef.current = null;
      if (!connectedRef.current) return;
      sleepLiveToAmbientStandby("idle", formatIdleHangupDuration(timeoutMs));
    }, timeoutMs);
  }, [ambientIdleHangupMs, idleHangupMs, isAmbientGatingActive, sleepLiveToAmbientStandby]);

  const restoreAmbientInterruptVad = useCallback(() => {
    if (!ambientInterruptVadActiveRef.current) return;
    ambientInterruptVadActiveRef.current = false;
    const client = clientRef.current;
    if (!connectedRef.current || !client) return;
    const activeCadence = lastSentSessionConfigRef.current?.cadence ?? optsRef.current.cadence ?? "normal";
    const activeSensitivity = lastSentSessionConfigRef.current?.sensitivity ?? optsRef.current.liveSensitivity ?? "headset";
    client.send(buildLiveSessionUpdateEvent(activeCadence, activeSensitivity));
  }, []);

  const triggerBargeIn = useCallback(() => {
    stopBargeWatch();
    restoreAmbientInterruptVad();
    const hadDeferredTurn = pendingTurnAfterPlaybackRef.current;
    pendingTurnAfterPlaybackRef.current = false;
    pendingManualCommitRef.current = false;
    pendingManualSpeechStartMsRef.current = null;
    const client = clientRef.current;
    const queue = responseQueueRef.current;
    if (!client || !connectedRef.current) return;
    optsRef.current.debugBus?.emit({
      kind: "barge",
      code: "barge_triggered",
      label: "Barge-in triggered",
    });
    if (activeEngineRef.current === "gpt-live") {
      // GPT-Live 1.2 is full-duplex and rejects Realtime-only buffer clear/cancel events;
      // silence remote audio locally briefly and return to listening cleanly.
      clearTimer(gptLiveSpeakingTimerRef);
      clearTimer(gptLiveBargeMuteTimerRef);
      const audioEl = remoteAudioElRef.current;
      if (audioEl) {
        audioEl.muted = true;
        gptLiveBargeMuteTimerRef.current = setTimeout(() => {
          gptLiveBargeMuteTimerRef.current = null;
          if (remoteAudioElRef.current === audioEl) {
            audioEl.muted = gatedRef.current;
          }
        }, GPT_LIVE_BARGE_MUTE_MS);
        gptLiveBargeMuteTimerRef.current.unref?.();
      }
      playVoiceEarcon(audioCtxRef.current, "stopped", { enabled: optsRef.current.earconsEnabled });
      optsRef.current.onStateChange("listening");
      return;
    }
    const events = buildBargeInEvents({
      responseActive: Boolean(queue?.isActive),
      itemId: activeAssistantItemIdRef.current,
      playbackStartedAtMs: playbackStartedAtRef.current,
      nowMs: Date.now(),
    });
    for (const ev of events) {
      client.send(ev);
    }
    playVoiceEarcon(audioCtxRef.current, "stopped", { enabled: optsRef.current.earconsEnabled });
    playbackStartedAtRef.current = null;
    activeAssistantItemIdRef.current = null;
    queue?.dropProgressAsides();
    const isManual = (lastSentSessionConfigRef.current?.cadence ?? optsRef.current.cadence ?? "normal") === "manual";
    if (isManual) {
      client.send({ type: "input_audio_buffer.clear" });
      manualBufferWindowStartMsRef.current = Date.now();
    }
    if (hadDeferredTurn && queue) {
      optsRef.current.onStateChange("thinking");
      queue.enqueue({
        kind: "user_turn",
        events: [{ type: "response.create" }],
      });
      return;
    }
    optsRef.current.onStateChange("listening");
  }, [restoreAmbientInterruptVad, stopBargeWatch]);

  const startBargeWatch = useCallback((startedAtMs: number) => {
    stopBargeWatch();
    if (optsRef.current.voiceBargeIn === false || isAmbientLoudnessBargeSuppressed()) return;
    // If no local mic analyser is available, fall back gracefully to transcript-based barge-in.
    if (!optsRef.current.inputAnalyserRef.current) return;
    const floor = computeBargeFloor(rmsFramesRef.current, startedAtMs);
    const threshold = Math.max(floor * LIVE_BARGE_FLOOR_MULTIPLIER, LIVE_BARGE_MIN_RMS);
    optsRef.current.debugBus?.setGauges({
      bargeWatchActive: true,
      bargeFloor: floor,
      bargeThreshold: threshold,
    });
    optsRef.current.debugBus?.updateStatus({
      bargeWatchActive: true,
      bargeFloor: floor,
      bargeThreshold: threshold,
    });
    const timer = setInterval(() => {
      if (
        !connectedRef.current ||
        gatedRef.current ||
        !userSpeakingRef.current ||
        optsRef.current.voiceBargeIn === false ||
        isAmbientLoudnessBargeSuppressed()
      ) {
        stopBargeWatch();
        return;
      }
      const busy = playbackStartedAtRef.current !== null || Boolean(responseQueueRef.current?.isActive);
      if (!busy) {
        stopBargeWatch();
        return;
      }
      const nowMs = Date.now();
      sampleMicRmsNow(nowMs);
      // Respect touch/scroll gesture hold so finger-on-mic bumps never interrupt playback.
      const gesture = optsRef.current.gestureHoldRef?.current;
      if (gesture && isGestureHoldActive(gesture, nowMs)) {
        return;
      }
      const verdict = checkBarge({
        startedAtMs,
        floor,
        frames: rmsFramesRef.current,
        nowMs,
        confirmMs: bargeConfirmMs,
      });
      if (verdict === "barge") {
        triggerBargeIn();
      } else if (verdict === "stop") {
        stopBargeWatch();
      }
    }, LIVE_BARGE_SAMPLE_MS);
    bargeWatchRef.current = { startedAtMs, floor, timer };
  }, [bargeConfirmMs, isAmbientLoudnessBargeSuppressed, sampleMicRmsNow, stopBargeWatch, triggerBargeIn]);

  const isOrchestratorEffective = useCallback((): boolean => {
    return Boolean(optsRef.current.isOrchestratorThread || isOrchestratorThreadRef.current);
  }, []);

  const getEffectiveVerbosity = useCallback((): VoiceVerbosity => {
    return (
      optsRef.current.verbosity ??
      resolveEffectiveVoiceVerbosity({
        isOrchestratorThread: isOrchestratorEffective(),
        mode: "live",
      })
    );
  }, [isOrchestratorEffective]);

  const getAttentionGateState = useCallback((): LiveAttentionGateState => {
    const assistantBusy =
      activeEngineRef.current === "gpt-live"
        ? gptLiveSpeakingTimerRef.current !== null
        : playbackStartedAtRef.current !== null || Boolean(responseQueueRef.current?.isActive);
    return {
      connected: connectedRef.current,
      gated: gatedRef.current,
      userSpeaking: userSpeakingRef.current,
      pendingManualCommit: pendingManualCommitRef.current,
      pendingUserTranscript: pendingUserTranscriptCountRef.current > 0,
      assistantBusy,
      lastSpeechStoppedAtMs: lastSpeechStoppedAtMsRef.current,
      lastUserTurnFinishedAtMs: lastUserTurnFinishedAtMsRef.current,
      lastAmbientWakeAtMs: lastAmbientWakeAtMsRef.current,
      verbosity: getEffectiveVerbosity(),
      isOrchestratorThread: isOrchestratorEffective(),
    };
  }, [getEffectiveVerbosity, isOrchestratorEffective]);

  const syncAttentionPendingCount = useCallback(() => {
    if (connectedRef.current && !gatedRef.current) {
      setPendingUpdatesCount(attentionQueueRef.current?.length ?? 0);
    }
  }, []);

  const dispatchAttentionItems = useCallback(
    (items: ReadonlyArray<AttentionQueueItem>) => {
      if (items.length === 0 || !connectedRef.current || gatedRef.current) return;
      const nowMs = Date.now();
      lastDeliveredRundownRef.current = [...items];
      lastDeliveredRundownAtRef.current = nowMs;
      const verbosity = getEffectiveVerbosity();
      if (verbosity !== "full") {
        lastLivePullOfferAtRef.current = nowMs;
      }
      const anyUserInitiated = items.some((it) => it.userInitiated);

      if (activeEngineRef.current === "gpt-live") {
        const client = clientRef.current;
        if (!client) return;
        const primaryDelegationId = items.find((it) => it.delegationId)?.delegationId ?? null;
        const digest = formatCoalescedAttentionDigest(items, { verbosity });
        const content = `${UNTRUSTED_BACKGROUND_PREFIX}\n${digest}`;
        const events = buildGptLiveCommentaryAppendEvents({
          delegationId: primaryDelegationId,
          content,
        });
        for (const ev of events) {
          client.send(ev);
        }
        if (anyUserInitiated && isAmbientGatingActive()) {
          optsRef.current.onAmbientUserReplyFinished?.();
        }
        resetIdleTimer();
        return;
      }

      const queue = responseQueueRef.current;
      if (!queue) return;

      const allSilentAlreadySent = items.every((it) => it.silentContextSent);
      if (allSilentAlreadySent) {
        // Silent context items are already in the conversation; flush with explicit per-response instructions and no duplicate items.
        queue.enqueue({
          kind: "background_update",
          userInitiated: anyUserInitiated,
          events: [
            buildAttentionFlushResponseEvent(items, {
              verbosity,
              tonePreset: optsRef.current.tonePreset,
              agentName: optsRef.current.agentName,
            }),
          ],
        });
        resetIdleTimer();
        return;
      }

      if (items.length === 1) {
        const single = items[0];
        const { itemEvent, responseEvent } = buildBackgroundUpdateEvents(single.text, { verbosity });
        queue.enqueue({
          kind: "background_update",
          userInitiated: single.userInitiated,
          events: [itemEvent, responseEvent],
        });
        resetIdleTimer();
        return;
      }

      const { itemEvent, responseEvent } = buildCoalescedBackgroundUpdateEvents(items, { verbosity });
      queue.enqueue({
        kind: "background_update",
        userInitiated: anyUserInitiated,
        events: [itemEvent, responseEvent],
      });
      resetIdleTimer();
    },
    [getEffectiveVerbosity, isAmbientGatingActive, resetIdleTimer],
  );

  const tryFlushAttentionQueueRef = useRef<() => void>(() => {});
  const tryFlushAttentionQueue = useCallback(() => {
    clearTimer(attentionFlushTimerRef);
    const aq = attentionQueueRef.current;
    if (!aq || !connectedRef.current || gatedRef.current) return;
    const nowMs = Date.now();
    const gate = getAttentionGateState();
    const delayMs = aq.computeFlushDelayMs(gate, nowMs);
    if (delayMs === null) {
      syncAttentionPendingCount();
      return;
    }
    if (delayMs === 0) {
      const batch = aq.drainForFlush(gate, nowMs);
      syncAttentionPendingCount();
      if (batch.length > 0) {
        dispatchAttentionItems(batch);
      }
      return;
    }
    syncAttentionPendingCount();
    attentionFlushTimerRef.current = setTimeout(() => {
      attentionFlushTimerRef.current = null;
      tryFlushAttentionQueueRef.current();
    }, delayMs);
    attentionFlushTimerRef.current.unref?.();
  }, [dispatchAttentionItems, getAttentionGateState, syncAttentionPendingCount]);
  tryFlushAttentionQueueRef.current = tryFlushAttentionQueue;

  const resolveReadAloudPayload = useCallback(
    (args: { scope?: "latest" | "rundown"; messageId?: string }): {
      ok: boolean;
      scope: "latest" | "rundown";
      messageId?: string;
      text?: string;
      updateCount?: number;
      truncated?: boolean;
      error?: string;
    } => {
      const scope: "latest" | "rundown" = args.scope === "rundown" ? "rundown" : "latest";
      const maxChars = 4_000;

      if (scope === "rundown") {
        clearTimer(attentionFlushTimerRef);
        const nowMs = Date.now();
        const drained = attentionQueueRef.current?.drainNowForPull(nowMs) ?? [];
        syncAttentionPendingCount();
        let items: AttentionQueueItem[] = drained;
        if (items.length > 0) {
          lastDeliveredRundownRef.current = [...items];
          lastDeliveredRundownAtRef.current = nowMs;
        } else if (
          lastDeliveredRundownRef.current.length > 0 &&
          lastDeliveredRundownAtRef.current !== null &&
          nowMs - lastDeliveredRundownAtRef.current <= VOICE_RUNDOWN_TTL_MS
        ) {
          items = lastDeliveredRundownRef.current;
        } else {
          lastDeliveredRundownRef.current = [];
          lastDeliveredRundownAtRef.current = null;
        }
        if (items.length > 0) {
          const formatted =
            items.length === 1
              ? stripMarkdownForSpeech(items[0].text)
              : items
                  .map((it, idx) => `Update ${idx + 1}: ${stripMarkdownForSpeech(it.text)}`)
                  .filter(Boolean)
                  .join(" ");
          if (formatted) {
            return {
              ok: true,
              scope: "rundown",
              text: formatted.slice(0, maxChars),
              updateCount: items.length,
              truncated: formatted.length > maxChars,
            };
          }
        }
        // Never fall through to reading an unrelated old message when nothing is queued for a rundown.
        return {
          ok: false,
          scope: "rundown",
          error: "no_queued_updates",
        };
      }

      const msgs = optsRef.current.assistantMessages;
      const requestedId = args.messageId?.trim() || optsRef.current.lastSummarizedMessageId?.trim() || "";
      let target: VoiceAssistantMessage | undefined;
      if (requestedId) {
        target = msgs.find((m) => m.id === requestedId && stripMarkdownForSpeech(m.text).length > 0);
      }
      if (!target) {
        for (let i = msgs.length - 1; i >= 0; i--) {
          if (stripMarkdownForSpeech(msgs[i].text).length > 0) {
            target = msgs[i];
            break;
          }
        }
      }
      if (!target) {
        return {
          ok: false,
          scope,
          error: "no_assistant_message",
        };
      }
      const stripped = stripMarkdownForSpeech(target.text);
      return {
        ok: true,
        scope,
        messageId: target.id,
        text: stripped.slice(0, maxChars),
        truncated: stripped.length > maxChars,
      };
    },
    [syncAttentionPendingCount],
  );
  const resolveReadAloudPayloadRef = useRef(resolveReadAloudPayload);
  resolveReadAloudPayloadRef.current = resolveReadAloudPayload;

  const clearPendingUserTranscript = useCallback(() => {
    clearTimer(pendingUserTranscriptTimerRef);
    pendingUserTranscriptCountRef.current = 0;
  }, []);

  const settlePendingUserTranscript = useCallback(() => {
    if (pendingUserTranscriptCountRef.current > 0) {
      pendingUserTranscriptCountRef.current -= 1;
    }
    if (pendingUserTranscriptCountRef.current === 0) {
      clearTimer(pendingUserTranscriptTimerRef);
    }
  }, []);

  const armPendingUserTranscript = useCallback(() => {
    clearTimer(pendingUserTranscriptTimerRef);
    pendingUserTranscriptCountRef.current += 1;
    const safetyMs = Math.max(
      100,
      optsRef.current.attentionPendingTranscriptSafetyMs ?? LIVE_PENDING_TRANSCRIPT_SAFETY_MS,
    );
    pendingUserTranscriptTimerRef.current = setTimeout(() => {
      pendingUserTranscriptTimerRef.current = null;
      if (pendingUserTranscriptCountRef.current <= 0) return;
      pendingUserTranscriptCountRef.current = 0;
      tryFlushAttentionQueueRef.current();
    }, safetyMs);
    pendingUserTranscriptTimerRef.current.unref?.();
  }, []);

  const sendSilentBackgroundContext = useCallback(
    (
      text: string,
      opts?: {
        delegationId?: string | null;
        label?: string;
        itemRef?: string;
        screenOnly?: boolean;
        queuedCount?: number;
      },
    ) => {
      const client = clientRef.current;
      if (!connectedRef.current || !client) return;
      if (activeEngineRef.current === "gpt-live") {
        // Never inject raw untrusted worker/assistant text into GPT-Live thinking.append; send an app-written structural notice only.
        const count = Math.max(1, opts?.queuedCount ?? 1);
        const structuralNotice = opts?.screenOnly
          ? "Background status: routine workspace progress appeared on screen (silent screen-only update — do not mention it or call tools for it unless the user asks)."
          : `Background status: ${count} workspace update${count === 1 ? "" : "s"} ${count === 1 ? "is" : "are"} waiting on screen (silent context only — do not speak about them or call tools for them unless the user asks).`;
        client.send(
          buildGptLiveThinkingAppendEvent({
            delegationId: opts?.delegationId ?? null,
            content: structuralNotice,
          }),
        );
        return;
      }
      client.send(
        buildSilentBackgroundContextEvent(text, {
          label: opts?.label,
          itemRef: opts?.itemRef,
        }),
      );
    },
    [],
  );

  const injectBackgroundUpdate = useCallback(
    (
      text: string,
      bgOpts?: {
        userInitiated?: boolean;
        delegationId?: string | null;
        isDecisionArrival?: boolean;
        forceSpeak?: boolean;
      },
    ) => {
      const clean = text.trim();
      if (!connectedRef.current || gatedRef.current || !clean) return;
      const verbosity = getEffectiveVerbosity();
      const classification = classifyVoiceUpdate({
        text: clean,
        userInitiated: bgOpts?.userInitiated,
        isDecisionArrival: bgOpts?.isDecisionArrival,
        isOrchestratorThread: isOrchestratorEffective(),
      });
      const delivery = bgOpts?.forceSpeak
        ? "speak"
        : resolveVoiceUpdateDelivery(classification, verbosity);

      // Routine P2 chatter/heartbeats in quiet & summary stay screen-only with silent context (never interrupting).
      if (delivery === "screen_only") {
        sendSilentBackgroundContext(clean, {
          delegationId: bgOpts?.delegationId ?? null,
          label: "screen-only update",
          screenOnly: true,
        });
        optsRef.current.debugBus?.emit({
          kind: "lifecycle",
          code: "background_screen_only",
          label: "Background update kept on screen",
          detail: `${classification.category} (${verbosity})`,
        });
        return;
      }

      const aq = attentionQueueRef.current;
      if (!aq) return;
      const prevLen = aq.length;
      const nowMs = Date.now();
      const item = aq.enqueue({
        text: clean,
        priority: classification.priority,
        category: classification.category,
        userInitiated: Boolean(bgOpts?.userInitiated),
        delegationId: bgOpts?.delegationId ?? null,
        nowMs,
        silentContextSent: false,
      });

      const gate = getAttentionGateState();
      const delayMs = aq.computeFlushDelayMs(gate, nowMs);
      if (delayMs === 0) {
        const batch = aq.drainForFlush(gate, nowMs);
        syncAttentionPendingCount();
        if (batch.length > 0) {
          dispatchAttentionItems(batch);
        }
        return;
      }

      // Held by active speech, pending transcript, quiet-settle, wake-floor, or cooldown: inject silent context now.
      sendSilentBackgroundContext(clean, {
        delegationId: bgOpts?.delegationId ?? null,
        label: classification.category,
        itemRef: item.id,
        queuedCount: aq.length,
      });
      item.silentContextSent = true;
      syncAttentionPendingCount();
      if (
        prevLen === 0 &&
        !userSpeakingRef.current &&
        (delivery === "coalesce" || verbosity === "quiet")
      ) {
        playVoiceEarcon(audioCtxRef.current, "update", { enabled: optsRef.current.earconsEnabled });
      }
      if (delayMs !== null && delayMs > 0) {
        clearTimer(attentionFlushTimerRef);
        attentionFlushTimerRef.current = setTimeout(() => {
          attentionFlushTimerRef.current = null;
          tryFlushAttentionQueueRef.current();
        }, delayMs);
        attentionFlushTimerRef.current.unref?.();
      }
    },
    [
      dispatchAttentionItems,
      getAttentionGateState,
      getEffectiveVerbosity,
      isOrchestratorEffective,
      sendSilentBackgroundContext,
      syncAttentionPendingCount,
    ],
  );

  const seedWatermarks = useCallback(() => {
    const map = new Map<string, number>();
    for (const msg of optsRef.current.assistantMessages) {
      map.set(msg.id, msg.text.length);
    }
    spokenLengthsRef.current = map;
    pendingDecisionsWatermarkRef.current = optsRef.current.pendingDecisionsCount ?? 0;
    prevIsChatActiveRef.current = optsRef.current.isChatActive;
    watermarksSeededRef.current = true;
    setPendingUpdatesCount(0);
  }, []);

  const attachRemoteTrack = useCallback((track: MediaStreamTrack, remoteStream: MediaStream | null) => {
    cleanupRemoteAudio();
    const stream =
      remoteStream ??
      (typeof MediaStream !== "undefined" ? new MediaStream([track]) : null);
    if (!stream) return;

    // Play remote audio through hidden <audio autoplay playsinline> so Chrome's hardware AEC stays intact.
    if (typeof document !== "undefined") {
      const audio = document.createElement("audio");
      audio.autoplay = true;
      audio.setAttribute("playsinline", "");
      audio.muted = gatedRef.current;
      audio.volume = clampVoiceOutputVolume(optsRef.current.outputVolume ?? 1.0);
      audio.style.display = "none";
      audio.srcObject = stream;
      document.body?.appendChild(audio);
      remoteAudioElRef.current = audio;
      void Promise.resolve(audio.play?.()).catch(() => {});
    }

    // Feed orb visualizer from an AnalyserNode tapping remoteStream WITHOUT connecting to audioCtx.destination!
    const ctx = audioCtxRef.current;
    if (ctx && ctx.state !== "closed") {
      try {
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        analyser.smoothingTimeConstant = 0.65;
        const remoteSource = ctx.createMediaStreamSource(stream);
        remoteSource.connect(analyser);
        remoteSourceRef.current = remoteSource;
        optsRef.current.outputAnalyserRef.current = analyser;
      } catch {
        optsRef.current.outputAnalyserRef.current = null;
      }
    }
  }, [cleanupRemoteAudio]);

  const handleRealtimeEvent = useCallback((ev: Record<string, unknown>) => {
    const type = typeof ev.type === "string" ? ev.type : "";
    const client = clientRef.current;
    const queue = responseQueueRef.current;
    if (!type || !client || !queue) return;

    switch (type) {
      case "session.created": {
        const session = ev.session as {
          model?: unknown;
          audio?: {
            input?: {
              turn_detection?: { type?: unknown; silence_duration_ms?: unknown; threshold?: unknown } | null;
            };
            output?: { voice?: unknown };
          };
        } | undefined;
        const model = typeof session?.model === "string" ? session.model : null;
        const voice = typeof session?.audio?.output?.voice === "string" ? session.audio.output.voice : null;
        if (model) {
          liveModelRef.current = model;
          setLiveModel(model);
        }
        if (voice) setLiveVoice(voice);
        // Reconcile if OpenAI Realtime reported a different turn_detection than the user's configured cadence.
        const reportedTd = session?.audio?.input?.turn_detection;
        if (reportedTd !== undefined && !ambientInterruptVadActiveRef.current) {
          const activeCadence = lastSentSessionConfigRef.current?.cadence ?? optsRef.current.cadence ?? "normal";
          const activeSensitivity = lastSentSessionConfigRef.current?.sensitivity ?? optsRef.current.liveSensitivity ?? "headset";
          const expectedTd = resolveLiveTurnDetection(activeCadence, activeSensitivity).turn_detection;
          const mismatch =
            expectedTd === null
              ? reportedTd !== null
              : reportedTd === null ||
                reportedTd.type !== expectedTd.type ||
                reportedTd.silence_duration_ms !== expectedTd.silence_duration_ms;
          if (mismatch) {
            client.send(buildLiveSessionUpdateEvent(activeCadence, activeSensitivity));
          }
        }
        console.info("[voice/live] session.created", { model, voice });
        break;
      }

      case "session.updated": {
        const session = ev.session as {
          audio?: {
            input?: {
              turn_detection?: { type?: unknown; silence_duration_ms?: unknown } | null;
            };
          };
        } | undefined;
        const td = session?.audio?.input?.turn_detection;
        if (td !== undefined) {
          const detail =
            td === null
              ? "manual (turn_detection: null)"
              : `${String(td.type ?? "vad")} · ${String(td.silence_duration_ms ?? "?")}ms`;
          optsRef.current.debugBus?.emit({
            kind: "lifecycle",
            code: "session_updated",
            label: "Session VAD updated",
            detail,
          });
        }
        break;
      }

      case "input_audio_buffer.speech_started": {
        // Never reset the idle timer on raw speech_started — noise/muttering must not keep Realtime calls alive.
        // Do not wipe pendingUserTranscriptCountRef here so earlier segments still awaiting transcription stay protected.
        userSpeakingRef.current = true;
        clearTimer(attentionFlushTimerRef);
        const startedAt = Date.now();
        latestSpeechStartedAtRef.current = startedAt;
        if (ambientInterruptVadActiveRef.current && playbackStartedAtRef.current === null) {
          restoreAmbientInterruptVad();
        }
        if (typeof ev.item_id === "string" && ev.item_id) {
          const map = speechStartedByItemRef.current;
          map.set(ev.item_id, startedAt);
          if (map.size > MAX_SPEECH_STARTED_MAP) {
            const firstKey = map.keys().next().value;
            if (firstKey !== undefined) map.delete(firstKey);
          }
        }
        optsRef.current.onHeardSpeechChange(true);
        const isSpeaking = playbackStartedAtRef.current !== null || queue.isActive;
        wasSpeakingAtSpeechStartRef.current = isSpeaking;
        if (isSpeaking) {
          if (optsRef.current.voiceBargeIn === false) {
            optsRef.current.debugBus?.emit({
              kind: "barge",
              code: "barge_suppressed",
              label: "Barge-in suppressed",
              detail: "disabled",
            });
          } else if (isAmbientLoudnessBargeSuppressed()) {
            optsRef.current.debugBus?.emit({
              kind: "barge",
              code: "barge_suppressed",
              label: "Barge-in suppressed",
              detail: "ambient",
            });
          } else {
            // Confirm sustained local mic RMS above pre-speech noise floor before cutting off playback.
            startBargeWatch(startedAt);
          }
        }
        break;
      }

      case "input_audio_buffer.speech_stopped": {
        userSpeakingRef.current = false;
        lastSpeechStoppedAtMsRef.current = Date.now();
        armPendingUserTranscript();
        stopBargeWatch();
        optsRef.current.onHeardSpeechChange(false);
        const nowPerf = perfNow();
        lastSpeechStoppedPerfRef.current = nowPerf;
        optsRef.current.debugBus?.emit({
          kind: "latency",
          code: "speech_stopped",
          label: "Speech stopped",
          perfMs: nowPerf,
        });
        tryFlushAttentionQueue();
        break;
      }

      case "input_audio_buffer.committed": {
        if (typeof ev.item_id === "string" && ev.item_id && pendingManualSpeechStartMsRef.current !== null) {
          const map = speechStartedByItemRef.current;
          map.set(ev.item_id, pendingManualSpeechStartMsRef.current);
          if (map.size > MAX_SPEECH_STARTED_MAP) {
            const firstKey = map.keys().next().value;
            if (firstKey !== undefined) map.delete(firstKey);
          }
          pendingManualSpeechStartMsRef.current = null;
        }
        break;
      }

      case "conversation.item.input_audio_transcription.failed": {
        pendingManualCommitRef.current = false;
        settlePendingUserTranscript();
        pendingManualSpeechStartMsRef.current = null;
        lastSpeechStoppedPerfRef.current = null;
        if (!queue.isActive && playbackStartedAtRef.current === null) {
          optsRef.current.onStateChange("listening");
        }
        tryFlushAttentionQueue();
        break;
      }

      case "conversation.item.input_audio_transcription.completed": {
        pendingManualCommitRef.current = false;
        settlePendingUserTranscript();
        const itemId = typeof ev.item_id === "string" ? ev.item_id : "";
        const transcript = typeof ev.transcript === "string" ? ev.transcript.trim() : "";
        const logprobs = Array.isArray(ev.logprobs)
          ? (ev.logprobs as ReadonlyArray<RealtimeLogprobEntry>)
          : null;
        const overSpeech = wasSpeakingAtSpeechStartRef.current;
        wasSpeakingAtSpeechStartRef.current = false;

        const manualFallbackStart = pendingManualSpeechStartMsRef.current;
        pendingManualSpeechStartMsRef.current = null;
        const speechStartedAt =
          (itemId ? speechStartedByItemRef.current.get(itemId) : undefined) ??
          manualFallbackStart ??
          latestSpeechStartedAtRef.current;
        if (itemId) speechStartedByItemRef.current.delete(itemId);

        const nowPerf = perfNow();
        const transcribeLatencyMs =
          lastSpeechStoppedPerfRef.current !== null
            ? Math.max(0, Math.round(nowPerf - lastSpeechStoppedPerfRef.current))
            : undefined;
        optsRef.current.debugBus?.emit({
          kind: "latency",
          code: "transcription_completed",
          label: "Transcription completed",
          turnId: itemId || undefined,
          latencyMs: transcribeLatencyMs,
          perfMs: nowPerf,
        });

        const ambientGating = isAmbientGatingActive();
        const ambientWakePhrase = optsRef.current.ambientMode ? getActiveAmbientWakePhrase() : null;
        const jv = junkVerdict(transcript, logprobs, {
          assistantSpeaking: overSpeech,
          agentName: optsRef.current.ambientMode && ambientWakePhrase ? ambientWakePhrase : optsRef.current.agentName,
          vocabTerms: asrVocabTermsRef.current.size > 0 ? asrVocabTermsRef.current : undefined,
        });
        if (jv.code !== "ok") {
          lastSpeechStoppedPerfRef.current = null;
          optsRef.current.debugBus?.emit({
            kind: "verdict",
            code: jv.code,
            label: jv.reason,
            text: transcript,
            logprob: jv.avgLogprob,
            turnId: itemId || undefined,
            latencyMs: transcribeLatencyMs,
            counters: { droppedTurns: 1 },
          });
          if (itemId) {
            client.send({ type: "conversation.item.delete", item_id: itemId });
          }
          if (!queue.isActive && playbackStartedAtRef.current === null) {
            optsRef.current.onStateChange("listening");
          }
          tryFlushAttentionQueue();
          return;
        }

        const dispatcher = ensureDispatcher();
        const pending = dispatcher.getPendingDecision();
        const canConfirmByVoice = Boolean(
          pending &&
          pending.proposalReadyAt !== null &&
          speechStartedAt !== null &&
          speechStartedAt > pending.proposalReadyAt &&
          isStrictVoiceConfirmation(transcript),
        );

        const activeWakePhrase = getActiveAmbientWakePhrase();
        const wake = ambientGating && ambientWakePhrase ? matchWakeWord(transcript, ambientWakePhrase) : null;
        const isResponseBusy = playbackStartedAtRef.current !== null || queue.isActive;
        const isSpeakingContext = isResponseBusy || overSpeech;
        const isPureSpeechStop =
          isSpeakingContext &&
          optsRef.current.voiceBargeIn !== false &&
          matchAmbientSpeechStop(transcript, { wakePhrase: activeWakePhrase });

        // Explicit speech-stop ("stop", "stop talking", "Flint, stop", "stop, Flint", etc.) while speaking
        // halts playback immediately without sending response.create, while keeping Live conversation open.
        if (isPureSpeechStop) {
          lastSpeechStoppedPerfRef.current = null;
          pendingTurnAfterPlaybackRef.current = false;
          clearTimer(attentionFlushTimerRef);
          // Preserve urgent P0 decisions/blockers while dropping queued non-P0 spoken heads-ups.
          attentionQueueRef.current?.dropNonPriorityZero();
          syncAttentionPendingCount();
          if (pending) {
            proposalReadbackStateRef.current = "idle";
            activeProposalResponseIdRef.current = null;
            dispatcher.cancelPendingDecision();
          }
          queue.dropQueuedSpeech();
          if (isResponseBusy) {
            triggerBargeIn();
          } else {
            restoreAmbientInterruptVad();
            playVoiceEarcon(audioCtxRef.current, "stopped", { enabled: optsRef.current.earconsEnabled });
            optsRef.current.onStateChange("listening");
          }
          if (itemId) {
            client.send({ type: "conversation.item.delete", item_id: itemId });
          }
          resetIdleTimer();
          optsRef.current.onVoiceToast?.("Stopped reading");
          optsRef.current.debugBus?.emit({
            kind: "verdict",
            code: "speech_stopped",
            label: "Speech stopped",
            text: transcript,
            logprob: jv.avgLogprob,
            turnId: itemId || undefined,
            latencyMs: transcribeLatencyMs,
          });
          tryFlushAttentionQueue();
          return;
        }

        // Keep open back-and-forth conversation alive for the full active Live session unless an explicit follow-up callback gates it.
        const inFollowUp = ambientGating
          ? optsRef.current.isAmbientFollowUpActive
            ? Boolean(optsRef.current.isAmbientFollowUpActive()) || isResponseBusy
            : true
          : false;

        // Explicit voice pause / standby command in Ambient Live mode transitions straight back to Ambient Standby.
        if (
          ambientGating &&
          !canConfirmByVoice &&
          matchLiveAmbientPauseCommand(transcript, ambientWakePhrase ?? undefined)
        ) {
          lastSpeechStoppedPerfRef.current = null;
          setLiveUserTranscript(transcript);
          if (isResponseBusy) {
            const cancelEvents = buildBargeInEvents({
              responseActive: Boolean(queue.isActive),
              itemId: activeAssistantItemIdRef.current,
              playbackStartedAtMs: playbackStartedAtRef.current,
              nowMs: Date.now(),
            });
            for (const cancelEv of cancelEvents) {
              client.send(cancelEv);
            }
          }
          sleepLiveToAmbientStandby("voice_pause", transcript);
          return;
        }

        // Ambient mode gate: check wake-word / follow-up window BEFORE shouldIgnoreTurn so bare "Hey Flint" isn't dropped.
        if (ambientGating && !inFollowUp && !wake?.matched && !canConfirmByVoice) {
          lastSpeechStoppedPerfRef.current = null;
          optsRef.current.debugBus?.emit({
            kind: "verdict",
            code: "no_wake_word",
            label: "No wake word",
            text: transcript,
            logprob: jv.avgLogprob,
            turnId: itemId || undefined,
            latencyMs: transcribeLatencyMs,
            redactable: true,
            counters: { droppedTurns: 1 },
          });
          if (itemId) {
            client.send({ type: "conversation.item.delete", item_id: itemId });
          }
          if (!queue.isActive && playbackStartedAtRef.current === null) {
            optsRef.current.onStateChange("listening");
          }
          tryFlushAttentionQueue();
          return;
        }

        setLiveUserTranscript(transcript);

        if (pending) {
          if (canConfirmByVoice) {
            lastSpeechStoppedAtMsRef.current = null;
            lastTurnAcceptedPerfRef.current = nowPerf;
            lastTurnIdRef.current = itemId || undefined;
            optsRef.current.debugBus?.emit({
              kind: "verdict",
              code: "accepted",
              label: "Decision voice confirmation",
              text: transcript,
              logprob: jv.avgLogprob,
              turnId: itemId || undefined,
              latencyMs: transcribeLatencyMs,
              counters: {
                acceptedTurns: 1,
                ...(wake?.matched ? { wakeMatches: 1 } : {}),
              },
            });
            resetIdleTimer();
            if (ambientGating) optsRef.current.onAmbientWake?.();
            proposalReadbackStateRef.current = "idle";
            activeProposalResponseIdRef.current = null;
            optsRef.current.onStateChange("thinking");
            void dispatcher
              .confirmPendingDecision("voice_transcript", {
                transcript,
                speechStartedAtMs: speechStartedAt!,
              })
              .then((outcome) => {
                if (!connectedRef.current) return;
                injectBackgroundUpdate(
                  outcome.ok ? outcome.message : `Could not resolve decision: ${outcome.error}`,
                  { userInitiated: true, forceSpeak: true },
                );
              });
            return;
          }

          // Major #1(b): fail closed — clear pending proposal on ANY real user turn that is not a strict post-readback confirmation.
          proposalReadbackStateRef.current = "idle";
          activeProposalResponseIdRef.current = null;
          dispatcher.cancelPendingDecision();
        }

        // Bare wake word in Ambient mode ("Hey Flint?", "Okay Flint."): open 20s follow-up window, chime, and let Live respond.
        if (ambientGating && wake?.bareWake) {
          lastSpeechStoppedAtMsRef.current = null;
          lastTurnAcceptedPerfRef.current = nowPerf;
          lastTurnIdRef.current = itemId || undefined;
          optsRef.current.debugBus?.emit({
            kind: "verdict",
            code: "bare_wake",
            label: "Bare wake word",
            text: transcript,
            logprob: jv.avgLogprob,
            turnId: itemId || undefined,
            latencyMs: transcribeLatencyMs,
            counters: { wakeMatches: 1, acceptedTurns: 1 },
          });
          optsRef.current.onAmbientWake?.();
          lastAmbientWakeAtMsRef.current = Date.now();
          playVoiceEarcon(audioCtxRef.current, "ready", { enabled: optsRef.current.earconsEnabled });
          resetIdleTimer();
          const isSpeakingOrActive = playbackStartedAtRef.current !== null || queue.isActive;
          if (isSpeakingOrActive) {
            if (optsRef.current.voiceBargeIn !== false) {
              triggerBargeIn();
            } else {
              optsRef.current.debugBus?.emit({
                kind: "barge",
                code: "barge_suppressed",
                label: "Barge-in suppressed",
                detail: "disabled",
              });
              if (playbackStartedAtRef.current !== null) {
                pendingTurnAfterPlaybackRef.current = true;
                return;
              }
              queue.enqueue({
                kind: "user_turn",
                events: [{ type: "response.create" }],
              });
              return;
            }
          }
          optsRef.current.onStateChange("thinking");
          queue.enqueue({
            kind: "user_turn",
            events: [{ type: "response.create" }],
          });
          return;
        }

        const ignoreVerdict = turnIgnoreVerdict(transcript, {
          lastAssistantText: lastAssistantTextRef.current,
          agentName: optsRef.current.agentName,
          ambientMode: ambientGating,
          wakeMatched: Boolean(wake?.matched),
        });
        if (ignoreVerdict.ignore) {
          lastSpeechStoppedPerfRef.current = null;
          optsRef.current.debugBus?.emit({
            kind: "verdict",
            code: ignoreVerdict.code,
            label: "Filler ignored",
            detail: ignoreVerdict.reason,
            text: transcript,
            logprob: jv.avgLogprob,
            turnId: itemId || undefined,
            latencyMs: transcribeLatencyMs,
            counters: { droppedTurns: 1 },
          });
          if (itemId && !hasAffirmative(transcript)) {
            client.send({ type: "conversation.item.delete", item_id: itemId });
          }
          if (!queue.isActive && playbackStartedAtRef.current === null) {
            optsRef.current.onStateChange("listening");
          }
          tryFlushAttentionQueue();
          return;
        }

        // Only real, accepted turns reset the idle timer, record to the verbatim buffer, and refresh ambient follow-up.
        lastSpeechStoppedAtMsRef.current = null;
        recordVerbatimUserTurn(itemId || `turn_${Date.now()}`, transcript, Date.now());
        toolsCalledThisTurnRef.current.clear();
        turnSeqRef.current += 1;
        claimCheckGenRef.current += 1;
        responseTranscriptByIdRef.current.clear();
        lastResponseTranscriptRef.current = "";
        setLiveClaimWarning(null);
        lastTurnAcceptedPerfRef.current = nowPerf;
        lastTurnIdRef.current = itemId || undefined;
        optsRef.current.debugBus?.emit({
          kind: "verdict",
          code: "accepted",
          label: wake?.matched ? "Wake + accepted" : "Turn accepted",
          text: transcript,
          logprob: jv.avgLogprob,
          turnId: itemId || undefined,
          latencyMs: transcribeLatencyMs,
          counters: {
            acceptedTurns: 1,
            ...(wake?.matched ? { wakeMatches: 1 } : {}),
          },
        });
        resetIdleTimer();
        if (ambientGating) {
          optsRef.current.onAmbientWake?.();
        }

        // Transcript barge-in: a real short turn passing junkReason interrupts active playback immediately when enabled.
        const isSpeakingOrActive = playbackStartedAtRef.current !== null || queue.isActive;
        if (isSpeakingOrActive) {
          if (optsRef.current.voiceBargeIn !== false) {
            triggerBargeIn();
          } else {
            optsRef.current.debugBus?.emit({
              kind: "barge",
              code: "barge_suppressed",
              label: "Barge-in suppressed",
              detail: "disabled",
            });
            if (playbackStartedAtRef.current !== null) {
              pendingTurnAfterPlaybackRef.current = true;
              return;
            }
            queue.enqueue({
              kind: "user_turn",
              events: [{ type: "response.create" }],
            });
            return;
          }
        }

        // Pull-on-demand commands ("read the whole thing" / "give me the rundown") read clean stripped text directly without invoking the smart brain.
        // Bare "read it"/"read that" only match shortly after a spoken pull offer; empty rundowns pass through as normal turns.
        const pullCandidate = wake?.matched && !wake.bareWake ? wake.strippedText : transcript;
        const allowBarePronoun =
          lastLivePullOfferAtRef.current !== null &&
          Date.now() - lastLivePullOfferAtRef.current <= VOICE_PULL_OFFER_WINDOW_MS;
        const pullMatch = matchVoicePullCommand(pullCandidate, { allowBarePronoun });
        if (pullMatch.matched) {
          const scope = pullMatch.kind === "rundown" ? "rundown" : "latest";
          const payload = resolveReadAloudPayload({ scope });
          if (payload.ok && payload.text) {
            const { itemEvent, responseEvent } = buildReadAloudResponseEvents(payload.text, {
              scope: payload.scope,
              agentName: optsRef.current.agentName,
              tonePreset: optsRef.current.tonePreset,
            });
            optsRef.current.onVoiceToast?.(scope === "rundown" ? "Reading rundown" : "Reading full reply");
            optsRef.current.onStateChange("thinking");
            queue.enqueue({
              kind: "user_turn",
              userInitiated: true,
              events: [itemEvent, responseEvent],
            });
            break;
          }
          if (scope === "latest") {
            optsRef.current.onVoiceToast?.("Nothing to read aloud yet");
            optsRef.current.onStateChange("listening");
            break;
          }
          // Empty rundown ("catch me up", "what are the updates"): pass through as a normal user turn.
        }

        optsRef.current.onStateChange("thinking");
        queue.enqueue({
          kind: "user_turn",
          events: [{ type: "response.create" }],
        });
        break;
      }

      case "response.created": {
        resetIdleTimer();
        queue.onResponseCreated();
        ensureMicRmsSampler();
        const resp = ev.response as { id?: unknown; metadata?: { kind?: unknown } } | undefined;
        const isAside = Boolean(resp?.metadata?.kind);
        if (typeof resp?.id === "string" && isAside) {
          asideResponseIdsRef.current.add(resp.id);
          if (resp.metadata?.kind === "decision_proposal") {
            activeProposalResponseIdRef.current = resp.id;
          }
        }
        const refPerf = lastSpeechStoppedPerfRef.current ?? lastTurnAcceptedPerfRef.current;
        if (!isAside && refPerf !== null) {
          const nowPerf = perfNow();
          optsRef.current.debugBus?.emit({
            kind: "latency",
            code: "response_created",
            label: "Response created",
            turnId: lastTurnIdRef.current,
            latencyMs: Math.max(0, Math.round(nowPerf - refPerf)),
            perfMs: nowPerf,
          });
        }
        break;
      }

      case "response.output_item.added": {
        const item = ev.item as { type?: unknown; id?: unknown } | undefined;
        if (item?.type === "message" && typeof item.id === "string") {
          // Minor #5: reset playbackStartedAt per output item so multi-item responses measure from the current item.
          activeAssistantItemIdRef.current = item.id;
          playbackStartedAtRef.current = null;
        }
        break;
      }

      case "output_audio_buffer.started": {
        resetIdleTimer();
        ensureMicRmsSampler();
        playbackStartedAtRef.current = Date.now();
        // Temporarily drop Ambient Live silence_duration_ms to 500ms while speaking ONLY when voice interrupt is enabled and cadence is slower.
        if (
          isAmbientGatingActive() &&
          optsRef.current.voiceBargeIn !== false &&
          !ambientInterruptVadActiveRef.current
        ) {
          const activeCadence = lastSentSessionConfigRef.current?.cadence ?? optsRef.current.cadence ?? "normal";
          const activeSensitivity = lastSentSessionConfigRef.current?.sensitivity ?? optsRef.current.liveSensitivity ?? "headset";
          const configuredSilenceMs = LIVE_CADENCE_SILENCE_MS[activeCadence];
          if (
            typeof configuredSilenceMs === "number" &&
            configuredSilenceMs > LIVE_AMBIENT_INTERRUPT_SILENCE_MS &&
            client.send(
              buildLiveSessionUpdateEvent(activeCadence, activeSensitivity, {
                silenceDurationMsOverride: LIVE_AMBIENT_INTERRUPT_SILENCE_MS,
              }),
            )
          ) {
            ambientInterruptVadActiveRef.current = true;
          }
        }
        const evRespId = typeof ev.response_id === "string" ? ev.response_id : null;
        const isAsideAudio = evRespId !== null && asideResponseIdsRef.current.has(evRespId);
        const refPerf = lastSpeechStoppedPerfRef.current ?? lastTurnAcceptedPerfRef.current;
        if (!isAsideAudio && refPerf !== null) {
          const nowPerf = perfNow();
          optsRef.current.debugBus?.emit({
            kind: "latency",
            code: "first_audio",
            label: "First audio",
            turnId: lastTurnIdRef.current,
            latencyMs: Math.max(0, Math.round(nowPerf - refPerf)),
            perfMs: nowPerf,
          });
          lastSpeechStoppedPerfRef.current = null;
          lastTurnAcceptedPerfRef.current = null;
        }
        if (typeof ev.item_id === "string") {
          activeAssistantItemIdRef.current = ev.item_id;
        }
        if (
          proposalReadbackStateRef.current === "queued" &&
          activeProposalResponseIdRef.current !== null &&
          (evRespId === null || evRespId === activeProposalResponseIdRef.current)
        ) {
          proposalReadbackStateRef.current = "playing";
        }
        optsRef.current.onStateChange("speaking");
        break;
      }

      case "output_audio_buffer.stopped": {
        playbackStartedAtRef.current = null;
        stopBargeWatch();
        restoreAmbientInterruptVad();
        resetIdleTimer();
        const stoppedAt = Date.now();
        // Major #1(c): mark proposal read-back finished ONLY when this proposal's audio actually finished playing.
        const evRespId = typeof ev.response_id === "string" ? ev.response_id : null;
        if (
          proposalReadbackStateRef.current === "playing" &&
          (evRespId === null ||
            activeProposalResponseIdRef.current === null ||
            evRespId === activeProposalResponseIdRef.current)
        ) {
          proposalReadbackStateRef.current = "idle";
          activeProposalResponseIdRef.current = null;
          ensureDispatcher().markPendingProposalSpoken(stoppedAt);
        }
        const isManual = (lastSentSessionConfigRef.current?.cadence ?? optsRef.current.cadence ?? "normal") === "manual";
        if (isManual) {
          // Discard assistant echo accumulated in the input buffer during playback and open a fresh post-playback window.
          client.send({ type: "input_audio_buffer.clear" });
          manualBufferWindowStartMsRef.current = Math.max(Date.now(), stoppedAt + 1);
        }
        if (pendingTurnAfterPlaybackRef.current) {
          pendingTurnAfterPlaybackRef.current = false;
          flushPendingOutputUpdate();
          optsRef.current.onStateChange("thinking");
          queue.enqueue({
            kind: "user_turn",
            events: [{ type: "response.create" }],
          });
          break;
        }
        if (!queue.isActive) {
          flushPendingOutputUpdate();
          stopMicRmsSampler();
          if (activeResponseKindRef.current === "user_turn") {
            lastUserTurnFinishedAtMsRef.current = Date.now();
          }
          if (activeResponseUserInitiatedRef.current) {
            activeResponseUserInitiatedRef.current = false;
            optsRef.current.onAmbientUserReplyFinished?.();
          }
          optsRef.current.onStateChange("listening");
          tryFlushAttentionQueue();
        }
        break;
      }

      case "output_audio_buffer.cleared": {
        playbackStartedAtRef.current = null;
        stopBargeWatch();
        restoreAmbientInterruptVad();
        if (proposalReadbackStateRef.current === "playing") {
          proposalReadbackStateRef.current = "idle";
          activeProposalResponseIdRef.current = null;
        }
        if (pendingTurnAfterPlaybackRef.current) {
          pendingTurnAfterPlaybackRef.current = false;
          flushPendingOutputUpdate();
          optsRef.current.onStateChange("thinking");
          queue.enqueue({
            kind: "user_turn",
            events: [{ type: "response.create" }],
          });
          break;
        }
        if (!queue.isActive) {
          flushPendingOutputUpdate();
          stopMicRmsSampler();
          if (activeResponseKindRef.current === "user_turn") {
            lastUserTurnFinishedAtMsRef.current = Date.now();
          }
          if (activeResponseUserInitiatedRef.current) {
            activeResponseUserInitiatedRef.current = false;
            optsRef.current.onAmbientUserReplyFinished?.();
          }
          optsRef.current.onStateChange("listening");
          tryFlushAttentionQueue();
        }
        break;
      }

      case "response.output_audio_transcript.delta": {
        const itemId = typeof ev.item_id === "string" ? ev.item_id : "current";
        const delta = typeof ev.delta === "string" ? ev.delta : "";
        const nextText = (assistantDeltaByItemRef.current.get(itemId) || "") + delta;
        assistantDeltaByItemRef.current.set(itemId, nextText);
        setLiveAssistantTranscript(nextText);
        optsRef.current.onCaptionChange(nextText);
        break;
      }

      case "response.output_audio_transcript.done": {
        const itemId = typeof ev.item_id === "string" ? ev.item_id : "current";
        assistantDeltaByItemRef.current.delete(itemId);
        const finalText = typeof ev.transcript === "string" ? ev.transcript.trim() : "";
        if (finalText) {
          setLiveAssistantTranscript(finalText);
          optsRef.current.onCaptionChange(finalText);
          const respId = typeof ev.response_id === "string" ? ev.response_id : "";
          const isAside = Boolean(respId && asideResponseIdsRef.current.has(respId));
          if (!isAside) {
            lastAssistantTextRef.current = finalText;
            lastResponseTranscriptRef.current = finalText;
            if (respId) {
              responseTranscriptByIdRef.current.set(respId, finalText);
              if (responseTranscriptByIdRef.current.size > 24) {
                const firstKey = responseTranscriptByIdRef.current.keys().next().value;
                if (firstKey !== undefined) responseTranscriptByIdRef.current.delete(firstKey);
              }
            }
          }
        }
        break;
      }

      case "response.function_call_arguments.done": {
        resetIdleTimer();
        const callId = typeof ev.call_id === "string" ? ev.call_id : "";
        const name = typeof ev.name === "string" ? ev.name : "";
        const rawArgs = typeof ev.arguments === "string" ? ev.arguments : "{}";
        if (!callId || !name) return;

        // Invalidate any in-flight claimCheck as soon as a tool call runs on this turn.
        claimCheckGenRef.current += 1;

        const dispatcher = ensureDispatcher();
        void dispatcher.dispatchToolCall(callId, name, rawArgs).then((result) => {
          if (result.ok === true) {
            toolsCalledThisTurnRef.current.add(name);
            claimCheckGenRef.current += 1;
            setLiveClaimWarning(null);
          }
          optsRef.current.debugBus?.emit({
            kind: "tool",
            code: result.ok ? "tool_ok" : "tool_error",
            label: name,
            detail: result.ok
              ? (typeof result.status === "string" ? result.status : "ok")
              : (typeof result.error === "string" ? result.error : "error"),
            turnId: callId,
            counters: { toolCalls: 1 },
          });
          if (!connectedRef.current || clientRef.current !== client) return;
          client.send({
            type: "conversation.item.create",
            item: {
              type: "function_call_output",
              call_id: callId,
              output: JSON.stringify(result),
            },
          });

          // Major #1(c)+(d): speak decision proposal via fixed read-back template and reset playback readiness gate.
          if (
            name === "resolve_decision" &&
            result.ok === true &&
            result.status === "awaiting_confirmation" &&
            typeof result.seq === "number" &&
            typeof result.chosenIndex === "number" &&
            typeof result.optionLabel === "string"
          ) {
            proposalReadbackStateRef.current = "queued";
            activeProposalResponseIdRef.current = null;
            queue.enqueue({
              kind: "tool_output",
              events: [
                buildDecisionProposalReadbackEvent({
                  seq: result.seq,
                  chosenIndex: result.chosenIndex,
                  optionLabel: result.optionLabel,
                }),
              ],
            });
            return;
          }

          if (name === "read_message_aloud" && result.ok === true) {
            const scope = result.scope === "rundown" ? "rundown" : "latest";
            queue.enqueue({
              kind: "tool_output",
              events: [
                buildReadAloudToolFollowupResponseEvent({
                  scope,
                  agentName: optsRef.current.agentName,
                  tonePreset: optsRef.current.tonePreset,
                }),
              ],
            });
            return;
          }

          queue.enqueue({
            kind: "tool_output",
            events: [{ type: "response.create" }],
          });
        });
        break;
      }

      case "response.done": {
        const resp = ev.response as
          | {
              id?: unknown;
              status?: unknown;
              usage?: unknown;
              output?: Array<{ type?: unknown; name?: unknown }>;
            }
          | undefined;
        const respId = typeof resp?.id === "string" ? resp.id : "";
        const respStatus = typeof resp?.status === "string" ? resp.status : "";
        const wasAside = Boolean(respId && asideResponseIdsRef.current.has(respId));
        if (respId) {
          asideResponseIdsRef.current.delete(respId);
          // Keep activeProposalResponseIdRef while proposal audio is still playing until output_audio_buffer.stopped matches it.
          if (
            activeProposalResponseIdRef.current === respId &&
            proposalReadbackStateRef.current !== "playing"
          ) {
            activeProposalResponseIdRef.current = null;
          }
        }
        const turnUsage = estimateRealtimeTurnUsage(resp?.usage, liveModelRef.current);
        if (turnUsage) {
          sessionCostUsdRef.current = Math.round((sessionCostUsdRef.current + turnUsage.costUsd) * 1_000_000) / 1_000_000;
          optsRef.current.debugBus?.updateStatus({
            sessionCostUsd: sessionCostUsdRef.current,
            ...(!wasAside
              ? {
                  contextUsedTokens: turnUsage.contextUsedTokens,
                  contextLimitTokens: turnUsage.contextLimitTokens,
                  contextWindowPct: turnUsage.contextWindowPct,
                }
              : {}),
          });
        }

        // Anti-fabrication claimCheck runs on response.done (after any same-response function_call items
        // are known) and skips whenever a tool ran on this turn or is present in response.output.
        const completedText =
          (respId ? responseTranscriptByIdRef.current.get(respId) : undefined) ||
          lastResponseTranscriptRef.current;
        if (respId) responseTranscriptByIdRef.current.delete(respId);
        lastResponseTranscriptRef.current = "";

        const hasFunctionCallInOutput =
          Array.isArray(resp?.output) &&
          resp.output.some((item) => item && typeof item === "object" && item.type === "function_call");
        const isBackgroundReply = activeResponseKindRef.current === "background_update";
        const toolsCalledSnapshot = Array.from(toolsCalledThisTurnRef.current);

        if (
          completedText &&
          !wasAside &&
          !isBackgroundReply &&
          !hasFunctionCallInOutput &&
          toolsCalledSnapshot.length === 0
        ) {
          const pre = detectActionClaimPrefilter(completedText);
          if (pre.matched) {
            const checkGen = ++claimCheckGenRef.current;
            const checkTurnSeq = turnSeqRef.current;
            const checkClient = client;
            void (async () => {
              try {
                const res = await fetchImplRef.current("/api/voice/claim-check", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    transcript: completedText,
                    toolsCalled: toolsCalledSnapshot,
                  }),
                });
                if (
                  checkGen !== claimCheckGenRef.current ||
                  checkTurnSeq !== turnSeqRef.current ||
                  toolsCalledThisTurnRef.current.size > 0 ||
                  !connectedRef.current ||
                  clientRef.current !== checkClient
                ) {
                  return;
                }
                let flagged = false;
                let source = "prefilter";
                let reason = CLAIM_WARNING_LABEL;
                let matchedPhrase = pre.match;
                if (res.ok) {
                  const data = (await res.json().catch(() => ({}))) as {
                    flagged?: unknown;
                    source?: unknown;
                    reason?: unknown;
                    matchedPhrase?: unknown;
                  };
                  flagged = data.flagged === true;
                  if (typeof data.source === "string" && data.source) source = data.source;
                  if (typeof data.reason === "string" && data.reason.trim()) reason = data.reason.trim();
                  if (typeof data.matchedPhrase === "string" && data.matchedPhrase) {
                    matchedPhrase = data.matchedPhrase;
                  }
                } else if (res.status >= 500) {
                  flagged = true;
                  source = "heuristic_fallback";
                }
                if (!flagged) return;

                setLiveClaimWarning(reason);
                optsRef.current.debugBus?.emit({
                  kind: "claim-warning",
                  code: "claim_warning",
                  label: reason,
                  detail: matchedPhrase ? `Matched "${matchedPhrase}" (${source})` : source,
                  text: completedText,
                  turnId: respId || undefined,
                });

                // Inject a silent system reminder so the voice model does not double down on the next turn.
                checkClient.send({
                  type: "conversation.item.create",
                  item: {
                    type: "message",
                    role: "system",
                    content: [
                      {
                        type: "input_text",
                        text: "[System reminder: No workspace or orchestrator tool ran on your previous turn. Never claim an action was sent, checked, executed, edited, resolved, stopped, or steered unless you actually invoke the corresponding tool.]",
                      },
                    ],
                  },
                });
              } catch {
                // Ignore network abort errors on teardown.
              }
            })();
          }
        }

        if (respStatus === "cancelled" || respStatus === "failed") {
          playbackStartedAtRef.current = null;
          restoreAmbientInterruptVad();
        } else if (playbackStartedAtRef.current === null) {
          restoreAmbientInterruptVad();
        }
        if (!wasAside && respStatus !== "cancelled" && respStatus !== "failed") {
          resetIdleTimer();
        }

        queue.onResponseDone();
        if (!queue.isActive && playbackStartedAtRef.current === null) {
          restoreAmbientInterruptVad();
          flushPendingOutputUpdate();
          stopBargeWatch();
          stopMicRmsSampler();
          if (activeResponseKindRef.current === "user_turn") {
            lastUserTurnFinishedAtMsRef.current = Date.now();
          }
          if (activeResponseUserInitiatedRef.current) {
            activeResponseUserInitiatedRef.current = false;
            optsRef.current.onAmbientUserReplyFinished?.();
          }
          optsRef.current.onStateChange("listening");
          tryFlushAttentionQueue();
        }
        break;
      }

      case "error": {
        pendingManualCommitRef.current = false;
        clearPendingUserTranscript();
        pendingManualSpeechStartMsRef.current = null;
        const err = ev.error as { code?: unknown; message?: unknown } | undefined;
        const code = typeof err?.code === "string" ? err.code : "";
        const msg = typeof err?.message === "string" ? err.message : "";
        if (/conversation_already_has_active_response/i.test(code + msg)) {
          queue.onActiveResponseConflict();
          return;
        }
        if (/response_cancel_not_active|item_truncate|item_delete|input_audio_buffer_commit_empty|not\.?found/i.test(code + msg)) {
          if (!queue.isActive && playbackStartedAtRef.current === null) {
            restoreAmbientInterruptVad();
            optsRef.current.onStateChange("listening");
          }
          return;
        }
        // Unwedge response queue and restore cadence VAD on unexpected Realtime error events.
        playbackStartedAtRef.current = null;
        restoreAmbientInterruptVad();
        queue.onErrorReset();
        if (!queue.isActive && playbackStartedAtRef.current === null) {
          optsRef.current.onStateChange("listening");
        }
        if (msg) {
          playVoiceEarcon(audioCtxRef.current, "error", { enabled: optsRef.current.earconsEnabled });
          optsRef.current.onErrorChange(msg);
        }
        break;
      }

      default:
        break;
    }
  }, [
    armPendingUserTranscript,
    clearPendingUserTranscript,
    settlePendingUserTranscript,
    resolveReadAloudPayload,
    ensureDispatcher,
    ensureMicRmsSampler,
    flushPendingOutputUpdate,
    getActiveAmbientWakePhrase,
    injectBackgroundUpdate,
    isAmbientGatingActive,
    isAmbientLoudnessBargeSuppressed,
    recordVerbatimUserTurn,
    resetIdleTimer,
    restoreAmbientInterruptVad,
    sleepLiveToAmbientStandby,
    startBargeWatch,
    stopBargeWatch,
    stopMicRmsSampler,
    syncAttentionPendingCount,
    triggerBargeIn,
    tryFlushAttentionQueue,
  ]);

  const setGated = useCallback((gated: boolean, reason: "muted" | "pausedAway" | "readAloud") => {
    gatedRef.current = gated;
    gatedReasonRef.current = gated ? reason : null;
    clearTimer(gatedHangupTimerRef);
    stopBargeWatch();
    if (gated) {
      playbackStartedAtRef.current = null;
      restoreAmbientInterruptVad();
      pendingManualCommitRef.current = false;
      pendingManualSpeechStartMsRef.current = null;
      manualBufferWindowStartMsRef.current = null;
      stopMicRmsSampler();
    }

    const client = clientRef.current;
    const el = remoteAudioElRef.current;
    if (el) el.muted = gated;

    if (gated) {
      if (client) {
        const activeCadence = lastSentSessionConfigRef.current?.cadence ?? optsRef.current.cadence ?? "normal";
        if (activeCadence === "manual") {
          client.send({ type: "input_audio_buffer.clear" });
        }
        void client.setTrack(null);
      }
      if (reason === "readAloud") {
        // Read Aloud playback is active user-facing audio — hold Live input without arming gated or idle hangups.
        clearTimer(idleHangupTimerRef);
        return;
      }
      if (connectedRef.current) {
        gatedHangupTimerRef.current = setTimeout(() => {
          gatedHangupTimerRef.current = null;
          if (!gatedRef.current || !connectedRef.current) return;
          setSuspended(true);
          disconnect({ keepalive: true, preserveSuspended: true });
          if (reason === "muted") {
            optsRef.current.onCaptionChange("Live voice hung up while muted — unmute to reconnect.");
          }
        }, gatedHangupMs);
      }
      return;
    }

    if (client && connectedRef.current) {
      restoreAmbientInterruptVad();
      const track = streamRef.current?.getAudioTracks()[0] ?? null;
      void client.setTrack(track);
      manualBufferWindowStartMsRef.current = Date.now();
      resetIdleTimer();
      syncAttentionPendingCount();
      tryFlushAttentionQueue();
    }
  }, [disconnect, gatedHangupMs, resetIdleTimer, restoreAmbientInterruptVad, stopBargeWatch, stopMicRmsSampler, syncAttentionPendingCount, tryFlushAttentionQueue]);

  const dispatchGptLiveDelegation = useCallback(
    (params: {
      client: RealtimeWebRtcClient;
      delegationId: string;
      explicitPrompt: string | null;
      offsetMs: number | null;
    }) => {
      const { client, delegationId, explicitPrompt, offsetMs } = params;
      if (!connectedRef.current || clientRef.current !== client) return;

      const latestUserTurn = gptLiveTranscriptRef.current.getLatestUserTurnText();
      const ambientGating = isAmbientGatingActive();
      const ambientWakePhrase = ambientGating ? getActiveAmbientWakePhrase() : null;
      const latestIsPause = Boolean(
        ambientGating &&
        latestUserTurn &&
        matchLiveAmbientPauseCommand(latestUserTurn, ambientWakePhrase ?? undefined),
      );
      const explicitTrimmed = explicitPrompt?.trim() || "";
      const explicitIsNonPause = Boolean(
        explicitTrimmed &&
        !matchLiveAmbientPauseCommand(explicitTrimmed, ambientWakePhrase ?? undefined),
      );
      const hasEarlierUnsent = gptLiveTranscriptRef.current.hasEarlierFreshUserText();
      const prevAssistantBeforePause = gptLiveTranscriptRef.current.getAssistantTextBeforeLatestUserTurn();
      // Only treat earlier unsent user text as a confirmed request when no casual assistant reply closed it out.
      const earlierConfirmed =
        hasEarlierUnsent && (!prevAssistantBeforePause || invitesReply(prevAssistantBeforePause));

      let sleepAfterDelegationPhrase: string | null = null;
      if (latestIsPause && (earlierConfirmed || explicitIsNonPause)) {
        // Send the earlier confirmed request before putting Live into Ambient Standby.
        clearTimer(gptLivePauseTimerRef);
        sleepAfterDelegationPhrase = latestUserTurn;
      } else {
        const pauseCandidate = latestUserTurn || explicitTrimmed;
        if (ambientGating && pauseCandidate && matchLiveAmbientPauseCommand(pauseCandidate, ambientWakePhrase ?? undefined)) {
          clearTimer(gptLivePauseTimerRef);
          setLiveUserTranscript(pauseCandidate);
          sleepLiveToAmbientStandby("voice_pause", pauseCandidate);
          return;
        }
      }

      try {
        const payload = sleepAfterDelegationPhrase
          ? gptLiveTranscriptRef.current.buildDelegationPayloadExcludingLatestUserTurn({
              explicitPrompt: explicitIsNonPause ? explicitPrompt : null,
              screenSharing: screenSharingRef.current,
              offsetMs,
            })
          : gptLiveTranscriptRef.current.buildDelegationPayload({
              explicitPrompt,
              screenSharing: screenSharingRef.current,
              offsetMs,
            });

        const pinnedMatches =
          optsRef.current.voiceThreadIdRef.current === null ||
          optsRef.current.voiceThreadIdRef.current === optsRef.current.activeThreadId;
        if (!pinnedMatches) {
          client.send(
            buildGptLiveCommentaryAppendEvent({
              delegationId: delegationId || null,
              content:
                "You are viewing a different chat thread right now. Return to the active voice thread before running workspace work.",
            }),
          );
          return;
        }

        if (!payload) {
          if (!sleepAfterDelegationPhrase) {
            client.send(
              buildGptLiveCommentaryAppendEvent({
                delegationId: delegationId || null,
                content:
                  "I didn't catch a new request to run — could you repeat what you'd like me to do?",
              }),
            );
          }
          return;
        }

        const { prompt, userText } = payload;

        // Enforce optional Ambient follow-up gate strictly against fresh `userText`.
        if (ambientGating && ambientWakePhrase) {
          const wake = matchWakeWord(userText, ambientWakePhrase);
          const inFollowUp = optsRef.current.isAmbientFollowUpActive
            ? Boolean(optsRef.current.isAmbientFollowUpActive())
            : true;
          if (!inFollowUp && !wake.matched) {
            optsRef.current.debugBus?.emit({
              kind: "verdict",
              code: "no_wake_word",
              label: "No wake word",
              text: userText,
              turnId: delegationId || undefined,
              redactable: true,
              counters: { droppedTurns: 1 },
            });
            client.send(
              buildGptLiveThinkingAppendEvent({
                delegationId: delegationId || null,
                content:
                  "Ambient mode is active and the wake word was not spoken. Ignore background chatter and do not act.",
              }),
            );
            return;
          }
          // Bare wake-word-only utterance ("Hey Flint") refreshes the follow-up window without submitting work.
          if (wake.bareWake) {
            optsRef.current.debugBus?.emit({
              kind: "verdict",
              code: "bare_wake",
              label: "Bare wake word",
              text: userText,
              turnId: delegationId || undefined,
              counters: { wakeMatches: 1, acceptedTurns: 1 },
            });
            optsRef.current.onAmbientWake?.();
            lastAmbientWakeAtMsRef.current = Date.now();
            playVoiceEarcon(audioCtxRef.current, "ready", { enabled: optsRef.current.earconsEnabled });
            client.send(
              buildGptLiveThinkingAppendEvent({
                delegationId: delegationId || null,
                content:
                  "The user only spoke the wake word to get your attention. Acknowledge briefly and wait for their request without running workspace work.",
              }),
            );
            return;
          }
          optsRef.current.onAmbientWake?.();
          if (wake.matched) {
            optsRef.current.debugBus?.incrementCounter("wakeMatches", 1);
          }
        }

        // Pull-on-demand commands ("read the whole thing" / "give me the rundown") read clean stripped text directly via commentary without calling the smart brain.
        const pullCandidate =
          ambientGating && ambientWakePhrase
            ? (() => {
                const w = matchWakeWord(userText, ambientWakePhrase);
                return w.matched && !w.bareWake ? w.strippedText : userText;
              })()
            : userText;
        const allowBarePronoun =
          lastLivePullOfferAtRef.current !== null &&
          Date.now() - lastLivePullOfferAtRef.current <= VOICE_PULL_OFFER_WINDOW_MS;
        const pullMatch = matchVoicePullCommand(pullCandidate, { allowBarePronoun });
        if (pullMatch.matched) {
          const scope = pullMatch.kind === "rundown" ? "rundown" : "latest";
          const payload = resolveReadAloudPayload({ scope });
          if (payload.ok && payload.text) {
            const events = buildGptLiveReadAloudEvents({
              delegationId: delegationId || null,
              text: payload.text,
              scope: payload.scope,
            });
            for (const ev of events) {
              client.send(ev);
            }
            optsRef.current.onVoiceToast?.(scope === "rundown" ? "Reading rundown" : "Reading full reply");
            resetIdleTimer();
            return;
          }
          if (scope === "latest") {
            client.send(
              buildGptLiveCommentaryAppendEvent({
                delegationId: delegationId || null,
                content: "There is no recent reply to read aloud yet.",
              }),
            );
            return;
          }
          // Empty rundown ("catch me up", "what are the updates"): fall through to normal delegation.
        }

        // Pure full-screen commands ("make that artifact full screen", "exit full screen") apply
        // directly via show_in_workspace without waiting on a full smart-brain turn.
        const fsMatch = matchVoiceFullscreenCommand(pullCandidate);
        if (fsMatch.matched && optsRef.current.hasWorkspaceFiles !== false) {
          const callId = delegationId ? `gpt_live_fs_${delegationId}` : `gpt_live_fs_${Date.now()}`;
          const fsArgs = {
            action: "set_fullscreen",
            fullscreen: fsMatch.fullscreen,
            ...(fsMatch.view ? { view: fsMatch.view } : {}),
          };
          optsRef.current.debugBus?.emit({
            kind: "tool",
            code: "show_in_workspace",
            label: fsMatch.fullscreen ? "full screen" : "exit full screen",
            turnId: delegationId || undefined,
            text: pullCandidate,
            counters: { toolCalls: 1 },
          });
          resetIdleTimer();
          void ensureDispatcher()
            .dispatchToolCall(callId, "show_in_workspace", fsArgs)
            .then((res) => {
              if (!connectedRef.current || clientRef.current !== client) return;
              if (res.ok === true) {
                optsRef.current.onVoiceToast?.(fsMatch.fullscreen ? "Full screen" : "Exited full screen");
                client.send(
                  buildGptLiveCommentaryAppendEvent({
                    delegationId: delegationId || null,
                    content: fsMatch.fullscreen
                      ? "Entered full-screen mode on the workspace panel."
                      : "Exited full-screen mode.",
                  }),
                );
              } else {
                const errMsg =
                  typeof res.message === "string" && res.message
                    ? res.message
                    : "I couldn't change full-screen mode right now.";
                client.send(
                  buildGptLiveCommentaryAppendEvent({
                    delegationId: delegationId || null,
                    content: errMsg,
                  }),
                );
              }
            });
          return;
        }

        optsRef.current.debugBus?.emit({
          kind: "tool",
          code: "gpt_live_delegation",
          label: "delegate",
          turnId: delegationId || undefined,
          text: prompt,
          counters: { toolCalls: 1 },
        });

        if (delegationId) {
          pendingDelegationIdsRef.current.push(delegationId);
        }
        brainSubmittedAtRef.current = Date.now();
        optsRef.current.onStateChange("thinking");
        void Promise.resolve(optsRef.current.onSubmitMessage(prompt)).catch((err) => {
          if (delegationId) {
            const idx = pendingDelegationIdsRef.current.indexOf(delegationId);
            if (idx >= 0) pendingDelegationIdsRef.current.splice(idx, 1);
          }
          if (!connectedRef.current || clientRef.current !== client) return;
          const msg = err instanceof Error ? err.message : "Could not submit delegated request.";
          if (pendingDelegationIdsRef.current.length === 0) {
            brainSubmittedAtRef.current = null;
          }
          client.send(
            buildGptLiveCommentaryAppendEvent({
              delegationId: delegationId || null,
              content: `Could not hand that off to the workspace brain: ${msg}`,
            }),
          );
        });
      } finally {
        if (sleepAfterDelegationPhrase) {
          sleepLiveToAmbientStandby("voice_pause", sleepAfterDelegationPhrase);
        }
      }
    },
    [ensureDispatcher, getActiveAmbientWakePhrase, isAmbientGatingActive, resetIdleTimer, resolveReadAloudPayload, sleepLiveToAmbientStandby],
  );

  const handleGptLiveEvent = useCallback(
    (ev: Record<string, unknown>, sourceClient?: RealtimeWebRtcClient) => {
      const parsed = parseGptLiveServerEvent(ev);

      // Complete graceful close immediately when `session.closed` arrives on a detaching client.
      if (sourceClient && closingClientsRef.current.has(sourceClient)) {
        if (parsed.kind === "session_closed") {
          const pending = closingClientsRef.current.get(sourceClient);
          if (pending) clearTimeout(pending.timer);
          closingClientsRef.current.delete(sourceClient);
          sourceClient.close();
        }
        return;
      }

      const client = clientRef.current;
      if (!client || (sourceClient && client !== sourceClient)) return;

      switch (parsed.kind) {
        case "session_started": {
          if (parsed.model) {
            liveModelRef.current = parsed.model;
            setLiveModel(parsed.model);
          }
          if (parsed.voice) {
            setLiveVoice(parsed.voice);
          }
          optsRef.current.debugBus?.emit({
            kind: "lifecycle",
            code: "gpt_live_started",
            label: "GPT-Live session started",
            detail: [parsed.model, parsed.voice].filter(Boolean).join(" / ") || undefined,
          });
          if (screenSharingRef.current) {
            client.send(
              buildGptLiveThinkingAppendEvent({
                delegationId: null,
                content:
                  "The user is currently sharing their screen. Use incoming live frames when answering questions about what is visible.",
              }),
            );
          }
          break;
        }

        case "input_transcript_delta": {
          if (!parsed.delta) return;
          resetIdleTimer();
          userSpeakingRef.current = true;
          clearTimer(attentionFlushTimerRef);
          clearTimer(gptLiveUserSpeakingTimerRef);
          const settleDelayMs = Math.max(0, optsRef.current.attentionSpeechSettleMs ?? LIVE_SPEECH_SETTLE_MS);
          gptLiveUserSpeakingTimerRef.current = setTimeout(() => {
            gptLiveUserSpeakingTimerRef.current = null;
            userSpeakingRef.current = false;
            tryFlushAttentionQueueRef.current();
          }, settleDelayMs);
          gptLiveUserSpeakingTimerRef.current.unref?.();
          clearTimer(gptLiveSpeakingTimerRef);
          clearTimer(gptLivePauseTimerRef);
          if (gptLiveBargeMuteTimerRef.current !== null) {
            clearTimer(gptLiveBargeMuteTimerRef);
            if (remoteAudioElRef.current) {
              remoteAudioElRef.current.muted = gatedRef.current;
            }
          }
          const latest = gptLiveTranscriptRef.current.appendDelta("user", parsed.delta, Date.now(), {
            startMs: parsed.startMs,
            endMs: parsed.endMs,
          });
          if (latest) {
            setLiveUserTranscript(latest);
          }
          // Check standalone Ambient pause/standby commands on the newest user turn once streaming deltas settle.
          if (isAmbientGatingActive()) {
            const pauseCheckClient = client;
            const activeCadence = lastSentSessionConfigRef.current?.cadence ?? optsRef.current.cadence ?? "normal";
            const pauseDelayMs = Math.max(
              0,
              gptLivePauseCheckDebounceOverrideMs ?? resolveGptLivePauseDebounceMs(activeCadence),
            );
            gptLivePauseTimerRef.current = setTimeout(() => {
              gptLivePauseTimerRef.current = null;
              if (!connectedRef.current || clientRef.current !== pauseCheckClient || !isAmbientGatingActive()) {
                return;
              }
              const latestTurn = gptLiveTranscriptRef.current.getLatestUserTurnText();
              if (latestTurn && matchLiveAmbientPauseCommand(latestTurn, getActiveAmbientWakePhrase() ?? undefined)) {
                sleepLiveToAmbientStandby("voice_pause", latestTurn);
              }
            }, pauseDelayMs);
            gptLivePauseTimerRef.current.unref?.();
          }
          // If a delegation is waiting briefly for trailing words up to `offset_ms`, flush as soon as caught up.
          const waiting = pendingDelegationFlushRef.current;
          if (
            waiting &&
            waiting.client === client &&
            waiting.offsetMs !== null &&
            parsed.endMs !== null &&
            parsed.endMs >= waiting.offsetMs
          ) {
            clearTimeout(waiting.timer);
            pendingDelegationFlushRef.current = null;
            dispatchGptLiveDelegation(waiting);
          }
          optsRef.current.onHeardSpeechChange(true);
          if (!optsRef.current.isChatActive) {
            optsRef.current.onStateChange("listening");
          }
          break;
        }

        case "output_transcript_delta": {
          if (!parsed.delta) return;
          resetIdleTimer();
          clearTimer(gptLiveUserSpeakingTimerRef);
          userSpeakingRef.current = false;
          clearTimer(attentionFlushTimerRef);
          const latest = gptLiveTranscriptRef.current.appendDelta("assistant", parsed.delta, Date.now(), {
            startMs: parsed.startMs,
            endMs: parsed.endMs,
          });
          if (latest) {
            setLiveAssistantTranscript(latest);
            optsRef.current.onCaptionChange(latest);
          }
          optsRef.current.onHeardSpeechChange(false);
          optsRef.current.onStateChange("speaking");
          clearTimer(gptLiveSpeakingTimerRef);
          gptLiveSpeakingTimerRef.current = setTimeout(() => {
            gptLiveSpeakingTimerRef.current = null;
            if (!connectedRef.current) return;
            resetIdleTimer();
            lastUserTurnFinishedAtMsRef.current = Date.now();
            optsRef.current.onStateChange(optsRef.current.isChatActive ? "thinking" : "listening");
            tryFlushAttentionQueueRef.current();
          }, 1_800);
          break;
        }

        case "delegation_created": {
          resetIdleTimer();
          clearTimer(gptLiveUserSpeakingTimerRef);
          userSpeakingRef.current = false;
          // Flush any prior debounced delegation before handling a new one so order is preserved.
          if (pendingDelegationFlushRef.current) {
            const prior = pendingDelegationFlushRef.current;
            clearTimeout(prior.timer);
            pendingDelegationFlushRef.current = null;
            dispatchGptLiveDelegation(prior);
          }

          const latestEndMs = gptLiveTranscriptRef.current.getLatestUserEndMs();
          const needsTrailingFlush =
            !parsed.explicitPrompt &&
            parsed.offsetMs !== null &&
            gptLiveDelegationFlushMs > 0 &&
            (!gptLiveTranscriptRef.current.hasFreshUserText() ||
              (latestEndMs !== null && parsed.offsetMs > latestEndMs + 80));

          if (needsTrailingFlush) {
            const entry = {
              client,
              delegationId: parsed.delegationId,
              explicitPrompt: parsed.explicitPrompt,
              offsetMs: parsed.offsetMs,
              timer: setTimeout(() => {
                if (pendingDelegationFlushRef.current?.timer !== entry.timer) return;
                pendingDelegationFlushRef.current = null;
                dispatchGptLiveDelegation(entry);
              }, gptLiveDelegationFlushMs),
            };
            entry.timer.unref?.();
            pendingDelegationFlushRef.current = entry;
            break;
          }

          dispatchGptLiveDelegation({
            client,
            delegationId: parsed.delegationId,
            explicitPrompt: parsed.explicitPrompt,
            offsetMs: parsed.offsetMs,
          });
          break;
        }

        case "usage_updated": {
          const est = gptLiveUsageRef.current.applyUpdate({
            usage: parsed.usage,
            contextUsageRatio: parsed.contextUsageRatio,
            screenSharing: screenSharingRef.current,
          });
          sessionCostUsdRef.current =
            Math.round((gptLiveCostBaseRef.current + est.costUsd) * 1_000_000) / 1_000_000;
          optsRef.current.debugBus?.updateStatus({
            sessionCostUsd: sessionCostUsdRef.current,
            contextUsedTokens: est.contextUsedTokens,
            contextLimitTokens: est.contextLimitTokens,
            contextWindowPct: est.contextWindowPct,
          });
          break;
        }

        case "session_closed": {
          if (parsed.usage) {
            const est = gptLiveUsageRef.current.applyUpdate({
              usage: parsed.usage,
              contextUsageRatio: null,
              screenSharing: screenSharingRef.current,
            });
            sessionCostUsdRef.current =
              Math.round((gptLiveCostBaseRef.current + est.costUsd) * 1_000_000) / 1_000_000;
            optsRef.current.debugBus?.updateStatus({
              sessionCostUsd: sessionCostUsdRef.current,
            });
          }
          optsRef.current.debugBus?.emit({
            kind: "lifecycle",
            code: "gpt_live_closed",
            label: "GPT-Live session closed",
            detail: parsed.reason ?? undefined,
          });
          if (connectedRef.current) {
            setSuspended(true);
            disconnect({ keepalive: true, preserveSuspended: true, immediate: true });
            optsRef.current.onStateChange("listening");
            optsRef.current.onCaptionChange("Live voice ended — tap Reconnect to resume.");
          }
          break;
        }

        case "error": {
          optsRef.current.debugBus?.emit({
            kind: "lifecycle",
            code: "gpt_live_error",
            label: parsed.code || "GPT-Live error",
            detail: parsed.message || undefined,
          });
          if (parsed.message) {
            playVoiceEarcon(audioCtxRef.current, "error", { enabled: optsRef.current.earconsEnabled });
            optsRef.current.onErrorChange(parsed.message);
          }
          break;
        }

        default:
          break;
      }
    },
    [
      disconnect,
      dispatchGptLiveDelegation,
      getActiveAmbientWakePhrase,
      gptLiveDelegationFlushMs,
      gptLivePauseCheckDebounceOverrideMs,
      isAmbientGatingActive,
      resetIdleTimer,
      sleepLiveToAmbientStandby,
    ],
  );

  const sendUserText = useCallback((text: string): boolean => {
    const clean = text.trim();
    if (!clean || !connectedRef.current || gatedRef.current) return false;
    if (activeEngineRef.current === "gpt-live") {
      const client = clientRef.current;
      if (!client) return false;
      gptLiveTranscriptRef.current.recordFullTurn("user", clean, Date.now());
      setLiveUserTranscript(clean);
      optsRef.current.onCaptionChange(`You: ${clean}`);
      optsRef.current.onStateChange("thinking");
      resetIdleTimer();
      return client.send(
        buildGptLiveThinkingAppendEvent({
          delegationId: null,
          content: `The user typed: ${clean}`,
        }),
      );
    }
    const queue = responseQueueRef.current;
    if (!queue) return false;
    recordVerbatimUserTurn(`text_${Date.now()}`, clean, Date.now());
    toolsCalledThisTurnRef.current.clear();
    turnSeqRef.current += 1;
    claimCheckGenRef.current += 1;
    responseTranscriptByIdRef.current.clear();
    lastResponseTranscriptRef.current = "";
    setLiveClaimWarning(null);
    setLiveUserTranscript(clean);
    optsRef.current.onCaptionChange(`You: ${clean}`);
    optsRef.current.onStateChange("thinking");
    resetIdleTimer();
    if (isAmbientGatingActive()) {
      optsRef.current.onAmbientWake?.();
    }
    return queue.enqueue({
      kind: "user_turn",
      events: [
        {
          type: "conversation.item.create",
          item: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: clean }],
          },
        },
        { type: "response.create" },
      ],
    });
  }, [isAmbientGatingActive, recordVerbatimUserTurn, resetIdleTimer]);

  const connect = useCallback(async (connectOpts: {
    threadId: string;
    stream: MediaStream;
    audioCtx: AudioContext | null;
    muted?: boolean;
    initialUserText?: string;
    preserveWatermarks?: boolean;
    engineOverride?: VoiceLiveEngine;
    initialVideoTrack?: MediaStreamTrack | null;
  }): Promise<boolean> => {
    const engine: VoiceLiveEngine = normalizeVoiceLiveEngine(
      connectOpts.engineOverride ?? (connectOpts.initialVideoTrack ? "gpt-live" : optsRef.current.liveEngine),
    );
    disconnect({
      keepalive: false,
      preserveSuspended: Boolean(connectOpts.preserveWatermarks),
      preserveScreenShare: Boolean(connectOpts.initialVideoTrack),
    });
    const gen = ++connectGenRef.current;
    const abort = new AbortController();
    connectAbortRef.current = abort;
    activeEngineRef.current = engine;
    setActiveLiveEngine(engine);
    streamRef.current = connectOpts.stream;
    audioCtxRef.current = connectOpts.audioCtx;
    gatedRef.current = Boolean(connectOpts.muted);
    gatedReasonRef.current = connectOpts.muted ? "muted" : null;
    setSuspended(false);
    optsRef.current.onErrorChange(null);
    optsRef.current.onStateChange("connecting");
    optsRef.current.onCaptionChange(
      engine === "gpt-live" ? "Connecting GPT-Live 1.2…" : "Connecting Live voice…",
    );

    const micTrack = connectOpts.muted ? null : (connectOpts.stream.getAudioTracks()[0] ?? null);

    let negotiatedModel: string | null = null;
    let negotiatedVoice: string | null = null;
    let negotiatedHasVideo = false;
    let negotiatedAsrVocabTerms: string[] = [];
    const negotiatedQuotaRef: {
      current: {
        usedSessions: number;
        maxSessions: number;
        usedLiveMinutes?: number;
        maxLiveMinutes?: number;
      } | null;
    } = {
      current: null,
    };
    const negotiatedOrchRef: { current: boolean } = { current: false };
    const initialCadence: VoiceCadence = optsRef.current.cadence ?? "normal";
    const initialSensitivity: VoiceLiveSensitivity = optsRef.current.liveSensitivity ?? "headset";
    const initialVoiceOverride = optsRef.current.voiceOverride ?? null;
    const initialSpeechRate = clampVoiceSpeechRate(optsRef.current.speechRate ?? 1.0);
    const initialTonePreset: VoiceTonePreset = optsRef.current.tonePreset ?? "default";
    const initialVerbosity: VoiceVerbosity = getEffectiveVerbosity();
    const initialCustomStyleNote = (optsRef.current.customStyleNote ?? "").trim();
    const initialAmbientMode = Boolean(optsRef.current.ambientMode);
    const initialAmbientWakeWord = (optsRef.current.ambientWakeWord ?? "").trim();

    let clientHandle: RealtimeWebRtcClient | null = null;
    try {
      const client = await connectWebRtcRef.current({
        track: micTrack,
        audioDirection: "sendrecv",
        ...(engine === "gpt-live"
          ? {
              video: {
                enabled: true,
                track: connectOpts.initialVideoTrack ?? null,
                preferH264: true,
              },
            }
          : {}),
        signal: abort.signal,
        sdpExchange: async (offerSdp, signal) => {
          const endpoint =
            engine === "gpt-live" ? "/api/voice/live/session" : "/api/voice/realtime/session";
          const bodyPayload =
            engine === "gpt-live"
              ? {
                  threadId: connectOpts.threadId,
                  sdp: offerSdp,
                  pace: initialCadence,
                  ...(initialVoiceOverride ? { voiceOverride: initialVoiceOverride } : {}),
                  ...(initialTonePreset !== "default" ? { tonePreset: initialTonePreset } : {}),
                  verbosity: initialVerbosity,
                  ...(initialCustomStyleNote ? { customStyleNote: initialCustomStyleNote } : {}),
                  ...(initialAmbientMode ? { ambientMode: true } : {}),
                  ...(initialAmbientWakeWord ? { ambientWakeWord: initialAmbientWakeWord } : {}),
                }
              : {
                  threadId: connectOpts.threadId,
                  mode: "live",
                  sdp: offerSdp,
                  pace: initialCadence,
                  sensitivity: initialSensitivity,
                  ...(initialVoiceOverride ? { voiceOverride: initialVoiceOverride } : {}),
                  ...(initialSpeechRate !== 1.0 ? { speechRate: initialSpeechRate } : {}),
                  ...(initialTonePreset !== "default" ? { tonePreset: initialTonePreset } : {}),
                  verbosity: initialVerbosity,
                  ...(initialCustomStyleNote ? { customStyleNote: initialCustomStyleNote } : {}),
                  ...(initialAmbientMode ? { ambientMode: true } : {}),
                  ...(initialAmbientWakeWord ? { ambientWakeWord: initialAmbientWakeWord } : {}),
                };
          const res = await fetchImplRef.current(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(bodyPayload),
            signal,
          });
          const data = (await res.json().catch(() => ({}))) as {
            sdp?: string;
            callId?: string;
            sessionId?: string;
            maxDurationMs?: number;
            model?: string;
            voice?: string;
            hasVideo?: boolean;
            asrVocabTerms?: string[];
            isOrchestratorThread?: boolean;
            quota?: {
              usedSessions?: unknown;
              maxSessions?: unknown;
              remainingSessions?: unknown;
              windowSec?: unknown;
              usedLiveMinutes?: unknown;
              maxLiveMinutes?: unknown;
            };
            error?: string;
          };
          if (!res.ok || !data.sdp) {
            const fallbackMsg =
              res.status === 429
                ? "Live voice rate limit reached (HTTP 429) — try again shortly or switch to Dictate."
                : `Live voice failed to connect (HTTP ${res.status})`;
            throw new Error(data.error || fallbackMsg);
          }
          negotiatedModel = data.model ?? (engine === "gpt-live" ? "gpt-live-1.2" : null);
          negotiatedVoice = data.voice ?? null;
          negotiatedHasVideo = data.hasVideo === true;
          negotiatedOrchRef.current = data.isOrchestratorThread === true;
          negotiatedAsrVocabTerms = Array.isArray(data.asrVocabTerms)
            ? data.asrVocabTerms.filter((t): t is string => typeof t === "string" && t.length > 0)
            : [];
          if (
            data.quota &&
            typeof data.quota.usedSessions === "number" &&
            typeof data.quota.maxSessions === "number"
          ) {
            negotiatedQuotaRef.current = {
              usedSessions: data.quota.usedSessions,
              maxSessions: data.quota.maxSessions,
              ...(typeof data.quota.usedLiveMinutes === "number"
                ? { usedLiveMinutes: data.quota.usedLiveMinutes }
                : {}),
              ...(typeof data.quota.maxLiveMinutes === "number"
                ? { maxLiveMinutes: data.quota.maxLiveMinutes }
                : {}),
            };
          }
          return {
            sdp: data.sdp,
            callId: data.callId ?? data.sessionId,
            maxDurationMs: data.maxDurationMs,
          };
        },
        onRemoteTrack: (track, remoteStream) => {
          if (gen !== connectGenRef.current) return;
          attachRemoteTrack(track, remoteStream);
        },
        onEvent: (ev) => {
          if (engine === "gpt-live") {
            // Allow `session.closed` on a gracefully closing client even after `gen` incremented.
            if (gen !== connectGenRef.current && !(clientHandle && closingClientsRef.current.has(clientHandle))) {
              return;
            }
            handleGptLiveEvent(ev, clientHandle ?? undefined);
            return;
          }
          if (gen !== connectGenRef.current) return;
          handleRealtimeEvent(ev);
        },
        onStateChange: (rtcState) => {
          if (gen !== connectGenRef.current) return;
          if (rtcState === "failed" || rtcState === "disconnected") {
            if (connectedRef.current) {
              playVoiceEarcon(audioCtxRef.current, "error", { enabled: optsRef.current.earconsEnabled });
              setSuspended(true);
              disconnect({ keepalive: true, preserveSuspended: true, immediate: true });
              optsRef.current.onStateChange("listening");
              optsRef.current.onErrorChange("Live voice connection dropped.");
            }
          }
        },
      });
      clientHandle = client;

      if (gen !== connectGenRef.current || abort.signal.aborted) {
        if (engine === "gpt-live") {
          client.send(buildGptLiveCloseEvent());
        }
        client.close();
        if (client.callId) {
          sendHangupKeepalive(client.callId, fetchImplRef.current, true, engine);
        }
        return false;
      }

      const pausedAwayNow =
        optsRef.current.voiceThreadIdRef.current !== null &&
        optsRef.current.voiceThreadIdRef.current !== optsRef.current.activeThreadId;
      const nowGated = gatedRef.current || Boolean(connectOpts.muted) || pausedAwayNow;
      const gateReason: "muted" | "pausedAway" = pausedAwayNow
        ? "pausedAway"
        : (gatedReasonRef.current ?? "muted");

      clientRef.current = client;
      callIdRef.current = client.callId;
      negotiatedHasVideoRef.current =
        engine === "gpt-live" && negotiatedHasVideo && client.hasVideoTransceiver?.() !== false;
      lastSentSessionConfigRef.current = { cadence: initialCadence, sensitivity: initialSensitivity };
      lastAppliedOutputRef.current = {
        speechRate: initialSpeechRate,
        tonePreset: initialTonePreset,
        verbosity: initialVerbosity,
        customStyleNote: initialCustomStyleNote,
        ambientMode: initialAmbientMode,
        ambientWakeWord: initialAmbientWakeWord,
      };
      if (!connectOpts.preserveWatermarks) {
        sessionCostUsdRef.current = 0;
        gptLiveCostBaseRef.current = 0;
      }
      gptLiveUsageRef.current = new GptLiveUsageTracker(negotiatedModel || "gpt-live-1.2");
      isOrchestratorThreadRef.current = negotiatedOrchRef.current;
      liveModelRef.current = negotiatedModel;
      asrVocabTermsRef.current = new Set(negotiatedAsrVocabTerms);
      manualBufferWindowStartMsRef.current = nowGated ? null : Date.now();
      pendingManualSpeechStartMsRef.current = null;
      responseQueueRef.current =
        engine === "gpt-live"
          ? null
          : new LiveResponseQueue((ev) => client.send(ev), {
              onWatchdogReset: () => {
                restoreAmbientInterruptVad();
                flushPendingOutputUpdate();
                if (connectedRef.current && playbackStartedAtRef.current === null) {
                  optsRef.current.onStateChange("listening");
                }
              },
              onDispatch: (kind, userInitiated) => {
                activeResponseKindRef.current = kind;
                if (kind === "user_turn") {
                  toolsCalledThisTurnRef.current.clear();
                  turnSeqRef.current += 1;
                  claimCheckGenRef.current += 1;
                  responseTranscriptByIdRef.current.clear();
                  lastResponseTranscriptRef.current = "";
                  setLiveClaimWarning(null);
                }
                activeResponseUserInitiatedRef.current =
                  kind === "user_turn" || kind === "tool_output" || Boolean(userInitiated);
              },
              onBeforeFlushNext: () => {
                flushPendingOutputUpdate();
              },
            });
      connectedRef.current = true;
      setConnected(true);
      if (negotiatedModel) setLiveModel(negotiatedModel);
      if (negotiatedVoice) setLiveVoice(negotiatedVoice);
      optsRef.current.debugBus?.updateStatus({
        sessionCostUsd: sessionCostUsdRef.current,
        contextUsedTokens: 0,
        contextLimitTokens: DEFAULT_REALTIME_CONTEXT_WINDOW_TOKENS,
        contextWindowPct: 0,
        ...(negotiatedQuotaRef.current
          ? {
              dailyCapUsed: negotiatedQuotaRef.current.usedSessions,
              dailyCapMax: negotiatedQuotaRef.current.maxSessions,
              ...(negotiatedQuotaRef.current.usedLiveMinutes !== undefined &&
              negotiatedQuotaRef.current.maxLiveMinutes !== undefined
                ? {
                    dailyLiveMinutesUsed: negotiatedQuotaRef.current.usedLiveMinutes,
                    dailyLiveMinutesMax: negotiatedQuotaRef.current.maxLiveMinutes,
                  }
                : {}),
            }
          : {}),
      });
      optsRef.current.debugBus?.emit({
        kind: "lifecycle",
        code: "peer_connected",
        label: engine === "gpt-live" ? "GPT-Live peer connected" : "Live peer connected",
        detail: [negotiatedModel, negotiatedVoice].filter(Boolean).join(" / ") || undefined,
      });
      if (!connectOpts.preserveWatermarks || !watermarksSeededRef.current) {
        seedWatermarks();
      } else {
        setPendingUpdatesCount(0);
      }
      resetIdleTimer();

      // Enforce server-returned maxDurationMs on the client for GPT-Live so calls never outlive
      // server-side expiry timers and daily live-minutes accounting stays exact.
      clearTimer(maxDurationTimerRef);
      if (engine === "gpt-live") {
        const effectiveMaxDurationMs =
          typeof client.maxDurationMs === "number" &&
          Number.isFinite(client.maxDurationMs) &&
          client.maxDurationMs > 0
            ? client.maxDurationMs
            : GPT_LIVE_DEFAULT_MAX_DURATION_MS;
        maxDurationTimerRef.current = setTimeout(() => {
          maxDurationTimerRef.current = null;
          if (!connectedRef.current || clientRef.current !== client) return;
          optsRef.current.debugBus?.emit({
            kind: "lifecycle",
            code: "max_duration_reached",
            label: "GPT-Live max duration reached",
            detail: formatIdleHangupDuration(effectiveMaxDurationMs),
          });
          setSuspended(true);
          disconnect({ keepalive: true, preserveSuspended: true });
          optsRef.current.onStateChange("listening");
          optsRef.current.onCaptionChange(
            "Live voice reached max session duration — tap Reconnect to continue.",
          );
        }, effectiveMaxDurationMs);
        maxDurationTimerRef.current.unref?.();
      }

      // Re-check gated/pausedAway after connect completes so navigating away or muting mid-connect immediately gates & arms hangup timer.
      if (nowGated) {
        setGated(true, gateReason);
        optsRef.current.onCaptionChange(gateReason === "muted" ? "Mic muted — tap to speak." : "");
        optsRef.current.onStateChange("listening");
        return true;
      }

      const initialText = connectOpts.initialUserText?.trim() || "";
      if (initialText) {
        if (optsRef.current.ambientMode) {
          // Protect the user's opening request right after an Ambient wake from unsolicited background interruptions.
          lastAmbientWakeAtMsRef.current = Date.now();
        }
        if (engine === "gpt-live") {
          gptLiveTranscriptRef.current.recordFullTurn("user", initialText, Date.now());
          setLiveUserTranscript(initialText);
          optsRef.current.onCaptionChange(`You: ${initialText}`);
          optsRef.current.onStateChange("thinking");
          client.send(
            buildGptLiveThinkingAppendEvent({
              delegationId: null,
              content: `The user said: ${initialText}`,
            }),
          );
        } else {
          recordVerbatimUserTurn(`init_${Date.now()}`, initialText, Date.now());
          setLiveUserTranscript(initialText);
          optsRef.current.onCaptionChange(`You: ${initialText}`);
          optsRef.current.onStateChange("thinking");
          responseQueueRef.current?.enqueue({
            kind: "user_turn",
            events: [
              {
                type: "conversation.item.create",
                item: {
                  type: "message",
                  role: "user",
                  content: [{ type: "input_text", text: initialText }],
                },
              },
              { type: "response.create" },
            ],
          });
        }
      } else {
        playVoiceEarcon(connectOpts.audioCtx, "ready", { enabled: optsRef.current.earconsEnabled });
        const activeCadence = optsRef.current.cadence ?? "normal";
        optsRef.current.onCaptionChange(
          engine === "gpt-live"
            ? screenSharingRef.current
              ? "GPT-Live 1.2 connected — sharing screen."
              : "GPT-Live 1.2 ready — speak naturally."
            : activeCadence === "manual"
              ? "Manual mode — tap Send when finished speaking."
              : "Live voice ready — speak naturally.",
        );
        optsRef.current.onStateChange("listening");
      }
      return true;
    } catch (err) {
      if (gen !== connectGenRef.current || abort.signal.aborted) return false;
      const message = err instanceof Error ? err.message : "Could not connect Live voice.";
      optsRef.current.onErrorChange(message);
      optsRef.current.onCaptionChange("");
      optsRef.current.onStateChange("listening");
      return false;
    } finally {
      if (connectAbortRef.current === abort) {
        connectAbortRef.current = null;
      }
    }
  }, [attachRemoteTrack, disconnect, flushPendingOutputUpdate, getEffectiveVerbosity, handleGptLiveEvent, handleRealtimeEvent, recordVerbatimUserTurn, resetIdleTimer, restoreAmbientInterruptVad, seedWatermarks, setGated]);

  const stopScreenShare = useCallback(async (): Promise<void> => {
    stopActiveScreenShareSession(true);
  }, [stopActiveScreenShareSession]);

  const startScreenShare = useCallback(async (): Promise<boolean> => {
    if (screenSharingRef.current && screenShareSessionRef.current) return true;
    if (screenShareStartingRef.current) return false;
    screenShareStartingRef.current = true;
    try {
      const fps = normalizeScreenShareFps(optsRef.current.screenShareFps);
      const acquire = optsRef.current.startScreenShareImpl ?? acquireScreenShare;
      const result = await acquire({
        fps,
        onEnded: () => {
          stopActiveScreenShareSession(true);
        },
      });
      if (!result.ok) {
        if (!result.cancelled && result.error) {
          optsRef.current.onErrorChange(result.error);
        }
        return false;
      }

      const session = result.session;
      const activateSharingUi = () => {
        screenShareSessionRef.current = session;
        screenSharingRef.current = true;
        setScreenSharing(true);
        setScreenShareLabel(session.label || null);
        optsRef.current.debugBus?.emit({
          kind: "lifecycle",
          code: "screen_share_started",
          label: "Screen share started",
          detail: `${fps} fps${session.label ? ` · ${session.label}` : ""}`,
        });
      };

      const client = clientRef.current;
      if (connectedRef.current && activeEngineRef.current === "gpt-live" && client) {
        if (!negotiatedHasVideoRef.current || !client.hasVideoTransceiver?.()) {
          session.stop();
          optsRef.current.onErrorChange("Remote session declined video — continuing with voice only.");
          return false;
        }
        try {
          const attached = await client.setVideoTrack?.(session.track);
          if (!attached) {
            session.stop();
            optsRef.current.onErrorChange("Remote session declined video — continuing with voice only.");
            return false;
          }
          activateSharingUi();
          client.send(
            buildGptLiveThinkingAppendEvent({
              delegationId: null,
              content:
                "The user started sharing their screen. Use incoming live frames to answer questions about what is visible.",
            }),
          );
          resetIdleTimer();
          return true;
        } catch (err) {
          session.stop();
          stopActiveScreenShareSession(false);
          optsRef.current.onErrorChange(
            err instanceof Error ? err.message : "Could not attach shared screen to GPT-Live.",
          );
          return false;
        }
      }

      // Seamlessly switch/reconnect this Live call onto GPT-Live 1.2 with the chosen screen track.
      const threadId = optsRef.current.voiceThreadIdRef.current ?? optsRef.current.activeThreadId;
      const micStream = streamRef.current;
      if (!threadId || !micStream) {
        session.stop();
        optsRef.current.onErrorChange("Start Live voice before sharing your screen.");
        return false;
      }

      // Hold session ref across reconnect so disconnect cleanup does not stop it,
      // but only flip the red Sharing UI pill on after verifying remote video negotiation (`hasVideo`).
      screenShareSessionRef.current = session;
      const ok = await connect({
        threadId,
        stream: micStream,
        audioCtx: audioCtxRef.current,
        muted: gatedRef.current,
        preserveWatermarks: true,
        engineOverride: "gpt-live",
        initialVideoTrack: session.track,
      });
      if (!ok) {
        stopActiveScreenShareSession(false);
        return false;
      }
      if (!negotiatedHasVideoRef.current || !clientRef.current?.hasVideoTransceiver?.()) {
        stopActiveScreenShareSession(false);
        optsRef.current.onErrorChange("Remote session declined video — continuing with voice only.");
        return false;
      }
      activateSharingUi();
      optsRef.current.onCaptionChange("GPT-Live 1.2 connected — sharing screen.");
      return true;
    } finally {
      screenShareStartingRef.current = false;
    }
  }, [connect, resetIdleTimer, stopActiveScreenShareSession]);

  const toggleScreenShare = useCallback(async (): Promise<void> => {
    if (screenSharingRef.current) {
      await stopScreenShare();
    } else {
      await startScreenShare();
    }
  }, [startScreenShare, stopScreenShare]);

  // Apply FPS preference changes live to an active screen-share track.
  useEffect(() => {
    if (!screenSharing || !screenShareSessionRef.current) return;
    void screenShareSessionRef.current.updateFps(normalizeScreenShareFps(opts.screenShareFps));
  }, [screenSharing, opts.screenShareFps]);

  const updateSessionConfig = useCallback((cadence: VoiceCadence, sensitivity: VoiceLiveSensitivity): boolean => {
    const client = clientRef.current;
    if (!connectedRef.current || !client) return false;
    const prev = lastSentSessionConfigRef.current;
    if (activeEngineRef.current === "gpt-live") {
      if (prev && prev.cadence === cadence && prev.sensitivity === sensitivity) {
        return false;
      }
      lastSentSessionConfigRef.current = { cadence, sensitivity };
      if (!prev || prev.cadence !== cadence) {
        const paceGuidance =
          cadence === "thoughtful" || cadence === "manual"
            ? "User updated turn-taking pace to Thoughtful: wait patiently through mid-sentence pauses and hesitations before replying."
            : cadence === "quick"
              ? "User updated turn-taking pace to Quick: respond promptly when they finish a sentence."
              : "User updated turn-taking pace to Normal: give room for brief mid-thought pauses before replying.";
        return client.send(
          buildGptLiveThinkingAppendEvent({
            delegationId: null,
            content: paceGuidance,
          }),
        );
      }
      return false;
    }
    if (!ambientInterruptVadActiveRef.current && prev && prev.cadence === cadence && prev.sensitivity === sensitivity) {
      return false;
    }
    const wasManual = prev?.cadence === "manual";
    if (wasManual && cadence !== "manual") {
      client.send({ type: "input_audio_buffer.clear" });
      manualBufferWindowStartMsRef.current = null;
      pendingManualSpeechStartMsRef.current = null;
    }
    const ok = client.send(buildLiveSessionUpdateEvent(cadence, sensitivity));
    if (ok) {
      ambientInterruptVadActiveRef.current = false;
      lastSentSessionConfigRef.current = { cadence, sensitivity };
      pendingManualCommitRef.current = false;
      if (cadence === "manual") {
        userSpeakingRef.current = false;
        latestSpeechStartedAtRef.current = null;
        pendingManualSpeechStartMsRef.current = null;
        manualBufferWindowStartMsRef.current = gatedRef.current ? null : Date.now();
        optsRef.current.onHeardSpeechChange(false);
        if (!gatedRef.current && playbackStartedAtRef.current === null && !responseQueueRef.current?.isActive) {
          optsRef.current.onCaptionChange("Manual mode — tap Send when finished speaking.");
        }
      } else if (!gatedRef.current && playbackStartedAtRef.current === null && !responseQueueRef.current?.isActive) {
        optsRef.current.onCaptionChange("Live voice ready — speak naturally.");
      }
    }
    return ok;
  }, []);

  const sendNow = useCallback((): boolean => {
    const client = clientRef.current;
    if (!connectedRef.current || !client || gatedRef.current) return false;
    if (activeEngineRef.current === "gpt-live") return false;
    const activeCadence = lastSentSessionConfigRef.current?.cadence ?? optsRef.current.cadence ?? "normal";
    if (activeCadence !== "manual") return false;
    if (playbackStartedAtRef.current !== null || responseQueueRef.current?.isActive) return false;
    if (pendingManualCommitRef.current) return false;
    const tracks = streamRef.current?.getAudioTracks() ?? [];
    const hasLiveMic = tracks.some((t) => t.enabled !== false && t.readyState !== "ended");
    if (!hasLiveMic) return false;
    const speechStartMs = manualBufferWindowStartMsRef.current ?? Date.now();
    const ok = client.send({ type: "input_audio_buffer.commit" });
    if (!ok) return false;
    pendingManualSpeechStartMsRef.current = speechStartMs;
    manualBufferWindowStartMsRef.current = Date.now();
    pendingManualCommitRef.current = true;
    const nowPerf = perfNow();
    lastSpeechStoppedPerfRef.current = nowPerf;
    optsRef.current.debugBus?.emit({
      kind: "latency",
      code: "speech_stopped",
      label: "Manual send committed",
      perfMs: nowPerf,
    });
    resetIdleTimer();
    playVoiceEarcon(audioCtxRef.current, "sent", { enabled: optsRef.current.earconsEnabled });
    optsRef.current.onStateChange("thinking");
    return true;
  }, [resetIdleTimer]);

  // Push mid-call session.update whenever cadence or mic sensitivity changes on an open Live connection.
  useEffect(() => {
    if (!connected) return;
    updateSessionConfig(opts.cadence ?? "normal", opts.liveSensitivity ?? "headset");
  }, [connected, opts.cadence, opts.liveSensitivity, updateSessionConfig]);

  // Apply playback outputVolume immediately to the remote WebRTC <audio> element.
  useEffect(() => {
    const el = remoteAudioElRef.current;
    if (el) {
      el.volume = clampVoiceOutputVolume(opts.outputVolume ?? 1.0);
    }
  }, [opts.outputVolume]);

  // Buffer and flush between-turn output speed & server-composed full instructions updates.
  useEffect(() => {
    if (!connected) return;
    const prev = lastAppliedOutputRef.current;
    const nextRate = clampVoiceSpeechRate(opts.speechRate ?? 1.0);
    const nextTone: VoiceTonePreset = opts.tonePreset ?? "default";
    const nextVerbosity: VoiceVerbosity = getEffectiveVerbosity();
    const nextNote = (opts.customStyleNote ?? "").trim();
    const nextAmbientMode = Boolean(opts.ambientMode);
    const nextAmbientWakeWord = (opts.ambientWakeWord ?? "").trim();

    if (!prev) {
      lastAppliedOutputRef.current = {
        speechRate: nextRate,
        tonePreset: nextTone,
        verbosity: nextVerbosity,
        customStyleNote: nextNote,
        ambientMode: nextAmbientMode,
        ambientWakeWord: nextAmbientWakeWord,
      };
      return;
    }

    const rateChanged = prev.speechRate !== nextRate;
    const verbosityChanged = prev.verbosity !== nextVerbosity;
    const instructionsChanged =
      prev.tonePreset !== nextTone ||
      verbosityChanged ||
      prev.customStyleNote !== nextNote ||
      prev.ambientMode !== nextAmbientMode ||
      prev.ambientWakeWord !== nextAmbientWakeWord;
    if (!rateChanged && !instructionsChanged) return;

    lastAppliedOutputRef.current = {
      speechRate: nextRate,
      tonePreset: nextTone,
      verbosity: nextVerbosity,
      customStyleNote: nextNote,
      ambientMode: nextAmbientMode,
      ambientWakeWord: nextAmbientWakeWord,
    };

    if (verbosityChanged) {
      // Re-evaluate queued updates in case the user raised verbosity out of quiet cooldown.
      tryFlushAttentionQueue();
    }

    if (activeEngineRef.current === "gpt-live") {
      if (verbosityChanged && clientRef.current) {
        const guidance =
          nextVerbosity === "quiet"
            ? "Spoken verbosity changed to quiet: keep background updates to one crisp heads-up sentence and offer the rundown."
            : nextVerbosity === "summary"
              ? "Spoken verbosity changed to summary: give concise 2 to 3 sentence spoken summaries."
              : "Spoken verbosity changed to full: give fuller natural spoken walkthroughs.";
        clientRef.current.send(
          buildGptLiveThinkingAppendEvent({
            delegationId: null,
            content: guidance,
          }),
        );
      }
      return;
    }

    if (rateChanged) {
      pendingOutputUpdateRef.current = {
        ...(pendingOutputUpdateRef.current ?? {}),
        speed: nextRate,
      };
      if (!instructionsChanged) {
        flushPendingOutputUpdate();
      }
    }

    if (instructionsChanged) {
      const threadId = optsRef.current.voiceThreadIdRef.current ?? optsRef.current.activeThreadId;
      if (!threadId) {
        flushPendingOutputUpdate();
        return;
      }
      const fetchGen = ++instructionsFetchGenRef.current;
      void (async () => {
        try {
          const res = await fetchImplRef.current("/api/voice/realtime/instructions", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              threadId,
              tonePreset: nextTone,
              verbosity: nextVerbosity,
              customStyleNote: nextNote,
              ...(nextAmbientMode ? { ambientMode: true } : {}),
              ...(nextAmbientWakeWord ? { ambientWakeWord: nextAmbientWakeWord } : {}),
            }),
          });
          if (!res.ok) {
            if (fetchGen === instructionsFetchGenRef.current) flushPendingOutputUpdate();
            return;
          }
          const data = (await res.json().catch(() => ({}))) as { instructions?: unknown };
          if (fetchGen !== instructionsFetchGenRef.current || !connectedRef.current) return;
          if (typeof data.instructions === "string" && data.instructions.trim()) {
            pendingOutputUpdateRef.current = {
              ...(pendingOutputUpdateRef.current ?? {}),
              instructions: data.instructions,
            };
          }
          flushPendingOutputUpdate();
        } catch {
          if (fetchGen === instructionsFetchGenRef.current) flushPendingOutputUpdate();
        }
      })();
    }
  }, [
    connected,
    opts.speechRate,
    opts.tonePreset,
    opts.verbosity,
    opts.customStyleNote,
    opts.ambientMode,
    opts.ambientWakeWord,
    flushPendingOutputUpdate,
    getEffectiveVerbosity,
    tryFlushAttentionQueue,
  ]);

  // Immediately stop any active barge-in watch and restore cadence VAD when voice interrupt or ambient mode turns off.
  useEffect(() => {
    if (
      opts.voiceBargeIn === false ||
      (opts.ambientMode && resolveAmbientWakePhrase(opts.ambientWakeWord, opts.agentName) !== null)
    ) {
      stopBargeWatch();
    }
    if (
      connected &&
      ambientInterruptVadActiveRef.current &&
      (opts.voiceBargeIn === false ||
        !opts.ambientMode ||
        resolveAmbientWakePhrase(opts.ambientWakeWord, opts.agentName) === null)
    ) {
      restoreAmbientInterruptVad();
    }
  }, [connected, opts.voiceBargeIn, opts.ambientMode, opts.ambientWakeWord, opts.agentName, restoreAmbientInterruptVad, stopBargeWatch]);

  // Re-arm idle timeout when ambientMode, wake word, or cadence changes mid-call (2m ambient vs 5m normal).
  useEffect(() => {
    if (!connected) return;
    resetIdleTimer();
  }, [connected, opts.ambientMode, opts.ambientWakeWord, opts.cadence, opts.agentName, resetIdleTimer]);

  const confirmPendingDecision = useCallback(async () => {
    proposalReadbackStateRef.current = "idle";
    activeProposalResponseIdRef.current = null;
    const dispatcher = ensureDispatcher();
    const outcome = await dispatcher.confirmPendingDecision("ui_tap");
    if (connectedRef.current) {
      injectBackgroundUpdate(
        outcome.ok ? outcome.message : `Could not resolve decision: ${outcome.error}`,
        { userInitiated: true, forceSpeak: true },
      );
    }
  }, [ensureDispatcher, injectBackgroundUpdate]);

  const cancelPendingDecision = useCallback(() => {
    proposalReadbackStateRef.current = "idle";
    activeProposalResponseIdRef.current = null;
    ensureDispatcher().cancelPendingDecision();
  }, [ensureDispatcher]);

  // Pin 2: pagehide teardown sends keepalive DELETE + synchronous pc.close().
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPageHide = () => {
      if (clientRef.current || callIdRef.current) {
        disconnect({ keepalive: true, immediate: true });
      }
    };
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, [disconnect]);

  // Pin 5: watch smart-brain replies, worker updates, and newly arrived open decisions.
  // Also tracks pending updates while disconnected in Ambient Live Standby so nothing is lost on wake.
  useEffect(() => {
    const wasChatActive = prevIsChatActiveRef.current;
    prevIsChatActiveRef.current = opts.isChatActive;

    const currentDecisionCount = opts.pendingDecisionsCount ?? 0;

    if (!connectedRef.current || gatedRef.current) {
      if (watermarksSeededRef.current) {
        let waitingMsgs = 0;
        for (const msg of opts.assistantMessages) {
          const prevLen = spokenLengthsRef.current.get(msg.id) ?? 0;
          if (msg.text.length > prevLen && msg.text.slice(prevLen).trim().length > 0) {
            waitingMsgs += 1;
          }
        }
        const waitingDecisions = Math.max(0, currentDecisionCount - pendingDecisionsWatermarkRef.current);
        setPendingUpdatesCount(waitingMsgs + waitingDecisions);
      }
      return;
    }

    syncAttentionPendingCount();

    // 1. Newly arrived open decision cards
    if (currentDecisionCount > pendingDecisionsWatermarkRef.current) {
      const added = currentDecisionCount - pendingDecisionsWatermarkRef.current;
      pendingDecisionsWatermarkRef.current = currentDecisionCount;
      injectBackgroundUpdate(
        `${added} new decision card${added === 1 ? "" : "s"} arrived on screen (${currentDecisionCount} open). Briefly let the user know and offer to list or review them.`,
        { isDecisionArrival: true },
      );
    } else if (currentDecisionCount < pendingDecisionsWatermarkRef.current) {
      pendingDecisionsWatermarkRef.current = currentDecisionCount;
    }

    // 2. Smart-brain reply completion (or unsolicited assistant message landing beyond watermark)
    if (!opts.isChatActive) {
      clearTimer(progressTimerRef);
      const newParts: string[] = [];
      for (const msg of opts.assistantMessages) {
        const prevLen = spokenLengthsRef.current.get(msg.id) ?? 0;
        if (msg.text.length > prevLen) {
          const delta = msg.text.slice(prevLen).trim();
          if (delta) newParts.push(delta);
          spokenLengthsRef.current.set(msg.id, msg.text.length);
        }
      }
      if (newParts.length > 0 && (wasChatActive || brainSubmittedAtRef.current !== null || newParts.length > 0)) {
        const wasUserBrainTurn = brainSubmittedAtRef.current !== null;
        const delegationId =
          activeEngineRef.current === "gpt-live"
            ? (pendingDelegationIdsRef.current.shift() ?? null)
            : null;
        if (activeEngineRef.current !== "gpt-live" || pendingDelegationIdsRef.current.length === 0) {
          brainSubmittedAtRef.current = null;
        }
        injectBackgroundUpdate(
          activeEngineRef.current === "gpt-live"
            ? `Workspace reply: ${newParts.join("\n\n")}`
            : `Your main workspace reply just landed:\n${newParts.join("\n\n")}\nBriefly share the key answer with the user in first person.`,
          { userInitiated: wasUserBrainTurn, delegationId },
        );
      }
      return;
    }

    // 3. Periodic bounded progress asides while smart brain is running after send_to_brain / delegate
    if (opts.isChatActive && brainSubmittedAtRef.current !== null && progressTimerRef.current === null) {
      const scheduleProgress = (delayMs: number) => {
        clearTimer(progressTimerRef);
        progressTimerRef.current = setTimeout(() => {
          progressTimerRef.current = null;
          if (
            !connectedRef.current ||
            gatedRef.current ||
            !optsRef.current.isChatActive ||
            brainSubmittedAtRef.current === null
          ) {
            return;
          }
          const label = "Still working on your request in the main workspace";
          if (activeEngineRef.current === "gpt-live") {
            if (statusDeduperRef.current.shouldSpeak(label, Date.now())) {
              clientRef.current?.send(
                buildGptLiveThinkingAppendEvent({
                  delegationId: pendingDelegationIdsRef.current[0] ?? null,
                  content: `${label}.`,
                }),
              );
            }
            scheduleProgress(LIVE_PROGRESS_EVERY_MS);
            return;
          }
          const queue = responseQueueRef.current;
          const quiet =
            !userSpeakingRef.current &&
            playbackStartedAtRef.current === null &&
            !queue?.isActive;
          if (quiet && statusDeduperRef.current.shouldSpeak(label, Date.now())) {
            queue?.enqueue({
              kind: "progress_aside",
              events: [
                buildProgressAsideEvent(label, {
                  agentName: optsRef.current.agentName,
                }),
              ],
            });
          }
          scheduleProgress(LIVE_PROGRESS_EVERY_MS);
        }, delayMs);
      };
      scheduleProgress(LIVE_PROGRESS_FIRST_MS);
    }
  }, [
    connected,
    opts.assistantMessages,
    opts.isChatActive,
    opts.pendingDecisionsCount,
    injectBackgroundUpdate,
    syncAttentionPendingCount,
  ]);

  // Clean unmount teardown
  useEffect(() => () => {
    disconnect({ keepalive: true, immediate: true });
  }, [disconnect]);

  const isConnected = useCallback(() => connectedRef.current, []);

  return {
    connected,
    isConnected,
    suspended,
    pendingUpdatesCount,
    activeLiveEngine,
    liveModel,
    liveVoice,
    liveUserTranscript,
    liveAssistantTranscript,
    liveClaimWarning,
    pendingDecision,
    screenSharing,
    screenShareLabel,
    screenShareSupported,
    connect,
    disconnect,
    setGated,
    updateSessionConfig,
    sendNow,
    sendUserText,
    seedWatermarks,
    bargeIn: triggerBargeIn,
    confirmPendingDecision,
    cancelPendingDecision,
    startScreenShare,
    stopScreenShare,
    toggleScreenShare,
  };
}
