import { spawn } from "child_process";
import { EventEmitter } from "events";
import { existsSync } from "fs";
import { homedir } from "os";
import { isAbsolute, join, resolve } from "path";
import { PROVIDER_SECRET_ENV } from "./secret-env.js";
import { AUTOMEM_ENV } from "../../../memory/skill-memory.js";

const KILL_GRACE_MS = 5000;

/**
 * Deterministic skill worker: runs the skill's own command, no LLM.
 *
 * SKILL.md frontmatter:
 *   worker: exec
 *   command: [node, "{{SKILL_DIR}}/scripts/run.mjs"]
 *
 * `command` is an argv list (or a bare program path) spawned without a shell. Only `{{SKILL_DIR}}` and
 * `{{AGENT_HOME}}` are substituted, and a relative program path (e.g.
 * `scripts/run.sh`) resolves against the skill dir; other args are literal. Params never reach argv:
 * the process gets them as JSON on stdin and as SKILL_PARAM_<NAME> env vars,
 * so request text can't inject arguments or shell syntax. Stdout is the reply.
 *
 * Stdin payload:
 *   { skill, params, user: { id, name }, workspace, platform, thread: [{ role, user, content }] }
 */

function buildExecEnv(extraEnv = {}) {
  const candidates = [
    join(homedir(), ".local/bin"),
    join(homedir(), ".npm-global/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ].filter((p) => existsSync(p));
  const basePath = process.env.PATH || "/usr/bin:/bin";
  const env = { ...process.env, PATH: [...candidates, basePath].join(":") };
  for (const name of [...PROVIDER_SECRET_ENV, ...AUTOMEM_ENV]) delete env[name];
  delete env.CLAUDECODE;
  delete env.BASH_ENV;
  delete env.ENV;
  return { ...env, ...extraEnv };
}

export function resolveCommand(command, { skillDir = "", agentHome = "" } = {}) {
  const list = typeof command === "string" && command.trim() ? [command.trim()] : Array.isArray(command) ? command : null;
  if (!list || !list.length || list.some((a) => typeof a !== "string" && typeof a !== "number") || !String(list[0]).trim()) {
    throw new Error("exec worker requires frontmatter `command` as a non-empty argv list");
  }
  const argv = list.map((a) => String(a)
    .replace(/\{\{SKILL_DIR\}\}/g, skillDir)
    .replace(/\{\{AGENT_HOME\}\}/g, agentHome));
  if (skillDir && argv[0].includes("/") && !isAbsolute(argv[0])) argv[0] = resolve(skillDir, argv[0]);
  return argv;
}

export function paramEnv(params = {}) {
  const env = {};
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null) continue;
    const name = String(k).toUpperCase().replace(/[^A-Z0-9_]/g, "_");
    if (name) env[`SKILL_PARAM_${name}`] = String(v);
  }
  return env;
}

/**
 * Same lifecycle as LocalClaudeWorker: start() → 'stdout'/'stderr' chunks →
 * 'close' with the exit code; 'timeout' then kill() at timeoutMs.
 */
export class ExecWorker extends EventEmitter {
  constructor({ deployment, skillName, frontmatter } = {}) {
    super();
    this.deployment = deployment;
    this.skillName = skillName;
    this.frontmatter = frontmatter || {};
    this.child = null;
    this.startedAt = null;
    this.closed = false;
    this._timeoutTimer = null;
    this._killTimer = null;
  }

  async start({ cwd, timeoutMs, env, input, agentHome = "" } = {}) {
    if (this.child) throw new Error("Worker already started");
    const skillDir = env?.SKILL_DIR || "";
    const argv = resolveCommand(this.frontmatter.command, { skillDir, agentHome });
    const payload = input || {};

    this.child = spawn(argv[0], argv.slice(1), {
      cwd: cwd || process.cwd(),
      env: buildExecEnv({ ...env, ...paramEnv(payload.params) }),
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    this.startedAt = Date.now();

    // A script that never reads stdin closes it early; EPIPE is not a failure.
    this.child.stdin.on("error", () => {});
    try {
      this.child.stdin.write(JSON.stringify(payload));
      this.child.stdin.end();
    } catch { /* spawn failed — the error handler reports it */ }

    this.child.stdout.on("data", (data) => this.emit("stdout", data.toString()));
    this.child.stderr.on("data", (data) => this.emit("stderr", data.toString()));
    const finalize = (code) => {
      if (this.closed) return;
      this.closed = true;
      if (this._timeoutTimer) clearTimeout(this._timeoutTimer);
      if (this._killTimer) clearTimeout(this._killTimer);
      this.emit("close", code);
    };
    this.child.on("close", (code) => finalize(code));
    this.child.on("error", (err) => {
      console.error(`[skills] exec worker spawn error: ${err.message}`);
      this.emit("stderr", `spawn error: ${err.message}\n`);
      finalize(1);
    });

    if (timeoutMs && timeoutMs > 0) {
      this._timeoutTimer = setTimeout(() => {
        if (this.closed) return;
        this.emit("timeout");
        this.kill().catch(() => {});
      }, timeoutMs);
    }

    return { started: this.startedAt, command: argv };
  }

  async kill() {
    if (!this.child || this.closed) return false;
    try { this.child.kill("SIGTERM"); } catch { /* already gone */ }
    return new Promise((resolveKill) => {
      this.once("close", () => resolveKill(true));
      this._killTimer = setTimeout(() => {
        if (this.closed) return;
        try { this.child.kill("SIGKILL"); } catch { /* gone */ }
      }, KILL_GRACE_MS);
    });
  }
}
