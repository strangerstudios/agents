import { test } from "node:test";
import assert from "node:assert/strict";
import { createProgressUpdater } from "../src/platforms/slack/progress-updater.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));

// Manual clock and timers so the tests are deterministic.
function fakeTime() {
  let now = 0;
  const timers = [];
  return {
    now: () => now,
    setTimer: (fn, ms) => { const t = { at: now + ms, fn }; timers.push(t); return t; },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    async advance(ms) {
      now += ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > now) break;
        timers.shift();
        next.fn();
        await tick();
        await tick();
      }
    },
  };
}

test("a burst of updates becomes at most one edit per interval, latest text wins", async () => {
  const time = fakeTime();
  const sent = [];
  const progress = createProgressUpdater({ send: async (t) => { sent.push(t); }, minIntervalMs: 1000, ...time });

  for (let i = 1; i <= 500; i += 1) progress.update(`step ${i}`);
  await time.advance(0);
  assert.deepEqual(sent, ["step 500"]);

  for (let i = 501; i <= 900; i += 1) progress.update(`step ${i}`);
  await time.advance(500);
  assert.equal(sent.length, 1, "no second edit inside the interval");
  await time.advance(500);
  assert.deepEqual(sent, ["step 500", "step 900"]);
});

test("a rejected (rate-limited) edit is swallowed and later updates still go out", async () => {
  const time = fakeTime();
  const sent = [];
  let fail = true;
  const progress = createProgressUpdater({
    send: async (t) => { if (fail) { fail = false; throw new Error("ratelimited"); } sent.push(t); },
    ...time,
  });
  progress.update("a");
  await time.advance(0);
  progress.update("b");
  await time.advance(1000);
  assert.deepEqual(sent, ["b"]);
});

test("close waits for the edit in flight and drops everything after it", async () => {
  const time = fakeTime();
  const sent = [];
  let release;
  const progress = createProgressUpdater({
    send: (t) => new Promise((resolve) => { release = () => { sent.push(t); resolve(); }; }),
    ...time,
  });
  progress.update("in flight");
  await time.advance(0);
  progress.update("queued");

  let closed = false;
  const closing = progress.close().then(() => { closed = true; });
  await tick();
  assert.equal(closed, false, "close waits for the in-flight edit");
  release();
  await closing;

  progress.update("late");
  await time.advance(5000);
  assert.deepEqual(sent, ["in flight"], "queued and late updates never land on the final reply");
});

test("settle drops queued text but keeps accepting updates", async () => {
  const time = fakeTime();
  const sent = [];
  const progress = createProgressUpdater({ send: async (t) => { sent.push(t); }, ...time });
  progress.update("first");
  await time.advance(0);
  progress.update("dropped");
  await progress.settle();
  await time.advance(2000);
  progress.update("after interim");
  await time.advance(0);
  assert.deepEqual(sent, ["first", "after interim"]);
});

test("a rate-limited edit waits for the retry-after Slack asked for", async () => {
  const time = fakeTime();
  const attempts = [];
  const progress = createProgressUpdater({
    send: async (t) => { attempts.push(t); if (attempts.length === 1) throw Object.assign(new Error("ratelimited"), { retryAfter: 30 }); },
    ...time,
  });
  progress.update("a");
  await time.advance(0);
  progress.update("b");
  await time.advance(29_000);
  assert.deepEqual(attempts, ["a"], "nothing is sent while rate limited");
  progress.update("c");
  await time.advance(1000);
  assert.deepEqual(attempts, ["a", "c"]);
});
