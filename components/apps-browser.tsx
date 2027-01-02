"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { userGet, userSet } from "@/lib/user-storage";
import { Icons } from "./nav/icons";

export type AppEntry = {
  id: string;
  name: string;
  description: string;
  url: string;
  origin: string;
  icon: string;
  category: string;
  embed: boolean;
  pinnedToRail: boolean;
  status: "online" | "offline" | "unknown";
};

const FAVORITES_KEY = "agents-apps-favorites";
const FILTER_ALL = "All";
const FILTER_FAVORITES = "Favorites";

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

function displayHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function appIcon(name: string) {
  return Icons[name as keyof typeof Icons] || Icons.apps;
}

type Props = {
  initialAppId?: string | null;
  onSelectApp?: (appId: string | null) => void;
};

export function AppsBrowser({ initialAppId = null, onSelectApp }: Props) {
  const [apps, setApps] = useState<AppEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<string>(FILTER_ALL);
  const [favorites, setFavorites] = useState<Set<string>>(() => loadFavorites());
  const [activeId, setActiveId] = useState<string | null>(initialAppId);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    setActiveId(initialAppId);
  }, [initialAppId]);

  const checkHealth = useCallback(() => {
    setChecking(true);
    fetch("/api/apps?check=1", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && Array.isArray(data.apps)) setApps(data.apps);
      })
      .catch(() => {})
      .finally(() => setChecking(false));
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    fetch("/api/apps", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { apps: [] }))
      .then((data) => {
        if (!alive) return;
        const rows = Array.isArray(data?.apps) ? (data.apps as AppEntry[]) : [];
        setApps(rows);
        setLoading(false);
        if (rows.length > 0) checkHealth();
      })
      .catch(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [checkHealth]);

  const selectApp = useCallback(
    (appId: string | null) => {
      setActiveId(appId);
      setReloadKey(0);
      onSelectApp?.(appId);
    },
    [onSelectApp],
  );

  const toggleFavorite = useCallback((id: string) => {
    setFavorites((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      saveFavorites(next);
      return next;
    });
  }, []);

  const categories = useMemo(() => {
    const seen = new Set<string>();
    for (const app of apps) {
      if (app.category) seen.add(app.category);
    }
    return [FILTER_ALL, FILTER_FAVORITES, ...seen];
  }, [apps]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return apps.filter((app) => {
      if (filter === FILTER_FAVORITES && !favorites.has(app.id)) return false;
      if (filter !== FILTER_ALL && filter !== FILTER_FAVORITES && app.category !== filter) return false;
      if (!q) return true;
      return (
        app.name.toLowerCase().includes(q) ||
        app.description.toLowerCase().includes(q) ||
        app.id.toLowerCase().includes(q) ||
        displayHost(app.url).toLowerCase().includes(q)
      );
    });
  }, [apps, search, filter, favorites]);

  const sorted = useMemo(() => {
    const favs = filtered.filter((a) => favorites.has(a.id));
    const rest = filtered.filter((a) => !favorites.has(a.id));
    return [...favs, ...rest];
  }, [filtered, favorites]);

  const activeApp = useMemo(
    () => (activeId ? apps.find((a) => a.id === activeId) ?? null : null),
    [apps, activeId],
  );

  function handleChatAbout(app: AppEntry) {
    const text = `Let's work on the ${app.name} app (${app.url}).`;
    window.dispatchEvent(new CustomEvent("agents:chat-about", { detail: { text } }));
  }

  if (activeApp && activeApp.embed) {
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col">
        <div
          className="flex h-11 shrink-0 items-center justify-between gap-2 border-b px-3"
          style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-panel)" }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <button
              className="flex shrink-0 items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition hover:opacity-80"
              onClick={() => selectApp(null)}
              style={{
                borderColor: "var(--fg-elevated-border)",
                color: "var(--fg-text)",
                background: "transparent",
              }}
              type="button"
            >
              {Icons.chevronLeft}
              <span>Apps</span>
            </button>
            <span className="h-4 w-px shrink-0" style={{ background: "var(--fg-elevated-border)" }} />
            <span className="shrink-0" style={{ color: "var(--fg-text-muted)" }}>
              {appIcon(activeApp.icon)}
            </span>
            <span className="truncate text-sm font-semibold" style={{ color: "var(--fg-text)" }}>
              {activeApp.name}
            </span>
            <span
              className="hidden truncate rounded border px-1.5 py-0.5 text-[10px] sm:inline"
              style={{
                borderColor: "var(--fg-elevated-border)",
                color: "var(--fg-text-dim)",
                fontFamily: "var(--font-geist-mono), ui-monospace, monospace",
              }}
            >
              {displayHost(activeApp.url)}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              className="flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition hover:opacity-80"
              onClick={() => setReloadKey((k) => k + 1)}
              style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
              title="Reload app"
              type="button"
            >
              {Icons.retry}
              <span className="hidden sm:inline">Reload</span>
            </button>
            <a
              className="flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition hover:opacity-80"
              href={activeApp.url}
              rel="noopener noreferrer"
              style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
              target="_blank"
              title="Open in new tab"
            >
              <span className="hidden sm:inline">Open in new tab</span>
              {Icons.externalLink}
            </a>
          </div>
        </div>

        <iframe
          key={`${activeApp.id}-${reloadKey}`}
          allow="fullscreen; clipboard-write; autoplay"
          className="min-h-0 w-full flex-1 border-0"
          referrerPolicy="no-referrer"
          src={activeApp.url}
          title={activeApp.name}
        />
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div
        className="flex min-h-[68px] shrink-0 items-center border-b px-4 pb-3 pt-4"
        style={{ borderColor: "var(--fg-elevated-border)" }}
      >
        <div className="mx-auto flex w-full max-w-5xl items-center gap-2">
          <input
            className="min-w-0 flex-1 rounded-lg border bg-transparent px-3 py-2 text-sm outline-none"
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search apps..."
            style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
            type="text"
            value={search}
          />
          <button
            className="flex h-[38px] shrink-0 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition hover:opacity-80 disabled:opacity-50"
            disabled={checking || apps.length === 0}
            onClick={checkHealth}
            style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
            title="Refresh app status"
            type="button"
          >
            {Icons.retry}
            <span className="hidden sm:inline">{checking ? "Checking…" : "Refresh"}</span>
          </button>
        </div>
      </div>

      <div
        className="shrink-0 border-b px-4 pb-4 pt-3"
        style={{ borderColor: "var(--fg-elevated-border)" }}
      >
        <div className="mx-auto max-w-5xl">
          <div className="flex flex-wrap gap-2">
            {categories.map((cat) => {
              const isActive = filter === cat;
              return (
                <button
                  key={cat}
                  className="rounded-full border px-3 py-1 text-xs font-medium transition"
                  onClick={() => setFilter(cat)}
                  style={{
                    background: isActive ? "var(--fg-text)" : "transparent",
                    color: isActive ? "var(--fg-panel)" : "var(--fg-text-secondary)",
                    borderColor: isActive ? "var(--fg-text)" : "var(--fg-elevated-border)",
                  }}
                  type="button"
                >
                  {cat}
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
                ? "No favorite apps yet — tap the star on any app to add it here."
                : search || filter !== FILTER_ALL
                ? "No apps match your filters."
                : "No apps configured in config/apps.json."}
            </div>
          )}
          {sorted.length > 0 && (
            <div className="grid grid-cols-1 gap-4 @lg:grid-cols-2 @4xl:grid-cols-3">
              {sorted.map((app) => {
                const isFav = favorites.has(app.id);
                const statusColor =
                  app.status === "online" ? "#22c55e" : app.status === "offline" ? "var(--fg-text-dim)" : null;
                return (
                  <div
                    key={app.id}
                    className="group flex flex-col rounded-xl border p-5 transition"
                    style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-panel)" }}
                  >
                    <div className="mb-3 flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span
                          className="text-[10px] font-semibold uppercase tracking-[0.16em]"
                          style={{ color: "var(--fg-text-muted)" }}
                        >
                          {app.category}
                        </span>
                        {statusColor && (
                          <span
                            className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium"
                            style={{
                              borderColor: "var(--fg-elevated-border)",
                              color: app.status === "online" ? "var(--fg-text)" : "var(--fg-text-dim)",
                            }}
                          >
                            <span
                              aria-hidden
                              className="h-1.5 w-1.5 rounded-full"
                              style={{ background: statusColor }}
                            />
                            {app.status === "online" ? "Online" : "Offline"}
                          </span>
                        )}
                      </div>
                      <button
                        className="rounded p-1 text-base leading-none transition hover:opacity-70"
                        onClick={() => toggleFavorite(app.id)}
                        style={{ color: isFav ? "var(--fg-accent)" : "var(--fg-text-dim)" }}
                        title={isFav ? "Remove from favorites" : "Add to favorites"}
                        type="button"
                      >
                        {isFav ? "★" : "☆"}
                      </button>
                    </div>

                    <div className="mb-2 flex items-center gap-2">
                      <span className="shrink-0" style={{ color: "var(--fg-text-muted)" }}>
                        {appIcon(app.icon)}
                      </span>
                      <h3
                        className="truncate text-lg font-semibold leading-snug"
                        style={{ color: "var(--fg-text)" }}
                      >
                        {app.name}
                      </h3>
                    </div>

                    {app.description && (
                      <p className="mb-3 text-xs leading-relaxed" style={{ color: "var(--fg-text-secondary)" }}>
                        {app.description}
                      </p>
                    )}

                    <p
                      className="mb-4 flex-1 truncate text-xs"
                      style={{ color: "var(--fg-text-dim)", fontFamily: "var(--font-geist-mono), ui-monospace, monospace" }}
                      title={app.url}
                    >
                      {displayHost(app.url)}
                    </p>

                    {app.embed ? (
                      <button
                        className="flex w-full items-center justify-center gap-2 rounded-lg px-4 py-3 text-sm font-semibold transition hover:opacity-90"
                        onClick={() => selectApp(app.id)}
                        style={{ background: "var(--fg-text)", color: "var(--fg-panel)" }}
                        type="button"
                      >
                        Open
                      </button>
                    ) : (
                      <a
                        className="flex w-full items-center justify-center gap-2 rounded-lg px-4 py-3 text-sm font-semibold transition hover:opacity-90"
                        href={app.url}
                        rel="noopener noreferrer"
                        style={{ background: "var(--fg-text)", color: "var(--fg-panel)" }}
                        target="_blank"
                      >
                        <span>Open</span>
                        {Icons.externalLink}
                      </a>
                    )}

                    <div className="mt-2 flex items-center justify-between gap-2 text-[11px]">
                      <a
                        className="inline-flex items-center gap-1 underline decoration-dotted underline-offset-2 transition hover:opacity-80"
                        href={app.url}
                        rel="noopener noreferrer"
                        style={{ color: "var(--fg-text-muted)" }}
                        target="_blank"
                      >
                        <span>Open in new tab</span>
                        {Icons.externalLink}
                      </a>
                      <button
                        className="underline decoration-dotted underline-offset-2 transition hover:opacity-80"
                        onClick={() => handleChatAbout(app)}
                        style={{ color: "var(--fg-text-muted)" }}
                        type="button"
                      >
                        Chat about this
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
