/**
 * Pure client-side helpers for Agent-to-Browser 3rd-column workspace control:
 * - bounded event-ID deduplication (handles direct Live Voice + SSE double delivery)
 * - non-destructive apply-vs-prompt guard (dirty editor, context/skill editors,
 *   non-chat centerView, mobile viewport)
 *
 * Zero DOM/Node imports so unit tests can exercise every branch directly.
 */

import type { WorkspaceUiActionEvent, WorkspaceUiView } from "./workspace-ui-events";

export const DEFAULT_UI_EVENT_DEDUPE_MAX = 50;

/** Bounded FIFO Set of recently applied workspace UI event IDs. */
export class WorkspaceUiEventDeduper {
  private readonly maxSize: number;
  private readonly seen = new Set<string>();

  constructor(maxSize: number = DEFAULT_UI_EVENT_DEDUPE_MAX) {
    this.maxSize = Math.max(1, maxSize);
  }

  /** Returns true if `id` was already seen; otherwise records it and returns false. */
  seenOrMark(id: string): boolean {
    const key = String(id || "").trim();
    if (!key) return false;
    if (this.seen.has(key)) return true;
    this.seen.add(key);
    while (this.seen.size > this.maxSize) {
      const oldest = this.seen.values().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
    return false;
  }

  get size(): number {
    return this.seen.size;
  }

  clear(): void {
    this.seen.clear();
  }
}

export type WorkspaceUiClientState = {
  activeThreadId: string | null;
  wsHasPanel: boolean;
  wsCanFiles: boolean;
  decisionsViewOn: boolean;
  browserViewOn?: boolean;
  centerView: string;
  contextEditOpen: boolean;
  skillEditOpen: boolean;
  filesEditorDirty: boolean;
  isMobile: boolean;
};

export type WorkspaceUiResolvedTarget =
  | { kind: "open_file"; path: string }
  | { kind: "open_artifact"; path: string }
  | { kind: "show_view"; view: WorkspaceUiView };

export type WorkspaceUiGuardReason =
  | "context_edit"
  | "skill_edit"
  | "files_dirty"
  | "away_from_chat"
  | "mobile";

export type WorkspaceUiDecision =
  | { kind: "ignore"; reason: string }
  | { kind: "apply"; target: WorkspaceUiResolvedTarget }
  | { kind: "prompt"; target: WorkspaceUiResolvedTarget; reason: WorkspaceUiGuardReason };

const VIEW_LABELS: Record<WorkspaceUiView, string> = {
  files: "Files",
  artifacts: "Artifacts",
  changed: "Changed",
  decisions: "Decisions",
  browser: "Browser",
};

/**
 * Decide whether an incoming `WorkspaceUiActionEvent` should be ignored,
 * applied immediately, or offered via a non-destructive confirmation banner.
 */
export function decideWorkspaceUiAction(
  ev: WorkspaceUiActionEvent,
  state: WorkspaceUiClientState,
): WorkspaceUiDecision {
  if (!state.activeThreadId || ev.threadId !== state.activeThreadId) {
    return { kind: "ignore", reason: "other_thread" };
  }
  if (!state.wsHasPanel) {
    return { kind: "ignore", reason: "no_panel" };
  }

  let target: WorkspaceUiResolvedTarget;
  if (ev.action === "open_file") {
    const cleanPath = typeof ev.path === "string" ? ev.path.trim().replace(/^\/+/, "") : "";
    if (!cleanPath) {
      return { kind: "ignore", reason: "missing_path" };
    }
    if (state.wsCanFiles) {
      target = { kind: "open_file", path: cleanPath };
    } else if (cleanPath.startsWith("artifacts/")) {
      target = { kind: "open_artifact", path: cleanPath };
    } else {
      return { kind: "ignore", reason: "files_unavailable" };
    }
  } else if (ev.action === "show_view") {
    if (ev.view === "decisions") {
      if (!state.decisionsViewOn) {
        return { kind: "ignore", reason: "decisions_unavailable" };
      }
      target = { kind: "show_view", view: "decisions" };
    } else if (ev.view === "files") {
      target = { kind: "show_view", view: state.wsCanFiles ? "files" : "artifacts" };
    } else if (ev.view === "artifacts") {
      // When Files access is enabled, the workspace panel renders Files (including artifacts/) rather than a separate Artifacts tab.
      target = { kind: "show_view", view: state.wsCanFiles ? "files" : "artifacts" };
    } else if (ev.view === "changed") {
      target = { kind: "show_view", view: "changed" };
    } else if (ev.view === "browser") {
      if (!state.browserViewOn) {
        return { kind: "ignore", reason: "browser_unavailable" };
      }
      target = { kind: "show_view", view: "browser" };
    } else {
      return { kind: "ignore", reason: "invalid_view" };
    }
  } else {
    return { kind: "ignore", reason: "invalid_action" };
  }

  if (state.contextEditOpen) return { kind: "prompt", target, reason: "context_edit" };
  if (state.skillEditOpen) return { kind: "prompt", target, reason: "skill_edit" };
  if (state.filesEditorDirty) return { kind: "prompt", target, reason: "files_dirty" };
  if (state.centerView !== "chat") return { kind: "prompt", target, reason: "away_from_chat" };
  if (state.isMobile) return { kind: "prompt", target, reason: "mobile" };

  return { kind: "apply", target };
}

/** True when opening the requested file/view immediately would discard unsaved edits in an open editor. */
export function isDestructiveUiGuardReason(reason: WorkspaceUiGuardReason): boolean {
  return reason === "files_dirty" || reason === "context_edit" || reason === "skill_edit";
}

/** Human-readable label for the non-destructive prompt banner. */
export function formatWorkspaceUiPromptLabel(
  target: WorkspaceUiResolvedTarget,
  agentName?: string | null,
): string {
  const actor = (agentName || "").trim() || "Assistant";
  if (target.kind === "open_file" || target.kind === "open_artifact") {
    return `${actor} wants to show ${target.path}`;
  }
  return `${actor} wants to open ${VIEW_LABELS[target.view]}`;
}

/** Banner copy and primary action label accounting for whether opening discards unsaved edits. */
export function formatWorkspaceUiPromptMeta(
  target: WorkspaceUiResolvedTarget,
  reason: WorkspaceUiGuardReason,
  agentName?: string | null,
): { title: string; warning: string | null; openLabel: string } {
  const destructive = isDestructiveUiGuardReason(reason);
  return {
    title: formatWorkspaceUiPromptLabel(target, agentName),
    warning: destructive ? "Unsaved changes will be lost." : null,
    openLabel: destructive ? "Discard & Open" : "Open",
  };
}
