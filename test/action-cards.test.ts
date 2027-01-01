import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as DbModule from "../lib/db";
import type * as ParserModule from "../lib/orchestrator/parser";
import type * as StoreModule from "../lib/orchestrator/store";
import type * as PromptModule from "../lib/orchestrator/prompt";

const dataDir = mkdtempSync(join(tmpdir(), "action-cards-test-"));
process.env.DATA_DIR = dataDir;
process.env.AGY_SESSIONS_DIR = join(dataDir, "agy");
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-action-cards-0123456789abcdef";
process.env.STRANGER_AGENTS_FEATURES = "orchestrator";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { getDb, createThread }: typeof DbModule = await import("../lib/db" + ".ts");
const { parseDecisionBlock }: typeof ParserModule = await import("../lib/orchestrator/parser" + ".ts");
const store: typeof StoreModule = await import("../lib/orchestrator/store" + ".ts");
const { buildOrchestratorPrompt }: typeof PromptModule = await import("../lib/orchestrator/prompt" + ".ts");
const decisionsRoute = await import("../app/api/orchestrator/decisions/route" + ".ts");
const decisionPatchRoute = await import("../app/api/orchestrator/decisions/[id]/route" + ".ts");
const resolveRoute = await import("../app/api/orchestrator/decisions/[id]/resolve/route" + ".ts");
const digest = await import("../lib/orchestrator/digest" + ".ts");
const { buildSessionDecisionsPrompt, buildWorkerPrompt } = await import("../lib/orchestrator/prompt" + ".ts");
const { appMessageOf } = await import("../lib/sessions/app-messages" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (?, ?, ?, ?, ?)").run(1, "owner@example.com", "Owner", "admin", "team");
createThread({ id: "t-act", userId: 1, title: "Orchestrator" });
const key = generateApiKey(1, "owner").rawKey;
const req = (path: string, init: RequestInit = {}) => new Request(`http://example.com${path}`, {
  ...init,
  headers: { ...(init.body ? { "Content-Type": "application/json" } : {}), Authorization: `Bearer ${key}` },
});

const actionInput = (title: string) => ({
  threadId: "t-act", userId: 1, title, problem: "The server lost its login, so its scheduled runs fail.",
  options: [], kind: "action" as const, steps: ["SSH to the box", "Run `claude` and /login"],
});

test("parser: an action fence needs no options and carries steps", () => {
  const block = parseDecisionBlock(JSON.stringify({
    kind: "action", title: "Re-log Claude in on the server", problem: "Runs fail without a login.",
    steps: ["SSH in", "Run `claude`\nthen /login", 42],
  }));
  assert.ok(block);
  assert.equal(block.kind, "action");
  assert.deepEqual(block.steps, ["SSH in", "Run `claude` then /login"]);
  assert.deepEqual(block.options, [{ label: "Done" }]);
  assert.equal(block.category, null);
  const choice = parseDecisionBlock(JSON.stringify({ title: "Ship?", problem: "x", options: ["Yes", "No"], steps: ["ignored"] }));
  assert.equal(choice?.kind, "choice");
  assert.deepEqual(choice?.steps, []);
  // A choice still needs options.
  assert.equal(parseDecisionBlock(JSON.stringify({ title: "Ship?", problem: "x" })), null);
  // Real options keep a block a choice whatever its kind says.
  const typed = parseDecisionBlock(JSON.stringify({ type: "task", kind: "action", title: "Pick one", problem: "x", options: ["A", "B"] }));
  assert.equal(typed?.kind, "choice");
  assert.deepEqual(typed?.options.map((o) => o.label), ["A", "B"]);
});

test("API: POST creates an action card without options; the shape tells clients what to offer", async () => {
  const res = await decisionsRoute.POST(req("/api/orchestrator/decisions", {
    method: "POST",
    body: JSON.stringify({ threadId: "t-act", kind: "action", title: "Rotate the API token", problem: "It leaked in a log.", steps: ["Open the vendor dashboard", "Rotate the token", "Paste it into `.env.local`"] }),
  }));
  assert.equal(res.status, 201);
  const { decision } = await res.json() as { decision: StoreModule.OrchestratorDecision };
  assert.equal(decision.kind, "action");
  assert.deepEqual(decision.steps, ["Open the vendor dashboard", "Rotate the token", "Paste it into `.env.local`"]);
  assert.deepEqual(decision.options, [{ label: "Done" }]);
  assert.equal(decision.recommendedIndex, 0);
  assert.deepEqual(decision.allowedActions, ["done", "snooze", "help", "handoff"]);
  assert.equal(decision.awaitingOrchestrator, false);
  assert.equal(decision.snoozed, false);

  const choice = await decisionsRoute.POST(req("/api/orchestrator/decisions", { method: "POST", body: JSON.stringify({ threadId: "t-act", title: "No options", problem: "x" }) }));
  assert.equal(choice.status, 400);
});

test("action cards: Done resolves as done, wakes the orchestrator to verify, and logs time to done", () => {
  const { decision } = store.createOrUpsertDecision(actionInput("Re-log Claude in on the server"));
  // Any answer to an action card is Done.
  const res = store.resolveDecisionAtomic({ id: decision.id, userId: 1, chosenIndex: 3, clientDelivery: true });
  assert.ok(res.ok);
  assert.equal(res.deliveryMessage, `[Decision #${decision.seq} done] Re-log Claude in on the server: user says it's done. Verify.`);
  const confirmed = store.mutateDecision({ id: decision.id, userId: 1, action: "confirm_delivery" });
  assert.ok(confirmed.ok);
  const done = store.getDecision(decision.id)!;
  assert.equal(done.status, "resolved");
  assert.equal(done.chosenLabel, "Done");
  assert.equal(done.actionOutcome, "done");
  assert.equal(typeof done.doneAfterMs, "number");
  assert.ok(done.doneAfterMs! >= 0);
});

test("action cards: I'll do it later snoozes 2h by default, help is counted; 1-3-1 snooze stays 30m", () => {
  const { decision } = store.createOrUpsertDecision(actionInput("Post the announcement"));
  const before = Date.now();
  const snoozed = store.mutateDecision({ id: decision.id, userId: 1, action: "snooze" });
  assert.ok(snoozed.ok);
  const until = Date.parse(snoozed.decision.snoozedUntil!);
  assert.ok(until - before >= 119 * 60_000 && until - before <= 121 * 60_000);
  assert.equal(snoozed.decision.snoozeCount, 1);
  assert.equal(snoozed.decision.actionOutcome, "snoozed");

  const helped = store.mutateDecision({ id: decision.id, userId: 1, action: "help" });
  assert.ok(helped.ok);
  assert.equal(helped.decision.helpCount, 1);
  assert.equal(helped.decision.actionOutcome, "help");
  // Legacy "— Need help:" messages keep the card open for older clients.
  assert.equal(store.noteDecisionChatReply("t-act", 1, `Re: Decision #${decision.seq} (Post the announcement) — Need help: where does it go?`), null);
  assert.equal(store.getDecision(decision.id)!.awaitingOrchestrator, false);
  // Clean "Chat about this" prefix ("Re: Decision #N (<title>): ") marks the card as awaiting the orchestrator.
  assert.equal(store.noteDecisionChatReply("t-act", 1, `Re: Decision #${decision.seq} (Post the announcement): where does it go?`), decision.id);
  assert.equal(store.getDecision(decision.id)!.awaitingOrchestrator, true);

  const { decision: choice } = store.createOrUpsertDecision({ threadId: "t-act", userId: 1, title: "Pick a name", problem: "x", options: [{ label: "A" }, { label: "B" }] });
  const noHelp = store.mutateDecision({ id: choice.id, userId: 1, action: "help" });
  assert.equal(noHelp.ok, false);
  assert.equal(store.getDecision(choice.id)!.helpCount, 0);
  const c = store.mutateDecision({ id: choice.id, userId: 1, action: "snooze" });
  assert.ok(c.ok);
  const mins = (Date.parse(c.decision.snoozedUntil!) - Date.now()) / 60_000;
  assert.ok(mins > 28 && mins <= 30);
  assert.equal(c.decision.kind, "choice");
  assert.equal(c.decision.actionOutcome, null);
});

test("API: PATCH help is accepted", async () => {
  const { decision } = store.createOrUpsertDecision(actionInput("Click approve in the dashboard"));
  const res = await decisionPatchRoute.PATCH(
    req(`/api/orchestrator/decisions/${decision.id}`, { method: "PATCH", body: JSON.stringify({ action: "help" }) }),
    { params: Promise.resolve({ id: decision.id }) },
  );
  assert.equal(res.status, 200);
  assert.equal(store.getDecision(decision.id)!.helpCount, 1);
});

test("chat replies: a 'Re: Decision #N' message moves the card out of pending until the orchestrator acts", () => {
  db.prepare("DELETE FROM orchestrator_decisions WHERE thread_id = 't-act'").run();
  const { decision } = store.createOrUpsertDecision({ threadId: "t-act", userId: 1, title: "Merge the PR?", problem: "x", options: [{ label: "Merge" }, { label: "Hold" }] });
  assert.equal(store.countPendingDecisionsByThread(1).get("t-act"), 1);

  // Not a card reply, or another user's: nothing changes.
  assert.equal(store.noteDecisionChatReply("t-act", 1, "what about decision #1?"), null);
  assert.equal(store.noteDecisionChatReply("t-act", 2, `Re: Decision #${decision.seq} (Merge the PR?) — merge it`), null);

  assert.equal(store.noteDecisionChatReply("t-act", 1, `Re: Decision #${decision.seq} (Merge the PR?) — merge it`), decision.id);
  const waiting = store.getDecision(decision.id)!;
  assert.equal(waiting.status, "pending");
  assert.equal(waiting.awaitingOrchestrator, true);
  assert.equal(store.listDecisions({ threadId: "t-act", userId: 1, status: "pending" }).length, 0);
  assert.equal(store.listDecisions({ threadId: "t-act", userId: 1, status: "awaiting" }).length, 1);
  assert.equal(store.countPendingDecisionsByThread(1).get("t-act"), undefined);
  // A stale client can't tap an option over the chat answer, and undo isn't reopen.
  assert.equal(waiting.canRespond, false);
  assert.deepEqual(waiting.allowedActions, ["reopen"]);
  const tapped = store.resolveDecisionAtomic({ id: decision.id, userId: 1, chosenIndex: 1, clientDelivery: true });
  assert.equal(tapped.ok, false);
  assert.equal(!tapped.ok && tapped.code, "answered_in_chat");
  assert.equal(store.mutateDecision({ id: decision.id, userId: 1, action: "undo" }).ok, false);

  // The orchestrator can put it back...
  const reopened = store.mutateDecision({ id: decision.id, userId: 1, action: "reopen" });
  assert.ok(reopened.ok);
  assert.equal(reopened.decision.awaitingOrchestrator, false);
  assert.equal(store.listDecisions({ threadId: "t-act", userId: 1, status: "pending" }).length, 1);

  // ...or resolve it from its reply.
  store.noteDecisionChatReply("t-act", 1, `Re: Decision #${decision.seq} (Merge the PR?) — merge it`);
  const synced = store.syncDecisionsFromText("t-act", `Merging.\n\`\`\`decision-resolve\n{"seq":${decision.seq},"chosenIndex":0}\n\`\`\``, "msg-act-1");
  assert.equal(synced.resolved, 1);
  const resolved = store.getDecision(decision.id)!;
  assert.equal(resolved.status, "resolved_in_chat");
  assert.equal(resolved.awaitingOrchestrator, false);
});

test("API: the orchestrator's own key closes a card answered in chat with via:chat; scoped keys still can't", async () => {
  const { decision } = store.createOrUpsertDecision({ threadId: "t-act", userId: 1, title: "Ship the board?", problem: "x", options: [{ label: "Ship" }, { label: "Hold" }] });
  store.noteDecisionChatReply("t-act", 1, `Re: Decision #${decision.seq} (Ship the board?) — ship it`);
  const resolve = (k: string, body: Record<string, unknown>) => resolveRoute.POST(
    new Request(`http://example.com/api/orchestrator/decisions/${decision.id}/resolve`, { method: "POST", headers: { Authorization: `Bearer ${k}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    { params: Promise.resolve({ id: decision.id }) },
  );
  // A phone's scoped key claiming via:chat is still a card tap.
  const phone = generateApiKey(1, "phone", ["inbox:read", "inbox:write"]).rawKey;
  const refused = await resolve(phone, { chosenIndex: 0, via: "chat", notifyThread: false });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error, "answered_in_chat");
  // The briefing's call, from the agent's unscoped key: closed, and the agent isn't prompted back.
  const res = await resolve(key, { chosenIndex: 0, via: "chat", notifyThread: false });
  assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
  const d = store.getDecision(decision.id)!;
  assert.equal(d.status, "resolved_in_chat");
  assert.equal(d.chosenLabel, "Ship");
  assert.equal(d.awaitingOrchestrator, false);
});

test("chat replies: an action card answered in chat can be closed with Done by the orchestrator", () => {
  const { decision } = store.createOrUpsertDecision(actionInput("Rotate the key"));
  store.noteDecisionChatReply("t-act", 1, `Re: Decision #${decision.seq} (Rotate the key) — done, rotated`);
  const synced = store.syncDecisionsFromText("t-act", `\`\`\`decision-resolve\n{"seq":${decision.seq},"chosenLabel":"Done"}\n\`\`\``, "msg-act-2");
  assert.equal(synced.resolved, 1);
  const d = store.getDecision(decision.id)!;
  assert.equal(d.status, "resolved_in_chat");
  // Closed by the orchestrator from chat, not the user's own Done tap: no time-to-done.
  assert.equal(d.actionOutcome, "closed_in_chat");
  assert.equal(d.doneAfterMs, null);
});

test("chat replies: a card left waiting on the orchestrator for a day counts as pending again", () => {
  const { decision } = store.createOrUpsertDecision({ threadId: "t-act", userId: 1, title: "Old ask", problem: "x", options: [{ label: "A" }, { label: "B" }] });
  store.noteDecisionChatReply("t-act", 1, `Re: Decision #${decision.seq} (Old ask) — A`);
  assert.equal(store.getDecision(decision.id)!.awaitingOrchestrator, true);
  db.prepare("UPDATE orchestrator_decisions SET chat_answered_at = strftime('%Y-%m-%d %H:%M:%f', 'now', '-25 hours') WHERE id = ?").run(decision.id);
  const back = store.getDecision(decision.id)!;
  assert.equal(back.awaitingOrchestrator, false);
  assert.equal(back.canRespond, true);
  assert.ok(store.listDecisions({ threadId: "t-act", userId: 1, status: "pending" }).some((d) => d.id === decision.id));
  assert.equal(store.listDecisions({ threadId: "t-act", userId: 1, status: "awaiting" }).some((d) => d.id === decision.id), false);
  // A new reply restarts the hold.
  store.noteDecisionChatReply("t-act", 1, `Re: Decision #${decision.seq} (Old ask) — B after all`);
  assert.equal(store.getDecision(decision.id)!.awaitingOrchestrator, true);
});

test("briefing: action cards for tasks, 1-3-1 for choices, and how to close a card answered in chat", () => {
  const brief = buildOrchestratorPrompt({ threadId: "t-act", apiBaseUrl: "http://127.0.0.1:3017" });
  assert.ok(brief.includes('action card: kind "action" plus steps'));
  assert.match(brief, /\[Decision #N done\]/);
  assert.match(brief, /Re: Decision #N/);
  assert.match(brief, /action: "reopen"/);
});

test("hand-off: 'I'll take it from here' closes the card for good with its own outcome and a one-time message", () => {
  db.prepare("DELETE FROM orchestrator_decisions WHERE thread_id = 't-act'").run();
  const { decision } = store.createOrUpsertDecision(actionInput("Publish the add-on page"));
  assert.equal(store.countPendingDecisionsByThread(1).get("t-act"), 1);
  const res = store.resolveDecisionAtomic({ id: decision.id, userId: 1, handoff: true, clientDelivery: true });
  assert.ok(res.ok);
  const msg = res.deliveryMessage!;
  assert.equal(msg, `[Decision #${decision.seq} handed off] Publish the add-on page: the user is taking it from here. Your part is done: do not verify it, follow up on it, or schedule a check-in.`);
  assert.doesNotMatch(msg, /Verify\./);
  assert.equal(appMessageOf(msg)?.label, `Card #${decision.seq} handed off`);
  assert.ok(store.mutateDecision({ id: decision.id, userId: 1, action: "confirm_delivery" }).ok);

  const d = store.getDecision(decision.id)!;
  assert.equal(d.status, "resolved");
  assert.equal(d.actionOutcome, "handed_off");
  assert.equal(d.chosenLabel, "I'll take it from here");
  assert.equal(d.chosenIndex, null);
  assert.equal(d.doneAfterMs, null);
  // Gone from the deck, the counts, and anything that re-surfaces open cards.
  assert.equal(store.countPendingDecisionsByThread(1).get("t-act"), undefined);
  assert.equal(store.listDecisions({ threadId: "t-act", userId: 1, status: "pending" }).length, 0);
  assert.equal(store.listDecisions({ threadId: "t-act", userId: 1, status: "awaiting" }).length, 0);
  // Told once: a second tap is refused and sends nothing.
  const again = store.resolveDecisionAtomic({ id: decision.id, userId: 1, handoff: true, clientDelivery: true });
  assert.equal(again.ok, false);
  assert.equal(!again.ok && again.code, "already_resolved");
  // The compaction digest lists it as handed off, not as an open card.
  const text = digest.buildOrchestratorDigest("t-act", 1).text;
  assert.match(text, /Open decision cards \(0 pending/);
  assert.match(text, /handed off: the user finishes it; don't follow up/);
  assert.doesNotMatch(text, /Verify\./);

  // Only action cards can be handed off.
  const { decision: choice } = store.createOrUpsertDecision({ threadId: "t-act", userId: 1, title: "Pick", problem: "x", options: [{ label: "A" }, { label: "B" }] });
  const bad = store.resolveDecisionAtomic({ id: choice.id, userId: 1, handoff: true, clientDelivery: true });
  assert.equal(bad.ok, false);
  assert.equal(store.getDecision(choice.id)!.status, "pending");
});

test("API: POST resolve { outcome: 'handoff' } hands off; an empty body is still Done for old clients", async () => {
  db.prepare("DELETE FROM orchestrator_decisions WHERE thread_id = 't-act'").run();
  const { decision: a } = store.createOrUpsertDecision(actionInput("Approve the payout"));
  const res = await resolveRoute.POST(
    req(`/api/orchestrator/decisions/${a.id}/resolve`, { method: "POST", body: JSON.stringify({ outcome: "handoff", clientDelivery: true }) }),
    { params: Promise.resolve({ id: a.id }) },
  );
  assert.equal(res.status, 202);
  const body = await res.json() as { deliveryMessage: string; pendingClientDelivery: boolean };
  assert.match(body.deliveryMessage, /handed off\]/);
  assert.equal(body.pendingClientDelivery, true);
  assert.equal(store.getDecision(a.id)!.actionOutcome, "handed_off");

  const { decision: b } = store.createOrUpsertDecision(actionInput("Approve the refund"));
  const old = await resolveRoute.POST(
    req(`/api/orchestrator/decisions/${b.id}/resolve`, { method: "POST", body: JSON.stringify({ clientDelivery: true }) }),
    { params: Promise.resolve({ id: b.id }) },
  );
  assert.equal(old.status, 202);
  const oldBody = await old.json() as { deliveryMessage: string };
  assert.match(oldBody.deliveryMessage, /done\] Approve the refund: user says it's done\. Verify\./);
  assert.equal(store.getDecision(b.id)!.actionOutcome, "done");
});

test("snooze: a snoozed action card leaves the deck and the counts until the snooze ends, and can come back early", async () => {
  db.prepare("DELETE FROM orchestrator_decisions WHERE thread_id = 't-act'").run();
  const { decision } = store.createOrUpsertDecision(actionInput("Turn on the beta setting"));
  assert.equal(store.countPendingDecisionsByThread(1).get("t-act"), 1);
  // Old clients call the same PATCH.
  const res = await decisionPatchRoute.PATCH(
    req(`/api/orchestrator/decisions/${decision.id}`, { method: "PATCH", body: JSON.stringify({ action: "snooze" }) }),
    { params: Promise.resolve({ id: decision.id }) },
  );
  assert.equal(res.status, 200);
  const { decision: snoozed } = await res.json() as { decision: StoreModule.OrchestratorDecision };
  assert.equal(snoozed.snoozed, true);
  assert.equal(snoozed.status, "pending");
  assert.deepEqual(snoozed.allowedActions, ["done", "handoff", "help", "unsnooze"]);
  assert.equal(store.countPendingDecisionsByThread(1).get("t-act"), undefined);
  assert.equal(store.countPendingDecisionsByThread(1, ["t-act"]).get("t-act"), undefined);
  // Still listed (status=all and pending) so clients can show it as snoozed; the digest says so.
  assert.equal(store.listDecisions({ threadId: "t-act", userId: 1, status: "pending" }).length, 1);
  assert.match(digest.buildOrchestratorDigest("t-act", 1).text, /snoozed until \d{4}-/);

  // When the snooze ends it counts again.
  db.prepare("UPDATE orchestrator_decisions SET snoozed_until = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), decision.id);
  assert.equal(store.getDecision(decision.id)!.snoozed, false);
  assert.equal(store.countPendingDecisionsByThread(1).get("t-act"), 1);

  // Snooze again, then bring it back early.
  assert.ok(store.mutateDecision({ id: decision.id, userId: 1, action: "snooze" }).ok);
  assert.equal(store.countPendingDecisionsByThread(1).get("t-act"), undefined);
  const back = await decisionPatchRoute.PATCH(
    req(`/api/orchestrator/decisions/${decision.id}`, { method: "PATCH", body: JSON.stringify({ action: "unsnooze" }) }),
    { params: Promise.resolve({ id: decision.id }) },
  );
  assert.equal(back.status, 200);
  assert.equal(store.getDecision(decision.id)!.snoozed, false);
  assert.equal(store.countPendingDecisionsByThread(1).get("t-act"), 1);
  assert.equal(store.mutateDecision({ id: decision.id, userId: 1, action: "unsnooze" }).ok, false);

  // A 1-3-1 "Later" stays in the deck and the count, at the back of the queue.
  const { decision: choice } = store.createOrUpsertDecision({ threadId: "t-act", userId: 1, title: "Pick a name", problem: "x", options: [{ label: "A" }, { label: "B" }] });
  assert.ok(store.mutateDecision({ id: choice.id, userId: 1, action: "snooze" }).ok);
  assert.equal(store.getDecision(choice.id)!.snoozed, false);
  assert.equal(store.countPendingDecisionsByThread(1).get("t-act"), 2);
});

test("briefing: action cards only when blocked, hand-offs in prose, with an example of each, for every briefing", () => {
  const rule = "File an action card only when you cannot continue until the user does the step. When your part is finished and what remains is the user's, say so in your reply instead, with no card and no scheduled check-in.";
  const orch = buildOrchestratorPrompt({ threadId: "t-act", apiBaseUrl: "http://127.0.0.1:3017" });
  const session = buildSessionDecisionsPrompt();
  const worker = buildWorkerPrompt({ threadId: "w", parentThreadId: "t-act", topThreadId: "t-act", apiBaseUrl: "http://127.0.0.1:3017" });
  for (const brief of [orch, session, worker]) assert.ok(brief.includes(rule));
  for (const brief of [orch, session]) {
    assert.match(brief, /turn on a setting before you can test, so that is an action card/);
    assert.match(brief, /reviews and publishes it, so that is one sentence in your reply/);
    assert.match(brief, /\[Decision #N handed off\]/);
    assert.ok(brief.includes('The user taps "I did it"'));
    assert.ok(brief.includes('If the user taps "Dismiss" instead'));
  }
  assert.ok(digest.apiCheatSheet("t-act").some((l: string) => l.includes(rule)));
});

test("UI: action card buttons use the final Decision #43 labels, one Dismiss button, and a clean chat prefill", async () => {
  const panelPath = resolve(import.meta.dirname, "../components/orchestrator/decisions-panel.tsx");
  const panelSrc = readFileSync(panelPath, "utf8");
  const userStorageUrl = pathToFileURL(resolve(import.meta.dirname, "../lib/user-storage.ts")).href;
  const badgeUrl = pathToFileURL(resolve(import.meta.dirname, "../lib/orchestrator/badge.ts")).href;
  const chipStubPath = join(dataDir, "decision-chip-stub.mjs");
  writeFileSync(chipStubPath, 'export const FOCUS_DECISION_EVENT = "agents:focus-decision";\n');

  const rewritten = panelSrc
    .replace('"@/lib/user-storage"', JSON.stringify(userStorageUrl))
    .replace('"@/lib/orchestrator/badge"', JSON.stringify(badgeUrl))
    .replace('"./decision-chip"', JSON.stringify(pathToFileURL(chipStubPath).href));
  const js = ts.transpileModule(rewritten, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText
    .replace(/from "(react(?:\/jsx-runtime)?)"/g, (_, spec: string) => `from ${JSON.stringify(import.meta.resolve(spec))}`);
  const compiledPath = join(dataDir, "decisions-panel.mjs");
  writeFileSync(compiledPath, js);
  const panelMod = await import(pathToFileURL(compiledPath).href) as {
    ActionCardButtons: React.ComponentType<{
      canRespond: boolean;
      isBusy: boolean;
      onDone: () => void;
      onSnooze: () => void;
      onChat?: () => void;
      onDismiss: () => void;
    }>;
    actionCardChatPrefill: (seq: number, title: string) => string;
  };

  const noop = () => {};
  const html = renderToStaticMarkup(createElement(panelMod.ActionCardButtons, {
    canRespond: true,
    isBusy: false,
    onDone: noop,
    onSnooze: noop,
    onChat: noop,
    onDismiss: noop,
  }));
  const labels = Array.from(html.matchAll(/<button\b[^>]*>(.*?)<\/button>/g), (m) => m[1].replace(/&#x27;/g, "'"));
  assert.deepEqual(labels, ["I did it", "I'll do it later", "Chat about this", "Dismiss"]);
  assert.equal(labels.filter((l) => l === "Dismiss").length, 1, "action cards must render exactly one Dismiss button");
  for (const oldLabel of ["✓ Done", "Can't right now", "Need help", "I'll take it from here"]) {
    assert.equal(html.includes(oldLabel), false, `old label "${oldLabel}" must not appear`);
  }

  // Without onChat, only 3 buttons render.
  const noChatHtml = renderToStaticMarkup(createElement(panelMod.ActionCardButtons, {
    canRespond: true,
    isBusy: false,
    onDone: noop,
    onSnooze: noop,
    onDismiss: noop,
  }));
  const noChatLabels = Array.from(noChatHtml.matchAll(/<button\b[^>]*>(.*?)<\/button>/g), (m) => m[1].replace(/&#x27;/g, "'"));
  assert.deepEqual(noChatLabels, ["I did it", "I'll do it later", "Dismiss"]);

  // Busy state replaces primary label and disables I did it + Dismiss.
  const busyHtml = renderToStaticMarkup(createElement(panelMod.ActionCardButtons, {
    canRespond: true,
    isBusy: true,
    onDone: noop,
    onSnooze: noop,
    onChat: noop,
    onDismiss: noop,
  }));
  assert.ok(busyHtml.includes(">Routing…</button>"));

  // Clean composer prefix for "Chat about this".
  const prefill = panelMod.actionCardChatPrefill(43, "Rotate the API token");
  assert.equal(prefill, "Re: Decision #43 (Rotate the API token): ");
  assert.equal(prefill.includes("Need help"), false);
});
