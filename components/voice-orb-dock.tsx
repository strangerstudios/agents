"use client";

/**
 * Compact inline Voice Mode dock anchored directly above the chat composer.
 * Shows a live audio-reactive talking orb, state + caption, mute/unmute,
 * manual send-now / barge-in stop speaking, and end voice chat controls.
 */

import { useEffect, useRef, useState, type RefObject } from "react";
import { Icons } from "./nav/icons";
import type { ComposerVoice, VoiceState } from "@/lib/use-voice-mode";
import {
  ALLOWED_GEMINI_TTS_VOICES,
  ALLOWED_GPT_LIVE_VOICES,
  ALLOWED_VOICE_OVERRIDES,
  ALLOWED_VOICE_SPEECH_RATES,
  AMBIENT_WAKE_WORD_MAX_CHARS,
  clampLiveRealtimeSpeechRate,
  clampVoiceOutputVolume,
  clampVoiceSpeechRate,
  DEFAULT_VOICE_PREFS,
  formatVoicePresetValue,
  getAmbientWakeDisplayName,
  isAmbientAgentNameSupported,
  isCustomAmbientWakeWordInvalid,
  LIVE_REALTIME_MAX_SPEECH_RATE,
  normalizeScreenShareFps,
  resolveAmbientWakePhrase,
  resolveEffectiveVoiceVerbosity,
  shouldHandleAmbientWakeHotkey,
  shouldHandleVoiceMuteHotkey,
  VOICE_CUSTOM_STYLE_NOTE_MAX_CHARS,
  type VoiceCadence,
  type VoiceDictateEngine,
  type VoiceLiveEngine,
  type VoiceLiveSensitivity,
  type VoiceResponseStyle,
  type VoiceTonePreset,
  type VoiceVerbosity,
  type VoiceVerbosityPref,
} from "@/lib/voice";
import { SCREEN_SHARE_FPS_OPTIONS } from "@/lib/voice-screen-share";

const micOnIcon = (
  <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.85} viewBox="0 0 24 24">
    <path d="M12 18.75a6 6 0 006-6v-1.5m-6 7.5a6 6 0 01-6-6v-1.5m6 7.5v3.75m-3.75 0h7.5M12 15.75a3 3 0 01-3-3V4.5a3 3 0 116 0v8.25a3 3 0 01-3 3z" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const micOffIcon = (
  <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.85} viewBox="0 0 24 24">
    <path d="M12 18.75a6 6 0 005.2-3M6 11.25v1.5a6 6 0 006 6v3.75m-3.75 0h7.5M15 9.75V4.5a3 3 0 00-5.4-1.8M9 9v3.75a3 3 0 004.8 2.4M3 3l18 18" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const sendArrowIcon = (
  <svg aria-hidden="true" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2.25} viewBox="0 0 24 24">
    <path d="M12 19V5m0 0l-6 6m6-6l6 6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const slidersIcon = (
  <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.85} viewBox="0 0 24 24">
    <path d="M4 6h16M4 12h16M4 18h16" strokeLinecap="round" />
    <circle cx="9" cy="6" fill="currentColor" r="1.75" />
    <circle cx="15" cy="12" fill="currentColor" r="1.75" />
    <circle cx="10" cy="18" fill="currentColor" r="1.75" />
  </svg>
);

const pauseIcon = (
  <svg aria-hidden="true" className="h-3.5 w-3.5" fill="currentColor" viewBox="0 0 24 24">
    <rect height="14" rx="1.5" width="4" x="6" y="5" />
    <rect height="14" rx="1.5" width="4" x="14" y="5" />
  </svg>
);

const resumeIcon = (
  <svg aria-hidden="true" className="h-3.5 w-3.5" fill="currentColor" viewBox="0 0 24 24">
    <path d="M7.5 5.25a.75.75 0 011.14-.64l10.5 6.75a.75.75 0 010 1.28l-10.5 6.75A.75.75 0 017.5 18.75V5.25z" />
  </svg>
);

const screenShareIcon = (
  <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.85} viewBox="0 0 24 24">
    <rect height="12.5" rx="2" width="18" x="3" y="4" />
    <path d="M8 20h8M12 16.5V20" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M12 12.5V8m0 0l-2 2m2-2l2 2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const LIVE_ENGINE_OPTIONS: ReadonlyArray<{ id: VoiceLiveEngine; label: string; detail: string }> = [
  { id: "realtime", label: "Realtime", detail: "Default" },
  { id: "gpt-live", label: "GPT-Live 1.2", detail: "Vision-capable" },
];

const CADENCE_OPTIONS: ReadonlyArray<{ id: VoiceCadence; label: string; detail: string }> = [
  { id: "manual", label: "Manual", detail: "Tap Send" },
  { id: "thoughtful", label: "Thoughtful", detail: "3.5s" },
  { id: "normal", label: "Normal", detail: "2.2s" },
  { id: "quick", label: "Quick", detail: "1.4s" },
];

const LIVE_CADENCE_OPTIONS: ReadonlyArray<{ id: VoiceCadence; label: string; detail: string }> = [
  { id: "manual", label: "Manual", detail: "Tap Send" },
  { id: "thoughtful", label: "Thoughtful", detail: "2.5s" },
  { id: "normal", label: "Normal", detail: "1.4s" },
  { id: "quick", label: "Quick", detail: "0.8s" },
];

const LIVE_SENSITIVITY_OPTIONS: ReadonlyArray<{ id: VoiceLiveSensitivity; label: string; detail: string }> = [
  { id: "headset", label: "Near / Headset", detail: "Close mic" },
  { id: "speakerphone", label: "Speakerphone", detail: "Room / far" },
];

const DICTATE_ENGINE_OPTIONS: ReadonlyArray<{ id: VoiceDictateEngine; label: string; detail: string }> = [
  { id: "streaming", label: "Live captions", detail: "Streaming" },
  { id: "batch", label: "Batch", detail: "Lowest cost" },
];

const RESPONSE_STYLE_OPTIONS: ReadonlyArray<{ id: VoiceResponseStyle; label: string }> = [
  { id: "conversational", label: "Conversational" },
  { id: "direct", label: "Direct" },
];

const TONE_PRESET_OPTIONS: ReadonlyArray<{ id: VoiceTonePreset; label: string }> = [
  { id: "default", label: "Default" },
  { id: "concise", label: "Concise" },
  { id: "direct", label: "Direct" },
  { id: "conversational", label: "Conversational" },
  { id: "detailed", label: "Detailed" },
];

const VERBOSITY_OPTIONS: ReadonlyArray<{ id: VoiceVerbosityPref; label: string; title: string }> = [
  { id: "auto", label: "Auto", title: "Orchestrator chats default to Quiet; normal chats default to Full (Dictate) / Summary (Live)" },
  { id: "quiet", label: "Quiet", title: "1-sentence heads-up for updates; blockers and decisions prioritized" },
  { id: "summary", label: "Summary", title: "2–3 sentence summaries; routine worker chatter stays on screen" },
  { id: "full", label: "Full", title: "Fuller spoken walkthroughs and all updates" },
];

function formatVoiceLabel(voiceId: string): string {
  return voiceId ? voiceId[0].toUpperCase() + voiceId.slice(1) : "";
}

function sampleLevel(analyser: AnalyserNode | null, buf: Uint8Array<ArrayBuffer> | null): { level: number; buf: Uint8Array<ArrayBuffer> | null } {
  if (!analyser) return { level: 0, buf };
  const target = buf && buf.length === analyser.fftSize ? buf : new Uint8Array(analyser.fftSize);
  analyser.getByteTimeDomainData(target);
  let sum = 0;
  for (let i = 0; i < target.length; i++) {
    const v = (target[i] - 128) / 128;
    sum += v * v;
  }
  const rms = Math.sqrt(sum / target.length);
  return { level: Math.min(1, rms * 5.2), buf: target };
}

const speakingWaveIcon = (
  <svg aria-hidden="true" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={1.9} viewBox="0 0 24 24">
    <circle cx="8.5" cy="12" fill="currentColor" r="2.2" stroke="none" />
    <path d="M13 8.8a4.6 4.6 0 010 6.4" strokeLinecap="round" />
    <path d="M16.2 6.1a8.3 8.3 0 010 11.8" strokeLinecap="round" />
  </svg>
);

const thinkingRingIcon = (
  <svg aria-hidden="true" className="h-6 w-6 fg-voice-orb-spin" fill="none" viewBox="0 0 24 24">
    <circle cx="12" cy="12" r="8.5" stroke="currentColor" strokeOpacity="0.22" strokeWidth="2.25" />
    <path
      d="M12 3.5a8.5 8.5 0 017.74 5"
      stroke="currentColor"
      strokeLinecap="round"
      strokeWidth="2.25"
    />
  </svg>
);

export type VoiceOrbMode =
  | "standby"
  | "standby-hearing"
  | "listening"
  | "thinking"
  | "speaking"
  | "muted";

export function deriveAmbientStandbyActivity(
  voice: Pick<
    ComposerVoice,
    "state" | "muted" | "draftPaused" | "heardSpeech" | "transcribingDraft" | "ambientCapturing" | "ambientCheckingWake"
  >,
  ambientStandby: boolean,
): {
  ambientCapturing: boolean;
  ambientCheckingWake: boolean;
  ambientHearingOrChecking: boolean;
} {
  const activeStandbyListening =
    ambientStandby && !voice.muted && voice.state === "listening" && !voice.draftPaused;
  const ambientCapturing = Boolean(
    activeStandbyListening && (voice.ambientCapturing ?? voice.heardSpeech),
  );
  const ambientCheckingWake = Boolean(
    activeStandbyListening && (voice.ambientCheckingWake || voice.transcribingDraft),
  );
  return {
    ambientCapturing,
    ambientCheckingWake,
    ambientHearingOrChecking: ambientCapturing || ambientCheckingWake,
  };
}

export function resolveVoiceOrbMode({
  state,
  muted,
  draftPaused,
  liveSuspended = false,
  ambientStandby = false,
  ambientCapturing = false,
  ambientCheckingWake = false,
  transcribingDraft = false,
}: {
  state: VoiceState;
  muted: boolean;
  draftPaused: boolean;
  liveSuspended?: boolean;
  ambientStandby?: boolean;
  ambientCapturing?: boolean;
  ambientCheckingWake?: boolean;
  transcribingDraft?: boolean;
}): VoiceOrbMode {
  if (state === "blocked") return "muted";
  if (state === "speaking") return "speaking";
  if (state === "thinking" || state === "connecting") return "thinking";
  if (state === "listening") {
    if (muted || draftPaused || (liveSuspended && !ambientStandby)) return "muted";
    if (ambientStandby) {
      return ambientCapturing || ambientCheckingWake || transcribingDraft ? "standby-hearing" : "standby";
    }
    return "listening";
  }
  return "muted";
}

export function canWakeAmbientVoice({
  ambientGatingActive,
  muted,
  ambientStandby,
  draftPaused = false,
  state,
}: {
  ambientGatingActive: boolean;
  muted: boolean;
  ambientStandby: boolean;
  draftPaused?: boolean;
  state: VoiceState;
}): boolean {
  return ambientGatingActive && !muted && ambientStandby && !draftPaused && state === "listening";
}

const LISTENING_BAR_REST_PCT = [18, 26, 34, 26, 18] as const;
const LISTENING_BAR_WEIGHTS = [0.48, 0.8, 1.0, 0.8, 0.48] as const;

/**
 * 5-state Voice Orb driven straight to DOM refs (no per-frame React renders).
 * Visual grammar separates Standby, Standby-Hearing, Listening (mic RMS bars),
 * Thinking (rotating ring), Speaking (fluid output glow + sound arcs), and Muted.
 */
export function TalkingOrb({
  mode,
  muted,
  micLive = false,
  inputAnalyserRef,
  outputAnalyserRef,
}: {
  mode: VoiceOrbMode;
  muted: boolean;
  /** Mic is being captured outside "listening" (Ambient wake watch), so thinking can show a subtle outer mic-ring ping. */
  micLive?: boolean;
  inputAnalyserRef: RefObject<AnalyserNode | null>;
  outputAnalyserRef: RefObject<AnalyserNode | null>;
}) {
  const haloRef = useRef<HTMLSpanElement | null>(null);
  const innerHaloRef = useRef<HTMLSpanElement | null>(null);
  const coreRef = useRef<HTMLSpanElement | null>(null);
  const barsRef = useRef<Array<HTMLSpanElement | null>>([]);

  useEffect(() => {
    const halo = haloRef.current;
    const innerHalo = innerHaloRef.current;
    const core = coreRef.current;
    if (core) core.style.transform = "";
    if (halo) {
      halo.style.transform = "";
      if (mode === "thinking") halo.style.opacity = "0";
      else if (mode === "listening") halo.style.opacity = "0.10";
      else if (mode === "speaking") halo.style.opacity = "0.22";
    }
    if (innerHalo) {
      innerHalo.style.transform = "";
      innerHalo.style.opacity = "0.32";
    }
    for (let i = 0; i < 5; i++) {
      const bar = barsRef.current[i];
      if (bar) bar.style.height = `${LISTENING_BAR_REST_PCT[i]}%`;
    }

    const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduced) return;

    // Standby and muted states have zero audio-driven motion.
    if (mode === "standby" || mode === "muted" || mode === "standby-hearing") return;
    if (mode === "thinking" && (!micLive || muted)) return;

    let raf = 0;
    let smoothed = 0;
    let buf: Uint8Array<ArrayBuffer> | null = null;

    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);

      if (mode === "listening") {
        const s = sampleLevel(inputAnalyserRef.current, buf);
        buf = s.buf;
        smoothed = smoothed * 0.68 + s.level * 0.32;
        if (smoothed < 0.008) smoothed = 0;

        if (haloRef.current) {
          const haloScale = 1 + smoothed * 0.24;
          const haloOpacity = 0.1 + smoothed * 0.28;
          haloRef.current.style.transform = `scale(${haloScale.toFixed(3)})`;
          haloRef.current.style.opacity = haloOpacity.toFixed(3);
        }

        // Equalizer bars react strictly to mic RMS; silence stays completely still (no fake sine pulse).
        for (let i = 0; i < 5; i++) {
          const bar = barsRef.current[i];
          if (!bar) continue;
          if (smoothed < 0.015) {
            bar.style.height = `${LISTENING_BAR_REST_PCT[i]}%`;
            continue;
          }
          const contour = 0.78 + 0.22 * (Math.sin(now / 110 + i * 1.35) * 0.5 + 0.5);
          const dynamicRise = smoothed * LISTENING_BAR_WEIGHTS[i] * contour * 66;
          const pct = Math.max(LISTENING_BAR_REST_PCT[i], Math.min(92, Math.round(LISTENING_BAR_REST_PCT[i] + dynamicRise)));
          bar.style.height = `${pct}%`;
        }
        return;
      }

      if (mode === "thinking") {
        const s = sampleLevel(inputAnalyserRef.current, buf);
        buf = s.buf;
        smoothed = smoothed * 0.65 + s.level * 0.35;
        if (haloRef.current) {
          if (smoothed > 0.12) {
            const pingScale = 1.04 + smoothed * 0.22;
            const pingOpacity = Math.min(0.65, smoothed * 0.7);
            haloRef.current.style.transform = `scale(${pingScale.toFixed(3)})`;
            haloRef.current.style.opacity = pingOpacity.toFixed(3);
          } else {
            haloRef.current.style.transform = "scale(1)";
            haloRef.current.style.opacity = "0";
          }
        }
        return;
      }

      if (mode === "speaking") {
        const s = sampleLevel(outputAnalyserRef.current, buf);
        let rawLevel = s.level;
        buf = s.buf;
        // Gentle fluid fallback when playing via HTMLAudioElement without analyser signal.
        if (rawLevel < 0.02) rawLevel = 0.24 + 0.14 * Math.sin(now / 170);
        smoothed = smoothed * 0.72 + rawLevel * 0.28;

        if (haloRef.current) {
          const outerScale = 1.04 + smoothed * 0.38;
          const outerOpacity = 0.18 + smoothed * 0.34;
          haloRef.current.style.transform = `scale(${outerScale.toFixed(3)})`;
          haloRef.current.style.opacity = outerOpacity.toFixed(3);
        }
        if (innerHaloRef.current) {
          const midScale = 1.02 + smoothed * 0.2;
          const midOpacity = 0.24 + smoothed * 0.36;
          innerHaloRef.current.style.transform = `scale(${midScale.toFixed(3)})`;
          innerHaloRef.current.style.opacity = midOpacity.toFixed(3);
        }
        if (coreRef.current) {
          const coreScale = 1 + smoothed * 0.06;
          coreRef.current.style.transform = `scale(${coreScale.toFixed(3)})`;
        }
      }
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [mode, muted, micLive, inputAnalyserRef, outputAnalyserRef]);

  const coreStyle =
    mode === "listening" || mode === "speaking"
      ? {
          background: "var(--fg-accent)",
          color: "var(--fg-accent-text)",
        }
      : mode === "standby-hearing"
        ? {
            background: "var(--fg-accent-subtle-bg, var(--fg-elevated))",
            color: "var(--fg-accent)",
            border: "1.5px solid var(--fg-accent)",
          }
        : mode === "thinking"
          ? {
              background: "var(--fg-accent-subtle-bg, var(--fg-elevated))",
              color: "var(--fg-accent)",
              border: "1.5px solid var(--fg-accent-subtle-border, var(--fg-panel-border))",
            }
          : {
              background: "var(--fg-elevated)",
              color: "var(--fg-text-muted)",
              border: mode === "standby" ? "1.5px solid var(--fg-panel-border)" : "1px solid var(--fg-panel-border)",
            };

  return (
    <div
      aria-hidden="true"
      className="relative flex h-12 w-12 shrink-0 items-center justify-center"
      data-orb-mode={mode}
    >
      {mode === "standby-hearing" && (
        <span
          ref={haloRef}
          className="absolute inset-0 rounded-full border-2 fg-voice-orb-ripple"
          data-orb-halo="standby-ripple"
          style={{
            borderColor: "var(--fg-accent)",
            opacity: 0.45,
          }}
        />
      )}
      {mode === "listening" && (
        <span
          ref={haloRef}
          className="absolute inset-0 rounded-full transition-colors"
          data-orb-halo="listening-rms"
          style={{
            background: "var(--fg-accent)",
            opacity: 0.1,
          }}
        />
      )}
      {mode === "thinking" && (
        <span
          ref={haloRef}
          className="absolute inset-0 rounded-full border-2 transition-opacity"
          data-orb-halo="thinking-wake-ping"
          style={{
            borderColor: "var(--fg-accent)",
            opacity: 0,
          }}
        />
      )}
      {mode === "speaking" && (
        <>
          <span
            ref={haloRef}
            className="absolute inset-0 rounded-full transition-colors"
            data-orb-halo="speaking-glow"
            style={{
              background: "var(--fg-accent)",
              opacity: 0.22,
            }}
          />
          <span
            ref={innerHaloRef}
            className="absolute inset-[2px] rounded-full border-2 transition-colors"
            data-orb-halo="speaking-ring"
            style={{
              borderColor: "var(--fg-accent)",
              opacity: 0.32,
            }}
          />
        </>
      )}

      {/* Inner orb core */}
      <span
        ref={coreRef}
        className="relative flex h-10 w-10 items-center justify-center rounded-full shadow-sm transition-colors"
        style={coreStyle}
      >
        {mode === "muted" ? (
          <span className="flex items-center justify-center" data-orb-visual={muted ? "muted-mic" : "paused"}>
            {muted ? micOffIcon : pauseIcon}
          </span>
        ) : mode === "standby" || mode === "standby-hearing" ? (
          <span className="flex items-center gap-[3.5px]" data-orb-visual="standby-dots">
            <span className="h-[4.5px] w-[4.5px] rounded-full bg-current opacity-70" />
            <span className="h-[4.5px] w-[4.5px] rounded-full bg-current opacity-95" />
            <span className="h-[4.5px] w-[4.5px] rounded-full bg-current opacity-70" />
          </span>
        ) : mode === "thinking" ? (
          <span className="relative flex items-center justify-center" data-orb-visual="thinking-ring">
            {thinkingRingIcon}
            <span className="absolute h-1.5 w-1.5 rounded-full bg-current opacity-85" />
          </span>
        ) : mode === "speaking" ? (
          <span className="flex items-center justify-center" data-orb-visual="speaking-wave">
            {speakingWaveIcon}
          </span>
        ) : (
          <span className="flex h-5 items-center gap-[2.5px]" data-orb-visual="mic-bars">
            {[0, 1, 2, 3, 4].map((i) => (
              <span
                key={i}
                ref={(el) => { barsRef.current[i] = el; }}
                className="w-[2.5px] rounded-full bg-current transition-[height] duration-75"
                style={{ height: `${LISTENING_BAR_REST_PCT[i]}%` }}
              />
            ))}
          </span>
        )}
      </span>
    </div>
  );
}

export function formatVoiceStatusLabel({
  state,
  muted,
  draftPaused,
  heardSpeech,
  hasDraft,
  cadence,
  mode,
  liveSuspended,
  ambientGatingActive,
  ambientStandby,
  ambientCapturing,
  ambientCheckingWake,
  transcribingDraft = false,
  ambientFollowUpRemainingSec,
  wakeDisplayName,
  agentName,
}: {
  state: VoiceState;
  muted: boolean;
  draftPaused: boolean;
  heardSpeech: boolean;
  hasDraft: boolean;
  cadence: VoiceCadence;
  mode: "dictate" | "live";
  liveSuspended: boolean;
  ambientGatingActive: boolean;
  ambientStandby: boolean;
  ambientCapturing: boolean;
  ambientCheckingWake: boolean;
  transcribingDraft?: boolean;
  ambientFollowUpRemainingSec: number;
  wakeDisplayName: string;
  agentName?: string;
}): string {
  if (state === "connecting") return mode === "live" ? "Connecting Live…" : "Connecting…";
  if (state === "blocked") return "Waiting for your choice";
  if (ambientGatingActive && !muted && state === "listening" && !draftPaused) {
    if (ambientStandby) {
      if (ambientCapturing) return "Hearing you — checking wake word…";
      if (ambientCheckingWake || transcribingDraft) return "Checking wake word…";
      return `Standing by — say "${wakeDisplayName}"`;
    }
    if (ambientFollowUpRemainingSec > 0) return `Listening · ${ambientFollowUpRemainingSec}s`;
  }
  if (mode === "live") {
    if (liveSuspended) return "Live paused";
    if (state === "listening") {
      if (muted) return "Mic muted";
      if (cadence === "manual") return "Live · Manual";
      return heardSpeech ? "Listening…" : "Live · Listening";
    }
    if (state === "thinking") return "Thinking…";
    if (state === "speaking") return agentName ? `${agentName} is speaking` : "Speaking…";
    return "Live voice";
  }
  if (state === "listening") {
    if (muted) return "Mic muted";
    if (draftPaused) return "Ramble paused";
    if (cadence === "manual") return heardSpeech || hasDraft ? "Listening… tap Send when done" : "Listening…";
    return heardSpeech ? "Listening… pause to send" : hasDraft ? "Listening… draft ready" : "Listening…";
  }
  if (state === "thinking") return "Thinking…";
  if (state === "speaking") return agentName ? `${agentName} is speaking` : "Speaking…";
  return "Voice chat";
}

function pillStatusLabel(
  state: VoiceState,
  muted: boolean,
  draftPaused: boolean,
  agentName?: string,
  liveSuspended = false,
): string {
  if (state === "connecting") return "Connecting…";
  if (state === "blocked") return "Waiting for choice";
  if (liveSuspended && state === "listening") return "Live paused";
  if (state === "listening") return muted ? "Mic muted" : draftPaused ? "Ramble paused" : "Listening…";
  if (state === "thinking") return "Thinking…";
  if (state === "speaking") return agentName ? `${agentName} is speaking` : "Speaking…";
  return "Voice chat";
}

export function VoiceOrbDock({
  voice,
  agentName,
}: {
  voice: ComposerVoice;
  agentName?: string;
}) {
  if (!voice.active || voice.pausedAway) return null;
  return <VoiceOrbDockActive agentName={agentName} voice={voice} />;
}

function VoiceOrbDockActive({
  voice,
  agentName,
}: {
  voice: ComposerVoice;
  agentName?: string;
}) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [wakeWordDraft, setWakeWordDraft] = useState(() => voice.prefs.ambientWakeWord ?? "");
  const [wakeWordFocused, setWakeWordFocused] = useState(false);
  const [styleNoteDraft, setStyleNoteDraft] = useState(() => voice.prefs.customStyleNote ?? "");
  const [styleNoteFocused, setStyleNoteFocused] = useState(false);
  const wakeWordDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const styleNoteDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const draftScrollRef = useRef<HTMLDivElement | null>(null);
  const settingsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const settingsDialogRef = useRef<HTMLDivElement | null>(null);
  const restoreFocusOnCloseRef = useRef(false);
  const prevSettingsOpenRef = useRef(false);
  const popoverVisible = settingsOpen;
  const displayedWakeWord = wakeWordFocused ? wakeWordDraft : (voice.prefs.ambientWakeWord ?? "");
  const displayedStyleNote = styleNoteFocused ? styleNoteDraft : (voice.prefs.customStyleNote ?? "");

  const closeSettings = (restoreFocus: boolean) => {
    restoreFocusOnCloseRef.current = restoreFocus;
    setSettingsOpen(false);
  };

  useEffect(() => () => {
    if (wakeWordDebounceRef.current !== null) {
      clearTimeout(wakeWordDebounceRef.current);
      wakeWordDebounceRef.current = null;
    }
    if (styleNoteDebounceRef.current !== null) {
      clearTimeout(styleNoteDebounceRef.current);
      styleNoteDebounceRef.current = null;
    }
  }, []);

  const commitWakeWord = (raw: string) => {
    if (wakeWordDebounceRef.current !== null) {
      clearTimeout(wakeWordDebounceRef.current);
      wakeWordDebounceRef.current = null;
    }
    const trimmed = raw.trim().slice(0, AMBIENT_WAKE_WORD_MAX_CHARS);
    setWakeWordDraft(trimmed);
    if (trimmed !== (voice.prefs.ambientWakeWord ?? "")) {
      voice.updatePrefs({ ambientWakeWord: trimmed });
    }
  };

  const commitStyleNote = (raw: string) => {
    if (styleNoteDebounceRef.current !== null) {
      clearTimeout(styleNoteDebounceRef.current);
      styleNoteDebounceRef.current = null;
    }
    const trimmed = raw.trim().slice(0, VOICE_CUSTOM_STYLE_NOTE_MAX_CHARS);
    setStyleNoteDraft(trimmed);
    if (trimmed !== (voice.prefs.customStyleNote ?? "")) {
      voice.updatePrefs({ customStyleNote: trimmed });
    }
  };

  useEffect(() => {
    const el = draftScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [voice.draftText, voice.interimText, voice.transcribingDraft]);

  // Manage settings popover open/close focus restoration cleanly.
  useEffect(() => {
    const wasOpen = prevSettingsOpenRef.current;
    prevSettingsOpenRef.current = popoverVisible;
    if (!wasOpen && popoverVisible) {
      const dialog = settingsDialogRef.current;
      if (dialog) {
        const firstFocusable = dialog.querySelector<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        (firstFocusable ?? dialog).focus();
      }
    } else if (wasOpen && !popoverVisible && restoreFocusOnCloseRef.current) {
      restoreFocusOnCloseRef.current = false;
      settingsTriggerRef.current?.focus();
    }
  }, [popoverVisible]);

  useEffect(() => {
    if (!popoverVisible) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        closeSettings(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeSettings(true);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [popoverVisible]);

  const isLive = voice.prefs.mode === "live";
  const isGptLiveSelected = voice.prefs.liveEngine === "gpt-live";
  const isGptLiveActive = isLive && (isGptLiveSelected || voice.liveEngine === "gpt-live" || Boolean(voice.screenSharing));
  const activeScreenShareFps = normalizeScreenShareFps(voice.prefs.screenShareFps);
  const resolvedWakePhrase =
    voice.ambientWakePhrase !== undefined
      ? voice.ambientWakePhrase
      : resolveAmbientWakePhrase(voice.prefs.ambientWakeWord, agentName);
  const ambientSupported = resolvedWakePhrase !== null;
  const ambientGatingActive = Boolean(voice.prefs.ambientMode && voice.prefs.cadence !== "manual" && ambientSupported);
  const defaultAgentWord = isAmbientAgentNameSupported(agentName) ? getAmbientWakeDisplayName(agentName) : null;
  const wakeDisplayName = resolvedWakePhrase ?? defaultAgentWord ?? "Assistant";
  const customWakeInvalid = isCustomAmbientWakeWordInvalid(displayedWakeWord);
  const ambientStandby = Boolean(ambientGatingActive && voice.ambientStandby);
  const { ambientCapturing, ambientCheckingWake, ambientHearingOrChecking } =
    deriveAmbientStandbyActivity(voice, ambientStandby);
  const ambientFollowUpRemainingSec = ambientGatingActive ? (voice.ambientFollowUpRemainingSec ?? 0) : 0;

  // Global keyboard shortcuts when browser is focused (never grabs inputs or dialogs):
  // - Alt+Shift+V: immediately stop active speech (bargeIn), or toggle ambient wake/standby when idle.
  // - Alt+Shift+M: toggle microphone mute.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const activeEl = typeof document !== "undefined" ? document.activeElement : null;
      if (shouldHandleVoiceMuteHotkey(e, activeEl)) {
        e.preventDefault();
        voice.toggleMute();
        return;
      }
      if (!shouldHandleAmbientWakeHotkey(e, activeEl)) {
        return;
      }
      if (voice.state === "speaking") {
        e.preventDefault();
        voice.bargeIn();
        return;
      }
      if (!ambientGatingActive || voice.muted) return;
      e.preventDefault();
      if (voice.ambientStandby) {
        voice.wakeAmbient();
      } else {
        voice.sleepAmbient();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [ambientGatingActive, voice]);

  // Discrete screen-reader status announcement (updates live-region DOM node directly, never announces streaming deltas).
  const srLiveRef = useRef<HTMLDivElement | null>(null);
  const prevSrRef = useRef<{
    state: VoiceState;
    muted: boolean;
    ambientStandby: boolean;
    liveConnected: boolean;
    screenSharing: boolean;
    pendingDecisionId: string | null;
    toast: string | null;
  } | null>(null);

  useEffect(() => {
    const current = {
      state: voice.state,
      muted: voice.muted,
      ambientStandby,
      liveConnected: Boolean(voice.liveConnected),
      screenSharing: Boolean(voice.screenSharing),
      pendingDecisionId: voice.pendingDecision?.decisionId ?? null,
      toast: voice.voiceToast ?? null,
    };
    const prev = prevSrRef.current;
    prevSrRef.current = current;
    if (!prev || !srLiveRef.current) return;

    let announcement = "";
    if (current.toast && current.toast !== prev.toast) {
      announcement = current.toast;
    } else if (current.screenSharing !== prev.screenSharing) {
      announcement = current.screenSharing ? "Sharing screen" : "Stopped sharing screen";
    } else if (current.muted !== prev.muted) {
      announcement = current.muted ? "Mic muted" : "Mic unmuted";
    } else if (current.pendingDecisionId && current.pendingDecisionId !== prev.pendingDecisionId) {
      announcement = "Decision confirmation waiting";
    } else if (current.liveConnected && !prev.liveConnected) {
      announcement = "Live voice connected";
    } else if (current.ambientStandby !== prev.ambientStandby) {
      announcement = current.ambientStandby ? `Standing by — say ${wakeDisplayName}` : "Voice listening";
    } else if (current.state !== prev.state) {
      if (prev.state === "speaking" && current.state === "listening") {
        announcement = "Stopped speaking";
      } else if (current.state === "listening") {
        announcement = "Voice listening";
      } else if (current.state === "blocked") {
        announcement = "Waiting for your choice";
      }
    }
    if (announcement) {
      srLiveRef.current.textContent = announcement;
    }
  }, [voice.state, voice.muted, ambientStandby, voice.liveConnected, voice.screenSharing, voice.pendingDecision?.decisionId, voice.voiceToast, wakeDisplayName]);

  const effectiveSpeechRate = isLive
    ? clampLiveRealtimeSpeechRate(voice.prefs.speechRate ?? 1.0)
    : clampVoiceSpeechRate(voice.prefs.speechRate ?? 1.0);
  const availableSpeechRates = isLive
    ? ALLOWED_VOICE_SPEECH_RATES.filter((rate) => rate <= LIVE_REALTIME_MAX_SPEECH_RATE)
    : ALLOWED_VOICE_SPEECH_RATES;
  const effectiveVolume = clampVoiceOutputVolume(voice.prefs.outputVolume ?? 1.0);
  const effectiveTone: VoiceTonePreset = voice.prefs.tonePreset ?? "default";
  const selectedVerbosity: VoiceVerbosityPref =
    voice.sessionVerbosityOverride ?? voice.prefs.verbosity ?? "auto";
  const effectiveVerbosity: VoiceVerbosity =
    voice.effectiveVerbosity ??
    resolveEffectiveVoiceVerbosity({
      pref: voice.prefs.verbosity,
      sessionOverride: voice.sessionVerbosityOverride,
      isOrchestratorThread: voice.isOrchestratorThread,
      mode: voice.prefs.mode,
    });
  const effectiveVerbosityLabel =
    VERBOSITY_OPTIONS.find((opt) => opt.id === effectiveVerbosity)?.label ?? "Summary";
  const availableVoices: ReadonlyArray<string> = isLive
    ? isGptLiveActive
      ? ALLOWED_GPT_LIVE_VOICES
      : ALLOWED_VOICE_OVERRIDES
    : ALLOWED_GEMINI_TTS_VOICES;
  const customPresets = !isLive ? (voice.customPresets ?? []) : [];
  const matchedCustomPreset =
    !isLive && voice.prefs.voiceOverride
      ? customPresets.find((preset) => formatVoicePresetValue(preset.id) === voice.prefs.voiceOverride) ?? null
      : null;
  const effectiveVoiceOverride = matchedCustomPreset
    ? formatVoicePresetValue(matchedCustomPreset.id)
    : voice.prefs.voiceOverride && availableVoices.includes(voice.prefs.voiceOverride)
      ? voice.prefs.voiceOverride
      : null;
  const effectiveStyleNote = voice.prefs.customStyleNote ?? "";
  const hasOutputOverrides =
    effectiveVoiceOverride !== null ||
    effectiveSpeechRate !== 1.0 ||
    effectiveTone !== "default" ||
    selectedVerbosity !== "auto" ||
    effectiveVolume < 1.0 ||
    effectiveStyleNote.length > 0;
  const outputOverrideParts: string[] = [];
  if (matchedCustomPreset) outputOverrideParts.push(matchedCustomPreset.label);
  else if (effectiveVoiceOverride) outputOverrideParts.push(formatVoiceLabel(effectiveVoiceOverride));
  if (effectiveSpeechRate !== 1.0) outputOverrideParts.push(`${effectiveSpeechRate}×`);
  if (effectiveTone !== "default") {
    const toneOpt = TONE_PRESET_OPTIONS.find((t) => t.id === effectiveTone);
    if (toneOpt) outputOverrideParts.push(toneOpt.label);
  }
  if (selectedVerbosity !== "auto") {
    const verbOpt = VERBOSITY_OPTIONS.find((v) => v.id === selectedVerbosity);
    if (verbOpt) outputOverrideParts.push(verbOpt.label);
  }
  if (effectiveVolume < 1.0) outputOverrideParts.push(`${Math.round(effectiveVolume * 100)}%`);
  const outputOverrideChipLabel = outputOverrideParts.join(" · ") || (effectiveStyleNote ? "Custom style" : "");
  const liveVoiceNeedsReconnect =
    isLive &&
    Boolean(voice.liveConnected) &&
    effectiveVoiceOverride !== null &&
    Boolean(voice.liveVoice) &&
    effectiveVoiceOverride !== voice.liveVoice;

  const resetVoiceOutputDefaults = () => {
    setStyleNoteFocused(false);
    setStyleNoteDraft("");
    voice.setSessionVerbosity?.("auto");
    voice.updatePrefs({
      voiceOverride: DEFAULT_VOICE_PREFS.voiceOverride,
      speechRate: DEFAULT_VOICE_PREFS.speechRate,
      tonePreset: DEFAULT_VOICE_PREFS.tonePreset,
      verbosity: DEFAULT_VOICE_PREFS.verbosity,
      customStyleNote: DEFAULT_VOICE_PREFS.customStyleNote,
      outputVolume: DEFAULT_VOICE_PREFS.outputVolume,
    });
  };

  const hasDraft = !isLive && voice.draftText.length > 0;
  const interimText = !isLive ? (voice.interimText || "") : "";
  const hasInterim = interimText.length > 0;
  const showDraftPreview = !isLive && (hasDraft || hasInterim || voice.transcribingDraft || voice.draftPaused);
  const liveUserText = isLive ? (voice.liveUserTranscript || "") : "";
  const liveAssistantText = isLive ? (voice.liveAssistantTranscript || "") : "";
  const liveClaimWarning = isLive ? (voice.liveClaimWarning || null) : null;
  const showLiveTranscript = isLive && (liveUserText.length > 0 || liveAssistantText.length > 0 || Boolean(liveClaimWarning));
  const pendingDecision = isLive ? (voice.pendingDecision ?? null) : null;
  const hasCancelableWork = !isLive && (hasDraft || hasInterim || voice.draftPaused || voice.transcribingDraft || (voice.heardSpeech && !ambientStandby));
  const heading = formatVoiceStatusLabel({
    state: voice.state,
    muted: voice.muted,
    draftPaused: voice.draftPaused,
    heardSpeech: voice.heardSpeech,
    hasDraft: hasDraft || hasInterim,
    cadence: voice.prefs.cadence,
    mode: voice.prefs.mode,
    liveSuspended: Boolean(voice.liveSuspended),
    ambientGatingActive,
    ambientStandby,
    ambientCapturing,
    ambientCheckingWake,
    transcribingDraft: voice.transcribingDraft,
    ambientFollowUpRemainingSec,
    wakeDisplayName,
    agentName,
  });
  const orbMode = resolveVoiceOrbMode({
    state: voice.state,
    muted: voice.muted,
    draftPaused: voice.draftPaused,
    liveSuspended: Boolean(voice.liveSuspended),
    ambientStandby,
    ambientCapturing,
    ambientCheckingWake,
    transcribingDraft: voice.transcribingDraft,
  });
  const canLiveSendNow =
    isLive &&
    voice.prefs.cadence === "manual" &&
    Boolean(voice.liveConnected) &&
    !voice.liveSuspended &&
    !voice.muted &&
    voice.state === "listening";
  const canSendNow =
    canLiveSendNow ||
    (!isLive && !ambientStandby && voice.state === "listening" && (!voice.muted || hasDraft || hasInterim || voice.transcribingDraft || voice.draftPaused));
  const canPauseResume = !isLive && !ambientStandby && voice.state === "listening" && (!voice.muted || voice.draftPaused);
  const canBargeIn = voice.state === "speaking" || voice.state === "thinking";
  const canReconnectLive = isLive && Boolean(voice.liveSuspended) && !ambientStandby;
  const canWakeAmbient = canWakeAmbientVoice({
    ambientGatingActive,
    muted: voice.muted,
    ambientStandby,
    draftPaused: voice.draftPaused,
    state: voice.state,
  });
  const highlightSend =
    canLiveSendNow || voice.heardSpeech || hasDraft || hasInterim || voice.transcribingDraft || voice.draftPaused;
  const showBatchBadge = !isLive && voice.activeDictateEngine === "batch";
  // Dictate only hears speech mid-turn through the Ambient wake watch or voice barge-in while speaking.
  const ambientWakeWatch = !isLive && ambientGatingActive && Boolean(voice.ambientWakeWatch);
  const midTurnCaption = isLive
    ? null
    : ambientWakeWatch && voice.state === "thinking"
      ? `Working — say "${wakeDisplayName}" to steer, or type below.`
      : ambientWakeWatch && voice.state === "speaking"
        ? `Say "${wakeDisplayName}" to steer, or tap Stop.`
        : voice.state === "thinking"
          ? "Working — type below to steer, or tap Stop to interrupt."
          : voice.state === "speaking" && (ambientGatingActive || !voice.prefs.voiceBargeIn)
            ? "Tap Stop to interrupt, or type below."
            : null;
  const defaultCaption = ambientGatingActive && !voice.muted && voice.state === "listening" && !voice.draftPaused
    ? ambientStandby
      ? ambientHearingOrChecking
        ? `Listening for "${wakeDisplayName}" — unaddressed chatter stays ignored.`
        : `Ambient standby — say "${wakeDisplayName}" or tap Wake (Alt+Shift+V when focused).`
      : isLive
        ? `Live conversation active — say "pause" or "standby" to sleep, or auto-sleeps after 2m idle.`
        : `Listening · ${ambientFollowUpRemainingSec}s — speak naturally without repeating "${wakeDisplayName}".`
    : isLive
      ? voice.liveSuspended
        ? "Paused to save minutes — tap Reconnect to resume."
        : voice.muted
          ? "Mic muted — tap the mic button to speak."
          : voice.prefs.cadence === "manual"
            ? "Manual mode — tap Send when finished speaking."
            : voice.prefs.voiceBargeIn
              ? "Full-duplex live conversation — interrupt anytime."
              : "Full-duplex live conversation — tap Stop to interrupt."
      : voice.muted
        ? "Click the mic button to resume."
        : voice.draftPaused
          ? "Paused — tap Resume to continue or Send when ready."
          : midTurnCaption ??
            (voice.prefs.cadence === "manual"
              ? "Manual mode — tap Send when finished speaking."
              : "Speak naturally, or type below at any time.");

  return (
    <div ref={rootRef} className="relative mx-auto mb-2 max-w-3xl">
      <div ref={srLiveRef} aria-atomic="true" aria-live="polite" className="sr-only" />
      {popoverVisible && (
        <div
          ref={settingsDialogRef}
          aria-label="Voice settings"
          className="absolute bottom-full right-0 z-30 mb-2 max-h-[70vh] w-80 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-2xl border p-3.5 shadow-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)]"
          role="dialog"
          style={{
            background: "var(--fg-panel)",
            borderColor: "var(--fg-panel-border)",
          }}
          tabIndex={-1}
        >
          <div className="mb-2.5 flex items-center justify-between gap-2">
            <span className="text-xs font-semibold tracking-wide" style={{ color: "var(--fg-text)" }}>
              Voice settings
            </span>
            <button
              aria-label="Close voice settings"
              className="rounded-full p-1 transition hover:opacity-75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)]"
              onClick={() => closeSettings(true)}
              style={{ color: "var(--fg-text-muted)" }}
              type="button"
            >
              {Icons.close}
            </button>
          </div>

          <div className="space-y-3">
            <div>
              <div className="mb-1.5 text-[11px] font-medium" style={{ color: "var(--fg-text-muted)" }}>
                Voice mode
              </div>
              <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="Voice mode">
                <button
                  aria-pressed={voice.prefs.mode === "dictate"}
                  className="flex flex-col items-start rounded-lg border px-2.5 py-1.5 text-left text-xs font-medium transition hover:opacity-85"
                  onClick={() => voice.updatePrefs({ mode: "dictate" })}
                  style={
                    voice.prefs.mode === "dictate"
                      ? { background: "var(--fg-accent)", borderColor: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                      : { background: "var(--fg-elevated)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
                  }
                  type="button"
                >
                  <span>Dictate</span>
                  <span className="text-[10px] opacity-85">Verbatim ramble</span>
                </button>
                <button
                  aria-pressed={voice.prefs.mode === "live"}
                  className="flex flex-col items-start rounded-lg border px-2.5 py-1.5 text-left text-xs font-medium transition hover:opacity-85"
                  onClick={() => voice.updatePrefs({ mode: "live" })}
                  style={
                    voice.prefs.mode === "live"
                      ? { background: "var(--fg-accent)", borderColor: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                      : { background: "var(--fg-elevated)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
                  }
                  type="button"
                >
                  <span>Live</span>
                  <span className="text-[10px] opacity-85">Speech-to-speech</span>
                </button>
              </div>
            </div>

            {isLive ? (
              <>
                <div>
                  <div className="mb-1.5 text-[11px] font-medium" style={{ color: "var(--fg-text-muted)" }}>
                    Live engine
                  </div>
                  <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="Live engine">
                    {LIVE_ENGINE_OPTIONS.map((opt) => {
                      const selected = (voice.prefs.liveEngine ?? "realtime") === opt.id;
                      return (
                        <button
                          key={opt.id}
                          aria-pressed={selected}
                          className="flex flex-col items-start rounded-lg border px-2.5 py-1.5 text-left text-xs font-medium transition hover:opacity-85"
                          onClick={() => voice.updatePrefs({ liveEngine: opt.id })}
                          style={
                            selected
                              ? { background: "var(--fg-accent)", borderColor: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                              : { background: "var(--fg-elevated)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
                          }
                          type="button"
                        >
                          <span>{opt.label}</span>
                          <span className="text-[10px] opacity-80">{opt.detail}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {isGptLiveActive && (
                  <div>
                    <div className="mb-1.5 text-[11px] font-medium" style={{ color: "var(--fg-text-muted)" }}>
                      Screen FPS
                    </div>
                    <div className="grid grid-cols-3 gap-1" role="group" aria-label="Screen FPS">
                      {SCREEN_SHARE_FPS_OPTIONS.map((opt) => {
                        const selected = activeScreenShareFps === opt.fps;
                        return (
                          <button
                            key={opt.fps}
                            aria-pressed={selected}
                            className="flex flex-col items-center rounded-lg border px-1.5 py-1.5 text-center text-[11px] font-medium transition hover:opacity-85"
                            onClick={() => voice.updatePrefs({ screenShareFps: opt.fps })}
                            style={
                              selected
                                ? { background: "var(--fg-accent)", borderColor: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                                : { background: "var(--fg-elevated)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
                            }
                            type="button"
                          >
                            <span>{opt.label}</span>
                            <span className="text-[9px] opacity-80">{opt.estContextWindow}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div>
                  <div className="mb-1.5 text-[11px] font-medium" style={{ color: "var(--fg-text-muted)" }}>
                    Pause before replying
                  </div>
                  <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="Pause before replying">
                    {LIVE_CADENCE_OPTIONS.map((opt) => {
                      const selected = voice.prefs.cadence === opt.id;
                      return (
                        <button
                          key={opt.id}
                          aria-pressed={selected}
                          className="flex items-center justify-between rounded-lg border px-2.5 py-1.5 text-xs font-medium transition hover:opacity-85"
                          onClick={() => voice.updatePrefs({ cadence: opt.id })}
                          style={
                            selected
                              ? { background: "var(--fg-accent)", borderColor: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                              : { background: "var(--fg-elevated)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
                          }
                          type="button"
                        >
                          <span>{opt.label}</span>
                          <span className="text-[10px] opacity-80">{opt.detail}</span>
                        </button>
                      );
                    })}
                  </div>
                  {isGptLiveActive && (
                    <p className="mt-1 text-[10px] leading-snug" style={{ color: "var(--fg-text-dim)" }}>
                      GPT-Live 1.2 uses built-in turn-taking guided by your pace; exact pause timers and Manual send apply to Realtime.
                    </p>
                  )}
                </div>

                <div>
                  <div className="mb-1.5 text-[11px] font-medium" style={{ color: "var(--fg-text-muted)" }}>
                    Mic environment
                  </div>
                  <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="Mic environment">
                    {LIVE_SENSITIVITY_OPTIONS.map((opt) => {
                      const selected = voice.prefs.liveSensitivity === opt.id;
                      return (
                        <button
                          key={opt.id}
                          aria-pressed={selected}
                          className="flex flex-col items-start rounded-lg border px-2.5 py-1.5 text-left text-xs font-medium transition hover:opacity-85"
                          onClick={() => voice.updatePrefs({ liveSensitivity: opt.id })}
                          style={
                            selected
                              ? { background: "var(--fg-accent)", borderColor: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                              : { background: "var(--fg-elevated)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
                          }
                          type="button"
                        >
                          <span>{opt.label}</span>
                          <span className="text-[10px] opacity-80">{opt.detail}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[11px] font-medium" style={{ color: "var(--fg-text-muted)" }}>
                      Voice interrupt
                    </div>
                    <div className="text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
                      Talk to cut in during playback
                    </div>
                  </div>
                  <div className="flex shrink-0 gap-1" role="group" aria-label="Voice interrupt">
                    {([true, false] as const).map((val) => {
                      const selected = voice.prefs.voiceBargeIn === val;
                      return (
                        <button
                          key={String(val)}
                          aria-pressed={selected}
                          className="rounded-lg border px-2.5 py-1 text-xs font-medium transition hover:opacity-85"
                          onClick={() => voice.updatePrefs({ voiceBargeIn: val })}
                          style={
                            selected
                              ? { background: "var(--fg-accent)", borderColor: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                              : { background: "var(--fg-elevated)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
                          }
                          type="button"
                        >
                          {val ? "On" : "Off"}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div
                  className="rounded-xl border px-2.5 py-2 text-[11px]"
                  style={{
                    background: "var(--fg-elevated)",
                    borderColor: "var(--fg-panel-border)",
                    color: "var(--fg-text-secondary)",
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span style={{ color: "var(--fg-text-muted)" }}>
                      {isGptLiveActive ? "Live model" : "Realtime model"}
                    </span>
                    <span className="font-mono text-[10px] font-medium" style={{ color: "var(--fg-text)" }}>
                      {voice.liveModel || (isGptLiveActive ? "gpt-live-1.2" : "gpt-realtime-2.1-mini")}
                    </span>
                  </div>
                  <div className="mt-1 flex items-center justify-between gap-2">
                    <span style={{ color: "var(--fg-text-muted)" }}>Voice</span>
                    <span className="font-mono text-[10px] font-medium" style={{ color: "var(--fg-text)" }}>
                      {voice.liveVoice || "marin"}
                    </span>
                  </div>
                </div>
              </>
            ) : (
              <>
                <div>
                  <div className="mb-1.5 text-[11px] font-medium" style={{ color: "var(--fg-text-muted)" }}>
                    Transcription
                  </div>
                  <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="Transcription engine">
                    {DICTATE_ENGINE_OPTIONS.map((opt) => {
                      const selected = voice.prefs.dictateEngine === opt.id;
                      return (
                        <button
                          key={opt.id}
                          aria-pressed={selected}
                          className="flex flex-col items-start rounded-lg border px-2.5 py-1.5 text-left text-xs font-medium transition hover:opacity-85"
                          onClick={() => voice.updatePrefs({ dictateEngine: opt.id })}
                          style={
                            selected
                              ? { background: "var(--fg-accent)", borderColor: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                              : { background: "var(--fg-elevated)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
                          }
                          type="button"
                        >
                          <span>{opt.label}</span>
                          <span className="text-[10px] opacity-80">{opt.detail}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <div className="mb-1.5 text-[11px] font-medium" style={{ color: "var(--fg-text-muted)" }}>
                    Pause cadence
                  </div>
                  <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="Pause cadence">
                    {CADENCE_OPTIONS.map((opt) => {
                      const selected = voice.prefs.cadence === opt.id;
                      return (
                        <button
                          key={opt.id}
                          aria-pressed={selected}
                          className="flex items-center justify-between rounded-lg border px-2.5 py-1.5 text-xs font-medium transition hover:opacity-85"
                          onClick={() => voice.updatePrefs({ cadence: opt.id })}
                          style={
                            selected
                              ? { background: "var(--fg-accent)", borderColor: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                              : { background: "var(--fg-elevated)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
                          }
                          type="button"
                        >
                          <span>{opt.label}</span>
                          <span className="text-[10px] opacity-80">{opt.detail}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[11px] font-medium" style={{ color: "var(--fg-text-muted)" }}>
                      Voice interrupt
                    </div>
                    <div className="text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
                      Talk to cut in during playback
                    </div>
                  </div>
                  <div className="flex shrink-0 gap-1" role="group" aria-label="Voice interrupt">
                    {([true, false] as const).map((val) => {
                      const selected = voice.prefs.voiceBargeIn === val;
                      return (
                        <button
                          key={String(val)}
                          aria-pressed={selected}
                          className="rounded-lg border px-2.5 py-1 text-xs font-medium transition hover:opacity-85"
                          onClick={() => voice.updatePrefs({ voiceBargeIn: val })}
                          style={
                            selected
                              ? { background: "var(--fg-accent)", borderColor: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                              : { background: "var(--fg-elevated)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
                          }
                          type="button"
                        >
                          {val ? "On" : "Off"}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[11px] font-medium" style={{ color: "var(--fg-text-muted)" }}>
                      Thinking cue
                    </div>
                    <div className="text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
                      Brief acknowledgment while working
                    </div>
                  </div>
                  <div className="flex shrink-0 gap-1" role="group" aria-label="Thinking cue">
                    {RESPONSE_STYLE_OPTIONS.map((opt) => {
                      const selected = voice.prefs.responseStyle === opt.id;
                      return (
                        <button
                          key={opt.id}
                          aria-pressed={selected}
                          className="rounded-lg border px-2 py-1 text-xs font-medium transition hover:opacity-85"
                          onClick={() => voice.updatePrefs({ responseStyle: opt.id })}
                          style={
                            selected
                              ? { background: "var(--fg-accent)", borderColor: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                              : { background: "var(--fg-elevated)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
                          }
                          type="button"
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </>
            )}

            <div
              className="rounded-xl border px-2.5 py-2.5"
              style={{
                background: "var(--fg-elevated)",
                borderColor: "var(--fg-panel-border)",
              }}
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold" style={{ color: "var(--fg-text)" }}>
                  Voice output
                </span>
                {hasOutputOverrides && (
                  <button
                    aria-label="Reset voice output defaults"
                    className="text-[10px] font-medium underline-offset-2 transition hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)]"
                    onClick={resetVoiceOutputDefaults}
                    style={{ color: "var(--fg-accent)" }}
                    type="button"
                  >
                    Reset defaults
                  </button>
                )}
              </div>

              <div className="space-y-2.5">
                <div>
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <label
                      className="text-[10px] font-medium"
                      htmlFor="fg-voice-output-voice"
                      style={{ color: "var(--fg-text-muted)" }}
                    >
                      Voice
                    </label>
                    {liveVoiceNeedsReconnect && (
                      <button
                        className="text-[10px] font-medium underline-offset-2 transition hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)]"
                        onClick={() => { void voice.reconnectLive?.(); }}
                        style={{ color: "var(--fg-accent)" }}
                        type="button"
                      >
                        Reconnect to apply
                      </button>
                    )}
                  </div>
                  <select
                    aria-label="Voice"
                    className="w-full rounded-lg border px-2 py-1 text-xs transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)]"
                    id="fg-voice-output-voice"
                    onChange={(e) => {
                      const val = e.target.value;
                      voice.updatePrefs({ voiceOverride: val ? val : null });
                    }}
                    style={{
                      background: "var(--fg-panel)",
                      borderColor: "var(--fg-panel-border)",
                      color: "var(--fg-text)",
                    }}
                    value={effectiveVoiceOverride ?? ""}
                  >
                    <option value="">
                      Auto{isLive && voice.liveVoice ? ` (${formatVoiceLabel(voice.liveVoice)})` : " (agent default)"}
                    </option>
                    {!isLive && customPresets.length > 0 ? (
                      <>
                        <optgroup label="Custom Presets">
                          {customPresets.map((preset) => (
                            <option key={preset.id} value={formatVoicePresetValue(preset.id)}>
                              {preset.label}
                            </option>
                          ))}
                        </optgroup>
                        <optgroup label="Built-in Voices">
                          {availableVoices.map((voiceId) => (
                            <option key={voiceId} value={voiceId}>
                              {formatVoiceLabel(voiceId)}
                            </option>
                          ))}
                        </optgroup>
                      </>
                    ) : (
                      availableVoices.map((voiceId) => (
                        <option key={voiceId} value={voiceId}>
                          {formatVoiceLabel(voiceId)}
                        </option>
                      ))
                    )}
                  </select>
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <span className="text-[10px] font-medium" style={{ color: "var(--fg-text-muted)" }}>
                      Speed
                    </span>
                    <span className="font-mono text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
                      {effectiveSpeechRate}×
                    </span>
                  </div>
                  <div
                    className={`grid gap-1 ${isLive ? "grid-cols-4" : "grid-cols-5"}`}
                    role="group"
                    aria-label="Speech speed"
                  >
                    {availableSpeechRates.map((rate) => {
                      const selected = effectiveSpeechRate === rate;
                      return (
                        <button
                          key={rate}
                          aria-pressed={selected}
                          className="rounded-lg border px-1 py-1 text-[11px] font-medium transition hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)]"
                          onClick={() => voice.updatePrefs({ speechRate: rate })}
                          style={
                            selected
                              ? { background: "var(--fg-accent)", borderColor: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                              : { background: "var(--fg-panel)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
                          }
                          type="button"
                        >
                          {rate}×
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <div className="mb-1 text-[10px] font-medium" style={{ color: "var(--fg-text-muted)" }}>
                    Tone
                  </div>
                  <div className="flex flex-wrap gap-1" role="group" aria-label="Voice tone">
                    {TONE_PRESET_OPTIONS.map((opt) => {
                      const selected = effectiveTone === opt.id;
                      return (
                        <button
                          key={opt.id}
                          aria-pressed={selected}
                          className="rounded-lg border px-2 py-1 text-[11px] font-medium transition hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)]"
                          onClick={() => voice.updatePrefs({ tonePreset: opt.id })}
                          style={
                            selected
                              ? { background: "var(--fg-accent)", borderColor: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                              : { background: "var(--fg-panel)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
                          }
                          type="button"
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <span className="text-[10px] font-medium" style={{ color: "var(--fg-text-muted)" }}>
                      Verbosity
                    </span>
                    <span className="text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
                      {selectedVerbosity === "auto"
                        ? `${voice.isOrchestratorThread ? "Orchestrator" : "Normal"}: ${effectiveVerbosityLabel}`
                        : voice.sessionVerbosityOverride
                          ? "This chat"
                          : effectiveVerbosityLabel}
                    </span>
                  </div>
                  <div className="grid grid-cols-4 gap-1" role="group" aria-label="Voice verbosity">
                    {VERBOSITY_OPTIONS.map((opt) => {
                      const selected = selectedVerbosity === opt.id;
                      return (
                        <button
                          key={opt.id}
                          aria-pressed={selected}
                          className="rounded-lg border px-1.5 py-1 text-[11px] font-medium transition hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)]"
                          onClick={() => {
                            if (voice.setSessionVerbosity) {
                              voice.setSessionVerbosity(opt.id);
                            } else {
                              voice.updatePrefs({ verbosity: opt.id });
                            }
                          }}
                          style={
                            selected
                              ? { background: "var(--fg-accent)", borderColor: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                              : { background: "var(--fg-panel)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
                          }
                          title={opt.title}
                          type="button"
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <label
                    className="mb-1 block text-[10px] font-medium"
                    htmlFor="fg-voice-style-note"
                    style={{ color: "var(--fg-text-muted)" }}
                  >
                    Style note (optional)
                  </label>
                  <input
                    aria-label="Voice style note"
                    className="w-full rounded-lg border px-2 py-1 text-xs transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)]"
                    id="fg-voice-style-note"
                    maxLength={VOICE_CUSTOM_STYLE_NOTE_MAX_CHARS}
                    onBlur={() => {
                      setStyleNoteFocused(false);
                      commitStyleNote(styleNoteDraft);
                    }}
                    onChange={(e) => {
                      const raw = e.target.value.slice(0, VOICE_CUSTOM_STYLE_NOTE_MAX_CHARS);
                      setStyleNoteDraft(raw);
                      if (styleNoteDebounceRef.current !== null) {
                        clearTimeout(styleNoteDebounceRef.current);
                      }
                      styleNoteDebounceRef.current = setTimeout(() => {
                        styleNoteDebounceRef.current = null;
                        const trimmed = raw.trim().slice(0, VOICE_CUSTOM_STYLE_NOTE_MAX_CHARS);
                        if (trimmed !== (voice.prefs.customStyleNote ?? "")) {
                          voice.updatePrefs({ customStyleNote: trimmed });
                        }
                      }, 500);
                    }}
                    onFocus={() => {
                      setStyleNoteDraft(voice.prefs.customStyleNote ?? "");
                      setStyleNoteFocused(true);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        commitStyleNote(styleNoteDraft);
                      }
                    }}
                    placeholder="e.g. bottom line first, crisp pacing"
                    style={{
                      background: "var(--fg-panel)",
                      borderColor: "var(--fg-panel-border)",
                      color: "var(--fg-text)",
                    }}
                    type="text"
                    value={displayedStyleNote}
                  />
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <label
                      className="text-[10px] font-medium"
                      htmlFor="fg-voice-output-volume"
                      style={{ color: "var(--fg-text-muted)" }}
                    >
                      Volume
                    </label>
                    <span className="font-mono text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
                      {Math.round(effectiveVolume * 100)}%
                    </span>
                  </div>
                  <input
                    aria-label="Output volume"
                    className="w-full accent-[var(--fg-accent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)]"
                    id="fg-voice-output-volume"
                    max={100}
                    min={20}
                    onChange={(e) => {
                      const pct = Number(e.target.value);
                      if (Number.isFinite(pct)) {
                        voice.updatePrefs({ outputVolume: clampVoiceOutputVolume(pct / 100) });
                      }
                    }}
                    step={5}
                    type="range"
                    value={Math.round(effectiveVolume * 100)}
                  />
                </div>
              </div>
            </div>

            <div
              className="rounded-xl border px-2.5 py-2"
              style={{
                background: "var(--fg-elevated)",
                borderColor: "var(--fg-panel-border)",
              }}
            >
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[11px] font-medium" style={{ color: "var(--fg-text)" }}>
                    Ambient / Gaming mode
                  </div>
                  <div className="text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
                    Wake-word gating &amp; noise-safe playback
                  </div>
                </div>
                <button
                  aria-checked={ambientSupported ? voice.prefs.ambientMode : false}
                  aria-label="Ambient / Gaming mode"
                  className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition disabled:cursor-not-allowed disabled:opacity-50"
                  disabled={!ambientSupported}
                  onClick={() => voice.updatePrefs({ ambientMode: !voice.prefs.ambientMode })}
                  role="switch"
                  style={
                    ambientSupported && voice.prefs.ambientMode
                      ? { background: "var(--fg-accent)", borderColor: "var(--fg-accent)" }
                      : { background: "var(--fg-panel)", borderColor: "var(--fg-panel-border)" }
                  }
                  title={
                    ambientSupported
                      ? `Toggle Ambient / Gaming mode for "${wakeDisplayName}" (Alt+Shift+V wakes when browser is focused)`
                      : "Enter a custom wake word below (1–3 words, at least 3 letters) to enable Ambient mode for this agent."
                  }
                  type="button"
                >
                  <span
                    aria-hidden="true"
                    className={`inline-block h-3.5 w-3.5 transform rounded-full transition ${
                      ambientSupported && voice.prefs.ambientMode ? "translate-x-4" : "translate-x-0.5"
                    }`}
                    style={{
                      background:
                        ambientSupported && voice.prefs.ambientMode ? "var(--fg-accent-text)" : "var(--fg-text-muted)",
                    }}
                  />
                </button>
              </div>
              <div className="mt-2">
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label
                    className="text-[10px] font-medium"
                    htmlFor="fg-ambient-wake-word"
                    style={{ color: "var(--fg-text-muted)" }}
                  >
                    Wake word
                  </label>
                  {(displayedWakeWord.length > 0 || (voice.prefs.ambientWakeWord ?? "").length > 0) && (
                    <button
                      aria-label={defaultAgentWord ? `Reset wake word to auto (${defaultAgentWord})` : "Clear custom wake word"}
                      className="text-[10px] font-medium underline-offset-2 transition hover:underline"
                      onClick={() => {
                        setWakeWordFocused(false);
                        commitWakeWord("");
                      }}
                      style={{ color: "var(--fg-accent)" }}
                      type="button"
                    >
                      {defaultAgentWord ? "Auto" : "Clear"}
                    </button>
                  )}
                </div>
                <input
                  aria-label="Wake word"
                  className="w-full rounded-lg border px-2 py-1 text-xs transition focus:border-[var(--fg-accent)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)]"
                  id="fg-ambient-wake-word"
                  maxLength={AMBIENT_WAKE_WORD_MAX_CHARS}
                  onBlur={() => {
                    setWakeWordFocused(false);
                    commitWakeWord(wakeWordDraft);
                  }}
                  onChange={(e) => {
                    const raw = e.target.value.slice(0, AMBIENT_WAKE_WORD_MAX_CHARS);
                    setWakeWordDraft(raw);
                    // m5: Debounce commits while typing so backspacing across 3 chars doesn't trigger surprise Live reconnects.
                    if (wakeWordDebounceRef.current !== null) {
                      clearTimeout(wakeWordDebounceRef.current);
                    }
                    wakeWordDebounceRef.current = setTimeout(() => {
                      wakeWordDebounceRef.current = null;
                      const trimmed = raw.trim().slice(0, AMBIENT_WAKE_WORD_MAX_CHARS);
                      if (trimmed !== (voice.prefs.ambientWakeWord ?? "")) {
                        voice.updatePrefs({ ambientWakeWord: trimmed });
                      }
                    }, 500);
                  }}
                  onFocus={() => {
                    setWakeWordDraft(voice.prefs.ambientWakeWord ?? "");
                    setWakeWordFocused(true);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitWakeWord(wakeWordDraft);
                    }
                  }}
                  placeholder={defaultAgentWord ? `Auto (${defaultAgentWord})` : "Enter a wake word..."}
                  style={{
                    background: "var(--fg-panel)",
                    borderColor: customWakeInvalid ? "var(--fg-error-border, #fecaca)" : "var(--fg-panel-border)",
                    color: "var(--fg-text)",
                  }}
                  type="text"
                  value={displayedWakeWord}
                />
                {customWakeInvalid && (
                  <p className="mt-1 text-[10px] leading-snug" style={{ color: "var(--fg-error-text, #ef4444)" }}>
                    Use 1–3 words (at least 3 letters, not a common word)
                    {defaultAgentWord ? ` — using "${defaultAgentWord}" for now.` : "."}
                  </p>
                )}
              </div>
              {ambientSupported ? (
                <div className="mt-1.5 space-y-1 text-[10px] leading-relaxed" style={{ color: "var(--fg-text-muted)" }}>
                  <p>
                    Wait for &ldquo;{wakeDisplayName}&rdquo; before responding; Dictate stays active 20s after replies. No audio is
                    saved to disk &mdash; speech loud enough to trigger detection is checked via transcription. Live calls
                    stay open for conversation and sleep after 2m idle (or say &ldquo;pause&rdquo; / &ldquo;standby&rdquo;).
                  </p>
                  <p style={{ color: "var(--fg-text-dim)" }}>
                    Shortcuts: <kbd className="font-mono">Alt+Shift+V</kbd> stops speech or toggles wake/standby;{" "}
                    <kbd className="font-mono">Alt+Shift+M</kbd> mutes mic.
                  </p>
                  {voice.prefs.ambientMode && voice.prefs.cadence === "manual" && (
                    <p style={{ color: "var(--fg-accent)" }}>
                      Wake-word gating is off in Manual cadence &mdash; tap Send to address {wakeDisplayName}.
                    </p>
                  )}
                </div>
              ) : (
                <p className="mt-1.5 text-[10px] leading-relaxed" style={{ color: "var(--fg-text-dim)" }}>
                  Enter a custom wake word above to enable Ambient mode for this agent.
                </p>
              )}
            </div>

            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-[11px] font-medium" style={{ color: "var(--fg-text-muted)" }}>
                  Audio cues
                </div>
                <div className="text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
                  Subtle chimes for ready, sent &amp; pause
                </div>
              </div>
              <div className="flex shrink-0 gap-1" role="group" aria-label="Audio cues">
                {([true, false] as const).map((val) => {
                  const selected = voice.prefs.earcons === val;
                  return (
                    <button
                      key={String(val)}
                      aria-pressed={selected}
                      className="rounded-lg border px-2.5 py-1 text-xs font-medium transition hover:opacity-85"
                      onClick={() => voice.updatePrefs({ earcons: val })}
                      style={
                        selected
                          ? { background: "var(--fg-accent)", borderColor: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                          : { background: "var(--fg-elevated)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
                      }
                      type="button"
                    >
                      {val ? "On" : "Off"}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}

      <div
        aria-label="Voice chat"
        className="overflow-hidden rounded-2xl border shadow-sm transition-colors"
        role="region"
        style={{
          background: "var(--fg-panel)",
          borderColor: voice.error ? "var(--fg-error-border, #fecaca)" : "var(--fg-accent-subtle-border, var(--fg-panel-border))",
        }}
      >
        {showDraftPreview && (
          <div
            aria-label="Live verbatim draft"
            className="border-b px-3.5 py-2 md:px-4"
            style={{
              background: "var(--fg-elevated)",
              borderColor: "var(--fg-panel-border)",
            }}
          >
            <div className="mb-1 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>
                  Draft
                </span>
                {voice.draftPaused && (
                  <span
                    className="rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                    style={{ background: "var(--fg-panel)", color: "var(--fg-text-muted)" }}
                  >
                    Paused
                  </span>
                )}
              </div>
              {hasInterim && !voice.draftPaused ? (
                <span className="text-[10px] font-medium" style={{ color: "var(--fg-accent)" }}>
                  Live…
                </span>
              ) : voice.transcribingDraft ? (
                <span className="text-[10px] font-medium" style={{ color: "var(--fg-accent)" }}>
                  Transcribing…
                </span>
              ) : null}
            </div>
            <div
              ref={draftScrollRef}
              className="max-h-24 overflow-y-auto whitespace-pre-wrap text-xs leading-relaxed"
              style={{ color: hasDraft ? "var(--fg-text)" : "var(--fg-text-muted)" }}
            >
              {hasDraft || hasInterim ? (
                <>
                  {hasDraft && <span>{voice.draftText}</span>}
                  {hasDraft && hasInterim && " "}
                  {hasInterim && (
                    <span style={{ color: "var(--fg-text-muted)" }}>{interimText}</span>
                  )}
                </>
              ) : voice.transcribingDraft ? (
                "Transcribing segment…"
              ) : (
                "Paused — tap Resume to keep speaking."
              )}
            </div>
          </div>
        )}

        {showLiveTranscript && (
          <div
            aria-label="Live voice transcript"
            className="border-b px-3.5 py-2 md:px-4"
            style={{
              background: "var(--fg-elevated)",
              borderColor: "var(--fg-panel-border)",
            }}
          >
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>
                  Live transcript
                </span>
                {liveClaimWarning && (
                  <span
                    className="rounded-full border px-2 py-0.5 text-[10px] font-medium leading-none"
                    data-voice-claim-warning="true"
                    role="status"
                    style={{
                      background: "var(--fg-status-warn-bg)",
                      borderColor: "var(--fg-status-warn-text)",
                      color: "var(--fg-status-warn-text)",
                    }}
                  >
                    {liveClaimWarning}
                  </span>
                )}
              </div>
              {voice.state === "speaking" && (
                <span className="text-[10px] font-medium" style={{ color: "var(--fg-accent)" }}>
                  Speaking…
                </span>
              )}
            </div>
            <div className="max-h-24 space-y-1 overflow-y-auto text-xs leading-relaxed">
              {liveUserText && (
                <p style={{ color: "var(--fg-text-muted)" }}>
                  <span className="font-semibold" style={{ color: "var(--fg-text-secondary)" }}>You: </span>
                  {liveUserText}
                </p>
              )}
              {liveAssistantText && (
                <p style={{ color: "var(--fg-text)" }}>
                  <span className="font-semibold" style={{ color: "var(--fg-accent)" }}>{agentName || "Assistant"}: </span>
                  {liveAssistantText}
                </p>
              )}
            </div>
          </div>
        )}

        {pendingDecision && (
          <div
            aria-label="Confirm voice decision"
            className="flex flex-wrap items-center justify-between gap-2.5 border-b px-3.5 py-2.5 md:px-4"
            role="status"
            style={{
              background: "var(--fg-accent-subtle-bg, var(--fg-elevated))",
              borderColor: "var(--fg-accent)",
            }}
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: "var(--fg-text)" }}>
                <span
                  className="rounded px-1.5 py-0.5 text-[10px] font-bold"
                  style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
                >
                  #{pendingDecision.seq}
                </span>
                <span className="truncate">{pendingDecision.title}</span>
              </div>
              <p className="mt-0.5 truncate text-xs" style={{ color: "var(--fg-text-secondary)" }}>
                Option {pendingDecision.chosenIndex + 1}: <strong>{pendingDecision.optionLabel}</strong>
              </p>
              <p className="text-[10px]" style={{ color: "var(--fg-text-muted)" }}>
                Say &ldquo;yes&rdquo; or tap Confirm
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                aria-label="Confirm voice decision"
                className="rounded-full px-3.5 py-1.5 text-xs font-semibold transition hover:opacity-90"
                onClick={() => { void voice.confirmPendingDecision?.(); }}
                style={{
                  background: "var(--fg-accent)",
                  color: "var(--fg-accent-text)",
                }}
                type="button"
              >
                Confirm
              </button>
              <button
                aria-label="Cancel voice decision"
                className="rounded-full border px-3 py-1.5 text-xs font-medium transition hover:opacity-80"
                onClick={() => voice.cancelPendingDecision?.()}
                style={{
                  background: "var(--fg-panel)",
                  borderColor: "var(--fg-panel-border)",
                  color: "var(--fg-text-secondary)",
                }}
                type="button"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {isLive && voice.screenSharing && (
          <div
            aria-label="Screen sharing active"
            className="flex flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2 md:px-4"
            data-voice-screen-share-pill="true"
            role="status"
            style={{
              background: "var(--fg-error-bg, rgba(239, 68, 68, 0.12))",
              borderColor: "var(--fg-error-border, rgba(239, 68, 68, 0.35))",
              color: "var(--fg-error-text, #ef4444)",
            }}
          >
            <div className="flex min-w-0 items-center gap-2 text-xs font-semibold">
              <span
                aria-hidden="true"
                className="inline-block h-2 w-2 shrink-0 rounded-full fg-voice-dot-pulse"
                style={{ background: "currentColor" }}
              />
              <span className="shrink-0">
                Sharing screen ({activeScreenShareFps} fps)
              </span>
              {voice.screenShareLabel && (
                <span className="truncate font-normal opacity-85" title={voice.screenShareLabel}>
                  · {voice.screenShareLabel}
                </span>
              )}
            </div>
            <button
              aria-label="Stop sharing screen"
              className="min-h-[26px] shrink-0 rounded-full border px-3 py-0.5 text-[11px] font-semibold transition hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current"
              onClick={() => { void voice.stopScreenShare?.(); }}
              style={{
                background: "var(--fg-panel)",
                borderColor: "currentColor",
                color: "var(--fg-error-text, #ef4444)",
              }}
              type="button"
            >
              Stop
            </button>
          </div>
        )}

        <div className="flex flex-col gap-2.5 px-3.5 py-2.5 md:px-4">
          <div className="flex min-w-0 items-center gap-3">
            <TalkingOrb
              inputAnalyserRef={voice.inputAnalyserRef}
              micLive={ambientWakeWatch}
              mode={orbMode}
              muted={voice.muted}
              outputAnalyserRef={voice.outputAnalyserRef}
            />

            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="truncate text-xs font-semibold tracking-wide" style={{ color: "var(--fg-text)" }}>
                  {heading}
                </span>
                <div
                  aria-label="Switch voice mode"
                  className="inline-flex shrink-0 items-center rounded-full border p-0.5"
                  role="group"
                  style={{
                    background: "var(--fg-elevated)",
                    borderColor: "var(--fg-panel-border)",
                  }}
                >
                  <button
                    aria-pressed={!isLive}
                    className="min-h-[26px] rounded-full px-2.5 py-1 text-[11px] font-semibold leading-none transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)]"
                    onClick={() => voice.updatePrefs({ mode: "dictate" })}
                    style={
                      !isLive
                        ? { background: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                        : { color: "var(--fg-text-muted)" }
                    }
                    type="button"
                  >
                    Dictate
                  </button>
                  <button
                    aria-pressed={isLive}
                    className="flex min-h-[26px] items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold leading-none transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)]"
                    onClick={() => voice.updatePrefs({ mode: "live" })}
                    style={
                      isLive
                        ? { background: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                        : { color: "var(--fg-text-muted)" }
                    }
                    type="button"
                  >
                    {isLive && !voice.liveSuspended && !voice.muted && (
                      <span
                        aria-hidden="true"
                        className="inline-block h-1.5 w-1.5 rounded-full bg-current fg-voice-dot-pulse"
                      />
                    )}
                    <span>Live</span>
                  </button>
                </div>
                {hasOutputOverrides && outputOverrideChipLabel && (
                  <button
                    aria-label={`Voice output overrides: ${outputOverrideChipLabel}. Open voice settings`}
                    className="shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium leading-none transition hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)]"
                    onClick={() => setSettingsOpen(true)}
                    style={{
                      background: "var(--fg-accent-subtle-bg, var(--fg-elevated))",
                      borderColor: "var(--fg-accent)",
                      color: "var(--fg-accent)",
                    }}
                    title="Active voice output overrides — click to adjust"
                    type="button"
                  >
                    {outputOverrideChipLabel}
                  </button>
                )}
                {voice.voiceToast && (
                  <span
                    className="shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold leading-none"
                    role="status"
                    style={{
                      background: "var(--fg-accent)",
                      borderColor: "var(--fg-accent)",
                      color: "var(--fg-accent-text)",
                    }}
                  >
                    {voice.voiceToast}
                  </span>
                )}
                {showBatchBadge && (
                  <span
                    className="shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none"
                    style={{
                      background: "var(--fg-elevated)",
                      borderColor: "var(--fg-panel-border)",
                      color: "var(--fg-text-dim)",
                    }}
                    title="Using batch transcription"
                  >
                    Batch
                  </span>
                )}
                {!isLive && voice.state === "listening" && !voice.muted && !voice.draftPaused && !ambientStandby && voice.heardSpeech && (
                  <span
                    className="inline-block h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ background: "var(--fg-accent)" }}
                  />
                )}
                {ambientGatingActive && !voice.muted && voice.state === "listening" && !voice.draftPaused && (
                  <span
                    aria-label={
                      ambientStandby
                        ? ambientHearingOrChecking
                          ? `Hearing speech — checking for wake word ${wakeDisplayName}`
                          : `Ambient standby — say ${wakeDisplayName}`
                        : isLive
                          ? "Live conversation active — say pause or standby to sleep"
                          : `Ambient listening ${ambientFollowUpRemainingSec} seconds remaining`
                    }
                    className="shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium leading-none"
                    style={
                      ambientStandby && !ambientHearingOrChecking
                        ? {
                            background: "var(--fg-elevated)",
                            borderColor: "var(--fg-panel-border)",
                            color: "var(--fg-text-muted)",
                          }
                        : {
                            background: "var(--fg-accent-subtle-bg, var(--fg-elevated))",
                            borderColor: "var(--fg-accent)",
                            color: "var(--fg-accent)",
                          }
                    }
                  >
                    {ambientStandby
                      ? ambientHearingOrChecking
                        ? "Checking wake word…"
                        : `Standing by — say "${wakeDisplayName}"`
                      : isLive
                        ? 'Live · say "pause" for standby'
                        : `Listening · ${ambientFollowUpRemainingSec}s`}
                  </span>
                )}
                {ambientStandby && isLive && (voice.ambientPendingUpdatesCount ?? 0) > 0 && (
                  <span
                    aria-label={`${voice.ambientPendingUpdatesCount} ${voice.ambientPendingUpdatesCount === 1 ? "update" : "updates"} waiting`}
                    className="shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium leading-none"
                    style={{
                      background: "var(--fg-accent-subtle-bg, var(--fg-elevated))",
                      borderColor: "var(--fg-accent)",
                      color: "var(--fg-accent)",
                    }}
                    title="Wake to hear waiting workspace updates"
                  >
                    {voice.ambientPendingUpdatesCount}{" "}
                    {voice.ambientPendingUpdatesCount === 1 ? "update" : "updates"} waiting
                  </span>
                )}
                {!ambientStandby && (voice.pendingUpdatesCount ?? 0) > 0 && (
                  <span
                    aria-label={`${voice.pendingUpdatesCount} ${voice.pendingUpdatesCount === 1 ? "update" : "updates"} queued`}
                    className="shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium leading-none"
                    style={{
                      background: "var(--fg-accent-subtle-bg, var(--fg-elevated))",
                      borderColor: "var(--fg-accent)",
                      color: "var(--fg-accent)",
                    }}
                    title="Queued updates will be announced at the next quiet pause"
                  >
                    {voice.pendingUpdatesCount}{" "}
                    {voice.pendingUpdatesCount === 1 ? "update" : "updates"} queued
                  </span>
                )}
              </div>
              {voice.error ? (
                <p className="mt-0.5 truncate text-xs" role="alert" style={{ color: "var(--fg-error-text, #ef4444)" }} title={voice.error}>
                  {voice.error}
                </p>
              ) : (
                <p className="mt-0.5 truncate text-xs" style={{ color: "var(--fg-text-muted)" }} title={voice.caption || undefined}>
                  {voice.caption || defaultCaption}
                </p>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {canWakeAmbient && (
                <button
                  aria-label={`Wake ${wakeDisplayName}`}
                  className="flex h-9 items-center justify-center rounded-full border px-3 text-xs font-semibold transition hover:opacity-85 sm:h-8"
                  data-wake-busy={ambientHearingOrChecking ? "true" : undefined}
                  onClick={() => voice.wakeAmbient()}
                  style={
                    ambientHearingOrChecking
                      ? {
                          background: "var(--fg-elevated)",
                          borderColor: "var(--fg-panel-border)",
                          color: "var(--fg-text-muted)",
                        }
                      : {
                          background: "var(--fg-accent)",
                          borderColor: "var(--fg-accent)",
                          color: "var(--fg-accent-text)",
                        }
                  }
                  title={
                    ambientHearingOrChecking
                      ? "Hearing you — click to wake immediately"
                      : `Wake ${wakeDisplayName} for 20s (Alt+Shift+V works when browser window is focused)`
                  }
                  type="button"
                >
                  Wake
                </button>
              )}
              {isLive && voice.screenShareSupported && (
                <button
                  aria-label={voice.screenSharing ? "Stop sharing screen" : "Share screen"}
                  aria-pressed={Boolean(voice.screenSharing)}
                  className="flex h-9 w-9 items-center justify-center rounded-full border transition hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)] sm:h-8 sm:w-8"
                  onClick={() => { void voice.toggleScreenShare?.(); }}
                  style={
                    voice.screenSharing
                      ? { background: "var(--fg-error-bg)", borderColor: "var(--fg-error-border)", color: "var(--fg-error-text)" }
                      : { background: "var(--fg-elevated)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
                  }
                  title={
                    voice.screenSharing
                      ? `Stop sharing screen (${activeScreenShareFps} fps)`
                      : "Share a window or tab with GPT-Live 1.2"
                  }
                  type="button"
                >
                  {screenShareIcon}
                </button>
              )}
              <button
                aria-label={voice.muted ? "Unmute microphone" : "Mute microphone"}
                aria-pressed={voice.muted}
                className="flex h-9 w-9 items-center justify-center rounded-full border transition hover:opacity-80 sm:h-8 sm:w-8"
                onClick={voice.toggleMute}
                style={
                  voice.muted
                    ? { background: "var(--fg-error-bg)", borderColor: "var(--fg-error-border)", color: "var(--fg-error-text)" }
                    : { background: "var(--fg-elevated)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
                }
                title={voice.muted ? "Unmute microphone" : "Mute microphone"}
                type="button"
              >
                {voice.muted ? micOffIcon : micOnIcon}
              </button>

              <button
                ref={settingsTriggerRef}
                aria-expanded={popoverVisible}
                aria-haspopup="dialog"
                aria-label="Voice settings"
                className="flex h-9 w-9 items-center justify-center rounded-full border transition hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)] sm:h-8 sm:w-8"
                onClick={() => {
                  if (popoverVisible) {
                    closeSettings(true);
                  } else {
                    setSettingsOpen(true);
                  }
                }}
                style={
                  popoverVisible
                    ? { background: "var(--fg-accent)", borderColor: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                    : { background: "var(--fg-elevated)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
                }
                title="Voice settings"
                type="button"
              >
                {slidersIcon}
              </button>

              <button
                aria-label="End voice chat"
                className="flex h-9 w-9 items-center justify-center rounded-full border transition hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)] sm:h-8 sm:w-8"
                onClick={() => {
                  closeSettings(false);
                  voice.stop();
                }}
                style={{
                  background: "var(--fg-elevated)",
                  borderColor: "var(--fg-panel-border)",
                  color: "var(--fg-text-muted)",
                }}
                title="End voice chat"
                type="button"
              >
                {Icons.close}
              </button>
            </div>
          </div>

          {(canSendNow || canPauseResume || canBargeIn || canReconnectLive) && (
            <div className="flex flex-wrap items-center gap-2">
              {canReconnectLive && (
                <button
                  aria-label="Reconnect live voice"
                  className="flex h-11 flex-1 items-center justify-center gap-1.5 rounded-full border px-4 text-xs font-semibold transition hover:opacity-85 sm:h-8 sm:flex-none"
                  onClick={() => { void voice.reconnectLive?.(); }}
                  style={{
                    background: "var(--fg-accent)",
                    borderColor: "var(--fg-accent)",
                    color: "var(--fg-accent-text)",
                  }}
                  type="button"
                >
                  {resumeIcon}
                  <span>Reconnect</span>
                </button>
              )}
              {canSendNow && (
                <button
                  aria-label="Send voice turn now"
                  className="flex h-11 flex-1 items-center justify-center gap-1.5 rounded-full border px-4 text-xs font-semibold transition hover:opacity-85 sm:h-8 sm:flex-none"
                  onClick={voice.sendNow}
                  style={
                    highlightSend
                      ? { background: "var(--fg-accent)", borderColor: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                      : { background: "var(--fg-elevated)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
                  }
                  title={isLive ? "Send now" : "Send now (submit verbatim)"}
                  type="button"
                >
                  {sendArrowIcon}
                  <span>Send</span>
                </button>
              )}

              {canPauseResume && (
                <button
                  aria-label={voice.draftPaused ? "Resume ramble" : "Pause ramble"}
                  aria-pressed={voice.draftPaused}
                  className="flex h-11 flex-1 items-center justify-center gap-1.5 rounded-full border px-3.5 text-xs font-medium transition hover:opacity-85 sm:h-8 sm:flex-none"
                  onClick={voice.draftPaused ? voice.resumeRamble : voice.pauseRamble}
                  style={
                    voice.draftPaused
                      ? { background: "var(--fg-accent-subtle-bg, var(--fg-elevated))", borderColor: "var(--fg-accent)", color: "var(--fg-text)" }
                      : { background: "var(--fg-elevated)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
                  }
                  title={voice.draftPaused ? "Resume and keep appending to draft" : "Pause ramble without sending"}
                  type="button"
                >
                  {voice.draftPaused ? resumeIcon : pauseIcon}
                  <span>{voice.draftPaused ? "Resume" : "Pause"}</span>
                </button>
              )}

              {voice.state === "listening" && hasCancelableWork && (
                <button
                  aria-label="Cancel voice draft"
                  className="flex h-11 items-center justify-center gap-1 rounded-full border px-3.5 text-xs font-medium transition hover:opacity-85 sm:h-8"
                  onClick={voice.cancelDraft}
                  style={{
                    background: "var(--fg-elevated)",
                    borderColor: "var(--fg-panel-border)",
                    color: "var(--fg-text-secondary)",
                  }}
                  title="Discard current draft"
                  type="button"
                >
                  <span>Cancel</span>
                </button>
              )}

              {canBargeIn && (
                <button
                  aria-label={voice.state === "speaking" ? "Stop speaking" : "Stop response"}
                  className="flex h-11 flex-1 items-center justify-center gap-1.5 rounded-full border px-4 text-xs font-medium transition hover:opacity-85 sm:h-8 sm:flex-none"
                  onClick={() => voice.bargeIn()}
                  style={{
                    background: "var(--fg-stop-bg)",
                    borderColor: "var(--fg-stop-border)",
                    color: "var(--fg-stop-text)",
                  }}
                  title={voice.state === "speaking" ? "Stop speaking and listen" : "Stop and listen"}
                  type="button"
                >
                  {Icons.stop}
                  <span>Stop</span>
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Compact floating Voice Mode indicator shown at the bottom of the app while voice
 * stays live on a non-chat view, hovering over a fullscreen workspace panel, or paused while browsing another chat thread.
 */
export function FloatingVoicePill({
  voice,
  threadTitle,
  agentName,
  onReturnToChat,
  inline = false,
  bottomOffset,
  overFullscreen = false,
}: {
  voice: ComposerVoice;
  threadTitle: string;
  agentName?: string;
  onReturnToChat: () => void;
  /** Render inline directly above a chat composer (when paused on another chat) instead of fixed floating. */
  inline?: boolean;
  /** Custom fixed `bottom` CSS value to clear MobileTabs on mobile viewports. */
  bottomOffset?: string;
  /** Hover above a full-viewport workspace panel with live dictate/barge-in controls. */
  overFullscreen?: boolean;
}) {
  if (!voice.active) return null;

  const isPaused = voice.pausedAway;
  const isLive = voice.prefs.mode === "live";
  const resolvedWakePhrase =
    voice.ambientWakePhrase !== undefined
      ? voice.ambientWakePhrase
      : resolveAmbientWakePhrase(voice.prefs.ambientWakeWord, agentName);
  const ambientGatingActive = Boolean(voice.prefs.ambientMode && voice.prefs.cadence !== "manual" && resolvedWakePhrase !== null);
  const ambientStandby = Boolean(ambientGatingActive && voice.ambientStandby);
  const { ambientCapturing, ambientCheckingWake, ambientHearingOrChecking } =
    deriveAmbientStandbyActivity(voice, ambientStandby);
  const wakeDisplayName = resolvedWakePhrase ?? (isAmbientAgentNameSupported(agentName) ? getAmbientWakeDisplayName(agentName) : "Assistant");
  const pillOrbMode: VoiceOrbMode = isPaused
    ? "muted"
    : resolveVoiceOrbMode({
        state: voice.state,
        muted: voice.muted,
        draftPaused: voice.draftPaused,
        liveSuspended: Boolean(voice.liveSuspended),
        ambientStandby,
        ambientCapturing,
        ambientCheckingWake,
        transcribingDraft: voice.transcribingDraft,
      });
  const statusText = isPaused
    ? "Voice paused"
    : ambientGatingActive && !voice.muted && voice.state === "listening" && !voice.draftPaused && ambientStandby
      ? ambientCapturing
        ? "Hearing you…"
        : ambientCheckingWake
          ? "Checking wake word…"
          : `Say "${wakeDisplayName}"`
      : pillStatusLabel(voice.state, voice.muted, voice.draftPaused, agentName, Boolean(voice.liveSuspended && !ambientStandby));
  const hasDraftOrInterim = !isLive && Boolean(voice.draftText || voice.interimText || voice.transcribingDraft || voice.draftPaused);
  const canSendNow =
    overFullscreen &&
    !isPaused &&
    !ambientStandby &&
    voice.state === "listening" &&
    (isLive
      ? voice.prefs.cadence === "manual" && Boolean(voice.liveConnected) && !voice.liveSuspended && !voice.muted
      : (!voice.muted || hasDraftOrInterim) && (voice.prefs.cadence === "manual" || voice.heardSpeech || hasDraftOrInterim));
  const canBargeIn = overFullscreen && !isPaused && (voice.state === "speaking" || voice.state === "thinking");
  const canWake =
    overFullscreen &&
    !isPaused &&
    canWakeAmbientVoice({
      ambientGatingActive,
      muted: voice.muted,
      ambientStandby,
      draftPaused: voice.draftPaused,
      state: voice.state,
    });
  const liveSnippet = overFullscreen && !isPaused
    ? ((!isLive ? (voice.interimText || voice.draftText) : (voice.liveUserTranscript || voice.liveAssistantTranscript)) || voice.caption || "").trim()
    : "";
  const secondaryText = liveSnippet || threadTitle;

  return (
    <div
      aria-label={isPaused ? "Voice chat paused" : "Voice chat active"}
      className={
        inline
          ? "mx-auto mb-2 flex max-w-3xl items-center justify-between gap-2.5 rounded-2xl border px-3.5 py-2 shadow-sm"
          : `fixed left-1/2 ${overFullscreen ? "z-[54]" : "z-[44]"} flex max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-2.5 rounded-full border px-3.5 py-2 shadow-lg`
      }
      data-orb-mode={pillOrbMode}
      data-voice-over-fullscreen={overFullscreen ? "true" : undefined}
      role="region"
      style={{
        ...(inline ? {} : { bottom: overFullscreen ? "1rem" : (bottomOffset ?? "1rem") }),
        background: "var(--fg-panel)",
        borderColor: isPaused ? "var(--fg-panel-border)" : "var(--fg-accent-subtle-border, var(--fg-panel-border))",
      }}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        {pillOrbMode === "thinking" ? (
          <span
            aria-hidden="true"
            className="h-2.5 w-2.5 shrink-0 rounded-full border-2 border-t-transparent fg-voice-orb-spin"
            data-pill-indicator="thinking"
            style={{ borderColor: "var(--fg-accent)", borderTopColor: "transparent" }}
          />
        ) : pillOrbMode === "standby-hearing" ? (
          <span
            aria-hidden="true"
            className="h-2.5 w-2.5 shrink-0 rounded-full border-2 fg-voice-dot-pulse"
            data-pill-indicator="standby-hearing"
            style={{
              background: "var(--fg-accent-subtle-bg, var(--fg-elevated))",
              borderColor: "var(--fg-accent)",
            }}
          />
        ) : (
          <span
            aria-hidden="true"
            className={`h-2.5 w-2.5 shrink-0 rounded-full ${pillOrbMode === "listening" || pillOrbMode === "speaking" ? "fg-voice-dot-pulse" : ""}`}
            data-pill-indicator={pillOrbMode}
            style={{
              background: pillOrbMode === "muted" || pillOrbMode === "standby" ? "var(--fg-text-dim)" : "var(--fg-accent)",
            }}
          />
        )}
        <div className="flex min-w-0 items-center gap-1.5 text-xs">
          <span className="shrink-0 font-semibold" style={{ color: "var(--fg-text)" }}>
            {statusText}
          </span>
          <span aria-hidden="true" style={{ color: "var(--fg-text-dim)" }}>·</span>
          <span className={inline ? "truncate" : "max-w-[14rem] truncate"} style={{ color: "var(--fg-text-muted)" }} title={secondaryText}>
            {secondaryText}
          </span>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {canWake && (
          <button
            aria-label={`Wake ${wakeDisplayName}`}
            className="flex h-7 items-center rounded-full border px-2.5 text-xs font-semibold transition hover:opacity-85"
            data-wake-busy={ambientHearingOrChecking ? "true" : undefined}
            onClick={() => voice.wakeAmbient()}
            style={
              ambientHearingOrChecking
                ? {
                    background: "var(--fg-elevated)",
                    borderColor: "var(--fg-panel-border)",
                    color: "var(--fg-text-muted)",
                  }
                : {
                    background: "var(--fg-accent)",
                    borderColor: "var(--fg-accent)",
                    color: "var(--fg-accent-text)",
                  }
            }
            title={
              ambientHearingOrChecking
                ? "Hearing you — click to wake immediately"
                : `Wake ${wakeDisplayName}`
            }
            type="button"
          >
            Wake
          </button>
        )}

        {canSendNow && (
          <button
            aria-label="Send voice turn now"
            className="flex h-7 items-center gap-1 rounded-full px-2.5 text-xs font-semibold transition hover:opacity-85"
            onClick={voice.sendNow}
            style={{
              background: "var(--fg-accent)",
              color: "var(--fg-accent-text)",
            }}
            title="Send now"
            type="button"
          >
            {sendArrowIcon}
            <span>Send</span>
          </button>
        )}

        {canBargeIn && (
          <button
            aria-label={voice.state === "speaking" ? "Stop speaking" : "Stop response"}
            className="flex h-7 items-center gap-1 rounded-full border px-2.5 text-xs font-medium transition hover:opacity-85"
            onClick={() => voice.bargeIn()}
            style={{
              background: "var(--fg-stop-bg)",
              borderColor: "var(--fg-stop-border)",
              color: "var(--fg-stop-text)",
            }}
            title={voice.state === "speaking" ? "Stop speaking and listen" : "Stop and listen"}
            type="button"
          >
            {Icons.stop}
            <span>Stop</span>
          </button>
        )}

        <button
          className="flex h-7 items-center rounded-full px-2.5 text-xs font-medium transition hover:opacity-85"
          onClick={onReturnToChat}
          style={
            canSendNow || canWake
              ? { background: "var(--fg-elevated)", border: "1px solid var(--fg-panel-border)", color: "var(--fg-text)" }
              : { background: "var(--fg-accent)", color: "var(--fg-accent-text)" }
          }
          type="button"
        >
          {isPaused ? "Return" : overFullscreen ? "Back to chat" : "Return to chat"}
        </button>

        {!isPaused && (
          <button
            aria-label={voice.muted ? "Unmute microphone" : "Mute microphone"}
            aria-pressed={voice.muted}
            className="flex h-7 w-7 items-center justify-center rounded-full border transition hover:opacity-80"
            onClick={voice.toggleMute}
            style={
              voice.muted
                ? { background: "var(--fg-error-bg)", borderColor: "var(--fg-error-border)", color: "var(--fg-error-text)" }
                : { background: "var(--fg-elevated)", borderColor: "var(--fg-panel-border)", color: "var(--fg-text-secondary)" }
            }
            title={voice.muted ? "Unmute microphone" : "Mute microphone"}
            type="button"
          >
            {voice.muted ? micOffIcon : micOnIcon}
          </button>
        )}

        <button
          aria-label="End voice chat"
          className="flex h-7 items-center gap-1 rounded-full border px-2 text-xs font-medium transition hover:opacity-80"
          onClick={voice.stop}
          style={{
            background: "var(--fg-elevated)",
            borderColor: "var(--fg-panel-border)",
            color: "var(--fg-text-muted)",
          }}
          title="End voice chat"
          type="button"
        >
          {Icons.close}
          <span className="hidden sm:inline">End</span>
        </button>
      </div>
    </div>
  );
}
