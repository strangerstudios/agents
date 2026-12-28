import { execFile } from "child_process";
import { promisify } from "util";
import { tool } from "ai";
import { z } from "zod";
import Database from "better-sqlite3";
import { loadDeploymentConfig } from "../src/config/load-config.js";
import { loadEnv } from "../src/env.js";
import { normalizeSlackWorkspaces } from "../src/platforms/slack/config.js";
import { loadToolPlugins } from "../src/runtime/tool-plugins.js";
import { loadSlackObserverPlugins } from "../src/platforms/slack/observer-plugins.js";
import { normalizeWalkieConfig } from "../src/platforms/walkie/config.js";
import { normalizeDiscordConfig, getSharedDiscordSettings } from "../src/platforms/discord/config.js";
import { normalizeEmberConfig } from "../src/platforms/ember/config.js";
import { normalizeWebchatConfig } from "../src/platforms/webchat/config.js";
import { normalizeXConfig } from "../src/platforms/x/config.js";
import { describeSkillMemory } from "../src/memory/skill-memory.js";

loadEnv();

const deploymentId = process.env.STRANGER_AGENTS_GATEWAY_DEPLOYMENT || "local";
const config = loadDeploymentConfig(deploymentId);

const slack = config.platforms?.slack;
if (slack?.enabled) {
  const workspaces = normalizeSlackWorkspaces(slack);
  console.log(`deployment=${deploymentId}`);
  console.log(`slack.enabled=true`);
  console.log(`slack.workspaces.count=${workspaces.length}`);
  for (const ws of workspaces) {
    console.log(`  - id=${ws.id} bot_token=${ws.bot_token ? "present" : "missing"} app_token=${ws.app_token ? "present" : "missing"}`);
  }
}

const walkie = config.platforms?.walkie;
if (walkie?.enabled) {
  const normalized = normalizeWalkieConfig(walkie, { warn: () => {} });
  const declared = Array.isArray(walkie.channels) ? walkie.channels.filter((c) => c?.enabled !== false) : [];
  console.log(`walkie.enabled=true`);
  console.log(`walkie.bin=${normalized?.bin || "walkie"}`);
  console.log(`walkie.workspace_id=${normalized?.workspaceId || "walkie-p2p"}`);
  console.log(`walkie.thread_idle_ms=${normalized?.threadIdleMs ?? 1800000}`);
  console.log(`walkie.channels.usable=${normalized?.channels.length || 0}/${declared.length}`);
  for (const c of declared) {
    const present = c.secret_env && process.env[c.secret_env];
    console.log(`  - id=${c.id} kind=${c.kind || "peer"} peer=${c.peer || "-"} secret=${present ? "present" : "missing"} (${c.secret_env || "no secret_env"})`);
  }
}

const discord = config.platforms?.discord;
if (discord?.enabled) {
  const { botToken, adminId, botWhitelist, guildAllowlist } = normalizeDiscordConfig(discord);
  const settings = getSharedDiscordSettings(discord);
  console.log(`discord.enabled=true`);
  console.log(`discord.bot_token=${botToken ? "present" : "missing"}`);
  console.log(`discord.admin_id=${adminId ? "present" : "missing"}`);
  console.log(`discord.bot_whitelist.count=${botWhitelist.length}`);
  console.log(`discord.guild_allowlist.count=${guildAllowlist.length}`);
  console.log(`discord.auto_thread_on_mention=${settings.auto_thread_on_mention}`);
}

const ember = config.platforms?.ember;
if (ember?.enabled) {
  const settings = normalizeEmberConfig(ember, { logger: { warn: () => {} }, deployment: config });
  console.log(`ember.enabled=true`);
  console.log(`ember.usable=${settings ? "yes" : "no (needs an https origin and a >=16 char URL-safe webhook secret)"}`);
  if (settings) console.log(`ember.listen=${settings.host}:${settings.port} ember.workspace=${settings.workspace}`);
}

const webchat = config.platforms?.webchat;
if (webchat?.sites) {
  const { settings, errors } = normalizeWebchatConfig(webchat, { deployment: config });
  console.log(`webchat.enabled=${webchat.enabled === true}${webchat.enabled === true ? "" : " (kill switch: new messages get 503)"}`);
  console.log(`webchat.usable=${settings ? "yes" : "no"}`);
  if (settings) {
    console.log(`webchat.listen=${settings.host}:${settings.port} webchat.sites=${[...settings.sites.keys()].join(",")} webchat.ember_room=${settings.ember.roomId || "-"} webchat.search=${settings.search ? "yes" : "no"}`);
    if (settings.ember.roomId && !config.platforms?.ember?.enabled) console.log("webchat.warning=platforms.ember is not enabled; chats won't be mirrored");
    for (const site of settings.sites.values()) {
      if (site.origins) console.log(`webchat.sites.${site.id}.origins=${[...site.origins].join(",") || "-"}${site.adminOrigins.size ? ` admin_origins=${[...site.adminOrigins].join(",")}` : ""}`);
      else console.log(`webchat.warning=sites.${site.id}.origins is unset; visitor page URLs post as plain text and staff.edit_url is trusted from the site`);
    }
  }
  for (const error of errors) console.log(`webchat.problem=${error}`);
}

const xPlatform = config.platforms?.x;
if (xPlatform?.enabled) {
  const settings = normalizeXConfig(xPlatform, { logger: { warn: () => {} } });
  console.log(`x.enabled=true`);
  console.log(`x.usable=${settings ? "yes" : "no (needs OAuth 2.0 client_id + token_file/refresh_token, OAuth 1.0a keys, or bearer_token)"}`);
  if (settings) {
    console.log(
      `x.auth_mode=${settings.auth.mode} x.access_mode=${settings.accessMode} x.dms_enabled=${settings.dms.enabled} x.dm_access_mode=${settings.dms.accessMode} x.workspace=${settings.workspace}`,
    );
  }
}

console.log(`history.db_path=${config.history?.db_path || "missing"}`);

console.log(`automem=${process.env.AUTOMEM_API_KEY ? "present" : "missing"}`);
for (const line of describeSkillMemory(config)) console.log(line);

// Tool plugins: load the modules (throws on a missing dir or bad export) and
// run each factory once with a stub turn so a broken plugin fails here, not
// on the first live message.
const plugins = await loadToolPlugins(config);
console.log(`tool_plugins.count=${plugins.length}`);
if (plugins.length) {
  const stubApi = {
    tool,
    z,
    context: { platform: "check", workspace: "check" },
    profile: {},
    deployment: config,
    acl: {},
    execFileAsync: promisify(execFile),
    Database,
    checkUrlGuard: () => null,
  };
  for (const plugin of plugins) {
    const built = plugin.factory(stubApi) || {};
    console.log(`  - ${plugin.name}: ${Object.keys(built).join(", ")}`);
  }
}

// Slack observers: load the modules (throws on a missing dir or bad export).
const observers = await loadSlackObserverPlugins(config);
console.log(`slack_observers.count=${observers.length}`);
for (const observer of observers) {
  console.log(`  - ${observer.name}`);
}

console.log(`anthropic=${process.env.ANTHROPIC_API_KEY ? "present" : "missing"}`);
console.log(`openai_compatible_base=${process.env.OPENAI_COMPATIBLE_BASE_URL ? "present" : "missing"}`);
console.log(`openai_compatible_key=${process.env.OPENAI_COMPATIBLE_API_KEY ? "present" : "missing"}`);
console.log(`google=${process.env.GOOGLE_AI_API_KEY ? "present" : "missing"}`);
