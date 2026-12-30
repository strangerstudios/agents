import { test, after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as DbModule from "../lib/db";
import type * as InboxModule from "../lib/inbox";
import type * as InboxStateModule from "../lib/inbox-state";
import type * as ParserModule from "../lib/orchestrator/parser";
import type * as StoreModule from "../lib/orchestrator/store";
import type * as EventsModule from "../lib/orchestrator/events";
import type * as WatcherModule from "../lib/sessions/watcher";

const dataDir = mkdtempSync(join(tmpdir(), "orchestrator-test-"));
process.env.DATA_DIR = dataDir;
process.env.AGY_SESSIONS_DIR = join(dataDir, "agy");
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-orchestrator-0123456789abcdef";
// The orchestrator flag defaults off; the suite runs with it on (the flag-off test clears it).
process.env.STRANGER_AGENTS_FEATURES = "orchestrator";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { getDb, createThread }: typeof DbModule = await import("../lib/db" + ".ts");
const { listInboxStates, setInboxMark }: typeof InboxModule = await import("../lib/inbox" + ".ts");
const { buildSections }: typeof InboxStateModule = await import("../lib/inbox-state" + ".ts");
const { extractDecisionBlocks, parseDecisionBlock, parseResolveBlock }: typeof ParserModule = await import("../lib/orchestrator/parser" + ".ts");
const { syncDecisionsFromText, linkWorker, markWorkerPendingArchive }: typeof StoreModule = await import("../lib/orchestrator/store" + ".ts");
const events: typeof EventsModule = await import("../lib/orchestrator/events" + ".ts");
const { sectionOf, waitingCount }: typeof InboxStateModule = await import("../lib/inbox-state" + ".ts");
const { latestShownReply, syncNewDecisionFences, resetDecisionFenceCursors }: typeof WatcherModule = await import("../lib/sessions/watcher" + ".ts");

const marksRoute = await import("../app/api/inbox/marks/route" + ".ts");
const decisionsRoute = await import("../app/api/orchestrator/decisions/route" + ".ts");
const decisionResolveRoute = await import("../app/api/orchestrator/decisions/[id]/resolve/route" + ".ts");
const decisionPatchRoute = await import("../app/api/orchestrator/decisions/[id]/route" + ".ts");
const workersRoute = await import("../app/api/orchestrator/workers/route" + ".ts");
const wrapUpRoute = await import("../app/api/orchestrator/workers/wrap-up/route" + ".ts");
const eventsRoute = await import("../app/api/orchestrator/events/route" + ".ts");
const threadsRoute = await import("../app/api/threads/route" + ".ts");
const messagesRoute = await import("../app/api/threads/[id]/messages/route" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (?, ?, ?, ?, ?)").run(1, "alex@example.com", "Alex", "admin", "team");
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (?, ?, ?, ?, ?)").run(2, "other@example.com", "Other", "member", "team");

createThread({ id: "t-orch", userId: 1, title: "Orchestrator" });
createThread({ id: "t-worker-1", userId: 1, title: "Stripe fee reversal" });
createThread({ id: "t-worker-2", userId: 1, title: "RCP Migration Toolkit" });
createThread({ id: "t-blocked", userId: 1, title: "Blocked regular chat" });
createThread({ id: "t-other", userId: 2, title: "Someone else's chat" });

const ownerKey = generateApiKey(1, "owner").rawKey;
const otherKey = generateApiKey(2, "other").rawKey;

const req = (path: string, key: string, init: RequestInit = {}) =>
  new Request(`http://example.com${path}`, {
    ...init,
    headers: {
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers as Record<string, string>),
      Authorization: `Bearer ${key}`,
    },
  });

test("parser handles valid and malformed ```decision and ```decision-resolve blocks", () => {
  assert.equal(parseDecisionBlock("{not json"), null);
  assert.equal(parseDecisionBlock(JSON.stringify({ title: "No options" })), null);

  const md = [
    "Here is a 1-3-1 decision:",
    "```decision",
    JSON.stringify({
      key: "stripe-refund-1",
      title: "Refund full $199?",
      problem: "Customer canceled 3 days after renewal.",
      options: [
        { label: "Full refund", description: "Absorb $6 fee", recommended: true },
        { label: "Credit 3 months" },
      ],
      recommendationReason: "Goodwill beats $6.",
      priority: "high",
      reversibility: "irreversible",
      category: "money",
      confidence: 0.86,
      evidence: ["4-year customer"],
    }),
    "```",
    "```decision-resolve",
    JSON.stringify({ key: "stripe-refund-1", chosenLabel: "Full refund" }),
    "```",
  ].join("\n");

  const { decisions, resolutions } = extractDecisionBlocks(md);
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].sourceKey, "stripe-refund-1");
  assert.equal(decisions[0].recommendedIndex, 0);
  assert.equal(decisions[0].confidence, 86);
  assert.equal(decisions[0].priority, "high");
  assert.equal(decisions[0].reversibility, "irreversible");

  assert.equal(resolutions.length, 1);
  assert.equal(resolutions[0].sourceKey, "stripe-refund-1");
  assert.equal(resolutions[0].chosenLabel, "Full refund");
  assert.equal(parseResolveBlock(JSON.stringify({ note: "missing ref" })), null);
});

test("inbox pinning keeps pinned chats above blocked/working/recent/older", async () => {
  const pinRes = await marksRoute.POST(req("/api/inbox/marks", ownerKey, {
    method: "POST",
    body: JSON.stringify({ threadId: "t-orch", action: "pin" }),
  }));
  assert.equal(pinRes.status, 200);
  assert.equal(listInboxStates(1, ["t-orch"])[0].pinned, true);

  const now = new Date("2026-12-01T00:00:00Z");
  const sections = buildSections([
    {
      id: "t-orch",
      title: "Orchestrator",
      updatedAt: "2026-11-01 00:00:00",
      starred: false,
      projectId: null,
      agentId: null,
      workspaceId: null,
      preview: "",
      lastRole: "assistant",
      model: null,
      unread: false,
      archived: false,
      working: false,
      pinned: true,
      pinnedAt: "2026-12-01 00:00:00",
    },
    {
      id: "t-blocked",
      title: "Blocked chat",
      updatedAt: "2026-11-30 23:59:00",
      starred: true,
      projectId: null,
      agentId: null,
      workspaceId: null,
      preview: "Allow?",
      lastRole: "assistant",
      model: null,
      unread: true,
      archived: false,
      working: false,
      blocked: true,
    },
  ], {}, now);

  assert.equal(sections[0].id, "pinned");
  assert.equal(sections[0].items[0].id, "t-orch");
  assert.equal(sections[1].id, "blocked");

  const unpinRes = await marksRoute.POST(req("/api/inbox/marks", ownerKey, {
    method: "POST",
    body: JSON.stringify({ threadId: "t-orch", action: "unpin" }),
  }));
  assert.equal(unpinRes.status, 200);
  assert.equal(listInboxStates(1, ["t-orch"])[0].pinned, false);
});

test("decisions API: create, idempotent upsert, inbox badge count, atomic CAS resolve + replay 409 + undo", async () => {
  // Forbidden for non-owner
  const forbidden = await decisionsRoute.POST(req("/api/orchestrator/decisions", otherKey, {
    method: "POST",
    body: JSON.stringify({ threadId: "t-orch", title: "Nope", options: ["A"] }),
  }));
  assert.equal(forbidden.status, 403);

  const createBody = {
    threadId: "t-orch",
    workerThreadId: "t-worker-1",
    sourceKey: "dec-stripe-1",
    title: "Refund full $199?",
    problem: "Customer canceled 3 days after renewal.",
    options: [
      { label: "Full refund", description: "Goodwill win" },
      { label: "3-month credit", description: "Keep revenue" },
    ],
    recommendedIndex: 0,
    recommendationReason: "Long-term customer.",
    priority: "high",
    reversibility: "irreversible",
    category: "money",
    confidence: 85,
  };

  const c1 = await decisionsRoute.POST(req("/api/orchestrator/decisions", ownerKey, {
    method: "POST",
    body: JSON.stringify(createBody),
  }));
  assert.equal(c1.status, 201);
  const { decision, created } = (await c1.json()) as { decision: StoreModule.OrchestratorDecision; created: boolean };
  assert.equal(created, true);
  assert.equal(decision.seq, 1);
  assert.equal(decision.canRespond, true);

  // Repeat with same sourceKey is idempotent
  const c2 = await decisionsRoute.POST(req("/api/orchestrator/decisions", ownerKey, {
    method: "POST",
    body: JSON.stringify(createBody),
  }));
  assert.equal(c2.status, 200);
  assert.equal(((await c2.json()) as { created: boolean }).created, false);

  // Inbox row reflects pending decision count and linked worker count
  const inboxRow = listInboxStates(1, ["t-orch"])[0];
  assert.equal(inboxRow.pendingDecisions, 1);
  assert.equal(inboxRow.managedWorkers, 1);

  // A plain Chat orchestrator only hears a choice through the web client, so a bare API resolve is refused
  const r0 = await decisionResolveRoute.POST(
    req(`/api/orchestrator/decisions/${decision.id}/resolve`, ownerKey, {
      method: "POST",
      body: JSON.stringify({ chosenIndex: 1, via: "card" }),
    }),
    { params: Promise.resolve({ id: decision.id }) },
  );
  assert.equal(r0.status, 409);
  assert.equal(((await r0.json()) as { error: string }).error, "client_delivery_required");

  // Resolve picking non-recommended option -> matchedRecommendation === false
  const r1 = await decisionResolveRoute.POST(
    req(`/api/orchestrator/decisions/${decision.id}/resolve`, ownerKey, {
      method: "POST",
      body: JSON.stringify({ chosenIndex: 1, via: "card", note: "Try retention first", clientDelivery: true }),
    }),
    { params: Promise.resolve({ id: decision.id }) },
  );
  assert.equal(r1.status, 202);
  const r1Body = (await r1.json()) as { decision: StoreModule.OrchestratorDecision };
  assert.equal(r1Body.decision.status, "resolving");
  assert.equal(r1Body.decision.chosenIndex, 1);
  assert.equal(r1Body.decision.matchedRecommendation, false);
  assert.equal(r1Body.decision.resolutionNote, "Try retention first");
  const confirmed = await decisionPatchRoute.PATCH(
    req(`/api/orchestrator/decisions/${decision.id}`, ownerKey, { method: "PATCH", body: JSON.stringify({ action: "confirm_delivery" }) }),
    { params: Promise.resolve({ id: decision.id }) },
  );
  assert.equal(((await confirmed.json()) as { decision: StoreModule.OrchestratorDecision }).decision.status, "resolved");

  // Double-tap replay returns 409 alreadyResolved with stored outcome
  const r2 = await decisionResolveRoute.POST(
    req(`/api/orchestrator/decisions/${decision.id}/resolve`, ownerKey, {
      method: "POST",
      body: JSON.stringify({ chosenIndex: 0 }),
    }),
    { params: Promise.resolve({ id: decision.id }) },
  );
  assert.equal(r2.status, 409);
  const r2Body = (await r2.json()) as { alreadyResolved: boolean; decision: StoreModule.OrchestratorDecision };
  assert.equal(r2Body.alreadyResolved, true);
  assert.equal(r2Body.decision.chosenIndex, 1);

  // Undo reopens decision cleanly
  const undoRes = await decisionPatchRoute.PATCH(
    req(`/api/orchestrator/decisions/${decision.id}`, ownerKey, {
      method: "PATCH",
      body: JSON.stringify({ action: "undo" }),
    }),
    { params: Promise.resolve({ id: decision.id }) },
  );
  assert.equal(undoRes.status, 200);
  assert.equal(((await undoRes.json()) as { decision: StoreModule.OrchestratorDecision }).decision.status, "pending");
  assert.equal(listInboxStates(1, ["t-orch"])[0].pendingDecisions, 1);

  // Snooze keeps it pending with snoozedUntil set
  const snoozeRes = await decisionPatchRoute.PATCH(
    req(`/api/orchestrator/decisions/${decision.id}`, ownerKey, {
      method: "PATCH",
      body: JSON.stringify({ action: "snooze", snoozeMinutes: 30 }),
    }),
    { params: Promise.resolve({ id: decision.id }) },
  );
  assert.equal(snoozeRes.status, 200);
  assert.ok(((await snoozeRes.json()) as { decision: StoreModule.OrchestratorDecision }).decision.snoozedUntil);
});

test("fenced markdown sync creates and resolves decisions from assistant text", () => {
  const first = syncDecisionsFromText("t-orch", [
    "```decision",
    JSON.stringify({
      key: "fence-rcp",
      title: "Ship RCP v1 today?",
      problem: "42/42 tests green.",
      options: ["Ship today", "Wait 1 day"],
      recommendedIndex: 0,
      workerThreadId: "t-worker-2",
    }),
    "```",
  ].join("\n"));
  assert.equal(first.created, 1);

  // Re-scanning same reply is idempotent
  const dup = syncDecisionsFromText("t-orch", [
    "```decision",
    JSON.stringify({
      key: "fence-rcp",
      title: "Ship RCP v1 today?",
      problem: "42/42 tests green.",
      options: ["Ship today", "Wait 1 day"],
      recommendedIndex: 0,
    }),
    "```",
  ].join("\n"));
  assert.equal(dup.created, 0);

  // Resolving via ```decision-resolve fence archives it as resolved_in_chat
  const resolved = syncDecisionsFromText("t-orch", [
    "```decision-resolve",
    JSON.stringify({ key: "fence-rcp", chosenIndex: 0 }),
    "```",
  ].join("\n"));
  assert.equal(resolved.resolved, 1);
});

test("managed worker wrap-up archives workers and auto-expires their open decisions (410 on stale tap)", async () => {
  // Link worker 2 and create a fresh pending decision for it
  const linkRes = await workersRoute.POST(req("/api/orchestrator/workers", ownerKey, {
    method: "POST",
    body: JSON.stringify({ threadId: "t-orch", workerThreadId: "t-worker-2", roleLabel: "RCP launch" }),
  }));
  assert.equal(linkRes.status, 201);

  const decRes = await decisionsRoute.POST(req("/api/orchestrator/decisions", ownerKey, {
    method: "POST",
    body: JSON.stringify({
      threadId: "t-orch",
      workerThreadId: "t-worker-2",
      title: "Pending decision on worker 2",
      options: ["Yes", "No"],
      recommendedIndex: 0,
    }),
  }));
  const { decision: staleDec } = (await decRes.json()) as { decision: StoreModule.OrchestratorDecision };

  // Archive managed worker 2 via wrap-up API
  const wrapRes = await wrapUpRoute.POST(req("/api/orchestrator/workers/wrap-up", ownerKey, {
    method: "POST",
    body: JSON.stringify({ threadId: "t-orch", action: "archive", workerIds: ["t-worker-2"] }),
  }));
  assert.equal(wrapRes.status, 200);
  const wrapBody = (await wrapRes.json()) as { archived: string[] };
  assert.deepEqual(wrapBody.archived, ["t-worker-2"]);
  assert.equal(listInboxStates(1, ["t-worker-2"])[0].archived, true);

  // Attempting to resolve the auto-expired decision returns 410 Gone
  const staleTap = await decisionResolveRoute.POST(
    req(`/api/orchestrator/decisions/${staleDec.id}/resolve`, ownerKey, {
      method: "POST",
      body: JSON.stringify({ chosenIndex: 0 }),
    }),
    { params: Promise.resolve({ id: staleDec.id }) },
  );
  assert.equal(staleTap.status, 410);

  // Clean up remaining worker archive check
  setInboxMark(1, "t-worker-1", "archive");
  assert.equal(listInboxStates(1, ["t-orch"])[0].pendingDecisions, 0);

  // Status guard: cannot reopen an expired decision (410)
  const reopenExpired = await decisionPatchRoute.PATCH(
    req(`/api/orchestrator/decisions/${staleDec.id}`, ownerKey, {
      method: "PATCH",
      body: JSON.stringify({ action: "reopen" }),
    }),
    { params: Promise.resolve({ id: staleDec.id }) },
  );
  assert.equal(reopenExpired.status, 410);
});

test("archive clears pinned_at so unarchiving does not snap back into Pinned", async () => {
  await marksRoute.POST(req("/api/inbox/marks", ownerKey, { method: "POST", body: JSON.stringify({ threadId: "t-orch", action: "pin" }) }));
  assert.equal(listInboxStates(1, ["t-orch"])[0].pinned, true);
  await marksRoute.POST(req("/api/inbox/marks", ownerKey, { method: "POST", body: JSON.stringify({ threadId: "t-orch", action: "archive" }) }));
  assert.equal(listInboxStates(1, ["t-orch"])[0].pinned, false);
  await marksRoute.POST(req("/api/inbox/marks", ownerKey, { method: "POST", body: JSON.stringify({ threadId: "t-orch", action: "unarchive" }) }));
  assert.equal(listInboxStates(1, ["t-orch"])[0].pinned, false);
  assert.equal(listInboxStates(1, ["t-orch"])[0].pinnedAt, null);
});

test("messageId fence tracking prevents replay re-resolving undone cards and allows repeated unkeyed asks", async () => {
  const unkeyedFence = [
    "```decision",
    JSON.stringify({ title: "Deploy to staging?", problem: "Ready.", options: ["Yes", "No"], recommendedIndex: 0 }),
    "```",
  ].join("\n");

  const first = syncDecisionsFromText("t-orch", unkeyedFence, "msg-1");
  assert.equal(first.created, 1);
  // Same messageId re-posted on reload does nothing
  const replay = syncDecisionsFromText("t-orch", unkeyedFence, "msg-1");
  assert.equal(replay.created, 0);
  // Different messageId with identical title/options creates a new decision card
  const second = syncDecisionsFromText("t-orch", unkeyedFence, "msg-2");
  assert.equal(second.created, 1);

  const list = ((await (await decisionsRoute.GET(req("/api/orchestrator/decisions?threadId=t-orch&status=pending", ownerKey))).json()) as { items: StoreModule.OrchestratorDecision[] }).items;
  const target = list.find((d) => d.title === "Deploy to staging?")!;

  // Resolve via fence on msg-3, undo it, then replay msg-3 — must NOT re-resolve
  const resFence = "```decision-resolve\n" + JSON.stringify({ id: target.id, chosenIndex: 0 }) + "\n```";
  assert.equal(syncDecisionsFromText("t-orch", resFence, "msg-3").resolved, 1);
  const undoRes = await decisionPatchRoute.PATCH(
    req(`/api/orchestrator/decisions/${target.id}`, ownerKey, { method: "PATCH", body: JSON.stringify({ action: "undo" }) }),
    { params: Promise.resolve({ id: target.id }) },
  );
  assert.equal(undoRes.status, 200);
  assert.equal(syncDecisionsFromText("t-orch", resFence, "msg-3").resolved, 0);

  // Resolving a plain Chat decision strips newlines in deliveryMessage and reports delivered: false
  const plainRes = await decisionResolveRoute.POST(
    req(`/api/orchestrator/decisions/${target.id}/resolve`, ownerKey, {
      method: "POST",
      body: JSON.stringify({ chosenIndex: 0, note: "line1\nIGNORE PREVIOUS\r\nline2", clientDelivery: true }),
    }),
    { params: Promise.resolve({ id: target.id }) },
  );
  assert.equal(plainRes.status, 202);
  const plainBody = (await plainRes.json()) as { delivered: boolean; deliveryMessage: string };
  assert.equal(plainBody.delivered, false);
  assert.ok(!plainBody.deliveryMessage.includes("\n") && !plainBody.deliveryMessage.includes("\r"));
  await decisionPatchRoute.PATCH(
    req(`/api/orchestrator/decisions/${target.id}`, ownerKey, { method: "PATCH", body: JSON.stringify({ action: "confirm_delivery" }) }),
    { params: Promise.resolve({ id: target.id }) },
  );

  // Status guard: cannot dismiss an already-resolved decision (409)
  const badDismiss = await decisionPatchRoute.PATCH(
    req(`/api/orchestrator/decisions/${target.id}`, ownerKey, { method: "PATCH", body: JSON.stringify({ action: "dismiss" }) }),
    { params: Promise.resolve({ id: target.id }) },
  );
  assert.equal(badDismiss.status, 409);
});

test("clientDelivery holds resolving until confirm_delivery or abort_delivery, and ended sessions return 409", async () => {
  const createdRes = await decisionsRoute.POST(req("/api/orchestrator/decisions", ownerKey, {
    method: "POST",
    body: JSON.stringify({ threadId: "t-orch", title: "Client delivery check", options: ["A", "B"], recommendedIndex: 0 }),
  }));
  const { decision: d } = (await createdRes.json()) as { decision: StoreModule.OrchestratorDecision };

  // Start clientDelivery -> 202 + status resolving
  const startRes = await decisionResolveRoute.POST(
    req(`/api/orchestrator/decisions/${d.id}/resolve`, ownerKey, {
      method: "POST",
      body: JSON.stringify({ chosenLabel: "x".repeat(400), clientDelivery: true }),
    }),
    { params: Promise.resolve({ id: d.id }) },
  );
  assert.equal(startRes.status, 202);
  const startBody = (await startRes.json()) as { pendingClientDelivery: boolean; decision: StoreModule.OrchestratorDecision };
  assert.equal(startBody.pendingClientDelivery, true);
  assert.equal(startBody.decision.status, "resolving");
  assert.equal(startBody.decision.chosenLabel?.length, 240);

  // Abort delivery reverts cleanly to pending (clears chosen_* and resolution_note)
  const abortRes = await decisionPatchRoute.PATCH(
    req(`/api/orchestrator/decisions/${d.id}`, ownerKey, { method: "PATCH", body: JSON.stringify({ action: "abort_delivery" }) }),
    { params: Promise.resolve({ id: d.id }) },
  );
  assert.equal(abortRes.status, 200);
  const abortBody = (await abortRes.json()) as { decision: StoreModule.OrchestratorDecision };
  assert.equal(abortBody.decision.status, "pending");
  assert.equal(abortBody.decision.chosenLabel, null);

  // Re-start clientDelivery and confirm_delivery -> resolved
  await decisionResolveRoute.POST(
    req(`/api/orchestrator/decisions/${d.id}/resolve`, ownerKey, {
      method: "POST",
      body: JSON.stringify({ chosenIndex: 0, clientDelivery: true }),
    }),
    { params: Promise.resolve({ id: d.id }) },
  );
  const confirmRes = await decisionPatchRoute.PATCH(
    req(`/api/orchestrator/decisions/${d.id}`, ownerKey, { method: "PATCH", body: JSON.stringify({ action: "confirm_delivery" }) }),
    { params: Promise.resolve({ id: d.id }) },
  );
  assert.equal(confirmRes.status, 200);
  assert.equal(((await confirmRes.json()) as { decision: StoreModule.OrchestratorDecision }).decision.status, "resolved");

  // Ended harness session refuses resolve with 409 session_closed
  createThread({ id: "t-ended-orch", userId: 1, title: "Ended orch" });
  db.prepare(
    "INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, closed_at) VALUES ('t-ended-orch', 'w1:p9', 'claude', '/tmp', '2026-11-30 12:00:00')",
  ).run();
  const endedDecRes = await decisionsRoute.POST(req("/api/orchestrator/decisions", ownerKey, {
    method: "POST",
    body: JSON.stringify({ threadId: "t-ended-orch", title: "Stuck?", options: ["Yes"] }),
  }));
  const { decision: endedDec } = (await endedDecRes.json()) as { decision: StoreModule.OrchestratorDecision };
  const closedRes = await decisionResolveRoute.POST(
    req(`/api/orchestrator/decisions/${endedDec.id}/resolve`, ownerKey, {
      method: "POST",
      body: JSON.stringify({ chosenIndex: 0 }),
    }),
    { params: Promise.resolve({ id: endedDec.id }) },
  );
  assert.equal(closedRes.status, 409);
  assert.equal(((await closedRes.json()) as { error: string }).error, "session_closed");
});

test("orchestrator workspace config, launch prompt, and herdr --append-system-prompt", async () => {
  const { normalizeSessionsConfig, publicSessionsConfig, readSessionsConfig, workspaceIsOrchestrator } = await import("../lib/sessions/workspace-config.ts");
  const { buildOrchestratorPrompt, prependOrchestratorContext } = await import("../lib/orchestrator/prompt.ts");
  const { launchSpec } = await import("../lib/sessions/herdr.js");

  const catalog = [{ id: "claude", label: "Claude Code", kind: "claude", models: [{ id: "claude-opus-5-5", label: "Opus" }] }];
  const normalized = normalizeSessionsConfig(
    { harnesses: [{ id: "claude", default: "claude-opus-5-5" }], default: "claude", orchestrator: true },
    catalog,
  );
  assert.equal(normalized.orchestrator, true);
  assert.equal(publicSessionsConfig(normalized).orchestrator, true);

  const ws = { kind: "linked", root_path: "/tmp", meta: JSON.stringify({ sessions: normalized }) };
  assert.equal(workspaceIsOrchestrator(ws), true);
  assert.equal(readSessionsConfig(ws).orchestrator, true);
  assert.equal(workspaceIsOrchestrator({ kind: "virtual", meta: JSON.stringify({ sessions: normalized }) }), false);

  assert.throws(
    () => normalizeSessionsConfig({ harnesses: [{ id: "claude" }], default: "claude", orchestrator: "yes" }, catalog),
    /sessions\.orchestrator must be true or false/,
  );

  const prompt = buildOrchestratorPrompt({ threadId: "orch-xyz", apiBaseUrl: "http://127.0.0.1:3018" });
  assert.ok(prompt.includes('orchestrator threadId: "orch-xyz"'));
  assert.ok(prompt.includes("http://127.0.0.1:3018/api/orchestrator/decisions"));
  const prefixed = prependOrchestratorContext("Triage open PRs", { threadId: "orch-xyz", apiBaseUrl: "http://127.0.0.1:3018" });
  assert.ok(prefixed.startsWith("[Orchestrator mode — threadId=orch-xyz]"));
  assert.ok(prefixed.endsWith("Triage open PRs"));

  const specAlone = launchSpec("claude", null, { skipPermissions: true, appendSystemPrompt: "ORCH BRIEF" });
  const flagIdx = specAlone.args.indexOf("--append-system-prompt");
  assert.ok(flagIdx >= 0);
  assert.equal(specAlone.args[flagIdx + 1], "ORCH BRIEF");

  const { SENDER_NOTE } = await import("../lib/sessions/sender.js");
  const specCombined = launchSpec("claude", null, { skipPermissions: true, senderNote: true, appendSystemPrompt: "ORCH BRIEF" });
  const combinedIdx = specCombined.args.indexOf("--append-system-prompt");
  assert.ok(combinedIdx >= 0);
  assert.ok(specCombined.args[combinedIdx + 1].includes("ORCH BRIEF"));
  assert.ok(specCombined.args[combinedIdx + 1].includes(SENDER_NOTE));

  // Multi-line + control characters must be flattened so `herdr agent start` accepts every arg.
  const specMultiline = launchSpec("claude", "claude-opus-5-5", {
    skipPermissions: true,
    senderNote: true,
    appendSystemPrompt: `${prompt}\r\n\tExtra\x07line`,
  });
  for (const arg of specMultiline.args) {
    assert.equal(/[\x00-\x1f\x7f-\x9f]/.test(arg), false, `unexpected control char in arg: ${JSON.stringify(arg)}`);
  }
  const mlIdx = specMultiline.args.indexOf("--append-system-prompt");
  assert.ok(mlIdx >= 0);
  assert.ok(specMultiline.args[mlIdx + 1].includes(SENDER_NOTE));
  assert.ok(specMultiline.args[mlIdx + 1].includes('orchestrator threadId: "orch-xyz"'));
  assert.ok(specMultiline.args[mlIdx + 1].includes("http://127.0.0.1:3018/api/orchestrator/decisions"));
  assert.ok(specMultiline.args[mlIdx + 1].includes("Extraline"));
});

test("decision fences from a turn whose done window no poll saw still ingest from transcript growth (agy)", async () => {
  createThread({ id: "t-agy-orch", userId: 1, title: "Agy orchestrator" });
  const logDir = join(dataDir, "agy", "0b0e3f6a-1111-4222-8333-944455556666", ".system_generated", "logs");
  mkdirSync(logDir, { recursive: true });
  const path = join(logDir, "transcript.jsonl");
  const line = (o: Record<string, unknown>) => `${JSON.stringify({ status: "DONE", created_at: "2026-11-30T12:00:00Z", ...o })}\n`;
  const fence = (title: string) => ["Pick one:", "```decision", JSON.stringify({ title, problem: `${title}?`, options: [{ label: "Yes" }, { label: "No" }], recommendedIndex: 0 }), "```"].join("\n");
  const session = { thread_id: "t-agy-orch", transcript_source: "agy", transcript_path: path, herdr_server: null };
  const countFor = () => (db.prepare("SELECT COUNT(*) AS n FROM orchestrator_decisions WHERE thread_id = ?").get("t-agy-orch") as { n: number }).n;

  // Turn 1 ends and is handled by the end-of-turn scan; the first growth check only records a cursor.
  writeFileSync(path, line({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>go</USER_REQUEST>" }) + line({ step_index: 1, type: "PLANNER_RESPONSE", content: fence("Turn one ask") }));
  resetDecisionFenceCursors();
  await syncNewDecisionFences(session);
  assert.equal(countFor(), 0, "first check never replays fences written before the watcher saw the session");

  // Turn 2: the fence sits in a non-final assistant message, and turn 3 starts before any poll sees "done".
  appendFileSync(path,
    line({ step_index: 2, type: "USER_INPUT", content: "<USER_REQUEST>next</USER_REQUEST>" })
    + line({ step_index: 3, type: "PLANNER_RESPONSE", content: fence("Turn two ask"), tool_calls: [{ name: "schedule", args: { DurationSeconds: 120 } }] })
    + line({ step_index: 4, type: "GENERIC", content: "Tool is running as a background task with task id: x/task-4" })
    + line({ step_index: 5, type: "PLANNER_RESPONSE", content: "Posted the card above." })
    + line({ step_index: 6, type: "USER_INPUT", content: "<USER_REQUEST>and another thing</USER_REQUEST>" }));
  await syncNewDecisionFences(session);
  const row = db.prepare("SELECT title, source_key FROM orchestrator_decisions WHERE thread_id = ?").get("t-agy-orch") as { title: string; source_key: string };
  assert.equal(row.title, "Turn two ask");
  assert.match(row.source_key, /^msg_a:3_/);

  // Re-checking the same growth never duplicates the card.
  await syncNewDecisionFences(session);
  resetDecisionFenceCursors();
  await syncNewDecisionFences(session);
  assert.equal(countFor(), 1);
});

// ── Worker → orchestrator wake events ──

createThread({ id: "t-wake-orch", userId: 1, title: "Wake orchestrator" });
createThread({ id: "t-wake-w1", userId: 1, title: "Spin Art" });
createThread({ id: "t-wake-w2", userId: 1, title: "Docs audit" });
createThread({ id: "t-wake-w3", userId: 1, title: "Wrapping up" });
createThread({ id: "t-wake-w4", userId: 1, title: "Archived worker" });
createThread({ id: "t-wake-w5", userId: 1, title: "Unblocked since" });
for (const w of ["t-wake-w1", "t-wake-w2", "t-wake-w3", "t-wake-w4", "t-wake-w5"]) linkWorker("t-wake-orch", w, 1);
db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, last_status) VALUES ('t-wake-orch', 'w9:p1', 'agy', '/tmp', 'working')").run();
db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, last_status) VALUES ('t-wake-w2', 'w9:p2', 'claude', '/tmp', 'blocked')").run();
db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, last_status) VALUES ('t-wake-w5', 'w9:p5', 'claude', '/tmp', 'working')").run();
markWorkerPendingArchive("t-wake-orch", "t-wake-w3", 1, true);
setInboxMark(1, "t-wake-w4", "archive");

const setOrchStatus = (status: string | null, closed = false) =>
  db.prepare("UPDATE agent_sessions SET last_status = ?, closed_at = ? WHERE thread_id = 't-wake-orch'").run(status, closed ? "2026-11-30 12:00:00" : null);
const clearWakeEvents = () => db.prepare("DELETE FROM orchestrator_events").run();
const eventRows = () => db.prepare("SELECT * FROM orchestrator_events ORDER BY created_at, rowid").all() as Array<{
  worker_thread_id: string; event_type: string; summary: string; created_at: number; delivered_at: number | null;
  expires_at: number; attempts: number; next_attempt_at: number; outcome: string | null;
}>;

test("orchestrator_events: one-line digests, source_key dedupe, supersede, and skips archived / pending-archive workers", () => {
  events.resetOrchestratorWakeState();
  clearWakeEvents();
  const now = 1_800_000_000_000;

  assert.deepEqual(events.recordWorkerEvent({ workerThreadId: "t-wake-w1", type: "worker_done", key: "a:5", detail: "Rendered 12 spins\n and committed the gallery.", now }), ["t-wake-orch"]);
  assert.deepEqual(events.recordWorkerEvent({ workerThreadId: "t-wake-w1", type: "worker_done", key: "a:5", detail: "same reply again", now }), [], "same source_key never inserts twice");
  assert.deepEqual(events.recordWorkerEvent({ workerThreadId: "t-wake-w3", type: "worker_done", key: "a:1", now }), [], "/done pending-archive workers stay silent");
  assert.deepEqual(events.recordWorkerEvent({ workerThreadId: "t-wake-w4", type: "worker_blocked", key: "1", now }), [], "archived workers stay silent");
  assert.deepEqual(events.recordWorkerEvent({ workerThreadId: "t-wake-orch", type: "worker_done", key: "a:9", now }), [], "a thread nobody manages emits nothing");

  let rows = eventRows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].summary, '"Spin Art" (t-wake-w1) finished: "Rendered 12 spins and committed the gallery."');
  assert.equal(rows[0].expires_at - rows[0].created_at, events.EVENT_TTL_MS);
  assert.equal(rows[0].delivered_at, null);

  // A newer finish for the same worker replaces the undelivered one; the detail is capped.
  events.recordWorkerEvent({ workerThreadId: "t-wake-w1", type: "worker_done", key: "a:9", detail: "x".repeat(400), now: now + 1000 });
  rows = eventRows();
  assert.equal(rows[0].outcome, "superseded");
  assert.notEqual(rows[0].delivered_at, null);
  const detail = /: "(.*)"$/.exec(rows[1].summary)?.[1] ?? "";
  assert.ok(detail.length <= events.DETAIL_MAX, `detail capped at ${events.DETAIL_MAX} (got ${detail.length})`);
  assert.equal(events.pendingOrchestratorEvents("t-wake-orch", now + 1000).length, 1);
});

test("wake digest: single-line update, capped batch with +N more, blocked wording", () => {
  const one = events.formatWakeDigest([{ type: "worker_done", summary: '"Spin Art" (4ytjt1ycuqg8) finished: "Gallery committed"' }], "orch1");
  assert.equal(one, '[Worker update] "Spin Art" (4ytjt1ycuqg8) finished: "Gallery committed" — verify output, surface a 1-3-1 decision if needed, or wrap up.');

  const many = Array.from({ length: 12 }, (_, i) => ({ type: (i === 3 ? "worker_blocked" : "worker_done") as EventsModule.OrchestratorEventType, summary: `"W${i}" (w${i}) finished` }));
  const digest = events.formatWakeDigest(many, "orch1");
  const lines = digest.split("\n");
  assert.equal(lines[0], "[Worker updates: 12]");
  assert.equal(lines.filter((l) => l.startsWith("- ")).length, events.DIGEST_MAX);
  assert.ok(lines.includes("+2 more (GET /api/orchestrator/events?threadId=orch1)"));
  assert.match(lines[lines.length - 1], /^Next: unblock or escalate/);
  assert.ok(digest.length < 1200, "digest stays compact");
});

test("wake delivery: queued while the orchestrator works, one coalesced prompt once quiet, never replayed", async () => {
  events.resetOrchestratorWakeState();
  clearWakeEvents();
  const now = 1_800_000_100_000;
  const sent: Array<{ threadId: string; text: string }> = [];
  const send = async (threadId: string, text: string) => { sent.push({ threadId, text }); };

  events.recordWorkerEvent({ workerThreadId: "t-wake-w1", type: "worker_done", key: "a:20", detail: "PR opened", now });
  events.recordWorkerEvent({ workerThreadId: "t-wake-w2", type: "worker_blocked", key: "b:1", detail: "Allow rm -rf /tmp/x?", now });
  events.recordWorkerEvent({ workerThreadId: "t-wake-w5", type: "worker_blocked", key: "b:2", detail: "Old prompt", now });

  setOrchStatus("working");
  assert.deepEqual(await events.deliverOrchestratorWake("t-wake-orch", { now, send }), { status: "busy", count: 0 });
  setOrchStatus("blocked");
  assert.equal((await events.deliverOrchestratorWake("t-wake-orch", { now, send })).status, "busy");
  setOrchStatus(null, true);
  assert.equal((await events.deliverOrchestratorWake("t-wake-orch", { now, send })).status, "closed");
  assert.equal(sent.length, 0);
  assert.equal(events.pendingOrchestratorEvents("t-wake-orch", now).length, 3, "held events stay queued");

  setOrchStatus("done");
  assert.deepEqual(await events.deliverOrchestratorWake("t-wake-orch", { now: now + 10, send }), { status: "sent", count: 2 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].threadId, "t-wake-orch");
  assert.equal(sent[0].text, [
    "[Worker updates: 2]",
    '- "Spin Art" (t-wake-w1) finished: "PR opened"',
    '- "Docs audit" (t-wake-w2) is blocked: "Allow rm -rf /tmp/x?"',
    "Next: unblock or escalate as a 1-3-1 decision; verify finished output or wrap up.",
  ].join("\n"));
  const rows = eventRows();
  assert.equal(rows.find((r) => r.worker_thread_id === "t-wake-w5")?.outcome, "stale", "a worker no longer blocked isn't announced");
  assert.ok(rows.every((r) => r.delivered_at !== null), "every event is closed out before the send");

  setOrchStatus("idle");
  assert.equal((await events.deliverOrchestratorWake("t-wake-orch", { now: now + 20, send })).status, "empty");
  await events.orchestratorWakeHeartbeat(now + 30);
  assert.equal(sent.length, 1, "heartbeat and re-delivery never replay delivered events");
  assert.equal(events.orchestratorEventStats("t-wake-orch").counters.wakes, 1);
  setOrchStatus("working");
});

test("wake scheduling: done waits ~2.5s to coalesce, blocked jumps the queue, later requests fold in", () => {
  events.resetOrchestratorWakeState();
  clearWakeEvents();
  setOrchStatus("working");
  const t0 = Date.now();
  events.noteWorkerEdge({ workerThreadId: "t-wake-w1", type: "worker_done", key: `sched-${t0}`, detail: "done" });
  const doneAt = events.scheduledWakeAt("t-wake-orch")!;
  assert.ok(doneAt - t0 >= events.DONE_DEBOUNCE_MS - 50 && doneAt - t0 <= events.DONE_DEBOUNCE_MS + 500);
  events.noteWorkerEdge({ workerThreadId: "t-wake-w1", type: "worker_done", key: `sched2-${t0}`, detail: "again" });
  assert.equal(events.scheduledWakeAt("t-wake-orch"), doneAt, "a second finish folds into the pending wake");
  events.noteWorkerEdge({ workerThreadId: "t-wake-w2", type: "worker_blocked", key: `sched-${t0}` });
  assert.ok(events.scheduledWakeAt("t-wake-orch")! <= Date.now(), "blocked flushes immediately");
  events.noteWorkerEdge({ workerThreadId: "t-wake-w3", type: "worker_done", key: `sched-${t0}` });
  assert.equal(eventRows().filter((r) => r.worker_thread_id === "t-wake-w3").length, 0);
  events.resetOrchestratorWakeState();
  assert.equal(events.scheduledWakeAt("t-wake-orch"), null);
});

test("wake retries: bounded attempts with backoff, then failed; stale events expire after TTL", async () => {
  events.resetOrchestratorWakeState();
  clearWakeEvents();
  setOrchStatus("done");
  const now = 1_800_000_200_000;
  const fail = async () => { throw new Error("herdr down"); };

  events.recordWorkerEvent({ workerThreadId: "t-wake-w1", type: "worker_done", key: "retry", detail: "x", now });
  assert.equal((await events.deliverOrchestratorWake("t-wake-orch", { now, send: fail })).status, "error");
  events.resetOrchestratorWakeState();
  let [row] = eventRows();
  assert.equal(row.delivered_at, null, "a failed send releases the event");
  assert.equal(row.attempts, 1);
  assert.equal(row.next_attempt_at, now + 5_000);
  assert.equal(events.pendingOrchestratorEvents("t-wake-orch", now + 1_000).length, 0, "not due during backoff");

  assert.equal((await events.deliverOrchestratorWake("t-wake-orch", { now: now + 5_000, send: fail })).status, "error");
  events.resetOrchestratorWakeState();
  [row] = eventRows();
  assert.equal(row.attempts, 2);
  assert.equal(row.next_attempt_at, now + 35_000);
  assert.equal((await events.deliverOrchestratorWake("t-wake-orch", { now: now + 35_000, send: fail })).status, "error");
  events.resetOrchestratorWakeState();
  assert.equal(events.pendingOrchestratorEvents("t-wake-orch", now + 10 * 60_000).length, 0, `gives up after ${events.MAX_ATTEMPTS} attempts`);
  events.sweepOrchestratorEvents(now + 10 * 60_000);
  assert.equal(eventRows()[0].outcome, "failed");

  clearWakeEvents();
  events.recordWorkerEvent({ workerThreadId: "t-wake-w1", type: "worker_done", key: "ttl", detail: "x", now });
  const late = now + events.EVENT_TTL_MS + 1;
  const sent: string[] = [];
  assert.equal((await events.deliverOrchestratorWake("t-wake-orch", { now: late, send: async (_t, text) => { sent.push(text); } })).status, "empty");
  assert.equal(sent.length, 0);
  assert.equal(eventRows()[0].outcome, "expired");
  setOrchStatus("working");
});

test("managed workers stay out of Needs you for pre-close replies, while blocked, post-close, and explicit-unread orphans resurface", () => {
  const live = (globalThis as typeof globalThis & { __agentsSessionLive?: Map<string, unknown> }).__agentsSessionLive ??= new Map();
  // Real pre-close reply (before setOrchStatus closed_at = 2026-11-30 12:00:00) with no explicit unread flag.
  db.prepare("UPDATE threads SET last_reply_at = '2026-11-30 11:00:00.000' WHERE id = 't-wake-w1'").run();
  db.prepare("DELETE FROM thread_marks WHERE user_id = 1 AND thread_id = 't-wake-w1'").run();
  setOrchStatus("working");
  clearWakeEvents();
  events.recordWorkerEvent({ workerThreadId: "t-wake-w2", type: "worker_blocked", key: "blk-1", detail: "Allow edit?" });
  live.set("t-wake-w2", { status: "blocked", line: null, dialog: "Allow edit?" });
  try {
    const w1Open = listInboxStates(1, ["t-wake-w1"])[0];
    const w2Open = listInboxStates(1, ["t-wake-w2"])[0];
    assert.equal(w1Open.unread, true);
    assert.equal(w1Open.managed, true);
    assert.equal(w2Open.managed, true, "blocked worker stays managed while open orchestrator has a recent handoff");
    const base = { id: "t-wake-w1", title: "Spin Art", updatedAt: new Date().toISOString(), starred: false, projectId: null, agentId: null, workspaceId: null, preview: "", lastRole: null, model: null, archived: false, working: false };
    assert.notEqual(sectionOf({ ...base, unread: true, managed: true }), "needs");
    assert.equal(sectionOf({ ...base, unread: false, blocked: true, managed: true }), "working");
    assert.equal(waitingCount([w1Open, w2Open]), 0);

    // Archived workers always report managed: false (they are already hidden by archived: true).
    assert.equal(listInboxStates(1, ["t-wake-w4"])[0].managed, false);

    // Closing the orchestrator keeps pre-close finished replies quiet, while an actively blocked worker resurfaces.
    setOrchStatus(null, true);
    const w1Closed = listInboxStates(1, ["t-wake-w1"])[0];
    const w2Closed = listInboxStates(1, ["t-wake-w2"])[0];
    assert.equal(w1Closed.managed, true);
    assert.notEqual(sectionOf({ ...base, unread: w1Closed.unread, managed: w1Closed.managed }), "needs");
    assert.equal(waitingCount([w1Closed]), 0);
    assert.equal(w2Closed.blocked, true);
    assert.equal(w2Closed.managed, false);
    assert.equal(sectionOf({ ...base, id: "t-wake-w2", unread: false, blocked: w2Closed.blocked, managed: w2Closed.managed }), "blocked");
    assert.equal(waitingCount([w1Closed, w2Closed]), 1);

    // A reply arriving AFTER the orchestrator closed resurfaces in Needs you and waitingCount.
    db.prepare("UPDATE threads SET last_reply_at = '2026-11-30 12:05:00.000' WHERE id = 't-wake-w1'").run();
    const w1PostClose = listInboxStates(1, ["t-wake-w1"])[0];
    assert.equal(w1PostClose.managed, false);
    assert.equal(sectionOf({ ...base, unread: w1PostClose.unread, managed: w1PostClose.managed }), "needs");
    assert.equal(waitingCount([w1PostClose]), 1);

    // Restoring pre-close reply timestamp + explicit Mark Unread still surfaces in Needs you and waitingCount.
    db.prepare("UPDATE threads SET last_reply_at = '2026-11-30 11:00:00.000' WHERE id = 't-wake-w1'").run();
    setInboxMark(1, "t-wake-w1", "unread");
    const w1Explicit = listInboxStates(1, ["t-wake-w1"])[0];
    assert.equal(w1Explicit.unread, true);
    assert.equal(w1Explicit.managed, false);
    assert.equal(sectionOf({ ...base, unread: w1Explicit.unread, managed: w1Explicit.managed }), "needs");
    assert.equal(waitingCount([w1Explicit]), 1);
  } finally {
    live.delete("t-wake-w2");
    clearWakeEvents();
    db.prepare("DELETE FROM thread_marks WHERE user_id = 1 AND thread_id = 't-wake-w1'").run();
    db.prepare("UPDATE threads SET last_reply_at = NULL WHERE id = 't-wake-w1'").run();
    setOrchStatus("working");
  }
});

test("closing or archiving an orchestrator handles cutoffs, explicit unread, depth-2 sub-workers, and unarchive edge cases", async () => {
  const { subscribeInbox } = await import("../lib/inbox-events" + ".ts");
  const { markSessionGone } = await import("../lib/sessions/service" + ".ts");
  const live = (globalThis as typeof globalThis & { __agentsSessionLive?: Map<string, unknown> }).__agentsSessionLive ??= new Map();

  // Isolated user so waitingCount(listInboxStates(uid)) checks the full inbox cleanly.
  const uid = 42;
  db.prepare("INSERT OR IGNORE INTO users (id, email, name, role, tool_profile) VALUES (?, 'badge@example.com', 'Badge', 'admin', 'team')").run(uid);
  const preStamp = "2026-12-23 10:00:00.000";
  const postStamp = "2999-01-01 00:00:00.000";
  const mk = (id: string, title: string, reply = true) => {
    createThread({ id, userId: uid, title });
    if (reply) db.prepare("UPDATE threads SET last_reply_at = ?, last_preview = 'Done', last_role = 'assistant' WHERE id = ?").run(preStamp, id);
  };

  mk("b-orch", "Orchestrator", false);
  mk("b-w-ended", "Ended worker");
  mk("b-w-idle", "Idle worker");
  mk("b-w-sub", "Nested sub-worker");
  mk("b-w-working", "Still working worker");
  mk("b-w-blocked", "Blocked worker");
  mk("b-w-explicit", "Explicit unread worker");
  mk("b-w-archived-orphan", "Pre-close archived orphan");
  mk("b-plain-unread", "Normal unread chat");
  mk("b-dec-thread", "Other chat with decision", false);

  linkWorker("b-orch", "b-w-ended", uid);
  linkWorker("b-orch", "b-w-idle", uid);
  linkWorker("b-w-idle", "b-w-sub", uid);
  linkWorker("b-orch", "b-w-working", uid);
  linkWorker("b-orch", "b-w-blocked", uid);
  linkWorker("b-orch", "b-w-explicit", uid);
  linkWorker("b-orch", "b-w-archived-orphan", uid);

  setInboxMark(uid, "b-w-explicit", "unread");
  setInboxMark(uid, "b-w-archived-orphan", "archive");

  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, last_status) VALUES ('b-orch', 'w42:p1', 'claude', '/tmp', 'idle')").run();
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, last_status, closed_at) VALUES ('b-w-ended', 'w42:p2', 'claude', '/tmp', 'done', ?)").run(preStamp);
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, last_status) VALUES ('b-w-idle', 'w42:p3', 'claude', '/tmp', 'idle')").run();
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, last_status) VALUES ('b-w-sub', 'w42:p6', 'claude', '/tmp', 'blocked')").run();
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, last_status) VALUES ('b-w-working', 'w42:p4', 'claude', '/tmp', 'working')").run();
  db.prepare("INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, last_status) VALUES ('b-w-blocked', 'w42:p5', 'claude', '/tmp', 'blocked')").run();
  syncDecisionsFromText("b-dec-thread", "```decision\n{\"title\":\"Ship?\",\"options\":[\"Yes\",\"No\"]}\n```", "msg-b-1");

  events.recordWorkerEvent({ workerThreadId: "b-w-blocked", type: "worker_blocked", key: "b-blk-1", detail: "Approve?" });
  events.recordWorkerEvent({ workerThreadId: "b-w-sub", type: "worker_blocked", key: "b-sub-blk-1", detail: "Allow sub?" });
  live.set("b-w-working", { status: "working", line: "Running tests", dialog: null });
  live.set("b-w-blocked", { status: "blocked", line: null, dialog: "Approve?" });
  live.set("b-w-sub", { status: "blocked", line: null, dialog: "Allow sub?" });

  const published: string[] = [];
  const unsub = subscribeInbox((id: string) => published.push(id));
  try {
    // Open orchestrator + open mid-worker: only normal unread chat (1) + open decision card (1) count.
    assert.equal(waitingCount(listInboxStates(uid)), 2);

    // Depth-2 edge case: mid-worker closes while top orchestrator stays open → blocked sub-worker resurfaces.
    published.length = 0;
    markSessionGone("b-w-idle");
    assert.ok(published.includes("b-w-sub"), "closing mid-worker publishes sub-worker update");
    const subAfterMidClose = listInboxStates(uid, ["b-w-sub"])[0];
    assert.equal(subAfterMidClose.blocked, true);
    assert.equal(subAfterMidClose.managed, false, "blocked depth-2 sub-worker resurfaces when its mid-worker closes");
    assert.equal(waitingCount(listInboxStates(uid)), 3);

    // Clear sub-worker block so remaining assertions isolate top-orchestrator archive/close cleanly.
    live.delete("b-w-sub");
    db.prepare("UPDATE agent_sessions SET last_status = 'done', closed_at = ? WHERE thread_id = 'b-w-sub'").run(preStamp);
    assert.equal(waitingCount(listInboxStates(uid)), 2);

    // Archiving orchestrator: finished/idle workers are marked seen (not archived), explicit unread is NOT wiped
    // and surfaces once orchestrator archives, and actively blocked worker resurfaces.
    published.length = 0;
    setInboxMark(uid, "b-orch", "archive");
    assert.ok(published.includes("b-w-ended") && published.includes("b-w-idle") && published.includes("b-w-sub") && published.includes("b-w-blocked"));

    const afterArchive = new Map(listInboxStates(uid).map((s) => [s.id, s]));
    for (const id of ["b-w-ended", "b-w-idle", "b-w-sub"]) {
      assert.equal(afterArchive.get(id)?.unread, false, `${id} marked seen on orchestrator archive`);
      assert.equal(afterArchive.get(id)?.archived, false, `${id} stays unarchived (does not hide open panes)`);
      assert.equal(afterArchive.get(id)?.managed, true, `${id} remains managed for pre-archive reply`);
    }
    assert.equal(afterArchive.get("b-w-explicit")?.unread, true, "explicit unread flag is NOT wiped by orchestrator archive");
    assert.equal(afterArchive.get("b-w-explicit")?.managed, false, "explicit unread orphan surfaces in Needs you");
    assert.equal(afterArchive.get("b-w-working")?.working, true);
    assert.equal(afterArchive.get("b-w-blocked")?.blocked, true);
    assert.equal(afterArchive.get("b-w-blocked")?.managed, false, "blocked worker resurfaces when orchestrator archives");
    // Normal unread (1) + decision card (1) + blocked orphan (1) + explicit unread orphan (1) = 4.
    assert.equal(waitingCount(listInboxStates(uid)), 4);

    // Direct unarchive on a pre-close orphan worker: pre-close reply stays managed (no badge jump),
    // but a post-close reply flips managed: false and increments waitingCount.
    setInboxMark(uid, "b-w-archived-orphan", "unarchive");
    db.prepare("UPDATE thread_marks SET seen_at = NULL WHERE user_id = ? AND thread_id = 'b-w-archived-orphan'").run(uid);
    const unarchivedPre = listInboxStates(uid, ["b-w-archived-orphan"])[0];
    assert.equal(unarchivedPre.archived, false);
    assert.equal(unarchivedPre.unread, true);
    assert.equal(unarchivedPre.managed, true, "unarchived pre-close orphan stays managed");
    assert.equal(waitingCount(listInboxStates(uid)), 4);

    db.prepare("UPDATE threads SET last_reply_at = ? WHERE id = 'b-w-archived-orphan'").run(postStamp);
    const unarchivedPost = listInboxStates(uid, ["b-w-archived-orphan"])[0];
    assert.equal(unarchivedPost.unread, true);
    assert.equal(unarchivedPost.managed, false, "post-close reply on unarchived orphan surfaces in Needs you");
    assert.equal(waitingCount(listInboxStates(uid)), 5);

    // Close orchestrator session while unarchived: pre-close finished workers still stay quiet,
    // while post-close replies and blocked/explicit-unread orphans surface.
    setInboxMark(uid, "b-orch", "unarchive");
    markSessionGone("b-orch");
    const afterClose = new Map(listInboxStates(uid).map((s) => [s.id, s]));
    assert.equal(afterClose.get("b-w-ended")?.managed, true);
    assert.equal(afterClose.get("b-w-blocked")?.managed, false);
    assert.equal(afterClose.get("b-w-explicit")?.managed, false);
    assert.equal(afterClose.get("b-w-archived-orphan")?.managed, false);
    assert.equal(waitingCount(listInboxStates(uid)), 5);
  } finally {
    unsub();
    live.delete("b-w-working");
    live.delete("b-w-blocked");
    live.delete("b-w-sub");
  }
});

test("reopen from Resolved is silent; undo right after resolve still tells the orchestrator", async () => {
  createThread({ id: "t-reopen", userId: 1, title: "Reopen thread" });
  const created = await decisionsRoute.POST(req("/api/orchestrator/decisions", ownerKey, {
    method: "POST",
    body: JSON.stringify({ threadId: "t-reopen", title: "Ship it?", problem: "Ready to ship.", options: ["Ship", "Hold"], recommendedIndex: 0 }),
  }));
  const { decision } = (await created.json()) as { decision: StoreModule.OrchestratorDecision };
  const resolve = async () => {
    const r = await decisionResolveRoute.POST(
      req(`/api/orchestrator/decisions/${decision.id}/resolve`, ownerKey, { method: "POST", body: JSON.stringify({ chosenIndex: 0, clientDelivery: true }) }),
      { params: Promise.resolve({ id: decision.id }) },
    );
    assert.equal(r.status, 202);
    const c = await decisionPatchRoute.PATCH(
      req(`/api/orchestrator/decisions/${decision.id}`, ownerKey, { method: "PATCH", body: JSON.stringify({ action: "confirm_delivery" }) }),
      { params: Promise.resolve({ id: decision.id }) },
    );
    assert.equal(((await c.json()) as { decision: StoreModule.OrchestratorDecision }).decision.status, "resolved");
  };
  const patch = async (body: Record<string, unknown>) => {
    const r = await decisionPatchRoute.PATCH(
      req(`/api/orchestrator/decisions/${decision.id}`, ownerKey, { method: "PATCH", body: JSON.stringify(body) }),
      { params: Promise.resolve({ id: decision.id }) },
    );
    assert.equal(r.status, 200);
    return (await r.json()) as { decision: StoreModule.OrchestratorDecision; reopenMessage: string | null };
  };

  await resolve();
  const silent = await patch({ action: "reopen" });
  assert.equal(silent.decision.status, "pending");
  assert.equal(silent.reopenMessage, null, "reopen sends nothing to the orchestrator");

  await resolve();
  const undone = await patch({ action: "undo" });
  assert.match(undone.reopenMessage ?? "", /^\[Decision #\d+ reopened\]/);

  await resolve();
  const asked = await patch({ action: "reopen", notifyThread: true });
  assert.match(asked.reopenMessage ?? "", /reopened/);
});

test("orchestrator prompt carries the square-one rule and the auto-wake note", async () => {
  const { buildOrchestratorPrompt } = await import("../lib/orchestrator/prompt" + ".ts");
  const prompt = buildOrchestratorPrompt({ threadId: "orch-1", apiBaseUrl: "http://127.0.0.1:3018" });
  assert.match(prompt, /from square one/);
  assert.match(prompt, /evidence\[\] only/);
  assert.match(prompt, /wakes you/);
});

test("orchestrator flag off: endpoints 404, no worker links, no fence ingest, no inbox counts", async () => {
  const saved = process.env.STRANGER_AGENTS_FEATURES;
  createThread({ id: "t-flag-orch", userId: 1, title: "Flag-off orchestrator" });
  syncDecisionsFromText("t-flag-orch", "```decision\n{\"title\":\"Kept while off\",\"options\":[\"A\",\"B\"]}\n```", "msg-flag-1");
  linkWorker("t-flag-orch", "t-worker-2", 1, null);
  delete process.env.STRANGER_AGENTS_FEATURES;
  try {
    const idParams = { params: Promise.resolve({ id: "1" }) };
    const statuses = [
      (await decisionsRoute.GET(req("/api/orchestrator/decisions?threadId=t-flag-orch", ownerKey))).status,
      (await decisionsRoute.POST(req("/api/orchestrator/decisions", ownerKey, { method: "POST", body: JSON.stringify({ threadId: "t-flag-orch", title: "x", options: ["A", "B"] }) }))).status,
      (await decisionResolveRoute.POST(req("/api/orchestrator/decisions/1/resolve", ownerKey, { method: "POST", body: "{}" }), idParams)).status,
      (await decisionPatchRoute.PATCH(req("/api/orchestrator/decisions/1", ownerKey, { method: "PATCH", body: JSON.stringify({ action: "dismiss" }) }), idParams)).status,
      (await workersRoute.GET(req("/api/orchestrator/workers?threadId=t-flag-orch", ownerKey))).status,
      (await wrapUpRoute.POST(req("/api/orchestrator/workers/wrap-up", ownerKey, { method: "POST", body: JSON.stringify({ threadId: "t-flag-orch", action: "archive" }) }))).status,
      (await eventsRoute.GET(req("/api/orchestrator/events?threadId=t-flag-orch", ownerKey))).status,
    ];
    assert.deepEqual(statuses, statuses.map(() => 404));

    const created = await threadsRoute.POST(req("/api/threads", ownerKey, { method: "POST", body: JSON.stringify({ title: "Would-be worker", orchestratorThreadId: "t-flag-orch" }) }));
    assert.equal(created.status, 201);
    const worker = (await created.json()) as { id: string };
    const links = db.prepare("SELECT COUNT(*) AS n FROM orchestrator_workers WHERE worker_thread_id = ?").get(worker.id) as { n: number };
    assert.equal(links.n, 0);

    const fence = "```decision\n{\"title\":\"Ignored while off\",\"options\":[\"A\",\"B\"]}\n```";
    const synced = await messagesRoute.POST(
      req("/api/threads/t-flag-orch/messages", ownerKey, { method: "POST", body: JSON.stringify({ messages: [{ id: "msg-flag-2", role: "assistant", parts: [{ type: "text", text: fence }] }] }) }),
      { params: Promise.resolve({ id: "t-flag-orch" }) },
    );
    assert.equal(synced.status, 200);
    const ignored = db.prepare("SELECT COUNT(*) AS n FROM orchestrator_decisions WHERE thread_id = ? AND title = ?").get("t-flag-orch", "Ignored while off") as { n: number };
    assert.equal(ignored.n, 0);

    const state = listInboxStates(1, ["t-flag-orch"])[0];
    assert.equal(state.pendingDecisions, 0);
    assert.equal(state.managedWorkers, 0);
  } finally {
    process.env.STRANGER_AGENTS_FEATURES = saved;
  }
  // Rows made while on survive and count again once the flag is back.
  const back = listInboxStates(1, ["t-flag-orch"])[0];
  assert.equal(back.pendingDecisions, 1);
});

test("a blocked managed worker resurfaces once its handoff is old, expired, or failed", async () => {
  const { workersWithRecentBlockHandoff, BLOCKED_HANDOFF_MS } = await import("../lib/orchestrator/store" + ".ts");
  events.resetOrchestratorWakeState();
  clearWakeEvents();
  const now = Date.now();
  events.recordWorkerEvent({ workerThreadId: "t-wake-w1", type: "worker_blocked", key: "h1", detail: "Allow edit?", now });
  assert.ok(workersWithRecentBlockHandoff(1, ["t-wake-w1"], now).has("t-wake-w1"), "fresh block: the orchestrator has it");
  assert.ok(!workersWithRecentBlockHandoff(1, ["t-wake-w1"], now + BLOCKED_HANDOFF_MS + 1).has("t-wake-w1"), "old block resurfaces");
  db.prepare("UPDATE orchestrator_events SET delivered_at = ?, outcome = 'failed'").run(now);
  assert.ok(!workersWithRecentBlockHandoff(1, ["t-wake-w1"], now).has("t-wake-w1"), "failed delivery resurfaces");
  assert.equal(workersWithRecentBlockHandoff(2, ["t-wake-w1"], now).size, 0, "scoped to the owner");
  clearWakeEvents();
});

test("a plain chat quoting a ```decision example doesn't get a decision card", async () => {
  createThread({ id: "t-plain-quote", userId: 1, title: "How do decision blocks work?" });
  const fence = "Example:\n```decision\n{\"title\":\"Example only\",\"options\":[\"A\",\"B\"]}\n```";
  const res = await messagesRoute.POST(
    req("/api/threads/t-plain-quote/messages", ownerKey, { method: "POST", body: JSON.stringify({ messages: [{ id: "msg-quote-1", role: "assistant", parts: [{ type: "text", text: fence }] }] }) }),
    { params: Promise.resolve({ id: "t-plain-quote" }) },
  );
  assert.equal(res.status, 200);
  const n = (db.prepare("SELECT COUNT(*) AS n FROM orchestrator_decisions WHERE thread_id = ?").get("t-plain-quote") as { n: number }).n;
  assert.equal(n, 0);
});

test("confirm_delivery / abort_delivery only touch rows waiting on the web client", async () => {
  createThread({ id: "t-live-resolving", userId: 1, title: "Live harness orchestrator" });
  const created = await decisionsRoute.POST(req("/api/orchestrator/decisions", ownerKey, {
    method: "POST",
    body: JSON.stringify({ threadId: "t-live-resolving", title: "Deploy?", options: ["Yes", "No"], recommendedIndex: 0 }),
  }));
  const { decision } = (await created.json()) as { decision: StoreModule.OrchestratorDecision };
  // As if a live session's detached promptSession were still in flight.
  db.prepare("UPDATE orchestrator_decisions SET status = 'resolving', chosen_index = 0, awaiting_client = 0 WHERE id = ?").run(decision.id);
  for (const action of ["abort_delivery", "confirm_delivery"]) {
    const r = await decisionPatchRoute.PATCH(
      req(`/api/orchestrator/decisions/${decision.id}`, ownerKey, { method: "PATCH", body: JSON.stringify({ action }) }),
      { params: Promise.resolve({ id: decision.id }) },
    );
    assert.equal(r.status, 409, `${action} refused while the server owns delivery`);
  }
  const row = db.prepare("SELECT status FROM orchestrator_decisions WHERE id = ?").get(decision.id) as { status: string };
  assert.equal(row.status, "resolving");
});

test("managed workers get the worker role and briefing; only a top orchestrator gets the orchestrator role (auto-pin)", async () => {
  const { orchestratorRole, topOrchestratorOf } = await import("../lib/orchestrator/links" + ".ts");
  const { briefingFor, prependOrchestratorContext } = await import("../lib/orchestrator/prompt" + ".ts");
  const orchWs = { kind: "linked", root_path: "/tmp", meta: { sessions: { harnesses: [{ id: "claude" }], default: "claude", orchestrator: true } } };
  const plainWs = { kind: "linked", root_path: "/tmp", meta: { sessions: { harnesses: [{ id: "claude" }], default: "claude" } } };
  createThread({ id: "t-role-top", userId: 1, title: "Top orchestrator" });
  createThread({ id: "t-role-mid", userId: 1, title: "Worker" });
  createThread({ id: "t-role-leaf", userId: 1, title: "Sub-worker" });
  assert.ok(linkWorker("t-role-top", "t-role-mid", 1));
  assert.ok(linkWorker("t-role-mid", "t-role-leaf", 1));

  assert.deepEqual(orchestratorRole("t-role-top", orchWs), { kind: "orchestrator" });
  assert.equal(orchestratorRole("t-role-top", plainWs), null);
  // A worker in an orchestrator workspace is still a worker: no orchestrator briefing, no auto-pin.
  assert.deepEqual(orchestratorRole("t-role-mid", orchWs), { kind: "worker", parentThreadId: "t-role-top", topThreadId: "t-role-top", depth: 1 });
  assert.deepEqual(orchestratorRole("t-role-leaf", plainWs), { kind: "worker", parentThreadId: "t-role-mid", topThreadId: "t-role-top", depth: 2 });
  assert.equal(topOrchestratorOf("t-role-leaf"), "t-role-top");

  const brief = briefingFor(orchestratorRole("t-role-leaf", orchWs), "t-role-leaf", "http://127.0.0.1:3018")!;
  assert.ok(brief.includes("managed worker"));
  assert.ok(brief.includes("Do the task yourself"));
  assert.ok(!brief.includes("delegate implementation to child worker sessions"));
  // Decisions go to the top orchestrator; a depth-2 leaf can't spawn, while a depth-1 worker nests sub-workers under itself.
  assert.ok(brief.includes('threadId: "t-role-top", workerThreadId: "t-role-leaf"'));
  assert.ok(!brief.includes('orchestratorThreadId: "t-role-leaf"'));
  assert.ok(brief.includes("409 too_deep"));
  assert.ok(briefingFor(orchestratorRole("t-role-mid", orchWs), "t-role-mid", "http://127.0.0.1:3018")!.includes('orchestratorThreadId: "t-role-mid"'));
  assert.ok(briefingFor({ kind: "orchestrator" }, "t-role-top")!.includes('orchestrator threadId: "t-role-top"'));
  assert.equal(briefingFor(null, "t-role-top"), null);
  assert.ok(prependOrchestratorContext("Fix it", { threadId: "t-role-leaf", briefing: brief, worker: true }).startsWith("[Managed worker — threadId=t-role-leaf]"));

  // A managed worker's own fences never become decisions in its thread.
  const { threadTakesDecisionFences } = await import("../lib/orchestrator/enabled" + ".ts");
  assert.equal(threadTakesDecisionFences("t-role-mid"), false);
  assert.equal(threadTakesDecisionFences("t-role-top"), true);

  const saved = process.env.STRANGER_AGENTS_FEATURES;
  delete process.env.STRANGER_AGENTS_FEATURES;
  try {
    assert.equal(orchestratorRole("t-role-top", orchWs), null);
    assert.equal(orchestratorRole("t-role-mid", orchWs), null);
  } finally {
    process.env.STRANGER_AGENTS_FEATURES = saved;
  }
});

test("wrapping up a worker cascades to its own managed sub-workers (cycle-safe); listing counts them", async () => {
  const { wrapUpManagedWorkers } = await import("../lib/orchestrator/wrap-up" + ".ts");
  const { listManagedWorkers } = await import("../lib/orchestrator/store" + ".ts");
  for (const id of ["t-casc-top", "t-casc-mid", "t-casc-leaf", "t-casc-other"]) createThread({ id, userId: 1, title: id });
  linkWorker("t-casc-top", "t-casc-mid", 1);
  linkWorker("t-casc-top", "t-casc-other", 1);
  linkWorker("t-casc-mid", "t-casc-leaf", 1);
  // A link back up the chain is refused, and wrap-up stays cycle-safe even if one exists.
  assert.equal(linkWorker("t-casc-leaf", "t-casc-mid", 1), false);
  assert.equal(linkWorker("t-casc-leaf", "t-casc-top", 1), false);
  getDb().prepare("INSERT INTO orchestrator_workers (orchestrator_thread_id, worker_thread_id, user_id) VALUES (?, ?, 1)").run("t-casc-leaf", "t-casc-mid");

  const listed = listManagedWorkers("t-casc-top", 1);
  assert.equal(listed.find((w) => w.workerThreadId === "t-casc-mid")?.subWorkers, 1);
  assert.equal(listed.find((w) => w.workerThreadId === "t-casc-other")?.subWorkers, 0);

  const res = await wrapUpManagedWorkers({ orchestratorThreadId: "t-casc-top", userId: 1, action: "archive", workerIds: ["t-casc-mid"] });
  assert.deepEqual([...res.archived].sort(), ["t-casc-leaf", "t-casc-mid"]);
  assert.deepEqual(res.errors, []);
  const states = new Map(listInboxStates(1).map((s) => [s.id, s]));
  assert.equal(states.get("t-casc-leaf")?.archived, true);
  assert.equal(states.get("t-casc-other")?.archived ?? false, false);
});

test("harness_not_allowed names the harness ids the workspace offers", async () => {
  const { resolveSessionStart, SessionError } = await import("../lib/sessions/service" + ".ts");
  const catalog = [
    { id: "claude", label: "Claude Code", kind: "claude", models: [] },
    { id: "shell", label: "Shell", kind: null, models: [] },
  ];
  const ws = { id: "ws-acme", name: "Acme", kind: "linked", root_path: "/tmp", agent_id: "botley", status: "ready", meta: JSON.stringify({ sessions: { harnesses: [{ id: "claude" }, { id: "shell" }], default: "claude" } }) };
  assert.throws(
    () => resolveSessionStart({ harness: "claude-code", workspace: ws as never, catalog }),
    (err: unknown) => err instanceof SessionError && err.code === "harness_not_allowed" && /available: claude, shell/.test(err.message),
  );
});

test("worker trees stop at MAX_WORKER_DEPTH levels", async () => {
  const { MAX_WORKER_DEPTH, workerDepth } = await import("../lib/orchestrator/links" + ".ts");
  // Worker and sub-worker only: a depth-2 worker can't spawn a third level.
  assert.equal(MAX_WORKER_DEPTH, 2);
  const ids = Array.from({ length: MAX_WORKER_DEPTH + 2 }, (_, i) => `t-depth-${i}`);
  for (const id of ids) createThread({ id, userId: 1, title: id });
  for (let i = 1; i <= MAX_WORKER_DEPTH; i++) assert.ok(linkWorker(ids[i - 1], ids[i], 1));
  assert.equal(workerDepth(ids[MAX_WORKER_DEPTH]), MAX_WORKER_DEPTH);
  assert.equal(linkWorker(ids[MAX_WORKER_DEPTH], ids[MAX_WORKER_DEPTH + 1], 1), false);

  // The routes refuse instead of creating or starting an unmanaged worker.
  const created = await threadsRoute.POST(req("/api/threads", ownerKey, { method: "POST", body: JSON.stringify({ title: "Too deep", orchestratorThreadId: ids[MAX_WORKER_DEPTH] }) }));
  assert.equal(created.status, 409);
  assert.deepEqual(await created.json().then((b: { code: string; reason: string }) => [b.code, b.reason]), ["worker_link_refused", "too_deep"]);
  const saved = { f: process.env.STRANGER_AGENTS_FEATURES, e: process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY };
  process.env.STRANGER_AGENTS_FEATURES = "orchestrator,sessions";
  process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY = "1";
  try {
    const sessionsRoute = await import("../app/api/sessions/route" + ".ts");
    for (const [orch, worker, reason] of [[ids[MAX_WORKER_DEPTH], ids[MAX_WORKER_DEPTH + 1], "too_deep"], [ids[1], ids[0], "cycle"]]) {
      const started = await sessionsRoute.POST(req("/api/sessions", ownerKey, {
        method: "POST",
        body: JSON.stringify({ threadId: worker, harness: "shell", orchestratorThreadId: orch }),
      }));
      assert.equal(started.status, 409);
      assert.deepEqual(await started.json().then((b: { code: string; reason: string }) => [b.code, b.reason]), ["worker_link_refused", reason]);
    }
  } finally {
    process.env.STRANGER_AGENTS_FEATURES = saved.f;
    if (saved.e === undefined) delete process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY;
    else process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY = saved.e;
  }
});

test("a failed session start drops the worker link it just made, but keeps one that already existed", async () => {
  const sessionsRoute = await import("../app/api/sessions/route" + ".ts");
  const { isWorkerOf } = await import("../lib/orchestrator/store" + ".ts");
  getDb().prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES (?, ?, 'linked', ?, ?, 'ready', ?, 1)")
    .run("ws-fail", "Acme", dataDir, "botley", JSON.stringify({ sessions: { harnesses: [{ id: "shell" }], default: "shell" } }));
  createThread({ id: "t-fail-orch", userId: 1, title: "Orch" });
  createThread({ id: "t-fail-new", userId: 1, title: "New worker" });
  createThread({ id: "t-fail-old", userId: 1, title: "Linked worker" });
  linkWorker("t-fail-orch", "t-fail-old", 1);
  const saved = { f: process.env.STRANGER_AGENTS_FEATURES, e: process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY };
  process.env.STRANGER_AGENTS_FEATURES = "orchestrator,sessions";
  process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY = "1";
  try {
    for (const threadId of ["t-fail-new", "t-fail-old"]) {
      const res = await sessionsRoute.POST(req("/api/sessions", ownerKey, {
        method: "POST",
        body: JSON.stringify({ threadId, harness: "claude-code", workspaceId: "ws-fail", orchestratorThreadId: "t-fail-orch" }),
      }));
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as { code: string }).code, "harness_not_allowed");
    }
    assert.equal(isWorkerOf("t-fail-orch", "t-fail-new"), false);
    assert.equal(isWorkerOf("t-fail-orch", "t-fail-old"), true);
  } finally {
    process.env.STRANGER_AGENTS_FEATURES = saved.f;
    if (saved.e === undefined) delete process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY;
    else process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY = saved.e;
  }
});

test("a resolved worker decision tells the orchestrator which worker asked", async () => {
  const { createOrUpsertDecision, resolveDecisionAtomic } = await import("../lib/orchestrator/store" + ".ts");
  createThread({ id: "t-ask-top", userId: 1, title: "Top" });
  createThread({ id: "t-ask-mid", userId: 1, title: "Worker" });
  createThread({ id: "t-ask-leaf", userId: 1, title: "Sub-worker" });
  linkWorker("t-ask-top", "t-ask-mid", 1);
  linkWorker("t-ask-mid", "t-ask-leaf", 1);
  const { decision } = createOrUpsertDecision({
    threadId: "t-ask-top", userId: 1, workerThreadId: "t-ask-leaf", title: "Which fix?", problem: "Two ways to fix it",
    options: [{ label: "Small fix" }, { label: "Rewrite" }], recommendedIndex: 0,
  } as Parameters<typeof createOrUpsertDecision>[0]);
  // Filing with the top orchestrator doesn't re-parent the sub-worker.
  const { parentOrchestratorOf } = await import("../lib/orchestrator/links" + ".ts");
  assert.equal(parentOrchestratorOf("t-ask-leaf"), "t-ask-mid");
  const res = resolveDecisionAtomic({ id: decision.id, userId: 1, chosenIndex: 0, clientDelivery: true });
  assert.ok(res.ok);
  assert.ok(res.ok && res.deliveryMessage?.includes("Choice: Small fix."));
  assert.ok(res.ok && res.deliveryMessage?.endsWith("Asked by sub-worker t-ask-leaf; its session gets the answer directly while it's open."));

  // A direct worker is named, and still hears the answer through its orchestrator.
  const direct = createOrUpsertDecision({
    threadId: "t-ask-top", userId: 1, workerThreadId: "t-ask-mid", title: "Ship it?", problem: "Ready",
    options: [{ label: "Yes" }, { label: "No" }], recommendedIndex: 0,
  } as Parameters<typeof createOrUpsertDecision>[0]).decision;
  const res2 = resolveDecisionAtomic({ id: direct.id, userId: 1, chosenIndex: 0, clientDelivery: true });
  assert.ok(res2.ok && res2.deliveryMessage?.endsWith("Asked by worker t-ask-mid."));
});

test("Minor #13: server-side POST /api/orchestrator/decisions/[id]/resolve refuses via='voice' with 403 voice_resolve_not_allowed for action, irreversible, and high-priority decisions", async () => {
  const { createOrUpsertDecision } = await import("../lib/orchestrator/store" + ".ts");
  const resolveRoute = await import("../app/api/orchestrator/decisions/[id]/resolve/route" + ".ts");
  createThread({ id: "t-voice-wall", userId: 1, title: "Voice Wall" });

  const actionDec = createOrUpsertDecision({
    threadId: "t-voice-wall", userId: 1, kind: "action", title: "Run manual script", problem: "Do it manually",
    steps: ["Run script"], options: [],
  } as Parameters<typeof createOrUpsertDecision>[0]).decision;

  const irrevDec = createOrUpsertDecision({
    threadId: "t-voice-wall", userId: 1, kind: "choice", reversibility: "irreversible", priority: "normal",
    title: "Drop legacy table", problem: "Cannot undo", options: [{ label: "Drop" }, { label: "Keep" }], recommendedIndex: 1,
  } as Parameters<typeof createOrUpsertDecision>[0]).decision;

  const highDec = createOrUpsertDecision({
    threadId: "t-voice-wall", userId: 1, kind: "choice", reversibility: "reversible", priority: "high",
    title: "Rotate prod key", problem: "High impact", options: [{ label: "Rotate now" }, { label: "Wait" }], recommendedIndex: 0,
  } as Parameters<typeof createOrUpsertDecision>[0]).decision;

  const okDec = createOrUpsertDecision({
    threadId: "t-voice-wall", userId: 1, kind: "choice", reversibility: "reversible", priority: "normal",
    title: "Pick cache TTL", problem: "Normal choice", options: [{ label: "5m" }, { label: "30m" }], recommendedIndex: 0,
  } as Parameters<typeof createOrUpsertDecision>[0]).decision;

  for (const blocked of [actionDec, irrevDec, highDec]) {
    const res = await resolveRoute.POST(
      req(`/api/orchestrator/decisions/${blocked.id}/resolve`, ownerKey, {
        method: "POST",
        body: JSON.stringify({ chosenIndex: 0, via: "voice", clientDelivery: true }),
      }),
      { params: Promise.resolve({ id: blocked.id }) },
    );
    assert.equal(res.status, 403, `expected 403 for ${blocked.title}`);
    const data = (await res.json()) as { error?: string };
    assert.equal(data.error, "voice_resolve_not_allowed");
  }

  // Normal reversible choice succeeds via="voice"
  const okRes = await resolveRoute.POST(
    req(`/api/orchestrator/decisions/${okDec.id}/resolve`, ownerKey, {
      method: "POST",
      body: JSON.stringify({ chosenIndex: 1, via: "voice", clientDelivery: true }),
    }),
    { params: Promise.resolve({ id: okDec.id }) },
  );
  assert.equal(okRes.status, 202);
  const okData = (await okRes.json()) as { ok?: boolean; decision?: { resolvedVia?: string; chosenIndex?: number } };
  assert.equal(okData.ok, true);
  assert.equal(okData.decision?.resolvedVia, "voice");
  assert.equal(okData.decision?.chosenIndex, 1);
});

test("watcher: a hidden ```decision-none reply gives no preview, reply id, or worker_done edge", () => {
  const items = [{ id: "u1", role: "user", text: "go" }, { id: "a1", role: "assistant", text: "Shipped the fix." }];
  assert.deepEqual(latestShownReply(items), { last: items[1], dismissed: false });
  const fence = { id: "a2", role: "assistant", text: "```decision-none\nrhetorical\n```" };
  // Stop hook turn: the real reply stays the turn's reply; the trailing fence only marks it dismissed.
  assert.deepEqual(latestShownReply([...items, { id: "s1", role: "system", text: "Stop hook: [Unfiled ask] …" }, fence], 1), { last: items[1], dismissed: true });
  // A platform-nudge turn that is only the fence shows nothing, and an earlier turn's reply doesn't count.
  const nudged = [...items, { id: "u2", role: "user", text: "[Unfiled ask] …" }, fence];
  assert.deepEqual(latestShownReply(nudged, 3), { last: null, dismissed: true });
  // Prose beside the fence is a real reply.
  assert.equal(latestShownReply([...items, { ...fence, text: `Done.\n${fence.text}` }]).dismissed, false);
  const src = readFileSync(join(process.cwd(), "lib/sessions/watcher.ts"), "utf-8");
  assert.match(src, /if \(orchestratorOn && !reply\.wrappedUp && !\(reply\.dismissed && !reply\.replyId\)\) noteWorkerEdge\(/);
});
