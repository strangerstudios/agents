"use client";

/**
 * End-to-end inline Voice Mode hook for the chat workspace:
 * Continuous 1.5s AudioWorklet PCM pre-roll ring buffer (with graceful MediaRecorder fallback)
 * + chunked-on-pause verbatim draft accumulation → POST /api/transcribe → chat message submit
 * → streaming sentence extraction → queued POST /api/voice/speak playback with zero-clip barge-in.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import type { UIMessage } from "ai";
import { pickRecorderMimeType } from "@/lib/dictation";
import { useFeatures } from "@/lib/features-client";
import { buildWakeTranscribePrompt, isTranscribePromptEcho } from "@/lib/transcribe";
import {
  attachWorkletCapture,
  DEFAULT_PRE_ROLL_MS,
  type AttachedWorkletCapture,
  type TakeSegmentOptions,
} from "@/lib/voice-capture";
import {
  OpenAiRealtimeSttAdapter,
  type StreamingSttAdapter,
} from "@/lib/voice-live-transcribe";
import { useLiveVoice } from "@/lib/use-live-voice";
import type { PendingVoiceDecision } from "@/lib/voice-live-tools";
import type { WorkspaceUiActionEvent } from "@/lib/workspace-ui-events";
import type { ConnectRealtimeWebRtcOptions, RealtimeWebRtcClient } from "@/lib/webrtc-realtime";
import {
  AMBIENT_FOLLOW_UP_WINDOW_MS,
  AMBIENT_SPEAKING_WATCH_MAX_SILENCE_MS,
  AMBIENT_SPEAKING_WATCH_MAX_TURN_MS,
  AMBIENT_SPEAKING_WATCH_MIN_SPEECH_MS,
  AMBIENT_SPEAKING_WATCH_PRE_ROLL_MS,
  appendSpokenPullOffer,
  buildDraftText,
  clampVoiceOutputVolume,
  clampVoiceSpeechRate,
  collectTurnAssistantBubbles,
  computeReplyGuardDelayMs,
  condenseSummary,
  createBargeInVadState,
  createListeningBaseline,
  createNudgeReplyTracker,
  createReplyTracker,
  createReplyTrackerFromBaseline,
  createVadState,
  createVoiceDraftState,
  DEFAULT_BARGE_IN_VAD_CONFIG,
  DEFAULT_VOICE_PREFS,
  extractExplicitSpokenSummary,
  extractPlainChatAssistantMessages,
  extractSpeakableChunks,
  hasWakePhraseInTexts,
  isLikelyTtsEcho,
  formatBlockedCaption,
  hasPendingDraftSlots,
  isGestureHoldActive,
  isPlainChatTailAssistant,
  matchAmbientSpeechStop,
  matchAmbientSpeechStopWithTtsBleed,
  matchVoiceOutputCommand,
  matchVoicePullCommand,
  matchWakeWord,
  normalizeScreenShareFps,
  normalizeTtsVoiceOverride,
  normalizeVoiceLiveEngine,
  normalizeVoiceTonePreset,
  normalizeVoiceVerbosityPref,
  parseVoicePresetId,
  parseVoicePrefs,
  pickThinkingAckPhrase,
  planBargeIn,
  planUnsolicitedWake,
  playVoiceEarcon,
  reserveDraftSlot,
  resolveAmbientWakePhrase,
  resolveBlockedTransition,
  resolveDraftSlot,
  resolveEffectiveVoiceVerbosity,
  resolveVadConfig,
  sanitizeVoiceCustomStyleNote,
  shouldQueueTtsForGen,
  stepBargeInVad,
  stepReplyTracker,
  stepVad,
  stripMarkdownForSpeech,
  THINKING_ACK_DELAY_MS,
  TTS_ECHO_WINDOW_MS,
  VOICE_PREFS_STORAGE_KEY,
  VOICE_PULL_OFFER_WINDOW_MS,
  VOICE_RUNDOWN_TTL_MS,
  VOICE_SHORT_REPLY_MAX_CHARS,
  VOICE_SUMMARIZE_CLIENT_MAX_CHARS,
  type GestureHoldState,
  type VoiceAssistantMessage,
  type VoiceBlockedState,
  type VoiceDictateEngine,
  type VoiceDraftState,
  type VoiceEarconKind,
  type VoiceListeningBaseline,
  type VoiceLiveEngine,
  type VoiceOutputCommandPatch,
  type VoicePrefs,
  type VoiceReplyTracker,
  type VoiceUpdatePriority,
  type VoiceVerbosity,
  type VoiceVerbosityPref,
} from "@/lib/voice";
import {
  createVoiceDebugBus,
  perfNow,
  type VoiceDebugBus,
  type VoiceDebugPeerStatus,
} from "@/lib/voice-debug";
import {
  hasActiveDsp,
  VoiceDspPlayer,
  type ClientVoicePreset,
} from "@/lib/voice-dsp";

export type VoiceState = "idle" | "connecting" | "listening" | "thinking" | "speaking" | "blocked";

export type ComposerVoice = {
  /** Browser supports Web Audio / mic capture (independent of per-thread session state). */
  supported: boolean;
  available: boolean;
  active: boolean;
  state: VoiceState;
  muted: boolean;
  heardSpeech: boolean;
  caption: string;
  draftText: string;
  interimText: string;
  draftPaused: boolean;
  transcribingDraft: boolean;
  activeDictateEngine: VoiceDictateEngine;
  liveEngine?: VoiceLiveEngine;
  liveModel: string | null;
  liveVoice: string | null;
  liveUserTranscript: string;
  liveAssistantTranscript: string;
  liveClaimWarning?: string | null;
  liveConnected: boolean;
  liveSuspended: boolean;
  pendingDecision: PendingVoiceDecision | null;
  screenSharing?: boolean;
  screenShareLabel?: string | null;
  screenShareSupported?: boolean;
  ambientSupported: boolean;
  ambientWakePhrase: string | null;
  ambientStandby: boolean;
  /** True while Ambient standby VAD is actively capturing speech for a wake-word check. */
  ambientCapturing?: boolean;
  /** True while an Ambient standby speech clip is being transcribed/checked for the wake word. */
  ambientCheckingWake?: boolean;
  /** True while Ambient Dictate is capturing and wake-checking speech during a turn (thinking / speaking). */
  ambientWakeWatch?: boolean;
  ambientFollowUpRemainingSec: number;
  ambientPendingUpdatesCount: number;
  /** Number of updates currently queued/held waiting for a quiet gap (Live attention queue, Live standby, or Dictate deferred). */
  pendingUpdatesCount?: number;
  /** Effective spoken verbosity tier resolved for the active chat. */
  effectiveVerbosity?: VoiceVerbosity;
  /** Active per-chat verbosity override (null when following Auto / persisted pref). */
  sessionVerbosityOverride?: VoiceVerbosity | null;
  /** True when the active chat thread is an orchestrator thread. */
  isOrchestratorThread?: boolean;
  setSessionVerbosity?: (verbosity: VoiceVerbosityPref) => void;
  /** True when `chat.voice` is enabled so per-message Read Aloud buttons can play via `/api/voice/speak`. */
  canReadAloud?: boolean;
  /** ID of the assistant message currently being read aloud verbatim (null when idle). */
  readingMessageId?: string | null;
  /** ID of the most recently summarized long Dictate reply (target for "read the whole thing"). */
  lastSummarizedMessageId?: string | null;
  /** Toggle verbatim TTS read-aloud of a specific assistant message (stops if already playing that message). */
  readMessageAloud?: (messageId: string, rawText: string) => void;
  /** Stop active per-message verbatim read-aloud immediately. */
  stopReadAloud?: () => void;
  voiceToast?: string | null;
  error: string | null;
  voiceThreadId: string | null;
  pausedAway: boolean;
  prefs: VoicePrefs;
  customPresets?: ClientVoicePreset[];
  updatePrefs: (patch: Partial<VoicePrefs>) => void;
  inputAnalyserRef: RefObject<AnalyserNode | null>;
  outputAnalyserRef: RefObject<AnalyserNode | null>;
  debugBus: VoiceDebugBus;
  start: () => Promise<void>;
  stop: () => void;
  toggleMute: () => void;
  wakeAmbient: () => void;
  sleepAmbient: () => void;
  pauseRamble: () => void;
  resumeRamble: () => void;
  cancelDraft: () => void;
  sendNow: () => void;
  bargeIn: (opts?: { skipStopGeneration?: boolean; preRollMs?: number; armUtteranceImmediately?: boolean }) => void;
  cancelSpeech: () => void;
  armForReply: (opts?: { deferGuard?: boolean; spokenTurn?: boolean }) => void;
  armForNudge: (opts?: { deferGuard?: boolean; spokenTurn?: boolean }) => void;
  confirmPendingDecision: () => Promise<void>;
  cancelPendingDecision: () => void;
  reconnectLive: () => Promise<void>;
  toggleScreenShare?: () => Promise<void>;
  stopScreenShare?: () => Promise<void>;
};

const AUDIO_BITS_PER_SECOND = 48_000;
const VAD_POLL_MS = 60;
const WAKE_STEER_QUEUE_MAX_MS = 20_000;
const DRAIN_RTP_SETTLE_MS = 180;
const STREAMING_ONSET_PRE_ROLL_MS = 450;
const STREAMING_TAIL_PAD_MS = 250;
const STREAMING_RECONNECT_SAFETY_MARGIN_MS = 150;
const MAX_TTS_PREFETCH = 2;
const MAX_THINKING_ACK_CACHE = 32;

function computeTrimTrailingMs(lastVoicedAt: number | null, nowMs: number = Date.now()): number {
  if (lastVoicedAt === null) return 0;
  return Math.max(0, nowMs - lastVoicedAt - STREAMING_TAIL_PAD_MS);
}

const noopSubscribe = () => () => {};
const browserSupportsVoice = () =>
  typeof window !== "undefined" &&
  !!navigator.mediaDevices?.getUserMedia &&
  typeof AudioContext !== "undefined" &&
  (typeof MediaRecorder !== "undefined" || typeof AudioWorkletNode !== "undefined");

function micErrorMessage(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "Microphone access is blocked. Allow it in your browser's site settings.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone found.";
  if (name === "NotReadableError") return "The microphone is in use by another app.";
  return "Couldn't start voice chat.";
}

function computeRms(analyser: AnalyserNode, buf: Uint8Array<ArrayBuffer>): number {
  analyser.getByteTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = (buf[i] - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / buf.length);
}

type TtsQueueItem = {
  id: number;
  text: string;
  gen: number;
  controller: AbortController;
  audioPromise: Promise<{ buffer: AudioBuffer | null; blob: Blob } | null> | null;
};

type ActiveRecorderStopMode = "submit" | "draft" | "discard";

type ActiveRecorderHandle = {
  recorder: MediaRecorder;
  stopMode: ActiveRecorderStopMode;
  stopVad: () => void;
};

type ActiveWorkletListener = {
  stopVad: () => void;
};

type BeginListeningOptions = {
  preRollMs?: number;
  armUtteranceImmediately?: boolean;
  preserveDraft?: boolean;
  playEarcon?: boolean;
};

export function useVoiceMode({
  enabled,
  activeThreadId,
  agentId,
  agentName,
  messages,
  assistantMessages: providedAssistantMessages,
  transcriptTailRole,
  transcriptReady = true,
  isChatActive,
  isTurnPending = false,
  isWorkspaceSession = false,
  isOrchestratorThread = false,
  blocked = null,
  pendingDecisionsCount,
  onSubmitMessage,
  onStopGeneration,
  onSendChatMessage,
  onRefreshDecisions,
  hasWorkspaceFiles,
  onWorkspaceUiAction,
  liveConnectWebRtc,
  liveGatedHangupMs,
  liveIdleHangupMs,
  liveAmbientIdleHangupMs,
  liveAttentionSpeechSettleMs,
  liveAttentionTurnSettleMs,
  liveAttentionWakeFloorMs,
  liveAttentionOrchestratorCooldownMs,
  dictateQuietSettleMs,
  dictateHeadsUpCooldownMs,
  summarizeTimeoutMs,
  ambientFollowUpMs,
  ttsEchoWindowMs,
  wakeSteerQueueMaxMs,
  initialCustomPresets,
}: {
  enabled: boolean;
  activeThreadId: string;
  agentId?: string;
  agentName?: string;
  messages?: UIMessage[];
  /** Normalized assistant bubbles (workspace sessions pass this; plain chats derive from `messages`). */
  assistantMessages?: VoiceAssistantMessage[];
  /** Tail role of the active session transcript (used for mid-turn nudge/steer arming). */
  transcriptTailRole?: "user" | "assistant" | "tool" | "system" | null;
  /** False while a workspace session's initial transcript snapshot is still hydrating. */
  transcriptReady?: boolean;
  isChatActive: boolean;
  /** True while a workspace session start, prompt send, or post-turn tail settle is in flight. */
  isTurnPending?: boolean;
  /** True for workspace harness sessions (including pre-session launch). */
  isWorkspaceSession?: boolean;
  /** True when the active thread is an orchestrator thread (defaults verbosity to quiet). */
  isOrchestratorThread?: boolean;
  /** Active permission dialog or QuestionCard state in a workspace session. */
  blocked?: VoiceBlockedState | null;
  /** Open orchestrator/session decision count for Live mode background arrival notices. */
  pendingDecisionsCount?: number;
  onSubmitMessage: (text: string) => void | Promise<void>;
  onStopGeneration?: () => void;
  /** Plain Chat delivery callback used by Live voice decision resolution when no harness session is live. */
  onSendChatMessage?: (text: string) => void | Promise<void>;
  /** Notify workspace to refresh decision cards after a Live voice resolution. */
  onRefreshDecisions?: () => void;
  /** Whether the active chat has an eligible local workspace panel for show_in_workspace. */
  hasWorkspaceFiles?: boolean;
  /** Direct applier for show_in_workspace tool results (deduplicated with SSE by event id). */
  onWorkspaceUiAction?: (ev: WorkspaceUiActionEvent) => void;
  /** Optional Live WebRTC connector override (for tests). */
  liveConnectWebRtc?: (opts: ConnectRealtimeWebRtcOptions) => Promise<RealtimeWebRtcClient>;
  /** Optional Live gated hangup timeout override (for tests). */
  liveGatedHangupMs?: number;
  /** Optional Live idle hangup timeout override (for tests). */
  liveIdleHangupMs?: number;
  /** Optional Ambient Live idle hangup timeout override (for tests). */
  liveAmbientIdleHangupMs?: number;
  /** Optional Live attention queue timing overrides (for tests). */
  liveAttentionSpeechSettleMs?: number;
  liveAttentionTurnSettleMs?: number;
  liveAttentionWakeFloorMs?: number;
  liveAttentionOrchestratorCooldownMs?: number;
  /** Optional Dictate quiet-settle / orchestrator cooldown overrides (for tests). */
  dictateQuietSettleMs?: number;
  dictateHeadsUpCooldownMs?: number;
  /** Optional client timeout override for POST /api/voice/summarize (for tests). */
  summarizeTimeoutMs?: number;
  /** Optional Ambient follow-up window override (for tests). */
  ambientFollowUpMs?: number;
  /** Optional window for treating recently finished TTS as mic echo (for tests). */
  ttsEchoWindowMs?: number;
  /** Optional max wait for a queued mid-turn steer before it is dropped with a toast (for tests). */
  wakeSteerQueueMaxMs?: number;
  /** Optional pre-seeded custom DSP voice presets (for tests; bypasses /api/voice/config fetch). */
  initialCustomPresets?: ClientVoicePreset[];
}): ComposerVoice {
  const { isEnabled } = useFeatures();
  const supported = useSyncExternalStore(noopSubscribe, browserSupportsVoice, () => false);
  const voiceFeatureEnabled = isEnabled("chat.voice");
  const featureSupported = supported && voiceFeatureEnabled;
  const available = enabled && featureSupported;
  const canReadAloud = voiceFeatureEnabled;

  const assistantMessages = useMemo(
    () => providedAssistantMessages ?? extractPlainChatAssistantMessages(
      (messages ?? []) as Array<{ id: string; role: string; parts?: Array<{ type: string; text?: string }> }>,
    ),
    [providedAssistantMessages, messages],
  );
  const tailIsAssistant = providedAssistantMessages !== undefined
    ? transcriptTailRole === "assistant"
    : isPlainChatTailAssistant(messages ?? []);

  const [state, setState] = useState<VoiceState>("idle");
  const [muted, setMuted] = useState(false);
  const [heardSpeech, setHeardSpeech] = useState(false);
  const [caption, setCaption] = useState("");
  const [draftText, setDraftText] = useState("");
  const [interimText, setInterimText] = useState("");
  const [draftPaused, setDraftPaused] = useState(false);
  const [transcribingDraft, setTranscribingDraft] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [voiceThreadId, setVoiceThreadId] = useState<string | null>(null);
  const [prefs, setPrefs] = useState<VoicePrefs>(() => {
    if (typeof window === "undefined") return { ...DEFAULT_VOICE_PREFS };
    try {
      return parseVoicePrefs(window.localStorage.getItem(VOICE_PREFS_STORAGE_KEY));
    } catch {
      return { ...DEFAULT_VOICE_PREFS };
    }
  });
  const [activeDictateEngine, setActiveDictateEngine] = useState<VoiceDictateEngine>(() => prefs.dictateEngine);
  const [ambientFollowUpUntil, setAmbientFollowUpUntil] = useState(0);
  const [ambientFollowUpRemainingSec, setAmbientFollowUpRemainingSec] = useState(0);
  const [ambientTurnLatched, setAmbientTurnLatched] = useState(false);
  const [ambientWakeWatchActive, setAmbientWakeWatchActive] = useState(false);
  const [ambientDictateCheckingWake, setAmbientDictateCheckingWake] = useState(false);
  const [ambientLiveCheckingWake, setAmbientLiveCheckingWake] = useState(false);
  const [sessionVerbosityByThread, setSessionVerbosityByThread] = useState<Record<string, VoiceVerbosity>>({});
  const sessionVerbosityByThreadRef = useRef<Record<string, VoiceVerbosity>>({});
  sessionVerbosityByThreadRef.current = sessionVerbosityByThread;
  const [dictatePendingUpdatesCount, setDictatePendingUpdatesCount] = useState(0);
  const [deferredWakeFlushNonce, setDeferredWakeFlushNonce] = useState(0);
  const deferredDictateIdsRef = useRef<string[]>([]);
  const deferredWakeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastDictateSpeechStoppedAtRef = useRef<number | null>(null);
  const lastDictateHeadsUpAtRef = useRef<number | null>(null);
  const [readingMessageId, setReadingMessageId] = useState<string | null>(null);
  const readAloudMessageIdRef = useRef<string | null>(null);
  const readAloudGatedLiveRef = useRef(false);
  const [lastSummarizedMessageId, setLastSummarizedMessageId] = useState<string | null>(null);
  const lastSummarizedMessageIdRef = useRef<string | null>(null);
  const summarizedTextByIdRef = useRef<Map<string, string>>(new Map());
  const lastRundownMessagesRef = useRef<VoiceAssistantMessage[]>([]);
  const lastRundownMessagesAtRef = useRef<number | null>(null);
  const lastPullOfferAtRef = useRef<number | null>(null);
  const pullStateThreadIdRef = useRef<string | null>(activeThreadId);
  const summarizeAbortRef = useRef<AbortController | null>(null);
  const summarizingRef = useRef(false);
  const dictateWakeMetaRef = useRef<{ reason: "working_wake" | "tail_bubble"; highestPriority?: VoiceUpdatePriority } | null>(null);
  const [voiceToast, setVoiceToast] = useState<string | null>(null);
  const voiceToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [customPresets, setCustomPresets] = useState<ClientVoicePreset[]>(() => initialCustomPresets ?? []);
  const customPresetsRef = useRef<ClientVoicePreset[]>(customPresets);
  customPresetsRef.current = customPresets;
  const voiceConfigPromiseRef = useRef<Promise<void> | null>(null);
  const dspPlayerRef = useRef<VoiceDspPlayer | null>(null);

  const loadVoiceConfig = useCallback((): Promise<void> => {
    if (initialCustomPresets !== undefined) return Promise.resolve();
    const run = (async () => {
      try {
        const res = await fetch("/api/voice/config", { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as { customPresets?: unknown };
        if (Array.isArray(data?.customPresets)) {
          const next = data.customPresets as ClientVoicePreset[];
          customPresetsRef.current = next;
          setCustomPresets(next);
        }
      } catch {
        // Non-fatal: custom presets are optional and fall back cleanly to built-in voices.
      }
    })();
    voiceConfigPromiseRef.current = run;
    void run.finally(() => {
      if (voiceConfigPromiseRef.current === run) {
        voiceConfigPromiseRef.current = null;
      }
    });
    return run;
  }, [initialCustomPresets]);

  const getActiveCustomPreset = useCallback((): ClientVoicePreset | null => {
    const presetId = parseVoicePresetId(prefsRef.current.voiceOverride);
    if (!presetId) return null;
    return customPresetsRef.current.find((preset) => preset.id === presetId) ?? null;
  }, []);

  const showVoiceToast = useCallback((message: string) => {
    const clean = message.trim();
    if (!clean) return;
    if (voiceToastTimerRef.current !== null) {
      clearTimeout(voiceToastTimerRef.current);
      voiceToastTimerRef.current = null;
    }
    setVoiceToast(clean);
    voiceToastTimerRef.current = setTimeout(() => {
      voiceToastTimerRef.current = null;
      setVoiceToast(null);
    }, 2600);
  }, []);

  useEffect(() => () => {
    if (voiceToastTimerRef.current !== null) {
      clearTimeout(voiceToastTimerRef.current);
      voiceToastTimerRef.current = null;
    }
  }, []);

  const ambientWakePhrase = resolveAmbientWakePhrase(prefs.ambientWakeWord, agentName);
  const ambientSupported = ambientWakePhrase !== null;
  const pausedAway = state !== "idle" && voiceThreadId !== null && voiceThreadId !== activeThreadId;
  const sessionVerbosityOverride: VoiceVerbosity | null = sessionVerbosityByThread[activeThreadId] ?? null;
  const effectiveVerbosity: VoiceVerbosity = resolveEffectiveVoiceVerbosity({
    pref: prefs.verbosity,
    sessionOverride: sessionVerbosityOverride,
    isOrchestratorThread,
    mode: prefs.mode,
  });
  const effectiveVerbosityRef = useRef<VoiceVerbosity>(effectiveVerbosity);
  effectiveVerbosityRef.current = effectiveVerbosity;
  const isOrchestratorThreadRef = useRef<boolean>(isOrchestratorThread);
  isOrchestratorThreadRef.current = isOrchestratorThread;

  const stateRef = useRef<VoiceState>("idle");
  const setVoiceState = useCallback((next: VoiceState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const scheduleDeferredWakeReeval = useCallback(() => {
    if (deferredDictateIdsRef.current.length > 0) {
      setDeferredWakeFlushNonce((n) => n + 1);
    }
  }, []);

  const heardSpeechRef = useRef(false);
  const setHeardSpeechState = useCallback((next: boolean) => {
    const prev = heardSpeechRef.current;
    heardSpeechRef.current = next;
    if (
      prev &&
      !next &&
      prefsRef.current.mode !== "live" &&
      !awaitingReplyRef.current &&
      !submitInFlightRef.current
    ) {
      lastDictateSpeechStoppedAtRef.current = Date.now();
      scheduleDeferredWakeReeval();
    }
    setHeardSpeech(next);
  }, [scheduleDeferredWakeReeval]);

  const mutedRef = useRef(false);
  const activeSessionRef = useRef(false);
  const voiceThreadIdRef = useRef<string | null>(null);
  const activeThreadIdRef = useRef(activeThreadId);
  activeThreadIdRef.current = activeThreadId;
  const pausedAwayRef = useRef(pausedAway);
  pausedAwayRef.current = pausedAway;
  const prefsRef = useRef<VoicePrefs>(prefs);
  prefsRef.current = prefs;
  const agentIdRef = useRef(agentId);
  agentIdRef.current = agentId;
  const agentNameRef = useRef(agentName);
  agentNameRef.current = agentName;
  const ambientFollowUpMsRef = useRef(ambientFollowUpMs ?? AMBIENT_FOLLOW_UP_WINDOW_MS);
  ambientFollowUpMsRef.current = ambientFollowUpMs ?? AMBIENT_FOLLOW_UP_WINDOW_MS;
  const ttsEchoWindowMsRef = useRef(ttsEchoWindowMs ?? TTS_ECHO_WINDOW_MS);
  ttsEchoWindowMsRef.current = ttsEchoWindowMs ?? TTS_ECHO_WINDOW_MS;
  const wakeSteerQueueMaxMsRef = useRef(wakeSteerQueueMaxMs ?? WAKE_STEER_QUEUE_MAX_MS);
  wakeSteerQueueMaxMsRef.current = wakeSteerQueueMaxMs ?? WAKE_STEER_QUEUE_MAX_MS;
  const assistantMessagesRef = useRef(assistantMessages);
  assistantMessagesRef.current = assistantMessages;
  const tailIsAssistantRef = useRef(tailIsAssistant);
  tailIsAssistantRef.current = tailIsAssistant;
  const transcriptReadyRef = useRef(transcriptReady);
  transcriptReadyRef.current = transcriptReady;
  const isChatActiveRef = useRef(isChatActive);
  isChatActiveRef.current = isChatActive;
  const isTurnPendingRef = useRef(isTurnPending);
  isTurnPendingRef.current = isTurnPending;
  const isWorkspaceSessionRef = useRef(isWorkspaceSession);
  isWorkspaceSessionRef.current = isWorkspaceSession;
  const blockedRef = useRef<VoiceBlockedState | null>(blocked);
  blockedRef.current = blocked;
  const onSubmitRef = useRef(onSubmitMessage);
  onSubmitRef.current = onSubmitMessage;
  const onStopGenerationRef = useRef(onStopGeneration);
  onStopGenerationRef.current = onStopGeneration;

  // Audio capture & analysis refs
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const micSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const inputAnalyserRef = useRef<AnalyserNode | null>(null);
  const outputAnalyserRef = useRef<AnalyserNode | null>(null);
  const outputGainRef = useRef<GainNode | null>(null);
  const outputCompressorRef = useRef<DynamicsCompressorNode | null>(null);
  const updatePrefsRef = useRef<(patch: Partial<VoicePrefs>) => void>(() => {});

  const playEarcon = useCallback((kind: VoiceEarconKind) => {
    return playVoiceEarcon(audioCtxRef.current, kind, {
      enabled: prefsRef.current.earcons,
      destination: outputGainRef.current,
    });
  }, []);

  const teardownOutputChain = useCallback(() => {
    if (outputAnalyserRef.current) {
      try { outputAnalyserRef.current.disconnect(); } catch { /* noop */ }
      outputAnalyserRef.current = null;
    }
    if (outputGainRef.current) {
      try { outputGainRef.current.disconnect(); } catch { /* noop */ }
      outputGainRef.current = null;
    }
    if (outputCompressorRef.current) {
      try { outputCompressorRef.current.disconnect(); } catch { /* noop */ }
      outputCompressorRef.current = null;
    }
  }, []);

  const setupOutputBus = useCallback((ctx: AudioContext, withOutputAnalyser: boolean) => {
    teardownOutputChain();
    let earconDest: AudioNode = ctx.destination;
    try {
      if (typeof ctx.createGain === "function") {
        const gain = ctx.createGain();
        gain.gain.value = clampVoiceOutputVolume(prefsRef.current.outputVolume);
        if (typeof ctx.createDynamicsCompressor === "function") {
          const compressor = ctx.createDynamicsCompressor();
          if (compressor.threshold && typeof compressor.threshold.value === "number") {
            compressor.threshold.value = -14;
          }
          if (compressor.knee && typeof compressor.knee.value === "number") {
            compressor.knee.value = 12;
          }
          if (compressor.ratio && typeof compressor.ratio.value === "number") {
            compressor.ratio.value = 3;
          }
          gain.connect(compressor);
          compressor.connect(ctx.destination);
          outputCompressorRef.current = compressor;
        } else {
          gain.connect(ctx.destination);
        }
        outputGainRef.current = gain;
        earconDest = gain;
      }
    } catch {
      outputGainRef.current = null;
      outputCompressorRef.current = null;
      earconDest = ctx.destination;
    }

    if (withOutputAnalyser) {
      try {
        const outputAnalyser = ctx.createAnalyser();
        outputAnalyser.fftSize = 512;
        outputAnalyser.smoothingTimeConstant = 0.65;
        outputAnalyser.connect(earconDest);
        outputAnalyserRef.current = outputAnalyser;
      } catch {
        outputAnalyserRef.current = null;
      }
    }
  }, [teardownOutputChain]);
  const [debugBus] = useState<VoiceDebugBus>(() => createVoiceDebugBus());
  const dictateSpeechStoppedPerfRef = useRef<number | null>(null);
  const workletCaptureRef = useRef<AttachedWorkletCapture | null>(null);
  const activeWorkletListenerRef = useRef<ActiveWorkletListener | null>(null);
  const activeRecorderRef = useRef<ActiveRecorderHandle | null>(null);
  const transcribeAbortRef = useRef<AbortController | null>(null);
  const submitInFlightRef = useRef(false);
  const submitTokenRef = useRef(0);
  const committingDraftRef = useRef(false);
  const commitTokenRef = useRef(0);
  const speechCandidateRef = useRef(false);
  // True when the current non-ambient listening utterance was armed directly from a speaking barge-in.
  const bargeInArmedSpeechStopRef = useRef(false);

  // Chunked-on-pause verbatim draft accumulation refs
  const draftGenRef = useRef(0);
  const draftStateRef = useRef<VoiceDraftState>(createVoiceDraftState());
  const draftPausedRef = useRef(false);
  const segmentControllersRef = useRef<Map<number, AbortController>>(new Map());
  const segmentPromisesRef = useRef<Map<number, Promise<void>>>(new Map());
  const segmentErrorsRef = useRef<Map<number, Error>>(new Map());

  // Ambient / Gaming-Safe Voice Mode state refs
  const ambientFollowUpUntilRef = useRef(0);
  // Only a follow-up window opened by a mid-turn/watch bare wake counts; tracks its expiry and wake clip start time.
  const ambientWakeWatchFollowUpRef = useRef<{ until: number; minReservedAtMs: number } | null>(null);
  const ambientTurnLatchedRef = useRef(false);
  const ambientBareWakeInTurnRef = useRef(false);
  const ambientDroppedInTurnRef = useRef(false);
  const turnWasUserInitiatedRef = useRef(false);
  const utteranceSpeechStartedAtRef = useRef<number | null>(null);
  const ambientSlotMetaRef = useRef<Map<number, { reservedAtMs: number; inFollowUp: boolean }>>(new Map());
  const ambientRawSlotTextsRef = useRef<Map<number, { text: string; playChunkEarcon: boolean }>>(new Map());
  const ambientLiveStandbyActiveRef = useRef(false);
  const ambientLiveStandbyControllersRef = useRef<Set<AbortController>>(new Set());
  const ambientWakeWatchControllersRef = useRef<Set<AbortController>>(new Set());
  const ambientStandbyClipSeqRef = useRef(0);
  const ambientLiveWakeMinSeqRef = useRef(0);
  const ambientLiveConnectingRef = useRef(false);
  const ambientLivePendingPostConnectTextsRef = useRef<string[]>([]);
  const prevAmbientPendingUpdatesRef = useRef(0);
  const beginAmbientLiveStandbyRef = useRef<(opts?: { preserveError?: boolean }) => void>(() => {});

  // Live streaming WebRTC transcription refs (M2 — plugs into M1 ordered draft slots)
  const streamingAdapterRef = useRef<StreamingSttAdapter | null>(null);
  const streamingFallbackRef = useRef(false);
  const streamingGateOpenRef = useRef(false);
  const streamingDrainingRef = useRef(false);
  const streamingGateRequestedRef = useRef<{ openedAt: number; preRollMs: number } | null>(null);
  const streamingPendingReopenRef = useRef<{ openedAt: number; preRollMs: number } | null>(null);
  const streamingDrainChainRef = useRef<Promise<void>>(Promise.resolve());
  const lastVoicedAtRef = useRef<number | null>(null);

  // Streaming reply -> TTS queue refs
  const awaitingReplyRef = useRef(false);
  const replyTrackerRef = useRef<VoiceReplyTracker | null>(null);
  const sawPostArmOutputRef = useRef(false);
  const streamDoneRef = useRef(false);
  const prevBlockedRef = useRef(false);
  const prevIsChatActiveRef = useRef(isChatActive);
  const listeningBaselineRef = useRef<VoiceListeningBaseline | null>(null);
  const suppressAutoWakeUntilIdleRef = useRef(false);

  const ttsGenRef = useRef(0);
  const ttsFailedGenRef = useRef<number | null>(null);
  const ttsSeqRef = useRef(0);
  const ttsQueueRef = useRef<TtsQueueItem[]>([]);
  const recentTtsRef = useRef<Array<{ text: string; startedAt: number; endedAt: number | null }>>([]);
  const ttsPlayingRef = useRef(false);
  const activeSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const activeHtmlAudioRef = useRef<{ audio: HTMLAudioElement; url: string } | null>(null);
  const replyGuardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const replyGuardKeyRef = useRef<string | null>(null);

  // Conversational thinking-acknowledgment refs & client-side audio cache
  const thinkingAckCacheRef = useRef<Map<string, { buffer: AudioBuffer | null; blob: Blob }>>(new Map());
  const thinkingAckSeqRef = useRef(0);
  const thinkingAckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const thinkingAckAbortRef = useRef<AbortController | null>(null);
  const thinkingAckPlayingRef = useRef(false);

  const clearReplyGuardTimer = useCallback(() => {
    if (replyGuardTimerRef.current) clearTimeout(replyGuardTimerRef.current);
    replyGuardTimerRef.current = null;
    replyGuardKeyRef.current = null;
  }, []);

  // Remember what the agent says (open entries = playing now) so mid-turn wake checks can reject its own voice.
  const endRecentTts = useCallback((text?: string) => {
    const now = Date.now();
    for (const e of recentTtsRef.current) {
      if (e.endedAt === null && (text === undefined || e.text === text)) e.endedAt = now;
    }
  }, []);

  const startRecentTts = useCallback((text: string) => {
    endRecentTts();
    const now = Date.now();
    const kept = recentTtsRef.current.filter((e) => e.endedAt !== null && now - e.endedAt <= ttsEchoWindowMsRef.current);
    kept.push({ text, startedAt: now, endedAt: null });
    recentTtsRef.current = kept.slice(-12);
  }, [endRecentTts]);

  const getActiveAmbientWakePhrase = useCallback((): string | null => {
    return resolveAmbientWakePhrase(prefsRef.current.ambientWakeWord, agentNameRef.current);
  }, []);

  const isAmbientEnabled = useCallback((): boolean => {
    return Boolean(prefsRef.current.ambientMode && getActiveAmbientWakePhrase() !== null);
  }, [getActiveAmbientWakePhrase]);

  const isAmbientGatingActive = useCallback((): boolean => {
    return Boolean(
      prefsRef.current.ambientMode &&
      prefsRef.current.cadence !== "manual" &&
      getActiveAmbientWakePhrase() !== null,
    );
  }, [getActiveAmbientWakePhrase]);

  const isAmbientDictateActive = useCallback((): boolean => {
    return prefsRef.current.mode === "dictate" && isAmbientGatingActive();
  }, [isAmbientGatingActive]);

  const isAmbientLiveActive = useCallback((): boolean => {
    return prefsRef.current.mode === "live" && isAmbientGatingActive();
  }, [isAmbientGatingActive]);

  const isAmbientFollowUpActive = useCallback((nowMs: number = Date.now()): boolean => {
    return ambientFollowUpUntilRef.current > nowMs;
  }, []);

  const clearAmbientFollowUpWindow = useCallback(() => {
    ambientFollowUpUntilRef.current = 0;
    ambientWakeWatchFollowUpRef.current = null;
    setAmbientFollowUpUntil(0);
    setAmbientFollowUpRemainingSec(0);
  }, []);

  const openAmbientFollowUpWindow = useCallback((opts?: { playEarcon?: boolean }) => {
    if (!activeSessionRef.current || pausedAwayRef.current || mutedRef.current || !isAmbientGatingActive()) {
      return;
    }
    const windowMs = Math.max(50, ambientFollowUpMsRef.current);
    const until = Date.now() + windowMs;
    ambientFollowUpUntilRef.current = until;
    setAmbientFollowUpUntil(until);
    setAmbientFollowUpRemainingSec(Math.max(1, Math.ceil(windowMs / 1000)));
    if (opts?.playEarcon) {
      playEarcon("ready");
    }
  }, [isAmbientGatingActive, playEarcon]);

  // Live follow-up window countdown & automatic expiration back to Ambient Standby.
  useEffect(() => {
    if (ambientFollowUpUntil <= 0) {
      setAmbientFollowUpRemainingSec(0);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = () => {
      const remaining = ambientFollowUpUntilRef.current - Date.now();
      if (remaining <= 0) {
        // Keep ambientFollowUpUntilRef.current intact on natural expiry so in-flight Dictate slots
        // reserved before expiry still pass M1's reservedAtMs <= ambientFollowUpUntilRef check.
        setAmbientFollowUpUntil(0);
        setAmbientFollowUpRemainingSec(0);
        if (activeSessionRef.current && !pausedAwayRef.current && !mutedRef.current) {
          playEarcon("sleep");
        }
        return;
      }
      setAmbientFollowUpRemainingSec(Math.max(1, Math.ceil(remaining / 1000)));
      timer = setTimeout(tick, Math.min(250, remaining));
    };
    tick();
    return () => {
      if (timer !== null) clearTimeout(timer);
    };
  }, [ambientFollowUpUntil, playEarcon]);

  const syncDraftUi = useCallback(() => {
    const built = buildDraftText(draftStateRef.current);
    setDraftText(built);
    const hasPending = hasPendingDraftSlots(draftStateRef.current);
    const hideStandbyPending =
      isAmbientDictateActive() &&
      !ambientTurnLatchedRef.current &&
      !isAmbientFollowUpActive() &&
      !built;
    setTranscribingDraft(hideStandbyPending ? false : hasPending);
    setAmbientDictateCheckingWake(hideStandbyPending && hasPending);
  }, [isAmbientDictateActive, isAmbientFollowUpActive]);

  const syncActiveEngineUi = useCallback(() => {
    const wantsStreaming = prefsRef.current.dictateEngine === "streaming";
    const hasWebRtc = typeof RTCPeerConnection === "function";
    const hasDelayTrack = !activeSessionRef.current || Boolean(workletCaptureRef.current?.delayTrack);
    if (!wantsStreaming || isAmbientDictateActive() || streamingFallbackRef.current || !hasWebRtc || !hasDelayTrack) {
      setActiveDictateEngine("batch");
    } else {
      setActiveDictateEngine("streaming");
    }
  }, [isAmbientDictateActive]);

  const canUseStreaming = useCallback((): boolean => {
    return (
      activeSessionRef.current &&
      !pausedAwayRef.current &&
      prefsRef.current.mode !== "live" &&
      !isAmbientDictateActive() &&
      prefsRef.current.dictateEngine === "streaming" &&
      !streamingFallbackRef.current &&
      typeof RTCPeerConnection === "function" &&
      Boolean(workletCaptureRef.current?.delayTrack)
    );
  }, [isAmbientDictateActive]);

  const transcribeWavBlob = useCallback(async (
    clip: Blob,
    signal: AbortSignal,
    opts?: { wakePrompt?: boolean },
  ): Promise<string> => {
    const fileName = clip.type.includes("wav") ? "voice.wav" : "voice";
    const wakePrompt =
      opts?.wakePrompt && isAmbientGatingActive()
        ? buildWakeTranscribePrompt(getActiveAmbientWakePhrase())
        : undefined;
    let lastErr: Error | null = null;

    // One bounded retry on transient 5xx/429/408 or network errors before surfacing failure.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      let retryable = false;
      try {
        const form = new FormData();
        form.append("file", clip, fileName);
        if (wakePrompt) {
          form.append("prompt", wakePrompt);
        }
        const res = await fetch("/api/transcribe", {
          method: "POST",
          body: form,
          signal,
        });
        const data = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
        if (!res.ok) {
          retryable = res.status >= 500 || res.status === 429 || res.status === 408;
          throw new Error(data.error || `Transcription failed (HTTP ${res.status})`);
        }
        return (data.text || "").trim();
      } catch (err) {
        if (signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
          throw err;
        }
        lastErr = err instanceof Error ? err : new Error("Transcription failed.");
        const shouldRetry = attempt === 0 && (retryable || err instanceof TypeError);
        if (!shouldRetry) break;
        await new Promise((r) => setTimeout(r, 200));
      }
    }

    throw lastErr ?? new Error("Transcription failed.");
  }, [getActiveAmbientWakePhrase, isAmbientGatingActive]);

  const getOrCreateStreamingAdapter = useCallback((): StreamingSttAdapter => {
    if (streamingAdapterRef.current) return streamingAdapterRef.current;
    const adapter = new OpenAiRealtimeSttAdapter({
      callbacks: {
        onInterimText: (text) => {
          if (!activeSessionRef.current || pausedAwayRef.current) return;
          setInterimText(text);
        },
        onStatusChange: (nextStatus) => {
          if (nextStatus === "fallback") {
            streamingFallbackRef.current = true;
            streamingGateOpenRef.current = false;
            streamingGateRequestedRef.current = null;
            streamingPendingReopenRef.current = null;
            workletCaptureRef.current?.closeGate({ advanceWatermark: false, clearRing: false });
            setInterimText("");
            setActiveDictateEngine("batch");
          } else if (nextStatus === "idle") {
            // Transient drop (backoff retry) or 60s idle hangup: keep streaming eligible for lazy reconnect.
            streamingGateOpenRef.current = false;
            streamingGateRequestedRef.current = null;
            streamingPendingReopenRef.current = null;
            workletCaptureRef.current?.closeGate({ advanceWatermark: false, clearRing: false });
            setInterimText("");
          } else if (nextStatus === "connected") {
            if (prefsRef.current.dictateEngine === "streaming" && !streamingFallbackRef.current) {
              setActiveDictateEngine("streaming");
            }
          }
        },
      },
      transcribeFallbackWav: (wav, signal) => transcribeWavBlob(wav, signal),
    });
    streamingAdapterRef.current = adapter;
    return adapter;
  }, [transcribeWavBlob]);

  // Finger contact near the phone mic reads as loud audio, so touches and scrolls pause barge-in.
  const gestureRef = useRef<GestureHoldState>({ touching: false, lastGestureAt: null });

  const handleAmbientLiveIdleSleep = useCallback(() => {
    clearAmbientFollowUpWindow();
    if (!activeSessionRef.current || pausedAwayRef.current || prefsRef.current.mode !== "live") return;
    playEarcon("sleep");
    if (isAmbientLiveActive()) {
      beginAmbientLiveStandbyRef.current();
    } else {
      setVoiceState("listening");
    }
  }, [clearAmbientFollowUpWindow, isAmbientLiveActive, playEarcon, setVoiceState]);

  const setSessionVerbosity = useCallback((verbosity: VoiceVerbosityPref) => {
    const normalized = normalizeVoiceVerbosityPref(verbosity);
    const tid = activeThreadIdRef.current;
    if (normalized === "auto") {
      if (tid && sessionVerbosityByThreadRef.current[tid]) {
        const nextMap = { ...sessionVerbosityByThreadRef.current };
        delete nextMap[tid];
        sessionVerbosityByThreadRef.current = nextMap;
        setSessionVerbosityByThread(nextMap);
      }
      if (prefsRef.current.verbosity !== "auto") {
        updatePrefsRef.current({ verbosity: "auto" });
      }
    } else if (tid) {
      const nextMap = { ...sessionVerbosityByThreadRef.current, [tid]: normalized };
      sessionVerbosityByThreadRef.current = nextMap;
      setSessionVerbosityByThread(nextMap);
    } else {
      updatePrefsRef.current({ verbosity: normalized });
    }
    setDeferredWakeFlushNonce((n) => n + 1);
  }, []);

  const applyVoiceOutputCommandPatch = useCallback(
    (patch: VoiceOutputCommandPatch) => {
      const { verbosity, ...rest } = patch;
      if (verbosity !== undefined) {
        setSessionVerbosity(verbosity);
      }
      if (Object.keys(rest).length > 0) {
        updatePrefsRef.current(rest);
      }
    },
    [setSessionVerbosity],
  );

  // Live Speech-to-Speech controller (Mode B) — completely idle unless prefs.mode === "live".
  const liveVoice = useLiveVoice({
    activeThreadId,
    voiceThreadIdRef,
    agentName,
    assistantMessages,
    isChatActive,
    pendingDecisionsCount,
    cadence: prefs.cadence,
    liveEngine: prefs.liveEngine,
    screenShareFps: prefs.screenShareFps,
    liveSensitivity: prefs.liveSensitivity,
    voiceBargeIn: prefs.voiceBargeIn,
    ambientMode: prefs.ambientMode,
    ambientWakeWord: prefs.ambientWakeWord,
    voiceOverride: prefs.voiceOverride,
    speechRate: prefs.speechRate,
    tonePreset: prefs.tonePreset,
    verbosity: effectiveVerbosity,
    isOrchestratorThread,
    lastSummarizedMessageId,
    customStyleNote: prefs.customStyleNote,
    outputVolume: prefs.outputVolume,
    earconsEnabled: prefs.earcons,
    onSubmitMessage,
    onUpdatePrefs: (patch) => updatePrefsRef.current(patch),
    onSetSessionVerbosity: setSessionVerbosity,
    onVoiceToast: showVoiceToast,
    onStopGeneration,
    onSendChatMessage,
    onRefreshDecisions,
    hasWorkspaceFiles,
    onWorkspaceUiAction,
    onStateChange: setVoiceState,
    onCaptionChange: setCaption,
    onErrorChange: setError,
    onHeardSpeechChange: setHeardSpeechState,
    onAmbientIdleSleep: handleAmbientLiveIdleSleep,
    inputAnalyserRef,
    outputAnalyserRef,
    gestureHoldRef: gestureRef,
    debugBus,
    connectWebRtc: liveConnectWebRtc,
    gatedHangupMs: liveGatedHangupMs,
    idleHangupMs: liveIdleHangupMs,
    ambientIdleHangupMs: liveAmbientIdleHangupMs,
    attentionSpeechSettleMs: liveAttentionSpeechSettleMs,
    attentionTurnSettleMs: liveAttentionTurnSettleMs,
    attentionWakeFloorMs: liveAttentionWakeFloorMs,
    attentionOrchestratorCooldownMs: liveAttentionOrchestratorCooldownMs,
  });
  const liveVoiceRef = useRef(liveVoice);
  liveVoiceRef.current = liveVoice;

  const ensureStreamingConnected = useCallback(async (): Promise<boolean> => {
    if (prefsRef.current.mode === "live") return false;
    if (!canUseStreaming()) {
      syncActiveEngineUi();
      return false;
    }
    const threadId = voiceThreadIdRef.current ?? activeThreadIdRef.current;
    if (!threadId) return false;
    const adapter = getOrCreateStreamingAdapter();
    const ok = await adapter.ensureConnected(threadId);
    if (!ok && adapter.getStatus() === "fallback") {
      streamingFallbackRef.current = true;
      syncActiveEngineUi();
    }
    return ok;
  }, [canUseStreaming, getOrCreateStreamingAdapter, syncActiveEngineUi]);

  const enqueueStreamingClear = useCallback(() => {
    streamingDrainChainRef.current = streamingDrainChainRef.current
      .then(() => {
        streamingAdapterRef.current?.discardUncommitted();
      })
      .catch(() => {});
  }, []);

  const openStreamingGate = useCallback((preRollMs: number) => {
    if (!canUseStreaming()) return;
    const worklet = workletCaptureRef.current;
    if (!worklet?.delayTrack) return;

    const req = { openedAt: Date.now(), preRollMs };
    streamingGateRequestedRef.current = req;

    if (streamingDrainingRef.current) {
      streamingPendingReopenRef.current = req;
      return;
    }
    if (streamingGateOpenRef.current) return;

    const adapter = getOrCreateStreamingAdapter();
    const attachAndOpen = async (wasConnected: boolean) => {
      if (!wasConnected) {
        const ok = await ensureStreamingConnected();
        if (!ok) return;
      }
      if (
        !activeSessionRef.current ||
        pausedAwayRef.current ||
        mutedRef.current ||
        draftPausedRef.current ||
        stateRef.current !== "listening" ||
        streamingGateRequestedRef.current !== req
      ) {
        return;
      }
      const curWorklet = workletCaptureRef.current;
      if (!curWorklet?.delayTrack) return;
      if (streamingDrainingRef.current) {
        streamingPendingReopenRef.current = req;
        return;
      }
      if (streamingGateOpenRef.current) return;

      // Minor #2: if lazy reconnect exceeded the worklet ring's pre-roll budget, keep gate closed so
      // this utterance runs cleanly on M1's full-length local WAV with zero clipped opening syllables.
      const budgetMs = Math.max(0, curWorklet.ringCapacityMs - STREAMING_RECONNECT_SAFETY_MARGIN_MS);
      if (!wasConnected && req.preRollMs + (Date.now() - req.openedAt) > budgetMs) {
        return;
      }

      // Minor #4: attach outbound WebRTC track (replaceTrack) BEFORE opening the worklet delay-line gate.
      const attachedOk = await adapter.openAudioGate(curWorklet.delayTrack);
      if (!attachedOk) return;
      if (
        !activeSessionRef.current ||
        pausedAwayRef.current ||
        mutedRef.current ||
        draftPausedRef.current ||
        stateRef.current !== "listening" ||
        streamingGateRequestedRef.current !== req
      ) {
        void adapter.closeAudioGate();
        return;
      }
      if (streamingDrainingRef.current) {
        streamingPendingReopenRef.current = req;
        return;
      }
      if (streamingGateOpenRef.current) return;

      const adjustedPreRoll = Math.min(budgetMs, req.preRollMs + (Date.now() - req.openedAt));
      streamingGateOpenRef.current = true;
      curWorklet.openGate(adjustedPreRoll);
    };

    void attachAndOpen(adapter.isConnected());
  }, [canUseStreaming, ensureStreamingConnected, getOrCreateStreamingAdapter]);

  const closeStreamingGate = useCallback((opts?: { clearBuffer?: boolean; advanceWatermark?: boolean; clearRing?: boolean }) => {
    streamingGateRequestedRef.current = null;
    streamingPendingReopenRef.current = null;
    streamingGateOpenRef.current = false;
    workletCaptureRef.current?.closeGate({
      advanceWatermark: opts?.advanceWatermark,
      clearRing: opts?.clearRing,
    });
    if (opts?.clearBuffer) {
      streamingAdapterRef.current?.resetTurn({ clearBuffer: true });
      setInterimText("");
    }
    void streamingAdapterRef.current?.closeAudioGate();
  }, []);

  const resetDraft = useCallback(() => {
    draftGenRef.current += 1;
    for (const controller of segmentControllersRef.current.values()) {
      controller.abort();
    }
    segmentControllersRef.current.clear();
    segmentPromisesRef.current.clear();
    segmentErrorsRef.current.clear();
    ambientSlotMetaRef.current.clear();
    ambientRawSlotTextsRef.current.clear();
    utteranceSpeechStartedAtRef.current = null;
    ambientTurnLatchedRef.current = false;
    ambientBareWakeInTurnRef.current = false;
    ambientDroppedInTurnRef.current = false;
    bargeInArmedSpeechStopRef.current = false;
    setAmbientTurnLatched(false);
    streamingAdapterRef.current?.resetTurn({ clearBuffer: false });
    draftStateRef.current = createVoiceDraftState();
    draftPausedRef.current = false;
    setDraftPaused(false);
    setDraftText("");
    setInterimText("");
    setTranscribingDraft(false);
    setAmbientDictateCheckingWake(false);
  }, []);

  const stopRecorder = useCallback((mode: boolean | ActiveRecorderStopMode, opts?: { keepWorkletUtterance?: boolean }) => {
    const stopMode: ActiveRecorderStopMode =
      typeof mode === "boolean" ? (mode ? "discard" : "submit") : mode;

    const workletListener = activeWorkletListenerRef.current;
    activeWorkletListenerRef.current = null;
    if (workletListener) {
      workletListener.stopVad();
    }
    if (workletCaptureRef.current) {
      if (stopMode === "discard") {
        // Drop unsent active utterance chunks while keeping the continuous pre-roll ring buffer warm.
        // A mid-turn steer keeps the utterance the Ambient wake watch is still recording.
        if (!opts?.keepWorkletUtterance) {
          workletCaptureRef.current.capture.discardUtterance({ clearRing: false });
        }
        // Never cancel an active drain from stopRecorder — the drain chain owns closing the gate cleanly (M1).
        if (!streamingDrainingRef.current) {
          closeStreamingGate({ clearBuffer: false, advanceWatermark: false, clearRing: false });
        }
      }
    }

    const handle = activeRecorderRef.current;
    activeRecorderRef.current = null;
    if (handle) {
      handle.stopVad();
      handle.stopMode = stopMode;
      if (handle.recorder.state !== "inactive") {
        try { handle.recorder.stop(); } catch { /* already stopped */ }
      }
    }
    lastVoicedAtRef.current = null;
    speechCandidateRef.current = false;
    setHeardSpeechState(false);
    scheduleDeferredWakeReeval();
  }, [closeStreamingGate, scheduleDeferredWakeReeval, setHeardSpeechState]);

  const stopActivePlayback = useCallback(() => {
    endRecentTts();
    const src = activeSourceRef.current;
    activeSourceRef.current = null;
    if (src) {
      src.onended = null;
      try { src.stop(); } catch { /* already stopped */ }
      try { src.disconnect(); } catch { /* noop */ }
    }
    const htmlAudio = activeHtmlAudioRef.current;
    activeHtmlAudioRef.current = null;
    if (htmlAudio) {
      htmlAudio.audio.onended = null;
      htmlAudio.audio.onerror = null;
      htmlAudio.audio.pause();
      URL.revokeObjectURL(htmlAudio.url);
    }
    dspPlayerRef.current?.stopCurrent();
  }, [endRecentTts]);

  const cancelThinkingAck = useCallback((opts?: { stopAudio?: boolean }) => {
    if (thinkingAckTimerRef.current) clearTimeout(thinkingAckTimerRef.current);
    thinkingAckTimerRef.current = null;
    if (thinkingAckAbortRef.current) {
      thinkingAckAbortRef.current.abort();
      thinkingAckAbortRef.current = null;
    }
    if (opts?.stopAudio && thinkingAckPlayingRef.current) {
      thinkingAckPlayingRef.current = false;
      stopActivePlayback();
    }
  }, [stopActivePlayback]);

  const restoreLiveGateAfterReadAloud = useCallback(() => {
    if (!readAloudGatedLiveRef.current) return;
    readAloudGatedLiveRef.current = false;
    if (
      activeSessionRef.current &&
      prefsRef.current.mode === "live" &&
      !pausedAwayRef.current &&
      !mutedRef.current
    ) {
      liveVoiceRef.current.setGated(false, "readAloud");
    }
  }, []);

  const resetPullState = useCallback((nextThreadId: string | null) => {
    pullStateThreadIdRef.current = nextThreadId;
    lastSummarizedMessageIdRef.current = null;
    setLastSummarizedMessageId(null);
    summarizedTextByIdRef.current.clear();
    lastRundownMessagesRef.current = [];
    lastRundownMessagesAtRef.current = null;
    lastPullOfferAtRef.current = null;
  }, []);

  const clearSpeechQueue = useCallback(() => {
    clearReplyGuardTimer();
    cancelThinkingAck({ stopAudio: true });
    if (summarizeAbortRef.current) {
      summarizeAbortRef.current.abort();
      summarizeAbortRef.current = null;
    }
    summarizingRef.current = false;
    dictateWakeMetaRef.current = null;
    if (readAloudMessageIdRef.current !== null) {
      readAloudMessageIdRef.current = null;
      setReadingMessageId(null);
    }
    restoreLiveGateAfterReadAloud();
    ttsGenRef.current += 1;
    ttsFailedGenRef.current = null;
    for (const item of ttsQueueRef.current) {
      item.controller.abort();
    }
    ttsQueueRef.current = [];
    ttsPlayingRef.current = false;
    awaitingReplyRef.current = false;
    turnWasUserInitiatedRef.current = false;
    replyTrackerRef.current = null;
    sawPostArmOutputRef.current = false;
    streamDoneRef.current = false;
    stopActivePlayback();
  }, [cancelThinkingAck, clearReplyGuardTimer, restoreLiveGateAfterReadAloud, stopActivePlayback]);

  // Refs for circular callbacks between listening, playback, thinking ack, and barge-in
  const beginListeningRef = useRef<(opts?: BeginListeningOptions) => void>(() => {});
  const pumpTtsQueueRef = useRef<() => void>(() => {});
  const playResolvedAudioRef = useRef<(decoded: { buffer: AudioBuffer | null; blob: Blob }, gen: number) => Promise<void>>(async () => {});
  const bargeInRef = useRef<(opts?: { skipStopGeneration?: boolean; preRollMs?: number; armUtteranceImmediately?: boolean }) => void>(() => {});
  const syncReplyGuardRef = useRef<() => void>(() => {});
  const handleMaxSegmentFlushRef = useRef<() => void>(() => {});
  const sessionGenRef = useRef(0);

  const teardownDictateTransports = useCallback(() => {
    closeStreamingGate({ clearBuffer: true, clearRing: true });
    void streamingAdapterRef.current?.disconnect();
    streamingAdapterRef.current = null;
    streamingFallbackRef.current = false;
    streamingDrainingRef.current = false;
    stopRecorder("discard");
    resetDraft();
    transcribeAbortRef.current?.abort();
    transcribeAbortRef.current = null;
    clearSpeechQueue();
    dspPlayerRef.current?.dispose();
    dspPlayerRef.current = null;
    workletCaptureRef.current?.dispose();
    workletCaptureRef.current = null;
    if (outputAnalyserRef.current) {
      try { outputAnalyserRef.current.disconnect(); } catch { /* noop */ }
      outputAnalyserRef.current = null;
    }
    listeningBaselineRef.current = null;
    suppressAutoWakeUntilIdleRef.current = false;
  }, [clearSpeechQueue, closeStreamingGate, resetDraft, stopRecorder]);

  const stopAmbientLiveStandby = useCallback((opts?: { abortInFlight?: boolean }) => {
    ambientLiveStandbyActiveRef.current = false;
    if (opts?.abortInFlight !== false) {
      for (const controller of ambientLiveStandbyControllersRef.current) {
        controller.abort();
      }
      ambientLiveStandbyControllersRef.current.clear();
      ambientLivePendingPostConnectTextsRef.current = [];
      ambientLiveWakeMinSeqRef.current = 0;
      setAmbientLiveCheckingWake(false);
    }
    stopRecorder("discard");
    workletCaptureRef.current?.setPaused(true);
  }, [stopRecorder]);

  const ensureWorkletCaptureAttached = useCallback(async (
    allowInLive: boolean,
    opts?: { paused?: boolean },
  ): Promise<AttachedWorkletCapture | null> => {
    if (workletCaptureRef.current) return workletCaptureRef.current;
    const gen = sessionGenRef.current;
    const ctx = audioCtxRef.current;
    const sourceNode = micSourceRef.current;
    if (!ctx || ctx.state === "closed" || !sourceNode) return null;
    const attached = await attachWorkletCapture({
      audioCtx: ctx,
      sourceNode,
      captureOptions: {
        onMaxSegmentReached: () => {
          handleMaxSegmentFlushRef.current();
        },
      },
    });
    if (
      gen !== sessionGenRef.current ||
      !activeSessionRef.current ||
      (!allowInLive && prefsRef.current.mode === "live")
    ) {
      attached?.dispose();
      return null;
    }
    if (opts?.paused) {
      attached?.setPaused(true);
    }
    workletCaptureRef.current = attached;
    return attached;
  }, []);

  const handleAmbientLiveStandbyClipRef = useRef<(clip: Blob) => Promise<void>>(async () => {});

  const connectLiveFromAmbientStandby = useCallback(async (opts?: { initialUserText?: string; wakeClipSeq?: number }): Promise<boolean> => {
    if (
      !activeSessionRef.current ||
      pausedAwayRef.current ||
      mutedRef.current ||
      prefsRef.current.mode !== "live"
    ) {
      return false;
    }
    if (ambientLiveConnectingRef.current || liveVoiceRef.current.isConnected()) {
      return true;
    }
    const threadId = voiceThreadIdRef.current ?? activeThreadIdRef.current;
    const stream = streamRef.current;
    if (!threadId || !stream) return false;

    const hasInitialCommand = Boolean(opts?.initialUserText?.trim());
    // Record wake cutoff sequence so any older in-flight pre-wake chatter clip resolving late is discarded.
    ambientLiveWakeMinSeqRef.current = opts?.wakeClipSeq ?? ambientStandbyClipSeqRef.current;
    ambientLiveConnectingRef.current = true;
    ambientLivePendingPostConnectTextsRef.current = [];
    // M2: on bare wake ("Hey Flint"), keep local capture hot during the 1-2s Live connect so follow-up speech is buffered and forwarded instead of dropped.
    if (hasInitialCommand) {
      stopAmbientLiveStandby({ abortInFlight: false });
    }
    debugBus.emit({
      kind: "standby",
      code: "wake_reconnect",
      label: "Reconnecting Live from standby",
      detail: hasInitialCommand ? "with command" : "bare wake",
    });
    let ok = false;
    try {
      ok = await liveVoiceRef.current.connect({
        threadId,
        stream,
        audioCtx: audioCtxRef.current,
        muted: false,
        initialUserText: opts?.initialUserText,
        preserveWatermarks: true,
      });
    } finally {
      ambientLiveConnectingRef.current = false;
    }

    if (ok) {
      // Flush any in-progress worklet audio captured during a bare-wake connect before pausing local standby capture.
      let trailingClip: Blob | null = null;
      if (!hasInitialCommand && workletCaptureRef.current) {
        const cap = workletCaptureRef.current.capture;
        if (cap.isCapturing || heardSpeechRef.current) {
          trailingClip = cap.takeSegment({
            trimSilence: true,
            keepIfSilent: false,
            includeRingFallback: false,
            keepCapturing: false,
          });
        }
      }
      stopAmbientLiveStandby({ abortInFlight: false });
      const buffered = ambientLivePendingPostConnectTextsRef.current.splice(0).join(" ").trim();
      if (buffered && liveVoiceRef.current.isConnected() && !pausedAwayRef.current && !mutedRef.current) {
        debugBus.emit({
          kind: "standby",
          code: "wake_buffered_forward",
          label: "Forwarded buffered wake speech",
          text: buffered,
        });
        liveVoiceRef.current.sendUserText(buffered);
      }
      if (trailingClip && trailingClip.size > 0 && liveVoiceRef.current.isConnected() && !pausedAwayRef.current && !mutedRef.current) {
        void handleAmbientLiveStandbyClipRef.current(trailingClip);
      }
      return true;
    }

    ambientLivePendingPostConnectTextsRef.current = [];
    if (
      activeSessionRef.current &&
      !pausedAwayRef.current &&
      !mutedRef.current &&
      isAmbientLiveActive()
    ) {
      clearAmbientFollowUpWindow();
      beginAmbientLiveStandbyRef.current({ preserveError: true });
    }
    return false;
  }, [clearAmbientFollowUpWindow, debugBus, isAmbientLiveActive, stopAmbientLiveStandby]);

  const handleAmbientLiveStandbyClip = useCallback(async (clip: Blob) => {
    const canProcess =
      activeSessionRef.current &&
      !pausedAwayRef.current &&
      !mutedRef.current &&
      clip.size > 0 &&
      (ambientLiveStandbyActiveRef.current || ambientLiveConnectingRef.current || liveVoiceRef.current.isConnected());
    if (!canProcess) {
      return;
    }

    const clipSeq = ++ambientStandbyClipSeqRef.current;
    const turnId = `standby-${clipSeq}`;
    const isStandbyWakeCheck =
      ambientLiveStandbyActiveRef.current &&
      !ambientLiveConnectingRef.current &&
      !liveVoiceRef.current.isConnected();
    const sentPrompt =
      isStandbyWakeCheck && isAmbientGatingActive()
        ? buildWakeTranscribePrompt(getActiveAmbientWakePhrase())
        : undefined;
    const controller = new AbortController();
    ambientLiveStandbyControllersRef.current.add(controller);
    if (isStandbyWakeCheck) {
      setAmbientLiveCheckingWake(true);
    }
    const transcribeStartPerf = perfNow();
    debugBus.emit({
      kind: "standby",
      code: "standby_transcribe",
      label: "Standby transcribe",
      turnId,
      perfMs: transcribeStartPerf,
      counters: { standbyTranscribeCalls: 1 },
    });
    try {
      const text = await transcribeWavBlob(clip, controller.signal, { wakePrompt: isStandbyWakeCheck });
      if (
        controller.signal.aborted ||
        !activeSessionRef.current ||
        pausedAwayRef.current ||
        mutedRef.current
      ) {
        return;
      }
      const donePerf = perfNow();
      const transcribeMs = Math.max(0, Math.round(donePerf - transcribeStartPerf));
      debugBus.emit({
        kind: "latency",
        code: "transcribe_done",
        label: "Standby transcribe done",
        turnId,
        latencyMs: transcribeMs,
        perfMs: donePerf,
      });
      const trimmed = text.trim();
      if (!trimmed) {
        dictateSpeechStoppedPerfRef.current = null;
        return;
      }
      if (sentPrompt && isTranscribePromptEcho(trimmed, sentPrompt)) {
        dictateSpeechStoppedPerfRef.current = null;
        debugBus.emit({
          kind: "verdict",
          code: "echo",
          label: "Prompt echo ignored",
          text: trimmed,
          turnId,
          latencyMs: transcribeMs,
          redactable: true,
          counters: { droppedTurns: 1 },
        });
        return;
      }

      const wakePhrase = getActiveAmbientWakePhrase();
      const wake = wakePhrase ? matchWakeWord(trimmed, wakePhrase) : { matched: false, bareWake: false, strippedText: "" };

      // M2: If a clip finishes while wake-connect is in flight, buffer it ONLY if it started after the wake cutoff.
      if (ambientLiveConnectingRef.current) {
        if (clipSeq <= ambientLiveWakeMinSeqRef.current) return;
        const clean = wake.matched ? wake.strippedText : trimmed;
        if (clean) {
          debugBus.emit({
            kind: "standby",
            code: "wake_buffered_forward",
            label: "Buffered post-wake clip",
            text: clean,
            turnId,
          });
          ambientLivePendingPostConnectTextsRef.current.push(clean);
        }
        return;
      }

      // M2: If Live connected while this clip was transcribing, forward ONLY post-wake clips (never stale pre-wake chatter).
      if (liveVoiceRef.current.isConnected()) {
        if (clipSeq <= ambientLiveWakeMinSeqRef.current) return;
        const clean = wake.matched ? wake.strippedText : trimmed;
        if (clean) {
          debugBus.emit({
            kind: "standby",
            code: "wake_buffered_forward",
            label: "Forwarded post-wake clip",
            text: clean,
            turnId,
          });
          liveVoiceRef.current.sendUserText(clean);
        }
        return;
      }

      if (!ambientLiveStandbyActiveRef.current) return;
      if (!wake.matched) {
        // Silently discard unaddressed room chatter in Ambient Live Standby.
        dictateSpeechStoppedPerfRef.current = null;
        debugBus.emit({
          kind: "verdict",
          code: "no_wake_word",
          label: "No wake word",
          text: trimmed,
          turnId,
          latencyMs: transcribeMs,
          redactable: true,
          counters: { droppedTurns: 1 },
        });
        return;
      }
      if (wake.bareWake) {
        dictateSpeechStoppedPerfRef.current = null;
      }
      debugBus.emit({
        kind: "verdict",
        code: wake.bareWake ? "bare_wake" : "wake_match",
        label: wake.bareWake ? "Bare wake word" : "Wake word matched",
        text: trimmed,
        turnId,
        latencyMs: transcribeMs,
        counters: {
          wakeMatches: 1,
          ...(wake.bareWake ? {} : { acceptedTurns: 1 }),
        },
      });
      void connectLiveFromAmbientStandby({
        initialUserText: wake.bareWake ? undefined : wake.strippedText,
        wakeClipSeq: clipSeq,
      });
    } catch (err) {
      dictateSpeechStoppedPerfRef.current = null;
      const isAbort =
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === "AbortError") ||
        (err instanceof Error && err.name === "AbortError");
      if (!isAbort) {
        const msg = err instanceof Error ? err.message : String(err || "Transcription failed");
        debugBus.emit({
          kind: "standby",
          code: "standby_error",
          label: "Standby transcribe error",
          detail: msg.slice(0, 80),
          turnId,
        });
      }
      // Ignore transient/aborted standby transcription errors without breaking standby.
    } finally {
      ambientLiveStandbyControllersRef.current.delete(controller);
      setAmbientLiveCheckingWake(
        ambientLiveStandbyActiveRef.current &&
          !ambientLiveConnectingRef.current &&
          !liveVoiceRef.current.isConnected() &&
          ambientLiveStandbyControllersRef.current.size > 0,
      );
    }
  }, [connectLiveFromAmbientStandby, debugBus, getActiveAmbientWakePhrase, isAmbientGatingActive, transcribeWavBlob]);

  handleAmbientLiveStandbyClipRef.current = handleAmbientLiveStandbyClip;

  const beginAmbientLiveStandby = useCallback((opts?: { preserveError?: boolean }) => {
    if (
      !activeSessionRef.current ||
      pausedAwayRef.current ||
      !isAmbientLiveActive() ||
      liveVoiceRef.current.isConnected() ||
      ambientLiveConnectingRef.current
    ) {
      return;
    }
    stopRecorder("discard");
    ambientLiveStandbyActiveRef.current = true;
    if (!opts?.preserveError) {
      setError(null);
    }
    setVoiceState("listening");

    if (mutedRef.current) {
      workletCaptureRef.current?.setPaused(true);
      setCaption("Tap the mic button to resume");
      return;
    }

    const stream = streamRef.current;
    if (!stream || stream.getAudioTracks().every((t) => t.readyState === "ended")) {
      setError("Microphone disconnected.");
      return;
    }

    setCaption("");

    // Primary path: continuous local AudioWorklet 1.5s pre-roll ring buffer + local RMS VAD -> batch /api/transcribe.
    const attachedWorklet = workletCaptureRef.current;
    if (attachedWorklet) {
      const capture = attachedWorklet.capture;
      attachedWorklet.setPaused(false);

      let localVadState = createVadState(Date.now());
      speechCandidateRef.current = false;
      setHeardSpeechState(false);

      let localVadTimer: ReturnType<typeof setInterval> | null = null;
      const listener: ActiveWorkletListener = {
        stopVad: () => {
          if (localVadTimer) clearInterval(localVadTimer);
          localVadTimer = null;
        },
      };
      activeWorkletListenerRef.current = listener;

      const analyser = inputAnalyserRef.current;
      const buf = analyser ? new Uint8Array(analyser.fftSize) : null;
      localVadTimer = setInterval(() => {
        if (
          activeWorkletListenerRef.current !== listener ||
          !activeSessionRef.current ||
          pausedAwayRef.current ||
          mutedRef.current ||
          !ambientLiveStandbyActiveRef.current ||
          liveVoiceRef.current.isConnected()
        ) {
          return;
        }
        const nowTick = Date.now();
        const analyserRms = analyser && buf ? computeRms(analyser, buf) : 0;
        const rms = Math.max(analyserRms, capture.getLatestRms());
        // M2: Never split Live standby clips on short chunk pauses — wait for full end-of-utterance silenceCommitMs.
        const vadConfig = resolveVadConfig(prefsRef.current, { chunkPauseMs: null });
        debugBus.setGauges({
          micRms: analyserRms,
          vadEffectiveRms: rms,
          vadThreshold: vadConfig.speechThreshold,
        });
        const res = stepVad(localVadState, rms, nowTick, vadConfig);
        localVadState = res.next;
        speechCandidateRef.current = res.next.speechStartedAt !== null;

        if (res.next.speechStartedAt === null && !res.next.speechDetected && capture.isCapturing) {
          capture.discardUtterance({ clearRing: false });
        }
        if (res.next.speechStartedAt !== null && !capture.isCapturing) {
          capture.beginUtterance({ preRollMs: DEFAULT_PRE_ROLL_MS });
        }
        if (res.next.speechDetected && !heardSpeechRef.current) {
          setHeardSpeechState(true);
        }

        if (res.shouldCommit) {
          const stoppedPerf = perfNow();
          dictateSpeechStoppedPerfRef.current = stoppedPerf;
          debugBus.emit({
            kind: "latency",
            code: "speech_stopped",
            label: "Speech stopped",
            perfMs: stoppedPerf,
          });
          const clip = capture.takeSegment({
            trimSilence: true,
            keepIfSilent: false,
            includeRingFallback: true,
            keepCapturing: false,
          });
          localVadState = createVadState(nowTick);
          speechCandidateRef.current = false;
          setHeardSpeechState(false);
          if (clip && clip.size > 0) {
            void handleAmbientLiveStandbyClip(clip);
          }
          return;
        }

        if (res.shouldRollover && !res.next.speechDetected) {
          capture.discardUtterance({ clearRing: false });
        }
      }, VAD_POLL_MS);
      return;
    }

    // Fallback path: MediaRecorder when AudioWorklet is unavailable (older browsers, jsdom).
    if (typeof MediaRecorder === "undefined") return;
    const mimeType = pickRecorderMimeType((t) => MediaRecorder.isTypeSupported(t));
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, {
        ...(mimeType ? { mimeType } : {}),
        audioBitsPerSecond: AUDIO_BITS_PER_SECOND,
      });
    } catch {
      return;
    }

    let localVadTimer: ReturnType<typeof setInterval> | null = null;
    const handle: ActiveRecorderHandle = {
      recorder,
      stopMode: "submit",
      stopVad: () => {
        if (localVadTimer) clearInterval(localVadTimer);
        localVadTimer = null;
      },
    };
    const chunks: Blob[] = [];
    activeRecorderRef.current = handle;

    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };
    recorder.onstop = () => {
      handle.stopVad();
      if (activeRecorderRef.current === handle) {
        activeRecorderRef.current = null;
        speechCandidateRef.current = false;
        setHeardSpeechState(false);
      }
      if (
        handle.stopMode === "discard" ||
        !activeSessionRef.current ||
        pausedAwayRef.current ||
        mutedRef.current ||
        !ambientLiveStandbyActiveRef.current
      ) {
        return;
      }
      const clip = new Blob(chunks, { type: recorder.mimeType || mimeType || chunks[0]?.type || "" });
      if (clip.size > 0) {
        void handleAmbientLiveStandbyClip(clip);
      }
      if (
        activeSessionRef.current &&
        !pausedAwayRef.current &&
        !mutedRef.current &&
        ambientLiveStandbyActiveRef.current &&
        !ambientLiveConnectingRef.current &&
        !liveVoiceRef.current.isConnected()
      ) {
        beginAmbientLiveStandbyRef.current({ preserveError: true });
      }
    };

    try {
      if (mimeType && mimeType.includes("mp4")) {
        recorder.start();
      } else {
        recorder.start(250);
      }
    } catch {
      if (activeRecorderRef.current === handle) activeRecorderRef.current = null;
      return;
    }

    let localVadState = createVadState(Date.now());
    speechCandidateRef.current = false;
    setHeardSpeechState(false);

    const analyser = inputAnalyserRef.current;
    if (analyser) {
      const buf = new Uint8Array(analyser.fftSize);
      localVadTimer = setInterval(() => {
        if (
          activeRecorderRef.current !== handle ||
          !activeSessionRef.current ||
          pausedAwayRef.current ||
          mutedRef.current ||
          !ambientLiveStandbyActiveRef.current
        ) {
          return;
        }
        const rms = computeRms(analyser, buf);
        const vadConfig = resolveVadConfig(prefsRef.current, { enforceMaxTurnInManual: true });
        debugBus.setGauges({
          micRms: rms,
          vadEffectiveRms: rms,
          vadThreshold: vadConfig.speechThreshold,
        });
        const res = stepVad(localVadState, rms, Date.now(), vadConfig);
        localVadState = res.next;
        speechCandidateRef.current = res.next.speechStartedAt !== null;
        if (res.next.speechStartedAt !== null && utteranceSpeechStartedAtRef.current === null) {
          utteranceSpeechStartedAtRef.current = res.next.speechStartedAt;
        } else if (res.next.speechStartedAt === null && !res.next.speechDetected) {
          utteranceSpeechStartedAtRef.current = null;
        }
        if (res.next.speechDetected && !heardSpeechRef.current) setHeardSpeechState(true);
        if (res.shouldCommit && recorder.state === "recording") {
          const stoppedPerf = perfNow();
          dictateSpeechStoppedPerfRef.current = stoppedPerf;
          debugBus.emit({
            kind: "latency",
            code: "speech_stopped",
            label: "Speech stopped",
            perfMs: stoppedPerf,
          });
          handle.stopVad();
          handle.stopMode = "submit";
          recorder.stop();
        } else if (res.shouldRollover && recorder.state === "recording") {
          handle.stopVad();
          handle.stopMode = "discard";
          recorder.stop();
          beginAmbientLiveStandbyRef.current({ preserveError: true });
        }
      }, VAD_POLL_MS);
    }
  }, [debugBus, handleAmbientLiveStandbyClip, isAmbientLiveActive, setHeardSpeechState, setVoiceState, stopRecorder]);

  beginAmbientLiveStandbyRef.current = beginAmbientLiveStandby;

  const activateLiveOnCurrentSession = useCallback(async (opts?: { enterStandby?: boolean }) => {
    if (!activeSessionRef.current || pausedAwayRef.current) return;
    if (isAmbientLiveActive()) {
      const attached = await ensureWorkletCaptureAttached(true, { paused: !opts?.enterStandby });
      if (!activeSessionRef.current || pausedAwayRef.current || !isAmbientLiveActive()) return;
      if (opts?.enterStandby || mutedRef.current) {
        if (mutedRef.current) {
          attached?.setPaused(true);
          liveVoiceRef.current.seedWatermarks();
          setCaption("Tap the mic button to resume");
          setVoiceState("listening");
          return;
        }
        liveVoiceRef.current.seedWatermarks();
        beginAmbientLiveStandby();
        return;
      }
      attached?.setPaused(true);
      const threadId = voiceThreadIdRef.current ?? activeThreadIdRef.current;
      const stream = streamRef.current;
      if (!threadId || !stream) return;
      const ok = await liveVoiceRef.current.connect({
        threadId,
        stream,
        audioCtx: audioCtxRef.current,
        muted: false,
      });
      if (
        !ok &&
        activeSessionRef.current &&
        !pausedAwayRef.current &&
        !mutedRef.current &&
        isAmbientLiveActive()
      ) {
        liveVoiceRef.current.seedWatermarks();
        beginAmbientLiveStandby({ preserveError: true });
      }
      return;
    }
    const threadId = voiceThreadIdRef.current ?? activeThreadIdRef.current;
    const stream = streamRef.current;
    if (!threadId || !stream) return;
    await liveVoiceRef.current.connect({
      threadId,
      stream,
      audioCtx: audioCtxRef.current,
      muted: mutedRef.current,
    });
  }, [beginAmbientLiveStandby, ensureWorkletCaptureAttached, isAmbientLiveActive, setVoiceState]);

  const activateDictateOnCurrentSession = useCallback(async (opts?: { openAmbientFollowUp?: boolean }) => {
    if (!activeSessionRef.current || pausedAwayRef.current) return;
    const gen = sessionGenRef.current;
    const ctx = audioCtxRef.current;
    const sourceNode = micSourceRef.current;
    if (ctx && ctx.state !== "closed") {
      setupOutputBus(ctx, true);
      if (sourceNode && !workletCaptureRef.current) {
        const attached = await attachWorkletCapture({
          audioCtx: ctx,
          sourceNode,
          captureOptions: {
            onMaxSegmentReached: () => {
              handleMaxSegmentFlushRef.current();
            },
          },
        });
        if (gen !== sessionGenRef.current || !activeSessionRef.current || prefsRef.current.mode === "live") {
          attached?.dispose();
          return;
        }
        workletCaptureRef.current = attached;
      }
    }
    syncActiveEngineUi();
    setCaption("");
    void loadVoiceConfig();
    if (
      opts?.openAmbientFollowUp &&
      isAmbientDictateActive() &&
      !mutedRef.current &&
      !pausedAwayRef.current &&
      !draftPausedRef.current &&
      !blockedRef.current?.dialogUp
    ) {
      openAmbientFollowUpWindow();
    }
    beginListeningRef.current({ playEarcon: true });
  }, [isAmbientDictateActive, loadVoiceConfig, openAmbientFollowUpWindow, setupOutputBus, syncActiveEngineUi]);

  const updatePrefs = useCallback((patch: Partial<VoicePrefs>) => {
    const prevMode = prefsRef.current.mode;
    const prevEngine = prefsRef.current.dictateEngine;
    const prevAmbientGating = isAmbientGatingActive();
    const sanitizedPatch: Partial<VoicePrefs> = { ...patch };
    if (patch.liveEngine !== undefined) {
      sanitizedPatch.liveEngine = normalizeVoiceLiveEngine(patch.liveEngine);
    }
    if (patch.screenShareFps !== undefined) {
      sanitizedPatch.screenShareFps = normalizeScreenShareFps(patch.screenShareFps);
    }
    if (patch.ambientWakeWord !== undefined) {
      sanitizedPatch.ambientWakeWord = patch.ambientWakeWord.trim().slice(0, 32);
    }
    if (patch.voiceOverride !== undefined) {
      sanitizedPatch.voiceOverride = normalizeTtsVoiceOverride(patch.voiceOverride);
    }
    if (patch.speechRate !== undefined) {
      sanitizedPatch.speechRate = clampVoiceSpeechRate(patch.speechRate);
    }
    if (patch.tonePreset !== undefined) {
      sanitizedPatch.tonePreset = normalizeVoiceTonePreset(patch.tonePreset);
    }
    if (patch.verbosity !== undefined) {
      sanitizedPatch.verbosity = normalizeVoiceVerbosityPref(patch.verbosity);
      const tid = activeThreadIdRef.current;
      if (tid && sessionVerbosityByThreadRef.current[tid]) {
        const nextMap = { ...sessionVerbosityByThreadRef.current };
        delete nextMap[tid];
        sessionVerbosityByThreadRef.current = nextMap;
        setSessionVerbosityByThread(nextMap);
      }
      setDeferredWakeFlushNonce((n) => n + 1);
    }
    if (patch.customStyleNote !== undefined) {
      sanitizedPatch.customStyleNote = sanitizeVoiceCustomStyleNote(patch.customStyleNote);
    }
    if (patch.outputVolume !== undefined) {
      sanitizedPatch.outputVolume = clampVoiceOutputVolume(patch.outputVolume);
    }
    const next: VoicePrefs = { ...prefsRef.current, ...sanitizedPatch };
    prefsRef.current = next;
    if (sanitizedPatch.outputVolume !== undefined) {
      if (outputGainRef.current) {
        outputGainRef.current.gain.value = next.outputVolume;
      }
      if (activeHtmlAudioRef.current) {
        activeHtmlAudioRef.current.audio.volume = next.outputVolume;
      }
    }
    const nextAmbientGating = isAmbientGatingActive();
    try {
      if (typeof window !== "undefined") {
        window.localStorage.setItem(VOICE_PREFS_STORAGE_KEY, JSON.stringify(next));
      }
    } catch {
      // Ignore storage quota / privacy mode errors.
    }
    if (next.responseStyle !== "conversational") {
      cancelThinkingAck({ stopAudio: false });
    }
    if (patch.mode !== undefined && patch.mode !== prevMode && activeSessionRef.current) {
      const wasAwakeInPrevMode =
        !pausedAwayRef.current &&
        !mutedRef.current &&
        (prevMode === "live"
          ? liveVoiceRef.current.isConnected()
          : !prevAmbientGating ||
            isAmbientFollowUpActive() ||
            ambientTurnLatchedRef.current ||
            stateRef.current === "thinking" ||
            stateRef.current === "speaking");
      setError(null);
      clearAmbientFollowUpWindow();
      stopAmbientLiveStandby();
      if (next.mode === "live") {
        // Pin 2: tear down Dictate STT/Worklet/TTS completely before connecting Live (or entering Ambient Standby).
        teardownDictateTransports();
        if (!pausedAwayRef.current) {
          void activateLiveOnCurrentSession({ enterStandby: !wasAwakeInPrevMode });
        }
      } else {
        // Pin 2: tear down Live WebRTC + keepalive DELETE before restoring Dictate.
        liveVoiceRef.current.disconnect({ keepalive: true });
        if (!pausedAwayRef.current) {
          void activateDictateOnCurrentSession({ openAmbientFollowUp: wasAwakeInPrevMode });
        }
      }
    } else if (next.mode === "live" && activeSessionRef.current) {
      if (prevAmbientGating !== nextAmbientGating) {
        clearAmbientFollowUpWindow();
        if (nextAmbientGating) {
          if (!pausedAwayRef.current && !liveVoiceRef.current.isConnected()) {
            void activateLiveOnCurrentSession({ enterStandby: true });
          } else if (!pausedAwayRef.current && liveVoiceRef.current.isConnected()) {
            void ensureWorkletCaptureAttached(true, { paused: true });
          }
        } else {
          stopAmbientLiveStandby();
          workletCaptureRef.current?.dispose();
          workletCaptureRef.current = null;
          if (!pausedAwayRef.current && !liveVoiceRef.current.isConnected() && !mutedRef.current) {
            void activateLiveOnCurrentSession();
          }
        }
      }
      if (patch.cadence !== undefined || patch.liveSensitivity !== undefined) {
        liveVoiceRef.current.updateSessionConfig(next.cadence, next.liveSensitivity);
      }
      if (
        sanitizedPatch.liveEngine !== undefined &&
        sanitizedPatch.liveEngine !== liveVoiceRef.current.activeLiveEngine &&
        !pausedAwayRef.current &&
        liveVoiceRef.current.isConnected()
      ) {
        const threadId = voiceThreadIdRef.current ?? activeThreadIdRef.current;
        const stream = streamRef.current;
        if (threadId && stream) {
          void liveVoiceRef.current.connect({
            threadId,
            stream,
            audioCtx: audioCtxRef.current,
            muted: mutedRef.current,
            preserveWatermarks: true,
            engineOverride: sanitizedPatch.liveEngine,
          });
        }
      }
    } else if (next.mode !== "live") {
      if (prevAmbientGating !== nextAmbientGating) {
        clearAmbientFollowUpWindow();
        ambientTurnLatchedRef.current = false;
        setAmbientTurnLatched(false);
        if (nextAmbientGating) {
          closeStreamingGate({ clearBuffer: true });
          void streamingAdapterRef.current?.disconnect();
          streamingAdapterRef.current = null;
          setActiveDictateEngine("batch");
        } else {
          streamingFallbackRef.current = false;
          syncActiveEngineUi();
          if (
            activeSessionRef.current &&
            !pausedAwayRef.current &&
            !mutedRef.current &&
            !draftPausedRef.current &&
            stateRef.current === "listening" &&
            next.dictateEngine === "streaming"
          ) {
            void ensureStreamingConnected();
          }
        }
      } else if (patch.dictateEngine !== undefined && patch.dictateEngine !== prevEngine) {
        if (next.dictateEngine === "batch") {
          closeStreamingGate({ clearBuffer: true });
          void streamingAdapterRef.current?.disconnect();
          streamingAdapterRef.current = null;
          setActiveDictateEngine("batch");
        } else {
          streamingFallbackRef.current = false;
          syncActiveEngineUi();
          if (
            activeSessionRef.current &&
            !pausedAwayRef.current &&
            !mutedRef.current &&
            !draftPausedRef.current &&
            stateRef.current === "listening"
          ) {
            void ensureStreamingConnected();
          }
        }
      }
    }
    setPrefs(next);
  }, [
    activateDictateOnCurrentSession,
    activateLiveOnCurrentSession,
    cancelThinkingAck,
    clearAmbientFollowUpWindow,
    closeStreamingGate,
    ensureStreamingConnected,
    ensureWorkletCaptureAttached,
    isAmbientFollowUpActive,
    isAmbientGatingActive,
    stopAmbientLiveStandby,
    syncActiveEngineUi,
    teardownDictateTransports,
  ]);
  updatePrefsRef.current = updatePrefs;

  const finishAwaitingReplyAndListen = useCallback(() => {
    const wasUserInitiated = turnWasUserInitiatedRef.current;
    turnWasUserInitiatedRef.current = false;
    awaitingReplyRef.current = false;
    replyTrackerRef.current = null;
    streamDoneRef.current = false;
    lastDictateSpeechStoppedAtRef.current = null;
    setCaption("");
    if (wasUserInitiated && isAmbientDictateActive() && !mutedRef.current) {
      openAmbientFollowUpWindow();
    }
    beginListeningRef.current();
    if (deferredDictateIdsRef.current.length > 0) {
      setDeferredWakeFlushNonce((n) => n + 1);
    }
  }, [isAmbientDictateActive, openAmbientFollowUpWindow]);

  const scheduleThinkingAck = useCallback((armedGen: number) => {
    cancelThinkingAck({ stopAudio: false });
    if (
      !activeSessionRef.current ||
      pausedAwayRef.current ||
      prefsRef.current.mode === "live" ||
      prefsRef.current.responseStyle !== "conversational" ||
      blockedRef.current?.dialogUp
    ) {
      return;
    }
    const shouldAbortAck = () =>
      !activeSessionRef.current ||
      pausedAwayRef.current ||
      prefsRef.current.responseStyle !== "conversational" ||
      ttsGenRef.current !== armedGen ||
      !awaitingReplyRef.current ||
      stateRef.current !== "thinking" ||
      Boolean(blockedRef.current?.dialogUp) ||
      sawPostArmOutputRef.current ||
      ttsQueueRef.current.length > 0 ||
      ttsPlayingRef.current ||
      streamDoneRef.current;

    thinkingAckTimerRef.current = setTimeout(() => {
      thinkingAckTimerRef.current = null;
      if (shouldAbortAck()) return;

      const phrase = pickThinkingAckPhrase(thinkingAckSeqRef.current);
      thinkingAckSeqRef.current += 1;

      void (async () => {
        const activeVoice = prefsRef.current.voiceOverride;
        const activeRate = clampVoiceSpeechRate(prefsRef.current.speechRate);
        const activeTone = prefsRef.current.tonePreset;
        const activeNote = prefsRef.current.customStyleNote;
        const cacheKey = `${agentIdRef.current ?? "default"}:${activeVoice ?? "auto"}:${activeRate}:${activeTone}:${activeNote}:${phrase}`;
        let decoded = thinkingAckCacheRef.current.get(cacheKey) ?? null;

        if (!decoded) {
          const controller = new AbortController();
          thinkingAckAbortRef.current = controller;
          try {
            const res = await fetch("/api/voice/speak", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                text: phrase,
                ...(agentIdRef.current ? { agentId: agentIdRef.current } : {}),
                ...(activeVoice ? { voiceOverride: activeVoice } : {}),
                ...(activeTone !== "default" ? { tonePreset: activeTone } : {}),
                ...(activeRate !== 1.0 ? { speechRate: activeRate } : {}),
                ...(activeNote ? { customStyleNote: activeNote } : {}),
              }),
              signal: controller.signal,
            });
            if (!res.ok) return;
            const blob = await res.blob();
            if (controller.signal.aborted || shouldAbortAck()) return;

            let buffer: AudioBuffer | null = null;
            const ctx = audioCtxRef.current;
            if (ctx && ctx.state !== "closed") {
              try {
                const arr = await blob.arrayBuffer();
                if (controller.signal.aborted || shouldAbortAck()) return;
                buffer = await ctx.decodeAudioData(arr.slice(0));
              } catch {
                buffer = null;
              }
            }
            decoded = { buffer, blob };
            if (thinkingAckCacheRef.current.size >= MAX_THINKING_ACK_CACHE) {
              const firstKey = thinkingAckCacheRef.current.keys().next().value;
              if (firstKey !== undefined) thinkingAckCacheRef.current.delete(firstKey);
            }
            thinkingAckCacheRef.current.set(cacheKey, decoded);
          } catch {
            // Thinking acknowledgment is best-effort; never latch TTS failure or surface an error.
            return;
          } finally {
            if (thinkingAckAbortRef.current === controller) {
              thinkingAckAbortRef.current = null;
            }
          }
        }

        if (!decoded || shouldAbortAck()) return;

        thinkingAckPlayingRef.current = true;
        clearReplyGuardTimer();
        setVoiceState("speaking");
        setCaption(phrase);
        startRecentTts(phrase);
        try {
          await playResolvedAudioRef.current(decoded, armedGen);
        } finally {
          endRecentTts(phrase);
          if (ttsGenRef.current === armedGen) {
            thinkingAckPlayingRef.current = false;
          }
        }

        if (!activeSessionRef.current || pausedAwayRef.current || ttsGenRef.current !== armedGen) return;

        if (blockedRef.current?.dialogUp) {
          setVoiceState("blocked");
          setCaption(formatBlockedCaption(blockedRef.current));
          return;
        }
        if (ttsQueueRef.current.length > 0 && shouldQueueTtsForGen(armedGen, ttsFailedGenRef.current)) {
          pumpTtsQueueRef.current();
          return;
        }
        if (awaitingReplyRef.current && streamDoneRef.current) {
          finishAwaitingReplyAndListen();
          return;
        }
        if (awaitingReplyRef.current && stateRef.current === "speaking") {
          setVoiceState("thinking");
          setCaption("");
          syncReplyGuardRef.current();
        }
      })();
    }, THINKING_ACK_DELAY_MS);
  }, [cancelThinkingAck, clearReplyGuardTimer, endRecentTts, finishAwaitingReplyAndListen, setVoiceState, startRecentTts]);

  const syncReplyGuard = useCallback(() => {
    if (!activeSessionRef.current || !awaitingReplyRef.current || submitInFlightRef.current) {
      clearReplyGuardTimer();
      return;
    }
    const armedGen = ttsGenRef.current;
    const delay = computeReplyGuardDelayMs({
      isWorkspaceSession: isWorkspaceSessionRef.current,
      sawTurnStart: Boolean(replyTrackerRef.current?.sawTurnStart),
      isChatActive: isChatActiveRef.current,
      isTurnPending: isTurnPendingRef.current,
      isBlocked: Boolean(blockedRef.current?.dialogUp),
      isThinkingAckPlaying: thinkingAckPlayingRef.current,
    });
    if (delay === null) {
      clearReplyGuardTimer();
      return;
    }
    const key = `${armedGen}:${delay}`;
    if (replyGuardKeyRef.current === key && replyGuardTimerRef.current) return;
    clearReplyGuardTimer();
    replyGuardKeyRef.current = key;
    replyGuardTimerRef.current = setTimeout(() => {
      replyGuardTimerRef.current = null;
      replyGuardKeyRef.current = null;
      if (
        activeSessionRef.current &&
        awaitingReplyRef.current &&
        ttsGenRef.current === armedGen &&
        !replyTrackerRef.current?.sawTurnStart &&
        !isChatActiveRef.current &&
        !blockedRef.current?.dialogUp &&
        !thinkingAckPlayingRef.current
      ) {
        awaitingReplyRef.current = false;
        turnWasUserInitiatedRef.current = false;
        replyTrackerRef.current = null;
        setCaption("");
        beginListeningRef.current();
      }
    }, delay);
  }, [clearReplyGuardTimer]);

  syncReplyGuardRef.current = syncReplyGuard;

  const cancelSpeech = useCallback(() => {
    if (!activeSessionRef.current || pausedAwayRef.current) return;
    if (prefsRef.current.mode === "live") {
      liveVoiceRef.current.bargeIn();
      return;
    }
    const shouldSuppress = isWorkspaceSessionRef.current && (isChatActiveRef.current || isTurnPendingRef.current);
    const wasSpeakingOrQueued =
      stateRef.current === "speaking" ||
      (stateRef.current === "thinking" &&
        !isChatActiveRef.current &&
        !isTurnPendingRef.current &&
        !submitInFlightRef.current &&
        !committingDraftRef.current);
    clearSpeechQueue();
    if (shouldSuppress) {
      suppressAutoWakeUntilIdleRef.current = true;
      prevIsChatActiveRef.current = isChatActiveRef.current;
    }
    if (wasSpeakingOrQueued) {
      if (blockedRef.current?.dialogUp) {
        setVoiceState("blocked");
        setCaption(formatBlockedCaption(blockedRef.current));
      } else if (isChatActiveRef.current) {
        setCaption("");
        setVoiceState("thinking");
      } else {
        setCaption("");
        beginListeningRef.current();
      }
    }
  }, [clearSpeechQueue, setVoiceState]);

  const armForReply = useCallback((opts?: { deferGuard?: boolean; spokenTurn?: boolean; keepWorkletUtterance?: boolean }) => {
    if (!activeSessionRef.current || pausedAwayRef.current || prefsRef.current.mode === "live") return;
    // Cancel any active listening clip and prior TTS audio before the new reply streams.
    stopRecorder(true, { keepWorkletUtterance: opts?.keepWorkletUtterance });
    if (!committingDraftRef.current) resetDraft();
    transcribeAbortRef.current?.abort();
    transcribeAbortRef.current = null;
    clearSpeechQueue();

    suppressAutoWakeUntilIdleRef.current = false;
    listeningBaselineRef.current = null;
    replyTrackerRef.current = createReplyTracker(assistantMessagesRef.current, {
      sawTurnStart: isChatActiveRef.current,
    });
    streamDoneRef.current = false;
    awaitingReplyRef.current = true;
    turnWasUserInitiatedRef.current = Boolean(opts?.spokenTurn);
    setError(null);
    setVoiceState("thinking");

    if (opts?.spokenTurn) {
      scheduleThinkingAck(ttsGenRef.current);
    }

    if (!opts?.deferGuard) {
      syncReplyGuard();
    }
  }, [clearSpeechQueue, resetDraft, scheduleThinkingAck, setVoiceState, stopRecorder, syncReplyGuard]);

  const armForNudge = useCallback((opts?: { deferGuard?: boolean; spokenTurn?: boolean; keepWorkletUtterance?: boolean }) => {
    if (!activeSessionRef.current || pausedAwayRef.current || prefsRef.current.mode === "live") return;
    stopRecorder(true, { keepWorkletUtterance: opts?.keepWorkletUtterance });
    if (!committingDraftRef.current) resetDraft();
    transcribeAbortRef.current?.abort();
    transcribeAbortRef.current = null;
    clearSpeechQueue();

    suppressAutoWakeUntilIdleRef.current = false;
    listeningBaselineRef.current = null;
    replyTrackerRef.current = createNudgeReplyTracker(assistantMessagesRef.current, {
      isChatActive: isChatActiveRef.current,
      tailIsAssistant: tailIsAssistantRef.current,
    });
    streamDoneRef.current = false;
    awaitingReplyRef.current = true;
    turnWasUserInitiatedRef.current = Boolean(opts?.spokenTurn);
    setError(null);
    setVoiceState("thinking");

    if (opts?.spokenTurn) {
      scheduleThinkingAck(ttsGenRef.current);
    }

    if (!opts?.deferGuard) {
      syncReplyGuard();
    }
  }, [clearSpeechQueue, resetDraft, scheduleThinkingAck, setVoiceState, stopRecorder, syncReplyGuard]);

  const fetchTtsAudio = useCallback(async (item: TtsQueueItem): Promise<{ buffer: AudioBuffer | null; blob: Blob } | null> => {
    try {
      const activeVoice = prefsRef.current.voiceOverride;
      const activeRate = clampVoiceSpeechRate(prefsRef.current.speechRate);
      const activeTone = prefsRef.current.tonePreset;
      const activeNote = prefsRef.current.customStyleNote;
      const res = await fetch("/api/voice/speak", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: item.text,
          ...(agentIdRef.current ? { agentId: agentIdRef.current } : {}),
          ...(activeVoice ? { voiceOverride: activeVoice } : {}),
          ...(activeTone !== "default" ? { tonePreset: activeTone } : {}),
          ...(activeRate !== 1.0 ? { speechRate: activeRate } : {}),
          ...(activeNote ? { customStyleNote: activeNote } : {}),
        }),
        signal: item.controller.signal,
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error || `Voice synthesis failed (HTTP ${res.status})`);
      }
      const blob = await res.blob();
      if (item.controller.signal.aborted || item.gen !== ttsGenRef.current) return null;

      let buffer: AudioBuffer | null = null;
      const ctx = audioCtxRef.current;
      if (ctx && ctx.state !== "closed") {
        try {
          const arr = await blob.arrayBuffer();
          if (item.controller.signal.aborted || item.gen !== ttsGenRef.current) return null;
          buffer = await ctx.decodeAudioData(arr.slice(0));
        } catch {
          buffer = null;
        }
      }
      return { buffer, blob };
    } catch (err) {
      if (item.controller.signal.aborted || item.gen !== ttsGenRef.current) return null;
      // Latch failure for this reply generation so later streamed sentences don't spam failing fetches.
      ttsFailedGenRef.current = item.gen;
      playEarcon("error");
      setError(err instanceof Error ? err.message : "Voice synthesis failed.");
      return null;
    }
  }, [playEarcon]);

  const playResolvedAudio = useCallback(async (
    decoded: { buffer: AudioBuffer | null; blob: Blob },
    gen: number,
  ): Promise<void> => {
    const canPlay = () => activeSessionRef.current || readAloudMessageIdRef.current !== null;
    if (gen !== ttsGenRef.current || !canPlay()) return;
    const ctx = audioCtxRef.current;
    const outAnalyser = outputAnalyserRef.current;
    const speechRate = clampVoiceSpeechRate(prefsRef.current.speechRate);
    const outputVolume = clampVoiceOutputVolume(prefsRef.current.outputVolume);
    if (dictateSpeechStoppedPerfRef.current !== null) {
      const nowPerf = perfNow();
      debugBus.emit({
        kind: "latency",
        code: "tts_first_audio",
        label: "TTS first audio",
        latencyMs: Math.max(0, Math.round(nowPerf - dictateSpeechStoppedPerfRef.current)),
        perfMs: nowPerf,
      });
      dictateSpeechStoppedPerfRef.current = null;
    }

    let activePreset = getActiveCustomPreset();
    if (!activePreset && parseVoicePresetId(prefsRef.current.voiceOverride) && voiceConfigPromiseRef.current) {
      let timeoutId: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          voiceConfigPromiseRef.current,
          new Promise<void>((resolve) => {
            timeoutId = setTimeout(resolve, 400);
          }),
        ]);
      } finally {
        if (timeoutId !== null) clearTimeout(timeoutId);
      }
      if (gen !== ttsGenRef.current || !canPlay()) return;
      activePreset = getActiveCustomPreset();
    }
    const activeDsp = activePreset && hasActiveDsp(activePreset.dsp) ? activePreset.dsp! : null;
    if (activeDsp && ctx && ctx.state !== "closed" && outAnalyser) {
      if (outputGainRef.current) {
        outputGainRef.current.gain.value = outputVolume;
      }
      if (!dspPlayerRef.current) {
        dspPlayerRef.current = new VoiceDspPlayer();
      }
      const dspPlayed = await dspPlayerRef.current.playClip({
        ctx,
        destination: outAnalyser,
        decoded,
        dsp: activeDsp,
        userSpeechRate: speechRate,
        isCanceled: () => gen !== ttsGenRef.current || !canPlay(),
      });
      if (dspPlayed) return;
      // Graceful fallback to unprocessed playback if DSP chain initialization failed.
    }

    const playViaWebAudio = async (rate: number): Promise<void> => {
      const dest: AudioNode | null = outAnalyser ?? outputGainRef.current ?? ctx?.destination ?? null;
      if (!decoded.buffer || !ctx || ctx.state === "closed" || !dest) return;
      if (ctx.state === "suspended") {
        await ctx.resume().catch(() => {});
      }
      if (gen !== ttsGenRef.current || !canPlay()) return;
      if (outputGainRef.current) {
        outputGainRef.current.gain.value = outputVolume;
      }
      await new Promise<void>((resolve) => {
        const source = ctx.createBufferSource();
        source.buffer = decoded.buffer;
        if (rate !== 1.0 && source.playbackRate && typeof source.playbackRate.value === "number") {
          source.playbackRate.value = rate;
        }
        source.connect(dest);
        activeSourceRef.current = source;
        source.onended = () => {
          if (activeSourceRef.current === source) activeSourceRef.current = null;
          try { source.disconnect(); } catch { /* noop */ }
          resolve();
        };
        try {
          source.start(0);
        } catch {
          if (activeSourceRef.current === source) activeSourceRef.current = null;
          resolve();
        }
      });
    };

    // Use pitch-preserving HTMLAudioElement when speechRate !== 1.0 so speed shifts don't alter voice pitch.
    const preferHtmlForPitch = speechRate !== 1.0 && typeof Audio !== "undefined" && typeof URL.createObjectURL === "function";
    const webAudioDest: AudioNode | null = outAnalyser ?? outputGainRef.current ?? ctx?.destination ?? null;
    if (!preferHtmlForPitch && decoded.buffer && ctx && ctx.state !== "closed" && webAudioDest) {
      await playViaWebAudio(1.0);
      return;
    }

    if (typeof Audio === "undefined" || typeof URL.createObjectURL !== "function") {
      if (decoded.buffer && ctx && ctx.state !== "closed" && webAudioDest) {
        await playViaWebAudio(speechRate);
      }
      return;
    }

    // HTMLAudioElement path (used for pitch-preserving speechRate !== 1.0 or decodeAudioData fallback).
    // If play() rejects (e.g. iOS Safari NotAllowedError after async fetch), fall back to the unlocked Web Audio bus.
    const url = URL.createObjectURL(decoded.blob);
    const htmlSucceeded = await new Promise<boolean>((resolve) => {
      let settled = false;
      const audio = new Audio(url) as HTMLAudioElement & {
        preservesPitch?: boolean;
        mozPreservesPitch?: boolean;
        webkitPreservesPitch?: boolean;
      };
      audio.preservesPitch = true;
      audio.mozPreservesPitch = true;
      audio.webkitPreservesPitch = true;
      audio.playbackRate = speechRate;
      audio.volume = outputVolume;
      activeHtmlAudioRef.current = { audio, url };
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (activeHtmlAudioRef.current?.audio === audio) activeHtmlAudioRef.current = null;
        URL.revokeObjectURL(url);
        resolve(ok);
      };
      audio.onended = () => finish(true);
      audio.onerror = () => finish(false);
      void Promise.resolve(audio.play()).catch(() => finish(false));
    });

    if (
      !htmlSucceeded &&
      gen === ttsGenRef.current &&
      canPlay() &&
      decoded.buffer &&
      ctx &&
      ctx.state !== "closed" &&
      outAnalyser
    ) {
      await playViaWebAudio(speechRate);
    }
  }, [debugBus, getActiveCustomPreset]);

  const pumpTtsQueue = useCallback(() => {
    const canPlay = () => activeSessionRef.current || readAloudMessageIdRef.current !== null;
    if (!canPlay()) return;

    if (!shouldQueueTtsForGen(ttsGenRef.current, ttsFailedGenRef.current)) {
      for (const rest of ttsQueueRef.current) rest.controller.abort();
      ttsQueueRef.current = [];
    } else {
      // Kick off up to MAX_TTS_PREFETCH concurrent synthesis requests so consecutive sentences are gapless.
      let inFlight = 0;
      for (const item of ttsQueueRef.current) {
        if (item.audioPromise) {
          inFlight += 1;
        } else if (inFlight < MAX_TTS_PREFETCH) {
          item.audioPromise = fetchTtsAudio(item);
          inFlight += 1;
        }
      }
    }

    if (ttsPlayingRef.current || thinkingAckPlayingRef.current) return;
    const next = ttsQueueRef.current[0];
    if (!next) {
      if (readAloudMessageIdRef.current !== null) {
        readAloudMessageIdRef.current = null;
        setReadingMessageId(null);
        restoreLiveGateAfterReadAloud();
      }
      if (!activeSessionRef.current) return;
      if (blockedRef.current?.dialogUp) {
        setVoiceState("blocked");
        setCaption(formatBlockedCaption(blockedRef.current));
        return;
      }
      if (awaitingReplyRef.current && streamDoneRef.current && !summarizingRef.current) {
        if (activeSessionRef.current) {
          finishAwaitingReplyAndListen();
        }
      }
      return;
    }

    ttsPlayingRef.current = true;
    const gen = next.gen;
    void (async () => {
      try {
        while (canPlay() && gen === ttsGenRef.current) {
          const item = ttsQueueRef.current[0];
          if (!item || item.gen !== gen) break;

          // Ensure prefetch stays full while we play the head item.
          if (shouldQueueTtsForGen(gen, ttsFailedGenRef.current)) {
            let activeFetches = 0;
            for (const queued of ttsQueueRef.current) {
              if (queued.audioPromise) {
                activeFetches += 1;
              } else if (activeFetches < MAX_TTS_PREFETCH) {
                queued.audioPromise = fetchTtsAudio(queued);
                activeFetches += 1;
              }
            }
          }

          const audio = await item.audioPromise;
          if (!canPlay() || gen !== ttsGenRef.current) break;

          // Pop head item right before playback so barge-in sees remaining queued items.
          if (ttsQueueRef.current[0] === item) ttsQueueRef.current.shift();

          if (audio) {
            if (activeSessionRef.current) {
              setVoiceState("speaking");
              setCaption(item.text);
            }
            startRecentTts(item.text);
            try {
              await playResolvedAudio(audio, gen);
            } finally {
              endRecentTts(item.text);
            }
          } else {
            // Stop remaining chunks for this failed turn rather than spamming failed requests.
            ttsFailedGenRef.current = gen;
            for (const rest of ttsQueueRef.current) rest.controller.abort();
            ttsQueueRef.current = [];
            break;
          }
        }
      } finally {
        if (gen === ttsGenRef.current) {
          ttsPlayingRef.current = false;
          if (canPlay() && ttsQueueRef.current.length > 0 && shouldQueueTtsForGen(gen, ttsFailedGenRef.current)) {
            pumpTtsQueue();
          } else {
            const wasReadAloud = readAloudMessageIdRef.current !== null;
            if (wasReadAloud) {
              readAloudMessageIdRef.current = null;
              setReadingMessageId(null);
              restoreLiveGateAfterReadAloud();
            }
            if (!activeSessionRef.current) {
              // Standalone Read Aloud completed while Voice Mode is idle.
            } else if (blockedRef.current?.dialogUp) {
              setVoiceState("blocked");
              setCaption(formatBlockedCaption(blockedRef.current));
            } else if (awaitingReplyRef.current && streamDoneRef.current && !summarizingRef.current) {
              finishAwaitingReplyAndListen();
            } else if (awaitingReplyRef.current && stateRef.current === "speaking") {
              // Interim bubble finished speaking while the harness is still running tools — return to thinking until the next update arrives.
              setVoiceState("thinking");
              setCaption("");
            } else if (!awaitingReplyRef.current && (stateRef.current === "speaking" || wasReadAloud)) {
              setCaption("");
              if (prefsRef.current.mode === "dictate" && !pausedAwayRef.current) {
                beginListeningRef.current();
              }
            }
          }
        }
      }
    })();
  }, [endRecentTts, fetchTtsAudio, finishAwaitingReplyAndListen, playResolvedAudio, restoreLiveGateAfterReadAloud, setVoiceState, startRecentTts]);

  playResolvedAudioRef.current = playResolvedAudio;
  pumpTtsQueueRef.current = pumpTtsQueue;

  const enqueueSpeechChunks = useCallback((chunks: string[]) => {
    const isStandaloneReadAloud = !activeSessionRef.current && readAloudMessageIdRef.current !== null;
    if ((!activeSessionRef.current && !isStandaloneReadAloud) || (activeSessionRef.current && pausedAwayRef.current) || chunks.length === 0) return;
    const gen = ttsGenRef.current;
    if (!shouldQueueTtsForGen(gen, ttsFailedGenRef.current)) return;
    // Real reply chunks arrived: cancel pending ack timer and abort any in-flight ack fetch (let an already-playing short ack finish cleanly).
    cancelThinkingAck({ stopAudio: false });
    for (const text of chunks) {
      ttsQueueRef.current.push({
        id: ++ttsSeqRef.current,
        text,
        gen,
        controller: new AbortController(),
        audioPromise: null,
      });
    }
    pumpTtsQueue();
  }, [cancelThinkingAck, pumpTtsQueue]);

  const stopReadAloud = useCallback(() => {
    if (readAloudMessageIdRef.current === null) return;
    const shouldResumeDictate =
      activeSessionRef.current &&
      prefsRef.current.mode === "dictate" &&
      !pausedAwayRef.current &&
      !awaitingReplyRef.current;
    clearSpeechQueue();
    if (shouldResumeDictate) {
      setCaption("");
      beginListeningRef.current();
    }
  }, [clearSpeechQueue]);

  const readMessageAloud = useCallback((messageId: string, rawText: string) => {
    if (readAloudMessageIdRef.current === messageId) {
      stopReadAloud();
      return;
    }
    const { chunks } = extractSpeakableChunks(rawText, 0, { flush: true });
    if (chunks.length === 0) {
      showVoiceToast("Nothing speakable in that message");
      return;
    }
    const shouldGateLive =
      activeSessionRef.current &&
      prefsRef.current.mode === "live" &&
      !pausedAwayRef.current &&
      !mutedRef.current;
    if (activeSessionRef.current && prefsRef.current.mode === "live") {
      liveVoiceRef.current.bargeIn();
    }
    if (activeSessionRef.current && prefsRef.current.mode === "dictate") {
      stopRecorder("discard");
    }
    clearSpeechQueue();
    if (shouldGateLive) {
      // Gate Live input with dedicated "readAloud" reason so Read Aloud > 60s never trips muted hangup.
      readAloudGatedLiveRef.current = true;
      liveVoiceRef.current.setGated(true, "readAloud");
    }
    if ((!audioCtxRef.current || audioCtxRef.current.state === "closed") && typeof AudioContext !== "undefined") {
      try {
        const ctx = new AudioContext();
        audioCtxRef.current = ctx;
        setupOutputBus(ctx, true);
      } catch {
        // Fall back cleanly to HTMLAudioElement playback inside playResolvedAudio.
      }
    }
    readAloudMessageIdRef.current = messageId;
    setReadingMessageId(messageId);
    enqueueSpeechChunks(chunks);
  }, [clearSpeechQueue, enqueueSpeechChunks, setupOutputBus, showVoiceToast, stopReadAloud, stopRecorder]);

  // Stop standalone Read Aloud cleanly when switching threads, and keep pull state strictly thread-scoped.
  const effectivePullThreadId = voiceThreadId ?? activeThreadId;
  useEffect(() => {
    if (pullStateThreadIdRef.current !== effectivePullThreadId) {
      resetPullState(effectivePullThreadId);
    }
  }, [effectivePullThreadId, resetPullState]);

  useEffect(() => {
    if (!activeSessionRef.current && readAloudMessageIdRef.current !== null) {
      clearSpeechQueue();
    }
  }, [activeThreadId, clearSpeechQueue]);

  const flushAmbientDictateSlots = useCallback(() => {
    const rawMap = ambientRawSlotTextsRef.current;
    let changed = false;
    for (const slot of draftStateRef.current.slots) {
      if (slot.done) continue;
      const entry = rawMap.get(slot.id);
      if (!entry) break;
      rawMap.delete(slot.id);
      const meta = ambientSlotMetaRef.current.get(slot.id);
      ambientSlotMetaRef.current.delete(slot.id);
      changed = true;

      let resolvedText = entry.text;
      let playChunk = Boolean(entry.text && entry.playChunkEarcon);

      if (
        isAmbientDictateActive() &&
        !mutedRef.current &&
        !ambientTurnLatchedRef.current
      ) {
        // M1: Check follow-up window against slot reservation time, and latch the turn when accepted via follow-up so later chunks survive window expiry.
        const wasInFollowUp = Boolean(
          meta?.inFollowUp ||
          (meta && ambientFollowUpUntilRef.current > 0 && meta.reservedAtMs <= ambientFollowUpUntilRef.current) ||
          isAmbientFollowUpActive(),
        );
        if (wasInFollowUp) {
          if (entry.text) {
            ambientTurnLatchedRef.current = true;
            setAmbientTurnLatched(true);
          }
        } else {
          const wakePhrase = getActiveAmbientWakePhrase();
          const wake = wakePhrase ? matchWakeWord(entry.text, wakePhrase) : { matched: false, bareWake: false, strippedText: "" };
          if (!wake.matched) {
            resolvedText = "";
            playChunk = false;
            ambientDroppedInTurnRef.current = true;
            dictateSpeechStoppedPerfRef.current = null;
            if (entry.text.trim()) {
              debugBus.emit({
                kind: "verdict",
                code: "no_wake_word",
                label: "No wake word",
                text: entry.text,
                turnId: `slot-${slot.id}`,
                redactable: true,
                counters: { droppedTurns: 1 },
              });
            }
          } else if (wake.bareWake) {
            resolvedText = "";
            playChunk = false;
            ambientBareWakeInTurnRef.current = true;
            dictateSpeechStoppedPerfRef.current = null;
            debugBus.emit({
              kind: "verdict",
              code: "bare_wake",
              label: "Bare wake word",
              text: entry.text,
              turnId: `slot-${slot.id}`,
              counters: { wakeMatches: 1 },
            });
            openAmbientFollowUpWindow({ playEarcon: true });
          } else {
            ambientTurnLatchedRef.current = true;
            setAmbientTurnLatched(true);
            resolvedText = wake.strippedText;
            playChunk = Boolean(wake.strippedText && entry.playChunkEarcon);
            debugBus.emit({
              kind: "verdict",
              code: "wake_match",
              label: "Wake word matched",
              text: entry.text,
              turnId: `slot-${slot.id}`,
              counters: { wakeMatches: 1 },
            });
          }
        }
      }

      draftStateRef.current = resolveDraftSlot(draftStateRef.current, slot.id, resolvedText);
      if (playChunk) {
        playEarcon("chunk");
      }
    }
    if (changed) {
      syncDraftUi();
    }
  }, [debugBus, getActiveAmbientWakePhrase, isAmbientDictateActive, isAmbientFollowUpActive, openAmbientFollowUpWindow, playEarcon, syncDraftUi]);

  const transcribeSegmentInBackground = useCallback((
    clip: Blob,
    opts?: { playChunkEarcon?: boolean; attachAbortRef?: boolean; speechStartedAtMs?: number },
  ): Promise<void> => {
    if (!activeSessionRef.current || pausedAwayRef.current || clip.size === 0) {
      return Promise.resolve();
    }

    const gen = draftGenRef.current;
    const { next, slotId } = reserveDraftSlot(draftStateRef.current);
    draftStateRef.current = next;
    const nowMs = Date.now();
    const candidateStart = opts?.speechStartedAtMs ?? utteranceSpeechStartedAtRef.current;
    const reservedAtMs = candidateStart !== null && candidateStart !== undefined ? Math.min(nowMs, candidateStart) : nowMs;
    utteranceSpeechStartedAtRef.current = null;
    ambientSlotMetaRef.current.set(slotId, {
      reservedAtMs,
      inFollowUp: ambientFollowUpUntilRef.current > 0 && reservedAtMs <= ambientFollowUpUntilRef.current,
    });
    syncDraftUi();

    const controller = new AbortController();
    segmentControllersRef.current.set(slotId, controller);
    if (opts?.attachAbortRef) {
      transcribeAbortRef.current = controller;
    }

    const run = (async () => {
      const turnId = `slot-${slotId}`;
      const slotMeta = ambientSlotMetaRef.current.get(slotId);
      const isStandbyCheck =
        isAmbientDictateActive() &&
        !ambientTurnLatchedRef.current &&
        !isAmbientFollowUpActive() &&
        !slotMeta?.inFollowUp;
      const sentPrompt = isStandbyCheck ? buildWakeTranscribePrompt(getActiveAmbientWakePhrase()) : undefined;
      const transcribeStartPerf = perfNow();
      if (isStandbyCheck) {
        debugBus.emit({
          kind: "standby",
          code: "standby_transcribe",
          label: "Standby transcribe",
          turnId,
          perfMs: transcribeStartPerf,
          counters: { standbyTranscribeCalls: 1 },
        });
      }
      try {
        const text = await transcribeWavBlob(clip, controller.signal, { wakePrompt: isStandbyCheck });
        if (gen !== draftGenRef.current || !activeSessionRef.current || pausedAwayRef.current || controller.signal.aborted) {
          return;
        }
        const donePerf = perfNow();
        const transcribeMs = Math.max(0, Math.round(donePerf - transcribeStartPerf));
        debugBus.emit({
          kind: "latency",
          code: "transcribe_done",
          label: "Transcribe done",
          turnId,
          latencyMs: transcribeMs,
          perfMs: donePerf,
        });
        if (isAmbientDictateActive()) {
          if (sentPrompt && isTranscribePromptEcho(text, sentPrompt)) {
            ambientDroppedInTurnRef.current = true;
            dictateSpeechStoppedPerfRef.current = null;
            debugBus.emit({
              kind: "verdict",
              code: "echo",
              label: "Prompt echo ignored",
              text,
              turnId,
              latencyMs: transcribeMs,
              redactable: true,
              counters: { droppedTurns: 1 },
            });
            ambientRawSlotTextsRef.current.set(slotId, { text: "", playChunkEarcon: false });
            flushAmbientDictateSlots();
            return;
          }
          ambientRawSlotTextsRef.current.set(slotId, {
            text,
            playChunkEarcon: Boolean(opts?.playChunkEarcon),
          });
          flushAmbientDictateSlots();
        } else {
          draftStateRef.current = resolveDraftSlot(draftStateRef.current, slotId, text);
          syncDraftUi();
          if (text && opts?.playChunkEarcon) {
            playEarcon("chunk");
          }
        }
      } catch (err) {
        if (
          gen !== draftGenRef.current ||
          !activeSessionRef.current ||
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === "AbortError") ||
          (err instanceof Error && err.name === "AbortError")
        ) {
          return;
        }
        const errorObj = err instanceof Error ? err : new Error("Transcription failed.");
        const inStandbyCheck =
          isAmbientDictateActive() && !ambientTurnLatchedRef.current && !isAmbientFollowUpActive();
        if (inStandbyCheck) {
          debugBus.emit({
            kind: "standby",
            code: "standby_error",
            label: "Standby transcribe error",
            detail: errorObj.message.slice(0, 80),
            turnId,
          });
          ambientDroppedInTurnRef.current = true;
          ambientRawSlotTextsRef.current.set(slotId, { text: "", playChunkEarcon: false });
          flushAmbientDictateSlots();
        } else {
          segmentErrorsRef.current.set(slotId, errorObj);
          if (isAmbientDictateActive()) {
            ambientRawSlotTextsRef.current.set(slotId, { text: "", playChunkEarcon: false });
            flushAmbientDictateSlots();
          } else {
            draftStateRef.current = resolveDraftSlot(draftStateRef.current, slotId, "");
            syncDraftUi();
          }
          if (!committingDraftRef.current) {
            setError(errorObj.message);
          }
        }
      } finally {
        if (segmentControllersRef.current.get(slotId) === controller) {
          segmentControllersRef.current.delete(slotId);
          segmentPromisesRef.current.delete(slotId);
        }
        if (transcribeAbortRef.current === controller) {
          transcribeAbortRef.current = null;
        }
      }
    })();

    segmentPromisesRef.current.set(slotId, run);
    return run;
  }, [debugBus, flushAmbientDictateSlots, getActiveAmbientWakePhrase, isAmbientDictateActive, isAmbientFollowUpActive, playEarcon, syncDraftUi, transcribeWavBlob]);

  const commitStreamingOrBatchSegment = useCallback((opts: {
    takeOptions: TakeSegmentOptions;
    playChunkEarcon?: boolean;
    forFinalCommit?: boolean;
    reopenGateAfter?: boolean;
    pauseWorkletAfterDrain?: boolean;
    trimTrailingMs?: number;
  }): { queued: boolean; finalClip: Blob | null } => {
    const worklet = workletCaptureRef.current;
    if (!worklet) return { queued: false, finalClip: null };

    // Always build M1's local WAV synchronously so it acts as a free safety net.
    const clip = worklet.capture.takeSegment(opts.takeOptions);
    const adapter = streamingAdapterRef.current;
    const wasGateOpen = streamingGateOpenRef.current;

    if (wasGateOpen && adapter?.isConnected() && canUseStreaming()) {
      const gen = draftGenRef.current;
      const { next, slotId } = reserveDraftSlot(draftStateRef.current);
      draftStateRef.current = next;
      syncDraftUi();

      streamingGateOpenRef.current = false;
      streamingGateRequestedRef.current = null;

      let resolveSlotDone!: () => void;
      const slotPromise = new Promise<void>((resolve) => {
        resolveSlotDone = resolve;
      });
      segmentPromisesRef.current.set(slotId, slotPromise);

      const prevDrain = streamingDrainChainRef.current;
      const drainAndCommit = prevDrain.then(async () => {
        if (gen !== draftGenRef.current || !activeSessionRef.current || pausedAwayRef.current) {
          return null;
        }
        streamingDrainingRef.current = true;
        let drainSamples = 0;
        let drainCancelled = false;
        try {
          const drain = await worklet.drainGate({
            ...(opts.trimTrailingMs && opts.trimTrailingMs > 0
              ? { trimTrailingMs: opts.trimTrailingMs }
              : {}),
          });
          drainSamples = drain.samplesEmitted;
          drainCancelled = Boolean(drain.cancelled);
          if (
            drainSamples > 0 &&
            !drainCancelled &&
            gen === draftGenRef.current &&
            activeSessionRef.current &&
            !pausedAwayRef.current
          ) {
            await new Promise((r) => setTimeout(r, DRAIN_RTP_SETTLE_MS));
          }
        } finally {
          streamingDrainingRef.current = false;
        }

        if (gen !== draftGenRef.current || !activeSessionRef.current || pausedAwayRef.current) {
          void adapter.closeAudioGate();
          return null;
        }

        // M1: if drain was cancelled/timed out or emitted 0 samples after gate had been open,
        // wipe OpenAI's uncommitted input buffer BEFORE falling back to WAV so the next commit never duplicates.
        if (drainCancelled || drainSamples <= 0) {
          adapter.discardUncommitted();
        }

        const commitPromise = adapter.commitSlot({
          slotId,
          fallbackWav: clip,
          emittedSamples: drainCancelled ? 0 : drainSamples,
        });

        // Reopen gate seamlessly if new speech started during drain or continuous max-segment rollover requested it.
        const pendingReopen = streamingPendingReopenRef.current;
        streamingPendingReopenRef.current = null;
        const canReopen =
          activeSessionRef.current &&
          !pausedAwayRef.current &&
          !mutedRef.current &&
          !draftPausedRef.current &&
          !blockedRef.current?.dialogUp &&
          stateRef.current === "listening" &&
          canUseStreaming() &&
          adapter.isConnected();

        if (canReopen && opts.reopenGateAfter) {
          // M3: resume from exact drain watermark so continuous max-segment rollovers skip 0 samples.
          streamingGateOpenRef.current = true;
          worklet.openGate({ resumeFromWatermark: true });
        } else if (canReopen && pendingReopen) {
          const budgetMs = Math.max(0, worklet.ringCapacityMs - STREAMING_RECONNECT_SAFETY_MARGIN_MS);
          const preRoll = Math.min(budgetMs, pendingReopen.preRollMs + (Date.now() - pendingReopen.openedAt));
          streamingGateOpenRef.current = true;
          worklet.openGate(preRoll);
        } else {
          await adapter.closeAudioGate();
          if (
            opts.pauseWorkletAfterDrain &&
            (draftPausedRef.current || mutedRef.current || pausedAwayRef.current || Boolean(blockedRef.current?.dialogUp))
          ) {
            worklet.setPaused(true);
          }
        }

        // Wrap commitPromise in a plain object so Promise assimilation doesn't block streamingDrainChainRef on remote .completed!
        return { commitPromise };
      });

      // Release drain chain as soon as drain + commit/clear + gate handoff finish (don't block next clause on remote .completed).
      streamingDrainChainRef.current = drainAndCommit.then(() => undefined, () => undefined);

      void drainAndCommit
        .then(async (out) => {
          if (!out) return;
          const result = await out.commitPromise;
          if (gen !== draftGenRef.current || !activeSessionRef.current || pausedAwayRef.current) return;
          draftStateRef.current = resolveDraftSlot(draftStateRef.current, slotId, result.text);
          syncDraftUi();
          if (result.text && opts.playChunkEarcon) {
            playEarcon("chunk");
          }
        })
        .catch((err) => {
          if (gen !== draftGenRef.current || !activeSessionRef.current) return;
          const errorObj = err instanceof Error ? err : new Error("Transcription failed.");
          segmentErrorsRef.current.set(slotId, errorObj);
          draftStateRef.current = resolveDraftSlot(draftStateRef.current, slotId, "");
          syncDraftUi();
          if (!committingDraftRef.current) {
            setError(errorObj.message);
          }
        })
        .finally(() => {
          if (segmentPromisesRef.current.get(slotId) === slotPromise) {
            segmentPromisesRef.current.delete(slotId);
          }
          resolveSlotDone();
        });

      return { queued: true, finalClip: null };
    }

    // Batch mode or streaming gate was not open -> cancel any pending open request and use M1 WAV path untouched.
    streamingGateRequestedRef.current = null;
    streamingPendingReopenRef.current = null;
    if (wasGateOpen) {
      closeStreamingGate({ clearBuffer: false, advanceWatermark: true });
    }
    if (opts.pauseWorkletAfterDrain && !streamingDrainingRef.current) {
      worklet.setPaused(true);
    }
    if (clip && clip.size > 0) {
      if (opts.forFinalCommit) {
        return { queued: false, finalClip: clip };
      }
      void transcribeSegmentInBackground(clip, { playChunkEarcon: opts.playChunkEarcon });
      return { queued: true, finalClip: null };
    }
    return { queued: false, finalClip: null };
  }, [canUseStreaming, closeStreamingGate, playEarcon, syncDraftUi, transcribeSegmentInBackground]);

  const commitCurrentTurn = useCallback(async (finalClip: Blob | null, opts?: { midTurn?: boolean }) => {
    if (!activeSessionRef.current || pausedAwayRef.current || committingDraftRef.current) return;
    committingDraftRef.current = true;
    const commitToken = ++commitTokenRef.current;
    const gen = draftGenRef.current;
    // Mid-turn wake steers keep the running turn's state; they never fall back to listening or keep a draft.
    const midTurn = Boolean(opts?.midTurn);
    const wasPostBargeInTurn = !midTurn && bargeInArmedSpeechStopRef.current;
    bargeInArmedSpeechStopRef.current = false;
    const dropMidTurnSteer = (toast: string) => {
      dictateSpeechStoppedPerfRef.current = null;
      resetDraft();
      if (commitTokenRef.current === commitToken) {
        committingDraftRef.current = false;
      }
      showVoiceToast(toast);
      playEarcon("error");
    };

    const silentStandbyCheck =
      midTurn || (isAmbientDictateActive() && !ambientTurnLatchedRef.current && !isAmbientFollowUpActive());
    if (!silentStandbyCheck) {
      setVoiceState("thinking");
      setCaption("Transcribing…");
      setError(null);
    }

    let phase: "transcribe" | "submit" = "transcribe";
    let armedGen: number | null = null;
    let submittedText = "";
    try {
      if (finalClip && finalClip.size > 0) {
        void transcribeSegmentInBackground(finalClip, { playChunkEarcon: false, attachAbortRef: true });
      }

      // Wait for all background + final segments in strict chronological slot order.
      while (segmentPromisesRef.current.size > 0) {
        const pending = [...segmentPromisesRef.current.values()];
        await Promise.all(pending);
        if (gen !== draftGenRef.current || !activeSessionRef.current || pausedAwayRef.current) {
          dictateSpeechStoppedPerfRef.current = null;
          return;
        }
      }

      if (gen !== draftGenRef.current || !activeSessionRef.current || pausedAwayRef.current) {
        dictateSpeechStoppedPerfRef.current = null;
        return;
      }

      const failedCount = segmentErrorsRef.current.size;
      const firstErr = segmentErrorsRef.current.values().next().value as Error | undefined;
      const wasAmbientDroppedOrBare = ambientDroppedInTurnRef.current || ambientBareWakeInTurnRef.current;
      const text = buildDraftText(draftStateRef.current);

      if (midTurn && (!text || failedCount > 0)) {
        dropMidTurnSteer("Didn't catch that steer — say it again.");
        return;
      }

      // Handle total transcription failure or empty clip inline without self-cancelling via draftGenRef bump.
      if (!text) {
        dictateSpeechStoppedPerfRef.current = null;
        resetDraft();
        if (commitTokenRef.current === commitToken) {
          committingDraftRef.current = false;
        }
        if (isAmbientDictateActive() && (wasAmbientDroppedOrBare || !firstErr)) {
          // Ambient mode: silently drop unaddressed chatter / bare wake without "Didn't catch that" or error banners.
          setCaption("");
          beginListeningRef.current({ preRollMs: DEFAULT_PRE_ROLL_MS });
          return;
        }
        if (firstErr) {
          setError(firstErr.message || "Transcription failed.");
          setCaption("Couldn't transcribe — listening…");
        } else {
          setCaption("Didn't catch that — try again");
        }
        beginListeningRef.current({ preRollMs: DEFAULT_PRE_ROLL_MS });
        return;
      }

      // Never silently submit truncated partial text when one or more segments failed after retry.
      if (failedCount > 0) {
        dictateSpeechStoppedPerfRef.current = null;
        segmentErrorsRef.current.clear();
        draftPausedRef.current = true;
        setDraftPaused(true);
        if (commitTokenRef.current === commitToken) {
          committingDraftRef.current = false;
        }
        setError("Part of your message couldn't be transcribed — tap Send to send what was captured, or Cancel.");
        beginListeningRef.current({ preserveDraft: true });
        return;
      }

      if (midTurn && blockedRef.current?.dialogUp) {
        dropMidTurnSteer("Steer not sent — answer the prompt first.");
        return;
      }

      if (blockedRef.current?.dialogUp) {
        // Keep verbatim draft preserved while the user resolves the blocked dialog.
        draftPausedRef.current = true;
        setDraftPaused(true);
        setVoiceState("blocked");
        setCaption(formatBlockedCaption(blockedRef.current));
        return;
      }

      // If this listening turn was armed directly by a speaking barge-in and the user only spoke a
      // speech-stop command ("stop", "stop talking", "Flint, stop"), stay quiet instead of submitting it to chat.
      if (wasPostBargeInTurn) {
        const wakePhrase = getActiveAmbientWakePhrase();
        const wakeMatch = wakePhrase ? matchWakeWord(text, wakePhrase) : null;
        const echoSince = Date.now() - ttsEchoWindowMsRef.current;
        const recentTts = recentTtsRef.current
          .filter((e) => e.endedAt === null || e.endedAt >= echoSince)
          .map((e) => e.text);
        const isPostBargeStop =
          matchAmbientSpeechStopWithTtsBleed(text, recentTts, {
            wakePhrase,
            allowLeadingStopBleed: false,
          }) ||
          Boolean(
            wakeMatch?.matched &&
              !wakeMatch.bareWake &&
              matchAmbientSpeechStop(wakeMatch.strippedText, { wakePhrase }),
          );
        if (isPostBargeStop) {
          dictateSpeechStoppedPerfRef.current = null;
          resetDraft();
          showVoiceToast("Stopped reading");
          debugBus.emit({
            kind: "verdict",
            code: "speech_stopped",
            label: "Speech stopped",
            text,
          });
          if (commitTokenRef.current === commitToken) {
            committingDraftRef.current = false;
          }
          setCaption("");
          beginListeningRef.current({ preRollMs: DEFAULT_PRE_ROLL_MS });
          return;
        }
      }

      // Pull-on-demand verbal commands ("read the whole thing", "give me the rundown") play clean stripped text directly without an extra LLM call.
      // Bare "read it"/"read that" only match shortly after a spoken pull offer; empty rundowns pass through to the brain as normal prompts.
      const currentPullThread = voiceThreadIdRef.current ?? activeThreadIdRef.current;
      const pullScopeMatches = pullStateThreadIdRef.current === currentPullThread;
      const allowBarePronoun =
        pullScopeMatches &&
        lastPullOfferAtRef.current !== null &&
        Date.now() - lastPullOfferAtRef.current <= VOICE_PULL_OFFER_WINDOW_MS;
      const pullCmd = matchVoicePullCommand(text, { allowBarePronoun });
      if (pullCmd.matched) {
        const msgs = assistantMessagesRef.current;
        if (pullCmd.kind === "rundown") {
          let rundownMsgs: VoiceAssistantMessage[] = [];
          const nowMs = Date.now();
          if (deferredDictateIdsRef.current.length > 0) {
            const deferredSet = new Set(deferredDictateIdsRef.current);
            rundownMsgs = msgs.filter((m) => deferredSet.has(m.id) && stripMarkdownForSpeech(m.text).length > 0);
            if (deferredWakeTimerRef.current !== null) {
              clearTimeout(deferredWakeTimerRef.current);
              deferredWakeTimerRef.current = null;
            }
            deferredDictateIdsRef.current = [];
            setDictatePendingUpdatesCount(0);
            listeningBaselineRef.current = createListeningBaseline(msgs);
            if (rundownMsgs.length > 0) {
              pullStateThreadIdRef.current = currentPullThread;
              lastRundownMessagesRef.current = rundownMsgs.map((m) => ({ ...m }));
              lastRundownMessagesAtRef.current = nowMs;
            }
          } else if (
            pullScopeMatches &&
            lastRundownMessagesRef.current.length > 0 &&
            lastRundownMessagesAtRef.current !== null &&
            nowMs - lastRundownMessagesAtRef.current <= VOICE_RUNDOWN_TTL_MS
          ) {
            rundownMsgs = lastRundownMessagesRef.current;
          } else if (
            lastRundownMessagesAtRef.current !== null &&
            nowMs - lastRundownMessagesAtRef.current > VOICE_RUNDOWN_TTL_MS
          ) {
            lastRundownMessagesRef.current = [];
            lastRundownMessagesAtRef.current = null;
          }
          if (rundownMsgs.length > 0) {
            dictateSpeechStoppedPerfRef.current = null;
            lastDictateSpeechStoppedAtRef.current = null;
            resetDraft();
            if (commitTokenRef.current === commitToken) {
              committingDraftRef.current = false;
            }
            const combined =
              rundownMsgs.length === 1
                ? rundownMsgs[0].text
                : rundownMsgs.map((m, i) => `Update ${i + 1}. ${m.text}`).join("\n\n");
            playEarcon("ready");
            showVoiceToast("Reading rundown");
            readMessageAloud(rundownMsgs[rundownMsgs.length - 1].id, combined);
            return;
          }
          // Nothing queued or recently coalesced: let "catch me up" / "what are the updates" pass through to the brain.
        } else {
          dictateSpeechStoppedPerfRef.current = null;
          lastDictateSpeechStoppedAtRef.current = null;
          resetDraft();
          if (commitTokenRef.current === commitToken) {
            committingDraftRef.current = false;
          }
          const targetId = pullScopeMatches ? lastSummarizedMessageIdRef.current : null;
          let targetMsg: { id: string; text: string } | null = null;
          if (targetId) {
            const fromList = msgs.find((m) => m.id === targetId && stripMarkdownForSpeech(m.text).length > 0);
            if (fromList) {
              targetMsg = { id: fromList.id, text: fromList.text };
            } else {
              const cached = summarizedTextByIdRef.current.get(targetId);
              if (cached && stripMarkdownForSpeech(cached).length > 0) {
                targetMsg = { id: targetId, text: cached };
              }
            }
          }
          if (!targetMsg) {
            for (let i = msgs.length - 1; i >= 0; i--) {
              if (stripMarkdownForSpeech(msgs[i].text).length > 0) {
                targetMsg = { id: msgs[i].id, text: msgs[i].text };
                break;
              }
            }
          }
          if (targetMsg) {
            playEarcon("ready");
            showVoiceToast("Reading full reply");
            readMessageAloud(targetMsg.id, targetMsg.text);
            return;
          }
          showVoiceToast("Nothing to read aloud yet");
          if (midTurn) return;
          setCaption("");
          beginListeningRef.current({ preRollMs: DEFAULT_PRE_ROLL_MS });
          return;
        }
      }

      // M2: Deterministic pre-submit verbal voice-output command interceptor ("speak slower", "go quiet", "be more concise", etc.).
      const outputCmd = matchVoiceOutputCommand(text, {
        ...prefsRef.current,
        verbosity: effectiveVerbosityRef.current,
      });
      let effectiveText = text;
      if (outputCmd.matched) {
        applyVoiceOutputCommandPatch(outputCmd.patch);
        showVoiceToast(outputCmd.summary);
        if (outputCmd.pure) {
          dictateSpeechStoppedPerfRef.current = null;
          lastDictateSpeechStoppedAtRef.current = null;
          resetDraft();
          playEarcon("ready");
          if (commitTokenRef.current === commitToken) {
            committingDraftRef.current = false;
          }
          if (midTurn) return;
          setCaption(outputCmd.summary);
          beginListeningRef.current({ preRollMs: DEFAULT_PRE_ROLL_MS });
          return;
        }
        if (outputCmd.remainingText) {
          effectiveText = outputCmd.remainingText;
        }
      }

      lastDictateSpeechStoppedAtRef.current = null;
      submittedText = effectiveText;
      debugBus.emit({
        kind: "verdict",
        code: "accepted",
        label: "Turn submitted",
        text: submittedText,
        counters: { acceptedTurns: 1 },
      });
      resetDraft();
      if (!midTurn) {
        clearAmbientFollowUpWindow();
      }
      playEarcon("sent");
      setCaption(`You: ${effectiveText}`);
      const isMidTurnSteer = isChatActiveRef.current;
      // Defer the reply guard until async pre-flight (workspace materialization / session launch) finishes.
      if (isMidTurnSteer) {
        armForNudge({ deferGuard: true, spokenTurn: true, keepWorkletUtterance: midTurn });
      } else {
        armForReply({ deferGuard: true, spokenTurn: true, keepWorkletUtterance: midTurn });
      }
      armedGen = ttsGenRef.current;
      phase = "submit";
      const submitToken = ++submitTokenRef.current;
      submitInFlightRef.current = true;
      try {
        await onSubmitRef.current(effectiveText);
      } finally {
        if (submitTokenRef.current === submitToken) {
          submitInFlightRef.current = false;
        }
      }
      if (!activeSessionRef.current || ttsGenRef.current !== armedGen) return;
      // If a spoken steer landed right as the prior turn ended (before any post-steer output),
      // wait for the newly queued follow-up turn instead of treating the old turn's end as done.
      if (
        isMidTurnSteer &&
        awaitingReplyRef.current &&
        replyTrackerRef.current &&
        !isChatActiveRef.current &&
        !sawPostArmOutputRef.current
      ) {
        replyTrackerRef.current = { ...replyTrackerRef.current, sawTurnStart: false };
        streamDoneRef.current = false;
      }
      syncReplyGuard();
    } catch (err) {
      dictateSpeechStoppedPerfRef.current = null;
      if (!activeSessionRef.current) return;
      if (phase === "transcribe" && gen !== draftGenRef.current) return;
      if (phase === "submit" && armedGen !== null && ttsGenRef.current !== armedGen) return;
      if (midTurn) {
        dropMidTurnSteer("Couldn't send that steer — say it again.");
        // Keep tracking the running turn's reply instead of returning to listening.
        if (awaitingReplyRef.current) {
          setVoiceState("thinking");
          setCaption("");
          syncReplyGuard();
        }
        return;
      }
      clearSpeechQueue();
      if (phase === "submit" && submittedText) {
        // Restore the verbatim draft so a transient send failure never loses a long ramble.
        draftStateRef.current = createVoiceDraftState(submittedText);
        syncDraftUi();
      }
      setError(err instanceof Error ? err.message : phase === "submit" ? "Couldn't send message." : "Transcription failed.");
      playEarcon("error");
      setCaption(phase === "submit" ? "Couldn't send — listening…" : "Couldn't transcribe — listening…");
      if (commitTokenRef.current === commitToken) {
        committingDraftRef.current = false;
      }
      beginListeningRef.current({ preserveDraft: true });
    } finally {
      if (commitTokenRef.current === commitToken) {
        committingDraftRef.current = false;
      }
    }
  }, [
    armForNudge,
    armForReply,
    applyVoiceOutputCommandPatch,
    clearAmbientFollowUpWindow,
    clearSpeechQueue,
    debugBus,
    getActiveAmbientWakePhrase,
    isAmbientDictateActive,
    isAmbientFollowUpActive,
    playEarcon,
    readMessageAloud,
    resetDraft,
    setVoiceState,
    showVoiceToast,
    syncDraftUi,
    syncReplyGuard,
    transcribeSegmentInBackground,
  ]);

  handleMaxSegmentFlushRef.current = () => {
    // m1: Never flush Live Standby audio into Dictate draft slots; discard stale standby buffer instead.
    if (prefsRef.current.mode === "live") {
      workletCaptureRef.current?.capture.discardUtterance({ clearRing: false });
      return;
    }
    if (
      !activeSessionRef.current ||
      pausedAwayRef.current ||
      mutedRef.current ||
      draftPausedRef.current ||
      stateRef.current !== "listening"
    ) {
      return;
    }
    const worklet = workletCaptureRef.current;
    if (!worklet) return;
    commitStreamingOrBatchSegment({
      takeOptions: { trimSilence: true, keepCapturing: true },
      playChunkEarcon: false,
      reopenGateAfter: true,
      trimTrailingMs: 0,
    });
  };

  const beginListening = useCallback((opts: BeginListeningOptions = {}) => {
    if (!activeSessionRef.current || pausedAwayRef.current || prefsRef.current.mode === "live") return;
    const prevState = stateRef.current;
    stopRecorder("discard");
    if (blockedRef.current?.dialogUp) {
      setVoiceState("blocked");
      setCaption(formatBlockedCaption(blockedRef.current));
      return;
    }
    setVoiceState("listening");
    if (prevState !== "listening" || listeningBaselineRef.current === null) {
      listeningBaselineRef.current = transcriptReadyRef.current
        ? createListeningBaseline(assistantMessagesRef.current)
        : null;
    }

    if (mutedRef.current) {
      workletCaptureRef.current?.setPaused(true);
      closeStreamingGate({ clearBuffer: false, clearRing: true });
      setCaption("Tap the mic button to resume");
      return;
    }

    if (draftPausedRef.current) {
      if (!streamingDrainingRef.current) {
        workletCaptureRef.current?.setPaused(true);
        closeStreamingGate({ clearBuffer: false });
      }
      setCaption("Tap Resume to continue, or Send when ready");
      return;
    }

    const stream = streamRef.current;
    if (!stream || stream.getAudioTracks().every((t) => t.readyState === "ended")) {
      setError("Microphone disconnected.");
      return;
    }

    if (opts.playEarcon) {
      playEarcon("ready");
    }
    // Returning to idle listening (e.g. after discarded chatter or cancelled draft) re-evaluates any deferred updates.
    if (!opts.armUtteranceImmediately) {
      scheduleDeferredWakeReeval();
    }

    // Primary path: continuous AudioWorklet 1.5s PCM pre-roll ring buffer (zero cold-start / rollover / blackout loss).
    const attachedWorklet = workletCaptureRef.current;
    if (attachedWorklet) {
      const capture = attachedWorklet.capture;
      attachedWorklet.setPaused(false);
      syncActiveEngineUi();

      const preRollMs = opts.preRollMs ?? DEFAULT_PRE_ROLL_MS;
      if (opts.armUtteranceImmediately) {
        capture.beginUtterance({ preRollMs });
        openStreamingGate(preRollMs);
      } else if (canUseStreaming() && !streamingAdapterRef.current?.isConnected()) {
        // Pre-warm WebRTC connection gated closed (0 RTP packets, 60s idle hangup) for instant live captions.
        void ensureStreamingConnected();
      }

      const now = Date.now();
      let localVadState = createVadState(now);
      if (opts.armUtteranceImmediately) {
        localVadState = {
          ...localVadState,
          speechStartedAt: now,
          lastSpeechAt: now,
          speechDetected: true,
        };
        lastVoicedAtRef.current = now;
        speechCandidateRef.current = true;
        setHeardSpeechState(true);
      } else {
        lastVoicedAtRef.current = null;
        speechCandidateRef.current = false;
        setHeardSpeechState(false);
      }

      let localVadTimer: ReturnType<typeof setInterval> | null = null;
      const listener: ActiveWorkletListener = {
        stopVad: () => {
          if (localVadTimer) clearInterval(localVadTimer);
          localVadTimer = null;
        },
      };
      activeWorkletListenerRef.current = listener;

      const analyser = inputAnalyserRef.current;
      const buf = analyser ? new Uint8Array(analyser.fftSize) : null;
      localVadTimer = setInterval(() => {
        if (
          activeWorkletListenerRef.current !== listener ||
          !activeSessionRef.current ||
          pausedAwayRef.current ||
          mutedRef.current ||
          draftPausedRef.current ||
          stateRef.current !== "listening"
        ) {
          return;
        }
        const nowTick = Date.now();
        const analyserRms = analyser && buf ? computeRms(analyser, buf) : 0;
        const rms = Math.max(analyserRms, capture.getLatestRms());
        const vadConfig = resolveVadConfig(prefsRef.current);
        debugBus.setGauges({
          micRms: analyserRms,
          vadEffectiveRms: rms,
          vadThreshold: vadConfig.speechThreshold,
        });
        const res = stepVad(localVadState, rms, nowTick, vadConfig);
        localVadState = res.next;
        lastVoicedAtRef.current = res.next.lastSpeechAt;
        const wasSpeechCandidate = speechCandidateRef.current;
        speechCandidateRef.current = res.next.speechStartedAt !== null;
        if (wasSpeechCandidate && !speechCandidateRef.current && !res.next.speechDetected) {
          scheduleDeferredWakeReeval();
        }
        if (res.next.speechStartedAt !== null && utteranceSpeechStartedAtRef.current === null) {
          utteranceSpeechStartedAtRef.current = res.next.speechStartedAt;
        } else if (res.next.speechStartedAt === null && !res.next.speechDetected) {
          utteranceSpeechStartedAtRef.current = null;
        }

        // Discard false-start transient spikes (<260ms) once stepVad drops the candidate.
        if (res.next.speechStartedAt === null && !res.next.speechDetected && capture.isCapturing) {
          capture.discardUtterance({ clearRing: false });
          if (
            streamingGateOpenRef.current ||
            streamingGateRequestedRef.current ||
            streamingPendingReopenRef.current
          ) {
            streamingGateRequestedRef.current = null;
            streamingPendingReopenRef.current = null;
            if (!streamingDrainingRef.current) {
              streamingGateOpenRef.current = false;
              workletCaptureRef.current?.closeGate({ advanceWatermark: false, clearRing: false });
              void streamingAdapterRef.current?.closeAudioGate();
            }
            // M1: sequence input_audio_buffer.clear on drain chain without blanking pending commits.
            enqueueStreamingClear();
          }
        }

        // Arm capture ONLY from VAD when active speech is present (never during post-chunk silence tail).
        const hasFreshSpeechAfterChunk =
          !res.next.speechDetected || res.next.lastSpeechAt !== res.next.lastChunkedSpeechAt;
        if (res.next.speechStartedAt !== null && !capture.isCapturing && hasFreshSpeechAfterChunk) {
          capture.beginUtterance({ preRollMs: DEFAULT_PRE_ROLL_MS });
          // M4: use trimmed 450ms delay-line pre-roll on normal speech onset (barge-in keeps up to 1500ms).
          openStreamingGate(STREAMING_ONSET_PRE_ROLL_MS);
        }
        if (res.next.speechDetected && !heardSpeechRef.current) {
          setHeardSpeechState(true);
        }

        // Chunked-on-pause: commit completed clause while AudioWorklet stays hot (0ms blackout).
        if (res.shouldChunk) {
          commitStreamingOrBatchSegment({
            takeOptions: { trimSilence: true, keepCapturing: false },
            playChunkEarcon: true,
            trimTrailingMs: computeTrimTrailingMs(res.next.lastSpeechAt, nowTick),
          });
          return;
        }

        if (res.shouldCommit) {
          const stoppedPerf = perfNow();
          dictateSpeechStoppedPerfRef.current = stoppedPerf;
          debugBus.emit({
            kind: "latency",
            code: "speech_stopped",
            label: "Speech stopped",
            perfMs: stoppedPerf,
          });
          listener.stopVad();
          if (activeWorkletListenerRef.current === listener) {
            activeWorkletListenerRef.current = null;
          }
          speechCandidateRef.current = false;
          setHeardSpeechState(false);
          const hasPriorDraft = draftStateRef.current.slots.length > 0 || segmentPromisesRef.current.size > 0;
          const commitRes = commitStreamingOrBatchSegment({
            takeOptions: {
              trimSilence: true,
              keepIfSilent: false,
              includeRingFallback: true,
              keepCapturing: false,
            },
            playChunkEarcon: false,
            forFinalCommit: true,
            trimTrailingMs: computeTrimTrailingMs(res.next.lastSpeechAt, nowTick),
          });
          if (!commitRes.queued && !commitRes.finalClip && !hasPriorDraft) {
            beginListeningRef.current();
            return;
          }
          void commitCurrentTurn(commitRes.finalClip);
          return;
        }

        if (res.shouldRollover && !res.next.speechDetected) {
          capture.discardUtterance({ clearRing: false });
        }
      }, VAD_POLL_MS);
      return;
    }

    // Fallback path: MediaRecorder when AudioWorklet is unavailable (older browsers, jsdom).
    const mimeType = pickRecorderMimeType((t) => MediaRecorder.isTypeSupported(t));
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, {
        ...(mimeType ? { mimeType } : {}),
        audioBitsPerSecond: AUDIO_BITS_PER_SECOND,
      });
    } catch {
      setError("This browser can't record audio.");
      return;
    }

    // Per-recorder handle isolates stopMode and VAD timer from any subsequent recorder instance.
    let localVadTimer: ReturnType<typeof setInterval> | null = null;
    const stopLocalVad = () => {
      if (localVadTimer) clearInterval(localVadTimer);
      localVadTimer = null;
    };
    const handle: ActiveRecorderHandle = {
      recorder,
      stopMode: "submit",
      stopVad: stopLocalVad,
    };

    const chunks: Blob[] = [];
    activeRecorderRef.current = handle;

    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };
    recorder.onstop = () => {
      handle.stopVad();
      if (activeRecorderRef.current === handle) {
        activeRecorderRef.current = null;
        speechCandidateRef.current = false;
        setHeardSpeechState(false);
      }
      if (handle.stopMode === "discard" || !activeSessionRef.current) return;
      const clip = new Blob(chunks, { type: recorder.mimeType || mimeType || chunks[0]?.type || "" });
      if (handle.stopMode === "draft") {
        if (clip.size > 0) {
          void transcribeSegmentInBackground(clip, { playChunkEarcon: true });
        }
        return;
      }
      if (clip.size === 0 && draftStateRef.current.slots.length === 0) {
        if (activeRecorderRef.current === null && stateRef.current === "listening") {
          beginListeningRef.current();
        }
        return;
      }
      void commitCurrentTurn(clip.size > 0 ? clip : null);
    };

    try {
      // Omit timeslice on MP4 (iOS Safari) to avoid fragmented-MP4 leading-frame loss.
      if (mimeType && mimeType.includes("mp4")) {
        recorder.start();
      } else {
        recorder.start(250);
      }
    } catch {
      if (activeRecorderRef.current === handle) activeRecorderRef.current = null;
      setError("Couldn't start recording.");
      return;
    }

    const now = Date.now();
    let localVadState = createVadState(now);
    if (opts.armUtteranceImmediately) {
      localVadState = {
        ...localVadState,
        speechStartedAt: now,
        lastSpeechAt: now,
        speechDetected: true,
      };
      speechCandidateRef.current = true;
      setHeardSpeechState(true);
    } else {
      speechCandidateRef.current = false;
      setHeardSpeechState(false);
    }

    const analyser = inputAnalyserRef.current;
    if (analyser) {
      const buf = new Uint8Array(analyser.fftSize);
      localVadTimer = setInterval(() => {
        if (
          activeRecorderRef.current !== handle ||
          !activeSessionRef.current ||
          pausedAwayRef.current ||
          mutedRef.current ||
          draftPausedRef.current ||
          stateRef.current !== "listening"
        ) {
          return;
        }
        const rms = computeRms(analyser, buf);
        const vadConfig = resolveVadConfig(prefsRef.current, { enforceMaxTurnInManual: true });
        debugBus.setGauges({
          micRms: rms,
          vadEffectiveRms: rms,
          vadThreshold: vadConfig.speechThreshold,
        });
        const res = stepVad(localVadState, rms, Date.now(), vadConfig);
        localVadState = res.next;
        const wasSpeechCandidate = speechCandidateRef.current;
        speechCandidateRef.current = res.next.speechStartedAt !== null;
        if (wasSpeechCandidate && !speechCandidateRef.current && !res.next.speechDetected) {
          scheduleDeferredWakeReeval();
        }
        if (res.next.speechStartedAt !== null && utteranceSpeechStartedAtRef.current === null) {
          utteranceSpeechStartedAtRef.current = res.next.speechStartedAt;
        } else if (res.next.speechStartedAt === null && !res.next.speechDetected) {
          utteranceSpeechStartedAtRef.current = null;
        }
        if (res.next.speechDetected && !heardSpeechRef.current) setHeardSpeechState(true);
        if (res.shouldCommit && recorder.state === "recording") {
          const stoppedPerf = perfNow();
          dictateSpeechStoppedPerfRef.current = stoppedPerf;
          debugBus.emit({
            kind: "latency",
            code: "speech_stopped",
            label: "Speech stopped",
            perfMs: stoppedPerf,
          });
          handle.stopVad();
          handle.stopMode = "submit";
          recorder.stop();
        } else if (
          res.shouldRollover &&
          draftStateRef.current.slots.length === 0 &&
          recorder.state === "recording"
        ) {
          handle.stopVad();
          handle.stopMode = "discard";
          recorder.stop();
          beginListeningRef.current();
        }
      }, VAD_POLL_MS);
    }
  }, [
    canUseStreaming,
    closeStreamingGate,
    commitCurrentTurn,
    commitStreamingOrBatchSegment,
    debugBus,
    enqueueStreamingClear,
    ensureStreamingConnected,
    openStreamingGate,
    playEarcon,
    scheduleDeferredWakeReeval,
    setHeardSpeechState,
    setVoiceState,
    stopRecorder,
    syncActiveEngineUi,
    transcribeSegmentInBackground,
  ]);

  beginListeningRef.current = beginListening;

  // Pause voice when navigating to another chat (keeping mic + AudioContext warm) and resume cleanly on return.
  // Declared before the reply-watcher effect so returning to the pinned thread seeds a fresh baseline first.
  const prevThreadRef = useRef(activeThreadId);
  useEffect(() => {
    if (prevThreadRef.current === activeThreadId) return;
    prevThreadRef.current = activeThreadId;
    if (!activeSessionRef.current) return;

    if (voiceThreadIdRef.current !== null && voiceThreadIdRef.current !== activeThreadId) {
      pausedAwayRef.current = true;
      streamRef.current?.getAudioTracks().forEach((t) => { t.enabled = false; });
      if (prefsRef.current.mode === "live") {
        stopAmbientLiveStandby();
        clearAmbientFollowUpWindow();
        clearSpeechQueue();
        liveVoiceRef.current.setGated(true, "pausedAway");
        setCaption("");
        setError(null);
        if (stateRef.current !== "connecting") {
          setVoiceState("listening");
        }
        return;
      }
      clearAmbientFollowUpWindow();
      workletCaptureRef.current?.setPaused(true);
      closeStreamingGate({ clearBuffer: true, clearRing: true });
      stopRecorder("discard");
      resetDraft();
      transcribeAbortRef.current?.abort();
      transcribeAbortRef.current = null;
      clearSpeechQueue();
      listeningBaselineRef.current = null;
      suppressAutoWakeUntilIdleRef.current = false;
      setCaption("");
      setError(null);
      if (stateRef.current !== "connecting") {
        setVoiceState("listening");
      }
    } else if (voiceThreadIdRef.current === activeThreadId) {
      pausedAwayRef.current = false;
      streamRef.current?.getAudioTracks().forEach((t) => { t.enabled = !mutedRef.current; });
      void audioCtxRef.current?.resume().catch(() => {});
      if (prefsRef.current.mode === "live") {
        if (isAmbientLiveActive() && !liveVoiceRef.current.isConnected()) {
          if (!mutedRef.current) {
            beginAmbientLiveStandby();
          }
          return;
        }
        if (!mutedRef.current && (liveVoiceRef.current.suspended || !liveVoiceRef.current.isConnected())) {
          void activateLiveOnCurrentSession();
        } else {
          liveVoiceRef.current.setGated(mutedRef.current, "pausedAway");
        }
        return;
      }
      workletCaptureRef.current?.setPaused(mutedRef.current);
      prevBlockedRef.current = Boolean(blockedRef.current?.dialogUp);
      prevIsChatActiveRef.current = isChatActiveRef.current;
      listeningBaselineRef.current = null;
      suppressAutoWakeUntilIdleRef.current = isWorkspaceSessionRef.current && (isChatActiveRef.current || isTurnPendingRef.current);
      if (stateRef.current !== "connecting") {
        setCaption("");
        beginListeningRef.current();
      }
    }
  }, [
    activateLiveOnCurrentSession,
    activeThreadId,
    beginAmbientLiveStandby,
    clearAmbientFollowUpWindow,
    clearSpeechQueue,
    closeStreamingGate,
    isAmbientLiveActive,
    resetDraft,
    setVoiceState,
    stopAmbientLiveStandby,
    stopRecorder,
  ]);

  // Watch streaming assistant replies, blocked dialogs, unsolicited wakes, and turn transitions.
  useEffect(() => {
    const prevIsChatActive = prevIsChatActiveRef.current;
    prevIsChatActiveRef.current = isChatActive;

    // Pin 2: Live mode owns background reply injection; never run Dictate TTS/auto-speak in Live mode.
    if (prefsRef.current.mode === "live") {
      prevBlockedRef.current = Boolean(blocked?.dialogUp);
      return;
    }

    if (!activeSessionRef.current || (voiceThreadIdRef.current !== null && voiceThreadIdRef.current !== activeThreadId)) {
      prevBlockedRef.current = Boolean(blocked?.dialogUp);
      return;
    }

    const isBlocked = Boolean(blocked?.dialogUp);
    const wasBlocked = prevBlockedRef.current;
    prevBlockedRef.current = isBlocked;

    if (isBlocked) {
      suppressAutoWakeUntilIdleRef.current = false;
      const userHasActiveDraft =
        heardSpeechRef.current ||
        speechCandidateRef.current ||
        draftStateRef.current.slots.length > 0;

      if (userHasActiveDraft && stateRef.current === "listening") {
        // Preserve in-progress speech/draft instead of throwing it away when a dialog pops up.
        draftPausedRef.current = true;
        setDraftPaused(true);
        const worklet = workletCaptureRef.current;
        if (worklet) {
          const workletListener = activeWorkletListenerRef.current;
          activeWorkletListenerRef.current = null;
          workletListener?.stopVad();
          commitStreamingOrBatchSegment({
            takeOptions: { trimSilence: true, includeRingFallback: true, keepCapturing: false },
            playChunkEarcon: false,
            pauseWorkletAfterDrain: true,
          });
          worklet.capture.setPaused(true);
          speechCandidateRef.current = false;
          setHeardSpeechState(false);
        } else {
          stopRecorder("draft");
        }
      } else {
        stopRecorder("discard");
        closeStreamingGate({ clearBuffer: false });
        if (transcribeAbortRef.current && draftStateRef.current.slots.length === 0) {
          transcribeAbortRef.current.abort();
          transcribeAbortRef.current = null;
        }
      }
      clearReplyGuardTimer();
      cancelThinkingAck({ stopAudio: true });

      // Flush any assistant lead-in prose that arrived right before the dialog popped up.
      if (awaitingReplyRef.current && replyTrackerRef.current) {
        const step = stepReplyTracker(replyTrackerRef.current, assistantMessages, {
          isChatActive,
          isTurnPending,
          isBlocked: true,
        });
        replyTrackerRef.current = step.next;
        if (step.chunks.length > 0 && shouldQueueTtsForGen(ttsGenRef.current, ttsFailedGenRef.current)) {
          enqueueSpeechChunks(step.chunks);
        }
      }

      if (!ttsPlayingRef.current && !thinkingAckPlayingRef.current && ttsQueueRef.current.length === 0) {
        setVoiceState("blocked");
        setCaption(formatBlockedCaption(blocked));
      }
      return;
    }

    if (wasBlocked) {
      suppressAutoWakeUntilIdleRef.current = false;
      const action = resolveBlockedTransition({
        dialogUp: false,
        isChatActive,
        isTurnPending,
      });
      if (action === "resume_tracking") {
        if (!awaitingReplyRef.current) {
          armForReply({ deferGuard: true });
        } else {
          if (replyTrackerRef.current) {
            replyTrackerRef.current = { ...replyTrackerRef.current, sawTurnStart: isChatActive };
          }
          streamDoneRef.current = false;
          if (!ttsPlayingRef.current && !thinkingAckPlayingRef.current && ttsQueueRef.current.length === 0) {
            setVoiceState("thinking");
            setCaption("");
          }
        }
        syncReplyGuard();
      } else if (action === "resume_listening") {
        awaitingReplyRef.current = false;
        turnWasUserInitiatedRef.current = false;
        replyTrackerRef.current = null;
        streamDoneRef.current = false;
        if (!ttsPlayingRef.current && !thinkingAckPlayingRef.current && ttsQueueRef.current.length === 0) {
          setCaption("");
          beginListeningRef.current({ preserveDraft: true });
        }
        return;
      }
    }

    if (!awaitingReplyRef.current) {
      const hasDraft =
        draftPausedRef.current ||
        draftStateRef.current.slots.length > 0 ||
        segmentPromisesRef.current.size > 0;
      const wake = planUnsolicitedWake({
        isWorkspaceSession,
        voiceState: stateRef.current,
        awaitingReply: awaitingReplyRef.current,
        transcribingOrSubmitting: Boolean(
          transcribeAbortRef.current || submitInFlightRef.current || committingDraftRef.current,
        ),
        heardSpeech: heardSpeechRef.current,
        speechCandidate: speechCandidateRef.current,
        hasDraft,
        lastUserSpeechAtMs: lastDictateSpeechStoppedAtRef.current,
        quietSettleMs: dictateQuietSettleMs,
        isOrchestratorThread: isOrchestratorThreadRef.current,
        verbosity: effectiveVerbosityRef.current,
        lastHeadsUpAtMs: lastDictateHeadsUpAtRef.current,
        headsUpCooldownMs: dictateHeadsUpCooldownMs,
        isBlocked: false,
        transcriptReady,
        suppressed: suppressAutoWakeUntilIdleRef.current,
        prevIsChatActive,
        isChatActive,
        isTurnPending,
        baseline: listeningBaselineRef.current,
        assistantMessages,
      });
      suppressAutoWakeUntilIdleRef.current = wake.nextSuppressed;
      listeningBaselineRef.current = wake.nextBaseline;

      if (wake.action === "arm") {
        if (deferredWakeTimerRef.current !== null) {
          clearTimeout(deferredWakeTimerRef.current);
          deferredWakeTimerRef.current = null;
        }
        deferredDictateIdsRef.current = [];
        setDictatePendingUpdatesCount(0);
        if (wake.reason === "tail_bubble") {
          lastDictateHeadsUpAtRef.current = Date.now();
        }
        // Discard any idle silent recorder (keeping muted state intact) and arm from the pre-wake baseline.
        stopRecorder("discard");
        clearSpeechQueue();
        dictateWakeMetaRef.current = {
          reason: wake.reason,
          highestPriority: wake.highestPriority,
        };
        turnWasUserInitiatedRef.current = false;
        replyTrackerRef.current = createReplyTrackerFromBaseline(wake.trackerBaseline, {
          sawTurnStart: isChatActive || wake.reason === "tail_bubble",
        });
        listeningBaselineRef.current = null;
        streamDoneRef.current = false;
        awaitingReplyRef.current = true;
        setError(null);
        setCaption("");
        setVoiceState("thinking");
      } else {
        const nextDeferred = wake.deferredIds ?? [];
        const prevDeferredCount = deferredDictateIdsRef.current.length;
        deferredDictateIdsRef.current = nextDeferred;
        setDictatePendingUpdatesCount(nextDeferred.length);
        if (
          prevDeferredCount === 0 &&
          nextDeferred.length > 0 &&
          !pausedAwayRef.current &&
          !mutedRef.current &&
          !heardSpeechRef.current &&
          !speechCandidateRef.current
        ) {
          playEarcon("update");
        }
        if (deferredWakeTimerRef.current !== null) {
          clearTimeout(deferredWakeTimerRef.current);
          deferredWakeTimerRef.current = null;
        }
        if (wake.retryAfterMs && wake.retryAfterMs > 0) {
          deferredWakeTimerRef.current = setTimeout(() => {
            deferredWakeTimerRef.current = null;
            setDeferredWakeFlushNonce((n) => n + 1);
          }, wake.retryAfterMs);
        }
        // Safety net: if the turn ended while stuck in "thinking" or "blocked" with nothing in flight, resume listening.
        if (
          (stateRef.current === "thinking" || stateRef.current === "blocked") &&
          !isChatActive &&
          !isTurnPending &&
          !transcribeAbortRef.current &&
          !submitInFlightRef.current &&
          !committingDraftRef.current &&
          !ttsPlayingRef.current &&
          !thinkingAckPlayingRef.current &&
          ttsQueueRef.current.length === 0
        ) {
          setCaption("");
          beginListeningRef.current({ preserveDraft: true });
        }
        return;
      }
    }

    if (!replyTrackerRef.current) {
      replyTrackerRef.current = createReplyTracker(assistantMessages, { sawTurnStart: isChatActive });
    }

    const activeVerbosity = effectiveVerbosityRef.current;

    if (activeVerbosity === "full") {
      const step = stepReplyTracker(replyTrackerRef.current, assistantMessages, {
        isChatActive,
        isTurnPending: isTurnPending || submitInFlightRef.current,
        isBlocked: false,
      });
      replyTrackerRef.current = step.next;
      if (step.sawNewOutput) {
        sawPostArmOutputRef.current = true;
        cancelThinkingAck({ stopAudio: false });
      }

      if (step.chunks.length > 0 && shouldQueueTtsForGen(ttsGenRef.current, ttsFailedGenRef.current)) {
        enqueueSpeechChunks(step.chunks);
      }

      syncReplyGuard();

      streamDoneRef.current = step.finished;
      if (step.finished) {
        if (!ttsPlayingRef.current && !thinkingAckPlayingRef.current && ttsQueueRef.current.length === 0) {
          finishAwaitingReplyAndListen();
        }
      }
    } else {
      // Dual-channel Dictate split (summary / quiet): screen streams verbatim untouched; voice speaks
      // short replies (<= 280 stripped chars) verbatim or summarizes long / coalesced replies with a pull offer.
      const turnBubbles = collectTurnAssistantBubbles(replyTrackerRef.current, assistantMessages);
      const sawNewOutput = turnBubbles.length > 0;
      const sawTurnStart = replyTrackerRef.current.sawTurnStart || isChatActive || sawNewOutput;
      const finished = sawTurnStart && !isChatActive && !(isTurnPending || submitInFlightRef.current);
      if (sawTurnStart !== replyTrackerRef.current.sawTurnStart) {
        replyTrackerRef.current = { ...replyTrackerRef.current, sawTurnStart };
      }
      if (sawNewOutput) {
        sawPostArmOutputRef.current = true;
        cancelThinkingAck({ stopAudio: false });
      }

      syncReplyGuard();

      if (finished && !streamDoneRef.current) {
        streamDoneRef.current = true;
        const settled = stepReplyTracker(replyTrackerRef.current, assistantMessages, {
          isChatActive: false,
          isTurnPending: false,
          isBlocked: false,
        });
        replyTrackerRef.current = settled.next;

        const speakableBubbles = turnBubbles.filter((b) => stripMarkdownForSpeech(b.text).length > 0);
        const wakeMeta = dictateWakeMetaRef.current;
        dictateWakeMetaRef.current = null;

        if (speakableBubbles.length === 0) {
          if (!ttsPlayingRef.current && !thinkingAckPlayingRef.current && ttsQueueRef.current.length === 0) {
            finishAwaitingReplyAndListen();
          }
        } else {
          const combinedRaw = speakableBubbles.map((b) => b.text).join("\n\n");
          const combinedStripped = stripMarkdownForSpeech(combinedRaw);
          const isUnsolicited = !turnWasUserInitiatedRef.current;
          const isQuietP1HeadsUp =
            activeVerbosity === "quiet" && isUnsolicited && wakeMeta?.highestPriority === 1;
          const isCoalescedOrchBatch =
            isUnsolicited &&
            isOrchestratorThreadRef.current &&
            (speakableBubbles.length > 1 || isQuietP1HeadsUp);
          const latestBubble = speakableBubbles[speakableBubbles.length - 1];

          const recordSummarizedTarget = () => {
            const activePullThread = voiceThreadIdRef.current ?? activeThreadIdRef.current;
            if (pullStateThreadIdRef.current !== activePullThread) {
              summarizedTextByIdRef.current.clear();
              lastRundownMessagesRef.current = [];
              pullStateThreadIdRef.current = activePullThread;
            }
            lastSummarizedMessageIdRef.current = latestBubble.id;
            setLastSummarizedMessageId(latestBubble.id);
            lastPullOfferAtRef.current = Date.now();
            const map = summarizedTextByIdRef.current;
            for (const b of speakableBubbles) {
              map.set(b.id, b.text);
            }
            while (map.size > 20) {
              const oldest = map.keys().next().value;
              if (oldest === undefined) break;
              map.delete(oldest);
            }
            if (speakableBubbles.length > 1 || isCoalescedOrchBatch) {
              lastRundownMessagesRef.current = speakableBubbles.map((b) => ({ ...b }));
              lastRundownMessagesAtRef.current = Date.now();
            }
          };

          const explicitSpoken = extractExplicitSpokenSummary(combinedRaw);
          if (explicitSpoken) {
            recordSummarizedTarget();
            const needsOffer =
              combinedStripped.length > explicitSpoken.length + 24 || speakableBubbles.length > 1;
            const spokenLine = needsOffer
              ? appendSpokenPullOffer(explicitSpoken, { coalesced: isCoalescedOrchBatch })
              : explicitSpoken;
            if (shouldQueueTtsForGen(ttsGenRef.current, ttsFailedGenRef.current)) {
              enqueueSpeechChunks([spokenLine]);
            }
          } else if (
            speakableBubbles.length === 1 &&
            combinedStripped.length <= (isQuietP1HeadsUp ? 160 : VOICE_SHORT_REPLY_MAX_CHARS)
          ) {
            const directChunks = extractSpeakableChunks(combinedRaw, 0, { flush: true }).chunks;
            if (directChunks.length > 0 && shouldQueueTtsForGen(ttsGenRef.current, ttsFailedGenRef.current)) {
              enqueueSpeechChunks(directChunks);
            } else if (!ttsPlayingRef.current && !thinkingAckPlayingRef.current && ttsQueueRef.current.length === 0) {
              finishAwaitingReplyAndListen();
            }
          } else {
            recordSummarizedTarget();
            const gen = ttsGenRef.current;
            summarizingRef.current = true;
            const ctrl = new AbortController();
            summarizeAbortRef.current = ctrl;
            const clientTimeoutMs = Math.max(50, summarizeTimeoutMs ?? 1_500);
            const timeoutHandle = setTimeout(() => {
              ctrl.abort();
            }, clientTimeoutMs);
            void (async () => {
              let summaryText = "";
              try {
                const res = await fetch("/api/voice/summarize", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    text: combinedRaw.slice(0, VOICE_SUMMARIZE_CLIENT_MAX_CHARS),
                    verbosity: activeVerbosity,
                    isOrchestratorThread: isOrchestratorThreadRef.current,
                    coalescedCount: speakableBubbles.length,
                  }),
                  signal: ctrl.signal,
                });
                if (res.ok) {
                  const data = (await res.json().catch(() => null)) as { summary?: unknown } | null;
                  if (typeof data?.summary === "string" && data.summary.trim()) {
                    summaryText = data.summary.trim();
                  }
                }
              } catch {
                // Fall back deterministically below on timeout, abort, or network failure.
              } finally {
                clearTimeout(timeoutHandle);
                if (summarizeAbortRef.current === ctrl) {
                  summarizeAbortRef.current = null;
                }
              }

              if (!activeSessionRef.current || pausedAwayRef.current || ttsGenRef.current !== gen) {
                return;
              }
              summarizingRef.current = false;

              if (!summaryText) {
                summaryText = condenseSummary(combinedRaw, { verbosity: activeVerbosity });
              }
              const spokenLine = appendSpokenPullOffer(summaryText, { coalesced: isCoalescedOrchBatch });
              if (spokenLine && shouldQueueTtsForGen(gen, ttsFailedGenRef.current)) {
                enqueueSpeechChunks([spokenLine]);
              } else if (!ttsPlayingRef.current && !thinkingAckPlayingRef.current && ttsQueueRef.current.length === 0) {
                finishAwaitingReplyAndListen();
              }
            })();
          }
        }
      }
    }
  }, [
    activeThreadId,
    assistantMessages,
    isChatActive,
    isTurnPending,
    isWorkspaceSession,
    isOrchestratorThread,
    effectiveVerbosity,
    deferredWakeFlushNonce,
    dictateQuietSettleMs,
    dictateHeadsUpCooldownMs,
    summarizeTimeoutMs,
    transcriptReady,
    blocked,
    armForReply,
    cancelThinkingAck,
    clearSpeechQueue,
    closeStreamingGate,
    commitStreamingOrBatchSegment,
    enqueueSpeechChunks,
    finishAwaitingReplyAndListen,
    clearReplyGuardTimer,
    playEarcon,
    setHeardSpeechState,
    setVoiceState,
    stopRecorder,
    syncReplyGuard,
    transcribeSegmentInBackground,
  ]);

  const stop = useCallback(() => {
    sessionGenRef.current += 1;
    activeSessionRef.current = false;
    voiceThreadIdRef.current = null;
    pausedAwayRef.current = false;
    ambientLiveConnectingRef.current = false;
    clearAmbientFollowUpWindow();
    stopAmbientLiveStandby();
    if (deferredWakeTimerRef.current !== null) {
      clearTimeout(deferredWakeTimerRef.current);
      deferredWakeTimerRef.current = null;
    }
    deferredDictateIdsRef.current = [];
    lastDictateSpeechStoppedAtRef.current = null;
    lastDictateHeadsUpAtRef.current = null;
    setDictatePendingUpdatesCount(0);
    liveVoiceRef.current.disconnect({ keepalive: true });
    closeStreamingGate({ clearBuffer: true, clearRing: true });
    void streamingAdapterRef.current?.disconnect();
    streamingAdapterRef.current = null;
    streamingFallbackRef.current = false;
    streamingDrainingRef.current = false;
    stopRecorder("discard");
    resetDraft();
    transcribeAbortRef.current?.abort();
    transcribeAbortRef.current = null;
    clearSpeechQueue();
    dspPlayerRef.current?.dispose();
    dspPlayerRef.current = null;

    workletCaptureRef.current?.dispose();
    workletCaptureRef.current = null;
    if (micSourceRef.current) {
      try { micSourceRef.current.disconnect(); } catch { /* noop */ }
      micSourceRef.current = null;
    }
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    inputAnalyserRef.current = null;
    teardownOutputChain();
    void audioCtxRef.current?.close().catch(() => {});
    audioCtxRef.current = null;

    mutedRef.current = false;
    commitTokenRef.current += 1;
    submitTokenRef.current += 1;
    submitInFlightRef.current = false;
    committingDraftRef.current = false;
    speechCandidateRef.current = false;
    prevBlockedRef.current = false;
    prevIsChatActiveRef.current = isChatActiveRef.current;
    listeningBaselineRef.current = null;
    suppressAutoWakeUntilIdleRef.current = false;
    setVoiceThreadId(null);
    setMuted(false);
    setHeardSpeechState(false);
    setCaption("");
    setInterimText("");
    setError(null);
    setActiveDictateEngine(prefsRef.current.dictateEngine);
    setVoiceState("idle");
  }, [clearAmbientFollowUpWindow, clearSpeechQueue, closeStreamingGate, resetDraft, setHeardSpeechState, setVoiceState, stopAmbientLiveStandby, stopRecorder, teardownOutputChain]);

  const start = useCallback(async () => {
    if (!available) return;
    if (activeSessionRef.current) {
      if (voiceThreadIdRef.current !== null && voiceThreadIdRef.current !== activeThreadIdRef.current) {
        stop();
      } else {
        return;
      }
    }
    if (readAloudMessageIdRef.current !== null) {
      clearSpeechQueue();
    }
    if (!activeSessionRef.current && audioCtxRef.current) {
      teardownOutputChain();
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    const gen = ++sessionGenRef.current;
    const stale = () => gen !== sessionGenRef.current;
    const pinnedThread = activeThreadIdRef.current;
    resetPullState(pinnedThread);
    activeSessionRef.current = true;
    voiceThreadIdRef.current = pinnedThread;
    pausedAwayRef.current = false;
    mutedRef.current = false;
    commitTokenRef.current += 1;
    submitTokenRef.current += 1;
    streamingFallbackRef.current = false;
    streamingGateOpenRef.current = false;
    streamingDrainingRef.current = false;
    streamingGateRequestedRef.current = null;
    streamingPendingReopenRef.current = null;
    submitInFlightRef.current = false;
    committingDraftRef.current = false;
    speechCandidateRef.current = false;
    clearAmbientFollowUpWindow();
    resetDraft();
    prevBlockedRef.current = false;
    prevIsChatActiveRef.current = isChatActiveRef.current;
    listeningBaselineRef.current = null;
    suppressAutoWakeUntilIdleRef.current = isWorkspaceSessionRef.current && (isChatActiveRef.current || isTurnPendingRef.current);
    setVoiceThreadId(pinnedThread);
    setMuted(false);
    setHeardSpeechState(false);
    setInterimText("");
    setError(null);
    setCaption("");
    setVoiceState("connecting");

    // Create AudioContext synchronously inside the click gesture so playback isn't autoplay-blocked.
    let ctx: AudioContext | null = null;
    try {
      ctx = new AudioContext();
      if (ctx.state === "suspended") void ctx.resume().catch(() => {});
    } catch {
      ctx = null;
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      void ctx?.close().catch(() => {});
      // A newer session owns the shared state now; don't tear it down.
      if (stale()) return;
      activeSessionRef.current = false;
      voiceThreadIdRef.current = null;
      pausedAwayRef.current = false;
      setVoiceThreadId(null);
      setVoiceState("idle");
      setCaption("");
      setError(micErrorMessage(err));
      return;
    }

    // Session may have been closed or superseded while waiting for mic permission.
    if (stale() || !activeSessionRef.current) {
      stream.getTracks().forEach((t) => t.stop());
      void ctx?.close().catch(() => {});
      return;
    }

    streamRef.current = stream;
    if (mutedRef.current) {
      stream.getAudioTracks().forEach((t) => { t.enabled = false; });
    }
    const isLiveMode = prefsRef.current.mode === "live";
    let sourceNode: MediaStreamAudioSourceNode | null = null;
    if (ctx) {
      try {
        const inputAnalyser = ctx.createAnalyser();
        inputAnalyser.fftSize = 512;
        inputAnalyser.smoothingTimeConstant = 0.6;
        sourceNode = ctx.createMediaStreamSource(stream);
        sourceNode.connect(inputAnalyser);
        micSourceRef.current = sourceNode;

        audioCtxRef.current = ctx;
        inputAnalyserRef.current = inputAnalyser;

        // Pin 2: in Live mode, outputAnalyserRef is owned by useLiveVoice (tapping remoteStream WITHOUT audioCtx.destination).
        setupOutputBus(ctx, !isLiveMode);
      } catch {
        void ctx.close().catch(() => {});
        ctx = null;
        sourceNode = null;
        micSourceRef.current = null;
      }
    }

    if (isLiveMode) {
      if (isAmbientLiveActive()) {
        // Attach local AudioWorklet ring buffer paused so future idle/pause standby transitions have zero cold-start.
        if (ctx && sourceNode) {
          const attached = await attachWorkletCapture({
            audioCtx: ctx,
            sourceNode,
            captureOptions: {
              onMaxSegmentReached: () => {
                handleMaxSegmentFlushRef.current();
              },
            },
          });
          if (stale() || !activeSessionRef.current) {
            attached?.dispose();
            stream.getTracks().forEach((t) => t.stop());
            void ctx.close().catch(() => {});
            return;
          }
          attached?.setPaused(true);
          workletCaptureRef.current = attached;
        }
        if (voiceThreadIdRef.current !== activeThreadIdRef.current) {
          pausedAwayRef.current = true;
          stream.getAudioTracks().forEach((t) => { t.enabled = false; });
          workletCaptureRef.current?.setPaused(true);
          liveVoiceRef.current.seedWatermarks();
          setCaption("");
          setVoiceState("listening");
          return;
        }
        if (mutedRef.current) {
          stream.getAudioTracks().forEach((t) => { t.enabled = false; });
          workletCaptureRef.current?.setPaused(true);
          liveVoiceRef.current.seedWatermarks();
          setCaption("Tap the mic button to resume");
          setVoiceState("listening");
          return;
        }
        // Clicking Voice is an explicit wake gesture: connect Live awake immediately; idle or voice pause sleeps to standby.
        const ok = await liveVoiceRef.current.connect({
          threadId: pinnedThread,
          stream,
          audioCtx: ctx,
          muted: false,
        });
        if (
          !ok &&
          !stale() &&
          activeSessionRef.current &&
          !pausedAwayRef.current &&
          !mutedRef.current &&
          isAmbientLiveActive()
        ) {
          liveVoiceRef.current.seedWatermarks();
          beginAmbientLiveStandby({ preserveError: true });
        }
        return;
      }
      // Pin 2: Non-ambient Live mode skips Dictate AudioWorklet, MediaRecorder, Dictate streaming STT, and /api/voice/speak.
      if (voiceThreadIdRef.current !== activeThreadIdRef.current) {
        pausedAwayRef.current = true;
        stream.getAudioTracks().forEach((t) => { t.enabled = false; });
        setCaption("");
        setVoiceState("listening");
        return;
      }
      await liveVoiceRef.current.connect({
        threadId: pinnedThread,
        stream,
        audioCtx: ctx,
        muted: mutedRef.current,
      });
      return;
    }

    void loadVoiceConfig();

    if (ctx && sourceNode) {
      const attached = await attachWorkletCapture({
        audioCtx: ctx,
        sourceNode,
        captureOptions: {
          onMaxSegmentReached: () => {
            handleMaxSegmentFlushRef.current();
          },
        },
      });
      if (stale() || !activeSessionRef.current) {
        attached?.dispose();
        stream.getTracks().forEach((t) => t.stop());
        void ctx.close().catch(() => {});
        return;
      }
      workletCaptureRef.current = attached;
    }

    // If the user switched threads while granting mic permission, stay paused until they return.
    if (voiceThreadIdRef.current !== activeThreadIdRef.current) {
      pausedAwayRef.current = true;
      stream.getAudioTracks().forEach((t) => { t.enabled = false; });
      workletCaptureRef.current?.setPaused(true);
      syncActiveEngineUi();
      setCaption("");
      setVoiceState("listening");
      return;
    }

    // If the session is already mid-turn when mic setup finishes, keep listening instead of hijacking.
    if (isWorkspaceSessionRef.current && (isChatActiveRef.current || isTurnPendingRef.current)) {
      suppressAutoWakeUntilIdleRef.current = true;
    }
    prevIsChatActiveRef.current = isChatActiveRef.current;
    syncActiveEngineUi();
    setCaption("");
    // Clicking Voice is an explicit wake gesture: open the Ambient follow-up window immediately unless muted, away, or blocked.
    if (
      isAmbientDictateActive() &&
      !mutedRef.current &&
      !pausedAwayRef.current &&
      !draftPausedRef.current &&
      !blockedRef.current?.dialogUp
    ) {
      openAmbientFollowUpWindow();
    }
    beginListening({ playEarcon: true });
  }, [available, beginAmbientLiveStandby, beginListening, clearAmbientFollowUpWindow, clearSpeechQueue, isAmbientDictateActive, isAmbientLiveActive, loadVoiceConfig, openAmbientFollowUpWindow, resetDraft, resetPullState, setHeardSpeechState, setVoiceState, setupOutputBus, stop, syncActiveEngineUi, teardownOutputChain]);

  const toggleMute = useCallback(() => {
    if (!activeSessionRef.current) return;
    const nextMuted = !mutedRef.current;
    mutedRef.current = nextMuted;
    setMuted(nextMuted);
    streamRef.current?.getAudioTracks().forEach((t) => { t.enabled = !pausedAwayRef.current && !nextMuted; });

    if (prefsRef.current.mode === "live") {
      if (isAmbientLiveActive() && !liveVoiceRef.current.isConnected()) {
        if (nextMuted) {
          stopAmbientLiveStandby();
          clearAmbientFollowUpWindow();
          playEarcon("paused");
          if (!pausedAwayRef.current) setCaption("Tap the mic button to resume");
        } else if (!pausedAwayRef.current) {
          playEarcon("ready");
          beginAmbientLiveStandby();
        }
        return;
      }
      if (nextMuted) {
        clearAmbientFollowUpWindow();
        liveVoiceRef.current.setGated(true, "muted");
        playEarcon("paused");
        if (!pausedAwayRef.current) setCaption("Tap the mic button to resume");
      } else if (!pausedAwayRef.current) {
        if (liveVoiceRef.current.suspended || !liveVoiceRef.current.isConnected()) {
          void activateLiveOnCurrentSession();
        } else {
          liveVoiceRef.current.setGated(false, "muted");
          playEarcon("ready");
          setCaption("");
        }
      }
      return;
    }

    if (nextMuted) {
      clearAmbientFollowUpWindow();
      workletCaptureRef.current?.setPaused(true);
      closeStreamingGate({ clearBuffer: true, clearRing: true });
      playEarcon("paused");
      if (stateRef.current === "listening") {
        stopRecorder("discard");
        if (!pausedAwayRef.current) setCaption("Tap the mic button to resume");
      }
    } else if (stateRef.current === "listening" && !pausedAwayRef.current) {
      workletCaptureRef.current?.setPaused(draftPausedRef.current);
      setCaption("");
      beginListening({ preserveDraft: true, playEarcon: true });
    }
  }, [
    activateLiveOnCurrentSession,
    beginAmbientLiveStandby,
    beginListening,
    clearAmbientFollowUpWindow,
    closeStreamingGate,
    isAmbientLiveActive,
    playEarcon,
    stopAmbientLiveStandby,
    stopRecorder,
  ]);

  const pauseRamble = useCallback(() => {
    if (
      !activeSessionRef.current ||
      pausedAwayRef.current ||
      stateRef.current !== "listening" ||
      draftPausedRef.current
    ) {
      return;
    }
    draftPausedRef.current = true;
    setDraftPaused(true);
    playEarcon("paused");

    const worklet = workletCaptureRef.current;
    if (worklet) {
      const listener = activeWorkletListenerRef.current;
      activeWorkletListenerRef.current = null;
      listener?.stopVad();
      commitStreamingOrBatchSegment({
        takeOptions: { trimSilence: true, includeRingFallback: true, keepCapturing: false },
        playChunkEarcon: false,
        pauseWorkletAfterDrain: true,
        trimTrailingMs: computeTrimTrailingMs(lastVoicedAtRef.current),
      });
      worklet.capture.setPaused(true);
      speechCandidateRef.current = false;
      setHeardSpeechState(false);
    } else {
      const handle = activeRecorderRef.current;
      if (handle && handle.recorder.state === "recording") {
        const shouldKeep = heardSpeechRef.current || speechCandidateRef.current;
        stopRecorder(shouldKeep ? "draft" : "discard");
      } else {
        stopRecorder("discard");
      }
    }

    setCaption("Tap Resume to continue, or Send when ready");
  }, [commitStreamingOrBatchSegment, playEarcon, setHeardSpeechState, stopRecorder]);

  const resumeRamble = useCallback(() => {
    if (!activeSessionRef.current || pausedAwayRef.current || !draftPausedRef.current) return;
    draftPausedRef.current = false;
    setDraftPaused(false);
    if (mutedRef.current) {
      mutedRef.current = false;
      setMuted(false);
      streamRef.current?.getAudioTracks().forEach((t) => { t.enabled = true; });
    }
    setError(null);
    setCaption("");
    beginListening({ preserveDraft: true, playEarcon: true });
  }, [beginListening]);

  const cancelDraft = useCallback(() => {
    if (!activeSessionRef.current || pausedAwayRef.current) return;
    const wasCommitting = committingDraftRef.current;
    commitTokenRef.current += 1;
    committingDraftRef.current = false;
    dictateSpeechStoppedPerfRef.current = null;
    transcribeAbortRef.current?.abort();
    transcribeAbortRef.current = null;
    closeStreamingGate({ clearBuffer: true, clearRing: true });
    stopRecorder("discard");
    workletCaptureRef.current?.capture.discardUtterance({ clearRing: true });
    resetDraft();
    playEarcon("paused");
    setError(null);
    setCaption("");
    if ((stateRef.current === "listening" || (wasCommitting && stateRef.current === "thinking")) && !mutedRef.current) {
      beginListening({ preserveDraft: false });
    } else if (wasCommitting && stateRef.current === "thinking" && mutedRef.current) {
      setVoiceState("listening");
      setCaption("Tap the mic button to resume");
    }
  }, [beginListening, closeStreamingGate, playEarcon, resetDraft, setVoiceState, stopRecorder]);

  const sendNow = useCallback(() => {
    if (!activeSessionRef.current || pausedAwayRef.current || stateRef.current !== "listening") return;
    if (prefsRef.current.mode === "live") {
      if (prefsRef.current.cadence === "manual" && !mutedRef.current) {
        liveVoiceRef.current.sendNow();
      }
      return;
    }
    const hasDraftOrPending =
      draftStateRef.current.slots.length > 0 || segmentPromisesRef.current.size > 0;
    if (mutedRef.current && !hasDraftOrPending && !draftPausedRef.current) return;

    if (draftPausedRef.current) {
      draftPausedRef.current = false;
      setDraftPaused(false);
      if (hasDraftOrPending) {
        void commitCurrentTurn(null);
      } else if (!mutedRef.current) {
        beginListening({ preserveDraft: false });
      }
      return;
    }

    const worklet = workletCaptureRef.current;
    if (worklet) {
      const listener = activeWorkletListenerRef.current;
      activeWorkletListenerRef.current = null;
      listener?.stopVad();
      speechCandidateRef.current = false;
      setHeardSpeechState(false);
      const commitRes = commitStreamingOrBatchSegment({
        takeOptions: {
          trimSilence: true,
          keepIfSilent: false,
          includeRingFallback: true,
          keepCapturing: false,
        },
        playChunkEarcon: false,
        forFinalCommit: true,
        trimTrailingMs: computeTrimTrailingMs(lastVoicedAtRef.current),
      });
      if (!commitRes.queued && !commitRes.finalClip && !hasDraftOrPending) {
        beginListening({ preserveDraft: false });
        return;
      }
      void commitCurrentTurn(commitRes.finalClip);
      return;
    }

    const handle = activeRecorderRef.current;
    if (handle && handle.recorder.state === "recording") {
      handle.stopVad();
      handle.stopMode = "submit";
      handle.recorder.stop();
    } else if (hasDraftOrPending) {
      void commitCurrentTurn(null);
    }
  }, [beginListening, commitCurrentTurn, commitStreamingOrBatchSegment, setHeardSpeechState]);

  const bargeIn = useCallback((opts?: { skipStopGeneration?: boolean; preRollMs?: number; armUtteranceImmediately?: boolean }) => {
    if (!activeSessionRef.current || pausedAwayRef.current) return;
    if (prefsRef.current.mode === "live") {
      liveVoiceRef.current.bargeIn();
      return;
    }
    // Stopping while only the thinking ack is playing silences the ack and returns to thinking without aborting generation.
    if (thinkingAckPlayingRef.current && !ttsPlayingRef.current && ttsQueueRef.current.length === 0) {
      cancelThinkingAck({ stopAudio: true });
      setError(null);
      if (blockedRef.current?.dialogUp) {
        setVoiceState("blocked");
        setCaption(formatBlockedCaption(blockedRef.current));
      } else if (awaitingReplyRef.current && !streamDoneRef.current) {
        setVoiceState("thinking");
        setCaption("");
        syncReplyGuardRef.current();
      } else {
        awaitingReplyRef.current = false;
        turnWasUserInitiatedRef.current = false;
        replyTrackerRef.current = null;
        streamDoneRef.current = false;
        setCaption("");
        beginListening({ preRollMs: opts?.preRollMs, armUtteranceImmediately: opts?.armUtteranceImmediately });
      }
      return;
    }
    const prevState = stateRef.current;
    const shouldSuppress = isWorkspaceSessionRef.current && (isChatActiveRef.current || isTurnPendingRef.current);
    transcribeAbortRef.current?.abort();
    transcribeAbortRef.current = null;
    if (committingDraftRef.current) {
      commitTokenRef.current += 1;
      committingDraftRef.current = false;
      resetDraft();
    }
    clearSpeechQueue();
    if (prevState === "speaking") {
      playEarcon("stopped");
    }
    const { stopGeneration } = planBargeIn({
      isChatActive: isChatActiveRef.current,
      skipStopGeneration: opts?.skipStopGeneration,
      isWorkspaceSession: isWorkspaceSessionRef.current,
      voiceState: prevState,
    });
    if (stopGeneration) {
      onStopGenerationRef.current?.();
    }
    suppressAutoWakeUntilIdleRef.current = shouldSuppress;
    prevIsChatActiveRef.current = isChatActiveRef.current;
    setError(null);
    setCaption("");
    bargeInArmedSpeechStopRef.current = prevState === "speaking" && Boolean(opts?.armUtteranceImmediately);
    beginListening({
      preRollMs: opts?.preRollMs ?? DEFAULT_PRE_ROLL_MS,
      armUtteranceImmediately: Boolean(opts?.armUtteranceImmediately),
    });
  }, [beginListening, cancelThinkingAck, clearSpeechQueue, playEarcon, resetDraft, setVoiceState]);

  bargeInRef.current = bargeIn;

  // Finger contact near the phone mic reads as loud audio, so touches and scrolls pause barge-in.
  // Tracked for the hook's lifetime so a finger already down when playback starts still counts.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const gesture = gestureRef.current;
    const onTouchStart = () => { gesture.touching = true; gesture.lastGestureAt = Date.now(); };
    const onTouchEnd = (e: TouchEvent) => { gesture.touching = e.touches.length > 0; gesture.lastGestureAt = Date.now(); };
    const onGesture = () => { gesture.lastGestureAt = Date.now(); };
    const opts: AddEventListenerOptions = { capture: true, passive: true };
    document.addEventListener("touchstart", onTouchStart, opts);
    document.addEventListener("touchmove", onGesture, opts);
    document.addEventListener("touchend", onTouchEnd, opts);
    document.addEventListener("touchcancel", onTouchEnd, opts);
    document.addEventListener("scroll", onGesture, opts);
    return () => {
      document.removeEventListener("touchstart", onTouchStart, opts);
      document.removeEventListener("touchmove", onGesture, opts);
      document.removeEventListener("touchend", onTouchEnd, opts);
      document.removeEventListener("touchcancel", onTouchEnd, opts);
      document.removeEventListener("scroll", onGesture, opts);
    };
  }, []);

  // Voice-activated barge-in monitor while TTS playback is active (Dictate mode only; disabled in Ambient mode).
  useEffect(() => {
    if (
      prefs.mode === "live" ||
      state !== "speaking" ||
      muted ||
      pausedAway ||
      !prefs.voiceBargeIn ||
      (prefs.ambientMode && ambientSupported) ||
      !activeSessionRef.current
    ) {
      return;
    }
    const analyser = inputAnalyserRef.current;
    if (!analyser) return;

    const buf = new Uint8Array(analyser.fftSize);
    let bargeState = createBargeInVadState(Date.now());
    const gesture = gestureRef.current;
    debugBus.setGauges({
      bargeWatchActive: true,
      bargeThreshold: DEFAULT_BARGE_IN_VAD_CONFIG.speechThreshold,
    });
    const timer = setInterval(() => {
      if (
        !activeSessionRef.current ||
        pausedAwayRef.current ||
        mutedRef.current ||
        !prefsRef.current.voiceBargeIn ||
        isAmbientEnabled() ||
        stateRef.current !== "speaking"
      ) {
        clearInterval(timer);
        return;
      }
      // Skip automatic voice barge-in while only the short thinking ack is playing.
      if (thinkingAckPlayingRef.current && !ttsPlayingRef.current) {
        bargeState = createBargeInVadState(Date.now());
        return;
      }
      // Skip it during and just after a touch or scroll, restarting the loudness count afterwards.
      if (isGestureHoldActive(gesture, Date.now())) {
        bargeState = { ...createBargeInVadState(Date.now()), startedAt: bargeState.startedAt };
        return;
      }
      const analyserRms = computeRms(analyser, buf);
      const workletRms = workletCaptureRef.current?.capture.getLatestRms() ?? 0;
      const rms = Math.max(analyserRms, workletRms);
      debugBus.setGauges({
        micRms: analyserRms,
        vadEffectiveRms: rms,
        bargeWatchActive: true,
        bargeThreshold: DEFAULT_BARGE_IN_VAD_CONFIG.speechThreshold,
      });
      const now = Date.now();
      const res = stepBargeInVad(bargeState, rms, now);
      bargeState = res.next;
      if (res.shouldBargeIn) {
        clearInterval(timer);
        debugBus.emit({
          kind: "barge",
          code: "barge_triggered",
          label: "Barge-in triggered",
          detail: "dictate",
        });
        const elapsedMs = res.next.loudStartedAt !== null ? now - res.next.loudStartedAt : 350;
        const preRollMs = Math.min(DEFAULT_PRE_ROLL_MS, Math.max(150, elapsedMs + 150));
        bargeInRef.current({
          skipStopGeneration: isWorkspaceSessionRef.current,
          preRollMs,
          armUtteranceImmediately: true,
        });
      }
    }, VAD_POLL_MS);

    return () => {
      clearInterval(timer);
      debugBus.setGauges({ bargeWatchActive: false });
    };
  }, [state, muted, pausedAway, prefs.mode, prefs.voiceBargeIn, prefs.ambientMode, ambientSupported, isAmbientEnabled, debugBus]);

  // Ambient Dictate wake watch: while a turn is thinking or speaking, wake-check speech and send addressed speech as a steer.
  const ambientWakeWatchSeqRef = useRef(0);
  const wakeSteerChainRef = useRef<Promise<void>>(Promise.resolve());
  const sendAmbientWakeSteer = useCallback((
    steerText: string,
    turnId: string,
    opts?: { midTurn?: boolean; cancelSpeechBeforeSubmit?: boolean },
  ): Promise<void> => {
    const wakeOk = () =>
      activeSessionRef.current && !pausedAwayRef.current && !mutedRef.current && isAmbientDictateActive();
    // Never merge into a commit already in flight or a draft the regular listener is building.
    const busy = () =>
      committingDraftRef.current || draftStateRef.current.slots.length > 0 || segmentPromisesRef.current.size > 0;
    const deadline = Date.now() + wakeSteerQueueMaxMsRef.current;
    const prev = wakeSteerChainRef.current;
    const run = async () => {
      if (busy()) {
        debugBus.emit({ kind: "verdict", code: "steer_queued", label: "Mid-turn steer queued", text: steerText, turnId, redactable: true });
      }
      let waitTimer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        prev,
        new Promise<void>((r) => { waitTimer = setTimeout(r, Math.max(0, deadline - Date.now())); }),
      ]);
      if (waitTimer !== null) clearTimeout(waitTimer);
      while (busy() && wakeOk() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!wakeOk()) return;
      if (busy() || Date.now() >= deadline) {
        debugBus.emit({ kind: "verdict", code: "steer_dropped", label: "Mid-turn steer dropped (busy)", text: steerText, turnId, redactable: true });
        showVoiceToast("Didn't send that steer — say it again.");
        playEarcon("error");
        return;
      }
      // Pure voice-output commands ("slow down", "go quiet") adjust playback/verbosity without touching the running turn.
      const outputCmd = matchVoiceOutputCommand(steerText, {
        ...prefsRef.current,
        verbosity: effectiveVerbosityRef.current,
      });
      if (outputCmd.matched && outputCmd.pure) {
        applyVoiceOutputCommandPatch(outputCmd.patch);
        showVoiceToast(outputCmd.summary);
        playEarcon("ready");
        debugBus.emit({ kind: "verdict", code: "output_command", label: "Voice output command", text: steerText, turnId, redactable: true });
        return;
      }
      if (opts?.cancelSpeechBeforeSubmit) {
        cancelSpeech();
      }
      draftStateRef.current = createVoiceDraftState(steerText);
      const midTurn = opts?.midTurn !== undefined ? Boolean(opts.midTurn && isChatActiveRef.current) : isChatActiveRef.current;
      await commitCurrentTurn(null, { midTurn });
    };
    const next = run();
    wakeSteerChainRef.current = next.catch(() => {});
    return next;
  }, [applyVoiceOutputCommandPatch, cancelSpeech, commitCurrentTurn, debugBus, isAmbientDictateActive, playEarcon, showVoiceToast]);

  const decideAmbientWakeWatchClip = useCallback(async (
    clip: Blob,
    reservedAtMs: number,
    wakePhrase: string,
    prevVerdict: Promise<void>,
    startedWhileSpeaking: boolean,
  ): Promise<{ text: string; turnId: string; midTurn: boolean; cancelSpeechBeforeSubmit: boolean } | null> => {
    const turnId = `watch-${++ambientWakeWatchSeqRef.current}`;
    const initialWatchFollowUp = ambientWakeWatchFollowUpRef.current;
    const initiallyInFollowUp = Boolean(
      initialWatchFollowUp &&
      initialWatchFollowUp.until > 0 &&
      ambientFollowUpUntilRef.current === initialWatchFollowUp.until &&
      reservedAtMs >= initialWatchFollowUp.minReservedAtMs &&
      reservedAtMs <= initialWatchFollowUp.until,
    );
    const sentPrompt = initiallyInFollowUp ? undefined : buildWakeTranscribePrompt(wakePhrase);
    const controller = new AbortController();
    ambientWakeWatchControllersRef.current.add(controller);
    debugBus.emit({
      kind: "standby",
      code: "standby_transcribe",
      label: "Standby transcribe (mid-turn)",
      turnId,
      perfMs: perfNow(),
      counters: { standbyTranscribeCalls: 1 },
    });
    let text = "";
    let failed = false;
    try {
      text = await transcribeWavBlob(clip, controller.signal, { wakePrompt: !initiallyInFollowUp });
    } catch (err) {
      failed = true;
      if (!controller.signal.aborted) {
        debugBus.emit({
          kind: "standby",
          code: "standby_error",
          label: "Standby transcribe error",
          detail: (err instanceof Error ? err.message : "Transcription failed.").slice(0, 80),
          turnId,
        });
      }
    } finally {
      ambientWakeWatchControllersRef.current.delete(controller);
    }
    await prevVerdict;
    if (
      failed ||
      controller.signal.aborted ||
      !activeSessionRef.current ||
      pausedAwayRef.current ||
      mutedRef.current ||
      !isAmbientDictateActive()
    ) {
      return null;
    }
    if (sentPrompt && isTranscribePromptEcho(text, sentPrompt)) {
      debugBus.emit({ kind: "verdict", code: "echo", label: "Prompt echo ignored", text, turnId, redactable: true, counters: { droppedTurns: 1 } });
      return null;
    }
    const echoSince = reservedAtMs - ttsEchoWindowMsRef.current;
    const recentTts = recentTtsRef.current
      .filter((e) => e.endedAt === null || e.endedAt >= echoSince)
      .map((e) => e.text);
    const isSpeakingContext =
      startedWhileSpeaking ||
      stateRef.current === "speaking" ||
      ttsPlayingRef.current ||
      thinkingAckPlayingRef.current ||
      ttsQueueRef.current.length > 0;
    const wake = matchWakeWord(text, wakePhrase);
    const isSpeechStop =
      isSpeakingContext &&
      (matchAmbientSpeechStopWithTtsBleed(text, recentTts, { wakePhrase }) ||
        Boolean(
          wake.matched &&
            !wake.bareWake &&
            matchAmbientSpeechStop(wake.strippedText, { wakePhrase }),
        ));
    // Do not let TTS bleed discard a clip containing an explicit wake or a speech-stop command absent from TTS.
    const explicitUserWake = wake.matched && !hasWakePhraseInTexts(recentTts, wakePhrase);
    if (!explicitUserWake && !isSpeechStop && isLikelyTtsEcho(text, recentTts)) {
      debugBus.emit({ kind: "verdict", code: "tts_echo", label: "Own speech echo ignored", text, turnId, redactable: true, counters: { droppedTurns: 1 } });
      return null;
    }

    const stopSpeakingNow = (rawText: string) => {
      clearAmbientFollowUpWindow();
      cancelSpeech();
      playEarcon("stopped");
      showVoiceToast("Stopped reading");
      debugBus.emit({
        kind: "verdict",
        code: "speech_stopped",
        label: "Speech stopped",
        text: rawText,
        turnId,
      });
    };

    if (isSpeechStop) {
      stopSpeakingNow(text);
      return null;
    }

    // Re-check follow-up eligibility AFTER prevVerdict so a clip spoken right after a bare-wake
    // clip ("Hey Flint, [pause] check the build") sees the window Clip 1 just opened, while a window
    // already consumed by an earlier clip stays closed.
    const currentWatchFollowUp = ambientWakeWatchFollowUpRef.current;
    const acceptAsFollowUp = Boolean(
      currentWatchFollowUp &&
      currentWatchFollowUp.until > 0 &&
      ambientFollowUpUntilRef.current === currentWatchFollowUp.until &&
      reservedAtMs >= currentWatchFollowUp.minReservedAtMs &&
      reservedAtMs <= currentWatchFollowUp.until,
    );
    let steerText = "";
    if (acceptAsFollowUp) {
      steerText = text.trim();
      if (!steerText) return null;
      clearAmbientFollowUpWindow();
    } else {
      if (!wake.matched) {
        if (text.trim()) {
          debugBus.emit({ kind: "verdict", code: "no_wake_word", label: "No wake word", text, turnId, redactable: true, counters: { droppedTurns: 1 } });
        }
        return null;
      }
      debugBus.emit({
        kind: "verdict",
        code: wake.bareWake ? "bare_wake" : "wake_match",
        label: wake.bareWake ? "Bare wake word" : "Wake word matched",
        text,
        turnId,
        counters: { wakeMatches: 1 },
      });
      if (wake.bareWake) {
        if (isSpeakingContext) {
          cancelSpeech();
        }
        openAmbientFollowUpWindow({ playEarcon: true });
        ambientWakeWatchFollowUpRef.current =
          ambientFollowUpUntilRef.current > 0
            ? { until: ambientFollowUpUntilRef.current, minReservedAtMs: reservedAtMs }
            : null;
        return null;
      }
      steerText = wake.strippedText;
      if (!steerText) return null;
      clearAmbientFollowUpWindow();
    }

    const outputCmd = matchVoiceOutputCommand(steerText, {
      ...prefsRef.current,
      verbosity: effectiveVerbosityRef.current,
    });
    const isPureOutputCmd = outputCmd.matched && outputCmd.pure;
    return {
      text: steerText,
      turnId,
      midTurn: isChatActiveRef.current,
      cancelSpeechBeforeSubmit: isSpeakingContext && !isPureOutputCmd,
    };
  }, [
    cancelSpeech,
    clearAmbientFollowUpWindow,
    debugBus,
    isAmbientDictateActive,
    openAmbientFollowUpWindow,
    playEarcon,
    showVoiceToast,
    transcribeWavBlob,
  ]);

  const wakeVerdictChainRef = useRef<Promise<void>>(Promise.resolve());
  const handleAmbientWakeWatchClip = useCallback(async (
    clip: Blob,
    reservedAtMs: number,
    startedWhileSpeaking: boolean,
  ) => {
    const wakePhrase = getActiveAmbientWakePhrase();
    if (!wakePhrase) return;
    // Verdicts run in capture order even when transcriptions finish out of order.
    const prevVerdict = wakeVerdictChainRef.current;
    let releaseVerdict!: () => void;
    wakeVerdictChainRef.current = new Promise<void>((r) => { releaseVerdict = r; });
    try {
      const steer = await decideAmbientWakeWatchClip(clip, reservedAtMs, wakePhrase, prevVerdict, startedWhileSpeaking);
      if (steer) {
        const sent = sendAmbientWakeSteer(steer.text, steer.turnId, {
          midTurn: steer.midTurn,
          cancelSpeechBeforeSubmit: steer.cancelSpeechBeforeSubmit,
        });
        releaseVerdict();
        await sent;
      }
    } finally {
      releaseVerdict();
    }
  }, [decideAmbientWakeWatchClip, getActiveAmbientWakePhrase, sendAmbientWakeSteer]);

  const ambientWakeWatchWanted =
    prefs.mode === "dictate" &&
    prefs.ambientMode &&
    prefs.cadence !== "manual" &&
    ambientSupported &&
    (state === "thinking" || state === "speaking") &&
    !muted &&
    !draftPaused &&
    !pausedAway;

  useEffect(() => {
    if (!ambientWakeWatchWanted || !activeSessionRef.current) return;
    const stream = streamRef.current;
    if (!stream || stream.getAudioTracks().every((t) => t.readyState === "ended")) return;

    ambientWakeWatchFollowUpRef.current = null;
    let disposed = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    let disposeRecorder: (() => void) | null = null;
    const watching = () =>
      !disposed &&
      activeSessionRef.current &&
      !pausedAwayRef.current &&
      !mutedRef.current &&
      isAmbientDictateActive() &&
      (stateRef.current === "thinking" || stateRef.current === "speaking");
    // A permission dialog or question card is up; steers can't land, so don't capture or transcribe.
    const blockedNow = () => Boolean(blockedRef.current?.dialogUp);
    const isSpeechActiveNow = () =>
      stateRef.current === "speaking" ||
      ttsPlayingRef.current ||
      thinkingAckPlayingRef.current ||
      ttsQueueRef.current.length > 0;
    const analyser = inputAnalyserRef.current;
    const buf = analyser ? new Uint8Array(analyser.fftSize) : null;
    const vadConfig = () => {
      const cfg = resolveVadConfig(prefsRef.current, { chunkPauseMs: null });
      if (isSpeechActiveNow()) {
        return {
          ...cfg,
          minSpeechMs: Math.min(cfg.minSpeechMs, AMBIENT_SPEAKING_WATCH_MIN_SPEECH_MS),
          ...(cfg.silenceCommitMs !== null
            ? { silenceCommitMs: Math.min(cfg.silenceCommitMs, AMBIENT_SPEAKING_WATCH_MAX_SILENCE_MS) }
            : {}),
          maxTurnMs: Math.min(cfg.maxTurnMs, AMBIENT_SPEAKING_WATCH_MAX_TURN_MS),
        };
      }
      return cfg;
    };

    const worklet = workletCaptureRef.current;
    if (worklet) {
      const capture = worklet.capture;
      const unpausedByWatch = capture.isPaused;
      if (unpausedByWatch) worklet.setPaused(false);
      let vadState = createVadState(Date.now());
      let speechStartedAt: number | null = null;
      let startedWhileSpeaking = false;
      timer = setInterval(() => {
        if (!watching()) return;
        const now = Date.now();
        if (blockedNow()) {
          if (capture.isCapturing) capture.discardUtterance({ clearRing: false });
          vadState = createVadState(now);
          speechStartedAt = null;
          startedWhileSpeaking = false;
          return;
        }
        const analyserRms = analyser && buf ? computeRms(analyser, buf) : 0;
        const rms = Math.max(analyserRms, capture.getLatestRms());
        const res = stepVad(vadState, rms, now, vadConfig());
        vadState = res.next;
        if (res.next.speechStartedAt === null && !res.next.speechDetected && capture.isCapturing) {
          capture.discardUtterance({ clearRing: false });
          speechStartedAt = null;
          startedWhileSpeaking = false;
        }
        if (res.next.speechStartedAt !== null && !capture.isCapturing) {
          const speakingNow = isSpeechActiveNow();
          capture.beginUtterance({
            preRollMs: speakingNow ? AMBIENT_SPEAKING_WATCH_PRE_ROLL_MS : DEFAULT_PRE_ROLL_MS,
          });
          speechStartedAt = res.next.speechStartedAt;
          startedWhileSpeaking = speakingNow;
        }
        if (capture.isCapturing && isSpeechActiveNow()) {
          startedWhileSpeaking = true;
        }
        if (res.shouldCommit) {
          const clip = capture.takeSegment({
            trimSilence: true,
            keepIfSilent: false,
            includeRingFallback: true,
            keepCapturing: false,
          });
          const startedAt = speechStartedAt ?? now;
          const wasSpeaking = startedWhileSpeaking || isSpeechActiveNow();
          vadState = createVadState(now);
          speechStartedAt = null;
          startedWhileSpeaking = false;
          if (clip && clip.size > 0) void handleAmbientWakeWatchClip(clip, startedAt, wasSpeaking);
          return;
        }
        if (res.shouldRollover && !res.next.speechDetected) {
          capture.discardUtterance({ clearRing: false });
        }
      }, VAD_POLL_MS);
      disposeRecorder = () => {
        // Leave the capture alone once the regular listener owns it again.
        if (activeWorkletListenerRef.current !== null) return;
        if (capture.isCapturing) capture.discardUtterance({ clearRing: false });
        if (unpausedByWatch && workletCaptureRef.current === worklet) worklet.setPaused(true);
      };
    } else if (typeof MediaRecorder !== "undefined" && analyser && buf) {
      // Fallback path: one MediaRecorder per utterance when AudioWorklet is unavailable (older browsers, jsdom).
      const mimeType = pickRecorderMimeType((t) => MediaRecorder.isTypeSupported(t));
      // Each recorder carries its own keep flag, speech start, and speaking flag since stop() fires onstop asynchronously.
      let current: { rec: MediaRecorder; keep: boolean; wasSpeaking: boolean } | null = null;
      const startRecorder = (speechStartedAt: number): boolean => {
        try {
          const rec = new MediaRecorder(stream, {
            ...(mimeType ? { mimeType } : {}),
            audioBitsPerSecond: AUDIO_BITS_PER_SECOND,
          });
          const handle = { rec, keep: false, wasSpeaking: isSpeechActiveNow() };
          const recChunks: Blob[] = [];
          rec.ondataavailable = (e) => {
            if (e.data.size > 0) recChunks.push(e.data);
          };
          rec.onstop = () => {
            if (!handle.keep || disposed) return;
            const clip = new Blob(recChunks, { type: rec.mimeType || mimeType || recChunks[0]?.type || "" });
            if (clip.size > 0) void handleAmbientWakeWatchClip(clip, speechStartedAt, handle.wasSpeaking);
          };
          if (mimeType && mimeType.includes("mp4")) rec.start();
          else rec.start(250);
          current = handle;
          return true;
        } catch {
          current = null;
          return false;
        }
      };
      const stopRecorderLocal = (keep: boolean) => {
        const handle = current;
        current = null;
        if (!handle) return;
        handle.keep = keep;
        if (keep && isSpeechActiveNow()) handle.wasSpeaking = true;
        if (handle.rec.state !== "inactive") {
          try { handle.rec.stop(); } catch { /* already stopped */ }
        }
      };
      let vadState = createVadState(Date.now());
      timer = setInterval(() => {
        if (!watching()) return;
        const now = Date.now();
        if (blockedNow()) {
          stopRecorderLocal(false);
          vadState = createVadState(now);
          return;
        }
        const res = stepVad(vadState, computeRms(analyser, buf), now, vadConfig());
        vadState = res.next;
        if (res.next.speechStartedAt !== null && !current) {
          if (!startRecorder(res.next.speechStartedAt)) return;
        }
        if (current && isSpeechActiveNow()) {
          current.wasSpeaking = true;
        }
        if (res.next.speechStartedAt === null && !res.next.speechDetected && current) {
          stopRecorderLocal(false);
        }
        if (res.shouldCommit) {
          stopRecorderLocal(true);
          vadState = createVadState(now);
          return;
        }
        if (res.shouldRollover && !res.next.speechDetected) {
          stopRecorderLocal(false);
        }
      }, VAD_POLL_MS);
      disposeRecorder = () => stopRecorderLocal(false);
    } else {
      return;
    }

    setAmbientWakeWatchActive(true);
    debugBus.emit({ kind: "standby", code: "wake_watch_on", label: "Mid-turn wake watch on" });
    return () => {
      disposed = true;
      if (timer) clearInterval(timer);
      disposeRecorder?.();
      setAmbientWakeWatchActive(false);
    };
  }, [ambientWakeWatchWanted, debugBus, handleAmbientWakeWatchClip, isAmbientDictateActive]);

  // Abort mid-turn wake checks when the session stops or pauses away.
  const voiceIdle = state === "idle";
  useEffect(() => {
    if (!voiceIdle && !pausedAway && !muted) return;
    for (const controller of ambientWakeWatchControllersRef.current) controller.abort();
    ambientWakeWatchControllersRef.current.clear();
  }, [voiceIdle, pausedAway, muted]);

  // Resume AudioContext automatically when returning to the browser tab.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible" && activeSessionRef.current) {
        void audioCtxRef.current?.resume().catch(() => {});
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  // Tear down only when voice feature is disabled or when the pinned thread itself becomes ineligible.
  useEffect(() => {
    if (!activeSessionRef.current) return;
    if (!featureSupported) {
      stop();
      return;
    }
    if (!enabled && voiceThreadIdRef.current === activeThreadId) {
      stop();
    }
  }, [enabled, featureSupported, activeThreadId, stop]);

  useEffect(() => () => {
    if (activeSessionRef.current) {
      stop();
      return;
    }
    clearSpeechQueue();
    dspPlayerRef.current?.dispose();
    dspPlayerRef.current = null;
    teardownOutputChain();
    void audioCtxRef.current?.close().catch(() => {});
    audioCtxRef.current = null;
  }, [clearSpeechQueue, stop, teardownOutputChain]);

  // Clear startup mic errors automatically when idle so the composer stays clean.
  useEffect(() => {
    if (!error || state !== "idle") return;
    const t = setTimeout(() => setError(null), 6000);
    return () => clearTimeout(t);
  }, [error, state]);

  const wakeAmbient = useCallback(() => {
    if (!activeSessionRef.current || pausedAwayRef.current || mutedRef.current || !isAmbientGatingActive()) {
      return;
    }
    if (prefsRef.current.mode === "live") {
      if (!liveVoiceRef.current.isConnected()) {
        void connectLiveFromAmbientStandby();
      }
      return;
    }
    openAmbientFollowUpWindow({ playEarcon: true });
  }, [connectLiveFromAmbientStandby, isAmbientGatingActive, openAmbientFollowUpWindow]);

  const sleepAmbient = useCallback(() => {
    if (!activeSessionRef.current || !isAmbientGatingActive()) return;
    clearAmbientFollowUpWindow();
    ambientTurnLatchedRef.current = false;
    setAmbientTurnLatched(false);
    if (prefsRef.current.mode === "live" && liveVoiceRef.current.isConnected()) {
      liveVoiceRef.current.disconnect({ keepalive: true, preserveSuspended: true });
      playEarcon("sleep");
      debugBus.emit({
        kind: "lifecycle",
        code: "idle_sleep",
        label: "Ambient standby sleep",
        detail: "manual",
      });
      beginAmbientLiveStandbyRef.current();
      return;
    }
    playEarcon("sleep");
    debugBus.emit({
      kind: "lifecycle",
      code: "idle_sleep",
      label: "Ambient standby sleep",
      detail: "manual",
    });
  }, [clearAmbientFollowUpWindow, debugBus, isAmbientGatingActive, playEarcon]);

  const reconnectLive = useCallback(async () => {
    if (!activeSessionRef.current || prefsRef.current.mode !== "live" || pausedAwayRef.current) return;
    if (mutedRef.current) {
      mutedRef.current = false;
      setMuted(false);
      streamRef.current?.getAudioTracks().forEach((t) => { t.enabled = true; });
    }
    if (isAmbientLiveActive()) {
      await connectLiveFromAmbientStandby();
      return;
    }
    await activateLiveOnCurrentSession();
  }, [activateLiveOnCurrentSession, connectLiveFromAmbientStandby, isAmbientLiveActive]);

  const ambientGatingUi = Boolean(prefs.ambientMode && prefs.cadence !== "manual" && ambientSupported);
  const ambientStandby =
    state !== "idle" &&
    !pausedAway &&
    !muted &&
    ambientGatingUi &&
    (prefs.mode === "dictate"
      ? ambientFollowUpUntil === 0 && !ambientTurnLatched && state === "listening" && !draftPaused
      : !liveVoice.connected && state !== "connecting");
  const ambientCapturing = ambientStandby && heardSpeech;
  const ambientCheckingWake =
    ambientStandby &&
    (prefs.mode === "live" ? ambientLiveCheckingWake : ambientDictateCheckingWake);
  const ambientPendingUpdatesCount =
    prefs.mode === "live" && ambientStandby && !liveVoice.connected ? liveVoice.pendingUpdatesCount : 0;
  const pendingUpdatesCount =
    prefs.mode === "live" ? liveVoice.pendingUpdatesCount : dictatePendingUpdatesCount;

  // M3: Play a soft double-chime once when waiting updates transition 0 -> >0 during Ambient Live Standby.
  useEffect(() => {
    const prev = prevAmbientPendingUpdatesRef.current;
    prevAmbientPendingUpdatesRef.current = ambientPendingUpdatesCount;
    if (
      prev === 0 &&
      ambientPendingUpdatesCount > 0 &&
      activeSessionRef.current &&
      !pausedAwayRef.current &&
      !mutedRef.current
    ) {
      playEarcon("update");
    }
  }, [ambientPendingUpdatesCount, playEarcon]);

  // Sync discrete voice status fields into the debug bus only when values actually change.
  const debugVadThreshold = resolveVadConfig(prefs).speechThreshold;
  const debugPeerStatus: VoiceDebugPeerStatus =
    state === "idle"
      ? "off"
      : prefs.mode === "live"
        ? liveVoice.connected
          ? "connected"
          : state === "connecting"
            ? "connecting"
            : ambientStandby
              ? "standby"
              : "off"
        : ambientStandby
          ? "standby"
          : "off";
  const debugAudioGate =
    state !== "idle" && !muted && !pausedAway && !draftPaused ? "open" : "closed";

  useEffect(() => {
    debugBus.updateStatus({
      mode: prefs.mode,
      state,
      peerStatus: debugPeerStatus,
      audioGate: debugAudioGate,
      ambientMode: prefs.ambientMode,
      ambientWakePhrase,
      ambientFollowUpUntil,
      ambientPendingUpdates: ambientPendingUpdatesCount,
      liveModel: liveVoice.liveModel,
      liveVoice: liveVoice.liveVoice,
      pausedAway,
      voiceThreadId,
      vadThreshold: debugVadThreshold,
    });
  }, [
    debugBus,
    prefs.mode,
    state,
    debugPeerStatus,
    debugAudioGate,
    prefs.ambientMode,
    ambientWakePhrase,
    ambientFollowUpUntil,
    ambientPendingUpdatesCount,
    liveVoice.liveModel,
    liveVoice.liveVoice,
    pausedAway,
    voiceThreadId,
    debugVadThreshold,
  ]);

  return {
    supported,
    available,
    active: state !== "idle",
    state,
    muted,
    heardSpeech,
    caption,
    draftText,
    interimText,
    draftPaused,
    transcribingDraft,
    activeDictateEngine,
    liveEngine: liveVoice.activeLiveEngine,
    liveModel: liveVoice.liveModel,
    liveVoice: liveVoice.liveVoice,
    liveUserTranscript: liveVoice.liveUserTranscript,
    liveAssistantTranscript: liveVoice.liveAssistantTranscript,
    liveClaimWarning: liveVoice.liveClaimWarning,
    liveConnected: liveVoice.connected,
    liveSuspended: liveVoice.suspended,
    pendingDecision: liveVoice.pendingDecision,
    screenSharing: liveVoice.screenSharing,
    screenShareLabel: liveVoice.screenShareLabel,
    screenShareSupported: liveVoice.screenShareSupported,
    ambientSupported,
    ambientWakePhrase,
    ambientStandby,
    ambientCapturing,
    ambientCheckingWake,
    ambientWakeWatch: ambientWakeWatchActive,
    ambientFollowUpRemainingSec,
    ambientPendingUpdatesCount,
    pendingUpdatesCount,
    effectiveVerbosity,
    sessionVerbosityOverride,
    isOrchestratorThread,
    setSessionVerbosity,
    canReadAloud,
    readingMessageId,
    lastSummarizedMessageId,
    readMessageAloud,
    stopReadAloud,
    voiceToast,
    error,
    voiceThreadId,
    pausedAway,
    prefs,
    customPresets,
    updatePrefs,
    inputAnalyserRef,
    outputAnalyserRef,
    debugBus,
    start,
    stop,
    toggleMute,
    wakeAmbient,
    sleepAmbient,
    pauseRamble,
    resumeRamble,
    cancelDraft,
    sendNow,
    bargeIn,
    cancelSpeech,
    armForReply,
    armForNudge,
    confirmPendingDecision: liveVoice.confirmPendingDecision,
    cancelPendingDecision: liveVoice.cancelPendingDecision,
    reconnectLive,
    toggleScreenShare: liveVoice.toggleScreenShare,
    stopScreenShare: liveVoice.stopScreenShare,
  };
}
