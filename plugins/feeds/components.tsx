"use client";

/**
 * Feeds Plugin — Admin View.
 *
 * Lives in the center column of Stranger Agents (registered via sidebar:views).
 * Internal layout: agent picker top, then split — left ~38% list (subs +
 * items), right ~62% item detail (full text, reads, notes, skim/read/deep
 * buttons).
 *
 * Also exports a small DashboardCard for the admin dashboard widget grid.
 * Clicking the card calls window.dispatchEvent for a custom event the
 * workspace listens to, switching centerView to "feeds".
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { registerComponent } from "@/lib/plugins/types";
import { userGet, userSet } from "@/lib/user-storage";
import { useFeatures } from "@/lib/features-client";

// ─── Types ───

type AgentLite = {
  slug: string;
  name: string;
  scope: "shared" | "user";
  emoji: string | null;
  feeds_enabled: number;
  active: number;
};

type FeedSub = {
  feed_id: number;
  feed_url: string;
  feed_title: string | null;
  site_url: string | null;
  priority: number;
  enabled: number;
  watch_mode?: "never" | "auto" | "always";
  last_fetched_at: string | null;
  last_status: string | null;
  // Populated client-side after a multi-agent merge: which of the currently
  // selected agents subscribe to this feed. Always at least one entry.
  agent_slugs?: string[];
};

type FeedItem = {
  id: number;
  feed_id: number;
  url: string;
  title: string | null;
  author: string | null;
  published_at: string | null;
  summary: string | null;
  feed_title: string | null;
  feed_url: string;
  seen: number;
  read_count: number;
  max_interest: number | null;
  max_surprise: number | null;
  max_depth: "skim" | "read" | "deep" | null;
  latest_brief: string | null;
  content_text?: string | null;
  content_quality?: "good" | "thin" | "empty" | "paywalled" | null;
  word_count?: number | null;
  // Populated client-side after a multi-agent merge: which of the currently
  // selected agents see this item (i.e. subscribe to its feed). Always at
  // least one entry. Drives the per-row emoji badges + detail-pane picker.
  agent_slugs?: string[];
  // Per-agent max interest score (slug → 0..10 or null). Lets the lens
  // picker default to "the agent who liked this most" when multiple read
  // the same item. Populated during mergeItems.
  agent_interests?: Record<string, number | null>;
};

type AgentRead = {
  id: number;
  read_mode: "skim" | "read" | "deep";
  interest_score: number | null;
  surprise_score: number | null;
  brief: string | null;
  read_at: string;
};

type AgentNote = {
  id: number;
  agent_slug: string;
  feed_item_id: number | null;
  type: "summary" | "highlight" | "take";
  content: string;
  created_at: string;
  metadata: string | null;
};

type ItemDetail = {
  item: FeedItem & { content_text: string | null };
  feed: { url: string; title: string | null; site_url: string | null } | null;
  reads: AgentRead[];
  notes: AgentNote[];
};

// Shape returned by POST /api/feeds/process. Mirrors lib/feeds/reading.ts
// `ProcessResult` — kept local so the UI can read status without importing
// from server-only modules.
type ProcessResult = {
  itemId: number;
  depth: "skim" | "read" | "deep";
  status: "ok" | "skipped" | "error";
  interest?: number;
  readId?: number;
  noteIds?: number[];
  error?: string;
};

// ─── Helpers ───

function fmtRel(iso?: string | null): string {
  if (!iso) return "never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const diff = Date.now() - d.getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const days = Math.floor(h / 24);
  if (days < 7) return `${days}d ago`;
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

/** Strip emoji prefix from a name if it matches the emoji field. */
function cleanAgentName(name: string, emoji: string | null): string {
  if (!emoji) return name;
  const trimmed = name.trim();
  if (trimmed.startsWith(emoji)) {
    return trimmed.slice(emoji.length).trim();
  }
  return name;
}

/** Strip HTML to plain text. Keeps essential whitespace, decodes a few common entities. */
function htmlToText(s: string): string {
  return s
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/(p|div|li|h[1-6])>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&hellip;/g, "…")
    .replace(/&mdash;/g, "—")
    .replace(/\s+/g, " ")
    .trim();
}

// Dispatch the agents:chat-about event the workspace listens to. Opens a
// new chat scoped to the fetching agent and AUTO-SENDS a short instruction
// that tells the agent to load the item from its own reading history via
// reading_history_search, then reply with a canned acknowledgement. Keeps
// the prompt short so the agent's tool-use carries the context, not a
// pasted body excerpt.
function dispatchChatAbout(args: {
  item: FeedItem & { content_text?: string | null };
  feed: { url: string; title: string | null; site_url: string | null } | null;
  agent: AgentLite | null;
}): void {
  const { item, feed, agent } = args;
  const sourceTitle = feed?.title || item.feed_title || "";
  const titleLine = item.title ? `"${item.title}"` : item.url;
  const sourceLine = sourceTitle ? ` from ${sourceTitle}` : "";

  // Short prompt: URL + title hint, then explicit tool-use instruction and
  // the exact reply the agent should produce. Title is the most useful
  // query string for reading_history_search; URL is included so the human
  // (and the agent) can verify what's being loaded.
  const text = [
    `Let's talk about this: ${item.url}`,
    `(${titleLine}${sourceLine})`,
    "",
    `Use reading_history_search to load your notes on this — try the title as the query. Once you have it, reply exactly: "Got it. Loaded up the feed item. What do you want to talk about?"`,
  ].join("\n");

  window.dispatchEvent(
    new CustomEvent("agents:chat-about", {
      detail: {
        agentId: agent?.slug ?? null,
        text,
        title: item.title ? `Chat: ${item.title.slice(0, 60)}` : "Chat about article",
      },
    }),
  );
}

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  return res.json();
}

const depthColor: Record<"skim" | "read" | "deep", string> = {
  skim: "var(--fg-text-muted)",
  read: "#3b82f6",
  deep: "#8b5cf6",
};

// Glance-distinguishable badges for read state.
const depthBadge: Record<"skim" | "read" | "deep", { label: string; symbol: string }> = {
  skim: { label: "Skimmed", symbol: "◌" },
  read: { label: "Read", symbol: "◐" },
  deep: { label: "Deep read", symbol: "●" },
};

const noteColor: Record<"summary" | "highlight" | "take", string> = {
  summary: "#3b82f6",
  highlight: "#f59e0b",
  take: "#10b981",
};

// Highlight categories the LLM tags during deep/read passes. The category
// drives the color used both in the Highlights list and for inline marks in
// the Full Text view. Pre-categorization notes (no metadata.category) fall
// back to "quote" so they keep the original amber.
const HIGHLIGHT_CATEGORIES = ["quote", "insight", "action", "question"] as const;
type HighlightCategory = (typeof HIGHLIGHT_CATEGORIES)[number];

const highlightColor: Record<HighlightCategory, string> = {
  quote: "#f59e0b",    // amber — verbatim pull quote
  insight: "#14b8a6",  // teal — mental model / idea
  action: "#22c55e",   // green — actionable takeaway
  question: "#a855f7", // purple — open thread to investigate
};

function highlightCategoryOf(note: { metadata: string | null }): HighlightCategory {
  if (!note.metadata) return "quote";
  try {
    const parsed = JSON.parse(note.metadata) as { category?: unknown };
    const c = parsed?.category;
    if (typeof c === "string" && (HIGHLIGHT_CATEGORIES as readonly string[]).includes(c)) {
      return c as HighlightCategory;
    }
  } catch {
    // malformed metadata — fall through to default
  }
  return "quote";
}

/**
 * Find where a highlight's text appears verbatim in the article body.
 * Returns the longest contiguous span that agrees with some part of the
 * highlight, or null if no anchor of at least 30 characters can be located.
 *
 * Why this matters: the LLM tags some highlights as "quote" but still
 * paraphrases the tail. A naive full-string substring match misses every
 * paraphrased highlight. Instead, we anchor on a 30-char prefix that DOES
 * appear in the body, then extend forward and backward through both strings
 * as long as characters agree. This marks only the genuinely verbatim
 * portion and lets paraphrased highlights still surface in the sidebar.
 */
function findHighlightSpan(
  bodyLower: string,
  highlight: string,
): { start: number; end: number } | null {
  const hl = highlight.toLowerCase().trim();
  const ANCHOR_LEN = 30;
  if (hl.length < ANCHOR_LEN) return null;

  // Fast path: full-string verbatim hit.
  const exact = bodyLower.indexOf(hl);
  if (exact !== -1) return { start: exact, end: exact + hl.length };

  // Slide a 30-char anchor across the front of the highlight. The first
  // anchor that lands in the body wins. We step by 5 to keep this cheap on
  // long highlights; an offset > 100 is unlikely to be useful.
  const maxAnchorStart = Math.min(hl.length - ANCHOR_LEN, 100);
  for (let off = 0; off <= maxAnchorStart; off += 5) {
    const anchor = hl.slice(off, off + ANCHOR_LEN);
    const hit = bodyLower.indexOf(anchor);
    if (hit === -1) continue;

    let start = hit;
    let end = hit + ANCHOR_LEN;
    // Extend forward through both strings while chars agree.
    let hi = off + ANCHOR_LEN;
    while (hi < hl.length && end < bodyLower.length && hl[hi] === bodyLower[end]) {
      hi++;
      end++;
    }
    // Extend backward through both strings while chars agree.
    let lo = off;
    while (lo > 0 && start > 0 && hl[lo - 1] === bodyLower[start - 1]) {
      lo--;
      start--;
    }
    if (end - start >= ANCHOR_LEN) return { start, end };
  }
  return null;
}

/**
 * Walk a plain-text article body and wrap each highlight's verbatim span
 * in a colored <mark>. Paraphrased highlights without an anchor fall
 * through silently (they still appear in the sidebar list). Overlapping
 * ranges keep the earlier one.
 */
function renderBodyWithHighlights(
  body: string,
  highlights: Array<{ content: string; metadata: string | null }>,
): React.ReactNode[] {
  if (!body || highlights.length === 0) return [body];
  const bodyLower = body.toLowerCase();
  const ranges: Array<{ start: number; end: number; category: HighlightCategory }> = [];
  for (const h of highlights) {
    const span = findHighlightSpan(bodyLower, h.content);
    if (!span) continue;
    ranges.push({ start: span.start, end: span.end, category: highlightCategoryOf(h) });
  }
  if (ranges.length === 0) return [body];
  ranges.sort((a, b) => a.start - b.start);
  const merged: typeof ranges = [];
  for (const r of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && r.start < prev.end) continue; // skip overlap, keep earlier
    merged.push(r);
  }
  const out: React.ReactNode[] = [];
  let cursor = 0;
  for (const r of merged) {
    if (cursor < r.start) out.push(body.slice(cursor, r.start));
    const color = highlightColor[r.category];
    out.push(
      <mark
        key={`hl-${r.start}`}
        title={r.category}
        style={{
          background: `color-mix(in srgb, ${color} 28%, transparent)`,
          color: "inherit",
          padding: "0 0.1em",
          borderRadius: "2px",
        }}
      >
        {body.slice(r.start, r.end)}
      </mark>,
    );
    cursor = r.end;
  }
  if (cursor < body.length) out.push(body.slice(cursor));
  return out;
}

// Long-form reading content in the item detail pane mirrors the artifact
// preview pane: same font family + size, controlled by the Editor sliders
// in Display settings. Keeps "click a feed item" feel identical to "click
// a markdown artifact" when it comes to body type.
const readingFontStyle: CSSProperties = {
  fontFamily: "var(--fg-editor-font)",
  fontSize: "var(--fg-editor-font-size)",
};

// Items must score at or above this to appear in the "Top" view. Same
// scale (0-10) the agent assigns via skim/read; 5 means "mildly relevant
// or better" — looser than the agent's own skim→read threshold of 6 so
// the Top view doesn't go empty on days the agent was picky.
const TOP_INTEREST_THRESHOLD = 5;

// How many items to request per agent per page in Top / Recent modes.
// Sized to fill a screen or two on first paint so the sentinel triggers
// after a real scroll, not on initial layout.
const PAGE_SIZE = 50;

// Grouped mode skips infinite scroll — the mental model is "browse by
// source," not "scroll a stream." Load this many items up front and
// group client-side.
const GROUPED_LIMIT = 500;

// localStorage key (user-scoped) for the agent toggle selection. Stored
// as a comma-separated slug list. Empty string = explicit empty
// selection; missing key = "all-on default".
const ACTIVE_AGENTS_KEY = "agents-feeds-active-agents";

// localStorage keys (user-scoped) for the offline-first cache. The agents
// list and the most-recent items/subs for the current selection are cached
// so the Feeds tab paints instantly on open instead of flashing the empty
// "No agents — sync first." state while the network round-trips. A refresh
// fires in the background and replaces the cache on success.
const AGENTS_CACHE_KEY = "agents-feeds-cache-agents";

// Filesystem→DB agent sync is a synchronous directory walk + per-agent upserts
// on the server. It only needs to pick up hand-edits to identity.md, which are
// rare, so run it once per page session instead of on every Feeds-tab open.
let agentsSyncedThisSession = false;
const ITEMS_CACHE_KEY = "agents-feeds-cache-items";
// Cap cached items so a busy selection can't bloat localStorage. The list
// shows top/recent items first, so the head of the array is what matters for
// an instant paint; pagination refills the tail from the network.
const ITEMS_CACHE_MAX = 250;
// A cached first page younger than this is shown as-is on tab open — no
// network reload. Mutations (subscribe/refresh/read) always reload explicitly.
const ITEMS_CACHE_FRESH_MS = 2 * 60 * 1000;

// ─── Main center view ───

const LAYOUT_KEY = "agents-feeds-layout";
const MOBILE_QUERY = "(max-width: 767px)";

function isMobileViewport(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia && window.matchMedia(MOBILE_QUERY).matches;
}

export type FeedsViewUser = {
  role?: string;
  capabilities?: string[];
  canManageFeeds?: boolean;
} | null;

export function FeedsView({ currentUser }: { currentUser?: FeedsViewUser } = {}) {
  // Wait for /api/auth/me when parent passes null on cold boot (#feeds reload)
  // so we don't fetch agents-list/batch twice or flash read-only UI for managers.
  const userPending = currentUser === null;
  const canManage = Boolean(
    currentUser?.canManageFeeds ??
      (currentUser?.role === "admin" || currentUser?.capabilities?.includes("manage_feeds")),
  );
  const { isEnabled } = useFeatures();
  const videoWatchOn = isEnabled("feeds.video_watch");
  const [agents, setAgents] = useState<AgentLite[]>([]);
  // Multi-agent selection. Pill clicks toggle in/out. When 1 agent is
  // selected the UI behaves like the original single-agent view; with >1
  // selected the items list is the union across all of them and items
  // carry an agent_slugs array so we can badge / pick per-agent context.
  const [activeSlugs, setActiveSlugs] = useState<Set<string>>(new Set());
  // Which selected agent's lens is currently shown in the detail pane. Only
  // meaningful when >1 active. Reset when the active item changes.
  const [viewAgentSlug, setViewAgentSlug] = useState<string | null>(null);
  const [subs, setSubs] = useState<FeedSub[]>([]);
  const [items, setItems] = useState<FeedItem[]>([]);
  const [activeItemId, setActiveItemId] = useState<number | null>(null);
  const [itemDetail, setItemDetail] = useState<ItemDetail | null>(null);
  // Notice for the active item when a process attempt was skipped (thin /
  // paywalled / empty content). Cleared on item change and on successful read.
  const [skipNotice, setSkipNotice] = useState<string | null>(null);
  const [subInput, setSubInput] = useState("");
  const [subOpen, setSubOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // True while a background reload of subs+items is in flight. Drives the
  // "Refreshing…" indicator at the top of the list. Distinct from `busy`
  // (per-item actions) and `loadingMore` (pagination).
  const [refreshing, setRefreshing] = useState(false);
  // Flips true once the agents list has been resolved at least once (from
  // network, or hydrated from cache). Until then the empty pane shows a
  // neutral "Loading feeds…" instead of the misleading "No agents — sync
  // first." — the original bug where a slow agents-list looked like no agents.
  const [loadAttempted, setLoadAttempted] = useState(false);
  // Groups default closed; user expands a source to see its items.
  const [expandedFeedIds, setExpandedFeedIds] = useState<Set<number>>(new Set());
  // Per-group action menu (... button). Only one open at a time.
  const [openMenuFeedId, setOpenMenuFeedId] = useState<number | null>(null);
  // View mode: top-scored-in-reverse-chronology, flat-by-recency,
  // grouped-by-source (with ⋯ menu). Top is the default — most useful for
  // catching up because it filters out the long tail of low-interest noise
  // while preserving chronological order.
  const [viewMode, setViewMode] = useState<"top" | "recent" | "grouped">("top");
  // Item layout: compact text rows or image-on-top cards. Persisted per user.
  const [layoutMode, setLayoutMode] = useState<"list" | "cards">("list");
  useEffect(() => {
    try {
      if (userGet(LAYOUT_KEY) === "cards") setLayoutMode("cards");
    } catch {}
  }, []);
  function pickLayout(mode: "list" | "cards") {
    setLayoutMode(mode);
    try {
      userSet(LAYOUT_KEY, mode);
    } catch {}
  }

  // ─── Infinite-scroll pagination state ───
  // Per-agent cursor + hasMore flag. Each agent paginates independently;
  // loadMore() fires N parallel page requests, merges by item.id, dedups,
  // and appends. When all per-agent hasMore are false, the sentinel hides.
  type AgentItemsCursor = { beforePublishedAt: string | null; beforeId: number };
  type AgentPagingState = { cursor: AgentItemsCursor | null; hasMore: boolean };
  const [agentPaging, setAgentPaging] = useState<Record<string, AgentPagingState>>({});
  // Set by cache hydration when the cached page is fresh; consumed by the
  // reload effect so the first automatic reload is skipped.
  const skipNextReloadRef = useRef(false);
  const [loadingMore, setLoadingMore] = useState(false);
  // Debounced copy of `search`. The input updates `search` immediately for
  // responsive typing; a 250ms timer copies it to `searchDebounced` which
  // is what actually triggers a server query.
  const [searchDebounced, setSearchDebounced] = useState("");
  useEffect(() => {
    const id = setTimeout(() => setSearchDebounced(search.trim()), 250);
    return () => clearTimeout(id);
  }, [search]);

  // Resizable split between feed list (left) and detail pane (right).
  // Mirrors the workspace sidebar/artifact resize pattern. Persisted per
  // user via userSet under "agents-feeds-list-w"; clamped 280-700px.
  const [listWidth, setListWidth] = useState(380);
  useEffect(() => {
    try {
      const saved = userGet("agents-feeds-list-w");
      if (saved) setListWidth(Math.max(280, Math.min(700, parseInt(saved, 10))));
    } catch {}
  }, []);
  const listDragRef = useRef<{ startX: number; startW: number } | null>(null);
  function onListDragStart(e: React.MouseEvent) {
    e.preventDefault();
    listDragRef.current = { startX: e.clientX, startW: listWidth };
    function onMove(ev: MouseEvent) {
      if (!listDragRef.current) return;
      const delta = ev.clientX - listDragRef.current.startX;
      const w = Math.max(280, Math.min(700, listDragRef.current.startW + delta));
      setListWidth(w);
      userSet("agents-feeds-list-w", String(w));
    }
    function onUp() {
      listDragRef.current = null;
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      document.body.classList.remove("resizing-panels");
    }
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    document.body.classList.add("resizing-panels");
  }

  // The server already applies search (LIKE across title / summary /
  // feed.title / latest_brief) and the Top-mode interest filter via
  // minInterest. The client just keeps the items it received, sorted by
  // the server's natural (published_at DESC, id DESC) order.
  const flatItems = items;

  // Group items by feed, sorted by feed_title. When not searching, seed the
  // map with every subscription so empty feeds (just added, not yet fetched)
  // still show as a row — otherwise the ⋯ menu would be unreachable.
  const groupedItems = useMemo(() => {
    const groups = new Map<number, { feedId: number; feedTitle: string; items: FeedItem[] }>();
    if (!searchDebounced) {
      for (const s of subs) {
        groups.set(s.feed_id, {
          feedId: s.feed_id,
          feedTitle: s.feed_title || s.feed_url || "Untitled feed",
          items: [],
        });
      }
    }
    for (const item of items) {
      const g = groups.get(item.feed_id);
      if (g) {
        g.items.push(item);
      } else {
        groups.set(item.feed_id, {
          feedId: item.feed_id,
          feedTitle: item.feed_title || item.feed_url || "Untitled feed",
          items: [item],
        });
      }
    }
    return Array.from(groups.values()).sort((a, b) =>
      a.feedTitle.localeCompare(b.feedTitle),
    );
  }, [items, subs, searchDebounced]);

  // Stable string fingerprint of the agent selection — used as effect dep
  // and also as the persisted storage value (comma-separated slug list).
  const activeSlugsKey = useMemo(
    () => Array.from(activeSlugs).sort().join(","),
    [activeSlugs],
  );

  // Skip persistence until the seed effect has run — otherwise the empty
  // initial `Set()` overwrites whatever's in storage before we restore it.
  const hasSeededRef = useRef(false);
  useEffect(() => {
    if (!hasSeededRef.current) {
      if (agents.length > 0) hasSeededRef.current = true;
      return;
    }
    userSet(ACTIVE_AGENTS_KEY, activeSlugsKey);
  }, [activeSlugsKey, agents.length]);

  // Collapse all groups when the agent selection changes (default-closed UX).
  useEffect(() => {
    setExpandedFeedIds(new Set());
  }, [activeSlugsKey]);

  // While searching, auto-expand groups so matches aren't hidden behind
  // closed headers. Clearing the search collapses everything again.
  const isSearching = search.trim().length > 0;
  useEffect(() => {
    if (isSearching) {
      setExpandedFeedIds(new Set(groupedItems.map((g) => g.feedId)));
    } else {
      setExpandedFeedIds(new Set());
    }
    // groupedItems isn't a dep here on purpose — we only want to react to
    // search toggling, not to every reload re-creating the array.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSearching]);

  function toggleFeed(feedId: number) {
    setExpandedFeedIds((prev) => {
      const next = new Set(prev);
      if (next.has(feedId)) next.delete(feedId);
      else next.add(feedId);
      return next;
    });
  }

  // Close the action menu on any document click that isn't on the menu itself.
  useEffect(() => {
    if (openMenuFeedId === null) return;
    function onDocClick(e: MouseEvent) {
      const target = e.target as HTMLElement | null;
      if (!target?.closest("[data-feed-menu]")) {
        setOpenMenuFeedId(null);
      }
    }
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [openMenuFeedId]);

  const feedsEnabledAgents = useMemo(
    () => agents.filter((a) => a.feeds_enabled === 1 && a.active === 1),
    [agents],
  );

  // Selected agents, in the order they appear in the pill row. Used as the
  // canonical list everywhere downstream (refresh, detail picker, etc.).
  const activeAgents = useMemo(
    () => feedsEnabledAgents.filter((a) => activeSlugs.has(a.slug)),
    [feedsEnabledAgents, activeSlugs],
  );
  // Single-agent mode covers both 0 and 1 selected — actions like subscribe
  // / unsubscribe target a specific agent, so we disable them when >1 is
  // active (changing 5 agents' subs at once is rarely what you want).
  const isMultiAgent = activeAgents.length > 1;
  const primaryAgent = activeAgents[0] || null;
  // Slug-keyed lookup used by FeedItemRow to render emoji badges without
  // doing an O(n) find per row.
  const agentsBySlug = useMemo(() => {
    const m = new Map<string, AgentLite>();
    for (const a of activeAgents) m.set(a.slug, a);
    return m;
  }, [activeAgents]);
  // The agent whose lens is shown in the detail pane. Falls back to the
  // first active agent if nothing is set yet.
  const viewAgent = useMemo(() => {
    if (viewAgentSlug) {
      return activeAgents.find((a) => a.slug === viewAgentSlug) || null;
    }
    return primaryAgent;
  }, [activeAgents, viewAgentSlug, primaryAgent]);

  const loadAgents = useCallback(async () => {
    if (userPending) return;
    try {
      // Best-effort filesystem → DB sync before pulling the agents list.
      // Picks up hand-edits to context/agents/<slug>/identity.md (e.g.
      // flipping `feeds: enabled`) without a server restart. Runs once per
      // session — it's a synchronous server-side directory walk, so firing it
      // on every tab open stalls the event loop needlessly. Failures here are
      // non-fatal — the agents list reads from whatever's in the DB.
      if (canManage && !agentsSyncedThisSession) {
        agentsSyncedThisSession = true;
        try {
          await api("POST", "/api/feeds/sync-agents", {});
        } catch {
          /* fall through to read whatever is in the DB */
        }
      }
      const data = await api<{ agents: AgentLite[] }>(
        "GET",
        "/api/feeds/agents-list",
      );
      setAgents(data.agents);
      // Refresh the offline-first cache so the next open paints instantly.
      try {
        userSet(AGENTS_CACHE_KEY, JSON.stringify(data.agents));
      } catch {}
      // Seed selection on first load only — preserves the user's pill
      // toggles across re-syncs/re-loads within the session. Hydration
      // order:
      //   1. Restore from localStorage if a value is saved (intersected
      //      with currently feeds-enabled agents so stale slugs drop).
      //   2. Otherwise: select ALL feeds-enabled agents by default.
      setActiveSlugs((prev) => {
        if (prev.size > 0) return prev;
        const enabled = data.agents.filter(
          (a) => a.feeds_enabled === 1 && a.active === 1,
        );
        const enabledSet = new Set(enabled.map((a) => a.slug));
        const saved = userGet(ACTIVE_AGENTS_KEY);
        if (saved !== null) {
          const restored = saved
            .split(",")
            .filter((s) => s && enabledSet.has(s));
          return new Set(restored);
        }
        return new Set(enabled.map((a) => a.slug));
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      // Whatever happened, the agents list has now been resolved once — the
      // empty pane can stop saying "Loading feeds…" and tell the truth.
      setLoadAttempted(true);
    }
  }, [canManage, userPending]);

  // Offline-first hydration. Runs once on mount, before the network resolves,
  // so the tab paints from the last-seen cache instead of the empty state.
  // Reads happen in an effect (not a render-time initializer) so localStorage
  // is never touched during SSR and the user-scoped storage prefix is set.
  useEffect(() => {
    try {
      const cachedAgentsRaw = userGet(AGENTS_CACHE_KEY);
      if (!cachedAgentsRaw) return;
      const cachedAgents = JSON.parse(cachedAgentsRaw) as AgentLite[];
      if (!Array.isArray(cachedAgents) || cachedAgents.length === 0) return;
      setAgents(cachedAgents);
      setLoadAttempted(true);

      // Seed the selection the same way loadAgents does, so the cached items
      // line up with the pills we restore.
      const enabled = cachedAgents.filter(
        (a) => a.feeds_enabled === 1 && a.active === 1,
      );
      const enabledSet = new Set(enabled.map((a) => a.slug));
      const saved = userGet(ACTIVE_AGENTS_KEY);
      const seededSlugs =
        saved !== null
          ? saved.split(",").filter((s) => s && enabledSet.has(s))
          : enabled.map((a) => a.slug);
      setActiveSlugs(new Set(seededSlugs));

      // Restore items/subs only if the cached payload matches the selection
      // and view we're about to show (and we're not mid-search). Otherwise the
      // background reload fills them in.
      const cachedItemsRaw = userGet(ITEMS_CACHE_KEY);
      if (cachedItemsRaw) {
        const payload = JSON.parse(cachedItemsRaw) as {
          slugsKey: string;
          viewMode: string;
          subs: FeedSub[];
          items: FeedItem[];
          paging?: Record<string, AgentPagingState>;
          fetchedAt?: number;
        };
        const seededKey = [...seededSlugs].sort().join(",");
        if (payload.slugsKey === seededKey && payload.viewMode === viewMode) {
          setSubs(payload.subs);
          setItems(payload.items);
          const fresh = typeof payload.fetchedAt === "number" && Date.now() - payload.fetchedAt < ITEMS_CACHE_FRESH_MS;
          if (fresh && payload.paging) {
            setAgentPaging(payload.paging);
            skipNextReloadRef.current = true;
          }
        }
      }
    } catch {
      /* corrupt cache — ignore, the network reload is the source of truth */
    }
    // Mount-only: deliberately not reacting to viewMode changes here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    loadAgents();
  }, [loadAgents]);

  // Build the per-agent /api/feeds/items query string for the current
  // view-mode / search state. Centralized so loadFirstPage and loadMore
  // can't drift in what filters they send.
  const buildItemsUrl = useCallback(
    (slug: string, cursor: AgentItemsCursor | null) => {
      const params = new URLSearchParams({
        agent: slug,
        limit: String(viewMode === "grouped" ? GROUPED_LIMIT : PAGE_SIZE),
      });
      if (viewMode === "top") params.set("minInterest", String(TOP_INTEREST_THRESHOLD));
      if (searchDebounced) params.set("q", searchDebounced);
      if (cursor) {
        params.set("cursorId", String(cursor.beforeId));
        if (cursor.beforePublishedAt) params.set("cursorPublishedAt", cursor.beforePublishedAt);
      }
      return `/api/feeds/items?${params.toString()}`;
    },
    [viewMode, searchDebounced],
  );

  // Same filters as buildItemsUrl, but for the batched first-page endpoint
  // that returns subs + items for every selected agent in one request.
  const buildBatchUrl = useCallback(
    (slugs: string[]) => {
      const params = new URLSearchParams({
        agents: slugs.join(","),
        limit: String(viewMode === "grouped" ? GROUPED_LIMIT : PAGE_SIZE),
      });
      if (viewMode === "top") params.set("minInterest", String(TOP_INTEREST_THRESHOLD));
      if (searchDebounced) params.set("q", searchDebounced);
      return `/api/feeds/batch?${params.toString()}`;
    },
    [viewMode, searchDebounced],
  );

  // Merge a batch of new items into the items map, deduping by item.id and
  // tracking agent_slugs across the merged rows. Returns the updated array
  // re-sorted by (published_at DESC, id DESC) — same order the server uses.
  const mergeItems = useCallback(
    (existing: FeedItem[], incoming: Array<{ slug: string; items: FeedItem[] }>): FeedItem[] => {
      const map = new Map<number, FeedItem>();
      for (const it of existing) map.set(it.id, it);
      for (const r of incoming) {
        for (const i of r.items) {
          const prior = map.get(i.id);
          if (prior) {
            prior.agent_slugs = Array.from(new Set([...(prior.agent_slugs || []), r.slug]));
            prior.agent_interests = {
              ...(prior.agent_interests || {}),
              [r.slug]: i.max_interest ?? null,
            };
            // Highest interest/surprise across agents wins for the row's
            // displayed badge. When equal, prior values stick.
            if ((i.max_interest ?? -1) > (prior.max_interest ?? -1)) {
              prior.max_interest = i.max_interest;
              prior.max_surprise = i.max_surprise;
              prior.latest_brief = i.latest_brief;
              prior.max_depth = i.max_depth;
            }
          } else {
            map.set(i.id, {
              ...i,
              agent_slugs: [r.slug],
              agent_interests: { [r.slug]: i.max_interest ?? null },
            });
          }
        }
      }
      const arr = Array.from(map.values());
      arr.sort((a, b) => {
        const ad = a.published_at ? Date.parse(a.published_at) : 0;
        const bd = b.published_at ? Date.parse(b.published_at) : 0;
        if (bd !== ad) return bd - ad;
        return b.id - a.id;
      });
      return arr;
    },
    [],
  );

  // Fetch subs + the FIRST page of items for every selected agent in
  // parallel. Resets accumulated state. Called on agent/mode/search change,
  // and on any state-mutating action (subscribe / refresh / read / reprocess).
  const reloadActiveAgents = useCallback(
    async (slugs: string[]) => {
      setError(null);
      if (slugs.length === 0) {
        setSubs([]);
        setItems([]);
        setAgentPaging({});
        return;
      }
      setRefreshing(true);
      try {
        // One batched request for every selected agent's subs + first page of
        // items, instead of 2 requests x N agents. Same per-agent shape, so the
        // merge + paging logic below is unchanged.
        const batch = await api<{
          agents: Array<{
            slug: string;
            subs: FeedSub[];
            items: FeedItem[];
            nextCursor: AgentItemsCursor | null;
          }>;
        }>("GET", buildBatchUrl(slugs));
        const perAgent = batch.agents;

        const subsMap = new Map<number, FeedSub>();
        for (const r of perAgent) {
          for (const s of r.subs) {
            const existing = subsMap.get(s.feed_id);
            if (existing) {
              existing.agent_slugs = [...(existing.agent_slugs || []), r.slug];
            } else {
              subsMap.set(s.feed_id, { ...s, agent_slugs: [r.slug] });
            }
          }
        }

        const mergedSubs = Array.from(subsMap.values());
        const mergedItems = mergeItems([], perAgent);
        setSubs(mergedSubs);
        setItems(mergedItems);
        // Seed paging state. Grouped mode never paginates further.
        const paging: Record<string, AgentPagingState> = {};
        for (const r of perAgent) {
          paging[r.slug] = {
            cursor: r.nextCursor,
            hasMore: viewMode !== "grouped" && r.nextCursor !== null,
          };
        }
        setAgentPaging(paging);
        // Refresh the offline-first cache for this selection. Skip while
        // searching — search results are a filtered view, not the default
        // list we want to paint on next open. Paging cursors are only kept
        // when the whole first page fits, so a fresh-cache open can still
        // "load more" from the right spot.
        if (!searchDebounced) {
          try {
            const complete = mergedItems.length <= ITEMS_CACHE_MAX;
            userSet(
              ITEMS_CACHE_KEY,
              JSON.stringify({
                slugsKey: [...slugs].sort().join(","),
                viewMode,
                subs: mergedSubs,
                items: mergedItems.slice(0, ITEMS_CACHE_MAX),
                paging: complete ? paging : undefined,
                fetchedAt: Date.now(),
              }),
            );
          } catch {}
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setRefreshing(false);
      }
    },
    [buildBatchUrl, mergeItems, viewMode, searchDebounced],
  );

  // Fetch the next page from every agent that still has more. Appends to
  // the accumulated items list and advances cursors. Multi-agent merge is
  // approximate near page boundaries (each agent paginates independently);
  // acceptable trade for V1 vs. a server-side merged endpoint.
  const loadMore = useCallback(async () => {
    if (viewMode === "grouped") return; // grouped mode never paginates
    if (loadingMore) return;
    const eligible = Object.entries(agentPaging).filter(([, p]) => p.hasMore);
    if (eligible.length === 0) return;
    setLoadingMore(true);
    try {
      const perAgent = await Promise.all(
        eligible.map(async ([slug, p]) => {
          const data = await api<{ items: FeedItem[]; nextCursor: AgentItemsCursor | null }>(
            "GET",
            buildItemsUrl(slug, p.cursor),
          );
          return { slug, items: data.items, nextCursor: data.nextCursor };
        }),
      );
      setItems((prev) => mergeItems(prev, perAgent));
      setAgentPaging((prev) => {
        const next = { ...prev };
        for (const r of perAgent) {
          next[r.slug] = {
            cursor: r.nextCursor,
            hasMore: r.nextCursor !== null,
          };
        }
        return next;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingMore(false);
    }
  }, [agentPaging, buildItemsUrl, loadingMore, mergeItems, viewMode]);

  // Reload whenever the agent selection, view mode, or debounced search
  // changes. All three reset pagination to page 1.
  useEffect(() => {
    const slugs = activeSlugsKey ? activeSlugsKey.split(",") : [];
    // On the very first render the selection is empty while hydration /
    // agents-load is still pending. Skip the reload then so we don't clear the
    // cache we just painted. Once load has been attempted, an empty selection
    // is a real "user deselected everything" and should clear the list.
    if (slugs.length === 0 && !loadAttempted) return;
    if (skipNextReloadRef.current) {
      skipNextReloadRef.current = false;
      return;
    }
    reloadActiveAgents(slugs);
  }, [activeSlugsKey, viewMode, searchDebounced, reloadActiveAgents, loadAttempted]);

  // Any agent still has more pages to fetch?
  const hasMoreAny = useMemo(
    () => Object.values(agentPaging).some((p) => p.hasMore),
    [agentPaging],
  );

  // Item whose detail fetch failed, so the pane can say so instead of "Loading…".
  const [detailFailedId, setDetailFailedId] = useState<number | null>(null);
  const loadItemDetail = useCallback(
    async (itemId: number, slug: string) => {
      try {
        const data = await api<ItemDetail>(
          "GET",
          `/api/feeds/items/${itemId}?agent=${encodeURIComponent(slug)}`,
        );
        setItemDetail(data);
        setDetailFailedId((id) => (id === itemId ? null : id));
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        setDetailFailedId(itemId);
      }
    },
    [],
  );

  // When the active item changes, pick a default lens for the detail pane:
  // prefer an agent that's actually read this item; when multiple have,
  // tiebreak on highest interest_score (the agent who liked it most is the
  // most natural default to chat with about it). Reset on item change so
  // the picker doesn't keep a stale slug from a previous item.
  useEffect(() => {
    if (!activeItemId) {
      setViewAgentSlug(null);
      setItemDetail(null);
      setSkipNotice(null);
      return;
    }
    const activeItem = items.find((i) => i.id === activeItemId);
    const candidateSlugs = (activeItem?.agent_slugs ?? []).filter((s) =>
      activeSlugs.has(s),
    );
    const interests = activeItem?.agent_interests ?? {};
    const ranked = [...candidateSlugs].sort(
      (a, b) => (interests[b] ?? -1) - (interests[a] ?? -1),
    );
    const next = ranked[0] || primaryAgent?.slug || null;
    setViewAgentSlug(next);
    setSkipNotice(null);
  }, [activeItemId, items, activeSlugs, primaryAgent]);

  // ─── Infinite scroll: observe a sentinel at the end of the list ───
  // The observer's root is the scrollable container, so the trigger fires
  // when the sentinel enters the visible portion of THAT div, not the
  // window. rootMargin: "200px" pre-fetches before the user hits the
  // bottom so the next batch is already streaming as they scroll.
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (viewMode === "grouped") return; // no pagination in grouped mode
    if (!hasMoreAny) return;
    const sentinel = sentinelRef.current;
    const root = scrollContainerRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            loadMore();
            break;
          }
        }
      },
      { root, rootMargin: "200px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMoreAny, viewMode, loadMore]);

  // ─── Mobile: the open item takes over the screen ───
  // Below md the list and detail can't sit side by side, so opening an item
  // hides the list and shows the detail full screen with a back arrow. A
  // history entry (same hash, feedsItem state) makes the phone's back
  // gesture close it too. The list's scroll offset is restored on close.
  const listScrollRef = useRef(0);
  const detailScrollRef = useRef<HTMLDivElement>(null);
  function openItem(id: number) {
    if (isMobileViewport()) {
      listScrollRef.current = scrollContainerRef.current?.scrollTop ?? 0;
      if ((history.state as { feedsItem?: number } | null)?.feedsItem) {
        history.replaceState({ feedsItem: id }, "", window.location.hash || "#");
      } else {
        history.pushState({ feedsItem: id }, "", window.location.hash || "#");
      }
    }
    setActiveItemId(id);
  }
  function closeItem() {
    if ((history.state as { feedsItem?: number } | null)?.feedsItem) {
      history.back(); // popstate listener clears the item
    } else {
      setActiveItemId(null);
    }
  }
  useEffect(() => {
    function onPop(e: PopStateEvent) {
      const id = (e.state as { feedsItem?: number } | null)?.feedsItem;
      setActiveItemId(id ?? null);
    }
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  // Remounting on an item entry (Back from another view) reopens that item on
  // mobile so the next Back closes it. Elsewhere, and when the viewport widens
  // past mobile, the entry's state is nulled so a later Back just closes the item.
  useEffect(() => {
    const clearStale = () => {
      if ((history.state as { feedsItem?: number } | null)?.feedsItem) {
        history.replaceState(null, "", window.location.hash || "#");
      }
    };
    const pending = (history.state as { feedsItem?: number } | null)?.feedsItem;
    let raf = 0;
    if (pending && isMobileViewport()) {
      // Deferred a frame: setState directly in an effect body cascades renders (react-hooks/set-state-in-effect).
      raf = requestAnimationFrame(() => setActiveItemId(pending));
    } else {
      clearStale();
    }
    const mq = window.matchMedia?.(MOBILE_QUERY);
    const onChange = () => {
      if (!mq?.matches) clearStale();
    };
    mq?.addEventListener?.("change", onChange);
    return () => {
      cancelAnimationFrame(raf);
      mq?.removeEventListener?.("change", onChange);
    };
  }, []);
  useLayoutEffect(() => {
    if (activeItemId === null) {
      if (isMobileViewport() && scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop = listScrollRef.current;
      }
    } else if (detailScrollRef.current) {
      detailScrollRef.current.scrollTop = 0;
    }
  }, [activeItemId]);

  // Whenever the view-agent (or active item) changes, fetch the detail
  // through that agent's lens.
  useEffect(() => {
    if (activeItemId && viewAgentSlug) {
      loadItemDetail(activeItemId, viewAgentSlug);
    } else if (!activeItemId) {
      setItemDetail(null);
    }
  }, [activeItemId, viewAgentSlug, loadItemDetail]);

  // ─── Actions ───

  // Subscription mutations target a single agent. In multi-agent mode they
  // operate on the primary (first selected) agent — the + drawer is hidden
  // in that mode, but unsubscribe (per-source ⋯ menu) still routes through
  // the agent that actually owns that subscription.
  async function handleSubscribe() {
    if (!canManage || !primaryAgent || !subInput.trim()) return;
    setBusy("Subscribing…");
    setError(null);
    try {
      await api("POST", "/api/feeds", {
        agentSlug: primaryAgent.slug,
        url: subInput.trim(),
      });
      setSubInput("");
      await reloadActiveAgents(Array.from(activeSlugs));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function handleUnsubscribe(feedId: number) {
    if (!canManage || activeSlugs.size === 0) return;
    // Find which selected agents actually subscribe to this feed; in
    // multi-agent mode this is just the union across them all.
    const sub = subs.find((s) => s.feed_id === feedId);
    const slugs = sub?.agent_slugs || (primaryAgent ? [primaryAgent.slug] : []);
    if (slugs.length === 0) return;
    const label =
      slugs.length > 1
        ? `Unsubscribe this feed from ${slugs.length} agents?`
        : "Unsubscribe this feed from the agent?";
    if (!confirm(label)) return;
    setBusy("Unsubscribing…");
    try {
      await Promise.all(
        slugs.map((slug) =>
          api(
            "DELETE",
            `/api/feeds?agent=${encodeURIComponent(slug)}&feedId=${feedId}`,
          ),
        ),
      );
      await reloadActiveAgents(Array.from(activeSlugs));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function handleWatchMode(feedId: number, watchMode: "never" | "auto" | "always") {
    if (!canManage || !primaryAgent || isMultiAgent) return;
    setBusy("Saving…");
    setError(null);
    try {
      await api("PATCH", "/api/feeds", {
        agentSlug: primaryAgent.slug,
        feedId,
        watch_mode: watchMode,
      });
      await reloadActiveAgents(Array.from(activeSlugs));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function handleRefresh() {
    if (!canManage || activeSlugs.size === 0) return;
    setBusy(
      activeSlugs.size > 1
        ? `Refreshing feeds for ${activeSlugs.size} agents…`
        : "Refreshing feeds…",
    );
    setError(null);
    try {
      await Promise.all(
        Array.from(activeSlugs).map((slug) =>
          api("POST", "/api/feeds/refresh", { agentSlug: slug }),
        ),
      );
      await reloadActiveAgents(Array.from(activeSlugs));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  const busyLabel: Record<"skim" | "read" | "deep" | "reprocess", string> = {
    skim: "Skimming…",
    read: "Reading…",
    deep: "Deep reading (two passes)…",
    reprocess: "Re-fetching fresh content & deep-reading…",
  };

  // Read / Reprocess always act on the view-agent (whose lens is currently
  // shown in the detail pane), even when multiple agents are selected.
  async function handleReadCurrentItem(depth: "skim" | "read" | "deep") {
    if (!canManage || !viewAgentSlug || !activeItemId) return;
    setBusy(busyLabel[depth]);
    setError(null);
    setSkipNotice(null);
    try {
      const result = await api<ProcessResult>("POST", "/api/feeds/process", {
        agentSlug: viewAgentSlug,
        itemId: activeItemId,
        depth,
      });
      if (result.status === "skipped") {
        setSkipNotice(result.error || "Skipped (no content to process)");
      }
      await Promise.all([
        reloadActiveAgents(Array.from(activeSlugs)),
        loadItemDetail(activeItemId, viewAgentSlug),
      ]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function handleReprocessContent() {
    if (!canManage || !activeItemId || !viewAgentSlug) return;
    setBusy(busyLabel.reprocess);
    setError(null);
    setSkipNotice(null);
    try {
      // force=true tells ensureItemContent to bypass content_text cache and
      // re-fetch the article from the source URL, picking up any edits.
      const result = await api<ProcessResult>("POST", "/api/feeds/process", {
        agentSlug: viewAgentSlug,
        itemId: activeItemId,
        depth: "deep",
        force: true,
      });
      if (result.status === "skipped") {
        setSkipNotice(result.error || "Skipped (no content to process)");
      }
      await Promise.all([
        reloadActiveAgents(Array.from(activeSlugs)),
        loadItemDetail(activeItemId, viewAgentSlug),
      ]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  // Toggle an agent's pill. Clicking the only selected pill clears the
  // selection — explicit empty state is better than forcing a single agent.
  function toggleAgent(slug: string) {
    setActiveSlugs((prev) => {
      const next = new Set(prev);
      if (next.has(slug)) next.delete(slug);
      else next.add(slug);
      return next;
    });
    setActiveItemId(null);
  }

  // ─── Render ───

  return (
    <div className="flex h-full min-h-0 flex-col text-sm">
      {/* Top: agent picker + actions */}
      <header className={`${activeItemId ? "hidden md:flex" : "flex"} flex-wrap items-center gap-2 border-b px-4 py-2.5`} style={{ borderColor: "var(--fg-elevated-border)" }}>
        {feedsEnabledAgents.length === 0 ? (
          <span className="text-xs opacity-60">
            No agents have feeds enabled. Add{" "}
            <code className="rounded bg-current/10 px-1">feeds: enabled</code> to
            their identity.md frontmatter and re-sync.
          </span>
        ) : (
          <div className="-mx-4 flex min-w-0 flex-1 items-center gap-1 overflow-x-auto px-4 [scrollbar-width:none] md:mx-0 md:flex-wrap md:overflow-visible md:px-0">
            {feedsEnabledAgents.map((a) => {
              const active = activeSlugs.has(a.slug);
              return (
                <button
                  key={a.slug}
                  onClick={() => toggleAgent(a.slug)}
                  className={`flex shrink-0 items-center gap-1 rounded-full border px-3 py-1 text-xs transition ${active ? "" : "opacity-60 hover:opacity-100"}`}
                  style={{
                    borderColor: active && a.emoji ? "var(--fg-accent)" : "var(--fg-elevated-border)",
                    background: active ? "var(--fg-accent-subtle-bg)" : "transparent",
                    color: active ? "var(--fg-text)" : "var(--fg-text-muted)",
                  }}
                  type="button"
                  aria-pressed={active}
                  title={active ? `Hide ${cleanAgentName(a.name, a.emoji)}` : `Show ${cleanAgentName(a.name, a.emoji)}`}
                >
                  <span>{a.emoji || "🤖"}</span>
                  <span>{cleanAgentName(a.name, a.emoji)}</span>
                </button>
              );
            })}
          </div>
        )}
      </header>

      {error && (
        <div className="border-b px-4 py-2 text-xs" style={{ background: "color-mix(in srgb, #ef4444 12%, transparent)", borderColor: "var(--fg-elevated-border)", color: "#ef4444" }}>
          {error}
        </div>
      )}
      {/* Busy state is shown in the item detail pane (below the action
          buttons) so it sits next to the thing being acted on. Errors stay
          at the top so they're not missed when scrolled away from. */}

      {activeAgents.length > 0 ? (
        <div
          className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)] md:grid-cols-[var(--feeds-list-w,_38%)_1fr]"
          style={{ "--feeds-list-w": `${listWidth}px` } as CSSProperties}
        >
          {/* Left pane: subs + items */}
          <aside className={`relative min-h-0 flex-col overflow-y-auto border-r ${activeItemId ? "hidden md:flex" : "flex"}`} style={{ borderColor: "var(--fg-elevated-border)" }}>
            {/* Drag handle on the right edge (desktop only). Mirrors the
                workspace sidebar handle: 6px-wide invisible strip overlaid on
                the border that captures mousedown and resizes the grid
                template via the --feeds-list-w CSS variable. */}
            <div
              className="absolute right-0 top-0 bottom-0 z-20 hidden w-1.5 md:block"
              onMouseDown={onListDragStart}
              style={{ cursor: "col-resize" }}
              title="Drag to resize"
            />
            {/* Toolbar: search + action buttons */}
            <div className="border-b px-3 py-2" style={{ borderColor: "var(--fg-elevated-border)" }}>
              <div className="flex items-center gap-1.5">
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search items…"
                  className="flex-1 rounded border bg-transparent px-2 py-1 text-sm"
                  style={{ borderColor: "var(--fg-elevated-border)" }}
                />
                {canManage && !isMultiAgent && (
                  <button
                    onClick={() => setSubOpen((v) => !v)}
                    className="rounded border px-2 py-1 text-sm hover:bg-current/10"
                    style={{ borderColor: "var(--fg-elevated-border)" }}
                    disabled={!!busy}
                    type="button"
                    title="Add a feed subscription"
                  >
                    {subOpen ? "×" : "+"}
                  </button>
                )}
                {canManage && (
                  <button
                    onClick={handleRefresh}
                    className="rounded border px-2 py-1 text-sm hover:bg-current/10"
                    style={{ borderColor: "var(--fg-elevated-border)" }}
                    disabled={!!busy}
                    type="button"
                    title="Poll feed XML for new items"
                  >
                    ↻
                  </button>
                )}
              </div>
              {canManage && subOpen && (
                <div className="mt-2 flex gap-1.5">
                  <input
                    type="text"
                    value={subInput}
                    onChange={(e) => setSubInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleSubscribe();
                    }}
                    autoFocus
                    placeholder="Feed or site URL — autodiscovery finds the feed"
                    className="flex-1 rounded border bg-transparent px-2 py-1 text-sm"
                    style={{ borderColor: "var(--fg-elevated-border)" }}
                    disabled={!!busy}
                  />
                  <button
                    onClick={handleSubscribe}
                    className="rounded border px-2 py-1 text-sm hover:bg-current/10"
                    style={{ borderColor: "var(--fg-elevated-border)" }}
                    disabled={!!busy || !subInput.trim()}
                    type="button"
                  >
                    Add
                  </button>
                </div>
              )}
              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-xs opacity-60">
                <span>
                  {subs.length} feed{subs.length === 1 ? "" : "s"} · {items.length}
                  {hasMoreAny ? "+" : ""} items
                  {isMultiAgent && ` · ${activeAgents.length} agents`}
                </span>
                <div
                  className="inline-flex items-center gap-0.5 rounded-full border px-0.5 py-0.5"
                  style={{ borderColor: "var(--fg-elevated-border)" }}
                  role="tablist"
                  aria-label="View mode"
                >
                  {(["top", "recent", "grouped"] as const).map((mode) => {
                    const labels: Record<typeof mode, string> = {
                      top: "★ Top",
                      recent: "Recent",
                      grouped: "By source",
                    };
                    const titles: Record<typeof mode, string> = {
                      top: `Reverse-chronological, items scored ≥ ${TOP_INTEREST_THRESHOLD}/10`,
                      recent: "Latest items across all feeds",
                      grouped: "Group by source (collapsible)",
                    };
                    const active = viewMode === mode;
                    return (
                      <button
                        key={mode}
                        onClick={() => setViewMode(mode)}
                        className="rounded-full px-2 py-0.5 text-xs"
                        style={{
                          background: active ? "var(--fg-accent-subtle-bg)" : "transparent",
                          color: active ? "var(--fg-text)" : "var(--fg-text-muted)",
                        }}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        title={titles[mode]}
                      >
                        {labels[mode]}
                      </button>
                    );
                  })}
                </div>
                <LayoutToggle value={layoutMode} onChange={pickLayout} />
              </div>
            </div>

            {/* Background-refresh indicator. Sits above the (cached) list so
                the user knows new items are loading without the list going
                blank. Pinned — does not scroll with the items. */}
            {refreshing && (
              <div
                className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-xs"
                style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
                role="status"
                aria-live="polite"
              >
                <span
                  className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent"
                  aria-hidden="true"
                />
                Refreshing feed…
              </div>
            )}

            {/* Items list — view mode picks grouped/recent/top */}
            <div className="flex-1 overflow-y-auto" ref={scrollContainerRef}>
              {viewMode !== "grouped" ? (
                flatItems.length === 0 ? (
                  <div className="p-3 text-sm opacity-50">
                    {subs.length === 0
                      ? "No subscriptions yet. Click + above to add one."
                      : search
                        ? `No matches for "${search}".`
                        : viewMode === "top"
                          ? "No scored items yet. Skim or Read items to populate."
                          : "No items yet. Click ↻ to refresh."}
                  </div>
                ) : (
                  <>
                    {layoutMode === "cards" ? (
                      <ul className={CARD_GRID_CLASS}>
                        {flatItems.map((i) => (
                          <FeedItemCard
                            key={i.id}
                            item={i}
                            active={i.id === activeItemId}
                            onClick={() => openItem(i.id)}
                            agentsBySlug={isMultiAgent ? agentsBySlug : undefined}
                            scrollRoot={scrollContainerRef}
                          />
                        ))}
                      </ul>
                    ) : (
                      <ul>
                        {flatItems.map((i) => (
                          <FeedItemRow
                            key={i.id}
                            item={i}
                            active={i.id === activeItemId}
                            onClick={() => openItem(i.id)}
                            showSource
                            indent={false}
                            agentsBySlug={isMultiAgent ? agentsBySlug : undefined}
                          />
                        ))}
                      </ul>
                    )}
                    {/* Infinite-scroll sentinel + status. The sentinel is a
                        zero-height div that IntersectionObserver watches; when
                        it enters the viewport (with 200px margin) loadMore()
                        fires. The status row below is purely cosmetic feedback. */}
                    <div ref={sentinelRef} aria-hidden="true" />
                    {hasMoreAny && (
                      <div className="p-3 text-center text-xs opacity-50">
                        {loadingMore ? "Loading more…" : "Scroll for more"}
                      </div>
                    )}
                    {!hasMoreAny && flatItems.length >= PAGE_SIZE && (
                      <div className="p-3 text-center text-xs opacity-40">
                        End of feed
                      </div>
                    )}
                  </>
                )
              ) : groupedItems.length === 0 ? (
                <div className="p-3 text-sm opacity-50">
                  {subs.length === 0
                    ? "No subscriptions yet. Click + above to add one."
                    : search
                      ? `No matches for "${search}".`
                      : "No items yet. Click ↻ to refresh."}
                </div>
              ) : (
                <ul>
                  {groupedItems.map((group) => {
                    const expanded = expandedFeedIds.has(group.feedId);
                    const unreadCount = group.items.filter((i) => !i.max_depth).length;
                    const menuOpen = openMenuFeedId === group.feedId;
                    return (
                      <li
                        key={group.feedId}
                        className="border-b"
                        style={{ borderColor: "var(--fg-elevated-border)" }}
                      >
                        <div className="relative flex items-center hover:bg-current/5">
                          <button
                            onClick={() => toggleFeed(group.feedId)}
                            className="flex flex-1 min-w-0 items-center gap-2 px-3 py-2 text-left text-sm"
                            type="button"
                            aria-expanded={expanded}
                          >
                            <span
                              className="inline-block w-3 shrink-0 text-center opacity-50"
                              aria-hidden="true"
                            >
                              {expanded ? "▾" : "▸"}
                            </span>
                            <span className="flex-1 truncate font-medium">
                              {group.feedTitle}
                            </span>
                            <span className="text-xs opacity-50">
                              {unreadCount > 0
                                ? `${unreadCount} new · ${group.items.length}`
                                : `${group.items.length}`}
                            </span>
                          </button>
                          {canManage && (
                          <div className="relative pr-2" data-feed-menu>
                            <button
                              onClick={() =>
                                setOpenMenuFeedId(menuOpen ? null : group.feedId)
                              }
                              className="rounded px-1.5 py-1 text-sm opacity-50 hover:opacity-100"
                              type="button"
                              aria-label="Source actions"
                              aria-haspopup="menu"
                              aria-expanded={menuOpen}
                              title="Source actions"
                            >
                              ⋯
                            </button>
                            {menuOpen && (
                              <div
                                role="menu"
                                className="absolute right-2 top-full z-10 mt-0.5 min-w-[140px] rounded-md border py-1 text-sm shadow-md"
                                style={{
                                  background: "var(--fg-elevated)",
                                  borderColor: "var(--fg-elevated-border)",
                                }}
                              >
                                <button
                                  role="menuitem"
                                  onClick={() => {
                                    setOpenMenuFeedId(null);
                                    handleUnsubscribe(group.feedId);
                                  }}
                                  className="block w-full px-3 py-1.5 text-left hover:bg-current/10"
                                  type="button"
                                  disabled={!!busy}
                                >
                                  Unsubscribe
                                </button>
                                {(() => {
                                  const sub = subs.find((s) => s.feed_id === group.feedId);
                                  if (!videoWatchOn || isMultiAgent || !sub || !/youtube\.com\//i.test(sub.feed_url)) return null;
                                  return (
                                    <label
                                      className="flex items-center justify-between gap-2 px-3 py-1.5"
                                      title="Whether this agent actually watches videos from this channel (vision model) after reading transcripts"
                                    >
                                      <span>Watch</span>
                                      <select
                                        value={sub.watch_mode || "never"}
                                        onChange={(e) => {
                                          setOpenMenuFeedId(null);
                                          handleWatchMode(
                                            group.feedId,
                                            e.target.value as "never" | "auto" | "always",
                                          );
                                        }}
                                        disabled={!!busy}
                                        className="rounded border bg-transparent px-1 py-0.5 text-xs"
                                        style={{ borderColor: "var(--fg-elevated-border)" }}
                                      >
                                        <option value="never">Never</option>
                                        <option value="auto">Auto</option>
                                        <option value="always">Always</option>
                                      </select>
                                    </label>
                                  );
                                })()}
                              </div>
                            )}
                          </div>
                          )}
                        </div>
                        {expanded && (layoutMode === "cards" ? (
                          <ul className={`border-t ${CARD_GRID_CLASS}`} style={{ borderColor: "var(--fg-elevated-border)" }}>
                            {group.items.map((i) => (
                              <FeedItemCard
                                key={i.id}
                                item={i}
                                active={i.id === activeItemId}
                                onClick={() => openItem(i.id)}
                                showSource={false}
                                agentsBySlug={isMultiAgent ? agentsBySlug : undefined}
                                scrollRoot={scrollContainerRef}
                              />
                            ))}
                          </ul>
                        ) : (
                          <ul className="border-t" style={{ borderColor: "var(--fg-elevated-border)" }}>
                            {group.items.map((i) => (
                              <FeedItemRow
                                key={i.id}
                                item={i}
                                active={i.id === activeItemId}
                                onClick={() => openItem(i.id)}
                                agentsBySlug={isMultiAgent ? agentsBySlug : undefined}
                              />
                            ))}
                          </ul>
                        ))}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </aside>

          {/* Right pane: item detail */}
          <main className={`min-h-0 flex-col ${activeItemId ? "flex" : "hidden md:flex"}`}>
            {activeItemId && (
              <div
                className="flex h-14 shrink-0 items-center gap-2 border-b px-2 md:hidden"
                style={{ borderColor: "var(--fg-elevated-border)" }}
              >
                <button
                  onClick={closeItem}
                  className="flex h-11 shrink-0 items-center gap-1 rounded-full border pl-2.5 pr-4 text-sm font-medium"
                  style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
                  type="button"
                  aria-label="Back to feed"
                >
                  <svg className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth={1.75} viewBox="0 0 24 24" aria-hidden="true"><path d="M15.75 19.5L8.25 12l7.5-7.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
                  Feed
                </button>
                <span className="min-w-0 flex-1 truncate text-sm" style={{ color: "var(--fg-text-muted)" }}>
                  {items.find((i) => i.id === activeItemId)?.feed_title || itemDetail?.feed?.title || ""}
                </span>
              </div>
            )}
            <div ref={detailScrollRef} className="min-h-0 flex-1 overflow-y-auto">
            {activeItemId ? (
              itemDetail ? (
                <ItemDetailPane
                  detail={itemDetail}
                  agent={viewAgent}
                  agentOptions={(() => {
                    const item = items.find((i) => i.id === activeItemId);
                    const slugs =
                      item?.agent_slugs?.filter((s) => activeSlugs.has(s)) ||
                      Array.from(activeSlugs);
                    return activeAgents.filter((a) => slugs.includes(a.slug));
                  })()}
                  viewAgentSlug={viewAgentSlug}
                  onPickAgent={setViewAgentSlug}
                  busy={busy}
                  canManage={canManage}
                  skipNotice={skipNotice}
                  onDismissSkipNotice={() => setSkipNotice(null)}
                  onSkim={() => handleReadCurrentItem("skim")}
                  onRead={() => handleReadCurrentItem("read")}
                  onDeep={() => handleReadCurrentItem("deep")}
                  onReprocess={handleReprocessContent}
                />
              ) : (
                <div className="p-4 text-sm opacity-50">
                  {detailFailedId === activeItemId ? "Couldn't load this item." : "Loading…"}
                </div>
              )
            ) : (
              <div className="flex h-full items-center justify-center p-6 text-sm opacity-50">
                {isMultiAgent
                  ? `Pick an item on the left to see ${activeAgents.length} agents' readings.`
                  : primaryAgent
                    ? `Pick an item on the left to see ${primaryAgent.emoji ? primaryAgent.emoji + " " : ""}${cleanAgentName(primaryAgent.name, primaryAgent.emoji)}'s reading.`
                    : "Pick an item on the left."}
              </div>
            )}
            </div>
          </main>
        </div>
      ) : (
        <div className="p-6 text-sm opacity-60">
          {!loadAttempted
            ? "Loading feeds…"
            : agents.length === 0
              ? (canManage ? "No agents — sync first." : "No feeds available yet.")
              : feedsEnabledAgents.length === 0
                ? "No feeds-enabled agents."
                : "Pick at least one agent above to see their feeds."}
        </div>
      )}
    </div>
  );
}

// ─── Item detail subcomponent ───

function ItemDetailPane({
  detail,
  agent,
  agentOptions,
  viewAgentSlug,
  onPickAgent,
  busy,
  canManage,
  skipNotice,
  onDismissSkipNotice,
  onSkim,
  onRead,
  onDeep,
  onReprocess,
}: {
  detail: ItemDetail;
  agent: AgentLite | null;
  /** All selected agents subscribed to this item — used by the inline lens
   *  picker. When length <= 1 the picker is hidden. */
  agentOptions: AgentLite[];
  viewAgentSlug: string | null;
  onPickAgent: (slug: string) => void;
  busy: string | null;
  canManage: boolean;
  skipNotice: string | null;
  onDismissSkipNotice: () => void;
  onSkim: () => void;
  onRead: () => void;
  onDeep: () => void;
  onReprocess: () => void;
}) {
  const { item, feed, reads, notes } = detail;
  const summaries = notes.filter((n) => n.type === "summary");
  const highlights = notes.filter((n) => n.type === "highlight");
  const takes = notes.filter((n) => n.type === "take");
  const latestRead = reads[0];
  const fullBody = item.content_text || htmlToText(item.summary || "");
  const agentLabel = agent ? cleanAgentName(agent.name, agent.emoji) : "Agent";

  return (
    <div className="flex min-h-full flex-col md:h-full md:min-h-0">
      <header className="border-b px-4 py-3" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <h1 className="text-base font-semibold leading-tight">{item.title || item.url}</h1>
        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs opacity-60">
          <span>{feed?.title || item.feed_title || ""}</span>
          {item.author && <><span>·</span><span>{item.author}</span></>}
          {item.published_at && <><span>·</span><span>{fmtRel(item.published_at)}</span></>}
          {latestRead?.interest_score !== undefined && latestRead?.interest_score !== null && (
            <><span>·</span><span style={{ color: scoreColor(latestRead.interest_score) }} title="Importance (relevance to this agent)">★ {latestRead.interest_score.toFixed(1)}</span></>
          )}
          {latestRead?.surprise_score !== undefined && latestRead?.surprise_score !== null && (
            <><span>·</span><span style={{ color: scoreColor(latestRead.surprise_score) }} title="Surprise (novelty vs. expectations)">✦ {latestRead.surprise_score.toFixed(1)}</span></>
          )}
          {item.max_depth && (
            <><span>·</span>
              <span
                className="rounded px-1.5 py-0.5 text-[10px] uppercase"
                style={{ background: "color-mix(in srgb, " + depthColor[item.max_depth] + " 16%, transparent)", color: depthColor[item.max_depth] }}
              >
                {depthBadge[item.max_depth].symbol} {depthBadge[item.max_depth].label}
              </span>
            </>
          )}
        </div>
        {agentOptions.length > 1 && (
          <div className="mt-2 flex flex-wrap items-center gap-1 text-xs">
            <span className="opacity-50">Lens:</span>
            {agentOptions.map((a) => {
              const active = a.slug === viewAgentSlug;
              return (
                <button
                  key={a.slug}
                  onClick={() => onPickAgent(a.slug)}
                  className={`flex items-center gap-1 rounded-full border px-2 py-0.5 transition ${active ? "" : "opacity-60 hover:opacity-100"}`}
                  style={{
                    borderColor: active ? "var(--fg-accent)" : "var(--fg-elevated-border)",
                    background: active ? "var(--fg-accent-subtle-bg)" : "transparent",
                    color: active ? "var(--fg-text)" : "var(--fg-text-muted)",
                  }}
                  type="button"
                  aria-pressed={active}
                  title={`Show ${cleanAgentName(a.name, a.emoji)}'s reading of this item`}
                >
                  <span>{a.emoji || "🤖"}</span>
                  <span>{cleanAgentName(a.name, a.emoji)}</span>
                </button>
              );
            })}
          </div>
        )}
        <div className="mt-2 flex flex-wrap gap-1.5">
          <a
            href={item.url}
            target="_blank"
            rel="noreferrer"
            className="rounded border px-2 py-0.5 text-xs hover:bg-current/10"
            style={{ borderColor: "var(--fg-elevated-border)" }}
          >
            View original ↗
          </a>
          {canManage && (
            <>
              <DepthButton
                label="Skim"
                depth="skim"
                currentDepth={item.max_depth}
                onClick={onSkim}
                disabled={!!busy}
              />
              <DepthButton
                label="Read"
                depth="read"
                currentDepth={item.max_depth}
                onClick={onRead}
                disabled={!!busy}
              />
              <DepthButton
                label="Deep"
                depth="deep"
                currentDepth={item.max_depth}
                onClick={onDeep}
                disabled={!!busy}
              />
            </>
          )}
          <button
            onClick={() => dispatchChatAbout({ item, feed, agent })}
            disabled={!agent}
            className="rounded border px-2 py-0.5 text-xs transition hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-40"
            style={{
              borderColor: "var(--fg-accent)",
              color: "var(--fg-accent)",
              background: "var(--fg-accent-subtle-bg)",
            }}
            type="button"
            title={
              agent
                ? `Open a new chat with ${cleanAgentName(agent.name, agent.emoji)}. They'll look this up in their reading history and load it.`
                : "Pick an agent lens first to chat about this item."
            }
          >
            💬 Chat about this
          </button>
          {canManage && (
            <button
              onClick={onReprocess}
              disabled={!!busy}
              className="rounded border px-2 py-0.5 text-xs opacity-60 hover:opacity-100"
              style={{ borderColor: "var(--fg-elevated-border)" }}
              type="button"
              title="Re-fetch the article fresh and deep-read again — picks up edits to the original post"
            >
              Reprocess
            </button>
          )}
        </div>
        {busy && (
          <div className="mt-2 flex items-center gap-2 rounded border px-2 py-1 text-xs" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-accent-subtle-bg)", color: "var(--fg-text)" }}>
            <span className="inline-block h-2 w-2 animate-pulse rounded-full" style={{ background: "var(--fg-accent)" }} />
            <span>{busy}</span>
          </div>
        )}
        {skipNotice && !busy && (
          <div
            className="mt-2 flex items-start gap-2 rounded border px-2 py-1.5 text-xs"
            style={{
              borderColor: "color-mix(in srgb, #f59e0b 40%, transparent)",
              background: "color-mix(in srgb, #f59e0b 10%, transparent)",
              color: "var(--fg-text)",
            }}
          >
            <span style={{ color: "#f59e0b" }}>⚠</span>
            <span className="flex-1 leading-snug">
              <span className="font-medium">Couldn&rsquo;t process this article.</span>{" "}
              <span className="opacity-80">{skipNotice}</span>
              <span className="mt-0.5 block opacity-60">
                The feed summary and any prior reads are still shown below.
              </span>
            </span>
            <button
              type="button"
              onClick={onDismissSkipNotice}
              className="shrink-0 opacity-50 hover:opacity-100"
              aria-label="Dismiss"
              title="Dismiss"
            >
              ✕
            </button>
          </div>
        )}
      </header>

      <div className="flex-1 px-4 py-3 space-y-4 md:overflow-y-auto">
        {/* Summary */}
        {summaries.length > 0 && (
          <section>
            <SectionLabel color={noteColor.summary}>Summary</SectionLabel>
            <div className="mt-1 space-y-2">
              {summaries.map((s) => (
                <p
                  key={s.id}
                  className="whitespace-pre-wrap leading-relaxed"
                  style={readingFontStyle}
                >
                  {s.content}
                </p>
              ))}
            </div>
          </section>
        )}

        {/* Highlights */}
        {highlights.length > 0 && (
          <section>
            <SectionLabel color={noteColor.highlight}>Highlights</SectionLabel>
            <ul className="mt-1 space-y-1" style={readingFontStyle}>
              {highlights.map((h) => {
                const cat = highlightCategoryOf(h);
                const color = highlightColor[cat];
                return (
                  <li
                    key={h.id}
                    className="border-l-2 pl-2"
                    style={{ borderColor: color }}
                    title={cat}
                  >
                    <span
                      className="mr-1.5 align-middle text-[10px] uppercase tracking-wide opacity-70"
                      style={{ color }}
                    >
                      {cat}
                    </span>
                    {h.content}
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {/* Take (X's Take) */}
        {takes.length > 0 && (
          <section>
            <SectionLabel color={noteColor.take}>{agentLabel}&rsquo;s Take</SectionLabel>
            <div className="mt-1 space-y-2">
              {takes.map((t) => (
                <p
                  key={t.id}
                  className="whitespace-pre-wrap leading-relaxed"
                  style={readingFontStyle}
                >
                  {t.content}
                </p>
              ))}
            </div>
          </section>
        )}

        {/* Full Text */}
        <section>
          <SectionLabel color="var(--fg-text-muted)">
            Full Text{item.content_text ? "" : " (feed summary only — read to fetch)"}
          </SectionLabel>
          <div
            className="mt-1 whitespace-pre-wrap leading-relaxed"
            style={{ ...readingFontStyle, color: "var(--fg-text-secondary)" }}
          >
            {fullBody
              ? renderBodyWithHighlights(fullBody, highlights)
              : <span className="opacity-50">No content yet. Click Read or Deep to fetch the full article.</span>}
          </div>
        </section>

        {/* Reading history */}
        {reads.length > 0 && (
          <section className="border-t pt-3" style={{ borderColor: "var(--fg-elevated-border)" }}>
            <SectionLabel color="var(--fg-text-muted)">Reading history</SectionLabel>
            <ul className="mt-1 space-y-1">
              {reads.map((r) => (
                <li key={r.id} className="flex items-start gap-2 text-xs">
                  <span
                    className="rounded px-1.5 py-0.5 text-[10px] uppercase"
                    style={{ background: "var(--fg-elevated)", color: depthColor[r.read_mode] }}
                  >
                    {r.read_mode}
                  </span>
                  {r.interest_score !== null && r.interest_score !== undefined && (
                    <span className="opacity-60" title="Importance">★ {r.interest_score.toFixed(1)}</span>
                  )}
                  {r.surprise_score !== null && r.surprise_score !== undefined && (
                    <span className="opacity-60" title="Surprise">✦ {r.surprise_score.toFixed(1)}</span>
                  )}
                  <span className="flex-1 opacity-80">{r.brief || ""}</span>
                  <span className="opacity-40">{fmtRel(r.read_at)}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}

function SectionLabel({ children, color }: { children: React.ReactNode; color: string }) {
  return (
    <div className="text-xs font-semibold uppercase tracking-wide" style={{ color }}>
      {children}
    </div>
  );
}

/**
 * Excerpt used in the collapsed/expanded item card. Prefers the agent's own
 * skim/read brief, then the feed-provided summary. Strips HTML and clips.
 */
function itemExcerpt(item: FeedItem, max = 160): string {
  const raw = item.latest_brief || item.summary || "";
  if (!raw) return "";
  const clean = htmlToText(raw);
  if (clean.length <= max) return clean;
  return clean.slice(0, max - 1).trimEnd() + "…";
}

function scoreColor(n: number | null | undefined): string {
  if (n === null || n === undefined) return "var(--fg-text-dim)";
  if (n >= 7) return "#10b981";
  if (n >= 5) return "var(--fg-text-muted)";
  return "var(--fg-text-dim)";
}

/**
 * Content-quality decoration for the leading list-row indicator. Returns
 * null for "good" / unknown so the indicator falls back to the depth badge.
 *
 *   thin       → amber tilde (too short to deep-read)
 *   empty      → muted slashed-circle (extraction failed)
 *   paywalled  → muted slashed-circle (paywalled stub)
 */
function qualityIndicator(
  quality: "good" | "thin" | "empty" | "paywalled" | null | undefined,
  wordCount: number | null | undefined,
): { symbol: string; color: string; label: string } | null {
  if (!quality || quality === "good") return null;
  if (quality === "thin") {
    return {
      symbol: "~",
      color: "#f59e0b",
      label: wordCount ? `Thin content (${wordCount} words)` : "Thin content",
    };
  }
  if (quality === "paywalled") {
    return { symbol: "⊘", color: "var(--fg-text-muted)", label: "Paywalled" };
  }
  return { symbol: "⊘", color: "var(--fg-text-dim)", label: "No content extracted" };
}

function FeedItemRow({
  item,
  active,
  onClick,
  showSource = false,
  indent = true,
  agentsBySlug,
}: {
  item: FeedItem;
  active: boolean;
  onClick: () => void;
  /** Show source name in meta line — true for ungrouped views. */
  showSource?: boolean;
  /** Indent (pl-7) to align under a group's collapse-arrow column. */
  indent?: boolean;
  /** Lookup for emoji badges. Pass undefined to skip the per-row badges. */
  agentsBySlug?: Map<string, AgentLite>;
}) {
  const interest = item.max_interest;
  const surprise = item.max_surprise;
  const badge = item.max_depth ? depthBadge[item.max_depth] : null;
  const excerpt = itemExcerpt(item);
  const quality = item.content_quality;
  const qualityBadge = qualityIndicator(quality, item.word_count);
  const depthLabel = badge ? badge.label : "Unread";
  const indicatorTitle = qualityBadge
    ? `${qualityBadge.label} · ${depthLabel}`
    : depthLabel;
  const indicatorSymbol = qualityBadge
    ? qualityBadge.symbol
    : badge
      ? badge.symbol
      : "·";
  const indicatorColor = qualityBadge
    ? qualityBadge.color
    : item.max_depth
      ? depthColor[item.max_depth]
      : "var(--fg-text-dim)";
  return (
    <li>
      <button
        onClick={onClick}
        className={`block w-full border-b ${indent ? "pl-7" : "pl-3"} pr-3 py-2 text-left text-sm hover:bg-current/5`}
        style={{
          borderColor: "var(--fg-elevated-border)",
          background: active ? "var(--fg-accent-subtle-bg)" : "transparent",
        }}
        type="button"
      >
        <div className="flex items-start gap-2">
          <span
            className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[10px]"
            style={{
              color: indicatorColor,
              background:
                qualityBadge || item.max_depth
                  ? "color-mix(in srgb, currentColor 12%, transparent)"
                  : "transparent",
            }}
            title={indicatorTitle}
            aria-label={indicatorTitle}
          >
            {indicatorSymbol}
          </span>
          <div className="min-w-0 flex-1">
            <div
              className="truncate font-medium"
              style={{
                color: active
                  ? "var(--fg-text)"
                  : item.max_depth
                    ? "var(--fg-text-muted)"
                    : "var(--fg-text)",
              }}
            >
              {item.title || item.url}
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs opacity-60">
              {agentsBySlug && (item.agent_slugs?.length || 0) > 1 && (
                <>
                  <span
                    className="inline-flex items-center gap-0.5"
                    title={
                      item.agent_slugs!
                        .map((s) => {
                          const a = agentsBySlug.get(s);
                          return a ? cleanAgentName(a.name, a.emoji) : s;
                        })
                        .join(", ")
                    }
                  >
                    {item.agent_slugs!.map((s) => {
                      const a = agentsBySlug.get(s);
                      if (!a) return null;
                      return <span key={s}>{a.emoji || "🤖"}</span>;
                    })}
                  </span>
                  <span>·</span>
                </>
              )}
              {showSource && item.feed_title && (
                <>
                  <span className="truncate" style={{ maxWidth: "60%" }}>{item.feed_title}</span>
                  <span>·</span>
                </>
              )}
              <span>{fmtRel(item.published_at)}</span>
              {interest !== null && (
                <>
                  <span>·</span>
                  <span style={{ color: scoreColor(interest) }} title="Importance (relevance to this agent)">
                    ★ {interest.toFixed(1)}
                  </span>
                </>
              )}
              {surprise !== null && surprise !== undefined && (
                <>
                  <span>·</span>
                  <span style={{ color: scoreColor(surprise) }} title="Surprise (novelty vs. expectations)">
                    ✦ {surprise.toFixed(1)}
                  </span>
                </>
              )}
            </div>
            {excerpt && (
              <div
                className="mt-1 line-clamp-2 text-xs leading-snug"
                style={{ color: "var(--fg-text-secondary)" }}
              >
                {excerpt}
              </div>
            )}
          </div>
        </div>
      </button>
    </li>
  );
}

// ─── Card layout (image on top, title below) ───

const CARD_GRID_CLASS = "grid grid-cols-[repeat(auto-fill,minmax(min(100%,260px),1fr))] gap-3 p-3";

function LayoutToggle({
  value,
  onChange,
}: {
  value: "list" | "cards";
  onChange: (mode: "list" | "cards") => void;
}) {
  const options = [
    {
      mode: "list" as const,
      label: "List",
      icon: <path d="M8.25 6.75h12M8.25 12h12m-12 5.25h12M3.75 6.75h.01M3.75 12h.01m-.01 5.25h.01" strokeLinecap="round" strokeLinejoin="round" />,
    },
    {
      mode: "cards" as const,
      label: "Cards",
      icon: <path d="M4.5 4.5h15v8.25h-15zM4.5 16.5h15M4.5 19.5h9" strokeLinecap="round" strokeLinejoin="round" />,
    },
  ];
  return (
    <div
      className="inline-flex items-center gap-0.5 rounded-full border px-0.5 py-0.5"
      style={{ borderColor: "var(--fg-elevated-border)" }}
      role="group"
      aria-label="Layout"
    >
      {options.map((o) => {
        const active = value === o.mode;
        return (
          <button
            key={o.mode}
            onClick={() => onChange(o.mode)}
            className="flex h-6 w-7 items-center justify-center rounded-full"
            style={{
              background: active ? "var(--fg-accent-subtle-bg)" : "transparent",
              color: active ? "var(--fg-text)" : "var(--fg-text-muted)",
            }}
            type="button"
            aria-pressed={active}
            aria-label={o.label}
            title={o.label}
          >
            <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24" aria-hidden="true">
              {o.icon}
            </svg>
          </button>
        );
      })}
    </div>
  );
}

function youtubeId(url: string): string | null {
  const m = url.match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([\w-]{11})/i);
  return m ? m[1] : null;
}

// Social-image lookups via /api/feeds/og-image, cached for the session and
// limited to a few in flight so a long list doesn't stampede the server.
const ogCache = new Map<string, string | null>();
const ogInflight = new Map<string, Promise<string | null>>();
const ogQueue: Array<() => void> = [];
let ogActive = 0;
const OG_CONCURRENCY = 4;

function ogRunNext() {
  while (ogActive < OG_CONCURRENCY && ogQueue.length) {
    ogActive += 1;
    ogQueue.shift()!();
  }
}

function fetchOgImage(url: string): Promise<string | null> {
  if (ogCache.has(url)) return Promise.resolve(ogCache.get(url)!);
  const pending = ogInflight.get(url);
  if (pending) return pending;
  const p = new Promise<string | null>((resolve) => {
    ogQueue.push(() => {
      fetch(`/api/feeds/og-image?url=${encodeURIComponent(url)}`)
        .then((r) => (r.ok ? r.json() : { image: null }))
        .then((d: { image?: string | null }) => d.image || null)
        .catch(() => null)
        .then((image) => {
          ogCache.set(url, image);
          ogInflight.delete(url);
          ogActive -= 1;
          ogRunNext();
          resolve(image);
        });
    });
    ogRunNext();
  });
  ogInflight.set(url, p);
  return p;
}

/** Card image for an item: YouTube thumbnail directly, else the page's og:image once the card nears the viewport. */
function useCardImage(
  item: FeedItem,
  ref: React.RefObject<HTMLElement | null>,
  scrollRoot?: React.RefObject<HTMLElement | null>,
): string | null {
  const yt = youtubeId(item.url);
  const direct = yt ? `https://i.ytimg.com/vi/${yt}/hqdefault.jpg` : null;
  const [fetched, setFetched] = useState<{ url: string; image: string | null } | null>(null);
  useEffect(() => {
    if (direct || ogCache.has(item.url)) return;
    const el = ref.current;
    if (!el) return;
    let cancelled = false;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        observer.disconnect();
        fetchOgImage(item.url).then((img) => {
          if (!cancelled) setFetched({ url: item.url, image: img });
        });
      },
      { root: scrollRoot?.current ?? null, rootMargin: "400px" },
    );
    observer.observe(el);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [item.url, direct, ref, scrollRoot]);
  if (direct) return direct;
  if (fetched?.url === item.url) return fetched.image;
  return ogCache.get(item.url) ?? null;
}

function sourceHue(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return h;
}

function FeedItemCard({
  item,
  active,
  onClick,
  showSource = true,
  agentsBySlug,
  scrollRoot,
}: {
  item: FeedItem;
  active: boolean;
  onClick: () => void;
  showSource?: boolean;
  agentsBySlug?: Map<string, AgentLite>;
  /** Scrolling list container, so image look-ahead measures against it. */
  scrollRoot?: React.RefObject<HTMLElement | null>;
}) {
  const ref = useRef<HTMLLIElement>(null);
  const image = useCardImage(item, ref, scrollRoot);
  const [failed, setFailed] = useState<string | null>(null);
  const showImage = image && failed !== image;
  const source = item.feed_title || (() => {
    try {
      return new URL(item.url).hostname.replace(/^www\./, "");
    } catch {
      return "";
    }
  })();
  const hue = sourceHue(source || item.url);
  const tint = `hsl(${hue} 55% 50%)`;
  const badge = item.max_depth ? depthBadge[item.max_depth] : null;
  const qualityBadge = qualityIndicator(item.content_quality, item.word_count);
  const interest = item.max_interest;
  const surprise = item.max_surprise;
  const multi = agentsBySlug && (item.agent_slugs?.length || 0) > 1;

  return (
    <li ref={ref} className="min-w-0">
      <button
        onClick={onClick}
        className="flex h-full w-full flex-col overflow-hidden rounded-xl border text-left transition hover:brightness-[1.03]"
        style={{
          borderColor: active ? "var(--fg-accent)" : "var(--fg-elevated-border)",
          background: active ? "var(--fg-accent-subtle-bg)" : "var(--fg-elevated, transparent)",
        }}
        type="button"
      >
        <div
          className="relative aspect-[16/9] w-full shrink-0 overflow-hidden"
          style={{ background: `color-mix(in srgb, ${tint} 18%, var(--fg-page-bg, transparent))` }}
        >
          {showImage ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={image}
              alt=""
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
              onError={() => setFailed(image)}
              className="h-full w-full object-cover"
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center" aria-hidden="true">
              <span className="text-4xl font-semibold opacity-70" style={{ color: tint }}>
                {(source || "?").replace(/^the\s+/i, "").charAt(0).toUpperCase()}
              </span>
            </div>
          )}
          {(badge || qualityBadge) && (
            <span
              className="absolute left-2 top-2 rounded-full px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-white"
              style={{ background: "rgb(0 0 0 / 0.6)" }}
              title={qualityBadge ? qualityBadge.label : badge!.label}
            >
              {qualityBadge ? `${qualityBadge.symbol} ${qualityBadge.label}` : `${badge!.symbol} ${badge!.label}`}
            </span>
          )}
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-1.5 px-3 pb-3 pt-2.5">
          <div className="flex min-w-0 items-center gap-1.5 text-xs" style={{ color: "var(--fg-text-muted)" }}>
            {showSource && source && (
              <>
                <span className="truncate font-medium">{source}</span>
                <span aria-hidden="true">·</span>
              </>
            )}
            <span className="shrink-0">{fmtRel(item.published_at)}</span>
          </div>
          <div
            className="line-clamp-3 text-[15px] font-semibold leading-snug"
            style={{ color: item.max_depth && !active ? "var(--fg-text-muted)" : "var(--fg-text)" }}
          >
            {item.title || item.url}
          </div>
          {(interest !== null || (surprise !== null && surprise !== undefined) || multi) && (
            <div className="mt-auto flex flex-wrap items-center gap-x-2 gap-y-0.5 pt-0.5 text-xs">
              {interest !== null && (
                <span style={{ color: scoreColor(interest) }} title="Importance (relevance to this agent)">
                  ★ {interest.toFixed(1)}
                </span>
              )}
              {surprise !== null && surprise !== undefined && (
                <span style={{ color: scoreColor(surprise) }} title="Surprise (novelty vs. expectations)">
                  ✦ {surprise.toFixed(1)}
                </span>
              )}
              {multi && (
                <span className="ml-auto inline-flex items-center gap-0.5">
                  {item.agent_slugs!.map((s) => {
                    const a = agentsBySlug!.get(s);
                    return a ? <span key={s} title={cleanAgentName(a.name, a.emoji)}>{a.emoji || "🤖"}</span> : null;
                  })}
                </span>
              )}
            </div>
          )}
        </div>
      </button>
    </li>
  );
}

const DEPTH_ORDER: Record<"skim" | "read" | "deep", number> = {
  skim: 1,
  read: 2,
  deep: 3,
};

/**
 * Skim/Read/Deep button with a border that fills in once the current
 * item has been read at this depth (or deeper). Solid border = this depth
 * already done. Dashed border = current item's deepest level (encouraging
 * the next step). No border = not yet done at this depth.
 */
function DepthButton({
  label,
  depth,
  currentDepth,
  onClick,
  disabled,
}: {
  label: string;
  depth: "skim" | "read" | "deep";
  currentDepth: "skim" | "read" | "deep" | null;
  onClick: () => void;
  disabled: boolean;
}) {
  const cur = currentDepth ? DEPTH_ORDER[currentDepth] : 0;
  const my = DEPTH_ORDER[depth];
  const done = cur >= my;
  const isDeepest = currentDepth === depth;
  const color = depthColor[depth];
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="rounded px-2 py-0.5 text-xs hover:bg-current/10 disabled:opacity-50"
      style={{
        border: done ? `2px solid ${color}` : `1px dashed var(--fg-elevated-border)`,
        color,
        background: isDeepest ? "color-mix(in srgb, currentColor 8%, transparent)" : "transparent",
      }}
      type="button"
      title={
        done
          ? `Already ${depth}-read. Click to re-${depth}.`
          : `${depth.charAt(0).toUpperCase() + depth.slice(1)} this item`
      }
    >
      {label}
      {done ? " ✓" : ""}
    </button>
  );
}

// ─── Dashboard widget preview card ───

// Stats shape mirrors lib/feeds.ts FeedsStats. Duplicated here as a type-only
// contract so the widget renders cleanly without importing server-only modules.
type DashPeriod = { added: number; consumed: number; skim: number; read: number; deep: number };
type DashActivity = {
  type: "consumed";
  title: string | null;
  source: string | null;
  url: string;
  interest_score: number | null;
  surprise_score: number | null;
  brief: string | null;
  summary: string | null;
  agent_slug: string;
  agent_name: string | null;
  agent_emoji: string | null;
  read_mode: "skim" | "read" | "deep";
  read_at: string;
};
type DashStats = {
  generated_at: string;
  last_read_at: string | null;
  entries: {
    total: number;
    unread: number;
    today: DashPeriod;
    week: DashPeriod;
    alltime: DashPeriod;
  };
  feeds: { total: number; healthy: number; erroring: number; empty: number };
  reading_list: {
    total: number;
    unread: number;
    read: number;
    skipped: number;
    today: { added: number; consumed: number };
    week: { added: number; consumed: number };
  };
  health: {
    no_content: { today: number; week: number; total: number };
    thin_content: { today: number; week: number; total: number };
    dead_feeds: Array<{
      feed_id: number;
      title: string | null;
      url: string;
      last_status: string | null;
      last_error: string | null;
    }>;
  };
  recent_activity: DashActivity[];
};

function relTime(iso: string | null): string {
  if (!iso) return "";
  const age = (Date.now() - new Date(iso).getTime()) / 1000;
  if (age < 60) return "now";
  if (age < 3600) return `${Math.round(age / 60)}m ago`;
  if (age < 86400) return `${Math.round(age / 3600)}h ago`;
  return `${Math.round(age / 86400)}d ago`;
}

const DOT_COLORS: Record<"skim" | "read" | "deep", string> = {
  skim: "#6b7280",
  read: "var(--fg-accent, #22d3ee)",
  deep: "#f59e0b",
};

function FeedsActivityStrip({ items }: { items: DashActivity[] }) {
  const slots = 52;
  const visible = items.slice(0, slots);
  const empties = Math.max(0, slots - visible.length);
  return (
    <div className="my-3 flex flex-wrap gap-[3px]">
      {visible.map((it, i) => {
        const color = DOT_COLORS[it.read_mode];
        const score = it.interest_score ?? 0;
        const tip = [
          (it.title ?? it.url).slice(0, 72),
          `${it.source ?? "?"} · ${it.read_mode}${it.interest_score != null ? ` · ★${score.toFixed(1)}` : ""}`,
          `${it.agent_emoji ? it.agent_emoji + " " : ""}${it.agent_name ?? it.agent_slug} · ${relTime(it.read_at)}`,
        ].join("\n");
        return (
          <a
            key={`${it.read_at}-${i}`}
            href={it.url}
            target="_blank"
            rel="noreferrer noopener"
            title={tip}
            className="h-2.5 w-2.5 rounded-full transition hover:scale-150"
            style={{ background: color }}
          />
        );
      })}
      {Array.from({ length: empties }).map((_, i) => (
        <span
          key={`e-${i}`}
          className="h-2.5 w-2.5 rounded-full"
          style={{ background: "var(--fg-elevated)", opacity: 0.35 }}
        />
      ))}
    </div>
  );
}

function StatBig({ value, label, highlight }: { value: string | number; label: string; highlight?: boolean }) {
  return (
    <div className="flex flex-col">
      <span
        className="text-lg font-semibold leading-tight"
        style={{ color: highlight ? "var(--fg-accent, #22d3ee)" : "var(--fg-text)" }}
      >
        {value}
      </span>
      <span className="text-[10px] uppercase tracking-wider opacity-60">{label}</span>
    </div>
  );
}

type CellValue = string | number;
function StatTable({
  rows,
  headers = ["", "24h", "Week", "All"],
}: {
  rows: Array<{ label: string; cells: CellValue[]; indent?: boolean }>;
  headers?: string[];
}) {
  return (
    <table className="mt-2 w-full text-[11px]">
      <thead>
        <tr className="opacity-60">
          {headers.map((h, i) => (
            <th key={i} className={i === 0 ? "text-left font-normal" : "text-right font-normal"}>
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, idx) => (
          <tr key={idx} className={row.indent ? "opacity-70" : ""}>
            <td className={`py-0.5 ${row.indent ? "pl-3" : ""}`}>{row.label}</td>
            {row.cells.map((c, i) => (
              <td key={i} className="py-0.5 text-right tabular-nums">
                {c}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function FeedsDashCard() {
  const [stats, setStats] = useState<DashStats | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const data = await api<DashStats>("GET", "/api/feeds/stats?activityLimit=52");
        if (!cancelled) {
          setStats(data);
          setLoaded(true);
        }
      } catch {
        if (!cancelled) setLoaded(true);
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, []);

  const openFeedsView = () =>
    window.dispatchEvent(
      new CustomEvent("agents:navigate-view", { detail: { view: "feeds" } }),
    );

  if (!loaded) {
    return <div className="text-xs opacity-60">Loading…</div>;
  }
  if (!stats) {
    return (
      <div className="text-xs opacity-60">
        Stats unavailable. <button onClick={openFeedsView} className="underline">Open feeds</button>
      </div>
    );
  }

  const { entries, feeds, reading_list: rl, health, recent_activity, last_read_at } = stats;
  const healthy = feeds.healthy === feeds.total && feeds.erroring === 0;
  const badgeText = healthy
    ? `${feeds.total} feeds OK`
    : `${feeds.healthy}/${feeds.total} healthy`;
  const badgeColor = healthy
    ? "var(--fg-accent, #22d3ee)"
    : feeds.erroring > 0
      ? "#ef4444"
      : "#f59e0b";

  const healthHasIssues =
    health.no_content.total > 0 ||
    health.thin_content.total > 0 ||
    health.dead_feeds.length > 0;

  return (
    <div className="text-xs">
      {/* Header status badge */}
      <div className="mb-2 flex items-center justify-between">
        <span
          className="rounded-full px-2 py-0.5 text-[10px] font-medium"
          style={{ background: "var(--fg-elevated)", color: badgeColor }}
        >
          {badgeText}
        </span>
        {feeds.erroring > 0 && (
          <span className="text-[10px]" style={{ color: "#ef4444" }}>
            {feeds.erroring} erroring
          </span>
        )}
      </div>

      {/* Summary row — defensive ?? 0 against null SUM aggregates from
          empty agent_reads / feed_items (see lib/feeds.ts COALESCE notes). */}
      <div className="grid grid-cols-4 gap-2">
        <StatBig value={(entries.total ?? 0).toLocaleString()} label="items" />
        <StatBig value={(entries.unread ?? 0).toLocaleString()} label="unread" highlight />
        <StatBig value={(rl.unread ?? 0).toLocaleString()} label="RL backlog" />
        <StatBig value={relTime(last_read_at) || "—"} label="last read" />
      </div>

      {/* Activity strip */}
      {recent_activity.length > 0 && <FeedsActivityStrip items={recent_activity} />}

      {/* Period table */}
      <StatTable
        rows={[
          { label: "Added", cells: [entries.today.added, entries.week.added, entries.alltime.added.toLocaleString()] },
          { label: "Consumed", cells: [entries.today.consumed, entries.week.consumed, entries.alltime.consumed.toLocaleString()] },
          { label: "skim", indent: true, cells: [entries.today.skim, entries.week.skim, entries.alltime.skim.toLocaleString()] },
          { label: "read", indent: true, cells: [entries.today.read, entries.week.read, entries.alltime.read.toLocaleString()] },
          { label: "deep", indent: true, cells: [entries.today.deep, entries.week.deep, entries.alltime.deep.toLocaleString()] },
        ]}
      />

      {/* Reading list */}
      <div className="mt-3 text-[10px] uppercase tracking-wider opacity-60">Reading List</div>
      <StatTable
        headers={["", "24h", "Week", "Total"]}
        rows={[
          { label: "Added", cells: [rl.today.added, rl.week.added, rl.total.toLocaleString()] },
          { label: "Consumed", cells: [rl.today.consumed, rl.week.consumed, rl.read.toLocaleString()] },
        ]}
      />

      {/* Health */}
      {healthHasIssues && (
        <>
          <div className="mt-3 text-[10px] uppercase tracking-wider opacity-60">Health</div>
          {(health.no_content.total > 0 || health.thin_content.total > 0) && (
            <StatTable
              headers={["", "Today", "Week", "All"]}
              rows={[
                ...(health.no_content.total > 0
                  ? [{ label: "Unenriched", cells: [health.no_content.today, health.no_content.week, health.no_content.total.toLocaleString()] }]
                  : []),
                ...(health.thin_content.total > 0
                  ? [{ label: "Thin content", cells: [health.thin_content.today, health.thin_content.week, health.thin_content.total.toLocaleString()] }]
                  : []),
              ]}
            />
          )}
          {health.dead_feeds.length > 0 && (
            <ul className="mt-2 space-y-1">
              {health.dead_feeds.map((df) => (
                <li key={df.feed_id} className="flex items-baseline gap-2">
                  <span
                    className="rounded px-1.5 py-0.5 text-[10px]"
                    style={{ background: "color-mix(in srgb, #ef4444 18%, transparent)", color: "#ef4444" }}
                  >
                    {df.title || df.url}
                  </span>
                  {df.last_error && (
                    <span className="truncate opacity-60">{df.last_error.slice(0, 60)}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      <button
        className="mt-3 text-xs transition hover:opacity-70"
        onClick={openFeedsView}
        style={{ color: "var(--fg-accent)" }}
        type="button"
      >
        View more
      </button>
    </div>
  );
}

registerComponent("feeds/View", FeedsView);
registerComponent("feeds/DashCard", FeedsDashCard);
