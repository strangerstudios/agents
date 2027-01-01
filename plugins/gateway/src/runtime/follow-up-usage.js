/**
 * Usage of the model calls a turn makes after its main tool loop: the
 * empty-reply recovery, the mention and relevance gates, the claims verifier,
 * the review passes, and the regens the last two trigger.
 *
 * extractUsageMetadata() sums the main loop only, so these calls were billed
 * by the provider but never appeared in the turn's metadata.usage. A regen
 * re-sends the whole conversation (and may run tools), so on a busy deployment
 * they are a large share of the spend.
 *
 * The token fields of metadata.usage stay the main loop's (they describe the
 * context footprint of the turn); the follow-up calls are listed under
 * `followUps`, and `costUsd` becomes the cost of the whole turn, with the main
 * loop's own cost kept as `mainCostUsd`.
 *
 * `costUsd` follows the same rule as extractUsageMetadata(): it is written
 * only when every call it covers returned a billed cost. If one follow-up call
 * has no cost, the turn's `costUsd` is left out (unknown) rather than stored
 * as a lower bound. The same holds when the main loop itself recorded no cost
 * or no usage. The known parts stay in `mainCostUsd` and
 * `followUps.costUsd` with `followUps.costComplete: false`.
 *
 * Limits: only calls that return are counted. A follow-up that times out
 * (withTimeout() abandons the verifier's generate() but the provider still
 * bills it) or a regen that throws midway through a multi-step tool loop is
 * not counted, so `costComplete: true` means "every call that returned had a
 * cost", not "every billed call is here".
 */

function usageEntries(source) {
  if (!source) return [];
  const steps = Array.isArray(source.steps) ? source.steps.filter((step) => step?.usage).map((step) => step.usage) : [];
  if (steps.length) return steps;
  if (source.usage) return [source.usage];
  // A bare usage object (what generate() returns as `.usage`).
  if ("inputTokens" in source || "outputTokens" in source || source.raw) return [source];
  return [];
}

export function createFollowUpUsage() {
  const stages = new Map();
  return {
    /** Add the usage of one follow-up call: a generateText result or its `.usage`. */
    add(stage, source) {
      const entries = usageEntries(source);
      if (!entries.length) return;
      const s = stages.get(stage) || { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costKnown: true };
      for (const usage of entries) {
        s.calls += 1;
        s.inputTokens += Number(usage.inputTokens) || 0;
        s.outputTokens += Number(usage.outputTokens) || 0;
        const cost = Number(usage.raw?.cost);
        if (Number.isFinite(cost)) s.costUsd += cost;
        else s.costKnown = false;
      }
      stages.set(stage, s);
    },
    /** Callback form for helpers that run their own generate() call. */
    collector(stage) {
      return (usage) => this.add(stage, usage);
    },
    summary() {
      if (!stages.size) return null;
      const out = { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costComplete: true, stages: {} };
      for (const [stage, s] of stages) {
        out.calls += s.calls;
        out.inputTokens += s.inputTokens;
        out.outputTokens += s.outputTokens;
        out.costUsd += s.costUsd;
        if (!s.costKnown) out.costComplete = false;
        out.stages[stage] = { calls: s.calls, inputTokens: s.inputTokens, outputTokens: s.outputTokens, ...(s.costKnown ? { costUsd: s.costUsd } : {}) };
      }
      return out;
    },
  };
}

/**
 * Fold the follow-up calls into a turn's usage metadata (mutates and returns
 * it). Returns a minimal usage object when the main loop recorded none.
 */
export function applyFollowUpUsage(usage, followUps) {
  const summary = followUps?.summary();
  if (!summary) return usage;
  const target = usage || { steps: 0 };
  target.followUps = summary;
  if (typeof target.costUsd === "number") {
    target.mainCostUsd = target.costUsd;
    if (summary.costComplete) target.costUsd = target.costUsd + summary.costUsd;
    else delete target.costUsd;
  }
  return target;
}
