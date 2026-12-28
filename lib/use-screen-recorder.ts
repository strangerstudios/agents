"use client";

/**
 * Screen recording for the composer (`chat.screen_record`): the browser's own
 * picker chooses a screen, window, or tab; the mic (and the shared tab's or
 * system audio, when offered) is mixed in; MediaRecorder encodes small as it
 * goes (VP9 at a screen-friendly bitrate and frame rate), so the file is ready
 * to attach the moment recording stops.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { maxRecordingBytes, type RecordingQuality } from "@/lib/attachment-rules";

export type RecorderState = "idle" | "starting" | "recording";

const MIME_TYPES = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm", "video/mp4;codecs=avc1,mp4a", "video/mp4"];

/**
 * quick: sharp text at up to 1080p and 12 fps, about 3-6 MB a minute; the
 * server then shrinks it. hq: up to 1440p at 30 fps for demos worth
 * publishing, kept as recorded and also saved to this computer.
 */
const PRESETS: Record<RecordingQuality, { fps: number; maxFps: number; width: number; height: number; videoBps: number; audioBps: number; hint: string }> = {
  quick: { fps: 12, maxFps: 15, width: 1920, height: 1080, videoBps: 800_000, audioBps: 48_000, hint: "text" },
  hq: { fps: 30, maxFps: 30, width: 2560, height: 1600, videoBps: 5_000_000, audioBps: 128_000, hint: "detail" },
};
// Stop a little before the attachment limit so the file still fits.
const SIZE_HEADROOM = 0.97;

const recordedQuality = new WeakMap<Blob, RecordingQuality>();

/** "quick" or "hq" for a file this recorder made; null for anything else. Uploads use it to pick the recording route. */
export function recordingQualityOf(file: Blob): RecordingQuality | null {
  return recordedQuality.get(file) ?? null;
}

/** Save a copy to this computer's downloads. */
export function saveRecordingCopy(file: File) {
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = file.name;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function screenRecordingSupported(): boolean {
  return typeof window !== "undefined"
    && typeof navigator.mediaDevices?.getDisplayMedia === "function"
    && typeof MediaRecorder !== "undefined";
}

/** screenRecordingSupported() after mount, so server and first client render agree. */
const noSubscribe = () => () => {};
export function useScreenRecordingSupported(): boolean {
  return useSyncExternalStore(noSubscribe, screenRecordingSupported, () => false);
}

function pickMimeType(): string {
  return MIME_TYPES.find((t) => MediaRecorder.isTypeSupported(t)) ?? "";
}

function fileStamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

type Session = {
  recorder: MediaRecorder;
  streams: MediaStream[];
  audio: AudioContext | null;
  /** Taps the mic (not system audio) for the level meter. */
  analyser: AnalyserNode | null;
  /** The mix the recorder hears, and the current mic feeding it (swapped by setMicDevice). */
  mix: MediaStreamAudioDestinationNode | null;
  mic: { stream: MediaStream; node: MediaStreamAudioSourceNode } | null;
  /** When the mic last went above the "speaking" level; 0 = not yet. */
  heardAt: number;
  chunks: Blob[];
  discard: boolean;
  startedAt: number;
  quality: RecordingQuality;
};

export type MicDevice = { deviceId: string; label: string };

const MIC_CHOICE_KEY = "agents-screen-record-mic";
function loadMicChoice(): string {
  try { return localStorage.getItem(MIC_CHOICE_KEY) ?? ""; } catch { return ""; }
}
function saveMicChoice(deviceId: string) {
  try { localStorage.setItem(MIC_CHOICE_KEY, deviceId); } catch { /* private mode */ }
}

/** The chosen mic, falling back to the default when it's gone (unplugged headset). */
async function openMic(deviceId: string): Promise<MediaStream> {
  const constraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  if (deviceId) {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: { ...constraints, deviceId: { exact: deviceId } } });
    } catch { /* fall through to the default */ }
  }
  return navigator.mediaDevices.getUserMedia({ audio: constraints });
}

async function listMics(): Promise<MicDevice[]> {
  const all = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  return all
    .filter((d) => d.kind === "audioinput" && d.deviceId && d.deviceId !== "communications")
    .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Microphone ${i + 1}` }));
}

/** Loudness that counts as someone talking, on the meter's 0–1 scale. */
const SPEAKING_LEVEL = 0.3;
/** With a mic on and nothing heard for this long, the bar says so. */
const SILENT_WARNING_MS = 5000;

/** RMS loudness of the analyser's current window, mapped from -60..-10 dBFS onto 0..1. */
function levelOf(analyser: AnalyserNode): number {
  const buf = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(buf);
  let sum = 0;
  for (const v of buf) sum += v * v;
  const rms = Math.sqrt(sum / buf.length);
  const db = rms > 0 ? 20 * Math.log10(rms) : -100;
  return Math.min(1, Math.max(0, (db + 60) / 50));
}

export function useScreenRecorder(opts: {
  onRecorded: (file: File) => void;
  /** Non-fatal notes (no mic, stopped at the size limit) and failures. */
  onNotice?: (message: string) => void;
}) {
  const [state, setState] = useState<RecorderState>("idle");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [bytes, setBytes] = useState(0);
  const [micOn, setMicOn] = useState(false);
  const [micSilent, setMicSilent] = useState(false);
  const [micDevices, setMicDevices] = useState<MicDevice[]>([]);
  const [micDeviceId, setMicDeviceId] = useState<string>("");
  const [quality, setQuality] = useState<RecordingQuality>("quick");
  const session = useRef<Session | null>(null);
  // Bumped by cancel() and unmount, so a start() still waiting on a prompt gives up.
  const generation = useRef(0);
  // When the mic was last switched: the "can't hear" warning counts from there.
  const micSwitchedAt = useRef(0);
  const optsRef = useRef(opts);
  useEffect(() => { optsRef.current = opts; });

  const release = (s: Session) => {
    for (const stream of s.streams) for (const t of stream.getTracks()) t.stop();
    s.mic?.stream.getTracks().forEach((t) => t.stop());
    s.audio?.close().catch(() => {});
  };

  /** A mic that disappears mid-recording (unplugged) shows the warning right away. */
  const watchMicTrack = (stream: MediaStream) => {
    stream.getAudioTracks()[0]?.addEventListener("ended", () => {
      if (session.current?.mic?.stream === stream) setMicSilent(true);
    });
  };

  const stop = useCallback(() => {
    const s = session.current;
    if (s && s.recorder.state !== "inactive") s.recorder.stop();
  }, []);

  const cancel = useCallback(() => {
    generation.current++;
    const s = session.current;
    if (!s) { setState("idle"); return; }
    s.discard = true;
    if (s.recorder.state !== "inactive") s.recorder.stop();
  }, []);

  const start = useCallback(async (q: RecordingQuality = "quick") => {
    if (session.current || !screenRecordingSupported()) return;
    const gen = ++generation.current;
    const stale = () => gen !== generation.current;
    const preset = PRESETS[q];
    const maxBytes = maxRecordingBytes(q);
    setQuality(q);
    setState("starting");
    let display: MediaStream;
    try {
      display = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: preset.fps, max: preset.maxFps }, width: { max: preset.width }, height: { max: preset.height } },
        audio: true,
        // Chrome-only hints; other browsers ignore them.
        ...({ surfaceSwitching: "include", systemAudio: "include", selfBrowserSurface: "include" } as object),
      });
    } catch (err) {
      setState("idle");
      // Closing the picker is a NotAllowedError: not worth a message.
      if (!stale() && (err as DOMException)?.name !== "NotAllowedError") optsRef.current.onNotice?.(`Couldn't start recording: ${(err as Error).message}`);
      return;
    }
    if (stale()) { display.getTracks().forEach((t) => t.stop()); return; }
    const video = display.getVideoTracks()[0];
    if (video && "contentHint" in video) video.contentHint = preset.hint;

    let mic: MediaStream | null = null;
    try {
      mic = await openMic(loadMicChoice());
    } catch {
      if (!stale()) optsRef.current.onNotice?.("Recording without your voice: the mic isn't available.");
    }
    if (stale()) {
      for (const s of [display, mic]) s?.getTracks().forEach((t) => t.stop());
      return;
    }
    setMicOn(!!mic);
    if (mic) {
      setMicDeviceId(mic.getAudioTracks()[0]?.getSettings().deviceId ?? "");
      void listMics().then(setMicDevices);
      watchMicTrack(mic);
    }

    const audioSources = [mic, display].filter((s): s is MediaStream => !!s && s.getAudioTracks().length > 0);
    let audio: AudioContext | null = null;
    let analyser: AnalyserNode | null = null;
    let mixNode: MediaStreamAudioDestinationNode | null = null;
    let micNode: MediaStreamAudioSourceNode | null = null;
    const tracks: MediaStreamTrack[] = video ? [video] : [];
    if (audioSources.length) {
      audio = new AudioContext();
      const mix = audio.createMediaStreamDestination();
      mixNode = mix;
      for (const src of audioSources) {
        const node = audio.createMediaStreamSource(src);
        node.connect(mix);
        if (src === mic) {
          micNode = node;
          analyser = audio.createAnalyser();
          analyser.fftSize = 1024;
          node.connect(analyser);
        }
      }
      tracks.push(...mix.stream.getAudioTracks());
    }

    const mimeType = pickMimeType();
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(new MediaStream(tracks), {
        ...(mimeType ? { mimeType } : {}),
        videoBitsPerSecond: preset.videoBps,
        audioBitsPerSecond: preset.audioBps,
      });
    } catch (err) {
      for (const s of [display, mic]) s?.getTracks().forEach((t) => t.stop());
      audio?.close().catch(() => {});
      setState("idle");
      optsRef.current.onNotice?.(`This browser can't record the screen: ${(err as Error).message}`);
      return;
    }

    const s: Session = {
      recorder, streams: [display], audio, analyser, mix: mixNode,
      mic: mic && micNode ? { stream: mic, node: micNode } : null,
      heardAt: 0, chunks: [], discard: false, startedAt: Date.now(), quality: q,
    };
    session.current = s;
    let total = 0;
    recorder.ondataavailable = (e) => {
      if (!e.data.size) return;
      s.chunks.push(e.data);
      total += e.data.size;
      setBytes(total);
      if (total >= maxBytes * SIZE_HEADROOM && recorder.state === "recording") {
        optsRef.current.onNotice?.("Recording stopped at the attachment size limit.");
        recorder.stop();
      }
    };
    recorder.onstop = () => {
      release(s);
      session.current = null;
      setState("idle");
      setElapsedMs(0);
      setBytes(0);
      setMicSilent(false);
      if (s.discard || !s.chunks.length) return;
      const type = (recorder.mimeType || mimeType || "video/webm").split(";")[0];
      const ext = type === "video/mp4" ? "mp4" : "webm";
      const file = new File(s.chunks, `screen-recording-${fileStamp(new Date(s.startedAt))}${s.quality === "hq" ? "-hq" : ""}.${ext}`, { type });
      recordedQuality.set(file, s.quality);
      if (s.quality === "hq") saveRecordingCopy(file);
      optsRef.current.onRecorded(file);
    };
    // The browser's own "Stop sharing" ends the video track.
    video?.addEventListener("ended", () => { if (recorder.state !== "inactive") recorder.stop(); });

    recorder.start(1000);
    setElapsedMs(0);
    setBytes(0);
    setMicSilent(false);
    setState("recording");
  }, []);

  // Plugging in or removing a mic while recording updates the picker.
  useEffect(() => {
    if (state !== "recording" || !micOn) return;
    const refresh = () => { void listMics().then(setMicDevices); };
    navigator.mediaDevices.addEventListener("devicechange", refresh);
    return () => navigator.mediaDevices.removeEventListener("devicechange", refresh);
  }, [state, micOn]);

  /** Switch the recording to another mic, mid-recording; remembered for next time. */
  const setMicDevice = useCallback(async (deviceId: string) => {
    const s = session.current;
    if (!s?.audio || !s.mix || !s.analyser) return;
    let stream: MediaStream;
    try {
      stream = await openMic(deviceId);
    } catch (err) {
      optsRef.current.onNotice?.(`Couldn't switch to that mic: ${(err as Error).message}`);
      return;
    }
    if (session.current !== s) { stream.getTracks().forEach((t) => t.stop()); return; }
    const node = s.audio.createMediaStreamSource(stream);
    node.connect(s.mix);
    node.connect(s.analyser);
    if (s.mic) {
      s.mic.node.disconnect();
      s.mic.stream.getTracks().forEach((t) => t.stop());
    }
    s.mic = { stream, node };
    s.heardAt = 0;
    watchMicTrack(stream);
    // openMic falls back to the default when the chosen mic won't open: show and keep the one actually recording.
    const actual = stream.getAudioTracks()[0]?.getSettings().deviceId ?? deviceId;
    if (actual !== deviceId) optsRef.current.onNotice?.("That mic isn't available; using the default.");
    saveMicChoice(actual);
    setMicDeviceId(actual);
    setMicSilent(false);
    micSwitchedAt.current = Date.now();
  }, []);

  /** The mic's current loudness, 0 (silent) to 1, read by the meter on each animation frame. */
  const micLevel = useCallback((): number => {
    const s = session.current;
    if (!s?.analyser) return 0;
    const level = levelOf(s.analyser);
    if (level >= SPEAKING_LEVEL) s.heardAt = Date.now();
    return level;
  }, []);

  useEffect(() => {
    if (state !== "recording") return;
    const id = setInterval(() => {
      const s = session.current;
      if (!s) return;
      const now = Date.now();
      setElapsedMs(now - s.startedAt);
      // Sampled here too, so the warning works even when the meter isn't on screen.
      if (s.analyser && levelOf(s.analyser) >= SPEAKING_LEVEL) s.heardAt = now;
      const listeningSince = Math.max(s.startedAt, micSwitchedAt.current);
      const ended = s.mic?.stream.getAudioTracks()[0]?.readyState === "ended";
      setMicSilent(!!s.analyser && (ended || (!s.heardAt && now - listeningSince > SILENT_WARNING_MS)));
    }, 500);
    return () => clearInterval(id);
  }, [state]);

  // Unmounting mid-recording throws the recording away (callers cancel() on chat switch).
  useEffect(() => () => {
    generation.current++;
    const s = session.current;
    if (!s) return;
    s.discard = true;
    if (s.recorder.state !== "inactive") s.recorder.stop();
    release(s);
  }, []);

  return { state, elapsedMs, bytes, maxBytes: maxRecordingBytes(quality), quality, micOn, micSilent, micLevel, micDevices, micDeviceId, setMicDevice, start, stop, cancel };
}

export type ScreenRecorder = ReturnType<typeof useScreenRecorder>;
