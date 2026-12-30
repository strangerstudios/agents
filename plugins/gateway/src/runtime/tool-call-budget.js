// Per-turn ceiling on tool executions.
//
// `max_tool_steps` limits model steps, but one step can ask for hundreds of
// calls at once (a wide fan-out, or a degenerate output that repeats a batch
// with small variations, which the repeat guard does not catch).

/** `acl.loop.max_tool_calls`; unset, invalid or 0 means no limit. */
export function resolveToolCallBudget(acl = {}) {
  const raw = acl?.loop?.max_tool_calls;
  // Digits may arrive as a string from ${VAR:-100}; `true` must not mean 1.
  const configured = typeof raw === "number" || /^\s*\d+\s*$/.test(typeof raw === "string" ? raw : "") ? Number(raw) : 0;
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 0;
}

export function buildToolCallBudgetMessage(limit) {
  return `Tool not executed: this turn reached its limit of ${limit} tool calls. Do not call more tools. Answer now with what you already have, and tell the user what is missing and how to narrow the request.`;
}

export function buildToolCallBudgetNote(limit) {
  return `[Turn budget: this turn used all of its ${limit} tool calls and tools are now off. Write your reply now from the results you already have. A call answered with "Tool not executed" did not run: do not claim it did. If anything is missing, say what and how to narrow the request.]`;
}

/**
 * Counts a turn's tool executions, whatever the tool. The count is not reset by
 * a provider-error retry: calls that ran before it have already had their cost.
 *
 * - `refuse(name)`: the message to return instead of running the call, or null
 *   while there is budget left. The repeat guard asks it before counting, so a
 *   refused call is never recorded as one that ran.
 * - `wrap(tools)`: counts the calls that execute, and refuses past the limit.
 *   Returns the tools untouched when there is no limit.
 *
 * `onExceeded` fires on the first refused call.
 */
export function createToolCallBudget({ limit = 0, onExceeded = () => {} } = {}) {
  let executed = 0;
  let refused = 0;
  const exhausted = () => limit > 0 && executed >= limit;
  const refuse = (name) => {
    if (!exhausted()) return null;
    refused += 1;
    if (refused === 1) onExceeded({ name, limit });
    return buildToolCallBudgetMessage(limit);
  };
  return {
    limit,
    exhausted,
    refuse,
    get refused() {
      return refused;
    },
    wrap(tools) {
      if (!tools || !limit) return tools;
      return Object.fromEntries(Object.entries(tools).map(([name, def]) => {
        if (typeof def?.execute !== "function") return [name, def];
        return [name, {
          ...def,
          execute: async (input, options) => {
            const refusal = refuse(name);
            if (refusal) return refusal;
            executed += 1;
            return def.execute(input, options);
          },
        }];
      }));
    },
  };
}
