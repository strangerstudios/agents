"use client";

import { useEffect, useRef, useState } from "react";
import { Icons } from "./icons";

type MenuProject = { id: string; name: string; icon: string | null };

export type ThreadMenuActions = {
  onTogglePin?: () => void;
  onStar: () => void;
  onToggleUnread: () => void;
  onToggleArchive: () => void;
  onRename: () => void;
  onCopyLink: () => void;
  onMoveToProject: (projectId: string | null) => void;
  onDelete: () => void;
  /** Only while chat.team_read is on. */
  onTogglePrivate?: () => void;
};

const itemClass = "flex min-h-11 w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-sm transition hover:bg-[var(--fg-accent-subtle-bg)] md:min-h-0 md:px-3 md:py-2 md:text-xs";

/** The ⋯ menu on an inbox row. */
export function ThreadMenu({ thread, projects, actions }: {
  thread: { pinned?: boolean; starred: boolean; unread: boolean; archived: boolean; projectId: string | null; sessionOpen?: boolean; isPrivate?: boolean };
  /** null hides Move to project (projects are off). */
  projects: MenuProject[] | null;
  actions: ThreadMenuActions;
}) {
  const [open, setOpen] = useState(false);
  const [showProjectPicker, setShowProjectPicker] = useState(false);
  const [projectSearch, setProjectSearch] = useState("");
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function handleClickOutside(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpen(false);
        setShowProjectPicker(false);
      }
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key === "Escape") { e.preventDefault(); setOpen(false); setShowProjectPicker(false); }
    }
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleKey);
    };
  }, [open]);

  const filteredProjects = (projects ?? []).filter((p) => p.name.toLowerCase().includes(projectSearch.toLowerCase()));
  const run = (fn: () => void) => (e: React.MouseEvent) => { e.stopPropagation(); fn(); setOpen(false); };

  return (
    <div ref={menuRef} className="absolute right-1.5 top-1.5">
      <button
        aria-label="Chat actions"
        className={`h-10 w-10 items-center justify-center rounded-lg transition hover:opacity-70 focus-visible:flex md:h-auto md:w-auto md:rounded md:p-1 ${open ? "flex" : "flex md:pointer-fine:hidden md:pointer-fine:group-hover:flex md:pointer-fine:group-focus-within:flex"}`}
        onClick={(e) => { e.stopPropagation(); setOpen(!open); setShowProjectPicker(false); }}
        style={{ color: "var(--fg-text-muted)", background: "var(--fg-panel)" }}
        title="More"
        type="button"
      >
        {Icons.moreVertical}
      </button>
      {open && (
        <div
          className="absolute right-0 top-11 z-50 min-w-[190px] rounded-lg border py-1 shadow-lg md:top-7"
          role="menu"
          style={{ background: "var(--fg-panel)", borderColor: "var(--fg-elevated-border)" }}
        >
          {!showProjectPicker ? (
            <>
              {actions.onTogglePin && (
                <button className={itemClass} onClick={run(actions.onTogglePin)} role="menuitem" style={{ color: "var(--fg-text)" }} type="button">
                  <span className="flex w-4 justify-center">{thread.pinned ? Icons.pinFilled : Icons.pin}</span>
                  {thread.pinned ? "Unpin from top" : "Pin to top"}
                </button>
              )}
              <button className={itemClass} onClick={run(actions.onStar)} role="menuitem" style={{ color: "var(--fg-text)" }} type="button">
                <span className="flex w-4 justify-center">{thread.starred ? Icons.starFilled : Icons.star}</span>
                {thread.starred ? "Unstar" : "Star"}
              </button>
              <button className={itemClass} onClick={run(actions.onToggleUnread)} role="menuitem" style={{ color: "var(--fg-text)" }} type="button">
                <span className="flex w-4 justify-center">{Icons.mail}</span>
                {thread.unread ? "Mark as read" : "Mark unread"}
              </button>
              <button className={itemClass} onClick={run(actions.onToggleArchive)} role="menuitem" style={{ color: "var(--fg-text)" }} type="button">
                <span className="flex w-4 justify-center">{Icons.archive}</span>
                {thread.archived ? "Move to inbox" : thread.sessionOpen ? "Archive & end session" : "Archive"}
              </button>
              <button className={itemClass} onClick={run(actions.onRename)} role="menuitem" style={{ color: "var(--fg-text)" }} type="button">
                <span className="flex w-4 justify-center">{Icons.edit}</span>
                Rename
              </button>
              <button className={itemClass} onClick={run(actions.onCopyLink)} role="menuitem" style={{ color: "var(--fg-text)" }} type="button">
                <span className="flex w-4 justify-center">{Icons.link}</span>
                Copy link
              </button>
              {actions.onTogglePrivate && (
                <button className={itemClass} onClick={run(actions.onTogglePrivate)} role="menuitem" style={{ color: "var(--fg-text)" }} title={thread.isPrivate ? "Team members can open it by link, read-only" : "Only you and admins can read it"} type="button">
                  <span className="flex w-4 justify-center">{thread.isPrivate ? Icons.eye : Icons.lock}</span>
                  {thread.isPrivate ? "Let the team read" : "Make private"}
                </button>
              )}
              {projects && <button
                className={itemClass}
                onClick={(e) => { e.stopPropagation(); setShowProjectPicker(true); setProjectSearch(""); }}
                role="menuitem"
                style={{ color: "var(--fg-text)" }}
                type="button"
              >
                <span className="flex w-4 justify-center [&>svg]:h-3.5 [&>svg]:w-3.5">{Icons.folder}</span>
                {thread.projectId ? "Move to project" : "Add to project"}
              </button>}
              <div className="my-1 border-t" style={{ borderColor: "var(--fg-elevated-border)" }} />
              <button
                className={itemClass}
                onClick={run(() => { if (confirm("Delete this chat?")) actions.onDelete(); })}
                role="menuitem"
                style={{ color: "var(--fg-error-text)" }}
                type="button"
              >
                <span className="flex w-4 justify-center [&>svg]:h-3.5 [&>svg]:w-3.5">{Icons.close}</span>
                Delete
              </button>
            </>
          ) : (
            <div className="px-2 py-1">
              <input
                autoFocus
                className="mb-1 w-full rounded border bg-transparent px-2 py-1.5 text-xs outline-none"
                onChange={(e) => setProjectSearch(e.target.value)}
                onClick={(e) => e.stopPropagation()}
                placeholder="Search projects..."
                style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
                type="text"
                value={projectSearch}
              />
              {thread.projectId && (
                <button
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition hover:opacity-80"
                  onClick={(e) => { e.stopPropagation(); actions.onMoveToProject(null); setOpen(false); setShowProjectPicker(false); }}
                  style={{ color: "var(--fg-text-muted)" }}
                  type="button"
                >
                  Remove from project
                </button>
              )}
              {filteredProjects.map((p) => (
                <button
                  key={p.id}
                  className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition hover:opacity-80"
                  onClick={(e) => { e.stopPropagation(); actions.onMoveToProject(p.id); setOpen(false); setShowProjectPicker(false); }}
                  style={{ color: thread.projectId === p.id ? "var(--fg-accent)" : "var(--fg-text)" }}
                  type="button"
                >
                  <span className="[&>svg]:h-3.5 [&>svg]:w-3.5">{p.icon || Icons.folder}</span>
                  <span className="truncate">{p.name}</span>
                  {thread.projectId === p.id && <span className="ml-auto">{Icons.check}</span>}
                </button>
              ))}
              {filteredProjects.length === 0 && (
                <div className="px-2 py-1.5 text-xs" style={{ color: "var(--fg-text-dim)" }}>No projects found</div>
              )}
              <button
                className="mt-1 flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition hover:opacity-80"
                onClick={(e) => { e.stopPropagation(); setShowProjectPicker(false); }}
                style={{ color: "var(--fg-text-muted)" }}
                type="button"
              >
                ← Back
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
