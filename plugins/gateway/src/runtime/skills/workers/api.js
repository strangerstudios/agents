import { EventEmitter } from "events";
import { spawn } from "child_process";
import { generateText, tool, stepCountIs } from "ai";
import { z } from "zod";
import { getLanguageModel } from "../../../providers/language-model.js";
import { getModelDefinition } from "../../../providers/catalog.js";
import { skillPath } from "./local-claude.js";
import { PROVIDER_SECRET_ENV } from "./secret-env.js";
import { AUTOMEM_ENV } from "../../../memory/skill-memory.js";

/**
 * API skill worker: runs a skill as an agentic generateText loop against any
 * model in the deployment's provider catalog (Anthropic, OpenAI, or the
 * OpenAI-compatible endpoint), instead of spawning the `claude` CLI.
 *
 * Why it exists:
 * - `local-claude` bills against the operator's Claude subscription session
 *   quota; when that quota is exhausted every skill run fails.
 * - Mechanical skills (fetch data over HTTP, shape a report) run fine — and
 *   1-2 orders of magnitude cheaper — on catalog models like GLM.
 *
 * Same contract as LocalClaudeWorker: start({ prompt, model, cwd, timeoutMs,
 * env }), events 'stdout' / 'stderr' / 'timeout' / 'close', kill(). The final
 * model text is emitted as a single 'stdout' chunk so the runner's output
 * pipeline (cache, validation, posting) is unchanged. Token usage is logged
 * on 'stderr' so operators can track per-run cost.
 *
 * The tool surface is deliberately tiny: `bash` in the skill's cwd (the same
 * capability the claude CLI gives skills today) with per-command timeout and
 * output caps. Turn count, output size, and wall clock are all bounded.
 */

const MAX_TURNS = 16;
const MAX_OUTPUT_TOKENS = 8000;
const BASH_TIMEOUT_MS = 180_000;
const BASH_MAX_BUFFER = 4 * 1024 * 1024;
const BASH_STDOUT_TAIL = 20_000;
const BASH_STDERR_TAIL = 4_000;

// Convenience aliases shared with local-claude frontmatter (keep them on the
// same generation as local-claude's MODEL_MAP, so a fallback run does not
// silently drop one); anything else is resolved against the provider catalog
// as-is (e.g. "z-ai/glm-5.1").
const MODEL_ALIASES = {
  haiku: "claude-haiku-4-5-20251001",
  sonnet: "claude-sonnet-5-5",
  opus: "claude-opus-5-5",
};

export function resolveApiModel(input) {
  return MODEL_ALIASES[input] || input || MODEL_ALIASES.sonnet;
}


/** Environment for the bash tool: gateway env minus provider secrets, repaired PATH, then the skill env. */
export function buildSkillShellEnv(extraEnv = {}) {
  const env = { ...process.env, PATH: skillPath() };
  for (const name of [...PROVIDER_SECRET_ENV, ...AUTOMEM_ENV]) delete env[name];
  delete env.CLAUDECODE;
  // A non-interactive bash still sources $BASH_ENV (and sh sources $ENV), which
  // could export the provider keys straight back.
  delete env.BASH_ENV;
  delete env.ENV;
  return { ...env, ...(extraEnv || {}) };
}

/**
 * Run one bash command for the skill loop; always resolves (errors become
 * output). The command runs in its own process group, so a timeout, an output
 * overflow, or an abort of `signal` (worker kill / job timeout) stops it and
 * any background children, instead of leaving them running.
 */
export function runBashCommand(command, { cwd, env, signal } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ exit_code: 130, stdout: "", stderr: "", note: "command cancelled" });
      return;
    }
    let stopReason = null;
    let stdout = "";
    let stderr = "";
    let bytes = 0;
    let settled = false;
    // Plain -c, not a login shell: -l re-sources /etc/profile and the user's
    // profile/rc files, which can re-export the keys stripped above.
    // skillPath() already provides the PATH a login shell would.
    const child = spawn("bash", ["-c", command], {
      cwd: cwd || process.cwd(),
      env: buildSkillShellEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const stop = (reason) => {
      if (stopReason || settled) return;
      stopReason = reason;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
      }
    };
    const onAbort = () => stop("cancelled");
    const timer = setTimeout(() => stop("timeout"), BASH_TIMEOUT_MS);
    signal?.addEventListener("abort", onAbort, { once: true });
    const collect = (which) => (chunk) => {
      bytes += chunk.length;
      if (which === "stdout") stdout = (stdout + chunk).slice(-BASH_STDOUT_TAIL);
      else stderr = (stderr + chunk).slice(-BASH_STDERR_TAIL);
      if (bytes > BASH_MAX_BUFFER) stop("output");
    };
    child.stdout.setEncoding("utf8").on("data", collect("stdout"));
    child.stderr.setEncoding("utf8").on("data", collect("stderr"));
    const finish = (code, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      let exitCode = typeof code === "number" ? code : 1;
      if (stopReason === "timeout") exitCode = 124;
      else if (stopReason === "cancelled") exitCode = 130;
      const note = {
        timeout: `command killed after ${BASH_TIMEOUT_MS / 1000}s`,
        cancelled: "command cancelled",
        output: `command killed after ${BASH_MAX_BUFFER} bytes of output`,
      }[stopReason] || (error ? String(error.message || error) : null);
      resolve({ exit_code: exitCode, stdout, stderr, ...(note ? { note } : {}) });
    };
    child.on("error", (error) => finish(1, error));
    child.on("close", (code) => finish(code));
  });
}

export class ApiWorker extends EventEmitter {
  constructor({ deployment, skillName } = {}) {
    super();
    this.deployment = deployment;
    this.skillName = skillName;
    this.startedAt = null;
    this.closed = false;
    this.abortController = null;
    this._timeoutTimer = null;
  }

  async start({ prompt, model, cwd, timeoutMs, env } = {}) {
    if (this.startedAt) throw new Error("Worker already started");
    if (!prompt) throw new Error("Worker requires a prompt");
    this.startedAt = Date.now();
    this.abortController = new AbortController();

    const finalize = (code) => {
      if (this.closed) return;
      this.closed = true;
      if (this._timeoutTimer) clearTimeout(this._timeoutTimer);
      this.emit("close", code);
    };

    let languageModel;
    let definition;
    try {
      const modelId = resolveApiModel(model);
      definition = getModelDefinition(modelId);
      languageModel = getLanguageModel(modelId);
    } catch (error) {
      this.emit("stderr", `api worker: ${error.message}\n`);
      // setImmediate, not a microtask: the caller's `await start()` resumes
      // first, so it never sees 'close' before start() has returned.
      setImmediate(() => finalize(1));
      return { started: this.startedAt, model: resolveApiModel(model) };
    }

    if (timeoutMs && timeoutMs > 0) {
      this._timeoutTimer = setTimeout(() => {
        if (this.closed) return;
        this.emit("timeout");
        this.abortController.abort();
      }, timeoutMs);
    }

    const bash = tool({
      description:
        "Run a bash command in the skill working directory. Use it for data collection (curl, jq, python3/node one-liners) and file work. Output is truncated to the last 20k characters; batch your work into few commands.",
      inputSchema: z.object({
        command: z.string().min(1).describe("The bash command to run."),
      }),
      execute: async ({ command }) => {
        const result = await runBashCommand(command, { cwd, env, signal: this.abortController.signal });
        // One stderr line per command so operators can follow the loop live
        // (gateway relays worker stderr to its logs).
        this.emit(
          "stderr",
          `[api-worker] bash exit=${result.exit_code}: ${command.replace(/\s+/g, " ").slice(0, 200)}\n`,
        );
        return result;
      },
    });

    // Run the loop without blocking start(); the runner listens for events.
    (async () => {
      try {
        const result = await generateText({
          model: languageModel,
          messages: [{ role: "user", content: prompt }],
          tools: { bash },
          stopWhen: stepCountIs(MAX_TURNS),
          // Force the last allowed step to be text-only: without this a model
          // that keeps chaining tool calls exhausts the cap mid-loop and the
          // run ends with no final report at all.
          prepareStep: ({ stepNumber }) =>
            stepNumber >= MAX_TURNS - 1 ? { toolChoice: "none" } : undefined,
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          temperature: definition?.noTemperature ? undefined : 0.3,
          abortSignal: this.abortController.signal,
          maxRetries: 2,
        });
        const steps = result.steps || [];
        const text = String(result.text || "").trim();
        const usage = result.totalUsage || result.usage || {};
        this.emit(
          "stderr",
          `[api-worker] model=${definition.id} turns=${steps.length} tokens_in=${usage.inputTokens ?? "?"} tokens_out=${usage.outputTokens ?? "?"}\n`,
        );
        if (text) {
          this.emit("stdout", text);
          finalize(0);
        } else {
          // Salvage: some models put the report in an earlier step and then
          // burn the remaining turns on redundant tool calls, or hit the step
          // cap mid-loop. A substantial earlier step text is the report.
          const lastStep = steps[steps.length - 1];
          const salvaged = [...steps].reverse()
            .map((s) => String(s.text || "").trim())
            .find((t) => t.length >= 200) || "";
          this.emit(
            "stderr",
            `api worker: no final text (finish=${lastStep?.finishReason ?? "?"} reasoning_len=${String(result.reasoning || "").length} salvaged_len=${salvaged.length})\n`,
          );
          if (salvaged) {
            this.emit("stdout", salvaged);
            finalize(0);
          } else {
            finalize(1);
          }
        }
      } catch (error) {
        if (this.abortController.signal.aborted) {
          finalize(124);
          return;
        }
        this.emit("stderr", `api worker error: ${String(error?.message || error).slice(0, 400)}\n`);
        finalize(1);
      }
    })();

    return { started: this.startedAt, model: definition.id };
  }

  async kill() {
    if (this.closed || !this.startedAt) return false;
    this.abortController?.abort();
    return new Promise((resolve) => {
      this.once("close", () => resolve(true));
    });
  }
}
