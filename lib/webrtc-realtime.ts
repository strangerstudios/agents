/**
 * Mode-agnostic OpenAI Realtime WebRTC transport client.
 *
 * Pure transport layer: negotiates SDP via caller-supplied `sdpExchange`,
 * manages the "oai-events" data channel, supports zero-renegotiation mic gating
 * via `RTCRtpSender.replaceTrack(track | null)`, and exposes lifecycle state.
 * Knows nothing about transcription, drafts, or React so Mode B live voice (M3)
 * can reuse it unchanged.
 */

export const REALTIME_DATA_CHANNEL_LABEL = "oai-events";
export const DEFAULT_ICE_GATHER_TIMEOUT_MS = 2_000;
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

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
    const h264 = codecs.filter(
      (c) => typeof c.mimeType === "string" && c.mimeType.toLowerCase() === "video/h264",
    );
    if (h264.length === 0) return false;
    transceiver.setCodecPreferences(h264);
    return true;
  } catch {
    return false;
  }
}

export type RealtimeWebRtcState =
  | "connecting"
  | "connected"
  | "disconnected"
  | "failed"
  | "closed";

export type RealtimeSdpExchangeResult = {
  sdp: string;
  callId?: string;
  maxDurationMs?: number;
};

export type ConnectRealtimeWebRtcOptions = {
  /** Exchange browser SDP offer for remote SDP answer (e.g. POST /api/voice/realtime/session). */
  sdpExchange: (offerSdp: string, signal: AbortSignal) => Promise<RealtimeSdpExchangeResult>;
  /** Initial outbound audio track, or null to negotiate an audio sender gated closed. */
  track?: MediaStreamTrack | null;
  /** Audio transceiver direction ("sendonly" for transcription-only, "sendrecv" for full-duplex live mode). */
  audioDirection?: "sendonly" | "sendrecv";
  /** Optional send-only video transceiver (used by GPT-Live 1.2 for single-window/tab screen share). */
  video?: {
    enabled: boolean;
    track?: MediaStreamTrack | null;
    preferH264?: boolean;
  };
  /** Optional remote media track callback for full-duplex live voice (M3). */
  onRemoteTrack?: (track: MediaStreamTrack, stream: MediaStream | null, event: RTCTrackEvent) => void;
  /** Called for each parsed JSON event received on the "oai-events" data channel. */
  onEvent?: (event: Record<string, unknown>) => void;
  /** Called whenever transport state changes. */
  onStateChange?: (state: RealtimeWebRtcState) => void;
  /** Optional abort signal cancelling connection establishment. */
  signal?: AbortSignal;
  /** Bounded wait for ICE gathering before sending offer SDP (ms). Default 2000. */
  iceGatherTimeoutMs?: number;
  /** Bounded wait for "oai-events" data channel open after remote answer (ms). Default 10000. */
  connectTimeoutMs?: number;
  /** Optional ICE server configuration override. */
  iceServers?: RTCIceServer[];
  /** Optional RTCPeerConnection constructor override (for tests). */
  PeerConnectionCtor?: typeof RTCPeerConnection;
};

export type RealtimeWebRtcClient = {
  /** Send a JSON event over the "oai-events" data channel. Returns false if not open. */
  send: (event: Record<string, unknown>) => boolean;
  /** Replace the outbound audio track via RTCRtpSender.replaceTrack (pass null to stop RTP packets). */
  setTrack: (track: MediaStreamTrack | null) => Promise<void>;
  /** Replace the outbound video track on a negotiated sendonly video transceiver (GPT-Live screen share). */
  setVideoTrack?: (track: MediaStreamTrack | null) => Promise<boolean>;
  /** True when a send-only video transceiver was negotiated on this peer connection. */
  hasVideoTransceiver?: () => boolean;
  /** Close the data channel and peer connection cleanly (idempotent). */
  close: () => void;
  /** Current transport state. */
  getState: () => RealtimeWebRtcState;
  readonly callId: string | null;
  readonly maxDurationMs: number | null;
};

function makeAbortError(message = "Realtime WebRTC connection aborted."): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException(message, "AbortError");
  }
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

/** Wait for ICE gathering to reach "complete" or null candidate, bounded by timeoutMs and signal. */
function waitForIceGathering(
  pc: RTCPeerConnection,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  if (signal.aborted) return Promise.reject(makeAbortError());

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      pc.removeEventListener?.("icegatheringstatechange", onStateChange);
      pc.removeEventListener?.("icecandidate", onIceCandidate);
      signal.removeEventListener("abort", onAbort);
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(makeAbortError());
    };

    const onStateChange = () => {
      if (pc.iceGatheringState === "complete") finish();
    };

    const onIceCandidate = (event: Event) => {
      const candidate = (event as RTCPeerConnectionIceEvent).candidate;
      if (candidate === null) finish();
    };

    pc.addEventListener?.("icegatheringstatechange", onStateChange);
    pc.addEventListener?.("icecandidate", onIceCandidate);
    signal.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(finish, Math.max(0, timeoutMs));
  });
}

/** Establish an OpenAI Realtime WebRTC peer connection + "oai-events" data channel. */
export async function connectRealtimeWebRtc(
  opts: ConnectRealtimeWebRtcOptions,
): Promise<RealtimeWebRtcClient> {
  const PeerConnectionCtor = opts.PeerConnectionCtor ?? globalThis.RTCPeerConnection;
  if (typeof PeerConnectionCtor !== "function") {
    throw new Error("RTCPeerConnection is not available in this browser.");
  }
  if (opts.signal?.aborted) {
    throw makeAbortError();
  }

  const localAbort = new AbortController();
  const combinedSignal = opts.signal
    ? AbortSignal.any([opts.signal, localAbort.signal])
    : localAbort.signal;

  const pc = new PeerConnectionCtor(
    opts.iceServers ? { iceServers: opts.iceServers } : undefined,
  );

  let state: RealtimeWebRtcState = "connecting";
  let closed = false;
  let resolvedCallId: string | null = null;
  let resolvedMaxDurationMs: number | null = null;
  let audioSender: RTCRtpSender | null = null;
  let videoSender: RTCRtpSender | null = null;
  let videoTransceiver: RTCRtpTransceiver | null = null;

  const setState = (next: RealtimeWebRtcState) => {
    if (state === next) return;
    if (closed && next !== "closed") return;
    state = next;
    opts.onStateChange?.(next);
  };

  if (typeof pc.addTransceiver === "function") {
    const transceiver = pc.addTransceiver(opts.track ?? "audio", {
      direction: opts.audioDirection ?? "sendonly",
    });
    audioSender = transceiver.sender ?? null;
    if (opts.video?.enabled) {
      videoTransceiver = pc.addTransceiver(opts.video.track ?? "video", {
        direction: "sendonly",
      });
      if (opts.video.preferH264 !== false) {
        preferH264OnTransceiver(videoTransceiver);
      }
      videoSender = videoTransceiver.sender ?? null;
    }
  } else {
    if (opts.track && typeof pc.addTrack === "function") {
      audioSender = pc.addTrack(opts.track);
    }
    if (opts.video?.enabled && opts.video.track && typeof pc.addTrack === "function") {
      videoSender = pc.addTrack(opts.video.track);
    }
  }

  if (opts.onRemoteTrack) {
    pc.ontrack = (event: RTCTrackEvent) => {
      if (closed) return;
      const stream =
        event.streams?.[0] ??
        (typeof MediaStream !== "undefined" && event.track ? new MediaStream([event.track]) : null);
      opts.onRemoteTrack?.(event.track, stream, event);
    };
  }

  const dc = pc.createDataChannel(REALTIME_DATA_CHANNEL_LABEL);

  let resolveDcOpen!: () => void;
  let rejectDcOpen!: (err: Error) => void;
  let dcSettled = false;
  const dcOpenPromise = new Promise<void>((resolve, reject) => {
    resolveDcOpen = () => {
      if (dcSettled) return;
      dcSettled = true;
      resolve();
    };
    rejectDcOpen = (err: Error) => {
      if (dcSettled) return;
      dcSettled = true;
      reject(err);
    };
  });
  // Suppress unhandledRejection if close() fires before dcOpenPromise is awaited (e.g. failed sdpExchange).
  dcOpenPromise.catch(() => {});

  if (dc.readyState === "open") {
    resolveDcOpen();
  }

  const close = () => {
    if (closed) return;
    closed = true;
    localAbort.abort();
    rejectDcOpen(makeAbortError("Realtime WebRTC connection closed."));

    dc.onopen = null;
    dc.onmessage = null;
    dc.onerror = null;
    dc.onclose = null;
    pc.onconnectionstatechange = null;
    pc.oniceconnectionstatechange = null;
    pc.ontrack = null;

    try { dc.close(); } catch { /* noop */ }
    try { pc.close(); } catch { /* noop */ }
    setState("closed");
  };

  dc.onopen = () => {
    resolveDcOpen();
  };

  dc.onmessage = (event: MessageEvent) => {
    if (closed) return;
    if (typeof event.data !== "string") return;
    try {
      const parsed = JSON.parse(event.data) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        opts.onEvent?.(parsed as Record<string, unknown>);
      }
    } catch {
      // Ignore non-JSON frames on the data channel.
    }
  };

  dc.onerror = () => {
    rejectDcOpen(new Error("Realtime WebRTC data channel error."));
    if (!closed && state === "connected") {
      setState("failed");
    }
  };

  dc.onclose = () => {
    rejectDcOpen(new Error("Realtime WebRTC data channel closed before opening."));
    if (!closed) {
      setState(state === "connected" ? "disconnected" : "failed");
    }
  };

  const syncPeerState = () => {
    if (closed) return;
    const connState = pc.connectionState;
    const iceState = pc.iceConnectionState;
    if (connState === "failed" || iceState === "failed") {
      rejectDcOpen(new Error("Realtime WebRTC peer connection failed."));
      setState("failed");
    } else if (connState === "disconnected" || iceState === "disconnected") {
      if (state === "connected") setState("disconnected");
    } else if (connState === "closed" || iceState === "closed") {
      rejectDcOpen(new Error("Realtime WebRTC peer connection closed."));
      setState("closed");
    } else if (connState === "connected" && dc.readyState === "open") {
      setState("connected");
    }
  };

  pc.onconnectionstatechange = syncPeerState;
  pc.oniceconnectionstatechange = syncPeerState;

  try {
    const offer = await pc.createOffer();
    if (combinedSignal.aborted || closed) throw makeAbortError();
    await pc.setLocalDescription(offer);

    const iceGatherTimeoutMs = opts.iceGatherTimeoutMs ?? DEFAULT_ICE_GATHER_TIMEOUT_MS;
    await waitForIceGathering(pc, iceGatherTimeoutMs, combinedSignal);
    if (combinedSignal.aborted || closed) throw makeAbortError();

    const offerSdp = pc.localDescription?.sdp || offer.sdp;
    if (!offerSdp || !offerSdp.startsWith("v=0")) {
      throw new Error("Browser produced an invalid SDP offer.");
    }

    const answer = await opts.sdpExchange(offerSdp, combinedSignal);
    if (combinedSignal.aborted || closed) throw makeAbortError();
    if (!answer?.sdp || !answer.sdp.startsWith("v=0")) {
      throw new Error("Server returned an invalid SDP answer.");
    }

    resolvedCallId = answer.callId ?? null;
    resolvedMaxDurationMs = answer.maxDurationMs ?? null;

    await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
    if (combinedSignal.aborted || closed) throw makeAbortError();

    // Wait for the "oai-events" data channel to open within connectTimeoutMs.
    const connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    await new Promise<void>((resolve, reject) => {
      if (dc.readyState === "open") {
        resolve();
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(makeAbortError());
      };
      const timer = setTimeout(() => {
        combinedSignal.removeEventListener("abort", onAbort);
        reject(new Error("Timed out waiting for realtime data channel to open."));
      }, Math.max(10, connectTimeoutMs));
      combinedSignal.addEventListener("abort", onAbort, { once: true });
      dcOpenPromise.then(
        () => {
          clearTimeout(timer);
          combinedSignal.removeEventListener("abort", onAbort);
          resolve();
        },
        (err) => {
          clearTimeout(timer);
          combinedSignal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });

    if (combinedSignal.aborted || closed) throw makeAbortError();
    setState("connected");
  } catch (err) {
    close();
    throw err;
  }

  return {
    send(event: Record<string, unknown>): boolean {
      if (closed || dc.readyState !== "open") return false;
      try {
        dc.send(JSON.stringify(event));
        return true;
      } catch {
        return false;
      }
    },
    async setTrack(track: MediaStreamTrack | null): Promise<void> {
      if (closed) return;
      if (audioSender && typeof audioSender.replaceTrack === "function") {
        await audioSender.replaceTrack(track);
        return;
      }
      if (track && typeof pc.addTrack === "function") {
        audioSender = pc.addTrack(track);
      }
    },
    async setVideoTrack(track: MediaStreamTrack | null): Promise<boolean> {
      if (closed || !videoSender || typeof videoSender.replaceTrack !== "function") {
        return false;
      }
      await videoSender.replaceTrack(track);
      return true;
    },
    hasVideoTransceiver(): boolean {
      if (closed || !videoSender) return false;
      if (videoTransceiver && typeof videoTransceiver.currentDirection === "string") {
        return videoTransceiver.currentDirection === "sendonly" || videoTransceiver.currentDirection === "sendrecv";
      }
      return true;
    },
    close,
    getState(): RealtimeWebRtcState {
      return state;
    },
    get callId(): string | null {
      return resolvedCallId;
    },
    get maxDurationMs(): number | null {
      return resolvedMaxDurationMs;
    },
  };
}
