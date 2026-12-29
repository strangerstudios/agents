import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildDiagnosticJson,
  createVoiceDebugBus,
  MAX_VOICE_DEBUG_EVENTS,
  MAX_VOICE_DEBUG_TEXT_CHARS,
} from "../lib/voice-debug.ts";

test("VoiceDebugBus enforces 150-event ring buffer cap and monotonic event IDs", () => {
  const bus = createVoiceDebugBus();
  for (let i = 1; i <= MAX_VOICE_DEBUG_EVENTS + 35; i++) {
    bus.emit({
      kind: "lifecycle",
      code: "tick",
      label: `Event ${i}`,
    });
  }
  const snap = bus.getSnapshot();
  assert.equal(snap.events.length, MAX_VOICE_DEBUG_EVENTS);
  assert.equal(snap.events[0].id, 36);
  assert.equal(snap.events[0].label, "Event 36");
  assert.equal(snap.events[snap.events.length - 1].id, MAX_VOICE_DEBUG_EVENTS + 35);
});

test("VoiceDebugBus maintains strict snapshot reference stability and unsubscribe behavior", () => {
  const bus = createVoiceDebugBus();
  let calls = 0;
  const unsub = bus.subscribe(() => {
    calls += 1;
  });

  const s0 = bus.getSnapshot();
  // Repeated identical updateStatus and clear on empty bus must NOT change ref or notify.
  bus.updateStatus({ mode: "dictate", state: "idle", peerStatus: "off" });
  bus.clear();
  assert.equal(bus.getSnapshot(), s0);
  assert.equal(calls, 0);

  // Real status change notifies and produces a new snapshot reference.
  bus.updateStatus({ mode: "live", peerStatus: "standby" });
  const s1 = bus.getSnapshot();
  assert.notEqual(s1, s0);
  assert.equal(s1.mode, "live");
  assert.equal(s1.peerStatus, "standby");
  assert.equal(calls, 1);

  // Identical status update again stays stable.
  bus.updateStatus({ mode: "live", peerStatus: "standby" });
  assert.equal(bus.getSnapshot(), s1);
  assert.equal(calls, 1);

  // Emit produces new snapshot ref.
  bus.emit({ kind: "verdict", code: "accepted", label: "Accepted", counters: { acceptedTurns: 1 } });
  const s2 = bus.getSnapshot();
  assert.notEqual(s2, s1);
  assert.equal(s2.acceptedTurns, 1);
  assert.equal(calls, 2);

  // Unsubscribe stops further notifications.
  unsub();
  bus.emit({ kind: "lifecycle", code: "ping", label: "Ping" });
  assert.equal(calls, 2);

  // Clear empties events and counters while keeping live status intact.
  bus.clear();
  const s3 = bus.getSnapshot();
  assert.equal(s3.events.length, 0);
  assert.equal(s3.acceptedTurns, 0);
  assert.equal(s3.mode, "live");
  assert.equal(s3.peerStatus, "standby");
});

test("VoiceDebugBus mutable gauges never notify subscribers or change snapshot reference", () => {
  const bus = createVoiceDebugBus();
  let calls = 0;
  bus.subscribe(() => {
    calls += 1;
  });
  const s0 = bus.getSnapshot();

  bus.setGauges({
    micRms: 0.045,
    vadEffectiveRms: 0.062,
    vadThreshold: 0.032,
    outputRms: 0.011,
    bargeFloor: 0.008,
    bargeThreshold: 0.02,
    bargeWatchActive: true,
  });

  assert.equal(calls, 0);
  assert.equal(bus.getSnapshot(), s0);
  assert.equal(bus.gauges.micRms, 0.045);
  assert.equal(bus.gauges.vadEffectiveRms, 0.062);
  assert.equal(bus.gauges.vadThreshold, 0.032);
  assert.equal(bus.gauges.outputRms, 0.011);
  assert.equal(bus.gauges.bargeFloor, 0.008);
  assert.equal(bus.gauges.bargeThreshold, 0.02);
  assert.equal(bus.gauges.bargeWatchActive, true);
  assert.ok(bus.gauges.updatedAtPerfMs > 0);
});

test("VoiceDebugBus caps transcript text at 80 chars, strips disallowed fields, and redacts no_wake_word chatter by default", () => {
  const bus = createVoiceDebugBus();
  const longChatter =
    "hey teammates push mid right now and watch out for the sniper on the balcony behind the crate";
  assert.ok(longChatter.length > MAX_VOICE_DEBUG_TEXT_CHARS);

  // Pass extra disallowed properties via cast to ensure strict allowlisting.
  const noisyInput = {
    kind: "verdict" as const,
    code: "no_wake_word",
    label: "No wake word",
    text: longChatter,
    redactable: true,
    counters: { droppedTurns: 1 },
    token: "sk-secret-token-never-log",
    instructions: "secret system prompt",
    rawAudio: new Uint8Array([1, 2, 3, 4]),
    rawEvent: { type: "session.update", secret: "boom" },
  };
  const ev = bus.emit(noisyInput);
  assert.ok(ev.text !== undefined && ev.text.length <= MAX_VOICE_DEBUG_TEXT_CHARS);
  assert.ok(ev.text!.endsWith("…"));
  assert.equal("token" in ev, false);
  assert.equal("instructions" in ev, false);
  assert.equal("rawAudio" in ev, false);
  assert.equal("rawEvent" in ev, false);

  bus.emit({
    kind: "verdict",
    code: "accepted",
    label: "Turn accepted",
    text: "Flint check the build",
    logprob: -0.22,
    latencyMs: 310,
    counters: { acceptedTurns: 1, wakeMatches: 1 },
  });

  // Default diagnostic JSON redacts redactable events with accurate pre-truncation word count (18 words).
  const redactedStr = buildDiagnosticJson(bus.getSnapshot());
  assert.equal(redactedStr.includes("sk-secret-token"), false);
  assert.equal(redactedStr.includes("secret system prompt"), false);
  assert.equal(redactedStr.includes("sniper"), false);
  const redacted = JSON.parse(redactedStr) as {
    includeRedactedChatter: boolean;
    events: Array<Record<string, unknown>>;
    counters: Record<string, number>;
  };
  assert.equal(redacted.includeRedactedChatter, false);
  assert.equal(redacted.events[0].text, "[redacted 18 words]");
  assert.equal(redacted.events[1].text, "Flint check the build");
  assert.equal(redacted.events[1].logprob, -0.22);
  assert.equal(redacted.events[1].latencyMs, 310);
  assert.equal(redacted.counters.acceptedTurns, 1);
  assert.equal(redacted.counters.droppedTurns, 1);
  assert.equal(redacted.counters.wakeMatches, 1);

  // Opt-in diagnostic JSON preserves capped chatter text.
  const unredacted = JSON.parse(
    buildDiagnosticJson(bus.getSnapshot(), { includeRedactedChatter: true }),
  ) as {
    includeRedactedChatter: boolean;
    events: Array<Record<string, unknown>>;
  };
  assert.equal(unredacted.includeRedactedChatter, true);
  assert.equal(unredacted.events[0].text, ev.text);
  assert.ok(String(unredacted.events[0].text).startsWith("hey teammates push mid"));
});
