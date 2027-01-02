/**
 * Feature flags — install-wide switches for beta, experimental, and deprecated features.
 *
 * Core declares its features below; plugins add theirs through the
 * "features:list" filter. Admins flip them in Settings → Features, stored in
 * the feature_flags table, so a change applies without a restart.
 *
 * Effective state, first match wins:
 *   1. an admin's choice (feature_flags.enabled)
 *   2. STRANGER_AGENTS_FEATURES env ("feeds.weekly_digest,-chat.verification")
 *   3. the declared default (stable on, beta/experimental/deprecated off), or on when the
 *      install was already using the feature the first time this code saw it
 *      (grandfathered, so adding a flag never silently switches off live use)
 * A child feature is only on when its parent is.
 *
 * See docs/features.md.
 */

import "@/lib/plugins/registry";
import { applyFilters } from "@/lib/plugins/hooks";
import { getDb } from "@/lib/db";
import { getSchedulerJobTypes } from "@/lib/scheduler/registry";
import { parseFeatureEnv, resolveFeatureStates, type FeatureMeta, type FeatureState } from "@/lib/feature-resolve";

export type FeatureDef = FeatureMeta & {
  /** Grandfathering check run once, when the install first sees this feature.
   *  Scheduler job types with a matching `feature` are checked automatically. */
  inUse?: () => boolean;
};

export const CORE_FEATURES: FeatureDef[] = [
  {
    id: "workspace.project_focus",
    parent: "workspace.views",
    label: "Files follows the chat's project",
    description: "Focus Files on project folders this chat writes into through file tools or its own Claude Code, pi, or Codex session log. Admins configure project roots in workspace settings; Show all files restores the full tree.",
    stage: "experimental",
  },
  {
    id: "browser.extension",
    parent: "browser",
    label: "My Chrome (extension)",
    description: "Share a tab from your own Chrome, Edge, or Brave into the Browser view with the Stranger Agents extension (extensions/my-chrome), so you and the agent can use your real logins on sites that block server browsers. Only tabs you share are reachable, and the agent acts as you there. See docs/browser.md.",
    stage: "experimental",
  },
  {
    id: "browser",
    parent: "workspace.views",
    label: "Shared browser",
    description: "A Browser view in the workspace panel: a real Chromium on this server, streamed to the page, that the user and the agent drive together. Each user gets their own persistent profile, so logins stick. Non-admin profiles can't reach loopback, private, or tailnet addresses. Needs workspace.views and Playwright's Chromium installed for the service user (npm run browser:install); see docs/browser.md for sandbox setup.",
    stage: "experimental",
  },
  {
    id: "workspace.views",
    label: "Workspace views",
    description: "The workspace panel holds a stack of views (Changed, Files, Artifacts, Terminal, plus plugin views) added from a View menu, each collapsible and maximizable, remembered per chat in this browser. Off: one view at a time with the Changed / All files toggle.",
    stage: "experimental",
  },
  {
    id: "artifacts.published_links",
    label: "Published artifacts in chats",
    description: "Published artifacts can be linked to a chat or harness session and show up live in its Artifacts view, reloading when the bundle is updated. Publishing or updating from a chat links it automatically, including from agents-cli inside a session's terminal; \"+ Link published\" in the Artifacts view links any bundle by hand.",
    stage: "beta",
  },
  {
    id: "sessions",
    label: "Harness sessions",
    description: "Admins can run Claude Code, Codex, or pi in a workspace from the web UI. Each session is a herdr pane on this server, shown as a chat. Needs herdr and the harness CLIs installed and logged in for the service user; see docs/sessions.md.",
    stage: "experimental",
  },
  {
    id: "sessions.claude_account",
    label: "Personal Claude logins",
    description: "Each person connects their own Claude subscription under Settings → General (the app runs `claude setup-token` for them, or they paste a token). Their Claude Code sessions then run on that login instead of the server's. Needs the claude CLI on the service user's PATH (or CLAUDE_BIN) and STRANGER_AGENTS_SECRET_KEY.",
    stage: "experimental",
    parent: "sessions",
  },
  {
    id: "sessions.sender_names",
    label: "Name the sender of each message",
    description: "Every message sent to a session from the web starts with \"[From <name>]\" (the sender's name in this app), so the agent knows who is writing even when the server's Claude login belongs to someone else or several people share a chat. Claude Code sessions also get a launch note explaining the tag. The chat view hides the tag.",
    stage: "beta",
    parent: "sessions",
  },
  {
    id: "sessions.github_grants",
    label: "Lend GitHub to sessions",
    description: "Each person saves a GitHub token under Settings → General (encrypted, never shown again). In a session they lend GitHub for a short window; the session's git and GitHub API calls go through the app, which adds the token, so the agent never sees it. Commits are authored by the person who started the session. Needs STRANGER_AGENTS_SECRET_KEY; lending only on local herdr servers with their own unix user (runAs).",
    stage: "experimental",
    parent: "sessions",
  },
  {
    id: "sessions.connections",
    label: "Personal connections in sessions",
    description: "Connections a plugin offers to sessions (a WordPress site, say) reach the panes a person starts from the browser as AGENTS_<NAME>_API. Calls go through the app, which adds that person's own saved credentials, so the agent never sees them; each plugin limits what passes (WordPress: drafts only). Not for sessions started with an API key. Needs STRANGER_AGENTS_SECRET_KEY; only on local herdr servers with their own unix user (runAs).",
    stage: "experimental",
    parent: "sessions",
  },
  {
    id: "orchestrator",
    label: "Orchestrator chats",
    description: "Workspaces marked as Orchestrator (Workspace Settings → Run) auto-pin new chats, open a Decisions view for 1-3-1 decisions, support managed worker chats with /done and archive wrap-up, show decision and worker badges on pinned chats, and inject a launch briefing with the chat's thread id and the local API. Off: those workspaces act like plain ones and /api/orchestrator/* answers 404; saved decisions and worker links are kept. See docs/orchestrator.md.",
    stage: "experimental",
  },
  {
    // A child of `sessions`, not of `orchestrator`: it turns on none of the orchestrator's other parts and needs no orchestrator workspace.
    id: "orchestrator.session_decisions",
    parent: "sessions",
    label: "Decision cards in agent chats",
    description: "Claude Code, Antigravity, Codex, and pi chats started from the app get a short briefing on filing decision cards, and their decision blocks show as cards in that chat's Decisions view, count in the inbox, and reach the phone. Answering a card sends the choice into the session. Replies that ask the user to make a call without a card get one nudge (Claude Code panes also get the Stop hook check). No auto-pins or workers. Built-in Chat and Shell are unchanged; managed workers still report to their orchestrator. Panes pick up changes when they start. See docs/orchestrator.md.",
    stage: "experimental",
  },
  {
    id: "notifications.push",
    label: "Notifications when the app is closed",
    description: "Web Push: a device that turns on Notifications also gets them with the app closed, for a new decision card or a chat that needs you, and the push updates the app icon badge. Needs STRANGER_AGENTS_VAPID_PUBLIC_KEY, STRANGER_AGENTS_VAPID_PRIVATE_KEY, and STRANGER_AGENTS_VAPID_SUBJECT; without them this does nothing. See docs/notifications.md.",
    stage: "experimental",
  },
  {
    id: "chat.verification",
    label: "Reply verification",
    description: "A reviewer model checks replies that make testable claims and revises them once when it finds problems. Users opt in under Settings → General.",
    stage: "beta",
    inUse: () => !!getDb().prepare("SELECT 1 FROM users WHERE verification_pass = 1 LIMIT 1").get(),
  },
  {
    id: "chat.html_replies",
    label: "HTML replies",
    description: "Lets users pick HTML or auto message formats, so agents can answer with rendered HTML instead of markdown.",
    stage: "beta",
    inUse: () => !!getDb().prepare("SELECT 1 FROM users WHERE message_format IS NOT NULL AND message_format != 'markdown' LIMIT 1").get(),
  },
  {
    id: "chat.inline_html",
    label: "Inline HTML snippets",
    description: "Renders fenced html-inline / html-snippet blocks and workspace .html embeds inline in chat inside a sandboxed no-JS iframe (sandbox=\"\" + default-src 'none' CSP). Off falls back to plain code blocks and clickable workspace file links; inline workspace images stay enabled.",
    stage: "experimental",
  },
  {
    // No inUse grandfathering on purpose: existing installs start with it hidden too.
    id: "skills.ui",
    label: "Skills in the app",
    description: "Shows the Skills view (browse, apply, and for admins edit skills), its rail item and mobile tab, the inbox's \"Try a skill\" button, and saving a skill artifact back to its skill. Off, people just talk to the agent: skills still load on the server from their files (by trigger, from a workspace, from Slack's !skill and from crons), and admins edit skill files in Files.",
    stage: "deprecated",
  },
  {
    id: "chat.dictation",
    label: "Voice dictation",
    description: "A mic button in the chat and session composers streams live speech directly into the message box (with local WAV fallback). Audio streams to OpenAI for transcription and isn't stored. Needs OPENAI_API_KEY; OPENAI_TRANSCRIBE_MODEL overrides the batch fallback model (default gpt-transcribe). Browsers only offer the mic over https or localhost.",
    stage: "beta",
  },
  {
    id: "chat.screen_record",
    label: "Screen recording",
    description: "The composer's attach menu gets \"Quick screen recording\" and \"HQ screen recording\": record the screen or a window with your voice, attached to the chat on screen when you stop (recording carries on across chat switches). Quick recordings are shrunk on the server (720p, 5 fps) and their video is removed after RECORDING_RETENTION_DAYS (default 30, 0 keeps them; set per recording when it's uploaded; the transcript stays); HQ recordings (up to 1440p, 30 fps, 1 GB) are kept as recorded and also saved to your computer. Recordings upload in 16 MB chunks. Video attachments get a timestamped transcript in the background (OpenAI, needs OPENAI_API_KEY) that the agent reads with the message, and chat agents get watch_video (Gemini watches the video; needs GOOGLE_AI_API_KEY or GEMINI_API_KEY) and video_stills (frames at chosen times). The server needs ffmpeg and ffprobe: video uploads are checked with them and refused without them. Only the first hour of a recording is transcribed. Desktop browsers only.",
    stage: "beta",
  },
  {
    id: "chat.voice",
    label: "Voice mode",
    description: "An inline voice chat button in the composer opens a live talking orb right above the input box, records turns automatically, and speaks replies back through Gemini TTS by default (GEMINI_API_KEY or GOOGLE_AI_API_KEY, VOICE_TTS_MODEL, VOICE_TTS_VOICE) or a configurable xAI /v1/tts or OpenAI-compatible TTS endpoint (VOICE_TTS_BASE_URL, VOICE_TTS_API_KEY). Uses /api/transcribe for speech-to-text. Browsers only offer the mic over https or localhost.",
    stage: "beta",
  },
  {
    id: "projects",
    label: "Projects",
    description: "Chat folders in the inbox: the Projects view, the project line on a new chat, inbox and header project pickers, and Move to project. Off hides every project control; existing projects and the chats filed under them stay in the database and come back when this is turned on.",
    stage: "stable",
  },
  {
    id: "chat.team_read",
    label: "Team can read each other's chats",
    description: "Any signed-in member (not invited outside collaborators) can open another member's chat by its link, read-only: prompts, replies, tool output, attachments, and chat artifacts, with no composer, steering, or terminal. Other people's chats never appear in anyone's sidebar, inbox, or search. Admins' chats start private and members' chats start readable; the owner or an admin can mark any chat private or open it, and that choice sticks. Chats in admin-only workspaces stay admin-only. Turning this off closes every such view, live streams included, on its next check.",
    stage: "beta",
  },
  {
    id: "chat.smart_titles",
    label: "Smart titles",
    description: "After a chat's first prompt, the chat classifier gives it a short title that stands apart from the user's recent chats, and a classifier checks whether it belongs in another project and offers to move it. Projects get an optional one-line description that feeds the check. Needs a classifier model in models.json.",
    stage: "beta",
  },
  {
    id: "dashboard.usage_spend",
    label: "Provider usage & spend dashboard",
    description: "Admins see live subscription quota meters (Claude, Codex, Google/Antigravity, Grok, Kimi), daily/MTD/projected cost charts, and billing configuration. Members see their own connected Claude account, percentage meters or relative pace for admin-enabled shared pools (without dollar amounts), and their own in-app chat activity.",
    stage: "beta",
  },
  {
    id: "jobs",
    label: "Background jobs",
    description: "Agents can queue long-running work (agent tasks, plugin job types such as video) that a worker runs and posts back to the chat. Needs an agents-worker for anything that isn't in-process; see docs/jobs.md.",
    stage: "experimental",
    inUse: () => !!getDb().prepare("SELECT 1 FROM runs LIMIT 1").get(),
  },
];

let defsCache: FeatureDef[] | null = null;
let seeded = false;

export function getFeatureDefs(): FeatureDef[] {
  if (!defsCache) defsCache = applyFilters<FeatureDef[]>("features:list", [...CORE_FEATURES]);
  return defsCache;
}

/** Record every feature the first time it's seen, grandfathering live use. */
function seedFeatureRows(defs: FeatureDef[]) {
  if (seeded) return;
  seeded = true;
  const db = getDb();
  const known = new Set(
    (db.prepare("SELECT id FROM feature_flags").all() as Array<{ id: string }>).map((r) => r.id),
  );
  const fresh = defs.filter((d) => !known.has(d.id));
  if (fresh.length === 0) return;

  const usedJobTypes = new Set(
    (db.prepare("SELECT DISTINCT job_type FROM scheduled_jobs WHERE enabled = 1").all() as Array<{ job_type: string }>)
      .map((r) => r.job_type),
  );
  const featuresWithJobs = new Set<string>();
  for (const type of getSchedulerJobTypes().values()) {
    if (type.feature && usedJobTypes.has(type.id)) featuresWithJobs.add(type.feature);
  }

  const insert = db.prepare(
    "INSERT OR IGNORE INTO feature_flags (id, enabled, grandfathered) VALUES (?, NULL, ?)",
  );
  for (const def of fresh) {
    let inUse = featuresWithJobs.has(def.id);
    if (!inUse && def.inUse) {
      try { inUse = def.inUse(); } catch { inUse = false; }
    }
    insert.run(def.id, inUse ? 1 : 0);
  }
}

export function getFeatureStates(): FeatureState[] {
  const defs = getFeatureDefs();
  seedFeatureRows(defs);
  const rows = new Map(
    (getDb().prepare("SELECT id, enabled, grandfathered FROM feature_flags").all() as Array<{ id: string; enabled: number | null; grandfathered: number }>)
      .map((r) => [r.id, r]),
  );
  return resolveFeatureStates(defs, rows, parseFeatureEnv(process.env.STRANGER_AGENTS_FEATURES));
}

/** True when the feature and all its parents are on. Unknown ids are off. */
export function isFeatureEnabled(id: string): boolean {
  return getFeatureStates().find((f) => f.id === id)?.enabled ?? false;
}

/** Set (true/false) or clear (null) an admin override. */
export function setFeatureOverride(id: string, enabled: boolean | null, updatedBy: string): boolean {
  if (!getFeatureDefs().some((d) => d.id === id)) return false;
  getFeatureStates();
  getDb()
    .prepare("UPDATE feature_flags SET enabled = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
    .run(enabled == null ? null : enabled ? 1 : 0, updatedBy, id);
  return true;
}
