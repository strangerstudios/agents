import { loadDeploymentConfig } from "../config/load-config.js";
import { registerConfigModels } from "../providers/catalog.js";
import { loadToolPlugins, registerPluginMessengers } from "../runtime/tool-plugins.js";
import { loadReviewPassPlugins } from "../runtime/review-passes.js";
import { warnOnTurnBudgets } from "../runtime/turn-budget.js";
import { loadSlackObserverPlugins } from "../platforms/slack/observer-plugins.js";
import { SlackGatewayAdapter } from "../platforms/slack/adapter.js";
import { DiscordGatewayAdapter } from "../platforms/discord/adapter.js";
import { AndroidGatewayAdapter } from "../platforms/android/adapter.js";
import { EmberGatewayAdapter } from "../platforms/ember/adapter.js";
import { XGatewayAdapter } from "../platforms/x/adapter.js";
import { WebchatGatewayAdapter } from "../platforms/webchat/adapter.js";
import { createPlatformControl } from "./platform-control.js";
import { createWalkieFlagWatcher } from "./walkie-flag-watcher.js";
import { ReminderScheduler } from "../services/reminders/scheduler.js";
import { registerFallbackMessenger } from "../services/reminders/messengers.js";

export async function createGatewayApp({ deploymentId, sessionBridge = null }) {
  const deployment = loadDeploymentConfig(deploymentId);
  // Overlay any deployment-defined model catalog additions/overrides before
  // anything resolves a model id.
  registerConfigModels(deployment.models);
  warnOnTurnBudgets(deployment);
  if (!sessionBridge && deployment.live_sessions?.enabled === true) {
    const { createLiveSessionRuntime } = await import('../session-bridge/runtime.mjs');
    sessionBridge = await createLiveSessionRuntime({ deployment });
  } else if (!sessionBridge && deployment.live_sessions?.unavailableNotice) {
    const { createUnavailableSessionRuntime } = await import('../session-bridge/unavailable.mjs');
    sessionBridge = createUnavailableSessionRuntime({ notice: deployment.live_sessions.unavailableNotice });
  }
  // Plugin modules load once at boot; a bad plugin fails the boot loudly
  // instead of silently dropping tools. Factories run per turn in buildTools.
  deployment.__sessionBridge = sessionBridge;
  deployment.__toolPlugins = await loadToolPlugins(deployment);
  if (deployment.__toolPlugins.length) {
    console.log(`[gateway] loaded ${deployment.__toolPlugins.length} tool plugin(s): ${deployment.__toolPlugins.map((p) => p.name).join(", ")}`);
  }
  const pluginMessengers = await registerPluginMessengers(deployment, registerFallbackMessenger);
  if (pluginMessengers.length) {
    console.log(`[gateway] plugin messengers (scheduled delivery fallback): ${pluginMessengers.join(", ")}`);
  }
  deployment.__slackObservers = await loadSlackObserverPlugins(deployment);
  if (deployment.__slackObservers.length) {
    console.log(`[gateway] loaded ${deployment.__slackObservers.length} slack observer(s): ${deployment.__slackObservers.map((p) => p.name).join(", ")}`);
  }
  deployment.__reviewPassPlugins = await loadReviewPassPlugins(deployment);
  if (deployment.__reviewPassPlugins.length) {
    console.log(`[gateway] loaded ${deployment.__reviewPassPlugins.length} review pass plugin(s): ${deployment.__reviewPassPlugins.map((p) => p.id).join(", ")}`);
  }
  const platforms = [];

  if (deployment.platforms?.slack?.enabled) {
    platforms.push(new SlackGatewayAdapter({ deployment, sessionBridge }));
  }

  if (deployment.platforms?.discord?.enabled) {
    platforms.push(new DiscordGatewayAdapter({ deployment }));
  }

  if (deployment.platforms?.android?.enabled) {
    platforms.push(new AndroidGatewayAdapter({ deployment, sessionBridge }));
  }

  let emberAdapter = null;
  if (deployment.platforms?.ember?.enabled) {
    emberAdapter = new EmberGatewayAdapter({ deployment });
    platforms.push(emberAdapter);
  }

  // A webchat block with sites runs its listener; enabled: false only refuses new messages (kill switch).
  if (deployment.platforms?.webchat?.sites) {
    platforms.push(new WebchatGatewayAdapter({ deployment, getEmberClient: () => emberAdapter?.client || null }));
  }

  if (deployment.platforms?.x?.enabled) {
    platforms.push(new XGatewayAdapter({ deployment }));
  }

  // Walkie is managed by the control core, not the platforms array, so it can
  // be toggled at runtime via the disable flag without bouncing Slack/Discord.
  const control = createPlatformControl({ deployment, deploymentId });
  const walkieConfigured = control.walkieConfigured();
  let walkieFlagWatcher = null;

  // One poll loop serves every reminder across platforms; platform clients
  // self-register into the messenger registry when they start.
  const reminderScheduler = deployment.reminders?.enabled !== false && deployment.history?.db_path
    ? new ReminderScheduler({ deployment })
    : null;

  return {
    deployment,
    async start() {
      if (platforms.length === 0 && !walkieConfigured) {
        throw new Error("No enabled platforms in deployment config");
      }
      for (const platform of platforms) {
        await platform.start();
      }
      await sessionBridge?.start?.();
      reminderScheduler?.start();
      // The flag watcher's initial evaluate() drives walkie's boot state
      // (start unless the disable flag is present); await it so a flag-absent
      // boot has walkie up before start() resolves.
      if (walkieConfigured) {
        walkieFlagWatcher = createWalkieFlagWatcher({
          onDesiredChange: (on) => control.setWalkieEnabled(on),
        });
        walkieFlagWatcher.start();
        await control.settled();
      }
    },
    async stop() {
      await sessionBridge?.stop?.();
      reminderScheduler?.stop();
      walkieFlagWatcher?.stop();
      await control.setWalkieEnabled(false);
      // Webchat first: its running turns still post answers through the Ember platform.
      const webchat = platforms.filter((platform) => platform instanceof WebchatGatewayAdapter);
      for (const platform of webchat) await platform.stop?.();
      await Promise.all(platforms.filter((platform) => !webchat.includes(platform)).map((platform) => platform.stop?.()));
    },
  };
}
