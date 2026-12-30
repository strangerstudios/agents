/**
 * Opt-in single-window / browser-tab screen sharing helper for GPT-Live 1.2 WebRTC.
 *
 * Wraps `navigator.mediaDevices.getDisplayMedia` with bounded 720p H.264 constraints,
 * configurable frame rate (0.2 / 1 / 2 FPS, default 1 FPS), graceful user-cancel handling,
 * automatic `track.onended` notifications, and guaranteed track cleanup on stop/teardown.
 */

import { normalizeScreenShareFps, type VoiceScreenShareFps } from "./voice";

export const SCREEN_SHARE_MAX_WIDTH = 1280;
export const SCREEN_SHARE_MAX_HEIGHT = 720;

export const SCREEN_SHARE_FPS_OPTIONS: ReadonlyArray<{
  fps: VoiceScreenShareFps;
  label: string;
  estContextWindow: string;
}> = [
  { fps: 0.2, label: "0.2 fps", estContextWindow: "~56m" },
  { fps: 1, label: "1 fps", estContextWindow: "~20m" },
  { fps: 2, label: "2 fps", estContextWindow: "~11m" },
];

export type ScreenShareSession = {
  readonly stream: MediaStream;
  readonly track: MediaStreamTrack;
  readonly label: string;
  getFps: () => VoiceScreenShareFps;
  updateFps: (nextFps: VoiceScreenShareFps) => Promise<void>;
  stop: () => void;
};

export type StartScreenShareResult =
  | { ok: true; session: ScreenShareSession }
  | { ok: false; cancelled: boolean; error: string | null };

export type StartScreenShareOptions = {
  fps?: VoiceScreenShareFps;
  /** Called if the user stops sharing from the browser chrome or the shared window closes. */
  onEnded?: () => void;
  /** Optional dependency override for tests. */
  mediaDevices?: Pick<MediaDevices, "getDisplayMedia"> | null;
};

/** Feature-detect `navigator.mediaDevices.getDisplayMedia` safely (SSR-safe). */
export function isScreenShareSupported(
  nav: { mediaDevices?: Partial<Pick<MediaDevices, "getDisplayMedia">> } | undefined =
    typeof navigator !== "undefined" ? navigator : undefined,
): boolean {
  return typeof nav?.mediaDevices?.getDisplayMedia === "function";
}

/** Build bounded 720p video-only `getDisplayMedia` constraints for a chosen FPS. */
export function buildScreenShareConstraints(fps: VoiceScreenShareFps = 1): DisplayMediaStreamOptions {
  const safeFps = normalizeScreenShareFps(fps);
  return {
    video: {
      frameRate: { ideal: safeFps, max: safeFps },
      width: { max: SCREEN_SHARE_MAX_WIDTH },
      height: { max: SCREEN_SHARE_MAX_HEIGHT },
    },
    audio: false,
  };
}

/** Prefer H.264 on a WebRTC video transceiver when the browser exposes codec capabilities. */
export function preferH264OnTransceiver(
  transceiver: Pick<RTCRtpTransceiver, "setCodecPreferences"> | null | undefined,
  senderStatic: { getCapabilities?: (kind: string) => RTCRtpCapabilities | null } | undefined =
    typeof RTCRtpSender !== "undefined" ? RTCRtpSender : undefined,
): boolean {
  if (!transceiver || typeof transceiver.setCodecPreferences !== "function") return false;
  if (typeof senderStatic?.getCapabilities !== "function") return false;
  try {
    const caps = senderStatic.getCapabilities("video");
    const codecs = caps?.codecs ?? [];
    const h264 = codecs.filter((c) => typeof c.mimeType === "string" && c.mimeType.toLowerCase() === "video/h264");
    if (h264.length === 0) return false;
    transceiver.setCodecPreferences(h264);
    return true;
  } catch {
    return false;
  }
}

/** Best-effort live frame-rate constraint update on an active display-media video track. */
export async function applyScreenShareTrackConstraints(
  track: MediaStreamTrack,
  fps: VoiceScreenShareFps,
): Promise<boolean> {
  const safeFps = normalizeScreenShareFps(fps);
  if (typeof track.applyConstraints !== "function") return false;
  try {
    await track.applyConstraints({
      frameRate: { ideal: safeFps, max: safeFps },
      width: { max: SCREEN_SHARE_MAX_WIDTH },
      height: { max: SCREEN_SHARE_MAX_HEIGHT },
    });
    return true;
  } catch {
    return false;
  }
}

function isUserCancelError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = typeof (err as { name?: unknown }).name === "string" ? (err as { name: string }).name : "";
  return name === "NotAllowedError" || name === "AbortError";
}

/**
 * Prompt the user to share a single browser tab or app window via `getDisplayMedia`.
 * Returns `{ ok: false, cancelled: true, error: null }` when the user dismisses the picker.
 */
export async function startScreenShare(
  opts: StartScreenShareOptions = {},
): Promise<StartScreenShareResult> {
  const mediaDevices =
    opts.mediaDevices !== undefined
      ? opts.mediaDevices
      : typeof navigator !== "undefined"
        ? navigator.mediaDevices
        : null;

  if (!mediaDevices || typeof mediaDevices.getDisplayMedia !== "function") {
    return {
      ok: false,
      cancelled: false,
      error: "Screen sharing is not supported in this browser.",
    };
  }

  let currentFps = normalizeScreenShareFps(opts.fps);
  let stream: MediaStream;
  try {
    stream = await mediaDevices.getDisplayMedia(buildScreenShareConstraints(currentFps));
  } catch (err) {
    if (isUserCancelError(err)) {
      return { ok: false, cancelled: true, error: null };
    }
    const msg = err instanceof Error && err.message ? err.message : "Could not start screen sharing.";
    return { ok: false, cancelled: false, error: msg };
  }

  const videoTracks = typeof stream.getVideoTracks === "function" ? stream.getVideoTracks() : [];
  const track = videoTracks[0] ?? null;
  if (!track) {
    stopAllStreamTracks(stream);
    return {
      ok: false,
      cancelled: false,
      error: "No video track was returned by screen sharing.",
    };
  }

  // Stop any extra audio or redundant tracks if a browser ignored `audio: false`.
  if (typeof stream.getTracks === "function") {
    for (const t of stream.getTracks()) {
      if (t !== track) {
        try { t.stop(); } catch { /* noop */ }
      }
    }
  }

  let stopped = false;

  const handleEnded = () => {
    if (stopped) return;
    stopped = true;
    detachEndedListener();
    stopAllStreamTracks(stream);
    opts.onEnded?.();
  };

  const detachEndedListener = () => {
    if (typeof track.removeEventListener === "function") {
      track.removeEventListener("ended", handleEnded);
    }
    if (track.onended === handleEnded) {
      track.onended = null;
    }
  };

  if (typeof track.addEventListener === "function") {
    track.addEventListener("ended", handleEnded);
  } else {
    track.onended = handleEnded;
  }

  const stop = () => {
    if (stopped) return;
    stopped = true;
    detachEndedListener();
    try { track.stop(); } catch { /* noop */ }
    stopAllStreamTracks(stream);
  };

  const updateFps = async (nextFps: VoiceScreenShareFps): Promise<void> => {
    if (stopped) return;
    currentFps = normalizeScreenShareFps(nextFps);
    await applyScreenShareTrackConstraints(track, currentFps);
  };

  const label = typeof track.label === "string" ? track.label.trim() : "";

  return {
    ok: true,
    session: {
      stream,
      track,
      label,
      getFps: () => currentFps,
      updateFps,
      stop,
    },
  };
}

function stopAllStreamTracks(stream: MediaStream): void {
  if (typeof stream.getTracks !== "function") return;
  for (const t of stream.getTracks()) {
    try { t.stop(); } catch { /* noop */ }
  }
}
