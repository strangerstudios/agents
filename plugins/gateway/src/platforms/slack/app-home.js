// Optional Slack App Home tab, rendered by a deployment-owned module.
//
// deployment.yaml:
//   platforms:
//     slack:
//       app_home:
//         module: ./slack-home/home.js   # required; relative to deployment.yaml
//         enabled: true                  # optional; false disables it
//         allowed_profiles: [ops]        # optional; profiles (besides admin)
//                                        # allowed to open the tab / click actions
//
// The module default-exports a factory `(api) => handler`, where handler is
// { name?, actionPattern?, handleOpened({ event, client, user, access }),
//   handleAction?({ body, action, client, user, access }) }. `api` carries the
// deployment, the workspace key, a logger, the app_home config block and a few
// gateway helpers (user lookup, ACL profile resolution, per-user plugin
// secrets, fallback view publishing) so the module does not import gateway
// internals. With no app_home block the gateway does not subscribe to
// app_home_opened.
//
// Authorization: the handlers run with the bot-scoped client, for any
// workspace user who opens the tab or clicks a button. Before calling a
// handler the gateway resolves the acting user's ACL profile and passes it as
// `access` = { allowed, profileName, permissionLevel, label }, or
// `access: null` when the lookup failed. When `allowed_profiles` is set the
// gateway also gates: a user outside it (or unresolved) gets a neutral view and
// the handler is not called. Without `allowed_profiles` every user reaches the
// handler, and the module owns any further authorization: check `access`
// before running side effects, and treat `null` as unauthorized.
//
// Block actions are routed only when they come from the Home view
// (`body.view.type === "home"`) and match `actionPattern` (default
// `^app_home_`); the same action_id in a message or modal is left alone.

import { existsSync } from "fs";
import path from "path";
import { pathToFileURL } from "url";
import { getProfileDefinition, resolveSlackUserProfile } from "../../config/resolve-profile.js";
import { lookupUser } from "./helpers.js";

// Loaded lazily so the App Home works in builds without the per-user plugin
// secret store; only a module that actually asks for a secret needs it.
async function getUserPluginSecretByEmail(...args) {
  let mod;
  try {
    mod = await import("../../runtime/user-plugin-secrets.js");
  } catch (error) {
    if (error?.code === "ERR_MODULE_NOT_FOUND") {
      throw new Error("Per-user plugin secrets are not available in this gateway build");
    }
    throw error;
  }
  return mod.getUserPluginSecretByEmail(...args);
}

function configDir(deployment) {
  return deployment?.__meta?.configPath
    ? path.dirname(deployment.__meta.configPath)
    : process.cwd();
}

function resolveModulePath(deployment, modulePath) {
  if (!modulePath || typeof modulePath !== "string") return "";
  return path.isAbsolute(modulePath) ? modulePath : path.resolve(configDir(deployment), modulePath);
}

function fallbackBlocks(message) {
  return [
    {
      type: "header",
      text: { type: "plain_text", text: "App Home unavailable", emoji: false },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: String(message || "The configured App Home handler failed."),
      },
    },
  ];
}

export async function publishSlackHomeError(client, userId, message) {
  if (!client?.views?.publish || !userId) return;
  await client.views.publish({
    user_id: userId,
    view: {
      type: "home",
      callback_id: "gateway_app_home_error",
      blocks: fallbackBlocks(message),
    },
  });
}

// Same as publishSlackHomeError but never throws: used from the gateway's own
// error paths, where a failing views.publish (rate limit, network) must not
// turn into a second unhandled rejection inside Bolt.
export async function publishSlackHomeErrorSafely(client, userId, message, logger = console) {
  try {
    await publishSlackHomeError(client, userId, message);
  } catch (err) {
    logger.error?.(`[agents-gateway] Slack App Home fallback publish failed user=${userId || "?"}: ${err?.message || err}`);
  }
}

// Resolves the acting user's ACL profile and applies app_home.allowed_profiles.
// Admins are always allowed. A failed lookup yields access: null, which is
// denied when an allowlist is configured (fail closed).
export async function resolveSlackAppHomeAccess({ deployment, client, userId, workspace, allowedProfiles = [], logger = console }) {
  const gated = allowedProfiles.length > 0;
  let access = null;
  try {
    const info = await lookupUser(client, userId);
    const resolution = resolveSlackUserProfile(deployment, info, { workspace });
    const profile = resolution.permissionLevel === "admin"
      ? null
      : getProfileDefinition(deployment, resolution.profileName);
    const label = resolution.permissionLevel === "admin" ? "admin" : (profile?.label || resolution.profileName);
    const allowlist = new Set(allowedProfiles);
    const allowed = resolution.permissionLevel === "admin"
      || !gated
      || allowlist.has(resolution.profileName)
      || allowlist.has(label);
    access = {
      allowed,
      profileName: resolution.profileName,
      permissionLevel: resolution.permissionLevel,
      label,
    };
  } catch (err) {
    logger.warn?.(`[agents-gateway] Slack App Home user lookup failed user=${userId || "?"}: ${err?.message || err}`);
  }
  return { allowed: gated ? Boolean(access?.allowed) : true, access };
}

export async function loadSlackAppHome(deployment, { workspace, logger = console } = {}) {
  const appHome = deployment?.platforms?.slack?.app_home;
  if (!appHome || appHome.enabled === false) return null;

  if (typeof appHome.module !== "string" || !appHome.module.trim()) {
    throw new Error("platforms.slack.app_home.module must be a non-empty path (or set enabled: false)");
  }
  if (appHome.allowed_profiles !== undefined && !Array.isArray(appHome.allowed_profiles)) {
    throw new Error("platforms.slack.app_home.allowed_profiles must be a list of profile names");
  }
  const modulePath = resolveModulePath(deployment, appHome.module.trim());
  if (!existsSync(modulePath)) throw new Error(`Slack App Home module not found: ${modulePath}`);

  const mod = await import(pathToFileURL(modulePath).href);
  if (typeof mod.default !== "function") {
    throw new Error(`Slack App Home module ${modulePath} must default-export a factory function`);
  }

  const built = await mod.default({
    deployment,
    workspace,
    logger,
    config: appHome,
    lookupUser,
    resolveSlackUserProfile,
    getProfileDefinition,
    getUserPluginSecretByEmail,
    publishSlackHomeError,
  });
  if (!built || typeof built.handleOpened !== "function") {
    throw new Error(`Slack App Home module ${modulePath} must return handleOpened()`);
  }
  return {
    name: built.name || path.basename(modulePath),
    actionPattern: built.actionPattern || /^app_home_/,
    handleOpened: built.handleOpened,
    handleAction: typeof built.handleAction === "function" ? built.handleAction : null,
    allowedProfiles: appHome.allowed_profiles || [],
  };
}
