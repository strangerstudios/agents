import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as DbModule from "../lib/db";
import type * as DetectorModule from "../lib/orchestrator/unfiled-ask";
import type * as NudgesModule from "../lib/orchestrator/nudges";
import type * as EventsModule from "../lib/orchestrator/events";
import type * as StoreModule from "../lib/orchestrator/store";

const dataDir = mkdtempSync(join(tmpdir(), "unfiled-ask-test-"));
process.env.DATA_DIR = dataDir;
process.env.AGY_SESSIONS_DIR = join(dataDir, "agy");
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-unfiled-ask-0123456789abcdef";
process.env.STRANGER_AGENTS_FEATURES = "orchestrator";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { getDb, createThread }: typeof DbModule = await import("../lib/db" + ".ts");
const { findUnfiledAsks, evaluateOrchestratorTurn, formatNudge, isActionAsk, NUDGE_MARKER, DISMISS_HINT, dismissalReasons, isDismissalOnly, stripDismissals, formatStopReason }: typeof DetectorModule = await import("../lib/orchestrator/unfiled-ask" + ".ts");
const nudges: typeof NudgesModule = await import("../lib/orchestrator/nudges" + ".ts");
const events: typeof EventsModule = await import("../lib/orchestrator/events" + ".ts");
const { createOrUpsertDecision }: typeof StoreModule = await import("../lib/orchestrator/store" + ".ts");
const { parseClaude } = await import("../lib/sessions/transcript" + ".js") as { parseClaude: (o: unknown) => Array<{ item?: NudgesModule.TurnItem }> };
const { parseAgy } = await import("../lib/sessions/transcript" + ".js") as { parseAgy: (o: unknown) => Array<{ item?: NudgesModule.TurnItem }> };
type Turn = { prompt: string; finalTexts: string[]; allTexts: string[]; toolTexts: string[]; hookFed: boolean };
const hook = await import("../scripts/orchestrator-ask-check.mjs") as unknown as {
  stopDecision: (input: unknown, jsonl: string, env?: Record<string, string | undefined>) => Promise<{ decision: string; reason: string } | null>;
  agyStopDecision: (input: unknown, jsonl: string, env?: Record<string, string | undefined>) => Promise<{ decision: string; reason: string } | null>;
  transcriptTurns: (jsonl: string) => Turn[];
  agyTranscriptTurns: (jsonl: string) => Turn[];
  isAgyTranscript: (jsonl: string) => boolean;
  readTranscriptTail: (path: string, bytes?: number, turnsOf?: (jsonl: string) => Turn[]) => string;
};

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (?, ?, ?, ?, ?)").run(1, "owner@example.com", "Owner", "admin", "team");
createThread({ id: "t-ask-orch", userId: 1, title: "Orchestrator" });
createThread({ id: "t-ask-worker", userId: 1, title: "Worker" });
db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, last_status) VALUES ('t-ask-orch', 'w1:p1', 'agy', '/tmp', 'idle')").run();

test("detector: flags direct and soft asks aimed at the user", () => {
  assert.deepEqual(findUnfiledAsks("The fix is merged and CI is green. Go?"), ["Go?"]);
  assert.deepEqual(findUnfiledAsks("PR is up. Say if you want me to hold the deploy until tonight."), ["Say if you want me to hold the deploy until tonight."]);
  assert.deepEqual(findUnfiledAsks("The docs worker is idle. Want me to send a worker to update the README?"), ["Want me to send a worker to update the README?"]);
  assert.deepEqual(findUnfiledAsks("Merged. Let me know if you'd rather I wait for review next time."), ["Let me know if you'd rather I wait for review next time."]);
  assert.deepEqual(findUnfiledAsks("It isn't urgent; say if you want it."), ["It isn't urgent; say if you want it."]);
  assert.deepEqual(findUnfiledAsks("Should I squash the commits before merging?"), ["Should I squash the commits before merging?"]);
  assert.deepEqual(findUnfiledAsks("Should I hold the deploy, say so."), ["Should I hold the deploy, say so."]);
  assert.deepEqual(findUnfiledAsks("Do you know who owns the staging box?"), ["Do you know who owns the staging box?"]);
  assert.deepEqual(findUnfiledAsks("Your call: the billing fix is still unassigned."), ["Your call: the billing fix is still unassigned."]);
});

test("detector: asks for the user to do something themselves are flagged and routed to action cards", () => {
  assert.deepEqual(findUnfiledAsks("The droplet lost its login. You'll need to log Claude back in there."), ["You'll need to log Claude back in there."]);
  assert.deepEqual(findUnfiledAsks("Please rotate the API token in the vendor dashboard."), ["Please rotate the API token in the vendor dashboard."]);
  assert.deepEqual(findUnfiledAsks("Click through the onboarding wizard on staging, step 3."), ["Click through the onboarding wizard on staging, step 3."]);
  assert.deepEqual(findUnfiledAsks("Log back in to the droplet when you can."), ["Log back in to the droplet when you can."]);
  assert.equal(isActionAsk("You'll need to log Claude back in there."), true);
  assert.equal(isActionAsk("Waiting on you: Rotate the API token"), true);
  assert.equal(isActionAsk("Want me to send a worker to update the README?"), false);
  assert.equal(isActionAsk("Should I restart the worker or roll back?"), false);
  assert.match(formatNudge(["You'll need to log Claude back in there."]), /action card \(kind "action" \+ steps\)/);
  assert.doesNotMatch(formatNudge(["Go?"]), /action card/);
});

test("detector: end-of-turn open-items lists count, quoted with their first item", () => {
  assert.deepEqual(findUnfiledAsks("Done for now.\n\n## Still open\n- Whether to bump the version\n- Release notes owner"), ["Still open: Whether to bump the version"]);
  assert.deepEqual(findUnfiledAsks("**Waiting on you:**\n1. Rotate the API token"), ["Waiting on you: Rotate the API token"]);
  assert.deepEqual(findUnfiledAsks("Still open: your go/no-go on merging the review upgrade."), ["Still open: your go/no-go on merging the review upgrade."]);
});

test("detector: a \"Still open\" status sentence is not an ask, every ask-shaped open line still is", () => {
  // Statuses: "Still open" / "Open items" then a plain statement, after a colon, a dash, or nothing.
  for (const status of [
    "Still open before this goes to members: demo sites share one browser storage origin, so one site's connection could reach another cached site. The AI-tools docs section stays unpublished until then.",
    "Still open before members \u2014 demo sites share one browser storage origin.",
    "Still open: the cache isn't invalidated on deploy, so stale pages linger for an hour.",
    "Still open on the worker side: the flaky login test fails about one run in ten.",
    "Open items: the docs page still points at the old URL; the worker is fixing it now.",
    "Open items: the migration is still running and CI is red on #12.",
  ]) assert.deepEqual(findUnfiledAsks(status), [], status);
  // Asks: a missed one costs more than a false alarm, so anything short of a plain statement counts.
  for (const ask of [
    "Still open (waiting on you): merge #451.",
    "Still open, waiting on you: merge #451 and deploy personal.",
    "Still open for you: merge #451 and restart personal.",
    "Still open on your end: rotate the API key.",
    "Open decisions: merge #451 or wait for #452.",
    "Open questions: timing of the prod deploy and rollback owner.",
    "Open asks: green light on pushing to prod.",
    "Still open: waiting on approval to deploy to production.",
    "Still open: need sign-off on the pricing copy before shipping.",
    "Still open: merge PR #451 or hold for tomorrow.",
    "Still open: choosing between option A and option B.",
    "Still open: Alex's call on the domain cutover.",
    "Open items: approval for the migration window.",
    "Still open: your go/no-go on merging #451.",
    "Still open before release: whether to bump the version.",
    "Still open: should I deploy personal tonight?",
    "**Still open:** the prod deploy.",
    "Still open - deploy to production.",
    "Still open: the domain cutover.",
    "Still open \u2014 pick the launch date.",
    "Still open: the cutover is waiting on your go.",
    "Still open before release: the version bump.",
    "Still open: the prod deploy is blocked on the key rotation.",
    "Still open: the cutover is pending Alex's go.",
    "Open items: the migration window still has no owner, and we need one before Friday.",
    "Waiting on you: demo sites share one browser storage origin.",
    // Obligations read as statements but still wait on someone.
    "Still open: the prod deploy is ready and needs a quick yes.",
    "Open items: the billing copy is not finalized yet and needs a pass.",
    "Still open: the DNS change has to be done manually in Cloudflare.",
    "Still open: the OAuth token still has to be rotated in the console.",
    "Still open: the deploy is gated on a thumbs-up.",
    "Still open - the Android build still uses the old endpoint and needs a follow-up PR.",
    "Still open: the cache flush must happen before the cutover.",
    "Still open: the cutover is ready for the user's go.",
  ]) assert.equal(findUnfiledAsks(ask).length, 1, ask);
  // A list under the heading counts even when the heading line reads as a statement.
  assert.deepEqual(findUnfiledAsks("Still open before launch:\n- Whether to bump the version"), ["Still open before launch: Whether to bump the version"]);
  assert.deepEqual(findUnfiledAsks("Still open, the sites share one origin:\n- pick a fix"), ["Still open, the sites share one origin: pick a fix"]);
  assert.deepEqual(findUnfiledAsks("Open items:\n1. Pick a name for the bot."), ["Open items: Pick a name for the bot."]);
});

test("detector: several asks in one reply are each quoted once", () => {
  const md = [
    "Three things landed.",
    "",
    "Small fix if you want it: refresh the detail screen too.",
    "Want me to send a worker on the first two?",
    "",
    "Want me to send a worker on the first two?",
  ].join("\n");
  assert.deepEqual(findUnfiledAsks(md), ["Small fix if you want it: refresh the detail screen too.", "Want me to send a worker on the first two?"]);
});

test("detector: rhetorical questions, code, quotes, worker echoes, URLs and FYIs are not asks", () => {
  assert.deepEqual(findUnfiledAsks("Why did it fail? The cache key changed after the rename."), []);
  assert.deepEqual(findUnfiledAsks("Worth it? Absolutely, it halved the build."), []);
  assert.deepEqual(findUnfiledAsks("Guess what? You were right about the cache."), []);
  assert.deepEqual(findUnfiledAsks("```bash\n# does this work?\ncurl -s 'http://x/api?y=1'\n```\nDone."), []);
  assert.deepEqual(findUnfiledAsks("Run `git status?` first. Then it's done."), []);
  for (const fyi of ["Post-merge CI is green.", "Restart completed cleanly.", "Install finished without errors.", "Click-through rate is up 4%.", "Run 2 passed after the fix.", "Login succeeded on the droplet."]) {
    assert.deepEqual(findUnfiledAsks(fyi), [], fyi);
  }
  assert.deepEqual(findUnfiledAsks("The worker asked: \"Should I squash the commits?\" I told it yes."), []);
  assert.deepEqual(findUnfiledAsks("The worker asks whether it should squash; I said yes."), []);
  assert.deepEqual(findUnfiledAsks("> Should we ship this?\nQuoting the worker above; I answered it."), []);
  assert.deepEqual(findUnfiledAsks("[Worker update] \"Fix\" (w1) finished: Ready to merge? — verify output\nVerified, merging now."), []);
  assert.deepEqual(findUnfiledAsks("The worker will let me know when it's done. Log: https://example.com/a?b=c"), []);
  assert.deepEqual(findUnfiledAsks("## Next steps?\nWe ship after the tests pass."), []);
  assert.deepEqual(findUnfiledAsks("The build is still running, and per your call I'm letting it finish."), []);
  assert.deepEqual(findUnfiledAsks("Still waiting on your pick on the decision card: A, B, or C."), []);
  assert.deepEqual(findUnfiledAsks("Waiting on you: the staging re-login card, which is the urgent one."), []);
  assert.deepEqual(findUnfiledAsks("Merged #12 and deployed. Nothing else is open."), []);
  assert.deepEqual(findUnfiledAsks("What should I do next? Retry with backoff, which I did."), []);
  assert.deepEqual(findUnfiledAsks("Why did you see a 500? The cache key changed."), []);
});

test("detector: a turn that filed a card (fence or API) or answers a nudge is never nudged", () => {
  const fence = "Filed it.\n```decision\n{\"title\":\"Ship?\",\"problem\":\"x\",\"options\":[\"Yes\",\"No\"]}\n```\nGo?";
  assert.deepEqual(evaluateOrchestratorTurn({ finalTexts: [fence] }), { nudge: false, reason: "decision_filed" });
  assert.deepEqual(
    evaluateOrchestratorTurn({ finalTexts: ["Want me to merge it?"], toolTexts: ["curl -s -X POST http://127.0.0.1:3017/api/orchestrator/decisions -d @card.json"] }),
    { nudge: false, reason: "decision_filed" },
  );
  // Resolving a card isn't filing one.
  assert.equal(evaluateOrchestratorTurn({ finalTexts: ["Want me to merge it?"], toolTexts: ["curl -X POST http://x/api/orchestrator/decisions/dec_1/resolve"] }).nudge, true);
  assert.deepEqual(evaluateOrchestratorTurn({ prompt: formatNudge(["Go?"]), finalTexts: ["Go?"] }), { nudge: false, reason: "nudge_turn" });
  assert.deepEqual(evaluateOrchestratorTurn({ finalTexts: ["All merged."] }), { nudge: false, reason: "no_ask" });
  // Listing cards or searching code for the URL isn't filing one.
  assert.equal(evaluateOrchestratorTurn({ finalTexts: ["Want me to merge it?"], toolTexts: ["{\"command\":\"curl -s \\\"$API/api/orchestrator/decisions?threadId=t1\\\"\"}"] }).nudge, true);
  assert.equal(evaluateOrchestratorTurn({ finalTexts: ["Want me to merge it?"], toolTexts: ["{\"pattern\":\"/api/orchestrator/decisions\",\"path\":\"lib\"}"] }).nudge, true);
  assert.equal(evaluateOrchestratorTurn({ finalTexts: ["Want me to merge it?"], toolTexts: ["{\"command\":\"curl -s -H 'Content-Type: application/json' --data @card.json $API/api/orchestrator/decisions\"}"] }).nudge, false);
  // A nudge merged into a worker digest doesn't exempt the reply to that digest.
  assert.equal(evaluateOrchestratorTurn({ prompt: `[Worker update] "Fix" finished — verify output\n\n${formatNudge(["Go?"])}`, finalTexts: ["Verified. Merge it?"] }).nudge, true);
  // A decision block inside the reply's own fence isn't read as prose.
  assert.deepEqual(findUnfiledAsks("```decision\n{\"title\":\"Merge now?\",\"options\":[\"Yes\",\"No\"]}\n```"), []);
});

test("detector: a ```decision-none fence dismisses the nudge and is read for its reason", () => {
  const fence = "```decision-none\nRhetorical: thinking out loud.\n```";
  assert.deepEqual(dismissalReasons(fence), ["Rhetorical: thinking out loud."]);
  assert.deepEqual(dismissalReasons("```decision-none\n```"), [""]);
  assert.deepEqual(dismissalReasons("```decision-none```"), [""]);
  // A one-line fence with its reason inline.
  assert.deepEqual(dismissalReasons("```decision-none rhetorical, nothing to decide```"), ["rhetorical, nothing to decide"]);
  assert.equal(isDismissalOnly("```decision-none rhetorical```"), true);
  assert.equal(isDismissalOnly(fence), true);
  assert.equal(isDismissalOnly(`  ${fence}\n`), true);
  assert.equal(isDismissalOnly(`Neither needs a card.\n${fence}`), false);
  assert.equal(stripDismissals(`Neither needs a card.\n${fence}`).trim(), "Neither needs a card.");
  // Still streaming: only the partial check counts it.
  assert.equal(isDismissalOnly("```decision-none\nRhet"), false);
  assert.equal(isDismissalOnly("```decision-none\nRhet", { partial: true }), true);
  assert.equal(isDismissalOnly("```decision\n{}\n```"), false);
  assert.equal(isDismissalOnly("```decision-nonesuch\n```"), false);
  // Never read as an ask, and outside a nudge turn it doesn't excuse a real one.
  assert.deepEqual(findUnfiledAsks(fence), []);
  assert.deepEqual(evaluateOrchestratorTurn({ prompt: "status?", finalTexts: [`Want me to merge it?\n${fence}`] }), { nudge: true, asks: ["Want me to merge it?"] });
  assert.deepEqual(evaluateOrchestratorTurn({ prompt: "status?", finalTexts: [fence] }), { nudge: false, reason: "no_ask" });
  assert.deepEqual(evaluateOrchestratorTurn({ prompt: formatNudge(["Go?"]), finalTexts: [fence] }), { nudge: false, reason: "nudge_turn" });
  // Both nudges tell the agent to answer with the fence alone.
  for (const text of [formatNudge(["Go?"]), formatNudge(["Go?"], "session"), formatStopReason(["Go?"]), formatStopReason(["Go?"], "session")]) {
    assert.ok(text.includes("only a ```decision-none code block") && text.includes("Still handle anything else in this message"), text);
    assert.ok(!/confirm it's rhetorical|just end the turn/.test(text), text);
  }
});

test("detector: open conversational prompts and past \"your call\" mentions are not asks", () => {
  for (const s of [
    "What did you want to ask about the billing page?",
    "What do you want to know about the billing page?",
    "What would you like to talk about?",
    "What did you mean by the second one?",
    "That was your call, and it worked out.",
    "Your call earlier to skip the cache paid off.",
    "Going with your call from yesterday: no migration.",
  ]) {
    assert.deepEqual(findUnfiledAsks(s), [], s);
    assert.equal(evaluateOrchestratorTurn({ finalTexts: [s] }, { mode: "session" }).nudge, false, s);
  }
  for (const s of [
    "It's your call.", "Ship now or wait? Your call.", "Your call on whether to ship today.", "What do you want me to deploy first, the API or the web app?", "What would you like me to call the branch?",
    "Your call from here.", "Your call before I deploy.", "It's up to you from here.",
    "What would you like to cover first, billing or security?", "What do you want to discuss first, the migration or the rollout?",
    "What did you want to say before I push to prod?",
  ]) {
    assert.equal(evaluateOrchestratorTurn({ finalTexts: [s] }).nudge, true, s);
  }
});

const turn = (id: string, text: string, ts = "2030-01-01T00:00:00.000Z") => ({ id, role: "user", text, ts });
const reply = (id: string, text: string) => ({ id, role: "assistant", text });
const nudgeRows = () => db.prepare("SELECT * FROM orchestrator_ask_nudges ORDER BY created_at, rowid").all() as Array<{
  turn_key: string; status: string; result: string | null; card_decision_id: string | null; attempts: number; delivered_at: number | null; dismiss_reason: string | null;
}>;
const reset = () => { db.prepare("DELETE FROM orchestrator_ask_nudges").run(); db.prepare("DELETE FROM orchestrator_decisions").run(); events.resetOrchestratorWakeState(); };

test("nudges: one per turn, delivered to the orchestrator on its next quiet wake, and logged", async () => {
  reset();
  const now = 1_900_000_000_000;
  const first = nudges.noteOrchestratorTurn("t-ask-orch", turn("u1", "[Worker update] \"Fix\" finished"), [reply("a1", "Verified. Go?")], now);
  assert.equal(first.nudge?.turnKey, "u1");
  // The same turn seen again (a second poll) never makes a second nudge.
  assert.equal(nudges.noteOrchestratorTurn("t-ask-orch", turn("u1", "[Worker update] \"Fix\" finished"), [reply("a1", "Verified. Go?"), reply("a2", "Want me to merge?")], now + 1).nudge, null);
  assert.equal(nudgeRows().length, 1);

  const sent: string[] = [];
  const result = await events.deliverOrchestratorWake("t-ask-orch", { now: now + 10, send: async (_t, text) => { sent.push(text); } });
  assert.deepEqual(result, { status: "sent", count: 0, nudged: true });
  assert.equal(sent[0], `${NUDGE_MARKER} Your last reply asked the user something without a decision card: "Go?". File it as a card. ${DISMISS_HINT}`);
  assert.equal(nudgeRows()[0].status, "sent");
  // Nothing left: the next wake is empty.
  assert.equal((await events.deliverOrchestratorWake("t-ask-orch", { now: now + 20, send: async () => {} })).status, "empty");

  // The orchestrator answers the nudge without a card: logged as no_card, and that turn isn't nudged again.
  const answered = nudges.noteOrchestratorTurn("t-ask-orch", turn("u2", sent[0]), [reply("a3", "Rhetorical; Go? was me thinking out loud.")], now + 30);
  assert.equal(answered.nudge, null);
  assert.equal(nudgeRows()[0].result, "no_card");
});

test("nudges: a card filed after the nudge is credited to it", async () => {
  reset();
  const now = 1_900_000_100_000;
  nudges.noteOrchestratorTurn("t-ask-orch", turn("u10", "status?"), [reply("a10", "Want me to send a worker on it?")], now);
  await events.deliverOrchestratorWake("t-ask-orch", { now: now + 10, send: async () => {} });
  const { decision } = createOrUpsertDecision({ threadId: "t-ask-orch", userId: 1, title: "Send a worker?", problem: "x", options: [{ label: "Yes" }, { label: "No" }] });
  const row = nudgeRows()[0];
  assert.equal(row.result, "card_filed");
  assert.equal(row.card_decision_id, decision.id);
});

test("nudges: a turn that filed a card via the API, or a newer turn, clears the pending nudge", () => {
  reset();
  const now = 1_900_000_200_000;
  nudges.noteOrchestratorTurn("t-ask-orch", turn("u20", "hi"), [reply("a20", "Go?")], now);
  // The user replied before the nudge went out: the old nudge is moot.
  nudges.noteOrchestratorTurn("t-ask-orch", turn("u21", "yes go"), [reply("a21", "Merged.")], now + 5);
  assert.equal(nudgeRows()[0].status, "stale");
  assert.equal(nudges.pendingAskNudge("t-ask-orch", now + 6), null);

  createOrUpsertDecision({ threadId: "t-ask-orch", userId: 1, title: "Deploy?", problem: "x", options: [{ label: "Yes" }, { label: "No" }] });
  const viaApi = nudges.noteOrchestratorTurn("t-ask-orch", turn("u22", "next", new Date(Date.now() - 60_000).toISOString()), [reply("a22", "Filed. Want me to start the deploy?")], now + 10);
  assert.deepEqual(viaApi.verdict, { nudge: false, reason: "decision_filed" });
});

test("nudges: a Stop hook block in the turn is logged, never nudged on top", () => {
  reset();
  const now = 1_900_000_300_000;
  const res = nudges.noteOrchestratorTurn("t-ask-orch", turn("u30", "status?"), [
    reply("a30", "Go?"),
    { id: "h30", role: "system", text: `Stop hook feedback: ${NUDGE_MARKER} Your reply asks the user something…` },
    reply("a31", "That was rhetorical."),
  ], now);
  assert.equal(res.nudge, null);
  const [row] = nudgeRows();
  assert.equal(row.status, "hook");
  assert.equal(row.result, "no_card");
});

const jsonl = (entries: unknown[]) => entries.map((e) => JSON.stringify(e)).join("\n");
const user = (text: string) => ({ type: "user", message: { role: "user", content: text } });
const asst = (...content: unknown[]) => ({ type: "assistant", message: { role: "assistant", content } });
const recorded = jsonl([
  user("Check on the workers"),
  asst({ type: "tool_use", id: "tu1", name: "Bash", input: { command: "curl -s $API/api/orchestrator/workers" } }),
  { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "[]" }] } },
  asst({ type: "text", text: "Both workers finished and CI is green.\n\nWant me to send a worker to update the changelog?" }),
]);
const ORCH_ENV = { ORCHESTRATOR_THREAD_ID: "t-ask-orch" };

test("stop hook: blocks an orchestrator reply that asks without a card, once per turn", async () => {
  const out = await hook.stopDecision({ transcript_path: "x", stop_hook_active: false }, recorded, ORCH_ENV);
  assert.equal(out?.decision, "block");
  assert.ok(out?.reason.startsWith(NUDGE_MARKER));
  assert.match(out!.reason, /Want me to send a worker to update the changelog\?/);
  // Claude Code sets stop_hook_active on the retry: the turn may end.
  assert.equal(await hook.stopDecision({ transcript_path: "x", stop_hook_active: true }, recorded, ORCH_ENV), null);
});

test("stop hook: never fires for workers or plain sessions, or when a card was filed", async () => {
  assert.equal(await hook.stopDecision({ transcript_path: "x" }, recorded, {}), null);
  assert.equal(await hook.stopDecision({ transcript_path: "x" }, recorded, { ORCHESTRATOR_THREAD_ID: "t1", WORKER_THREAD_ID: "t2" }), null);
  assert.equal(await hook.stopDecision({ transcript_path: "x" }, recorded, { WORKER_THREAD_ID: "t2", ORCHESTRATOR_PARENT_THREAD_ID: "t1" }), null);
  const filed = jsonl([user("status"), asst({ type: "text", text: "Filed:\n```decision\n{\"title\":\"Changelog?\",\"problem\":\"x\",\"options\":[\"Yes\",\"No\"]}\n```" })]);
  assert.equal(await hook.stopDecision({ transcript_path: "x" }, filed, ORCH_ENV), null);
  const fyi = jsonl([user("status"), asst({ type: "text", text: "Both merged. Nothing open." })]);
  assert.equal(await hook.stopDecision({ transcript_path: "x" }, fyi, ORCH_ENV), null);
});

test("stop hook: the CLI reads hook input on stdin and prints the block decision", () => {
  const path = join(dataDir, "recorded.jsonl");
  writeFileSync(path, recorded);
  const run = (env: Record<string, string>) => spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "scripts/orchestrator-ask-check.mjs"], {
    input: JSON.stringify({ transcript_path: path, stop_hook_active: false, hook_event_name: "Stop" }),
    env: { ...process.env, ORCHESTRATOR_THREAD_ID: undefined, WORKER_THREAD_ID: undefined, ORCHESTRATOR_PARENT_THREAD_ID: undefined, ...env },
    encoding: "utf8",
  });
  const blocked = run(ORCH_ENV);
  assert.equal(blocked.status, 0);
  assert.equal(JSON.parse(blocked.stdout).decision, "block");
  const worker = run({ WORKER_THREAD_ID: "t2" });
  assert.equal(worker.status, 0);
  assert.equal(worker.stdout, "");
});

test("nudges: Stop hook feedback arriving as the turn's prompt is logged as a hook block, not a nudge reply", () => {
  reset();
  const now = 1_900_000_400_000;
  nudges.noteOrchestratorTurn("t-ask-orch", turn("u40", "status?"), [reply("a40", "Go?")], now);
  nudges.noteOrchestratorTurn("t-ask-orch", turn("u40b", "status again"), [reply("a40b", "Want me to merge?")], now + 1);
  const res = nudges.noteOrchestratorTurn("t-ask-orch", turn("u41", `Stop hook feedback:\n${NUDGE_MARKER} Your reply asks the user something without a decision card: "Go?".`), [reply("a41", "Rhetorical.")], now + 2);
  assert.equal(res.nudge, null);
  const rows = nudgeRows();
  assert.deepEqual(rows.map((r) => [r.turn_key, r.status, r.result]), [["u40", "stale", null], ["u40b", "stale", null], ["u41", "hook", "no_card"]]);
});

test("nudges: a ```decision-none answer is logged as dismissed with its reason, from a platform nudge or the Stop hook", async () => {
  reset();
  const now = 1_900_000_450_000;
  nudges.noteOrchestratorTurn("t-ask-orch", turn("u45", "status?"), [reply("a45", "Done. Go?")], now);
  const sent: string[] = [];
  await events.deliverOrchestratorWake("t-ask-orch", { now: now + 10, send: async (_t, text) => { sent.push(text); } });
  const res = nudges.noteOrchestratorTurn("t-ask-orch", turn("u46", sent[0]), [reply("a46", "```decision-none\nGo? was rhetorical.\n```")], now + 20);
  assert.equal(res.nudge, null);
  assert.deepEqual(nudgeRows().map((r) => [r.turn_key, r.result, r.dismiss_reason]), [["u45", "dismissed", "Go? was rhetorical."]]);
  assert.equal(nudges.recentAskNudges("t-ask-orch")[0].dismissReason, "Go? was rhetorical.");

  reset();
  const hookFeedback = { id: "s47", role: "system", text: `Stop hook: ${NUDGE_MARKER} Your reply asks the user something without a decision card: "Go?".` };
  nudges.noteOrchestratorTurn("t-ask-orch", turn("u47", "status?"), [reply("a47", "Done. Go?"), hookFeedback, reply("a48", "```decision-none\n```")], now + 30);
  assert.deepEqual(nudgeRows().map((r) => [r.turn_key, r.status, r.result, r.dismiss_reason]), [["u47", "hook", "dismissed", ""]]);
});

test("nudges: a nudge merged after a worker digest tells the agent to still handle the rest, and its answer is always recorded", async () => {
  reset();
  const now = 1_900_000_460_000;
  nudges.noteOrchestratorTurn("t-ask-orch", turn("u60", "status?"), [reply("a60", "Done. Go?")], now);
  const sent: string[] = [];
  await events.deliverOrchestratorWake("t-ask-orch", { now: now + 10, send: async (_t, text) => { sent.push(text); } });
  assert.ok(sent[0].endsWith(`${DISMISS_HINT}`) && DISMISS_HINT.includes("Still handle anything else in this message"));
  const wake = `${events.formatWakeDigest([{ type: "worker_done", summary: "\"Fix\" (w1) finished" }], "t-ask-orch")}\n\n${sent[0]}`;
  // The reply handles the worker update, dismisses the reminder, and asks something new: nudged again, and the old nudge still gets its answer.
  const res = nudges.noteOrchestratorTurn("t-ask-orch", turn("u61", wake), [reply("a61", "Verified the fix. Want me to merge it?"), reply("a62", "```decision-none Go? was rhetorical.```")], now + 20);
  assert.deepEqual(res.nudge?.asks, ["Want me to merge it?"]);
  assert.deepEqual(nudgeRows().map((r) => [r.turn_key, r.result, r.dismiss_reason]), [["u60", "dismissed", "Go? was rhetorical."], ["u61", null, null]]);
});

test("nudges: a ```decision-none fence outside a nudge answer is ignored for detection and logging", () => {
  reset();
  const now = 1_900_000_470_000;
  // An ordinary turn: the fence doesn't excuse a real ask, and a fence alone files nothing.
  const res = nudges.noteOrchestratorTurn("t-ask-orch", turn("u48", "status?"), [reply("a49", "Done. Want me to merge it?\n```decision-none\nrhetorical\n```")], now);
  assert.deepEqual(res.nudge?.asks, ["Want me to merge it?"]);
  assert.deepEqual(nudgeRows().map((r) => [r.turn_key, r.status, r.result, r.dismiss_reason]), [["u48", "pending", null, null]]);
  reset();
  assert.equal(nudges.noteOrchestratorTurn("t-ask-orch", turn("u50", "status?"), [reply("a50", "```decision-none\n```")], now + 10).nudge, null);
  assert.equal(nudgeRows().length, 0);
  // A fence before the Stop hook's feedback isn't the answer to it.
  reset();
  const hookFeedback = { id: "s51", role: "system", text: `Stop hook: ${NUDGE_MARKER} Your reply asks the user something without a decision card: "Go?".` };
  nudges.noteOrchestratorTurn("t-ask-orch", turn("u51", "status?"), [reply("a51", "Done. Go?\n```decision-none\n```"), hookFeedback, reply("a52", "Filing nothing, sorry.")], now + 20);
  assert.deepEqual(nudgeRows().map((r) => [r.turn_key, r.status, r.result, r.dismiss_reason]), [["u51", "hook", "no_card", null]]);
});

// Claude Code's own record of a blocked Stop: a hidden isMeta prompt plus a hook_blocking_error attachment.
const blockedTurnJsonl = [
  { type: "user", uuid: "p50", timestamp: "2030-01-01T00:00:00.000Z", message: { role: "user", content: "status?" } },
  { type: "assistant", uuid: "a50", message: { role: "assistant", content: [{ type: "text", text: "Both merged. Go?" }] } },
  { type: "user", uuid: "m50", isMeta: true, message: { role: "user", content: `Stop hook feedback:\n${NUDGE_MARKER} Your reply asks the user something without a decision card: "Go?".` } },
  { type: "attachment", uuid: "h50", attachment: { type: "hook_blocking_error", hookName: "Stop", hookEvent: "Stop", blockingError: { blockingError: `${NUDGE_MARKER} Your reply asks the user something without a decision card: "Go?".`, command: "bash hook.sh" } } },
  { type: "system", uuid: "s50", subtype: "stop_hook_summary", hookErrors: ["x"], preventedContinuation: false },
  { type: "assistant", uuid: "a51", message: { role: "assistant", content: [{ type: "text", text: "That was rhetorical; nothing to decide." }] } },
];

test("nudges: a real blocked-Stop transcript, parsed like the watcher does, is logged as a hook block", () => {
  reset();
  const items = blockedTurnJsonl.flatMap((o) => parseClaude(o)).map((e) => e.item).filter((it): it is NudgesModule.TurnItem => !!it);
  assert.ok(items.some((it) => it.role === "system" && it.text?.startsWith(`Stop hook: ${NUDGE_MARKER}`)));
  const turnStart = items.findLastIndex((it) => it.role === "user" && !it.tool);
  assert.equal(items[turnStart].id, "p50");
  const res = nudges.noteOrchestratorTurn("t-ask-orch", items[turnStart], items.slice(turnStart + 1), 1_900_000_500_000);
  assert.equal(res.nudge, null);
  assert.deepEqual(nudgeRows().map((r) => [r.turn_key, r.status, r.result]), [["p50", "hook", "no_card"]]);
});

test("stop hook: --turns replay treats a blocked Stop as already handled", () => {
  const turns = hook.transcriptTurns(blockedTurnJsonl.map((e) => JSON.stringify(e)).join("\n"));
  assert.equal(turns.length, 1);
  assert.equal(turns[0].hookFed, true);
  assert.deepEqual(turns[0].finalTexts, ["That was rhetorical; nothing to decide."]);
});

test("nudges: a worker's card neither silences nor answers the orchestrator's own ask", async () => {
  reset();
  const now = 1_900_000_600_000;
  createOrUpsertDecision({ threadId: "t-ask-orch", userId: 1, workerThreadId: "t-ask-worker", title: "Worker asks", problem: "x", options: [{ label: "A" }, { label: "B" }] });
  const res = nudges.noteOrchestratorTurn("t-ask-orch", turn("u60", "status?", new Date(Date.now() - 60_000).toISOString()), [reply("a60", "Want me to merge?")], now);
  assert.ok(res.nudge);
  await events.deliverOrchestratorWake("t-ask-orch", { now: now + 10, send: async () => {} });
  createOrUpsertDecision({ threadId: "t-ask-orch", userId: 1, workerThreadId: "t-ask-worker", title: "Worker asks again", problem: "x", options: [{ label: "A" }, { label: "B" }] });
  assert.equal(nudgeRows()[0].result, null);
});

test("nudges: answering a nudge labels only the latest sent nudge", async () => {
  reset();
  const now = 1_900_000_700_000;
  nudges.noteOrchestratorTurn("t-ask-orch", turn("u70", "a"), [reply("a70", "Go?")], now);
  await events.deliverOrchestratorWake("t-ask-orch", { now: now + 10, send: async () => {} });
  nudges.noteOrchestratorTurn("t-ask-orch", turn("u71", "b"), [reply("a71", "Merge it?")], now + 20);
  const sent: string[] = [];
  await events.deliverOrchestratorWake("t-ask-orch", { now: now + 30, send: async (_t, text) => { sent.push(text); } });
  // The reply to the second nudge files a card in its fence.
  nudges.noteOrchestratorTurn("t-ask-orch", turn("u72", sent[0]), [reply("a72", "Filed.\n```decision\n{\"title\":\"Merge?\",\"problem\":\"x\",\"options\":[\"Yes\",\"No\"]}\n```")], now + 40);
  assert.deepEqual(nudgeRows().map((r) => [r.turn_key, r.result]), [["u70", null], ["u71", "card_filed"]]);
});

test("nudges: a send that fails on its last attempt closes the nudge as failed", async () => {
  reset();
  const now = 1_900_000_800_000;
  nudges.noteOrchestratorTurn("t-ask-orch", turn("u80", "a"), [reply("a80", "Go?")], now);
  const fail = async () => { throw new Error("pane gone"); };
  let t = now;
  for (let i = 0; i < nudges.NUDGE_MAX_ATTEMPTS; i++) {
    t += 100_000;
    assert.equal((await events.deliverOrchestratorWake("t-ask-orch", { now: t, send: fail })).status, "error");
  }
  const [row] = nudgeRows();
  assert.equal(row.status, "failed");
  assert.ok(row.delivered_at);
  assert.deepEqual(nudges.threadsWithDueNudges(t + 1), []);
});

test("stop hook: reads only the transcript's tail when the last turn fits in it", async () => {
  const big = jsonl([user("old turn"), asst({ type: "text", text: "x".repeat(4000) })]);
  const path = join(dataDir, "long.jsonl");
  writeFileSync(path, `${Array(40).fill(big).join("\n")}\n${recorded}\n`);
  const tail = hook.readTranscriptTail(path, 6000);
  assert.ok(tail.length < 7000);
  assert.equal(hook.transcriptTurns(tail).at(-1)?.prompt, "Check on the workers");
  // No prompt in the window: falls back to the whole file.
  const noPrompt = join(dataDir, "noprompt.jsonl");
  writeFileSync(noPrompt, `${jsonl([user("start")])}\n${Array(20).fill(jsonl([asst({ type: "text", text: "y".repeat(2000) })])).join("\n")}\n`);
  assert.equal(hook.transcriptTurns(hook.readTranscriptTail(noPrompt, 3000)).length, 1);
});

// ── Session mode (orchestrator.session_decisions): only asks that block the work ──

const DetectorExports: typeof DetectorModule = await import("../lib/orchestrator/unfiled-ask" + ".ts");
const { isBlockingAsk } = DetectorExports;
const BLOCKING = [
  "Do you want me to cut the web server over now, or wait for the 2.0 release?",
  "Should I skip the focus on touch devices, or leave it?",
  "Want me to deploy?",
  "Want me to go ahead?",
  "Should I start on the PRs?",
  "Ship it?",
  "Decisions for you: Merge order: #366, then #28. Want me to go ahead?",
  "Needs your call: the toolkit is still unreleased and the slides present it as available.",
  "Secrets: your call on rotating the introspection secret.",
  "Which do you want?",
  "Tell me when it's merged and I'll deploy it.",
  "Tell me which one and I'll do it on live.",
  "Say go and I'll add it on the live server.",
  "You'll need to log in again on the build server.",
  "Paste the localhost URL back here and I'll exchange it.",
  "Still open: OK to delete the four old artifacts?",
];
const NOT_BLOCKING = [
  "Want me to also add a test for the edge case?",
  "I can pull the real cash figure from the books if you want.",
  "If you'd like, I can update both so she can push her own branches.",
  "Did the playtest go well?",
  "Want me to draft any of these?",
  "Click the green Server chip at the left of the address bar, then Connect.",
  "Paste the code into the extension popup and click Connect.",
  "Declined narrowing the skip (matches your call to skip emails on notices).",
  "Review findings: both rounds were clean, nothing needed your call.",
  "Still open: #383 and #384 aren't merged to dev yet.",
];

test("session mode: blocking asks pass, offers and how-to steps don't", () => {
  for (const s of BLOCKING) assert.equal(isBlockingAsk(s), true, s);
  for (const s of NOT_BLOCKING) assert.equal(isBlockingAsk(s), false, s);
});

test("session mode is a strict subset of orchestrator mode", () => {
  for (const text of [...BLOCKING, ...NOT_BLOCKING, "Done. Want me to merge it, or hold for review?", "Fixed. Want me to also tidy the docs?"]) {
    const turn = { prompt: "go", finalTexts: [text] };
    const orch = evaluateOrchestratorTurn(turn);
    const sess = evaluateOrchestratorTurn(turn, { mode: "session" });
    if (sess.nudge) {
      assert.equal(orch.nudge, true, text);
      for (const a of sess.asks) assert.ok(orch.nudge && orch.asks.includes(a), text);
    }
  }
  assert.equal(evaluateOrchestratorTurn({ prompt: "go", finalTexts: ["Fixed. Want me to also tidy the docs?"] }, { mode: "session" }).nudge, false);
  assert.equal(evaluateOrchestratorTurn({ prompt: "go", finalTexts: ["Fixed. Want me to also tidy the docs?"] }).nudge, true);
});

test("session nudge and hook wording point at the fence, not the API", () => {
  assert.ok(formatNudge(["Ship it?"], "session").includes("(a fenced ```decision block)"));
  assert.ok(!formatNudge(["Ship it?"]).includes("fenced"));
  const { formatStopReason } = DetectorExports;
  assert.ok(!formatStopReason(["Ship it?"], "session").includes("/api/"));
  assert.ok(formatStopReason(["Ship it?"]).includes("POST /api/orchestrator/decisions"));
});

const hookMode = await import("../scripts/orchestrator-ask-check.mjs") as unknown as { askMode: (env: Record<string, string | undefined>) => string | null };

test("stop hook: decision-card session panes use session mode; workers and plain panes are skipped", async () => {
  assert.equal(hookMode.askMode({}), null);
  assert.equal(hookMode.askMode({ STRANGER_AGENTS_DECISION_CARDS: "1" }), "session");
  assert.equal(hookMode.askMode({ ORCHESTRATOR_THREAD_ID: "t1" }), "orchestrator");
  assert.equal(hookMode.askMode({ STRANGER_AGENTS_DECISION_CARDS: "1", WORKER_THREAD_ID: "t2" }), null);
  const SESSION_ENV = { STRANGER_AGENTS_DECISION_CARDS: "1" };
  // The orchestrator transcript above ends on an optional offer: blocked for an orchestrator, not in a direct chat.
  assert.equal((await hook.stopDecision({ transcript_path: "x" }, recorded, ORCH_ENV))?.decision, "block");
  assert.equal(await hook.stopDecision({ transcript_path: "x" }, recorded, SESSION_ENV), null);
  const choice = jsonl([user("review the ban logic"), asst({ type: "text", text: "Tested on staging.\n\nDo you want me to cut the web server over now, or wait for the 2.0 release?" })]);
  const out = await hook.stopDecision({ transcript_path: "x" }, choice, SESSION_ENV);
  assert.equal(out?.decision, "block");
  assert.ok(out!.reason.includes("a fenced ```decision block") && !out!.reason.includes("/api/"));
  // Once per turn, and a filed fence lets it end.
  assert.equal(await hook.stopDecision({ transcript_path: "x", stop_hook_active: true }, choice, SESSION_ENV), null);
  const filed = jsonl([user("review"), asst({ type: "text", text: "```decision\n{\"title\":\"Cut over?\",\"options\":[\"Now\",\"Wait\"]}\n```" })]);
  assert.equal(await hook.stopDecision({ transcript_path: "x" }, filed, SESSION_ENV), null);
});

// ── Antigravity (agy): same check, agy's Stop hook input/output and step transcript ──

// Shapes copied from a real agy 1.5.21 transcript_full.jsonl (a Stop hook that continued the turn once).
const agyStep = (step_index: number, type: string, extra: Record<string, unknown> = {}) =>
  ({ step_index, source: "MODEL", type, status: "DONE", created_at: "2030-01-01T00:00:00Z", ...extra });
const agySystem = (body: string) => `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n${body}\n</SYSTEM_MESSAGE>`;
const agyAsk = [
  agyStep(0, "USER_INPUT", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\nCheck on the workers\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2030-01-01T00:00:00Z.\n</ADDITIONAL_METADATA>" }),
  agyStep(1, "SYSTEM_MESSAGE", { source: "SYSTEM_SDK", content: agySystem("The following system message was injected by a SessionStart hook:\nhello") }),
  agyStep(2, "PLANNER_RESPONSE", { tool_calls: [{ name: "run_command", args: { CommandLine: "curl -s $API/api/orchestrator/workers" } }] }),
  agyStep(3, "GENERIC", { content: "[]" }),
  agyStep(4, "PLANNER_RESPONSE", { content: "Both workers finished and CI is green.\n\nWant me to send a worker to update the changelog?" }),
];
const agyFeedback = agyStep(5, "SYSTEM_MESSAGE", { source: "SYSTEM", content: agySystem(`Stop hook blocked termination: ${NUDGE_MARKER} Your reply asks the user something without a decision card: "Want me to send a worker to update the changelog?".`) });
const agyBlocked = [...agyAsk, agyFeedback, agyStep(6, "PLANNER_RESPONSE", { content: "That was rhetorical; nothing to decide." })];
const agyJsonl = (steps: unknown[]) => steps.map((x) => JSON.stringify(x)).join("\n");
const AGY_STOP = { hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", continuationActive: false, executionNum: 0, transcriptPath: "x" };

test("agy stop hook: turns come from USER_INPUT steps, with tool calls and the hook's own feedback", () => {
  assert.equal(hook.isAgyTranscript(agyJsonl(agyAsk)), true);
  assert.equal(hook.isAgyTranscript(recorded), false);
  const [t] = hook.agyTranscriptTurns(agyJsonl(agyAsk));
  assert.equal(t.prompt, "Check on the workers");
  assert.deepEqual(t.finalTexts, ["Both workers finished and CI is green.\n\nWant me to send a worker to update the changelog?"]);
  assert.ok(t.toolTexts[0].includes("/api/orchestrator/workers"));
  assert.equal(t.hookFed, false);
  const [b] = hook.agyTranscriptTurns(agyJsonl(agyBlocked));
  assert.equal(b.hookFed, true);
  assert.deepEqual(b.finalTexts, ["That was rhetorical; nothing to decide."]);
});

test("agy stop hook: continues an orchestrator turn that asks without a card, once per turn", async () => {
  const out = await hook.agyStopDecision(AGY_STOP, agyJsonl(agyAsk), ORCH_ENV);
  assert.equal(out?.decision, "continue");
  assert.ok(out?.reason.startsWith(NUDGE_MARKER));
  // agy 1.5 leaves continuationActive false after a continue: the feedback step in the transcript is what stops a loop.
  assert.equal(await hook.agyStopDecision({ ...AGY_STOP, executionNum: 1 }, agyJsonl([...agyAsk, agyFeedback, agyAsk[4]]), ORCH_ENV), null);
  assert.equal(await hook.agyStopDecision({ ...AGY_STOP, continuationActive: true }, agyJsonl(agyAsk), ORCH_ENV), null);
  // Only a normal end of turn: not a cancel, an error, or the invocation cap.
  for (const terminationReason of ["USER_CANCELED", "ERROR", "MAX_INVOCATIONS", "MAX_FORCED_INVOCATIONS"]) {
    assert.equal(await hook.agyStopDecision({ ...AGY_STOP, terminationReason }, agyJsonl(agyAsk), ORCH_ENV), null, terminationReason);
  }
  // Missing termination reason: let the turn end.
  assert.equal(await hook.agyStopDecision({ ...AGY_STOP, terminationReason: undefined }, agyJsonl(agyAsk), ORCH_ENV), null);
  // Another Stop hook continuing the turn doesn't count as this one's feedback.
  const otherHook = agyStep(5, "SYSTEM_MESSAGE", { source: "SYSTEM", content: agySystem("Stop hook blocked termination: tests are still running, wait.") });
  assert.equal((await hook.agyStopDecision(AGY_STOP, agyJsonl([...agyAsk, otherHook, agyAsk[4]]), ORCH_ENV))?.decision, "continue");
  // A new turn after a blocked one is checked again.
  const next = [...agyBlocked, agyStep(7, "USER_INPUT", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\nstatus?\n</USER_REQUEST>" }), agyStep(8, "PLANNER_RESPONSE", { content: "Should I merge #12 now?" })];
  assert.equal((await hook.agyStopDecision(AGY_STOP, agyJsonl(next), ORCH_ENV))?.decision, "continue");
});

test("agy stop hook: workers, plain panes, filed cards and FYIs pass; session mode only blocks on blocking asks", async () => {
  assert.equal(await hook.agyStopDecision(AGY_STOP, agyJsonl(agyAsk), {}), null);
  assert.equal(await hook.agyStopDecision(AGY_STOP, agyJsonl(agyAsk), { ORCHESTRATOR_THREAD_ID: "t1", WORKER_THREAD_ID: "t2" }), null);
  const viaApi = [...agyAsk.slice(0, 4), agyStep(4, "PLANNER_RESPONSE", { content: "Filing it.", tool_calls: [{ name: "run_command", args: { CommandLine: "curl -s -X POST $API/api/orchestrator/decisions -d @card.json" } }] }), agyStep(6, "PLANNER_RESPONSE", { content: "Filed a card: want me to send a worker?" })];
  assert.equal(await hook.agyStopDecision(AGY_STOP, agyJsonl(viaApi), ORCH_ENV), null);
  const fyi = [agyAsk[0], agyStep(1, "PLANNER_RESPONSE", { content: "Both merged. Nothing open." })];
  assert.equal(await hook.agyStopDecision(AGY_STOP, agyJsonl(fyi), ORCH_ENV), null);
  const offer = [agyAsk[0], agyStep(1, "PLANNER_RESPONSE", { content: "Done. Want me to also add a test for the edge case?" })];
  assert.equal(await hook.agyStopDecision(AGY_STOP, agyJsonl(offer), { STRANGER_AGENTS_DECISION_CARDS: "1" }), null);
  const blocking = [agyAsk[0], agyStep(1, "PLANNER_RESPONSE", { content: "Ready. Want me to deploy?" })];
  assert.equal((await hook.agyStopDecision(AGY_STOP, agyJsonl(blocking), { STRANGER_AGENTS_DECISION_CARDS: "1" }))?.decision, "continue");
});

test("agy stop hook: the CLI tells agy input from Claude Code's and prints agy's continue decision", () => {
  // Its own folder: tests added after the file's top-level awaits run after its after() cleanup.
  const dir = mkdtempSync(join(tmpdir(), "agy-ask-check-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "transcript_full.jsonl");
  writeFileSync(path, agyJsonl(agyAsk));
  const run = (input: unknown, env: Record<string, string>) => spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "scripts/orchestrator-ask-check.mjs"], {
    input: JSON.stringify(input),
    env: { ...process.env, ORCHESTRATOR_THREAD_ID: undefined, WORKER_THREAD_ID: undefined, ORCHESTRATOR_PARENT_THREAD_ID: undefined, STRANGER_AGENTS_DECISION_CARDS: undefined, ...env },
    encoding: "utf8",
  });
  const out = run({ ...AGY_STOP, transcriptPath: path, conversationId: "c1" }, ORCH_ENV);
  assert.equal(out.status, 0);
  assert.deepEqual(Object.keys(JSON.parse(out.stdout)).sort(), ["decision", "reason"]);
  assert.equal(JSON.parse(out.stdout).decision, "continue");
  // Not a Stop event (agy runs hooks per event; a misregistered line must do nothing).
  assert.equal(run({ ...AGY_STOP, hookEventName: "PreInvocation", transcriptPath: path }, ORCH_ENV).stdout, "");
  assert.equal(run({ ...AGY_STOP, transcriptPath: path }, { WORKER_THREAD_ID: "t2" }).stdout, "");
  // --turns replay reads agy transcripts too.
  const replay = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "scripts/orchestrator-ask-check.mjs", "--turns", path], { encoding: "utf8" });
  assert.equal(JSON.parse(replay.stdout.trim()).prompt, "Check on the workers");
});

test("agy: the watcher shows the Stop hook's feedback, and the turn is logged as a hook block, not nudged", () => {
  reset();
  const items = agyBlocked.flatMap((o) => parseAgy(o)).map((e) => e.item).filter((it): it is NudgesModule.TurnItem => !!it);
  const fed = items.find((it) => it.role === "system");
  assert.ok(fed?.text?.startsWith(`Stop hook: ${NUDGE_MARKER}`), fed?.text);
  assert.ok(!fed?.text?.includes("</SYSTEM_MESSAGE>"));
  // Hook-injected context (SessionStart, PreInvocation) stays hidden.
  assert.equal(items.filter((it) => it.role === "system").length, 1);
  const turnStart = items.findLastIndex((it) => it.role === "user");
  const res = nudges.noteOrchestratorTurn("t-ask-orch", items[turnStart], items.slice(turnStart + 1), 1_900_000_900_000);
  assert.equal(res.nudge, null);
  assert.deepEqual(nudgeRows().map((r) => [r.status, r.result]), [["hook", "no_card"]]);
});

// A finished job handed to the user or someone else: said in prose, never nudged into a card.
const HANDOFFS = [
  "Draft is ready. Pat will review and publish it.",
  "I sent the URL to Pat and the marketing team; someone will review and publish. Our job here is done.",
  "Sent to the marketing team.",
  "That part is yours when you get to it.",
  "What's left is yours: post the announcement when you're ready.",
  "The rest is on you: you'll need to rotate the key in the Stripe dashboard when you get a chance.",
  "Still open:\n- Pat publishes the post (hers, nothing for me to do).",
  "You'll need to publish the add-on page whenever you get to it; nothing left on my side.",
  "Waiting on you:\n- post the announcement when you get to it",
  "You'll need to click Publish in the dashboard. No card, nothing for me to check.",
];
// Still asks: the agent is waiting on the step, or it's a real question.
const STILL_ASKS = [
  "You'll need to turn on the setting in the dashboard before I can test, then tell me when it's on.",
  "You'll need to rotate the key and then I'll redeploy.",
  "I sent it to Pat. Tell me when it's live and I'll update the docs.",
  "Pat will review it. Should I also post it to Slack?",
  "That part is yours. Want me to draft the email?",
  "You'll need to log Claude back in there.",
  "Should I merge it now or wait for Friday?",
];

test("detector: hand-offs (the rest is the user's or someone else's) are not asks; blocked steps and real questions still are", () => {
  for (const s of HANDOFFS) assert.deepEqual(findUnfiledAsks(s), [], s);
  for (const s of STILL_ASKS) assert.ok(findUnfiledAsks(s).length > 0, s);
  for (const s of HANDOFFS) assert.equal(evaluateOrchestratorTurn({ finalTexts: [s] }, { mode: "session" }).nudge, false, s);
  // The nudge tells the agent the same rule.
  assert.match(formatNudge(["You'll need to log Claude back in there."]), /only when you can't go on until they do it; if your part is finished and the rest is theirs, say so and end the turn with no card/);
});

test("stop hook: a reply that hands the rest to the user or the team passes", async () => {
  for (const text of HANDOFFS) {
    const t = jsonl([user("status"), asst({ type: "text", text })]);
    assert.equal(await hook.stopDecision({ transcript_path: "x" }, t, ORCH_ENV), null, text);
  }
  const blocked = jsonl([user("status"), asst({ type: "text", text: STILL_ASKS[0] })]);
  assert.equal((await hook.stopDecision({ transcript_path: "x" }, blocked, ORCH_ENV))?.decision, "block");
});
