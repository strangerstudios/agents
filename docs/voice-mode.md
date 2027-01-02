# Voice Mode

Stranger Agents includes an inline Voice Mode (`chat.voice` feature flag) with two modes:

- **Dictate** — continuous speech capture with streaming/batch transcription and queued server-side TTS playback (defaults to Google Gemini `gemini-3.8-flash-lite-tts`, with xAI `/v1/tts` and OpenAI-compatible `/v1/audio/speech` support).
- **Live** — full-duplex speech-to-speech over OpenAI Realtime WebRTC or the opt-in GPT-Live 1.2 engine (with optional Live Voice screen sharing).

## Custom Voice Presets (`config/voice-presets.json`)

Operators can define custom Dictate TTS voices with declarative Web Audio DSP processing in a local config file. Custom presets appear directly in the existing **Voice** dropdown under a **Custom Presets** group — with **no DSP sliders or extra controls cluttering the Settings bar**.

### Setup

Copy the example config to `config/voice-presets.json` (gitignored per instance):

```bash
cp config/voice-presets.example.json config/voice-presets.json
```

To store the file elsewhere, set `VOICE_PRESETS_PATH` in `.env.local`:

```bash
VOICE_PRESETS_PATH=/path/to/voice-presets.json
```

- If `config/voice-presets.json` does not exist, Stranger Agents runs normally with built-in voices only.
- Edits to `config/voice-presets.json` are picked up automatically via mtime-based caching (no server restart required).
- Only presets matching the instance's configured Dictate TTS provider (`gemini`, `openai-compat`, or `xai`) are shown in the Voice picker.
- If a user's saved preset is later removed from config, the dropdown displays `Auto (agent default)` and `/api/voice/speak` falls back cleanly to the default voice.

### Reference Example (`Flint — Basalt`)

```json
{
  "schemaVersion": 1,
  "presets": [
    {
      "id": "flint-basalt",
      "label": "Flint — Basalt",
      "agent": "flint",
      "tts": {
        "provider": "gemini",
        "model": "gemini-3.8-flash-lite-tts",
        "voice": "Charon",
        "style": "Speak crisply and naturally with warm, dry wit."
      },
      "dsp": {
        "preservePitch": true,
        "pitchSemitones": -1,
        "eq": {
          "highpassHz": 320,
          "lowShelf": { "frequencyHz": 150, "gainDb": -0.5 },
          "presencePeak": { "frequencyHz": 2800, "q": 1.1, "gainDb": -4 },
          "lowpassHz": 12000
        },
        "combFilter": {
          "mix": 0.35,
          "delayMs": 8,
          "feedback": 0,
          "wetLowpassHz": 6500
        },
        "compressor": {
          "mode": "gentle",
          "thresholdDb": -20,
          "kneeDb": 16,
          "ratio": 2.2,
          "attackMs": 10,
          "releaseMs": 180,
          "makeupDb": 1.8
        }
      }
    }
  ]
}
```

### Schema Reference

Root object:

| Field | Type | Description |
|-------|------|-------------|
| `schemaVersion` | `1` (required) | Must be `1`. |
| `presets` | `Preset[]` (required) | List of custom voice presets. Invalid entries are skipped with one warning. |

Each preset entry:

| Field | Type | Constraints / Notes |
|-------|------|---------------------|
| `id` | `string` (required) | Unique slug matching `/^[a-z0-9][a-z0-9_-]{0,63}$/`. Selected as `preset:<id>`. |
| `label` | `string` (required) | Display label shown in the Voice dropdown (1–80 chars). |
| `agent` | `string` (optional) | Optional agent slug metadata (e.g. `"flint"`). |
| `tts` | `object` (required) | Server-side TTS synthesis settings (resolved strictly on the server). |
| `dsp` | `object` (optional) | Client-side Web Audio DSP chain settings. Plain built-in voices bypass DSP completely. |

`tts` object:

| Field | Type | Notes |
|-------|------|-------|
| `provider` | `"gemini" \| "openai-compat" \| "openai" \| "xai"` | `"openai"` normalizes to `"openai-compat"`. Must match the instance's configured TTS provider. |
| `voice` | `string` (required) | Provider voice name. For `"gemini"`, must be one of the verified Gemini TTS prebuilt voices. |
| `model` | `string` (optional) | Optional provider-compatible TTS model override (never crosses provider or API key boundaries). |
| `style` | `string` (optional) | Server-side delivery instruction (up to 250 chars), merged cleanly with any tone/style note when the model supports instructions. Never exposed to the client. |

`dsp` object (signal order: `PitchShifter → EQ → CombFilter → Saturation → RingMod → RoomAmbience → Compressor`).

> **Playback speed:** Playback speed is controlled strictly by the **Speed** setting in Voice Settings (`0.75×`–`2.0×` in Dictate, up to `1.5×` in Live), never baked into the preset JSON. If an older preset JSON includes `dsp.playbackRate`, it is harmlessly ignored so preset speed and UI Speed never stack.

| Field | Units / Type | Safe Clamped Range | Default / Notes |
|-------|--------------|--------------------|-----------------|
| `bypass` | `boolean` | — | `true` disables DSP playback for this preset. |
| `preservePitch` | `boolean` | — | `true`. Keeps the UI Speed setting and `pitchSemitones` independent (including automatic pitch compensation on iOS `AudioBufferSourceNode` fallback). |
| `pitchSemitones` | semitones | `-12` – `+12` | `0`. Uses WSOLA AudioWorklet (with Hann dual-tap delay fallback); zero-latency bypass when `0`. |
| `eq.highpassHz` | Hz | `20` – `20000` | Biquad high-pass filter (Q 0.707). |
| `eq.lowShelf.frequencyHz` | Hz | `20` – `20000` | `150` Hz. |
| `eq.lowShelf.gainDb` | dB | `-24` – `+24` | Low-shelf boost/cut. |
| `eq.presencePeak.frequencyHz` | Hz | `20` – `20000` | `2800` Hz. |
| `eq.presencePeak.q` | Q factor | `0.1` – `18` | `1.1`. |
| `eq.presencePeak.gainDb` | dB | `-24` – `+24` | Peaking boost/cut. |
| `eq.lowpassHz` | Hz | `20` – `20000` | Biquad low-pass roll-off (Q 0.707). |
| `combFilter.mix` | wet ratio | `0` – `1` | Required when `combFilter` is present. |
| `combFilter.delayMs` | ms | `1` – `60` | `8.5` ms. |
| `combFilter.feedback` | gain | `0` – `0.85` | `0`. |
| `combFilter.wetLowpassHz` | Hz | `20` – `20000` | `6500` Hz damping low-pass on wet path. |
| `saturation.drive` | amount | `0` – `1` | Soft-tanh 4× oversampled WaveShaper drive. |
| `saturation.curve` | `"soft-tanh"` | — | `"soft-tanh"`. |
| `ringMod.mix` | wet ratio | `0` – `1` | Required when `ringMod` is present. |
| `ringMod.frequencyHz` | Hz | `20` – `20000` | `65` Hz sine carrier. |
| `roomAmbience.mix` | wet ratio | `0` – `1` | Required when `roomAmbience` is present. |
| `roomAmbience.decayMs` | ms | `20` – `2000` | `180` ms deterministic short room IR. |
| `roomAmbience.dampingHz` | Hz | `20` – `20000` | `3200` Hz IR low-pass damping. |
| `compressor.mode` | `"off" \| "gentle" \| "gaming" \| "custom"` | — | `"gentle"` (2.2:1, -20 dB) or `"gaming"` (3.5:1, -16 dB) provide preset defaults; explicit numeric fields override them. |
| `compressor.thresholdDb` | dB | `-100` – `0` | Compressor threshold. |
| `compressor.kneeDb` | dB | `0` – `40` | Soft-knee width. |
| `compressor.ratio` | ratio | `1` – `20` | Compression ratio. |
| `compressor.attackMs` | ms | `0` – `1000` | Attack time. |
| `compressor.releaseMs` | ms | `0` – `1000` | Release time. |
| `compressor.makeupDb` | dB | `-24` – `+24` | Post-compressor makeup gain. |

## Voice UX End-to-End Tests (Real Chromium)

Run the synthetic-human Voice UX browser suite locally:

```bash
# Ensure Playwright's Chromium binary is installed once (skipped if already cached)
npm run browser:install

# Run the offline real-Chromium Voice UX E2E harness
npm run test:voice:e2e
```

The harness (`test/e2e/voice-ux.e2e.test.ts`) launches an isolated Next.js instance on an ephemeral localhost port with a temporary `DATA_DIR` SQLite database and isolated Herdr env vars, feeds programmatically generated PCM WAV speech/silence clips through Chromium's real `AudioContext`, `AnalyserNode`, and `AudioWorklet`, and intercepts external AI and session-stub endpoints (`/api/transcribe`, `/api/voice/speak`, `/api/voice/realtime/session`, `/api/voice/live/session`, `/api/chat`, `/api/chat/stop`, and `/api/sessions/*` for the Orchestrator scenario). Because the harness builds `.next` automatically when missing or stale, run it in a dev checkout or git worktree rather than a live service checkout. On failure, a screenshot and JSON orb-state timeline are saved to a temporary diagnostics directory (override via `VOICE_E2E_DIAG_DIR`).

