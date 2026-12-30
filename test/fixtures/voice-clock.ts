import type { TestContext } from "node:test";

export type ActFn = (callback: () => Promise<void> | void) => Promise<void>;

const DEFAULT_START_EPOCH_MS = 1_700_000_000_000;

// Enable Node's virtual clock for setTimeout/setInterval/Date while leaving setImmediate real for React 19 act().
export function enableVoiceClock(t: TestContext, now = DEFAULT_START_EPOCH_MS): () => void {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now });
  let active = true;
  const reset = () => {
    if (!active) return;
    active = false;
    t.mock.timers.reset();
  };
  t.after(reset);
  return reset;
}

// Drain React act() renders and microtasks via real setImmediate so flushing never deadlocks on mocked setTimeout.
export async function flushVoiceTicks(act: ActFn, count = 5): Promise<void> {
  for (let i = 0; i < count; i++) {
    await act(async () => {
      await new Promise<void>((r) => setImmediate(r));
    });
  }
}

// Step mocked timers in stepMs chunks with real setImmediate drains so Date.now() advances on every 60ms VAD tick.
export async function advanceClock(
  t: TestContext,
  act: ActFn,
  totalMs: number,
  stepMs = 60,
): Promise<void> {
  if (stepMs <= 0) throw new RangeError(`stepMs must be > 0, got ${stepMs}`);
  let remaining = totalMs;
  while (remaining > 0) {
    const chunk = Math.min(stepMs, remaining);
    await act(async () => {
      t.mock.timers.tick(chunk);
      await new Promise<void>((r) => setImmediate(r));
    });
    remaining -= chunk;
  }
}
