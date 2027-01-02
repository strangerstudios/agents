"use client";

/**
 * The workspace panel's view stack. Hosts hand it the views available for the
 * current chat; the panel owns which are open, their order, collapse and
 * maximize state, drag to reorder and resize, and the view toggles in the header. With `stack` off it shows one view at
 * a time and the toggles switch between them.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { closeView as closeLayoutView, moveView, openView, partitionWorkspaceViews, readLayout, resizeViews, writeLayout, type WorkspaceLayout, type WorkspaceViewTier } from "@/lib/workspace-layout";

export { WORKSPACE_PANE_FULLSCREEN, closeView, normalizeLayout, openView, partitionWorkspaceViews, resolveFullscreenView, shouldIgnoreFullscreenEscape, type WorkspaceLayout, type WorkspaceViewTier } from "@/lib/workspace-layout";

export type WorkspaceViewSpec = {
  id: string;
  label: string;
  /** Short hint for the View menu. */
  hint?: string;
  /** Toolbar placement: pinned primary icon or inside the `⋯` overflow menu. Defaults to `"primary"`. */
  tier?: WorkspaceViewTier;
  /** Optional attention count badge shown on the view's toolbar toggle. */
  badge?: number;
  /** Optional action buttons rendered in the card header before Maximize/Close. */
  headerActions?: ReactNode;
  render: () => ReactNode;
};

const chevron = (down: boolean) => (
  <svg className="h-3 w-3 transition-transform" fill="none" stroke="currentColor" strokeWidth={2} style={{ transform: down ? "rotate(90deg)" : "none" }} viewBox="0 0 24 24">
    <path d="M9 6l6 6-6 6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
const maximizeIcon = (on: boolean) => (
  <svg className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
    {on
      ? <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" strokeLinecap="round" strokeLinejoin="round" />
      : <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" strokeLinecap="round" strokeLinejoin="round" />}
  </svg>
);
const fullScreenIcon = (on: boolean) => (
  <svg className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
    {on ? (
      <>
        <rect height="16" rx="2" width="18" x="3" y="4" />
        <path d="M10 14l-3 3m0-3v3h3M14 10l3-3m0 3V7h-3" strokeLinecap="round" strokeLinejoin="round" />
      </>
    ) : (
      <>
        <rect height="16" rx="2" width="18" x="3" y="4" />
        <path d="M14 8h3v3m0-3l-4 4M10 16H7v-3m0 3l4-4" strokeLinecap="round" strokeLinejoin="round" />
      </>
    )}
  </svg>
);
const closeIcon = (
  <svg className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
    <path d="M6 18L18 6M6 6l12 12" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const iconBtn = "flex h-6 w-6 items-center justify-center rounded transition hover:opacity-70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)]";

/** Line icons for the built-in views; plugin views fall back to their first letter. */
const VIEW_ICONS: Record<string, string> = {
  decisions: "M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4",
  changed: "M18 21a3 3 0 100-6 3 3 0 000 6zM6 9a3 3 0 100-6 3 3 0 000 6zM13 6h3a2 2 0 012 2v7M11 18H8a2 2 0 01-2-2V9",
  files: "M3 7h6l2 2h10v10H3z",
  artifacts: "M6 3h9l4 4v14H6zM14 3v5h5",
  terminal: "M4 17l6-6-6-6M12 19h8",
  browser: "M12 3a9 9 0 100 18 9 9 0 000-18zM3 12h18M12 3a14 14 0 010 18M12 3a14 14 0 000 18",
  "voice-debug": "M3 12h3l2.5-6 3 12 2.5-8 2 2h5",
};

const moreIcon = (
  <svg aria-hidden className="h-3.5 w-3.5" fill="currentColor" viewBox="0 0 24 24">
    <circle cx="5" cy="12" r="1.75" />
    <circle cx="12" cy="12" r="1.75" />
    <circle cx="19" cy="12" r="1.75" />
  </svg>
);

const checkIcon = (
  <svg aria-hidden className="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth={2.2} viewBox="0 0 24 24">
    <path d="M5 13l4 4L19 7" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

function ViewIcon({ view }: { view: WorkspaceViewSpec }) {
  const d = VIEW_ICONS[view.id];
  if (!d) return <span className="text-[11px] font-semibold leading-none">{view.label.slice(0, 1).toUpperCase()}</span>;
  return (
    <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={1.8} viewBox="0 0 24 24">
      <path d={d} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/**
 * One toggle per primary view in the panel header, plus a `⋯` overflow menu
 * for secondary/plugin views when any exist. With `stack` on a click opens or
 * closes that view; with it off a click switches to it.
 */
export function WorkspaceViewMenu({
  views,
  layout,
  stack,
  onOpen,
  onClose,
}: {
  views: WorkspaceViewSpec[];
  layout: WorkspaceLayout;
  stack: boolean;
  onOpen: (id: string) => void;
  onClose?: (id: string) => void;
}) {
  const { primary, overflow, hasOpenOverflow, overflowBadge } = partitionWorkspaceViews(views, layout.open);
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const closeMenu = useCallback((returnFocus: boolean) => {
    setMenuOpen(false);
    if (returnFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    itemRefs.current[0]?.focus();
    const onDown = (e: PointerEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    // Claim Escape in capture phase before brew-chat-workspace's window Escape handler interrupts the turn.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMenu(true);
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [closeMenu, menuOpen]);

  const effectiveMenuOpen = menuOpen && overflow.length > 0;

  return (
    <div
      aria-label="Views"
      className="flex items-center gap-0.5 rounded-md border p-0.5"
      role="toolbar"
      style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-input-bg, var(--fg-elevated))" }}
    >
      {primary.map((v) => {
        const open = layout.open.includes(v.id);
        const action = !stack ? (open ? `${v.label} (showing)` : `Show ${v.label}`) : open ? `Hide ${v.label}` : `Show ${v.label}`;
        return (
          <button
            key={v.id}
            aria-label={action}
            aria-pressed={open}
            className="relative flex h-10 min-w-10 items-center justify-center rounded transition hover:opacity-80 md:h-6 md:min-w-0 md:w-7"
            onClick={() => { if (open && stack && onClose) onClose(v.id); else if (!open || !stack) onOpen(v.id); }}
            style={open ? { background: "var(--fg-accent-subtle-bg)", color: "var(--fg-accent)" } : { color: "var(--fg-text-muted)" }}
            title={v.hint ? `${v.label}: ${v.hint}` : v.label}
            type="button"
          >
            <ViewIcon view={v} />
            {typeof v.badge === "number" && v.badge > 0 && (
              <span
                className="absolute -right-1 -top-1 flex h-3.5 min-w-[14px] items-center justify-center rounded-full px-1 text-[9px] font-bold leading-none tabular-nums"
                style={{ background: "var(--fg-state-attention)", color: "var(--fg-state-attention-text)" }}
              >
                {v.badge > 9 ? "9+" : v.badge}
              </span>
            )}
          </button>
        );
      })}
      {overflow.length > 0 && (
        <div
          className="relative flex"
          onBlur={(e) => {
            if (menuOpen && !wrapRef.current?.contains(e.relatedTarget as Node | null)) {
              setMenuOpen(false);
            }
          }}
          ref={wrapRef}
        >
          <button
            ref={triggerRef}
            aria-expanded={effectiveMenuOpen}
            aria-haspopup="menu"
            aria-label="More views"
            className="relative flex h-10 min-w-10 items-center justify-center rounded transition hover:opacity-80 md:h-6 md:min-w-0 md:w-7"
            onClick={() => setMenuOpen((o) => !o)}
            style={effectiveMenuOpen || hasOpenOverflow ? { background: "var(--fg-accent-subtle-bg)", color: "var(--fg-accent)" } : { color: "var(--fg-text-muted)" }}
            title="More views"
            type="button"
          >
            {moreIcon}
            {overflowBadge > 0 ? (
              <span
                className="absolute -right-1 -top-1 flex h-3.5 min-w-[14px] items-center justify-center rounded-full px-1 text-[9px] font-bold leading-none tabular-nums"
                style={{ background: "var(--fg-state-attention)", color: "var(--fg-state-attention-text)" }}
              >
                {overflowBadge > 9 ? "9+" : overflowBadge}
              </span>
            ) : hasOpenOverflow ? (
              <span
                aria-hidden
                className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full"
                style={{ background: "var(--fg-accent)" }}
              />
            ) : null}
          </button>
          {effectiveMenuOpen && (
            <div
              aria-label="More views"
              className="absolute right-0 top-full z-40 mt-1 min-w-[14rem] max-w-[18rem] rounded-lg border p-1 shadow-lg"
              onKeyDown={(e) => {
                if (e.key === "Tab") {
                  setMenuOpen(false);
                  return;
                }
                const items = itemRefs.current.slice(0, overflow.length).filter((el): el is HTMLButtonElement => el !== null);
                if (items.length === 0) return;
                const idx = items.indexOf(document.activeElement as HTMLButtonElement);
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  items[(idx + 1) % items.length]?.focus();
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  items[(idx - 1 + items.length) % items.length]?.focus();
                } else if (e.key === "Home") {
                  e.preventDefault();
                  items[0]?.focus();
                } else if (e.key === "End") {
                  e.preventDefault();
                  items[items.length - 1]?.focus();
                }
              }}
              role="menu"
              style={{ background: "var(--fg-elevated)", borderColor: "var(--fg-elevated-border, var(--fg-panel-border))" }}
            >
              {overflow.map((v, i) => {
                const open = layout.open.includes(v.id);
                return (
                  <button
                    key={v.id}
                    ref={(el) => { itemRefs.current[i] = el; }}
                    aria-checked={open}
                    className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition hover:opacity-80 focus:outline-none focus-visible:ring-1"
                    onClick={() => {
                      if (stack) {
                        if (open && onClose) onClose(v.id);
                        else if (!open) onOpen(v.id);
                      } else {
                        onOpen(v.id);
                        closeMenu(true);
                      }
                    }}
                    role={stack ? "menuitemcheckbox" : "menuitemradio"}
                    style={{ color: open ? "var(--fg-accent)" : "var(--fg-text)" }}
                    type="button"
                  >
                    <span className="flex h-4 w-4 shrink-0 items-center justify-center" style={{ color: open ? "var(--fg-accent)" : "var(--fg-text-muted)" }}>
                      <ViewIcon view={v} />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate font-medium">{v.label}</span>
                      {v.hint && (
                        <span className="line-clamp-2 text-[10px] leading-tight" style={{ color: "var(--fg-text-dim)" }}>
                          {v.hint}
                        </span>
                      )}
                    </span>
                    {typeof v.badge === "number" && v.badge > 0 && (
                      <span
                        className="flex h-4 min-w-[16px] shrink-0 items-center justify-center rounded-full px-1 text-[9px] font-bold leading-none tabular-nums"
                        style={{ background: "var(--fg-state-attention)", color: "var(--fg-state-attention-text)" }}
                      >
                        {v.badge > 9 ? "9+" : v.badge}
                      </span>
                    )}
                    <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center" style={{ color: "var(--fg-accent)" }}>
                      {open ? checkIcon : null}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Stored layout for a panel, persisted per `layoutKey` (usually the thread id)
 * in this browser. The raw layout may name views that aren't available; pass
 * it through `normalizeLayout` before rendering. `show` opens a view from
 * outside the panel (a click in the chat, a file opened from Changed).
 */
export function useWorkspaceLayoutStore(layoutKey: string, stack: boolean, defaultId: string) {
  const [stored, setStored] = useState<{ key: string; layout: WorkspaceLayout | null; loaded: boolean }>(() => ({ key: layoutKey, layout: null, loaded: false }));
  // Single-view mode (narrow window) keeps its pick in memory so it can't overwrite the saved stack.
  const [single, setSingle] = useState<{ key: string; id: string } | null>(null);

  // Reading localStorage after mount keeps server and first client render identical.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setStored({ key: layoutKey, layout: readLayout(layoutKey), loaded: true });
  }, [layoutKey]);

  const loaded = stored.key === layoutKey && stored.loaded;
  const raw = stored.key === layoutKey ? stored.layout : null;
  const update = useCallback((next: WorkspaceLayout) => {
    if (!stack) { setSingle({ key: layoutKey, id: next.open[0] ?? defaultId }); return; }
    setStored({ key: layoutKey, layout: next, loaded: true });
    writeLayout(layoutKey, next);
  }, [layoutKey, stack, defaultId]);
  const show = useCallback((id: string) => {
    if (!stack) { setSingle({ key: layoutKey, id }); return; }
    setStored((prev) => {
      // Nothing saved yet means the default view is showing; open beside it.
      const base = (prev.key === layoutKey ? prev.layout : null) ?? { open: [defaultId], collapsed: [], maximized: null };
      const next = openView(base, id, stack);
      writeLayout(layoutKey, next);
      return { key: layoutKey, layout: next, loaded: true };
    });
  }, [layoutKey, stack, defaultId]);
  // What to normalize: the saved stack, or the in-memory single-view pick.
  const current: WorkspaceLayout | null = !stack && single?.key === layoutKey
    ? { open: [single.id], collapsed: [], maximized: null }
    : raw;
  return { raw: current, loaded, update, show };
}

const DRAG_MIME = "application/x-agents-workspace-view";
const RESIZE_STEP_PX = 24;

export function WorkspaceFullscreenIcon({ active }: { active: boolean }) {
  return fullScreenIcon(active);
}

export function WorkspacePanel({
  views,
  layout,
  stack,
  onLayoutChange,
  fullscreenView = null,
  onFullscreenChange,
}: {
  views: WorkspaceViewSpec[];
  layout: WorkspaceLayout;
  stack: boolean;
  onLayoutChange: (layout: WorkspaceLayout) => void;
  fullscreenView?: string | null;
  onFullscreenChange?: (id: string | null) => void;
}) {
  const sectionRefs = useRef(new Map<string, HTMLElement>());
  // Reorder drag: the view being dragged and the insertion index it would drop at.
  const [drag, setDrag] = useState<{ id: string; over: number } | null>(null);
  // Resize drag: the layout as it follows the pointer, committed on release.
  const [live, setLive] = useState<WorkspaceLayout | null>(null);
  const cur = live ?? layout;

  const byId = new Map(views.map((v) => [v.id, v]));
  const open = cur.open.map((id) => byId.get(id)).filter((v): v is WorkspaceViewSpec => !!v);
  const activeFullscreen = fullscreenView && open.some((v) => v.id === fullscreenView) ? fullscreenView : null;

  if (open.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-4 text-center text-xs" style={{ color: "var(--fg-text-dim)" }}>
        Add views from the menu above.
      </div>
    );
  }

  if (!stack) {
    return <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{open[0].render()}</div>;
  }

  // Every open view stays mounted (a terminal would lose its shell); hidden ones get display:none.
  const shown = open;
  const isHidden = (id: string) => !!cur.maximized && cur.maximized !== id && activeFullscreen !== id;
  const isCollapsed = (id: string) => cur.collapsed.includes(id) && cur.maximized !== id && activeFullscreen !== id;
  const canReorder = !cur.maximized && !activeFullscreen && open.length > 1;
  const busy = !!drag || !!live;

  // Views without a stored size get the average share, so a new view isn't a sliver.
  const known = shown.filter((v) => !isHidden(v.id) && !isCollapsed(v.id) && cur.sizes?.[v.id]).map((v) => cur.sizes![v.id]);
  const defaultWeight = known.length ? known.reduce((a, b) => a + b, 0) / known.length : 1;
  const weight = (id: string) => cur.sizes?.[id] ?? defaultWeight;

  const measure = () => {
    const heights: Record<string, number> = {};
    for (const v of shown) {
      const el = sectionRefs.current.get(v.id);
      if (el && !isHidden(v.id) && !isCollapsed(v.id)) heights[v.id] = el.getBoundingClientRect().height;
    }
    return heights;
  };

  const startResize = (above: string, below: string, startY: number) => {
    const heights = measure();
    const base = layout;
    let latest: WorkspaceLayout | null = null;
    const onMove = (e: PointerEvent) => {
      latest = resizeViews(base, heights, above, below, e.clientY - startY);
      setLive(latest);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setLive(null);
      if (latest) onLayoutChange(latest);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const dropAt = (index: number) => {
    if (drag) onLayoutChange(moveView(layout, drag.id, index));
    setDrag(null);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {shown.map((v, idx) => {
        const isFullscreen = activeFullscreen === v.id;
        const collapsed = isCollapsed(v.id);
        const maximized = cur.maximized === v.id;
        const hidden = isHidden(v.id);
        // The divider pairs this view with the next expanded one, even across collapsed headers.
        const next = shown.slice(idx + 1).find((n) => !isCollapsed(n.id) && !isHidden(n.id));
        const resizable = !!next && !hidden && !collapsed && !activeFullscreen;
        const dropBefore = drag && drag.over === idx && drag.id !== v.id && shown[idx - 1]?.id !== drag.id;
        const dropAfter = drag && idx === shown.length - 1 && drag.over === shown.length && drag.id !== v.id;
        return (
          <div key={v.id} className={`flex min-h-0 flex-col ${collapsed ? "shrink-0" : ""}`} style={hidden ? { display: "none" } : collapsed ? undefined : { flex: `${weight(v.id)} 1 0px`, minHeight: 80 }}>
            <section
              ref={(el) => { if (el) sectionRefs.current.set(v.id, el); else sectionRefs.current.delete(v.id); }}
              aria-label={v.label}
              className={
                isFullscreen
                  ? "fixed inset-0 z-[52] flex flex-col overflow-hidden"
                  : "relative flex min-h-0 flex-1 flex-col overflow-hidden border-b"
              }
              data-workspace-fullscreen={isFullscreen ? v.id : undefined}
              onDragOver={(e) => {
                if (!drag) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                const r = e.currentTarget.getBoundingClientRect();
                const over = idx + (e.clientY > r.top + r.height / 2 ? 1 : 0);
                if (over !== drag.over) setDrag({ ...drag, over });
              }}
              onDrop={(e) => { if (!drag) return; e.preventDefault(); dropAt(drag.over); }}
              style={
                isFullscreen
                  ? { background: "var(--fg-panel)", color: "var(--fg-text)" }
                  : { borderColor: "var(--fg-elevated-border)", opacity: drag?.id === v.id ? 0.5 : 1 }
              }
            >
              {dropBefore && <div className="pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5" style={{ background: "var(--fg-accent)" }} />}
              {dropAfter && <div className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-0.5" style={{ background: "var(--fg-accent)" }} />}
              <div
                className={
                  isFullscreen
                    ? "flex h-10 shrink-0 items-center gap-1.5 border-b px-3"
                    : "flex h-8 shrink-0 items-center gap-1 px-2"
                }
                draggable={canReorder}
                onDragEnd={() => setDrag(null)}
                onDragStart={(e) => {
                  e.dataTransfer.setData(DRAG_MIME, v.id);
                  e.dataTransfer.effectAllowed = "move";
                  setDrag({ id: v.id, over: idx });
                }}
                style={{
                  background: "var(--fg-accent-subtle-bg)",
                  borderColor: isFullscreen ? "var(--fg-elevated-border)" : undefined,
                  cursor: canReorder ? "grab" : undefined,
                }}
                title={canReorder ? "Drag to reorder (Alt+↑/↓ from the keyboard)" : undefined}
              >
                <button
                  aria-expanded={!collapsed}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[11px] font-semibold uppercase tracking-[0.12em] transition hover:opacity-80"
                  disabled={maximized || isFullscreen}
                  onClick={() => onLayoutChange({
                    ...layout,
                    collapsed: collapsed ? layout.collapsed.filter((c) => c !== v.id) : [...layout.collapsed, v.id],
                  })}
                  onKeyDown={(e) => {
                    if (!canReorder || !e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
                    e.preventDefault();
                    onLayoutChange(moveView(layout, v.id, e.key === "ArrowUp" ? Math.max(0, idx - 1) : idx + 2));
                  }}
                  style={{ color: "var(--fg-text-muted)" }}
                  title={isFullscreen ? v.label : collapsed ? "Expand" : "Collapse"}
                  type="button"
                >
                  {!isFullscreen && chevron(!collapsed)}
                  <span className="truncate">{v.label}</span>
                </button>
                {v.headerActions && (
                  <div className="flex shrink-0 items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
                    {v.headerActions}
                  </div>
                )}
                {open.length > 1 && !isFullscreen && (
                  <button
                    aria-label={maximized ? `Restore ${v.label}` : `Maximize ${v.label}`}
                    className={iconBtn}
                    onClick={() => onLayoutChange({ ...layout, maximized: maximized ? null : v.id, collapsed: layout.collapsed.filter((c) => c !== v.id) })}
                    style={{ color: "var(--fg-text-muted)" }}
                    title={maximized ? "Restore panel" : "Maximize in column"}
                    type="button"
                  >
                    {maximizeIcon(maximized)}
                  </button>
                )}
                {onFullscreenChange && (
                  isFullscreen ? (
                    <button
                      aria-label={`Exit full screen ${v.label}`}
                      aria-pressed
                      className="flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)]"
                      onClick={() => onFullscreenChange(null)}
                      style={{
                        background: "var(--fg-elevated)",
                        borderColor: "var(--fg-elevated-border)",
                        color: "var(--fg-text)",
                      }}
                      title="Exit full screen (Esc)"
                      type="button"
                    >
                      {fullScreenIcon(true)}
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
                      aria-label={`Full screen ${v.label}`}
                      aria-pressed={false}
                      className={iconBtn}
                      onClick={() => onFullscreenChange(v.id)}
                      style={{ color: "var(--fg-text-muted)" }}
                      title="Full screen"
                      type="button"
                    >
                      {fullScreenIcon(false)}
                    </button>
                  )
                )}
                <button
                  aria-label={`Close ${v.label}`}
                  className={iconBtn}
                  onClick={() => {
                    if (isFullscreen) onFullscreenChange?.(null);
                    onLayoutChange(closeLayoutView(layout, v.id));
                  }}
                  style={{ color: "var(--fg-text-muted)" }}
                  title="Close view"
                  type="button"
                >
                  {closeIcon}
                </button>
              </div>
              {/* Iframes and terminals swallow pointer events; mute them while dragging. */}
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden" style={collapsed ? { display: "none" } : busy ? { pointerEvents: "none" } : undefined}>{v.render()}</div>
            </section>
            {resizable && (
              <div
                aria-label={`Resize ${v.label} and ${next.label}`}
                aria-orientation="horizontal"
                aria-valuemax={100}
                aria-valuemin={0}
                aria-valuenow={Math.round((weight(v.id) / (weight(v.id) + weight(next.id))) * 100)}
                className="relative z-10 -my-0.5 h-1.5 shrink-0 transition-colors hover:bg-[var(--fg-accent)]"
                onKeyDown={(e) => {
                  if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
                  e.preventDefault();
                  onLayoutChange(resizeViews(layout, measure(), v.id, next.id, e.key === "ArrowUp" ? -RESIZE_STEP_PX : RESIZE_STEP_PX));
                }}
                onPointerDown={(e) => { e.preventDefault(); startResize(v.id, next.id, e.clientY); }}
                role="separator"
                style={{ cursor: "row-resize", background: live ? "var(--fg-accent)" : undefined }}
                tabIndex={0}
              />
            )}
          </div>
        );
      })}
      {/* Keeps the resize cursor and pointer capture over iframes while dragging. */}
      {live && <div className="fixed inset-0 z-50" style={{ cursor: "row-resize" }} />}
      {cur.maximized && open.length > 1 && (
        <div className="shrink-0 px-3 py-1.5 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
          {open.length - 1} more {open.length - 1 === 1 ? "view" : "views"} hidden while maximized.
        </div>
      )}
    </div>
  );
}
