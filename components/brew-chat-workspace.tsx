"use client";

import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useBranding } from "./branding-provider";
import { resolveDefaultScheme, resolveDefaultTheme } from "@/config/branding";
import { DecisionCardsChatContext, MarkdownContent, WorkspaceFileLinksContext, type WorkspaceFileLinksContextValue } from "./markdown-content";
import { normalizeWorkspaceRootPath } from "@/lib/workspace-file-links";
import { HtmlContent, looksLikeHtmlFragment } from "./html-content";
import { ArtifactPane, type PendingDiff } from "./artifact-pane";
import { Icons } from "./nav/icons";
import { Rail, AccountMenuItem, RAIL_WIDTH_ICONS, RAIL_WIDTH_LABELED, type RailItem } from "./nav/rail";
import { InboxColumn } from "./nav/inbox-column";
import { EndSessionDialog } from "./nav/end-session-dialog";
import { copyChatLink } from "./nav/copy-chat-link";
import { clearNewChatStash, decodeNavHash, decodeNewChatHash, encodeNavHash, pendingNewChatHash, type NavState, type NewChatLink } from "@/lib/nav-hash";
import { AgentAvatar } from "./nav/agent-avatar";
import { CommandPalette, ShortcutsSheet, type Command } from "./nav/command-palette";
import { MobileTabs, MOBILE_TABS_HEIGHT } from "./nav/mobile-tabs";
import { isTextInputElement, shouldDefaultInboxOnMobile, shouldShowMobileTabs } from "@/lib/mobile-nav";
import { UpdateBanner } from "./nav/update-banner";
import { useAppUpdate } from "./nav/use-app-update";
import { useInbox, type InboxStateRow } from "./nav/use-inbox";
import { useReplyNotifier } from "./nav/reply-notifier";
import { appBadgeSupported, isInstalledApp, useAppBadge } from "./nav/app-badge";
import { shouldKeepArtifactInApp, shouldOpenArtifactInSameTab } from "@/lib/artifact-nav";
import { dropPushSubscription, reportPresence, useWebPush } from "./nav/web-push";
import { fetchThread, forgetThread, getCachedThread, prefetchThread, wasDenied, type ThreadPayload } from "./nav/thread-cache";
import { forgetSession, prefetchSession, setSessionCacheUser } from "@/lib/session-cache";
import { setDecisionsCacheUser } from "@/lib/decisions-cache";
import { shouldAttachChatTurn } from "@/lib/chat-turn-attach";
import { ThreadSkeleton } from "./nav/thread-skeleton";
import { SessionView, type SessionVoiceActions, type SessionVoiceSnapshot } from "./sessions/session-view";
import { RunInfoBar, type HarnessDef, type RunChoice } from "./sessions/run-with";
import { ClaudeAccountCard } from "./claude-account-card";
import { ResumePicker, type ResumeResult } from "./sessions/resume-picker";
import { HARNESS_LABEL, type SessionInfo } from "./sessions/session-view";
import { startLabel, usualStarts, type StartPair, type StartWorkspace } from "@/lib/new-chat-starts";
import { CHAT_HARNESS, LIMITED_CHAT_WORKSPACE, type WorkspaceHarness, defaultHarnessId, workspaceAcceptsAgent, workspaceHarnesses, workspaceIsOrchestrator, workspaceRunsHarness } from "@/lib/sessions/workspace-config";
import { shouldClearPendingStart } from "@/lib/sessions/pending-sends";
import { attentionChange, buildSections, chipCounts, followedTitles, INBOX_OLDER_FIRST, INBOX_OLDER_PAGE, nextHold, olderView, parseStamp, trackSections, waitingCount, waitsOnYou, type InboxFilter, type InboxHold, type InboxItem, type InboxPointer, type SectionMemo } from "@/lib/inbox-state";
import { ProjectsBrowser } from "./projects-browser";
import { SettingsPanel } from "./settings-panel";
import { DebugPanel } from "./debug-panel";
import { SkillsBrowser, SkillEditor } from "./skills-browser";
import { PublishedArtifactsBrowser } from "./published-artifacts-browser";
import { AppsBrowser } from "./apps-browser";
import { ContextFileEditor } from "./context-panel";
import { WorkspacePane, WorkspaceTerminal, WorkspacesView } from "./workspace-pane";
import { BrowserView } from "./workspace/browser-view";
import { browserProfileFor } from "@/lib/browser/profile";
import { WORKSPACE_PANE_FULLSCREEN, WorkspaceFullscreenIcon, WorkspacePanel, WorkspaceViewMenu, closeView, normalizeLayout, openView, resolveFullscreenView, shouldIgnoreFullscreenEscape, useWorkspaceLayoutStore, type WorkspaceViewSpec } from "./workspace/workspace-panel";
import { VoiceDebugPanel } from "./workspace/voice-debug-panel";
import { DecisionsPanel, type DecisionFocusTarget } from "./orchestrator/decisions-panel";
import { FOCUS_DECISION_EVENT } from "./orchestrator/decision-chip";
import { WorkspaceChanges } from "./workspace-changes";
import { useProjectFocus } from "./workspace/use-project-focus";
import { projectFocusViewOpen, workspaceViewsVisible } from "@/lib/project-focus-view";
import { AgentsView } from "./agents-view";
import { AdminDashboard, AdminDashboardDetail, type AdminDashboardData } from "./admin-dashboard";
import { UsageFullScreenView, type UsageApiPayload } from "./admin-usage-widget";
import { MemberUsageView } from "./member-usage-view";
import type { MemberUsageSnapshot } from "@/lib/member-usage";
import { computeMemberUsageAlert, computeUsageAlert, type UsageAlert } from "@/lib/usage-alerts";
import { staticModels, type ChatModel, type ReasoningLevel } from "@/lib/models";
import { CLEAR_MARKER } from "@/lib/clear-marker";
import { collapsePaste, expandPastes } from "@/lib/paste-chips";
import {
  getArtifactsForThread,
  upsertArtifact,
  loadArtifacts,
  saveArtifacts,
  deleteArtifactsForThread,
  deleteArtifactById,
  saveUserVersion,
  isAudioPath,
  isImagePath,
  isBinaryArtifactPath,
  shouldReadWorkspaceArtifactText,
  type Artifact,
} from "@/lib/artifacts";
import { setStorageUser, userGet, userSet } from "@/lib/user-storage";
import { applyBlurOlderRecent, readBlurOlderRecent } from "@/lib/display-settings";
import { loadDraft, loadDraftPastes, saveDraft, clearDraft, draftThreadIds, sessionDraftKey } from "@/lib/composer-drafts";
import { withDecisionReply } from "@/lib/decision-reply";
import { beginSend, discardUnsent, sendFailed, sendSucceeded } from "@/lib/unsent-messages";
import { afterFailedSend } from "@/lib/send-recovery";
import { UnsentMessages } from "./sessions/unsent-messages";
import { MAX_SESSION_MESSAGE_CHARS, tooLongText } from "@/lib/sessions/limits.js";
import { boundedSerialize } from "@/lib/bounded-serialize";
import { sanitizeArtifact } from "@/lib/artifact-sanitize";
import { carryWorkspaceVersions, mapWorkspaceVersions, type WorkspaceVersionPayload } from "@/lib/workspace-artifact-versions";
import { isActivityDataPart, type ActivityEvent } from "@/lib/stream/events";
import { ackPersistedMessages, getPersistedHashes, persistMessagesToDb, slimMessagesForSend } from "@/lib/chat-history-stubs";
import { ChatActivity } from "./chat-activity";
import { JobCards, JobsProvider } from "./jobs/job-cards";
import { ACTIVITY_LEVEL_KEY, DEFAULT_ACTIVITY_LEVEL, DEFAULT_CHAT_CONFIG, type ActivityLevel, type ChatConfig } from "@/lib/stream/config";
import { useActivityModel } from "@/lib/stream/use-activity-model";

/** Stable empty events array — keeps row-building memoized for old messages. */
const EMPTY_ACTIVITY_EVENTS: ActivityEvent[] = [];
import { applyFilters } from "@/lib/plugins/hooks";
import { featureAllows, useFeatures } from "@/lib/features-client";
import { BLOCKED_EXTENSIONS } from "@/lib/attachment-rules";
import { uploadAttachmentFile, uploadLimitFor } from "@/lib/upload-attachment";
import { AttachButton, RecordingBar } from "./attach-menu";
import { pollRecordingTranscript } from "@/lib/recording-status";
import { recordingQualityOf, saveRecordingCopy, useScreenRecorder, useScreenRecordingSupported } from "@/lib/use-screen-recorder";
import { addSessionFiles, discardSessionFiles } from "@/lib/session-files";
import { SESSION_DECISIONS_FEATURE } from "@/lib/orchestrator/flags";
import { ComposerActions, useComposerDictation } from "./composer-actions";
import { FloatingVoicePill, VoiceOrbDock } from "./voice-orb-dock";
import { useVoiceMode, type ComposerVoice } from "@/lib/use-voice-mode";
import { isVoiceModeAllowed, isWorkspaceVoicePending, type VoiceAssistantMessage, type VoiceBlockedState } from "@/lib/voice";
import {
  decideWorkspaceUiAction,
  formatWorkspaceUiPromptMeta,
  resolveFullscreenTargetPanel,
  WorkspaceUiEventDeduper,
  type WorkspaceUiGuardReason,
  type WorkspaceUiResolvedTarget,
} from "@/lib/workspace-ui-client";
import type { WorkspaceUiActionEvent } from "@/lib/workspace-ui-events";

const EMPTY_VOICE_MESSAGES: VoiceAssistantMessage[] = [];
import { ContextMeter, type ContextReading } from "./sessions/context-meter";
import { getComponent, type PluginMenuItem, type PluginView, type PluginWorkspaceView } from "@/lib/plugins/types";
import "@/lib/plugins/client";
import { CollapsibleUserText } from "@/components/collapsible-user-text";

type CenterView = "chat" | "settings" | "debug" | "dashboard" | "usage" | "workspaces" | (string & {});
type Project = { id: string; name: string; icon: string | null; description?: string | null };
const NO_PROJECTS: Project[] = [];
type WorkspaceChoice = {
  id: string;
  name: string;
  kind: "virtual" | "manifest" | "linked" | "managed";
  description?: string;
  workspace_id?: string | null;
  root_path?: string;
  files_blocked?: string | null;
  status?: string;
  manifest_id?: string | null;
  /** Bound agent; null/undefined takes any agent. */
  agent_id?: string | null;
  /** Harness config (`meta.sessions`); see lib/sessions/workspace-config.ts. */
  sessions?: unknown;
  activeInstanceCount?: number;
  activeThreadCount?: number;
  usageCount?: number;
  usageTotal?: number;
};
const CHAT_OPTION: WorkspaceHarness = { id: CHAT_HARNESS, label: "Chat", kind: null, models: [], defaultModel: null, defaultEffort: null };

/** The shape lib/sessions/workspace-config reads, from a workspace choice. */
function workspaceConfigView(w: WorkspaceChoice | null | undefined) {
  if (!w) return null;
  return { kind: w.kind, root_path: w.root_path ?? null, meta: { sessions: w.sessions ?? undefined } };
}

/** Marks an orchestrator chat in front of its title (header, palette); named "Orchestrator" for screen readers. */
function OrchestratorMark() {
  return <span aria-label="Orchestrator" className="flex shrink-0 items-center [&>svg]:h-4 [&>svg]:w-4" role="img" style={{ color: "var(--fg-accent)" }} title="Orchestrator">{Icons.orchestrator}</span>;
}

type Attachment = {
  id: string;
  thread_id: string;
  filename: string;
  original_name: string;
  mime_type: string;
  size: number;
  thumbnail_path: string | null;
  description: string | null;
  created_at: string;
  recording?: string | null;
  expires_at?: string | null;
  media_removed_at?: string | null;
};
/** How a video's early upload ended: the attachment, or why not. */
type EarlyUpload = { att: Attachment } | { att: null; retryable: boolean };
type PendingFile = {
  file: File;
  id: string;
  previewUrl?: string; // object URL for local preview before upload
  error?: string;
  /** Videos upload right away (so the transcript starts early); Send awaits this. */
  upload?: Promise<EarlyUpload>;
  abort?: AbortController;
  /** Status under the name, e.g. "Transcribing…". */
  note?: string;
  /** The early upload's attachment id once it lands (for cleanup on tab close). */
  attId?: string;
};

/** Drop composer files: cancel early uploads and delete any that already landed. */
function discardEarlyUploads(files: PendingFile[]) {
  for (const f of files) {
    if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);
    if (!f.upload) continue;
    f.abort?.abort();
    void f.upload.then((r) => { if (r.att) fetch(`/api/attachments/${r.att.id}`, { method: "DELETE" }).catch(() => {}); });
  }
}

type MessageDebugMeta = {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  contextEstimatedTokens?: number;
  contextPostCompactionTokens?: number;
  contextWindowTokens?: number;
  contextPressure?: number;
  contextCompacted?: boolean;
  contextCompactionTrigger?: string | null;
};

const WORKSPACE_WRITE_TOOLS = new Set(["updateArtifact", "writeFile", "editFile"]);
const WORKSPACE_PATCH_TOOLS = new Set(["patchArtifact", "patchFile"]);

// Disk-workspace artifacts: cap for pulling a single text file into the pane.
const WS_ARTIFACT_CONTENT_MAX = 256 * 1024;

function wsExtRenderMode(path: string): { contentType: string; renderMode: Artifact["renderMode"] } {
  const ext = path.split(".").pop()?.toLowerCase() || "";
  if (ext === "html" || ext === "htm") return { contentType: "html", renderMode: "html" };
  if (ext === "md" || ext === "markdown" || ext === "mdx") return { contentType: "markdown", renderMode: "markdown" };
  if (isAudioPath(path)) return { contentType: "audio", renderMode: "plain-text" };
  if (isImagePath(path)) return { contentType: "image", renderMode: "plain-text" };
  if (isBinaryArtifactPath(path)) return { contentType: "binary", renderMode: "plain-text" };
  return { contentType: "code", renderMode: "plain-text" };
}

/** Map a workspace artifacts/ file to the pane's Artifact shape (history is fetched separately). */
function wsFileToArtifact(
  threadId: string,
  path: string,
  content: string,
  opts: { mtime?: number; title?: string; contentType?: string; renderMode?: Artifact["renderMode"] } = {},
): Artifact {
  const iso = new Date(opts.mtime || Date.now()).toISOString();
  const detected = wsExtRenderMode(path);
  return {
    id: `wsfile:${path}`,
    threadId,
    path,
    title: opts.title || path.split("/").pop() || path,
    content,
    contentType: opts.contentType || detected.contentType,
    renderMode: opts.renderMode || detected.renderMode,
    versions: [{ content, createdAt: iso, label: "current", source: "agent" }],
    primary: false,
    createdAt: iso,
    updatedAt: iso,
  };
}

// --- Types ---
type ChatThread = {
  id: string;
  title: string;
  updatedAt: string;
  model: string;
  projectId: string | null;
  starred: boolean;
  mode: string;
  reasoningLevel: ReasoningLevel | null;
  agentId: string | null;
  workspaceId?: string | null;
  readOnly?: boolean;
  /** Someone else's chat (read-only): whose it is, for the label. */
  ownerName?: string | null;
  /** chat.team_read: the stored choice (1 private, 0 opened, null = default: private for admins' chats). */
  privateMark?: number | null;
  /** Private in effect, from the server for the open chat (owner/admin view). */
  isPrivate?: boolean;
  /** Private only because admins' chats start private (nobody chose yet). */
  privateDefault?: boolean;
  /** A read-only chat's harness, since it isn't in this user's inbox. */
  sessionHarness?: string | null;
  /** Opened by link, but the server refused it (private, admin-only, or team reading off). */
  denied?: boolean;
  /** Bound to an admin-only workspace: never readable by other members, whatever the private mark. */
  adminOnly?: boolean;
};
type StoredThread = ChatThread & { messages: UIMessage[] };

// --- Constants ---
const STORAGE_KEY = "agents-threads-v2";
// Inbox and workspace pane width bounds; the chat column keeps at least CHAT_MIN_W while dragging.
const INBOX_DEFAULT_W = 320;
const INBOX_MIN_W = 260;
const INBOX_MAX_W = 1200;
const ARTIFACT_DEFAULT_W = 360;
const ARTIFACT_MIN_W = 200;
const ARTIFACT_MAX_W = 2400;
const CHAT_MIN_W = 360;
const CHAT_PANE_OPEN_KEY = "agents-artifact-open:";
function readChatPaneOpen(chatId: string): boolean | null {
  try { const v = userGet(`${CHAT_PANE_OPEN_KEY}${chatId}`); return v === null ? null : v === "1"; } catch { return null; }
}
const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml", "image/bmp"]);
const OVERSIZED_MESSAGE = "This file is too large to attach. Try a smaller file or a different format.";
function getFileExt(name: string) { const d = name.lastIndexOf("."); return d < 0 ? "" : name.slice(d + 1).toLowerCase(); }
function humanSize(bytes: number) { if (bytes < 1024) return `${bytes} B`; if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`; return `${(bytes / (1024 * 1024)).toFixed(1)} MB`; }
function formatCompactTokens(tokens?: number) { return tokens == null ? "?" : tokens < 1000 ? String(tokens) : `${Math.round(tokens / 1000)}k`; }

// --- SVG Icons ---

// --- Utilities ---
function createId() { return Math.random().toString(36).slice(2, 10); }
function buildTitle(content: string) {
  const n = content.replace(/\s+/g, " ").trim();
  return !n ? "New chat" : n.length > 32 ? `${n.slice(0, 32)}…` : n;
}
function formatRelativeTime(iso: string): string {
  const date = new Date(iso);
  const diff = Date.now() - date.getTime();
  const seconds = Math.floor(diff / 1000);
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "Yesterday " + date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (days < 7) return `${days}d ago`;
  return date.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}
function getMessageText(m: UIMessage): string {
  return m.parts.filter((p): p is { type: "text"; text: string } => p.type === "text").map((p) => p.text).join("\n");
}
// Parse a leading pictographic emoji (with optional ZWJ joiners) from an agent name.
const LEADING_EMOJI_RE = /^(\p{Extended_Pictographic}(?:‍\p{Extended_Pictographic})*)\s+/u;
function getAgentIcon(name: string, emoji?: string): string {
  if (emoji) return emoji;
  const match = name.match(LEADING_EMOJI_RE);
  if (match) return match[1];
  const initials = name.split(/\s+/).filter(Boolean).map((w) => w[0]?.toUpperCase() || "").join("").slice(0, 3);
  return `[${initials || "?"}]`;
}
function getAgentLabel(name: string): string {
  return name.replace(LEADING_EMOJI_RE, "");
}
function migrateMessage(msg: Record<string, unknown>): UIMessage {
  if (Array.isArray(msg.parts) && msg.parts.length > 0) return msg as unknown as UIMessage;
  return { id: (msg.id as string) || createId(), role: (msg.role as "user" | "assistant") || "user", parts: [{ type: "text" as const, text: (msg.content as string) || "" }] };
}
// Set by the error-boundary "Start a new chat" button (components/app-error-screen.tsx).
// When present, hydration skips re-opening the last active thread — an over-long
// thread that crashes on render would otherwise crash again on every reload.
let recoverFreshCache: boolean | null = null;
function consumeRecoveryFlag(): boolean {
  if (recoverFreshCache === null) {
    try {
      recoverFreshCache = localStorage.getItem("agents-recover-fresh") === "1";
      if (recoverFreshCache) localStorage.removeItem("agents-recover-fresh");
    } catch {
      recoverFreshCache = false;
    }
  }
  return recoverFreshCache;
}

function loadThreads(): StoredThread[] {
  try {
    const raw = userGet(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((t: Record<string, unknown>) => ({ id: (t.id as string) || createId(), title: (t.title as string) || "New chat", updatedAt: (t.updatedAt as string) || new Date().toISOString(), model: (t.model as string) || "auto", projectId: (t.projectId as string | null) || null, starred: !!(t.starred), mode: (t.mode as string) || "chat", reasoningLevel: (t.reasoningLevel as ReasoningLevel | null) || null, agentId: (t.agentId as string | null) || null, workspaceId: (t.workspaceId as string | null) || null, messages: Array.isArray(t.messages) ? (t.messages as Record<string, unknown>[]).map(migrateMessage) : [] })).sort((a, b) => a.updatedAt < b.updatedAt ? 1 : -1);
  } catch { return []; }
}
const LARGE_THREAD_CACHE_LENGTH = 1024 * 1024;
let warnedThreadCache = false;

function saveThreads(threads: StoredThread[], activeThreadId?: string | null) {
  const activeId = activeThreadId ?? threads[0]?.id;
  let wroteCache = false;
  const attempts = [
    threads,
    threads.map((thread) => thread.id === activeId ? thread : { ...thread, messages: [] }),
    threads.map((thread) => ({ ...thread, messages: [] })),
  ];

  for (let index = 0; index < attempts.length; index++) {
    let serialized: string;
    try {
      serialized = JSON.stringify(attempts[index]);
    } catch {
      continue;
    }
    const cached = userSet(STORAGE_KEY, serialized);
    wroteCache ||= cached;
    if (cached && (index > 0 || serialized.length <= LARGE_THREAD_CACHE_LENGTH)) return;
  }

  if (wroteCache) return;
  if (!warnedThreadCache) {
    warnedThreadCache = true;
    console.warn("[Stranger Agents] Thread cache is unavailable; continuing with database storage.");
  }
}

// --- Theme hook ---
function useTheme() {
  const branding = useBranding();
  const [theme, set] = useState<"light" | "dark">(() => resolveDefaultTheme(branding));
  const [scheme, setSchemeState] = useState<string>(() => resolveDefaultScheme(branding));
  useEffect(() => {
    const t = document.documentElement.getAttribute("data-theme"); if (t === "light" || t === "dark") set(t);
    const s = document.documentElement.getAttribute("data-scheme"); if (s) setSchemeState(s);
  }, []);
  function setTheme(t: "light" | "dark") { set(t); document.documentElement.setAttribute("data-theme", t); localStorage.setItem("agents-theme", t); }
  function setScheme(s: string) { setSchemeState(s); document.documentElement.setAttribute("data-scheme", s); localStorage.setItem("agents-scheme", s); }
  return { theme, scheme, setScheme, toggle: () => setTheme(theme === "dark" ? "light" : "dark") };
}

// --- Viewport detection (mobile < 768px, matches Tailwind's `md` breakpoint) ---
function useIsMobile() {
  const [isMobile, setIsMobile] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(max-width: 767px)");
    const update = () => setIsMobile(mq.matches);
    update();
    if (mq.addEventListener) mq.addEventListener("change", update);
    else mq.addListener(update);
    return () => {
      if (mq.removeEventListener) mq.removeEventListener("change", update);
      else mq.removeListener(update);
    };
  }, []);
  return isMobile;
}

// Compact desktop viewports (<= 1366px, e.g. 1280px second monitors) auto-collapse the
// labeled left rail when both Inbox and Workspace panes are open so the center column breathes.
function useIsCompactDesktop() {
  const [isCompact, setIsCompact] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(max-width: 1366px)");
    const update = () => setIsCompact(mq.matches);
    update();
    if (mq.addEventListener) mq.addEventListener("change", update);
    else mq.addListener(update);
    return () => {
      if (mq.removeEventListener) mq.removeEventListener("change", update);
      else mq.removeListener(update);
    };
  }, []);
  return isCompact;
}

function useMobileTextInputFocused(isMobile: boolean): boolean {
  const [focused, setFocused] = useState(false);
  const shrunkRef = useRef(false);

  useEffect(() => {
    if (!isMobile || typeof document === "undefined") {
      shrunkRef.current = false;
      return;
    }
    let raf = 0;
    const onFocusIn = (e: FocusEvent) => {
      cancelAnimationFrame(raf);
      if (isTextInputElement(e.target as Element | null)) setFocused(true);
    };
    const onFocusOut = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (!isTextInputElement(document.activeElement)) {
          setFocused(false);
          shrunkRef.current = false;
        }
      });
    };
    const vv = window.visualViewport;
    const onViewportResize = () => {
      if (!vv) return;
      if (vv.height < window.innerHeight - 100) {
        shrunkRef.current = true;
        if (isTextInputElement(document.activeElement)) setFocused(true);
      } else if (shrunkRef.current && vv.height >= window.innerHeight - 80) {
        shrunkRef.current = false;
        setFocused(false);
      }
    };
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    vv?.addEventListener("resize", onViewportResize);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
      vv?.removeEventListener("resize", onViewportResize);
    };
  }, [isMobile]);

  return isMobile && focused;
}

// --- Persisted layout state ---
function useLayoutState(userEmail: string | null, isMobile: boolean, chatId: string) {
  // On mobile we default to the full-screen inbox (unless deep-linked); on desktop, open.
  // sidebarOpen/sidebarWidth now drive the inbox column; railLabels is the rail's collapse toggle.
  const [sidebarOpen, setSidebar] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState(INBOX_DEFAULT_W);
  const [railLabels, setRailLabels] = useState(true);
  const [artifactOpen, setArtifact] = useState(true);
  const [artifactWidth, setArtifactWidth] = useState(ARTIFACT_DEFAULT_W);

  useEffect(() => {
    if (!userEmail) return; // Wait until user is identified
    try {
      const mobileNow = typeof window !== "undefined" && !!window.matchMedia?.("(max-width: 767px)").matches;
      const s = userGet("agents-sidebar"); if (!mobileNow && s !== null) setSidebar(s === "1");
      const sw = userGet("agents-inbox-w"); if (sw) setSidebarWidth(Math.max(INBOX_MIN_W, Math.min(INBOX_MAX_W, parseInt(sw))));
      const rl = userGet("agents-rail-labels"); if (rl !== null) setRailLabels(rl === "1");
      const chatOpen = !mobileNow && chatId ? readChatPaneOpen(chatId) : null;
      const a = userGet("agents-artifact"); if (!mobileNow) { if (chatOpen !== null) setArtifact(chatOpen); else if (a !== null) setArtifact(a === "1"); }
      const w = userGet("agents-artifact-w"); if (w) setArtifactWidth(Math.max(ARTIFACT_MIN_W, Math.min(ARTIFACT_MAX_W, parseInt(w))));
    } catch {}
  }, [userEmail]); // eslint-disable-line react-hooks/exhaustive-deps

  // On mobile, default to the full-screen inbox (unless deep-linked) and keep the
  // right pane collapsed. Desktop preferences stay preserved in storage.
  const hasNarrowedRef = useRef(false);
  useEffect(() => {
    if (isMobile && !hasNarrowedRef.current) {
      hasNarrowedRef.current = true;
      setSidebar(typeof window !== "undefined" ? shouldDefaultInboxOnMobile(pendingNewChatHash() || window.location.hash) : true);
      setArtifact(false);
    } else if (!isMobile) {
      hasNarrowedRef.current = false;
    }
  }, [isMobile]);

  function toggleSidebar() { const v = !sidebarOpen; setSidebar(v); if (!isMobile) userSet("agents-sidebar", v ? "1" : "0"); }
  function resizeSidebar(w: number) { const clamped = Math.max(INBOX_MIN_W, Math.min(INBOX_MAX_W, Math.round(w))); setSidebarWidth(clamped); userSet("agents-inbox-w", String(clamped)); }
  function toggleRailLabels() { const v = !railLabels; setRailLabels(v); userSet("agents-rail-labels", v ? "1" : "0"); }
  // Workspace pane open/closed is remembered per chat; chats never toggled follow the last global choice.
  const [paneChat, setPaneChat] = useState(chatId);
  if (paneChat !== chatId) {
    setPaneChat(chatId);
    const saved = !isMobile && chatId ? readChatPaneOpen(chatId) : null;
    if (saved !== null && saved !== artifactOpen) setArtifact(saved);
  }
  /** rememberForChat=false for automatic closes (e.g. opening Feeds) that shouldn't stick to the chat. */
  function toggleArtifact(rememberForChat = true) {
    const v = !artifactOpen;
    setArtifact(v);
    if (isMobile) return;
    userSet("agents-artifact", v ? "1" : "0");
    if (rememberForChat && chatId) userSet(`${CHAT_PANE_OPEN_KEY}${chatId}`, v ? "1" : "0");
  }
  function resizeArtifact(w: number) { const clamped = Math.max(ARTIFACT_MIN_W, Math.min(ARTIFACT_MAX_W, Math.round(w))); setArtifactWidth(clamped); userSet("agents-artifact-w", String(clamped)); }
  /** Auto-close after a sidebar/artifact action on mobile. No-op on desktop. */
  function closeOnMobile() {
    if (!isMobile) return;
    if (sidebarOpen) setSidebar(false);
    if (artifactOpen) setArtifact(false);
  }

  return { sidebarOpen, setSidebarOpen: setSidebar, sidebarWidth, railLabels, artifactOpen, artifactWidth, toggleSidebar, resizeSidebar, toggleRailLabels, toggleArtifact, resizeArtifact, closeOnMobile };
}

// --- URL hash navigation ---
const VIEW_TITLES: Record<string, string> = {
  dashboard: "Dashboard", usage: "Usage", projects: "Projects", agents: "Agents", workspaces: "Workspaces",
  skills: "Skills", artifacts: "Artifacts", apps: "Apps", settings: "Settings", debug: "Debug", feeds: "Feeds",
};

function viewTitle(view: CenterView): string {
  return VIEW_TITLES[view] || view.charAt(0).toUpperCase() + view.slice(1);
}

/** Messages a long chat renders first; older ones fill in above in chunks. */
const TRANSCRIPT_INITIAL = 12;
const TRANSCRIPT_CHUNK = 6;

/** A GET /api/threads/:id payload as the load path uses it (fields are read loosely). */
type LoadedThread = Awaited<ReturnType<Response["json"]>>;

/** Messages from a thread payload, in the shape useChat expects. */
function payloadMessages(data: ThreadPayload): UIMessage[] {
  return (data.messages ?? []).map((m) => ({ id: m.id, role: m.role as "user" | "assistant", parts: JSON.parse(m.parts || "[]") }));
}

// --- Main component ---
export function BrewChatWorkspace() {
  const branding = useBranding();
  const [threads, setThreads] = useState<ChatThread[]>([]);
  const [initialThreadsLoaded, setInitialThreadsLoaded] = useState(false);
  const [initialThreadsReady] = useState(() => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
  });
  useEffect(() => {
    if (initialThreadsLoaded) initialThreadsReady.resolve();
  }, [initialThreadsLoaded, initialThreadsReady]);
  const [activeThreadId, setActiveThreadId] = useState("");
  const [selectedModelPick, setSelectedModel] = useState("auto");
  const [chatModels, setChatModels] = useState<ChatModel[]>(staticModels);
  const [activeSkillId, setActiveSkillId] = useState<string | null>(null);
  /** The first message a skill-backed chat sends by itself once it opens. */
  const pendingSkillSendRef = useRef<{ skillId: string; text: string } | null>(null);
  const [input, setInput] = useState("");
  // The box as of the last render, for async callbacks (a failed start must not overwrite newer text).
  const inputRef = useRef(input);
  inputRef.current = input;
  const [hydrated, setHydrated] = useState(false);
  // Set by the "Chat about this" event handler so handleSend can fire on the
  // NEW thread once activeThreadId catches up. Keyed by threadId so we don't
  // mis-fire if the user navigates between request and effect.
  const [pendingChatAbout, setPendingChatAbout] = useState<
    { threadId: string; text: string } | null
  >(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const dictation = useComposerDictation({ textareaRef: composerRef, setValue: updateComposer, onInserted: autoResize, threadId: activeThreadId });
  const voiceRef = useRef<ComposerVoice | null>(null);
  const [sessionVoiceState, setSessionVoiceState] = useState<SessionVoiceSnapshot | null>(null);
  const sessionVoiceActionsRef = useRef<SessionVoiceActions | null>(null);
  const handleSessionVoiceState = useCallback((snapshot: SessionVoiceSnapshot | null, forThreadId?: string) => {
    const pinned = voiceRef.current?.active ? voiceRef.current.voiceThreadId : null;
    if (pinned && forThreadId && forThreadId !== pinned) return;
    if (snapshot === null) {
      setSessionVoiceState((prev) => (!prev || (forThreadId && prev.threadId !== forThreadId) ? prev : null));
      return;
    }
    setSessionVoiceState(snapshot);
  }, []);
  const handleSessionVoiceActions = useCallback((actions: SessionVoiceActions | null, forThreadId?: string) => {
    if (actions === null) {
      if (!forThreadId || sessionVoiceActionsRef.current?.threadId === forThreadId) {
        sessionVoiceActionsRef.current = null;
      }
      return;
    }
    sessionVoiceActionsRef.current = actions;
  }, []);
  const pastesRef = useRef<Map<number, string>>(new Map());
  const { theme, scheme, setScheme, toggle: toggleTheme } = useTheme();
  const [currentUser, setCurrentUser] = useState<{ userId?: number; email: string; role: string; capabilities?: string[]; isTeamMember?: boolean; canPublishArtifacts?: boolean; canReadFeeds?: boolean; canManageFeeds?: boolean; hasApps?: boolean; pinnedApps?: { id: string; name: string; icon: string }[]; sessionWorkspaces?: string[] } | null>(null);
  // Model, reasoning, and harness picks are admin choices; members run on the workspace's defaults (the server enforces it too).
  const canPickModel = currentUser?.role === "admin";
  const selectedModel = canPickModel ? selectedModelPick : "auto";
  const isMobile = useIsMobile();
  const isCompactDesktop = useIsCompactDesktop();
  const mobileTextInputFocused = useMobileTextInputFocused(isMobile);
  const layout = useLayoutState(currentUser?.email ?? null, isMobile, activeThreadId);
  const [railCompactOverride, setRailCompactOverride] = useState<boolean | null>(null);
  const isMobileRef = useRef(isMobile);
  isMobileRef.current = isMobile;
  const setSidebarOpenRef = useRef(layout.setSidebarOpen);
  setSidebarOpenRef.current = layout.setSidebarOpen;
  const closeOnMobileRef = useRef(layout.closeOnMobile);
  closeOnMobileRef.current = layout.closeOnMobile;
  const [dashboardWidgetId, setDashboardWidgetId] = useState<string | null>(null);
  const [dashboardCompactWidgetIds, setDashboardCompactWidgetIds] = useState<string[]>([]);
  const [dashboardData, setDashboardData] = useState<AdminDashboardData | null>(null);
  const [dashboardUsagePeriod, setDashboardUsagePeriod] = useState(7);
  const [dashboardUsageTab, setDashboardUsageTab] = useState<{ tab: "overview" | "models" | "configure"; nonce: number }>({ tab: "overview", nonce: 0 });
  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const [activeArtifactId, setActiveArtifactId] = useState<string | null>(null);
  const [activeAppId, setActiveAppId] = useState<string | null>(null);
  // Disk-workspace artifacts: files under the workspace's artifacts/ folder,
  // shown in the artifact pane for workspace threads (all roles). The full
  // file browser stays behind the admin-only "All files" toggle.
  const [wsArtifacts, setWsArtifacts] = useState<Artifact[]>([]);
  const [wsArtifactsWritable, setWsArtifactsWritable] = useState(false);
  const [wsActiveArtifactId, setWsActiveArtifactId] = useState<string | null>(null);
  const inboxLoadedRef = useRef(false);
  const inboxStatesRef = useRef<Map<string, InboxStateRow>>(new Map());
  const activeSessionHarnessRef = useRef<string | null>(null);
  const lastAttachedWorkingKeyRef = useRef<string | null>(null);
  // Disk-workspace pane: what changed (default), decisions, the artifacts viewer, or the whole tree (admins).
  const [wsView, setWsView] = useState<"decisions" | "changed" | "artifacts" | "files">("changed");
  const [decisionsRefreshNonce, setDecisionsRefreshNonce] = useState(0);
  const [focusDecisionTarget, setFocusDecisionTarget] = useState<DecisionFocusTarget | null>(null);
  const focusDecisionNonceRef = useRef(0);
  const handleFocusDecisionConsumed = useCallback((nonce: number) => {
    setFocusDecisionTarget((prev) => (prev?.nonce === nonce ? null : prev));
  }, []);
  const [sessionPrefill, setSessionPrefill] = useState<{ threadId: string; text: string; nonce: number } | null>(null);
  const [wsOpenPath, setWsOpenPath] = useState<{ path: string; nonce: number } | null>(null);
  const wsOpenPathNonceRef = useRef(0);
  const [workspaceFilesNonce, setWorkspaceFilesNonce] = useState(0);
  // Which list a file in the Files viewer was opened from: the Files crumb goes back to it.
  const [wsFileFrom, setWsFileFrom] = useState<"changed" | "all">("changed");
  // Bumped when the user picks All files: the Files view closes any open file and shows the tree.
  const [wsShowTree, setWsShowTree] = useState(0);
  const [wsFilesRefreshing, setWsFilesRefreshing] = useState(false);
  const wsFilesDirtyRef = useRef(false);
  const handleWsFilesDirtyChange = useCallback((dirty: boolean) => {
    wsFilesDirtyRef.current = dirty;
  }, []);
  const uiActionDeduperRef = useRef<WorkspaceUiEventDeduper | null>(null);
  if (!uiActionDeduperRef.current) uiActionDeduperRef.current = new WorkspaceUiEventDeduper();
  const [pendingUiAction, setPendingUiAction] = useState<{
    event: WorkspaceUiActionEvent;
    target: WorkspaceUiResolvedTarget;
    reason: WorkspaceUiGuardReason;
  } | null>(null);
  const applyWorkspaceUiTargetRef = useRef<(target: WorkspaceUiResolvedTarget, fromPrompt?: boolean) => void>(() => {});
  const handleWorkspaceUiActionRef = useRef<(ev: WorkspaceUiActionEvent) => void>(() => {});
  const handleWorkspaceUiAction = useCallback((ev: WorkspaceUiActionEvent) => {
    handleWorkspaceUiActionRef.current(ev);
  }, []);
  const sessionFilesRefreshAt = useRef(0);
  const [wsVersionsNonce, setWsVersionsNonce] = useState(0);
  const [pendingDiff, setPendingDiff] = useState<PendingDiff | null>(null);
  const [requestedVersion, setRequestedVersion] = useState<number | null>(null);
  const showDiffsEnabled = typeof window !== "undefined" && userGet("agents-show-diffs") === "true";
  const [centerView, setCenterView] = useState<CenterView>("chat");
  // Focus the composer once a new chat's view has rendered.
  const focusComposerOnRenderRef = useRef(false);
  useEffect(() => {
    if (!focusComposerOnRenderRef.current || centerView !== "chat") return;
    // Next frame, so menus and the command palette finish restoring focus first.
    const raf = requestAnimationFrame(() => {
      focusComposerOnRenderRef.current = false;
      composerRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [activeThreadId, centerView]);
  const [inboxFilter, setInboxFilter] = useState<InboxFilter>({ chip: "all" });
  const pendingLegacyChatsRef = useRef<string | null>(null);
  // A "#new?workspace=…&prompt=…" link, opened once threads and workspaces have loaded.
  const pendingNewChatRef = useRef<NewChatLink | null>(null);
  const [newChatNonce, setNewChatNonce] = useState(0);
  const [contextEditTarget, setContextEditTarget] = useState<{ sectionId: string; sectionName: string; fileId: string; folderId?: string } | null>(null);
  const [contextRefresh, setContextRefresh] = useState(0);
  const [skillEditTarget, setSkillEditTarget] = useState<{ skillId: string; skillName: string } | null>(null);
  const autoCollapseRail = !isMobile && isCompactDesktop && centerView === "chat" && layout.sidebarOpen && layout.artifactOpen;
  const [prevAutoCollapseRail, setPrevAutoCollapseRail] = useState(autoCollapseRail);
  if (prevAutoCollapseRail !== autoCollapseRail) {
    setPrevAutoCollapseRail(autoCollapseRail);
    if (!autoCollapseRail && railCompactOverride !== null) setRailCompactOverride(null);
  }
  const effectiveRailLabels = autoCollapseRail ? (railCompactOverride ?? false) : layout.railLabels;
  const handleToggleRailLabels = () => {
    if (autoCollapseRail) {
      setRailCompactOverride(!effectiveRailLabels);
      return;
    }
    layout.toggleRailLabels();
  };
  const [skillsRefresh, setSkillsRefresh] = useState(0);
  // User's default agent for new chats. Distinct from the per-thread `agentId`,
  // which locks once a thread is created.
  const [defaultAgent, setDefaultAgent] = useState<{ id: string; name: string; emoji?: string; accentColor?: string; tagline?: string } | null>(null);
  const [agents, setAgents] = useState<Array<{ id: string; name: string; emoji?: string; accentColor?: string; tagline?: string }>>([]);
  const [workspaces, setWorkspaces] = useState<WorkspaceChoice[]>([LIMITED_CHAT_WORKSPACE]);
  // True once the list below has loaded for the signed-in user (a new-chat link waits for it).
  const [workspacesReady, setWorkspacesReady] = useState(false);
  const [newChatChooser, setNewChatChooser] = useState<"project" | "agent" | "workspace" | "model" | null>(null);
  // The new chat whose empty state shows the full Project / Agent / Workspace / Model chooser ("Other…" in the New menu).
  const [fullChooserFor, setFullChooserFor] = useState<string | null>(null);
  const [showActiveWsInstances, setShowActiveWsInstances] = useState(false);
  // A manifest template chosen on the new-chat screen but NOT yet materialized.
  // The managed instance is created on first send (materializePendingWorkspace),
  // so browsing templates doesn't litter the workspace list.
  const [pendingWorkspace, setPendingWorkspace] = useState<WorkspaceChoice | null>(null);
  // Drop any pending (un-materialized) workspace choice when the thread changes
  // — but not when handleNewChat just set one for the new thread.
  const skipPendingWorkspaceClearRef = useRef(false);
  useEffect(() => {
    if (skipPendingWorkspaceClearRef.current) {
      skipPendingWorkspaceClearRef.current = false;
      return;
    }
    setPendingWorkspace(null);
  }, [activeThreadId]);
  // A decision's "Chat" prefill belongs to one visit; leaving the thread drops it.
  useEffect(() => { setSessionPrefill(null); }, [activeThreadId]);
  // Clear editors when navigating away
  useEffect(() => { if (centerView !== "agents") setContextEditTarget(null); }, [centerView]);
  useEffect(() => { if (centerView !== "skills") setSkillEditTarget(null); }, [centerView]);
  useEffect(() => { if (centerView !== "dashboard") setDashboardWidgetId(null); }, [centerView]);
  // In a coarse-pointer standalone PWA, keep same-origin /artifacts/<code> links in the same tab so native back swipe returns cleanly.
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const target = e.target instanceof Element ? e.target : (e.target as Node | null)?.parentElement;
      const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!anchor || anchor.target.toLowerCase() !== "_blank" || anchor.hasAttribute("download")) return;
      const href = anchor.getAttribute("href");
      if (!shouldOpenArtifactInSameTab(href, { keepInApp: shouldKeepArtifactInApp(), currentOrigin: window.location.origin })) return;
      e.preventDefault();
      window.location.assign(anchor.href);
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, []);
  // Views with their own internal split close the artifact pane so their
  // detail area has full width.
  useEffect(() => {
    if ((centerView === "feeds" || centerView === "scheduler" || centerView === "workspaces" || centerView === "usage") && layout.artifactOpen) {
      layout.toggleArtifact(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [centerView]);

  // Plugin-driven navigation: dashboard widget cards (e.g. Feeds) dispatch
  // agents:navigate-view to switch the center column to a plugin view
  // instead of selecting the widget detail in the 3rd column.
  useEffect(() => {
    function handle(e: Event) {
      const view = (e as CustomEvent<{ view?: string }>).detail?.view;
      if (!view) return;
      setCenterView(view as CenterView);
      pushNav({ view }, { drill: true });
    }
    window.addEventListener("agents:navigate-view", handle);
    return () => window.removeEventListener("agents:navigate-view", handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Plugin-driven "Chat about this" — feeds plugin (and any future caller)
  // dispatches agents:chat-about with { agentId, text, title? } to spawn
  // a new chat scoped to the fetching agent with the item context prefilled
  // into the composer. User can edit before sending — the prefill is the
  // visible draft, not an auto-sent message.
  //
  // Ref pattern keeps the latest closure (handleNewChat depends on
  // activeThreadId / activeAgent / activeThread state) without re-binding
  // the window listener on every render.
  const chatAboutRef = useRef<(text: string, agentId?: string | null) => void>(
    () => {},
  );
  useEffect(() => {
    function handle(e: Event) {
      const detail = (
        e as CustomEvent<{ agentId?: string | null; text?: string; title?: string }>
      ).detail;
      if (!detail?.text) return;
      chatAboutRef.current(detail.text, detail.agentId);
    }
    window.addEventListener("agents:chat-about", handle);
    return () => window.removeEventListener("agents:chat-about", handle);
  }, []);

  // Fire handleSend(text) on the NEW thread once activeThreadId catches up.
  // handleSend reads activeThreadId via closure, so we can't call it in the
  // same tick as setActiveThreadId — the state setter hasn't propagated yet.
  // Held in a ref via handleSendRef so this effect doesn't need handleSend
  // in deps (handleSend is recreated every render).
  const handleSendRef = useRef<(text: string) => void>(() => {});
  useEffect(() => {
    if (!pendingChatAbout) return;
    if (pendingChatAbout.threadId !== activeThreadId) return;
    if (!hydrated) return;
    const { text } = pendingChatAbout;
    setPendingChatAbout(null);
    // Defer one frame so the activeThread-related effects (load messages,
    // load artifacts) have run before we send.
    setTimeout(() => handleSendRef.current(text), 0);
  }, [pendingChatAbout, activeThreadId, hydrated]);
  const refreshActiveAgent = useCallback(async () => {
    try {
      const response = await fetch("/api/context");
      const data = await response.json();
      const agentFolders = (data.folders?.agents || []) as Array<{ id: string; name: string; selected: boolean; emoji?: string; accentColor?: string; tagline?: string }>;
      setAgents(agentFolders.map((f) => ({ id: f.id, name: f.name, emoji: f.emoji, accentColor: f.accentColor, tagline: f.tagline })));
      const selected = agentFolders.find((folder) => folder.selected);
      setDefaultAgent(selected ? { id: selected.id, name: selected.name, emoji: selected.emoji, accentColor: selected.accentColor, tagline: selected.tagline } : null);
      return selected || null;
    } catch {
      return null;
    }
  }, []);

  // Sets the user's default agent (used for new chats). Does NOT mutate the
  // active thread's agent — per-thread agent is locked once the thread exists.
  const selectAgentFolder = useCallback(async (folderId: string) => {
    const response = await fetch(`/api/context/agents/folders/${folderId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ selected: true }),
    });
    if (!response.ok) {
      throw new Error(`Failed to select agent ${folderId}`);
    }
    setContextRefresh((n) => n + 1);
    await refreshActiveAgent();
  }, [refreshActiveAgent]);

  // Admins only (the rail item and buttons are admin-gated; the server only gives admins the saveAgent tool).
  // The agent-builder skill still drives the interview server-side, but the chat opens like any other.
  const startAgentBuilderChat = useCallback(() => {
    if (currentUser?.role !== "admin") return;
    pendingSkillSendRef.current = { skillId: "agent-builder", text: "I'd like to create a new agent." };
    // Pin Generic Assistant to this thread only — don't mutate the user's
    // default agent. If Generic isn't registered, let handleNewChat fall back
    // to whatever's currently active.
    const useGeneric = agents.some((a) => a.id === "generic");
    handleNewChat(useGeneric ? { agentId: "generic" } : undefined);
    setActiveSkillId("agent-builder");
    setCenterView("chat");
  }, [agents, currentUser?.role]);

  // Refresh agent list whenever we return to chat, in case user changed the default in the Context panel
  useEffect(() => {
    if (centerView !== "chat") return;
    void refreshActiveAgent();
  }, [centerView, refreshActiveAgent]);

  const [adminMode, setAdminMode] = useState(false);
  const { isEnabled: featureEnabled, loaded: featuresLoaded } = useFeatures();
  // Skills UI (view, editor, "Try a skill", skill artifacts) is off unless the skills.ui feature is on.
  const skillsUiOn = featureEnabled("skills.ui");
  const [usageAlert, setUsageAlert] = useState<UsageAlert>(() => computeUsageAlert(null));
  const usageSpendEnabled = featureEnabled("dashboard.usage_spend");
  useEffect(() => {
    if (!currentUser || !usageSpendEnabled) {
      setUsageAlert(computeUsageAlert(null));
      return;
    }
    const useAdminUsage = currentUser.role === "admin" && adminMode;
    let cancelled = false;
    const poll = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (useAdminUsage) {
        fetch("/api/admin/usage?days=7", { cache: "no-store" })
          .then((res) => (res.ok ? res.json() : null))
          .then((payload: UsageApiPayload | null) => {
            if (!cancelled && payload?.snapshot) setUsageAlert(computeUsageAlert(payload.snapshot, payload.config));
          })
          .catch(() => {});
      } else {
        fetch("/api/usage?days=7&period=7", { cache: "no-store" })
          .then((res) => (res.ok ? res.json() : null))
          .then((payload: { snapshot?: MemberUsageSnapshot } | null) => {
            if (!cancelled && payload?.snapshot) setUsageAlert(computeMemberUsageAlert(payload.snapshot));
          })
          .catch(() => {});
      }
    };
    poll();
    const timer = setInterval(poll, 5 * 60_000);
    const onVis = () => { if (!document.hidden) poll(); };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [currentUser, adminMode, usageSpendEnabled]);
  const wsViewsOn = featureEnabled("workspace.views");
  const browserViewOn = wsViewsOn && featureEnabled("browser");
  const smartTitlesOn = featureEnabled("chat.smart_titles");
  const teamReadOn = featureEnabled("chat.team_read");
  const orchestratorOn = featureEnabled("orchestrator");
  const sessionDecisionsOn = featureEnabled(SESSION_DECISIONS_FEATURE);
  // Decision cards come with either flag; the orchestrator's other parts only with its own.
  const decisionsOn = orchestratorOn || sessionDecisionsOn;
  const wsStack = wsViewsOn && !isMobile;
  const wsLayoutStore = useWorkspaceLayoutStore(activeThreadId || "none", wsStack, "changed");
  // Transient full-viewport overlay state for any 3rd-column panel (never persisted across reloads).
  const wsFullscreenScope = `${activeThreadId ?? ""}|${centerView}|${layout.artifactOpen ? 1 : 0}|${contextEditTarget ? "ctx" : skillEditTarget ? "sk" : ""}`;
  const [wsFullscreen, setWsFullscreen] = useState<{ scope: string; view: string } | null>(null);
  const wsFullscreenView = wsFullscreen && wsFullscreen.scope === wsFullscreenScope ? wsFullscreen.view : null;
  const setWsFullscreenView = useCallback(
    (next: string | null | ((cur: string | null) => string | null)) => {
      setWsFullscreen((prev) => {
        const cur = prev && prev.scope === wsFullscreenScope ? prev.view : null;
        const resolved = typeof next === "function" ? next(cur) : next;
        return resolved ? { scope: wsFullscreenScope, view: resolved } : null;
      });
    },
    [wsFullscreenScope],
  );
  const wsFullscreenBlockedRef = useRef(false);
  const effectiveFullscreenViewRef = useRef<string | null>(null);
  const wsLayoutRef = useRef<{ open: string[]; collapsed: string[]; maximized: string | null }>({
    open: [],
    collapsed: [],
    maximized: null,
  });
  // Switch the single-view pane, and open the same view in the stacked panel (workspace.views).
  const showWsView = (id: "decisions" | "changed" | "artifacts" | "files" | "browser") => {
    if (wsFullscreenView && wsFullscreenView !== id && wsFullscreenView !== WORKSPACE_PANE_FULLSCREEN) {
      setWsFullscreen(null);
    }
    if (id === "browser") {
      if (browserViewOn) wsLayoutStore.show("browser");
      return;
    }
    setWsView(id);
    if (wsViewsOn) wsLayoutStore.show(id);
  };
  const openDecisionsPane = () => {
    showWsView("decisions");
    if (!isMobile && !layout.artifactOpen) layout.toggleArtifact();
  };
  const pendingOrchestratorOpenRef = useRef<string | null>(null);
  useEffect(() => {
    if (!pendingOrchestratorOpenRef.current) return;
    if (pendingOrchestratorOpenRef.current !== activeThreadId) {
      pendingOrchestratorOpenRef.current = null;
      return;
    }
    if (wsViewsOn && !wsLayoutStore.loaded) return;
    pendingOrchestratorOpenRef.current = null;
    openDecisionsPane();
  }, [activeThreadId, wsViewsOn, wsLayoutStore.loaded]); // eslint-disable-line react-hooks/exhaustive-deps
  const focusDecisionRef = useRef<(detail?: { id?: string; sourceKey?: string; seq?: number }) => void>(() => {});
  focusDecisionRef.current = (detail) => {
    if (!decisionsOn) return;
    setWsView("decisions");
    if (wsViewsOn) wsLayoutStore.show("decisions");
    setDecisionsRefreshNonce((n) => n + 1);
    if (detail && activeThreadId) {
      setFocusDecisionTarget({ ...detail, threadId: activeThreadId, nonce: ++focusDecisionNonceRef.current });
    }
    if (!layout.artifactOpen) layout.toggleArtifact();
  };
  useEffect(() => {
    const onFocusDecision = (ev: Event) => {
      const detail = (ev as CustomEvent<{ id?: string; sourceKey?: string; seq?: number }>).detail;
      focusDecisionRef.current(detail);
    };
    window.addEventListener(FOCUS_DECISION_EVENT, onFocusDecision);
    return () => window.removeEventListener(FOCUS_DECISION_EVENT, onFocusDecision);
  }, []);
  useEffect(() => {
    setFocusDecisionTarget((prev) => (prev && prev.threadId !== activeThreadId ? null : prev));
  }, [activeThreadId]);
  // --- Harness sessions (admin, `sessions` flag) ---
  const [sessionHarnesses, setSessionHarnesses] = useState<HarnessDef[] | null>(null);
  const [runChoices, setRunChoices] = useState<Record<string, RunChoice>>({});
  const [runError, setRunError] = useState<string | null>(null);
  // The last start was refused for want of the person's own Claude login: offer the sign-in inline.
  const [needsClaudeLogin, setNeedsClaudeLogin] = useState(false);
  const [startingSession, setStartingSession] = useState(false);
  // One id per start attempt; a retried request after a dropped connection reuses it.
  const startAttemptRef = useRef(createId());
  // Sessions started from this tab, before the inbox stream reports them.
  const [startedSessions, setStartedSessions] = useState<Record<string, string>>({});
  // Session chats: chat ↔ terminal view (per chat) and what the session reports.
  const [sessionTerminal, setSessionTerminal] = useState<Record<string, boolean>>({});
  // A session's first message, shown as sent while the harness starts (starting = request in flight).
  const [pendingStarts, setPendingStarts] = useState<Record<string, { text: string; starting: boolean }>>({});
  const clearPendingStart = useCallback((tid: string) => {
    setPendingStarts((m) => {
      if (!(tid in m)) return m;
      const next = { ...m };
      delete next[tid];
      return next;
    });
  }, []);
  const [sessionInfo, setSessionInfo] = useState<{ threadId: string; info: SessionInfo | null } | null>(null);
  // Non-admins get sessions only in workspaces whose sessions.users lists them.
  const sessionWorkspaceIds = currentUser?.sessionWorkspaces ?? [];
  const sessionsOn = featureEnabled("sessions") && (currentUser?.role === "admin" || sessionWorkspaceIds.length > 0);
  // Files and Terminal: admins, and non-admins listed on this workspace's sessions.
  const canUseWorkspaceFiles = (workspaceId: string | null | undefined) =>
    currentUser?.role === "admin" || (sessionsOn && !!workspaceId && sessionWorkspaceIds.includes(workspaceId));
  useEffect(() => {
    if (!sessionsOn) return;
    let cancelled = false;
    fetch("/api/sessions/catalog?cwds=0")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (!cancelled && d?.harnesses) setSessionHarnesses(d.harnesses as HarnessDef[]); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [sessionsOn]);
  const [modes, setModes] = useState<Array<{ id: string; name: string; icon: string }>>([]);
  // Synchronously evict session & decisions caches before child views render whenever
  // user, role, or access-controlling flags/workspaces change (both setters are no-ops when unchanged).
  const cacheScopeKey = currentUser
    ? `${currentUser.email}|${currentUser.role}|${teamReadOn ? 1 : 0}|${sessionsOn ? 1 : 0}|${orchestratorOn ? 1 : 0}|${sessionDecisionsOn ? 1 : 0}|${sessionWorkspaceIds.join(",")}`
    : null;
  setSessionCacheUser(cacheScopeKey);
  setDecisionsCacheUser(cacheScopeKey);
  const [projectRows, setProjects] = useState<Project[]>([]);
  // Projects off: every project control reads an empty list; stored projects stay as they are.
  const projectsOn = featureEnabled("projects");
  const projects = projectsOn ? projectRows : NO_PROJECTS;
  // Load projects (not user-scoped) only while the feature is on; the API 404s otherwise.
  useEffect(() => {
    if (!projectsOn) return;
    fetch("/api/projects").then((r) => r.json()).then((p) => setProjects(Array.isArray(p) ? p : [])).catch(() => {});
  }, [projectsOn]);
  const [showMigration, setShowMigration] = useState(false);
  const [migrationCount, setMigrationCount] = useState(0);
  const [migrating, setMigrating] = useState(false);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [msgDebugMap, setMsgDebugMap] = useState<Record<string, MessageDebugMeta>>({});
  const [msgTimestampMap, setMsgTimestampMap] = useState<Record<string, string>>({});
  const [, setTimestampTick] = useState(0);
  const [streamDebug, setStreamDebug] = useState<MessageDebugMeta | null>(null);
  const [debugRefreshKey, setDebugRefreshKey] = useState(0);
  const [workspacesRefreshKey, setWorkspacesRefreshKey] = useState(0);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
  const canScreenRecord = useScreenRecordingSupported();
  // Set while Send waits on a video's early upload, so a second Enter can't post twice.
  const waitingOnUploadRef = useRef(false);
  const pendingFilesRef = useRef(pendingFiles);
  useEffect(() => { pendingFilesRef.current = pendingFiles; }, [pendingFiles]);
  // Unsent files of chats that aren't open, by chat id, and the chat the current pendingFiles belong to.
  const stashedPendingRef = useRef(new Map<string, PendingFile[]>());
  const pendingOwnerRef = useRef<string | null>(null);
  // Closing the tab leaves early uploads unsent: delete them on the way out.
  useEffect(() => {
    const onHide = (e: PageTransitionEvent) => {
      // Going into the back/forward cache: the chips come back with the page.
      if (e.persisted) return;
      for (const f of [...pendingFilesRef.current, ...[...stashedPendingRef.current.values()].flat()]) {
        if (f.attId) fetch(`/api/attachments/${f.attId}`, { method: "DELETE", keepalive: true }).catch(() => {});
      }
    };
    window.addEventListener("pagehide", onHide);
    return () => window.removeEventListener("pagehide", onHide);
  }, []);
  // Leaving the workspace in-app: unsent early uploads go too.
  useEffect(() => {
    const stashed = stashedPendingRef.current;
    return () => {
      discardEarlyUploads([...pendingFilesRef.current, ...[...stashed.values()].flat()]);
      discardSessionFiles();
    };
  }, []);
  const screenRecordOn = canScreenRecord && featureEnabled("chat.screen_record") && !isReadOnlyThread(activeThreadId);
  // One recorder for the whole app: it keeps going across chat switches, and Stop attaches to the chat on screen.
  const screenRecorder = useScreenRecorder({ onRecorded: (file) => attachRecording(file), onNotice: (m) => setRunError(m) });
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const activeThread = threads.find((t) => t.id === activeThreadId);
  // Computed above hooks and the `!hydrated` early return so mount effects never hit a TDZ.
  const activeAgent = (activeThread?.agentId
    ? agents.find((a) => a.id === activeThread.agentId)
    : null) || defaultAgent;

  useEffect(() => {
    // Before sign-in resolves there is nothing to list; the initial state is already the fallback.
    if (!currentUser) return;
    setWorkspacesReady(false);
    if (currentUser.role !== "admin") {
      const fallback: WorkspaceChoice[] = [LIMITED_CHAT_WORKSPACE];
      setWorkspaces(fallback);
      if (!currentUser.sessionWorkspaces?.length) { setWorkspacesReady(true); return; }
      // Workspaces this user may run sessions in (their folder isn't sent; any value lets the harness rules apply).
      fetch("/api/sessions/workspaces").then((r) => (r.ok ? r.json() : null)).then((d) => {
        const listed = Array.isArray(d?.workspaces) ? d.workspaces.map((w: { id: string; name: string; status: string; agent_id: string | null; sessions: unknown }) => ({
          id: `linked:${w.id}`,
          name: w.name,
          kind: "linked" as const,
          description: "Run sessions in this workspace.",
          workspace_id: w.id,
          root_path: "-",
          status: w.status,
          agent_id: w.agent_id ?? null,
          sessions: w.sessions ?? null,
        })) : [];
        setWorkspaces([...fallback, ...listed]);
      }).catch(() => {}).finally(() => setWorkspacesReady(true));
      return;
    }
    fetch("/api/workspaces").then((r) => r.ok ? r.json() : null).then((d) => {
      const fileBlocks = new Map<string, string | null>((Array.isArray(d?.workspaces) ? d.workspaces : []).map((w: WorkspaceChoice) => [w.id, w.files_blocked ?? null]));
      const sources = Array.isArray(d?.sources)
        ? d.sources.map((source: WorkspaceChoice & { workspace_id?: string | null; root_path?: string | null }) => ({
          id: source.id,
          name: source.name,
          kind: source.kind,
          description: source.description,
          workspace_id: source.workspace_id ?? null,
          root_path: source.root_path ?? undefined,
          files_blocked: fileBlocks.get(source.workspace_id ?? "") ?? null,
          status: source.status,
          manifest_id: source.manifest_id ?? null,
          agent_id: source.agent_id ?? null,
          sessions: source.sessions ?? null,
          activeInstanceCount: source.activeInstanceCount,
          activeThreadCount: source.activeThreadCount,
          usageCount: source.usageCount ?? 0,
          usageTotal: source.usageTotal ?? 0,
        })).filter((source: WorkspaceChoice) => source.kind !== "linked" || source.status !== "archived")
        : [];
      const instances = Array.isArray(d?.workspaces)
        ? d.workspaces
            .filter((w: WorkspaceChoice) => w.status === "ready" && w.kind === "managed")
            .map((w: WorkspaceChoice) => ({
              id: w.id,
              name: w.name,
              kind: "managed" as const,
              description: (w as WorkspaceChoice & { manifest?: { description?: string } }).manifest?.description || "Continue this active managed workspace.",
              workspace_id: w.id,
              root_path: w.root_path,
              files_blocked: w.files_blocked ?? null,
              status: w.status,
              manifest_id: w.manifest_id,
              agent_id: w.agent_id ?? null,
              sessions: w.sessions ?? null,
              activeThreadCount: w.activeThreadCount,
              usageCount: w.usageCount ?? 0,
              usageTotal: w.usageTotal ?? 0,
            }))
        : [];
      // Most-used first (all users, last 90 days), then all-time, then name.
      const byUsage = (a: WorkspaceChoice, b: WorkspaceChoice) => (b.usageCount ?? 0) - (a.usageCount ?? 0) || (b.usageTotal ?? 0) - (a.usageTotal ?? 0) || a.name.localeCompare(b.name);
      setWorkspaces(sources.length ? [...sources, ...instances].sort(byUsage) : [LIMITED_CHAT_WORKSPACE]);
    }).catch(() => setWorkspaces([LIMITED_CHAT_WORKSPACE])).finally(() => setWorkspacesReady(true));
  }, [currentUser?.role, currentUser?.sessionWorkspaces]); // eslint-disable-line react-hooks/exhaustive-deps

  // Track which threads have been confirmed to exist in the DB
  const dbSyncedThreadsRef = useRef(new Set<string>());

  /**
   * Ensure a thread exists in the server DB before persisting messages/title/etc.
   * If the thread was created client-side but the POST failed (auth not ready, network),
   * this retries the creation. Returns true if the thread is confirmed in DB.
   */
  async function ensureThreadInDb(threadId: string): Promise<boolean> {
    if (dbSyncedThreadsRef.current.has(threadId)) return true;
    // Try to create it — the server will 409 or succeed if it already exists,
    // or we'll get a 201 if it's new. Either way, we're good.
    const thread = threads.find((t) => t.id === threadId);
    try {
      const res = await fetch("/api/threads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: threadId,
          title: thread?.title || "New chat",
          model: thread?.model || "auto",
        }),
      });
      // 201 = created, 409 = already exists — both are fine
      if (res.ok || res.status === 409) {
        dbSyncedThreadsRef.current.add(threadId);
        return true;
      }
      console.warn(`[Stranger Agents] ensureThreadInDb failed: ${res.status} ${res.statusText}`);
      return false;
    } catch (err) {
      console.warn("[Stranger Agents] ensureThreadInDb network error:", err);
      return false;
    }
  }

  const pickerModels = useMemo(
    () => chatModels.filter((model) => !model.hiddenInPicker),
    [chatModels]
  );

  // Periodically re-render to update relative timestamps
  useEffect(() => {
    const iv = setInterval(() => setTimestampTick((n) => n + 1), 30_000);
    return () => clearInterval(iv);
  }, []);

  // Where the header Back button returns to. Lateral moves (menu items)
  // keep only the originating chat; drill-ins push the view they came from.
  const navReturnRef = useRef<NavState[]>([]);

  function pushNav(state: NavState, opts?: { drill?: boolean; silent?: boolean }) {
    if (!opts?.silent) {
      const current = decodeNavHash(window.location.hash);
      const stack = navReturnRef.current;
      if (state.view === "chat") {
        navReturnRef.current = [];
      } else if (opts?.drill) {
        if (encodeNavHash(current) !== encodeNavHash(state)) stack.push(current);
      } else if (current.view === "chat") {
        navReturnRef.current = [current];
      } else {
        navReturnRef.current = stack.length ? [stack[0]] : [];
      }
    }
    const hash = encodeNavHash(state);
    if (window.location.hash !== hash) {
      history.pushState(null, "", hash || "#");
    }
  }

  function applyNavState(nav: NavState) {
    setCenterView(nav.view);
    setActiveAppId(nav.view === "apps" ? nav.appId ?? null : null);
    if (nav.view === "chat" && nav.threadId) {
      setActiveThreadId(nav.threadId);
      if (isMobileRef.current) closeOnMobileRef.current();
    } else if (nav.view === "chat" && !nav.threadId && isMobileRef.current) {
      setSidebarOpenRef.current(true);
    }
    if (nav.legacyChatsSearch && !applyLegacyChatsSearch(nav.legacyChatsSearch)) pendingLegacyChatsRef.current = nav.legacyChatsSearch;
  }

  /** Scope the inbox from an old "#chats/..." search. False when projects aren't loaded yet. */
  function applyLegacyChatsSearch(legacy: string): boolean {
    const project = legacy.match(/^\[project:(.+)\]$/i);
    const agent = legacy.match(/^\[agent:(.+)\]$/i);
    if (project && projects.length === 0) return false;
    const projectId = project ? projects.find((p) => p.name.toLowerCase() === project[1].toLowerCase())?.id ?? null : null;
    const agentKey = agent?.[1].toLowerCase();
    const agentId = agentKey ? agents.find((a) => a.id.toLowerCase() === agentKey || a.name.toLowerCase() === agentKey)?.id ?? agent![1] : null;
    setInboxFilter({ chip: "all", projectId, agentId, query: !project && !agent ? legacy : "" });
    setCenterView("chat");
    if (!layout.sidebarOpen) layout.toggleSidebar();
    return true;
  }

  function backTarget(): NavState {
    const stack = navReturnRef.current;
    return stack.length ? stack[stack.length - 1] : isMobile ? { view: "chat" } : { view: "chat", threadId: activeThreadId };
  }

  function backLabel(): string {
    const target = backTarget();
    return target.view === "chat" ? (target.threadId ? "Back to chat" : "Back to inbox") : `Back to ${viewTitle(target.view)}`;
  }

  function handleBack() {
    const target = navReturnRef.current.pop() ?? (isMobile ? { view: "chat" as CenterView } : { view: "chat" as CenterView, threadId: activeThreadId });
    if (target.view === "chat" && !target.threadId && !isMobile) target.threadId = activeThreadId;
    applyNavState(target);
    pushNav(target, { silent: true });
  }

  // Popstate listener (back/forward)
  useEffect(() => {
    function onPopState() {
      // A new-chat link followed while the app is already open (same page, new hash).
      const newChat = decodeNewChatHash(window.location.hash);
      if (newChat) { pendingNewChatRef.current = newChat; setNewChatNonce((n) => n + 1); return; }
      const nav = decodeNavHash(window.location.hash);
      const stack = navReturnRef.current;
      if (stack.length && encodeNavHash(stack[stack.length - 1]) === encodeNavHash(nav)) stack.pop();
      applyNavState(nav);
    }
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Load admin mode and font settings from localStorage (after user is identified)
  useEffect(() => {
    if (!currentUser) return;
    // Only allow admin mode for users with admin role
    const saved = userGet("agents-admin-mode");
    if (saved === "1" && currentUser.role === "admin") setAdminMode(true);
    const savedLevel = userGet(ACTIVITY_LEVEL_KEY);
    if (savedLevel === "minimal" || savedLevel === "normal" || savedLevel === "verbose") setActivityLevel(savedLevel);
    try {
      const cf = userGet("agents-chat-font");
      if (cf) document.documentElement.style.setProperty("--fg-chat-font", cf);
      const cs = userGet("agents-chat-font-size");
      if (cs) document.documentElement.style.setProperty("--fg-chat-font-size", cs + "px");
      const ef = userGet("agents-editor-font");
      if (ef) document.documentElement.style.setProperty("--fg-editor-font", ef);
      const es = userGet("agents-editor-font-size");
      if (es) document.documentElement.style.setProperty("--fg-editor-font-size", es + "px");
      applyBlurOlderRecent(readBlurOlderRecent());
      const compactDashboard = userGet("agents-dashboard-compact-widgets");
      if (compactDashboard) {
        const parsed = JSON.parse(compactDashboard);
        if (Array.isArray(parsed)) setDashboardCompactWidgetIds(parsed.filter((id): id is string => typeof id === "string"));
      }
    } catch {}
  }, [currentUser]);

  function handleAdminModeChange(enabled: boolean) {
    setAdminMode(enabled);
    userSet("agents-admin-mode", enabled ? "1" : "0");
  }

  // Admin-gated views are hidden from the sidebar when admin mode is off;
  // also bounce direct hash links (#agents / #workspaces / #dashboard).
  // Reads the persisted flag too because adminMode state settles a render
  // after currentUser loads.
  useEffect(() => {
    if (!currentUser) return;
    if (centerView !== "agents" && centerView !== "workspaces" && centerView !== "dashboard") return;
    const allowed = currentUser.role === "admin" && (adminMode || userGet("agents-admin-mode") === "1");
    if (!allowed) {
      setCenterView("chat");
      // replaceState, not pushNav: pushing would stack the chat hash on top
      // of the rejected one, so Back re-triggers the bounce in a loop.
      history.replaceState(null, "", encodeNavHash({ view: "chat", threadId: activeThreadId || undefined }) || "#");
    }
  }, [centerView, currentUser, adminMode]); // eslint-disable-line react-hooks/exhaustive-deps

  // Projects off: an old #projects link goes to the chat, and a project inbox filter left over from before is dropped.
  useEffect(() => {
    if (!featuresLoaded || projectsOn) return;
    if (centerView === "projects") {
      setCenterView("chat");
      history.replaceState(null, "", encodeNavHash({ view: "chat", threadId: activeThreadId || undefined }) || "#");
    }
    setInboxFilter((f) => (f.projectId ? { ...f, projectId: null } : f));
  }, [centerView, featuresLoaded, projectsOn]); // eslint-disable-line react-hooks/exhaustive-deps

  // Old links: #skills goes to the chat while the Skills UI is off, and #voices (the retired voices view) always does.
  useEffect(() => {
    const retired = centerView === "voices" || (centerView === "skills" && featuresLoaded && !skillsUiOn);
    if (!retired) return;
    setCenterView("chat");
    history.replaceState(null, "", encodeNavHash({ view: "chat", threadId: activeThreadId || undefined }) || "#");
  }, [centerView, featuresLoaded, skillsUiOn]); // eslint-disable-line react-hooks/exhaustive-deps

  // Usage view off: bounce #usage links back to chat while dashboard.usage_spend is disabled.
  useEffect(() => {
    if (!featuresLoaded || usageSpendEnabled) return;
    if (centerView === "usage") {
      setCenterView("chat");
      history.replaceState(null, "", encodeNavHash({ view: "chat", threadId: activeThreadId || undefined }) || "#");
    }
  }, [centerView, featuresLoaded, usageSpendEnabled]); // eslint-disable-line react-hooks/exhaustive-deps

  function handleToggleDashboardCompact(widgetId: string) {
    setDashboardCompactWidgetIds((prev) => {
      const next = prev.includes(widgetId) ? prev.filter((id) => id !== widgetId) : [...prev, widgetId];
      userSet("agents-dashboard-compact-widgets", JSON.stringify(next));
      return next;
    });
  }

  const selectedModelMeta = useMemo(() => chatModels.find((m) => m.id === selectedModel) ?? chatModels[0], [selectedModel, chatModels]);
  // Track the resolved model when in auto mode (e.g. "Sonnet 4.6 (writing)")
  const [autoResolvedModel, setAutoResolvedModel] = useState<{ model: string; reason: string } | null>(null);

  const activeArtifact = useMemo(
    () => artifacts.find((a) => a.id === activeArtifactId) || null,
    [artifacts, activeArtifactId]
  );
  const artifactsRef = useRef(artifacts);
  artifactsRef.current = artifacts;
  const pendingArtifactSelectionRef = useRef<{ threadId: string; path: string } | null>(null);
  const activeArtifactIdRef = useRef(activeArtifactId);
  activeArtifactIdRef.current = activeArtifactId;
  const activeThreadIdRef = useRef(activeThreadId);
  activeThreadIdRef.current = activeThreadId;

  // ── Activity stream (Phase 2) ──────────────────────────────────────────
  // Transient `data-activity` parts arrive via onData. They are never persisted;
  // useActivityModel holds the current turn's events. A `routing` event marks a
  // new turn, so we reset + stamp the start time there. ChatActivity renders
  // them at the user's activity level.
  const liveActivity = useActivityModel();
  const liveActivityRef = useRef(liveActivity);
  liveActivityRef.current = liveActivity;
  const [turnStartedAt, setTurnStartedAt] = useState<number | null>(null);
  const [activityLevel, setActivityLevel] = useState<ActivityLevel>(DEFAULT_ACTIVITY_LEVEL);
  const debugStreamRef = useRef<boolean>(false);
  useEffect(() => {
    debugStreamRef.current =
      typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("debugStream") === "1";
  }, []);

  // SSR-safe: derive from defaults + activityLevel. No localStorage reads
  // during render (the page is prerendered). Per-signal toggles, when added,
  // load into state via the mount effect like activityLevel does.
  const chatConfig = useMemo<ChatConfig>(
    () => ({ ...DEFAULT_CHAT_CONFIG, verbosity: activityLevel }),
    [activityLevel],
  );

  // Ref pattern so onFinish sees current adminMode/activeThreadId — useChat
  // captures its callbacks once, so a plain closure would go stale.
  const usageRefreshRef = useRef<() => void>(() => {});
  usageRefreshRef.current = () => {
    if (adminMode && activeThreadId) refreshUsageMap(activeThreadId, { retries: 6, delayMs: 500 });
  };

  // Replace already-persisted messages with {id, role, historyRef} stubs so
  // long threads don't ship megabytes of tool outputs on every turn (the
  // server rehydrates parts from the DB, and truncates bodies past ~10MB).
  // The last message is always sent in full — it's the one not in the DB yet.
  // Reconnects (GET /api/chat/[id]/stream) report back through this ref: the
  // replay starts from the turn's first chunk, so a partial copy of the
  // assistant message has to go first; a 204 means there's no turn to rejoin.
  const reconnectResponseRef = useRef<(res: Response) => void>(() => {});
  // Bumped when the chat route accepts a POST (2xx), i.e. the server has the user message.
  const chatAcceptedSeqRef = useRef(0);
  const chatTransport = useMemo(
    () =>
      new DefaultChatTransport({
        prepareSendMessagesRequest: ({ messages: outgoing, body }) => {
          const threadId = (body as { threadId?: string } | undefined)?.threadId;
          const acked = threadId ? getPersistedHashes(threadId) : undefined;
          return { body: { ...body, messages: slimMessagesForSend(outgoing, acked) } };
        },
        fetch: async (input, init) => {
          const res = await fetch(input, init);
          if ((init?.method ?? "GET") === "GET") reconnectResponseRef.current(res);
          else if (res.ok) chatAcceptedSeqRef.current += 1;
          return res;
        },
      }),
    []
  );

  // Last time the stream delivered anything (tokens, activity, heartbeat).
  const lastStreamActivityRef = useRef(0);
  // Bumped by every failed chat request, so a caller awaiting sendMessage can tell it failed.
  const chatErrorSeqRef = useRef(0);
  const { messages, setMessages, sendMessage, status, error: chatError, stop, resumeStream, clearError } = useChat({
    id: activeThreadId,
    transport: chatTransport,
    // Batch streaming updates (~20fps) instead of re-rendering on every token.
    // Without this the whole workspace re-renders per token during streaming,
    // which saturates the main thread and makes the UI feel frozen.
    experimental_throttle: 50,
    // The status-transition effect below covers the fast path (4x250ms); this
    // longer tail catches slow post-deploy DB writes that outlive those retries.
    onFinish: () => { usageRefreshRef.current(); },
    onError: () => { chatErrorSeqRef.current += 1; },
    onData: (part) => {
      lastStreamActivityRef.current = Date.now();
      if (!isActivityDataPart(part)) return;
      const ev = part.data;
      liveActivityRef.current.ingest(ev);
      if (debugStreamRef.current) console.debug("[activity]", ev.kind, ev);
    },
  });

  // ─── Connection resilience ───
  // Turns run on the server independent of this connection, so a dropped or
  // stalled stream is recoverable: rejoin it via resumeStream(), which replays
  // the turn from its first chunk and then tails it live.
  const [connectionNotice, setConnectionNotice] = useState<"reconnecting" | "unsent" | null>(null);
  const [onlineNonce, setOnlineNonce] = useState(0);
  const statusRef = useRef(status); statusRef.current = status;
  const chatErrorRef = useRef(chatError); chatErrorRef.current = chatError;
  const resumeStreamRef = useRef(resumeStream); resumeStreamRef.current = resumeStream;
  const resumeAttemptsRef = useRef(0);
  // "drop": recovering a broken stream. "attach": opportunistic rejoin on load.
  const resumeModeRef = useRef<"drop" | "attach" | null>(null);
  const stalledRef = useRef(false);

  const isNetworkError = (err: Error | undefined) => !!err && err.name === "TypeError";

  const reconnectRespondedRef = useRef(false);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearRetry = () => {
    if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    retryTimerRef.current = null;
  };

  // A failed reconnect leaves status at "error" (the SDK ignores error→error),
  // so nothing re-renders — retries run off this timer instead of an effect.
  // Offline or hidden: wait for the online/visibility listeners below.
  const scheduleResumeRef = useRef(() => {});
  const startResume = useCallback(async (mode: "drop" | "attach") => {
    const s = statusRef.current;
    if (s === "streaming" || s === "submitted") return;
    clearRetry();
    resumeModeRef.current = mode;
    reconnectRespondedRef.current = false;
    if (mode === "drop") resumeAttemptsRef.current += 1;
    await resumeStreamRef.current();
    if (mode === "drop" && !reconnectRespondedRef.current) scheduleResumeRef.current();
  }, []);
  scheduleResumeRef.current = () => {
    if (retryTimerRef.current || !navigator.onLine || document.hidden) return;
    const delay = Math.min(1000 * 2 ** resumeAttemptsRef.current, 15_000);
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      void startResume("drop");
    }, delay);
  };

  const attachToTurnRef = useRef(() => {});
  attachToTurnRef.current = () => { void startResume("attach"); };

  // After a drop the server may have finished (and persisted) the turn while
  // we were away — reload from the DB unless that would lose local messages
  // (e.g. a send that never reached the server).
  const reloadMessagesAfterDrop = useCallback((threadId: string) => {
    fetch(`/api/threads/${threadId}`)
      .then((r) => r.ok ? r.json() : null)
      .then((data) => {
        if (!data || activeThreadIdRef.current !== threadId || !Array.isArray(data.messages)) return;
        const dbMessages: UIMessage[] = data.messages.map((m: { id: string; role: string; parts: string }) => ({
          id: m.id,
          role: m.role as "user" | "assistant",
          parts: JSON.parse(m.parts || "[]"),
        }));
        ackPersistedMessages(threadId, dbMessages);
        if (dbMessages.length >= messagesRef.current.length) {
          setMessages(dbMessages);
          clearError();
          setConnectionNotice(null);
        } else {
          setConnectionNotice("unsent");
        }
      })
      .catch(() => {});
  }, [setMessages, clearError]);

  reconnectResponseRef.current = (res) => {
    reconnectRespondedRef.current = true;
    const mode = resumeModeRef.current;
    resumeModeRef.current = null;
    if (res.status === 204) {
      const threadId = activeThreadIdRef.current;
      if (mode === "drop" && threadId) reloadMessagesAfterDrop(threadId);
      return;
    }
    if (!res.ok) return;
    const messageId = res.headers.get("X-Turn-Message-Id");
    if (!messageId) return;
    setMessages((prev) => {
      const last = prev[prev.length - 1];
      return last?.role === "assistant" && last.id === messageId ? prev.slice(0, -1) : prev;
    });
  };

  // Network failure mid-stream (or a failed reconnect): retry with backoff
  // while online and visible; the online/visibility listeners pick it up again
  // otherwise.
  useEffect(() => {
    if (status === "submitted" || status === "streaming") {
      clearRetry();
      setConnectionNotice(null);
      return;
    }
    if (status === "ready") {
      resumeAttemptsRef.current = 0;
      setConnectionNotice(null);
      if (stalledRef.current) {
        stalledRef.current = false;
        void startResume("drop");
      }
      return;
    }
    if (status !== "error" || !isNetworkError(chatError)) return;
    setConnectionNotice((n) => n ?? "reconnecting");
    scheduleResumeRef.current();
  }, [status, chatError, startResume]);

  // A stream that goes quiet (dead socket on bad wifi never errors) gets cut
  // and rejoined. The server heartbeats every 15s, so 45s of silence is a
  // dead connection, not a slow tool. Only while streaming: during "submitted"
  // the server is still preparing the turn and has nothing to send yet.
  useEffect(() => {
    if (status !== "streaming") return;
    lastStreamActivityRef.current = Date.now();
    const iv = setInterval(() => {
      if (Date.now() - lastStreamActivityRef.current < 45_000) return;
      stalledRef.current = true;
      void stop();
    }, 5000);
    return () => clearInterval(iv);
  }, [status, stop]);
  useEffect(() => {
    lastStreamActivityRef.current = Date.now();
  }, [messages]);

  // Back online or back in the foreground: retry right away and flush any
  // message persists that failed while offline.
  useEffect(() => {
    const kick = () => {
      if (document.hidden || !navigator.onLine) return;
      setOnlineNonce((n) => n + 1);
      if (statusRef.current === "error" && isNetworkError(chatErrorRef.current)) {
        resumeAttemptsRef.current = 0;
        void startResume("drop");
      }
    };
    const offline = () => { if (statusRef.current === "streaming") setConnectionNotice("reconnecting"); };
    window.addEventListener("online", kick);
    window.addEventListener("offline", offline);
    document.addEventListener("visibilitychange", kick);
    return () => {
      window.removeEventListener("online", kick);
      window.removeEventListener("offline", offline);
      document.removeEventListener("visibilitychange", kick);
    };
  }, [startResume]);

  // Leaving a thread mid-response drops only this tab's copy of the stream;
  // the server turn keeps going and is rejoined on return.
  useEffect(() => {
    const detach = stop;
    return () => {
      clearRetry();
      resumeAttemptsRef.current = 0;
      void detach();
    };
  }, [activeThreadId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Reset the live activity feed + elapsed timer at the start of each turn.
  // Driven by the status transition into "submitted" (not the routing event,
  // which can lag), so the timer always restarts at 0 and no stale phase
  // ("responding") leaks from the previous turn. rAF defers the setState out of
  // the effect body.
  const activityTurnStatusRef = useRef(status);
  useEffect(() => {
    const prev = activityTurnStatusRef.current;
    activityTurnStatusRef.current = status;
    if (status === "submitted" && prev !== "submitted" && prev !== "streaming") {
      const id = requestAnimationFrame(() => {
        liveActivityRef.current.reset();
        setTurnStartedAt(Date.now());
      });
      return () => cancelAnimationFrame(id);
    }
  }, [status]);

  // Assign timestamps to new messages that don't have one yet
  useEffect(() => {
    const now = new Date().toISOString();
    const newEntries: Record<string, string> = {};
    let changed = false;
    for (const m of messages) {
      if (!msgTimestampMap[m.id] && !newEntries[m.id]) {
        newEntries[m.id] = now;
        changed = true;
      }
    }
    if (changed) {
      setMsgTimestampMap((prev) => ({ ...prev, ...newEntries }));
    }
  }, [messages]); // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-mode router state. The chat route returns a suggestedMode +
  // modeConfidence in message metadata; we apply graduated thresholds to
  // avoid flipping out from under the user. Manual mode sets back off for
  // a few turns before the router can override again. Per-thread refs so
  // switching chats doesn't leak hysteresis state.
  const modeManualSetAtRef = useRef<Map<string, number>>(new Map());
  const modeAppliedMsgRef = useRef<Map<string, string>>(new Map());
  // Per-thread override applied right before chatBody reads activeThread.mode.
  // resolveAutoModel sets this synchronously; setThreads is async and won't
  // be reflected in the same tick.
  const modeOverrideRef = useRef<Map<string, string>>(new Map());
  const MODE_CONFIDENCE_SCHEDULE = [1.10, 1.00, 0.90, 0.80, 0.70];

  // Sync an empty active thread with the user's current default agent when it
  // changes. Once the first message is sent, agent/workspace selection is locked.
  const lastSyncedDefaultsRef = useRef<{ initialized: boolean; agent: string | null }>({ initialized: false, agent: null });
  useEffect(() => {
    if (!hydrated) return;
    const last = lastSyncedDefaultsRef.current;
    const wantAgent = defaultAgent?.id ?? null;
    const agentChanged = last.initialized && last.agent !== wantAgent;
    lastSyncedDefaultsRef.current = { initialized: true, agent: wantAgent };
    if (!agentChanged) return;
    if (!activeThreadId || messages.length > 0) return;
    const t = threads.find((x) => x.id === activeThreadId);
    if (!t) return;
    const patch: { agentId?: string | null } = {};
    if (agentChanged && wantAgent && t.agentId !== wantAgent) patch.agentId = wantAgent;
    if (Object.keys(patch).length === 0) return;
    setThreads((prev) => prev.map((x) => x.id === activeThreadId ? { ...x, ...patch } : x));
    fetch(`/api/threads/${activeThreadId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    }).catch(() => {});
  }, [hydrated, defaultAgent?.id, activeThreadId, messages.length, threads]);

  // Apply auto-mode router suggestions from message metadata. Runs after each
  // assistant message lands. Honors graduated thresholds based on how many
  // turns have passed since the user manually picked a mode.
  useEffect(() => {
    if (!activeThreadId || status === "streaming" || status === "submitted") return;
    // Find the latest assistant message with metadata.suggestedMode
    let target: { id: string; suggestedMode: string; modeConfidence: number | null } | null = null;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role !== "assistant") continue;
      const meta = (m as unknown as { metadata?: { suggestedMode?: string; modeConfidence?: number | null } }).metadata;
      if (meta?.suggestedMode) {
        target = {
          id: m.id,
          suggestedMode: meta.suggestedMode,
          modeConfidence: typeof meta.modeConfidence === "number" ? meta.modeConfidence : null,
        };
        break;
      }
    }
    if (!target) return;
    if (modeAppliedMsgRef.current.get(activeThreadId) === target.id) return;
    modeAppliedMsgRef.current.set(activeThreadId, target.id);

    const t = threads.find((x) => x.id === activeThreadId);
    const currentMode = t?.mode || "chat";
    if (currentMode === target.suggestedMode) return;

    // Graduated threshold based on turns since manual set.
    const assistantCount = messages.filter((m) => m.role === "assistant").length;
    const setAt = modeManualSetAtRef.current.get(activeThreadId);
    let threshold: number;
    if (setAt === undefined) {
      threshold = MODE_CONFIDENCE_SCHEDULE[MODE_CONFIDENCE_SCHEDULE.length - 1];
    } else {
      const turnsSince = Math.max(0, assistantCount - setAt - 1);
      threshold = MODE_CONFIDENCE_SCHEDULE[Math.min(turnsSince, MODE_CONFIDENCE_SCHEDULE.length - 1)];
    }

    const conf = target.modeConfidence;
    if (conf === null || conf < threshold) return;

    // Apply: PATCH thread + update local. Do NOT record this as a manual set.
    fetch(`/api/threads/${activeThreadId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: target.suggestedMode }),
    }).catch(() => {});
    setThreads((prev) => prev.map((x) => x.id === activeThreadId ? { ...x, mode: target.suggestedMode } : x));
  }, [messages, activeThreadId, status, threads]); // eslint-disable-line react-hooks/exhaustive-deps

  // Build body params for sendMessage calls
  function chatBody() {
    // Determine which version of the active artifact the user is viewing
    let activeArtifactVersion: { current: string; total: number; isLatest: boolean } | undefined;
    if (activeArtifact && activeArtifact.versions.length > 0) {
      const total = activeArtifact.versions.length;
      // The artifact pane tracks selectedVersion locally — we infer from content match
      const currentIdx = activeArtifact.versions.findIndex((v) => v.content === activeArtifact.content);
      const label = currentIdx >= 0 ? activeArtifact.versions[currentIdx].label || `v${currentIdx + 1}` : `v${total}`;
      activeArtifactVersion = { current: label, total, isLatest: currentIdx === total - 1 || currentIdx === -1 };
    }
    return {
      threadId: activeThreadId,
      model: selectedModel,
      hasArtifact: artifacts.length > 0,
      artifactTitle: activeArtifact?.title,
      artifactPaths: artifacts.map((a) => a.path),
      activeArtifactPath: activeArtifact?.path || null,
      primaryArtifactPath: artifacts.find((a) => a.primary)?.path || artifacts[0]?.path || null,
      activeArtifactVersion,
      skillId: activeSkillId,
      mode: (activeThreadId && modeOverrideRef.current.get(activeThreadId)) || activeThread?.mode || "chat",
      reasoningLevel: activeThread?.reasoningLevel || selectedModelMeta?.reasoning?.default || null,
      agentId: activeThread?.agentId || defaultAgent?.id || null,
    };
  }
  const isActive = status === "streaming" || status === "submitted";
  // Composer context meter: the newest reply's preflight estimate (what the next send starts from).
  const chatContext = useMemo<ContextReading | null>(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role !== "assistant") continue;
      const d = msgDebugMap[m.id];
      if (d?.contextPressure == null) continue;
      const tokens = d.contextPostCompactionTokens ?? d.contextEstimatedTokens ?? null;
      const window = d.contextWindowTokens ?? null;
      const pct = tokens != null && window ? Math.min(100, Math.round((tokens / window) * 100)) : d.contextPressure;
      return { pct, tokens, window, source: "chat" };
    }
    return null;
  }, [messages, msgDebugMap]);
  const isActiveRef = useRef(isActive);
  // The thread whose server payload has been applied (cached or fresh); until then a chat with history shows a skeleton.
  const [loadedThreadId, setLoadedThreadId] = useState<string | null>(null);
  const modelPickedAtRef = useRef(0);
  useEffect(() => { isActiveRef.current = isActive; }, [isActive]);
  /** Display name for a model id; retired ids show as-is. */
  const modelName = (id: string | null | undefined) => (id ? chatModels.find((m) => m.id === id)?.name || id : "");
  // The model that wrote the latest reply in this chat (recorded per message on the server).
  const lastUsedModel = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "assistant") return msgDebugMap[messages[i].id]?.model ?? null;
    }
    return null;
  })();
  // Esc-to-cancel: when true, the composer placeholder asks what to do instead.
  const [justInterrupted, setJustInterrupted] = useState(false);
  // Cmd/Ctrl+Enter queues messages to send after the current response finishes.
  const [queued, setQueued] = useState<string[]>([]);
  const prevActiveRef = useRef(isActive);

  // Cancel the in-progress response. The SDK keeps whatever partial text streamed
  // so far in `messages`; we drop a divider below it (same mechanism as the
  // artifact-edit dividers) so the cut reads as a transcript event rather than
  // content, then put the user at the composer to redirect.
  const handleInterrupt = useCallback((opts?: { fromVoice?: boolean }) => {
    if (!isActive) return;
    if (!opts?.fromVoice && voiceRef.current?.active && !voiceRef.current.pausedAway) {
      voiceRef.current.bargeIn({ skipStopGeneration: true });
    }
    stop();
    // Disconnects no longer abort the server turn, so stopping has to say so.
    // The user message id covers a stop sent before the turn exists ("submitted").
    if (activeThreadId) {
      const userMessageId = [...messagesRef.current].reverse().find((m) => m.role === "user")?.id;
      fetch("/api/chat/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId: activeThreadId, userMessageId }),
      }).catch(() => {});
    }
    const dividerMsg: UIMessage = {
      id: `ctx-interrupted-${Date.now()}`,
      role: "user",
      parts: [{ type: "text", text: "[Context: Interrupted]" }],
    };
    setMessages((prev) => [...prev, dividerMsg]);
    setJustInterrupted(true);
    // Don't auto-fire queued messages on a stop. Collapse them back into the
    // composer (Codex-style) so the user decides: edit + send to continue (the
    // model sees the queued text), or clear to abandon them.
    setQueued((q) => {
      if (q.length > 0) {
        setInput((cur) => {
          const merged = [...q, cur.trim()].filter(Boolean).join("\n");
          saveDraft(activeThreadIdRef.current, merged);
          return merged;
        });
      }
      return [];
    });
    if (!opts?.fromVoice) {
      setTimeout(() => { composerRef.current?.focus(); autoResize(); }, 0);
    }
  }, [isActive, stop, setMessages, activeThreadId]);

  // Esc exits workspace fullscreen first, otherwise cancels an in-progress response or active voice speech.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      // Menus, the palette, and search claim their own Escape with preventDefault.
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (effectiveFullscreenViewRef.current) {
        if (wsFullscreenBlockedRef.current || shouldIgnoreFullscreenEscape(e.target, document.activeElement, document)) {
          return;
        }
        e.preventDefault();
        setWsFullscreen(null);
        return;
      }
      if (isActive) {
        e.preventDefault();
        handleInterrupt();
        return;
      }
      const v = voiceRef.current;
      if (v?.active && !v.pausedAway && (v.state === "speaking" || v.state === "thinking")) {
        e.preventDefault();
        v.bargeIn();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isActive, handleInterrupt]);

  // Drain the queue one message at a time on the active→idle transition (sent
  // via handleSendRef so this effect doesn't depend on handleSend's identity).
  useEffect(() => {
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = isActive;
    if (wasActive && !isActive && queued.length > 0) {
      const [next, ...rest] = queued;
      setQueued(rest);
      setTimeout(() => handleSendRef.current(next), 0);
    }
  }, [isActive, queued]);

  async function refreshUsageMap(threadId: string, options?: { retries?: number; delayMs?: number }) {
    const retries = options?.retries ?? 0;
    const delayMs = options?.delayMs ?? 250;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      // Bail if the user switched threads mid-retry — entries are matched to
      // assistant messages positionally, so applying a stale thread's usage
      // to the current messages would attach metadata to the wrong bubbles.
      if (activeThreadIdRef.current !== threadId) return;
      try {
        const res = await fetch(`/api/debug/usage?threadId=${threadId}`);
        const data = res.ok ? await res.json() : null;
        if (data?.entries) {
          const assistantMsgs = messagesRef.current.filter((m) => m.role === "assistant");
          const map: Record<string, MessageDebugMeta> = {};
          for (let i = 0; i < data.entries.length && i < assistantMsgs.length; i += 1) {
            const entry = data.entries[i];
            map[assistantMsgs[i].id] = {
              model: entry.model,
              inputTokens: entry.inputTokens,
              outputTokens: entry.outputTokens,
              cacheReadTokens: entry.cacheReadTokens,
              cacheWriteTokens: entry.cacheWriteTokens,
              contextEstimatedTokens: entry.contextEstimatedTokens,
              contextPostCompactionTokens: entry.contextPostCompactionTokens,
              contextWindowTokens: entry.contextWindowTokens,
              contextPressure: entry.contextPressure,
              contextCompacted: entry.contextCompacted,
              contextCompactionTrigger: entry.contextCompactionTrigger,
            };
          }
          setMsgDebugMap(map);
          setStreamDebug(null);
          setDebugRefreshKey((key) => key + 1);
          return;
        }
      } catch {
        // quiet retry loop
      }

      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  // Auto-send skill kickoff message after state settles
  useEffect(() => {
    if (!pendingSkillSendRef.current || !activeSkillId || isActive) return;
    const msg = pendingSkillSendRef.current.text;
    pendingSkillSendRef.current = null;
    primeStreamDebug(msg)
      .then(() => materializePendingWorkspace())
      .then(() => {
        sendMessage({ text: msg }, { body: chatBody() });
      });
  }, [activeSkillId, isActive]); // eslint-disable-line react-hooks/exhaustive-deps

  const prevStatusRef = useRef(status);
  useEffect(() => {
    const wasActive = prevStatusRef.current === "streaming" || prevStatusRef.current === "submitted";
    const nowIdle = status === "ready" || status === "error";
    prevStatusRef.current = status;

    // Everyone gets the refresh: the composer's context meter reads the newest reply's usage.
    if (wasActive && nowIdle && activeThreadId) {
      refreshUsageMap(activeThreadId, { retries: 4, delayMs: 250 });
    }
  }, [status, adminMode, activeThreadId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!adminMode || !activeThreadId) return;
    // Skip brand-new threads: they aren't persisted server-side until the first
    // message hits /api/chat, so polling usage now would 404 (noisy console).
    // The after-stream poll above covers usage once messages exist.
    if (messagesRef.current.length === 0) return;
    refreshUsageMap(activeThreadId, { retries: 1, delayMs: 100 });
  }, [adminMode, activeThreadId]); // eslint-disable-line react-hooks/exhaustive-deps

  // --- Hydration ---
  useEffect(() => {
    // Start the DB request while identifying the user for scoped localStorage reads.
    const initialThreads = fetch("/api/threads")
      .then((r) => r.ok ? r.json() : null)
      .catch(() => null);
    fetch("/api/auth/me").then((r) => { if (r.ok) return r.json(); return null; }).then((u) => {
      if (!u) { setHydrated(true); setInitialThreadsLoaded(true); return; }
      setCurrentUser(u); setStorageUser(u.email);

      // Step 2: Load from localStorage (now scoped to user)
      // Consume the recovery flag exactly once per load, whether or not any
      // threads exist — a lingering flag would skip thread restore later.
      const recoverFresh = consumeRecoveryFlag();
      const localThreads = loadThreads();
      // The URL hash is authoritative: localStorage is shared across tabs,
      // so "most recent thread" may belong to another tab's session.
      const hashNav = window.location.hash ? decodeNavHash(window.location.hash) : null;
      const hashThreadId = !recoverFresh && hashNav?.view === "chat" && hashNav.threadId ? hashNav.threadId : null;
      if (localThreads.length > 0) {
        setThreads(localThreads.map(({ messages: _m, ...t }) => t));
        if (!recoverFresh) {
          const restored = (hashThreadId && localThreads.find((t) => t.id === hashThreadId)) || localThreads[0];
          setActiveThreadId(hashThreadId || restored.id);
          setSelectedModel(restored.model || "auto");
        }
      }
      setHydrated(true);

      // Apply the DB result after user-scoped local state is restored.
      initialThreads
        .then((dbThreads: Array<{ id: string; title: string; model: string; updated_at: string; project_id: string | null; starred: number; voice_id?: string | null; writing_style_id?: string | null; mode?: string | null; reasoning_level?: string | null; agent_id?: string | null; workspace_id?: string | null; is_private?: number | null }> | null) => {
          if (!dbThreads) return;
          if (dbThreads.length > 0) {
            const mapped: ChatThread[] = dbThreads.map((t) => ({
              id: t.id,
              title: t.title || "New chat",
              updatedAt: t.updated_at,
              model: t.model || "auto",
              projectId: t.project_id,
              starred: !!(t.starred),
              mode: t.mode || "chat",
              reasoningLevel: (t.reasoning_level as ReasoningLevel | null) || null,
              agentId: t.agent_id || null,
              workspaceId: t.workspace_id || null,
              readOnly: false,
              privateMark: t.is_private ?? null,
            }));
            // Mark all DB threads as synced
            for (const t of mapped) dbSyncedThreadsRef.current.add(t.id);
            const currentActive = mapped.find((t) => t.id === localThreads[0]?.id);
            if (consumeRecoveryFlag()) {
              // Recovering from a crash: open a fresh thread instead of the
              // last active one (which is what crashed the page).
              const id = createId(), now = new Date().toISOString();
              const thread: ChatThread = { id, title: "New chat", updatedAt: now, model: "auto", projectId: null, starred: false, mode: "chat", reasoningLevel: null, agentId: null, workspaceId: null, readOnly: false };
              setThreads([thread, ...mapped]);
              setActiveThreadId(id);
              setSelectedModel("auto");
              fetch("/api/threads", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, title: "New chat", model: "auto", agentId: null, workspaceId: null }) })
                .then((r) => { if (r.ok || r.status === 409) dbSyncedThreadsRef.current.add(id); else console.warn("[Stranger Agents] Recovery thread creation failed:", r.status); })
                .catch((err) => console.warn("[Stranger Agents] Recovery thread creation error:", err));
            } else {
              setThreads(mapped);
              // A hash-selected thread always stands, even when absent from
              // the list (it may be a shared thread loaded by direct access).
              if (hashThreadId) {
                // With no local copies the hash wasn't applied above (e.g. a colleague's chat link in a fresh browser).
                setActiveThreadId(hashThreadId);
                const hashThread = mapped.find((t) => t.id === hashThreadId);
                if (hashThread) setSelectedModel(hashThread.model || "auto");
              } else if (!currentActive && mapped.length > 0) {
                setActiveThreadId(mapped[0].id);
                setSelectedModel(mapped[0].model || "auto");
              }
            }
            if (!userGet("agents-migrated")) {
              const withMessages = localThreads.filter((t) => t.messages.length > 0);
              if (withMessages.length > 0) {
                setMigrationCount(withMessages.length);
                setShowMigration(true);
              }
            }
          } else {
            if (localThreads.length > 0 && !userGet("agents-migrated")) {
              const withMessages = localThreads.filter((t) => t.messages.length > 0);
              if (withMessages.length > 0) {
                setMigrationCount(withMessages.length);
                setShowMigration(true);
              }
            }
            if (hashThreadId && localThreads.length === 0) {
              // No chats of their own yet, but they followed a link to one (e.g. a colleague's, read-only).
              setActiveThreadId(hashThreadId);
            } else if (localThreads.length === 0 || recoverFresh) {
              const id = createId(), now = new Date().toISOString();
              // agentId stays null; activeAgent and the send path fall back to defaultAgent.
              const thread: ChatThread = { id, title: "New chat", updatedAt: now, model: "auto", projectId: null, starred: false, mode: "chat", reasoningLevel: null, agentId: null, workspaceId: null, readOnly: false };
              setThreads([thread, ...localThreads.map(({ messages: _m, ...t }) => t)]);
              setActiveThreadId(id);
              setSelectedModel("auto");
              saveThreads([{ ...thread, messages: [] }, ...localThreads], id);
              fetch("/api/threads", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, title: "New chat", model: "auto", agentId: null, workspaceId: null }) })
                .then((r) => { if (r.ok || r.status === 409) dbSyncedThreadsRef.current.add(id); else console.warn("[Stranger Agents] Initial thread creation failed:", r.status); })
                .catch((err) => console.warn("[Stranger Agents] Initial thread creation error:", err));
            }
          }
        })
        .catch((err) => console.warn("[Stranger Agents] Thread hydration error:", err))
        .finally(() => setInitialThreadsLoaded(true));

    }).catch(() => { setHydrated(true); setInitialThreadsLoaded(true); });

    // Load modes
    fetch("/api/modes").then((r) => r.json()).then((d) => setModes(d.modes || [])).catch(() => {});

    // Load available models (dynamic from autohub if configured)
    fetch("/api/models").then((r) => r.json()).then((data) => {
      if (Array.isArray(data.models) && data.models.length > 0) {
        setChatModels(data.models);
        const visibleModels = data.models.filter((m: ChatModel) => !m.hiddenInPicker);
        // If current selection isn't in the new list, pick the first
        if (!visibleModels.some((m: ChatModel) => m.id === selectedModel)) {
          setSelectedModel(visibleModels[0]?.id || data.models[0].id);
        }
      }
    }).catch(() => {});

    pendingNewChatRef.current = decodeNewChatHash(pendingNewChatHash());
    // The stash serves only the first app load after sign-in; one this load won't use is stale.
    if (!pendingNewChatRef.current) clearNewChatStash();
    // Restore view from URL hash
    if (window.location.hash && !pendingNewChatRef.current) {
      const nav = decodeNavHash(window.location.hash);
      if (nav.view === "chat" && nav.threadId) {
        setActiveThreadId(nav.threadId);
      } else if (nav.legacyChatsSearch) {
        pendingLegacyChatsRef.current = nav.legacyChatsSearch;
      } else if (nav.view !== "chat") {
        setCenterView(nav.view);
        if (nav.view === "apps") setActiveAppId(nav.appId ?? null);
      }
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Load messages and artifacts when thread changes
  useEffect(() => {
    if (!hydrated || !activeThreadId) return;
    processedToolCallsRef.current.clear();
    setMsgDebugMap({});
    setStreamDebug(null);
    function loadToolCalls(msgs: UIMessage[]) {
      for (const msg of msgs) {
        if (msg.role !== "assistant") continue;
        for (const part of (msg.parts || [])) {
          if (
            (part.type === "tool-updateArtifact" ||
              part.type === "tool-patchArtifact" ||
              part.type === "tool-writeFile" ||
              part.type === "tool-editFile" ||
              part.type === "tool-patchFile" ||
              (part.type.startsWith("tool-") && "toolName" in part && (
                WORKSPACE_WRITE_TOOLS.has((part as { toolName: string }).toolName) ||
                WORKSPACE_PATCH_TOOLS.has((part as { toolName: string }).toolName)
              ))) &&
            "toolCallId" in part
          ) {
            processedToolCallsRef.current.add((part as { toolCallId: string }).toolCallId);
          }
        }
      }
    }

    // Try localStorage first (instant)
    const s = loadThreads();
    const localThread = s.find((t) => t.id === activeThreadId);
    if (localThread && localThread.messages.length > 0) {
      setMessages(localThread.messages);
      loadToolCalls(localThread.messages);
    }

    // Load artifacts from localStorage (instant)
    const threadArtifacts = getArtifactsForThread(activeThreadId);
    const requestedArtifactPath = pendingArtifactSelectionRef.current?.threadId === activeThreadId
      ? pendingArtifactSelectionRef.current.path
      : null;
    const requestedLocalArtifact = requestedArtifactPath
      ? threadArtifacts.find((artifact) => artifact.path === requestedArtifactPath)
      : null;
    setArtifacts(threadArtifacts);
    setActiveArtifactId(requestedLocalArtifact?.id || (threadArtifacts.length > 0 ? threadArtifacts[threadArtifacts.length - 1].id : null));
    if (requestedLocalArtifact) {
      pendingArtifactSelectionRef.current = null;
      if (!layout.artifactOpen) layout.toggleArtifact();
    }
    // Unsent files wait in the chat they were added to (uploads keep going); this chat gets its own back.
    // A recording in progress carries on and attaches to whichever chat is open when it stops.
    const leaving = pendingOwnerRef.current;
    if (leaving !== activeThreadId) {
      if (leaving) {
        if (pendingFilesRef.current.length) stashedPendingRef.current.set(leaving, pendingFilesRef.current);
        else stashedPendingRef.current.delete(leaving);
      }
      const restored = stashedPendingRef.current.get(activeThreadId) ?? [];
      stashedPendingRef.current.delete(activeThreadId);
      pendingOwnerRef.current = activeThreadId;
      pendingFilesRef.current = restored;
      setPendingFiles(restored);
    }
    setAttachments([]);

    // Then fetch from DB (source of truth, non-blocking). Aborted when the user
    // switches away first, so a slow response can't land in the wrong chat.
    const loadController = new AbortController();
    const loadStartedAt = Date.now();
    const threadId = activeThreadId;
    // Applies a thread payload: the session-cached copy first (instant), then
    // the fresh one. Only the fresh one rejoins a running turn.
    const apply = (data: LoadedThread, fresh: boolean) => {
        if (!data || loadController.signal.aborted) return;
        const readOnly = !!data.access?.readOnly;
        if (data.thread) {
          setThreads((prev) => {
            const exists = prev.some((thread) => thread.id === activeThreadId);
            const mapped: ChatThread = {
              id: data.thread.id,
              title: data.thread.title || "New chat",
              updatedAt: data.thread.updated_at,
              model: data.thread.model || "auto",
              projectId: data.thread.project_id,
              starred: !!data.thread.starred,
              mode: data.thread.mode || "chat",
              reasoningLevel: (data.thread.reasoning_level as ReasoningLevel | null) || null,
              agentId: data.thread.agent_id || null,
              workspaceId: data.thread.workspace_id || null,
              readOnly,
              ownerName: data.access?.ownerName ?? null,
              privateMark: (data.thread.is_private as number | null | undefined) ?? null,
              isPrivate: data.access?.private,
              privateDefault: data.access?.privateDefault,
              sessionHarness: data.session?.harness ?? null,
              denied: false,
              adminOnly: data.access?.readHold === "admin_workspace",
            };
            // The cached copy can predate a rename the list already shows, so only the fresh one sets the title.
            return exists ? prev.map((thread) => thread.id === activeThreadId ? { ...thread, ...mapped, title: fresh ? mapped.title : thread.title } : thread) : [mapped, ...prev];
          });
          // The server saves each chat's model on send; restore it unless a reply is
          // streaming or the user picked a model while this load was in flight.
          if (!isActiveRef.current && modelPickedAtRef.current < loadStartedAt) setSelectedModel(data.thread.model || "auto");
        }
        // Load messages from DB if available
        if (Array.isArray(data.messages) && data.messages.length > 0) {
          const usageMapFromDb: Record<string, MessageDebugMeta> = {};
          const timestampsFromDb: Record<string, string> = {};
          const dbMessages: UIMessage[] = data.messages.map((m: { id: string; role: string; parts: string; usage?: string | null; created_at?: string }) => {
            if (m.usage) {
              try {
                const usage = JSON.parse(m.usage);
                usageMapFromDb[m.id] = {
                  model: usage.model,
                  inputTokens: usage.inputTokens,
                  outputTokens: usage.outputTokens,
                  cacheReadTokens: usage.cacheReadTokens,
                  cacheWriteTokens: usage.cacheWriteTokens,
                  contextEstimatedTokens: usage.contextEstimatedTokens,
                  contextPostCompactionTokens: usage.contextPostCompactionTokens,
                  contextWindowTokens: usage.contextWindowTokens,
                  contextPressure: usage.contextPressure,
                  contextCompacted: usage.contextCompacted,
                  contextCompactionTrigger: usage.contextCompactionTrigger,
                };
              } catch {
                // ignore malformed usage payloads
              }
            }
            if (m.created_at) {
              timestampsFromDb[m.id] = m.created_at;
            }
            return {
              id: m.id,
              role: m.role as "user" | "assistant",
              parts: JSON.parse(m.parts || "[]"),
            };
          });
          // These parts just came from the DB — record them as persisted so
          // the chat transport can send historyRef stubs instead of full parts.
          ackPersistedMessages(activeThreadId, dbMessages);
          // Use DB messages if they have more than localStorage (DB may have server-persisted assistant messages)
          if (dbMessages.length >= (localThread?.messages.length || 0) || readOnly) {
            setMessages(dbMessages);
            loadToolCalls(dbMessages);
            setMsgDebugMap(usageMapFromDb);
            setMsgTimestampMap(timestampsFromDb);
            // Update localStorage cache
            if (!readOnly) {
              const stored = loadThreads();
              const idx = stored.findIndex((t) => t.id === activeThreadId);
              if (idx >= 0) {
                stored[idx].messages = dbMessages;
                saveThreads(stored, activeThreadId);
              }
            }
          }
        }
        // Load artifacts from DB
        if (Array.isArray(data.artifacts) && data.artifacts.length > 0) {
          const dbArtifacts: Artifact[] = data.artifacts.map(
            (a: { id: string; thread_id: string; path: string; title: string; content: string; content_type: string; render_mode: Artifact["renderMode"] | null; versions: string; is_primary: number; skill_id: string | null; created_at: string; updated_at: string }) => ({
              id: a.id,
              threadId: a.thread_id,
              path: a.path || "document.md",
              title: a.title || "",
              content: a.content || "",
              contentType: a.content_type || "markdown",
              renderMode: a.render_mode || undefined,
              versions: JSON.parse(a.versions || "[]"),
              primary: a.is_primary === 1,
              createdAt: a.created_at,
              updatedAt: a.updated_at,
              skillId: a.skill_id || undefined,
            })
          );
          const cachedArtifacts = loadArtifacts();
          const otherThreadArtifacts = cachedArtifacts.filter((a) => a.threadId !== activeThreadId);
          saveArtifacts([...otherThreadArtifacts, ...dbArtifacts]);
          setArtifacts(dbArtifacts);
          setActiveArtifactId((prevId) => {
            const requested = pendingArtifactSelectionRef.current?.threadId === activeThreadId
              ? pendingArtifactSelectionRef.current.path
              : null;
            if (requested) {
              const requestedArtifact = dbArtifacts.find((a) => a.path === requested);
              if (requestedArtifact) {
                pendingArtifactSelectionRef.current = null;
                if (!layout.artifactOpen) layout.toggleArtifact();
                return requestedArtifact.id;
              }
            }
            const currentArtifacts = artifactsRef.current;
            const currentPath = currentArtifacts.find((a) => a.id === prevId)?.path;
            if (currentPath) {
              const replacement = dbArtifacts.find((a) => a.path === currentPath);
              if (replacement) return replacement.id;
            }
            if (prevId && dbArtifacts.some((a) => a.id === prevId)) return prevId;
            return dbArtifacts.length > 0 ? dbArtifacts[dbArtifacts.length - 1].id : null;
          });
        }
        // Load attachments from DB
        if (Array.isArray(data.attachments)) {
          setAttachments(data.attachments);
        }
        if (fresh && adminMode) {
          setDebugRefreshKey((key) => key + 1);
        }
        // Rejoin a response still running on the server (started in another
        // tab, or before a reload or thread switch). Skip session chats (they
        // never use /api/chat/:id/stream) and idle regular chats once inbox is loaded.
        const isSessionThread = Boolean(data.session?.harness || inboxStatesRef.current.get(threadId)?.harness);
        const shouldAttachTurn = shouldAttachChatTurn({
          isSessionThread,
          inboxLoaded: inboxLoadedRef.current,
          inboxRow: inboxStatesRef.current.get(threadId),
        });
        if (fresh && !readOnly && shouldAttachTurn) attachToTurnRef.current();
    };
    // Paint hydrated own session chats immediately while still revalidating
    // thread metadata (privacy, workspace, title, project) in the background.
    const existingThread = threadsRef.current.find((t) => t.id === threadId);
    const inboxRow = inboxStatesRef.current.get(threadId);
    if (inboxRow?.harness && existingThread && !existingThread.readOnly && dbSyncedThreadsRef.current.has(threadId)) {
      setLoadedThreadId(threadId);
    }
    const cached = getCachedThread(threadId);
    if (cached) apply(cached, false);
    void fetchThread(threadId).then((data) => {
      if (loadController.signal.aborted) return;
      setLoadedThreadId(threadId);
      if (data) apply(data, true);
      // A 404 for a chat of this user's own (e.g. not saved yet) isn't a refusal.
      else if (wasDenied(threadId) && !threadsRef.current.some((t) => t.id === threadId && !t.readOnly)) {
        // Someone else's chat this user can't (or can no longer) read: drop anything shown from the cache.
        setMessages([]);
        setArtifacts([]);
        setThreads((prev) => {
          const base = prev.find((t) => t.id === threadId);
          const denied: ChatThread = { ...(base ?? { id: threadId, updatedAt: new Date().toISOString(), model: "auto", projectId: null, starred: false, mode: "chat", reasoningLevel: null, agentId: null }), title: "Chat unavailable", readOnly: true, denied: true, sessionHarness: null };
          return base ? prev.map((t) => t.id === threadId ? denied : t) : [denied, ...prev];
        });
      }
    });
    return () => loadController.abort();
  }, [activeThreadId, hydrated, adminMode]); // eslint-disable-line react-hooks/exhaustive-deps

  // Poll for external artifact changes (e.g., from CLI or API); session chats don't use DB artifacts.
  useEffect(() => {
    if (!activeThreadId || !hydrated) return;
    const interval = setInterval(() => {
      if (document.hidden || activeSessionHarnessRef.current) return;
      fetch(`/api/threads/${activeThreadId}/artifacts`)
        .then((r) => r.ok ? r.json() : null)
        .then((dbArtifacts) => {
          if (!Array.isArray(dbArtifacts) || dbArtifacts.length === 0) return;

          // Detect external changes and update artifacts + inject context in one pass
          const activeArtifactPath =
            artifactsRef.current.find((a) => a.id === activeArtifactIdRef.current)?.path || null;

          setArtifacts((prev) => {
            const prevMap = new Map(prev.map((a) => [a.path, a]));
            let changed = false;
            const merged: Artifact[] = [];
            const externalChanges: Artifact[] = [];
            for (const a of dbArtifacts) {
              const mapped: Artifact = {
                id: a.id, threadId: a.thread_id, path: a.path,
                title: a.title || "", content: a.content || "",
                contentType: a.content_type || "markdown",
                renderMode: a.render_mode || undefined,
                versions: JSON.parse(a.versions || "[]"),
                primary: a.is_primary === 1,
                createdAt: a.created_at, updatedAt: a.updated_at,
                skillId: a.skill_id || undefined,
              };
              const existing = prevMap.get(mapped.path);
              if (!existing) {
                changed = true;
                externalChanges.push(mapped);
                merged.push(mapped);
              } else if (existing.updatedAt !== mapped.updatedAt && existing.content !== mapped.content) {
                changed = true;
                externalChanges.push(mapped);
                merged.push(mapped);
              } else {
                merged.push({ ...existing, id: mapped.id, primary: mapped.primary, updatedAt: mapped.updatedAt, createdAt: mapped.createdAt, versions: mapped.versions, title: mapped.title, contentType: mapped.contentType, renderMode: mapped.renderMode, skillId: mapped.skillId });
              }
              prevMap.delete(mapped.path);
            }
            for (const remaining of prevMap.values()) merged.push(remaining);

            // Inject [Context:] messages for external changes and persist to DB
            if (externalChanges.length > 0) {
              const contextMsgs = externalChanges.map((a) => ({
                id: `ctx-ext-${a.id}-${Date.now()}`,
                role: "user" as const,
                parts: [{ type: "text" as const, text: `[Context: "${a.path}" was updated externally. Current content below]\n\n${a.content}` }],
              }));
              setMessages((prevMsgs) => [...prevMsgs, ...contextMsgs]);
              // Persist to DB so they survive refresh and get sent to the model
              ensureThreadInDb(activeThreadId).then((ok) => {
                if (!ok) return;
                persistMessagesToDb(activeThreadId, contextMsgs.map((m) => ({ id: m.id, role: m.role, parts: m.parts })))
                  .catch((err) => console.warn("[Stranger Agents] Context message persist error:", err));
              });
            }

            const idsMatch = prev.every((p, i) => merged[i]?.id === p.id);
            if (!changed && merged.length === prev.length && idsMatch) return prev;
            // Sync to localStorage so saveUserVersion/loadArtifacts can find them
            // Merge with existing localStorage (which may have artifacts from other threads)
            const existing = loadArtifacts();
            const otherThreadArtifacts = existing.filter((a) => a.threadId !== activeThreadId);
            saveArtifacts([...otherThreadArtifacts, ...merged]);
            return merged;
          });
          setActiveArtifactId((prevId) => {
            if (!activeArtifactPath) return prevId;
            const replacement = dbArtifacts.find((a) => a.path === activeArtifactPath);
            return replacement ? replacement.id : prevId;
          });
        })
        .catch(() => {});
    }, 5000);
    return () => clearInterval(interval);
  }, [activeThreadId, hydrated]);

  // ─── Disk-workspace artifacts: metadata listing + lazy single-file content ───
  const activeWorkspaceId = activeThread?.workspaceId ?? null;
  const activeWorkspaceThreadId = activeWorkspaceId && activeThreadId ? activeThreadId : null;
  const wsArtifactsWorkspaceRef = useRef<string | null>(null);
  const wsRefreshSeqRef = useRef(0);
  const wsArtifactMtimesRef = useRef<Map<string, number>>(new Map());
  const wsArtifactMetaRef = useRef<Map<string, { size: number; mtime: number }>>(new Map());
  const wsArtifactLoadedMtimesRef = useRef<Map<string, number>>(new Map());

  const refreshWsArtifacts = useCallback(async (threadId: string, expectedWorkspaceId: string | null): Promise<boolean> => {
    const seq = ++wsRefreshSeqRef.current;
    const res = await fetch(`/api/threads/${threadId}/workspace-artifacts`);
    if (!res.ok) return false;
    const data = (await res.json()) as { workspaceId?: string; writable?: boolean; files?: Array<{ path: string; name: string; size: number; mtime: number }> };
    // Ignore stale listings that arrive after switching to another workspace.
    if (seq !== wsRefreshSeqRef.current || wsArtifactsWorkspaceRef.current !== expectedWorkspaceId) return false;
    if (data.workspaceId && expectedWorkspaceId && data.workspaceId !== expectedWorkspaceId) return false;
    const files = Array.isArray(data.files) ? data.files : [];
    setWsArtifactsWritable(!!data.writable);
    const prevMtimes = wsArtifactMtimesRef.current;
    const nextMtimes = new Map(files.map((f) => [f.path, f.mtime]));
    const nextMeta = new Map(files.map((f) => [f.path, { size: f.size, mtime: f.mtime }]));
    const changed = files.filter((f) => prevMtimes.get(f.path) !== f.mtime);
    const removed = [...prevMtimes.keys()].filter((p) => !nextMtimes.has(p));
    wsArtifactMtimesRef.current = nextMtimes;
    wsArtifactMetaRef.current = nextMeta;
    for (const f of changed) wsArtifactLoadedMtimesRef.current.delete(f.path);
    for (const p of removed) wsArtifactLoadedMtimesRef.current.delete(p);
    if (!changed.length && !removed.length) return false;
    setWsArtifacts((prev) => {
      const prevByPath = new Map(prev.map((a) => [a.path, a]));
      const next: Artifact[] = [];
      for (const f of files) {
        const existing = prevByPath.get(f.path);
        if (existing && prevMtimes.get(f.path) === f.mtime) {
          next.push(existing);
        } else {
          const content = !isBinaryArtifactPath(f.path) && existing ? existing.content : "";
          const rebuilt = wsFileToArtifact(threadId, f.path, content, { mtime: f.mtime });
          next.push(existing ? carryWorkspaceVersions(existing, rebuilt) : rebuilt);
        }
      }
      return next;
    });
    return true;
  }, []);

  const wsActiveArtifact = wsArtifacts.find((a) => a.id === wsActiveArtifactId) || null;
  const wsActivePath = wsActiveArtifact && !isBinaryArtifactPath(wsActiveArtifact.path) ? wsActiveArtifact.path : null;
  const wsActiveUpdatedAt = wsActiveArtifact?.updatedAt ?? null;

  // Detect artifact tool calls from messages (deduplicated by toolCallId)
  // Maps toolCallId → version index for jumping to specific versions on click
  const toolCallVersionMap = useRef(new Map<string, { path: string; versionIndex: number }>());
  const processedToolCallsRef = useRef(new Set<string>());
  useEffect(() => {
    if (!activeThreadId || !messages.length) return;
    for (const msg of messages) {
      if (msg.role !== "assistant") continue;
      for (const part of msg.parts) {
        const toolName = part.type.startsWith("tool-")
          ? part.type.replace(/^tool-/, "")
          : ("toolName" in part ? (part as { toolName: string }).toolName : "");
        // Disk-workspace thread: file writes live on disk, not in the thread
        // artifact store. Update the workspace artifacts pane + file tree
        // instead of localStorage/DB artifact state.
        if (
          activeWorkspaceThreadId &&
          (WORKSPACE_WRITE_TOOLS.has(toolName) || WORKSPACE_PATCH_TOOLS.has(toolName)) &&
          "toolCallId" in part &&
          "output" in part &&
          part.output &&
          typeof part.output === "object" &&
          ["artifact_update", "file_write", "artifact_patch", "file_patch"].includes((part.output as Record<string, unknown>).action as string)
        ) {
          const toolCallId = (part as { toolCallId: string }).toolCallId;
          if (processedToolCallsRef.current.has(toolCallId)) continue;
          processedToolCallsRef.current.add(toolCallId);
          setWorkspaceFilesNonce((n) => n + 1);
          const out = part.output as { path?: string; title?: string; content?: string; contentType?: string; renderMode?: Artifact["renderMode"] };
          const wsPath = (out.path || "").replace(/^\/+/, "");
          if (wsPath.startsWith("artifacts/") && typeof out.content === "string") {
            const mapped = wsFileToArtifact(activeWorkspaceThreadId, wsPath, out.content, {
              title: out.title,
              contentType: out.contentType,
              renderMode: out.renderMode,
            });
            const nowMs = Date.now();
            wsArtifactMtimesRef.current.set(wsPath, nowMs);
            wsArtifactLoadedMtimesRef.current.set(wsPath, nowMs);
            setWsArtifacts((prev) => [...prev.filter((a) => a.path !== wsPath), carryWorkspaceVersions(prev.find((a) => a.path === wsPath), mapped)]);
            if (canUseWorkspaceFiles(activeThread?.workspaceId)) {
              setWsOpenPath({ path: wsPath, nonce: Date.now() });
              setWsFileFrom("all");
              showWsView("files");
            } else {
              setWsActiveArtifactId(mapped.id);
              showWsView("artifacts");
            }
            if (!layout.artifactOpen) layout.toggleArtifact();
          }
          continue;
        }
        if (
          (WORKSPACE_WRITE_TOOLS.has(toolName) || (part.type.startsWith("tool-") && "toolName" in part && WORKSPACE_WRITE_TOOLS.has((part as { toolName: string }).toolName))) &&
          "toolCallId" in part &&
          "output" in part &&
          part.output &&
          typeof part.output === "object" &&
          "action" in (part.output as Record<string, unknown>) &&
          ["artifact_update", "file_write"].includes((part.output as Record<string, unknown>).action as string)
        ) {
          const toolCallId = (part as { toolCallId: string }).toolCallId;
          if (processedToolCallsRef.current.has(toolCallId)) continue;
          processedToolCallsRef.current.add(toolCallId);
          const out = part.output as {
            path?: string;
            title?: string;
            content?: string;
            contentType?: string;
            renderMode?: Artifact["renderMode"];
            artifactId?: string;
            versions?: Artifact["versions"];
            timestamp?: string;
          };
          const title = out.title || "document";
          const rawContent = out.content || "";
          const path = out.path || title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") + ".md";
          const content = sanitizeArtifact(rawContent, path, out.contentType);

          // Capture old content before upsert for diff view
          const existingArtifact = getArtifactsForThread(activeThreadId).find((a) => a.path === path);
          const oldContent = existingArtifact?.content;
          const isUpdate = !!existingArtifact;

          const localUpdated = upsertArtifact(activeThreadId, path, title, content, out.contentType || "markdown", out.renderMode);
          const updated = {
            ...localUpdated,
            id: out.artifactId || localUpdated.id,
            versions: Array.isArray(out.versions) ? out.versions : localUpdated.versions,
            updatedAt: out.timestamp || localUpdated.updatedAt,
          };
          toolCallVersionMap.current.set(toolCallId, { path, versionIndex: updated.versions.length - 1 });
          setArtifacts((prev) => {
            // Deduplicate by both id AND path to prevent stale duplicates
            const next = prev.filter((a) => a.id !== updated.id && a.path !== updated.path);
            return [...next, updated];
          });
          setActiveArtifactId(updated.id);
          // Auto-open artifact pane if closed
          if (!layout.artifactOpen) layout.toggleArtifact();

          // Show diff view if enabled and this is an update (not first creation)
          if (showDiffsEnabled && isUpdate && oldContent !== undefined && oldContent !== content) {
            setPendingDiff({
              artifactId: updated.id,
              path: updated.path,
              oldContent,
              newContent: content,
            });
          }
        }
        // Handle patchFile / patchArtifact tool calls
        if (
          (WORKSPACE_PATCH_TOOLS.has(toolName) || (part.type.startsWith("tool-") && "toolName" in part && WORKSPACE_PATCH_TOOLS.has((part as { toolName: string }).toolName))) &&
          "toolCallId" in part &&
          "output" in part &&
          part.output &&
          typeof part.output === "object" &&
          "action" in (part.output as Record<string, unknown>) &&
          ["artifact_patch", "file_patch"].includes((part.output as Record<string, unknown>).action as string)
        ) {
          const toolCallId = (part as { toolCallId: string }).toolCallId;
          if (processedToolCallsRef.current.has(toolCallId)) continue;
          processedToolCallsRef.current.add(toolCallId);
          const out = part.output as {
            path?: string;
            title?: string;
            content?: string;
            contentType?: string;
            renderMode?: Artifact["renderMode"];
            artifactId?: string;
            versions?: Artifact["versions"];
            operations?: Array<{ type: string; search: string; replace: string }>;
            contentChanged?: boolean;
            timestamp?: string;
          };
          const patchPath = out.path || "";
          const operations = out.operations || [];

          // Find the existing artifact by path
          const allArtifacts = getArtifactsForThread(activeThreadId);
          const existing = allArtifacts.find((a) => a.path === patchPath);
          if (existing) {
            const oldPatchContent = existing.content;
            let content =
              typeof out.content === "string"
                ? out.content
                : existing.content;

            if (typeof out.content !== "string") {
              for (const op of operations) {
                if (op.type === "replace" && content.includes(op.search)) {
                  content = content.replace(op.search, op.replace);
                }
              }
            }
            content = sanitizeArtifact(content, patchPath, existing.contentType);
            const contentChanged =
              typeof out.contentChanged === "boolean"
                ? out.contentChanged
                : oldPatchContent !== content;
            const updated =
              typeof out.content === "string"
                ? {
                    ...existing,
                    id: out.artifactId || existing.id,
                    title: out.title || existing.title,
                    content,
                    contentType: out.contentType || existing.contentType,
                    renderMode: out.renderMode || existing.renderMode,
                    versions: Array.isArray(out.versions) ? out.versions : existing.versions,
                    updatedAt: out.timestamp || new Date().toISOString(),
                  }
                : upsertArtifact(activeThreadId, patchPath, existing.title, content, existing.contentType, existing.renderMode);

            toolCallVersionMap.current.set(toolCallId, {
              path: patchPath,
              versionIndex: Math.max(0, updated.versions.length - 1),
            });
            setArtifacts((prev) => {
              const next = prev.filter((a) => a.id !== updated.id && a.path !== updated.path);
              const merged = [...next, updated];
              const cached = loadArtifacts();
              const otherThreadArtifacts = cached.filter((a) => a.threadId !== activeThreadId);
              saveArtifacts([...otherThreadArtifacts, ...merged]);
              return merged;
            });
            setActiveArtifactId(updated.id);
            if (!layout.artifactOpen) layout.toggleArtifact();
            // Show diff view for patches too
            if (showDiffsEnabled && contentChanged && oldPatchContent !== content) {
              setPendingDiff({
                artifactId: updated.id,
                path: updated.path,
                oldContent: oldPatchContent,
                newContent: content,
              });
            }
          }
        }

      }
    }
  }, [messages]); // eslint-disable-line react-hooks/exhaustive-deps


  // --- Persist to localStorage ---
  const messagesRef = useRef(messages); messagesRef.current = messages;

  // Background jobs post their result as an assistant message (id job-<run>-result).
  // When a job in this thread settles, pull that message in; while a turn is
  // streaming, defer until it finishes so useChat's state isn't clobbered.
  const pendingJobSyncRef = useRef(false);
  const chatStatusRef = useRef(status); chatStatusRef.current = status;
  const syncJobMessages = useCallback(() => {
    const threadId = activeThreadIdRef.current;
    if (!threadId) return;
    if (chatStatusRef.current === "streaming" || chatStatusRef.current === "submitted") {
      pendingJobSyncRef.current = true;
      return;
    }
    pendingJobSyncRef.current = false;
    fetch(`/api/threads/${threadId}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!data || !Array.isArray(data.messages) || activeThreadIdRef.current !== threadId) return;
        const have = new Set(messagesRef.current.map((m) => m.id));
        const rows = (data.messages as Array<{ id: string; role: string; parts: string; created_at?: string }>)
          .filter((m) => m.role === "assistant" && m.id.startsWith("job-") && !have.has(m.id));
        if (!rows.length) return;
        const added = rows.map((m) => ({ id: m.id, role: "assistant" as const, parts: JSON.parse(m.parts || "[]") }));
        ackPersistedMessages(threadId, added);
        setMessages((prev) => [...prev, ...added.filter((m) => !prev.some((p) => p.id === m.id))]);
        setMsgTimestampMap((prev) => {
          const next = { ...prev };
          for (const m of rows) if (m.created_at) next[m.id] = m.created_at;
          return next;
        });
      })
      .catch(() => {});
  }, [setMessages]);
  useEffect(() => {
    if (status === "ready" && pendingJobSyncRef.current) syncJobMessages();
  }, [status, syncJobMessages]);
  const threadsRef = useRef(threads); threadsRef.current = threads;
  useEffect(() => {
    if (!hydrated || !activeThreadId || messages.length === 0) return;
    const timer = setTimeout(() => {
      const cur = messagesRef.current;
      const currentThreads = threadsRef.current;
      const thread = currentThreads.find((t) => t.id === activeThreadId);
      if (!thread) return; // Thread was deleted, skip persist

      // Title from the first real user message after the last /clear fence.
      let fence = -1;
      cur.forEach((m, i) => { if (m.role === "user" && getMessageText(m) === CLEAR_MARKER) fence = i; });
      const firstUser = cur.slice(fence + 1).find((m) => m.role === "user" && !getMessageText(m).startsWith("[Context:"));
      const title = thread.title === "New chat" && firstUser ? buildTitle(getMessageText(firstUser)) : thread.title;
      const now = new Date().toISOString();

      // Update localStorage cache
      const stored = loadThreads();
      const idx = stored.findIndex((t) => t.id === activeThreadId);
      if (idx >= 0) {
        stored[idx] = { ...stored[idx], title, updatedAt: now, model: selectedModel, messages: cur };
        saveThreads(stored, activeThreadId);
      }

      // Update React state (only if title changed)
      if (title !== thread.title) {
        setThreads((prev) => prev.map((t) => t.id === activeThreadId ? { ...t, title, updatedAt: now } : t));
      }

      // Also update title in DB (ensure thread exists first)
      if (title !== thread.title) {
        ensureThreadInDb(activeThreadId).then((ok) => {
          if (!ok) return;
          fetch(`/api/threads/${activeThreadId}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ title }),
          }).catch((err) => console.warn("[Stranger Agents] Title update error:", err));
        });
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [messages.length, status, hydrated, activeThreadId, selectedModel]); // eslint-disable-line react-hooks/exhaustive-deps

  // --- Persist messages to DB (debounced, longer interval) ---
  useEffect(() => {
    if (!hydrated || !activeThreadId || messages.length === 0) return;
    const timer = setTimeout(() => {
      const cur = messagesRef.current;
      const threadId = activeThreadId;
      ensureThreadInDb(threadId).then((ok) => {
        if (!ok) { console.warn("[Stranger Agents] Skipping message persist — thread not in DB:", threadId); return; }
        persistMessagesToDb(threadId, cur.map((m) => ({ id: m.id, role: m.role, parts: m.parts })))
          .catch((err) => console.warn("[Stranger Agents] Message persist error:", err));
      });
    }, 2000);
    return () => clearTimeout(timer);
  }, [messages.length, status, hydrated, activeThreadId, onlineNonce]); // eslint-disable-line react-hooks/exhaustive-deps

  // --- Smart scroll ---
  const [showScrollArrow, setShowScrollArrow] = useState(false);
  // Track whether the user has manually scrolled up (don't auto-scroll if they have)
  const userScrolledUpRef = useRef(false);

  function isNearBottom() {
    const el = transcriptRef.current;
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight < 100;
  }

  function scrollToBottom(behavior?: ScrollBehavior) {
    const el = transcriptRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: behavior || "instant" });
    setShowScrollArrow(false);
    userScrolledUpRef.current = false;
  }

  // Scroll listener — update arrow visibility on user scroll
  useEffect(() => {
    if (!hydrated) return;
    const el = transcriptRef.current;
    if (!el) return;
    function onScroll() {
      const nearBottom = isNearBottom();
      setShowScrollArrow(!nearBottom);
      if (!nearBottom) userScrolledUpRef.current = true;
      else userScrolledUpRef.current = false;
    }
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [hydrated]); // eslint-disable-line react-hooks/exhaustive-deps

  // --- Bottom-up transcript rendering ---
  // A long chat paints its newest messages first; older ones fill in above
  // while the browser is idle (or right away when the reader nears the top).
  const [msgWindow, setMsgWindow] = useState({ threadId: "", hidden: 0 });
  // hidden = -1: this chat's messages haven't arrived yet, so the window isn't sized.
  if (msgWindow.threadId !== activeThreadId) {
    setMsgWindow({ threadId: activeThreadId, hidden: -1 });
  } else if (msgWindow.hidden === -1 && messages.length > 0) {
    setMsgWindow({ threadId: activeThreadId, hidden: Math.max(0, messages.length - TRANSCRIPT_INITIAL) });
  }
  const hiddenMessages = Math.min(Math.max(0, msgWindow.hidden), messages.length);
  // Distance from the bottom before older messages are prepended, restored after.
  const keepFromBottomRef = useRef<number | null>(null);
  const revealEarlier = useCallback(() => {
    const el = transcriptRef.current;
    if (el) keepFromBottomRef.current = el.scrollHeight - el.scrollTop;
    setMsgWindow((w) => (w.threadId === activeThreadId && w.hidden > 0 ? { ...w, hidden: Math.max(0, w.hidden - TRANSCRIPT_CHUNK) } : w));
  }, [activeThreadId]);
  useLayoutEffect(() => {
    const el = transcriptRef.current;
    if (!el || keepFromBottomRef.current === null) return;
    el.scrollTop = el.scrollHeight - keepFromBottomRef.current;
    keepFromBottomRef.current = null;
  }, [hiddenMessages]);
  useEffect(() => {
    if (hiddenMessages === 0) return;
    const idle = typeof window.requestIdleCallback === "function";
    const handle = idle ? window.requestIdleCallback(revealEarlier, { timeout: 400 }) : window.setTimeout(revealEarlier, 60);
    return () => { if (idle) window.cancelIdleCallback(handle); else window.clearTimeout(handle); };
  }, [hiddenMessages, revealEarlier]);
  useEffect(() => {
    const el = transcriptRef.current;
    if (!el || hiddenMessages === 0) return;
    const onScroll = () => { if (el.scrollTop < 400) revealEarlier(); };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [hiddenMessages, revealEarlier]);

  // Scroll to bottom when messages change (new messages loaded or received)
  // Skip if user has manually scrolled up
  useEffect(() => {
    if (!messages.length) return;
    // Small delay to let DOM render the new messages
    const t = setTimeout(() => {
      if (!userScrolledUpRef.current) {
        scrollToBottom();
      } else {
        // User scrolled up — just update the arrow visibility
        setShowScrollArrow(!isNearBottom());
      }
    }, 50);
    return () => clearTimeout(t);
  }, [messages.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // Scroll to bottom on initial thread load / thread switch
  useEffect(() => {
    if (!hydrated || !activeThreadId) return;
    const t = setTimeout(() => scrollToBottom(), 100);
    return () => clearTimeout(t);
  }, [activeThreadId, hydrated]); // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-scroll during streaming if user hasn't scrolled up
  useEffect(() => {
    if (status !== "streaming") return;
    const interval = setInterval(() => {
      if (!userScrolledUpRef.current && isNearBottom()) {
        const el = transcriptRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      }
    }, 150);
    return () => clearInterval(interval);
  }, [status]);

  // --- Inbox (rail + inbox column replace the old sidebar) ---
  const [pageVisible, setPageVisible] = useState(true);
  useEffect(() => {
    const update = () => setPageVisible(document.visibilityState === "visible");
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  const [notifyReplies, setNotifyReplies] = useState(false);
  const [notifyLoaded, setNotifyLoaded] = useState(false);
  useEffect(() => {
    if (!currentUser?.email) return;
    setNotifyReplies(userGet("agents-inbox-notify") === "1");
    setNotifyLoaded(true);
  }, [currentUser?.email]);
  const [focusedInboxId, setFocusedInboxId] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const inboxSearchRef = useRef<HTMLInputElement>(null);
  // Older is folded on every load; opening it shows INBOX_OLDER_FIRST rows, then pages of INBOX_OLDER_PAGE.
  const [olderOpen, setOlderOpen] = useState(false);
  // Archiving a chat whose harness session is still running ends the session (with a warning if it's busy).
  const [endSessionFor, setEndSessionFor] = useState<{ id: string; title: string; harness: string | null; leave: boolean } | null>(null);
  // Archiving the open chat from the inbox leaves it for a new chat; the in-chat link stays put so Undo shows.
  const archiveThread = (id: string, leave: boolean) => {
    inbox.mark(id, "archive");
    if (leave && activeThreadIdRef.current === id) { handleNewChat(); setFocusedInboxId(null); }
  };
  // Menu and the `e` key share this, so neither archives a live session without ending it.
  const toggleArchive = (item: InboxItem, opts: { leave?: boolean } = {}) => {
    const leave = opts.leave ?? true;
    if (item.archived) inbox.mark(item.id, "unarchive");
    else if (item.sessionOpen) setEndSessionFor({ id: item.id, title: item.title, harness: item.harness ?? null, leave });
    else archiveThread(item.id, leave);
  };
  const [olderShown, setOlderShown] = useState(INBOX_OLDER_FIRST);
  // On phones the inbox is a full-screen layer, so the thread under it isn't being read.
  const inboxCoversThread = isMobile && layout.sidebarOpen;
  // Web Push (notifications.push) covers decision cards and chats that need you while the app is closed.
  const pushFeatureOn = featureEnabled("notifications.push");
  const webPush = useWebPush({ featureOn: pushFeatureOn, notificationsOn: notifyLoaded ? notifyReplies : null, signedIn: !!currentUser });
  const pushCovers = pushFeatureOn && webPush.subscribed;
  // One tab per browser shows desktop notifications, and only when nobody's using the app.
  const replyNotifier = useReplyNotifier(notifyReplies, { onPresence: pushFeatureOn ? reportPresence : undefined });
  // An installed app window keeps its inbox stream while hidden so the icon badge stays current.
  const [badgeLive, setBadgeLive] = useState(false);
  useEffect(() => { setBadgeLive(appBadgeSupported() && isInstalledApp()); }, []);
  const openFromNotification = (id: string) => { setCenterView("chat"); handleSelectThread(id); };
  const chatTitleFor = (id: string) => threads.find((t) => t.id === id)?.title || inbox.states.get(id)?.title || "Chat";
  const inbox = useInbox({
    enabled: hydrated && !!currentUser,
    viewingThreadId: centerView === "chat" && pageVisible && activeThreadId && !inboxCoversThread ? activeThreadId : null,
    // Only the notifier tab (and installed app windows, for the badge) keep their stream open while hidden.
    listenWhileHidden: (notifyReplies && replyNotifier.isNotifier) || badgeLive,
    onUiAction: handleWorkspaceUiAction,
    onNewReply: (row, before) => {
      if (getCachedThread(row.id)) { forgetThread(row.id); prefetchThread(row.id); }
      // A reply that comes with a new card or a block gets that notification instead; this device's pushes cover session replies.
      if (row.archived || !row.lastReplyAt || attentionChange(before, row) || (pushCovers && row.harness)) return;
      replyNotifier.notify({
        tag: `reply-${row.id}-${row.lastReplyAt}`,
        title: threads.find((t) => t.id === row.id)?.title || "New reply",
        body: row.preview,
        onClick: () => openFromNotification(row.id),
      });
    },
    onRowChange: (row, before) => {
      const change = attentionChange(before, row);
      if (!change || pushCovers || !replyNotifier.canNotify()) return;
      const title = chatTitleFor(row.id);
      if (change === "blocked") {
        replyNotifier.notify({ tag: `needs-${row.id}-${row.activityAt ?? row.lastReplyAt ?? ""}`, title, body: "Needs you", onClick: () => openFromNotification(row.id) });
        return;
      }
      // The newest open card names the notification; the row only carries a count.
      fetch(`/api/orchestrator/decisions?threadId=${encodeURIComponent(row.id)}&status=pending`)
        .then((r) => (r.ok ? r.json() : null))
        .then((data: { items?: Array<{ id: string; title: string; createdAt: string; snoozed?: boolean }> } | null) => {
          const card = (data?.items ?? []).filter((d) => !d.snoozed).reduce<{ id: string; title: string; createdAt: string } | null>((a, b) => (!a || b.createdAt > a.createdAt ? b : a), null);
          replyNotifier.notify({
            tag: card ? `decision-${card.id}` : `decision-${row.id}-${row.pendingDecisions ?? 0}`,
            title,
            body: card?.title ? `Decision: ${card.title}` : "Decision waiting",
            onClick: () => openFromNotification(row.id),
          });
        })
        .catch(() => {});
    },
  });
  const appUpdate = useAppUpdate({ enabled: hydrated && !!currentUser, serverBuildId: inbox.serverBuildId });
  inboxLoadedRef.current = inbox.loaded;
  inboxStatesRef.current = inbox.states;
  // Follow title changes from the inbox rows: renames from other clients, session and smart titles.
  const inboxTitlesRef = useRef<Map<string, string | null>>(new Map());
  useEffect(() => {
    const changed = followedTitles(inbox.states, inboxTitlesRef.current);
    if (!changed.size) return;
    setThreads((prev) => prev.map((t) => changed.has(t.id) && changed.get(t.id) !== t.title ? { ...t, title: changed.get(t.id) as string } : t));
    const stored = loadThreads();
    if (stored.some((t) => changed.has(t.id))) saveThreads(stored.map((t) => changed.has(t.id) ? { ...t, title: changed.get(t.id) as string } : t));
  }, [inbox.states]);

  // Chats made on the server (a session's /clear or /new) join the list when their inbox row arrives.
  const adoptingRef = useRef<Map<string, Promise<boolean>>>(new Map());
  const adoptFailedRef = useRef<Set<string>>(new Set());
  const adoptThread = useCallback((id: string): Promise<boolean> => {
    if (threadsRef.current.some((t) => t.id === id)) return Promise.resolve(true);
    const running = adoptingRef.current.get(id);
    if (running) return running;
    const job = initialThreadsReady.promise.then(() => {
      if (threadsRef.current.some((t) => t.id === id)) return true;
      return fetch(`/api/threads/${id}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { thread?: { id: string; title: string | null; model: string | null; updated_at: string; project_id: string | null; starred: number; voice_id?: string | null; mode?: string | null; reasoning_level?: string | null; agent_id?: string | null; workspace_id?: string | null } } | null) => {
        const t = data?.thread;
        if (!t) { adoptFailedRef.current.add(id); return false; }
        const thread: ChatThread = {
          id: t.id, title: t.title || "New chat", updatedAt: t.updated_at, model: t.model || "auto", projectId: t.project_id,
          starred: !!t.starred, mode: t.mode || "chat",
          reasoningLevel: (t.reasoning_level as ReasoningLevel | null) || null, agentId: t.agent_id || null,
          workspaceId: t.workspace_id || null, readOnly: false,
        };
        dbSyncedThreadsRef.current.add(t.id);
        setThreads((prev) => (prev.some((x) => x.id === t.id) ? prev : [thread, ...prev]));
        const stored = loadThreads();
        if (!stored.some((x) => x.id === t.id)) { stored.unshift({ ...thread, messages: [] }); saveThreads(stored); }
        return true;
      })
      .catch(() => { adoptFailedRef.current.add(id); return false; });
    })
      .finally(() => { adoptingRef.current.delete(id); });
    adoptingRef.current.set(id, job);
    return job;
  }, [initialThreadsReady]);
  // Retire pending starts for background threads once the inbox sees a reply or session close;
  // the visible SessionView clears its own pending start as soon as its transcript loads.
  const visibleSessionThreadId = centerView === "chat" ? activeThreadId : null;
  useEffect(() => {
    setPendingStarts((m) => {
      let next: Record<string, { text: string; starting: boolean }> | null = null;
      for (const [tid, pending] of Object.entries(m)) {
        if (tid === visibleSessionThreadId) continue;
        if (shouldClearPendingStart(pending, inbox.states.get(tid))) {
          next ??= { ...m };
          delete next[tid];
        }
      }
      return next ?? m;
    });
  }, [inbox.states, visibleSessionThreadId]);
  useEffect(() => {
    if (!initialThreadsLoaded || !currentUser) return;
    for (const [id, st] of inbox.states) {
      // Adopt off-tab open sessions and any unarchived chat counting toward the badge so the inbox list stays in sync.
      if (!st.archived && ((st.harness && st.sessionOpen) || waitsOnYou(st) || (st.pendingDecisions ?? 0) > 0) && !adoptFailedRef.current.has(id) && !threads.some((t) => t.id === id)) void adoptThread(id);
    }
  }, [inbox.states, threads, adoptThread, initialThreadsLoaded, currentUser]);
  // The open session chat was cleared: follow its pane to the new chat. Only a rollover seen
  // while the chat is open counts, so an archived chat that was split earlier stays put.
  const seenContinuedRef = useRef<{ thread: string; value: string | null } | null>(null);
  const [focusComposerFor, setFocusComposerFor] = useState<string | null>(null);
  const activeSessionState = inbox.states.get(activeThreadId);
  const continuedIn = activeSessionState?.continuedIn ?? null;
  useEffect(() => {
    if (!activeSessionState) return;
    const seen = seenContinuedRef.current;
    seenContinuedRef.current = { thread: activeThreadId, value: continuedIn };
    if (!continuedIn || centerView !== "chat" || seen?.thread !== activeThreadId || seen.value) return;
    const from = activeThreadId;
    void adoptThread(continuedIn).then((ok) => {
      // The user may have moved to another chat while the thread loaded.
      if (seenContinuedRef.current?.thread !== from) return;
      if (ok) {
        // The user just typed /clear there; keep typing in the new chat's composer.
        setFocusComposerFor(continuedIn);
        handleSelectThread(continuedIn);
      }
      // Failed: forget it so the next inbox update tries again.
      else seenContinuedRef.current = { thread: from, value: null };
    });
  }, [activeSessionState, continuedIn, activeThreadId, centerView, adoptThread]); // eslint-disable-line react-hooks/exhaustive-deps
  // A new chat stays out of the inbox until it's started: text typed, a message sent, or a
  // session run. Leaving a blank one prunes it (pruneIfEmpty). A typed draft stays, so you can
  // hop to another chat and come back.
  const [touchedChats, setTouchedChats] = useState<ReadonlySet<string>>(() => new Set());
  // Drafts live in user-scoped storage, which isn't set until hydration.
  useEffect(() => {
    if (!currentUser) return;
    const ids = draftThreadIds();
    if (!ids.length) return;
    setTouchedChats((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const id of ids) if (!next.has(id)) { next.add(id); changed = true; }
      return changed ? next : prev;
    });
  }, [currentUser]);
  const inputStarted = input.trim() !== "";
  useEffect(() => {
    if (!inputStarted || !activeThreadId) return;
    setTouchedChats((prev) => (prev.has(activeThreadId) ? prev : new Set(prev).add(activeThreadId)));
  }, [inputStarted, activeThreadId]);
  const activeHasMessages = messages.length > 0;
  const isUntouchedNewChat = useCallback((t: ChatThread): boolean => {
    if ((t.title || "New chat") !== "New chat" || touchedChats.has(t.id)) return false;
    if (startedSessions[t.id] || pendingStarts[t.id]) return false;
    const st = inbox.states.get(t.id);
    if (st?.harness || st?.working || st?.preview || st?.lastRole || st?.lastReplyAt) return false;
    return t.id === activeThreadId ? !activeHasMessages && !isActive : true;
  }, [touchedChats, startedSessions, pendingStarts, inbox.states, activeThreadId, activeHasMessages, isActive]);
  const inboxItems = useMemo<InboxItem[]>(() => threads.filter((t) => !t.readOnly && !isUntouchedNewChat(t)).map((t) => {
    const st = inbox.states.get(t.id);
    const replyAt = st?.lastReplyAt;
    const updatedAt = replyAt && parseStamp(replyAt) > parseStamp(t.updatedAt) ? replyAt : t.updatedAt;
    const working = !!st?.working || (t.id === activeThreadId && isActive);
    return {
      id: t.id,
      title: t.title || "New chat",
      updatedAt,
      starred: t.starred,
      projectId: t.projectId,
      agentId: t.agentId,
      workspaceId: t.workspaceId ?? null,
      preview: st?.preview ?? "",
      lastRole: st?.lastRole ?? null,
      model: st?.model ?? (t.model && t.model !== "auto" ? t.model : null),
      unread: !!st?.unread && !working,
      archived: !!st?.archived,
      working,
      blocked: !!st?.blocked,
      harness: st?.harness ?? null,
      sessionModel: st?.sessionModel ?? null,
      sessionOpen: !!st?.sessionOpen,
      workingSince: st?.workingSince ?? null,
      activityAt: st?.activityAt ?? null,
      pinned: !!st?.pinned,
      pinnedAt: st?.pinnedAt ?? null,
      pendingDecisions: st?.pendingDecisions ?? 0,
      managedWorkers: st?.managedWorkers ?? 0,
      managed: !!st?.managed,
      isPrivate: chatPrivate(t),
      // Server-side: an orchestrator workspace chat that isn't itself a managed worker.
      orchestrator: !!st?.orchestrator,
    };
  }), [threads, inbox.states, activeThreadId, isActive, isUntouchedNewChat, currentUser?.role]); // eslint-disable-line react-hooks/exhaustive-deps
  // Queue sections remember when each chat joined. The open chat holds its section
  // and slot until the user opens something else, except that once the pointer has been
  // off the inbox a few seconds it may move up into Blocked, Needs you, or Working
  // (archive still moves it).
  // The memo below writes these refs during render, so every write must stay
  // idempotent: a re-run with the same inputs must leave them unchanged.
  // trackSections ignores the chip on purpose, so toggling Archived doesn't restamp rows.
  const sectionMemoRef = useRef<SectionMemo>(new Map());
  const sectionMemoLiveRef = useRef(false);
  const holdRef = useRef<InboxHold | null>(null);
  const heldThreadId = centerView === "chat" ? activeThreadId : null;
  // Bumped when a held chat's move up has waited out HOLD_GRACE_MS with no newer inbox update.
  const [holdTick, setHoldTick] = useState(0);
  // Rows don't move up under the pointer: the grace starts when it leaves the inbox.
  const [inboxPointer, setInboxPointer] = useState<InboxPointer>({ inside: false, leftAt: 0 });
  const holdRecheckAt = useRef<number | null>(null);
  const inboxSections = useMemo(() => {
    void holdTick; // only forces a re-run
    const now = new Date();
    holdRecheckAt.current = null;
    // Wait for live inbox state: before it loads every chat looks idle, and a hold taken then would stick.
    const open = heldThreadId && inbox.loaded ? inboxItems.find((i) => i.id === heldThreadId) : undefined;
    if (!open) holdRef.current = null;
    else {
      const { hold, recheckAt } = nextHold(holdRef.current, open, now, inboxPointer);
      holdRef.current = hold;
      holdRecheckAt.current = recheckAt;
    }
    // Moves count as "just now" only once the memo was built from live inbox state, not the first snapshot.
    sectionMemoRef.current = trackSections(sectionMemoRef.current, inboxItems, sectionMemoLiveRef.current, {}, now, holdRef.current);
    if (inbox.loaded) sectionMemoLiveRef.current = true;
    return buildSections(inboxItems, inboxFilter, now, { joined: sectionMemoRef.current, hold: holdRef.current });
  }, [inboxItems, inboxFilter, heldThreadId, inbox.loaded, holdTick, inboxPointer]);
  useEffect(() => {
    const at = holdRecheckAt.current;
    if (at === null) return;
    const t = setTimeout(() => setHoldTick((n) => n + 1), Math.max(0, at - Date.now()));
    return () => clearTimeout(t);
  }, [inboxSections]);
  const activeInboxState = inbox.states.get(activeThreadId);
  // Wrong-project suggestion from the smart-titles pass; answered ones hide right away.
  const [answeredSuggestions, setAnsweredSuggestions] = useState<Set<string>>(() => new Set());
  const projectSuggestion = projectsOn && smartTitlesOn && activeInboxState?.projectSuggestion && !answeredSuggestions.has(activeThreadId)
    && activeThread?.projectId !== activeInboxState.projectSuggestion.id && !activeThread?.readOnly
    ? activeInboxState.projectSuggestion
    : null;
  const answerProjectSuggestion = (move: boolean) => {
    if (!projectSuggestion) return;
    const tid = activeThreadId;
    setAnsweredSuggestions((prev) => new Set(prev).add(tid));
    if (move) handleMoveToProject(tid, projectSuggestion.id);
    fetch(`/api/threads/${tid}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectSuggestionDismissed: true }),
    }).catch(() => {});
  };
  // Plain chats and harness sessions both show it just above the composer.
  const projectSuggestionBanner = projectSuggestion && centerView === "chat" ? (
    <div className="mx-auto flex w-full max-w-3xl shrink-0 flex-wrap items-center gap-2 px-2 pb-1 md:px-4" role="status">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-sm" style={{ background: "var(--fg-elevated)", borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}>
        <span className="min-w-0 flex-1">
          {activeThread?.projectId ? "This looks like a " : "File under "}
          <strong style={{ color: "var(--fg-text)" }}>{projectSuggestion.name}</strong>
          {activeThread?.projectId ? " chat. Move it?" : "?"}
        </span>
        <button className="rounded-lg px-2.5 py-1 text-xs font-medium transition hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--fg-accent)]" onClick={() => answerProjectSuggestion(true)} style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }} type="button">Move</button>
        <button className="rounded-lg border px-2.5 py-1 text-xs font-medium transition hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--fg-accent)]" onClick={() => answerProjectSuggestion(false)} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }} type="button">Keep</button>
      </div>
    </div>
  ) : null;

  // Read-only threads aren't inbox items, so they get no archive link.
  const activeInboxItem = inboxItems.find((i) => i.id === activeThreadId) ?? null;
  // Someone else's harness chat isn't in this user's inbox: its payload says which harness ran it.
  const activeSessionHarness = sessionsOn
    ? (activeInboxState?.harness ?? startedSessions[activeThreadId] ?? (activeThread?.readOnly ? activeThread.sessionHarness ?? null : null))
    : featureEnabled("sessions") && activeThread?.readOnly ? activeThread.sessionHarness ?? null : null;
  activeSessionHarnessRef.current = activeSessionHarness;

  // If the active regular chat transitions to working via SSE after a stale/idle switch, attach to its turn stream.
  useEffect(() => {
    if (!hydrated || !activeThreadId || activeSessionHarness || activeThread?.readOnly) {
      lastAttachedWorkingKeyRef.current = null;
      return;
    }
    if (!activeInboxState?.working) {
      lastAttachedWorkingKeyRef.current = null;
      return;
    }
    if (status === "streaming" || status === "submitted") return;
    const key = `${activeThreadId}:${activeInboxState.workingSince ?? "1"}`;
    if (lastAttachedWorkingKeyRef.current === key) return;
    lastAttachedWorkingKeyRef.current = key;
    attachToTurnRef.current();
  }, [hydrated, activeThreadId, activeSessionHarness, activeThread?.readOnly, activeInboxState?.working, activeInboxState?.workingSince, status]);
  // The Decisions view: every chat under the orchestrator flag; decision-card agent chats (launched with the briefing) under the session flag.
  const activeCardsChat = sessionDecisionsOn && !!activeSessionHarness && !!activeInboxState?.decisionCards;
  const decisionsViewOn = orchestratorOn || activeCardsChat;
  // How a new chat runs: the workspace offers Chat and/or harnesses; the pick is remembered per workspace.
  const runWorkspace = activeThread?.workspaceId ? (workspaces.find((w) => (w.workspace_id ?? w.id) === activeThread.workspaceId) ?? null) : null;
  const runOptions: WorkspaceHarness[] = sessionsOn && sessionHarnesses
    ? workspaceHarnesses(workspaceConfigView(runWorkspace), sessionHarnesses)
    : [CHAT_OPTION];
  const runKey = activeThread?.workspaceId ?? "none";
  const runChoice: RunChoice = (() => {
    // Members run the workspace's default harness and model; only admins' picks are kept.
    let saved: RunChoice | null = canPickModel ? (runChoices[runKey] ?? null) : null;
    if (!saved && canPickModel) { try { saved = JSON.parse(userGet(`agents-run-with:${runKey}`) || "null"); } catch { saved = null; } }
    const fallback = sessionsOn && sessionHarnesses ? defaultHarnessId(workspaceConfigView(runWorkspace), sessionHarnesses) : "chat";
    const h = runOptions.find((o) => o.id === saved?.harness) ?? runOptions.find((o) => o.id === fallback) ?? runOptions[0];
    const savedModel = saved?.harness === h.id ? saved.model : null;
    const model = h.kind ? (savedModel && (h.models.length === 0 || h.models.some((m) => m.id === savedModel)) ? savedModel : h.defaultModel) : null;
    return { harness: h.id, model };
  })();
  const runHarness = runOptions.find((o) => o.id === runChoice.harness) ?? CHAT_OPTION;
  const runsSession = runHarness.id !== "chat";
  function setRunChoice(next: RunChoice) {
    setRunChoices((m) => ({ ...m, [runKey]: next }));
    setRunError(null);
    userSet(`agents-run-with:${runKey}`, JSON.stringify(next));
  }

  // The browser's /resume: saved sessions of the new chat's harness, or of the open session's harness.
  const [resumePicker, setResumePicker] = useState<{ workspaceId: string; harness: string; fromThreadId: string | null; threadId: string | null } | null>(null);
  const resumableKind = (kind: string | null | undefined) => kind === "claude" || kind === "codex" || kind === "pi" || kind === "agy";
  const canResumeNew = sessionsOn && !!sessionHarnesses && runsSession && resumableKind(runHarness.kind) && !!activeThread?.workspaceId && messages.length === 0 && !activeSessionHarness;
  const canResumeInSession = !!activeSessionHarness && !!activeThread?.workspaceId && resumableKind(sessionHarnesses?.find((h) => h.id === activeSessionHarness)?.kind);
  async function openResumePicker(fromSession: boolean) {
    const workspaceId = activeThread?.workspaceId;
    if (!workspaceId) return;
    if (fromSession && activeSessionHarness) {
      setResumePicker({ workspaceId, harness: activeSessionHarness, fromThreadId: activeThreadId, threadId: null });
      return;
    }
    // A new chat takes the picked session itself; without it in the database the server makes a fresh one.
    const inDb = await ensureThreadInDb(activeThreadId);
    setResumePicker({ workspaceId, harness: runHarness.id, fromThreadId: null, threadId: inDb ? activeThreadId : null });
  }
  function finishResume(r: ResumeResult) {
    setResumePicker(null);
    // The pane follows its own /resume to a new chat (see continuedIn).
    if (r.action === "switched") return;
    if (r.action === "started") setStartedSessions((m) => ({ ...m, [r.threadId]: r.harness }));
    if (r.threadId === activeThreadId) { setCenterView("chat"); return; }
    void adoptThread(r.threadId).then((ok) => { if (ok) handleSelectThread(r.threadId); });
  }

  async function startSessionFromComposer(text: string, opts?: { fromVoice?: boolean }): Promise<boolean> {
    const fromVoice = !!opts?.fromVoice;
    if ((!text && (fromVoice || !pendingFiles.length)) || startingSession) return false;
    if (text.length > MAX_SESSION_MESSAGE_CHARS) {
      const msg = tooLongText(text.length);
      setRunError(msg);
      if (fromVoice) throw new Error(msg);
      return false;
    }
    setStartingSession(true);
    setRunError(null);
    setNeedsClaudeLogin(false);
    const tid = activeThreadId;
    const harness = runChoice.harness;
    // Switch to the session view right away: the message shows as sent while the harness boots.
    setStartedSessions((m) => ({ ...m, [tid]: harness }));
    const fileCount = fromVoice ? 0 : pendingFiles.filter((f) => !f.error).length;
    const shownText = fileCount ? `${text}${text ? " " : ""}[${fileCount} file${fileCount === 1 ? "" : "s"} attached]` : text;
    setPendingStarts((m) => ({ ...m, [tid]: { text: shownText, starting: true } }));
    // Kept until the server answers, so a reload mid-start can't lose it (see lib/unsent-messages).
    const unsentId = `start:${tid}:${Date.now()}`;
    const outboxed = !fromVoice && text ? beginSend(sessionDraftKey(tid), unsentId, text) : true;
    if (!fromVoice) {
      setInput("");
      pastesRef.current = new Map();
      // Without an outbox copy the saved draft keeps the text until the start is confirmed.
      if (outboxed) clearDraft(tid);
    }
    let files: Attachment[] = [];
    // Set when the server answered: only a refusal proves no session got the files' paths.
    let refused = false;
    try {
      await ensureThreadInDb(tid);
      // Files ride along as uploads on this chat; the server adds their paths to the first prompt.
      files = !fromVoice && pendingFiles.length ? await uploadPendingFiles() : [];
      if (!fromVoice && pendingFiles.length && files.length < pendingFiles.filter((f) => !f.error).length) throw new Error("Some files didn't upload");
      // From here the session prompt may point at these: tab-close cleanup must leave them alone.
      if (files.length) pendingFilesRef.current = [];
      const res = await fetch("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threadId: tid,
          harness,
          model: runChoice.model,
          workspaceId: activeThread?.workspaceId ?? null,
          agentId: activeAgent?.id ?? null,
          prompt: text,
          attachmentIds: files.map((f) => f.id),
          clientId: startAttemptRef.current,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        refused = data.code !== "session_exists";
        if (data.code === "claude_account_required") setNeedsClaudeLogin(true);
        throw new Error(data.error || "Couldn't start the session");
      }
      if (!fromVoice) {
        sendSucceeded(unsentId);
        if (!outboxed && loadDraft(tid) === text) clearDraft(tid);
        // Sent with the first prompt; a failed start keeps them in the composer to retry.
        if (files.length) { for (const pf of pendingFiles) { if (pf.previewUrl) URL.revokeObjectURL(pf.previewUrl); pf.abort?.abort(); } setPendingFiles([]); }
      }
      startAttemptRef.current = createId();
      setPendingStarts((m) => ({ ...m, [tid]: { text: shownText, starting: false } }));
      const clean = text.replace(/\s+/g, " ").trim();
      const title = clean.length > 60 ? `${clean.slice(0, 59)}…` : clean;
      setThreads((prev) => prev.map((t) => (t.id === tid && (!t.title || t.title === "New chat") ? { ...t, title } : t)));
      const stored = loadThreads();
      saveThreads(stored.map((t) => (t.id === tid && (!t.title || t.title === "New chat") ? { ...t, title } : t)));
      return true;
    } catch (err) {
      // The files stay in the composer for a retry, which uploads them again: drop this attempt's copies,
      // unless the start may have gone through (dropped connection), when a session could be reading them.
      if (refused || !files.length || (err instanceof Error && err.message === "Some files didn't upload")) {
        // Early-uploaded recordings stay attached to their chips and are reused by the retry.
        const early = new Set<string>();
        for (const pf of pendingFiles) if (pf.upload) { const r = await pf.upload; if (r.att) early.add(r.att.id); }
        for (const f of files) if (!early.has(f.id)) fetch(`/api/attachments/${f.id}`, { method: "DELETE" }).catch(() => {});
      }
      if (!fromVoice) pendingFilesRef.current = pendingFiles;
      // Back to the new-chat screen with the message still in the composer.
      setStartedSessions((m) => { const next = { ...m }; delete next[tid]; return next; });
      setPendingStarts((m) => { const next = { ...m }; delete next[tid]; return next; });
      const msg = err instanceof Error ? err.message : "Couldn't start the session";
      setRunError(msg);
      if (fromVoice) {
        throw err instanceof Error ? err : new Error(msg);
      }
      // Same rules as a failed send in a session (lib/send-recovery): never over text typed meanwhile.
      sendFailed(unsentId, msg, text ? { key: sessionDraftKey(tid), text } : undefined);
      const onScreen = activeThreadIdRef.current === tid;
      let current = onScreen ? inputRef.current : loadDraft(tid);
      // Text typed into the session composer while it booted is newer than the failed message: it takes the box.
      const typedInSession = loadDraft(sessionDraftKey(tid));
      if (!current.trim() && typedInSession.trim()) {
        if (saveDraft(tid, typedInSession)) clearDraft(sessionDraftKey(tid));
        if (onScreen) setInput(typedInSession);
        current = typedInSession;
      }
      const action = afterFailedSend({ onScreen: true, current, sent: text, keptInBox: !outboxed });
      if (action === "nothing") discardUnsent(unsentId);
      else if (action === "restore") {
        const saved = saveDraft(tid, text);
        if (onScreen) setInput(text);
        if (saved) discardUnsent(unsentId);
      }
      // "row": the Not sent row on this chat's new-chat screen offers it back.
      return false;
    } finally {
      setStartingSession(false);
    }
  }
  const inboxCounts = useMemo(() => chipCounts(inboxItems, inboxFilter), [inboxItems, inboxFilter]);
  // Decision cards plus Blocked and Needs you chats: the tab title, the inbox badge and dot, and the app icon badge show the same number.
  // Counted from the stream's rows (every chat of this person), the same rows a push counts, not just the chats this page has listed.
  const waitingOnYou = useMemo(() => waitingCount([...inbox.states.values()]), [inbox.states]);
  useAppBadge(waitingOnYou, inbox.loaded);

  // "#new?workspace=…&prompt=…": a new chat in that workspace with the prompt in the
  // composer, unsent (lib/nav-hash.ts). A workspace this person can't use opens nothing.
  useEffect(() => {
    const link = pendingNewChatRef.current;
    if (!link || !hydrated || !initialThreadsLoaded || !workspacesReady) return;
    pendingNewChatRef.current = null;
    clearNewChatStash();
    history.replaceState(null, "", "#");
    const ws = link.workspaceId ? workspaces.find((w) => (w.workspace_id ?? w.id) === link.workspaceId) : null;
    if (link.workspaceId && !ws) {
      window.alert(`This link opens a chat in workspace "${link.workspaceId}", which isn't available to you here.`);
      return;
    }
    // The workspace's own agent, else handleNewChat drops a workspace bound to another agent.
    const id = handleNewChat(ws ? { workspaceId: link.workspaceId, agentId: ws.agent_id ?? undefined } : undefined);
    // The activeThreadId effect loads the composer from the draft, so the prompt lands there.
    if (link.prompt) saveDraft(id, link.prompt);
    if (isMobileRef.current) closeOnMobileRef.current();
  }, [hydrated, initialThreadsLoaded, workspacesReady, workspaces, newChatNonce]); // eslint-disable-line react-hooks/exhaustive-deps

  // Old "#chats/[project:Name]" / "#chats/[agent:id]" links scope the inbox once projects load.
  useEffect(() => {
    const legacy = pendingLegacyChatsRef.current;
    if (legacy && applyLegacyChatsSearch(legacy)) pendingLegacyChatsRef.current = null;
  }, [projects, agents]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep Escape fullscreen exit paused while any top-level modal overlay is open.
  useEffect(() => {
    wsFullscreenBlockedRef.current = paletteOpen || shortcutsOpen || !!endSessionFor || !!resumePicker;
  }, [paletteOpen, shortcutsOpen, endSessionFor, resumePicker]);

  // Keyboard accelerators. Every one of these also has a visible control.
  const inboxKeyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  useEffect(() => {
    inboxKeyRef.current = (e: KeyboardEvent) => {
      // Keys a focused surface already consumed (the shared browser stage forwards and prevents every key) aren't shortcuts.
      if (e.defaultPrevented) return;
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") { e.preventDefault(); setPaletteOpen((o) => !o); return; }
      if (e.metaKey || e.ctrlKey || e.altKey || paletteOpen || shortcutsOpen || effectiveFullscreenViewRef.current) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.closest("[data-key-capture]"))) return;
      const flat = inboxSections.flatMap((sec) => {
        if (sec.id !== "older") return sec.items;
        const v = olderView(sec.items, { open: olderOpen, shown: olderShown, searching: !!inboxFilter.query?.trim(), activeId: centerView === "chat" ? activeThreadId : null });
        return v.pinned ? [v.pinned] : v.items;
      });
      const current = focusedInboxId ?? (centerView === "chat" ? activeThreadId : null);
      // Row actions need a row highlighted with j/k, so a stray key can't change the open chat.
      const subject = focusedInboxId ? flat.find((i) => i.id === focusedInboxId) : undefined;
      switch (e.key) {
        case "?": e.preventDefault(); setShortcutsOpen(true); break;
        case "/":
          e.preventDefault();
          if (centerView !== "chat") { setCenterView("chat"); pushNav({ view: "chat", threadId: activeThreadId }); }
          if (!layout.sidebarOpen) layout.toggleSidebar();
          setTimeout(() => inboxSearchRef.current?.focus(), 0);
          break;
        case "[": e.preventDefault(); layout.toggleSidebar(); break;
        case "j":
        case "k": {
          if (centerView !== "chat" || flat.length === 0) return;
          e.preventDefault();
          const idx = flat.findIndex((i) => i.id === current);
          const next = e.key === "j" ? Math.min(flat.length - 1, idx + 1) : Math.max(0, idx < 0 ? 0 : idx - 1);
          setFocusedInboxId(flat[next].id);
          if (flat[next].harness) prefetchSession(flat[next].id);
          else prefetchThread(flat[next].id);
          break;
        }
        case "Enter":
          // A focused button or link keeps its own Enter.
          if (target && /^(BUTTON|A)$/.test(target.tagName)) return;
          if (focusedInboxId && centerView === "chat") { e.preventDefault(); handleSelectThread(focusedInboxId); setFocusedInboxId(null); }
          break;
        case "e": if (subject) { e.preventDefault(); toggleArchive(subject); } break;
        case "p": if (subject) { e.preventDefault(); inbox.mark(subject.id, subject.pinned ? "unpin" : "pin"); } break;
        case "s": if (subject) { e.preventDefault(); handleStarThread(subject.id); } break;
        case "u": if (subject) { e.preventDefault(); inbox.mark(subject.id, subject.unread ? "seen" : "unread"); } break;
      }
    };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => inboxKeyRef.current(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Drive document.title + favicon from the active agent. Falls back to branding defaults.
  useEffect(() => {
    const baseName = branding.appName || "Stranger Agents";
    if (activeAgent) {
      const label = getAgentLabel(activeAgent.name).trim() || baseName;
      const threadTitle = activeThread?.title && activeThread.title !== "New chat" ? activeThread.title : null;
      document.title = threadTitle ? `${label} — ${threadTitle}` : `${label} — ${baseName}`;
    } else {
      document.title = baseName;
    }
    if (waitingOnYou > 0) document.title = `(${waitingOnYou}) ${document.title}`;
    const glyph = activeAgent ? getAgentIcon(activeAgent.name, activeAgent.emoji) : null;
    const useGlyph = glyph && !glyph.startsWith("[");
    let href: string;
    if (useGlyph) {
      const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>${glyph}</text></svg>`;
      href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
    } else if (branding.favicon?.startsWith("emoji:")) {
      const e = branding.favicon.slice("emoji:".length);
      const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>${e}</text></svg>`;
      href = `data:image/svg+xml,${encodeURIComponent(svg)}`;
    } else {
      href = branding.favicon || "/favicon.ico";
    }
    let link = document.querySelector<HTMLLinkElement>("link[rel~='icon']");
    if (!link) {
      link = document.createElement("link");
      link.rel = "icon";
      document.head.appendChild(link);
    }
    link.href = href;
  }, [activeAgent, activeThread?.title, branding.appName, branding.favicon, waitingOnYou]);

  // A pending (not-yet-materialized) manifest choice shows in the card until the
  // first send creates the real instance.
  // The list is sorted by usage, so Default isn't necessarily first.
  const defaultWorkspace = workspaces.find((w) => w.kind === "virtual") ?? workspaces[0];
  const activeWorkspace = pendingWorkspace || workspaces.find((w) => (w.workspace_id ?? (w.kind === "virtual" ? null : w.id)) === (activeThread?.workspaceId ?? null)) || defaultWorkspace;
  const activeIsOrchestrator = orchestratorOn && workspaceIsOrchestrator(workspaceConfigView(activeWorkspace));
  // The title mark follows the server: workers often run in the orchestrator workspace too, and aren't marked.
  const activeOrchestratorMark = !!activeInboxState?.orchestrator;
  // Whether the thread's managed workspace is available (ready + in the workspaces list).
  // Archived/missing workspaces fall back to the default artifact pane.
  const activeWorkspaceAvailable = !activeThread?.workspaceId || !!pendingWorkspace || (activeWorkspace !== defaultWorkspace && !!activeWorkspace?.workspace_id);

  const wsHasPanel = !!activeThread?.workspaceId && activeWorkspaceAvailable;
  const wsDefaultView = (activeIsOrchestrator || (decisionsViewOn && (activeInboxState?.pendingDecisions ?? 0) > 0)) ? "decisions" : "changed";
  const wsCanFilesEarly = canUseWorkspaceFiles(activeThread?.workspaceId);
  const wsPanelVisible = wsHasPanel && centerView === "chat" && !contextEditTarget && !skillEditTarget && layout.artifactOpen;
  const wsArtifactsPaneOpen = wsPanelVisible && (
    wsViewsOn
      ? workspaceViewsVisible(wsLayoutStore, wsDefaultView, wsStack, ["artifacts"])
      : (wsView === "artifacts" || (wsView === "files" && !wsCanFilesEarly))
  );
  const wsChangedPaneOpen = wsPanelVisible && (
    wsViewsOn
      ? workspaceViewsVisible(wsLayoutStore, wsDefaultView, wsStack, ["changed"])
      : wsView === "changed"
  );
  const wsFilesPaneOpen = wsPanelVisible && wsCanFilesEarly && (
    wsViewsOn
      ? workspaceViewsVisible(wsLayoutStore, wsDefaultView, wsStack, ["files"])
      : wsView === "files"
  );
  const wsVoiceDebugPaneOpen = wsPanelVisible && wsViewsOn && workspaceViewsVisible(wsLayoutStore, wsDefaultView, wsStack, ["voice-debug"]);

  // Open a workspace file from a chat message link via the same Files-pane path used by Changed files.
  const openWorkspaceFileActionRef = useRef<(relPath: string) => void>(() => {});
  openWorkspaceFileActionRef.current = (relPath: string) => {
    const normalized = relPath.replace(/^\/+/, "");
    if (!normalized) return;
    const nonce = Math.max(Date.now(), wsOpenPathNonceRef.current + 1);
    wsOpenPathNonceRef.current = nonce;
    setContextEditTarget(null);
    setSkillEditTarget(null);
    setWsOpenPath({ path: normalized, nonce });
    setWsFileFrom("all");
    showWsView("files");
    if (!layout.artifactOpen) layout.toggleArtifact();
  };
  const handleOpenWorkspaceFile = useCallback((relPath: string) => {
    openWorkspaceFileActionRef.current(relPath);
  }, []);

  // Single applier for SSE + Live Voice 3rd-column workspace UI actions (deduped by event id, non-destructive when editing/away/mobile).
  applyWorkspaceUiTargetRef.current = (target: WorkspaceUiResolvedTarget, fromPrompt = false) => {
    if (target.kind === "set_fullscreen" && !target.fullscreen) {
      setWsFullscreen(null);
      return;
    }
    if (
      (target.kind === "show_view" || target.kind === "set_fullscreen") &&
      target.view === "browser" &&
      !browserViewOn
    ) {
      return;
    }
    if (fromPrompt) {
      if (centerView !== "chat") setCenterView("chat");
      setContextEditTarget(null);
      setSkillEditTarget(null);
    }
    if (!layout.artifactOpen) layout.toggleArtifact();

    // Compute the post-update fullscreen scope so entering full screen alongside opening the pane
    // or closing an editor stays valid on the very next render.
    const nextCenterView = fromPrompt ? "chat" : centerView;
    const nextEditorTag = fromPrompt ? "" : contextEditTarget ? "ctx" : skillEditTarget ? "sk" : "";
    const nextScope = `${activeThreadId ?? ""}|${nextCenterView}|1|${nextEditorTag}`;
    const nextCanStack = wsHasPanel && wsViewsOn && wsStack && !nextEditorTag;

    const applyOptionalFullscreen = (viewId: string, fullscreen?: boolean) => {
      if (fullscreen === true) {
        setWsFullscreen({ scope: nextScope, view: nextCanStack ? viewId : WORKSPACE_PANE_FULLSCREEN });
      } else if (fullscreen === false) {
        setWsFullscreen(null);
      }
    };

    if (target.kind === "open_file") {
      const nonce = Math.max(Date.now(), wsOpenPathNonceRef.current + 1);
      wsOpenPathNonceRef.current = nonce;
      setWsOpenPath({ path: target.path, nonce });
      setWsFileFrom("all");
      showWsView("files");
      applyOptionalFullscreen("files", target.fullscreen);
    } else if (target.kind === "open_artifact") {
      setWsActiveArtifactId(`wsfile:${target.path}`);
      showWsView("artifacts");
      applyOptionalFullscreen("artifacts", target.fullscreen);
    } else if (target.kind === "show_view") {
      showWsView(target.view);
      applyOptionalFullscreen(target.view, target.fullscreen);
    } else {
      const resolved = resolveFullscreenTargetPanel(target.view, {
        canStackViews: nextCanStack,
        effectiveFullscreenView: effectiveFullscreenViewRef.current,
        openIds: wsLayoutRef.current.open,
        collapsedIds: wsLayoutRef.current.collapsed,
        maximizedId: wsLayoutRef.current.maximized,
        wsCanFiles: wsCanFilesEarly,
        wsView,
        wsDefaultView,
        hasOpenFile: wsOpenPath !== null,
        hasActiveArtifact: wsActiveArtifactId !== null,
      });
      if (resolved.openViewId) {
        showWsView(resolved.openViewId);
      }
      setWsFullscreen({ scope: nextScope, view: resolved.fullscreenId });
    }
  };
  handleWorkspaceUiActionRef.current = (ev: WorkspaceUiActionEvent) => {
    if (!ev || typeof ev.id !== "string" || !ev.id) return;
    if (uiActionDeduperRef.current?.seenOrMark(ev.id)) return;
    const decision = decideWorkspaceUiAction(ev, {
      activeThreadId,
      wsHasPanel,
      wsCanFiles: wsCanFilesEarly,
      decisionsViewOn,
      browserViewOn,
      centerView,
      contextEditOpen: contextEditTarget !== null,
      skillEditOpen: skillEditTarget !== null,
      filesEditorDirty: wsFilesDirtyRef.current,
      isMobile,
    });
    if (decision.kind === "ignore") return;
    if (decision.kind === "prompt") {
      setPendingUiAction({ event: ev, target: decision.target, reason: decision.reason });
      return;
    }
    setPendingUiAction(null);
    applyWorkspaceUiTargetRef.current(decision.target);
  };
  useEffect(() => {
    setPendingUiAction(null);
    wsFilesDirtyRef.current = false;
  }, [activeThreadId]);
  const wsFileLinksRoot = wsHasPanel && wsCanFilesEarly && !activeWorkspace?.files_blocked && activeWorkspace?.kind !== "virtual"
    ? normalizeWorkspaceRootPath(activeWorkspace?.root_path)
    : null;
  const wsFileLinksWorkspaceId = wsFileLinksRoot && activeThread?.workspaceId ? activeThread.workspaceId : null;
  const workspaceFileLinksCtx = useMemo<WorkspaceFileLinksContextValue | null>(
    () => (wsFileLinksWorkspaceId && wsFileLinksRoot
      ? { workspaceId: wsFileLinksWorkspaceId, rootPath: wsFileLinksRoot, onOpenFile: handleOpenWorkspaceFile }
      : null),
    [wsFileLinksWorkspaceId, wsFileLinksRoot, handleOpenWorkspaceFile],
  );

  // Preserve workspace artifact cache when switching between threads in the same workspace.
  useEffect(() => {
    setWsView(activeIsOrchestrator ? "decisions" : "changed");
    if (wsArtifactsWorkspaceRef.current !== activeWorkspaceId) {
      wsArtifactsWorkspaceRef.current = activeWorkspaceId;
      wsRefreshSeqRef.current += 1;
      setWsArtifacts([]);
      setWsActiveArtifactId(null);
      wsArtifactMtimesRef.current = new Map();
      wsArtifactMetaRef.current = new Map();
      wsArtifactLoadedMtimesRef.current = new Map();
    }
  }, [activeWorkspaceId, activeThreadId, activeIsOrchestrator]);

  // Only list/poll workspace artifacts while the Artifacts pane is actually visible.
  useEffect(() => {
    if (!activeWorkspaceThreadId || !hydrated || !wsArtifactsPaneOpen) return;
    let cancelled = false;
    const targetWorkspaceId = activeWorkspaceId;
    void refreshWsArtifacts(activeWorkspaceThreadId, targetWorkspaceId).catch(() => {});
    const interval = setInterval(() => {
      if (document.hidden) return;
      refreshWsArtifacts(activeWorkspaceThreadId, targetWorkspaceId)
        .then((changed) => {
          if (changed && !cancelled && wsArtifactsWorkspaceRef.current === targetWorkspaceId) setWorkspaceFilesNonce((n) => n + 1);
        })
        .catch(() => {});
    }, 5000);
    return () => { cancelled = true; clearInterval(interval); };
  }, [activeWorkspaceThreadId, activeWorkspaceId, hydrated, wsArtifactsPaneOpen, refreshWsArtifacts]);

  // Lazy-read text content only for the currently selected text artifact while Artifacts is open.
  useEffect(() => {
    if (!activeWorkspaceThreadId || !wsArtifactsPaneOpen || !wsActivePath) return;
    const meta = wsArtifactMetaRef.current.get(wsActivePath);
    if (meta && !shouldReadWorkspaceArtifactText(wsActivePath, meta.size, WS_ARTIFACT_CONTENT_MAX)) return;
    if (meta && wsArtifactLoadedMtimesRef.current.get(wsActivePath) === meta.mtime) return;
    let cancelled = false;
    const targetWorkspaceId = activeWorkspaceId;
    fetch(`/api/threads/${activeWorkspaceThreadId}/workspace-artifacts?read=${encodeURIComponent(wsActivePath)}`)
      .then(async (r) => (r.ok ? ((await r.json()) as { content?: string }) : null))
      .then((d) => {
        if (cancelled || wsArtifactsWorkspaceRef.current !== targetWorkspaceId || !d || typeof d.content !== "string") return;
        const mtime = wsArtifactMetaRef.current.get(wsActivePath)?.mtime ?? Date.now();
        wsArtifactLoadedMtimesRef.current.set(wsActivePath, mtime);
        setWsArtifacts((prev) => prev.map((a) => (
          a.path === wsActivePath
            ? carryWorkspaceVersions(a, wsFileToArtifact(activeWorkspaceThreadId, wsActivePath, d.content as string, { mtime }))
            : a
        )));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [activeWorkspaceThreadId, activeWorkspaceId, wsArtifactsPaneOpen, wsActivePath, wsActiveUpdatedAt]);

  // Version history for the open workspace text file, only while Artifacts is visible.
  useEffect(() => {
    if (!activeWorkspaceThreadId || !wsArtifactsPaneOpen || !wsActivePath) return;
    let cancelled = false;
    const targetWorkspaceId = activeWorkspaceId;
    fetch(`/api/threads/${activeWorkspaceThreadId}/workspace-artifacts?versions=${encodeURIComponent(wsActivePath)}&content=1`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { versions?: WorkspaceVersionPayload[] } | null) => {
        if (cancelled || wsArtifactsWorkspaceRef.current !== targetWorkspaceId || !data || !Array.isArray(data.versions)) return;
        const history = data.versions;
        setWsArtifacts((prev) => prev.map((a) => (
          a.path === wsActivePath
            ? { ...a, versions: mapWorkspaceVersions(history, a.content, a.updatedAt) }
            : a
        )));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [activeWorkspaceThreadId, activeWorkspaceId, wsArtifactsPaneOpen, wsActivePath, wsActiveUpdatedAt, wsVersionsNonce]);

  // Project folders this chat is working in: the Files view focuses on them (admins and listed session users only).
  const projectFocusOn = featureEnabled("workspace.project_focus") && wsHasPanel && !activeWorkspace?.files_blocked && wsCanFilesEarly;
  // Asks only while the workspace pane is open on Files or Changed (the two places that show it).
  const projectFocusPolling = projectFocusOn && centerView === "chat" && !contextEditTarget && !skillEditTarget && layout.artifactOpen && projectFocusViewOpen(wsLayoutStore, wsDefaultView, wsStack);
  const projectFocus = useProjectFocus(activeThreadId, projectFocusPolling, workspaceFilesNonce);

  // --- Auto-resize composer ---
  // Chats opened outside handleSelectThread (startup, hash, back/forward) restore their draft too.
  useEffect(() => {
    pastesRef.current = loadDraftPastes(activeThreadId);
    setInput(loadDraft(activeThreadId));
    requestAnimationFrame(() => autoResize());
  }, [activeThreadId]);
  function autoResize() { const el = composerRef.current; if (!el) return; el.style.height = "auto"; const max = window.innerHeight * 0.5; el.style.height = `${Math.min(el.scrollHeight, max)}px`; el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden"; }

  // --- Drag resize sidebar ---
  const sidebarDragRef = useRef<{ startX: number; startW: number; maxW: number } | null>(null);
  function onSidebarDragStart(e: React.MouseEvent) {
    e.preventDefault();
    // Start from the rendered width and stop where the chat column hits its minimum.
    const aside = e.currentTarget.parentElement;
    const center = aside?.nextElementSibling;
    const startW = aside?.getBoundingClientRect().width || layout.sidebarWidth;
    const centerW = center?.getBoundingClientRect().width ?? 0;
    const maxW = Math.max(INBOX_MIN_W, startW + centerW - CHAT_MIN_W);
    sidebarDragRef.current = { startX: e.clientX, startW, maxW };
    function onMove(ev: MouseEvent) { if (!sidebarDragRef.current) return; const delta = ev.clientX - sidebarDragRef.current.startX; layout.resizeSidebar(Math.min(sidebarDragRef.current.maxW, sidebarDragRef.current.startW + delta)); }
    function onUp() { sidebarDragRef.current = null; document.removeEventListener("mousemove", onMove); document.removeEventListener("mouseup", onUp); document.body.style.cursor = ""; document.body.style.userSelect = ""; document.body.classList.remove("resizing-panels"); }
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    document.body.classList.add("resizing-panels");
  }

  // --- Drag resize artifact pane ---
  const dragRef = useRef<{ startX: number; startW: number; maxW: number } | null>(null);
  function onDragStart(e: React.MouseEvent) {
    e.preventDefault();
    // Start from the rendered width and stop where the chat column hits its minimum.
    const aside = e.currentTarget.parentElement;
    const center = aside?.previousElementSibling;
    const startW = aside?.getBoundingClientRect().width || layout.artifactWidth;
    const centerW = center?.getBoundingClientRect().width ?? 0;
    const maxW = Math.max(ARTIFACT_MIN_W, startW + centerW - CHAT_MIN_W);
    dragRef.current = { startX: e.clientX, startW, maxW };
    function onMove(ev: MouseEvent) { if (!dragRef.current) return; const delta = dragRef.current.startX - ev.clientX; layout.resizeArtifact(Math.min(dragRef.current.maxW, dragRef.current.startW + delta)); }
    function onUp() { dragRef.current = null; document.removeEventListener("mousemove", onMove); document.removeEventListener("mouseup", onUp); document.body.style.cursor = ""; document.body.style.userSelect = ""; document.body.classList.remove("resizing-panels"); }
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    document.body.classList.add("resizing-panels");
  }

  // --- Project management ---
  function isReadOnlyThread(threadId: string | null) {
    return !!threadId && !!threads.find((thread) => thread.id === threadId)?.readOnly;
  }

  function handleCreateProject() {
    const name = prompt("Project name:");
    if (!name?.trim()) return;
    fetch("/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name.trim() }),
    })
      .then((r) => r.json())
      .then((p) => setProjects((prev) => [...prev, p]))
      .catch(() => {});
  }

  function handleMoveToProject(threadId: string, projectId: string | null) {
    if (isReadOnlyThread(threadId)) return;
    // A manual move answers any wrong-project suggestion (the server dismisses it too).
    setAnsweredSuggestions((prev) => (prev.has(threadId) ? prev : new Set(prev).add(threadId)));
    fetch(`/api/threads/${threadId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId }),
    }).catch(() => {});

    // Update localStorage
    const stored = loadThreads();
    const idx = stored.findIndex((t) => t.id === threadId);
    if (idx >= 0) {
      stored[idx].projectId = projectId;
      saveThreads(stored);
    }

    setThreads((prev) =>
      prev.map((t) =>
        t.id === threadId ? { ...t, projectId } : t
      )
    );
  }

  function handleDescribeProject(projectId: string, description: string) {
    const line = description.replace(/\s+/g, " ").trim() || null;
    setProjects((prev) => prev.map((p) => (p.id === projectId ? { ...p, description: line } : p)));
    fetch(`/api/projects/${projectId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description: line }),
    }).catch(() => {});
  }

  function handleRenameProject(projectId: string, name: string) {
    const trimmed = name.trim();
    if (!trimmed) return;
    setProjects((prev) => prev.map((p) => (p.id === projectId ? { ...p, name: trimmed } : p)));
    fetch(`/api/projects/${projectId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: trimmed }),
    }).catch(() => {});
  }

  /** Show the inbox scoped to a project or agent (replaces the old Chats page drill-ins). */
  function openInboxScoped(scope: { projectId?: string; agentId?: string }) {
    setInboxFilter({ chip: "all", projectId: scope.projectId ?? null, agentId: scope.agentId ?? null });
    setCenterView("chat");
    pushNav({ view: "chat", threadId: activeThreadId });
    if (!layout.sidebarOpen) layout.toggleSidebar();
  }

  function openProjectChats(projectId: string) {
    if (!projects.some((p) => p.id === projectId)) return;
    openInboxScoped({ projectId });
  }

  function handleDeleteProject(projectId: string) {
    const project = projects.find((p) => p.id === projectId);
    const count = threads.filter((t) => !t.readOnly && t.projectId === projectId).length;
    const chatNote = count === 0 ? "It has no chats." : `Its ${count} ${count === 1 ? "chat" : "chats"} will be kept and moved to “No project”.`;
    if (!confirm(`Delete project “${project?.name ?? "this project"}”? ${chatNote}`)) return;
    fetch(`/api/projects/${projectId}`, { method: "DELETE" }).catch(() => {});
    setProjects((prev) => prev.filter((p) => p.id !== projectId));
    // Move threads out of deleted project
    setThreads((prev) =>
      prev.map((t) =>
        t.projectId === projectId ? { ...t, projectId: null } : t
      )
    );
  }

  // --- Thread mgmt ---
  function pruneIfEmpty(threadId: string) {
    if (!threadId) return;
    const stored = loadThreads();
    const t = stored.find((s) => s.id === threadId);
    // A session chat has no chat messages; it's never "empty".
    // A typed composer draft isn't empty either: leaving to copy from another chat must not delete it.
    // The open chat's box and file chips count even when storage refused the draft.
    const hasSession = !!startedSessions[threadId] || !!inbox.states.get(threadId)?.harness;
    const open = threadId === activeThreadIdRef.current;
    const composing = !!loadDraft(threadId).trim() || (open && (!!inputRef.current.trim() || pendingFiles.length > 0));
    if (t && t.title === "New chat" && t.messages.length === 0 && !hasSession && !composing) {
      saveThreads(stored.filter((s) => s.id !== threadId));
      setThreads((p) => p.filter((s) => s.id !== threadId));
      // Also delete from DB
      fetch(`/api/threads/${threadId}`, { method: "DELETE" }).catch(() => {});
    }
  }

  function handleNewChat(opts?: { agentId?: string; projectId?: string | null; workspaceId?: string | null; autoFocus?: boolean }): string {
    pruneIfEmpty(activeThreadId);

    const id = createId(), now = new Date().toISOString();
    setPendingWorkspace(null);
    // Inherit project from the current chat when no explicit projectId is
    // passed. Infer agent from the most recent chat in that project.
    // For workspace: if the source chat used a managed workspace, carry the
    // manifest template (not the literal instance) so a fresh instance is
    // created on first send. Virtual/linked/default carry the workspace_id
    // directly. Model always resets to auto. Explicit opts always win.
    // `projectId: null` starts outside any project (the New button's usual pairs and Other…).
    const lockedProjectId = !projectsOn ? null : opts && "projectId" in opts ? (opts.projectId ?? null) : (activeThread?.projectId ?? null);
    const inferred = lockedProjectId ? lastThreadInProject(lockedProjectId) : undefined;
    const lockedModel = "auto";
    const lockedAgentId = opts?.agentId ?? inferred?.agentId ?? activeAgent?.id ?? null;

    // Resolve the source workspace id, then look up its manifest template.
    const sourceWsId = opts && "workspaceId" in opts
      ? (opts.workspaceId ?? null)
      : (opts?.projectId ? (inferred?.workspaceId ?? null) : (activeThread?.workspaceId ?? null));
    let lockedWorkspaceId = sourceWsId;
    let pendingTemplate: WorkspaceChoice | null = null;
    if (sourceWsId) {
      const sourceWs = workspaces.find((w) => (w.workspace_id ?? w.id) === sourceWsId);
      if (sourceWs?.manifest_id) {
        // Manifest source ids are prefixed with "manifest:" but managed
        // instances store the bare slug in manifest_id.
        const tmpl = workspaces.find((w) => w.kind === "manifest" && (w.manifest_id === sourceWs.manifest_id || w.id === `manifest:${sourceWs.manifest_id}`));
        if (tmpl) {
          pendingTemplate = tmpl;
          lockedWorkspaceId = null; // actual instance created on first send
        } else {
          // Template hidden or removed: start in Default rather than reuse the old instance.
          lockedWorkspaceId = null;
        }
      } else if (!sourceWs) {
        // The list only holds ready instances — an unknown id means the
        // source workspace was archived or deleted. Never chain to it.
        lockedWorkspaceId = null;
      }
    }

    // Don't silently carry an orchestrator workspace into an unspecified New Chat; pick it from the New menu or chooser.
    if (lockedWorkspaceId && !(opts && "workspaceId" in opts)) {
      const ws = workspaces.find((w) => (w.workspace_id ?? w.id) === lockedWorkspaceId);
      if (orchestratorOn && workspaceIsOrchestrator(workspaceConfigView(ws))) lockedWorkspaceId = null;
    }
    if (pendingTemplate && !(opts && "workspaceId" in opts)) {
      if (orchestratorOn && workspaceIsOrchestrator(workspaceConfigView(pendingTemplate))) pendingTemplate = null;
    }

    // A workspace bound to another agent doesn't carry over.
    if (sessionsOn && lockedWorkspaceId) {
      const ws = workspaces.find((w) => (w.workspace_id ?? w.id) === lockedWorkspaceId);
      if (ws && !workspaceAcceptsAgent(ws, lockedAgentId)) lockedWorkspaceId = null;
    }

    setSelectedModel(lockedModel);
    setAutoResolvedModel(null);
    // Defer pendingWorkspace until after state clears above — set below.
    const thread: ChatThread = { id, title: "New chat", updatedAt: now, model: lockedModel, projectId: lockedProjectId, starred: false, mode: "chat", reasoningLevel: null, agentId: lockedAgentId, workspaceId: lockedWorkspaceId, readOnly: false };
    const fresh = loadThreads(); fresh.unshift({ ...thread, messages: [] }); saveThreads(fresh);
    setThreads((p) => [thread, ...p]); setActiveThreadId(id); setMessages([]); setInput("");
    setArtifacts([]);
    setActiveArtifactId(null);
    setActiveSkillId(null);
    setCenterView("chat");
    pushNav({ view: "chat", threadId: id });
    if (pendingTemplate) { skipPendingWorkspaceClearRef.current = true; setPendingWorkspace(pendingTemplate); }
    focusComposerOnRenderRef.current = opts?.autoFocus !== false;

    // Create in DB — ensureThreadInDb handles retries on later saves if this fails
    fetch("/api/threads", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, title: "New chat", model: "auto", agentId: lockedAgentId, workspaceId: lockedWorkspaceId, projectId: lockedProjectId }),
    })
      .then((r) => { if (r.ok || r.status === 409) dbSyncedThreadsRef.current.add(id); else console.warn("[Stranger Agents] New chat DB creation failed:", r.status); })
      .catch((err) => console.warn("[Stranger Agents] New chat DB creation error:", err));

    return id;
  }

  // Keep the agents:chat-about handler bound to the latest closure of
  // handleNewChat. Assigning during render is safe because the ref is never
  // read during render — only inside the window event handler, which fires
  // after commit. The handler creates the chat and queues a pending send;
  // the effect below dispatches handleSend once activeThreadId catches up.
  chatAboutRef.current = (text: string, agentId?: string | null) => {
    const newThreadId = handleNewChat({ agentId: agentId ?? undefined });
    setPendingChatAbout({ threadId: newThreadId, text });
  };
  handleSendRef.current = (text: string) => {
    // Bypass the read-only check and just call handleSend with explicit text.
    // handleSend reads `input` internally but our text arg overrides it.
    void handleSend(text);
  };

  function handleSelectThread(tid: string) {
    // Switching mid-response is fine (the server turn keeps running and is
    // rejoined on return), but queued follow-ups would fire into the new chat.
    if (isActive && queued.length > 0) return;
    setWsFullscreen(null);
    if (tid === activeThreadId) { setCenterView("chat"); pushNav({ view: "chat", threadId: tid }); return; }
    pruneIfEmpty(activeThreadId);
    setActiveThreadId(tid);
    setFocusDecisionTarget(null);
    const s = loadThreads(); const t = s.find((t) => t.id === tid);
    // Each chat keeps its own model; the DB-backed list knows threads the local cache doesn't.
    setSelectedModel(threads.find((x) => x.id === tid)?.model || t?.model || "auto");
    // A chat changed while open would be stale in the session cache.
    const leaving = getCachedThread(activeThreadId);
    if (leaving && (leaving.messages?.length ?? 0) !== messages.length) forgetThread(activeThreadId);
    // Session-cached chats render instantly; the load effect revalidates.
    const cachedPayload = getCachedThread(tid);
    const cachedMessages = cachedPayload ? payloadMessages(cachedPayload) : [];
    setMessages(cachedMessages.length >= (t?.messages.length ?? 0) && cachedMessages.length > 0 ? cachedMessages : (t?.messages || []));
    if (cachedPayload) setLoadedThreadId(tid);
    setArtifacts(getArtifactsForThread(tid));
    setActiveArtifactId(null);
    pastesRef.current = loadDraftPastes(tid);
    setInput(loadDraft(tid));
    setAutoResolvedModel(null);
    setActiveSkillId(null);
    setCenterView("chat");
    pushNav({ view: "chat", threadId: tid });
  }

  function handleOpenDashboardThread(tid: string, artifactPath?: string) {
    if (artifactPath) {
      pendingArtifactSelectionRef.current = { threadId: tid, path: artifactPath };
      const matchingArtifact = activeThreadIdRef.current === tid
        ? artifactsRef.current.find((artifact) => artifact.path === artifactPath)
        : null;
      if (matchingArtifact) {
        setActiveArtifactId(matchingArtifact.id);
        pendingArtifactSelectionRef.current = null;
        if (!layout.artifactOpen) layout.toggleArtifact();
      }
    }
    const dashboardThread = dashboardData?.recentChats.find((thread) => thread.id === tid);
    const dashboardArtifact = dashboardData?.recentArtifacts.find((artifact) => artifact.thread_id === tid);
    const dashboardThreadLike = dashboardThread || (dashboardArtifact ? {
      id: dashboardArtifact.thread_id,
      title: dashboardArtifact.thread_title || "New chat",
      updated_at: dashboardArtifact.updated_at,
      model: "auto",
      project_name: dashboardArtifact.project_name,
      starred: 0,
      voice_id: null,
      mode: "chat",
    } : null);
    if (dashboardThreadLike && !threads.some((thread) => thread.id === tid)) {
      setThreads((prev) => [{
        id: dashboardThreadLike.id,
        title: dashboardThreadLike.title || "New chat",
        updatedAt: dashboardThreadLike.updated_at,
        model: dashboardThreadLike.model || "auto",
        projectId: null,
        starred: !!dashboardThreadLike.starred,
        mode: dashboardThreadLike.mode || "chat",
        reasoningLevel: null,
        agentId: null,
        readOnly: true,
      }, ...prev]);
    }
    setDashboardWidgetId(null);
    handleSelectThread(tid);
  }


  function handleStarThread(tid: string) {
    const thread = threads.find((t) => t.id === tid);
    if (!thread) return;
    if (thread.readOnly) return;
    const newStarred = !thread.starred;
    fetch(`/api/threads/${tid}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ starred: newStarred ? 1 : 0 }),
    }).catch(() => {});
    const stored = loadThreads();
    const idx = stored.findIndex((t) => t.id === tid);
    if (idx >= 0) { stored[idx].starred = newStarred; saveThreads(stored); }
    setThreads((prev) => prev.map((t) => t.id === tid ? { ...t, starred: newStarred } : t));
  }

  // chat.team_read: private in effect. The server's answer for the open chat wins; otherwise one of
  // this user's own chats is private when marked so, or when unmarked and they're an admin.
  function chatPrivate(t: ChatThread): boolean {
    if (t.isPrivate !== undefined) return t.isPrivate;
    return t.privateMark === 1 || (t.privateMark == null && !t.readOnly && currentUser?.role === "admin");
  }

  // The owner (or an admin) holds a chat back from team readers, or opens it. Either is an explicit choice that sticks.
  function handleTogglePrivate(tid: string) {
    const thread = threads.find((t) => t.id === tid);
    if (!thread || (thread.readOnly && currentUser?.role !== "admin")) return;
    const next = !chatPrivate(thread);
    const before = { privateMark: thread.privateMark, isPrivate: thread.isPrivate, privateDefault: thread.privateDefault };
    setThreads((prev) => prev.map((t) => t.id === tid ? { ...t, privateMark: next ? 1 : 0, isPrivate: next, privateDefault: false } : t));
    fetch(`/api/threads/${tid}/private`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ private: next }) })
      .then((r) => { if (!r.ok) throw new Error(String(r.status)); })
      .catch(() => setThreads((prev) => prev.map((t) => t.id === tid ? { ...t, ...before } : t)));
  }
  // Choose a session workspace before the first message. After that, the
  // workspace is part of the chat contract and stays locked.
  async function handleSetWorkspace(workspaceId: string | null): Promise<boolean> {
    const tid = activeThreadId;
    if (!tid || isReadOnlyThread(tid)) return false;
    if (messages.length > 0) return false;
    await ensureThreadInDb(tid);
    const prevWorkspaceId = threads.find((t) => t.id === tid)?.workspaceId ?? null;
    setThreads((prev) => prev.map((t) => t.id === tid ? { ...t, workspaceId } : t));
    try {
      const res = await fetch(`/api/threads/${tid}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId }),
      });
      if (!res.ok) {
        setThreads((prev) => prev.map((t) => t.id === tid ? { ...t, workspaceId: prevWorkspaceId } : t));
        return false;
      }
      return true;
    } catch {
      setThreads((prev) => prev.map((t) => t.id === tid ? { ...t, workspaceId: prevWorkspaceId } : t));
      return false;
    }
  }

  async function handleChooseWorkspace(workspace: WorkspaceChoice) {
    if (workspace.kind === "virtual") {
      setPendingWorkspace(null);
      await handleSetWorkspace(null);
      setNewChatChooser(null);
      return;
    }

    let applied = false;
    if (workspace.kind === "linked" || workspace.kind === "managed") {
      setPendingWorkspace(null);
      applied = await handleSetWorkspace(workspace.workspace_id ?? workspace.id);
      setNewChatChooser(null);
    } else if (workspace.kind === "manifest" && workspace.manifest_id) {
      // Defer instance creation until the first message (materializePendingWorkspace).
      // Just remember the choice and clear any concrete workspace selection.
      applied = await handleSetWorkspace(null);
      if (applied) setPendingWorkspace(workspace);
      setNewChatChooser(null);
    }

    if (applied && orchestratorOn && workspaceIsOrchestrator(workspaceConfigView(workspace))) {
      openDecisionsPane();
    }
  }

  // Materialize a pending manifest template into a managed instance. Called on
  // first send so picking templates on the new-chat screen doesn't create
  // throwaway workspaces. Awaits the thread PATCH so the chat route reads the
  // workspace_id from the DB on the very first turn.
  async function materializePendingWorkspace(): Promise<void> {
    const tid = activeThreadId;
    const pending = pendingWorkspace;
    if (!pending || !tid || activeThread?.workspaceId) return;
    if (pending.kind !== "manifest" || !pending.manifest_id) return;
    try {
      const res = await fetch("/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "managed",
          manifestId: pending.manifest_id,
          agentId: activeThread?.agentId ?? activeAgent?.id ?? null,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Create failed");
      const created: WorkspaceChoice = {
        id: data.id,
        name: data.name || pending.name,
        kind: "managed",
        description: pending.description || "Managed workspace built from a manifest.",
        workspace_id: data.id,
        root_path: data.root_path,
        status: data.status,
        manifest_id: data.manifest_id,
        activeThreadCount: data.activeThreadCount,
      };
      setWorkspaces((prev) => prev.some((c) => c.id === created.id) ? prev : [...prev, created]);
      await ensureThreadInDb(tid);
      await fetch(`/api/threads/${tid}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId: data.id }),
      });
      setThreads((prev) => prev.map((t) => t.id === tid ? { ...t, workspaceId: data.id } : t));
      setWorkspacesRefreshKey((key) => key + 1);
      setPendingWorkspace(null);
    } catch (err) {
      console.warn("[Stranger Agents] Pending workspace materialize failed:", err);
    }
  }

  // Restore an archived workspace for the current chat. Creates a fresh
  // managed instance from the manifest template, updates the thread, and
  // copies existing DB artifacts into the new workspace directory.
  const [restoringWorkspace, setRestoringWorkspace] = useState(false);
  const [archivedWsInfo, setArchivedWsInfo] = useState<{ manifestId: string; name: string } | null>(null);

  // When the thread's workspace is archived/unavailable, fetch its info so we
  // can show a restore banner. Must be above the !hydrated early return to
  // satisfy rules of hooks.
  const wsIdForArchiveCheck = activeThread?.workspaceId ?? null;
  useEffect(() => {
    if (!wsIdForArchiveCheck) { setArchivedWsInfo(null); return; }
    // Check if this workspace is in the ready workspaces list
    const wsReady = workspaces.some((w) => (w.workspace_id ?? w.id) === wsIdForArchiveCheck && w.kind === "managed");
    if (wsReady || pendingWorkspace) { setArchivedWsInfo(null); return; }
    let cancelled = false;
    fetch(`/api/workspaces/${wsIdForArchiveCheck}`)
      .then((r) => r.ok ? r.json() : null)
      .then((data) => {
        if (cancelled || !data) return;
        if (data.status === "archived" || data.status === "error") {
          setArchivedWsInfo({ manifestId: data.manifest_id, name: data.name });
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [wsIdForArchiveCheck, workspaces, pendingWorkspace]);
  async function handleRestoreWorkspace() {
    const tid = activeThreadId;
    const oldWsId = activeThread?.workspaceId;
    if (!tid || !oldWsId) return;
    setRestoringWorkspace(true);
    try {
      // 1. Get the archived workspace's manifest_id
      const wsRes = await fetch(`/api/workspaces/${oldWsId}`);
      const wsData = await wsRes.json();
      if (!wsRes.ok) throw new Error(wsData.error || "Failed to load old workspace");
      const manifestId = wsData.manifest_id;
      if (!manifestId) throw new Error("Old workspace has no manifest template");

      // 2. Create a fresh managed instance from the template
      const createRes = await fetch("/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "managed",
          manifestId,
          agentId: activeThread?.agentId ?? activeAgent?.id ?? null,
        }),
      });
      const created = await createRes.json();
      if (!createRes.ok) throw new Error(created.error || "Create failed");

      // 3. Copy artifacts into the new workspace
      for (const art of artifacts) {
        if (!art.content) continue;
        try {
          await fetch(`/api/workspaces/${created.id}/files`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path: art.path, content: art.content }),
          });
        } catch { /* non-fatal — artifacts are still in DB */ }
      }

      // 4. Update the thread's workspace_id
      await ensureThreadInDb(tid);
      await fetch(`/api/threads/${tid}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId: created.id }),
      });
      setThreads((prev) => prev.map((t) => t.id === tid ? { ...t, workspaceId: created.id } : t));

      // 5. Add the new instance to the workspaces list and refresh
      const newWs: WorkspaceChoice = {
        id: created.id,
        name: created.name,
        kind: "managed",
        description: "Restored workspace.",
        workspace_id: created.id,
        root_path: created.root_path,
        status: created.status,
        manifest_id: created.manifest_id,
        activeThreadCount: 0,
      };
      setWorkspaces((prev) => prev.some((c) => c.id === newWs.id) ? prev : [...prev, newWs]);
      setWorkspacesRefreshKey((key) => key + 1);
    } catch (err) {
      console.warn("[Stranger Agents] Workspace restore failed:", err);
    } finally {
      setRestoringWorkspace(false);
    }
  }

  function cycleMode() {
    const currentMode = activeThread?.mode || "chat";
    const modeIds = modes.map((m) => m.id);
    const idx = modeIds.indexOf(currentMode);
    const next = modeIds[(idx + 1) % modeIds.length];
    handleSetMode(next);
    // Keep focus on composer so Shift+Tab keeps working
    setTimeout(() => composerRef.current?.focus(), 0);
  }

  function handleSetMode(mode: string) {
    const tid = activeThreadId;
    if (!tid) return;
    if (isReadOnlyThread(tid)) return;
    // Record the assistant turn count at manual set so the auto-mode router
    // can back off for a few turns before overriding the user's choice.
    const assistantCount = messages.filter((m) => m.role === "assistant").length;
    modeManualSetAtRef.current.set(tid, assistantCount);
    // Manual choice clears any standing auto-mode override.
    modeOverrideRef.current.delete(tid);
    fetch(`/api/threads/${tid}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode }),
    }).catch(() => {});
    setThreads((prev) => prev.map((t) => t.id === tid ? { ...t, mode } : t));
  }

  // Change the active thread's agent. Only meaningful before the first message
  // (after that the agent is locked); the new-chat screen surfaces this.
  function handleSetThreadAgent(agentId: string) {
    const tid = activeThreadId;
    if (!tid) return;
    if (isReadOnlyThread(tid)) return;
    if (messages.length > 0) return;
    fetch(`/api/threads/${tid}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId }),
    }).catch(() => {});
    setThreads((prev) => prev.map((t) => t.id === tid ? { ...t, agentId } : t));
    if (sessionsOn) {
      // The workspace follows the agent: its last one, else keep the current one if it still fits.
      const last = lastWorkspaceForAgent(agentId);
      const current = activeThread?.workspaceId ? workspaces.find((w) => (w.workspace_id ?? w.id) === activeThread.workspaceId) : null;
      if (last && last !== (activeThread?.workspaceId ?? null)) { setPendingWorkspace(null); void handleSetWorkspace(last); }
      else if (current && !workspaceAcceptsAgent(current, agentId)) { setPendingWorkspace(null); void handleSetWorkspace(null); }
    }
  }

  /** The workspace of the agent's most recent non-empty chat, if it's still offered and still takes that agent. */
  function lastWorkspaceForAgent(agentId: string): string | null {
    const recent = loadThreads()
      .filter((t) => t.agentId === agentId && t.id !== activeThreadId && t.messages.length > 0 && t.workspaceId)
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    for (const t of recent) {
      const ws = workspaces.find((w) => (w.kind === "linked" || w.kind === "managed") && (w.workspace_id ?? w.id) === t.workspaceId);
      if (ws && workspaceAcceptsAgent(ws, agentId)) return ws.workspace_id ?? ws.id;
    }
    return null;
  }

  /** "Claude Code · Opus 5.5" style label for a workspace's harnesses. */
  function harnessSummary(w: WorkspaceChoice): string {
    if (!sessionHarnesses) return "";
    return workspaceHarnesses(workspaceConfigView(w), sessionHarnesses)
      .map((h) => (h.kind && h.defaultModel ? `${h.label} · ${h.models.find((m) => m.id === h.defaultModel)?.label ?? h.defaultModel}` : h.label))
      .join("  /  ");
  }

  function handleSetReasoningLevel(level: ReasoningLevel | null) {
    const tid = activeThreadId;
    if (!tid) return;
    if (isReadOnlyThread(tid)) return;
    fetch(`/api/threads/${tid}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reasoningLevel: level }),
    }).catch(() => {});
    setThreads((prev) => prev.map((t) => t.id === tid ? { ...t, reasoningLevel: level } : t));
  }

  // Most recent non-empty chat in a project — used to infer defaults for
  // new chats created within that project. Empty threads are skipped so an
  // abandoned "New chat" doesn't become the template. Reads from localStorage
  // (StoredThread[]) which includes messages; the React state threads array
  // (ChatThread[]) does not.
  function lastThreadInProject(projectId: string): ChatThread | undefined {
    return loadThreads()
      .filter((t) => t.projectId === projectId && t.id !== activeThreadId && t.messages.length > 0)
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))[0];
  }

  // Set the model for the active (new) chat. Model is session state applied on
  // send; persist it to the thread so it survives a reload before first message.
  function handleSetThreadModel(modelId: string) {
    const tid = activeThreadId;
    modelPickedAtRef.current = Date.now();
    setSelectedModel(modelId);
    if (!tid || isReadOnlyThread(tid)) return;
    fetch(`/api/threads/${tid}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: modelId }),
    }).catch(() => {});
    setThreads((prev) => prev.map((t) => t.id === tid ? { ...t, model: modelId } : t));
  }

  // Choose a project for the new chat. Prefills agent/workspace from the
  // most recent chat in that project — all still changeable below. If the
  // last chat used a managed workspace, carry the manifest template (not the
  // literal instance) so a fresh instance is created on first send. Model
  // always resets to auto.
  function handleSetThreadProject(projectId: string | null) {
    const tid = activeThreadId;
    if (!tid || isReadOnlyThread(tid) || messages.length > 0) return;
    handleMoveToProject(tid, projectId);
    if (projectId) {
      const last = lastThreadInProject(projectId);
      if (last) {
        if (last.agentId) handleSetThreadAgent(last.agentId);
        setPendingWorkspace(null);
        const sourceWs = last.workspaceId ? workspaces.find((w) => (w.workspace_id ?? w.id) === last.workspaceId) : null;
        if (sourceWs?.manifest_id) {
          const tmpl = workspaces.find((w) => w.kind === "manifest" && (w.manifest_id === sourceWs.manifest_id || w.id === `manifest:${sourceWs.manifest_id}`));
          if (tmpl) {
            setPendingWorkspace(tmpl);
            void handleSetWorkspace(null);
          } else {
            void handleSetWorkspace(null);
          }
        } else {
          void handleSetWorkspace(last.workspaceId ?? null);
        }
        handleSetThreadModel("auto");
      }
    }
  }

  function cycleReasoning(direction: 1 | -1) {
    const meta = selectedModelMeta;
    if (!meta?.reasoning) return;
    const levels = meta.reasoning.levels;
    const current = activeThread?.reasoningLevel || meta.reasoning.default;
    const idx = levels.indexOf(current);
    const safeIdx = idx < 0 ? 0 : idx;
    const nextIdx = (safeIdx + direction + levels.length) % levels.length;
    handleSetReasoningLevel(levels[nextIdx]);
    setTimeout(() => composerRef.current?.focus(), 0);
  }

  // /reasoning [level]: no arg cycles forward, a level name sets it
  function applyReasoningCommand(arg: string): boolean {
    const levels = selectedModelMeta?.reasoning?.levels;
    if (!levels) return false;
    if (!arg) { cycleReasoning(1); return true; }
    const level = levels.find((l) => l === arg);
    if (!level) return false;
    handleSetReasoningLevel(level);
    return true;
  }

  function handleRenameThread(tid: string) {
    const thread = threads.find((t) => t.id === tid);
    if (!thread) return;
    if (thread.readOnly) return;
    const newTitle = prompt("Rename chat:", thread.title);
    if (!newTitle || newTitle === thread.title) return;
    fetch(`/api/threads/${tid}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: newTitle, titleManual: true }),
    }).catch(() => {});
    const stored = loadThreads();
    const idx = stored.findIndex((t) => t.id === tid);
    if (idx >= 0) { stored[idx].title = newTitle; saveThreads(stored); }
    setThreads((prev) => prev.map((t) => t.id === tid ? { ...t, title: newTitle } : t));
  }

  function handleDeleteThread(tid: string) {
    if (isReadOnlyThread(tid)) return;
    discardEarlyUploads(stashedPendingRef.current.get(tid) ?? []);
    stashedPendingRef.current.delete(tid);
    discardSessionFiles(tid);
    if (pendingOwnerRef.current === tid) {
      discardEarlyUploads(pendingFilesRef.current);
      pendingFilesRef.current = [];
      pendingOwnerRef.current = null;
      setPendingFiles([]);
    }
    // Remove from localStorage
    const stored = loadThreads();
    saveThreads(stored.filter((t) => t.id !== tid));
    deleteArtifactsForThread(tid);
    clearDraft(tid);
    clearDraft(sessionDraftKey(tid));
    forgetSession(tid);
    // Remove from DB
    fetch(`/api/threads/${tid}`, { method: "DELETE" }).catch(() => {});
    // Update React state
    setThreads((prev) => {
      const remaining = prev.filter((t) => t.id !== tid);
      if (remaining.length === 0) {
        // Will create new chat below
        return prev;
      }
      return remaining;
    });
    // Switch to another thread or create new
    const remaining = threads.filter((t) => t.id !== tid);
    if (remaining.length === 0) {
      handleNewChat();
    } else if (tid === activeThreadId) {
      setActiveThreadId(remaining[0].id);
      setSelectedModel(remaining[0].model || "claude-sonnet-4-6");
    }
  }
  // --- File attachment handlers ---
  function validateFile(file: File): string | null {
    if (BLOCKED_EXTENSIONS.has(getFileExt(file.name))) return `File type .${getFileExt(file.name)} is not allowed.`;
    if (file.size > uploadLimitFor(file, featureEnabled("chat.screen_record"))) return OVERSIZED_MESSAGE;
    return null;
  }

  function patchPendingFile(id: string, next: Partial<PendingFile>) {
    setPendingFiles((prev) => prev.map((f) => (f.id === id ? { ...f, ...next } : f)));
    // A chip waiting in a chat that isn't open is updated there.
    for (const [tid, list] of stashedPendingRef.current) {
      if (list.some((f) => f.id === id)) stashedPendingRef.current.set(tid, list.map((f) => (f.id === id ? { ...f, ...next } : f)));
    }
  }

  /** A finished recording goes to the chat on screen: a session chat's files, else the composer's. */
  function attachRecording(file: File) {
    if (!activeThreadId || isReadOnlyThread(activeThreadId)) {
      // Nowhere to attach it: keep a copy on this computer instead of losing it (HQ ones are saved already).
      if (recordingQualityOf(file) !== "hq") saveRecordingCopy(file);
      setRunError("This chat can't take attachments, so the recording was saved to your downloads.");
      return;
    }
    if (activeSessionHarness) {
      const err = addSessionFiles(activeThreadId, [file], featureEnabled("chat.screen_record"));
      if (err) setRunError(err);
      return;
    }
    handleFilesSelected([file]);
  }

  // A video uploads as soon as it's added; its chip follows the transcript.
  function uploadVideoEarly(pf: PendingFile, threadId: string): PendingFile {
    const abort = new AbortController();
    const upload = (async (): Promise<EarlyUpload> => {
      if (!(await ensureThreadInDb(threadId))) throw new Error("Couldn't save this chat");
      const res = await uploadAttachmentFile(threadId, pf.file, {
        signal: abort.signal,
        onProgress: (f) => { if (!abort.signal.aborted && f < 1) patchPendingFile(pf.id, { note: `Uploading… ${Math.round(f * 100)}%` }); },
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body?.id) throw Object.assign(new Error(body?.error || `Upload failed (${res.status})`), { retryable: res.status >= 500 || res.status === 429 || !res.status });
      if (abort.signal.aborted) { fetch(`/api/attachments/${body.id}`, { method: "DELETE" }).catch(() => {}); return { att: null, retryable: false }; }
      patchPendingFile(pf.id, { note: "Transcribing…", attId: body.id });
      void pollRecordingTranscript(body.id, abort.signal).then((note) => { if (note) patchPendingFile(pf.id, { note }); });
      return { att: body as Attachment };
    })().catch((err): EarlyUpload => {
      // A network error (fetch threw) or a 5xx can be retried; a 4xx refusal can't.
      const retryable = !abort.signal.aborted && ((err as { retryable?: boolean }).retryable ?? err instanceof TypeError);
      if (!abort.signal.aborted) patchPendingFile(pf.id, { error: (err as Error).message, note: undefined });
      return { att: null, retryable };
    });
    return { ...pf, upload, abort, note: "Uploading…" };
  }

  function handleFilesSelected(files: FileList | File[]) {
    if (isReadOnlyThread(activeThreadId)) return;
    const newPending: PendingFile[] = [];
    for (const file of Array.from(files)) {
      const err = validateFile(file);
      const previewUrl = !err && IMAGE_MIME_TYPES.has(file.type) ? URL.createObjectURL(file) : undefined;
      const pf: PendingFile = { file, id: createId(), previewUrl, error: err || undefined };
      newPending.push(!err && activeThreadId && file.type.startsWith("video/") && featureEnabled("chat.screen_record") ? uploadVideoEarly(pf, activeThreadId) : pf);
    }
    setPendingFiles((prev) => [...prev, ...newPending]);
  }

  // Cancel early uploads that won't be sent, and delete any that already landed.
  function removePendingFile(id: string) {
    discardEarlyUploads(pendingFilesRef.current.filter((f) => f.id === id));
    // The ref changes now, so a Send waiting on uploads sees the removal right away.
    pendingFilesRef.current = pendingFilesRef.current.filter((f) => f.id !== id);
    setPendingFiles((prev) => prev.filter((f) => f.id !== id));
  }

  function handleDeleteAttachment(attId: string) {
    if (isReadOnlyThread(activeThreadId)) return;
    fetch(`/api/attachments/${attId}`, { method: "DELETE" }).catch(() => {});
    setAttachments((prev) => prev.filter((a) => a.id !== attId));
  }

  // Upload all valid pending files, returns the created attachment records
  async function uploadPendingFiles(list: PendingFile[] = pendingFiles): Promise<Attachment[]> {
    const valid = list.filter((pf) => !pf.error);
    if (valid.length === 0) return [];
    const results: Attachment[] = [];
    await Promise.all(valid.map(async (pf) => {
      if (pf.upload) {
        const r = await pf.upload;
        if (r.att) results.push(r.att);
        return;
      }
      try {
        if (!activeThreadId) return;
        const res = await uploadAttachmentFile(activeThreadId, pf.file);
        if (res.ok) {
          const att: Attachment = await res.json();
          results.push(att);
        }
      } catch {}
    }));
    return results;
  }

  // --- Drag-and-drop on composer ---
  function handleDragOver(e: React.DragEvent) { e.preventDefault(); e.stopPropagation(); setDragOver(true); }
  function handleDragLeave(e: React.DragEvent) { e.preventDefault(); e.stopPropagation(); setDragOver(false); }
  function handleDrop(e: React.DragEvent) {
    e.preventDefault(); e.stopPropagation(); setDragOver(false);
    if (e.dataTransfer.files.length > 0) handleFilesSelected(e.dataTransfer.files);
  }

  async function resolveAutoModel(text: string) {
    if (selectedModel !== "auto") { setAutoResolvedModel(null); return null; }
    try {
      const res = await fetch("/api/auto-model", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text,
          skillId: activeSkillId || undefined,
          hasToolCalls: messages.some((m) => m.role === "assistant" && getMessageText(m).includes("tool-invocation")),
          currentMode: activeThread?.mode || "chat",
          messages: messages
            .filter((m) => m.role === "user" || m.role === "assistant")
            .map((m) => ({
              role: m.role,
              content: getMessageText(m),
            })),
        }),
      });
      const decision = await res.json();
      setAutoResolvedModel(decision);
      // Apply mode suggestion with graduated thresholds before the chat call
      // fires, so body.mode reflects the new selection and the chip updates.
      maybeApplyAutoMode(decision);
      return decision;
    } catch {
      setAutoResolvedModel(null);
      return null;
    }
  }

  function maybeApplyAutoMode(decision: { suggestedMode?: string; modeConfidence?: number | null } | null) {
    if (!decision || !activeThreadId) return;
    const suggested = decision.suggestedMode;
    if (!suggested) return;
    const t = threads.find((x) => x.id === activeThreadId);
    const currentMode = t?.mode || "chat";
    if (currentMode === suggested) return;

    // Threshold based on turns since the user last manually picked a mode.
    const assistantCount = messages.filter((m) => m.role === "assistant").length;
    const setAt = modeManualSetAtRef.current.get(activeThreadId);
    let threshold: number;
    if (setAt === undefined) {
      threshold = MODE_CONFIDENCE_SCHEDULE[MODE_CONFIDENCE_SCHEDULE.length - 1];
    } else {
      const turnsSince = Math.max(0, assistantCount - setAt);
      threshold = MODE_CONFIDENCE_SCHEDULE[Math.min(turnsSince, MODE_CONFIDENCE_SCHEDULE.length - 1)];
    }
    const conf = typeof decision.modeConfidence === "number" ? decision.modeConfidence : null;
    if (conf === null || conf < threshold) return;

    modeOverrideRef.current.set(activeThreadId, suggested);
    fetch(`/api/threads/${activeThreadId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: suggested }),
    }).catch(() => {});
    setThreads((prev) => prev.map((x) => x.id === activeThreadId ? { ...x, mode: suggested } : x));
  }

  async function primeStreamDebug(text: string) {
    const resolvedModel =
      selectedModel === "auto"
        ? (await resolveAutoModel(text))?.model || undefined
        : selectedModel;
    setStreamDebug(resolvedModel ? { model: resolvedModel } : null);
  }

  // Track which artifact the LLM last knew about being in view
  const lastSignaledPathRef = useRef<string | null>(null);

  // Slash commands: /clear or /new (archive, fresh chat), /checkpoint [note], /end [note], /compact (/reasoning lives in handleSend)
  async function handleSlashCommand(cmd: string, arg: string): Promise<void> {
    const tid = activeThreadId;
    if (!tid) return;
    await ensureThreadInDb(tid);

    function appendContextMessage(id: string, msgText: string) {
      const msg: UIMessage = { id, role: "user", parts: [{ type: "text", text: msgText }] };
      setMessages((prev) => [...prev, msg]);
    }

    // A fresh start: archive this chat (when it has anything in it) and open a new one.
    if (cmd === "clear" || cmd === "new") {
      if (messages.length > 0) inbox.mark(tid, "archive");
      handleNewChat();
      return;
    }

    if (cmd === "compact") {
      const compactPendingId = `cmd-pending-${Date.now()}`;
      appendContextMessage(compactPendingId, "[Context: Compacting conversation…]");
      try {
        const res = await fetch(`/api/threads/${tid}/compact`, { method: "POST" });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Compaction failed");
        setMessages((prev) => prev.filter((m) => m.id !== compactPendingId));
        appendContextMessage(`cmd-compact-${Date.now()}`, data.compacted
          ? `[Context: Compacted v${data.summaryVersion} — ${formatCompactTokens(data.preEstimatedTokens)}→${formatCompactTokens(data.postEstimatedTokens)} tokens]`
          : "[Context: Nothing to compact — the conversation already fits the recent-context budget]");
      } catch (err) {
        setMessages((prev) => prev.filter((m) => m.id !== compactPendingId));
        appendContextMessage(`cmd-err-${Date.now()}`, `[Context: /compact failed — ${err instanceof Error ? err.message : "unknown error"}]`);
      }
      return;
    }

    // checkpoint | end
    const pendingId = `cmd-pending-${Date.now()}`;
    appendContextMessage(pendingId, `[Context: ${cmd === "end" ? "Ending session" : "Saving checkpoint"}…]`);
    try {
      const res = await fetch(`/api/threads/${tid}/checkpoint`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: cmd, note: arg || undefined }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Checkpoint failed");
      setMessages((prev) => prev.filter((m) => m.id !== pendingId));
      const label = cmd === "end" ? "Session ended" : "Checkpoint";
      appendContextMessage(data.messageId, `[Context: ${label}${data.memoryId ? " — stored to memory" : " — memory store FAILED"}]\n\n${data.summary}`);
    } catch (err) {
      setMessages((prev) => prev.filter((m) => m.id !== pendingId));
      appendContextMessage(`cmd-err-${Date.now()}`, `[Context: /${cmd} failed — ${err instanceof Error ? err.message : "unknown error"}]`);
    }
  }

  async function handleSend(text?: string, opts?: { fromVoice?: boolean }) {
    if (isReadOnlyThread(activeThreadId)) return;
    const fromVoice = !!opts?.fromVoice;
    // Voice turns send only the spoken transcript and preserve any in-progress typed draft or pending attachments.
    const c = fromVoice ? (text ?? "").trim() : takeComposerText(text ?? input);
    const hasValidFiles = !fromVoice && pendingFiles.some((f) => !f.error);
    if ((!c && !hasValidFiles) || isActive) return;

    // Barge-in immediately when the user submits typed text while Voice Mode is open on this chat.
    if (!fromVoice && voiceRef.current?.active && !voiceRef.current.pausedAway) {
      voiceRef.current.cancelSpeech();
    }

    if (!fromVoice) {
      const reasoningMatch = c.match(/^\/(?:reasoning|think)\b\s*(\S*)\s*$/i);
      if (reasoningMatch && activeThreadId && selectedModelMeta?.reasoning && canPickModel) {
        // Unknown level: leave the text in the composer so it can be corrected
        if (!applyReasoningCommand(reasoningMatch[1].toLowerCase())) return;
        setComposer(""); if (composerRef.current) { composerRef.current.style.height = "auto"; composerRef.current.style.overflowY = "hidden"; }
        return;
      }

      if (canResumeNew && /^\/resume\s*$/i.test(c)) {
        setComposer(""); if (composerRef.current) { composerRef.current.style.height = "auto"; composerRef.current.style.overflowY = "hidden"; }
        await openResumePicker(false);
        return;
      }

      const slashMatch = c.match(/^\/(clear|new|checkpoint|end|compact)\b\s*([\s\S]*)$/i);
      if (slashMatch && activeThreadId) {
        setComposer(""); if (composerRef.current) { composerRef.current.style.height = "auto"; composerRef.current.style.overflowY = "hidden"; }
        await handleSlashCommand(slashMatch[1].toLowerCase(), slashMatch[2].trim());
        return;
      }
    }

    // Only when the Run with bar is showing, so a remembered harness never starts a session unseen.
    if (sessionsOn && sessionHarnesses && runsSession && messages.length === 0 && activeThreadId && !activeSessionHarness) {
      if (!fromVoice && pendingFiles.some((f) => f.error)) { setRunError("Remove the files that can't be attached first."); return; }
      if (!fromVoice && voiceRef.current?.active && !voiceRef.current.pausedAway) voiceRef.current.armForReply({ deferGuard: true });
      const ok = await startSessionFromComposer(c, { fromVoice });
      if (!ok && !fromVoice && voiceRef.current?.active && !voiceRef.current.pausedAway) voiceRef.current.bargeIn({ skipStopGeneration: true });
      return;
    }

    // A recording that failed to upload is only in its chip: never send past it.
    // The files this message carries: re-read after waiting, since chips can be removed meanwhile.
    let sendFiles = pendingFiles;
    let composerCleared = false;
    if (!fromVoice && pendingFiles.some((f) => f.upload)) {
      if (waitingOnUploadRef.current) return;
      waitingOnUploadRef.current = true;
      const startedIn = activeThreadIdRef.current;
      const startIds = new Set(pendingFiles.map((f) => f.id));
      // Clear now so anything typed during the wait stays for the next message.
      setComposer(""); composerCleared = true;
      const restoreText = () => { if (!composerRef.current?.value) setComposer(c); };
      let outcomes: Array<{ f: PendingFile; r: EarlyUpload } | null>;
      try {
        outcomes = await Promise.all(pendingFiles.map(async (f) => (f.upload ? { f, r: await f.upload } : null)));
      } finally {
        waitingOnUploadRef.current = false;
      }
      // Switched chats while waiting: those uploads were discarded with the old chat; keep the text as its draft.
      if (activeThreadIdRef.current !== startedIn) { if (c) saveDraft(startedIn, c); return; }
      // Chips removed while waiting aren't failures.
      const stillPending = new Set(pendingFilesRef.current.map((f) => f.id));
      const failed = outcomes.filter((o): o is { f: PendingFile; r: { att: null; retryable: boolean } } => !!o && !o.r.att && stillPending.has(o.f.id));
      if (failed.length) {
        const retry = new Set(failed.filter((o) => o.r.retryable).map((o) => o.f.id));
        if (retry.size && activeThreadId) {
          const fresh = new Map(pendingFilesRef.current.filter((f) => retry.has(f.id)).map((f) => [f.id, uploadVideoEarly({ ...f, error: undefined }, activeThreadId)] as const));
          pendingFilesRef.current = pendingFilesRef.current.map((f) => fresh.get(f.id) ?? f);
          setPendingFiles((prev) => prev.map((f) => fresh.get(f.id) ?? f));
          setRunError("A recording didn't upload, so it's uploading again. Send once it shows Transcribing…");
        } else {
          setRunError("A recording couldn't be attached. Remove it (×) to send without it.");
        }
        restoreText();
        return;
      }
      // Only the files Send was pressed with (minus any removed); ones added meanwhile wait for the next message.
      sendFiles = pendingFilesRef.current.filter((f) => startIds.has(f.id));
      if (!c && !sendFiles.some((f) => !f.error)) return;
    }

    setJustInterrupted(false);
    if (!fromVoice) {
      if (!composerCleared) setComposer("");
      if (composerRef.current) { composerRef.current.style.height = "auto"; composerRef.current.style.overflowY = "hidden"; }
    }

    // Inject a view-change signal if the active artifact changed since last message
    const currentPath = activeArtifact?.path || null;
    if (currentPath && currentPath !== lastSignaledPathRef.current && artifacts.length > 1) {
      const ver = activeArtifact?.versions.length || 1;
      const viewMsg: UIMessage = {
        id: `ctx-view-${Date.now()}`,
        role: "user",
        parts: [{ type: "text", text: `[Context: Now viewing "${currentPath}" (v${ver})]` }],
      };
      setMessages((prev) => [...prev, viewMsg]);
    }
    lastSignaledPathRef.current = currentPath;

    // Fire routing in background — don't block message display
    primeStreamDebug(c);

    // Upload pending files on send (typed sends only; voice sends leave pending attachments untouched).
    let uploadedAtts: Attachment[] = [];
    if (!fromVoice) {
      if (sendFiles.some((f) => !f.error)) {
        uploadedAtts = await uploadPendingFiles(sendFiles);
        setAttachments((prev) => [...prev, ...uploadedAtts]);
      }
      // The message owns these now: stop transcript polls and keep tab-close cleanup off them.
      // Files added while Send waited stay for the next message.
      const sent = new Set(sendFiles.map((f) => f.id));
      pendingFilesRef.current = pendingFilesRef.current.filter((f) => !sent.has(f.id));
      for (const pf of sendFiles) { if (pf.previewUrl) URL.revokeObjectURL(pf.previewUrl); pf.abort?.abort(); }
      setPendingFiles((prev) => prev.filter((f) => !sent.has(f.id)));
    }

    // Build message text with attachment references
    let messageText = c;
    if (uploadedAtts.length > 0) {
      const attLines = uploadedAtts.map((att) => {
        const isImg = IMAGE_MIME_TYPES.has(att.mime_type);
        return `- ${att.original_name} (${humanSize(att.size)}${isImg ? ", image" : ""}) [attachment:${att.id}]`;
      });
      messageText = messageText ? `${messageText}\n\n📎 Attached files:\n${attLines.join("\n")}` : `📎 Attached files:\n${attLines.join("\n")}`;
    }
    await materializePendingWorkspace();
    // Arm voice reply tracking (and its 4s guard) only after async pre-flight finishes.
    if (!fromVoice && voiceRef.current?.active && !voiceRef.current.pausedAway) {
      voiceRef.current.armForReply();
    }
    sendMessage({ text: messageText }, { body: { ...chatBody(), attachmentIds: uploadedAtts.map((a) => a.id) } });
  }
  // Mid-loop nudge: while a response is streaming, submitting feeds the text
  // into the running tool loop (via /api/chat/steer) instead of starting a new
  // turn. Shows the nudge optimistically in the transcript. If the stream just
  // finished (race), falls back to sending it as a normal message.
  async function handleNudge() {
    const c = takeComposerText(input);
    if (!c || !activeThreadId) return;
    // Re-arm voice mode on the active reply so the post-nudge text speaks and turn-end returns to listening.
    if (voiceRef.current?.active && !voiceRef.current.pausedAway) voiceRef.current.armForNudge();
    setComposer(""); if (composerRef.current) { composerRef.current.style.height = "auto"; composerRef.current.style.overflowY = "hidden"; }
    const nudgeMsg: UIMessage = { id: `nudge-${Date.now()}`, role: "user", parts: [{ type: "text", text: c }] };
    setMessages((prev) => [...prev, nudgeMsg]);
    try {
      const res = await fetch("/api/chat/steer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId: activeThreadId, text: c }),
      });
      const data = await res.json().catch(() => ({} as { status?: string }));
      if (data?.status !== "queued") {
        setMessages((prev) => prev.filter((m) => m.id !== nudgeMsg.id));
        handleSend(c);
      }
    } catch {
      setMessages((prev) => prev.filter((m) => m.id !== nudgeMsg.id));
      handleSend(c);
    }
  }
  // Queue a message to send after the current response finishes (Cmd/Ctrl+Enter).
  // If nothing is streaming, there's nothing to wait for — just send it.
  function handleQueue() {
    const c = takeComposerText(input);
    if (!c) return;
    if (!isActive) { handleSend(c); return; }
    setQueued((q) => [...q, c]);
    setComposer(""); if (composerRef.current) { composerRef.current.style.height = "auto"; composerRef.current.style.overflowY = "hidden"; }
  }
  function handleComposerKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) { if (e.key === "Escape" && isActive) { e.preventDefault(); handleInterrupt(); return; } if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); handleQueue(); return; } if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); if (isActive && input.trim()) { handleNudge(); } else { handleSend(); } } if (e.key === "Tab" && e.shiftKey) { e.preventDefault(); cycleMode(); } }
  function handleInputChange(e: React.ChangeEvent<HTMLTextAreaElement>) { setComposer(e.target.value); autoResize(); }
  // Composer text is saved per chat until sent, so switching chats doesn't lose it.
  function setComposer(text: string) { if (!text) pastesRef.current = new Map(); setInput(text); saveDraft(activeThreadIdRef.current, text, pastesRef.current); }
  function updateComposer(update: (current: string) => string) {
    setInput((cur) => { const next = update(cur); saveDraft(activeThreadIdRef.current, next, pastesRef.current); return next; });
  }
  // Expand paste placeholders and trim. Pastes stay until the composer is cleared, so a refused send can retry.
  function takeComposerText(raw: string): string {
    return expandPastes(raw, pastesRef.current).trim();
  }
  // Long text pastes collapse to a placeholder; file pastes keep the default path.
  function handleComposerPaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    // Pasted images (screenshots) attach like a drop. Copied cells or rich text bring a picture too; the text wins then.
    if (e.clipboardData.files.length && !e.clipboardData.getData("text/plain")) { e.preventDefault(); handleFilesSelected(e.clipboardData.files); return; }
    if (e.clipboardData.files.length) return;
    const chip = collapsePaste(pastesRef.current, e.clipboardData.getData("text/plain"));
    if (!chip) return;
    e.preventDefault();
    const el = e.currentTarget;
    const start = el.selectionStart ?? input.length;
    const end = el.selectionEnd ?? start;
    updateComposer((cur) => cur.slice(0, start) + chip + cur.slice(end));
    requestAnimationFrame(() => { el.selectionStart = el.selectionEnd = start + chip.length; autoResize(); });
  }

  function handleArtifactChange(updated: Artifact, isUserEdit?: boolean) {
    if (isReadOnlyThread(activeThreadId)) return;
    setArtifacts((prev) => {
      const idx = prev.findIndex((a) => a.id === updated.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = updated;
        return next;
      }
      return [...prev, updated];
    });

    // Inject a context message when the user manually edits an artifact
    // This gives the LLM visibility into changes that aren't in tool call outputs
    if (isUserEdit && updated.content) {
      const versionLabel = `v${updated.versions.length}`;
      const contextMsg = {
        id: `ctx-edit-${Date.now()}`,
        role: "user" as const,
        parts: [{ type: "text" as const, text: `[Context: User edited "${updated.path}" (now ${versionLabel}). Updated content below]\n\n${updated.content}` }],
      };
      setMessages((prev) => [...prev, contextMsg]);
      // Persist to DB
      if (activeThreadId) {
        persistMessagesToDb(activeThreadId, [{ id: contextMsg.id, role: contextMsg.role, parts: contextMsg.parts }]).catch(() => {});
      }
    }
  }

  // Disk-workspace artifact edits/deletes go through the thread-scoped
  // workspace-artifacts API (jailed to artifacts/), then update pane state.
  function handleWsArtifactChange(updated: Artifact, isUserEdit?: boolean) {
    if (!activeWorkspaceThreadId) return;
    fetch(`/api/threads/${activeWorkspaceThreadId}/workspace-artifacts`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: updated.path, content: updated.content }),
    })
      .then(() => setWsVersionsNonce((n) => n + 1))
      .catch(() => {});
    const nowMs = Date.now();
    wsArtifactMtimesRef.current.set(updated.path, nowMs);
    wsArtifactLoadedMtimesRef.current.set(updated.path, nowMs);
    setWsArtifacts((prev) => {
      const idx = prev.findIndex((a) => a.id === updated.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = updated;
        return next;
      }
      return [...prev, updated];
    });
    if (isUserEdit && updated.content) {
      const contextMsg = {
        id: `ctx-edit-${Date.now()}`,
        role: "user" as const,
        parts: [{ type: "text" as const, text: `[Context: User edited workspace file "${updated.path}". Updated content below]\n\n${updated.content}` }],
      };
      setMessages((prev) => [...prev, contextMsg]);
      persistMessagesToDb(activeWorkspaceThreadId, [{ id: contextMsg.id, role: contextMsg.role, parts: contextMsg.parts }]).catch(() => {});
    }
  }

  function handleWsArtifactDelete(artifactId: string) {
    if (!activeWorkspaceThreadId) return;
    const artifact = wsArtifacts.find((a) => a.id === artifactId);
    if (!artifact) return;
    fetch(`/api/threads/${activeWorkspaceThreadId}/workspace-artifacts?path=${encodeURIComponent(artifact.path)}`, { method: "DELETE" })
      .then(() => setWorkspaceFilesNonce((n) => n + 1))
      .catch(() => {});
    wsArtifactMtimesRef.current.delete(artifact.path);
    wsArtifactMetaRef.current.delete(artifact.path);
    wsArtifactLoadedMtimesRef.current.delete(artifact.path);
    setWsArtifacts((prev) => prev.filter((a) => a.id !== artifactId));
    setWsActiveArtifactId((prev) => (prev === artifactId ? null : prev));
  }

  function handleAcceptDiff() {
    setPendingDiff(null);
  }

  function handleCancelDiff() {
    if (pendingDiff && activeThreadId) {
      const artifact = artifacts.find((a) => a.id === pendingDiff.artifactId);
      if (artifact) {
        const reverted = saveUserVersion(activeThreadId, artifact.id, pendingDiff.oldContent);
        if (reverted) {
          handleArtifactChange(reverted, false);
        }
      }
    }
    setPendingDiff(null);
  }

  async function handleMigrate() {
    setMigrating(true);
    try {
      const localThreads = loadThreads();
      const localArtifacts = loadArtifacts();

      const res = await fetch("/api/migrate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          threads: localThreads.map((t) => ({
            id: t.id,
            title: t.title,
            model: t.model,
            projectId: t.projectId,
            messages: t.messages.map((m) => ({
              id: m.id,
              role: m.role,
              parts: m.parts,
            })),
          })),
          artifacts: localArtifacts,
        }),
      });
      await res.json();
      userSet("agents-migrated", "1");
      setShowMigration(false);

      // Refresh threads from DB
      const dbRes = await fetch("/api/threads");
      if (dbRes.ok) {
        const dbThreads = await dbRes.json();
        const mapped: ChatThread[] = dbThreads.map((t: { id: string; title: string; model: string; updated_at: string; project_id: string | null; starred: number; voice_id?: string | null; writing_style_id?: string | null; mode?: string | null; reasoning_level?: string | null; agent_id?: string | null }) => ({
          id: t.id,
          title: t.title || "New chat",
          updatedAt: t.updated_at,
          model: t.model || "auto",
          projectId: t.project_id,
          starred: !!(t.starred),
          mode: t.mode || "chat",
          reasoningLevel: (t.reasoning_level as ReasoningLevel | null) || null,
          agentId: t.agent_id || null,
        }));
        setThreads(mapped);
      }
    } catch {
      // Migration failed — keep localStorage, don't block
    }
    setMigrating(false);
  }

  function handleSkipMigration() {
    userSet("agents-migrated", "1");
    setShowMigration(false);
  }

  function handleDeleteArtifact(artifactId: string) {
    if (isReadOnlyThread(activeThreadId)) return;
    deleteArtifactById(artifactId);
    setArtifacts((prev) => prev.filter((a) => a.id !== artifactId));
    if (activeArtifactId === artifactId) {
      setActiveArtifactId(null);
    }
    // Delete from DB
    fetch(`/api/threads/${activeThreadId}/artifacts/${artifactId}`, {
      method: "DELETE",
    }).catch(() => {});

  }

  const activeSessionStatus: "working" | "blocked" | "idle" = activeInboxState?.blocked ? "blocked" : activeInboxState?.running ? "working" : "idle";
  const activeSessionVoice = activeSessionHarness && sessionVoiceState?.threadId === activeThreadId ? sessionVoiceState : null;
  const activeSessionInfo = activeSessionHarness && sessionInfo?.threadId === activeThreadId ? sessionInfo.info : null;
  const isPreSessionWorkspace = sessionsOn && !!sessionHarnesses && runsSession && messages.length === 0 && !activeSessionHarness;
  const activeSessionClosed = Boolean(activeSessionInfo?.closed_at) || Boolean(activeSessionVoice?.closed);

  const voiceModeAllowed = isVoiceModeAllowed({
    readOnly: !!activeThread?.readOnly,
    activeSessionHarness,
    sessionInfoHarness: activeSessionInfo?.harness ?? null,
    sessionClosed: activeSessionClosed,
    preSessionRunsHarness: isPreSessionWorkspace,
    preSessionHarnessId: runHarness.id,
    preSessionHarnessKind: runHarness.kind,
  });

  const voiceBlocked: VoiceBlockedState | null = activeSessionHarness
    ? (activeSessionVoice?.blocked ?? (activeSessionStatus === "blocked" ? { dialogUp: true, route: "refuse" } : null))
    : null;
  const voiceIsTurnPending = activeSessionHarness
    ? isWorkspaceVoicePending({
        startingSession,
        hasPendingStart: Boolean(pendingStarts[activeThreadId]),
        snapshotPending: Boolean(activeSessionVoice?.pending),
        snapshotWorking: Boolean(activeSessionVoice?.working),
        parentStatus: activeSessionStatus,
      })
    : Boolean(isPreSessionWorkspace && (startingSession || pendingStarts[activeThreadId]));

  const sendPlainChatDecisionMessage = !activeSessionHarness
    ? async (text: string) => {
        // sendMessage resolves even when the request fails; onError is the only signal. A stream that
        // fails after the server accepted the message still delivered it, so only a pre-accept error counts.
        const errorsBefore = chatErrorSeqRef.current;
        const acceptedBefore = chatAcceptedSeqRef.current;
        await sendMessage({ text }, { body: chatBody() });
        if (chatErrorSeqRef.current !== errorsBefore && chatAcceptedSeqRef.current === acceptedBefore) {
          throw new Error("Chat message failed");
        }
      }
    : undefined;

  const activeThreadIsOrchestrator = activeInboxState ? activeOrchestratorMark : activeIsOrchestrator;

  const voice = useVoiceMode({
    enabled: voiceModeAllowed,
    activeThreadId,
    agentId: activeAgent?.id,
    agentName: activeAgent?.name ?? (isPreSessionWorkspace ? runHarness.label : undefined),
    messages,
    assistantMessages: activeSessionHarness ? (activeSessionVoice?.assistantMessages ?? EMPTY_VOICE_MESSAGES) : undefined,
    transcriptTailRole: activeSessionHarness ? (activeSessionVoice?.tailRole ?? null) : undefined,
    transcriptReady: activeSessionHarness ? Boolean(activeSessionVoice?.loaded) : true,
    isChatActive: activeSessionHarness ? activeSessionStatus === "working" : isActive,
    isTurnPending: voiceIsTurnPending,
    isWorkspaceSession: Boolean(activeSessionHarness || isPreSessionWorkspace),
    isOrchestratorThread: activeThreadIsOrchestrator,
    blocked: voiceBlocked,
    pendingDecisionsCount: activeInboxState?.pendingDecisions ?? 0,
    onSubmitMessage: async (text) => {
      if (activeSessionHarness) {
        const actions = sessionVoiceActionsRef.current;
        if (!actions || actions.threadId !== activeThreadId) {
          throw new Error("Session isn't ready yet.");
        }
        await actions.submitVoiceMessage(text);
        return;
      }
      await handleSend(text, { fromVoice: true });
    },
    onStopGeneration: () => {
      if (activeSessionHarness) {
        const actions = sessionVoiceActionsRef.current;
        if (actions && actions.threadId === activeThreadId) {
          actions.stopTurn();
        }
        return;
      }
      handleInterrupt({ fromVoice: true });
    },
    onSendChatMessage: sendPlainChatDecisionMessage,
    onRefreshDecisions: () => setDecisionsRefreshNonce((n) => n + 1),
    hasWorkspaceFiles: Boolean(wsHasPanel && wsCanFilesEarly && !activeWorkspace?.files_blocked && activeWorkspace?.kind !== "virtual"),
    onWorkspaceUiAction: handleWorkspaceUiAction,
  });
  voiceRef.current = voice;

  // Clear stale sessionVoiceState whenever switching activeThreadId away from its thread.
  useEffect(() => {
    setSessionVoiceState((prev) => (prev && prev.threadId !== activeThreadId ? null : prev));
  }, [activeThreadId]);

  // Stop voice cleanly if its pinned thread is deleted or pruned while away.
  const voiceStop = voice.stop;
  useEffect(() => {
    if (!hydrated || !voice.active || !voice.voiceThreadId) return;
    if (!threads.some((t) => t.id === voice.voiceThreadId)) {
      voiceStop();
    }
  }, [hydrated, threads, voice.active, voice.voiceThreadId, voiceStop]);

  // Scoped view of voice for the currently displayed thread's composer/SessionView:
  // when voice is paused on another pinned thread, this thread renders as idle (and Start switches voice here).
  const composerVoice: ComposerVoice = useMemo(
    () => (voice.pausedAway
      ? {
          ...voice,
          active: false,
          state: "idle",
          error: null,
          heardSpeech: false,
          caption: "",
          draftText: "",
          interimText: "",
          draftPaused: false,
          transcribingDraft: false,
          liveUserTranscript: "",
          liveAssistantTranscript: "",
          liveConnected: false,
          liveSuspended: false,
          pendingDecision: null,
          ambientWakePhrase: voice.ambientWakePhrase,
          ambientStandby: false,
          ambientFollowUpRemainingSec: 0,
          ambientPendingUpdatesCount: 0,
          pendingUpdatesCount: 0,
        }
      : voice),
    [voice],
  );

  let latestEffectiveFullscreenView: string | null = null;
  let latestWsLayout: { open: string[]; collapsed: string[]; maximized: string | null } = {
    open: [],
    collapsed: [],
    maximized: null,
  };
  useEffect(() => {
    effectiveFullscreenViewRef.current = latestEffectiveFullscreenView;
    wsLayoutRef.current = latestWsLayout;
  });

  if (!hydrated) {
    return (
      <main className="flex h-full min-h-0 flex-1 flex-col items-center justify-center" style={{ background: "var(--fg-page-bg)" }}>
        <div className="text-sm font-medium tracking-[0.2em] uppercase opacity-40" style={{ color: "var(--fg-text)" }}>
          {branding.appName}
        </div>
      </main>
    );
  }

  const activeThreadReadOnly = !!activeThread?.readOnly;
  // Stands in for the composer on someone else's chat: whose it is, and a way to carry on in your own.
  const readOnlyBar = (
    <div className="flex shrink-0 flex-wrap items-center justify-center gap-x-3 gap-y-2 border-t px-4 py-3 text-xs" style={{ background: "var(--fg-composer-bg)", borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)", paddingBottom: "max(0.75rem, env(safe-area-inset-bottom))" }}>
      <span>{activeThread?.denied ? "You can't open this chat. It may be private, or reading other members' chats is turned off." : activeThread?.ownerName ? <><strong style={{ color: "var(--fg-text)" }}>{activeThread.ownerName}&rsquo;s chat</strong>, read-only. You can&rsquo;t send, steer, or change anything here.</> : "Read-only chat. Only the owner can send messages, edit, retry, delete, or change files."}</span>
      <button className="rounded-full px-3 py-1.5 text-xs font-medium transition hover:opacity-90" onClick={() => startNewChat()} style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }} type="button">Start my own chat</button>
    </div>
  );

  const S = { panel: { background: "var(--fg-panel)", borderColor: "var(--fg-panel-border)" }, el: { background: "var(--fg-elevated)", borderColor: "var(--fg-elevated-border)" } };
  const dashboardDetailOpen = centerView === "dashboard" && !!dashboardWidgetId;
  const rightPaneOpen = centerView === "dashboard"
    ? dashboardDetailOpen
    : (centerView === "chat" || !!contextEditTarget || !!skillEditTarget) && layout.artifactOpen;
  const rightPaneWidth = dashboardDetailOpen ? Math.max(layout.artifactWidth, 420) : layout.artifactWidth;
  const wsIsAdmin = currentUser?.role === "admin";
  const wsCanFiles = canUseWorkspaceFiles(activeThread?.workspaceId);
  const decisionsRefreshKey = `${decisionsRefreshNonce}:${activeInboxState?.pendingDecisions ?? 0}:${activeInboxState?.managedWorkers ?? 0}`;
  const renderDecisionsView = (narrow: boolean) => (
    <DecisionsPanel
      agentNoun={activeCardsChat ? "the agent" : undefined}
      withWorkers={orchestratorOn}
      key={activeThreadId}
      focusTarget={focusDecisionTarget?.threadId === activeThreadId ? focusDecisionTarget : null}
      onFocusConsumed={handleFocusDecisionConsumed}
      narrow={narrow}
      onDiscussDecision={(prefill) => {
        if (activeSessionHarness && activeThreadId) {
          setSessionPrefill({ threadId: activeThreadId, text: prefill, nonce: Date.now() });
        } else {
          setComposer(withDecisionReply(inputRef.current, prefill));
          setTimeout(() => {
            const el = composerRef.current;
            if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
            autoResize();
          }, 0);
        }
        if (isMobile && layout.artifactOpen) layout.toggleArtifact();
      }}
      onOpenThread={(workerThreadId) => handleSelectThread(workerThreadId)}
      onCardAction={() => setWsView("decisions")}
      onSendChatMessage={sendPlainChatDecisionMessage}
      refreshKey={decisionsRefreshKey}
      cacheScopeKey={cacheScopeKey}
      threadId={activeThreadId}
    />
  );
  const chatHasDecisions = decisionsViewOn && ((activeInboxState?.pendingDecisions ?? 0) > 0 || (activeInboxState?.managedWorkers ?? 0) > 0);
  const canStackViews = wsHasPanel && wsViewsOn && wsStack && !contextEditTarget && !skillEditTarget;
  const toggleWorkspaceFullscreen = (viewId?: string) => {
    const target = canStackViews && viewId ? viewId : WORKSPACE_PANE_FULLSCREEN;
    setWsFullscreenView((cur) => (cur === target ? null : target));
  };
  const wsViewSpecs: WorkspaceViewSpec[] = [];
  if (wsHasPanel && decisionsViewOn) {
    wsViewSpecs.push({
      id: "decisions",
      label: "Decisions",
      hint: orchestratorOn ? "Orchestrator 1-3-1 decisions and managed workers" : "Decision cards from this chat's agent",
      badge: activeInboxState?.pendingDecisions ?? 0,
      render: () => renderDecisionsView(!wsStack),
    });
  }
  if (wsHasPanel) {
    wsViewSpecs.push({ id: "changed", label: "Changed", hint: "Files that changed", render: () => (
      <WorkspaceChanges
        key={activeThreadId}
        visible={wsChangedPaneOpen}
        onOpen={(path) => {
          if (wsCanFiles) {
            setWsOpenPath({ path, nonce: Date.now() });
            setWsFileFrom("changed");
            showWsView("files");
          } else {
            if (path.startsWith("artifacts/")) setWsActiveArtifactId(`wsfile:${path}`);
            showWsView("artifacts");
          }
        }}
        refreshNonce={workspaceFilesNonce}
        threadId={activeThreadId}
        projects={wsCanFiles && projectFocusOn ? projectFocus.dirs : []}
        onShowProjects={() => {
          // Back into focus even after "Show all files", then to the tree.
          projectFocus.refocus();
          setWsOpenPath(null);
          setWsFileFrom("all");
          setWsShowTree((n) => n + 1);
          showWsView("files");
        }}
      />
    ) });
    if (wsCanFiles) wsViewSpecs.push({
      id: "files",
      label: "Files",
      hint: "Files this chat is working on, all workspace files, and published artifacts",
      headerActions: wsStack ? (
        <button
          aria-label="Refresh files"
          className="flex h-6 w-6 items-center justify-center rounded transition hover:opacity-70"
          onClick={() => setWorkspaceFilesNonce((n) => n + 1)}
          style={{ color: "var(--fg-text-muted)" }}
          title="Refresh files"
          type="button"
        >
          <span className={wsFilesRefreshing ? "animate-spin" : ""}>{Icons.retry}</span>
        </button>
      ) : undefined,
      render: () => (
        <WorkspacePane
          canLinkPublished={featureEnabled("artifacts.published_links")}
          focusDirs={projectFocusOn && projectFocus.focused ? projectFocus.dirs : undefined}
          headerInCard={wsStack}
          isAdmin={wsIsAdmin}
          isFullscreen={effectiveFullscreenView === (canStackViews ? "files" : WORKSPACE_PANE_FULLSCREEN)}
          onBreadcrumb={(dir) => {
            // The Files crumb returns to the Changed list a file came from; a folder crumb means All.
            // With stacked views Changed stays open beside Files, so crumbs just navigate.
            if (!wsViewsOn && dir === "" && wsFileFrom === "changed") { setWsView("changed"); return true; }
            setWsFileFrom("all");
            return false;
          }}
          onDirtyChange={handleWsFilesDirtyChange}
          onRefreshingChange={setWsFilesRefreshing}
          onShowAllFiles={projectFocus.showAll}
          onToggleFullscreen={() => toggleWorkspaceFullscreen("files")}
          onWorkspaceChange={handleSetWorkspace}
          openPath={wsOpenPath}
          readOnly
          refreshNonce={workspaceFilesNonce}
          showTreeNonce={wsShowTree}
          threadId={activeThreadId}
          threadReadOnly={activeThreadReadOnly}
          visible={wsFilesPaneOpen}
          workspaceId={activeThread?.workspaceId ?? null}
        />
      ),
    });
    if (!wsCanFiles) wsViewSpecs.push({ id: "artifacts", label: "Artifacts", hint: "Documents this chat made", render: () => (
      <ArtifactPane
        artifacts={wsArtifacts}
        activeArtifactId={wsActiveArtifactId}
        threadId={activeThreadId}
        isStreaming={isActive}
        onArtifactChange={handleWsArtifactChange}
        onSelectArtifact={setWsActiveArtifactId}
        onDeleteArtifact={handleWsArtifactDelete}
        readOnly={activeThreadReadOnly || !wsArtifactsWritable}
        attachments={attachments}
        onDeleteAttachment={handleDeleteAttachment}
        pendingDiff={null}
        onAcceptDiff={handleAcceptDiff}
        onCancelDiff={handleCancelDiff}
        requestedVersion={null}
        onRequestedVersionHandled={() => {}}
        externalPersistence
        isAdmin={currentUser?.role === "admin"}
        canPublish={currentUser?.canPublishArtifacts ?? (currentUser?.role === "admin")}
        currentUserId={currentUser?.userId}
        agentName={activeAgent ? getAgentLabel(activeAgent.name) : null}
        canLinkPublished={featureEnabled("artifacts.published_links")}
        isFullscreen={effectiveFullscreenView === (canStackViews ? "artifacts" : WORKSPACE_PANE_FULLSCREEN)}
        onToggleFullscreen={() => toggleWorkspaceFullscreen("artifacts")}
        visible={wsArtifactsPaneOpen}
      />
    ) });
    if (wsViewsOn && wsCanFiles && activeThread?.workspaceId) {
      const termWorkspaceId = activeThread.workspaceId;
      wsViewSpecs.push({ id: "terminal", label: "Terminal", hint: "A shell in this workspace", render: () => <WorkspaceTerminal key={termWorkspaceId} workspaceId={termWorkspaceId} /> });
    }
    if (browserViewOn) {
      wsViewSpecs.push({ id: "browser", label: "Browser", hint: "A shared browser you and the agent both drive", render: () => <BrowserView agentName={activeAgent ? getAgentLabel(activeAgent.name) : undefined} profile={browserProfileFor(activeThread?.workspaceId)} /> });
    }
    if (wsViewsOn) {
      // Plain chats without a workspace don't have the 3rd-column panel; gate Voice Debug strictly on
      // feature flag + browser support (never voice.active or voiceModeAllowed) so normalizeLayout never drops an open panel.
      if (featureEnabled("chat.voice") && voice.supported) {
        wsViewSpecs.push({
          id: "voice-debug",
          label: "Voice Debug",
          hint: "Live mic meter, turn verdicts, and voice diagnostics",
          tier: "overflow",
          render: () => (
            <VoiceDebugPanel
              bus={voice.debugBus}
              inputAnalyserRef={voice.inputAnalyserRef}
              outputAnalyserRef={voice.outputAnalyserRef}
              visible={wsVoiceDebugPaneOpen}
            />
          ),
        });
      }
      for (const pv of applyFilters<PluginWorkspaceView[]>("workspace:views", [])) {
        if (!featureAllows(pv, featureEnabled) || (pv.adminOnly && !wsIsAdmin)) continue;
        const ViewComponent = getComponent(pv.component);
        if (!ViewComponent) continue;
        wsViewSpecs.push({ id: `plugin:${pv.id}`, label: pv.label, hint: pv.hint, tier: pv.tier ?? "overflow", render: () => (
          <ViewComponent refreshNonce={workspaceFilesNonce} threadId={activeThreadId} workspaceId={activeThread?.workspaceId ?? null} />
        ) });
      }
    }
  }
  const wsLayout = normalizeLayout(wsLayoutStore.raw, wsViewSpecs.map((v) => v.id), wsDefaultView, wsStack);
  const effectiveFullscreenView = resolveFullscreenView(wsFullscreenView, {
    openIds: wsLayout.open,
    rightPaneOpen,
    stack: canStackViews,
    dashboardDetailOpen,
    editorOpen: Boolean(contextEditTarget || skillEditTarget),
  });
  const isWorkspaceFullscreen = effectiveFullscreenView !== null;
  const isPaneFullscreen = effectiveFullscreenView === WORKSPACE_PANE_FULLSCREEN;
  latestEffectiveFullscreenView = effectiveFullscreenView;
  latestWsLayout = wsLayout;
  const handleWsLayoutChange = (next: typeof wsLayout) => {
    if (wsFullscreenView && wsFullscreenView !== WORKSPACE_PANE_FULLSCREEN && !next.open.includes(wsFullscreenView)) {
      setWsFullscreenView(null);
    }
    wsLayoutStore.update(next);
  };
  // The single-view switcher (flag off) shows Files only to admins and listed session users; others get Artifacts.
  const wsLegacyId = wsView === "files" && !wsCanFiles ? "artifacts" : wsView === "artifacts" && wsCanFiles ? "files" : wsView;
  const wsLegacySpec = wsViewSpecs.find((v) => v.id === wsLegacyId) ?? null;
  const ownThreads = threads.filter((thread) => !thread.readOnly);

  // --- Navigation: rail destinations (built-ins + plugin items) ---
  const isAdminUser = currentUser?.role === "admin";
  const goTo = (view: CenterView, before?: () => void) => {
    setWsFullscreen(null);
    before?.();
    setCenterView(view);
    pushNav({ view });
    setFocusedInboxId(null);
    if (isMobile) layout.closeOnMobile();
  };
  const openInbox = () => {
    setCenterView("chat");
    pushNav(isMobile ? { view: "chat" } : { view: "chat", threadId: activeThreadId });
    if (!layout.sidebarOpen) layout.toggleSidebar();
    if (isMobile && layout.artifactOpen) layout.toggleArtifact();
  };
  type NavMenuItem = PluginMenuItem & { adminOnly?: boolean; adminModeOnly?: boolean; capability?: string; capabilityPrefix?: string; onClick?: () => void };
  const builtInItems: NavMenuItem[] = [
    { id: "inbox", label: "Inbox", icon: "inbox", position: 1, group: "main", onClick: openInbox },
    { id: "dashboard", label: "Dashboard", icon: "dashboard", position: 5, adminOnly: true, adminModeOnly: true },
    { id: "usage", label: "Usage", icon: "usage", position: isAdminUser && adminMode ? 5.5 : 17, group: isAdminUser && adminMode ? "admin" : "main", feature: "dashboard.usage_spend" },
    { id: "projects", label: "Projects", icon: "folder", position: 10.5, feature: "projects" },
    { id: "agents", label: "Agents", icon: "agents", position: 11, adminOnly: true, adminModeOnly: true },
    { id: "workspaces", label: "Workspaces", icon: "server", position: 12, adminOnly: true, adminModeOnly: true, onClick: () => goTo("workspaces", () => setWorkspacesRefreshKey((key) => key + 1)) },
    { id: "skills", label: "Skills", icon: "skills", position: 15, feature: "skills.ui" },
    { id: "artifacts", label: "Artifacts", icon: "artifacts", position: 16 },
    ...(currentUser?.hasApps
      ? [
          {
            id: "apps",
            label: "Apps",
            icon: "apps",
            position: 16.5,
            group: "main" as const,
            onClick: () => {
              setActiveAppId(null);
              goTo("apps");
            },
          },
          ...(currentUser.pinnedApps ?? []).map((app, idx) => ({
            id: `app:${app.id}`,
            label: app.name,
            icon: app.icon || "apps",
            position: 16.6 + idx * 0.01,
            group: "main" as const,
            onClick: () => {
              setActiveAppId(app.id);
              setCenterView("apps");
              pushNav({ view: "apps", appId: app.id });
              setFocusedInboxId(null);
              if (isMobile) layout.closeOnMobile();
            },
          })),
        ]
      : []),
    { id: "debug", label: "Debug", icon: "debug", position: 90, adminModeOnly: true },
  ];
  const railItems: RailItem[] = [...(applyFilters("sidebar:menuItems", builtInItems) as NavMenuItem[])]
    .filter((item) => item.id !== "settings")
    .filter((item) => {
      if (item.adminOnly && !isAdminUser) return false;
      if (item.capability && !isAdminUser && !currentUser?.capabilities?.includes(item.capability) && !(item.allowTeam && currentUser?.isTeamMember)) return false;
      if (item.capabilityPrefix && !isAdminUser && !currentUser?.capabilities?.some((c) => c.startsWith(item.capabilityPrefix!))) return false;
      if (item.adminModeOnly && !adminMode) return false;
      if (!featureAllows(item, featureEnabled)) return false;
      return true;
    })
    .sort((x, y) => (x.position ?? 50) - (y.position ?? 50))
    .map((item) => ({
      id: item.id,
      label: item.label,
      icon: Icons[item.icon as keyof typeof Icons] || Icons.chats,
      group: item.group ?? (item.adminOnly || item.adminModeOnly ? "admin" : "main"),
      badge: item.id === "inbox" ? waitingOnYou : undefined,
      dotColor: item.id === "usage" ? usageAlert.dotColor : undefined,
      tooltip: item.id === "usage" ? usageAlert.summary : undefined,
      onSelect: item.onClick ?? (() => goTo(item.id)),
    }));
  const activeRailId =
    centerView === "chat"
      ? "inbox"
      : centerView === "apps" && activeAppId && currentUser?.pinnedApps?.some((p) => p.id === activeAppId)
        ? `app:${activeAppId}`
        : centerView;
  const goSettings = () => goTo("settings");
  const notificationsSupported = typeof window !== "undefined" && "Notification" in window;
  async function toggleReplyNotifications() {
    if (notifyReplies) { setNotifyReplies(false); userSet("agents-inbox-notify", "0"); void webPush.disable(); return; }
    if (!notificationsSupported) return;
    const permission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    if (permission !== "granted") return;
    setNotifyReplies(true);
    userSet("agents-inbox-notify", "1");
    if (pushFeatureOn) void webPush.enable();
  }
  // Sign-out drops this browser's push subscription first; the logout route also drops it by cookie.
  async function signOut() {
    await dropPushSubscription();
    window.location.href = "/api/auth/logout";
  }
  // Push needs the server's keys; without them notifications only arrive while the app is open.
  const notifyHint = !notifyReplies ? "Off" : pushFeatureOn && webPush.configured === false ? "On, app open" : "On";
  const accountMenu = (
    <>
      <AccountMenuItem icon={theme === "dark" ? Icons.sun : Icons.moon} label={theme === "dark" ? "Light theme" : "Dark theme"} onClick={toggleTheme} />
      {notificationsSupported && (
        <AccountMenuItem hint={notifyHint} icon={Icons.bell} label="Notifications" onClick={() => { void toggleReplyNotifications(); }} />
      )}
      <AccountMenuItem hint={appUpdate.updateAvailable ? "Update" : undefined} icon={Icons.retry} label="Reload app" onClick={appUpdate.reload} />
      {!isMobile && <AccountMenuItem hint="?" icon={Icons.keyboard} label="Keyboard shortcuts" onClick={() => setShortcutsOpen(true)} />}
      <AccountMenuItem icon={Icons.logout} label="Sign out" onClick={() => { void signOut(); }} />
    </>
  );

  // --- Inbox column wiring ---
  const inboxShown = layout.sidebarOpen && centerView === "chat";
  // A chat with history whose payload hasn't arrived yet: show a skeleton, not the new-chat chooser.
  const activeHasHistory = !!inbox.states.get(activeThreadId)?.lastRole || ((threads.find((t) => t.id === activeThreadId)?.title ?? "New chat") !== "New chat");
  const threadLoading = !!activeThreadId && loadedThreadId !== activeThreadId && activeHasHistory;
  const chatTitle = (activeThread?.title && activeThread.title !== "New chat") ? activeThread.title : (activeAgent ? `New chat with ${activeAgent.name}` : "New chat");
  // New starts the person's usual agent + workspace (lib/new-chat-starts); its menu lists their other usual pairs, then Other….
  const newStarts = usualStarts({
    threads: ownThreads,
    workspaces,
    agents,
    fallbackAgentId: defaultAgent?.id ?? null,
    isOrchestrator: (w: StartWorkspace) => orchestratorOn && workspaceIsOrchestrator(workspaceConfigView(w as WorkspaceChoice)),
  });
  const startPair = (p: StartPair) => {
    const newId = handleNewChat({ agentId: p.agentId ?? undefined, workspaceId: p.workspaceId, projectId: null });
    const ws = p.workspaceId ? workspaces.find((w) => (w.workspace_id ?? w.id) === p.workspaceId) : null;
    if (orchestratorOn && workspaceIsOrchestrator(workspaceConfigView(ws))) {
      // Wait for activeThreadId and the new thread's layout store to load before writing the layout.
      pendingOrchestratorOpenRef.current = newId;
    }
    setCenterView("chat");
    setFocusedInboxId(null);
    layout.closeOnMobile();
  };
  // A project-scoped New (inbox filtered to a project) keeps the project's own agent and workspace.
  const startNewChat = (opts?: { projectId?: string }) => {
    if (!opts?.projectId && newStarts.primary) { startPair(newStarts.primary); return; }
    handleNewChat(opts); setCenterView("chat"); setFocusedInboxId(null); layout.closeOnMobile();
  };
  const startOtherChat = () => {
    const id = handleNewChat({ projectId: null, autoFocus: false });
    composerRef.current?.blur();
    setFullChooserFor(id);
    setCenterView("chat");
    setFocusedInboxId(null);
    layout.closeOnMobile();
  };
  const workspaceOptions = workspaces
    .map((w) => ({ id: w.workspace_id ?? (w.kind === "virtual" ? "" : w.id), name: w.name }))
    .filter((w) => w.id && inboxItems.some((i) => i.workspaceId === w.id));
  const inboxColumn = (
    <InboxColumn
      onPointerPresence={(inside) => setInboxPointer((p) => (p.inside === inside ? p : { inside, leftAt: inside ? p.leftAt : Date.now() }))}
      actionsFor={(item) => ({
        onTogglePin: () => inbox.mark(item.id, item.pinned ? "unpin" : "pin"),
        onStar: () => handleStarThread(item.id),
        onToggleUnread: () => inbox.mark(item.id, item.unread ? "seen" : "unread"),
        onToggleArchive: () => toggleArchive(item),
        onRename: () => handleRenameThread(item.id),
        onCopyLink: () => void copyChatLink(item.id),
        onMoveToProject: (projectId) => handleMoveToProject(item.id, projectId),
        onDelete: () => handleDeleteThread(item.id),
        onTogglePrivate: teamReadOn ? () => handleTogglePrivate(item.id) : undefined,
      })}
      activeThreadId={centerView === "chat" ? activeThreadId : null}
      agents={agents}
      allCount={inboxItems.length}
      counts={inboxCounts}
      filter={inboxFilter}
      focusedId={focusedInboxId}
      loaded={inbox.loaded || inboxItems.length > 0}
      modelName={modelName}
      olderOpen={olderOpen}
      olderShown={olderShown}
      onToggleOlder={() => { setOlderOpen((o) => !o); setOlderShown(INBOX_OLDER_FIRST); }}
      onShowMoreOlder={() => setOlderShown((n) => n + INBOX_OLDER_PAGE)}
      onFilterChange={(next) => { setInboxFilter(next); setOlderShown(INBOX_OLDER_FIRST); }}
      onHide={isMobile ? undefined : layout.toggleSidebar}
      onNewChat={() => startNewChat(inboxFilter.projectId ? { projectId: inboxFilter.projectId } : undefined)}
      newChatLabel={!inboxFilter.projectId && newStarts.primary ? startLabel(newStarts.primary) : "New Chat"}
      newChatOptions={(inboxFilter.projectId && newStarts.primary ? [newStarts.primary, ...newStarts.others] : newStarts.others).map((p) => ({ key: p.key, label: startLabel(p), onSelect: () => startPair(p) }))}
      onNewChatOther={startOtherChat}
      projectsOn={projectsOn}
      onOpen={(id) => { handleSelectThread(id); setFocusedInboxId(null); layout.closeOnMobile(); }}
      onTrySkill={skillsUiOn ? () => goTo("skills") : undefined}
      projects={projects}
      searchRef={inboxSearchRef}
      sections={inboxSections}
      workspaces={workspaceOptions}
    />
  );

  // Command palette entries: destinations, actions, then chats by title.
  const paletteCommands: Command[] = [
    ...railItems.map((item) => ({ id: `go-${item.id}`, label: item.label, group: "Go to" as const, icon: item.icon, run: item.onSelect })),
    { id: "go-settings", label: "Settings", group: "Go to", icon: Icons.settings, run: goSettings },
    { id: "new-chat", label: "New Chat", group: "Actions", icon: Icons.plus, run: () => startNewChat() },
    { id: "theme", label: theme === "dark" ? "Switch to light theme" : "Switch to dark theme", group: "Actions", icon: theme === "dark" ? Icons.sun : Icons.moon, run: toggleTheme },
    ...(!isMobile ? [
      { id: "rail", label: effectiveRailLabels ? "Collapse menu" : "Expand menu", group: "Actions" as const, icon: effectiveRailLabels ? Icons.chevronLeft : Icons.chevronRight, run: handleToggleRailLabels },
      { id: "inbox-toggle", label: layout.sidebarOpen ? "Hide inbox" : "Show inbox", group: "Actions" as const, icon: Icons.panelLeft, hint: "[", run: layout.toggleSidebar },
      { id: "shortcuts", label: "Keyboard shortcuts", group: "Actions" as const, icon: Icons.keyboard, hint: "?", run: () => setShortcutsOpen(true) },
    ] : []),
  ];
  const paletteChats: Command[] = [...inboxItems]
    .filter((i) => !i.archived)
    .sort((x, y) => parseStamp(y.updatedAt) - parseStamp(x.updatedAt))
    .map((i) => ({ id: `chat-${i.id}`, label: i.title, group: "Chats" as const, icon: i.orchestrator ? <OrchestratorMark /> : Icons.chats, hint: i.unread ? "unread" : undefined, run: () => { handleSelectThread(i.id); layout.closeOnMobile(); } }));

  // Grid template: rail | inbox | center | right pane. On mobile the inbox is a
  // full-screen layer with bottom tabs, and the right pane floats as an overlay.
  const railWidth = effectiveRailLabels ? RAIL_WIDTH_LABELED : RAIL_WIDTH_ICONS;
  const cols = isMobile
    ? "minmax(0,1fr)"
    : [
        `${railWidth}px`,
        inboxShown ? `minmax(${INBOX_MIN_W}px, ${layout.sidebarWidth}px)` : "0px",
        `minmax(min(${CHAT_MIN_W}px, 40vw),1fr)`,
        rightPaneOpen ? `minmax(${ARTIFACT_MIN_W}px, ${rightPaneWidth}px)` : "0px",
      ].join(" ");
  const sessionClosed = !!(activeSessionHarness && sessionInfo?.threadId === activeThreadId && sessionInfo.info?.closed_at);
  const hasBottomComposer = !activeThreadReadOnly && !sessionClosed;
  const mobileTabsShown = shouldShowMobileTabs({
    isMobile,
    centerView,
    inboxShown,
    hasBottomComposer,
    textInputFocused: mobileTextInputFocused,
  });
  // Feeds takes the third tab when the user can see it; Skills moves to More (and is gone while its UI is off).
  const mobileTabIds = ["inbox", "projects", railItems.some((i) => i.id === "feeds") ? "feeds" : "skills", "artifacts"];
  const mobileRightPaneWidth = "min(95vw, 480px)";
  const pinnedVoiceThread = voice.voiceThreadId ? (threads.find((t) => t.id === voice.voiceThreadId) ?? null) : null;
  const pinnedVoiceInbox = voice.voiceThreadId ? (inboxItems.find((i) => i.id === voice.voiceThreadId) ?? null) : null;
  const pinnedVoiceTitle = pinnedVoiceThread?.title || pinnedVoiceInbox?.title || "Voice chat";
  const pinnedVoiceAgentName = pinnedVoiceThread?.agentId
    ? agents.find((a) => a.id === pinnedVoiceThread.agentId)?.name
    : activeAgent?.name;
  const returnToVoiceChat = () => {
    setWsFullscreenView(null);
    if (voice.voiceThreadId && voice.voiceThreadId !== activeThreadId) {
      handleSelectThread(voice.voiceThreadId);
    } else {
      setCenterView("chat");
      pushNav({ view: "chat", threadId: activeThreadId });
    }
  };
  const showInlinePausedVoice = voice.active && voice.pausedAway && centerView === "chat" && !(isMobile && inboxShown) && !isWorkspaceFullscreen;
  const showFixedVoicePill = voice.active && (centerView !== "chat" || (isMobile && inboxShown) || isWorkspaceFullscreen);
  const inlinePausedVoiceBanner = showInlinePausedVoice ? (
    <FloatingVoicePill
      agentName={pinnedVoiceAgentName}
      inline
      onReturnToChat={returnToVoiceChat}
      threadTitle={pinnedVoiceTitle}
      voice={voice}
    />
  ) : null;

  return (
    <main className="relative h-full min-h-0 flex-1 overflow-hidden" style={{ background: "var(--fg-page-bg)", color: "var(--fg-text)" }}>
      {appUpdate.visible && <UpdateBanner onDismiss={appUpdate.dismiss} onReload={appUpdate.reload} />}
      {pendingUiAction && pendingUiAction.event.threadId === activeThreadId && (() => {
        const promptMeta = formatWorkspaceUiPromptMeta(
          pendingUiAction.target,
          pendingUiAction.reason,
          activeAgent?.name ?? branding.appName,
        );
        return (
          <div
            aria-live="polite"
            className="pointer-events-auto fixed bottom-24 inset-x-3 z-[55] flex items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-xs shadow-lg sm:inset-x-auto sm:bottom-4 sm:right-4 sm:max-w-md"
            role="status"
            style={{ background: "var(--fg-elevated)", borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
          >
            <div className="min-w-0 flex-1">
              <div className="truncate">{promptMeta.title}</div>
              {promptMeta.warning && (
                <div className="mt-0.5 text-[11px]" style={{ color: "var(--fg-state-attention, rgb(245, 158, 11))" }}>
                  {promptMeta.warning}
                </div>
              )}
            </div>
            <button
              className="shrink-0 rounded-lg px-2.5 py-1 text-xs font-medium transition hover:opacity-90"
              onClick={() => {
                const pending = pendingUiAction;
                setPendingUiAction(null);
                applyWorkspaceUiTargetRef.current(pending.target, true);
              }}
              style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
              type="button"
            >
              {promptMeta.openLabel}
            </button>
            <button
              className="shrink-0 rounded-lg border px-2.5 py-1 text-xs font-medium transition hover:opacity-80"
              onClick={() => setPendingUiAction(null)}
              style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
              type="button"
            >
              Dismiss
            </button>
          </div>
        );
      })()}
      {/* Mobile backdrop — tap to close the right pane overlay */}
      {isMobile && rightPaneOpen && (
        <div
          aria-hidden
          className="absolute inset-0 z-30 bg-black/40"
          onClick={() => { if (centerView !== "dashboard") layout.toggleArtifact(); }}
        />
      )}
      {paletteOpen && <CommandPalette chats={paletteChats} commands={paletteCommands} onClose={() => setPaletteOpen(false)} />}
      {shortcutsOpen && <ShortcutsSheet onClose={() => setShortcutsOpen(false)} />}
      {endSessionFor && <EndSessionDialog key={endSessionFor.id} onArchive={(id) => archiveThread(id, endSessionFor.leave)} onClose={() => setEndSessionFor(null)} target={endSessionFor} />}
      {resumePicker && (
        <ResumePicker
          isAdmin={currentUser?.role === "admin"}
          fromThreadId={resumePicker.fromThreadId}
          harness={resumePicker.harness}
          harnessLabels={Object.fromEntries((sessionHarnesses ?? []).map((h) => [h.id, h.label]))}
          onClose={() => setResumePicker(null)}
          onDone={finishResume}
          threadId={resumePicker.threadId}
          workspaceId={resumePicker.workspaceId}
        />
      )}
      {mobileTabsShown && (
        <MobileTabs
          activeId={activeRailId}
          footer={<>
            <AccountMenuItem icon={Icons.settings} label="Settings" onClick={goSettings} />
            {currentUser?.email && <div className="truncate px-3 pb-1 pt-2 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>{currentUser.email}</div>}
            {accountMenu}
          </>}
          more={railItems.filter((i) => !mobileTabIds.includes(i.id))}
          tabs={mobileTabIds.map((id) => railItems.find((i) => i.id === id)).filter((i): i is RailItem => !!i)}
        />
      )}
      {/* Mobile inbox: a full-screen layer above the thread, like the phone app */}
      {isMobile && inboxShown && (
        <div className="absolute inset-x-0 top-0 z-40" style={{ bottom: mobileTabsShown ? `calc(${MOBILE_TABS_HEIGHT}px + env(safe-area-inset-bottom))` : 0 }}>
          {inboxColumn}
        </div>
      )}
      <div className="grid h-full" style={{ gridTemplateColumns: cols, paddingBottom: mobileTabsShown ? `calc(${MOBILE_TABS_HEIGHT}px + env(safe-area-inset-bottom))` : undefined }}>

        {/* ===== RAIL ===== */}
        {!isMobile && (
          <Rail
            account={{ email: currentUser?.email ?? null, menu: accountMenu }}
            activeId={activeRailId}
            appName={branding.appName}
            items={railItems}
            labels={effectiveRailLabels}
            onToggleLabels={handleToggleRailLabels}
            settings={{ active: centerView === "settings", onSelect: goSettings }}
          />
        )}

        {/* ===== INBOX ===== */}
        {!isMobile && (
          <aside aria-label="Inbox" className="relative min-h-0 overflow-hidden border-r" style={{ borderColor: inboxShown ? "var(--fg-panel-border)" : "transparent" }}>
            {inboxShown && (
              <>
                <div aria-label="Resize inbox" aria-orientation="vertical" className="absolute right-0 top-0 bottom-0 z-20 w-2" onDoubleClick={() => layout.resizeSidebar(INBOX_DEFAULT_W)} onMouseDown={onSidebarDragStart} role="separator" style={{ cursor: "col-resize" }} title="Drag to resize, double-click to reset" />
                {inboxColumn}
              </>
            )}
          </aside>
        )}

        {/* ===== CENTER PANEL ===== */}
        <section className="flex min-h-0 min-w-0 flex-col overflow-hidden border-r" style={{ borderColor: rightPaneOpen && !isMobile ? "var(--fg-panel-border)" : "transparent" }}>
          {/* Header */}
          <div className="flex h-14 shrink-0 items-center gap-2 border-b px-2.5 md:h-11 md:gap-3 md:px-4" style={{ borderColor: "var(--fg-elevated-border)" }}>
            {centerView === "chat" && !layout.sidebarOpen && (
              <button aria-label="Show inbox" className="relative flex h-11 w-11 shrink-0 items-center justify-center rounded-lg transition hover:opacity-70 [&>svg]:h-6 [&>svg]:w-6 md:h-auto md:w-auto md:rounded md:p-1.5 md:[&>svg]:h-4 md:[&>svg]:w-4" onClick={() => (isMobile ? openInbox() : layout.toggleSidebar())} style={{ color: "var(--fg-text-muted)" }} title="Show inbox  [" type="button">
                {isMobile ? Icons.chevronLeft : Icons.panelLeft}
                {waitingOnYou > 0 && <span aria-hidden className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full md:right-0 md:top-0.5" style={{ background: "var(--fg-accent)" }} />}
              </button>
            )}
            {centerView !== "chat" && (
              <button aria-label={backLabel()} className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg transition hover:opacity-70 [&>svg]:h-6 [&>svg]:w-6 md:h-auto md:w-auto md:rounded md:p-1.5 md:[&>svg]:h-4 md:[&>svg]:w-4" onClick={handleBack} style={{ color: "var(--fg-text-muted)" }} title={backLabel()} type="button">
                <svg className="h-6 w-6 md:h-4 md:w-4" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24"><path d="M10.5 19.5L3 12m0 0l7.5-7.5M3 12h18" strokeLinecap="round" strokeLinejoin="round" /></svg>
              </button>
            )}
            {centerView === "chat" && (activeAgent || activeSessionHarness) && (
              <AgentAvatar agent={activeAgent} harness={activeSessionHarness} size={isMobile ? 32 : 24} />
            )}
            <h2 className="min-w-0 flex-1 truncate text-base font-semibold md:min-w-[120px] md:text-sm md:font-medium" style={{ color: "var(--fg-text)" }}>
              {centerView === "chat" && activeThread && (activeHasHistory || messages.length > 0) ? (
                <button className="group/title flex max-w-full items-center gap-1.5 rounded text-left hover:opacity-80" onClick={() => void copyChatLink(activeThread.id)} onContextMenu={(e) => { e.preventDefault(); void copyChatLink(activeThread.id); }} title="Copy link to this chat" type="button">
                  {activeOrchestratorMark && <OrchestratorMark />}
                  <span className="truncate">{chatTitle}</span>
                  <span aria-hidden className="shrink-0 opacity-0 transition pointer-coarse:opacity-40 group-hover/title:opacity-60 group-focus-visible/title:opacity-60">{Icons.link}</span>
                </button>
              ) : centerView === "chat" ? (activeOrchestratorMark ? <span className="flex min-w-0 items-center gap-1.5"><OrchestratorMark /><span className="truncate">{chatTitle}</span></span> : chatTitle) : viewTitle(centerView)}
            </h2>
            {centerView === "chat" && activeThread?.readOnly && activeThread.ownerName && (
              <span className="flex shrink-0 items-center gap-1 rounded-full border px-2 py-1 text-[11px]" style={{ ...S.el, color: "var(--fg-text-muted)" }} title={`${activeThread.ownerName}'s chat. You can read it but not send, steer, or change anything.`}>
                {Icons.eye}<span className="hidden sm:inline">Read-only</span>
              </span>
            )}
            {centerView === "chat" && teamReadOn && activeThread?.adminOnly && activeHasHistory && (!activeThread.readOnly || currentUser?.role === "admin") && (
              <span className="flex shrink-0 items-center gap-1 rounded-full border px-2 py-1 text-[11px]" style={{ ...S.el, color: "var(--fg-text-muted)" }} title="This chat's workspace is admin-only, so only its owner and admins can read it.">
                {Icons.lock}<span className="hidden md:inline">Admins only</span>
              </span>
            )}
            {centerView === "chat" && teamReadOn && activeThread && !activeThread.adminOnly && activeHasHistory && (!activeThread.readOnly || currentUser?.role === "admin") && (() => {
              const priv = chatPrivate(activeThread);
              // Admin chats start private; say so, so "Private" isn't mistaken for a choice someone made.
              const byDefault = priv && (activeThread.privateDefault ?? (activeThread.privateMark == null && !activeThread.readOnly));
              const title = priv
                ? `${byDefault ? "Private by default: admins' chats start private. " : "Private: "}Only the owner and admins can read it. Click to let the team read it by link.`
                : "Team members can open this chat by link, read-only, including tool output and attachments. Click to make it private.";
              return (
                <button
                  aria-label={`${priv ? (byDefault ? "Private by default" : "Private") : "Team can read"}. ${priv ? "Click to let the team read it" : "Click to make it private"}`}
                  className="flex min-h-9 shrink-0 items-center gap-1 rounded-full border px-2.5 py-1.5 text-xs transition hover:opacity-80 md:min-h-0 md:px-2 md:py-1 md:text-[11px]"
                  onClick={() => handleTogglePrivate(activeThread.id)}
                  style={{ ...S.el, color: priv ? "var(--fg-text)" : "var(--fg-text-muted)" }}
                  title={title}
                  type="button"
                >
                  {priv ? Icons.lock : Icons.eye}
                  <span className="hidden md:inline">{priv ? (byDefault ? "Private (default)" : "Private") : "Team can read"}</span>
                </button>
              );
            })()}
            {centerView === "chat" && <div className="flex min-w-0 shrink items-center gap-1.5 md:gap-2">
              {/* Move to project dropdown (hidden on < md so title & model pill fit cleanly) */}
              {projects.length > 0 && !activeThreadReadOnly && (
                <label className="hidden min-w-0 max-w-[136px] shrink items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs focus-within:ring-2 focus-within:ring-[var(--fg-accent)] md:flex" style={S.el}>
                  <span className="shrink-0" style={{ color: "var(--fg-text-muted)" }}>{Icons.folder}</span>
                  <select
                    aria-label="Project"
                    className="min-w-0 w-full truncate bg-transparent text-xs outline-none"
                    onChange={(e) => handleMoveToProject(activeThreadId, e.target.value || null)}
                    style={{ color: "var(--fg-text)" }}
                    value={activeThread?.projectId || ""}
                  >
                    <option value="" style={{ background: "var(--fg-page-bg)", color: "var(--fg-text)" }}>None</option>
                    {projects.map((p) => <option key={p.id} value={p.id} style={{ background: "var(--fg-page-bg)", color: "var(--fg-text)" }}>{p.name}</option>)}
                  </select>
                </label>
              )}
              {activeSessionHarness && (() => {
                const info = sessionInfo?.threadId === activeThreadId ? sessionInfo.info : null;
                const label = HARNESS_LABEL[info?.harness ?? activeSessionHarness] ?? activeSessionHarness;
                const model = info?.model ? (sessionHarnesses?.find((h) => h.id === info.harness)?.models.find((m) => m.id === info.model)?.label ?? info.model) : null;
                const fullLabel = model ? `${label} · ${model}` : label;
                const mobileLabel = model ? model.replace(/^Gemini\s+\d+(?:\.\d+)?\s+/i, "") : label;
                return (
                  <span
                    className="flex min-h-9 min-w-0 max-w-[132px] shrink items-center gap-1.5 truncate rounded-full border px-2.5 py-1.5 text-xs md:min-h-0 md:max-w-[180px] md:px-2.5 md:py-1"
                    style={{ ...S.el, color: "var(--fg-text)" }}
                    title={info?.cwd ? `${fullLabel} — Runs in ${info.cwd}` : fullLabel}
                  >
                    <span className="truncate md:hidden">{mobileLabel}</span>
                    <span className="hidden truncate md:inline">{fullLabel}</span>
                    {info?.closed_at && <span className="shrink-0" style={{ color: "var(--fg-text-dim)" }}>· ended</span>}
                  </span>
                );
              })()}
              {canPickModel && !activeSessionHarness && !activeThreadReadOnly && !(runsSession && messages.length === 0) && <label className="flex min-h-9 min-w-0 max-w-[132px] shrink items-center gap-1.5 rounded-full border px-2.5 py-1.5 text-xs focus-within:ring-2 focus-within:ring-[var(--fg-accent)] md:min-h-0 md:max-w-[180px] md:gap-2 md:px-2.5 md:py-1" style={S.el}>
                <span className="hidden shrink-0 md:inline" style={{ color: "var(--fg-text-muted)" }}>Model</span>
                <select aria-label="Model" className="min-w-0 w-full truncate bg-transparent text-xs outline-none" onChange={(e) => handleSetThreadModel(e.target.value)} style={{ color: "var(--fg-text)" }} value={selectedModel}>
                  {pickerModels.map((m) => <option key={m.id} value={m.id} style={{ background: "var(--fg-page-bg)", color: "var(--fg-text)" }}>{m.name}</option>)}
                  {!pickerModels.some((m) => m.id === selectedModel) && <option value={selectedModel} style={{ background: "var(--fg-page-bg)", color: "var(--fg-text)" }}>{modelName(selectedModel)} (not in picker)</option>}
                </select>
              </label>}
            </div>}
            {centerView === "chat" && activeSessionHarness && !activeThreadReadOnly && (() => {
              const term = !!sessionTerminal[activeThreadId];
              const label = term ? "Show chat" : "Show terminal";
              return (
                <button aria-label={label} aria-pressed={term} className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg transition hover:opacity-70 [&>svg]:h-6 [&>svg]:w-6 md:h-auto md:w-auto md:rounded md:p-1.5 md:[&>svg]:h-4 md:[&>svg]:w-4" onClick={() => setSessionTerminal((m) => ({ ...m, [activeThreadId]: !term }))} style={{ color: term ? "var(--fg-accent)" : "var(--fg-text-muted)" }} title={label} type="button">{term ? Icons.message : Icons.terminal}</button>
              );
            })()}
            {!rightPaneOpen && (centerView === "chat" || !!contextEditTarget || !!skillEditTarget) && (
              <button aria-label="Show workspace pane" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg transition hover:opacity-70 [&>svg]:h-6 [&>svg]:w-6 md:h-auto md:w-auto md:rounded md:p-1.5 md:[&>svg]:h-4 md:[&>svg]:w-4" onClick={() => layout.toggleArtifact()} style={{ color: "var(--fg-text-muted)" }} title="Show workspace pane" type="button">{Icons.panelRight}</button>
            )}
          </div>

          {centerView === "usage" && (
            isAdminUser && adminMode ? (
              <UsageFullScreenView
                initialAppUsage={dashboardData?.usage ?? null}
                onPayload={(payload) => setUsageAlert(computeUsageAlert(payload.snapshot, payload.config))}
                onUsagePeriodChange={setDashboardUsagePeriod}
                usagePeriod={dashboardUsagePeriod}
              />
            ) : (
              <MemberUsageView
                onOpenSettings={goSettings}
                onSnapshot={(snap) => setUsageAlert(computeMemberUsageAlert(snap))}
              />
            )
          )}

          {centerView === "dashboard" && (
            <AdminDashboard
              compactWidgetIds={dashboardCompactWidgetIds}
              currentUser={currentUser}
              onDataLoad={setDashboardData}
              onOpenThread={handleOpenDashboardThread}
              onSelectWidget={(id) => {
                // Feeds widget navigates to its dedicated center view
                // rather than opening a detail panel in the 3rd column.
                if (id === "feeds") {
                  setCenterView("feeds" as CenterView);
                  pushNav({ view: "feeds" }, { drill: true });
                  return;
                }
                if (id === "usage") {
                  setDashboardUsageTab((prev) => ({ tab: "overview", nonce: prev.nonce + 1 }));
                }
                setDashboardWidgetId(id);
              }}
              onOpenUsageTab={(tab) => {
                setDashboardUsageTab((prev) => ({ tab, nonce: prev.nonce + 1 }));
                setDashboardWidgetId("usage");
              }}
              onToggleCompact={handleToggleDashboardCompact}
              selectedWidgetId={dashboardWidgetId}
              usagePeriod={dashboardUsagePeriod}
            />
          )}

          {/* Projects view */}
          {centerView === "projects" && projectsOn && (
            <ProjectsBrowser
              projects={projects}
              threads={ownThreads}
              agents={agents}
              onOpenProject={openProjectChats}
              onOpenThread={handleSelectThread}
              onNewChatInProject={(projectId) => handleNewChat({ projectId })}
              onCreateProject={handleCreateProject}
              onRenameProject={handleRenameProject}
              onDescribeProject={smartTitlesOn ? handleDescribeProject : undefined}
              onDeleteProject={handleDeleteProject}
            />
          )}

          {/* Settings view */}
          {centerView === "settings" && (
            <SettingsPanel adminMode={adminMode} onAdminModeChange={handleAdminModeChange} currentUser={currentUser} scheme={scheme} onSchemeChange={setScheme} activityLevel={activityLevel} onActivityLevelChange={(level) => { setActivityLevel(level); userSet(ACTIVITY_LEVEL_KEY, level); }} />
          )}
          {centerView === "skills" && skillsUiOn && (
            <SkillsBrowser adminMode={adminMode} refreshTrigger={skillsRefresh} onApply={(skillId, skillName, mode) => {
              pendingSkillSendRef.current = { skillId, text: `Use the "${skillName}" skill.\n\n` };
              if (mode === "new") handleNewChat();
              setActiveSkillId(skillId);
              setCenterView("chat");
            }} onEdit={(skillId, skillName) => { setSkillEditTarget({ skillId, skillName }); if (!layout.artifactOpen) layout.toggleArtifact(); }} />
          )}
          {centerView === "artifacts" && (
            <PublishedArtifactsBrowser
              adminMode={currentUser?.role === "admin"}
              canPublish={currentUser?.canPublishArtifacts ?? (currentUser?.role === "admin")}
              currentUserId={currentUser?.userId}
            />
          )}
          {centerView === "apps" && (
            <AppsBrowser
              initialAppId={activeAppId}
              onSelectApp={(id) => {
                setActiveAppId(id);
                pushNav(id ? { view: "apps", appId: id } : { view: "apps" }, { drill: Boolean(id) });
              }}
            />
          )}
          {centerView === "debug" && (
            <DebugPanel currentUser={currentUser} threadId={activeThreadId} refreshKey={debugRefreshKey} />
          )}
          {centerView === "agents" && (
            <AgentsView
              currentUserId={currentUser?.userId}
              isAdmin={currentUser?.role === "admin"}
              threadAgentCounts={(() => {
                const counts: Record<string, number> = {};
                for (const t of ownThreads) {
                  if (t.agentId) counts[t.agentId] = (counts[t.agentId] || 0) + 1;
                }
                return counts;
              })()}
              refreshKey={contextRefresh}
              onNewChat={(agentId) => { handleNewChat({ agentId }); setCenterView("chat"); pushNav({ view: "chat" }); }}
              onCreateAgent={() => { void startAgentBuilderChat(); }}
              onSetDefault={(agentId) => { void selectAgentFolder(agentId); }}
              onViewChats={(agentId) => openInboxScoped({ agentId })}
              onEditAgent={(agentId) => {
                setContextEditTarget({ sectionId: "agents", sectionName: "Agents", fileId: "identity", folderId: agentId });
                if (!layout.artifactOpen) layout.toggleArtifact();
              }}
            />
          )}
          {centerView === "workspaces" && (
            currentUser?.role === "admin" ? (
              <WorkspacesView refreshKey={workspacesRefreshKey} />
            ) : (
              <div className="flex flex-1 items-center justify-center p-6 text-sm" style={{ color: "var(--fg-text-muted)" }}>
                Workspaces are only available to admin users.
              </div>
            )
          )}

          {/* Plugin views */}
          {(() => {
            const pluginViews: PluginView[] = applyFilters("sidebar:views", []);
            const match = pluginViews.find((v) => v.id === centerView && featureAllows(v, featureEnabled));
            if (match) {
              const PluginComponent = getComponent(match.component);
              if (PluginComponent) return <PluginComponent currentUser={currentUser} />;
            }
            return null;
          })()}

          {/* Chat view */}
          {activeSessionHarness && (centerView === "chat" || (voice.active && voice.voiceThreadId === activeThreadId)) && (
            <div className={centerView === "chat" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
            <DecisionCardsChatContext.Provider value={activeCardsChat}>
            <WorkspaceFileLinksContext.Provider value={workspaceFileLinksCtx}>
            {/* While working, preview is "verb · elapsed" and moves every poll: its parsed form (liveLine) is shown as livePreview, not refetched; the 2s working interval follows the tail. */}
            <SessionView
              key={activeThreadId}
              screenRecorder={screenRecordOn || screenRecorder.state !== "idle" ? screenRecorder : null}
              autoFocus={focusComposerFor === activeThreadId}
              livePreview={activeSessionStatus === "working" ? activeInboxState?.liveLine ?? null : null}
              liveTick={`${activeInboxState?.working}:${activeInboxState?.shells}:${activeInboxState?.blocked}:${activeSessionStatus === "working" ? "" : activeInboxState?.preview}:${activeInboxState?.lastReplyAt}:${Boolean(pendingStarts[activeThreadId]?.starting)}`}
              onInfo={(info) => setSessionInfo({ threadId: activeThreadId, info })}
              onPendingStartResolved={() => clearPendingStart(activeThreadId)}
              pendingStart={pendingStarts[activeThreadId] ?? null}
              onToolActivity={() => {
                // A harness edits files with tools: refresh the workspace pane, at most every 2s.
                const now = Date.now();
                if (now - sessionFilesRefreshAt.current < 2000) return;
                sessionFilesRefreshAt.current = now;
                setWorkspaceFilesNonce((n) => n + 1);
              }}
              harnessId={activeSessionHarness}
              onNewChat={() => startNewChat()}
              onOpenTerminal={() => setSessionTerminal((m) => ({ ...m, [activeThreadId]: true }))}
              archived={!!activeInboxState?.archived}
              onToggleArchive={activeInboxItem ? () => toggleArchive(activeInboxItem, { leave: false }) : undefined}
              onResumePicker={canResumeInSession ? () => void openResumePicker(true) : undefined}
              prefillDraft={sessionPrefill?.threadId === activeThreadId ? { text: sessionPrefill.text, nonce: sessionPrefill.nonce } : null}
              onPrefillConsumed={() => setSessionPrefill(null)}
              notice={projectSuggestionBanner}
              onOpenThread={(tid) => { void adoptThread(tid).then((ok) => { if (ok) handleSelectThread(tid); }); }}
              readOnlyBar={activeThreadReadOnly ? readOnlyBar : undefined}
              showTerminal={!activeThreadReadOnly && !!sessionTerminal[activeThreadId]}
              status={activeSessionStatus}
              shells={activeInboxState?.shells ?? 0}
              cacheScopeKey={cacheScopeKey}
              threadId={activeThreadId}
              voice={composerVoice}
              pausedVoiceBanner={inlinePausedVoiceBanner}
              agentName={activeAgent?.name}
              onVoiceStateChange={handleSessionVoiceState}
              onVoiceActionsChange={handleSessionVoiceActions}
            />
            </WorkspaceFileLinksContext.Provider>
            </DecisionCardsChatContext.Provider>
            </div>
          )}
          {centerView === "chat" && !activeSessionHarness && <>
          {/* Migration banner */}
          {showMigration && (
            <div className="flex items-center justify-between gap-3 border-b px-4 py-2.5" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-accent-subtle-bg)" }}>
              <div className="text-xs" style={{ color: "var(--fg-accent-subtle-text)" }}>
                {migrationCount} chat{migrationCount !== 1 ? "s" : ""} found in this browser. Import to the server?
              </div>
              <div className="flex shrink-0 gap-2">
                <button className="rounded px-2.5 py-1 text-xs transition hover:opacity-80" onClick={handleSkipMigration} style={{ color: "var(--fg-text-muted)" }} type="button">Skip</button>
                <button className="rounded px-2.5 py-1 text-xs font-medium transition hover:opacity-80" disabled={migrating} onClick={handleMigrate} style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }} type="button">{migrating ? "Importing..." : "Import"}</button>
              </div>
            </div>
          )}
          {/* Transcript */}
          <div className="relative min-h-0 flex-1 overflow-y-auto px-2 py-3 [scrollbar-gutter:stable_both-edges] md:px-4 md:py-4" ref={transcriptRef}>
            {messages.length === 0 && threadLoading ? <ThreadSkeleton /> : messages.length === 0 && activeThreadReadOnly ? null : messages.length === 0 ? (() => {
              const noAgents = agents.length === 0;
              const activeAgentDescription = activeAgent?.tagline || "Uses this agent's identity, memory scope, and tool behavior.";
              const activeWorkspaceDescription = activeWorkspace?.description || (activeWorkspace?.kind === "virtual" ? LIMITED_CHAT_WORKSPACE.description : activeWorkspace?.root_path || "Workspace files and tools for this chat.");
              const activeProject = projects.find((p) => p.id === (activeThread?.projectId ?? null)) || null;
              const modelLabel = selectedModel === "auto" ? "Auto" : (selectedModelMeta?.name || selectedModel);
              const runLabel = runHarness.kind
                ? `${runHarness.label} · ${runChoice.model ? (runHarness.models.find((m) => m.id === runChoice.model)?.label ?? runChoice.model) : "default model"}`
                : runHarness.label;
              // The New button already chose agent + workspace: show what this chat is, with a way into the full chooser.
              if (!noAgents && fullChooserFor !== activeThreadId) {
                const where = activeWorkspace?.name || LIMITED_CHAT_WORKSPACE.name;
                return (
                  <div className="flex min-h-full items-center justify-center">
                    <div className="w-full max-w-2xl px-1 py-2">
                      <div className="flex items-center gap-3 rounded-lg border px-4 py-3" style={{ borderColor: activeAgent?.accentColor ? `${activeAgent.accentColor}66` : "var(--fg-elevated-border)", background: activeAgent?.accentColor ? `${activeAgent.accentColor}10` : "var(--fg-elevated)" }}>
                        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-lg" style={{ background: activeAgent?.accentColor ? `${activeAgent.accentColor}22` : "var(--fg-page-bg)", color: activeAgent?.accentColor || "var(--fg-text)" }}>{activeAgent ? getAgentIcon(activeAgent.name, activeAgent.emoji) : "?"}</div>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-base font-medium" style={{ color: "var(--fg-text)" }}>{activeAgent ? getAgentLabel(activeAgent.name) : "No agent"} in {where}</div>
                          <div className="mt-1 line-clamp-2 text-xs leading-5" style={{ color: "var(--fg-text-muted)" }}>{activeWorkspace?.kind === "manifest" && activeWorkspace.description ? activeWorkspace.description : activeAgentDescription}</div>
                        </div>
                        <button className="shrink-0 rounded border px-3 py-1.5 text-xs font-medium transition hover:opacity-80" onClick={() => { composerRef.current?.blur(); setFullChooserFor(activeThreadId); }} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }} type="button">Change…</button>
                      </div>
                      <div className="mt-4 text-center text-sm" style={{ color: "var(--fg-text-dim)" }}>
                        Type a message below to start.
                      </div>
                    </div>
                  </div>
                );
              }
              return (
              <div className="flex min-h-full items-start justify-center md:items-center">
                <div className="w-full max-w-2xl px-1 py-2">
                  <div className="grid gap-2.5 md:gap-3">
                    {projects.length > 0 && (
                      newChatChooser === "project" ? (
                        <div className="rounded-lg border p-3" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
                          <div className="mb-2 flex items-center justify-between gap-3">
                            <div className="text-xs font-semibold uppercase tracking-[0.14em]" style={{ color: "var(--fg-text-dim)" }}>Choose Project</div>
                            <button className="rounded border px-2 py-1 text-xs transition hover:opacity-80" onClick={() => setNewChatChooser(null)} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }} type="button">cancel</button>
                          </div>
                          <div className="grid gap-2 max-h-[50vh] overflow-y-auto pr-1">
                            <button className="flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left transition hover:opacity-80" onClick={() => { handleSetThreadProject(null); setNewChatChooser(null); }} style={{ borderColor: !activeProject ? "var(--fg-accent)" : "var(--fg-elevated-border)", background: !activeProject ? "var(--fg-accent-subtle-bg)" : "var(--fg-page-bg)" }} type="button">
                              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg" style={{ background: "var(--fg-elevated)", color: "var(--fg-text-dim)" }}>—</div>
                              <div className="truncate text-sm font-medium" style={{ color: "var(--fg-text)" }}>No project</div>
                            </button>
                            {projects.map((p) => {
                              const selected = p.id === activeProject?.id;
                              return (
                                <button key={p.id} className="flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left transition hover:opacity-80" onClick={() => { handleSetThreadProject(p.id); setNewChatChooser(null); }} style={{ borderColor: selected ? "var(--fg-accent)" : "var(--fg-elevated-border)", background: selected ? "var(--fg-accent-subtle-bg)" : "var(--fg-page-bg)" }} type="button">
                                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-base" style={{ background: "var(--fg-elevated)", color: "var(--fg-text-dim)" }}>{p.icon || "▦"}</div>
                                  <div className="truncate text-sm font-medium" style={{ color: "var(--fg-text)" }}>{p.name}</div>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      ) : (
                        <button className="flex w-full items-center gap-3 rounded-lg border px-4 py-3 text-left transition hover:opacity-80" onClick={() => { composerRef.current?.blur(); setNewChatChooser("project"); }} style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }} type="button">
                          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-base" style={{ background: "var(--fg-page-bg)", color: "var(--fg-text-dim)" }}>{activeProject?.icon || "▦"}</div>
                          <div className="min-w-0 flex-1">
                            <div className="text-xs font-semibold uppercase tracking-[0.14em]" style={{ color: "var(--fg-text-dim)" }}>Project</div>
                            <div className="mt-0.5 truncate text-sm font-medium" style={{ color: "var(--fg-text)" }}>{activeProject?.name || "No project"}</div>
                          </div>
                          <span className="shrink-0 rounded border px-3 py-1.5 text-xs font-medium" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}>change</span>
                        </button>
                      )
                    )}
                    {noAgents && !isAdminUser ? (
                      <div className="flex flex-col justify-center rounded-lg border px-4 py-3 md:min-h-28" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}>
                        <span className="text-xs font-semibold uppercase tracking-[0.14em]">Agent</span>
                        <span className="mt-2 text-sm">No agents yet. Ask an admin to add one.</span>
                      </div>
                    ) : noAgents ? (
                      <button
                        className="flex flex-col justify-center rounded-lg border px-4 py-3 text-left transition hover:opacity-80 md:min-h-28"
                        onClick={() => { void startAgentBuilderChat(); }}
                        style={{ borderColor: "var(--fg-accent)", color: "var(--fg-accent)" }}
                        type="button"
                      >
                        <span className="text-xs font-semibold uppercase tracking-[0.14em]">Agent</span>
                        <span className="mt-2 text-base font-medium">Build your first agent</span>
                      </button>
                    ) : newChatChooser === "agent" ? (
                      <div className="rounded-lg border p-3" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
                        <div className="mb-2 flex items-center justify-between gap-3">
                          <div className="text-xs font-semibold uppercase tracking-[0.14em]" style={{ color: "var(--fg-text-dim)" }}>Choose Agent</div>
                          <button className="rounded border px-2 py-1 text-xs transition hover:opacity-80" onClick={() => setNewChatChooser(null)} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }} type="button">cancel</button>
                        </div>
                        <div className="grid gap-2 max-h-[50vh] overflow-y-auto pr-1">
                          {agents.map((agent) => {
                            const selected = agent.id === (activeThread?.agentId ?? activeAgent?.id ?? null);
                            return (
                              <button key={agent.id} className="flex w-full items-center gap-3 rounded-lg border px-3 py-3 text-left transition hover:opacity-80 md:min-h-24" onClick={() => { handleSetThreadAgent(agent.id); setNewChatChooser(null); }} style={{ borderColor: selected ? "var(--fg-accent)" : "var(--fg-elevated-border)", background: selected ? "var(--fg-accent-subtle-bg)" : "var(--fg-page-bg)" }} type="button">
                                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-base" style={{ background: agent.accentColor ? `${agent.accentColor}22` : "var(--fg-elevated)", color: agent.accentColor || "var(--fg-text)" }}>{getAgentIcon(agent.name, agent.emoji)}</div>
                                <div className="min-w-0 flex-1">
                                  <div className="truncate text-sm font-medium" style={{ color: "var(--fg-text)" }}>{getAgentLabel(agent.name)}</div>
                                  <div className="mt-1 line-clamp-2 text-xs leading-5" style={{ color: "var(--fg-text-muted)" }}>{agent.tagline || "No short description yet."}</div>
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ) : (
                      <button className="flex w-full items-center gap-3 rounded-lg border px-4 py-3 text-left transition hover:opacity-80 md:min-h-28" onClick={() => { composerRef.current?.blur(); setNewChatChooser("agent"); }} style={{ borderColor: activeAgent?.accentColor ? `${activeAgent.accentColor}66` : "var(--fg-elevated-border)", background: activeAgent?.accentColor ? `${activeAgent.accentColor}10` : "var(--fg-elevated)" }} type="button">
                        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-lg" style={{ background: activeAgent?.accentColor ? `${activeAgent.accentColor}22` : "var(--fg-page-bg)", color: activeAgent?.accentColor || "var(--fg-text)" }}>{activeAgent ? getAgentIcon(activeAgent.name, activeAgent.emoji) : "?"}</div>
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-semibold uppercase tracking-[0.14em]" style={{ color: "var(--fg-text-dim)" }}>Agent</div>
                          <div className="mt-1 truncate text-base font-medium" style={{ color: "var(--fg-text)" }}>{activeAgent ? getAgentLabel(activeAgent.name) : "No agent"}</div>
                          <div className="mt-1 line-clamp-2 text-xs leading-5" style={{ color: "var(--fg-text-muted)" }}>{activeAgentDescription}</div>
                        </div>
                        <span className="shrink-0 rounded border px-3 py-1.5 text-xs font-medium" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}>change</span>
                      </button>
                    )}

                    {newChatChooser === "workspace" ? (
                      <div className="rounded-lg border p-3" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
                        <div className="mb-2 flex items-center justify-between gap-3">
                          <div className="text-xs font-semibold uppercase tracking-[0.14em]" style={{ color: "var(--fg-text-dim)" }}>Choose Workspace</div>
                          <button className="rounded border px-2 py-1 text-xs transition hover:opacity-80" onClick={() => setNewChatChooser(null)} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }} type="button">cancel</button>
                        </div>
                        <div className="grid gap-2 max-h-[50vh] overflow-y-auto pr-1">
                          {workspaces
                            .filter((w) => w.kind !== "managed" || (adminMode && showActiveWsInstances))
                            .filter((w) => !sessionsOn || workspaceAcceptsAgent(w, activeThread?.agentId ?? activeAgent?.id ?? null))
                            .map((workspace) => {
                            const selected = workspace.id === activeWorkspace?.id;
                            const isTemplate = workspace.kind === "manifest";
                            const isInstance = workspace.kind === "managed";
                            return (
                              <button key={workspace.id} className="flex w-full items-center gap-3 rounded-lg border px-3 py-3 text-left transition hover:opacity-80 md:min-h-24" onClick={() => { void handleChooseWorkspace(workspace); }} style={{ borderColor: selected ? "var(--fg-accent)" : "var(--fg-elevated-border)", background: selected ? "var(--fg-accent-subtle-bg)" : "var(--fg-page-bg)" }} type="button">
                                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg" style={{ background: "var(--fg-elevated)", color: "var(--fg-text-dim)" }}>{Icons.folder}</div>
                                <div className="min-w-0 flex-1">
                                  <div className="flex min-w-0 items-center gap-2">
                                    <div className="truncate text-sm font-medium" style={{ color: "var(--fg-text)" }}>{workspace.name}</div>
                                    {isTemplate && <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wide" style={{ background: "rgba(59, 130, 246, 0.14)", color: "rgb(37, 99, 235)" }}>template</span>}
                                    {isInstance && <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wide" style={{ background: "rgba(148, 163, 184, 0.14)", color: "var(--fg-text-muted)" }}>continue</span>}
                                    {!!workspace.activeThreadCount && <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wide" style={{ background: "rgba(251, 191, 36, 0.14)", color: "rgb(217, 119, 6)" }}>active</span>}
                                  </div>
                                  <div className="mt-1 line-clamp-2 text-xs leading-5" style={{ color: "var(--fg-text-muted)" }}>{workspace.description || workspace.root_path || "Workspace files and tools for this chat."}</div>
                                  {sessionsOn && sessionHarnesses && workspaceRunsHarness(workspaceConfigView(workspace)) && (
                                    <div className="mt-1 truncate text-[11px]" style={{ color: "var(--fg-text-dim)" }}>{harnessSummary(workspace)}</div>
                                  )}
                                </div>
                              </button>
                            );
                          })}
                        </div>
                        {adminMode && workspaces.some((w) => w.kind === "managed") && (
                          <button className="mt-2 w-full text-center text-xs transition hover:opacity-80" onClick={() => setShowActiveWsInstances((v) => !v)} style={{ color: "var(--fg-text-muted)" }} type="button">
                            {showActiveWsInstances ? "Hide active workspace instances" : "Show active workspace instances"}
                          </button>
                        )}
                      </div>
                    ) : (
                      <button className="flex w-full items-center gap-3 rounded-lg border px-4 py-3 text-left transition hover:opacity-80 md:min-h-28" onClick={() => { composerRef.current?.blur(); setNewChatChooser("workspace"); }} style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }} type="button">
                        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg" style={{ background: "var(--fg-page-bg)", color: "var(--fg-text-dim)" }}>{Icons.folder}</div>
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-semibold uppercase tracking-[0.14em]" style={{ color: "var(--fg-text-dim)" }}>Workspace</div>
                          <div className="mt-1 flex min-w-0 items-center gap-2">
                            <div className="truncate text-base font-medium" style={{ color: "var(--fg-text)" }}>{activeWorkspace?.name || LIMITED_CHAT_WORKSPACE.name}</div>
                            {activeWorkspace?.kind === "manifest" && <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wide" style={{ background: "rgba(59, 130, 246, 0.14)", color: "rgb(37, 99, 235)" }}>template</span>}
                            {!!activeWorkspace?.activeThreadCount && <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wide" style={{ background: "rgba(251, 191, 36, 0.14)", color: "rgb(217, 119, 6)" }}>active</span>}
                          </div>
                          <div className="mt-1 line-clamp-2 text-xs leading-5" style={{ color: "var(--fg-text-muted)" }}>{activeWorkspaceDescription}</div>
                        </div>
                        <span className="shrink-0 rounded border px-3 py-1.5 text-xs font-medium" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}>change</span>
                      </button>
                    )}

                    {canPickModel && (newChatChooser === "model" ? (
                      <div className="rounded-lg border p-3" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
                        <div className="mb-2 flex items-center justify-between gap-3">
                          <div className="text-xs font-semibold uppercase tracking-[0.14em]" style={{ color: "var(--fg-text-dim)" }}>Choose Model</div>
                          <button className="rounded border px-2 py-1 text-xs transition hover:opacity-80" onClick={() => setNewChatChooser(null)} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }} type="button">cancel</button>
                        </div>
                        {runOptions.length > 1 && (
                          <div aria-label="Run with" className="mb-2 flex flex-wrap rounded-lg border p-0.5 text-xs" role="radiogroup" style={{ borderColor: "var(--fg-elevated-border)" }}>
                            {runOptions.map((o) => {
                              const active = o.id === runHarness.id;
                              return (
                                <button key={o.id} aria-checked={active} className="whitespace-nowrap rounded-md px-2.5 py-1 transition hover:opacity-80" onClick={() => setRunChoice({ harness: o.id, model: o.defaultModel })} role="radio" style={active ? { background: "var(--fg-accent-subtle-bg)", color: "var(--fg-text)" } : { color: "var(--fg-text-muted)" }} type="button">{o.label}</button>
                              );
                            })}
                          </div>
                        )}
                        {runsSession ? (
                          <div className="grid gap-2 max-h-[50vh] overflow-y-auto pr-1">
                            {!runHarness.kind ? (
                              <div className="px-1 py-2 text-xs" style={{ color: "var(--fg-text-muted)" }}>{runHarness.label} has no model.</div>
                            ) : runHarness.models.length === 0 ? (
                              <input
                                aria-label="Model (optional)"
                                className="rounded-lg border bg-transparent px-3 py-2 text-sm outline-none"
                                onChange={(e) => setRunChoice({ harness: runHarness.id, model: e.target.value.trim() || null })}
                                placeholder={`${runHarness.label} default model`}
                                style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
                                value={runChoice.model ?? ""}
                              />
                            ) : runHarness.models.map((m) => {
                              const selected = m.id === runChoice.model;
                              return (
                                <button key={m.id} className="flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left transition hover:opacity-80" onClick={() => { setRunChoice({ harness: runHarness.id, model: m.id }); setNewChatChooser(null); }} style={{ borderColor: selected ? "var(--fg-accent)" : "var(--fg-elevated-border)", background: selected ? "var(--fg-accent-subtle-bg)" : "var(--fg-page-bg)" }} type="button">
                                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-xs font-mono" style={{ background: "var(--fg-elevated)", color: "var(--fg-text-dim)" }}>◇</div>
                                  <div className="min-w-0 flex-1 truncate text-sm font-medium" style={{ color: "var(--fg-text)" }}>{m.label}</div>
                                  {m.id === runHarness.defaultModel && <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wide" style={{ background: "var(--fg-elevated)", color: "var(--fg-text-muted)" }}>default</span>}
                                </button>
                              );
                            })}
                          </div>
                        ) : (
                        <div className="grid gap-2 max-h-[50vh] overflow-y-auto pr-1">
                          {pickerModels.map((m) => {
                            const selected = m.id === selectedModel;
                            return (
                              <button key={m.id} className="flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left transition hover:opacity-80" onClick={() => { handleSetThreadModel(m.id); setNewChatChooser(null); }} style={{ borderColor: selected ? "var(--fg-accent)" : "var(--fg-elevated-border)", background: selected ? "var(--fg-accent-subtle-bg)" : "var(--fg-page-bg)" }} type="button">
                                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-xs font-mono" style={{ background: "var(--fg-elevated)", color: "var(--fg-text-dim)" }}>{m.id === "auto" ? "A" : "◇"}</div>
                                <div className="min-w-0 flex-1">
                                  <div className="truncate text-sm font-medium" style={{ color: "var(--fg-text)" }}>{m.name}</div>
                                </div>
                                {m.tier && <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wide" style={{ background: "var(--fg-elevated)", color: "var(--fg-text-muted)" }}>{m.tier}</span>}
                              </button>
                            );
                          })}
                        </div>
                        )}
                      </div>
                    ) : (
                      <button className="flex w-full items-center gap-3 rounded-lg border px-4 py-3 text-left transition hover:opacity-80" onClick={() => { composerRef.current?.blur(); setNewChatChooser("model"); }} style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }} type="button">
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-xs font-mono" style={{ background: "var(--fg-page-bg)", color: "var(--fg-text-dim)" }}>{selectedModel === "auto" ? "A" : "◇"}</div>
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-semibold uppercase tracking-[0.14em]" style={{ color: "var(--fg-text-dim)" }}>{runOptions.length > 1 || runsSession ? "Run with" : "Model"}</div>
                          <div className="mt-0.5 truncate text-sm font-medium" style={{ color: "var(--fg-text)" }}>{runsSession ? runLabel : runOptions.length > 1 ? `Chat · ${modelLabel}` : modelLabel}</div>
                        </div>
                        <span className="shrink-0 rounded border px-3 py-1.5 text-xs font-medium" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}>change</span>
                      </button>
                    ))}
                  </div>

                  <div className="mt-4 text-center text-sm" style={{ color: "var(--fg-text-dim)" }}>
                    Type a message below to start.
                  </div>
                </div>
              </div>
              );
            })() : (
              <JobsProvider threadId={activeThreadId} onSettled={syncJobMessages}>
              <WorkspaceFileLinksContext.Provider value={workspaceFileLinksCtx}>
              <div className="mx-auto flex max-w-3xl flex-col gap-4">
                {hiddenMessages > 0 && (
                  <div className="py-1 text-center text-xs" role="status" style={{ color: "var(--fg-text-dim)" }}>Loading earlier messages…</div>
                )}
                {messages.slice(hiddenMessages).map((message, shownIdx) => {
                  const idx = hiddenMessages + shownIdx;
                  // Render context messages as subtle inline cards
                  const msgText = getMessageText(message);
                  if (message.role === "user" && msgText.startsWith("[Context:")) {
                    const headerMatch = msgText.match(/^\[Context:\s*(.+?)\]/);
                    const header = headerMatch ? headerMatch[1] : "Artifact updated";
                    return (
                      <div key={message.id} className="mx-auto flex w-full max-w-3xl items-center gap-2 px-2 py-1">
                        <div className="h-px flex-1" style={{ background: "var(--fg-panel-border)" }} />
                        <span className="shrink-0 text-[10px] uppercase tracking-widest" style={{ color: "var(--fg-text-dim)" }}>{header}</span>
                        <div className="h-px flex-1" style={{ background: "var(--fg-panel-border)" }} />
                      </div>
                    );
                  }
                  return (
                  <MessageBubble key={message.id} message={message}
                    userLabel={activeThread?.readOnly ? activeThread.ownerName ?? undefined : undefined}
                    isStreaming={isActive && idx === messages.length - 1 && message.role === "assistant"}
                    onRetry={!activeThreadReadOnly && !isActive ? (
                      message.role === "assistant" && idx === messages.length - 1 ? () => {
                        const lastUser = [...messages].reverse().find((m) => m.role === "user");
                        if (lastUser) {
                          const text = getMessageText(lastUser);
                          setMessages(messages.slice(0, -2));
                          setTimeout(() => {
                            primeStreamDebug(text).then(() => {
                              sendMessage({ text }, { body: chatBody() });
                            });
                          }, 50);
                        }
                      } : message.role === "user" ? () => {
                        const text = getMessageText(message);
                        if (text) {
                          setMessages(messages.slice(0, idx));
                          setTimeout(() => {
                            primeStreamDebug(text).then(() => {
                              sendMessage({ text }, { body: chatBody() });
                            });
                          }, 50);
                        }
                      } : undefined
                    ) : undefined}
                    onEdit={message.role === "user" && !activeThreadReadOnly && !isActive ? () => {
                      setEditingMessageId(message.id);
                      setEditingText(getMessageText(message));
                    } : undefined}
                    isEditing={editingMessageId === message.id}
                    editText={editingMessageId === message.id ? editingText : undefined}
                    onEditChange={setEditingText}
                    onEditSubmit={() => {
                      const text = editingText.trim();
                      if (!text) return;
                      setEditingMessageId(null);
                      setMessages(messages.slice(0, idx));
                      setTimeout(() => {
                        primeStreamDebug(text).then(() => {
                          sendMessage({ text }, { body: chatBody() });
                        });
                      }, 50);
                    }}
                    onEditCancel={() => { setEditingMessageId(null); setEditingText(""); }}
                    attachments={attachments}
                    canReadAloud={voice.canReadAloud}
                    isReadingAloud={voice.readingMessageId === message.id}
                    onToggleReadAloud={voice.canReadAloud ? (text) => voice.readMessageAloud?.(message.id, text) : undefined}
                    onArtifactClick={(path, toolCallId) => {
                      // Disk-workspace thread: open in Files (when available) or legacy Artifacts pane.
                      if (activeWorkspaceThreadId) {
                        const normalized = path.replace(/^\/+/, "");
                        if (wsCanFiles) {
                          setWsOpenPath({ path: normalized, nonce: Date.now() });
                          setWsFileFrom("all");
                          showWsView("files");
                          if (!layout.artifactOpen) layout.toggleArtifact();
                          return;
                        }
                        const wsArt = wsArtifacts.find((a) => a.path === normalized);
                        if (wsArt || normalized.startsWith("artifacts/")) {
                          setWsActiveArtifactId(wsArt ? wsArt.id : `wsfile:${normalized}`);
                          showWsView("artifacts");
                          if (!layout.artifactOpen) layout.toggleArtifact();
                        }
                        return;
                      }
                      // Find artifact by path and select it, open pane
                      const art = artifacts.find((a) => a.path === path);
                      if (art) {
                        setActiveArtifactId(art.id);
                        if (!layout.artifactOpen) layout.toggleArtifact();
                        // Jump to the specific version created by this tool call
                        const versionInfo = toolCallId ? toolCallVersionMap.current.get(toolCallId) : undefined;
                        if (versionInfo !== undefined && versionInfo.versionIndex < art.versions.length) {
                          setRequestedVersion(versionInfo.versionIndex);
                        } else {
                          setRequestedVersion(null);
                        }
                      }
                    }}
                    debugMeta={msgDebugMap[message.id] ?? (message.role === "assistant" && idx === messages.length - 1 ? streamDebug : undefined)}
                    showDebug={adminMode}
                    timestamp={msgTimestampMap[message.id]}
                    agentName={activeAgent?.name || null}
                    chatConfig={chatConfig}
                    activityEvents={idx === messages.length - 1 && message.role === "assistant" ? liveActivity.events : EMPTY_ACTIVITY_EVENTS}
                    turnStartedAt={idx === messages.length - 1 && message.role === "assistant" ? turnStartedAt : null}
                  />
                  );
                })}
                {isActive && messages[messages.length - 1]?.role === "user" && (
                  // Pending assistant bubble: render the agent's bubble (we know
                  // the agent) with the working pill inside, before the model is
                  // chosen and the real assistant message arrives. Styled to match
                  // a real assistant bubble so the handoff is seamless.
                  <article className="group/msg max-w-3xl rounded-2xl border px-4 py-3" style={{ background: "var(--fg-assistant-bg)", borderColor: "var(--fg-assistant-border)" }}>
                    <div className="mb-1.5 flex items-baseline gap-2">
                      <span className="text-xs uppercase tracking-[0.14em]" style={{ color: "var(--fg-text-muted)" }}>{activeAgent?.name || branding.assistantLabel}</span>
                    </div>
                    <div className="leading-7" style={{ color: "var(--fg-text)", fontSize: "var(--fg-chat-font-size)", fontFamily: "var(--fg-chat-font)" }}>
                      <ChatActivity
                        parts={[]}
                        events={liveActivity.events}
                        metadata={null}
                        isStreaming
                        startedAt={turnStartedAt}
                        config={chatConfig}
                      />
                    </div>
                  </article>
                )}
                {/* Queued messages — ghost user bubbles waiting to send after the
                    current response settles (Cmd/Ctrl+Enter). On interrupt they
                    collapse back into the composer instead of auto-firing. */}
                {queued.map((q, i) => (
                  <article key={`q-${i}`} className="group/msg ml-auto max-w-3xl rounded-2xl border border-dashed px-4 py-3" style={{ background: "var(--fg-user-bg)", borderColor: "var(--fg-user-border)", opacity: 0.55 }}>
                    <div className="mb-1.5 flex items-baseline gap-2">
                      <span className="text-xs uppercase tracking-[0.14em]" style={{ color: "var(--fg-user-label)" }}>You</span>
                      <span className="text-[10px] uppercase tracking-widest" style={{ color: "var(--fg-text-dim)" }}>queued</span>
                      <button className="ml-auto text-sm leading-none hover:opacity-70" onClick={() => setQueued((prev) => prev.filter((_, j) => j !== i))} style={{ color: "var(--fg-text-dim)" }} type="button" title="Remove from queue">×</button>
                    </div>
                    <CollapsibleUserText key={q} className="leading-7" style={{ color: "var(--fg-text)", fontSize: "var(--fg-chat-font-size)", fontFamily: "var(--fg-chat-font)" }} text={q} />
                  </article>
                ))}
                {connectionNotice ? (
                  <div className="max-w-3xl rounded-2xl border px-4 py-3 text-sm" style={{ background: "var(--fg-elevated)", borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }} role="status">
                    {connectionNotice === "reconnecting"
                      ? "Connection lost. The response keeps running on the server and will catch up when you're back online."
                      : "Your last message didn't reach the server. Send it again."}
                  </div>
                ) : chatError && <div className="max-w-3xl rounded-2xl border px-4 py-3 text-sm" style={{ background: "var(--fg-error-bg)", borderColor: "var(--fg-error-border)", color: "var(--fg-error-text)" }}>{chatError.message}</div>}
              </div>
              </WorkspaceFileLinksContext.Provider>
              </JobsProvider>
            )}
          </div>

          {/* Scroll-to-bottom arrow — sits on a gradient scrim that overlaps the
              transcript bottom and fades to transparent upward. pointer-events-none
              on the scrim keeps scrolling working underneath; the button opts back in. */}
          {showScrollArrow && (
            <div
              className="pointer-events-none relative z-10 -mt-12 flex shrink-0 justify-center px-2 pb-2 pt-12"
              style={{ background: "linear-gradient(to top, var(--fg-page-bg) 40%, transparent)" }}
            >
              <button className="pointer-events-auto flex h-9 w-9 items-center justify-center rounded-full border transition hover:opacity-80" onClick={() => scrollToBottom("smooth")} style={{ background: "var(--fg-scroll-bg)", borderColor: "var(--fg-scroll-border)", color: "var(--fg-scroll-text)", boxShadow: "var(--fg-scroll-shadow)" }} title="Scroll to bottom" type="button">{Icons.arrowDown}</button>
            </div>
          )}

          {sessionsOn && sessionHarnesses && messages.length === 0 && !activeSessionHarness && !threadLoading && !activeThreadReadOnly && (runsSession || runError) && (
            <RunInfoBar
              error={runError}
              // Members' workspace list carries "-" in place of the folder they aren't shown.
              folder={runWorkspace?.root_path && runWorkspace.root_path !== "-" ? runWorkspace.root_path : null}
              onResume={canResumeNew ? () => void openResumePicker(false) : undefined}
              label={runsSession ? `${runHarness.label}${runChoice.model ? ` · ${runHarness.models.find((m) => m.id === runChoice.model)?.label ?? runChoice.model}` : ""}` : null}
            />
          )}
          {projectSuggestionBanner}
          {/* A first message whose start a reload cut off, before any session ran. */}
          {sessionsOn && messages.length === 0 && !activeSessionHarness && !activeThreadReadOnly && (
            <div className="mx-auto w-full max-w-3xl px-2 md:px-4">
              <UnsentMessages draftKey={sessionDraftKey(activeThreadId)} onRestore={(t) => updateComposer((cur) => (cur.trim() ? `${cur.replace(/\s+$/, "")}\n\n${t}` : t))} />
            </div>
          )}
          {needsClaudeLogin && runError && messages.length === 0 && !activeSessionHarness && (
            <div className="mx-auto mb-2 w-full max-w-3xl px-2 md:px-4">
              <ClaudeAccountCard
                intro="Claude Code runs on your own Claude subscription (Pro or Max). Connect it once and your message sends."
                onConnected={() => { setRunError(null); setNeedsClaudeLogin(false); void startSessionFromComposer(input); }}
              />
            </div>
          )}
          {/* Composer */}
          {activeThreadReadOnly ? (
            <>
              {inlinePausedVoiceBanner && (
                <div className="shrink-0 px-2 pt-2 md:px-4" style={{ background: "var(--fg-composer-bg)" }}>
                  {inlinePausedVoiceBanner}
                </div>
              )}
              {readOnlyBar}
            </>
          ) : (
          <div className="shrink-0 px-2 py-2 md:px-4 md:py-3" style={{ background: "var(--fg-composer-bg)", paddingBottom: "max(0.5rem, env(safe-area-inset-bottom))" }} onDragOver={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop}>
            {inlinePausedVoiceBanner}
            {!isWorkspaceFullscreen && (
              <VoiceOrbDock agentName={activeAgent?.name ?? (isPreSessionWorkspace ? runHarness.label : undefined)} voice={composerVoice} />
            )}
            <div className="mx-auto max-w-3xl rounded-2xl border p-2 transition-colors md:p-3" style={{ borderColor: dragOver ? "var(--fg-accent)" : "var(--fg-panel-border)", background: dragOver ? "var(--fg-accent-subtle-bg)" : "var(--fg-input-bg)" }}>
              {/* Hidden file input */}
              <input ref={fileInputRef} type="file" multiple className="hidden" onChange={(e) => { if (e.target.files?.length) handleFilesSelected(e.target.files); e.target.value = ""; }} />
              <RecordingBar recorder={screenRecordOn || screenRecorder.state !== "idle" ? screenRecorder : null} />
              {/* Pending file chips */}
              {pendingFiles.length > 0 && (
                <div className="mb-2 flex flex-wrap gap-1.5">
                  {pendingFiles.map((pf) => (
                    <div key={pf.id} className="flex items-center gap-1.5 rounded-lg border px-2 py-1 text-xs" style={{ borderColor: pf.error ? "var(--fg-error-border, #ef444444)" : "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: pf.error ? "var(--fg-error-text, #ef4444)" : "var(--fg-text-muted)" }}>
                      {pf.previewUrl && <img src={pf.previewUrl} alt="" className="h-6 w-6 rounded object-cover" />}
                      {pf.error && <span>✕</span>}
                      {!pf.error && !pf.previewUrl && <span style={{ color: "var(--fg-accent)" }}>📎</span>}
                      <span className="max-w-[150px] truncate">{pf.file.name}</span>
                      <span className="whitespace-nowrap opacity-60">{humanSize(pf.file.size)}</span>
                      {pf.note && !pf.error && <span className="whitespace-nowrap opacity-60">{pf.note}</span>}
                      {pf.error && <span className="max-w-[200px] truncate italic" title={pf.error}>{pf.error}</span>}
                      <button className="ml-0.5 hover:opacity-70" onClick={() => removePendingFile(pf.id)} type="button">×</button>
                    </div>
                  ))}
                </div>
              )}
              {dragOver && (
                <div className="mb-2 flex items-center justify-center rounded-lg border border-dashed py-3 text-xs" style={{ borderColor: "var(--fg-accent)", color: "var(--fg-accent)" }}>
                  Drop files here to attach
                </div>
              )}
              <textarea className="-mt-1 w-full resize-none bg-transparent leading-7 outline-none" onChange={handleInputChange} onKeyDown={handleComposerKeyDown} onPaste={handleComposerPaste} placeholder={justInterrupted ? "What should I do instead?" : activeAgent ? `Message ${activeAgent.name}…` : branding.inputPlaceholder} ref={composerRef} rows={1} style={{ overflow: "hidden", color: "var(--fg-input-text)", fontFamily: "var(--fg-chat-font)", fontSize: "var(--fg-chat-font-size)" }} value={input} />
              <div className="mt-2 flex items-center justify-between gap-2 md:gap-3">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs md:gap-2" style={{ color: "var(--fg-text-muted)" }}>
                  <AttachButton className="-ml-1.5 flex h-11 w-11 items-center justify-center rounded transition hover:opacity-70 [&>svg]:h-5 [&>svg]:w-5 md:-ml-1 md:h-auto md:w-auto md:p-1 md:[&>svg]:h-4 md:[&>svg]:w-4" onAttachFiles={() => fileInputRef.current?.click()} recorder={screenRecordOn ? screenRecorder : null} style={{ color: "var(--fg-text-muted)" }} title="Attach file" />
                  <span title={lastUsedModel ? `Last reply: ${modelName(lastUsedModel)}` : undefined}>{selectedModel === "auto" ? (autoResolvedModel ? `Auto → ${modelName(autoResolvedModel.model)}` : lastUsedModel ? `Auto · last ${modelName(lastUsedModel)}` : "Auto") : modelName(selectedModel)}</span>
                  {canPickModel && selectedModelMeta.reasoning && (() => {
                    const currentLevel = activeThread?.reasoningLevel || selectedModelMeta.reasoning.default;
                    return (
                      <button aria-label={`Reasoning: ${currentLevel}. Click to change`} className="cursor-pointer rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wider transition hover:opacity-70" onClick={() => cycleReasoning(1)} style={{ background: "var(--fg-elevated)", color: "var(--fg-text-dim)" }} title={`Reasoning: ${currentLevel}. Click to change (or type /reasoning ${selectedModelMeta.reasoning.levels.join("|")})`} type="button">
                        Reasoning: {currentLevel}
                      </button>
                    );
                  })()}
                </div>
                <span className="ml-auto flex min-w-0 items-center">
                  <ContextMeter context={chatContext} />
                </span>
                <ComposerActions
                  dictation={dictation}
                  voice={composerVoice}
                  // While a reply streams, Send nudges it, and a nudge carries text only.
                  hasContent={!!input.trim() || (!isActive && pendingFiles.some((f) => !f.error))}
                  onSend={() => (isActive ? handleNudge() : handleSend())}
                  onStop={isActive ? () => handleInterrupt() : undefined}
                  nudge={isActive}
                  sendTitle={isActive ? "Nudge the running response (Enter) · Cmd/Ctrl+Enter to queue for after" : "Send (Enter)"}
                />
              </div>
            </div>
          </div>
          )}
          </>}
        </section>
        {/* ===== RIGHT PANE (dashboard detail or artifact files) ===== */}
        <aside
          aria-hidden={!rightPaneOpen ? true : undefined}
          className={
            isPaneFullscreen
              ? "fixed inset-0 z-[52] flex flex-col overflow-hidden"
              : `flex flex-col overflow-hidden ${isMobile ? "absolute top-0 right-0 z-40 transition-transform" : "relative transition-[width]"}`
          }
          data-workspace-fullscreen={isPaneFullscreen ? WORKSPACE_PANE_FULLSCREEN : undefined}
          inert={!rightPaneOpen ? true : undefined}
          style={
            isPaneFullscreen
              ? S.panel
              : {
                  ...S.panel,
                  ...(isMobile
                    ? {
                        bottom: mobileTabsShown ? `calc(${MOBILE_TABS_HEIGHT}px + env(safe-area-inset-bottom))` : 0,
                        width: mobileRightPaneWidth,
                        transform: rightPaneOpen ? "translateX(0)" : "translateX(100%)",
                      }
                    : { width: rightPaneOpen ? rightPaneWidth : 0, minWidth: 0, maxWidth: "100%" }),
                }
          }
        >
          {/* Drag handle on the left edge (desktop only) */}
          {rightPaneOpen && !isMobile && !isPaneFullscreen && (
            <div
              aria-label="Resize workspace pane"
              aria-orientation="vertical"
              className="absolute left-0 top-0 bottom-0 z-20 w-2"
              onDoubleClick={() => layout.resizeArtifact(ARTIFACT_DEFAULT_W)}
              onMouseDown={onDragStart}
              role="separator"
              style={{ cursor: "col-resize" }}
              title="Drag to resize, double-click to reset"
            />
          )}
          {dashboardDetailOpen ? (
            <AdminDashboardDetail
              dashboardData={dashboardData}
              onClose={() => setDashboardWidgetId(null)}
              onOpenThread={handleOpenDashboardThread}
              onUsagePeriodChange={setDashboardUsagePeriod}
              selectedWidgetId={dashboardWidgetId}
              usagePeriod={dashboardUsagePeriod}
              usageTabRequest={dashboardUsageTab}
            />
          ) : (<>
          {/* Top header — always visible */}
          <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b px-3 md:h-11 md:px-4" style={{ borderColor: "var(--fg-elevated-border)" }}>
            {(() => {
              const workspaceDisplayName =
                activeThread?.workspaceId && activeWorkspaceAvailable && activeWorkspace && activeWorkspace.kind !== "virtual"
                  ? activeWorkspace.name.replace(/\s*-\s*[A-Z][a-z]{2} \d+,?\s*\d+:\d+\s*[AP]M$/, "")
                  : null;
              return (
                <span
                  className="min-w-0 truncate text-xs font-semibold tracking-[0.02em]"
                  style={{ color: "var(--fg-brand-label)" }}
                  title={workspaceDisplayName ? `Workspace: ${workspaceDisplayName}` : "Workspace"}
                >
                  {workspaceDisplayName ?? "Workspace"}
                </span>
              );
            })()}
            <div className="flex shrink-0 items-center gap-1">
              {wsHasPanel && wsViewsOn && !contextEditTarget && !skillEditTarget && (
                <WorkspaceViewMenu
                  layout={wsLayout}
                  onOpen={(id) => handleWsLayoutChange(openView(wsLayout, id, wsStack))}
                  onClose={(id) => handleWsLayoutChange(closeView(wsLayout, id))}
                  stack={wsStack}
                  views={wsViewSpecs}
                />
              )}
              {wsHasPanel && !wsViewsOn && !contextEditTarget && !skillEditTarget && (
                <div aria-label="Workspace view" className="flex rounded border p-0.5" role="group" style={{ borderColor: "var(--fg-elevated-border)" }}>
                  {(decisionsViewOn ? [["decisions", "Decisions"], ["changed", "Changed"], ["all", "All files"]] as const : [["changed", "Changed"], ["all", "All files"]] as const).map(([id, label]) => {
                    const fromChanged = wsView === "changed" || (wsView === "files" && wsFileFrom === "changed");
                    const active = id === "decisions" ? wsView === "decisions" : id === "changed" ? fromChanged : (wsView !== "decisions" && !fromChanged);
                    return (
                      <button
                        key={id}
                        aria-pressed={active}
                        className="whitespace-nowrap rounded-sm px-2 py-0.5 text-[11px] font-medium transition hover:opacity-80"
                        onClick={() => {
                          if (id === "decisions") { setWsView("decisions"); return; }
                          setWsFileFrom(id === "changed" ? "changed" : "all");
                          // All files opens on the tree, never on a file remembered from Changed.
                          if (id === "all") { setWsOpenPath(null); setWsShowTree((n) => n + 1); }
                          setWsView(id === "changed" ? "changed" : wsCanFiles ? "files" : "artifacts");
                        }}
                        style={active ? { background: "var(--fg-accent-subtle-bg)", color: "var(--fg-text)" } : { color: "var(--fg-text-muted)" }}
                        title={id === "decisions" ? "Orchestrator decisions" : id === "changed" ? "Files that changed" : "Every file in this workspace"}
                        type="button"
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              )}
              {!wsHasPanel && !contextEditTarget && !skillEditTarget && (chatHasDecisions || (decisionsViewOn && wsView === "decisions")) && (
                <div aria-label="Chat panel view" className="flex rounded border p-0.5" role="group" style={{ borderColor: "var(--fg-elevated-border)" }}>
                  {([["decisions", "Decisions"], ["artifacts", "Artifacts"]] as const).map(([id, label]) => {
                    const active = id === "decisions" ? wsView === "decisions" : wsView !== "decisions";
                    return (
                      <button
                        key={id}
                        aria-pressed={active}
                        className="whitespace-nowrap rounded-sm px-2 py-0.5 text-[11px] font-medium transition hover:opacity-80"
                        onClick={() => setWsView(id)}
                        style={active ? { background: "var(--fg-accent-subtle-bg)", color: "var(--fg-text)" } : { color: "var(--fg-text-muted)" }}
                        type="button"
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              )}
              {(!canStackViews || contextEditTarget || skillEditTarget) && (
                isPaneFullscreen ? (
                  <button
                    aria-label="Exit full screen"
                    aria-pressed
                    className="flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)] md:h-7"
                    onClick={() => setWsFullscreenView(null)}
                    style={{
                      background: "var(--fg-elevated)",
                      borderColor: "var(--fg-elevated-border)",
                      color: "var(--fg-text)",
                    }}
                    title="Exit full screen (Esc)"
                    type="button"
                  >
                    <WorkspaceFullscreenIcon active />
                    <span>Exit full screen</span>
                    <kbd
                      className="hidden rounded border px-1 py-0.5 font-mono text-[10px] leading-none sm:inline"
                      style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-dim)" }}
                    >
                      Esc
                    </kbd>
                  </button>
                ) : (
                  <button
                    aria-label="Full screen workspace pane"
                    aria-pressed={false}
                    className="flex h-11 w-11 items-center justify-center rounded-lg transition hover:opacity-70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)] md:h-auto md:w-auto md:rounded md:p-1.5"
                    onClick={() => setWsFullscreenView(WORKSPACE_PANE_FULLSCREEN)}
                    style={{ color: "var(--fg-text-muted)" }}
                    title="Full screen"
                    type="button"
                  >
                    <WorkspaceFullscreenIcon active={false} />
                  </button>
                )
              )}
              <button aria-label={(contextEditTarget || skillEditTarget) ? "Close editor" : "Hide workspace pane"} className="flex h-11 w-11 items-center justify-center rounded-lg transition hover:opacity-70 [&>svg]:h-6 [&>svg]:w-6 md:h-auto md:w-auto md:rounded md:p-1.5 md:[&>svg]:h-4 md:[&>svg]:w-4" onClick={() => { setWsFullscreenView(null); if (contextEditTarget) setContextEditTarget(null); else if (skillEditTarget) setSkillEditTarget(null); else layout.toggleArtifact(); }} style={{ color: "var(--fg-text-muted)" }} title={(contextEditTarget || skillEditTarget) ? "Close editor" : "Hide workspace pane"} type="button">{(contextEditTarget || skillEditTarget) ? Icons.close : Icons.panelRight}</button>
            </div>
          </div>
          {/* Context/Skill editor takes over the pane when active */}
          {contextEditTarget ? (
            <ContextFileEditor
              sectionId={contextEditTarget.sectionId}
              sectionName={contextEditTarget.sectionName}
              fileId={contextEditTarget.fileId}
              folderId={contextEditTarget.folderId}
              onClose={() => setContextEditTarget(null)}
              onSave={() => setContextRefresh((n) => n + 1)}
            />
          ) : skillEditTarget ? (
            <SkillEditor
              skillId={skillEditTarget.skillId}
              skillName={skillEditTarget.skillName}
              onClose={() => setSkillEditTarget(null)}
              onSave={() => setSkillsRefresh((n) => n + 1)}
            />
          ) : wsHasPanel && wsViewsOn ? (
            // Wait for the saved layout so the default view doesn't mount and fetch first.
            !wsLayoutStore.loaded ? <div className="flex-1" /> : <WorkspacePanel
              fullscreenView={effectiveFullscreenView}
              layout={wsLayout}
              onFullscreenChange={setWsFullscreenView}
              onLayoutChange={handleWsLayoutChange}
              stack={wsStack}
              views={wsViewSpecs}
            />
          ) : wsHasPanel && wsLegacySpec ? (
            wsLegacySpec.render()
          ) : !wsHasPanel && decisionsViewOn && (wsView === "decisions" || (chatHasDecisions && artifacts.length === 0)) ? (
            renderDecisionsView(true)
          ) : (<>
          {archivedWsInfo && (
            <div className="flex items-center justify-between gap-2 border-b px-4 py-2" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-accent-subtle-bg)" }}>
              <div className="text-xs" style={{ color: "var(--fg-text-muted)" }}>
                Workspace archived{archivedWsInfo.name ? ` (${archivedWsInfo.name.replace(/\s*-\s*[A-Z][a-z]{2} \d+,?\s*\d+:\d+\s*[AP]M$/, "")})` : ""}. Tools, skills, and context from this workspace are unavailable.
              </div>
              {currentUser?.role === "admin" && (
                <button className="shrink-0 rounded border px-2 py-1 text-xs font-medium transition hover:opacity-80" disabled={restoringWorkspace} onClick={() => void handleRestoreWorkspace()} style={{ borderColor: "var(--fg-accent)", color: "var(--fg-accent)" }} type="button">
                  {restoringWorkspace ? "Restoring…" : "Restore"}
                </button>
              )}
            </div>
          )}
          <ArtifactPane
            artifacts={artifacts}
            activeArtifactId={activeArtifactId}
            threadId={activeThreadId}
            isStreaming={isActive}
            onArtifactChange={handleArtifactChange}
            onSelectArtifact={setActiveArtifactId}
            onDeleteArtifact={handleDeleteArtifact}
            readOnly={activeThreadReadOnly}
            attachments={attachments}
            onDeleteAttachment={handleDeleteAttachment}
            pendingDiff={pendingDiff}
            onAcceptDiff={handleAcceptDiff}
            onCancelDiff={handleCancelDiff}
            requestedVersion={requestedVersion}
            onRequestedVersionHandled={() => setRequestedVersion(null)}
            isAdmin={currentUser?.role === "admin"}
            canPublish={currentUser?.canPublishArtifacts ?? (currentUser?.role === "admin")}
            currentUserId={currentUser?.userId}
            agentName={activeAgent ? getAgentLabel(activeAgent.name) : null}
            canLinkPublished={featureEnabled("artifacts.published_links")}
            isFullscreen={isPaneFullscreen}
            onToggleFullscreen={() => toggleWorkspaceFullscreen()}
            visible={layout.artifactOpen && centerView === "chat" && !contextEditTarget && !skillEditTarget}
          />
          </>)}
          </>)}
        </aside>
      </div>
      {showFixedVoicePill && (
        <FloatingVoicePill
          agentName={pinnedVoiceAgentName}
          bottomOffset={mobileTabsShown ? `calc(${MOBILE_TABS_HEIGHT}px + env(safe-area-inset-bottom, 0px) + 0.75rem)` : undefined}
          onReturnToChat={returnToVoiceChat}
          overFullscreen={isWorkspaceFullscreen}
          threadTitle={pinnedVoiceTitle}
          voice={voice}
        />
      )}
    </main>
  );
}

// ─── Thread context menu (sidebar) ───


// ─── Message components ───

function isToolPart(p: UIMessage["parts"][number]): p is UIMessage["parts"][number] & { toolCallId: string; state: string; output?: unknown } { return p.type.startsWith("tool-") || p.type === "dynamic-tool"; }
function getToolName(p: UIMessage["parts"][number]): string { if (p.type === "dynamic-tool" && "toolName" in p) return (p as { toolName: string }).toolName; if (p.type.startsWith("tool-")) return p.type.slice(5); return "tool"; }

const LONG_TEXT_THRESHOLD = 60_000;
const LONG_TEXT_PREVIEW_LENGTH = 20_000;

function MessageTextContent({ text, format }: { text: string; format: "html" | "markdown" }) {
  const [expanded, setExpanded] = useState(false);
  if (text.length <= LONG_TEXT_THRESHOLD) {
    return format === "html" && looksLikeHtmlFragment(text)
      ? <HtmlContent content={text} />
      : <MarkdownContent content={text} />;
  }
  const size = Math.max(1, Math.ceil(text.length / 1024));
  return (
    <div>
      <div className="whitespace-pre-wrap break-words">{expanded ? text : text.slice(0, LONG_TEXT_PREVIEW_LENGTH)}</div>
      <button
        className="mt-2 text-xs hover:opacity-70"
        onClick={() => setExpanded((value) => !value)}
        style={{ color: "var(--fg-accent)" }}
        type="button"
      >
        {expanded ? "Hide full text" : `Show full text (${size} KB)`}
      </button>
    </div>
  );
}

function ToolCallBox({ part, onArtifactClick }: { part: UIMessage["parts"][number] & { toolCallId: string; state: string; output?: unknown }; onArtifactClick?: (path: string, toolCallId: string) => void }) {
  const [show, setShow] = useState(false);
  const name = getToolName(part);
  const done = part.state === "output-available" || part.state === "output-error";
  const has = "output" in part && part.output !== undefined;

  // Render workspace file writes as a clickable inline card
  const out = part.output as Record<string, unknown> | undefined;
  if (WORKSPACE_WRITE_TOOLS.has(name) && (out?.action === "artifact_update" || out?.action === "file_write")) {
    const title = (out.title as string) || "Untitled";
    const path = (out.path as string) || "";
    return (
      <button
        className="flex w-full items-center gap-2 rounded-lg border px-3 py-2 text-left text-xs transition hover:opacity-80"
        onClick={() => onArtifactClick?.(path, part.toolCallId)}
        style={{ background: "var(--fg-tool-bg)", borderColor: "var(--fg-tool-border)", cursor: "pointer" }}
        title={`View this version of ${path}`}
        type="button"
      >
        <span style={{ color: "var(--fg-tool-icon)" }}>{done ? "📄" : "✍️"}</span>
        <span className="font-medium" style={{ color: "var(--fg-text-secondary)" }}>{title}</span>
        <span className="font-mono" style={{ color: "var(--fg-text-dim)" }}>{path}</span>
      </button>
    );
  }

  // Render patch operations as a clickable inline card
  if (WORKSPACE_PATCH_TOOLS.has(name) && (out?.action === "artifact_patch" || out?.action === "file_patch")) {
    const path = (out.path as string) || "";
    const opCount = Array.isArray(out.operations) ? out.operations.length : 0;
    const appliedCount = typeof out.appliedOperations === "number" ? out.appliedOperations : null;
    const skippedCount = typeof out.skippedOperations === "number" ? out.skippedOperations : null;
    const changed = typeof out.contentChanged === "boolean" ? out.contentChanged : null;
    let summary = `${opCount} edit${opCount !== 1 ? "s" : ""}`;
    if (appliedCount !== null && skippedCount !== null) {
      summary = `${appliedCount} applied`;
      if (skippedCount > 0) summary += `, ${skippedCount} skipped`;
      if (changed === false && appliedCount === 0) summary += " (no change)";
    }
    return (
      <button
        className="flex w-full items-center gap-2 rounded-lg border px-3 py-2 text-left text-xs transition hover:opacity-80"
        onClick={() => onArtifactClick?.(path, part.toolCallId)}
        style={{ background: "var(--fg-tool-bg)", borderColor: "var(--fg-tool-border)", cursor: "pointer" }}
        title={`View patched version of ${path}`}
        type="button"
      >
        <span style={{ color: "var(--fg-tool-icon)" }}>{done ? "✏️" : "✍️"}</span>
        <span className="font-medium" style={{ color: "var(--fg-text-secondary)" }}>Patch</span>
        <span className="font-mono" style={{ color: "var(--fg-text-dim)" }}>{path}</span>
        <span style={{ color: "var(--fg-text-muted)" }}>({summary})</span>
      </button>
    );
  }

  return (
    <div className="rounded-lg border px-3 py-2 text-xs" style={{ background: "var(--fg-tool-bg)", borderColor: "var(--fg-tool-border)" }}>
      <div className="flex items-center gap-2">
        <span style={{ color: "var(--fg-tool-icon)" }}>{done ? "\u2713" : "\u21BB"}</span>
        <span className="font-mono" style={{ color: "var(--fg-tool-text)" }}>{name}</span>
        {has && <button className="ml-auto hover:opacity-70" onClick={() => setShow(!show)} style={{ color: "var(--fg-text-muted)" }} type="button">{show ? "hide" : "output"}</button>}
      </div>
      {has && show && <div className="mt-1 max-h-32 overflow-y-auto" style={{ color: "var(--fg-text-muted)" }}><pre className="whitespace-pre-wrap font-mono text-[11px]">{boundedSerialize(part.output, { maxLength: 2000 })}</pre></div>}
    </div>
  );
}

function ToolCallGroup({ toolParts, onArtifactClick }: { toolParts: Array<{ index: number; part: UIMessage["parts"][number] & { toolCallId: string; state: string; output?: unknown } }>; onArtifactClick?: (path: string, toolCallId: string) => void }) {
  const [showAll, setShowAll] = useState(false);
  if (!toolParts.length) return null;
  const latest = toolParts[toolParts.length - 1];
  const hidden = toolParts.length - 1;
  return (
    <div className="my-2 space-y-1">
      {showAll ? (
        <>{toolParts.map(({ index, part }) => <ToolCallBox key={index} part={part} onArtifactClick={onArtifactClick} />)}<button className="px-1 text-xs hover:opacity-70" onClick={() => setShowAll(false)} style={{ color: "var(--fg-text-muted)" }} type="button">collapse</button></>
      ) : (
        <>{hidden > 0 && <button className="flex items-center gap-2 px-1 text-xs hover:opacity-70" onClick={() => setShowAll(true)} style={{ color: "var(--fg-text-muted)" }} type="button"><span className="rounded px-1.5 py-0.5 text-[10px] tabular-nums" style={{ background: "var(--fg-elevated)", color: "var(--fg-text-muted)" }}>{hidden}</span> more tool call{hidden > 1 ? "s" : ""}</button>}<ToolCallBox part={latest.part} onArtifactClick={onArtifactClick} /></>
      )}
    </div>
  );
}

// --- Inline attachment rendering ---
function InlineAttachments({ text, attachments }: { text: string; attachments: Attachment[] }) {
  // Find all [attachment:id] references
  const refs = [...text.matchAll(/\[attachment:(\w+)\]/g)];
  if (refs.length === 0) return null;
  const attMap = new Map(attachments.map((a) => [a.id, a]));
  const found = refs.map((r) => attMap.get(r[1])).filter((a): a is Attachment => !!a);
  if (found.length === 0) return null;

  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {found.map((att) => {
        const isImg = IMAGE_MIME_TYPES.has(att.mime_type);
        if (isImg) {
          return (
            <a key={att.id} href={`/api/attachments/${att.id}`} target="_blank" rel="noopener" className="group/att block">
              <img src={`/api/attachments/${att.id}?thumb=1`} alt={att.original_name} className="max-h-48 max-w-[280px] rounded-lg border object-cover transition group-hover/att:opacity-90" style={{ borderColor: "var(--fg-elevated-border)" }} />
              <div className="mt-1 text-[10px] opacity-60">{att.original_name} · {humanSize(att.size)}</div>
            </a>
          );
        }
        const ext = att.original_name.split(".").pop()?.toUpperCase() || "FILE";
        return (
          <div key={att.id} className="flex items-center gap-2 rounded-lg border px-3 py-2 text-xs" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
            <span className="font-bold uppercase" style={{ color: "var(--fg-text-dim)" }}>{ext}</span>
            <span style={{ color: "var(--fg-text)" }}>{att.original_name}</span>
            <span style={{ color: "var(--fg-text-dim)" }}>{humanSize(att.size)}</span>
          </div>
        );
      })}
    </div>
  );
}

// Clean attachment markers from displayed text
function cleanAttachmentText(text: string): string {
  return text.replace(/\n*📎 Attached files:\n(- .+\n?)+/g, "").trim();
}

function MessageBubble({ message, isStreaming, onRetry, onEdit, isEditing, editText, onEditChange, onEditSubmit, onEditCancel, attachments, onArtifactClick, debugMeta, showDebug, timestamp, agentName, chatConfig, activityEvents, turnStartedAt, userLabel, canReadAloud, isReadingAloud, onToggleReadAloud }: {
  message: UIMessage;
  /** Who wrote the prompts when it isn't the viewer (someone else's chat, read-only). */
  userLabel?: string;
  isStreaming?: boolean;
  onRetry?: () => void;
  onEdit?: () => void;
  onArtifactClick?: (path: string, toolCallId: string) => void;
  debugMeta?: MessageDebugMeta | null;
  showDebug?: boolean;
  isEditing?: boolean;
  editText?: string;
  onEditChange?: (text: string) => void;
  onEditSubmit?: () => void;
  onEditCancel?: () => void;
  attachments?: Attachment[];
  timestamp?: string;
  agentName?: string | null;
  chatConfig?: ChatConfig;
  activityEvents?: ActivityEvent[];
  turnStartedAt?: number | null;
  canReadAloud?: boolean;
  isReadingAloud?: boolean;
  onToggleReadAloud?: (text: string) => void;
}) {
  const branding = useBranding();
  const isUser = message.role === "user";
  const [copied, setCopied] = useState(false);
  const editRef = useRef<HTMLTextAreaElement>(null);
  const textParts: Array<{ index: number; part: UIMessage["parts"][number] }> = [];
  const reasoningParts: Array<{ index: number; part: UIMessage["parts"][number] }> = [];
  const toolParts: Array<{ index: number; part: UIMessage["parts"][number] & { toolCallId: string; state: string; output?: unknown } }> = [];
  for (let i = 0; i < message.parts.length; i++) { const p = message.parts[i]; if (p.type === "text") textParts.push({ index: i, part: p }); else if (p.type === "reasoning" && "reasoning" in p) reasoningParts.push({ index: i, part: p }); else if (isToolPart(p)) toolParts.push({ index: i, part: p as UIMessage["parts"][number] & { toolCallId: string; state: string; output?: unknown } }); }
  const hasText = textParts.some((t) => "text" in t.part && (t.part as { text: string }).text.trim());
  // Response-pass result (verification rewrite / HTML reformat) — when
  // present, it supersedes the streamed text parts (see lib/response-passes.ts).
  const passResultPart = isUser ? undefined : ([...message.parts].reverse().find((p) => p.type === "data-pass-result") as { data?: { text?: string; format?: string; passes?: string[] } } | undefined);
  const passResult = passResultPart?.data?.text
    ? { text: passResultPart.data.text, format: passResultPart.data.format === "html" ? ("html" as const) : ("markdown" as const) }
    : null;
  const hasPassResult = Boolean(passResult);
  const groupedParts = useMemo(() => {
    type Segment = { kind: "text" | "activity"; parts: UIMessage["parts"] };
    const groups: Segment[] = [];
    for (const part of message.parts) {
      const kind: "text" | "activity" | null =
        part.type === "text" ? "text"
        : (part.type === "reasoning" || part.type === "step-start" || isToolPart(part)) ? "activity"
        : null;
      if (!kind) continue;
      if (kind === "text" && hasPassResult) continue;
      if (kind === "text" && !((part as { text?: string }).text || "").trim()) continue;
      const last = groups[groups.length - 1];
      if (last && last.kind === kind) last.parts.push(part);
      else groups.push({ kind, parts: [part] });
    }
    return groups;
  }, [message.parts, hasPassResult]);
  // Verification pass outcome (data-verification): written whenever the
  // pass is enabled — skipped/clean/revised/error — so the debug footer
  // always reports what verification did.
  const verifyInfo = isUser ? undefined : ((message.parts.find((p) => p.type === "data-verification") as { data?: { outcome?: string; issues?: number; blockIssues?: number } } | undefined)?.data);
  // Reply format (data-message-format): stamped at stream start when the
  // agent was instructed to write HTML — text parts render via HtmlContent.
  const htmlFormat = !isUser && message.parts.some((p) => p.type === "data-message-format" && (p as { data?: { format?: string } }).data?.format === "html");
  // Turn-limit diagnostics (data-finish-info): set when the turn ended on a
  // budget — tool-loop step cap or output token limit — not a natural stop.
  const finishInfo = isUser ? undefined : ((message.parts.find((p) => p.type === "data-finish-info") as { data?: { reason?: string; stepCount?: number; maxToolLoops?: number; maxTokens?: number } } | undefined)?.data);
  // Live status while a response pass runs after the text finished streaming
  // ("Verifying this answer…"). The last activity event being a notice means
  // a pass is in flight; the pass-result part arriving clears it.
  const lastActivityEvent = activityEvents && activityEvents.length > 0 ? activityEvents[activityEvents.length - 1] : null;
  const liveNotice = !isUser && isStreaming && !passResult && lastActivityEvent?.kind === "notice" ? lastActivityEvent.text : null;
  const showTyping = !isUser && isStreaming && !hasText;
  // Finished assistant turn that produced no reply text (e.g. a nudge arrived
  // and the model deferred its reply to the next message). Show a placeholder
  // instead of an empty bubble.
  const showNoContent = !isUser && !isStreaming && !hasText;
  // Assistant messages render activity + reply text interleaved in document
  // order (see the IIFE below). User messages keep the plain text path.
  const themed = !isUser;

  useEffect(() => {
    if (isEditing && editRef.current) {
      editRef.current.focus();
      editRef.current.style.height = "auto";
      editRef.current.style.height = editRef.current.scrollHeight + "px";
    }
  }, [isEditing]);

  function handleCopy() {
    const allText = passResult ? passResult.text : textParts.map((tp) => (tp.part as { text: string }).text).join("\n").trim();
    if (!allText) return;
    navigator.clipboard.writeText(allText).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => {
      const textarea = document.createElement("textarea");
      textarea.value = allText;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      document.body.removeChild(textarea);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }
  const style = isUser ? { background: "var(--fg-user-bg)", borderColor: "var(--fg-user-border)" } : { background: "var(--fg-assistant-bg)", borderColor: "var(--fg-assistant-border)" };
  const hasCacheData = !!debugMeta && debugMeta.inputTokens != null && debugMeta.cacheReadTokens != null && debugMeta.inputTokens > 0;
  const cachePct = hasCacheData ? Math.round(((debugMeta?.cacheReadTokens || 0) / (debugMeta?.inputTokens || 1)) * 100) : null;
  const hasTokenData = !!debugMeta && (debugMeta.inputTokens != null || debugMeta.outputTokens != null);

  return (
    <article className={`group/msg rounded-2xl border px-4 py-3 ${isUser ? "ml-auto max-w-3xl" : "max-w-3xl"}`} style={style}>
      <div className="mb-1.5 flex items-baseline gap-2">
        <span className="text-xs uppercase tracking-[0.14em]" style={{ color: isUser ? "var(--fg-user-label)" : "var(--fg-text-muted)" }}>{isUser ? (userLabel || "You") : (agentName || branding.assistantLabel)}</span>
        {timestamp && isUser && <span className="text-xs" style={{ color: "var(--fg-text-dim)" }} title={new Date(timestamp).toLocaleString()}>{formatRelativeTime(timestamp)}</span>}
      </div>
      <div className="leading-7" style={{ color: "var(--fg-text)", fontSize: "var(--fg-chat-font-size)", fontFamily: "var(--fg-chat-font)" }}>
        {themed ? (
          (() => {
            // Walk parts in document order, grouping consecutive text vs.
            // activity (reasoning/tool/step) parts. Each activity run renders
            // where it occurs, so follow-up tools/thinking land *under* the
            // reply that preceded them instead of all piling at the top.
            const groups = groupedParts;
            const lastIdx = groups.length - 1;
            const firstActivity = groups.findIndex((g) => g.kind === "activity");
            const meta = (message as unknown as { metadata?: { resolvedModel?: string; suggestedMode?: string } }).metadata ?? null;
            // No parts yet but still streaming (model thinking before first
            // token): show the working pill inside the bubble rather than an
            // empty bubble.
            if (groups.length === 0 && !passResult) {
              return isStreaming ? (
                <ChatActivity
                  parts={[]}
                  events={activityEvents ?? EMPTY_ACTIVITY_EVENTS}
                  metadata={meta}
                  isStreaming
                  startedAt={turnStartedAt ?? null}
                  config={chatConfig ?? DEFAULT_CHAT_CONFIG}
                  onArtifactClick={onArtifactClick}
                />
              ) : (
                <div className="italic" style={{ color: "var(--fg-text-dim)" }}>(no reply — continued in the next message)</div>
              );
            }
            const segs = groups.map((g, gi) => {
              if (g.kind === "text") {
                return (
                  <div key={`seg-t-${gi}`}>
                    {g.parts.map((p, j) => {
                      const rawText = (p as { text: string }).text;
                      if (!rawText) return null;
                      const hasAttRefs = /\[attachment:\w+\]/.test(rawText);
                      const displayText = hasAttRefs ? cleanAttachmentText(rawText) : rawText;
                      return (
                        <div key={`seg-t-${gi}-${j}`}>
                          {displayText && <MessageTextContent text={displayText} format={htmlFormat ? "html" : "markdown"} />}
                          {hasAttRefs && attachments && <InlineAttachments text={rawText} attachments={attachments} />}
                        </div>
                      );
                    })}
                  </div>
                );
              }
              return (
                <ChatActivity
                  key={`seg-a-${gi}`}
                  parts={g.parts}
                  events={activityEvents ?? EMPTY_ACTIVITY_EVENTS}
                  metadata={meta}
                  isStreaming={!!isStreaming}
                  isTail={gi === lastIdx}
                  showRouting={gi === firstActivity}
                  startedAt={turnStartedAt ?? null}
                  config={chatConfig ?? DEFAULT_CHAT_CONFIG}
                  onArtifactClick={onArtifactClick}
                />
              );
            });
            return (
              <>
                {segs}
                {passResult && <MessageTextContent text={passResult.text} format={passResult.format} />}
                <JobCards parts={message.parts as unknown[]} />
                {liveNotice && (
                  <div
                    className="my-1.5 inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs"
                    style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text-muted)" }}
                  >
                    <span className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent" style={{ color: "var(--fg-accent)" }} />
                    <span>{liveNotice}</span>
                  </div>
                )}
                {showNoContent && (
                  <div className="italic" style={{ color: "var(--fg-text-dim)" }}>(no reply — continued in the next message)</div>
                )}
              </>
            );
          })()
        ) : (
          <>
            {reasoningParts.map(({ index, part }) => <div className="my-2 rounded-lg border px-3 py-2 text-xs italic" key={index} style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text-muted)" }}>{(part as unknown as { reasoning: string }).reasoning}</div>)}
            {toolParts.length > 0 && <ToolCallGroup toolParts={toolParts} onArtifactClick={onArtifactClick} />}
            {showTyping && <div className="flex items-center gap-1.5 py-1"><span className="h-1.5 w-1.5 animate-[pulse_1.4s_ease-in-out_infinite] rounded-full" style={{ background: "var(--fg-accent)" }} /><span className="h-1.5 w-1.5 animate-[pulse_1.4s_ease-in-out_0.2s_infinite] rounded-full" style={{ background: "var(--fg-accent)" }} /><span className="h-1.5 w-1.5 animate-[pulse_1.4s_ease-in-out_0.4s_infinite] rounded-full" style={{ background: "var(--fg-accent)" }} /></div>}
          </>
        )}
        {isUser && isEditing ? (
          <div className="flex flex-col gap-2">
            <textarea
              ref={editRef}
              className="w-full resize-none rounded-lg border bg-transparent px-3 py-2 text-sm outline-none"
              style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)", minHeight: "60px" }}
              value={editText}
              onChange={(e) => { onEditChange?.(e.target.value); e.target.style.height = "auto"; e.target.style.height = e.target.scrollHeight + "px"; }}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); onEditSubmit?.(); } if (e.key === "Escape") { e.preventDefault(); onEditCancel?.(); } }}
            />
            <div className="flex items-center gap-2">
              <button
                className="rounded-lg px-3 py-1.5 text-xs font-medium transition hover:opacity-80"
                onClick={onEditSubmit}
                style={{ background: "var(--fg-accent)", color: "#fff" }}
                type="button"
              >Send</button>
              <button
                className="rounded-lg px-3 py-1.5 text-xs transition hover:opacity-70"
                onClick={onEditCancel}
                style={{ color: "var(--fg-text-muted)" }}
                type="button"
              >Cancel</button>
            </div>
          </div>
        ) : themed ? null : (
          textParts.map(({ index, part }) => {
            const rawText = (part as { text: string }).text;
            if (!rawText) return null;
            const hasAttRefs = /\[attachment:\w+\]/.test(rawText);
            const displayText = hasAttRefs ? cleanAttachmentText(rawText) : rawText;
            return (
              <div key={index}>
                {displayText && (isUser ? <CollapsibleUserText id={`${message.id}:${index}`} text={displayText} /> : <MarkdownContent content={displayText} />)}
                {hasAttRefs && attachments && <InlineAttachments text={rawText} attachments={attachments} />}
              </div>
            );
          })
        )}
      </div>
      {isUser && hasText && !isStreaming && !isEditing && (
        <div className="mt-1.5 flex items-center gap-1 opacity-0 transition-opacity group-hover/msg:opacity-100">
          <button className="rounded p-1 hover:opacity-70" onClick={handleCopy} style={{ color: "var(--fg-text-muted)" }} title={copied ? "Copied!" : "Copy"} type="button">{copied ? Icons.check : Icons.copy}</button>
          {onEdit && <button className="rounded p-1 hover:opacity-70" onClick={onEdit} style={{ color: "var(--fg-text-muted)" }} title="Edit" type="button">{Icons.edit}</button>}
          {onRetry && <button className="rounded p-1 hover:opacity-70" onClick={onRetry} style={{ color: "var(--fg-text-muted)" }} title="Retry" type="button">{Icons.retry}</button>}
        </div>
      )}
      {!isUser && (
        <div className={`mt-1.5 flex items-center gap-1 transition-opacity ${showDebug || isReadingAloud ? "opacity-100" : "opacity-0 group-hover/msg:opacity-100 focus-within:opacity-100"}`}>
          {(hasText || hasPassResult) && !isStreaming && (
            <>
              <button className="rounded p-1 hover:opacity-70 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fg-accent)]" onClick={handleCopy} style={{ color: "var(--fg-text-muted)" }} title={copied ? "Copied!" : "Copy"} type="button">{copied ? Icons.check : Icons.copy}</button>
              {canReadAloud && onToggleReadAloud && (
                <button
                  aria-label={isReadingAloud ? "Stop reading aloud" : "Read aloud"}
                  aria-pressed={Boolean(isReadingAloud)}
                  className={
                    isReadingAloud
                      ? "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium transition hover:opacity-85 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fg-accent)]"
                      : "rounded p-1 transition hover:opacity-70 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fg-accent)]"
                  }
                  data-read-aloud={message.id}
                  data-read-aloud-active={isReadingAloud ? "true" : undefined}
                  onClick={() => {
                    const readableText = passResult
                      ? passResult.text
                      : textParts.map((tp) => (tp.part as { text: string }).text).join("\n").trim();
                    if (readableText) onToggleReadAloud(readableText);
                  }}
                  style={
                    isReadingAloud
                      ? {
                          borderColor: "var(--fg-accent-subtle-border)",
                          background: "var(--fg-accent-subtle)",
                          color: "var(--fg-accent-subtle-text)",
                        }
                      : { color: "var(--fg-text-muted)" }
                  }
                  title={isReadingAloud ? "Stop reading aloud" : "Read aloud"}
                  type="button"
                >
                  {isReadingAloud ? (
                    <>
                      {Icons.stop}
                      <span>Stop</span>
                    </>
                  ) : (
                    Icons.speaker
                  )}
                </button>
              )}
              {onRetry && <button className="rounded p-1 hover:opacity-70 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fg-accent)]" onClick={onRetry} style={{ color: "var(--fg-text-muted)" }} title="Retry" type="button">{Icons.retry}</button>}
            </>
          )}
          {showDebug ? (
            <span className="ml-auto flex items-center gap-1.5 text-[10px] tabular-nums" style={{ color: "var(--fg-text-dim)" }}>
              {debugMeta?.model ? <span>{debugMeta.model}</span> : null}
              {!isStreaming && hasCacheData ? <span style={{ color: "var(--fg-accent)" }}>⚡{cachePct}%</span> : null}
              {!isStreaming && !hasCacheData && debugMeta?.model ? <span>cache n/a</span> : null}
              {!isStreaming && hasTokenData ? (
                <span>{debugMeta?.inputTokens?.toLocaleString() ?? "n/a"}→{debugMeta?.outputTokens?.toLocaleString() ?? "n/a"}</span>
              ) : null}
              {!isStreaming && debugMeta?.contextPressure != null ? (
                <span title={`est ${debugMeta.contextEstimatedTokens?.toLocaleString() ?? "unknown"}${debugMeta.contextPostCompactionTokens != null ? ` → ${debugMeta.contextPostCompactionTokens.toLocaleString()} tokens after compaction` : " tokens"}${debugMeta.contextWindowTokens != null ? ` of a ${Math.round(debugMeta.contextWindowTokens / 1000)}k window` : ""}${debugMeta.contextCompacted ? `; compacted (${debugMeta.contextCompactionTrigger || "automatic"})` : ""}`}>
                  ctx {debugMeta.contextPressure}%{debugMeta.contextWindowTokens != null ? ` · ${Math.round(debugMeta.contextWindowTokens / 1000)}k` : ""}{debugMeta.contextCompacted ? " compacted" : ""}
                </span>
              ) : null}
              {!isStreaming && !hasTokenData && debugMeta?.model ? <span>usage n/a</span> : null}
              {!isStreaming && finishInfo ? (
                <span
                  style={{ color: "#d97706" }}
                  title={finishInfo.reason === "token-limit"
                    ? `Output hit the ${finishInfo.maxTokens?.toLocaleString()} token limit — the reply may be truncated`
                    : `Tool-loop cap reached (${finishInfo.stepCount}/${finishInfo.maxToolLoops} steps) — the model was told to wrap up instead of continuing to investigate`}
                >
                  ⚠ {finishInfo.reason === "token-limit" ? `token limit (${finishInfo.maxTokens?.toLocaleString()})` : `step cap (${finishInfo.stepCount}/${finishInfo.maxToolLoops})`}
                </span>
              ) : null}
              {!isStreaming && verifyInfo ? (
                verifyInfo.outcome === "revised" ? (
                  <span style={{ color: "var(--fg-accent)" }} title={`Verification pass found ${verifyInfo.issues} issue${verifyInfo.issues !== 1 ? "s" : ""} (${verifyInfo.blockIssues} blocking) and revised the reply`}>✓ revised</span>
                ) : verifyInfo.outcome === "clean" ? (
                  <span style={{ color: "var(--fg-accent)" }} title={verifyInfo.issues ? `Reviewed — ${verifyInfo.issues} non-blocking warning${verifyInfo.issues !== 1 ? "s" : ""}, reply unchanged` : "Reviewed — no issues found"}>✓ verified</span>
                ) : verifyInfo.outcome === "skipped" ? (
                  <span title="Classifier found no testable claims — full verification not needed">verify: skipped</span>
                ) : (
                  <span style={{ color: "#d97706" }} title="Verification pass errored — original reply shipped unchanged">verify: error</span>
                )
              ) : null}
              {!isStreaming && htmlFormat ? (
                <span title="Reply was written as HTML (Agent Message Format)">html</span>
              ) : null}
            </span>
          ) : null}
        </div>
      )}
    </article>
  );
}
