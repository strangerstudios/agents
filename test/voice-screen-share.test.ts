// Unit tests for lib/voice-screen-share.ts and send-only video transceiver negotiation in lib/webrtc-realtime.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import type * as ScreenShareModule from "../lib/voice-screen-share";
import type * as WebRtcModule from "../lib/webrtc-realtime";

register("./fixtures/tsx-loader.mjs", import.meta.url);

const ss: typeof ScreenShareModule = await import("../lib/voice-screen-share" + ".ts");
const rtc: typeof WebRtcModule = await import("../lib/webrtc-realtime" + ".ts");

function makeFakeVideoTrack(label = "Acme Browser Tab") {
  let stopped = false;
  const endedListeners: Array<() => void> = [];
  const appliedConstraints: Array<MediaTrackConstraints> = [];

  const track = {
    kind: "video",
    label,
    readyState: "live",
    onended: null as (() => void) | null,
    stop() {
      stopped = true;
      track.readyState = "ended";
    },
    addEventListener(type: string, fn: () => void) {
      if (type === "ended") endedListeners.push(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      if (type === "ended") {
        const idx = endedListeners.indexOf(fn);
        if (idx >= 0) endedListeners.splice(idx, 1);
      }
    },
    async applyConstraints(c: MediaTrackConstraints) {
      appliedConstraints.push(c);
    },
    fireEnded() {
      track.readyState = "ended";
      for (const fn of [...endedListeners]) fn();
      track.onended?.();
    },
    isStopped: () => stopped,
    appliedConstraints,
  };

  return track;
}

function makeFakeStream(videoTrack: ReturnType<typeof makeFakeVideoTrack>, extraTracks: Array<{ stop: () => void }> = []) {
  return {
    getVideoTracks: () => [videoTrack],
    getTracks: () => [videoTrack, ...extraTracks],
  } as unknown as MediaStream;
}

test("isScreenShareSupported feature-detects getDisplayMedia safely", () => {
  assert.equal(ss.isScreenShareSupported(undefined), false);
  assert.equal(ss.isScreenShareSupported({}), false);
  assert.equal(ss.isScreenShareSupported({ mediaDevices: {} }), false);
  assert.equal(
    ss.isScreenShareSupported({
      mediaDevices: { getDisplayMedia: async () => ({} as MediaStream) },
    }),
    true,
  );
});

test("buildScreenShareConstraints enforces bounded 720p single-window/tab hints for 0.2 / 1 / 2 FPS", () => {
  for (const fps of [0.2, 1, 2] as const) {
    const c = ss.buildScreenShareConstraints(fps);
    assert.equal(c.audio, false);
    assert.equal(c.monitorTypeSurfaces, "exclude");
    assert.equal(c.selfBrowserSurface, "exclude");
    assert.deepEqual(c.video, {
      displaySurface: "window",
      frameRate: { ideal: fps, max: fps },
      width: { max: 1280 },
      height: { max: 720 },
    });
  }
});

test("preferH264OnTransceiver is shared between voice-screen-share and webrtc-realtime (no duplication)", () => {
  assert.equal(ss.preferH264OnTransceiver, rtc.preferH264OnTransceiver);
});

test("preferH264OnTransceiver filters video/H264 codecs and degrades cleanly when unsupported", () => {
  let receivedCodecs: RTCRtpCodec[] = [];
  const fakeTransceiver = {
    setCodecPreferences(codecs: Iterable<RTCRtpCodec>) {
      receivedCodecs = [...codecs];
    },
  };
  const ok = ss.preferH264OnTransceiver(fakeTransceiver, {
    getCapabilities: () => ({
      codecs: [
        { mimeType: "video/VP8", clockRate: 90000 },
        { mimeType: "video/H264", clockRate: 90000, sdpFmtpLine: "level-asymmetry-allowed=1" },
        { mimeType: "video/AV1", clockRate: 90000 },
      ],
      headerExtensions: [],
    }),
  });
  assert.equal(ok, true);
  assert.equal(receivedCodecs.length, 1);
  assert.equal(receivedCodecs[0].mimeType, "video/H264");

  assert.equal(ss.preferH264OnTransceiver(fakeTransceiver, { getCapabilities: () => ({ codecs: [], headerExtensions: [] }) }), false);
  assert.equal(ss.preferH264OnTransceiver(null), false);
});

test("startScreenShare handles user cancel (NotAllowedError / AbortError) gracefully without error string", async () => {
  for (const name of ["NotAllowedError", "AbortError"]) {
    const err = Object.assign(new Error("User dismissed picker"), { name });
    const res = await ss.startScreenShare({
      fps: 1,
      mediaDevices: {
        getDisplayMedia: async () => {
          throw err;
        },
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.cancelled, true);
    assert.equal(res.error, null);
  }
});

test("startScreenShare manages track lifecycle, onended callback, stop() idempotency, stray audio cleanup, and live FPS update", async () => {
  const videoTrack = makeFakeVideoTrack("Editor Window");
  let strayStopped = false;
  const strayAudio = { stop() { strayStopped = true; } };
  let capturedConstraints: DisplayMediaStreamOptions | undefined;
  let endedCalls = 0;

  const res = await ss.startScreenShare({
    fps: 1,
    onEnded: () => {
      endedCalls += 1;
    },
    mediaDevices: {
      getDisplayMedia: async (constraints) => {
        capturedConstraints = constraints;
        return makeFakeStream(videoTrack, [strayAudio]);
      },
    },
  });

  assert.equal(res.ok, true);
  assert.equal(strayStopped, true, "stray non-video tracks must be stopped immediately");
  assert.deepEqual(capturedConstraints, ss.buildScreenShareConstraints(1));
  assert.equal(res.session.label, "Editor Window");
  assert.equal(res.session.getFps(), 1);

  await res.session.updateFps(0.2);
  assert.equal(res.session.getFps(), 0.2);
  assert.equal(videoTrack.appliedConstraints.length, 1);
  assert.deepEqual(videoTrack.appliedConstraints[0].frameRate, { ideal: 0.2, max: 0.2 });

  // Browser-initiated stop (user clicked browser "Stop sharing") fires onEnded once
  videoTrack.fireEnded();
  assert.equal(endedCalls, 1);
  assert.equal(videoTrack.isStopped(), true);

  // Calling session.stop() after browser ended is a safe no-op
  res.session.stop();
  assert.equal(endedCalls, 1);

  // Caller-initiated stop() detaches ended listener so onEnded does not double-fire
  const videoTrack2 = makeFakeVideoTrack("Docs Tab");
  let endedCalls2 = 0;
  const res2 = await ss.startScreenShare({
    fps: 2,
    onEnded: () => {
      endedCalls2 += 1;
    },
    mediaDevices: {
      getDisplayMedia: async () => makeFakeStream(videoTrack2),
    },
  });
  assert.equal(res2.ok, true);
  res2.session.stop();
  assert.equal(videoTrack2.isStopped(), true);
  videoTrack2.fireEnded();
  assert.equal(endedCalls2, 0);
});

test("connectRealtimeWebRtc negotiates sendonly video transceiver with H.264 preference and replaceTrack support", async () => {
  const transceivers: Array<{ kindOrTrack: unknown; direction?: string; replaced: Array<MediaStreamTrack | null> }> = [];
  let h264Applied = false;

  const prevSender = (globalThis as { RTCRtpSender?: unknown }).RTCRtpSender;
  (globalThis as { RTCRtpSender?: unknown }).RTCRtpSender = {
    getCapabilities: (kind: string) =>
      kind === "video"
        ? { codecs: [{ mimeType: "video/H264", clockRate: 90000 }], headerExtensions: [] }
        : null,
  };

  class FakePeerConnection {
    iceGatheringState = "complete";
    connectionState = "connected";
    iceConnectionState = "connected";
    localDescription: RTCSessionDescriptionInit | null = null;
    onconnectionstatechange: (() => void) | null = null;
    oniceconnectionstatechange: (() => void) | null = null;
    ontrack: ((e: RTCTrackEvent) => void) | null = null;

    addTransceiver(kindOrTrack: unknown, init?: { direction?: string }) {
      const replaced: Array<MediaStreamTrack | null> = [];
      const rec = { kindOrTrack, direction: init?.direction, replaced };
      transceivers.push(rec);
      return {
        currentDirection: init?.direction,
        sender: {
          async replaceTrack(t: MediaStreamTrack | null) {
            replaced.push(t);
          },
        },
        setCodecPreferences(codecs: RTCRtpCodec[]) {
          if (codecs.some((c) => c.mimeType === "video/H264")) {
            h264Applied = true;
          }
        },
      };
    }

    createDataChannel() {
      return {
        readyState: "open",
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send() {},
        close() {},
      };
    }

    async createOffer() {
      return { type: "offer" as const, sdp: "v=0\r\nm=audio 9\r\nm=video 9\r\n" };
    }
    async setLocalDescription(desc: RTCSessionDescriptionInit) {
      this.localDescription = desc;
    }
    async setRemoteDescription() {}
    close() {}
  }

  try {
    const client = await rtc.connectRealtimeWebRtc({
      audioDirection: "sendrecv",
      video: { enabled: true, track: null, preferH264: true },
      PeerConnectionCtor: FakePeerConnection as unknown as typeof RTCPeerConnection,
      sdpExchange: async () => ({ sdp: "v=0\r\nm=audio 9\r\nm=video 9\r\n", callId: "live_1" }),
    });

    assert.equal(transceivers.length, 2);
    assert.equal(transceivers[1].kindOrTrack, "video");
    assert.equal(transceivers[1].direction, "sendonly");
    assert.equal(h264Applied, true);
    assert.equal(client.hasVideoTransceiver?.(), true);

    const fakeTrack = makeFakeVideoTrack() as unknown as MediaStreamTrack;
    assert.equal(await client.setVideoTrack?.(fakeTrack), true);
    assert.equal(await client.setVideoTrack?.(null), true);
    assert.deepEqual(transceivers[1].replaced, [fakeTrack, null]);

    client.close();
  } finally {
    if (prevSender === undefined) {
      delete (globalThis as { RTCRtpSender?: unknown }).RTCRtpSender;
    } else {
      (globalThis as { RTCRtpSender?: unknown }).RTCRtpSender = prevSender;
    }
  }
});
