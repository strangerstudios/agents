"use client";

/**
 * Grid of published artifacts — same shape and styling as SkillsBrowser.
 *
 * Each card lets the user open the artifact in a new tab, chat about it, or
 * favorite it. Owners (createdBy === currentUserId) and admins (adminMode)
 * can also toggle visibility and delete.
 *
 * Browses /api/published-artifacts. Each card links to /artifacts/<short_code>
 * which is served as raw HTML / markdown / plain text from
 * app/artifacts/[code]/route.ts.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { userGet, userSet } from "@/lib/user-storage";
import { openArtifactUrl, shouldKeepArtifactInApp } from "@/lib/artifact-nav";

type PublishedRow = {
  shortCode: string;
  url: string;
  title: string;
  rootPath: string;
  fileCount: number;
  totalBytes: number;
  visibility: "public" | "private";
  sourceArtifactId?: string | null;
  sourceThreadId?: string | null;
  createdBy?: number | null;
  createdAt: string;
  updatedAt: string;
  viewCount: number;
};

function fmtBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

const FAVORITES_KEY = "agents-published-artifact-favorites";
const FILTER_ALL = "All";
const FILTER_FAVORITES = "Favorites";
const FILTER_PUBLIC = "Public";
const FILTER_PRIVATE = "Private";
const FILTERS = [FILTER_ALL, FILTER_FAVORITES, FILTER_PUBLIC, FILTER_PRIVATE];

function loadFavorites(): Set<string> {
  try {
    const raw = userGet(FAVORITES_KEY);
    if (!raw) return new Set();
    return new Set(JSON.parse(raw) as string[]);
  } catch {
    return new Set();
  }
}

function saveFavorites(favs: Set<string>) {
  userSet(FAVORITES_KEY, JSON.stringify([...favs]));
}

function timeAgo(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const diff = Math.max(0, Date.now() - t);
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  const mo = Math.floor(day / 30);
  if (mo < 12) return `${mo}mo ago`;
  return `${Math.floor(mo / 12)}y ago`;
}

type Props = {
  adminMode?: boolean;
  canPublish?: boolean;
  currentUserId?: number | null;
};

export function PublishedArtifactsBrowser({ adminMode, canPublish, currentUserId }: Props) {
  const [rows, setRows] = useState<PublishedRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<string>(FILTER_ALL);
  const [favorites, setFavorites] = useState<Set<string>>(() => loadFavorites());

  const refresh = useCallback(() => {
    setLoading(true);
    fetch("/api/published-artifacts")
      .then((r) => (r.ok ? r.json() : []))
      .then((data) => {
        setRows(Array.isArray(data) ? data : []);
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const toggleFavorite = useCallback((code: string) => {
    setFavorites((prev) => {
      const next = new Set(prev);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      saveFavorites(next);
      return next;
    });
  }, []);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (filter === FILTER_FAVORITES && !favorites.has(r.shortCode)) return false;
      if (filter === FILTER_PUBLIC && r.visibility !== "public") return false;
      if (filter === FILTER_PRIVATE && r.visibility !== "private") return false;
      if (!q) return true;
      return r.title.toLowerCase().includes(q) || r.shortCode.toLowerCase().includes(q);
    });
  }, [rows, search, filter, favorites]);

  const sorted = useMemo(() => {
    const favs = filtered.filter((r) => favorites.has(r.shortCode));
    const others = filtered.filter((r) => !favorites.has(r.shortCode));
    return [...favs, ...others];
  }, [filtered, favorites]);

  async function toggleVisibility(row: PublishedRow) {
    const next = row.visibility === "public" ? "private" : "public";
    if (next === "public" && !confirm(`Make "${row.title}" public? Anyone with the link can view it.`)) return;
    // Optimistic update
    setRows((prev) =>
      prev.map((r) => (r.shortCode === row.shortCode ? { ...r, visibility: next } : r)),
    );
    const res = await fetch(`/api/published-artifacts/${row.shortCode}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ visibility: next }),
    });
    if (!res.ok) {
      // Revert on failure
      setRows((prev) =>
        prev.map((r) =>
          r.shortCode === row.shortCode ? { ...r, visibility: row.visibility } : r,
        ),
      );
    }
  }

  async function handleDelete(row: PublishedRow) {
    if (!confirm(`Delete published artifact "${row.title}"? This removes the public URL.`)) return;
    setRows((prev) => prev.filter((r) => r.shortCode !== row.shortCode));
    const res = await fetch(`/api/published-artifacts/${row.shortCode}`, {
      method: "DELETE",
    });
    if (!res.ok) {
      // Refresh to recover from optimistic delete failure
      refresh();
    }
  }

  function handleChatAbout(row: PublishedRow) {
    const text =
      `Let's chat about the published artifact at ${row.url} ` +
      `(short code: ${row.shortCode}, title: "${row.title}", visibility: ${row.visibility}). ` +
      `Use getPublishedArtifact to read the current content, and updatePublishedArtifact, ` +
      `deletePublishedArtifact, or visibility changes if I ask.`;
    window.dispatchEvent(
      new CustomEvent("agents:chat-about", { detail: { text } }),
    );
  }

  function renderCard(row: PublishedRow) {
    const isFav = favorites.has(row.shortCode);
    const isPublic = row.visibility === "public";
    const canManage = Boolean(adminMode || (canPublish && currentUserId != null && row.createdBy === currentUserId));
    return (
      <div
        key={row.shortCode}
        className="group flex flex-col rounded-xl border p-5 transition"
        style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-panel)" }}
      >
        <div className="mb-3 flex items-start justify-between gap-2">
          <div className="flex items-center gap-2">
            <span
              className="text-[10px] font-semibold uppercase tracking-[0.16em]"
              style={{ color: "var(--fg-text-muted)" }}
              title={`${row.fileCount} file${row.fileCount === 1 ? "" : "s"} · ${fmtBytes(row.totalBytes)}`}
            >
              {row.fileCount > 1 ? `bundle · ${row.fileCount} files` : "single file"}
            </span>
            <span
              className="rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider"
              style={{
                background: isPublic ? "var(--fg-accent-subtle-bg)" : "transparent",
                color: isPublic ? "var(--fg-accent-subtle-text)" : "var(--fg-text-dim)",
                border: `1px solid ${isPublic ? "transparent" : "var(--fg-elevated-border)"}`,
              }}
            >
              {row.visibility}
            </span>
          </div>
          <button
            className="rounded p-1 text-base leading-none transition hover:opacity-70"
            onClick={() => toggleFavorite(row.shortCode)}
            style={{ color: isFav ? "var(--fg-accent)" : "var(--fg-text-dim)" }}
            title={isFav ? "Remove from favorites" : "Add to favorites"}
            type="button"
          >
            {isFav ? "★" : "☆"}
          </button>
        </div>

        <h3
          className="mb-2 text-lg font-semibold leading-snug"
          style={{ color: "var(--fg-text)" }}
        >
          {row.title}
        </h3>

        <p
          className="mb-4 flex-1 text-xs"
          style={{ color: "var(--fg-text-dim)", fontFamily: "var(--font-geist-mono), ui-monospace, monospace" }}
        >
          {row.url}
        </p>

        <div className="mb-3 flex items-center justify-between text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
          <span>Updated {timeAgo(row.updatedAt)}</span>
          <span>{row.viewCount} view{row.viewCount === 1 ? "" : "s"}</span>
        </div>

        <button
          className="flex w-full items-center justify-center gap-2 rounded-lg px-4 py-3 text-sm font-semibold transition hover:opacity-90"
          onClick={() => openArtifactUrl(row.url, { keepInApp: shouldKeepArtifactInApp() })}
          style={{ background: "var(--fg-text)", color: "var(--fg-panel)" }}
          title="Open artifact"
          type="button"
        >
          Open
        </button>

        <div className="mt-2 flex items-center justify-between gap-2 text-[11px]">
          <button
            className="underline decoration-dotted underline-offset-2 transition hover:opacity-80"
            onClick={() => handleChatAbout(row)}
            style={{ color: "var(--fg-text-muted)" }}
            title="Start a new chat about this artifact"
            type="button"
          >
            Chat about this
          </button>
          {canManage && (
            <div className="flex shrink-0 items-center gap-2">
              <button
                className="rounded px-2 py-1 transition hover:opacity-80"
                onClick={() => toggleVisibility(row)}
                style={{ color: "var(--fg-text-muted)" }}
                title="Toggle public/private"
                type="button"
              >
                Make {isPublic ? "private" : "public"}
              </button>
              <button
                className="rounded px-2 py-1 transition hover:opacity-80"
                onClick={() => handleDelete(row)}
                style={{ color: "var(--fg-text-muted)" }}
                title="Delete this published artifact"
                type="button"
              >
                Delete
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div
        className="flex min-h-[68px] shrink-0 flex-col border-b px-4 pb-3 pt-4"
        style={{ borderColor: "var(--fg-elevated-border)" }}
      >
        <div className="mx-auto w-full max-w-5xl">
          <input
            className="w-full rounded-lg border bg-transparent px-3 py-2 text-sm outline-none"
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search published artifacts..."
            style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
            type="text"
            value={search}
          />
        </div>
      </div>

      <div
        className="shrink-0 border-b px-4 pb-4 pt-3"
        style={{ borderColor: "var(--fg-elevated-border)" }}
      >
        <div className="mx-auto max-w-5xl">
          <div className="flex flex-wrap gap-2">
            {FILTERS.map((f) => {
              const isActive = filter === f;
              return (
                <button
                  key={f}
                  className="rounded-full border px-3 py-1 text-xs font-medium transition"
                  onClick={() => setFilter(f)}
                  style={{
                    background: isActive ? "var(--fg-text)" : "transparent",
                    color: isActive ? "var(--fg-panel)" : "var(--fg-text-secondary)",
                    borderColor: isActive ? "var(--fg-text)" : "var(--fg-elevated-border)",
                  }}
                  type="button"
                >
                  {f}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="@container min-h-0 flex-1 overflow-y-auto p-4">
        <div className="mx-auto max-w-5xl">
          {!loading && sorted.length === 0 && (
            <div className="text-sm" style={{ color: "var(--fg-text-muted)" }}>
              {filter === FILTER_FAVORITES && !search
                ? "No favorites yet — tap the star on any artifact to add it here."
                : search || filter !== FILTER_ALL
                ? "No published artifacts match your filters."
                : "No published artifacts yet. Publish one from a chat's artifact pane, or via agents-cli."}
            </div>
          )}
          {sorted.length > 0 && (
            <div className="grid grid-cols-1 gap-4 @lg:grid-cols-2 @4xl:grid-cols-3">
              {sorted.map(renderCard)}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
