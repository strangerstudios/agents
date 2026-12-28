import { spawn } from "child_process";
import { EventEmitter } from "events";
import { homedir } from "os";
import { join } from "path";
import { existsSync, readFileSync, statSync } from "fs";
import { AUTOMEM_ENV } from "../../../memory/skill-memory.js";

const KILL_GRACE_MS = 5000;

// `claude -p` gives ANTHROPIC_API_KEY precedence over a claude.ai login, so an
// inherited key bills every skill run to metered API credit and hard-fails once
// that key's usage cap is hit. Skill runs belong on the agent's own subscription:
// drop the key when a login exists. Hosts with no login keep the key as the only
// auth they have; set SKILLS_USE_API_KEY=1 to force metered billing back on.
function claudeAuthOverride() {
  if (process.env.STRANGER_AGENTS_GATEWAY_SKILLS_USE_API_KEY === "1") return {};
  if (!existsSync(join(homedir(), ".claude", ".credentials.json"))) return {};
  return { ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined };
}

// Systemd user services default to a minimal PATH that excludes ~/.npm-global/bin
// and ~/.local/bin. Prepend the user-bin locations skills tend to call into
// (gdocs, read-url, perplexity, etc. live in ~/.local/bin) plus npm-global
// and homebrew, when those exist on this host. Shared with the API worker's
// bash tool so skills find the same helpers on either worker.
export function skillPath() {
  const candidates = [
    join(homedir(), ".local/bin"),
    join(homedir(), ".npm-global/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ].filter((p) => existsSync(p));
  const basePath = process.env.PATH || "/usr/bin:/bin";
  return [...candidates, basePath].join(":");
}

// `skills.workers.local_claude.oauth_token_file`: a `claude setup-token` token
// (about a year long) for skill runs, in place of the ~28-day login that dies
// whenever its refresh token is lost. Read on every run so a rotated file
// needs no restart. A missing or empty file falls back to the login.
export function runnerTokenFile(deployment) {
  const file = deployment?.skills?.workers?.local_claude?.oauth_token_file;
  if (!file) return null;
  return String(file).startsWith("~/") ? join(homedir(), String(file).slice(2)) : String(file);
}

// Warn once per file, not per run (several deployments can share a process).
const warnedTokenFiles = new Set();
function warnOnce(key, message) {
  if (warnedTokenFiles.has(key)) return;
  warnedTokenFiles.add(key);
  console.warn(message);
}

export function readRunnerToken(deployment) {
  const file = runnerTokenFile(deployment);
  if (!file) return null;
  let token = "";
  try {
    token = readFileSync(file, "utf8").trim();
    // A year-long credential; flag a loose mode without refusing a working setup.
    if (token && (statSync(file).mode & 0o077)) {
      warnOnce(`mode:${file}`, `[skills] runner token file ${file} is readable by group/others; chmod 600 it`);
    }
  } catch { /* fall through to the warning */ }
  if (token) {
    warnedTokenFiles.delete(`missing:${file}`);
    return token;
  }
  warnOnce(`missing:${file}`, `[skills] runner token file ${file} is missing or empty; using the Claude login`);
  return null;
}

// The token goes only into the child's env, never argv, so it stays out of `ps`.
function runnerTokenEnv(deployment) {
  if (process.env.STRANGER_AGENTS_GATEWAY_SKILLS_USE_API_KEY === "1") return null;
  const token = readRunnerToken(deployment);
  if (!token) return null;
  return { CLAUDE_CODE_OAUTH_TOKEN: token, ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined };
}

export function buildClaudeEnv(extraEnv = {}, { deployment } = {}) {
  const auth = runnerTokenEnv(deployment) || claudeAuthOverride();
  // The gateway's AutoMem key is unscoped; a skill run only ever gets the
  // scoped values the runner passes in extraEnv (see memory/skill-memory.js).
  const base = { ...process.env };
  for (const name of AUTOMEM_ENV) delete base[name];
  return { ...base, PATH: skillPath(), ...extraEnv, ...auth, CLAUDECODE: undefined };
}

// Frontmatter names a tier, not a version. Bump these when a generation ships,
// or every skill silently keeps running last-generation models.
const MODEL_MAP = {
  haiku: "claude-haiku-4-5-20251001",
  sonnet: "claude-sonnet-5-5",
  opus: "claude-opus-5-5",
  // Legacy OpenCode / OpenRouter ids still hanging around in skill frontmatter.
  // local-claude only speaks Anthropic model ids via `claude -p --model`.
  "kimi-k2.5": "claude-sonnet-5-5",
  "kimi-k2.5-free": "claude-sonnet-5-5",
  "kimi-k2.6": "claude-sonnet-5-5",
  "kimi-k2.7-code": "claude-sonnet-5-5",
  "moonshotai/kimi-k2.5": "claude-sonnet-5-5",
  "moonshotai/kimi-k2.6": "claude-sonnet-5-5",
  "moonshotai/kimi-k2.7-code": "claude-sonnet-5-5",
  "opencode/kimi-k2.5": "claude-sonnet-5-5",
  "opencode/kimi-k2.6": "claude-sonnet-5-5",
  "opencode/kimi-k2.7-code": "claude-sonnet-5-5",
};

const EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

// Frontmatter `effort:` → `claude -p --effort`; unknown values fall back to the CLI default.
export function resolveEffort(input) {
  if (!input) return null;
  const key = String(input).trim().toLowerCase();
  if (EFFORT_LEVELS.has(key)) return key;
  console.warn(`[skills] ignoring unsupported effort "${input}"`);
  return null;
}

export function resolveModel(input) {
  if (!input) return MODEL_MAP.sonnet;
  const key = String(input).trim();
  if (MODEL_MAP[key]) return MODEL_MAP[key];
  // Bare "kimi*" leftovers without a map entry still can't run on claude CLI.
  if (/^kimi/i.test(key) || /moonshotai\//i.test(key) || /^opencode\//i.test(key)) {
    console.warn(`[skills] remapping unsupported worker model "${key}" → ${MODEL_MAP.sonnet}`);
    return MODEL_MAP.sonnet;
  }
  return key;
}

/**
 * Spawn `claude -p` as a child process. Streams stdout/stderr; emits 'close' on exit.
 *
 * Lifecycle:
 *   const w = new LocalClaudeWorker({ ... });
 *   await w.start({ prompt, model, cwd, timeoutMs });
 *   w.on('stdout', chunk => ...);
 *   w.on('close', code => ...);
 *   await w.kill();   // SIGTERM, then SIGKILL after KILL_GRACE_MS. Idempotent — returns true once.
 */
export class LocalClaudeWorker extends EventEmitter {
  constructor({ deployment, skillName } = {}) {
    super();
    this.deployment = deployment;
    this.skillName = skillName;
    this.child = null;
    this.startedAt = null;
    this.closed = false;
    this._timeoutTimer = null;
    this._killTimer = null;
  }

  async start({ prompt, model, effort, cwd, timeoutMs, env, args: extraArgs } = {}) {
    if (this.child) throw new Error("Worker already started");
    if (!prompt) throw new Error("Worker requires a prompt");

    const resolvedModel = resolveModel(model);
    // Skill bodies are inlined into the prompt by the runner; the Skill tool is
    // never needed and bundled skills (claude-api ~625KB) can blow the context.
    const resolvedEffort = resolveEffort(effort);
    const args = ["-p", "--model", resolvedModel, ...(resolvedEffort ? ["--effort", resolvedEffort] : []), "--dangerously-skip-permissions", "--disallowedTools", "Skill", ...(extraArgs || [])];

    this.child = spawn("claude", args, {
      cwd: cwd || process.cwd(),
      env: buildClaudeEnv(env, { deployment: this.deployment }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.startedAt = Date.now();

    try {
      this.child.stdin.write(prompt);
      this.child.stdin.end();
    } catch { /* if spawn already failed, stdin write throws — close handler covers it */ }

    this.child.stdout.on("data", (data) => {
      this.emit("stdout", data.toString());
    });
    this.child.stderr.on("data", (data) => {
      this.emit("stderr", data.toString());
    });
    const finalize = (code) => {
      if (this.closed) return;
      this.closed = true;
      if (this._timeoutTimer) clearTimeout(this._timeoutTimer);
      if (this._killTimer) clearTimeout(this._killTimer);
      this.emit("close", code);
    };
    this.child.on("close", (code) => finalize(code));
    this.child.on("error", (err) => {
      console.error(`[skills] worker spawn error: ${err.message}`);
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

    return { started: this.startedAt, model: resolvedModel };
  }

  async kill() {
    if (!this.child || this.closed) return false;
    try {
      this.child.kill("SIGTERM");
    } catch { /* already gone */ }

    return new Promise((resolve) => {
      const onClose = () => resolve(true);
      this.once("close", onClose);
      this._killTimer = setTimeout(() => {
        if (this.closed) return;
        try { this.child.kill("SIGKILL"); } catch { /* gone */ }
      }, KILL_GRACE_MS);
    });
  }
}
