/**
 * Tool group system for Stranger Agents.
 *
 * Tools are organized into logical groups.
 * Profiles define which groups a user gets.
 *
 * The `memory` group is admin-only (only present in the `admin` profile) and
 * is built per-request via `createMemoryTools({ agentSlug })` so recall/store
 * are scoped to the currently-selected agent.
 */

import { createMemoryTools } from "./memory";
import { fileTools, createFileTools } from "./files";
import { shellTools, createShellTools } from "./shell";
import type { DbWorkspace } from "@/lib/workspaces";
import { webTools } from "./web";
import { messageTools } from "./messages";
import { crierTools } from "./crier";
import { metaTools } from "./meta";
import { createArtifactTools } from "./artifact";
import { createPublishedArtifactTools } from "./published-artifacts";
import { createDelegateTools } from "./delegate";
import type { ActivitySink } from "@/lib/stream/activity-sink";
import { createJobTools } from "./jobs";
import { grantedJobPatterns } from "@/lib/jobs/define";
import { jobsEnabled } from "@/lib/jobs/enabled";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ToolMap = Record<string, any>;

/** Static tool groups — unchanged across requests. */
const staticToolGroups: Record<string, ToolMap> = {
  files: fileTools,
  shell: shellTools,
  web: webTools,
  messages: messageTools,
  crier: crierTools,
  meta: metaTools,
};

/** Per-request tool groups that need live context (active agent, user, etc.). */
function buildDynamicGroup(
  groupName: string,
  ctx: ToolResolveContext,
): ToolMap | null {
  if (groupName === "memory") {
    return createMemoryTools({ agentSlug: ctx.agentSlug }) as ToolMap;
  }
  // Workspace sessions re-root file + shell tools to the workspace dir.
  if (groupName === "files" && ctx.workspace) {
    return createFileTools({ workspace: ctx.workspace, threadId: ctx.threadId, user: ctx.user }) as ToolMap;
  }
  if (groupName === "shell" && ctx.workspace) {
    return createShellTools({ workspace: ctx.workspace }) as ToolMap;
  }
  if (groupName === "artifact") {
    return createArtifactTools({ threadId: ctx.threadId, workspace: ctx.workspace }) as ToolMap;
  }
  if (groupName === "published-artifacts") {
    return createPublishedArtifactTools({
      threadId: ctx.threadId,
      user: ctx.user,
    }) as ToolMap;
  }
  // Delegate workers inherit the orchestrator's agent/thread/workspace context
  // so their restricted tools resolve the same way the orchestrator's do.
  if (groupName === "delegate") {
    return createDelegateTools(ctx) as ToolMap;
  }
  if (groupName === "jobs") {
    return jobsEnabled() ? (createJobTools(ctx) as ToolMap) : {};
  }
  return null;
}

// --- Profile Definitions ---

export type ProfileName =
  | "admin"
  | "chat"
  | "team"
  | "team-plus"
  | "owner"
  | "trusted-dev"
  | "guest";

type ProfileDef = {
  description: string;
  groups: string[];
  features: {
    maxToolLoops: number;
    maxTokens: number;
  };
};

/**
 * Memory is intentionally admin-only: it exposes agent-scoped persistent
 * storage and should not leak to non-admin chats. Non-admin profiles get
 * the same conversational tools without memory.
 */
const profiles: Record<ProfileName, ProfileDef> = {
  admin: {
    description: "Full admin access — all tool groups",
    groups: [
      "memory", "files", "shell", "web", "crier",
      "messages", "meta", "artifact",
      "published-artifacts", "delegate", "jobs",
    ],
    features: { maxToolLoops: 30, maxTokens: 24000 },
  },
  chat: {
    description: "Conversation with basic tools",
    groups: ["web", "crier", "messages", "meta", "artifact", "published-artifacts"],
    features: { maxToolLoops: 10, maxTokens: 8192 },
  },
  team: {
    description: "Team member — docs, repos, messages, artifacts",
    groups: [
      "web", "crier", "messages",
      "meta", "artifact", "published-artifacts",
    ],
    features: { maxToolLoops: 20, maxTokens: 20000 },
  },
  "team-plus": {
    description: "Lead — enhanced access",
    groups: [
      "web", "crier", "messages",
      "meta", "artifact", "published-artifacts",
    ],
    features: { maxToolLoops: 25, maxTokens: 24000 },
  },
  owner: {
    description: "Business owner — most tools minus shell/files",
    groups: [
      "web", "crier", "messages",
      "meta", "artifact", "published-artifacts",
    ],
    features: { maxToolLoops: 25, maxTokens: 24000 },
  },
  "trusted-dev": {
    description: "Trusted external developer — read-only code access",
    groups: ["web", "crier", "meta"],
    features: { maxToolLoops: 15, maxTokens: 12000 },
  },
  guest: {
    description: "Guest — web and basic tools only",
    groups: ["web", "crier", "meta"],
    features: { maxToolLoops: 6, maxTokens: 8192 },
  },
};

// --- Public API ---

export type ToolResolveContext = {
  /** Active agent folder id. */
  agentSlug?: string | null;
  /** Active thread id for artifact-aware tools. */
  threadId?: string | null;
  /** Active chat user (for tools that gate on role/email). */
  user?: { userId?: number; email: string; role: string; capabilities?: string[] } | null;
  /** Disk-backed session workspace — re-roots file/shell tools when set. */
  workspace?: DbWorkspace | null;
  /** Live activity feed for the current turn (delegate workers stream their tool calls here). */
  activity?: ActivitySink | null;
};

export function getProfile(name: ProfileName): ProfileDef {
  // Fall back to 'chat' (minimum-privilege functional profile) for unknown
  // profile names. This fails closed — previously unknown names silently
  // received the admin profile, which could escalate privileges when a
  // plugin-contributed profile was referenced but not yet registered.
  return profiles[name] || profiles.chat;
}

/**
 * Build a flat tool object from an explicit list of group names.
 * Used directly by the delegate worker executor, which grants a subagent only
 * the groups its profile declares (and never the `delegate` group — depth = 1).
 */
export function getToolsForGroups(
  groups: string[],
  ctx: ToolResolveContext = {},
): ToolMap {
  const tools: ToolMap = {};
  for (const groupName of groups) {
    const dynamic = buildDynamicGroup(groupName, ctx);
    if (dynamic) {
      Object.assign(tools, dynamic);
      continue;
    }
    const staticGroup = staticToolGroups[groupName];
    if (staticGroup) Object.assign(tools, staticGroup);
  }
  return tools;
}

/**
 * Get all tools for a given profile.
 * Returns a flat object of tool definitions suitable for passing to streamText().
 */
export function getToolsForProfile(
  profileName: ProfileName,
  ctx: ToolResolveContext = {},
): ToolMap {
  const groups = [...getProfile(profileName).groups];
  // Jobs follow the user, not the profile: admins, and members granted a
  // `jobs:<pattern>` capability (per-type access is enforced at enqueue).
  if (jobsEnabled() && !groups.includes("jobs") && ctx.user && (ctx.user.role === "admin" || grantedJobPatterns(ctx.user.capabilities ?? []).length > 0)) {
    groups.push("jobs");
  }
  return getToolsForGroups(groups, ctx);
}

export function getCurrentProfile(): ProfileName {
  return "chat";
}

export function getAppTools(
  profile?: ProfileName,
  ctx: ToolResolveContext = {},
): ToolMap {
  return getToolsForProfile(profile || getCurrentProfile(), ctx);
}

export function getProfileFeatures(profile?: ProfileName): ProfileDef["features"] {
  return getProfile(profile || getCurrentProfile()).features;
}
