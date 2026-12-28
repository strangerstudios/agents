import assert from "node:assert/strict";
import test from "node:test";
import { buildActivityRows } from "../lib/stream/build-rows.ts";
import { toolTitle, toolKeyArg, toolResultBrief, shortError, readDelegateTrace, enrichActivityRows, instrumentWorkerTools, stripDelegateTrace } from "../lib/stream/tool-brief.ts";
import { turnStatus, toolVerb, foldLiveRows } from "../lib/stream/turn-status.ts";
import type { ActivityEvent } from "../lib/stream/events.ts";
import type { BuildRowsInput } from "../lib/stream/build-rows.ts";

/** buildActivityRows + the verbose enrichment pass, as ChatActivity runs them. */
function verboseRows(input: BuildRowsInput) {
  return enrichActivityRows(buildActivityRows(input).rows, input.events ?? []);
}

test("tool titles read as plain words", () => {
  assert.equal(toolTitle("readUrl"), "Read");
  assert.equal(toolTitle("listOpenTickets"), "List open tickets");
  assert.equal(toolTitle("list_open_tickets"), "List open tickets");
  assert.equal(toolTitle("delegate"), "Subagent");
});

test("key argument prefers url, then query, then path/command/task", () => {
  assert.equal(toolKeyArg({ url: "https://www.example.com/a/b/?x=1", depth: "deep" }), "example.com/a/b");
  assert.equal(toolKeyArg({ query: "is_meta", repo: "acme-core" }), "is_meta · acme-core");
  assert.equal(toolKeyArg({ path: "src/app.ts" }), "src/app.ts");
  assert.equal(toolKeyArg({ limit: 3 }), "");
  assert.ok(toolKeyArg({ query: "y".repeat(500) }).length <= 80);
});

test("result briefs summarize common output shapes", () => {
  assert.equal(toolResultBrief("webSearch", { results: new Array(12).fill({}) }), "Found 12 results");
  assert.equal(toolResultBrief("webSearch", { results: [] }), "No results");
  assert.equal(
    toolResultBrief("readUrl", { content: "x".repeat(3200) }, { input: { url: "https://github.com/a/b" } }),
    "Read github.com (3.2k chars)",
  );
  assert.equal(toolResultBrief("readUrl", { error: "read-url exited 2: Error: HTTP 404 Not Found" }), "Failed: 404 Not Found");
  assert.equal(toolResultBrief("grok", { answer: "a".repeat(900) }), "Answered (900 chars)");
  assert.equal(toolResultBrief("delegate", { summary: "s".repeat(4500), steps: 6 }), "Returned 4.5k chars · 6 steps");
  assert.equal(toolResultBrief("recallMemory", { memories: [1, 2] }), "Recalled 2 memories");
  assert.equal(toolResultBrief("x", undefined, { ok: false, errorText: "Error: boom" }), "Failed: boom");
  assert.equal(shortError("HTTP 503 Service Unavailable"), "503 Service Unavailable");
});

test("readDelegateTrace drops malformed entries", () => {
  const trace = readDelegateTrace({ trace: [{ id: "a", name: "webSearch", ok: true, ms: 5 }, { name: 3 }, null] });
  assert.equal(trace.length, 1);
  assert.equal(trace[0].name, "webSearch");
  assert.deepEqual(readDelegateTrace({ summary: "x" }), []);
});

test("delegate row nests live child calls from subtool events", () => {
  const events: ActivityEvent[] = [
    { kind: "tool-start", at: 1000, toolCallId: "d1", toolName: "delegate" },
    { kind: "subagent-start", at: 1100, parentToolCallId: "d1", profile: "researcher", model: "acme/fast-1", tier: "mid" },
    { kind: "subtool-start", at: 1200, parentToolCallId: "d1", toolCallId: "c1", toolName: "webSearch", arg: "foo" },
    { kind: "subtool-end", at: 1700, parentToolCallId: "d1", toolCallId: "c1", toolName: "webSearch", ok: true, result: "Found 3 results" },
    { kind: "subtool-start", at: 1800, parentToolCallId: "d1", toolCallId: "c2", toolName: "readUrl", arg: "example.com" },
    { kind: "subtool-start", at: 1900, parentToolCallId: "other", toolCallId: "c9", toolName: "readUrl" },
  ];
  const rows = verboseRows({
    parts: [{ type: "tool-delegate", toolCallId: "d1", state: "input-available", input: { task: "Find foo" } }],
    events,
  });
  const d = rows[0];
  assert.equal(d.active, true);
  assert.equal(d.title, "researcher");
  assert.equal(d.model, "acme/fast-1");
  assert.equal(d.tier, "mid");
  assert.equal(d.detail, "Find foo");
  assert.equal(d.children?.length, 2);
  assert.deepEqual(
    d.children?.map((c) => [c.toolName, c.active, c.result, c.durationMs]),
    [["webSearch", false, "Found 3 results", 500], ["readUrl", true, undefined, undefined]],
  );
});

test("finished delegate falls back to the persisted trace and closes children", () => {
  const rows = verboseRows({
    parts: [{
      type: "tool-delegate",
      toolCallId: "d1",
      state: "output-available",
      input: { task: "t", agent: "analyst" },
      output: { summary: "done", profile: "analyst", model: "acme/big", tier: "top", steps: 2, trace: [
        { id: "c1", name: "readUrl", arg: "example.com/x", ok: false, ms: 300, result: "Failed: 404" },
      ] },
    }],
  });
  const d = rows[0];
  assert.equal(d.active, false);
  assert.equal(d.result, "Returned 4 chars · 2 steps");
  assert.equal(d.children?.[0].result, "Failed: 404");
  assert.equal(d.children?.[0].ok, false);

  // Live events with a never-ended child: once the delegate is done, nothing spins.
  const r2 = verboseRows({
    parts: [{ type: "tool-delegate", toolCallId: "d1", state: "output-available", input: { task: "t" }, output: { error: "Worker timed out" } }],
    events: [{ kind: "subtool-start", at: 1, parentToolCallId: "d1", toolCallId: "c1", toolName: "readUrl" }],
  });
  assert.equal(r2[0].children?.[0].active, false);
  assert.equal(r2[0].result, "Failed: Worker timed out");
});

test("tool rows carry key argument and result", () => {
  const rows = verboseRows({
    parts: [
      { type: "tool-webSearch", toolCallId: "a", state: "output-available", input: { query: "foo bar" }, output: { results: [1] } },
      { type: "tool-readUrl", toolCallId: "b", state: "input-available", input: { url: "https://example.com/p" } },
    ],
  });
  assert.equal(rows[0].arg, "foo bar");
  assert.equal(rows[0].result, "Found 1 result");
  assert.equal(rows[1].arg, "example.com/p");
  assert.equal(rows[1].active, true);
  assert.equal(rows[1].result, undefined);
});

test("turn status counts helpers and every tool call", () => {
  const events: ActivityEvent[] = [
    { kind: "tool-start", at: 1, toolCallId: "d1", toolName: "delegate" },
    { kind: "tool-start", at: 1, toolCallId: "d2", toolName: "delegate" },
    { kind: "tool-start", at: 1, toolCallId: "s1", toolName: "webSearch" },
    { kind: "subtool-start", at: 2, parentToolCallId: "d1", toolCallId: "c1", toolName: "readUrl" },
    { kind: "subtool-start", at: 2, parentToolCallId: "d2", toolCallId: "c2", toolName: "readUrl" },
  ];
  const rows = [
    { id: "d1", kind: "tool" as const, label: "delegate", toolName: "delegate", title: "researcher", active: true },
    { id: "d2", kind: "tool" as const, label: "delegate", toolName: "delegate", title: "researcher", active: true },
    { id: "s1", kind: "tool" as const, label: "webSearch", toolName: "webSearch", active: false },
  ];
  assert.deepEqual(turnStatus(rows, events, "tool"), { verb: "Researching", helpersRunning: 2, toolCalls: 3 });
  rows[1].title = "analyst";
  assert.equal(turnStatus(rows, events, "tool").verb, "Delegating");
  assert.equal(turnStatus([], [], "thinking").verb, "Thinking");
  assert.equal(toolVerb("firecrawlSearch"), "Searching");
  assert.equal(toolVerb("readUrl"), "Reading");
});

test("instrumented worker tools emit start/end and build a trace", async () => {
  const events: ActivityEvent[] = [];
  let t = 100;
  const { tools, trace } = instrumentWorkerTools(
    {
      webSearch: { description: "s", execute: async () => ({ results: [1, 2] }) },
      readUrl: { execute: async () => ({ error: "HTTP 503 Service Unavailable" }) },
      boom: { execute: async () => { throw new Error("kaput"); } },
      noExec: { description: "client-side" },
    },
    { parentToolCallId: "d1", emit: (e) => events.push(e), now: () => (t += 10) },
  );
  assert.equal((tools.webSearch as { description: string }).description, "s");
  assert.equal(tools.noExec.description, "client-side");
  const exec = (name: keyof typeof tools, input: unknown, id?: string) =>
    (tools[name] as unknown as { execute: (i: unknown, o: unknown) => Promise<unknown> }).execute(input, { toolCallId: id });
  assert.deepEqual(await exec("webSearch", { query: "q" }, "c1"), { results: [1, 2] });
  await exec("readUrl", { url: "https://example.com/x" }, "c2");
  await assert.rejects(exec("boom", {}), /kaput/);

  assert.deepEqual(events.map((e) => e.kind), ["subtool-start", "subtool-end", "subtool-start", "subtool-end", "subtool-start", "subtool-end"]);
  assert.deepEqual(
    trace.map((e) => [e.id, e.name, e.arg, e.ok, e.ms, e.result]),
    [
      ["c1", "webSearch", "q", true, 10, "Found 2 results"],
      ["c2", "readUrl", "example.com/x", false, 10, "Failed: 503 Service Unavailable"],
      ["boom-2", "boom", undefined, false, 10, "Failed: kaput"],
    ],
  );
});

test("instrumented tools still trace without a parent id, and a throwing sink is harmless", async () => {
  const { tools, trace } = instrumentWorkerTools(
    { a: { execute: async () => "ok" } },
    { emit: () => { throw new Error("sink"); } },
  );
  await (tools.a as unknown as { execute: (i: unknown) => Promise<unknown> }).execute({});
  assert.equal(trace.length, 1);
  const { tools: t2 } = instrumentWorkerTools(
    { a: { execute: async () => "ok" } },
    { parentToolCallId: "p", emit: () => { throw new Error("sink"); } },
  );
  assert.equal(await (t2.a as unknown as { execute: (i: unknown) => Promise<unknown> }).execute({}), "ok");
});

test("a tool that returns { error } is marked failed even when tool-end said ok", () => {
  const rows = verboseRows({
    parts: [{ type: "tool-readUrl", toolCallId: "r", state: "output-available", input: { url: "https://example.com" }, output: { error: "HTTP 503 Service Unavailable" } }],
    events: [
      { kind: "tool-start", at: 1, toolCallId: "r", toolName: "readUrl" },
      { kind: "tool-end", at: 2, toolCallId: "r", toolName: "readUrl", ok: true },
    ],
  });
  assert.equal(rows[0].ok, false);
  assert.equal(rows[0].result, "Failed: 503 Service Unavailable");
});

test("key arguments and failures mask credentials", () => {
  assert.equal(
    toolKeyArg({ command: 'curl -H "Authorization: Bearer abcdef1234567890" https://api.example.com' }),
    'curl -H "Authorization: Bearer •••" https://api.example.com',
  );
  assert.equal(toolKeyArg({ command: "deploy --token=s3cr3tvalue --env prod" }), "deploy --token=••• --env prod");
  assert.equal(toolKeyArg({ command: "export KEY=sk-abcdefghijklmnop1234" }), "export KEY=•••");
  assert.equal(toolKeyArg({ command: "git push https://ghp_abcdefghijklmnopqrstuvwxyz0123@example.com" }), "git push https://•••@example.com");
  assert.equal(toolKeyArg({ query: "best keyboard switches" }), "best keyboard switches");
  assert.equal(toolResultBrief("x", { error: "denied for password=hunter22" }), "Failed: denied for password=•••");
});

test("delegate model output drops the UI trace for success and error shapes", () => {
  const trace = [{ id: "c1", name: "readUrl", ok: true, ms: 1 }];
  assert.deepEqual(stripDelegateTrace({ summary: "x", profile: "researcher", steps: 2, trace }), { summary: "x", profile: "researcher", steps: 2 });
  assert.deepEqual(stripDelegateTrace({ error: "timed out", profile: "researcher", model: "acme/m", trace }), { error: "timed out", profile: "researcher", model: "acme/m" });
  assert.deepEqual(stripDelegateTrace(null), {});
});

test("live fold keeps running rows even when they are older than the window", () => {
  const mk = (id: string, active: boolean) => ({ id, kind: "tool" as const, label: id, active });
  const rows = [mk("d1", true), mk("d2", true), mk("a", false), mk("b", false), mk("c", false), mk("d", false)];
  const { visible, hidden } = foldLiveRows(rows, 3);
  assert.deepEqual(visible.map((r) => r.id), ["d1", "d2", "b", "c", "d"]);
  assert.equal(hidden, 1);
  assert.deepEqual(foldLiveRows(rows.slice(0, 2), 3), { visible: rows.slice(0, 2), hidden: 0 });
});

test("masking runs before clipping, so a token straddling the cut never leaks", () => {
  const token = `ghp_${"A".repeat(40)}`;
  const command = `${"x".repeat(60)} git push https://${token}@example.com/repo.git`;
  const arg = toolKeyArg({ command });
  assert.ok(!arg.includes("ghp_"), arg);
  assert.ok(!arg.includes("AAAA"), arg);
  const err = toolResultBrief("x", { error: `${"y".repeat(70)} Bearer ${"b".repeat(30)}` });
  assert.ok(!err.includes("bbbb"), err);
  assert.equal(toolKeyArg({ command: "curl -H 'Authorization: abcdef0123456789'" }), "curl -H 'Authorization: •••'");
  assert.equal(toolKeyArg({ command: "stripe listen --secret whsec_abcdef123456 --key rk_live_abcdefgh1234" }), "stripe listen --secret ••• --key •••");
});

test("closed instrumentation ignores stragglers and counts past the cap", async () => {
  const events: ActivityEvent[] = [];
  let release: () => void = () => {};
  const slow = new Promise<void>((r) => { release = r; });
  const inst = instrumentWorkerTools(
    {
      fast: { execute: async () => "ok" },
      slow: { execute: async () => { await slow; return "late"; } },
    },
    { parentToolCallId: "d1", emit: (e) => events.push(e), maxTrace: 2 },
  );
  const run = (n: "fast" | "slow") => (inst.tools[n] as unknown as { execute: (i: unknown) => Promise<unknown> }).execute({});
  await run("fast");
  await run("fast");
  await run("fast");
  const pending = run("slow");
  const closed = inst.close();
  assert.equal(closed.total, 3);
  assert.equal(closed.trace.length, 2);
  const before = events.length;
  release();
  assert.equal(await pending, "late");
  assert.equal(events.length, before, "no events after close");
  assert.equal(inst.trace.length, 2, "no trace pushes after close");
});

test("trace total survives the cap and is stripped from model output", () => {
  const output = { summary: "s", traceTotal: 60, trace: [{ id: "c1", name: "readUrl", ok: true, ms: 1 }] };
  const rows = verboseRows({ parts: [{ type: "tool-delegate", toolCallId: "d1", state: "output-available", input: { task: "t" }, output }] });
  assert.equal(rows[0].children?.length, 1);
  assert.equal(rows[0].childTotal, 60);
  assert.deepEqual(stripDelegateTrace(output), { summary: "s" });
});
