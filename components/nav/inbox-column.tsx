"use client";

import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Icons } from "./icons";
import { AgentAvatar, HARNESS_NAMES } from "./agent-avatar";
import { ThreadMenu, type ThreadMenuActions } from "./thread-menu";
import { prefetchThread } from "./thread-cache";
import { prefetchSession } from "@/lib/session-cache";
import { userGet, userSet } from "@/lib/user-storage";
import { avatarStateOf, INBOX_OLDER_PAGE, isStale, olderView, parseStamp, type InboxFilter, type InboxItem, type InboxSection } from "@/lib/inbox-state";

type Named = { id: string; name: string };
type NamedAgent = Named & { accentColor?: string; emoji?: string };
type NamedProject = Named & { icon: string | null };

/** "now", "4m", "3h", "Mon", "Oct 3", "Oct 3, 2024". */
export function compactTime(value: string, now = Date.now()): string {
  const t = parseStamp(value);
  if (!t) return "";
  const diff = Math.max(0, now - t);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return "now";
  if (min < 60) return `${min}m`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours}h`;
  const date = new Date(t);
  if (hours < 24 * 6) return date.toLocaleDateString([], { weekday: "short" });
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString([], sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

function Chip({ active, children, onClick, label }: { active: boolean; children: ReactNode; onClick: () => void; label?: string }) {
  return (
    <button
      aria-label={label}
      aria-pressed={active}
      className="flex h-9 shrink-0 items-center gap-1 rounded-full border px-3.5 text-[13px] transition hover:opacity-80 md:h-7 md:px-2.5 md:text-xs"
      onClick={onClick}
      style={active
        ? { background: "var(--fg-accent-subtle-bg)", borderColor: "var(--fg-accent)", color: "var(--fg-text)" }
        : { borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
      type="button"
    >
      {children}
    </button>
  );
}

function ScopeSelect({ label, value, options, onChange }: { label: string; value: string; options: Named[]; onChange: (id: string | null) => void }) {
  const active = !!value;
  return (
    <label
      className="flex h-9 shrink-0 items-center gap-1 rounded-full border pl-3.5 pr-2.5 text-[13px] md:h-7 md:pl-2.5 md:pr-1.5 md:text-xs"
      style={active
        ? { background: "var(--fg-accent-subtle-bg)", borderColor: "var(--fg-accent)", color: "var(--fg-text)" }
        : { borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
    >
      <span className="sr-only">{label}</span>
      <select
        className="max-w-[9rem] cursor-pointer appearance-none truncate bg-transparent pr-0.5 outline-none"
        onChange={(e) => onChange(e.target.value || null)}
        style={{ color: "inherit" }}
        value={value}
      >
        <option style={{ background: "var(--fg-page-bg)", color: "var(--fg-text)" }} value="">{label}</option>
        {options.map((o) => <option key={o.id} style={{ background: "var(--fg-page-bg)", color: "var(--fg-text)" }} value={o.id}>{o.name}</option>)}
      </select>
      <span aria-hidden className="pointer-events-none">{Icons.chevronDown}</span>
    </label>
  );
}

const ROW_STATE_LABEL = { blocked: "Blocked", working: "Working", needs: "Unread" } as const;

function InboxRow({ item, agent, active, focused, stale, meta, projects, actions, onOpen }: {
  item: InboxItem;
  agent: NamedAgent | null;
  active: boolean;
  focused: boolean;
  stale: boolean;
  meta: string;
  /** null: projects are off, so the menu has no Move to project. */
  projects: NamedProject[] | null;
  actions: ThreadMenuActions;
  onOpen: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (focused) ref.current?.scrollIntoView({ block: "nearest" }); }, [focused]);
  const avatarState = avatarStateOf(item);
  const state = avatarState ? ROW_STATE_LABEL[avatarState] : "";
  const preview = item.working && !item.preview ? "Working…" : item.preview ? (item.lastRole === "user" ? `You: ${item.preview}` : item.preview) : "";
  const decisions = item.pendingDecisions ?? 0;
  const workers = item.managedWorkers ?? 0;
  return (
    <div
      ref={ref}
      className={`group relative rounded-lg transition hover:bg-[var(--fg-accent-subtle-bg)] ${item.pinned ? "border" : ""}`}
      data-inbox-row={item.id}
      data-stale={stale && !active && !focused ? "" : undefined}
      onFocus={() => { if (item.harness) prefetchSession(item.id); else prefetchThread(item.id); }}
      onPointerEnter={() => { if (item.harness) prefetchSession(item.id); else prefetchThread(item.id); }}
      style={{
        ...(active ? { background: "var(--fg-accent-subtle-bg)" } : item.pinned ? { background: "var(--fg-elevated)" } : {}),
        ...(item.pinned ? { borderColor: active ? "var(--fg-accent)" : "var(--fg-accent-subtle-border)" } : {}),
        ...(focused && !active ? { boxShadow: "inset 0 0 0 1px var(--fg-elevated-border)" } : {}),
      }}
    >
      <button
        aria-current={active ? "true" : undefined}
        className="flex w-full select-none items-start gap-3 px-3 py-3 pr-12 text-left md:gap-2.5 md:px-2.5 md:py-2 md:pr-8"
        onClick={onOpen}
        onDoubleClick={actions.onTogglePin}
        type="button"
      >
        <span className="mt-0.5 flex h-9 w-9 shrink-0 md:h-7 md:w-7" data-inbox-avatar="">
          <AgentAvatar activityAt={item.activityAt} agent={agent} chatId={item.id} fallbackIcon={Icons.chats} harness={item.harness} state={avatarState} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-1.5">
            {item.pinned && <span aria-label="Pinned" className="shrink-0 self-center" style={{ color: "var(--fg-accent)" }}>{Icons.pinFilled}</span>}
            {item.starred && <span aria-label="Starred" className="shrink-0 self-center" style={{ color: "var(--fg-text-muted)" }}>{Icons.starFilled}</span>}
            {item.orchestrator && <span aria-label="Orchestrator" className="shrink-0 self-center" role="img" style={{ color: "var(--fg-accent)" }} title="Orchestrator">{Icons.orchestrator}</span>}
            <span className="min-w-0 flex-1 truncate text-[15px] md:text-[13px]" style={{ color: "var(--fg-text)", fontWeight: item.unread || item.pinned ? 600 : 400 }}>{item.title}</span>
            <span className="flex shrink-0 items-center gap-1 text-[11px] tabular-nums" style={{ color: item.unread ? "var(--fg-text)" : "var(--fg-text-dim)", fontWeight: item.unread ? 600 : 400 }}>
              {item.unread && <span aria-hidden className="h-1.5 w-1.5 rounded-full" style={{ background: "var(--fg-state-attention)" }} />}
              {compactTime(item.updatedAt)}
            </span>
          </span>
          {preview && <span className="mt-0.5 block truncate text-[13px] md:text-xs" style={{ color: item.unread ? "var(--fg-text-muted)" : "var(--fg-text-dim)" }}>{preview}</span>}
          {(decisions > 0 || workers > 0) && (
            <span className="mt-1 flex flex-wrap items-center gap-1">
              {decisions > 0 && (
                <span className="inline-flex items-center rounded-full px-1.5 py-0.5 text-[10px] font-semibold tabular-nums leading-none" style={{ background: "var(--fg-state-attention)", color: "var(--fg-state-attention-text)" }}>
                  {decisions} decision{decisions === 1 ? "" : "s"}
                </span>
              )}
              {workers > 0 && (
                <span className="inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] font-medium tabular-nums leading-none" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-panel)", color: "var(--fg-text-muted)" }}>
                  {workers} worker{workers === 1 ? "" : "s"}
                </span>
              )}
            </span>
          )}
          {(meta || state) && (
            <span className="mt-0.5 block truncate text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
              {meta}
              {state && <span className="sr-only">{meta ? ", " : ""}{state}</span>}
            </span>
          )}
        </span>
      </button>
      <ThreadMenu actions={actions} projects={projects} thread={item} />
    </div>
  );
}




/**
 * Older chats fold behind one header, closed on every load. Opening shows a
 * short first page, then "Show more" adds INBOX_OLDER_PAGE at a time. The open
 * chat stays pinned above the header while folded, so it's never hidden.
 */
function OlderSection({ items, open, shown, searching, activeId, onToggle, onShowMore, renderRow }: {
  items: InboxItem[];
  open: boolean;
  shown: number;
  searching: boolean;
  activeId: string | null;
  onToggle: () => void;
  onShowMore: () => void;
  renderRow: (item: InboxItem) => ReactNode;
}) {
  const view = olderView(items, { open, shown, searching, activeId });
  const listRef = useRef<HTMLDivElement>(null);
  const [announce, setAnnounce] = useState("");
  // After "Show more", focus lands on the first new row (keyboard users keep their place).
  const focusFrom = useRef<number | null>(null);
  useEffect(() => {
    if (focusFrom.current === null) return;
    const rows = listRef.current?.querySelectorAll<HTMLButtonElement>("[data-inbox-row] > button");
    rows?.[focusFrom.current]?.focus();
    focusFrom.current = null;
  }, [view.items.length]);
  const more = () => {
    focusFrom.current = view.items.length;
    setAnnounce(`${Math.min(INBOX_OLDER_PAGE, view.left)} more chats loaded`);
    onShowMore();
  };
  return (
    <section aria-label="Older" className="mt-1.5">
      {view.pinned && (
        <>
          <h3 className="px-2.5 pb-1 pt-1.5 text-[10px] uppercase tracking-[0.18em]" style={{ color: "var(--fg-text-dim)" }}>Open chat</h3>
          <div className="space-y-px" role="presentation">{renderRow(view.pinned)}</div>
        </>
      )}
      {searching ? (
        <h3 className="flex items-center gap-1.5 px-2.5 pb-1 pt-1.5 text-[10px] uppercase tracking-[0.18em]" style={{ color: "var(--fg-text-dim)" }}>
          Older<span className="tabular-nums">{items.length}</span>
        </h3>
      ) : (
        <button
          aria-controls="inbox-older-rows"
          aria-expanded={view.open}
          className={`flex min-h-11 w-full items-center gap-1.5 border-t px-2.5 text-[10px] uppercase tracking-[0.18em] transition hover:bg-[var(--fg-accent-subtle-bg)] focus-visible:outline-2 focus-visible:outline-[var(--fg-accent)] ${view.open ? "sticky top-0 z-10" : ""}`}
          onClick={() => { setAnnounce(""); onToggle(); }}
          style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-panel)", color: "var(--fg-text-muted)" }}
          type="button"
        >
          <span aria-hidden className={`inline-block transition-transform ${view.open ? "rotate-90" : ""}`}>›</span>
          Older<span className="tabular-nums" style={{ color: "var(--fg-text-dim)" }}>{items.length}</span>
          <span className="ml-auto text-xs normal-case tracking-normal" style={{ color: "var(--fg-accent)" }}>{view.open ? "Hide" : "Show"}</span>
        </button>
      )}
      {view.open && (
        <div ref={listRef} className="space-y-px" id="inbox-older-rows" role="presentation">
          {view.items.map(renderRow)}
        </div>
      )}
      {view.open && view.left > 0 && (
        <button className="mx-2.5 mt-1 py-1 text-xs transition hover:opacity-70" onClick={more} style={{ color: "var(--fg-text-muted)" }} type="button">
          Show {Math.min(INBOX_OLDER_PAGE, view.left)} more · {view.left} left
        </button>
      )}
      {view.open && !searching && view.items.length > 10 && (
        <button className="mx-2.5 mt-1 block py-1 text-xs transition hover:opacity-70" onClick={onToggle} style={{ color: "var(--fg-text-muted)" }} type="button">Hide older chats</button>
      )}
      <div aria-live="polite" className="sr-only">{announce}</div>
    </section>
  );
}

export type NewChatOption = { key: string; label: string; onSelect: () => void };

/**
 * New: one click starts the person's usual agent + workspace; the caret lists
 * their other usual pairs, then Other… (the full Project / Agent / Workspace chooser).
 */
function NewChatSplit({ label, options, onNew, onOther }: { label: string; options: NewChatOption[]; onNew: () => void; onOther?: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("pointerdown", close); document.removeEventListener("keydown", esc); };
  }, [open]);
  const pick = (fn: () => void) => () => { setOpen(false); fn(); };
  const caret = !!onOther || options.length > 0;
  const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--fg-accent)]";
  return (
    <div className="relative flex h-11 min-w-0 flex-1 md:h-8" ref={ref}>
      <button
        className={`flex h-11 min-w-0 flex-1 items-center justify-center gap-2 px-3 text-[15px] font-medium transition hover:opacity-90 [&>svg]:h-5 [&>svg]:w-5 md:h-8 md:gap-1.5 md:px-2 md:text-sm md:[&>svg]:h-4 md:[&>svg]:w-4 ${caret ? "rounded-l-lg" : "rounded-lg"} ${focus}`}
        onClick={onNew}
        style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
        title={label === "New Chat" ? "New chat" : `New chat: ${label}`}
        type="button"
      >
        {Icons.plus}<span className="truncate">{label}</span>
      </button>
      {caret && (
        <button
          aria-expanded={open}
          aria-haspopup="menu"
          aria-label="Start a chat somewhere else"
          className={`ml-px flex h-11 w-11 shrink-0 items-center justify-center rounded-r-lg transition hover:opacity-90 [&>svg]:h-5 [&>svg]:w-5 md:h-8 md:w-8 md:[&>svg]:h-3.5 md:[&>svg]:w-3.5 ${focus}`}
          onClick={() => setOpen((v) => !v)}
          style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
          type="button"
        >
          {Icons.chevronDown}
        </button>
      )}
      {open && (
        <div className="absolute left-0 right-0 top-12 z-50 rounded-lg border py-1 shadow-lg md:top-9" role="menu" style={{ background: "var(--fg-panel)", borderColor: "var(--fg-elevated-border)" }}>
          {options.length > 0 && <div className="px-3 pb-1 pt-1.5 text-[10px] uppercase tracking-[0.18em]" style={{ color: "var(--fg-text-dim)" }}>Start with</div>}
          {options.map((o) => (
            <button key={o.key} className="flex min-h-11 w-full items-center gap-2 px-3.5 py-2.5 text-left text-[15px] transition hover:bg-[var(--fg-elevated)] md:min-h-0 md:px-3 md:py-2 md:text-[13px]" onClick={pick(o.onSelect)} role="menuitem" style={{ color: "var(--fg-text)" }} type="button">
              <span className="truncate">{o.label}</span>
            </button>
          ))}
          {onOther && (
            <>
              {options.length > 0 && <div className="my-1 border-t" style={{ borderColor: "var(--fg-elevated-border)" }} />}
              <button className="flex min-h-11 w-full items-center gap-2 px-3.5 py-2.5 text-left text-[15px] transition hover:bg-[var(--fg-elevated)] md:min-h-0 md:px-3 md:py-2 md:text-[13px]" onClick={pick(onOther)} role="menuitem" style={{ color: "var(--fg-text)" }} type="button">
                Other…
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** The inbox: New, search, filter chips, and sectioned chat rows. */
export function InboxColumn({
  sections, allCount, counts, filter, onFilterChange, activeThreadId, focusedId, onOpen, actionsFor,
  projects, projectsOn = true, agents, workspaces, onNewChat, newChatLabel = "New Chat", newChatOptions = [], onNewChatOther, onHide, onTrySkill, searchRef, loaded, modelName, olderOpen, olderShown, onToggleOlder, onShowMoreOlder, onPointerPresence,
}: {
  sections: InboxSection[];
  allCount: number;
  counts: Record<"all" | "unread" | "starred" | "archived", number>;
  filter: InboxFilter;
  onFilterChange: (next: InboxFilter) => void;
  activeThreadId: string | null;
  focusedId: string | null;
  onOpen: (id: string) => void;
  actionsFor: (item: InboxItem) => ThreadMenuActions;
  projects: NamedProject[];
  agents: NamedAgent[];
  workspaces: Named[];
  /** Projects feature flag: off hides the Project filter and Move to project. */
  projectsOn?: boolean;
  onNewChat: () => void;
  /** What New starts ("Assistant · Workspace"). */
  newChatLabel?: string;
  /** The caret menu's other usual pairs. */
  newChatOptions?: NewChatOption[];
  /** Other…: a new chat with the full chooser open. */
  onNewChatOther?: () => void;
  onHide?: () => void;
  /** Absent while the Skills UI is off. */
  onTrySkill?: () => void;
  searchRef: RefObject<HTMLInputElement | null>;
  loaded: boolean;
  modelName: (id: string) => string;
  olderOpen: boolean;
  olderShown: number;
  onToggleOlder: () => void;
  onShowMoreOlder: () => void;
  /** The pointer entered (true) or left (false) the inbox. */
  onPointerPresence?: (inside: boolean) => void;
}) {
  // Hiding the inbox under the pointer fires no pointerleave, so report the exit on unmount.
  const presenceRef = useRef(onPointerPresence);
  useEffect(() => { presenceRef.current = onPointerPresence; });
  useEffect(() => () => presenceRef.current?.(false), []);

  const projectById = new Map(projects.map((p) => [p.id, p.name] as const));
  const agentById = new Map(agents.map((a) => [a.id, a.name] as const));
  const workspaceById = new Map(workspaces.map((w) => [w.id, w.name] as const));
  const metaFor = (item: InboxItem) => [
    item.projectId ? projectById.get(item.projectId) : null,
    item.agentId ? agentById.get(item.agentId) : null,
    item.workspaceId ? workspaceById.get(item.workspaceId) : null,
    // Session chats show their model in place of the harness name.
    item.harness ? item.sessionModel || (HARNESS_NAMES[item.harness] ?? item.harness) : null,
    !item.harness && item.model ? modelName(item.model) : null,
  ].filter(Boolean).join(" · ");

  const chip = filter.chip ?? "all";
  const setChip = (next: InboxFilter["chip"]) => onFilterChange({ ...filter, chip: next });
  const scopedAgent = filter.agentId ? agentById.get(filter.agentId) ?? "Agent" : null;
  // Filters live behind the funnel in the search box; the choice to show them is remembered.
  const [filtersOpen, setFiltersOpen] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => { try { if (userGet("agents-inbox-filters") === "1") setFiltersOpen(true); } catch { /* storage blocked */ } }, 0);
    return () => clearTimeout(t);
  }, []);
  const toggleFilters = () => setFiltersOpen((v) => { try { userSet("agents-inbox-filters", v ? "0" : "1"); } catch { /* storage blocked */ } return !v; });
  const filtersActive = chip !== "all" || !!filter.projectId || !!filter.workspaceId || !!filter.agentId;
  const empty = sections.length === 0;

  return (
    <div className="flex h-full min-h-0 flex-col" onPointerEnter={() => onPointerPresence?.(true)} onPointerLeave={() => onPointerPresence?.(false)} style={{ background: "var(--fg-panel)" }}>
      {/* New Chat + hide */}
      <div className="flex h-14 shrink-0 items-center gap-2 border-b px-3 md:h-11 md:gap-1.5 md:px-2" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <NewChatSplit label={newChatLabel} onNew={onNewChat} onOther={onNewChatOther} options={newChatOptions} />
        {onHide && (
          <button aria-label="Hide inbox" className="flex h-8 w-8 shrink-0 items-center justify-center rounded transition hover:opacity-70" onClick={onHide} style={{ color: "var(--fg-text-muted)" }} title="Hide inbox  [" type="button">{Icons.panelLeft}</button>
        )}
      </div>

      {/* Search */}
      <div className="shrink-0 px-3 pt-2.5 md:px-2 md:pt-2">
        <label className="flex h-11 items-center gap-2 rounded-lg border px-3 md:h-8 md:px-2.5" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
          <span aria-hidden style={{ color: "var(--fg-text-dim)" }}>{Icons.search}</span>
          <span className="sr-only">Search chats</span>
          <input
            ref={searchRef}
            className="min-w-0 flex-1 bg-transparent text-[15px] outline-none md:text-[13px]"
            onChange={(e) => onFilterChange({ ...filter, query: e.target.value })}
            onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onFilterChange({ ...filter, query: "" }); e.currentTarget.blur(); } }}
            placeholder="Search chats"
            style={{ color: "var(--fg-text)" }}
            type="search"
            value={filter.query ?? ""}
          />
          {!filter.query && <kbd className="hidden rounded border px-1 text-[10px] md:pointer-fine:inline" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-dim)" }}>/</kbd>}
          <button
            aria-expanded={filtersOpen}
            aria-label={filtersOpen ? "Hide filters" : "Show filters"}
            className="relative -mr-1 flex h-9 w-9 shrink-0 items-center justify-center rounded transition hover:opacity-70 [&>svg]:h-4 [&>svg]:w-4 md:h-6 md:w-6 md:[&>svg]:h-3.5 md:[&>svg]:w-3.5"
            onClick={(e) => { e.preventDefault(); toggleFilters(); }}
            style={{ color: filtersOpen || filtersActive ? "var(--fg-accent)" : "var(--fg-text-dim)" }}
            title={filtersOpen ? "Hide filters" : "Filters"}
            type="button"
          >
            {Icons.filter}
            {filtersActive && !filtersOpen && <span aria-hidden className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full" style={{ background: "var(--fg-accent)" }} />}
          </button>
        </label>
      </div>

      {!filtersOpen && filtersActive && (
        <div className="flex shrink-0 items-center gap-2 px-3 pt-1.5 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
          <button className="hover:underline" onClick={toggleFilters} type="button">Filtered</button>
          <span aria-hidden>·</span>
          <button className="hover:underline" onClick={() => onFilterChange({ ...filter, chip: "all", projectId: null, workspaceId: null, agentId: null })} type="button">Clear</button>
        </div>
      )}

      {/* Chips */}
      {filtersOpen && <div className="flex shrink-0 flex-wrap items-center gap-1.5 px-2 pt-2">
        <Chip active={chip === "all"} onClick={() => setChip("all")}>All</Chip>
        <Chip active={chip === "unread"} onClick={() => setChip(chip === "unread" ? "all" : "unread")}>
          Unread{counts.unread > 0 && <span className="tabular-nums" style={{ color: "var(--fg-accent)", fontWeight: 600 }}>{counts.unread}</span>}
        </Chip>
        <Chip active={chip === "starred"} onClick={() => setChip(chip === "starred" ? "all" : "starred")}>
          Starred{counts.starred > 0 && <span className="tabular-nums">{counts.starred}</span>}
        </Chip>
        <Chip active={chip === "archived"} onClick={() => setChip(chip === "archived" ? "all" : "archived")}>Archived</Chip>
        {projectsOn && projects.length > 0 && (
          <ScopeSelect label="Project" onChange={(id) => onFilterChange({ ...filter, projectId: id })} options={projects} value={filter.projectId ?? ""} />
        )}
        {workspaces.length > 0 && (
          <ScopeSelect label="Workspace" onChange={(id) => onFilterChange({ ...filter, workspaceId: id })} options={workspaces} value={filter.workspaceId ?? ""} />
        )}
        {scopedAgent && (
          <Chip active label={`Remove agent filter ${scopedAgent}`} onClick={() => onFilterChange({ ...filter, agentId: null })}>
            {scopedAgent}<span aria-hidden className="[&>svg]:h-3 [&>svg]:w-3">{Icons.close}</span>
          </Chip>
        )}
      </div>}
      <div aria-hidden className="h-2 shrink-0" />

      {/* Rows */}
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-1.5 pb-2" role="list">
        {empty && loaded && (
          <div className="flex flex-col items-center px-4 py-10 text-center">
            <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-full border" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-dim)" }}>{Icons.inbox}</div>
            <div className="text-sm" style={{ color: "var(--fg-text)" }}>
              {allCount === 0 ? "No chats yet" : filter.query ? "No chats match" : chip === "unread" ? "Nothing needs you" : chip === "archived" ? "Nothing archived" : chip === "starred" ? "No starred chats" : "No chats here"}
            </div>
            {allCount === 0 && (
              <div className="mt-4 flex gap-2">
                <button className="rounded-lg px-3 py-1.5 text-xs font-medium" onClick={onNewChat} style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }} type="button">New Chat</button>
                {onTrySkill && <button className="rounded-lg border px-3 py-1.5 text-xs" onClick={onTrySkill} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }} type="button">Try a skill</button>}
              </div>
            )}
          </div>
        )}
        {sections.map((section) => {
          const renderRow = (item: InboxItem) => (
            <div key={item.id} role="listitem">
              <InboxRow
                actions={actionsFor(item)}
                active={item.id === activeThreadId}
                focused={item.id === focusedId}
                agent={item.agentId ? agents.find((a) => a.id === item.agentId) ?? null : null}
                item={item}
                meta={metaFor(item)}
                stale={section.id === "recent" && isStale(item)}
                onOpen={() => onOpen(item.id)}
                projects={projectsOn ? projects : null}
              />
            </div>
          );
          if (section.id === "older") {
            return (
              <OlderSection
                key={section.id}
                activeId={activeThreadId}
                items={section.items}
                onShowMore={onShowMoreOlder}
                onToggle={onToggleOlder}
                open={olderOpen}
                renderRow={renderRow}
                searching={!!filter.query?.trim()}
                shown={olderShown}
              />
            );
          }
          const items = section.items;
          return (
            <section key={section.id} aria-label={section.label} className="mt-1.5">
              <h3 className="flex items-center gap-1.5 px-2.5 pb-1 pt-1.5 text-[10px] uppercase tracking-[0.18em]" style={{ color: section.id === "pinned" ? "var(--fg-accent-subtle-text)" : section.id === "needs" ? "var(--fg-text)" : "var(--fg-text-dim)", fontWeight: section.id === "pinned" || section.id === "needs" ? 600 : 400 }}>
                {section.label}
                <span className="tabular-nums" style={{ color: "var(--fg-text-dim)", fontWeight: 400 }}>{section.items.length}</span>
              </h3>
              <div className="space-y-px" role="presentation">
                {items.map(renderRow)}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
