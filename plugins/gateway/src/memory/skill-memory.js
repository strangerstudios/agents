import { existsSync, readFileSync, statSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { automemUpstream, recallTagsFor } from "./automem.js";
import { buildSkillMemoryScope, startScopedAutoMemProxy } from "./scoped-proxy.js";

/**
 * AutoMem access for skill runs.
 *
 * `memory.skill_scope` picks what a skill child process gets:
 *   proxy    (default) a per-run loopback proxy that enforces this
 *            deployment's memory scope (see scoped-proxy.js)
 *   none     no AutoMem credentials at all
 *   unscoped the gateway's own endpoint and key (legacy; skills can read
 *            and change every memory in the store)
 *
 * `memory.skill_endpoint` (+ `memory.skill_api_key`) points skills at an
 * operator-run scoped endpoint instead; the gateway key is still withheld.
 *
 * With memory disabled or no AutoMem key on the gateway, skills get `none`
 * unless the deployment opts into `unscoped`.
 */

// Every variable the AutoMem MCP client and helper scripts read for an
// endpoint or key. Skill env always sets all of them, to the scoped value or
// to "", so neither the inherited gateway env nor a .env file the MCP client
// loads from the skill's cwd can fill them back in (dotenv never overrides a
// variable that is already set, even to "").
export const AUTOMEM_ENDPOINT_ENV = ["AUTOMEM_ENDPOINT", "AUTOMEM_API_URL", "CLAUDE_PLUGIN_OPTION_API_URL", "CLAUDE_PLUGIN_OPTION_api_url"];
export const AUTOMEM_KEY_ENV = ["AUTOMEM_API_KEY", "AUTOMEM_API_TOKEN", "CLAUDE_PLUGIN_OPTION_API_KEY", "CLAUDE_PLUGIN_OPTION_api_key", "CLAUDE_PLUGIN_OPTION_API_TOKEN", "CLAUDE_PLUGIN_OPTION_api_token"];
export const AUTOMEM_ENV = [...AUTOMEM_ENDPOINT_ENV, ...AUTOMEM_KEY_ENV];

const SKILL_SCOPES = new Set(["proxy", "none", "unscoped"]);

/** Throws on a skill memory setting that would otherwise silently fall back. */
export function validateSkillMemoryConfig(config, { where = "deployment config" } = {}) {
  const memory = config?.memory;
  if (!memory || typeof memory !== "object") return;
  if (memory.skill_scope !== undefined && !SKILL_SCOPES.has(memory.skill_scope)) {
    throw new Error(`${where}: memory.skill_scope must be one of proxy, none, unscoped (got ${JSON.stringify(memory.skill_scope)})`);
  }
  if (memory.skill_endpoint !== undefined && memory.skill_endpoint !== "") {
    let url;
    try { url = new URL(String(memory.skill_endpoint)); } catch { url = null; }
    if (!url || !["http:", "https:"].includes(url.protocol)) {
      throw new Error(`${where}: memory.skill_endpoint must be an http(s) URL`);
    }
    if (memory.skill_scope && memory.skill_scope !== "proxy") {
      throw new Error(`${where}: memory.skill_endpoint cannot be combined with memory.skill_scope: ${memory.skill_scope}`);
    }
  }
  if (memory.skill_api_key !== undefined && typeof memory.skill_api_key !== "string") {
    throw new Error(`${where}: memory.skill_api_key must be a string`);
  }
}

/** { mode, reason } for this deployment: proxy | external | none | unscoped. */
export function resolveSkillMemoryMode(deployment, { apiKey = automemUpstream().apiKey } = {}) {
  const memory = deployment?.memory || {};
  if (memory.skill_endpoint) return { mode: "external", reason: "memory.skill_endpoint" };
  if (memory.skill_scope === "unscoped") return { mode: "unscoped", reason: "memory.skill_scope: unscoped" };
  if (memory.skill_scope === "none") return { mode: "none", reason: "memory.skill_scope: none" };
  if (!apiKey) return { mode: "none", reason: "no AUTOMEM_API_KEY on the gateway" };
  if (memory.enabled === false) return { mode: "none", reason: "memory.enabled: false" };
  return { mode: "proxy", reason: "default" };
}

function automemEnv({ endpoint = "", key = "" } = {}) {
  const env = {};
  for (const name of AUTOMEM_ENDPOINT_ENV) env[name] = "";
  for (const name of AUTOMEM_KEY_ENV) env[name] = "";
  env.AUTOMEM_ENDPOINT = endpoint;
  env.AUTOMEM_API_URL = endpoint;
  env.AUTOMEM_API_KEY = key;
  env.AUTOMEM_API_TOKEN = key;
  return env;
}

const warned = new Set();
function warnOnce(key, message, logger) {
  if (warned.has(key)) return;
  warned.add(key);
  logger.warn?.(message);
}

/**
 * Set up AutoMem for one skill run. Resolves to { mode, env, close }: merge
 * `env` into the skill env last (after any workspace env) and call `close()`
 * when the run ends. A proxy that fails to start leaves the run with no
 * AutoMem access rather than the gateway key.
 */
export async function prepareSkillMemory({ deployment, workspace, skillName, scanMcp = false, cwd, logger = console } = {}) {
  const noop = async () => {};
  const { mode, reason } = resolveSkillMemoryMode(deployment);
  const memory = deployment?.memory || {};
  const deploymentId = deployment?.deployment?.id || "deployment";

  // Only `claude -p` workers load MCP servers from the Claude config.
  if (scanMcp && mode !== "unscoped") {
    for (const finding of findHardcodedAutoMemMcp({ cwd })) {
      warnOnce(`${finding.file}:${finding.server}`,
        `[skill-memory] ${finding.file} MCP server "${finding.server}" sets ${finding.keys.join(", ")} itself. Depending on the MCP client, skill runs then bypass the scoped proxy or reach it with the wrong key (401s unless it is this gateway's own key). Remove those values so the server inherits them from the skill env.`,
        logger);
    }
  }

  if (mode === "unscoped") {
    warnOnce(`unscoped:${deploymentId}`, `[skill-memory] deployment=${deploymentId} runs skills with the unscoped AutoMem key (memory.skill_scope: unscoped)`, logger);
    const { endpoint, apiKey } = automemUpstream();
    return { mode, env: automemEnv({ endpoint, key: apiKey }), close: noop };
  }
  if (mode === "external") {
    if (!memory.skill_api_key) warnOnce(`external-key:${deploymentId}`, `[skill-memory] deployment=${deploymentId} memory.skill_endpoint is set without memory.skill_api_key`, logger);
    return { mode, env: automemEnv({ endpoint: String(memory.skill_endpoint), key: String(memory.skill_api_key || "") }), close: noop };
  }
  if (mode === "none") {
    return { mode, reason, env: automemEnv(), close: noop };
  }

  const { endpoint, apiKey } = automemUpstream();
  try {
    const scope = buildSkillMemoryScope({ deployment, workspace, skillName });
    const proxy = await startScopedAutoMemProxy({ upstream: endpoint, apiKey, scope, logger });
    return { mode, env: automemEnv({ endpoint: proxy.url, key: proxy.token }), close: proxy.close, proxy };
  } catch (err) {
    logger.error?.(`[skill-memory] scoped proxy failed to start for deployment=${deploymentId}: ${err?.message || err}; skill runs without AutoMem`);
    return { mode: "none", reason: "proxy failed to start", env: automemEnv(), close: noop };
  }
}

// The only variables the runner sets for a skill. An MCP value that is just a
// reference to one of these follows the scoped proxy; anything else (a
// literal, a `${VAR:-fallback}`, a reference to some other inherited secret)
// does not.
const INJECTED_AUTOMEM_ENV = new Set(["AUTOMEM_ENDPOINT", "AUTOMEM_API_URL", "AUTOMEM_API_KEY", "AUTOMEM_API_TOKEN"]);
const ENV_REF_RE = /\$\{([^}]*)\}/g;

// True when every `${...}` in the value names an injected variable with no
// fallback, and what's left is empty (env) or a bare auth scheme (header).
function followsSkillEnv(value, { header = false } = {}) {
  if (typeof value !== "string") return false;
  let refs = 0;
  let safe = true;
  const rest = value.replace(ENV_REF_RE, (_, inner) => {
    refs += 1;
    if (!INJECTED_AUTOMEM_ENV.has(inner.trim())) safe = false;
    return "";
  });
  if (!safe || refs === 0) return value.trim() === "";
  return header ? /^\s*(Bearer|Token)?\s*$/i.test(rest) : rest.trim() === "";
}

function serverFindings(file, servers) {
  const findings = [];
  if (!servers || typeof servers !== "object") return findings;
  for (const [name, entry] of Object.entries(servers)) {
    if (!entry || typeof entry !== "object") continue;
    const keys = Object.entries(entry.env || {})
      .filter(([k, v]) => AUTOMEM_ENV.includes(k) && !followsSkillEnv(v))
      .map(([k]) => k);
    // A remote (http/sse) AutoMem MCP server with its own auth header.
    const looksAutoMem = /automem/i.test(`${name} ${entry.url || ""} ${entry.command || ""} ${(entry.args || []).join(" ")}`);
    if (looksAutoMem && entry.headers && typeof entry.headers === "object") {
      for (const [h, v] of Object.entries(entry.headers)) {
        if (/^(authorization|x-api-key)$/i.test(h) && !followsSkillEnv(v, { header: true })) keys.push(`header ${h}`);
      }
    }
    if (keys.length) findings.push({ file, server: name, keys });
  }
  return findings;
}

function readJson(file) {
  try {
    if (!existsSync(file) || !statSync(file).isFile()) return null;
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * MCP server entries a `claude -p` skill run would load that set an AutoMem
 * endpoint or key (any alias the client reads) to something other than a
 * plain reference to the runner's injected variables. Such an entry ignores
 * the scoped env the runner provides. Values are never returned.
 */
export function findHardcodedAutoMemMcp({ cwd, env = process.env, home = homedir() } = {}) {
  const findings = [];
  const userConfig = env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, ".claude.json") : join(home, ".claude.json");
  const user = readJson(userConfig);
  if (user) {
    findings.push(...serverFindings(userConfig, user.mcpServers));
    for (const [project, settings] of Object.entries(user.projects || {})) {
      findings.push(...serverFindings(`${userConfig} (project ${project})`, settings?.mcpServers));
    }
  }
  if (cwd) {
    const projectFile = join(cwd, ".mcp.json");
    const project = readJson(projectFile);
    if (project) findings.push(...serverFindings(projectFile, project.mcpServers));
  }
  return findings;
}

/** check-config lines (key=value) describing skill memory scoping. */
export function describeSkillMemory(config, { env = process.env, home = homedir(), apiKey = automemUpstream().apiKey } = {}) {
  const lines = [];
  const { mode, reason } = resolveSkillMemoryMode(config, { apiKey });
  const memory = config?.memory || {};
  lines.push(`skill_memory.mode=${mode} (${reason})`);
  if (mode === "proxy") {
    const tags = recallTagsFor(memory);
    lines.push(`skill_memory.recall_scope=${tags.length ? `tags:${tags.join(",")} match=${memory.tag_match === "exact" ? "exact" : "prefix"}` : "corpus-wide"}`);
    if (!tags.length) lines.push("skill_memory.warning=no recall tags: skills can read every memory that passes the privacy rules (set memory.tags or memory.recall_tags)");
  }
  if (mode === "unscoped") {
    lines.push("skill_memory.warning=memory.skill_scope is unscoped: skill runs get the gateway AutoMem key and can read, change, or delete any memory in the store");
  }
  if (mode === "external" && !memory.skill_api_key) {
    lines.push("skill_memory.warning=memory.skill_endpoint is set without memory.skill_api_key");
  }
  if (mode !== "unscoped") {
    const cwd = config?.skills?.home || env.AGENT_HOME || env.HOME || home;
    for (const f of findHardcodedAutoMemMcp({ cwd, env, home })) {
      lines.push(`skill_memory.warning=${f.file} MCP server "${f.server}" sets ${f.keys.join(", ")} itself; skill runs bypass memory scoping until those values are removed`);
    }
  }
  return lines;
}
