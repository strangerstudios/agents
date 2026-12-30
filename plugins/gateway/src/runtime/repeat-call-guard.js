// Identical call N+1 and later are blocked; 0 disables the guard.
export const DEFAULT_REPEAT_CALL_LIMIT = 3;
export const DEFAULT_REPEAT_CALL_EXEMPT = ["run_command", "run_skill"];

// Tools whose names say they only read. Any other tool may change state, so
// running one resets the counts of every other call.
const READ_ONLY_PREFIX = /^(read|list|get|search|browse|recall|view|fetch|summarize)_/;
const READ_ONLY_NAMES = new Set(["web_fetch", "github_read", "github_search", "portfolio_view", "portfolio_holdings_check", "portfolio_directory", "portfolio_trades"]);

const RESET = Symbol("repeatCallGuardReset");

// Key order must not matter: {a,b} and {b,a} are the same call.
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function isReadOnlyToolName(name) {
  const value = String(name || "");
  return READ_ONLY_PREFIX.test(value) || READ_ONLY_NAMES.has(value);
}

export function resolveRepeatCallLimit(acl = {}) {
  const raw = acl?.loop?.repeat_call_limit;
  if (raw == null || raw === "") return DEFAULT_REPEAT_CALL_LIMIT;
  const configured = Number(raw);
  if (!Number.isFinite(configured) || configured < 0) return DEFAULT_REPEAT_CALL_LIMIT;
  return Math.floor(configured);
}

export function resolveRepeatCallExempt(acl = {}) {
  const raw = acl?.loop?.repeat_call_exempt;
  return Array.isArray(raw) ? raw.map(String) : DEFAULT_REPEAT_CALL_EXEMPT;
}

export function buildRepeatCallMessage(name, ran) {
  return `Repeat call blocked: \`${name}\` already ran ${ran} time${ran === 1 ? "" : "s"} this turn with these exact arguments, and nothing that changes state has run since, so it would likely return the same result. Use the earlier result, or call it with different arguments (for example a specific date, id, or filter from that result).`;
}

// Forget all counts, e.g. before a provider-error retry restarts the model call.
export function resetRepeatGuard(tools) {
  for (const def of Object.values(tools || {})) {
    if (typeof def?.[RESET] === "function") return def[RESET]();
  }
}

/**
 * Wraps a turn's tools so an identical call (same tool, same arguments) runs
 * at most `limit` times per turn; later repeats return a nudge instead of
 * executing. A call to a tool that may change state clears the other counts.
 * limit 0 disables the guard. `refuse(name)` may return a message for a call
 * that must not run at all; such a call is not counted and resets nothing.
 */
export function wrapToolsWithRepeatGuard(tools, { limit = DEFAULT_REPEAT_CALL_LIMIT, exempt = DEFAULT_REPEAT_CALL_EXEMPT, onBlocked = () => {}, refuse = () => null } = {}) {
  if (!tools || !limit) return tools;
  const exemptSet = new Set(exempt || []);
  const counts = new Map();
  const wrapped = {};
  for (const [name, def] of Object.entries(tools)) {
    if (!def || typeof def.execute !== "function") {
      wrapped[name] = def;
      continue;
    }
    const readOnly = isReadOnlyToolName(name);
    const execute = def.execute;
    if (exemptSet.has(name)) {
      // Exempt tools are never blocked, but a state change still resets the rest.
      wrapped[name] = readOnly ? def : {
        ...def,
        execute: async (input, options) => {
          const refusal = refuse(name);
          if (refusal) return refusal;
          counts.clear();
          return execute(input, options);
        },
      };
      continue;
    }
    wrapped[name] = {
      ...def,
      execute: async (input, options) => {
        const refusal = refuse(name);
        if (refusal) return refusal;
        const key = `${name}\u0000${stableStringify(input)}`;
        const count = counts.get(key) || 0;
        if (count >= limit) {
          counts.set(key, count + 1);
          onBlocked({ name, count: count + 1, limit });
          return buildRepeatCallMessage(name, limit);
        }
        if (!readOnly) {
          for (const other of counts.keys()) if (other !== key) counts.delete(other);
        }
        counts.set(key, count + 1);
        return execute(input, options);
      },
    };
  }
  // On each wrapper, so a filtered copy of the tool set (compaction) can still reset.
  const reset = () => counts.clear();
  for (const def of Object.values(wrapped)) {
    if (def && !Object.values(tools).includes(def)) Object.defineProperty(def, RESET, { value: reset });
  }
  return wrapped;
}
