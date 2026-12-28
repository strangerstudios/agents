"use client";
/**
 * FileTree — the shared lazy-loading file tree.
 *
 * One tree for every file-browsing surface (workspace pane, artifact pane,
 * future published-artifact browsing) so behavior stays identical: same
 * icons, same keyboard nav, same refresh semantics, same breadcrumbs.
 *
 * Design notes (informed by hermes-agent's react-arborist wrapper):
 *  - Node model is flat (childrenByPath) with async per-folder loading, the
 *    same shape react-arborist consumes — if a workspace ever needs
 *    virtualization, arborist can drop in behind this API.
 *  - Refresh is NON-destructive: re-fetches every already-loaded folder and
 *    preserves expansion state, so an agent writing files never collapses
 *    the tree under the user.
 *  - `refreshNonce` lets the host bump refreshes when it detects mutations
 *    (tool-call file writes); the header refresh button and clicking the
 *    root label do the same by hand, with a visible spinner.
 */
import { useCallback, useEffect, useRef, useState } from "react";

export type FileTreeEntry = {
  name: string;
  type: "directory" | "file";
  size?: number | null;
  mtime?: number | null;
};

// ─── Icons (self-contained so the tree has no component dependencies) ───

const icons = {
  chevRight: (
    <svg className="h-3 w-3" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
      <path d="M9 5l7 7-7 7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  folder: (
    <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24">
      <path d="M2.25 12.75V12A2.25 2.25 0 014.5 9.75h15A2.25 2.25 0 0121.75 12v.75m-8.69-6.44l-2.12-2.12a1.5 1.5 0 00-1.061-.44H4.5A2.25 2.25 0 002.25 6v12a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9a2.25 2.25 0 00-2.25-2.25h-5.379a1.5 1.5 0 01-1.06-.44z" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  file: (
    <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24">
      <path d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m2.25 0H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  refresh: (
    <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24">
      <path d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  download: (
    <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24">
      <path d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
};

export const fileTreeIcons = icons;

// ─── Breadcrumbs ───

/**
 * Path breadcrumbs for a file viewer. Every ancestor segment (and the root
 * label) navigates back to the tree with that folder revealed — a crumb that
 * does nothing on click is a bug, not a style choice.
 */
export function FilePathBreadcrumbs({
  path,
  onNavigate,
}: {
  path: string;
  /** dirPath === "" means the root. Host should close its viewer and show the tree. */
  onNavigate: (dirPath: string) => void;
}) {
  const parts = path.split("/").filter(Boolean);
  return (
    <nav aria-label="File path" className="flex min-w-0 items-center gap-1 text-xs" style={{ color: "var(--fg-text-muted)" }}>
      <button className="shrink-0 hover:underline" onClick={() => onNavigate("")} style={{ color: "var(--fg-text-muted)" }} type="button">
        Files
      </button>
      {parts.map((part, i) => (
        <span key={i} className="flex min-w-0 items-center gap-1">
          <span style={{ color: "var(--fg-text-dim)" }}>/</span>
          {i === parts.length - 1 ? (
            <span aria-current="page" className="truncate" style={{ color: "var(--fg-text)" }}>{part}</span>
          ) : (
            <button className="truncate hover:underline" onClick={() => onNavigate(parts.slice(0, i + 1).join("/"))} type="button">
              {part}
            </button>
          )}
        </span>
      ))}
    </nav>
  );
}

// ─── Tree ───

type LoadState = FileTreeEntry[] | "loading" | "error";

export function FileTree({
  loadChildren,
  onOpenFile,
  refreshNonce = 0,
  reveal = null,
  rootExtras,
  onRefreshingChange,
  fileActions,
  focus = null,
  filterText = "",
  hideDotfiles = false,
}: {
  loadChildren: (path: string) => Promise<FileTreeEntry[]>;
  onOpenFile: (path: string) => void;
  /** Bump to trigger a non-destructive revalidation of all loaded folders. */
  refreshNonce?: number;
  /** Directory to expand/scroll into view (breadcrumb navigation). Re-triggers on nonce change. */
  reveal?: { path: string; nonce: number } | null;
  /** Rendered above the root level — pinned sections. */
  rootExtras?: React.ReactNode;
  /** Mirrors the internal refreshing state so hosts can spin their header button. */
  onRefreshingChange?: (refreshing: boolean) => void;
  /** Optional hover actions rendered at the end of file rows (e.g. delete). */
  fileActions?: (path: string) => React.ReactNode;
  /**
   * Show only these folders, expanded, under a "Working in" bar (the project
   * folders a chat is changing). `onShowAll` leaves focus for the full tree.
   */
  focus?: { dirs: string[]; onShowAll: () => void } | null;
  /** Case-insensitive substring filter for visible entries. */
  filterText?: string;
  /** Hide entries starting with `.` (dotfiles/dot-folders). */
  hideDotfiles?: boolean;
}) {
  const [childrenByPath, setChildrenByPath] = useState<Record<string, LoadState>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set([""]));
  const [refreshing, setRefreshing] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const loadedRef = useRef<Record<string, LoadState>>({});
  loadedRef.current = childrenByPath;
  // Race guard: only the latest load/revalidate generation may write state.
  const generationRef = useRef(0);

  const loadDir = useCallback(async (path: string) => {
    const generation = generationRef.current;
    setChildrenByPath((prev) => (Array.isArray(prev[path]) ? prev : { ...prev, [path]: "loading" }));
    try {
      const entries = await loadChildren(path);
      if (generationRef.current !== generation) return;
      setChildrenByPath((prev) => ({ ...prev, [path]: entries }));
    } catch {
      if (generationRef.current !== generation) return;
      setChildrenByPath((prev) => ({ ...prev, [path]: "error" }));
    }
  }, [loadChildren]);

  useEffect(() => { loadDir(""); }, [loadDir]);

  /**
   * Non-destructive revalidate: re-fetch every folder that has been loaded,
   * keep expansion, drop cached subtrees whose folder disappeared.
   */
  const revalidate = useCallback(async () => {
    const generation = ++generationRef.current;
    setRefreshing(true);
    onRefreshingChange?.(true);
    const started = Date.now();
    const paths = Object.keys(loadedRef.current).filter((p) => Array.isArray(loadedRef.current[p]));
    if (!paths.length) paths.push("");
    try {
      const results = await Promise.all(paths.map(async (p) => {
        try {
          return [p, await loadChildren(p)] as const;
        } catch {
          return [p, "error"] as const;
        }
      }));
      if (generationRef.current !== generation) return;
      setChildrenByPath(() => {
        const next: Record<string, LoadState> = {};
        for (const [p, entries] of results) next[p] = entries as LoadState;
        return next;
      });
    } finally {
      // Keep the spinner visible long enough to register as feedback.
      const elapsed = Date.now() - started;
      const linger = Math.max(0, 350 - elapsed);
      setTimeout(() => {
        if (generationRef.current === generation) {
          setRefreshing(false);
          onRefreshingChange?.(false);
        }
      }, linger);
    }
  }, [loadChildren, onRefreshingChange]);

  const lastNonceRef = useRef(refreshNonce);
  useEffect(() => {
    if (refreshNonce !== lastNonceRef.current) {
      lastNonceRef.current = refreshNonce;
      void revalidate();
    }
  }, [refreshNonce, revalidate]);

  // Breadcrumb navigation: expand every ancestor of the reveal path, loading as we go.
  useEffect(() => {
    if (!reveal) return;
    let cancelled = false;
    const segments = reveal.path.split("/").filter(Boolean);
    const ancestors = segments.map((_, i) => segments.slice(0, i + 1).join("/"));
    (async () => {
      for (const dir of ["", ...ancestors]) {
        if (cancelled) return;
        if (!Array.isArray(loadedRef.current[dir])) await loadDir(dir);
        setExpanded((prev) => (prev.has(dir) ? prev : new Set(prev).add(dir)));
      }
      // Scroll the revealed folder into view once rendered.
      requestAnimationFrame(() => {
        if (cancelled || !segments.length) return;
        containerRef.current
          ?.querySelector(`[data-ft-path="${CSS.escape(reveal.path)}"]`)
          ?.scrollIntoView({ block: "nearest" });
      });
    })();
    return () => { cancelled = true; };
  }, [reveal, loadDir]);

  // Focus: load and expand each focused folder (not its ancestors: they aren't shown).
  // A JSON key (not a joined string) so no folder name can split into others.
  const focusKey = focus?.dirs.length ? JSON.stringify(focus.dirs) : "";
  useEffect(() => {
    if (!focusKey) return;
    const dirs = JSON.parse(focusKey) as string[];
    let cancelled = false;
    void Promise.all(dirs.map((dir) => Array.isArray(loadedRef.current[dir]) ? undefined : loadDir(dir))).then(() => {
      if (cancelled) return;
      setExpanded((prev) => (dirs.every((d) => prev.has(d)) ? prev : new Set([...prev, ...dirs])));
      containerRef.current?.scrollTo({ top: 0 });
    });
    return () => { cancelled = true; };
  }, [focusKey, loadDir]);

  function toggleFolder(path: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
    if (!Array.isArray(loadedRef.current[path])) void loadDir(path);
  }

  // Roving arrow-key navigation across the visible rows.
  function onKeyDown(e: React.KeyboardEvent) {
    if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(e.key)) return;
    const rows = Array.from(containerRef.current?.querySelectorAll<HTMLButtonElement>("[data-ft-row]") || []);
    const active = document.activeElement as HTMLButtonElement | null;
    const index = active ? rows.indexOf(active) : -1;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = e.key === "ArrowDown" ? Math.min(rows.length - 1, index + 1) : Math.max(0, index - 1);
      rows[next]?.focus();
      return;
    }
    if (!active || index === -1) return;
    const path = active.dataset.ftPath || "";
    const isDir = active.dataset.ftDir === "1";
    if (e.key === "ArrowRight" && isDir) {
      e.preventDefault();
      if (!expanded.has(path)) toggleFolder(path);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (isDir && expanded.has(path)) toggleFolder(path);
      else {
        const parent = path.split("/").slice(0, -1).join("/");
        rows.find((r) => r.dataset.ftPath === parent)?.focus();
      }
    }
  }

  function renderLevel(dirPath: string, depth: number): React.ReactNode {
    const state = childrenByPath[dirPath];
    if (state === "loading" || state === undefined) {
      return (
        <div className="px-2 py-1.5 text-xs" style={{ paddingLeft: `${depth * 16 + 8}px`, color: "var(--fg-text-dim)" }}>
          Loading…
        </div>
      );
    }
    if (state === "error") {
      return (
        <button
          className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition hover:opacity-80"
          onClick={() => void loadDir(dirPath)}
          style={{ paddingLeft: `${depth * 16 + 8}px`, color: "rgb(248, 113, 113)" }}
          type="button"
        >
          Failed to load — retry
        </button>
      );
    }
    const hasMatchingLoadedDescendant = (parentPath: string): boolean => {
      const sub = childrenByPath[parentPath];
      if (!Array.isArray(sub)) return false;
      for (const child of sub) {
        if (hideDotfiles && child.name.startsWith(".")) continue;
        const childFull = parentPath ? `${parentPath}/${child.name}` : child.name;
        if (child.name.toLowerCase().includes(q) || childFull.toLowerCase().includes(q)) return true;
        if (child.type === "directory" && hasMatchingLoadedDescendant(childFull)) return true;
      }
      return false;
    };

    const q = filterText.trim().toLowerCase();
    const entries = state.filter((e) => {
      if (hideDotfiles && e.name.startsWith(".")) return false;
      if (!q) return true;
      if (e.name.toLowerCase().includes(q)) return true;
      // Keep directories whose path or any loaded descendant matches at any depth.
      if (e.type === "directory") {
        const full = dirPath ? `${dirPath}/${e.name}` : e.name;
        if (full.toLowerCase().includes(q) || hasMatchingLoadedDescendant(full)) return true;
      }
      return false;
    });
    if (entries.length === 0) {
      return (
        <div className="px-2 py-1.5 text-xs" style={{ paddingLeft: `${depth * 16 + 8}px`, color: "var(--fg-text-dim)" }}>
          (empty)
        </div>
      );
    }
    return entries.map((e) => {
      const full = dirPath ? `${dirPath}/${e.name}` : e.name;
      if (e.type === "directory") {
        const isExpanded = expanded.has(full);
        const loaded = childrenByPath[full];
        return (
          <div key={full}>
            <button
              aria-expanded={isExpanded}
              aria-selected={false}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs font-medium transition hover:opacity-80"
              data-ft-dir="1"
              data-ft-path={full}
              data-ft-row
              onClick={() => toggleFolder(full)}
              role="treeitem"
              style={{ paddingLeft: `${depth * 16 + 8}px`, color: "var(--fg-text-muted)" }}
              type="button"
            >
              <span
                className="transition-transform"
                style={{ transform: isExpanded ? "rotate(90deg)" : "rotate(0deg)", color: "var(--fg-text-dim)" }}
              >
                {icons.chevRight}
              </span>
              <span style={{ color: "var(--fg-text-dim)" }}>{icons.folder}</span>
              <span className="truncate">{e.name}</span>
              {Array.isArray(loaded) && (
                <span className="ml-auto text-[10px]" style={{ color: "var(--fg-text-dim)" }}>
                  {loaded.length}
                </span>
              )}
            </button>
            {isExpanded && renderLevel(full, depth + 1)}
          </div>
        );
      }
      const actions = fileActions?.(full);
      return (
        <div
          className="group/ftfile flex items-center rounded-lg transition"
          key={full}
        >
          <button
            aria-selected={false}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition hover:opacity-80"
            data-ft-path={full}
            data-ft-row
            onClick={() => onOpenFile(full)}
            role="treeitem"
            style={{ paddingLeft: `${depth * 16 + 8}px`, color: "var(--fg-text)" }}
            type="button"
          >
            <span className="shrink-0" style={{ color: "var(--fg-text-dim)" }}>{icons.file}</span>
            <span className="truncate">{e.name}</span>
          </button>
          {actions && (
            <span className="shrink-0 opacity-0 transition-opacity group-hover/ftfile:opacity-100 group-focus-within/ftfile:opacity-100 [@media(hover:none)]:opacity-70">{actions}</span>
          )}
        </div>
      );
    });
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {focus && focus.dirs.length > 0 && (
        <div className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-[11px]" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-accent-subtle-bg)", color: "var(--fg-accent-subtle-text)" }}>
          <span className="min-w-0 flex-1 truncate">Following this chat&apos;s project{focus.dirs.length > 1 ? "s" : ""}</span>
          <button className="shrink-0 font-medium underline-offset-2 hover:underline" onClick={focus.onShowAll} style={{ color: "var(--fg-text)" }} type="button">Show all files</button>
        </div>
      )}
      <div className="flex-1 overflow-y-auto p-2" onKeyDown={onKeyDown} ref={containerRef} role="tree">
        {focus && focus.dirs.length > 0 ? focus.dirs.map((dir) => {
          const isExpanded = expanded.has(dir);
          const loaded = childrenByPath[dir];
          return (
            <div key={dir}>
              <button
                aria-expanded={isExpanded}
                aria-selected={false}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs font-medium transition hover:opacity-80"
                data-ft-dir="1"
                data-ft-path={dir}
                data-ft-row
                onClick={() => toggleFolder(dir)}
                role="treeitem"
                style={{ color: "var(--fg-text)" }}
                title={dir}
                type="button"
              >
                <span className="transition-transform" style={{ transform: isExpanded ? "rotate(90deg)" : "rotate(0deg)", color: "var(--fg-text-dim)" }}>{icons.chevRight}</span>
                <span style={{ color: "var(--fg-accent)" }}>{icons.folder}</span>
                <span className="truncate">{dir}</span>
                {Array.isArray(loaded) && <span className="ml-auto text-[10px]" style={{ color: "var(--fg-text-dim)" }}>{loaded.length}</span>}
              </button>
              {isExpanded && renderLevel(dir, 1)}
            </div>
          );
        }) : (
          <>
            {rootExtras}
            {renderLevel("", 0)}
          </>
        )}
      </div>
      {refreshing && (
        <div aria-live="polite" className="flex items-center gap-2 border-t px-3 py-1 text-[11px]" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-dim)" }}>
          <span className="ft-spin inline-flex">{icons.refresh}</span>
          Refreshing files…
        </div>
      )}
      <style>{`.ft-spin { animation: ft-rotate 0.8s linear infinite; } @keyframes ft-rotate { to { transform: rotate(360deg); } }`}</style>
    </div>
  );
}

/** Shared per-file download icon link (row or grid tile) used across file browsers. */
export function FileDownloadLink({
  href,
  name,
  variant = "row",
  className = "",
}: {
  href: string;
  name: string;
  variant?: "row" | "tile";
  className?: string;
}) {
  const baseCls = variant === "tile"
    ? "absolute left-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded border opacity-0 transition group-hover/sftile:opacity-100 group-focus-within/sftile:opacity-100 [@media(hover:none)]:opacity-80"
    : "mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded transition hover:bg-[var(--fg-elevated)]";
  const style = variant === "tile"
    ? { background: "var(--fg-panel)", borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }
    : { color: "var(--fg-text-muted)" };
  return (
    <a
      aria-label={`Download ${name}`}
      className={className ? `${baseCls} ${className}` : baseCls}
      download={name}
      href={href}
      onClick={(ev) => ev.stopPropagation()}
      style={style}
      title={`Download ${name}`}
    >
      {icons.download}
    </a>
  );
}
