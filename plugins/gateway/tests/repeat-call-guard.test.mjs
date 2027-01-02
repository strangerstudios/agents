import assert from "node:assert/strict";
import test from "node:test";

import {
  isReadOnlyToolName,
  resetRepeatGuard,
  resolveRepeatCallExempt,
  resolveRepeatCallLimit,
  wrapToolsWithRepeatGuard,
} from "../src/runtime/repeat-call-guard.js";

function countingTool() {
  const tool = { description: "x", inputSchema: {}, calls: 0 };
  tool.execute = async () => {
    tool.calls += 1;
    return `result ${tool.calls}`;
  };
  return tool;
}

test("identical calls past the limit return a nudge without executing", async () => {
  const lookup = countingTool();
  const blocked = [];
  const tools = wrapToolsWithRepeatGuard({ lookup }, { limit: 2, onBlocked: (info) => blocked.push(info) });
  assert.equal(await tools.lookup.execute({ ticker: "ACME", type: "calls" }), "result 1");
  assert.equal(await tools.lookup.execute({ type: "calls", ticker: "ACME" }), "result 2");
  const third = await tools.lookup.execute({ ticker: "ACME", type: "calls" });
  assert.match(third, /Repeat call blocked: `lookup` already ran 2 times/);
  assert.equal(lookup.calls, 2);
  assert.deepEqual(blocked, [{ name: "lookup", count: 3, limit: 2 }]);
  // Later blocks still report the runs, not the attempts.
  assert.match(await tools.lookup.execute({ ticker: "ACME", type: "calls" }), /already ran 2 times/);
  assert.equal(lookup.calls, 2);
});

test("different arguments are counted separately", async () => {
  const lookup = countingTool();
  const tools = wrapToolsWithRepeatGuard({ lookup }, { limit: 1 });
  await tools.lookup.execute({ ticker: "ACME" });
  assert.equal(await tools.lookup.execute({ ticker: "ACME", expiry: "2026-11-20" }), "result 2");
  assert.equal(lookup.calls, 2);
});

test("exempt tools and limit 0 pass through untouched", async () => {
  const get_status = countingTool();
  const lookup = countingTool();
  const exempted = wrapToolsWithRepeatGuard({ get_status }, { limit: 1, exempt: ["get_status"] });
  assert.equal(exempted.get_status, get_status);
  const off = { lookup };
  assert.equal(wrapToolsWithRepeatGuard(off, { limit: 0 }), off);
});

test("config resolution defaults to 3 and accepts a deployment value or 0 for off", () => {
  assert.equal(resolveRepeatCallLimit({}), 3);
  assert.equal(resolveRepeatCallLimit({ loop: { repeat_call_limit: 2 } }), 2);
  assert.equal(resolveRepeatCallLimit({ loop: { repeat_call_limit: 0 } }), 0);
  assert.equal(resolveRepeatCallLimit({ loop: { repeat_call_limit: -1 } }), 3);
  assert.deepEqual(resolveRepeatCallExempt({}), ["run_command"]);
  assert.deepEqual(resolveRepeatCallExempt({ loop: { repeat_call_exempt: [] } }), []);
});

test("a call that may change state resets the counts of other calls", async () => {
  const read_file = countingTool();
  const write_file = countingTool();
  const tools = wrapToolsWithRepeatGuard({ read_file, write_file }, { limit: 1 });
  await tools.read_file.execute({ path: "a.txt" });
  await tools.write_file.execute({ path: "a.txt", content: "v2" });
  assert.equal(await tools.read_file.execute({ path: "a.txt" }), "result 2");
  await tools.write_file.execute({ path: "a.txt", content: "v3" });
  assert.equal(await tools.read_file.execute({ path: "a.txt" }), "result 3");
  assert.equal(read_file.calls, 3);
});

test("read-only calls do not reset, and an identical state-changing call is still capped", async () => {
  const read_file = countingTool();
  const list_reminders = countingTool();
  const request_reboot = countingTool();
  const tools = wrapToolsWithRepeatGuard({ read_file, list_reminders, request_reboot }, { limit: 1 });
  await tools.read_file.execute({ path: "a.txt" });
  await tools.list_reminders.execute({});
  assert.match(await tools.read_file.execute({ path: "a.txt" }), /Repeat call blocked/);
  await tools.request_reboot.execute({ site: "example.test" });
  assert.match(await tools.request_reboot.execute({ site: "example.test" }), /Repeat call blocked/);
  assert.equal(request_reboot.calls, 1);
});

test("an exempt tool that may change state runs every time and resets the others", async () => {
  const read_file = countingTool();
  const run_command = countingTool();
  const tools = wrapToolsWithRepeatGuard({ read_file, run_command }, { limit: 1, exempt: ["run_command"] });
  await tools.read_file.execute({ path: "a.txt" });
  await tools.run_command.execute({ command: "make" });
  await tools.run_command.execute({ command: "make" });
  assert.equal(run_command.calls, 2);
  assert.equal(await tools.read_file.execute({ path: "a.txt" }), "result 2");
});

test("resetRepeatGuard clears counts, also from a filtered copy of the tool set", async () => {
  const lookup = countingTool();
  const other = countingTool();
  const tools = wrapToolsWithRepeatGuard({ lookup, other }, { limit: 1 });
  await tools.lookup.execute({ id: 1 });
  resetRepeatGuard({ lookup: tools.lookup });
  assert.equal(await tools.lookup.execute({ id: 1 }), "result 2");
  resetRepeatGuard(undefined);
});

test("read-only tool names", () => {
  for (const name of ["read_file", "list_directory", "get_thread_messages", "search_code", "recall_memory", "web_fetch", "github_read", "github_search", "portfolio_view", "portfolio_holdings_check"]) {
    assert.equal(isReadOnlyToolName(name), true, name);
  }
  for (const name of ["write_file", "store_memory", "create_reminder", "request_reboot", "stock_options", "github_comment", "portfolio_log_trade", "cancel_trades", "close_trades"]) {
    assert.equal(isReadOnlyToolName(name), false, name);
  }
});
