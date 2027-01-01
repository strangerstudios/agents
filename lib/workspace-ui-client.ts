/**
 * Pure client-side helpers for Agent-to-Browser 3rd-column workspace control:
 * - bounded event-ID deduplication (handles direct Live Voice + SSE double delivery)
 * - non-destructive apply-vs-prompt guard (dirty editor, context/skill editors,
 *   non-chat centerView, mobile viewport)
 *
 * Zero DOM/Node imports so unit tests can exercise every branch directly.
 */

import { WORKSPACE_PANE_FULLSCREEN } from "./workspace-layout";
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
  | { kind: "open_file"; path: string; fullscreen?: boolean }
  | { kind: "open_artifact"; path: string; fullscreen?: boolean }
  | { kind: "show_view"; view: WorkspaceUiView; fullscreen?: boolean }
  | { kind: "set_fullscreen"; fullscreen: boolean; view?: WorkspaceUiView };

export type ActiveFullscreenPanelContext = {
  canStackViews: boolean;
  effectiveFullscreenView: string | null;
  openIds: readonly string[];
  collapsedIds: readonly string[];
  maximizedId: string | null;
  wsCanFiles: boolean;
  wsView: string;
  wsDefaultView: string;
  hasOpenFile?: boolean;
  hasActiveArtifact?: boolean;
};

export type FullscreenTargetResolution = {
  fullscreenId: string;
  /** View to open via showWsView when targeting a specific view or recovering from an empty stack. */
  openViewId?: WorkspaceUiView;
};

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

function resolveEligibleUiView(
  view: unknown,
  state: WorkspaceUiClientState,
): { ok: true; view: WorkspaceUiView } | { ok: false; reason: string } {
  if (view === "decisions") {
    if (!state.decisionsViewOn) return { ok: false, reason: "decisions_unavailable" };
    return { ok: true, view: "decisions" };
  }
  if (view === "files") {
    return { ok: true, view: state.wsCanFiles ? "files" : "artifacts" };
  }
  if (view === "artifacts") {
    // When Files access is enabled, the workspace panel renders Files (including artifacts/) rather than a separate Artifacts tab.
    return { ok: true, view: state.wsCanFiles ? "files" : "artifacts" };
  }
  if (view === "changed") {
    return { ok: true, view: "changed" };
  }
  if (view === "browser") {
    if (!state.browserViewOn) return { ok: false, reason: "browser_unavailable" };
    return { ok: true, view: "browser" };
  }
  return { ok: false, reason: "invalid_view" };
}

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
  if (ev.fullscreen !== undefined && typeof ev.fullscreen !== "boolean") {
    return { kind: "ignore", reason: "invalid_fullscreen" };
  }
  const fullscreenPatch = typeof ev.fullscreen === "boolean" ? { fullscreen: ev.fullscreen } : {};

  let target: WorkspaceUiResolvedTarget;
  if (ev.action === "open_file") {
    const cleanPath = typeof ev.path === "string" ? ev.path.trim().replace(/^\/+/, "") : "";
    if (!cleanPath) {
      return { kind: "ignore", reason: "missing_path" };
    }
    if (state.wsCanFiles) {
      target = { kind: "open_file", path: cleanPath, ...fullscreenPatch };
    } else if (cleanPath.startsWith("artifacts/")) {
      target = { kind: "open_artifact", path: cleanPath, ...fullscreenPatch };
    } else {
      return { kind: "ignore", reason: "files_unavailable" };
    }
  } else if (ev.action === "show_view") {
    const resolved = resolveEligibleUiView(ev.view, state);
    if (!resolved.ok) {
      return { kind: "ignore", reason: resolved.reason };
    }
    target = { kind: "show_view", view: resolved.view, ...fullscreenPatch };
  } else if (ev.action === "set_fullscreen") {
    if (typeof ev.fullscreen !== "boolean") {
      return { kind: "ignore", reason: "invalid_fullscreen" };
    }
    let resolvedView: WorkspaceUiView | undefined;
    if (ev.view !== undefined) {
      const resolved = resolveEligibleUiView(ev.view, state);
      if (!resolved.ok) {
        return { kind: "ignore", reason: resolved.reason };
      }
      resolvedView = resolved.view;
    }
    target = {
      kind: "set_fullscreen",
      fullscreen: ev.fullscreen,
      ...(resolvedView ? { view: resolvedView } : {}),
    };
    // Exiting full screen never switches views or discards edits, so apply immediately.
    if (!ev.fullscreen) {
      return { kind: "apply", target };
    }
    if (state.contextEditOpen) return { kind: "prompt", target, reason: "context_edit" };
    if (state.skillEditOpen) return { kind: "prompt", target, reason: "skill_edit" };
    // Entering full screen on the currently active Files editor preserves mounted state; only prompt if switching away.
    if (state.filesEditorDirty && resolvedView && resolvedView !== "files") {
      return { kind: "prompt", target, reason: "files_dirty" };
    }
    if (state.centerView !== "chat") return { kind: "prompt", target, reason: "away_from_chat" };
    if (state.isMobile) return { kind: "prompt", target, reason: "mobile" };
    return { kind: "apply", target };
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

/**
 * Pick the concrete panel ID to enter full-window mode on (and optional view to open first)
 * so remote `set_fullscreen: true` never lands on a blank or closed panel.
 */
export function resolveFullscreenTargetPanel(
  requestedView: WorkspaceUiView | undefined,
  ctx: ActiveFullscreenPanelContext,
): FullscreenTargetResolution {
  if (!ctx.canStackViews) {
    return {
      fullscreenId: WORKSPACE_PANE_FULLSCREEN,
      ...(requestedView ? { openViewId: requestedView } : {}),
    };
  }
  if (requestedView) {
    return { fullscreenId: requestedView, openViewId: requestedView };
  }
  if (
    ctx.effectiveFullscreenView &&
    ctx.effectiveFullscreenView !== WORKSPACE_PANE_FULLSCREEN &&
    ctx.openIds.includes(ctx.effectiveFullscreenView)
  ) {
    return { fullscreenId: ctx.effectiveFullscreenView };
  }
  if (ctx.maximizedId && ctx.openIds.includes(ctx.maximizedId)) {
    return { fullscreenId: ctx.maximizedId };
  }
  const expanded = ctx.openIds.filter((id) => !ctx.collapsedIds.includes(id));
  if (ctx.hasOpenFile && ctx.wsCanFiles && expanded.includes("files")) {
    return { fullscreenId: "files" };
  }
  if (ctx.hasActiveArtifact && !ctx.wsCanFiles && expanded.includes("artifacts")) {
    return { fullscreenId: "artifacts" };
  }
  const mappedWsView =
    ctx.wsView === "files" && !ctx.wsCanFiles
      ? "artifacts"
      : ctx.wsView === "artifacts" && ctx.wsCanFiles
        ? "files"
        : ctx.wsView;
  if (expanded.includes(mappedWsView)) {
    return { fullscreenId: mappedWsView };
  }
  if (expanded.length > 0) {
    return { fullscreenId: expanded[expanded.length - 1] };
  }
  if (ctx.openIds.length > 0) {
    return { fullscreenId: ctx.openIds[ctx.openIds.length - 1] };
  }
  const fallback: WorkspaceUiView = ctx.wsCanFiles ? "files" : "artifacts";
  return { fullscreenId: fallback, openViewId: fallback };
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
    return target.fullscreen
      ? `${actor} wants to show ${target.path} in full screen`
      : `${actor} wants to show ${target.path}`;
  }
  if (target.kind === "set_fullscreen") {
    if (!target.fullscreen) return `${actor} wants to exit full screen`;
    return target.view
      ? `${actor} wants to make ${VIEW_LABELS[target.view]} full screen`
      : `${actor} wants to enter full screen`;
  }
  return target.fullscreen
    ? `${actor} wants to open ${VIEW_LABELS[target.view]} in full screen`
    : `${actor} wants to open ${VIEW_LABELS[target.view]}`;
}

/** Banner copy and primary action label accounting for whether opening discards unsaved edits. */
export function formatWorkspaceUiPromptMeta(
  target: WorkspaceUiResolvedTarget,
  reason: WorkspaceUiGuardReason,
  agentName?: string | null,
): { title: string; warning: string | null; openLabel: string } {
  const destructive = isDestructiveUiGuardReason(reason);
  let openLabel = destructive ? "Discard & Open" : "Open";
  if (!destructive && target.kind === "set_fullscreen") {
    openLabel = target.fullscreen ? "Full screen" : "Exit full screen";
  }
  return {
    title: formatWorkspaceUiPromptLabel(target, agentName),
    warning: destructive ? "Unsaved changes will be lost." : null,
    openLabel,
  };
}
