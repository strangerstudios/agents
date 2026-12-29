/**
 * Delegate worker executor.
 *
 * Spawns an isolated subagent that runs the SAME machinery as an Stranger Agents chat
 * turn — same model resolution, same tool registry (plugin + workspace-policy
 * filters applied), same multi-step loop with graceful landing — just headless:
 * fresh context, restricted tools, its own budget, returns a text summary
 * instead of streaming + persisting.
 *
 * Safety invariants:
 *  - Depth = 1. Workers never receive the `delegate` group, so they cannot
 *    spawn sub-workers.
 *  - Workers get `recall*` memory but never `store*` — they read context, they
 *    don't pollute it.
 *  - Workspace-policy + plugin tool filters apply, so a locked-down workspace
 *    locks down its workers too.
 *  - Hard timeout per worker (complexity-derived). A hung worker returns an
 *    error string, it never blocks the orchestrator indefinitely.
 *  - Global concurrency cap (DELEGATE_MAX_CONCURRENT, default 5).
 */
import { generateText, stepCountIs } from "ai";
import { getLanguageModel } from "@/lib/providers";
import { getModel, getAutoTierModel, shouldSendTemperature, type AutoTier } from "@/lib/models";
import { getToolsForGroups, type ToolResolveContext } from "@/lib/tools";
import { applyFilters } from "@/lib/plugins/hooks";
import {
  filterToolsForWorkspacePolicy,
  resolveWorkspacePolicy,
  type WorkspacePolicyContext,
} from "@/lib/workspaces";
import { analyzeComplexity } from "./complexity";
import { resolveProfile, type WorkerToolset } from "./profiles";
import { routeProfile } from "./router";
import { instrumentWorkerTools, type DelegateTraceEntry } from "@/lib/stream/tool-brief";
import { hideUnconfiguredTools } from "@/lib/tools/requirements";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ToolMap = Record<string, any>;

export type DelegateInput = {
  task: string;
  agent?: string | null;
  toolsets?: string[] | null;
  modelTier?: AutoTier | null;
  context?: string | null;
};

export type DelegateResult = {
  ok: boolean;
  summary: string;
  profile: string;
  model: string;
  tier: AutoTier;
  complexity: string;
  steps: number;
  toolsets: string[];
  error?: string;
  /** The worker's own tool calls, compact (for the UI). */
  trace?: DelegateTraceEntry[];
  /** How many tool calls the worker made, including any past the trace cap. */
  traceTotal?: number;
};

const MAX_CONCURRENT = Math.max(
  1,
  parseInt(process.env.DELEGATE_MAX_CONCURRENT || "5", 10) || 5,
);

// --- Minimal global semaphore (hand-rolled p-limit) ---
let active = 0;
const queue: Array<() => void> = [];

function acquire(): Promise<void> {
  if (active < MAX_CONCURRENT) {
    active++;
    return Promise.resolve();
  }
  return new Promise((resolve) => queue.push(resolve));
}

function release(): void {
  active--;
  const next = queue.shift();
  if (next) {
    active++;
    next();
  }
}

/** Drop store/write memory tools — workers read context but never persist. */
function readOnlyMemory(tools: Record<string, unknown>): Record<string, unknown> {
  for (const key of Object.keys(tools)) {
    if (/^(store|update|delete|associate)/i.test(key)) delete tools[key];
  }
  return tools;
}

function buildWorkerSystem(systemPromptExtra: string, context?: string | null): string {
  const parts = [
    "You are a subagent worker spawned by an orchestrator to complete one task in isolation.",
    "You do not have the conversation history — work only from the task and any context provided.",
    "You cannot spawn further subagents. Do the work yourself and return a concise, self-contained result.",
  ];
  if (systemPromptExtra) parts.push(systemPromptExtra);
  if (context && context.trim()) parts.push(`## Context from the orchestrator\n${context.trim()}`);
  return parts.join("\n\n");
}

/**
 * Run one delegated task to completion. Never throws — failures (timeout,
 * model error) come back as `{ ok: false, error }` so the orchestrator can
 * keep going with partial results.
 */
export async function runDelegate(
  input: DelegateInput,
  ctx: ToolResolveContext = {},
  parentSignal?: AbortSignal,
  parentToolCallId?: string,
): Promise<DelegateResult> {
  const task = (input.task || "").trim();
  const profile = input.agent ? resolveProfile(input.agent) : routeProfile(task);

  // toolsets: explicit override → profile default. Filter to valid worker groups.
  const requested = (input.toolsets && input.toolsets.length ? input.toolsets : profile.toolsets) as WorkerToolset[];
  const validToolsets = requested.filter((t) => ["web", "memory", "files", "shell"].includes(t));

  const tier: AutoTier = input.modelTier || profile.modelTier;
  const limits = analyzeComplexity(task);

  const base: DelegateResult = {
    ok: false,
    summary: "",
    profile: profile.slug,
    model: "",
    tier,
    complexity: limits.level,
    steps: 0,
    toolsets: validToolsets,
  };

  if (!task) {
    return { ...base, error: "Empty task — nothing to delegate." };
  }

  // Parent already gone (user hit stop before this worker got a slot) — skip it.
  if (parentSignal?.aborted) {
    return { ...base, error: "Cancelled before start (parent turn aborted)." };
  }

  await acquire();
  // Abort the worker if EITHER its own timeout fires OR the parent turn is
  // cancelled (ESC / client disconnect propagates via request.signal).
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(), limits.timeoutMs);
  const abortSignal = parentSignal
    ? AbortSignal.any([parentSignal, timer.signal])
    : timer.signal;
  let closeTrace: () => { trace: DelegateTraceEntry[]; total: number } = () => ({ trace: [], total: 0 });
  try {
    const modelId = getAutoTierModel(tier);
    base.model = modelId;
    const model = await getLanguageModel(modelId);
    if (parentToolCallId) {
      ctx.activity?.emit({ kind: "subagent-start", at: Date.now(), parentToolCallId, profile: profile.slug, model: modelId, tier });
    }

    // Same tool registry an Stranger Agents turn would build: plugin tools:register +
    // workspace-policy filter, minus delegate (depth=1) and store-memory.
    // Each call streams to the parent turn's activity feed and lands in the trace.
    const instrumented = instrumentWorkerTools(resolveWorkerTools(validToolsets, ctx), {
      parentToolCallId,
      emit: ctx.activity ? (ev) => ctx.activity?.emit(ev) : undefined,
    });
    const tools = instrumented.tools;
    closeTrace = instrumented.close;

    const { text, steps } = await generateText({
      model,
      abortSignal,
      system: buildWorkerSystem(profile.systemPromptExtra, input.context),
      prompt: task,
      tools: Object.keys(tools).length ? tools : undefined,
      stopWhen: stepCountIs(limits.maxRounds),
      // Graceful landing: on the final allowed step, drop tools and tell the
      // worker to answer from what it has — mirrors the main chat loop so a
      // worker that hits its cap returns a real answer, not a truncated chain.
      prepareStep: ({ stepNumber, messages: stepMessages }) => {
        if (stepNumber >= limits.maxRounds - 1) {
          return {
            toolChoice: "none" as const,
            messages: [
              ...stepMessages,
              {
                role: "user" as const,
                content:
                  "You've reached the step budget. Stop using tools and write your best final answer from what you've gathered so far.",
              },
            ],
          };
        }
        return {};
      },
      ...(shouldSendTemperature(modelId, getModel(modelId).provider) && { temperature: 0.4 }),
      maxOutputTokens: limits.maxTokens,
    });

    const { trace, total } = closeTrace();
    return {
      ...base,
      ok: true,
      summary: text.trim() || "(worker returned no text)",
      steps: Array.isArray(steps) ? steps.length : 0,
      trace,
      traceTotal: total,
    };
  } catch (err) {
    // Distinguish parent-cancel from our own timeout for an honest message.
    const cancelled = parentSignal?.aborted;
    const timedOut = timer.signal.aborted && !cancelled;
    const { trace, total } = closeTrace();
    return {
      ...base,
      trace,
      traceTotal: total,
      error: cancelled
        ? "Cancelled (parent turn aborted)."
        : timedOut
          ? `Worker timed out after ${Math.round(limits.timeoutMs / 1000)}s (${limits.level}).`
          : `Worker failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timeout);
    release();
  }
}

/**
 * Resolve a worker's tools through the same chain an Stranger Agents chat turn uses:
 * the requested groups → plugin `tools:register` contributions → workspace-
 * policy filter. Then enforce the worker invariants: no `delegate` (depth=1)
 * and read-only memory (no store/update/delete), even if a plugin re-added them.
 */
function resolveWorkerTools(
  toolsets: WorkerToolset[],
  ctx: ToolResolveContext,
): ToolMap {
  const workspacePolicy = resolveWorkspacePolicy(ctx.workspace ?? null);
  let tools = getToolsForGroups(toolsets, ctx) as ToolMap;

  const pluginContext: WorkspacePolicyContext = {
    workspace: ctx.workspace ?? null,
    workspacePolicy,
    activeAgentSlug: ctx.agentSlug ?? null,
    threadId: ctx.threadId ?? null,
    user: ctx.user ?? null,
  };
  tools = applyFilters("tools:register", tools, pluginContext) as ToolMap;
  tools = filterToolsForWorkspacePolicy(tools, workspacePolicy) as ToolMap;
  tools = hideUnconfiguredTools(tools);

  delete tools.delegate;
  readOnlyMemory(tools);
  return tools;
}
