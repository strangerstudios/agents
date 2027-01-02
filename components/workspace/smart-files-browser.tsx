"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icons } from "@/components/nav/icons";
import { FileDownloadLink, FilePathBreadcrumbs, fileTreeIcons, type FileTreeEntry } from "@/components/file-tree";
import { FRAME_RELOAD_MESSAGE, publishedViewerSrc } from "@/lib/published-links-core";
import {
  buildSmartTree,
  compressSmartDir,
  filterDiskEntries,
  filterSmartTree,
  findSmartDir,
  type SmartFileStatus,
  type SmartPublishedItem,
  type SmartTreeNode,
} from "@/lib/smart-files-tree";

export const STATUS_BADGE: Record<SmartFileStatus, { letter: string; label: string; color: string; bg: string }> = {
  added: { letter: "A", label: "Added", color: "rgb(74, 222, 128)", bg: "rgba(74, 222, 128, 0.14)" },
  modified: { letter: "M", label: "Modified", color: "rgb(250, 204, 21)", bg: "rgba(250, 204, 21, 0.14)" },
  deleted: { letter: "D", label: "Deleted", color: "rgb(248, 113, 113)", bg: "rgba(248, 113, 113, 0.14)" },
  read: { letter: "R", label: "Read", color: "rgb(96, 165, 250)", bg: "rgba(96, 165, 250, 0.14)" },
};

export const GRID_VIEW_ICONS = {
  list: (
    <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={1.7} viewBox="0 0 24 24">
      <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  grid: (
    <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={1.7} viewBox="0 0 24 24">
      <rect height="7" rx="1" width="7" x="3" y="3" />
      <rect height="7" rx="1" width="7" x="14" y="3" />
      <rect height="7" rx="1" width="7" x="3" y="14" />
      <rect height="7" rx="1" width="7" x="14" y="14" />
    </svg>
  ),
  eyeOff: (
    <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={1.7} viewBox="0 0 24 24">
      <path d="M3 3l18 18M10.6 10.6a2 2 0 002.8 2.8M9.9 4.2A10.5 10.5 0 0121 12c-1 2-2.7 3.7-4.8 4.8M6.5 6.5C4.5 7.8 3 9.7 2 12c1.6 3.5 5 6 10 6 1.5 0 2.9-.3 4.1-.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  folderBig: (
    <svg className="h-7 w-7" fill="none" stroke="currentColor" strokeWidth={1.4} viewBox="0 0 24 24">
      <path d="M2.25 12.75V12A2.25 2.25 0 014.5 9.75h15A2.25 2.25 0 0121.75 12v.75m-8.69-6.44l-2.12-2.12a1.5 1.5 0 00-1.061-.44H4.5A2.25 2.25 0 002.25 6v12a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9a2.25 2.25 0 00-2.25-2.25h-5.379a1.5 1.5 0 01-1.06-.44z" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  fileBig: (
    <svg className="h-7 w-7" fill="none" stroke="currentColor" strokeWidth={1.4} viewBox="0 0 24 24">
      <path d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m2.25 0H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  cubeBig: (
    <svg className="h-7 w-7" fill="none" stroke="currentColor" strokeWidth={1.4} viewBox="0 0 24 24">
      <path d="M4.5 6.75l7.5-3.75 7.5 3.75M4.5 6.75l7.5 3.75m-7.5-3.75v9l7.5 3.75M19.5 6.75l-7.5 3.75m7.5-3.75v9l-7.5 3.75m0-9.75v9.75" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
};

export function StatusPill({ status }: { status: SmartFileStatus }) {
  const s = STATUS_BADGE[status];
  return (
    <span
      aria-label={s.label}
      className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded font-mono text-[10px] font-bold"
      style={{ color: s.color, background: s.bg }}
      title={s.label}
    >
      {s.letter}
    </span>
  );
}

/** Inline published artifact link picker (+ Link button). */
export function LinkPublishedInline({
  threadId,
  linkedCodes,
  onLinked,
}: {
  threadId: string;
  linkedCodes: string[];
  onLinked: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<Array<{ shortCode: string; title: string }>>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const t = setTimeout(() => {
      fetch(`/api/published-artifacts?limit=8${q.trim() ? `&q=${encodeURIComponent(q.trim())}` : ""}`)
        .then((r) => (r.ok ? r.json() : []))
        .then((data: Array<{ shortCode: string; title: string }>) => {
          if (!cancelled) setRows(Array.isArray(data) ? data : []);
        })
        .catch(() => { if (!cancelled) setRows([]); });
    }, 150);
    return () => { cancelled = true; clearTimeout(t); };
  }, [open, q]);

  async function linkCode(code: string) {
    setError(null);
    const res = await fetch(`/api/threads/${encodeURIComponent(threadId)}/published-links`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shortCode: code }),
    });
    if (!res.ok) {
      setError("Couldn't link");
      return;
    }
    setOpen(false);
    setQ("");
    onLinked();
  }

  if (!open) {
    return (
      <button
        className="rounded px-1.5 py-0.5 text-[10px] transition hover:opacity-80"
        onClick={(e) => { e.stopPropagation(); setOpen(true); }}
        style={{ color: "var(--fg-text-dim)" }}
        title="Link a published artifact to this chat"
        type="button"
      >
        + Link
      </button>
    );
  }

  return (
    <div className="mx-2 my-1 rounded-lg border p-2" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-panel)" }}>
      <div className="flex items-center gap-1.5">
        <input
          autoFocus
          className="min-w-0 flex-1 rounded border bg-transparent px-2 py-1 text-xs outline-none"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") setOpen(false);
            if (e.key === "Enter" && q.trim() && /^[a-zA-Z0-9_-]{6,16}$/.test(q.trim())) {
              void linkCode(q.trim());
            }
          }}
          placeholder="Search or paste short code…"
          style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
          value={q}
        />
        <button className="text-[10px] hover:opacity-80" onClick={() => setOpen(false)} style={{ color: "var(--fg-text-dim)" }} type="button">Cancel</button>
      </div>
      {error && <div className="mt-1 text-[10px]" style={{ color: "rgb(248, 113, 113)" }}>{error}</div>}
      <div className="mt-1 max-h-40 overflow-y-auto">
        {rows.length === 0 && <div className="px-2 py-1 text-[10px]" style={{ color: "var(--fg-text-dim)" }}>No matches</div>}
        {rows.map((r) => {
          const already = linkedCodes.includes(r.shortCode);
          return (
            <button
              key={r.shortCode}
              className="flex w-full min-w-0 items-center gap-2 rounded px-2 py-1 text-left text-xs transition hover:opacity-80 disabled:opacity-40"
              disabled={already}
              onClick={() => void linkCode(r.shortCode)}
              style={{ color: "var(--fg-text)" }}
              type="button"
            >
              <span className="truncate">{r.title}</span>
              <span className="ml-auto shrink-0 font-mono text-[10px]" style={{ color: "var(--fg-text-dim)" }}>{already ? "linked" : r.shortCode}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Inline live preview + bundle file explorer for a virtual Published artifact. */
export function PublishedArtifactPreview({
  item,
  threadId,
  readOnly,
  onNavigateRoot,
  onNavigatePublished,
  onChanged,
  isFullscreen = false,
  onToggleFullscreen,
}: {
  item: SmartPublishedItem;
  threadId: string | null | undefined;
  readOnly: boolean;
  onNavigateRoot: () => void;
  onNavigatePublished: () => void;
  onChanged: () => void;
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
}) {
  const [reloadNonce, setReloadNonce] = useState(0);
  const [copied, setCopied] = useState(false);
  const [showBundle, setShowBundle] = useState(false);
  const [bundleFiles, setBundleFiles] = useState<Array<{ path: string; size: number }> | null>(null);
  const [bundleLoading, setBundleLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const frameRef = useRef<HTMLIFrameElement>(null);

  const src = publishedViewerSrc(item.shortCode, `${item.updatedAt}:${reloadNonce}`);
  const absoluteUrl = typeof window === "undefined" ? item.url : `${window.location.origin}${item.url}`;

  function reloadFrame() {
    frameRef.current?.contentWindow?.postMessage({ type: FRAME_RELOAD_MESSAGE }, "*");
    setReloadNonce((n) => n + 1);
  }

  async function copyUrl() {
    try {
      await navigator.clipboard.writeText(absoluteUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard denied */ }
  }

  async function toggleBundle() {
    const next = !showBundle;
    setShowBundle(next);
    if (next && bundleFiles === null && !bundleLoading) {
      setBundleLoading(true);
      try {
        const res = await fetch(`/api/published-artifacts/${encodeURIComponent(item.shortCode)}?files=1`);
        const data = await res.json();
        if (res.ok && Array.isArray(data.files)) setBundleFiles(data.files);
      } catch { /* best-effort */ } finally {
        setBundleLoading(false);
      }
    }
  }

  async function unlink() {
    if (!threadId || busy) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/threads/${encodeURIComponent(threadId)}/published-links?code=${encodeURIComponent(item.shortCode)}`, { method: "DELETE" });
      if (res.ok) {
        onNavigatePublished();
        onChanged();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <div className="border-b px-4 py-2" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <nav aria-label="Published artifact path" className="flex min-w-0 items-center gap-1 text-xs" style={{ color: "var(--fg-text-muted)" }}>
          <button className="shrink-0 hover:underline" onClick={onNavigateRoot} type="button">Files</button>
          <span style={{ color: "var(--fg-text-dim)" }}>/</span>
          <button className="shrink-0 hover:underline" onClick={onNavigatePublished} type="button">Published</button>
          <span style={{ color: "var(--fg-text-dim)" }}>/</span>
          <span aria-current="page" className="truncate font-medium" style={{ color: "var(--fg-text)" }}>{item.title}</span>
        </nav>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 border-b px-3 py-1.5 text-[11px]" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <span className="rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase" style={{ background: "rgba(192, 132, 252, 0.14)", color: "rgb(192, 132, 252)" }}>
          {item.visibility}
        </span>
        <span className="font-mono text-[10px]" style={{ color: "var(--fg-text-dim)" }}>{item.shortCode}</span>
        <div className="ml-auto flex items-center gap-1">
          <button className="rounded border px-2 py-0.5 transition hover:opacity-80" onClick={reloadFrame} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }} title="Reload artifact" type="button">
            Reload
          </button>
          {onToggleFullscreen && (
            <button
              aria-label={isFullscreen ? "Exit full screen" : "Full screen"}
              aria-pressed={isFullscreen}
              className="rounded border px-2 py-0.5 transition hover:opacity-80"
              onClick={onToggleFullscreen}
              style={isFullscreen
                ? { borderColor: "var(--fg-accent)", background: "var(--fg-accent-subtle-bg)", color: "var(--fg-text)" }
                : { borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
              title={isFullscreen ? "Exit full screen (Esc)" : "Full screen"}
              type="button"
            >
              {isFullscreen ? "Exit full screen" : "Full screen"}
            </button>
          )}
          <a className="rounded border px-2 py-0.5 transition hover:opacity-80" href={item.url} rel="noreferrer" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }} target="_blank">
            Open ↗
          </a>
          <button className="rounded border px-2 py-0.5 transition hover:opacity-80" onClick={() => void copyUrl()} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }} type="button">
            {copied ? "Copied" : "Copy"}
          </button>
          <button
            className="rounded border px-2 py-0.5 transition hover:opacity-80"
            onClick={() => void toggleBundle()}
            style={showBundle ? { borderColor: "var(--fg-accent)", background: "var(--fg-accent-subtle-bg)", color: "var(--fg-text)" } : { borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
            type="button"
          >
            Bundle ({item.fileCount})
          </button>
          {item.source === "linked" && !readOnly && threadId && (
            <button className="rounded border px-2 py-0.5 transition hover:opacity-80 disabled:opacity-40" disabled={busy} onClick={() => void unlink()} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-dim)" }} type="button">
              Unlink
            </button>
          )}
        </div>
      </div>

      {showBundle ? (
        <div className="flex-1 overflow-y-auto p-3">
          {bundleLoading ? (
            <div className="text-xs" style={{ color: "var(--fg-text-dim)" }}>Loading bundle files…</div>
          ) : !bundleFiles?.length ? (
            <div className="text-xs" style={{ color: "var(--fg-text-dim)" }}>No files found in bundle.</div>
          ) : (
            <div className="space-y-1">
              {bundleFiles.map((f) => (
                <a
                  key={f.path}
                  className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs transition hover:bg-[var(--fg-accent-subtle-bg)]"
                  href={`/artifacts/${encodeURIComponent(item.shortCode)}/${f.path.split("/").map(encodeURIComponent).join("/")}`}
                  rel="noreferrer"
                  style={{ color: "var(--fg-text)" }}
                  target="_blank"
                >
                  <span style={{ color: "var(--fg-text-dim)" }}>{fileTreeIcons.file}</span>
                  <span className="min-w-0 flex-1 truncate font-mono">{f.path}</span>
                  <span className="shrink-0 text-[10px] tabular-nums" style={{ color: "var(--fg-text-dim)" }}>
                    {f.size < 1024 ? `${f.size} B` : `${Math.round(f.size / 1024)} KB`}
                  </span>
                </a>
              ))}
            </div>
          )}
        </div>
      ) : (
        <iframe
          ref={frameRef}
          className="flex-1 border-0"
          sandbox="allow-scripts allow-popups allow-forms"
          src={src}
          style={{ background: "#fff" }}
          title={item.title}
        />
      )}
    </div>
  );
}

/** Smart pruned tree browser with single-child compression & inline "Show all in folder". */
export function SmartTreeBrowser({
  edited,
  referenced,
  includeRead,
  filterText,
  hideDotfiles,
  published,
  publishedOpen,
  onTogglePublished,
  canLinkPublished,
  readOnly,
  threadId,
  onLinkedChanged,
  onOpenPublished,
  onOpenFile,
  selectedPath,
  loadChildren,
  refreshNonce,
  onShowAllFiles,
  downloadUrlFor,
}: {
  edited: Array<{ path: string; status: SmartFileStatus; at: number }>;
  referenced: Array<{ path: string; status: SmartFileStatus; at: number }>;
  includeRead: boolean;
  filterText: string;
  hideDotfiles: boolean;
  published: SmartPublishedItem[];
  publishedOpen: boolean;
  onTogglePublished: () => void;
  canLinkPublished: boolean;
  readOnly: boolean;
  threadId?: string | null;
  onLinkedChanged: () => void;
  onOpenPublished: (item: SmartPublishedItem) => void;
  onOpenFile: (path: string) => void;
  selectedPath: string | null;
  loadChildren: (path: string) => Promise<FileTreeEntry[]>;
  refreshNonce: number;
  onShowAllFiles: () => void;
  downloadUrlFor?: (path: string) => string;
}) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [showAllDirs, setShowAllDirs] = useState<Set<string>>(new Set());
  const [dirCache, setDirCache] = useState<Record<string, FileTreeEntry[] | "loading" | "error">>({});
  const dirCacheRef = useRef(dirCache);
  useEffect(() => { dirCacheRef.current = dirCache; }, [dirCache]);

  const rawRoot = useMemo(() => buildSmartTree(edited, referenced, includeRead), [edited, referenced, includeRead]);
  const filteredRoot = useMemo(
    () => (filterText.trim() ? filterSmartTree(rawRoot, filterText) : rawRoot),
    [rawRoot, filterText],
  );

  // Auto-expand newly touched top-level/compressed chains once so active files are immediately visible.
  const seenAutoRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const toAdd: string[] = [];
    const walkAuto = (node: SmartTreeNode) => {
      for (const child of node.children) {
        if (child.type === "directory") {
          const { node: compressed } = compressSmartDir(child, showAllDirs);
          if (!seenAutoRef.current.has(compressed.path)) {
            seenAutoRef.current.add(compressed.path);
            toAdd.push(compressed.path);
          }
          walkAuto(compressed);
        }
      }
    };
    walkAuto(rawRoot);
    if (toAdd.length > 0) {
      const t = setTimeout(() => {
        setExpanded((prev) => new Set([...prev, ...toAdd]));
      }, 0);
      return () => clearTimeout(t);
    }
  }, [rawRoot, showAllDirs]);

  const fetchDir = useCallback(async (dirPath: string) => {
    setDirCache((prev) => (Array.isArray(prev[dirPath]) ? prev : { ...prev, [dirPath]: "loading" }));
    try {
      const entries = await loadChildren(dirPath);
      setDirCache((prev) => ({ ...prev, [dirPath]: entries }));
    } catch {
      setDirCache((prev) => ({ ...prev, [dirPath]: "error" }));
    }
  }, [loadChildren]);

  // Revalidate any expanded full folders when refreshNonce bumps.
  const lastNonceRef = useRef(refreshNonce);
  useEffect(() => {
    if (refreshNonce === lastNonceRef.current) return;
    lastNonceRef.current = refreshNonce;
    const dirs = [...showAllDirs];
    if (!dirs.length) return;
    void Promise.all(dirs.map(async (d) => {
      try {
        const entries = await loadChildren(d);
        setDirCache((prev) => ({ ...prev, [d]: entries }));
      } catch { /* keep old */ }
    }));
  }, [refreshNonce, showAllDirs, loadChildren]);

  function toggleDir(dirPath: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
    if (showAllDirs.has(dirPath) && !Array.isArray(dirCacheRef.current[dirPath])) {
      void fetchDir(dirPath);
    }
  }

  function toggleShowAllInFolder(dirPath: string) {
    setShowAllDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) {
        next.delete(dirPath);
      } else {
        next.add(dirPath);
        if (!Array.isArray(dirCacheRef.current[dirPath])) void fetchDir(dirPath);
      }
      return next;
    });
    setExpanded((prev) => (prev.has(dirPath) ? prev : new Set(prev).add(dirPath)));
  }

  const q = filterText.trim().toLowerCase();
  const filteredPub = published.filter((p) => !q || p.title.toLowerCase().includes(q) || p.shortCode.toLowerCase().includes(q));
  const statusByPath = new Map<string, SmartFileStatus>();
  for (const r of referenced) statusByPath.set(r.path, "read");
  for (const e of edited) statusByPath.set(e.path, e.status);

  function renderFullDiskLevel(dirPath: string, depth: number, smartNode: SmartTreeNode | null): React.ReactNode {
    const cached = dirCache[dirPath];
    if (!cached || cached === "loading") {
      return <div className="px-2 py-1 text-xs" style={{ paddingLeft: `${depth * 14 + 10}px`, color: "var(--fg-text-dim)" }}>Loading…</div>;
    }
    if (cached === "error") {
      return (
        <button className="px-2 py-1 text-xs" onClick={() => void fetchDir(dirPath)} style={{ paddingLeft: `${depth * 14 + 10}px`, color: "rgb(248, 113, 113)" }} type="button">
          Failed to load — retry
        </button>
      );
    }
    const entries = filterDiskEntries(cached, { query: filterText, hideDotfiles });
    const smartByName = new Map((smartNode?.children ?? []).map((c) => [c.name, c]));

    return (
      <>
        {entries.map((entry) => {
          const full = dirPath ? `${dirPath}/${entry.name}` : entry.name;
          const smartChild = smartByName.get(entry.name) ?? null;
          if (entry.type === "directory") {
            const isOpen = expanded.has(full) || (!!q && Array.isArray(dirCache[full]));
            return (
              <div key={full}>
                <button
                  className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-xs font-medium transition hover:bg-[var(--fg-accent-subtle-bg)]"
                  onClick={() => {
                    setExpanded((prev) => {
                      const next = new Set(prev);
                      if (next.has(full)) next.delete(full);
                      else next.add(full);
                      return next;
                    });
                    if (!Array.isArray(dirCacheRef.current[full])) void fetchDir(full);
                  }}
                  style={{ paddingLeft: `${depth * 14 + 8}px`, color: smartChild?.hasEdit ? "var(--fg-text)" : "var(--fg-text-muted)" }}
                  type="button"
                >
                  <span className="transition-transform" style={{ transform: isOpen ? "rotate(90deg)" : "none", color: "var(--fg-text-dim)" }}>
                    {fileTreeIcons.chevRight}
                  </span>
                  <span style={{ color: smartChild?.hasEdit ? "var(--fg-accent)" : "var(--fg-text-dim)" }}>{fileTreeIcons.folder}</span>
                  <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                  {smartChild?.hasEdit && <span className="h-1.5 w-1.5 rounded-full" style={{ background: "rgb(250, 204, 21)" }} />}
                </button>
                {isOpen && renderFullDiskLevel(full, depth + 1, smartChild)}
              </div>
            );
          }

          const st = statusByPath.get(full);
          const isSelected = selectedPath === full;
          const canDownload = !!downloadUrlFor && st !== "deleted";
          return (
            <div
              key={full}
              className="group/sfrow flex items-center rounded-lg transition hover:bg-[var(--fg-accent-subtle-bg)]"
              style={{ background: isSelected ? "var(--fg-elevated)" : undefined }}
            >
              <button
                className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs"
                onClick={() => onOpenFile(full)}
                style={{
                  paddingLeft: `${depth * 14 + 22}px`,
                  color: st ? "var(--fg-text)" : "var(--fg-text-muted)",
                }}
                type="button"
              >
                <span className="shrink-0" style={{ color: "var(--fg-text-dim)" }}>{fileTreeIcons.file}</span>
                <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                {st && <StatusPill status={st} />}
              </button>
              {canDownload && (
                <FileDownloadLink
                  className="opacity-0 group-hover/sfrow:opacity-100 group-focus-within/sfrow:opacity-100 [@media(hover:none)]:opacity-70"
                  href={downloadUrlFor(full)}
                  name={entry.name}
                />
              )}
            </div>
          );
        })}
        {smartNode && (
          <div className="my-1 flex items-center justify-between gap-2 rounded-md border border-dashed px-2.5 py-1 text-[11px]" style={{ marginLeft: `${depth * 14 + 8}px`, borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-dim)" }}>
            <span>Showing all items here</span>
            <button className="font-medium underline underline-offset-2 hover:opacity-80" onClick={() => toggleShowAllInFolder(dirPath)} style={{ color: "var(--fg-text)" }} type="button">
              Modified only
            </button>
          </div>
        )}
      </>
    );
  }

  function renderSmartLevel(dirNode: SmartTreeNode, depth: number): React.ReactNode {
    const isAllHere = !!dirNode.path && showAllDirs.has(dirNode.path);
    if (isAllHere) {
      return renderFullDiskLevel(dirNode.path, depth, dirNode);
    }

    return (
      <>
        {dirNode.children.map((rawChild) => {
          const { node: child, label } = !q && rawChild.type === "directory"
            ? compressSmartDir(rawChild, showAllDirs)
            : { node: rawChild, label: rawChild.name };

          if (child.type === "directory") {
            const isOpen = expanded.has(child.path) || !!q;
            return (
              <div key={child.path}>
                <button
                  className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-xs font-medium transition hover:bg-[var(--fg-accent-subtle-bg)]"
                  onClick={() => toggleDir(child.path)}
                  style={{ paddingLeft: `${depth * 14 + 8}px`, color: child.hasEdit ? "var(--fg-text)" : "var(--fg-text-muted)" }}
                  title={child.path}
                  type="button"
                >
                  <span className="transition-transform" style={{ transform: isOpen ? "rotate(90deg)" : "none", color: "var(--fg-text-dim)" }}>
                    {fileTreeIcons.chevRight}
                  </span>
                  <span style={{ color: child.hasEdit ? "var(--fg-accent)" : "var(--fg-text-dim)" }}>{fileTreeIcons.folder}</span>
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                  <span className="text-[10px] tabular-nums" style={{ color: "var(--fg-text-dim)" }}>{child.children.length}</span>
                </button>
                {isOpen && renderSmartLevel(child, depth + 1)}
              </div>
            );
          }

          const isSelected = selectedPath === child.path;
          const canDownload = !!downloadUrlFor && child.status !== "deleted";
          return (
            <div
              key={child.path}
              className="group/sfrow flex items-center rounded-lg transition hover:bg-[var(--fg-accent-subtle-bg)]"
              style={{ background: isSelected ? "var(--fg-elevated)" : undefined }}
            >
              <button
                className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs"
                onClick={() => onOpenFile(child.path)}
                style={{
                  paddingLeft: `${depth * 14 + 22}px`,
                  color: child.status === "read" ? "var(--fg-text-muted)" : "var(--fg-text)",
                }}
                title={child.path}
                type="button"
              >
                <span className="shrink-0" style={{ color: "var(--fg-text-dim)" }}>{fileTreeIcons.file}</span>
                <span className="min-w-0 flex-1 truncate">{child.name}</span>
                {child.status && <StatusPill status={child.status} />}
              </button>
              {canDownload && (
                <FileDownloadLink
                  className="opacity-0 group-hover/sfrow:opacity-100 group-focus-within/sfrow:opacity-100 [@media(hover:none)]:opacity-70"
                  href={downloadUrlFor(child.path)}
                  name={child.name}
                />
              )}
            </div>
          );
        })}
        {dirNode.path && !q && (
          <div className="my-1 flex items-center justify-between gap-2 rounded-md border border-dashed px-2.5 py-1 text-[11px]" style={{ marginLeft: `${depth * 14 + 8}px`, borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-dim)" }}>
            <span>Modified items only</span>
            <button className="font-medium underline underline-offset-2 hover:opacity-80" onClick={() => toggleShowAllInFolder(dirNode.path)} style={{ color: "var(--fg-text)" }} type="button">
              Show all in folder
            </button>
          </div>
        )}
      </>
    );
  }

  const hasAny = filteredRoot.children.length > 0 || filteredPub.length > 0;

  return (
    <div className="flex-1 overflow-y-auto p-2">
      {(published.length > 0 || (canLinkPublished && !readOnly && threadId)) && (
        <div className="mb-1">
          <div className="flex items-center gap-1 rounded-lg px-2 py-1.5 hover:bg-[var(--fg-accent-subtle-bg)]">
            <button
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs font-medium"
              onClick={onTogglePublished}
              style={{ color: "var(--fg-text)" }}
              type="button"
            >
              <span className="transition-transform" style={{ transform: publishedOpen ? "rotate(90deg)" : "none", color: "var(--fg-text-dim)" }}>
                {fileTreeIcons.chevRight}
              </span>
              <span style={{ color: "rgb(192, 132, 252)" }}>{Icons.artifacts}</span>
              <span className="truncate">Published</span>
              <span className="rounded px-1 py-0.5 text-[9px] font-semibold uppercase tracking-wide" style={{ background: "rgba(192, 132, 252, 0.14)", color: "rgb(192, 132, 252)" }}>
                virtual
              </span>
              <span className="ml-auto text-[10px] tabular-nums" style={{ color: "var(--fg-text-dim)" }}>{filteredPub.length}</span>
            </button>
            {canLinkPublished && !readOnly && threadId && (
              <LinkPublishedInline linkedCodes={published.map((p) => p.shortCode)} onLinked={onLinkedChanged} threadId={threadId} />
            )}
          </div>
          {publishedOpen && (
            <div className="space-y-0.5 pl-4">
              {filteredPub.length === 0 ? (
                <div className="px-3 py-1 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>No published artifacts linked yet</div>
              ) : (
                filteredPub.map((p) => (
                  <button
                    key={p.shortCode}
                    className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition hover:bg-[var(--fg-accent-subtle-bg)]"
                    onClick={() => onOpenPublished(p)}
                    style={{ color: "var(--fg-text)" }}
                    title={`${p.title} (${p.shortCode})`}
                    type="button"
                  >
                    <span className="shrink-0" style={{ color: "rgb(192, 132, 252)" }}>{Icons.artifacts}</span>
                    <span className="min-w-0 flex-1 truncate">{p.title}</span>
                    <span className="shrink-0 font-mono text-[10px]" style={{ color: "var(--fg-text-dim)" }}>{p.shortCode}</span>
                  </button>
                ))
              )}
            </div>
          )}
        </div>
      )}

      {filteredRoot.children.length > 0 ? (
        renderSmartLevel(filteredRoot, 0)
      ) : !hasAny ? (
        <div className="px-4 py-8 text-center">
          <div className="text-xs" style={{ color: "var(--fg-text-muted)" }}>
            {q ? "No active files match this filter." : "No files changed in this chat yet."}
          </div>
          {!q && (
            <button
              className="mt-2 rounded border px-3 py-1 text-xs font-medium transition hover:opacity-80"
              onClick={onShowAllFiles}
              style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
              type="button"
            >
              Browse all files
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** Finder-style Icon (Grid) browser supporting both Active (smart) and All (disk) modes. */
export function FilesGridBrowser({
  smartMode,
  edited,
  referenced,
  includeRead,
  published,
  filterText,
  hideDotfiles,
  gridCwd,
  onNavigate,
  onOpenFile,
  onOpenPublished,
  loadChildren,
  refreshNonce,
  downloadUrlFor,
}: {
  smartMode: boolean;
  edited: Array<{ path: string; status: SmartFileStatus; at: number }>;
  referenced: Array<{ path: string; status: SmartFileStatus; at: number }>;
  includeRead: boolean;
  published: SmartPublishedItem[];
  filterText: string;
  hideDotfiles: boolean;
  gridCwd: string;
  onNavigate: (dirPath: string) => void;
  onOpenFile: (path: string) => void;
  onOpenPublished: (item: SmartPublishedItem) => void;
  loadChildren: (path: string) => Promise<FileTreeEntry[]>;
  refreshNonce: number;
  downloadUrlFor?: (path: string) => string;
}) {
  const [showAllInDir, setShowAllInDir] = useState<Set<string>>(new Set());
  const [diskEntries, setDiskEntries] = useState<Record<string, FileTreeEntry[] | "loading" | "error">>({});

  const useDiskHere = gridCwd !== "__published__" && (!smartMode || showAllInDir.has(gridCwd));

  useEffect(() => {
    if (!useDiskHere) return;
    let cancelled = false;
    const t = setTimeout(() => {
      setDiskEntries((prev) => (Array.isArray(prev[gridCwd]) ? prev : { ...prev, [gridCwd]: "loading" }));
      loadChildren(gridCwd)
        .then((entries) => { if (!cancelled) setDiskEntries((prev) => ({ ...prev, [gridCwd]: entries })); })
        .catch(() => { if (!cancelled) setDiskEntries((prev) => ({ ...prev, [gridCwd]: "error" })); });
    }, 0);
    return () => { cancelled = true; clearTimeout(t); };
  }, [useDiskHere, gridCwd, loadChildren, refreshNonce]);

  const q = filterText.trim().toLowerCase();
  const statusByPath = new Map<string, SmartFileStatus>();
  for (const r of referenced) statusByPath.set(r.path, "read");
  for (const e of edited) statusByPath.set(e.path, e.status);

  const smartRoot = useMemo(() => buildSmartTree(edited, referenced, includeRead), [edited, referenced, includeRead]);
  const smartDir = findSmartDir(smartRoot, gridCwd === "__published__" ? "" : gridCwd);

  function renderGridContent(): React.ReactNode {
    if (gridCwd === "__published__") {
      const items = published.filter((p) => !q || p.title.toLowerCase().includes(q) || p.shortCode.toLowerCase().includes(q));
      if (!items.length) return <div className="p-6 text-center text-xs" style={{ color: "var(--fg-text-dim)" }}>No published artifacts</div>;
      return (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(88px,1fr))] gap-1.5">
          {items.map((p) => (
            <button
              key={p.shortCode}
              className="relative flex flex-col items-center gap-1.5 rounded-lg p-2.5 text-center transition hover:bg-[var(--fg-elevated)]"
              onClick={() => onOpenPublished(p)}
              style={{ color: "var(--fg-text)" }}
              title={p.title}
              type="button"
            >
              <span style={{ color: "rgb(192, 132, 252)" }}>{GRID_VIEW_ICONS.cubeBig}</span>
              <span className="line-clamp-2 w-full break-words text-[11px] leading-tight">{p.title}</span>
            </button>
          ))}
        </div>
      );
    }

    if (useDiskHere) {
      const state = diskEntries[gridCwd];
      if (!state || state === "loading") return <div className="p-4 text-xs" style={{ color: "var(--fg-text-dim)" }}>Loading…</div>;
      if (state === "error") return <div className="p-4 text-xs" style={{ color: "rgb(248, 113, 113)" }}>Failed to load directory</div>;
      const entries = filterDiskEntries(state, { query: filterText, hideDotfiles });
      const showPubTile = gridCwd === "" && published.length > 0 && (!q || "published".includes(q));
      if (!entries.length && !showPubTile) return <div className="p-6 text-center text-xs" style={{ color: "var(--fg-text-dim)" }}>Empty folder</div>;
      return (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(88px,1fr))] gap-1.5">
          {showPubTile && (
            <button
              className="relative flex flex-col items-center gap-1.5 rounded-lg p-2.5 text-center transition hover:bg-[var(--fg-elevated)]"
              onClick={() => onNavigate("__published__")}
              style={{ color: "var(--fg-text)" }}
              type="button"
            >
              <span style={{ color: "rgb(192, 132, 252)" }}>{GRID_VIEW_ICONS.cubeBig}</span>
              <span className="line-clamp-2 w-full break-words text-[11px] leading-tight">Published ({published.length})</span>
            </button>
          )}
          {entries.map((entry) => {
            const full = gridCwd ? `${gridCwd}/${entry.name}` : entry.name;
            const st = statusByPath.get(full);
            if (entry.type === "directory") {
              return (
                <button
                  key={full}
                  className="relative flex flex-col items-center gap-1.5 rounded-lg p-2.5 text-center transition hover:bg-[var(--fg-elevated)]"
                  onClick={() => onNavigate(full)}
                  style={{ color: "var(--fg-text)" }}
                  title={full}
                  type="button"
                >
                  {st && <span className="absolute right-1.5 top-1.5"><StatusPill status={st} /></span>}
                  <span style={{ color: "var(--fg-accent)" }}>
                    {GRID_VIEW_ICONS.folderBig}
                  </span>
                  <span className="line-clamp-2 w-full break-words text-[11px] leading-tight">{entry.name}</span>
                </button>
              );
            }
            const canDownload = !!downloadUrlFor && st !== "deleted";
            return (
              <div key={full} className="group/sftile relative rounded-lg transition hover:bg-[var(--fg-elevated)]">
                <button
                  className="relative flex w-full flex-col items-center gap-1.5 rounded-lg p-2.5 text-center"
                  onClick={() => onOpenFile(full)}
                  style={{ color: "var(--fg-text)" }}
                  title={full}
                  type="button"
                >
                  {st && <span className="absolute right-1.5 top-1.5"><StatusPill status={st} /></span>}
                  <span style={{ color: "var(--fg-text-dim)" }}>
                    {GRID_VIEW_ICONS.fileBig}
                  </span>
                  <span className="line-clamp-2 w-full break-words text-[11px] leading-tight">{entry.name}</span>
                </button>
                {canDownload && <FileDownloadLink href={downloadUrlFor(full)} name={entry.name} variant="tile" />}
              </div>
            );
          })}
        </div>
      );
    }

    // Smart grid at gridCwd
    const node = q && smartDir ? filterSmartTree(smartDir, filterText) : smartDir;
    const children = node?.children ?? [];
    const showPubTile = gridCwd === "" && published.length > 0 && (!q || "published".includes(q));
    if (!children.length && !showPubTile) {
      return <div className="p-6 text-center text-xs" style={{ color: "var(--fg-text-dim)" }}>No active files here</div>;
    }
    return (
      <div className="grid grid-cols-[repeat(auto-fill,minmax(88px,1fr))] gap-1.5">
        {showPubTile && (
          <button
            className="relative flex flex-col items-center gap-1.5 rounded-lg p-2.5 text-center transition hover:bg-[var(--fg-elevated)]"
            onClick={() => onNavigate("__published__")}
            style={{ color: "var(--fg-text)" }}
            type="button"
          >
            <span style={{ color: "rgb(192, 132, 252)" }}>{GRID_VIEW_ICONS.cubeBig}</span>
            <span className="line-clamp-2 w-full break-words text-[11px] leading-tight">Published ({published.length})</span>
          </button>
        )}
        {children.map((raw) => {
          const { node: item, label } = !q && raw.type === "directory"
            ? compressSmartDir(raw, showAllInDir)
            : { node: raw, label: raw.name };
          if (item.type === "directory") {
            return (
              <button
                key={item.path}
                className="relative flex flex-col items-center gap-1.5 rounded-lg p-2.5 text-center transition hover:bg-[var(--fg-elevated)]"
                onClick={() => onNavigate(item.path)}
                style={{ color: "var(--fg-text)" }}
                title={item.path}
                type="button"
              >
                {item.status && <span className="absolute right-1.5 top-1.5"><StatusPill status={item.status} /></span>}
                <span style={{ color: "var(--fg-accent)" }}>
                  {GRID_VIEW_ICONS.folderBig}
                </span>
                <span className="line-clamp-2 w-full break-words text-[11px] leading-tight">{label}</span>
              </button>
            );
          }
          const canDownload = !!downloadUrlFor && item.status !== "deleted";
          return (
            <div key={item.path} className="group/sftile relative rounded-lg transition hover:bg-[var(--fg-elevated)]">
              <button
                className="relative flex w-full flex-col items-center gap-1.5 rounded-lg p-2.5 text-center"
                onClick={() => onOpenFile(item.path)}
                style={{ color: "var(--fg-text)" }}
                title={item.path}
                type="button"
              >
                {item.status && <span className="absolute right-1.5 top-1.5"><StatusPill status={item.status} /></span>}
                <span style={{ color: "var(--fg-text-dim)" }}>
                  {GRID_VIEW_ICONS.fileBig}
                </span>
                <span className="line-clamp-2 w-full break-words text-[11px] leading-tight">{label}</span>
              </button>
              {canDownload && <FileDownloadLink href={downloadUrlFor(item.path)} name={item.name} variant="tile" />}
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {gridCwd !== "" && (
        <div className="border-b px-4 py-1.5" style={{ borderColor: "var(--fg-elevated-border)" }}>
          {gridCwd === "__published__" ? (
            <nav aria-label="File path" className="flex items-center gap-1 text-xs" style={{ color: "var(--fg-text-muted)" }}>
              <button className="hover:underline" onClick={() => onNavigate("")} type="button">Files</button>
              <span style={{ color: "var(--fg-text-dim)" }}>/</span>
              <span className="font-medium" style={{ color: "var(--fg-text)" }}>Published</span>
            </nav>
          ) : (
            <FilePathBreadcrumbs onNavigate={onNavigate} path={gridCwd} />
          )}
        </div>
      )}
      <div className="flex-1 overflow-y-auto p-2">
        {renderGridContent()}
        {smartMode && gridCwd !== "" && gridCwd !== "__published__" && (
          <div className="mt-2 flex items-center justify-between gap-2 rounded-md border border-dashed px-2.5 py-1 text-[11px]" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-dim)" }}>
            <span>{showAllInDir.has(gridCwd) ? "Showing all items in folder" : "Modified items only"}</span>
            <button
              className="font-medium underline underline-offset-2 hover:opacity-80"
              onClick={() => setShowAllInDir((prev) => {
                const next = new Set(prev);
                if (next.has(gridCwd)) next.delete(gridCwd);
                else next.add(gridCwd);
                return next;
              })}
              style={{ color: "var(--fg-text)" }}
              type="button"
            >
              {showAllInDir.has(gridCwd) ? "Modified only" : "Show all in folder"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
