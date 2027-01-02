/** Open/collapsed/maximized state for the workspace panel's view stack. */
export type WorkspaceLayout = {
  open: string[];
  collapsed: string[];
  maximized: string | null;
  /** Relative heights of expanded views (flex-grow weights); missing means 1 share. */
  sizes?: Record<string, number>;
};

/** Smallest height a resize leaves an expanded view, in px. */
export const MIN_VIEW_PX = 80;
/** Sentinel fullscreen id for the whole right pane when stacked view cards are not active. */
export const WORKSPACE_PANE_FULLSCREEN = "__pane__";

const LAYOUT_PREFIX = "agents-ws-layout:";
const LAST_LAYOUT_KEY = "agents-ws-layout:last";
const INDEX_KEY = "agents-ws-layout:index";
/** Per-chat layouts kept in this browser; older ones are dropped. */
const MAX_SAVED = 60;
/** Views that start server sessions or are session-local diagnostics; never inherited from "last used". */
const NO_INHERIT = new Set(["terminal", "voice-debug"]);

export type WorkspaceViewTier = "primary" | "overflow";

export type PartitionableWorkspaceView = {
  id: string;
  tier?: WorkspaceViewTier;
  badge?: number;
};

export type WorkspaceViewPartition<T extends PartitionableWorkspaceView> = {
  primary: T[];
  overflow: T[];
  hasOpenOverflow: boolean;
  overflowBadge: number;
};

/** Split workspace views into pinned toolbar icons vs `⋯` overflow menu items, with open/badge rollups. */
export function partitionWorkspaceViews<T extends PartitionableWorkspaceView>(
  views: readonly T[],
  openIds: readonly string[] = [],
): WorkspaceViewPartition<T> {
  const primary: T[] = [];
  const overflow: T[] = [];
  const openSet = new Set(openIds);
  let hasOpenOverflow = false;
  let overflowBadge = 0;
  for (const v of views) {
    if (v.tier === "overflow") {
      overflow.push(v);
      if (openSet.has(v.id)) hasOpenOverflow = true;
      if (typeof v.badge === "number" && Number.isFinite(v.badge) && v.badge > 0) {
        overflowBadge += v.badge;
      }
    } else {
      primary.push(v);
    }
  }
  return { primary, overflow, hasOpenOverflow, overflowBadge };
}

export function readLayout(key: string): WorkspaceLayout | null {
  try {
    const own = localStorage.getItem(LAYOUT_PREFIX + key);
    const raw = own ?? localStorage.getItem(LAST_LAYOUT_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<WorkspaceLayout>;
    if (!Array.isArray(v.open)) return null;
    return {
      open: v.open.filter((x): x is string => typeof x === "string" && (own !== null || !NO_INHERIT.has(x))),
      collapsed: Array.isArray(v.collapsed) ? v.collapsed.filter((x): x is string => typeof x === "string") : [],
      maximized: typeof v.maximized === "string" ? v.maximized : null,
      sizes: cleanSizes(v.sizes),
    };
  } catch {
    return null;
  }
}

export function writeLayout(key: string, layout: WorkspaceLayout) {
  try {
    const raw = JSON.stringify(layout);
    localStorage.setItem(LAYOUT_PREFIX + key, raw);
    localStorage.setItem(LAST_LAYOUT_KEY, raw);
    // Most recent first; layouts for chats past the cap are removed.
    let index: string[] = [];
    try { index = JSON.parse(localStorage.getItem(INDEX_KEY) || "[]"); } catch { index = []; }
    index = [key, ...(Array.isArray(index) ? index.filter((k) => typeof k === "string" && k !== key) : [])];
    for (const old of index.slice(MAX_SAVED)) localStorage.removeItem(LAYOUT_PREFIX + old);
    localStorage.setItem(INDEX_KEY, JSON.stringify(index.slice(0, MAX_SAVED)));
  } catch { /* storage unavailable: layout just won't persist */ }
}

function cleanSizes(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, n] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof n === "number" && Number.isFinite(n) && n > 0) out[k] = n;
  }
  return out;
}

/** Drop views that aren't available; with nothing saved (or in single mode), fall back to the default. */
export function normalizeLayout(layout: WorkspaceLayout | null, available: string[], defaultId: string, stack: boolean): WorkspaceLayout {
  const avail = new Set(available);
  let open = (layout?.open ?? []).filter((id, i, a) => avail.has(id) && a.indexOf(id) === i);
  // Nothing saved shows the default; a stack the user emptied stays empty (the panel lists views to open).
  // Single-view mode always needs one.
  if (open.length === 0 && (!layout || !stack)) open = avail.has(defaultId) ? [defaultId] : available.slice(0, 1);
  if (!stack) open = open.slice(0, 1);
  const collapsed = stack ? (layout?.collapsed ?? []).filter((id) => open.includes(id)) : [];
  const maximized = stack && layout?.maximized && open.includes(layout.maximized) ? layout.maximized : null;
  const sizes = Object.fromEntries(Object.entries(cleanSizes(layout?.sizes)).filter(([id]) => open.includes(id)));
  return { open, collapsed, maximized, sizes };
}

/** Open (or bring forward) a view: expanded, and in single mode the only one. */
export function openView(layout: WorkspaceLayout, id: string, stack: boolean): WorkspaceLayout {
  if (!stack) return { open: [id], collapsed: [], maximized: null, sizes: {} };
  const open = layout.open.includes(id) ? layout.open : [...layout.open, id];
  return {
    ...layout,
    open,
    collapsed: layout.collapsed.filter((c) => c !== id),
    maximized: layout.maximized && layout.maximized !== id ? null : layout.maximized,
  };
}

export function closeView(layout: WorkspaceLayout, id: string): WorkspaceLayout {
  const sizes = { ...layout.sizes };
  delete sizes[id];
  return {
    ...layout,
    sizes,
    open: layout.open.filter((o) => o !== id),
    collapsed: layout.collapsed.filter((c) => c !== id),
    maximized: layout.maximized === id ? null : layout.maximized,
  };
}


/** Move a view to `toIndex` in the open list (index counted before removal). */
export function moveView(layout: WorkspaceLayout, id: string, toIndex: number): WorkspaceLayout {
  const from = layout.open.indexOf(id);
  if (from < 0) return layout;
  const open = layout.open.filter((o) => o !== id);
  const at = Math.max(0, Math.min(open.length, toIndex > from ? toIndex - 1 : toIndex));
  open.splice(at, 0, id);
  return { ...layout, open };
}

/**
 * Resize the boundary between two adjacent expanded views. `heights` are the
 * measured px heights of every expanded view when the drag started; the result
 * stores them as weights, moving `dy` px from `below` to `above` (clamped).
 */
export function resizeViews(layout: WorkspaceLayout, heights: Record<string, number>, above: string, below: string, dy: number): WorkspaceLayout {
  const a = heights[above], b = heights[below];
  if (a === undefined || b === undefined) return layout;
  const total = a + b;
  const nextA = Math.max(MIN_VIEW_PX, Math.min(total - MIN_VIEW_PX, a + dy));
  // Keep saved weights for views that weren't measured (collapsed ones).
  return { ...layout, sizes: { ...layout.sizes, ...heights, [above]: nextA, [below]: total - nextA } };
}

/** Resolve transient fullscreen state against the currently visible pane and open views. */
export function resolveFullscreenView(
  fullscreenView: string | null,
  opts: {
    openIds: readonly string[];
    rightPaneOpen: boolean;
    stack: boolean;
    dashboardDetailOpen?: boolean;
    editorOpen?: boolean;
  },
): string | null {
  if (!fullscreenView || !opts.rightPaneOpen || opts.dashboardDetailOpen) return null;
  if (fullscreenView === WORKSPACE_PANE_FULLSCREEN) return WORKSPACE_PANE_FULLSCREEN;
  if (opts.editorOpen) return null;
  return opts.stack && opts.openIds.includes(fullscreenView) ? fullscreenView : null;
}

const FULLSCREEN_ESCAPE_TERMINAL_SELECTOR = ".agents-terminal, .xterm, [data-workspace-terminal], [aria-label*='terminal' i]";
const FULLSCREEN_ESCAPE_POPOVER_SELECTOR = "[role='dialog'], [role='alertdialog'], [role='menu'], [role='listbox'], [aria-modal='true']";

function elementBlocksFullscreenEscape(el: Element | null): boolean {
  if (!el) return false;
  if (el.closest(FULLSCREEN_ESCAPE_TERMINAL_SELECTOR)) return true;
  if (el.closest("[data-key-capture]")) return true;
  if (el.closest(FULLSCREEN_ESCAPE_POPOVER_SELECTOR)) return true;
  const tag = el.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if ((el as HTMLElement).isContentEditable) return true;
  return false;
}

/** True when Escape belongs to a terminal, input, or open modal/popover instead of exiting fullscreen. */
export function shouldIgnoreFullscreenEscape(
  target: EventTarget | null,
  activeElement: Element | null,
  doc?: Pick<Document, "querySelector"> | null,
): boolean {
  const targetEl = target && typeof (target as Element).closest === "function" ? (target as Element) : null;
  if (elementBlocksFullscreenEscape(targetEl) || elementBlocksFullscreenEscape(activeElement)) {
    return true;
  }
  if (doc?.querySelector(FULLSCREEN_ESCAPE_POPOVER_SELECTOR)) {
    return true;
  }
  return false;
}
