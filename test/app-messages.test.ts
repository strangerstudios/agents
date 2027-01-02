import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as AppMessagesModule from "../lib/sessions/app-messages";
import type * as DetectorModule from "../lib/orchestrator/unfiled-ask";
import type * as EventsModule from "../lib/orchestrator/events";
import type * as StoreModule from "../lib/orchestrator/store";
import type * as MarkersModule from "../lib/orchestrator/app-message-markers";

const dataDir = mkdtempSync(join(tmpdir(), "app-messages-test-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-app-messages-0123456789abcdef";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { appMessageOf, foldedReminderReplies, isDismissalReply }: typeof AppMessagesModule = await import("../lib/sessions/app-messages" + ".ts");
const { formatNudge, formatStopReason }: typeof DetectorModule = await import("../lib/orchestrator/unfiled-ask" + ".ts");
const { formatWakeDigest }: typeof EventsModule = await import("../lib/orchestrator/events" + ".ts");
const { buildResolutionPrompt, buildReopenPrompt }: typeof StoreModule = await import("../lib/orchestrator/store" + ".ts");
const { HANDBACK_INTRO, workerEventSummary }: typeof MarkersModule = await import("../lib/orchestrator/app-message-markers" + ".ts");
after(() => rmSync(dataDir, { recursive: true, force: true }));

const label = (text: string, role?: "user" | "system") => appMessageOf(text, role)?.label ?? null;
const nudge = formatNudge(["Ship it now or wait?"]);
const ev = (type: "worker_done" | "worker_blocked" | "worker_gone", title: string, detail?: string) => ({ type, summary: workerEventSummary(title, `w-${title.length}`, type, detail) });
const one = formatWakeDigest([ev("worker_done", "Fix login", "tests pass")], "t1");
const blocked = formatWakeDigest([ev("worker_blocked", "Deploy", "needs a key")], "t1");
const gone = formatWakeDigest([ev("worker_gone", "Deploy")], "t1");
const many = formatWakeDigest([ev("worker_done", "A"), ev("worker_gone", "Bb")], "t1");
const handback = `${HANDBACK_INTRO}\nOpen cards: 2\n\nWorkers:\n- a (working)`;

test("unfiled-ask reminders fold, as a prompt or a Stop hook reason", () => {
  assert.equal(label(nudge), "Reminder: unfiled question");
  assert.equal(label(formatNudge(["Pick A or B?"], "session")), "Reminder: unfiled question");
  assert.equal(label(`Stop hook: ${formatStopReason(["Go?"])}`, "system"), "Reminder: unfiled question");
  assert.equal(label(`Stop hook feedback:\n${formatStopReason(["Go?"], "session")}`, "system"), "Reminder: unfiled question");
});

test("worker digests fold, alone or with a hand-back and a nudge", () => {
  // A hand-back digest with its own blank lines and a look-alike line that isn't a digest.
  assert.equal(label(`${handback}\n\n[Worker update] typed in the digest\n\n${nudge}`), "Context hand-back · Reminder: unfiled question");
  assert.equal(label(one), "Worker update");
  assert.equal(label(gone), "Worker update");
  assert.equal(label(many), "Worker updates (2)");
  assert.equal(label(`${many}\n\n${nudge}`), "Worker updates (2) · Reminder: unfiled question");
  assert.equal(label(handback), "Context hand-back");
  assert.equal(label(`${handback}\n\n${one}`), "Context hand-back · Worker update");
  assert.equal(label(`${handback}\n\n${one}\n\n${nudge}`), "Context hand-back · Worker update · Reminder: unfiled question");
  assert.deepEqual(appMessageOf(`${one}\n\n${nudge}`)?.kinds, ["worker_update", "unfiled_ask"]);
});

test("a blocked worker's digest reads Worker blocked, alone, in a batch, and in a combined row", () => {
  assert.equal(label(blocked), "Worker blocked");
  assert.equal(label(formatWakeDigest([ev("worker_blocked", "Deploy")], "t1")), "Worker blocked");
  assert.equal(label(formatWakeDigest([ev("worker_done", "A"), ev("worker_blocked", "Bb", "which DB?"), ev("worker_gone", "Ccc")], "t1")), "Worker blocked (1 of 3 updates)");
  assert.equal(label(formatWakeDigest([ev("worker_blocked", "A"), ev("worker_blocked", "Bb")], "t1")), "Workers blocked (2 of 2 updates)");
  assert.equal(label(`${handback}\n\n${blocked}\n\n${nudge}`), "Context hand-back · Worker blocked · Reminder: unfiled question");
  assert.equal(label(`${blocked}\n\n${nudge}`), "Worker blocked · Reminder: unfiled question");
  // A finished worker whose title merely says "blocked" stays an update.
  assert.equal(label(formatWakeDigest([ev("worker_done", "Fix blocked login")], "t1")), "Worker update");
});

test("card pings fold, whether or not a person's tap gave them a sender", () => {
  assert.equal(label(buildResolutionPrompt(3, "Ship it", null)), "Card #3 resolved");
  assert.equal(label(buildResolutionPrompt(12, "Ship it", "after lunch", { workerThreadId: "w1", nested: true })), "Card #12 resolved");
  assert.equal(label(buildResolutionPrompt(4, "Done", null, null, { title: "Rotate the key" })), "Card #4 done");
  // The transcript moves a "[From <name>]" tag into the item's `from`.
  assert.equal(appMessageOf(buildResolutionPrompt(5, "B", null), "user", "Alex Rivera")?.label, "Card #5 resolved");
  assert.equal(label(buildReopenPrompt(7, "Ship it")), "Card #7 reopened");
  assert.equal(label(buildReopenPrompt(8, null)), "Card #8 reopened");
});

test("messages a person typed never fold", () => {
  for (const text of [
    "",
    "hello",
    "[Worker update] how's it going?",
    "[Worker update] did the deploy finish",
    "[Worker updates: 2] anything new?",
    "[Decision #3 resolved] I picked B",
    "[Decision #3 done] thanks",
    "Re: Decision #3 go with B",
    "[Unfiled ask] why did you nudge me?",
    "[Compaction hand-back] what is this?",
    `please look at this:\n${one}`,
    ` ${one}`,
    `${one}\n\nAlso, can you check the logs?`,
    `${buildResolutionPrompt(3, "B", null)}\nand one more thing`,
    `[From Alex] ${buildResolutionPrompt(3, "B", null)}`,
  ]) assert.equal(appMessageOf(text), null, JSON.stringify(text));
  // Wakes are sent with no sender: one with a sender is a person who pasted it.
  for (const text of [nudge, one, many, handback, `${one}\n\n${nudge}`]) assert.equal(appMessageOf(text, "user", "Alex Rivera"), null, JSON.stringify(text));
  assert.equal(appMessageOf(nudge, "system"), null);
  assert.equal(appMessageOf("Stop hook: some other hook said no", "system"), null);
  assert.equal(appMessageOf("Conversation compacted", "system"), null);
});

test("a dismissal folds into a reminder-only wake once the turn is over; anything else stays a bubble", () => {
  const stop = formatStopReason(["Ship it now or wait?"]);
  const short = "Rhetorical: it was a status note, not a question, and nothing is waiting on the user.";
  const turn = (prompt: string, role: "user" | "system", ...rest: Array<{ role: string; text: string }>) => [{ role, text: prompt }, ...rest];
  const a = (text: string) => ({ role: "assistant", text });
  const tool = { role: "tool", text: "" };
  const done = { finished: true };
  // Platform nudge and Stop hook feedback both fold a dismissal.
  assert.deepEqual([...foldedReminderReplies(turn(nudge, "user", a(short)), done)], [[0, 1]]);
  assert.deepEqual([...foldedReminderReplies(turn(`Stop hook feedback: ${stop}`, "system", a(short)), done)], [[0, 1]]);
  // A reply that ends the list folds only when the turn has finished; a later prompt proves it has.
  assert.equal(foldedReminderReplies(turn(nudge, "user", a(short)), { finished: false }).size, 0);
  assert.deepEqual([...foldedReminderReplies([...turn(nudge, "user", a(short)), { role: "user", text: "ok" }, a("Sure.")], { finished: false })], [[0, 1]]);
  // A tool call (a filed card, a lookup), a second message, or no reply: nothing folds.
  assert.equal(foldedReminderReplies(turn(nudge, "user", tool, a(short)), done).size, 0);
  assert.equal(foldedReminderReplies(turn(nudge, "user", a(short), tool), done).size, 0);
  assert.equal(foldedReminderReplies(turn(nudge, "user", a(short), a("More.")), done).size, 0);
  assert.equal(foldedReminderReplies(turn(nudge, "user"), done).size, 0);
  // A wake that also carries a worker update or a hand-back gets a real reply: never folded.
  for (const wake of [`${one}\n\n${nudge}`, `${blocked}\n\n${nudge}`, `${handback}\n\n${nudge}`, `${handback}\n\n${one}\n\n${nudge}`]) {
    assert.equal(foldedReminderReplies(turn(wake, "user", a(short)), done).size, 0, wake);
    assert.equal(foldedReminderReplies(turn(wake, "user", a("Login fix is in; I'll review the PR next.")), done).size, 0, wake);
  }
  // Other app messages and typed messages never absorb a reply.
  assert.equal(foldedReminderReplies(turn(one, "user", a(short)), done).size, 0);
  assert.equal(foldedReminderReplies([{ role: "user", text: "hello", from: null }, a(short)], done).size, 0);
  assert.equal(foldedReminderReplies([{ role: "user", text: nudge, from: "Alex Rivera" }, a(short)], done).size, 0);
});

test("only a one-line dismissal is foldable: no question, no structure, no ask, not a real answer", () => {
  for (const t of [
    "Rhetorical.",
    "It was rhetorical. No card needed.",
    "That line was an FYI, not an ask: the shared-storage issue is a known item to fix before the bridge opens to members, and nothing is waiting on you for it.",
    "Rhetorical: nothing new to file. That line was a pointer to cards #36, #37 and #38, which are already in the Decisions panel.",
    "No card needed; that was a status line.",
    "No decision required, nothing is waiting on the user.",
  ]) assert.equal(isDismissalReply(t), true, t);
  for (const t of [
    "",
    "Good catch, filing the decision card now.",
    "Not rhetorical \u2014 should I deploy personal now?",
    "Can't file card (401); please reply go/no-go here.",
    "Wasn't rhetorical; filing it now.",
    "That was a real to-do for you, not a rhetorical line, so here it is as an action card:",
    "Rhetorical, but want me to restart personal too?",
    "Rhetorical. Say go and I'll deploy it.",
    "Rhetorical. Really. Three sentences.",
    "Rhetorical.\n\nSecond paragraph.",
    "Rhetorical:\n```decision\n{}\n```",
    "- rhetorical\n- no card",
    "No card API is back yet.",
    "No decision endpoint answered, so I stopped.",
    `Rhetorical. ${"x".repeat(300)}`,
  ]) assert.equal(isDismissalReply(t), false, JSON.stringify(t));
});

test("a lone ```decision-none answer folds under its reminder", () => {
  const stop = `Stop hook feedback: ${formatStopReason(["Neither of those?"])}`;
  const fence = "```decision-none\nBoth were rhetorical.\n```";
  const done = { finished: true };
  assert.equal(isDismissalReply(fence), true);
  assert.equal(isDismissalReply("```decision-none\n```"), true);
  assert.equal(isDismissalReply(`Neither of those needs a card.\n${fence}`), false);
  assert.deepEqual([...foldedReminderReplies([{ role: "user", text: nudge }, { role: "assistant", text: fence }], done)], [[0, 1]]);
  assert.deepEqual([...foldedReminderReplies([{ role: "system", text: stop }, { role: "assistant", text: fence }], done)], [[0, 1]]);
});
