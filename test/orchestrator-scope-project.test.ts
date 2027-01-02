// Orchestrator scope-gated project suggestions (chat.smart_titles + orchestrator + projects):
// turn-1 project guessing skips orchestrators (not managed workers), and orchestrator project
// suggestions only run once >= 2 distinct work units cohere around one single project.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as DbModule from "../lib/db";
import type * as FeaturesModule from "../lib/features";
import type * as SmartModule from "../lib/smart-titles";
import type * as PassModule from "../lib/smart-titles-pass";
import type * as TasksModule from "../lib/orchestrator/tasks";
import type * as StoreModule from "../lib/orchestrator/store";
import type * as InboxModule from "../lib/inbox";
import type * as InboxEventsModule from "../lib/inbox-events";

const dataDir = mkdtempSync(join(tmpdir(), "orch-scope-project-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_FEATURES = "orchestrator,chat.smart_titles,projects";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const {
  NO_PROJECT,
  SCOPE_TITLE_MIN_INTERVAL_MS,
  buildScopeProjectChatPrompt,
  buildScopeProjectDecisionRequest,
  isMultiProjectScope,
  normalizeProjectLabel,
  orchestratorWorkUnitCount,
  parseProjectChatReply,
  parseProjectDecision,
  projectScopeSignature,
  projectToSuggest,
  scopeProjectAlreadyChecked,
  scopeProjectCooldownActive,
  unanimousWorkerProjectId,
}: typeof SmartModule = await import("../lib/smart-titles" + ".ts");
const { getDb, createThread, getThread, updateThread }: typeof DbModule = await import("../lib/db" + ".ts");
const { setFeatureOverride }: typeof FeaturesModule = await import("../lib/features" + ".ts");
const {
  orchestratorProjectScope,
  orchestratorScopeProjectStep,
  resetScopeProjectMarks,
  runOrchestratorScopeProjectPass,
  runSmartTitlesPass,
}: typeof PassModule = await import("../lib/smart-titles-pass" + ".ts");
const tasks: typeof TasksModule = await import("../lib/orchestrator/tasks" + ".ts");
const store: typeof StoreModule = await import("../lib/orchestrator/store" + ".ts");
const { listInboxStates }: typeof InboxModule = await import("../lib/inbox" + ".ts");
const { subscribeInbox }: typeof InboxEventsModule = await import("../lib/inbox-events" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (1, 'owner@example.com', 'Owner', 'admin', 'team')").run();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (2, 'other@example.com', 'Other', 'member', 'team')").run();
const ws = db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES (?, ?, 'linked', ?, 'botley', 'ready', ?, 1)");
ws.run("ws-orch", "Acme Orchestrator", dataDir, JSON.stringify({ sessions: { harnesses: [{ id: "claude" }], orchestrator: true } }));
ws.run("ws-billing", "billing-api", dataDir, JSON.stringify({ sessions: { harnesses: [{ id: "claude" }] } }));
ws.run("ws-docs", "docs-site", dataDir, JSON.stringify({ sessions: { harnesses: [{ id: "claude" }] } }));

// User 1 projects: p-billing and p-docs have >= 3 chats (eligible for classifier), p-small has 1 chat.
db.prepare("INSERT INTO projects (id, user_id, name, description) VALUES ('p-billing', 1, 'Billing', 'Stripe invoices and subscriptions')").run();
db.prepare("INSERT INTO projects (id, user_id, name, description) VALUES ('p-docs', 1, 'Docs', 'Documentation site and guides')").run();
db.prepare("INSERT INTO projects (id, user_id, name) VALUES ('p-small', 1, 'Small')").run();
db.prepare("INSERT INTO projects (id, user_id, name) VALUES ('p-other', 2, 'Other User Project')").run();

for (let i = 0; i < 3; i++) {
  createThread({ id: `seed-b-${i}`, userId: 1, title: `Billing chat ${i}`, projectId: "p-billing" });
  createThread({ id: `seed-d-${i}`, userId: 1, title: `Docs chat ${i}`, projectId: "p-docs" });
}

test("turn-1 smartTitlesPass skips project check on orchestrators but keeps it for managed workers and plain chats", async () => {
  createThread({ id: "t1-orch", userId: 1, title: "New chat", workspaceId: "ws-orch" });
  createThread({ id: "t1-worker", userId: 1, title: "New chat", workspaceId: "ws-orch" });
  createThread({ id: "t1-plain", userId: 1, title: "New chat", workspaceId: "ws-billing" });
  assert.ok(store.linkWorker("t1-orch", "t1-worker", 1));

  runSmartTitlesPass("t1-orch", "Let's plan today's cross-project work");
  runSmartTitlesPass("t1-worker", "Fix Stripe invoice rounding in checkout");
  runSmartTitlesPass("t1-plain", "Update the webhook signature test");
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(getThread("t1-orch")?.project_checked_at, null, "orchestrator must not claim project_checked_at on turn 1");
  assert.equal(getThread("t1-orch")?.project_suggestion, null);
  assert.ok(getThread("t1-worker")?.project_checked_at, "managed worker in orchestrator workspace still gets turn-1 project check");
  assert.ok(getThread("t1-plain")?.project_checked_at, "plain chat still gets turn-1 project check");
});

test("pure helpers: work unit deduplication, multi-project veto, unanimous worker project, signature, and cooldown", () => {
  assert.equal(normalizeProjectLabel("  Acme   Core "), "acme core");
  assert.equal(normalizeProjectLabel(null), "");

  // 1 task + its 1 attached active worker counts as 1 work unit, not 2.
  assert.equal(orchestratorWorkUnitCount({
    objectives: ["Ship sprint"],
    tasks: [{ title: "Task 1", status: "running", workerThreadId: "w1" }],
    workers: [{ id: "w1", title: "Worker 1" }],
  }), 1);

  // 1 active worker + 1 done task whose worker is archived (not in active workers) counts as 2 units.
  assert.equal(orchestratorWorkUnitCount({
    objectives: [],
    tasks: [
      { title: "Done task", status: "done", workerThreadId: "w-archived" },
      { title: "Running task", status: "running", workerThreadId: "w2" },
    ],
    workers: [{ id: "w2", title: "Worker 2" }],
  }), 2);

  // Multi-project veto: 2 distinct worker project IDs OR 2 distinct normalized task project names.
  assert.equal(isMultiProjectScope({
    objectives: [],
    tasks: [],
    workers: [
      { id: "w1", title: "W1", projectId: "p-billing", projectName: "Billing", projectOwned: true },
      { id: "w2", title: "W2", projectId: "p-docs", projectName: "Docs", projectOwned: true },
    ],
  }), true);
  assert.equal(isMultiProjectScope({
    objectives: [],
    tasks: [
      { title: "T1", status: "running", project: "Billing" },
      { title: "T2", status: "queued", project: "Docs" },
    ],
    workers: [],
  }), true);
  assert.equal(isMultiProjectScope({
    objectives: [],
    tasks: [
      { title: "T1", status: "running", project: "Acme  Core" },
      { title: "T2", status: "done", project: "acme core" },
    ],
    workers: [],
  }), false);
  // Alias difference between worker project name and task label does not hard-veto (goes to classifier).
  assert.equal(isMultiProjectScope({
    objectives: [],
    tasks: [{ title: "T1", status: "running", project: "Billing Platform", workerThreadId: "w1" }],
    workers: [
      { id: "w1", title: "W1", projectId: "p-billing", projectName: "Billing", projectOwned: true },
      { id: "w2", title: "W2", projectId: "p-billing", projectName: "Billing", projectOwned: true },
    ],
  }), false);

  // Unanimous explicit worker project requires >= 2 active workers accounting for every unit, owned, no conflicting task label.
  assert.equal(unanimousWorkerProjectId({
    objectives: [],
    tasks: [{ title: "T1", status: "running", project: "billing", workerThreadId: "w1" }],
    workers: [
      { id: "w1", title: "W1", projectId: "p-billing", projectName: "Billing", projectOwned: true },
      { id: "w2", title: "W2", projectId: "p-billing", projectName: "Billing", projectOwned: true },
    ],
  }), "p-billing");
  assert.equal(unanimousWorkerProjectId({
    objectives: [],
    tasks: [{ title: "T1", status: "running", project: "Docs", workerThreadId: "w1" }],
    workers: [
      { id: "w1", title: "W1", projectId: "p-billing", projectName: "Billing", projectOwned: true },
      { id: "w2", title: "W2", projectId: "p-billing", projectName: "Billing", projectOwned: true },
    ],
  }), null, "conflicting task project label blocks unanimous shortcut");
  assert.equal(unanimousWorkerProjectId({
    objectives: [],
    tasks: [{ title: "Unattached task", status: "queued", project: null, workerThreadId: null }],
    workers: [
      { id: "w1", title: "W1", projectId: "p-billing", projectName: "Billing", projectOwned: true },
      { id: "w2", title: "W2", projectId: "p-billing", projectName: "Billing", projectOwned: true },
    ],
  }), null, "unattached task must go to classifier");
  assert.equal(unanimousWorkerProjectId({
    objectives: [],
    tasks: [],
    workers: [
      { id: "w1", title: "W1", projectId: "p-other", projectName: "Other", projectOwned: false },
      { id: "w2", title: "W2", projectId: "p-other", projectName: "Other", projectOwned: false },
    ],
  }), null, "project must belong to the user");
  assert.equal(unanimousWorkerProjectId({
    objectives: [],
    tasks: [],
    workers: [
      { id: "w1", title: "W1", projectId: "p-billing", projectName: "Billing", projectOwned: true },
      { id: "w2", title: "W2", projectId: null, projectName: null, projectOwned: false },
    ],
  }), null, "unfiled active worker must go to classifier");

  // Signature is order/case-insensitive and ignores task status churn.
  const sigA = projectScopeSignature({
    objectives: ["Ship A"],
    tasks: [{ title: "T1", status: "queued", project: "Billing" }, { title: "T2", status: "running", project: null }],
    workers: [{ id: "w1", title: "W1", workspace: "billing-api" }, { id: "w2", title: "W2" }],
  });
  const sigB = projectScopeSignature({
    objectives: ["ship a"],
    tasks: [{ title: "t2", status: "done", project: null }, { title: "t1", status: "verifying", project: "billing" }],
    workers: [{ id: "w2", title: "w2" }, { id: "w1", title: "w1", workspace: "BILLING-API" }],
  });
  assert.equal(sigA, sigB);

  // Cooldown / dedup helpers.
  assert.equal(scopeProjectCooldownActive({ gen: 0, attemptAt: null, checkedSig: "s1" }, 0, 1), false, "null attemptAt is never in cooldown");
  assert.equal(scopeProjectCooldownActive({ gen: 0, attemptAt: 1000, checkedSig: null }, 0, 1000 + SCOPE_TITLE_MIN_INTERVAL_MS - 1), true);
  assert.equal(scopeProjectCooldownActive({ gen: 0, attemptAt: 1000, checkedSig: null }, 0, 1000 + SCOPE_TITLE_MIN_INTERVAL_MS), false);
  assert.equal(scopeProjectCooldownActive({ gen: 0, attemptAt: 1000, checkedSig: null }, 1, 1001), false);
  assert.equal(scopeProjectAlreadyChecked({ gen: 0, attemptAt: null, checkedSig: "s1" }, 0, "s1"), true);
  assert.equal(scopeProjectAlreadyChecked({ gen: 0, attemptAt: null, checkedSig: "s1" }, 1, "s1"), false);
});

test("scope project prompt builders cover both Decisions and Chat paths and never include first message", () => {
  const candidates = [
    { id: "p-billing", name: "Billing", description: "Stripe invoices", recentTitles: ["Tax fix"], chatCount: 4 },
    { id: "p-docs", name: "Docs", description: null, recentTitles: ["Install guide"], chatCount: 3 },
  ];
  const scope = {
    objectives: ["Ship invoice rounding fixes"],
    tasks: [{ title: "Fix tax rounding", status: "running", project: "Billing" }],
    workers: [
      { id: "w1", title: "Invoice worker", workspace: "billing-api", projectId: "p-billing", projectName: "Billing", projectOwned: true },
      { id: "w2", title: "New chat", workspace: "billing-api" },
    ],
  };

  const dec = buildScopeProjectDecisionRequest({ scope, title: "Billing sprint", candidates });
  assert.equal(dec.questions.project.type, "choice");
  assert.deepEqual(Object.keys(dec.questions.project.criteria), ["p-billing", "p-docs", NO_PROJECT]);
  assert.match(dec.questions.project.instructions, /usually span multiple projects/);
  assert.match(dec.questions.project.instructions, new RegExp(NO_PROJECT));
  assert.equal(dec.state.current_project, "none");
  const decPick = parseProjectDecision(
    { project: { type: "choice", choice: "p-billing", probabilities: { "p-billing": 0.91, [NO_PROJECT]: 0.05, "p-docs": 0.04 } } },
    null,
    ["p-billing", "p-docs"],
  );
  assert.equal(projectToSuggest(decPick, null, "decisions"), "p-billing");

  const chatPrompt = buildScopeProjectChatPrompt({ scope, title: "Billing sprint", candidates });
  assert.match(chatPrompt, /Orchestrator chats usually coordinate work across multiple projects/);
  assert.match(chatPrompt, new RegExp(`Choose ${NO_PROJECT} unless EVERY work item`));
  assert.match(chatPrompt, /Orchestrator title: Billing sprint/);
  assert.match(chatPrompt, /Fix tax rounding \(project: Billing\)/);
  assert.match(chatPrompt, /Invoice worker \(workspace: billing-api, project: Billing\)/);
  assert.match(chatPrompt, /\(untitled worker\) \(workspace: billing-api\)/);
  const chatPick = parseProjectChatReply('{"project": "p-billing", "confidence": 0.92}', ["p-billing", "p-docs"]);
  assert.equal(projectToSuggest(chatPick, null, "chat"), "p-billing");
  const noPick = parseProjectChatReply(`{"project": "${NO_PROJECT}", "confidence": 0.95}`, ["p-billing", "p-docs"]);
  assert.equal(projectToSuggest(noPick, null, "chat"), null);
});

test("orchestratorProjectScope includes done tasks and untitled active workers, excludes cancelled, suggested, child tasks, and archived workers", () => {
  createThread({ id: "t-scope-orch", userId: 1, title: "First message placeholder", workspaceId: "ws-orch" });
  tasks.createObjective({ orchestratorThreadId: "t-scope-orch", userId: 1, text: "Billing release", source: "user" });
  const tRun = tasks.createTask({ orchestratorThreadId: "t-scope-orch", title: "Active task", model: "m", effort: "low", project: "Billing" });
  const tDone = tasks.createTask({ orchestratorThreadId: "t-scope-orch", title: "Finished task", model: "m", effort: "low", project: "Billing" });
  const tCancel = tasks.createTask({ orchestratorThreadId: "t-scope-orch", title: "Cancelled task", model: "m", effort: "low", project: "Docs" });
  const tSuggest = tasks.createTask({ orchestratorThreadId: "t-scope-orch", title: "Suggested idea", model: "", effort: "medium", project: "Docs", suggested: true });
  assert.ok(tRun.ok && tDone.ok && tCancel.ok && tSuggest.ok);
  if (tDone.ok) tasks.applyTaskChange(tDone.task.id, { status: "done", note: "done" });
  if (tCancel.ok) tasks.applyTaskChange(tCancel.task.id, { status: "cancelled", note: "cancel" });
  if (tRun.ok) tasks.createTask({ orchestratorThreadId: "t-scope-orch", parentId: tRun.task.id, title: "Subtask", model: "m", effort: "low", project: "Docs" });

  createThread({ id: "t-scope-w1", userId: 1, title: "New chat", workspaceId: "ws-billing", projectId: "p-billing" });
  createThread({ id: "t-scope-w2", userId: 1, title: "Archived worker", workspaceId: "ws-docs", projectId: "p-docs" });
  createThread({ id: "t-scope-w3", userId: 1, title: "Foreign project worker", projectId: "p-other" });
  for (const w of ["t-scope-w1", "t-scope-w2", "t-scope-w3"]) assert.ok(store.linkWorker("t-scope-orch", w, 1));
  db.prepare("INSERT INTO thread_marks (user_id, thread_id, archived_at) VALUES (1, 't-scope-w2', '2099-01-01 00:00:00.000')").run();

  const scope = orchestratorProjectScope("t-scope-orch", 1);
  assert.deepEqual(scope.objectives, ["Billing release"]);
  assert.deepEqual(scope.tasks.map((t) => t.title).sort(), ["Active task", "Finished task"]);
  assert.deepEqual(scope.workers.map((w) => w.id).sort(), ["t-scope-w1", "t-scope-w3"]);
  const w1 = scope.workers.find((w) => w.id === "t-scope-w1");
  const w3 = scope.workers.find((w) => w.id === "t-scope-w3");
  assert.equal(w1?.projectOwned, true);
  assert.equal(w1?.projectName, "Billing");
  assert.equal(w3?.projectOwned, false);
  assert.equal(w3?.projectName, null);
});

test("minimum scope gate: blocks < 2 distinct units including 1 task + its attached worker, subtasks, cancelled, and suggested tasks", async () => {
  createThread({ id: "t-min", userId: 1, title: "First message should never leak", workspaceId: "ws-orch" });
  tasks.createObjective({ orchestratorThreadId: "t-min", userId: 1, text: "Work on billing", source: "user" });
  resetScopeProjectMarks();

  let calls = 0;
  const spy = async () => { calls++; return "p-billing"; };
  const t0 = 1_000_000;

  // 0 units (only an objective).
  assert.equal(await orchestratorScopeProjectStep("t-min", t0, spy), null);
  assert.equal(calls, 0);

  // 1 task + its 1 attached active worker = 1 unit, plus a subtask, a cancelled task, and a suggested task.
  createThread({ id: "t-min-w1", userId: 1, title: "Worker 1", workspaceId: "ws-billing" });
  assert.ok(store.linkWorker("t-min", "t-min-w1", 1));
  const t1 = tasks.createTask({ orchestratorThreadId: "t-min", title: "Billing fix 1", workerThreadId: "t-min-w1", model: "m", effort: "low" });
  assert.ok(t1.ok);
  if (t1.ok) tasks.createTask({ orchestratorThreadId: "t-min", parentId: t1.task.id, title: "Child", model: "m", effort: "low" });
  const tCanc = tasks.createTask({ orchestratorThreadId: "t-min", title: "Cancelled", model: "m", effort: "low" });
  if (tCanc.ok) tasks.applyTaskChange(tCanc.task.id, { status: "cancelled" });
  tasks.createTask({ orchestratorThreadId: "t-min", title: "Suggested", model: "", effort: "medium", suggested: true });

  assert.equal(await orchestratorScopeProjectStep("t-min", t0 + 100, spy), null);
  assert.equal(calls, 0);

  // Complete task 1 and archive worker 1, then start task 2 with worker 2: 1 done task + 1 active worker = 2 units!
  if (t1.ok) tasks.applyTaskChange(t1.task.id, { status: "done" });
  db.prepare("INSERT INTO thread_marks (user_id, thread_id, archived_at) VALUES (1, 't-min-w1', '2099-01-01 00:00:00.000')").run();
  createThread({ id: "t-min-w2", userId: 1, title: "Worker 2", workspaceId: "ws-billing" });
  assert.ok(store.linkWorker("t-min", "t-min-w2", 1));
  tasks.createTask({ orchestratorThreadId: "t-min", title: "Billing fix 2", workerThreadId: "t-min-w2", model: "m", effort: "low" });

  let seenTitle: string | null | undefined;
  const check = async (input: { title: string | null }) => { calls++; seenTitle = input.title; return "p-billing"; };
  assert.equal(await orchestratorScopeProjectStep("t-min", t0 + 200, check), "p-billing");
  assert.equal(calls, 1);
  assert.equal(seenTitle, null, "placeholder first-message title is never passed to classifier");
  assert.equal(getThread("t-min")?.project_suggestion, "p-billing");
});

test("deterministic unanimous worker project suggests without classifier, works with manual title, and publishes inbox change", async () => {
  createThread({ id: "t-unan", userId: 1, title: "My manual sprint name", workspaceId: "ws-orch" });
  updateThread("t-unan", { title: "My manual sprint name", titleManual: true });
  // Even a project with < 3 chats (p-small) qualifies for deterministic unanimous because workers are explicitly filed there.
  createThread({ id: "t-unan-w1", userId: 1, title: "W1", projectId: "p-small" });
  createThread({ id: "t-unan-w2", userId: 1, title: "W2", projectId: "p-small" });
  assert.ok(store.linkWorker("t-unan", "t-unan-w1", 1));
  assert.ok(store.linkWorker("t-unan", "t-unan-w2", 1));
  resetScopeProjectMarks();

  const published: string[] = [];
  const unsub = subscribeInbox((id) => published.push(id));
  try {
    let calls = 0;
    const never = async () => { calls++; return "p-docs"; };
    assert.equal(await orchestratorScopeProjectStep("t-unan", 2_000_000, never), "p-small");
    assert.equal(calls, 0, "unanimous explicit worker project never calls classifier");
    assert.equal(getThread("t-unan")?.project_suggestion, "p-small");
    assert.ok(published.includes("t-unan"), "setting suggestion publishes inbox change");
    assert.deepEqual(listInboxStates(1, ["t-unan"])[0]?.projectSuggestion, { id: "p-small", name: "Small" });

    // Re-running with unchanged scope does not re-publish or re-write.
    published.length = 0;
    assert.equal(await orchestratorScopeProjectStep("t-unan", 2_000_100, never), null);
    assert.equal(published.length, 0);
  } finally {
    unsub();
  }
});

test("deterministic unanimous also runs through runOrchestratorScopeProjectPass without any classifier configured", async () => {
  createThread({ id: "t-pass-unan", userId: 1, title: "Manual title", workspaceId: "ws-orch" });
  updateThread("t-pass-unan", { title: "Manual title", titleManual: true });
  createThread({ id: "t-pass-w1", userId: 1, title: "W1", projectId: "p-billing" });
  createThread({ id: "t-pass-w2", userId: 1, title: "W2", projectId: "p-billing" });
  assert.ok(store.linkWorker("t-pass-unan", "t-pass-w1", 1));
  assert.ok(store.linkWorker("t-pass-unan", "t-pass-w2", 1));
  resetScopeProjectMarks();

  runOrchestratorScopeProjectPass("t-pass-unan", 2_500_000);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(getThread("t-pass-unan")?.project_suggestion, "p-billing");
});

test("deterministic multi-project veto skips classifier and clears stale suggestion immediately (even inside cooldown)", async () => {
  createThread({ id: "t-veto", userId: 1, title: "Sprint", workspaceId: "ws-orch" });
  createThread({ id: "t-veto-w1", userId: 1, title: "Invoice bug", workspaceId: "ws-billing" });
  createThread({ id: "t-veto-w2", userId: 1, title: "Tax rounding", workspaceId: "ws-billing" });
  assert.ok(store.linkWorker("t-veto", "t-veto-w1", 1));
  assert.ok(store.linkWorker("t-veto", "t-veto-w2", 1));
  resetScopeProjectMarks();

  const t0 = 3_000_000;
  let calls = 0;
  const suggestBilling = async () => { calls++; return "p-billing"; };
  assert.equal(await orchestratorScopeProjectStep("t-veto", t0, suggestBilling), "p-billing");
  assert.equal(calls, 1);
  assert.equal(getThread("t-veto")?.project_suggestion, "p-billing");

  // Add a worker in p-docs and file w1 into p-billing: 2 distinct worker project_ids inside cooldown.
  updateThread("t-veto-w1", { projectId: "p-billing" });
  createThread({ id: "t-veto-w3", userId: 1, title: "Docs update", projectId: "p-docs" });
  assert.ok(store.linkWorker("t-veto", "t-veto-w3", 1));

  const published: string[] = [];
  const unsub = subscribeInbox((id) => published.push(id));
  try {
    assert.equal(await orchestratorScopeProjectStep("t-veto", t0 + 5_000, suggestBilling), null);
    assert.equal(calls, 1, "multi-project veto must not call classifier");
    assert.equal(getThread("t-veto")?.project_suggestion, null, "stale suggestion is cleared");
    assert.ok(published.includes("t-veto"), "clearing stale suggestion publishes inbox change");
    assert.equal(listInboxStates(1, ["t-veto"])[0]?.projectSuggestion, null);
  } finally {
    unsub();
  }

  // Task-label multi-project veto also clears a stale suggestion without calling classifier.
  createThread({ id: "t-veto-tasks", userId: 1, title: "Tasks veto", workspaceId: "ws-orch" });
  updateThread("t-veto-tasks", { projectSuggestion: "p-billing" });
  tasks.createTask({ orchestratorThreadId: "t-veto-tasks", title: "Billing item", model: "m", effort: "low", project: "Billing" });
  tasks.createTask({ orchestratorThreadId: "t-veto-tasks", title: "Docs item", model: "m", effort: "low", project: "Docs" });
  let taskCalls = 0;
  assert.equal(await orchestratorScopeProjectStep("t-veto-tasks", t0, async () => { taskCalls++; return "p-billing"; }), null);
  assert.equal(taskCalls, 0);
  assert.equal(getThread("t-veto-tasks")?.project_suggestion, null);
});

test("guards: already filed, dismissed, projects feature off, non-orchestrator, and manual title still allowed", async () => {
  resetScopeProjectMarks();
  let calls = 0;
  const spy = async () => { calls++; return "p-billing"; };

  // Already filed orchestrator: skip.
  createThread({ id: "t-filed", userId: 1, title: "Filed orch", workspaceId: "ws-orch", projectId: "p-docs" });
  createThread({ id: "t-filed-w1", userId: 1, title: "W1", projectId: "p-billing" });
  createThread({ id: "t-filed-w2", userId: 1, title: "W2", projectId: "p-billing" });
  assert.ok(store.linkWorker("t-filed", "t-filed-w1", 1));
  assert.ok(store.linkWorker("t-filed", "t-filed-w2", 1));
  assert.equal(await orchestratorScopeProjectStep("t-filed", 4_000_000, spy), null);
  assert.equal(getThread("t-filed")?.project_suggestion, null);

  // Dismissed orchestrator: skip.
  createThread({ id: "t-dismissed", userId: 1, title: "Dismissed orch", workspaceId: "ws-orch" });
  updateThread("t-dismissed", { projectSuggestionDismissed: true });
  createThread({ id: "t-dis-w1", userId: 1, title: "W1", projectId: "p-billing" });
  createThread({ id: "t-dis-w2", userId: 1, title: "W2", projectId: "p-billing" });
  assert.ok(store.linkWorker("t-dismissed", "t-dis-w1", 1));
  assert.ok(store.linkWorker("t-dismissed", "t-dis-w2", 1));
  assert.equal(await orchestratorScopeProjectStep("t-dismissed", 4_000_000, spy), null);
  assert.equal(getThread("t-dismissed")?.project_suggestion, null);

  // Managed worker in orchestrator workspace: skip.
  createThread({ id: "t-w-parent", userId: 1, title: "Parent", workspaceId: "ws-orch" });
  createThread({ id: "t-w-child", userId: 1, title: "Worker", workspaceId: "ws-orch" });
  createThread({ id: "t-w-g1", userId: 1, title: "G1", projectId: "p-billing" });
  createThread({ id: "t-w-g2", userId: 1, title: "G2", projectId: "p-billing" });
  assert.ok(store.linkWorker("t-w-parent", "t-w-child", 1));
  assert.ok(store.linkWorker("t-w-child", "t-w-g1", 1));
  assert.ok(store.linkWorker("t-w-child", "t-w-g2", 1));
  assert.equal(await orchestratorScopeProjectStep("t-w-child", 4_000_000, spy), null);
  assert.equal(getThread("t-w-child")?.project_suggestion, null);
  assert.equal(calls, 0);

  // Manual title does NOT stop classifier-backed scope project checks, and passes the manual title.
  createThread({ id: "t-manual", userId: 1, title: "Q1 Billing Cleanup", workspaceId: "ws-orch" });
  updateThread("t-manual", { title: "Q1 Billing Cleanup", titleManual: true });
  tasks.createTask({ orchestratorThreadId: "t-manual", title: "Audit webhooks", model: "m", effort: "low" });
  tasks.createTask({ orchestratorThreadId: "t-manual", title: "Fix proration", model: "m", effort: "low" });
  let capturedTitle: string | null = null;
  let capturedCandidateIds: string[] = [];
  const res = await orchestratorScopeProjectStep("t-manual", 4_000_000, async ({ title, candidates }) => {
    capturedTitle = title;
    capturedCandidateIds = candidates.map((c) => c.id).sort();
    return "p-billing";
  });
  assert.equal(res, "p-billing");
  assert.equal(capturedTitle, "Q1 Billing Cleanup");
  assert.deepEqual(capturedCandidateIds, ["p-billing", "p-docs"], "only projects with >= 3 chats are candidates");
  assert.equal(getThread("t-manual")?.project_suggestion, "p-billing");

  // Projects feature off: skip completely.
  createThread({ id: "t-proj-off", userId: 1, title: "Off", workspaceId: "ws-orch" });
  createThread({ id: "t-po-w1", userId: 1, title: "W1", projectId: "p-billing" });
  createThread({ id: "t-po-w2", userId: 1, title: "W2", projectId: "p-billing" });
  assert.ok(store.linkWorker("t-proj-off", "t-po-w1", 1));
  assert.ok(store.linkWorker("t-proj-off", "t-po-w2", 1));
  setFeatureOverride("projects", false, "test");
  try {
    assert.equal(await orchestratorScopeProjectStep("t-proj-off", 4_000_000, spy), null);
    assert.equal(getThread("t-proj-off")?.project_suggestion, null);
  } finally {
    setFeatureOverride("projects", null, "test");
  }
});

test("classifier cooldown, dedup, retry after failure, auto-clear on NO_PROJECT, and reset/concurrent-edit safety", async () => {
  createThread({ id: "t-cd", userId: 1, title: "Billing", workspaceId: "ws-orch" });
  updateThread("t-cd", { title: "Billing", titleManual: false, titleSmart: 2 });
  tasks.createTask({ orchestratorThreadId: "t-cd", title: "Invoice PDF", model: "m", effort: "low" });
  tasks.createTask({ orchestratorThreadId: "t-cd", title: "Stripe retries", model: "m", effort: "low" });
  resetScopeProjectMarks();

  const t0 = 5_000_000;
  let calls = 0;
  const fail = async () => { calls++; throw new Error("classifier timeout"); };
  const pickBilling = async () => { calls++; return "p-billing"; };
  const pickNone = async () => { calls++; return null; };

  // Failed classifier call retries after cooldown and does not clear an existing suggestion.
  updateThread("t-cd", { projectSuggestion: "p-docs" });
  await assert.rejects(orchestratorScopeProjectStep("t-cd", t0, fail), /classifier timeout/);
  assert.equal(getThread("t-cd")?.project_suggestion, "p-docs", "failed call keeps existing suggestion");
  assert.equal(await orchestratorScopeProjectStep("t-cd", t0 + 1_000, pickBilling), null, "inside cooldown nothing runs");
  assert.equal(calls, 1);

  assert.equal(await orchestratorScopeProjectStep("t-cd", t0 + SCOPE_TITLE_MIN_INTERVAL_MS, pickBilling), "p-billing", "retries after cooldown");
  assert.equal(calls, 2);
  assert.equal(getThread("t-cd")?.project_suggestion, "p-billing");

  // Same scope is not re-checked even after cooldown.
  assert.equal(await orchestratorScopeProjectStep("t-cd", t0 + SCOPE_TITLE_MIN_INTERVAL_MS * 3, pickNone), null);
  assert.equal(calls, 2);

  // Scope changes -> waits for cooldown -> classifier returns null -> auto-clears stale suggestion & publishes inbox change.
  tasks.createTask({ orchestratorThreadId: "t-cd", title: "Unrelated research", model: "m", effort: "low" });
  assert.equal(await orchestratorScopeProjectStep("t-cd", t0 + SCOPE_TITLE_MIN_INTERVAL_MS + 1_000, pickNone), null, "cooldown blocks early re-check");
  assert.equal(calls, 2);

  const published: string[] = [];
  const unsub = subscribeInbox((id) => published.push(id));
  try {
    assert.equal(await orchestratorScopeProjectStep("t-cd", t0 + SCOPE_TITLE_MIN_INTERVAL_MS * 2, pickNone), null);
    assert.equal(calls, 3);
    assert.equal(getThread("t-cd")?.project_suggestion, null, "classifier returning null clears stale suggestion");
    assert.ok(published.includes("t-cd"), "auto-clear publishes inbox change");
  } finally {
    unsub();
  }

  // Missing classifier (null) never clears an existing suggestion.
  updateThread("t-cd", { projectSuggestion: "p-billing" });
  tasks.createTask({ orchestratorThreadId: "t-cd", title: "Another item", model: "m", effort: "low" });
  assert.equal(await orchestratorScopeProjectStep("t-cd", t0 + SCOPE_TITLE_MIN_INTERVAL_MS * 4, null), null);
  assert.equal(getThread("t-cd")?.project_suggestion, "p-billing");

  // Reset mid-flight drops stale classifier result and clears cooldown/checkedSig for the new generation.
  createThread({ id: "t-race", userId: 1, title: "Race", workspaceId: "ws-orch" });
  tasks.createTask({ orchestratorThreadId: "t-race", title: "Task A", model: "m", effort: "low" });
  tasks.createTask({ orchestratorThreadId: "t-race", title: "Task B", model: "m", effort: "low" });
  const r1 = await orchestratorScopeProjectStep("t-race", t0, async () => {
    updateThread("t-race", { title: "New chat" });
    return "p-billing";
  });
  assert.equal(r1, null, "reset mid-flight drops result");
  assert.equal(getThread("t-race")?.project_suggestion, null);

  // Immediately after reset, cooldown is cleared for the new generation.
  const r2 = await orchestratorScopeProjectStep("t-race", t0 + 100, async () => "p-billing");
  assert.equal(r2, "p-billing", "new generation runs without old cooldown");

  // Dismissal mid-flight drops classifier result.
  createThread({ id: "t-race-dis", userId: 1, title: "Race dis", workspaceId: "ws-orch" });
  tasks.createTask({ orchestratorThreadId: "t-race-dis", title: "Task A", model: "m", effort: "low" });
  tasks.createTask({ orchestratorThreadId: "t-race-dis", title: "Task B", model: "m", effort: "low" });
  const r3 = await orchestratorScopeProjectStep("t-race-dis", t0, async () => {
    updateThread("t-race-dis", { projectSuggestionDismissed: true });
    return "p-billing";
  });
  assert.equal(r3, null, "dismissal mid-flight drops result");
  assert.equal(getThread("t-race-dis")?.project_suggestion, null);

  // Filing mid-flight drops classifier result.
  createThread({ id: "t-race-file", userId: 1, title: "Race file", workspaceId: "ws-orch" });
  tasks.createTask({ orchestratorThreadId: "t-race-file", title: "Task A", model: "m", effort: "low" });
  tasks.createTask({ orchestratorThreadId: "t-race-file", title: "Task B", model: "m", effort: "low" });
  const r4 = await orchestratorScopeProjectStep("t-race-file", t0, async () => {
    updateThread("t-race-file", { projectId: "p-docs" });
    return "p-billing";
  });
  assert.equal(r4, null, "filing mid-flight drops result");
  assert.equal(getThread("t-race-file")?.project_suggestion, null);

  // Classifier returning an unknown or non-owned project id is ignored (and clears any stale suggestion).
  createThread({ id: "t-bad-id", userId: 1, title: "Bad id", workspaceId: "ws-orch" });
  updateThread("t-bad-id", { projectSuggestion: "p-docs" });
  tasks.createTask({ orchestratorThreadId: "t-bad-id", title: "Task A", model: "m", effort: "low" });
  tasks.createTask({ orchestratorThreadId: "t-bad-id", title: "Task B", model: "m", effort: "low" });
  assert.equal(await orchestratorScopeProjectStep("t-bad-id", t0, async () => "p-other"), null);
  assert.equal(getThread("t-bad-id")?.project_suggestion, null);
});

test("unanimous shortcut falls through to classifier when unattached tasks, conflicting labels, or unowned projects exist", async () => {
  resetScopeProjectMarks();
  const t0 = 6_000_000;

  // 2 active workers in p-billing + 1 unattached task -> must call classifier.
  createThread({ id: "t-fb-unatt", userId: 1, title: "Fallback unattached", workspaceId: "ws-orch" });
  createThread({ id: "t-fb-u1", userId: 1, title: "W1", projectId: "p-billing" });
  createThread({ id: "t-fb-u2", userId: 1, title: "W2", projectId: "p-billing" });
  assert.ok(store.linkWorker("t-fb-unatt", "t-fb-u1", 1));
  assert.ok(store.linkWorker("t-fb-unatt", "t-fb-u2", 1));
  tasks.createTask({ orchestratorThreadId: "t-fb-unatt", title: "Extra unfiled task", model: "m", effort: "low" });
  let uCalls = 0;
  assert.equal(await orchestratorScopeProjectStep("t-fb-unatt", t0, async () => { uCalls++; return null; }), null);
  assert.equal(uCalls, 1);
  assert.equal(getThread("t-fb-unatt")?.project_suggestion, null);

  // 2 active workers in p-billing + 1 attached task with conflicting project label -> must call classifier.
  createThread({ id: "t-fb-conf", userId: 1, title: "Fallback conflict", workspaceId: "ws-orch" });
  createThread({ id: "t-fb-c1", userId: 1, title: "W1", projectId: "p-billing" });
  createThread({ id: "t-fb-c2", userId: 1, title: "W2", projectId: "p-billing" });
  assert.ok(store.linkWorker("t-fb-conf", "t-fb-c1", 1));
  assert.ok(store.linkWorker("t-fb-conf", "t-fb-c2", 1));
  tasks.createTask({ orchestratorThreadId: "t-fb-conf", title: "Alias task", workerThreadId: "t-fb-c1", project: "Docs", model: "m", effort: "low" });
  let cCalls = 0;
  assert.equal(await orchestratorScopeProjectStep("t-fb-conf", t0, async () => { cCalls++; return "p-billing"; }), "p-billing");
  assert.equal(cCalls, 1);

  // 2 active workers pointing to another user's project (p-other) -> never deterministically suggested.
  createThread({ id: "t-fb-own", userId: 1, title: "Fallback foreign", workspaceId: "ws-orch" });
  createThread({ id: "t-fb-o1", userId: 1, title: "W1", projectId: "p-other" });
  createThread({ id: "t-fb-o2", userId: 1, title: "W2", projectId: "p-other" });
  assert.ok(store.linkWorker("t-fb-own", "t-fb-o1", 1));
  assert.ok(store.linkWorker("t-fb-own", "t-fb-o2", 1));
  let oCalls = 0;
  assert.equal(await orchestratorScopeProjectStep("t-fb-own", t0, async () => { oCalls++; return null; }), null);
  assert.equal(oCalls, 1);
  assert.equal(getThread("t-fb-own")?.project_suggestion, null);
});
