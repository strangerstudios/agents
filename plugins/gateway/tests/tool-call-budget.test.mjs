import assert from "node:assert/strict";
import test from "node:test";

import { createToolCallBudget, resolveToolCallBudget } from "../src/runtime/tool-call-budget.js";
import { wrapToolsWithRepeatGuard } from "../src/runtime/repeat-call-guard.js";

function countingTool() {
  const tool = { description: "x", inputSchema: {}, calls: 0 };
  tool.execute = async (input) => {
    tool.calls += 1;
    return `ok ${input.id}`;
  };
  return tool;
}

// The same wiring as turn-handler.js.
function guarded(tools, budgetOptions, guardOptions) {
  const budget = createToolCallBudget(budgetOptions);
  return wrapToolsWithRepeatGuard(budget.wrap(tools), { ...guardOptions, refuse: budget.refuse });
}

test("one step asking for many parallel calls runs only up to the budget", async () => {
  const lookup = countingTool();
  const save = countingTool();
  const exceeded = [];
  const tools = createToolCallBudget({ limit: 5, onExceeded: (info) => exceeded.push(info) }).wrap({ lookup, save });
  const results = await Promise.all(Array.from({ length: 200 }, (_, id) =>
    (id % 2 ? tools.save : tools.lookup).execute({ id })));

  assert.equal(lookup.calls + save.calls, 5);
  assert.deepEqual(results.slice(0, 5), ["ok 0", "ok 1", "ok 2", "ok 3", "ok 4"]);
  assert.ok(results.slice(5).every((text) => /limit of 5 tool calls/.test(text)));
  assert.deepEqual(exceeded, [{ name: "save", limit: 5 }], "reported once");
});

test("a failed call counts and its error still propagates", async () => {
  const tools = createToolCallBudget({ limit: 1 }).wrap({ broken: { execute: async () => { throw new Error("boom"); } } });
  await assert.rejects(tools.broken.execute({}), /boom/);
  assert.match(await tools.broken.execute({}), /limit of 1 tool calls/);
});

test("calls stopped by the repeat guard do not use the budget", async () => {
  const lookup = countingTool();
  const tools = guarded({ lookup }, { limit: 2 }, { limit: 1 });
  await tools.lookup.execute({ id: 1 });
  assert.match(await tools.lookup.execute({ id: 1 }), /Repeat call blocked/);
  assert.equal(await tools.lookup.execute({ id: 2 }), "ok 2");
  assert.match(await tools.lookup.execute({ id: 3 }), /limit of 2 tool calls/);
});

test("a call the budget refused is never reported as one that already ran", async () => {
  const lookup = countingTool();
  const save_record = countingTool();
  const tools = guarded({ lookup, save_record }, { limit: 1 }, { limit: 3 });
  await tools.lookup.execute({ id: 1 });
  for (let i = 0; i < 5; i += 1) {
    assert.match(await tools.save_record.execute({ id: 7 }), /Tool not executed: .*limit of 1 tool calls/);
  }
  assert.equal(save_record.calls, 0);
});

test("a refused call to an exempt tool does not run either", async () => {
  const run_command = countingTool();
  const tools = guarded({ run_command }, { limit: 1 }, { limit: 3, exempt: ["run_command"] });
  assert.equal(await tools.run_command.execute({ id: 1 }), "ok 1");
  assert.match(await tools.run_command.execute({ id: 2 }), /Tool not executed/);
  assert.equal(run_command.calls, 1);
});

test("the budget says when it is used up and how many calls it refused", async () => {
  const lookup = countingTool();
  const budget = createToolCallBudget({ limit: 2 });
  const tools = budget.wrap({ lookup });
  await tools.lookup.execute({ id: 1 });
  assert.equal(budget.exhausted(), false);
  await Promise.all([2, 3, 4].map((id) => tools.lookup.execute({ id })));
  assert.equal(budget.exhausted(), true);
  assert.equal(budget.refused, 2);
  assert.equal(createToolCallBudget().exhausted(), false, "no limit, never used up");
});

test("no limit by default, and tools without execute pass through", () => {
  for (const value of [undefined, null, "", 0, -1, "many", "", true, "true", [5], Infinity]) {
    assert.equal(resolveToolCallBudget({ loop: { max_tool_calls: value } }), 0);
  }
  assert.equal(resolveToolCallBudget({}), 0);
  assert.equal(resolveToolCallBudget({ loop: { max_tool_calls: "80" } }), 80);
  const tools = { provider: { type: "provider" } };
  assert.equal(createToolCallBudget().wrap(tools), tools);
  assert.equal(createToolCallBudget({ limit: 1 }).wrap(tools).provider, tools.provider);
});
