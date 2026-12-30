"use client";

import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import {
  buildDiagnosticJson,
  perfNow,
  type VoiceDebugBus,
  type VoiceDebugEvent,
  type VoiceDebugPeerStatus,
} from "@/lib/voice-debug";
import {
  computeBargeFloor,
  LIVE_BARGE_FLOOR_MULTIPLIER,
  LIVE_BARGE_MIN_RMS,
  type RmsFrame,
} from "@/lib/voice-live";

export type VoiceDebugPanelProps = {
  bus: VoiceDebugBus;
  inputAnalyserRef: RefObject<AnalyserNode | null>;
  outputAnalyserRef: RefObject<AnalyserNode | null>;
  visible: boolean;
};

const HISTORY_WINDOW_MS = 3_000;
const METER_MAX_RMS = 0.25;
const GAUGE_FRESH_MS = 350;
const REDUCED_MOTION_INTERVAL_MS = 250;

function readAnalyserRms(analyser: AnalyserNode | null, bufRef: { current: Uint8Array<ArrayBuffer> | null }): number {
  if (!analyser) return 0;
  if (!bufRef.current || bufRef.current.length !== analyser.fftSize) {
    bufRef.current = new Uint8Array(analyser.fftSize);
  }
  const buf = bufRef.current;
  analyser.getByteTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = (buf[i] - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / buf.length);
}

function peerStatusLabel(peerStatus: VoiceDebugPeerStatus): string {
  switch (peerStatus) {
    case "connected":
      return "Connected";
    case "standby":
      return "Standby · no Realtime";
    case "connecting":
      return "Connecting…";
    default:
      return "Off";
  }
}

type CanvasThemeColors = {
  surfaceFill: string;
  gridColor: string;
  mutedColor: string;
  accentColor: string;
  micTraceColor: string;
  outTraceColor: string;
  vadTraceColor: string;
};

const DEFAULT_CANVAS_COLORS: CanvasThemeColors = {
  surfaceFill: "#110E0B",
  gridColor: "#3A3028",
  mutedColor: "#9E958C",
  accentColor: "#F0C06E",
  micTraceColor: "#4ADE80",
  outTraceColor: "#38BDF8",
  vadTraceColor: "#FBBF24",
};

function readCssVar(styles: CSSStyleDeclaration | null, name: string, fallback: string): string {
  const val = styles?.getPropertyValue(name)?.trim();
  return val || fallback;
}

function resolveCanvasThemeColors(): CanvasThemeColors {
  const rootStyles =
    typeof window !== "undefined" &&
    typeof document !== "undefined" &&
    typeof window.getComputedStyle === "function" &&
    document.documentElement
      ? window.getComputedStyle(document.documentElement)
      : null;
  return {
    surfaceFill: readCssVar(rootStyles, "--fg-input-bg", DEFAULT_CANVAS_COLORS.surfaceFill),
    gridColor: readCssVar(rootStyles, "--fg-elevated-border", DEFAULT_CANVAS_COLORS.gridColor),
    mutedColor: readCssVar(rootStyles, "--fg-text-muted", DEFAULT_CANVAS_COLORS.mutedColor),
    accentColor: readCssVar(rootStyles, "--fg-accent", DEFAULT_CANVAS_COLORS.accentColor),
    micTraceColor: readCssVar(rootStyles, "--fg-status-success-text", DEFAULT_CANVAS_COLORS.micTraceColor),
    outTraceColor: readCssVar(rootStyles, "--fg-status-info-text", DEFAULT_CANVAS_COLORS.outTraceColor),
    vadTraceColor: readCssVar(rootStyles, "--fg-status-warn-text", DEFAULT_CANVAS_COLORS.vadTraceColor),
  };
}

function peerStatusTone(peerStatus: VoiceDebugPeerStatus): { bg: string; color: string } {
  switch (peerStatus) {
    case "connected":
      return { bg: "var(--fg-status-success-bg)", color: "var(--fg-status-success-text)" };
    case "standby":
      return { bg: "var(--fg-status-info-bg)", color: "var(--fg-status-info-text)" };
    case "connecting":
      return { bg: "var(--fg-status-warn-bg)", color: "var(--fg-status-warn-text)" };
    default:
      return { bg: "var(--fg-elevated)", color: "var(--fg-text-muted)" };
  }
}

type BadgeStyle = { text: string; bg: string; color: string };

function verdictBadge(ev: VoiceDebugEvent): BadgeStyle {
  switch (ev.code) {
    case "accepted":
      return { text: "ACCEPTED", bg: "var(--fg-status-success-bg)", color: "var(--fg-status-success-text)" };
    case "wake_match":
    case "bare_wake":
      return { text: "WAKE", bg: "var(--fg-status-success-bg)", color: "var(--fg-status-success-text)" };
    case "no_wake_word":
      return { text: "NO WAKE", bg: "var(--fg-elevated)", color: "var(--fg-text-muted)" };
    case "low_confidence":
      return { text: "LOW CONF", bg: "var(--fg-status-warn-bg)", color: "var(--fg-status-warn-text)" };
    case "filler":
    case "filler_ignored":
      return { text: "FILLER", bg: "var(--fg-status-warn-bg)", color: "var(--fg-status-warn-text)" };
    case "lone_word_over_speech":
      return { text: "LONE WORD", bg: "var(--fg-status-warn-bg)", color: "var(--fg-status-warn-text)" };
    case "short":
      return { text: "SHORT", bg: "var(--fg-elevated)", color: "var(--fg-text-muted)" };
    case "echo":
      return { text: "ECHO", bg: "var(--fg-status-warn-bg)", color: "var(--fg-status-warn-text)" };
    case "non_english":
      return { text: "NON-EN", bg: "var(--fg-status-warn-bg)", color: "var(--fg-status-warn-text)" };
    case "barge_triggered":
      return { text: "BARGE", bg: "var(--fg-accent-badge-bg)", color: "var(--fg-accent-badge-text)" };
    case "barge_suppressed":
      return { text: "SUPPRESSED", bg: "var(--fg-elevated)", color: "var(--fg-text-muted)" };
    case "tool_ok":
      return { text: "TOOL", bg: "var(--fg-status-info-bg)", color: "var(--fg-status-info-text)" };
    case "tool_error":
      return { text: "TOOL ERR", bg: "var(--fg-error-bg)", color: "var(--fg-error-text)" };
    case "claim_warning":
      return {
        text: "CLAIM WARN",
        bg: "var(--fg-status-danger-bg)",
        color: "var(--fg-status-danger-text)",
      };
    default:
      if (ev.kind === "claim-warning") {
        return {
          text: "CLAIM WARN",
          bg: "var(--fg-status-danger-bg)",
          color: "var(--fg-status-danger-text)",
        };
      }
      return { text: ev.code.toUpperCase().slice(0, 10), bg: "var(--fg-elevated)", color: "var(--fg-text-muted)" };
  }
}

function gaugeBarTone(pct: number): { fg: string; bg: string; level: "ok" | "warn" | "danger" } {
  if (pct > 80) {
    return { fg: "var(--fg-status-danger-text)", bg: "var(--fg-status-danger-bg)", level: "danger" };
  }
  if (pct >= 60) {
    return { fg: "var(--fg-status-warn-text)", bg: "var(--fg-status-warn-bg)", level: "warn" };
  }
  return { fg: "var(--fg-status-success-text)", bg: "var(--fg-status-success-bg)", level: "ok" };
}

function formatUsdCost(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(3)}`;
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(tokens >= 10_000 ? 0 : 1)}k`;
  return String(Math.round(tokens));
}

function formatClockTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

function rmsToY(rms: number, height: number): number {
  const clamped = Math.max(0, Math.min(1, rms / METER_MAX_RMS));
  return height - 6 - clamped * (height - 12);
}

type MeterSample = RmsFrame & { outRms: number };

function VoiceDebugPanelInner({
  bus,
  inputAnalyserRef,
  outputAnalyserRef,
  visible,
}: VoiceDebugPanelProps) {
  const snap = useSyncExternalStore(bus.subscribe, bus.getSnapshot, bus.getSnapshot);
  const [includeRedactedChatter, setIncludeRedactedChatter] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [nowTick, setNowTick] = useState(() => Date.now());

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const readoutRef = useRef<HTMLSpanElement | null>(null);
  const micStatusRef = useRef<HTMLSpanElement | null>(null);
  const snapRef = useRef(snap);
  const themeColorsRef = useRef<CanvasThemeColors>(DEFAULT_CANVAS_COLORS);

  useEffect(() => {
    snapRef.current = snap;
  }, [snap]);

  // Cache resolved CSS theme tokens and refresh only on mount/visibility or data-theme/data-scheme changes.
  useEffect(() => {
    if (!visible || typeof document === "undefined" || !document.documentElement) return;
    const refreshColors = () => {
      themeColorsRef.current = resolveCanvasThemeColors();
    };
    refreshColors();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(refreshColors);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-scheme", "style"],
    });
    return () => observer.disconnect();
  }, [visible]);

  // Lightweight countdown ticker ONLY while panel is visible and a follow-up window is open.
  useEffect(() => {
    if (!visible || snap.ambientFollowUpUntil <= 0) return;
    let intervalId: ReturnType<typeof setInterval> | null = null;
    const kickId = setTimeout(() => {
      const now = Date.now();
      setNowTick(now);
      if (now < snap.ambientFollowUpUntil) {
        intervalId = setInterval(() => {
          const cur = Date.now();
          setNowTick(cur);
          if (cur >= snap.ambientFollowUpUntil && intervalId !== null) {
            clearInterval(intervalId);
            intervalId = null;
          }
        }, 500);
      }
    }, 0);
    return () => {
      clearTimeout(kickId);
      if (intervalId !== null) clearInterval(intervalId);
    };
  }, [visible, snap.ambientFollowUpUntil]);

  const followUpRemainingSec =
    snap.ambientFollowUpUntil > nowTick
      ? Math.max(1, Math.ceil((snap.ambientFollowUpUntil - nowTick) / 1000))
      : 0;

  // Canvas RAF meter: runs ONLY when panel is visible and tab is not hidden; zero React setState per frame.
  useEffect(() => {
    if (!visible || typeof window === "undefined" || typeof document === "undefined") return;

    const history: MeterSample[] = [];
    const inBufRef: { current: Uint8Array<ArrayBuffer> | null } = { current: null };
    const outBufRef: { current: Uint8Array<ArrayBuffer> | null } = { current: null };
    let rafId = 0;
    let intervalId: ReturnType<typeof setInterval> | null = null;
    let disposed = false;

    const reducedMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const drawFrame = () => {
      if (disposed || document.hidden) return;
      const nowMs = Date.now();
      const curPerf = perfNow();
      const curSnap = snapRef.current;
      const inAnalyser = inputAnalyserRef.current;
      const outAnalyser = outputAnalyserRef.current;
      const analyserMicRms = readAnalyserRms(inAnalyser, inBufRef);
      const outRms = readAnalyserRms(outAnalyser, outBufRef);
      const gauges = bus.gauges;
      const gaugesFresh = gauges.updatedAtPerfMs > 0 && curPerf - gauges.updatedAtPerfMs <= GAUGE_FRESH_MS;
      const isLiveConnected = curSnap.mode === "live" && curSnap.peerStatus === "connected";

      // In Dictate/Standby, plot the exact effective RMS VAD saw (max(analyserRms, workletRms)).
      const effectiveMicRms = !isLiveConnected && gaugesFresh
        ? Math.max(analyserMicRms, gauges.vadEffectiveRms)
        : analyserMicRms;

      history.push({ t: nowMs, rms: effectiveMicRms, outRms });
      const cutoff = nowMs - HISTORY_WINDOW_MS;
      while (history.length > 0 && history[0].t < cutoff) {
        history.shift();
      }

      const localFloor = computeBargeFloor(history, nowMs);
      const bargeActive = gauges.bargeWatchActive || curSnap.bargeWatchActive;
      const bargeFloor = gauges.bargeFloor > 0 ? gauges.bargeFloor : localFloor;
      const bargeThreshold = bargeActive
        ? Math.max(bargeFloor * LIVE_BARGE_FLOOR_MULTIPLIER, LIVE_BARGE_MIN_RMS)
        : 0;
      const vadThreshold = gauges.vadThreshold > 0 ? gauges.vadThreshold : curSnap.vadThreshold;

      if (micStatusRef.current) {
        micStatusRef.current.textContent = inAnalyser ? "" : "Mic off";
      }
      if (readoutRef.current) {
        const thrLabel = isLiveConnected
          ? (bargeActive ? ` · barge ${bargeThreshold.toFixed(3)}` : "")
          : ` · VAD ${vadThreshold.toFixed(3)}`;
        readoutRef.current.textContent =
          `in ${effectiveMicRms.toFixed(3)} · out ${outRms.toFixed(3)} · floor ${localFloor.toFixed(3)}${thrLabel}`;
      }

      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext?.("2d");
      if (!ctx) return;

      const dpr = Math.min(3, Math.max(1, window.devicePixelRatio || 1));
      const cssW = canvas.clientWidth || 320;
      const cssH = canvas.clientHeight || 64;
      const targetW = Math.max(1, Math.round(cssW * dpr));
      const targetH = Math.max(1, Math.round(cssH * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      ctx.setTransform?.(dpr, 0, 0, dpr, 0, 0);

      const w = cssW;
      const h = cssH;
      ctx.clearRect(0, 0, w, h);

      const {
        surfaceFill,
        gridColor,
        mutedColor,
        accentColor,
        micTraceColor,
        outTraceColor,
        vadTraceColor,
      } = themeColorsRef.current;

      // Theme-aware background surface and horizontal grid
      ctx.fillStyle = surfaceFill;
      ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = gridColor;
      ctx.lineWidth = 1;
      for (const frac of [0.25, 0.5, 0.75]) {
        const y = Math.round(h * frac) + 0.5;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
      }

      if (!inAnalyser && !outAnalyser && !gaugesFresh) {
        ctx.fillStyle = mutedColor;
        ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
        ctx.textAlign = "center";
        ctx.fillText("Mic off", w / 2, h / 2 + 4);
        return;
      }

      // Local ambient floor line
      if (localFloor > 0) {
        const floorY = rmsToY(localFloor, h);
        ctx.save();
        ctx.strokeStyle = mutedColor;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(0, floorY);
        ctx.lineTo(w, floorY);
        ctx.stroke();
        ctx.restore();
      }

      // Threshold overlay:
      // - Dictate / Standby: dashed VAD speech threshold line
      // - Live Connected: omit local speech threshold; draw Barge-In threshold only when barge watch is active
      if (!isLiveConnected && vadThreshold > 0) {
        const vadY = rmsToY(vadThreshold, h);
        ctx.save();
        ctx.strokeStyle = vadTraceColor;
        ctx.lineWidth = 1.25;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(0, vadY);
        ctx.lineTo(w, vadY);
        ctx.stroke();
        ctx.restore();
      } else if (isLiveConnected && bargeActive && bargeThreshold > 0) {
        const bargeY = rmsToY(bargeThreshold, h);
        ctx.save();
        ctx.strokeStyle = accentColor;
        ctx.lineWidth = 1.25;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(0, bargeY);
        ctx.lineTo(w, bargeY);
        ctx.stroke();
        ctx.restore();
      }

      if (reducedMotion) {
        // Static bar fallback under prefers-reduced-motion.
        const barW = Math.min(28, Math.floor(w / 6));
        const inY = rmsToY(effectiveMicRms, h);
        const outY = rmsToY(outRms, h);
        ctx.fillStyle = micTraceColor;
        ctx.fillRect(w * 0.35 - barW / 2, inY, barW, h - 6 - inY);
        ctx.fillStyle = outTraceColor;
        ctx.fillRect(w * 0.65 - barW / 2, outY, barW, h - 6 - outY);
        return;
      }

      // Scrolling dual-track traces over the last 3s
      const plotTrace = (getVal: (s: MeterSample) => number, color: string) => {
        if (history.length < 2) return;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        for (let i = 0; i < history.length; i++) {
          const s = history[i];
          const x = ((s.t - cutoff) / HISTORY_WINDOW_MS) * w;
          const y = rmsToY(getVal(s), h);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      };

      plotTrace((s) => s.outRms, outTraceColor);
      plotTrace((s) => s.rms, micTraceColor);
    };

    const stopLoop = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (intervalId !== null) {
        clearInterval(intervalId);
        intervalId = null;
      }
    };

    const startLoop = () => {
      stopLoop();
      if (disposed || document.hidden) return;
      if (reducedMotion) {
        drawFrame();
        intervalId = setInterval(drawFrame, REDUCED_MOTION_INTERVAL_MS);
        return;
      }
      const tick = () => {
        if (disposed || document.hidden) {
          rafId = 0;
          return;
        }
        drawFrame();
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    };

    const onVisibilityChange = () => {
      if (document.hidden) stopLoop();
      else startLoop();
    };

    startLoop();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      disposed = true;
      stopLoop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [bus, inputAnalyserRef, outputAnalyserRef, visible]);

  const verdictEvents = useMemo(
    () =>
      snap.events
        .filter(
          (e) =>
            e.kind === "verdict" ||
            e.kind === "barge" ||
            e.kind === "tool" ||
            e.kind === "claim-warning",
        )
        .slice()
        .reverse(),
    [snap.events],
  );

  const reverseEvents = useMemo(() => snap.events.slice().reverse(), [snap.events]);

  const latestLatency = useMemo(() => {
    for (let i = snap.events.length - 1; i >= 0; i--) {
      const ev = snap.events[i];
      if (ev.kind === "latency" && typeof ev.latencyMs === "number") {
        return ev;
      }
    }
    return null;
  }, [snap.events]);

  const handleCopyJson = async () => {
    const json = buildDiagnosticJson(snap, { includeRedactedChatter });
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(json);
        setCopyState("copied");
      } else {
        setCopyState("failed");
      }
    } catch {
      setCopyState("failed");
    }
    setTimeout(() => setCopyState("idle"), 1800);
  };

  const isOff = snap.state === "idle" && snap.peerStatus === "off";
  const peerTone = peerStatusTone(snap.peerStatus);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2.5 overflow-x-hidden overflow-y-auto p-3 text-xs" style={{ color: "var(--fg-text)" }}>
      {/* 1. Status & Cost Pills Header */}
      {snap.pausedAway && (
        <div
          className="shrink-0 min-w-0 rounded-md border px-2.5 py-1.5 text-[11px] font-medium"
          role="status"
          style={{
            borderColor: "var(--fg-status-warn-text)",
            background: "var(--fg-status-warn-bg)",
            color: "var(--fg-status-warn-text)",
          }}
        >
          Voice is running in another chat
        </div>
      )}

      {isOff && (
        <div
          className="shrink-0 min-w-0 rounded-md border px-2.5 py-2 text-[11px]"
          style={{
            borderColor: "var(--fg-elevated-border)",
            background: "var(--fg-elevated)",
            color: "var(--fg-text-muted)",
          }}
        >
          Voice Mode is off — start Voice in the composer to see live audio and turn decisions.
        </div>
      )}

      <div aria-label="Voice status" className="flex shrink-0 min-w-0 flex-wrap items-center gap-1.5">
        <span
          className="rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide"
          style={{ background: "var(--fg-accent-subtle-bg)", color: "var(--fg-accent)" }}
        >
          {snap.mode === "live" ? "Live" : "Dictate"}
        </span>
        <span
          className="rounded px-1.5 py-0.5 text-[10px] font-medium"
          style={{ background: peerTone.bg, color: peerTone.color }}
        >
          {peerStatusLabel(snap.peerStatus)}
        </span>
        <span
          className="rounded px-1.5 py-0.5 text-[10px] tabular-nums"
          style={{ background: "var(--fg-elevated)", color: "var(--fg-text-muted)" }}
        >
          Standby STT: {snap.standbyTranscribeCalls}
        </span>
        <span
          className="rounded px-1.5 py-0.5 text-[10px]"
          style={{
            background: snap.audioGate === "open" ? "var(--fg-status-success-bg)" : "var(--fg-elevated)",
            color: snap.audioGate === "open" ? "var(--fg-status-success-text)" : "var(--fg-text-dim)",
          }}
        >
          Gate: {snap.audioGate === "open" ? "Open" : "Closed"}
        </span>
        {snap.ambientWakePhrase && (
          <span
            className="rounded px-1.5 py-0.5 text-[10px]"
            style={{ background: "var(--fg-elevated)", color: "var(--fg-text-muted)" }}
          >
            Wake: &ldquo;{snap.ambientWakePhrase}&rdquo;
          </span>
        )}
        {followUpRemainingSec > 0 && (
          <span
            className="rounded px-1.5 py-0.5 text-[10px] font-medium tabular-nums"
            style={{ background: "var(--fg-status-success-bg)", color: "var(--fg-status-success-text)" }}
          >
            Listening · {followUpRemainingSec}s
          </span>
        )}
        {snap.ambientPendingUpdates > 0 && (
          <span
            className="rounded px-1.5 py-0.5 text-[10px] font-medium tabular-nums"
            style={{ background: "var(--fg-status-info-bg)", color: "var(--fg-status-info-text)" }}
          >
            Waiting: {snap.ambientPendingUpdates}
          </span>
        )}
        {(snap.liveModel || snap.liveVoice) && (
          <span
            className="truncate rounded px-1.5 py-0.5 text-[10px]"
            style={{ background: "var(--fg-elevated)", color: "var(--fg-text-dim)" }}
            title={[snap.liveModel, snap.liveVoice].filter(Boolean).join(" · ")}
          >
            {[snap.liveModel, snap.liveVoice].filter(Boolean).join(" · ")}
          </span>
        )}
      </div>

      {/* 1b. Live Session Cost, Daily Cap & Context-Window Gauges */}
      {(snap.mode === "live" ||
        snap.sessionCostUsd > 0 ||
        snap.dailyCapMax !== null ||
        snap.dailyLiveMinutesMax !== null ||
        snap.contextUsedTokens > 0) && (() => {
        const hasLiveMinCap =
          snap.dailyLiveMinutesUsed !== null &&
          snap.dailyLiveMinutesMax !== null &&
          snap.dailyLiveMinutesMax > 0;
        const capUsed = hasLiveMinCap ? snap.dailyLiveMinutesUsed : snap.dailyCapUsed;
        const capMax = hasLiveMinCap ? snap.dailyLiveMinutesMax : snap.dailyCapMax;
        const capLabel = hasLiveMinCap ? "Live min/day" : "Connects/day";
        const capValueText =
          hasLiveMinCap && capUsed !== null && capMax !== null
            ? `${Math.round(capUsed)}/${Math.round(capMax)}m`
            : snap.dailyCapUsed !== null && snap.dailyCapMax !== null
              ? `${snap.dailyCapUsed}/${snap.dailyCapMax}`
              : "—";
        const capPct =
          capUsed !== null && capMax !== null && capMax > 0
            ? Math.min(100, Math.round((capUsed / capMax) * 1000) / 10)
            : 0;
        const capTone = gaugeBarTone(capPct);
        const ctxPct = Math.max(0, Math.min(100, snap.contextWindowPct));
        const ctxTone = gaugeBarTone(ctxPct);

        return (
          <div
            aria-label="Live voice resource gauges"
            className="flex shrink-0 min-w-0 flex-col gap-2 rounded-md border p-2"
            data-voice-debug-section="gauges"
            style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}
          >
            <div className="flex min-w-0 items-center justify-between gap-2 text-[10px]">
              <span className="font-semibold uppercase tracking-wider" style={{ color: "var(--fg-text-muted)" }}>
                Session &amp; Quota
              </span>
              <span
                className="rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums"
                data-voice-gauge="session-cost"
                style={{ background: "var(--fg-input-bg)", color: "var(--fg-text)" }}
                title="Estimated Live session token spend (USD)"
              >
                Est. {formatUsdCost(snap.sessionCostUsd)}
              </span>
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {/* Daily Cap Gauge (Live minutes/day when tracked, else Connects/day) */}
              <div className="flex min-w-0 flex-col gap-1" data-voice-gauge="daily-cap">
                <div className="flex items-center justify-between gap-1 text-[10px] tabular-nums">
                  <span className="font-medium" style={{ color: "var(--fg-text-muted)" }}>
                    {capLabel}
                  </span>
                  <span
                    className="font-mono font-semibold"
                    style={{ color: capMax !== null ? capTone.fg : "var(--fg-text-dim)" }}
                    title={
                      hasLiveMinCap && snap.dailyCapUsed !== null && snap.dailyCapMax !== null
                        ? `Live minutes: ${capValueText} · Connects/day: ${snap.dailyCapUsed}/${snap.dailyCapMax}`
                        : undefined
                    }
                  >
                    {capValueText}
                  </span>
                </div>
                <div
                  aria-label={hasLiveMinCap ? "Daily live minutes cap usage" : "Daily session connects cap usage"}
                  aria-valuemax={capMax ?? 100}
                  aria-valuemin={0}
                  aria-valuenow={capUsed ?? 0}
                  className="h-1.5 w-full overflow-hidden rounded-full"
                  role="progressbar"
                  style={{ background: "var(--fg-input-bg)" }}
                >
                  <div
                    className="h-full rounded-full transition-[width] duration-200"
                    style={{
                      width: `${capMax !== null ? Math.min(100, capPct) : 0}%`,
                      background: capTone.fg,
                    }}
                  />
                </div>
                {hasLiveMinCap && snap.dailyCapUsed !== null && snap.dailyCapMax !== null && (
                  <div className="text-[9px] tabular-nums" style={{ color: "var(--fg-text-muted)" }}>
                    Connects/day: {snap.dailyCapUsed}/{snap.dailyCapMax}
                  </div>
                )}
              </div>

              {/* Context Window % Gauge */}
              <div className="flex min-w-0 flex-col gap-1" data-voice-gauge="context-window">
                <div className="flex items-center justify-between gap-1 text-[10px] tabular-nums">
                  <span className="font-medium" style={{ color: "var(--fg-text-muted)" }}>
                    Context
                  </span>
                  <span
                    className="inline-flex items-center gap-1 font-mono font-semibold"
                    data-context-level={ctxTone.level}
                    style={{ color: ctxTone.fg }}
                    title={`${snap.contextUsedTokens.toLocaleString()} / ${snap.contextLimitTokens.toLocaleString()} tokens`}
                  >
                    <span>{ctxPct.toFixed(ctxPct >= 10 || ctxPct === 0 ? 0 : 1)}%</span>
                    <span className="text-[9px] font-normal" style={{ color: "var(--fg-text-muted)" }}>
                      ({formatCompactTokens(snap.contextUsedTokens)}/{formatCompactTokens(snap.contextLimitTokens)})
                    </span>
                    {ctxTone.level === "danger" && (
                      <span
                        className="rounded px-1 py-0 text-[9px] font-bold uppercase"
                        style={{ background: ctxTone.bg, color: ctxTone.fg }}
                      >
                        High
                      </span>
                    )}
                  </span>
                </div>
                <div
                  aria-label="Context window usage percent"
                  aria-valuemax={100}
                  aria-valuemin={0}
                  aria-valuenow={Math.round(ctxPct)}
                  className="h-1.5 w-full overflow-hidden rounded-full"
                  role="progressbar"
                  style={{ background: "var(--fg-input-bg)" }}
                >
                  <div
                    className="h-full rounded-full transition-[width] duration-200"
                    style={{
                      width: `${ctxPct}%`,
                      background: ctxTone.fg,
                    }}
                  />
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* 2. Live Audio & VAD Meter */}
      <div
        className="flex shrink-0 min-w-0 flex-col gap-1 rounded-md border p-2"
        style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}
      >
        <div className="flex min-w-0 items-center justify-between gap-2 text-[10px]">
          <span className="font-semibold uppercase tracking-wider" style={{ color: "var(--fg-text-muted)" }}>
            Audio &amp; VAD Meter
          </span>
          <span
            ref={micStatusRef}
            className="font-medium"
            style={{ color: "var(--fg-text-dim)" }}
          >
            {isOff ? "Mic off" : ""}
          </span>
        </div>
        <canvas
          ref={canvasRef}
          aria-label="Live audio and VAD meter"
          className="block h-16 w-full max-w-full rounded"
          height={64}
          width={320}
        />
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[10px] tabular-nums" style={{ color: "var(--fg-text-dim)" }}>
          <span className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1">
              <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: "var(--fg-status-success-text)" }} />
              Mic
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: "var(--fg-status-info-text)" }} />
              Out
            </span>
            {snap.mode === "live" && snap.peerStatus === "connected" ? (
              <span className="inline-flex items-center gap-1">
                <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: "var(--fg-accent)" }} />
                Barge
              </span>
            ) : (
              <span className="inline-flex items-center gap-1">
                <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: "var(--fg-status-warn-text)" }} />
                VAD
              </span>
            )}
          </span>
          <span ref={readoutRef} className="min-w-0 max-w-full break-words font-mono text-[10px] leading-tight">
            in 0.000 · out 0.000 · floor 0.000
          </span>
        </div>
      </div>

      {/* 3. Turn Verdict & Latency Feed */}
      <div className="flex shrink-0 min-w-0 flex-col gap-1.5" data-voice-debug-section="verdicts">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
          <span className="text-[10px] font-semibold uppercase tracking-wider" style={{ color: "var(--fg-text-muted)" }}>
            Turn Verdicts
          </span>
          <span className="min-w-0 text-[10px] tabular-nums" style={{ color: "var(--fg-text-dim)" }}>
            {snap.acceptedTurns} ok · {snap.droppedTurns} drop · {snap.wakeMatches} wake · {snap.toolCalls} tool
          </span>
        </div>

        {latestLatency && (
          <div
            className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5 rounded px-2 py-1 text-[10px] tabular-nums"
            style={{ background: "var(--fg-elevated)", color: "var(--fg-text-muted)" }}
          >
            <span className="min-w-0">
              Latest: <strong style={{ color: "var(--fg-text)" }}>{latestLatency.label}</strong>{" "}
              ({latestLatency.latencyMs}ms)
            </span>
            <span style={{ color: "var(--fg-text-dim)" }}>client-observed</span>
          </div>
        )}

        {verdictEvents.length === 0 ? (
          <div
            className="rounded-md border px-2.5 py-3 text-center text-[11px]"
            style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-dim)" }}
          >
            No turn verdicts yet.
          </div>
        ) : (
          <ul className="flex max-h-60 min-w-0 flex-col gap-1 overflow-y-auto">
            {verdictEvents.map((ev) => {
              const badge = verdictBadge(ev);
              return (
                <li
                  key={ev.id}
                  className="flex shrink-0 min-w-0 flex-col gap-0.5 rounded-md border px-2 py-1.5"
                  style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                    <span
                      className="shrink-0 rounded px-1.5 py-0.5 text-[9px] font-bold tracking-wide"
                      style={{ background: badge.bg, color: badge.color }}
                    >
                      {badge.text}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-medium" style={{ color: "var(--fg-text)" }}>
                      {ev.label}
                    </span>
                    {typeof ev.logprob === "number" && (
                      <span className="shrink-0 font-mono text-[10px] tabular-nums" style={{ color: "var(--fg-text-dim)" }}>
                        lp {ev.logprob.toFixed(2)}
                      </span>
                    )}
                    {typeof ev.latencyMs === "number" && (
                      <span
                        className="shrink-0 font-mono text-[10px] tabular-nums"
                        style={{ color: "var(--fg-text-dim)" }}
                        title="Client-observed latency"
                      >
                        {ev.latencyMs}ms client-observed
                      </span>
                    )}
                  </div>
                  {ev.text && (
                    <div className="min-w-0 truncate text-[11px]" style={{ color: "var(--fg-text-muted)" }}>
                      &ldquo;{ev.text}&rdquo;
                    </div>
                  )}
                  {ev.detail && (
                    <div className="min-w-0 truncate text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
                      {ev.detail}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* 4. Collapsible Event Log + Controls */}
      <div
        className="flex shrink-0 min-w-0 flex-col gap-2 border-t pt-2"
        style={{ borderColor: "var(--fg-elevated-border)" }}
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            className="rounded border px-2 py-1 text-[11px] font-medium transition hover:opacity-80"
            onClick={() => bus.clear()}
            style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
            type="button"
          >
            Clear
          </button>
          <button
            className="rounded border px-2 py-1 text-[11px] font-medium transition hover:opacity-80"
            onClick={() => void handleCopyJson()}
            style={{ borderColor: "var(--fg-accent)", color: "var(--fg-accent)" }}
            type="button"
          >
            {copyState === "copied" ? "Copied JSON" : copyState === "failed" ? "Copy failed" : "Copy diagnostic JSON"}
          </button>
        </div>

        <label className="flex min-w-0 cursor-pointer items-center gap-1.5 text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
          <input
            checked={includeRedactedChatter}
            className="h-3 w-3 shrink-0 rounded"
            onChange={(e) => setIncludeRedactedChatter(e.target.checked)}
            type="checkbox"
          />
          <span className="min-w-0">Include unredacted standby chatter in export</span>
        </label>

        <details className="min-w-0 rounded-md border" style={{ borderColor: "var(--fg-elevated-border)" }}>
          <summary
            className="cursor-pointer select-none px-2 py-1.5 text-[10px] font-semibold uppercase tracking-wider"
            style={{ color: "var(--fg-text-muted)" }}
          >
            Event Log ({reverseEvents.length})
          </summary>
          <div className="max-h-48 min-w-0 overflow-x-hidden overflow-y-auto border-t px-2 py-1 font-mono text-[10px]" style={{ borderColor: "var(--fg-elevated-border)" }}>
            {reverseEvents.length === 0 ? (
              <div className="py-1" style={{ color: "var(--fg-text-dim)" }}>No events recorded.</div>
            ) : (
              reverseEvents.map((ev) => (
                <div key={ev.id} className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 py-0.5 leading-tight">
                  <span className="shrink-0 tabular-nums" style={{ color: "var(--fg-text-dim)" }}>
                    {formatClockTime(ev.ts)}
                  </span>
                  <span className="shrink-0 uppercase" style={{ color: "var(--fg-accent)" }}>
                    {ev.kind}
                  </span>
                  <span className="shrink-0" style={{ color: "var(--fg-text)" }}>
                    {ev.code}
                  </span>
                  {typeof ev.latencyMs === "number" && (
                    <span className="shrink-0 tabular-nums" style={{ color: "var(--fg-text-muted)" }}>
                      {ev.latencyMs}ms
                    </span>
                  )}
                  {ev.detail && (
                    <span className="min-w-0 truncate" style={{ color: "var(--fg-text-dim)" }}>
                      {ev.detail}
                    </span>
                  )}
                </div>
              ))
            )}
          </div>
        </details>
      </div>
    </div>
  );
}

export const VoiceDebugPanel = memo(VoiceDebugPanelInner);
