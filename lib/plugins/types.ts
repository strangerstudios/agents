/**
 * Plugin type definitions for Stranger Agents.
 *
 * A plugin is a directory under plugins/ that default-exports a StrangerAgentsPlugin.
 * Plugins call addFilter/addAction in their register() to hook into the system.
 */

import type { ComponentType } from "react";

/**
 * The main plugin interface. Every plugin must export this as default.
 */
export interface StrangerAgentsPlugin {
  /** Unique plugin identifier (matches directory name) */
  name: string;

  /** Human-readable label shown in settings */
  label: string;

  /** One-line description */
  description?: string;

  /**
   * Called once when the plugin is loaded.
   * addFilter is passed from the host so external plugins don't need
   * to import it (avoids symlink/bundler path resolution issues).
   */
  register(addFilter?: (...args: any[]) => void): void; // eslint-disable-line @typescript-eslint/no-explicit-any
}

// ─── Hook data types ───
// These define the shapes that flow through specific hooks.

/** Sidebar menu item contributed by a plugin */
export type PluginMenuItem = {
  id: string;
  label: string;
  icon: string;
  /** Position in the menu list (lower = higher). Default items use 10, 20, 30... */
  position?: number;
  /** Feature flag (lib/features.ts) that must be on for this to show. */
  feature?: string;
  /** Also show to non-invited team members alongside any capability gate. */
  allowTeam?: boolean;
  /** Rail group. Defaults to "admin" for admin-only items, else "main". */
  group?: "main" | "admin";
};

/** Toolbar item contributed by a plugin for the artifact pane */
export type PluginToolbarItem = {
  id: string;
  /** Key into the component registry */
  component: string;
  /** Where to place in the toolbar */
  placement?: "start" | "end";
  priority?: number;
};

/** View panel contributed by a plugin */
export type PluginView = {
  id: string;
  /** Key into the component registry */
  component: string;
  /** Feature flag (lib/features.ts) that must be on for this to show. */
  feature?: string;
};

/**
 * A view a plugin adds to the workspace panel's View menu (feature
 * `workspace.views`). Register via addFilter("workspace:views", ...). The
 * component gets `{ workspaceId, threadId, refreshNonce }`; refreshNonce bumps
 * when the chat writes files.
 */
export type PluginWorkspaceView = {
  id: string;
  label: string;
  /** One line under the label in the View menu. */
  hint?: string;
  /** Key into the component registry */
  component: string;
  /** Feature flag (lib/features.ts) that must be on for this to show. */
  feature?: string;
  /** Hide from non-admin users. */
  adminOnly?: boolean;
  /** Toolbar placement in the workspace panel; plugin views default to `"overflow"`. */
  tier?: "primary" | "overflow";
};

/**
 * An API route handler contributed by a plugin. Dispatched by the generic
 * catch-all route at app/api/plugins/[plugin]/[[...path]]/route.ts. `segments`
 * is the path after /api/plugins/<plugin>/ (e.g. ["overview"] for
 * /api/plugins/analytics/overview). The dispatcher requires a session or an
 * unscoped API key for every path except `public/...`; handlers under
 * `public/` (webhooks, probes) must authenticate the caller themselves.
 * Plugins register via: addFilter("api:pluginRoutes", (routes) => ({ ...routes, <name>: handler })).
 */
export type PluginApiHandler = (
  request: Request,
  segments: string[],
) => Promise<Response> | Response;

export type PluginApiRoutes = Record<string, PluginApiHandler>;

/**
 * A per-user secret form shown in Settings > General. Each entry lets a user
 * save one encrypted secret, stored as { [field.key]: value } under
 * (userId, plugin, "credentials") in user_plugin_secrets. Only plugins that
 * register a form are accepted by /api/manage/plugin-secrets/<plugin>.
 * Plugins register via:
 *   addFilter("settings:userSecrets", (forms) => [...forms, form])
 */
export type PluginUserSecretForm = {
  /** Plugin id the secret is stored under (lowercase, [a-z0-9_-]) */
  plugin: string;
  /** Section title, e.g. "Example credentials" */
  label: string;
  description?: string;
  /** Optional link to where the user can create the secret */
  helpUrl?: string;
  helpLabel?: string;
  /**
   * Every field is required; values are trimmed and never sent back to the browser.
   * `secret: false` shows a plain text input (a username, say); the value is stored
   * encrypted with the rest either way.
   */
  fields: Array<{ key: string; label: string; secret?: boolean }>;
  /**
   * Server only. Checks values against the service and names the account they
   * belong to. With it, Settings shows "Test connection" and saving refuses values
   * the service rejects. Throw an Error whose message the person can act on.
   */
  test?: (values: Record<string, string>) => Promise<{ account: string }>;
  /**
   * Server only. Sign in with the service (OAuth) instead of typing values; `fields` may then be
   * empty. Core keeps the state and PKCE verifier, checks the callback belongs to the same signed-in
   * person, and saves what `exchange` returns encrypted like any other values.
   */
  connect?: PluginSecretConnect;
  /**
   * Server only. Runs before Remove deletes the saved values, e.g. to revoke a token with the
   * service. A throw doesn't stop the removal; its message is shown as a warning.
   */
  disconnect?: (values: Record<string, string>) => Promise<void>;
  /**
   * The connection is switched off here (its feature flag or admin config is gone), but people
   * who connected earlier must still be able to disconnect. Settings shows the card only to
   * someone with saved values, and only Remove (which runs `disconnect`). `connect`, `test` and
   * `session` are dropped, and typed saves are refused.
   */
  removeOnly?: boolean;
  /**
   * Server only. Lets the person's harness sessions use this connection through the
   * app's loopback proxy (lib/sessions/connection-proxy.ts, flag `sessions.connections`).
   * The pane gets AGENTS_<PLUGIN>_API, a URL ending in a per-pane key; the saved
   * values never enter the pane.
   */
  session?: PluginSessionAccess;
};

/**
 * Admin-configurable setting shown on a connected shared secret card (`settings:sharedSecrets`).
 * Stored encrypted alongside the connection's credentials and passed to `summary` and `check`.
 */
export type PluginSharedSettingDef = {
  key: string;
  label: string;
  description?: string;
  type: "toggle" | "select";
  defaultValue: string;
  options?: Array<{ value: string; label: string; description?: string }>;
};

/**
 * Instance-wide shared credential form shown under Settings > General > Shared connections
 * (`settings:sharedSecrets`). Only admins can connect, save, test, or remove it; paired with
 * a `sessions:proxies` entry (`sharedSecretPlugin`) so opted-in workspaces use it.
 */
export type PluginSharedSecretForm = Omit<PluginUserSecretForm, "session"> & {
  /** Workspace-scoped proxy id (sessions:proxies) backed by this shared connection. */
  proxyId?: string;
  /** Server-only non-secret status summary shown in Settings (e.g. connected channel name/id). */
  summary?: (values: Record<string, string>, settings?: Record<string, string>) => string | null;
  /** Admin-configurable mode/permission settings for this shared connection. */
  settings?: PluginSharedSettingDef[];
};

export type PluginSecretConnect = {
  /** Button text, e.g. "Connect with Google". */
  label: string;
  /** Where to send the person. `values` are the saved ones when reconnecting (to add access). */
  authorizeUrl: (p: { state: string; codeChallenge: string; redirectUri: string; values: Record<string, string> | null }) => string;
  /** The callback's code to the values to save. Throw an Error the person can act on. */
  exchange: (p: { code: string; codeVerifier: string; redirectUri: string; values: Record<string, string> | null }) => Promise<Record<string, string>>;
};

/** A proxied request a session pane sent, for PluginSessionAccess.check. */
export type PluginSessionRequest = {
  method: string;
  /** Path after the plugin id (and after the service name, for a map upstream), validated: no empty, `.`, `..` or encoded segments. */
  path: string;
  /** The service the first path segment picked, for a map upstream. */
  service?: string;
  /** Raw query string, "" or starting with "?". */
  search: string;
  contentType: string | null;
  body: Buffer | null;
  /** The pane owner's saved values, for checks that must ask the service first. */
  values: Record<string, string>;
};

export type PluginSessionAccess = {
  /**
   * https base URL (http only for local hosts) the path is appended to. A map of named
   * services lets one connection reach several APIs: the path's first segment picks the
   * service and the rest is appended to its URL (e.g. one Google login for Docs and YouTube).
   */
  upstream: string | Record<string, string>;
  /** Auth (and any other) headers to add from the saved values; async for tokens that need refreshing. */
  headers: (values: Record<string, string>) => Record<string, string> | Promise<Record<string, string>>;
  /** null lets the request through; a string refuses it with that message (403). */
  check: (request: PluginSessionRequest) => Promise<string | null> | string | null;
  /** Extra request headers to forward besides content-type, accept and user-agent. */
  forwardRequestHeaders?: string[];
  /** Response headers to pass back besides content-type. */
  forwardResponseHeaders?: string[];
  /** Largest request body accepted (default 10 MB). */
  maxBodyBytes?: number;
  /** Upstream header timeout in ms (default 60_000; cleared once response headers arrive so streaming bodies aren't aborted). */
  timeoutMs?: number;
  /**
   * Called with the same request object `check` approved, once the service answered (its HTTP
   * status) or couldn't be reached (502). For audit logs; must not throw or block.
   */
  onResult?: (request: PluginSessionRequest, status: number) => void;
};

/** A proxied request for a workspace-scoped session proxy (`sessions:proxies`). */
export type WorkspaceProxyRequest = {
  method: string;
  /** Path after the proxy id (and after the service name, for a map upstream). */
  path: string;
  service?: string;
  search: string;
  contentType: string | null;
  body: Buffer | null;
  userId: number;
  email: string;
  threadId: string;
  workspaceId: string;
  /** Loaded from `userSecretPlugin` or `sharedSecretPlugin` when configured. */
  values?: Record<string, string>;
  /** Admin-configured settings for `sharedSecretPlugin`, if any. */
  settings?: Record<string, string>;
};

export type WorkspaceProxyCheckResult =
  | string
  | { error: string }
  | { body?: Buffer; search?: string }
  | null;

export type PluginWorkspaceProxy = {
  /** Lowercase slug id (`^[a-z0-9][a-z0-9-]{0,39}$`), exposed as `AGENTS_<ID>_API`. */
  id: string;
  label: string;
  /** Optional personal connection plugin whose saved credentials this proxy uses (e.g. `wordpress-site`). */
  userSecretPlugin?: string;
  /** Optional shared connection plugin (`settings:sharedSecrets`) whose saved credentials this proxy uses (e.g. `youtube`). */
  sharedSecretPlugin?: string;
  upstream: string | Record<string, string>;
  headers: (ctx: { userId: number; email: string; values?: Record<string, string> }) => Record<string, string> | Promise<Record<string, string>>;
  check: (request: WorkspaceProxyRequest) => Promise<WorkspaceProxyCheckResult> | WorkspaceProxyCheckResult;
  forwardRequestHeaders?: string[];
  forwardResponseHeaders?: string[];
  maxBodyBytes?: number;
  timeoutMs?: number;
  onResult?: (request: WorkspaceProxyRequest, status: number) => void;
};

/** Dashboard widget contributed by core or a plugin. */
export type DashboardWidget = {
  id: string;
  title: string;
  description?: string;
  /** Short status text for compact/minimized mode. */
  compactLabel?: string;
  /** Sort order in the dashboard grid. */
  position?: number;
  /** Key into the component registry for custom widget rendering. */
  component?: string;
  /** Key into the component registry for the right-side detail pane. */
  detailComponent?: string;
  /** When set, clicking the widget title navigates the center column to this plugin view instead of opening the detail pane. */
  navigateView?: string;
  adminOnly?: boolean;
  /** Feature flag (lib/features.ts) that must be on for this to show. */
  feature?: string;
};

export type ArtifactPreviewMode = "markdown" | "html" | "plain-text";

export type ArtifactPreviewSpec = {
  mode: ArtifactPreviewMode;
  content: string;
};

// ─── Component registry ───
// Plugins register React components by string key.
// UI code resolves string keys to actual components at render time.

const componentRegistry = new Map<string, ComponentType<any>>(); // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * Register a React component by key.
 * Call this from your plugin's client-side module.
 *
 * @example
 * registerComponent('feeds/View', FeedsView);
 */
export function registerComponent(
  key: string,
  component: ComponentType<any>, // eslint-disable-line @typescript-eslint/no-explicit-any
): void {
  componentRegistry.set(key, component);
}

/**
 * Resolve a component key to its React component.
 * Returns null if not registered.
 */
export function getComponent(
  key: string,
): ComponentType<any> | null { // eslint-disable-line @typescript-eslint/no-explicit-any
  return componentRegistry.get(key) ?? null;
}
