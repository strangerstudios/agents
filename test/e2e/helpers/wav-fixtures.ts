/**
 * Programmatic 16-bit PCM RIFF/WAVE generators and inspection helpers for
 * real-Chromium Voice UX E2E tests. Zero binary WAV blobs are checked into git.
 */

export const DEFAULT_WAV_SAMPLE_RATE = 16_000;

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

/** Encode mono Float32 PCM samples (-1..1) as a 16-bit signed LE RIFF/WAVE byte array. */
export function encodePcm16Wav(
  samples: Float32Array,
  sampleRate: number = DEFAULT_WAV_SAMPLE_RATE,
): Uint8Array {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, "WAVE");

  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);

  writeAscii(view, 36, "data");
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const pcm = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    view.setInt16(offset, pcm, true);
    offset += 2;
  }

  return new Uint8Array(buffer);
}

/** Generate a pure-silence PCM WAV fixture (also used for Chromium's fake audio capture baseline). */
export function generateSilenceWav(
  durationMs = 1_000,
  sampleRate: number = DEFAULT_WAV_SAMPLE_RATE,
): Uint8Array {
  const count = Math.max(1, Math.round((sampleRate * durationMs) / 1_000));
  return encodePcm16Wav(new Float32Array(count), sampleRate);
}

export type SyntheticSpeechWavOptions = {
  durationMs?: number;
  sampleRate?: number;
  /** Peak amplitude in (0, 0.95]. Default 0.48 yields ~0.24 RMS (comfortably above VAD & barge-in thresholds). */
  amplitude?: number;
  /** Fundamental vocal pitch in Hz. */
  baseFreqHz?: number;
};

/**
 * Generate a speech-like multi-harmonic PCM WAV with a syllabic envelope so
 * Chromium's real AnalyserNode and AudioWorklet VAD register genuine voiced speech.
 */
export function generateSpeechWav(opts: SyntheticSpeechWavOptions = {}): Uint8Array {
  const durationMs = opts.durationMs ?? 700;
  const sampleRate = opts.sampleRate ?? DEFAULT_WAV_SAMPLE_RATE;
  const amplitude = Math.max(0.05, Math.min(0.95, opts.amplitude ?? 0.48));
  const baseFreqHz = opts.baseFreqHz ?? 175;

  const count = Math.max(1, Math.round((sampleRate * durationMs) / 1_000));
  const samples = new Float32Array(count);
  const fadeSamples = Math.min(Math.floor(count / 6), Math.round((sampleRate * 15) / 1_000));

  for (let i = 0; i < count; i++) {
    const t = i / sampleRate;
    const harmonic =
      0.56 * Math.sin(2 * Math.PI * baseFreqHz * t) +
      0.28 * Math.sin(2 * Math.PI * baseFreqHz * 2.02 * t + 0.4) +
      0.16 * Math.sin(2 * Math.PI * baseFreqHz * 3.15 * t + 1.1);
    // Keep envelope floor high enough that VAD never drops mid-utterance.
    const syllable = 0.72 + 0.28 * Math.sin(2 * Math.PI * 4.2 * t);
    let fade = 1;
    if (fadeSamples > 0 && i < fadeSamples) {
      fade = i / fadeSamples;
    } else if (fadeSamples > 0 && i >= count - fadeSamples) {
      fade = (count - 1 - i) / fadeSamples;
    }
    samples[i] = harmonic * syllable * fade * amplitude;
  }

  return encodePcm16Wav(samples, sampleRate);
}

export type SyntheticTtsWavOptions = {
  durationMs?: number;
  sampleRate?: number;
  amplitude?: number;
  freqHz?: number;
};

/**
 * Generate a decodable PCM WAV for intercepted `/api/voice/speak` responses so
 * `AudioContext.decodeAudioData()` plays real audio through `outputAnalyser`.
 */
export function generateTtsWav(opts: SyntheticTtsWavOptions = {}): Uint8Array {
  const durationMs = opts.durationMs ?? 2_200;
  const sampleRate = opts.sampleRate ?? 24_000;
  const amplitude = Math.max(0.05, Math.min(0.8, opts.amplitude ?? 0.28));
  const freqHz = opts.freqHz ?? 260;

  const count = Math.max(1, Math.round((sampleRate * durationMs) / 1_000));
  const samples = new Float32Array(count);
  const fadeSamples = Math.min(Math.floor(count / 8), Math.round((sampleRate * 25) / 1_000));

  for (let i = 0; i < count; i++) {
    const t = i / sampleRate;
    const tone =
      0.65 * Math.sin(2 * Math.PI * freqHz * t) +
      0.35 * Math.sin(2 * Math.PI * freqHz * 1.5 * t);
    const breath = 0.78 + 0.22 * Math.sin(2 * Math.PI * 3.1 * t);
    let fade = 1;
    if (fadeSamples > 0 && i < fadeSamples) fade = i / fadeSamples;
    else if (fadeSamples > 0 && i >= count - fadeSamples) fade = (count - 1 - i) / fadeSamples;
    samples[i] = tone * breath * fade * amplitude;
  }

  return encodePcm16Wav(samples, sampleRate);
}

export type WavInspection = {
  valid: boolean;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  dataBytes: number;
  durationMs: number;
  rms: number;
};

/** Inspect a RIFF/WAVE PCM buffer and compute its actual RMS energy. */
export function inspectWavBuffer(bytes: Uint8Array): WavInspection {
  if (bytes.byteLength < 44) {
    return { valid: false, sampleRate: 0, channels: 0, bitsPerSample: 0, dataBytes: 0, durationMs: 0, rms: 0 };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  const wave = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (riff !== "RIFF" || wave !== "WAVE") {
    return { valid: false, sampleRate: 0, channels: 0, bitsPerSample: 0, dataBytes: 0, durationMs: 0, rms: 0 };
  }

  const channels = view.getUint16(22, true);
  const sampleRate = view.getUint32(24, true);
  const bitsPerSample = view.getUint16(34, true);

  let offset = 12;
  let dataOffset = -1;
  let dataBytes = 0;
  while (offset + 8 <= bytes.byteLength) {
    const id = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
    const size = view.getUint32(offset + 4, true);
    if (id === "data") {
      dataOffset = offset + 8;
      dataBytes = Math.min(size, bytes.byteLength - dataOffset);
      break;
    }
    offset += 8 + size + (size % 2);
  }

  if (dataOffset < 0 || bitsPerSample !== 16 || sampleRate <= 0 || channels <= 0) {
    return { valid: false, sampleRate, channels, bitsPerSample, dataBytes: 0, durationMs: 0, rms: 0 };
  }

  const sampleCount = Math.floor(dataBytes / 2);
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const sample = view.getInt16(dataOffset + i * 2, true) / 32768;
    sumSq += sample * sample;
  }
  const rms = sampleCount > 0 ? Math.sqrt(sumSq / sampleCount) : 0;
  const durationMs = Math.round(((sampleCount / channels) / sampleRate) * 1_000);
  return { valid: true, sampleRate, channels, bitsPerSample, dataBytes, durationMs, rms };
}

/** Extract the uploaded audio file bytes from a multipart/form-data POST body. */
export function extractMultipartFileBytes(body: Buffer, contentType: string): Uint8Array | null {
  const match = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!match) return null;
  const boundary = `--${match[1] ?? match[2]}`;
  const boundaryBuf = Buffer.from(boundary, "latin1");
  const headerSep = Buffer.from("\r\n\r\n", "latin1");

  let pos = body.indexOf(boundaryBuf);
  while (pos !== -1) {
    const partStart = pos + boundaryBuf.length;
    if (body[partStart] === 0x2d && body[partStart + 1] === 0x2d) break; // closing `--`
    const nextBoundary = body.indexOf(boundaryBuf, partStart);
    if (nextBoundary === -1) break;

    const headerEnd = body.indexOf(headerSep, partStart);
    if (headerEnd !== -1 && headerEnd < nextBoundary) {
      const headers = body.subarray(partStart, headerEnd).toString("utf8");
      if (/name="file"/i.test(headers)) {
        const contentStart = headerEnd + headerSep.length;
        // Strip trailing CRLF before the next boundary marker.
        const contentEnd =
          nextBoundary >= 2 && body[nextBoundary - 2] === 0x0d && body[nextBoundary - 1] === 0x0a
            ? nextBoundary - 2
            : nextBoundary;
        return new Uint8Array(body.subarray(contentStart, contentEnd));
      }
    }
    pos = nextBoundary;
  }
  return null;
}
