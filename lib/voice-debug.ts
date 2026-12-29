/**
 * In-memory, zero-disk-write diagnostic bus for Voice Mode (Live + Dictate).
 *
 * Keeps two completely separate channels:
 * 1. A bounded allowlisted ring buffer (`MAX_VOICE_DEBUG_EVENTS = 150`) + discrete
 *    status/counter snapshot with strict reference stability for `useSyncExternalStore`.
 * 2. A mutable `gauges` object written on hot VAD/meter ticks that NEVER notifies
 *    React subscribers (read directly by the panel's `<canvas>` RAF loop).
 *
 * Pure TypeScript (zero React/DOM imports) so unit tests cover it directly.
 */

export const MAX_VOICE_DEBUG_EVENTS = 150;
export const MAX_VOICE_DEBUG_TEXT_CHARS = 80;
const MAX_DETAIL_CHARS = 160;
const MAX_LABEL_CHARS = 100;

export type VoiceDebugEventKind =
  | "verdict"
  | "lifecycle"
  | "tool"
  | "latency"
  | "barge"
  | "standby";

export type VoiceDebugPeerStatus = "off" | "standby" | "connecting" | "connected";
export type VoiceDebugAudioGate = "closed" | "open";
export type VoiceDebugMode = "dictate" | "live";
export type VoiceDebugState =
  | "idle"
  | "connecting"
  | "listening"
  | "thinking"
  | "speaking"
  | "blocked";

export type VoiceDebugEvent = Readonly<{
  id: number;
  ts: number;
  perfMs: number;
  kind: VoiceDebugEventKind;
  threadId: string | null;
  turnId?: string;
  code: string;
  label: string;
  detail?: string;
  text?: string;
  logprob?: number;
  latencyMs?: number;
  redactable?: boolean;
}>;

export type VoiceDebugCounterKey =
  | "standbyTranscribeCalls"
  | "acceptedTurns"
  | "droppedTurns"
  | "wakeMatches"
  | "toolCalls";

export type VoiceDebugEventInput = {
  kind: VoiceDebugEventKind;
  threadId?: string | null;
  turnId?: string;
  code: string;
  label: string;
  detail?: string;
  text?: string;
  logprob?: number | null;
  latencyMs?: number | null;
  redactable?: boolean;
  ts?: number;
  perfMs?: number;
  counters?: Partial<Record<VoiceDebugCounterKey, number>>;
};

export type VoiceDebugStatusFields = {
  mode: VoiceDebugMode;
  state: VoiceDebugState;
  peerStatus: VoiceDebugPeerStatus;
  audioGate: VoiceDebugAudioGate;
  ambientMode: boolean;
  ambientWakePhrase: string | null;
  ambientFollowUpUntil: number;
  ambientPendingUpdates: number;
  idleSleepAt: number | null;
  liveModel: string | null;
  liveVoice: string | null;
  pausedAway: boolean;
  voiceThreadId: string | null;
  bargeWatchActive: boolean;
  bargeFloor: number;
  bargeThreshold: number;
  vadThreshold: number;
};

export type VoiceDebugSnapshot = Readonly<
  VoiceDebugStatusFields & {
    seq: number;
    standbyTranscribeCalls: number;
    acceptedTurns: number;
    droppedTurns: number;
    wakeMatches: number;
    toolCalls: number;
    events: readonly VoiceDebugEvent[];
  }
>;

export type VoiceDebugGauges = {
  micRms: number;
  vadEffectiveRms: number;
  vadThreshold: number;
  outputRms: number;
  bargeFloor: number;
  bargeThreshold: number;
  bargeWatchActive: boolean;
  updatedAtPerfMs: number;
};

export type VoiceDebugBus = {
  readonly gauges: VoiceDebugGauges;
  getSnapshot: () => VoiceDebugSnapshot;
  subscribe: (listener: () => void) => () => void;
  emit: (input: VoiceDebugEventInput) => VoiceDebugEvent;
  incrementCounter: (key: VoiceDebugCounterKey, delta?: number) => void;
  updateStatus: (patch: Partial<VoiceDebugStatusFields>) => void;
  setGauges: (patch: Partial<Omit<VoiceDebugGauges, "updatedAtPerfMs">>) => void;
  clear: () => void;
};

const VALID_KINDS: ReadonlySet<VoiceDebugEventKind> = new Set([
  "verdict",
  "lifecycle",
  "tool",
  "latency",
  "barge",
  "standby",
]);

const STATUS_KEYS: ReadonlyArray<keyof VoiceDebugStatusFields> = [
  "mode",
  "state",
  "peerStatus",
  "audioGate",
  "ambientMode",
  "ambientWakePhrase",
  "ambientFollowUpUntil",
  "ambientPendingUpdates",
  "idleSleepAt",
  "liveModel",
  "liveVoice",
  "pausedAway",
  "voiceThreadId",
  "bargeWatchActive",
  "bargeFloor",
  "bargeThreshold",
  "vadThreshold",
];

// Stores full pre-truncation word count for redactable events without adding extra properties to VoiceDebugEvent.
const redactableWordCounts = new WeakMap<VoiceDebugEvent, number>();

export function perfNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function capText(raw: string, maxChars: number): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

function countWords(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function defaultStatus(): VoiceDebugStatusFields {
  return {
    mode: "dictate",
    state: "idle",
    peerStatus: "off",
    audioGate: "closed",
    ambientMode: false,
    ambientWakePhrase: null,
    ambientFollowUpUntil: 0,
    ambientPendingUpdates: 0,
    idleSleepAt: null,
    liveModel: null,
    liveVoice: null,
    pausedAway: false,
    voiceThreadId: null,
    bargeWatchActive: false,
    bargeFloor: 0,
    bargeThreshold: 0.01,
    vadThreshold: 0.032,
  };
}

export function createVoiceDebugBus(): VoiceDebugBus {
  const listeners = new Set<() => void>();
  const ring: VoiceDebugEvent[] = [];
  let nextEventId = 0;

  let status: VoiceDebugStatusFields = defaultStatus();
  let standbyTranscribeCalls = 0;
  let acceptedTurns = 0;
  let droppedTurns = 0;
  let wakeMatches = 0;
  let toolCalls = 0;
  let seq = 0;

  const gauges: VoiceDebugGauges = {
    micRms: 0,
    vadEffectiveRms: 0,
    vadThreshold: 0.032,
    outputRms: 0,
    bargeFloor: 0,
    bargeThreshold: 0.01,
    bargeWatchActive: false,
    updatedAtPerfMs: 0,
  };

  const buildSnapshot = (): VoiceDebugSnapshot =>
    Object.freeze({
      ...status,
      seq,
      standbyTranscribeCalls,
      acceptedTurns,
      droppedTurns,
      wakeMatches,
      toolCalls,
      events: Object.freeze(ring.slice()),
    });

  let snapshot: VoiceDebugSnapshot = buildSnapshot();

  const notify = () => {
    seq += 1;
    snapshot = buildSnapshot();
    for (const listener of listeners) {
      listener();
    }
  };

  const applyCounter = (key: VoiceDebugCounterKey, delta: number): boolean => {
    if (!Number.isFinite(delta) || delta === 0) return false;
    switch (key) {
      case "standbyTranscribeCalls":
        standbyTranscribeCalls = Math.max(0, standbyTranscribeCalls + delta);
        return true;
      case "acceptedTurns":
        acceptedTurns = Math.max(0, acceptedTurns + delta);
        return true;
      case "droppedTurns":
        droppedTurns = Math.max(0, droppedTurns + delta);
        return true;
      case "wakeMatches":
        wakeMatches = Math.max(0, wakeMatches + delta);
        return true;
      case "toolCalls":
        toolCalls = Math.max(0, toolCalls + delta);
        return true;
      default:
        return false;
    }
  };

  const emit = (input: VoiceDebugEventInput): VoiceDebugEvent => {
    const kind: VoiceDebugEventKind = VALID_KINDS.has(input.kind) ? input.kind : "lifecycle";
    const id = ++nextEventId;
    const ts = typeof input.ts === "number" && Number.isFinite(input.ts) ? input.ts : Date.now();
    const perfMs =
      typeof input.perfMs === "number" && Number.isFinite(input.perfMs)
        ? Math.round(input.perfMs * 10) / 10
        : Math.round(perfNow() * 10) / 10;
    const threadId = input.threadId !== undefined ? input.threadId : status.voiceThreadId;
    const code = capText(String(input.code || "event"), 64);
    const label = capText(String(input.label || code), MAX_LABEL_CHARS);

    const base: {
      id: number;
      ts: number;
      perfMs: number;
      kind: VoiceDebugEventKind;
      threadId: string | null;
      turnId?: string;
      code: string;
      label: string;
      detail?: string;
      text?: string;
      logprob?: number;
      latencyMs?: number;
      redactable?: boolean;
    } = {
      id,
      ts,
      perfMs,
      kind,
      threadId,
      code,
      label,
    };

    if (typeof input.turnId === "string" && input.turnId.trim()) {
      base.turnId = capText(input.turnId, 64);
    }
    if (typeof input.detail === "string" && input.detail.trim()) {
      base.detail = capText(input.detail, MAX_DETAIL_CHARS);
    }
    let rawWordCount: number | null = null;
    if (typeof input.text === "string" && input.text.trim()) {
      rawWordCount = countWords(input.text);
      base.text = capText(input.text, MAX_VOICE_DEBUG_TEXT_CHARS);
    }
    if (typeof input.logprob === "number" && Number.isFinite(input.logprob)) {
      base.logprob = Math.round(input.logprob * 1000) / 1000;
    }
    if (typeof input.latencyMs === "number" && Number.isFinite(input.latencyMs) && input.latencyMs >= 0) {
      base.latencyMs = Math.round(input.latencyMs);
    }
    if (input.redactable === true) {
      base.redactable = true;
    }

    const event = Object.freeze(base);
    if (event.redactable && rawWordCount !== null) {
      redactableWordCounts.set(event, rawWordCount);
    }

    ring.push(event);
    if (ring.length > MAX_VOICE_DEBUG_EVENTS) {
      ring.splice(0, ring.length - MAX_VOICE_DEBUG_EVENTS);
    }

    if (input.counters) {
      for (const [k, v] of Object.entries(input.counters)) {
        if (typeof v === "number") {
          applyCounter(k as VoiceDebugCounterKey, v);
        }
      }
    }

    notify();
    return event;
  };

  const incrementCounter = (key: VoiceDebugCounterKey, delta: number = 1): void => {
    if (applyCounter(key, delta)) {
      notify();
    }
  };

  const updateStatus = (patch: Partial<VoiceDebugStatusFields>): void => {
    let changed = false;
    const next: VoiceDebugStatusFields = { ...status };
    for (const key of STATUS_KEYS) {
      if (!(key in patch)) continue;
      const val = patch[key];
      if (val === undefined) continue;
      if (!Object.is(next[key], val)) {
        (next as Record<string, unknown>)[key] = val;
        changed = true;
      }
    }
    if (!changed) return;
    status = next;
    notify();
  };

  const setGauges = (patch: Partial<Omit<VoiceDebugGauges, "updatedAtPerfMs">>): void => {
    if (typeof patch.micRms === "number" && Number.isFinite(patch.micRms)) gauges.micRms = patch.micRms;
    if (typeof patch.vadEffectiveRms === "number" && Number.isFinite(patch.vadEffectiveRms)) {
      gauges.vadEffectiveRms = patch.vadEffectiveRms;
    }
    if (typeof patch.vadThreshold === "number" && Number.isFinite(patch.vadThreshold)) {
      gauges.vadThreshold = patch.vadThreshold;
    }
    if (typeof patch.outputRms === "number" && Number.isFinite(patch.outputRms)) {
      gauges.outputRms = patch.outputRms;
    }
    if (typeof patch.bargeFloor === "number" && Number.isFinite(patch.bargeFloor)) {
      gauges.bargeFloor = patch.bargeFloor;
    }
    if (typeof patch.bargeThreshold === "number" && Number.isFinite(patch.bargeThreshold)) {
      gauges.bargeThreshold = patch.bargeThreshold;
    }
    if (typeof patch.bargeWatchActive === "boolean") {
      gauges.bargeWatchActive = patch.bargeWatchActive;
    }
    gauges.updatedAtPerfMs = perfNow();
  };

  const clear = (): void => {
    const hadData =
      ring.length > 0 ||
      standbyTranscribeCalls > 0 ||
      acceptedTurns > 0 ||
      droppedTurns > 0 ||
      wakeMatches > 0 ||
      toolCalls > 0;
    if (!hadData) return;
    ring.length = 0;
    standbyTranscribeCalls = 0;
    acceptedTurns = 0;
    droppedTurns = 0;
    wakeMatches = 0;
    toolCalls = 0;
    notify();
  };

  return {
    gauges,
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit,
    incrementCounter,
    updateStatus,
    setGauges,
    clear,
  };
}

/**
 * Serialize a diagnostic snapshot as safe, allowlisted JSON.
 * By default (`includeRedactedChatter: false`), any event marked `redactable: true`
 * (such as `no_wake_word` standby room chatter) has its `text` replaced with
 * `"[redacted N words]"`. Never includes secrets, tokens, or raw audio.
 */
export function buildDiagnosticJson(
  snapshot: VoiceDebugSnapshot,
  opts?: { includeRedactedChatter?: boolean },
): string {
  const includeRedactedChatter = Boolean(opts?.includeRedactedChatter);

  const sanitizedEvents = snapshot.events.map((ev) => {
    const out: Record<string, unknown> = {
      id: ev.id,
      ts: ev.ts,
      perfMs: ev.perfMs,
      kind: ev.kind,
      threadId: ev.threadId,
      code: ev.code,
      label: ev.label,
    };
    if (ev.turnId !== undefined) out.turnId = ev.turnId;
    if (ev.detail !== undefined) out.detail = ev.detail;
    if (ev.text !== undefined) {
      if (!includeRedactedChatter && ev.redactable) {
        const words = redactableWordCounts.get(ev) ?? countWords(ev.text);
        out.text = `[redacted ${words} words]`;
      } else {
        out.text = ev.text;
      }
    }
    if (ev.logprob !== undefined) out.logprob = ev.logprob;
    if (ev.latencyMs !== undefined) out.latencyMs = ev.latencyMs;
    if (ev.redactable !== undefined) out.redactable = ev.redactable;
    return out;
  });

  const payload = {
    schema: "voice-debug-v1",
    exportedAt: new Date().toISOString(),
    includeRedactedChatter,
    status: {
      mode: snapshot.mode,
      state: snapshot.state,
      peerStatus: snapshot.peerStatus,
      audioGate: snapshot.audioGate,
      ambientMode: snapshot.ambientMode,
      ambientWakePhrase: snapshot.ambientWakePhrase,
      ambientFollowUpUntil: snapshot.ambientFollowUpUntil,
      ambientPendingUpdates: snapshot.ambientPendingUpdates,
      idleSleepAt: snapshot.idleSleepAt,
      liveModel: snapshot.liveModel,
      liveVoice: snapshot.liveVoice,
      pausedAway: snapshot.pausedAway,
      voiceThreadId: snapshot.voiceThreadId,
      bargeWatchActive: snapshot.bargeWatchActive,
      bargeFloor: snapshot.bargeFloor,
      bargeThreshold: snapshot.bargeThreshold,
      vadThreshold: snapshot.vadThreshold,
    },
    counters: {
      standbyTranscribeCalls: snapshot.standbyTranscribeCalls,
      acceptedTurns: snapshot.acceptedTurns,
      droppedTurns: snapshot.droppedTurns,
      wakeMatches: snapshot.wakeMatches,
      toolCalls: snapshot.toolCalls,
    },
    events: sanitizedEvents,
  };

  return JSON.stringify(payload, null, 2);
}
