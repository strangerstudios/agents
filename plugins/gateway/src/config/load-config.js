import { existsSync, readFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import yaml from "js-yaml";
import { validateScopesConfig } from "../runtime/resource-scope.js";
import { validateUrlGuardsConfig } from "../runtime/url-guards.js";
import { validateEmberPeerHandoffConfig } from "../platforms/ember/peer-handoff.js";
import { validateSkillMemoryConfig } from "../memory/skill-memory.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const DEFAULT_CONFIG_DIR = path.join(REPO_ROOT, "config/deployments");

function expandEnv(value) {
  if (Array.isArray(value)) return value.map(expandEnv);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expandEnv(item)]));
  }
  if (typeof value !== "string") return value;

  return value.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/gi, (_, name, fallback = "") => {
    return process.env[name] ?? fallback;
  });
}

/**
 * Deep merge for config overlays. Objects merge key-by-key recursively;
 * arrays are replaced wholesale (so overlay's `workspaces` list overrides
 * base's, rather than concatenating); primitives are replaced.
 */
function deepMerge(base, overlay) {
  if (Array.isArray(overlay)) return overlay.slice();
  if (overlay === null || typeof overlay !== "object") return overlay;
  const out = (base && typeof base === "object" && !Array.isArray(base)) ? { ...base } : {};
  for (const [key, value] of Object.entries(overlay)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      out[key] = deepMerge(out[key], value);
    } else {
      out[key] = Array.isArray(value) ? value.slice() : value;
    }
  }
  return out;
}

export function getDeploymentConfigPath(deploymentId) {
  const baseDir = process.env.STRANGER_AGENTS_GATEWAY_CONFIG_DIR || DEFAULT_CONFIG_DIR;
  return path.join(baseDir, deploymentId, "deployment.yaml");
}

export function getDeploymentOverlayPath(deploymentId) {
  const baseDir = process.env.STRANGER_AGENTS_GATEWAY_CONFIG_DIR || DEFAULT_CONFIG_DIR;
  return path.join(baseDir, deploymentId, "deployment.local.yaml");
}

/**
 * Load deployment config with optional gitignored overlay.
 *
 * `deployment.yaml` is the tracked base: structural schema, ACL tier
 * definitions, profile definitions, platform defaults. Contains nothing
 * deployment-specific (no people names, no workspace IDs, no channel
 * IDs).
 *
 * `deployment.local.yaml` (gitignored) is the overlay: the actual
 * `people.*`, `platforms.<name>.workspaces[]` / `.channels[]`, and
 * `acl.workspaces.*` entries for this deployment. Optional — if absent,
 * the gateway runs against the base alone (no platforms wired up; useful
 * for testing the schema).
 *
 * `deployment.local.yaml.example` is tracked and shows the overlay shape
 * with placeholders. Operators copy and edit.
 */
export function loadDeploymentConfig(deploymentId) {
  const configPath = getDeploymentConfigPath(deploymentId);
  if (!existsSync(configPath)) {
    throw new Error(`Deployment config not found: ${configPath}`);
  }

  const baseRaw = readFileSync(configPath, "utf8");
  const baseParsed = yaml.load(baseRaw);
  if (!baseParsed || typeof baseParsed !== "object") {
    throw new Error(`Invalid deployment config: ${configPath}`);
  }

  const overlayPath = getDeploymentOverlayPath(deploymentId);
  let mergedParsed = baseParsed;
  let appliedOverlay = false;
  if (existsSync(overlayPath)) {
    const overlayRaw = readFileSync(overlayPath, "utf8");
    const overlayParsed = yaml.load(overlayRaw);
    if (overlayParsed && typeof overlayParsed === "object") {
      mergedParsed = deepMerge(baseParsed, overlayParsed);
      appliedOverlay = true;
    }
  }

  const config = expandEnv(mergedParsed);
  // A malformed scope or URL guard must not degrade into "no restriction", so
  // it fails startup here rather than at the first tool call that would have used it.
  const where = appliedOverlay ? `${configPath} + ${overlayPath}` : configPath;
  validateScopesConfig(config, { where });
  validateUrlGuardsConfig(config, { where });
  validateEmberPeerHandoffConfig(config, { where });
  validateSkillMemoryConfig(config, { where });
  config.__meta = {
    deploymentId,
    configPath,
    overlayPath: appliedOverlay ? overlayPath : null,
  };
  return config;
}
