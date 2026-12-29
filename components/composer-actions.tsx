"use client";

/**
 * Right-hand composer controls: Send/Voice pinned at the right edge, the mic
 * (feature `chat.dictation`) beside it, and Stop added outside them on the left
 * while a turn runs. Clicking Mic starts live-streaming dictation directly into
 * the composer textarea at the caret (with Pause/Resume, Cancel, and Done —
 * never auto-sending). While Voice Mode (`chat.voice`) is active, the composer
 * Mic doubles as a synced Mute/Unmute toggle instead of ending the call.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, type MouseEvent, type RefObject } from "react";
import { flushSync } from "react-dom";
import { Icons } from "./nav/icons";
import {
  adjustSelectionForRangeEdit,
  applyLiveDictationInterim,
  commitLiveDictationSpan,
  composerActionMode,
  formatElapsed,
  reconcileDictationSpan,
  resolveSpanAnchorEnd,
  revertLiveDictationSpan,
  type LiveDictationSpan,
} from "@/lib/dictation";
import { useFeatures } from "@/lib/features-client";
import { useDictation, type UseDictationOptions } from "@/lib/use-dictation";
import type { ComposerVoice } from "@/lib/use-voice-mode";

const ERROR_CLEAR_MS = 6000;
const BARS = 24;
const SAMPLE_MS = 70;

const arrowUp = <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2.25} viewBox="0 0 24 24"><path d="M12 19V5m0 0l-6 6m6-6l6 6" strokeLinecap="round" strokeLinejoin="round" /></svg>;
const nudgeIcon = <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2.25} viewBox="0 0 24 24"><path d="M6 4v8a4 4 0 004 4h9m0 0l-4-4m4 4l-4 4" strokeLinecap="round" strokeLinejoin="round" /></svg>;
const micIcon = <svg aria-hidden="true" className="h-[18px] w-[18px]" fill="none" stroke="currentColor" strokeWidth={1.75} viewBox="0 0 24 24"><path d="M12 18.75a6 6 0 006-6v-1.5m-6 7.5a6 6 0 01-6-6v-1.5m6 7.5v3.75m-3.75 0h7.5M12 15.75a3 3 0 01-3-3V4.5a3 3 0 116 0v8.25a3 3 0 01-3 3z" strokeLinecap="round" strokeLinejoin="round" /></svg>;
const micOffIcon = <svg aria-hidden="true" className="h-[18px] w-[18px]" fill="none" stroke="currentColor" strokeWidth={1.75} viewBox="0 0 24 24"><path d="M12 18.75a6 6 0 005.2-3M6 11.25v1.5a6 6 0 006 6v3.75m-3.75 0h7.5M15 9.75V4.5a3 3 0 00-5.4-1.8M9 9v3.75a3 3 0 004.8 2.4M3 3l18 18" strokeLinecap="round" strokeLinejoin="round" /></svg>;
const pauseIcon = <svg aria-hidden="true" className="h-3.5 w-3.5" fill="currentColor" viewBox="0 0 24 24"><rect height="14" rx="1.5" width="4" x="6" y="5" /><rect height="14" rx="1.5" width="4" x="14" y="5" /></svg>;
const resumeIcon = <svg aria-hidden="true" className="h-3.5 w-3.5" fill="currentColor" viewBox="0 0 24 24"><path d="M7.5 5.25a.75.75 0 011.14-.64l10.5 6.75a.75.75 0 010 1.28l-10.5 6.75A.75.75 0 017.5 18.75V5.25z" /></svg>;
// 5-bar symmetrical waveform icon for Start voice chat (matches composer circular accent button).
const voiceWaveIcon = (
  <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" strokeLinecap="round" strokeWidth={2} viewBox="0 0 24 24">
    <path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4" />
  </svg>
);

// Mic+Send keep one width, so whatever sits left of the buttons only moves when Stop appears.
const micSendWidth = "min-w-[94px] justify-end md:min-w-[70px]";
const circle = "flex shrink-0 items-center justify-center rounded-full h-11 w-11 [&>svg]:h-5 [&>svg]:w-5 md:h-8 md:w-8 md:[&>svg]:h-4 md:[&>svg]:w-4 transition disabled:cursor-not-allowed disabled:opacity-40";
const stopClass = "border bg-[var(--fg-stop-bg)] border-[var(--fg-stop-border)] text-[var(--fg-stop-text)] hover:bg-[var(--fg-stop-hover-bg)] hover:border-[var(--fg-stop-hover-border)] hover:text-[var(--fg-stop-hover-text)]";
const darkCircle = { background: "var(--fg-input-text)", color: "var(--fg-input-bg)" } as const;
const spinner = <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />;
// Clicking Send/Mic leaves focus in the composer, so typing can continue right after.
const keepComposerFocus = (e: MouseEvent) => e.preventDefault();

export type ComposerDictation = ReturnType<typeof useComposerDictation>;

/** Dictation wired to a composer textarea: live interim words and finalized transcripts land at the caret. */
export function useComposerDictation({ textareaRef, setValue, onInserted, threadId, dictationOptions }: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  /** The composer's state setter; called with an updater so concurrent typing isn't lost. */
  setValue: (update: (current: string) => string) => void;
  /** Runs after live or finalized transcript text lands (e.g. to resize the textarea). */
  onInserted?: () => void;
  /** Current thread scope; switching threads cancels any active dictation so audio never bleeds across chats. */
  threadId?: string | null;
  /** Optional hook overrides (used by behavioral tests). */
  dictationOptions?: UseDictationOptions;
}) {
  const { isEnabled } = useFeatures();
  const spansRef = useRef<Map<number, LiveDictationSpan>>(new Map());
  const committedSpansRef = useRef<LiveDictationSpan[]>([]);
  const lastInsertedEndRef = useRef<number>(-1);

  const handleInterimText = useCallback((slotId: number, text: string) => {
    // Ignore empty interim clears between commit and completion so live text never flickers.
    if (!text.trim()) return;
    const el = textareaRef.current;
    const wasFocused = Boolean(el && document.activeElement === el);
    const prevSelStart = el?.selectionStart ?? 0;
    const prevSelEnd = el?.selectionEnd ?? 0;

    // Read snapshots outside the state updater so React StrictMode double-invocations stay 100% pure.
    const snapSpans = spansRef.current;
    const snapCommitted = committedSpansRef.current;

    let computed: {
      nextSpans: Map<number, LiveDictationSpan>;
      nextCommitted: LiveDictationSpan[];
      rangeStart: number;
      rangeOldEnd: number;
      rangeNewEnd: number;
      changed: boolean;
      valueLen: number;
      caret: number;
    } | null = null;

    flushSync(() => {
      setValue((current) => {
        const nextSpans = new Map(snapSpans);
        const existing = nextSpans.get(slotId) ?? null;

        let start = el ? prevSelStart : current.length;
        let end = el ? prevSelEnd : current.length;
        if (!existing && !wasFocused) {
          let latestEarlierEnd: number | null = null;
          for (const [otherId, otherSpan] of nextSpans.entries()) {
            if (otherId < slotId) {
              const rec = reconcileDictationSpan(current, otherSpan);
              nextSpans.set(otherId, rec);
              if (!rec.detached && (latestEarlierEnd === null || rec.end > latestEarlierEnd)) {
                latestEarlierEnd = rec.end;
              }
            }
          }
          if (latestEarlierEnd !== null) {
            start = latestEarlierEnd;
            end = latestEarlierEnd;
          } else if (snapCommitted.length > 0) {
            const pos = resolveSpanAnchorEnd(current, snapCommitted[snapCommitted.length - 1]!);
            start = pos;
            end = pos;
          } else if (lastInsertedEndRef.current >= 0 && lastInsertedEndRef.current <= current.length) {
            start = lastInsertedEndRef.current;
            end = lastInsertedEndRef.current;
          }
        }

        const res = applyLiveDictationInterim(current, existing, text, start, end);
        if (res.span) nextSpans.set(slotId, res.span);
        else nextSpans.delete(slotId);

        for (const [otherId, otherSpan] of nextSpans.entries()) {
          if (otherId !== slotId) {
            nextSpans.set(otherId, reconcileDictationSpan(res.value, otherSpan));
          }
        }
        const nextCommitted = snapCommitted.map((s) => reconcileDictationSpan(res.value, s));

        computed = {
          nextSpans,
          nextCommitted,
          rangeStart: res.rangeStart,
          rangeOldEnd: res.rangeOldEnd,
          rangeNewEnd: res.rangeNewEnd,
          changed: res.changed,
          valueLen: res.value.length,
          caret: res.caret,
        };
        return res.value;
      });
    });

    if (computed) {
      const done = computed as {
        nextSpans: Map<number, LiveDictationSpan>;
        nextCommitted: LiveDictationSpan[];
        rangeStart: number;
        rangeOldEnd: number;
        rangeNewEnd: number;
        changed: boolean;
        valueLen: number;
        caret: number;
      };
      spansRef.current = done.nextSpans;
      committedSpansRef.current = done.nextCommitted;
      if (done.caret >= 0) lastInsertedEndRef.current = done.caret;
      if (wasFocused && el && done.changed) {
        const adj = adjustSelectionForRangeEdit(
          prevSelStart,
          prevSelEnd,
          done.rangeStart,
          done.rangeOldEnd,
          done.rangeNewEnd,
          done.valueLen,
        );
        el.setSelectionRange(adj.start, adj.end);
      }
      if (done.changed) onInserted?.();
    }
  }, [textareaRef, setValue, onInserted]);

  const handleSegmentCommit = useCallback((slotId: number, finalText: string) => {
    const el = textareaRef.current;
    const wasFocused = Boolean(el && document.activeElement === el);
    const prevSelStart = el?.selectionStart ?? 0;
    const prevSelEnd = el?.selectionEnd ?? 0;

    const snapSpans = spansRef.current;
    const snapCommitted = committedSpansRef.current;

    let computed: {
      nextSpans: Map<number, LiveDictationSpan>;
      nextCommitted: LiveDictationSpan[];
      rangeStart: number;
      rangeOldEnd: number;
      rangeNewEnd: number;
      changed: boolean;
      valueLen: number;
      caret: number;
    } | null = null;

    flushSync(() => {
      setValue((current) => {
        const nextSpans = new Map(snapSpans);
        const existing = nextSpans.get(slotId) ?? null;
        nextSpans.delete(slotId);

        let anchorStart = el ? prevSelStart : current.length;
        let anchorEnd = el ? prevSelEnd : current.length;
        if (!existing) {
          // Preserve chronological order if a later utterance already started streaming before this slot finalized.
          let earliestLaterStart: number | null = null;
          for (const [otherId, otherSpan] of nextSpans.entries()) {
            if (otherId > slotId) {
              const rec = reconcileDictationSpan(current, otherSpan);
              nextSpans.set(otherId, rec);
              if (!rec.detached && (earliestLaterStart === null || rec.start < earliestLaterStart)) {
                earliestLaterStart = rec.start;
              }
            }
          }
          if (earliestLaterStart !== null) {
            anchorStart = earliestLaterStart;
            anchorEnd = earliestLaterStart;
          } else if (!wasFocused && snapCommitted.length > 0) {
            const pos = resolveSpanAnchorEnd(current, snapCommitted[snapCommitted.length - 1]!);
            anchorStart = pos;
            anchorEnd = pos;
          } else if (!wasFocused && lastInsertedEndRef.current >= 0 && lastInsertedEndRef.current <= current.length) {
            anchorStart = lastInsertedEndRef.current;
            anchorEnd = lastInsertedEndRef.current;
          }
        }

        const res = commitLiveDictationSpan(current, existing, finalText, anchorStart, anchorEnd);
        for (const [otherId, otherSpan] of nextSpans.entries()) {
          nextSpans.set(otherId, reconcileDictationSpan(res.value, otherSpan));
        }
        const nextCommitted = snapCommitted.map((s) => reconcileDictationSpan(res.value, s));
        if (res.committedSpan) nextCommitted.push(res.committedSpan);

        computed = {
          nextSpans,
          nextCommitted,
          rangeStart: res.rangeStart,
          rangeOldEnd: res.rangeOldEnd,
          rangeNewEnd: res.rangeNewEnd,
          changed: res.changed,
          valueLen: res.value.length,
          caret: res.caret,
        };
        return res.value;
      });
    });

    if (computed) {
      const done = computed as {
        nextSpans: Map<number, LiveDictationSpan>;
        nextCommitted: LiveDictationSpan[];
        rangeStart: number;
        rangeOldEnd: number;
        rangeNewEnd: number;
        changed: boolean;
        valueLen: number;
        caret: number;
      };
      spansRef.current = done.nextSpans;
      committedSpansRef.current = done.nextCommitted;
      if (done.caret >= 0) lastInsertedEndRef.current = done.caret;
      if (wasFocused && el && done.changed) {
        const adj = adjustSelectionForRangeEdit(
          prevSelStart,
          prevSelEnd,
          done.rangeStart,
          done.rangeOldEnd,
          done.rangeNewEnd,
          done.valueLen,
        );
        el.setSelectionRange(adj.start, adj.end);
      }
      if (done.changed) onInserted?.();
    }
  }, [textareaRef, setValue, onInserted]);

  // On transcription error, keep any already-visible live interim text in the box and just release the span.
  const handleSegmentError = useCallback((slotId: number) => {
    const nextSpans = new Map(spansRef.current);
    const existing = nextSpans.get(slotId);
    nextSpans.delete(slotId);
    spansRef.current = nextSpans;
    if (existing) {
      committedSpansRef.current = [...committedSpansRef.current, existing];
    }
  }, []);

  // Only focus the textarea when the user explicitly finishes dictation (Done / Enter), never mid-session.
  const handleSessionDone = useCallback(() => {
    const target = textareaRef.current;
    if (!target) return;
    target.focus();
    const pos = lastInsertedEndRef.current;
    if (pos >= 0 && pos <= target.value.length) {
      target.setSelectionRange(pos, pos);
    }
  }, [textareaRef]);

  const handleCancelSession = useCallback(() => {
    const snapSpans = spansRef.current;
    const snapCommitted = committedSpansRef.current;
    if (snapSpans.size === 0 && snapCommitted.length === 0) return;

    const el = textareaRef.current;
    const wasFocused = Boolean(el && document.activeElement === el);
    let finalCaret = -1;

    flushSync(() => {
      setValue((current) => {
        let next = current;
        const activeOrdered = [...snapSpans.entries()].sort((a, b) => b[0] - a[0]);
        for (const [, span] of activeOrdered) {
          const reverted = revertLiveDictationSpan(next, span);
          next = reverted.value;
          if (reverted.caret >= 0) finalCaret = reverted.caret;
        }
        // Revert still-attached committed clauses from this session in reverse order (preserving manual edits).
        for (let i = snapCommitted.length - 1; i >= 0; i--) {
          const reverted = revertLiveDictationSpan(next, snapCommitted[i]!);
          next = reverted.value;
          if (reverted.caret >= 0) finalCaret = reverted.caret;
        }
        return next;
      });
    });

    spansRef.current = new Map();
    committedSpansRef.current = [];
    lastInsertedEndRef.current = -1;
    if (wasFocused && el && finalCaret >= 0) {
      el.setSelectionRange(finalCaret, finalCaret);
    }
    onInserted?.();
  }, [textareaRef, setValue, onInserted]);

  const d = useDictation(
    {
      onInterimText: handleInterimText,
      onSegmentCommit: handleSegmentCommit,
      onSegmentError: handleSegmentError,
      onSessionDone: handleSessionDone,
      onCancelSession: handleCancelSession,
    },
    dictationOptions,
  );

  // Clear session span tracking whenever dictation returns to idle.
  useEffect(() => {
    if (d.state === "idle") {
      spansRef.current = new Map();
      committedSpansRef.current = [];
      lastInsertedEndRef.current = -1;
    }
  }, [d.state]);

  // Switching to another chat thread silently stops dictation synchronously before paint without mutating the new chat's draft.
  const prevThreadIdRef = useRef<string | null | undefined>(threadId);
  const cancelRef = useRef(d.cancel);
  const stateRef = useRef(d.state);
  useLayoutEffect(() => {
    cancelRef.current = d.cancel;
    stateRef.current = d.state;
  }, [d.cancel, d.state]);
  useLayoutEffect(() => {
    if (prevThreadIdRef.current !== threadId) {
      prevThreadIdRef.current = threadId;
      spansRef.current = new Map();
      committedSpansRef.current = [];
      lastInsertedEndRef.current = -1;
      if (stateRef.current !== "idle") {
        cancelRef.current({ silent: true });
      }
    }
  }, [threadId]);

  const { error, clearError } = d;
  useEffect(() => {
    if (!error) return;
    const t = setTimeout(clearError, ERROR_CLEAR_MS);
    return () => clearTimeout(t);
  }, [error, clearError]);

  return { ...d, textareaRef, available: d.supported && isEnabled("chat.dictation") };
}

/** Rolling input-level bars, drawn straight to the DOM (no per-frame renders). */
function Waveform({ analyserRef, live }: { analyserRef: RefObject<AnalyserNode | null>; live: boolean }) {
  const barsRef = useRef<Array<HTMLSpanElement | null>>([]);
  useEffect(() => {
    if (!live) return;
    const levels: number[] = Array(BARS).fill(0);
    let buf: Uint8Array<ArrayBuffer> | null = null;
    let raf = 0;
    let last = 0;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (now - last < SAMPLE_MS) return;
      last = now;
      const a = analyserRef.current;
      let level = 0;
      if (a) {
        if (!buf || buf.length !== a.fftSize) buf = new Uint8Array(a.fftSize);
        a.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
        level = Math.min(1, Math.sqrt(sum / buf.length) * 5);
      }
      levels.shift();
      levels.push(level);
      levels.forEach((l, i) => {
        const bar = barsRef.current[i];
        if (bar) bar.style.height = `${Math.max(12, Math.round(l * 100))}%`;
      });
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [analyserRef, live]);

  return (
    <span aria-hidden="true" className="flex h-5 min-w-0 flex-1 items-center justify-end gap-[2px] overflow-hidden" style={{ opacity: live ? 1 : 0.45 }}>
      {Array.from({ length: BARS }, (_, i) => (
        <span
          key={i}
          ref={(el) => { barsRef.current[i] = el; }}
          className="w-[3px] shrink-0 rounded-full transition-[height] duration-75"
          style={{ height: "12%", background: "var(--fg-text-muted)" }}
        />
      ))}
    </span>
  );
}

export function ComposerActions({ dictation, voice, hasContent, onSend, sendDisabled, disabled, sendTitle = "Send (Enter)", nudge, sending, onStop, stopping }: {
  dictation: ComposerDictation;
  /** Optional inline Voice Mode controller (feature `chat.voice`). */
  voice?: ComposerVoice;
  hasContent: boolean;
  onSend: () => void;
  /** Send is blocked even with content (e.g. a send already in flight). */
  sendDisabled?: boolean;
  /** Whole composer is off (e.g. a closed session). */
  disabled?: boolean;
  sendTitle?: string;
  /** Send steers the running reply instead (shown as Nudge). */
  nudge?: boolean;
  sending?: boolean;
  /** Set while a turn runs: Stop shows between the mic and Send. */
  onStop?: () => void;
  /** A stop was requested and the turn hasn't ended yet. */
  stopping?: boolean;
}) {
  const {
    available,
    state,
    mode: dictationMode,
    canPause,
    elapsedMs,
    analyserRef,
    error,
    start,
    stop,
    pause,
    resume,
    cancel,
    textareaRef,
  } = dictation;
  const voiceAvailable = !!voice?.available;
  const circularControls = available || voiceAvailable;
  const recording = state === "recording";
  const paused = state === "paused";
  const transcribing = state === "transcribing";
  const actionMode = composerActionMode({
    dictating: state !== "idle",
    running: !!onStop,
    hasContent,
    dictationAvailable: available,
    voiceAvailable,
  });

  // While dictating, Esc discards and Enter finishes (instead of the composer sending or interrupting).
  useEffect(() => {
    if (!actionMode.recording) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancel(); }
      // Any unshifted Enter in this composer (Cmd/Ctrl+Enter included) finishes rather than sends.
      else if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.target === textareaRef.current) {
        e.preventDefault();
        e.stopPropagation();
        if (recording || paused) stop();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [actionMode.recording, recording, paused, cancel, stop, textareaRef]);

  // A composer that shuts mid-recording (e.g. the session closed) drops the clip.
  useEffect(() => {
    if (disabled && state !== "idle") cancel();
  }, [disabled, state, cancel]);

  const stopButton = actionMode.controls.includes("stop") && (circularControls ? (
    <button aria-label={stopping ? "Stopping" : "Stop"} className={`${circle} ${stopClass}`} disabled={disabled || stopping} onClick={onStop} title={stopping ? "Stopping…" : "Stop (Esc)"} type="button">{stopping ? spinner : Icons.stop}</button>
  ) : (
    <button className={`flex shrink-0 items-center gap-2 rounded-full px-4 py-2 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50 md:px-3 md:py-1.5 ${stopClass}`} disabled={disabled || stopping} onClick={onStop} title="Stop (Esc)" type="button">{Icons.stop} {stopping ? "Stopping…" : "Stop"}</button>
  ));

  // Stop stays in the dictation strip, so a running turn can be interrupted mid-dictation.
  if (actionMode.recording) {
    const isLiveStreaming = recording && dictationMode === "streaming";
    const statusLabel = recording
      ? formatElapsed(elapsedMs)
      : paused
        ? "Paused"
        : "Transcribing…";
    return (
      <div className="flex min-w-0 flex-1 items-center justify-end gap-1.5 md:gap-2">
        {stopButton}
        {isLiveStreaming && (
          <span
            className="inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold leading-none"
            style={{
              background: "var(--fg-accent-subtle-bg)",
              color: "var(--fg-accent)",
            }}
            title="Live streaming into message box"
          >
            <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-current fg-voice-dot-pulse" />
            <span>Live</span>
          </span>
        )}
        <Waveform analyserRef={analyserRef} live={recording} />
        <span aria-live="polite" className="shrink-0 text-xs tabular-nums" style={{ color: "var(--fg-text-muted)" }}>
          {statusLabel}
        </span>
        {canPause && (recording || paused) && (
          <button
            aria-label={paused ? "Resume dictation" : "Pause dictation"}
            aria-pressed={paused}
            className={`${circle} border hover:opacity-75`}
            onClick={paused ? resume : pause}
            onMouseDown={keepComposerFocus}
            style={
              paused
                ? { borderColor: "var(--fg-accent)", color: "var(--fg-accent)", background: "var(--fg-accent-subtle-bg)" }
                : { borderColor: "var(--fg-panel-border)", color: "var(--fg-text-muted)" }
            }
            title={paused ? "Resume dictating at cursor" : "Pause dictating to edit"}
            type="button"
          >
            {paused ? resumeIcon : pauseIcon}
          </button>
        )}
        <button aria-label="Cancel dictation" className={`${circle} border hover:opacity-70`} onClick={() => cancel()} style={{ borderColor: "var(--fg-panel-border)", color: "var(--fg-text-muted)" }} title="Cancel (Esc)" type="button">{Icons.close}</button>
        <button aria-label={transcribing ? "Transcribing" : "Done dictating"} className={`${circle} hover:opacity-85`} disabled={transcribing} onClick={stop} onMouseDown={keepComposerFocus} style={darkCircle} title={transcribing ? "Transcribing…" : "Done: finish dictating (Enter)"} type="button">
          {transcribing ? spinner : Icons.check}
        </button>
      </div>
    );
  }

  const sendOff = disabled || sendDisabled || !actionMode.canSend;
  const displayError = error || (!voice?.active ? voice?.error : null);
  const showVoice = actionMode.controls.includes("voice") && !!voice;
  const showSend = actionMode.controls.includes("send");
  const micActsAsVoiceMute = Boolean(voice?.active && !voice.pausedAway);
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {displayError && <span className="min-w-0 max-w-[220px] truncate text-xs" role="alert" style={{ color: "var(--fg-error-text, #ef4444)" }} title={displayError}>{displayError}</span>}
      {stopButton}
      <div className={`flex shrink-0 items-center gap-1.5 ${available ? micSendWidth : ""}`}>
        {actionMode.controls.includes("mic") && (
          micActsAsVoiceMute && voice ? (
            <button
              aria-label={voice.muted ? "Unmute microphone" : "Mute microphone"}
              aria-pressed={voice.muted}
              className={`${circle} border hover:opacity-80`}
              disabled={disabled}
              onClick={voice.toggleMute}
              onMouseDown={keepComposerFocus}
              style={
                voice.muted
                  ? { background: "var(--fg-error-bg)", borderColor: "var(--fg-error-border)", color: "var(--fg-error-text)" }
                  : { borderColor: "var(--fg-accent)", color: "var(--fg-accent)", background: "var(--fg-accent-subtle-bg)" }
              }
              title={voice.muted ? "Unmute voice chat" : "Mute voice chat"}
              type="button"
            >
              {voice.muted ? micOffIcon : micIcon}
            </button>
          ) : (
            <button
              aria-label="Dictate"
              className={`${circle} border hover:opacity-70`}
              disabled={disabled}
              onClick={() => { void start(); }}
              onMouseDown={keepComposerFocus}
              style={{ borderColor: "var(--fg-panel-border)", color: "var(--fg-text-muted)" }}
              title="Dictate live into message"
              type="button"
            >
              {micIcon}
            </button>
          )
        )}
        {showVoice && voice && (
          <button
            aria-label={voice.active ? "End voice chat" : "Start voice chat"}
            aria-pressed={voice.active}
            className={`${circle} hover:opacity-90 ${voice.active ? "ring-2 ring-[var(--fg-accent)] ring-offset-2 ring-offset-[var(--fg-input-bg)]" : ""}`}
            disabled={disabled}
            onClick={() => (voice.active ? voice.stop() : void voice.start())}
            onMouseDown={keepComposerFocus}
            style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
            title={voice.active ? "End voice chat" : "Start voice chat"}
            type="button"
          >
            {voice.state === "connecting" ? spinner : voiceWaveIcon}
          </button>
        )}
        {!showSend ? null : circularControls ? (
          <button aria-label={sending ? "Sending" : nudge ? "Nudge" : "Send"} className={`${circle} hover:opacity-90`} disabled={sendOff} onClick={onSend} onMouseDown={keepComposerFocus} style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }} title={sendTitle} type="button">
            {sending ? spinner : nudge ? nudgeIcon : arrowUp}
          </button>
        ) : (
          // Dictation and voice off: the original pill, so installs without the flags look unchanged.
          <button className="shrink-0 rounded-full px-4 py-2 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50 md:px-3 md:py-1.5" disabled={sendOff} onClick={onSend} onMouseDown={keepComposerFocus} style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }} title={sendTitle} type="button">
            {sending ? "Sending…" : nudge ? "↳ Nudge" : "Send"}
          </button>
        )}
      </div>
    </div>
  );
}
