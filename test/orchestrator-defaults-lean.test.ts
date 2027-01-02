import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ConfigModule from "../lib/sessions/workspace-config";
import type * as ServiceModule from "../lib/sessions/service";
import type * as PromptModule from "../lib/orchestrator/prompt";

const tmp = mkdtempSync(join(tmpdir(), "orch-defaults-lean-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.HERDR_BIN = "/bin/false";

// Provide a custom catalog via process.chdir(tmp) before importing herdr so workerArgs / workerEnv are tested.
const origCwd = process.cwd();
mkdirSync(join(tmp, "config"), { recursive: true });
writeFileSync(join(tmp, "config", "sessions.json"), JSON.stringify({
  harnesses: [
    {
      id: "claude",
      label: "Claude Code",
      kind: "claude",
      default: "claude-opus-5-5",
      models: [
        { id: "claude-opus-5-5", label: "Opus 5.5" },
        { id: "claude-fable-5-2", label: "Fable 5.2" },
        { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
      ],
      args: ["--model", "{model}", "--mcp-config", "/tmp/full-mcp.json"],
      workerArgs: ["--model", "{model}", "--strict-mcp-config", "--mcp-config", "/tmp/lean-mcp.json"],
      workerEnv: { WORKER_CONTEXT_MODE: "work", LEAN_WORKER: "1" },
      skipPermissionsArgs: ["--dangerously-skip-permissions"],
    },
    {
      id: "codex",
      label: "Codex",
      kind: "codex",
      default: "gpt-6.1-sol",
      models: [{ id: "gpt-6.1-sol", label: "GPT-6.1 Sol" }],
      args: ["-m", "{model}"],
      skipPermissionsArgs: ["--dangerously-bypass-approvals-and-sandbox"],
    },
    {
      id: "agy",
      label: "Antigravity",
      kind: "agy",
      default: "gemini-4-neon-high",
      models: [
        { id: "gemini-4-neon-high", label: "Neon High" },
        { id: "gemini-helium-high", label: "Gemini Helium (High)" },
        { id: "gemini-helium-medium", label: "Gemini Helium (Medium)" },
      ],
      args: ["--model", "{model}"],
    },
  ],
}));

register("../scripts/test-ts-loader.mjs", import.meta.url);
process.chdir(tmp);
const herdr = await import("../lib/sessions/herdr" + ".js");
herdr.harnessCatalog();
process.chdir(origCwd);

const cfg: typeof ConfigModule = await import("../lib/sessions/workspace-config" + ".ts");
const { resolveSessionStart }: typeof ServiceModule = await import("../lib/sessions/service" + ".ts");
const prompt: typeof PromptModule = await import("../lib/orchestrator/prompt" + ".ts");

after(() => rmSync(tmp, { recursive: true, force: true }));

test("workspace config defaultEffort validates, round-trips, and resolves on session start", () => {
  const catalog = herdr.harnessCatalog() as ConfigModule.CatalogHarness[];
  const normalized = cfg.normalizeSessionsConfig({
    harnesses: [
      { id: "claude", default: "claude-fable-5-2", defaultEffort: "low" },
      { id: "codex", defaultEffort: "high" },
    ],
    default: "claude",
    orchestrator: true,
  }, catalog);
  assert.equal(normalized.harnesses[0].defaultEffort, "low");
  assert.equal(normalized.harnesses[1].defaultEffort, "high");

  const codexMax = cfg.normalizeSessionsConfig({
    harnesses: [{ id: "codex", defaultEffort: "max" }],
  }, catalog);
  assert.equal(codexMax.harnesses[0].defaultEffort, "max");

  assert.throws(() => cfg.normalizeSessionsConfig({
    harnesses: [{ id: "agy", default: "gemini-4-neon-high", defaultEffort: "low" }],
  }, catalog), /runs at high effort/);

  const heliumCfg = cfg.normalizeSessionsConfig({
    harnesses: [{ id: "agy", default: "gemini-helium-medium", defaultEffort: "medium" }],
    default: "agy",
  }, catalog);
  assert.equal(heliumCfg.harnesses[0].default, "gemini-helium-medium");
  assert.equal(heliumCfg.harnesses[0].defaultEffort, "medium");

  const proj = join(tmp, "proj");
  mkdirSync(proj, { recursive: true });
  const ws = {
    id: "ws-orch",
    name: "Orch",
    kind: "linked",
    root_path: proj,
    agent_id: "botley",
    status: "ready",
    meta: JSON.stringify({ sessions: normalized }),
  };

  const resolvedDefault = resolveSessionStart({ harness: "claude", workspace: ws as never, agentSlug: "botley", catalog });
  assert.equal(resolvedDefault.model, "claude-fable-5-2");
  assert.equal(resolvedDefault.effort, "low");

  const resolvedExplicit = resolveSessionStart({ harness: "claude", effort: "high", workspace: ws as never, agentSlug: "botley", catalog });
  assert.equal(resolvedExplicit.effort, "high");
});

test("launchSpec uses workerArgs and workerExtraEnv only for managed workers", () => {
  const leadSpec = herdr.launchSpec("claude", "claude-fable-5-2", { effort: "low", isWorker: false });
  assert.ok(leadSpec.args.includes("/tmp/full-mcp.json"));
  assert.ok(!leadSpec.args.includes("--strict-mcp-config"));
  assert.ok(leadSpec.args.includes("--effort") && leadSpec.args.includes("low"));

  const workerSpec = herdr.launchSpec("claude", "claude-opus-5-5", { effort: "medium", isWorker: true });
  assert.ok(workerSpec.args.includes("--strict-mcp-config"));
  assert.ok(workerSpec.args.includes("/tmp/lean-mcp.json"));
  assert.ok(!workerSpec.args.includes("/tmp/full-mcp.json"));

  const codexWorker = herdr.launchSpec("codex", "gpt-6.1-sol", { effort: "high", isWorker: true });
  assert.deepEqual(codexWorker.args, ["-m", "gpt-6.1-sol", "--dangerously-bypass-approvals-and-sandbox", "-c", "model_reasoning_effort=high"]);

  assert.deepEqual(herdr.workerExtraEnv("claude"), { WORKER_CONTEXT_MODE: "work", LEAN_WORKER: "1" });
  assert.deepEqual(herdr.workerExtraEnv("codex"), {});
});

test("orchestrator prompt specifies same-family execution, cross-family review, Advisor reuse, task ledger, and concise compaction keep line", () => {
  const text = prompt.buildOrchestratorPrompt({ threadId: "orch1", apiBaseUrl: "http://127.0.0.1:3018" });
  assert.match(text, /same-family execution, cross-family review/);
  assert.match(text, /claude-opus-5-5/);
  assert.match(text, /claude-sonnet-5-5/);
  assert.match(text, /gemini-4-neon-high/);
  assert.match(text, /gemini-helium-high/);
  assert.match(text, /gpt-6\.1-sol/);
  assert.match(text, /Reserve other model families for Advisor passes/);
  assert.doesNotMatch(text, /Route bounded bug fixes/);
  assert.match(text, /Reuse one Advisor worker thread per feature or PR/);
  assert.match(text, /POST http:\/\/127\.0\.0\.1:3018\/api\/orchestrator\/objectives/);
  assert.match(text, /POST\/PATCH http:\/\/127\.0\.0\.1:3018\/api\/orchestrator\/tasks/);
  assert.ok(prompt.COMPACTION_KEEP_LINE.length <= 300);
  assert.match(prompt.COMPACTION_KEEP_LINE, /\[Compaction hand-back\]/);
});
