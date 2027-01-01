import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("../scripts/test-ts-loader.mjs", import.meta.url);
const { createTailRunner, filterWaitingPendingSends, hasSessionTranscriptStarted, mergeTranscriptTail, isPendingSendWaiting, rebaseAfterReset, rebaseOnReset, rebasePendingSends, shouldClearPendingStart } = await import("../lib/sessions/pending-sends" + ".ts");

const u = (text: string) => ({ role: "user", text });

test("a /clear echoed by the fresh log clears its pending bubble", () => {
  // Sent as the 6th turn of the old log; the new log starts with the /clear command.
  const out = rebasePendingSends([{ id: "a", text: "/clear", need: 6 }], [u("/clear")]);
  assert.deepEqual(out, []);
});

test("a send after /clear that hasn't landed waits for the turn after /clear", () => {
  const out = rebasePendingSends(
    [{ id: "a", text: "/clear", need: 6 }, { id: "b", text: "hello", need: 7 }],
    [u("/clear"), { role: "system", text: "cleared" }],
  );
  assert.deepEqual(out, [{ id: "b", text: "hello", need: 2 }]);
});

test("bash-mode sends match the logged form", () => {
  assert.deepEqual(rebasePendingSends([{ id: "a", text: "!ls -la", need: 9 }], [u("! ls -la")]), []);
});

test("repeated text matches in order, one turn each", () => {
  const out = rebasePendingSends(
    [{ id: "a", text: "go", need: 3 }, { id: "b", text: "go", need: 4 }],
    [u("go")],
  );
  assert.deepEqual(out, [{ id: "b", text: "go", need: 2 }]);
});

test("a repeated steer stays pending until a new user turn repeats it", () => {
  const prev = [{ id: "old", role: "user", text: "yes" }];
  const pending = [{ id: "p", text: "yes", need: 2 }];
  const still = rebaseAfterReset(pending, prev, [...prev, { id: "a", role: "assistant", text: "on it" }]);
  assert.deepEqual(still, [{ id: "p", text: "yes", need: 2 }]);
  const landed = rebaseAfterReset(pending, prev, [...prev, { id: "n", role: "user", text: "yes" }]);
  assert.deepEqual(landed, []);
});

test("a new log matches text even when ids collide; a rewrite does not", () => {
  const prev = [{ id: "u:1", role: "user", text: "yes" }];
  const pending = [{ id: "p", text: "yes", need: 4 }];
  const next = [{ id: "u:1", role: "user", text: "yes" }];
  assert.deepEqual(rebaseOnReset(pending, prev, next, "rewrite"), [{ id: "p", text: "yes", need: 2 }]);
  assert.deepEqual(rebaseOnReset(pending, prev, next, "file"), []);
});

test("a fresh tail puts steered messages back in front of a reply that arrived first", () => {
  const prev = [
    { id: "old", role: "user", text: "earlier" },
    { id: "a", role: "assistant", text: "reply" },
    { id: "u", role: "user", text: "steer" },
  ];
  const tail = [
    { id: "u", role: "user", text: "steer" },
    { id: "t", role: "tool", text: "" },
    { id: "a", role: "assistant", text: "reply" },
  ];
  assert.deepEqual(mergeTranscriptTail(prev, tail).map((i) => i.id), ["old", "u", "t", "a"]);
});

test("hasSessionTranscriptStarted detects progress even when the first user prompt aged out of the tail window", () => {
  assert.equal(hasSessionTranscriptStarted([]), false);
  assert.equal(hasSessionTranscriptStarted([{ role: "system" }]), false);
  assert.equal(hasSessionTranscriptStarted([{ role: "user" }]), true);
  // Long first turn (>60 tool/assistant items): tail has no user items, but has tool/assistant items and beforeCursor.
  assert.equal(hasSessionTranscriptStarted([{ role: "tool" }, { role: "assistant" }], null), true);
  assert.equal(hasSessionTranscriptStarted([], "abc12345.1024"), true);
});

test("shouldClearPendingStart retires stale starts once a reply lands or the session ends", () => {
  assert.equal(shouldClearPendingStart(null, { lastReplyAt: "2026-11-27 16:50:00.000" }), false);
  assert.equal(shouldClearPendingStart({ starting: true }, { lastReplyAt: "2026-11-27 16:50:00.000", harness: "agy", sessionOpen: false }), false);
  assert.equal(shouldClearPendingStart({ starting: false }, { lastReplyAt: null, harness: "agy", sessionOpen: true }), false);
  assert.equal(shouldClearPendingStart({ starting: false }, { lastReplyAt: "2026-11-27 16:50:00.000", harness: "agy", sessionOpen: true }), true);
  assert.equal(shouldClearPendingStart({ starting: false }, { lastReplyAt: null, harness: "claude", sessionOpen: false }), true);
});

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

test("createTailRunner queues overlapping normal polls and runs one follow-up after completion", async () => {
  const runner = createTailRunner({ timeoutMs: 0 });
  const first = deferred();
  const followUpDone = deferred();
  const events: string[] = [];

  const p1 = runner.run(async ({ signal, isCurrent }) => {
    events.push("start-1");
    await first.promise;
    assert.equal(signal.aborted, false);
    assert.equal(isCurrent(), true);
    events.push("end-1");
  });

  // Two overlapping polls while #1 is in flight coalesce into a single follow-up without aborting #1.
  await runner.run(async () => { events.push("run-2-dropped"); });
  await runner.run(async ({ isCurrent }) => {
    events.push("start-3");
    assert.equal(isCurrent(), true);
    followUpDone.resolve();
  });

  assert.deepEqual(events, ["start-1"]);
  first.resolve();
  await p1;
  await followUpDone.promise;
  assert.deepEqual(events, ["start-1", "end-1", "start-3"]);
});

test("createTailRunner lets a priority (heal) read preempt an in-flight normal read", async () => {
  const runner = createTailRunner({ timeoutMs: 0 });
  const firstDone = deferred();
  let firstAborted = false;
  let firstCurrentAfter = true;

  const p1 = runner.run(async ({ signal, isCurrent }) => {
    signal.addEventListener("abort", () => { firstAborted = true; firstDone.resolve(); });
    await firstDone.promise;
    firstCurrentAfter = isCurrent();
  });

  let healRan = false;
  await runner.run(async ({ signal, isCurrent }) => {
    assert.equal(signal.aborted, false);
    assert.equal(isCurrent(), true);
    healRan = true;
  }, { priority: true });

  await p1;
  assert.equal(firstAborted, true);
  assert.equal(firstCurrentAfter, false);
  assert.equal(healRan, true);
});

test("createTailRunner requeue() runs a follow-up after the active slot releases", async () => {
  const runner = createTailRunner({ timeoutMs: 0 });
  const secondDone = deferred();
  let calls = 0;

  await runner.run(async ({ requeue }) => {
    calls += 1;
    if (calls === 1) { requeue(); return; }
    secondDone.resolve();
  });

  await secondDone.promise;
  assert.equal(calls, 2);
});

test("createTailRunner cancel() aborts the in-flight load and drops queued follow-ups", async () => {
  const runner = createTailRunner({ timeoutMs: 0 });
  const gate = deferred();
  let aborted = false;
  let currentAfterCancel = true;
  let followUpRan = false;

  const p1 = runner.run(async ({ signal, isCurrent }) => {
    signal.addEventListener("abort", () => { aborted = true; gate.resolve(); });
    await gate.promise;
    currentAfterCancel = isCurrent();
  });

  await runner.run(async () => { followUpRan = true; });
  runner.cancel();
  await p1;
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(aborted, true);
  assert.equal(currentAfterCancel, false);
  assert.equal(followUpRan, false);
  assert.equal(runner.isActive(), false);
});

test("createTailRunner preempts a stale in-flight load past timeoutMs", async () => {
  let clock = 1000;
  const runner = createTailRunner({ timeoutMs: 12_000, now: () => clock });
  const gate = deferred();
  let firstAborted = false;

  const p1 = runner.run(async ({ signal }) => {
    signal.addEventListener("abort", () => { firstAborted = true; gate.resolve(); });
    await gate.promise;
  });

  // Simulate clock jump across tab sleep before setTimeout fires.
  clock += 15_000;
  let secondRan = false;
  await runner.run(async ({ isCurrent }) => {
    assert.equal(isCurrent(), true);
    secondRan = true;
  });

  await p1;
  assert.equal(firstAborted, true);
  assert.equal(secondRan, true);
});

test("a send the old log already showed stays gone after a reset", () => {
  // Delivered as the 2nd user turn; the log is then rewritten or moved to a new file.
  const prev = [
    { id: "u:1", role: "user", text: "first" },
    { id: "a:1", role: "assistant", text: "ok" },
    { id: "u:2", role: "user", text: "do a wide search" },
    { id: "a:2", role: "assistant", text: "found it" },
  ];
  const pending = [{ id: "p", text: "do a wide search [1 file attached]", need: 2 }];
  const next = [...prev, { id: "a:3", role: "assistant", text: "more" }];
  assert.deepEqual(rebaseOnReset(pending, prev, next, "rewrite"), []);
  assert.deepEqual(rebaseOnReset(pending, prev, next, "file"), []);
});

test("a send with files matches its logged turn without the attached label", () => {
  assert.deepEqual(rebasePendingSends([{ id: "a", text: "look at this [2 files attached]", need: 5 }], [u("look at this")]), []);
});

test("older history merged in by a heal doesn't retire a send that hasn't landed", () => {
  const shown = [{ id: "u9", role: "user" }, { id: "t9", role: "tool" }];
  const p = { id: "p", text: "testing", need: 2, after: "t9", ahead: 0 };
  assert.equal(isPendingSendWaiting(p, shown), true);
  // A heal puts 5 older user turns in front: the old count would call it delivered.
  const healed = [...[1, 2, 3, 4, 5].map((n) => ({ id: `old${n}`, role: "user" })), ...shown, { id: "t10", role: "tool" }];
  assert.equal(isPendingSendWaiting(p, healed), true);
  assert.equal(isPendingSendWaiting(p, [...healed, { id: "u10", role: "user" }]), false);
});

test("a second quick send waits for its own turn after the first", () => {
  const items = [{ id: "a1", role: "assistant" }];
  const first = { id: "p1", text: "one", need: 1, after: "a1", ahead: 0 };
  const second = { id: "p2", text: "two", need: 2, after: "a1", ahead: 1 };
  const landed = [...items, { id: "u1", role: "user" }];
  assert.equal(isPendingSendWaiting(first, landed), false);
  assert.equal(isPendingSendWaiting(second, landed), true);
  assert.equal(isPendingSendWaiting(second, [...landed, { id: "u2", role: "user" }]), false);
});

test("a send with no anchor row on screen falls back to the turn count", () => {
  const p = { id: "p", text: "x", need: 3, after: "gone", ahead: 0 };
  assert.equal(isPendingSendWaiting(p, [{ id: "u1", role: "user" }, { id: "u2", role: "user" }]), true);
  assert.equal(isPendingSendWaiting(p, [{ id: "u1", role: "user" }, { id: "u2", role: "user" }, { id: "u3", role: "user" }]), false);
});

test("a reset re-counts anchored sends from the new log", () => {
  const prev = [{ id: "a", role: "assistant", text: "hi" }];
  const out = rebaseOnReset([{ id: "p", text: "later", need: 1, after: "a", ahead: 0 }], prev, [{ id: "n", role: "assistant", text: "fresh" }], "file");
  assert.deepEqual(out, [{ id: "p", text: "later", need: 1 }]);
});

test("filterWaitingPendingSends retires 5 coalesced sends landed in 1 untagged user row", () => {
  const items = [
    { id: "a0", role: "assistant", text: "ready" },
    {
      id: "u1",
      role: "user",
      text: [
        "first message",
        "[From Alex Parker] second message",
        "[From Alex Parker] third message",
        "[From Alex Parker] fourth message",
        "[From Alex Parker] fifth message",
      ].join("\n"),
    },
  ];
  const pending = ["first message", "second message", "third message", "fourth message", "fifth message"].map((text, i) => ({
    id: `p${i + 1}`,
    text,
    need: i + 1,
    after: "a0",
    ahead: i,
  }));
  assert.deepEqual(filterWaitingPendingSends(pending, items), []);
});

test("filterWaitingPendingSends retires duplicate sends one turn per match and avoids substring matches", () => {
  const items = [
    { id: "a0", role: "assistant", text: "ready" },
    { id: "u1", role: "user", text: "yes" },
  ];
  const dupPending = [
    { id: "p1", text: "yes", need: 1, after: "a0", ahead: 0 },
    { id: "p2", text: "yes", need: 2, after: "a0", ahead: 1 },
  ];
  assert.deepEqual(filterWaitingPendingSends(dupPending, items).map((p: { id: string }) => p.id), ["p2"]);
  assert.deepEqual(filterWaitingPendingSends(dupPending, [items[0], { id: "u1", role: "user", text: "yes\nyes" }]), []);

  const subItems = [
    { id: "a0", role: "assistant", text: "ready" },
    { id: "u1", role: "user", text: "already done" },
    { id: "u2", role: "user", text: "unrelated" },
  ];
  // First send "a" didn't match "already done", and fell back to row count: 2 user rows after a0 -> wait vs 1.
  const subPending = [
    { id: "p1", text: "a", need: 1, after: "a0", ahead: 0 },
    { id: "p2", text: "a", need: 2, after: "a0", ahead: 1 },
    { id: "p3", text: "a", need: 3, after: "a0", ahead: 2 },
  ];
  assert.deepEqual(filterWaitingPendingSends(subPending, subItems).map((p: { id: string }) => p.id), ["p3"]);
  // With only 1 row ("already done") and ahead: 1 (2 turns needed), "a" must stay waiting (no substring match).
  assert.deepEqual(
    filterWaitingPendingSends([{ id: "p2", text: "a", need: 2, after: "a0", ahead: 1 }], subItems.slice(0, 2)).map((p: { id: string }) => p.id),
    ["p2"],
  );
});

test("filterWaitingPendingSends retires a files-only send coalesced with a text send", () => {
  const items = [
    { id: "a0", role: "assistant", text: "ready" },
    { id: "u1", role: "user", text: "[Uploaded screenshot.png]\nplease check it" },
  ];
  const pending = [
    { id: "p1", text: "[1 file attached]", need: 1, after: "a0", ahead: 0 },
    { id: "p2", text: "please check it", need: 2, after: "a0", ahead: 1 },
  ];
  assert.deepEqual(filterWaitingPendingSends(pending, items), []);
});

test("rebaseOnReset, rebasePendingSends, and rebaseAfterReset handle coalesced user rows", () => {
  const coalesced = [{ id: "u1", role: "user", text: "one\n[From Alex] two" }];
  assert.deepEqual(
    rebasePendingSends(
      [{ id: "p1", text: "one", need: 1 }, { id: "p2", text: "two", need: 2 }, { id: "p3", text: "three", need: 3 }],
      coalesced,
    ),
    [{ id: "p3", text: "three", need: 2 }],
  );

  const prev = [{ id: "u0", role: "user", text: "earlier" }];
  assert.deepEqual(
    rebaseAfterReset(
      [{ id: "p1", text: "one", need: 2 }, { id: "p2", text: "two", need: 3 }],
      prev,
      [...prev, ...coalesced],
    ),
    [],
  );

  const prevCoalesced = [
    { id: "a0", role: "assistant", text: "ok" },
    { id: "u1", role: "user", text: "alpha\nbeta" },
  ];
  const pending = [
    { id: "p1", text: "alpha", need: 1, after: "a0", ahead: 0 },
    { id: "p2", text: "beta", need: 2, after: "a0", ahead: 1 },
  ];
  assert.deepEqual(rebaseOnReset(pending, prevCoalesced, [...prevCoalesced, { id: "a1", role: "assistant", text: "done" }], "rewrite"), []);
  assert.deepEqual(rebaseOnReset(pending, prevCoalesced, [{ id: "n1", role: "assistant", text: "fresh" }], "file"), []);
});

test("filterWaitingPendingSends retires a delivered send when its anchor scrolled past a 300-row window", () => {
  const sentAt = Date.parse("2027-01-01T12:00:10.400Z");
  const pending = [{ id: "p1", text: "please check the logs", need: 4, after: "t59", ahead: 0, sentAt }];
  // Simulate a 300-row reload tail where anchor t59 fell off the front and only the delivered steer is a user row.
  const window300: Array<{ id: string; role: string; text: string; ts?: string | null }> = [];
  for (let i = 0; i < 299; i++) {
    window300.push({ id: `tool-${i}`, role: "tool", text: "", ts: "2027-01-01T12:00:11.000Z" });
  }
  // Whole-second timestamp rounding (10.000Z vs 10.400Z sentAt) is within the 5s tolerance.
  window300.push({ id: "u-delivered", role: "user", text: "please check the logs", ts: "2027-01-01T12:00:10Z" });
  assert.deepEqual(filterWaitingPendingSends(pending, window300), []);
});

test("filterWaitingPendingSends ignores repeated text before sentAt or without ts when anchor is missing", () => {
  const sentAt = Date.parse("2027-01-01T12:05:00.000Z");
  const pending = [{ id: "p-yes", text: "yes", need: 4, after: "t59", ahead: 0, sentAt }];

  // Older identical text before sentAt must NOT falsely retire the pending send.
  const olderOnly = [
    { id: "u-old", role: "user", text: "yes", ts: "2027-01-01T12:04:00.000Z" },
    { id: "u-nots", role: "user", text: "yes", ts: null },
  ];
  assert.deepEqual(filterWaitingPendingSends(pending, olderOnly).map((p: { id: string }) => p.id), ["p-yes"]);

  // Duplicate sends match sequentially one-for-one against post-sentAt rows.
  const dupPending = [
    { id: "p1", text: "yes", need: 4, after: "t59", ahead: 0, sentAt },
    { id: "p2", text: "yes", need: 5, after: "t59", ahead: 1, sentAt },
  ];
  const oneLanded = [
    ...olderOnly,
    { id: "u-new", role: "user", text: "yes", ts: "2027-01-01T12:05:02.000Z" },
  ];
  assert.deepEqual(filterWaitingPendingSends(dupPending, oneLanded).map((p: { id: string }) => p.id), ["p2"]);
});
