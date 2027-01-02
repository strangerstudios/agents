"use client";

import { useEffect, useState, useCallback } from "react";

type AgentFolder = {
  id: string;
  name: string;
  selected: boolean;
  scope: "shared" | "user";
  ownerId: number | null;
  emoji?: string;
  accentColor?: string;
  tagline?: string;
};

type AgentsViewProps = {
  threadAgentCounts: Record<string, number>;
  /** Trigger a new chat with this agent. Workspace handles thread creation. */
  onNewChat: (agentId: string) => void;
  /** Open the agent builder skill in a new chat. */
  onCreateAgent: () => void;
  /** Open the agent's identity file in the editor pane. */
  onEditAgent?: (agentId: string) => void;
  /** Set this agent as the user's default for future new chats. */
  onSetDefault: (agentId: string) => void;
  /** Open the chats view, pre-filtered to threads with this agent. */
  onViewChats?: (agentId: string) => void;
  currentUserId?: number;
  isAdmin: boolean;
  /** Tells the view to refetch (incremented from parent on context changes). */
  refreshKey?: number;
};

const LEADING_EMOJI_RE = /^(\p{Extended_Pictographic}(?:‍\p{Extended_Pictographic})*)\s+/u;
function getEmoji(folder: AgentFolder): string {
  if (folder.emoji) return folder.emoji;
  const m = folder.name.match(LEADING_EMOJI_RE);
  if (m) return m[1];
  const initials = folder.name
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0]?.toUpperCase() || "")
    .join("")
    .slice(0, 2);
  return initials || "?";
}
function getLabel(folder: AgentFolder): string {
  return folder.name.replace(LEADING_EMOJI_RE, "");
}

export function AgentsView({
  threadAgentCounts,
  onNewChat,
  onCreateAgent,
  onEditAgent,
  onSetDefault,
  onViewChats,
  currentUserId,
  isAdmin,
  refreshKey,
}: AgentsViewProps) {
  const [folders, setFolders] = useState<AgentFolder[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);

  const refetch = useCallback(async () => {
    try {
      const response = await fetch("/api/context");
      const data = await response.json();
      const list = (data.folders?.agents || []) as AgentFolder[];
      setFolders(list);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refetch();
  }, [refetch, refreshKey]);

  async function toggleScope(folder: AgentFolder) {
    if (!isAdmin) return;
    const next: { scope: "shared" | "user"; ownerId: number | null } =
      folder.scope === "shared"
        ? { scope: "user", ownerId: currentUserId ?? null }
        : { scope: "shared", ownerId: null };
    setBusyId(folder.id);
    try {
      const r = await fetch(`/api/context/agents/folders/${folder.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ meta: next }),
      });
      if (r.ok) await refetch();
    } finally {
      setBusyId(null);
    }
  }

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center" style={{ color: "var(--fg-text-dim)" }}>
        Loading agents…
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex shrink-0 items-center justify-between border-b px-6 py-4" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <div>
          <h2 className="text-lg font-semibold" style={{ color: "var(--fg-text)" }}>Agents</h2>
          <p className="text-xs" style={{ color: "var(--fg-text-dim)" }}>
            Pick an agent to start a chat. New agents start personal. {isAdmin ? "Admins can share an agent with the team via the Personal/Shared pill." : ""}
          </p>
        </div>
        <button
          className="shrink-0 whitespace-nowrap rounded-lg border px-3 py-1.5 text-sm transition hover:opacity-80"
          onClick={onCreateAgent}
          style={{ borderColor: "var(--fg-accent)", color: "var(--fg-accent)" }}
          type="button"
        >
          + Build agent
        </button>
      </div>

      <div className="@container flex-1 overflow-y-auto p-6">
        {folders.length === 0 ? (
          <div className="mx-auto max-w-md rounded-2xl border border-dashed px-6 py-10 text-center"
               style={{ borderColor: "var(--fg-dashed-border)", background: "var(--fg-dashed-bg)" }}>
            <h3 className="text-base font-medium" style={{ color: "var(--fg-text)" }}>No agents yet</h3>
            <p className="mt-2 text-sm" style={{ color: "var(--fg-text-muted)" }}>
              Build an agent to define a personality, voice, and memory scope for your chats.
            </p>
            <button
              className="mt-4 rounded-lg border px-4 py-2 text-sm transition hover:opacity-80"
              onClick={onCreateAgent}
              style={{ borderColor: "var(--fg-accent)", color: "var(--fg-accent)" }}
              type="button"
            >
              Build your first agent
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 @lg:grid-cols-2 @4xl:grid-cols-3">
            {folders.map((folder) => {
              const emoji = getEmoji(folder);
              const label = getLabel(folder);
              const count = threadAgentCounts[folder.id] || 0;
              const accent = folder.accentColor || "var(--fg-accent)";
              const isPersonal = folder.scope === "user";
              return (
                <div
                  key={folder.id}
                  className="group flex flex-col overflow-hidden rounded-2xl border transition"
                  style={{
                    borderColor: folder.selected ? accent : "var(--fg-elevated-border)",
                    background: "var(--fg-elevated)",
                    boxShadow: folder.selected ? `0 0 0 1px ${accent} inset` : undefined,
                  }}
                >
                  <div
                    className="flex items-start gap-3 px-4 pt-4 pb-3"
                    style={{ borderBottom: "1px solid var(--fg-elevated-border)" }}
                  >
                    <div
                      className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl text-2xl"
                      style={{ background: "var(--fg-page-bg)", border: `1px solid ${accent}40` }}
                    >
                      {emoji}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <h3 className="truncate text-base font-semibold" style={{ color: "var(--fg-text)" }}>{label}</h3>
                        {folder.selected && (
                          <span className="shrink-0 rounded-full px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wider"
                                style={{ background: `${accent}1a`, color: accent }}>
                            Default
                          </span>
                        )}
                      </div>
                      {folder.tagline && (
                        <p className="mt-1 line-clamp-2 text-xs leading-snug" style={{ color: "var(--fg-text-muted)" }}>
                          {folder.tagline}
                        </p>
                      )}
                      <div className="mt-2 flex items-center gap-2 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
                        <span>{count === 0 ? "No chats" : count === 1 ? "1 chat" : `${count} chats`}</span>
                        <span>·</span>
                        <button
                          className={isAdmin ? "rounded px-1 transition hover:opacity-70" : "cursor-default"}
                          disabled={!isAdmin || busyId === folder.id}
                          onClick={isAdmin ? () => toggleScope(folder) : undefined}
                          style={{
                            color: isPersonal ? accent : "var(--fg-text-dim)",
                            background: isPersonal ? `${accent}14` : "transparent",
                          }}
                          title={isAdmin ? "Click to toggle scope" : isPersonal ? "Personal agent" : "Shared agent"}
                          type="button"
                        >
                          {isPersonal ? "Personal" : "Shared"}
                        </button>
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 px-4 py-3">
                    <button
                      className="flex-1 rounded-lg px-3 py-2 text-sm font-medium transition hover:opacity-90"
                      onClick={() => onNewChat(folder.id)}
                      style={{ background: accent, color: folder.accentColor ? "#FFFFFF" : "var(--fg-accent-text)" }}
                      type="button"
                    >
                      New chat
                    </button>
                    {count > 0 && onViewChats && (
                      <button
                        className="rounded-lg border px-2.5 py-2 text-xs transition hover:opacity-70"
                        onClick={() => onViewChats(folder.id)}
                        style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
                        title="View chats with this agent"
                        type="button"
                      >
                        Chats
                      </button>
                    )}
                    <button
                      className="rounded-lg border px-2.5 py-2 text-xs transition hover:opacity-70"
                      onClick={() => onSetDefault(folder.id)}
                      style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
                      title="Make default for new chats"
                      type="button"
                    >
                      ★
                    </button>
                    {isAdmin && onEditAgent && (
                      <button
                        className="rounded-lg border px-2.5 py-2 text-xs transition hover:opacity-70"
                        onClick={() => onEditAgent(folder.id)}
                        style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
                        title="Edit identity"
                        type="button"
                      >
                        Edit
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
