"use client";
/**
 * Workspace pane — chat Files view and admin Workspaces management UI.
 *
 * `WorkspacePane` renders the attached workspace's file tree/preview (or the
 * workspace picker when none is attached). `WorkspacesView` hosts the admin
 * management view with Settings (Project folders + Run), Manifest (managed
 * workspaces only), and Files tabs. `WorkspaceTerminal` powers the top-level
 * Terminal view in the chat workspace panel.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { looksLikeHtmlFragment } from "./html-content";
import { MarkdownContent } from "./markdown-content";
import { userGet, userSet } from "@/lib/user-storage";
import { isAudioPath, isImagePath } from "@/lib/artifacts";
import { FileDownloadLink, FileTree, FilePathBreadcrumbs, fileTreeIcons, type FileTreeEntry } from "./file-tree";
import { EditVariantToggle, MarkdownEditorBody, useStoredEditVariant } from "./markdown-editor";
import { WorkspaceRunSettings } from "./sessions/workspace-run-settings";
import { useFeatures } from "@/lib/features-client";
import { workspaceInspectorTabs, type WorkspaceInspectorTab } from "@/lib/workspace-inspector";
import { batchInput, coalesceInput, keyToInput, type InputItem } from "@/lib/sessions/key-input";
import { Icons } from "./nav/icons";
import { useSmartFiles } from "./workspace/use-smart-files";
import { WorkspaceFullscreenIcon } from "./workspace/workspace-panel";
import {
  FilesGridBrowser,
  GRID_VIEW_ICONS,
  LinkPublishedInline,
  PublishedArtifactPreview,
  SmartTreeBrowser,
} from "./workspace/smart-files-browser";
import { hasDotSegment, workspaceFileDownloadUrl, type SmartPublishedItem } from "@/lib/smart-files-tree";
import "@xterm/xterm/css/xterm.css";

type Workspace = {
  id: string;
  name: string;
  kind: "linked" | "managed";
  root_path: string;
  manifest_id: string | null;
  agent_id: string | null;
  status: "building" | "ready" | "error" | "archived";
  meta: string;
  writable?: boolean | null;
  /** Why the folder can't be used from this machine (remote or unconfigured herdr server); no Files view. */
  files_blocked?: string | null;
  manifest?: TemplateInfo | null;
  policy?: PolicySummary;
  activeThreadCount?: number;
  /** Project roots the Files view follows (lib/project-folders). */
  projectFolders?: string[];
};

/**
 * Settings → Project folders: where one-folder-per-job projects live, so the
 * Files view can follow the ones a chat is changing. Comma-separated
 * workspace folders; each direct child is one project. Empty turns it off.
 */
function ProjectFoldersSetting({ workspace, onSaved }: { workspace: Workspace; onSaved: (ws: Workspace) => void }) {
  const current = (workspace.projectFolders ?? ["projects"]).join(", ");
  const [draft, setDraft] = useState(current);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save() {
    setSaving(true);
    setError(null);
    try {
      const folders = draft.split(",").map((f) => f.trim()).filter(Boolean);
      const res = await fetch(`/api/workspaces/${workspace.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectFolders: folders }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Save failed");
      onSaved(data);
      setDraft((data.projectFolders ?? folders).join(", "));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="space-y-1.5 border-b px-4 py-2.5 text-xs" style={{ borderColor: "var(--fg-elevated-border)" }}>
      <label className="block font-medium" htmlFor={`project-folders-${workspace.id}`} style={{ color: "var(--fg-text)" }}>Project folders</label>
      <div className="flex gap-2">
        <input
          className="min-w-0 flex-1 rounded border bg-transparent px-2 py-1 font-mono text-[12px] outline-none"
          id={`project-folders-${workspace.id}`}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="none"
          style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
          value={draft}
        />
        <button className="shrink-0 rounded border px-2.5 py-1 transition hover:opacity-80 disabled:opacity-40" disabled={saving || draft.trim() === current} onClick={() => void save()} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }} type="button">{saving ? "Saving…" : "Save"}</button>
      </div>
      <div style={{ color: "var(--fg-text-dim)" }}>Each folder directly inside these is one project (default <span className="font-mono">projects</span>). When a chat changes files in one, Files focuses on it. Leave empty to turn this off.</div>
      {error && <div style={{ color: "var(--fg-error-text)" }}>{error}</div>}
    </div>
  );
}

function WritableBadge({ writable }: { writable: boolean | null | undefined }) {
  if (writable == null) return null;
  return (
    <WorkspaceBadge
      tone={writable ? "green" : "amber"}
      title={writable
        ? "This process can write inside the workspace"
        : "Read-only from this process — file ownership or the service sandbox blocks writes"}
    >
      {writable ? "read-write" : "read-only"}
    </WorkspaceBadge>
  );
}

type ManifestSource = { type: "data" | "plugin"; path: string; plugin?: string };
type AllowDenySummary = { allow?: string[]; deny?: string[] };
type PolicySummary = {
  plugins: string[];
  disabledPlugins: string[];
  tools: AllowDenySummary;
  skills: AllowDenySummary;
  context: AllowDenySummary;
};
type TemplateInfo = {
  slug: string;
  name: string;
  description: string;
  source?: ManifestSource;
  policy?: PolicySummary;
};
type WorkspaceSource = {
  id: string;
  kind: "virtual" | "manifest" | "linked";
  name: string;
  description: string;
  manifest_id: string | null;
  workspace_id: string | null;
  root_path: string | null;
  status?: "building" | "ready" | "error" | "archived";
  source?: ManifestSource;
  policy?: PolicySummary;
  activeInstanceCount: number;
  activeThreadCount: number;
};
type WorkspaceFileMode = "preview" | "edit";
type WorkspacePreviewMode = "markdown" | "html" | "svg" | "plain-text";
type ManifestRaw = {
  slug: string;
  content: string;
  source?: ManifestSource;
  editable?: boolean;
  readOnlyReason?: string | null;
  savesAsLocalOverride?: boolean;
};

type WorkspaceBadgeTone = "muted" | "green" | "blue" | "amber" | "red";

function WorkspaceBadge({
  children,
  tone = "muted",
  title,
}: {
  children: React.ReactNode;
  tone?: WorkspaceBadgeTone;
  title?: string;
}) {
  const styleByTone: Record<WorkspaceBadgeTone, React.CSSProperties> = {
    muted: { background: "rgba(148, 163, 184, 0.14)", color: "var(--fg-text-dim)" },
    green: { background: "rgba(74, 222, 128, 0.15)", color: "rgb(34, 197, 94)" },
    blue: { background: "rgba(59, 130, 246, 0.14)", color: "rgb(37, 99, 235)" },
    amber: { background: "rgba(251, 191, 36, 0.14)", color: "rgb(217, 119, 6)" },
    red: { background: "rgba(248, 113, 113, 0.14)", color: "rgb(248, 113, 113)" },
  };
  return (
    <span
      className="shrink-0 rounded px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide"
      style={styleByTone[tone]}
      title={title}
    >
      {children}
    </span>
  );
}

function linkedWorkspaceSourceManifest(source: WorkspaceSource): string {
  return [
    "---",
    `name: ${source.name}`,
    "kind: linked",
    `root_path: ${source.root_path || ""}`,
    `status: ${source.status || "unknown"}`,
    "---",
    "",
    `# ${source.name}`,
    "",
    "This workspace source links to an existing directory on the server.",
    "",
    "| Key | Value |",
    "|---|---|",
    `| Type | linked directory |`,
    `| Root path | \`${source.root_path || ""}\` |`,
    `| Status | ${source.status || "unknown"} |`,
  ].join("\n");
}

function splitManifestMarkdown(content: string): { frontmatter: string | null; body: string } {
  const match = content.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/);
  if (!match) return { frontmatter: null, body: content };
  return { frontmatter: match[1].trim(), body: (match[2] || "").trim() };
}

function parseFrontmatterRows(frontmatter: string): Array<{ key: string; value: string; multiline: boolean }> {
  const rows: Array<{ key: string; value: string; multiline: boolean }> = [];
  const lines = frontmatter.split(/\r?\n/);
  let current: { key: string; value: string; multiline: boolean } | null = null;
  for (const line of lines) {
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (match) {
      current = { key: match[1], value: match[2], multiline: false };
      rows.push(current);
    } else if (current) {
      current.value = current.value ? `${current.value}\n${line}` : line;
      current.multiline = true;
    }
  }
  return rows;
}

function ManifestMarkdownPreview({ content }: { content: string }) {
  const { frontmatter, body } = splitManifestMarkdown(content);
  const rows = frontmatter ? parseFrontmatterRows(frontmatter) : [];
  return (
    <div className="space-y-5">
      {frontmatter && (
        <div className="rounded-lg border" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
          <div className="border-b px-3 py-2 text-xs font-medium" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}>
            Front Matter
          </div>
          {rows.length > 0 ? (
            <div className="divide-y" style={{ borderColor: "var(--fg-elevated-border)" }}>
              {rows.map((row) => (
                <div key={row.key} className="grid gap-2 px-3 py-2 text-xs sm:grid-cols-[130px_1fr]">
                  <div className="font-medium" style={{ color: "var(--fg-text-muted)" }}>{row.key}</div>
                  {row.multiline ? (
                    <pre className="min-w-0 whitespace-pre-wrap rounded border px-2 py-1 leading-5" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)", background: "var(--fg-page-bg)", fontFamily: "var(--fg-editor-font, monospace)" }}>
                      {row.value || "(empty)"}
                    </pre>
                  ) : (
                    <div className="min-w-0 break-words leading-5" style={{ color: "var(--fg-text)" }}>{row.value || "(empty)"}</div>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <pre className="whitespace-pre-wrap p-3 text-xs leading-5" style={{ color: "var(--fg-text)", fontFamily: "var(--fg-editor-font, monospace)" }}>
              {frontmatter}
            </pre>
          )}
        </div>
      )}
      {body ? (
        <div className="prose-sm max-w-none">
          <MarkdownContent content={body} />
        </div>
      ) : !frontmatter ? (
        <div className="text-sm" style={{ color: "var(--fg-text-muted)" }}>No manifest content.</div>
      ) : null}
    </div>
  );
}

const WORKSPACE_EDIT_VARIANT_KEY = "agents-workspace-edit-variant";


function workspacePreviewMode(path: string, content: string): WorkspacePreviewMode {
  const ext = path.split(".").pop()?.toLowerCase() || "";
  if (["md", "mdx", "markdown"].includes(ext)) return "markdown";
  if (["html", "htm"].includes(ext)) return "html";
  if (ext === "svg") return "svg";
  if (looksLikeHtmlFragment(content) && ["", "txt"].includes(ext)) return "html";
  return "plain-text";
}

const btnStyle: React.CSSProperties = {
  borderColor: "var(--fg-elevated-border)",
  color: "var(--fg-text-muted)",
};
const accentBtnStyle: React.CSSProperties = {
  background: "var(--fg-accent)",
  color: "var(--fg-accent-text)",
};

function SourceBadge({ source }: { source?: ManifestSource | null }) {
  if (!source) return null;
  const label = source.type === "plugin" ? source.plugin || "plugin" : "local";
  return (
    <WorkspaceBadge title={source.path}>
      {label}
    </WorkspaceBadge>
  );
}

function joinCompact(items: string[] | undefined, empty = "none") {
  if (!items?.length) return empty;
  if (items.length <= 5) return items.join(", ");
  return `${items.slice(0, 5).join(", ")} +${items.length - 5}`;
}

function CapabilitySummary({ policy, compact = false }: { policy?: PolicySummary | null; compact?: boolean }) {
  if (!policy) return null;
  const rows = [
    ["Plugins", joinCompact(policy.plugins, "default")],
    ["Tools", joinCompact(policy.tools?.allow, "default")],
    ["Skills", joinCompact(policy.skills?.allow, "default")],
    ["Context", joinCompact(policy.context?.allow, "default")],
  ] as const;
  return (
    <div
      className={`space-y-1 ${compact ? "py-1" : "py-2"}`}
    >
      {rows.map(([label, value]) => (
        <div key={label} className="flex gap-2 text-[10px]">
          <span className="w-12 shrink-0 font-medium" style={{ color: "var(--fg-text-muted)" }}>{label}</span>
          <span className="min-w-0 truncate" style={{ color: "var(--fg-text-dim)" }} title={value}>{value}</span>
        </div>
      ))}
      {!!policy.disabledPlugins.length && (
        <div className="flex gap-2 text-[10px]">
          <span className="w-12 shrink-0 font-medium" style={{ color: "var(--fg-text-muted)" }}>Disabled</span>
          <span className="min-w-0 truncate" style={{ color: "var(--fg-text-dim)" }} title={policy.disabledPlugins.join(", ")}>
            {joinCompact(policy.disabledPlugins)}
          </span>
        </div>
      )}
    </div>
  );
}

// ─── Terminal (xterm over /api/pty) ───

const TERM_FONT_KEY = "agents-terminal-font-size";
const TERM_FONT_DEFAULT = 13;
const clampTermFont = (n: number) => Math.min(24, Math.max(8, n));

function loadTermFont(): number {
  if (typeof window === "undefined") return TERM_FONT_DEFAULT;
  const v = parseInt(userGet(TERM_FONT_KEY) || "", 10);
  return Number.isFinite(v) ? clampTermFont(v) : TERM_FONT_DEFAULT;
}

/**
 * The workspace terminal: the app's own shell (xterm over /api/pty) for admins on a
 * default-server workspace, else a herdr shell pane on the workspace's server.
 */
export function WorkspaceTerminal({ workspaceId }: { workspaceId: string }) {
  const [mode, setMode] = useState<{ id: string; mode: "pty" | "pane" | "error"; text?: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/workspaces/${workspaceId}/terminal`)
      .then(async (r) => {
        const d = await r.json().catch(() => ({}));
        if (cancelled) return;
        setMode(r.ok ? { id: workspaceId, mode: d.mode === "pty" ? "pty" : "pane", text: d.text } : { id: workspaceId, mode: "error", text: d.error || "The terminal isn't available." });
      })
      .catch(() => { if (!cancelled) setMode({ id: workspaceId, mode: "error", text: "The terminal isn't available." }); });
    return () => { cancelled = true; };
  }, [workspaceId]);
  if (!mode || mode.id !== workspaceId) return <div className="p-4 text-xs" style={{ color: "var(--fg-text-dim)" }}>Connecting terminal…</div>;
  if (mode.mode === "pty") return <PtyTerminal workspaceId={workspaceId} />;
  if (mode.mode === "error") return <div className="p-4 text-xs" style={{ color: "var(--fg-text-dim)" }}>{mode.text}</div>;
  return <PaneTerminal workspaceId={workspaceId} initial={mode.text ?? ""} />;
}

/** A herdr shell pane: its screen polled, keys typed into it (as the session terminal view does). */
function PaneTerminal({ workspaceId, initial }: { workspaceId: string; initial: string }) {
  const [screen, setScreen] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);
  const queue = useRef<InputItem[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flush = useRef<Promise<void>>(Promise.resolve());

  const load = useCallback(() => {
    fetch(`/api/workspaces/${workspaceId}/terminal`)
      .then(async (r) => {
        const d = await r.json().catch(() => ({}));
        if (r.ok) { setScreen(String(d.text ?? "")); setError(null); } else setError(d.error || "The terminal isn't available.");
      })
      .catch(() => setError("The terminal isn't available."));
  }, [workspaceId]);

  useEffect(() => {
    const iv = setInterval(() => { if (document.visibilityState === "visible") load(); }, focused ? 1000 : 3000);
    return () => clearInterval(iv);
  }, [load, focused]);

  useEffect(() => {
    const el = preRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [screen]);

  function typeInto(item: InputItem) {
    queue.current.push(item);
    if (timer.current) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      const batch = coalesceInput(queue.current.splice(0));
      if (!batch.length) return;
      flush.current = flush.current.then(async () => {
        for (const input of batchInput(batch)) {
          const res = await fetch(`/api/workspaces/${workspaceId}/terminal`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ input }) });
          if (!res.ok) { setError((await res.json().catch(() => ({}))).error || "Couldn't send keys"); return; }
        }
        setTimeout(load, 120);
        setTimeout(load, 700);
      }).catch(() => setError("Couldn't send keys"));
    }, 40);
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden" style={{ background: "#0b0e14" }}>
      <pre
        ref={preRef}
        aria-label="Workspace terminal: click and type to send keys"
        className="flex-1 cursor-text overflow-auto whitespace-pre p-2 font-mono text-[12px] leading-[1.35] outline-none"
        onBlur={() => setFocused(false)}
        onFocus={() => setFocused(true)}
        onKeyDown={(e) => {
          if (e.ctrlKey && e.key === "]") { e.preventDefault(); preRef.current?.blur(); return; }
          if (e.ctrlKey && e.key.toLowerCase() === "c" && window.getSelection()?.toString()) return;
          const item = keyToInput({ key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing });
          if (!item) return;
          e.preventDefault();
          e.stopPropagation();
          typeInto(item);
        }}
        onPaste={(e) => {
          const text = e.clipboardData.getData("text/plain");
          if (!text) return;
          e.preventDefault();
          typeInto({ text });
        }}
        style={{ color: "#d8dee9", boxShadow: focused ? "inset 0 0 0 1px var(--fg-accent)" : undefined }}
        tabIndex={0}
      >
        {screen}
      </pre>
      <div className="px-3 py-1 text-[11px]" style={{ color: error ? "var(--fg-error-text)" : "var(--fg-text-dim)" }}>
        {error ?? (focused ? "Typing goes to the terminal · Ctrl+] or click outside to stop" : "Click the terminal to type into it")}
      </div>
    </div>
  );
}

function PtyTerminal({ workspaceId }: { workspaceId: string }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<"connecting" | "open" | "closed" | "error">("connecting");
  // Terminal font size is its own persisted setting — intentionally not tied
  // to any document/editor text size, so it survives the terminal moving to
  // other surfaces later.
  const [fontSize, setFontSize] = useState(loadTermFont);
  const fontSizeRef = useRef(fontSize);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const termRef = useRef<any>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fitRef = useRef<any>(null);
  const sendResizeRef = useRef<() => void>(() => {});

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let disposed = false;
    let ws: WebSocket | null = null;
    let observer: ResizeObserver | null = null;

    (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
      ]);
      if (disposed) return;

      const term = new Terminal({
        fontSize: fontSizeRef.current,
        fontFamily: "'JetBrains Mono', 'SF Mono', 'Fira Code', monospace",
        cursorBlink: true,
        scrollback: 10000,
        theme: { background: "#0b0e14" },
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(el);
      fit.fit();
      termRef.current = term;
      fitRef.current = fit;

      // Ctrl/Cmd +/−/0 resize the terminal text instead of zooming the page.
      // Only fires while the terminal has focus.
      term.attachCustomKeyEventHandler((e: KeyboardEvent) => {
        if ((e.ctrlKey || e.metaKey) && e.type === "keydown") {
          if (e.key === "+" || e.key === "=") {
            e.preventDefault();
            setFontSize((s) => clampTermFont(s + 1));
            return false;
          }
          if (e.key === "-" || e.key === "_") {
            e.preventDefault();
            setFontSize((s) => clampTermFont(s - 1));
            return false;
          }
          if (e.key === "0") {
            e.preventDefault();
            setFontSize(TERM_FONT_DEFAULT);
            return false;
          }
        }
        return true;
      });

      const proto = window.location.protocol === "https:" ? "wss" : "ws";
      ws = new WebSocket(`${proto}://${window.location.host}/api/pty?workspaceId=${encodeURIComponent(workspaceId)}`);
      ws.binaryType = "arraybuffer";

      const sendResize = () => {
        if (ws?.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ t: "resize", cols: term.cols, rows: term.rows }));
        }
      };
      sendResizeRef.current = sendResize;

      ws.onopen = () => {
        setStatus("open");
        sendResize();
        term.focus();
      };
      ws.onmessage = (e) => {
        term.write(typeof e.data === "string" ? e.data : new Uint8Array(e.data));
      };
      ws.onclose = () => setStatus("closed");
      ws.onerror = () => setStatus("error");

      const encoder = new TextEncoder();
      term.onData((data: string) => {
        if (ws?.readyState === WebSocket.OPEN) ws.send(encoder.encode(data));
      });

      observer = new ResizeObserver(() => {
        try {
          fit.fit();
          sendResize();
        } catch { /* container hidden */ }
      });
      observer.observe(el);
    })();

    return () => {
      disposed = true;
      observer?.disconnect();
      try { ws?.close(); } catch { /* already closed */ }
      try { termRef.current?.dispose(); } catch { /* already disposed */ }
      termRef.current = null;
      fitRef.current = null;
    };
  }, [workspaceId]);

  // Apply font-size changes to the live terminal without reconnecting.
  useEffect(() => {
    fontSizeRef.current = fontSize;
    try { userSet(TERM_FONT_KEY, String(fontSize)); } catch { /* storage unavailable */ }
    const term = termRef.current;
    if (!term) return;
    term.options.fontSize = fontSize;
    try {
      fitRef.current?.fit();
      sendResizeRef.current();
    } catch { /* container hidden */ }
  }, [fontSize]);

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <div ref={containerRef} className="agents-terminal flex-1 overflow-hidden p-1" style={{ background: "#0b0e14" }} />
      {status !== "open" && (
        <div className="px-3 py-1 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
          {status === "connecting" && "Connecting terminal…"}
          {status === "closed" && "Terminal session ended — switch tabs and back to reconnect."}
          {status === "error" && "Terminal connection failed (is the custom server running?)"}
        </div>
      )}
    </div>
  );
}

// ─── File browser ───
// Tree rendering is the shared <FileTree> (components/file-tree.tsx) — the
// same component behind the artifact pane's browser, so icons, keyboard nav,
// refresh, and breadcrumb behavior stay identical across surfaces.

const FILES_VIEW_MODE_KEY = "agents-files-view-mode";
const FILES_HIDE_DOTFILES_KEY = "agents-files-hide-dotfiles";

function WorkspaceFiles({
  workspace,
  refreshNonce,
  openPath,
  onBreadcrumb,
  showTreeNonce = 0,
  focusDirs,
  onShowAllFiles,
  threadId,
  visible = true,
  canLinkPublished = false,
  headerInCard = false,
  readOnly = false,
  isAdmin = false,
  onRefreshingChange,
  onDirtyChange,
  isFullscreen = false,
  onToggleFullscreen,
}: {
  workspace: Workspace;
  refreshNonce: number;
  openPath?: { path: string; nonce: number } | null;
  onBreadcrumb?: (dirPath: string) => boolean;
  showTreeNonce?: number;
  focusDirs?: string[];
  onShowAllFiles?: () => void;
  threadId?: string | null;
  visible?: boolean;
  canLinkPublished?: boolean;
  headerInCard?: boolean;
  readOnly?: boolean;
  isAdmin?: boolean;
  onRefreshingChange?: (refreshing: boolean) => void;
  onDirtyChange?: (dirty: boolean) => void;
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
}) {
  const [filePath, setFilePath] = useState<string | null>(null);
  const [openPublished, setOpenPublished] = useState<SmartPublishedItem | null>(null);
  const [fileContent, setFileContent] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [mode, setMode] = useState<WorkspaceFileMode>("preview");
  const [editVariant, setEditVariant] = useStoredEditVariant(WORKSPACE_EDIT_VARIANT_KEY);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const latestContentRef = useRef("");
  const filePathRef = useRef<string | null>(null);
  const [mediaNonce, setMediaNonce] = useState(0);
  const [imageError, setImageError] = useState(false);
  const [imageMeta, setImageMeta] = useState<{ width: number; height: number } | null>(null);
  const [treeRefreshing, setTreeRefreshing] = useState(false);
  const [manualNonce, setManualNonce] = useState(0);
  // Option 1 Smart Files controls
  const [scope, setScope] = useState<"active" | "all">(threadId ? "active" : "all");
  const [includeRead, setIncludeRead] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [viewMode, setViewMode] = useState<"list" | "grid">(() => (userGet(FILES_VIEW_MODE_KEY) === "grid" ? "grid" : "list"));
  const [hideDotfiles, setHideDotfiles] = useState<boolean>(() => userGet(FILES_HIDE_DOTFILES_KEY) !== "0");
  const [publishedOpen, setPublishedOpen] = useState(true);
  const [gridCwd, setGridCwd] = useState("");

  // artifacts/ starts revealed in All mode — it's a folder users watch.
  const [reveal, setReveal] = useState<{ path: string; nonce: number } | null>({ path: "artifacts", nonce: 0 });

  const combinedNonce = refreshNonce + manualNonce;
  const smartFiles = useSmartFiles(threadId, !!threadId && visible && !workspace.files_blocked, combinedNonce);

  useEffect(() => {
    onRefreshingChange?.(treeRefreshing || smartFiles.loading);
  }, [treeRefreshing, smartFiles.loading, onRefreshingChange]);

  useEffect(() => {
    onDirtyChange?.(dirty && filePath !== null);
  }, [dirty, filePath, onDirtyChange]);

  useEffect(() => () => {
    onDirtyChange?.(false);
  }, [onDirtyChange]);

  // Reset per-thread transient preview/navigation state when switching threads.
  useEffect(() => {
    const t = setTimeout(() => {
      filePathRef.current = null;
      setFilePath(null);
      setOpenPublished(null);
      setImageError(false);
      setImageMeta(null);
      setGridCwd("");
      setScope(threadId ? "active" : "all");
    }, 0);
    return () => clearTimeout(t);
  }, [threadId]);

  // Opened from elsewhere (the Changed list or a chat link): reveal its folder and open it.
  const openedNonce = useRef<number | null>(null);
  useEffect(() => {
    if (!openPath || openedNonce.current === openPath.nonce) return;
    const slash = openPath.path.lastIndexOf("/");
    const t = setTimeout(() => {
      openedNonce.current = openPath.nonce;
      setOpenPublished(null);
      setReveal({ path: slash > 0 ? openPath.path.slice(0, slash) : "", nonce: openPath.nonce });
      void openFile(openPath.path);
    }, 0);
    return () => clearTimeout(t);
  }, [openPath]); // eslint-disable-line react-hooks/exhaustive-deps

  // The host switched to All files: back to the tree.
  useEffect(() => {
    if (!showTreeNonce) return;
    const t = setTimeout(() => {
      filePathRef.current = null;
      setFilePath(null);
      setOpenPublished(null);
    }, 0);
    return () => clearTimeout(t);
  }, [showTreeNonce]);

  const loadChildren = useCallback(async (path: string) => {
    const res = await fetch(`/api/workspaces/${workspace.id}/files?path=${encodeURIComponent(path)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Failed to list directory");
    return (data.entries || []) as FileTreeEntry[];
  }, [workspace.id]);

  async function openFile(path: string) {
    setError(null);
    setOpenPublished(null);
    setImageError(false);
    setImageMeta(null);
    // Audio and raster images never load as text — the viewer streams them from the raw endpoint.
    if (isAudioPath(path) || isImagePath(path)) {
      filePathRef.current = path;
      setFilePath(path);
      setFileContent("");
      latestContentRef.current = "";
      setSavedContent("");
      setMode("preview");
      setDirty(false);
      setMediaNonce((n) => n + 1);
      return;
    }
    try {
      const res = await fetch(`/api/workspaces/${workspace.id}/files?path=${encodeURIComponent(path)}&read=1`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to read file");
      filePathRef.current = path;
      setFilePath(path);
      setFileContent(data.content);
      latestContentRef.current = data.content;
      setSavedContent(data.content);
      setMode("preview");
      setDirty(false);
      setMediaNonce((n) => n + 1);
      if (data.truncated) setError("File truncated at 1 MB — edit it in the terminal instead.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to read file");
    }
  }

  const previewMode = useMemo(
    () => filePath ? workspacePreviewMode(filePath, fileContent) : "plain-text",
    [filePath, fileContent],
  );

  async function saveFile() {
    if (!filePath || savingRef.current) return;
    const path = filePath;
    const content = fileContent;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/workspaces/${workspace.id}/files`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, content }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Save failed");
      // Another file was opened while this save was in flight.
      if (filePathRef.current !== path) return;
      // Stay in edit mode; typing that landed while the save was in flight stays dirty.
      setSavedContent(content);
      setDirty(latestContentRef.current !== content);
      setImageError(false);
      setImageMeta(null);
      setMediaNonce((n) => n + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  const downloadUrlFor = useCallback(
    (p: string) => workspaceFileDownloadUrl(workspace.id, p),
    [workspace.id],
  );

  function renderFileDownloadAction(path: string) {
    const fileName = path.split("/").pop() || path;
    return <FileDownloadLink href={downloadUrlFor(path)} name={fileName} />;
  }

  function renderFileHeader(path: string) {
    const fileName = path.split("/").pop() || path;
    return (
      <div className="flex items-center justify-between gap-2 border-b px-4 py-2" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <FilePathBreadcrumbs onNavigate={navigateToDir} path={path} />
        <div className="flex shrink-0 items-center gap-1.5">
          {onToggleFullscreen && !isFullscreen && (
            <button
              aria-label="Full screen"
              aria-pressed={false}
              className="inline-flex shrink-0 items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium transition hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)]"
              onClick={onToggleFullscreen}
              style={btnStyle}
              title="Full screen"
              type="button"
            >
              <WorkspaceFullscreenIcon active={false} />
              <span>Full screen</span>
            </button>
          )}
          <a
            aria-label={`Download ${fileName}`}
            className="inline-flex shrink-0 items-center gap-1 rounded border px-2 py-0.5 text-[11px] font-medium transition hover:opacity-80"
            download={fileName}
            href={downloadUrlFor(path)}
            style={btnStyle}
            title={dirty ? "Download last saved version" : `Download ${fileName}`}
          >
            {fileTreeIcons.download}
            <span>Download</span>
          </a>
        </div>
      </div>
    );
  }

  function renderImagePreview(path: string, srcOverride?: string | null, cacheVersion?: string) {
    if (!visible) return <div className="flex-1" />;
    if (imageError) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <div className="text-xs" style={{ color: "var(--fg-text-muted)" }}>
            {srcOverride ? "SVG markup didn\u2019t render." : "Couldn\u2019t load image."}
          </div>
          {srcOverride ? (
            <button
              className="rounded border px-3 py-1 text-xs transition hover:opacity-80"
              onClick={() => { setImageError(false); setMode("edit"); }}
              style={btnStyle}
              type="button"
            >
              Back to Edit
            </button>
          ) : (
            <button
              className="rounded border px-3 py-1 text-xs transition hover:opacity-80"
              onClick={() => { setImageError(false); setMediaNonce((n) => n + 1); }}
              style={btnStyle}
              type="button"
            >
              Retry
            </button>
          )}
        </div>
      );
    }
    const fileName = path.split("/").pop() || path;
    const rawImageSrc = srcOverride || `/api/workspaces/${workspace.id}/files?path=${encodeURIComponent(path)}&raw=1&v=${cacheVersion ?? `${combinedNonce}-${mediaNonce}`}`;
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 overflow-auto p-6">
        <div
          className="overflow-hidden rounded-lg border"
          style={{
            borderColor: "var(--fg-elevated-border)",
            background: "repeating-conic-gradient(rgba(128,128,128,0.12) 0% 25%, transparent 0% 50%) 50% / 16px 16px",
          }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            alt={fileName}
            className="block max-h-[75vh] max-w-full object-contain"
            onError={() => setImageError(true)}
            onLoad={(e) => {
              setImageError(false);
              setImageMeta({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight });
            }}
            src={rawImageSrc}
          />
        </div>
        <div className="text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
          {fileName}
          {imageMeta && imageMeta.width > 0 ? ` · ${imageMeta.width} × ${imageMeta.height}` : ""}
        </div>
      </div>
    );
  }

  // Breadcrumb navigation: close the viewer and reveal the folder in the tree/grid.
  function navigateToDir(dirPath: string) {
    filePathRef.current = null;
    setFilePath(null);
    setOpenPublished(null);
    if (onBreadcrumb?.(dirPath)) return;
    if (viewMode === "grid") setGridCwd(dirPath);
    else setReveal({ path: dirPath, nonce: Date.now() });
  }

  function triggerRefresh() {
    setManualNonce((n) => n + 1);
    smartFiles.refresh();
  }

  function toggleViewMode() {
    const next = viewMode === "list" ? "grid" : "list";
    setViewMode(next);
    userSet(FILES_VIEW_MODE_KEY, next);
  }

  function toggleHideDotfiles() {
    const next = !hideDotfiles;
    setHideDotfiles(next);
    userSet(FILES_HIDE_DOTFILES_KEY, next ? "1" : "0");
  }

  const svgDataUrl = useMemo(() => {
    if (previewMode !== "svg" || mode !== "preview" || !dirty) return null;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(fileContent)}`;
  }, [previewMode, mode, dirty, fileContent]);

  const isRunAs = !!smartFiles.data?.runAs;
  const effectiveHideDotfiles = isRunAs ? true : hideDotfiles;
  const edited = useMemo(
    () => (smartFiles.data?.edited ?? []).filter((f) => !effectiveHideDotfiles || !hasDotSegment(f.path)),
    [smartFiles.data?.edited, effectiveHideDotfiles],
  );
  const referenced = useMemo(
    () => (smartFiles.data?.referenced ?? []).filter((f) => !effectiveHideDotfiles || !hasDotSegment(f.path)),
    [smartFiles.data?.referenced, effectiveHideDotfiles],
  );
  const published = smartFiles.data?.published ?? [];
  const smartMode = !!threadId && scope === "active";
  const activeCount = edited.length + published.length;
  const qLower = filterText.trim().toLowerCase();
  const filteredPublished = qLower
    ? published.filter((p) => p.title.toLowerCase().includes(qLower) || p.shortCode.toLowerCase().includes(qLower))
    : published;
  const currentPublished = openPublished
    ? (published.find((p) => p.shortCode === openPublished.shortCode) ?? openPublished)
    : null;

  if (workspace.files_blocked) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs" style={{ color: "var(--fg-text-muted)" }}>
        <div>Files aren&apos;t available. {workspace.files_blocked}.</div>
        <div style={{ color: "var(--fg-text-dim)" }}>
          {isAdmin ? "Configure under Workspaces → Settings." : "Ask an admin to change this workspace's server."}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {error && (
        <div className="px-3 py-1.5 text-[11px]" style={{ color: "rgb(248, 113, 113)" }}>{error}</div>
      )}

      {currentPublished ? (
        <PublishedArtifactPreview
          isFullscreen={isFullscreen}
          item={currentPublished}
          onChanged={smartFiles.refresh}
          onNavigatePublished={() => {
            setOpenPublished(null);
            if (viewMode === "grid") setGridCwd("__published__");
          }}
          onNavigateRoot={() => {
            setOpenPublished(null);
            if (viewMode === "grid") setGridCwd("");
          }}
          onToggleFullscreen={isFullscreen ? undefined : onToggleFullscreen}
          readOnly={readOnly}
          threadId={threadId}
        />
      ) : filePath && isAudioPath(filePath) ? (
        <div className="flex flex-1 flex-col overflow-hidden">
          {renderFileHeader(filePath)}
          <div className="flex flex-1 flex-col items-center justify-center gap-6 p-8">
            <div className="text-sm" style={{ color: "var(--fg-text)" }}>{filePath.split("/").pop()}</div>
            <audio
              className="w-full max-w-xl"
              controls
              preload="metadata"
              src={`/api/workspaces/${workspace.id}/files?path=${encodeURIComponent(filePath)}&raw=1`}
            />
          </div>
        </div>
      ) : filePath && isImagePath(filePath) ? (
        <div className="flex flex-1 flex-col overflow-hidden">
          {renderFileHeader(filePath)}
          {renderImagePreview(filePath)}
        </div>
      ) : filePath ? (
        <div className="flex flex-1 flex-col overflow-hidden">
          {/* Breadcrumb header — every crumb navigates back to the tree */}
          {renderFileHeader(filePath)}
          <div className="flex items-center gap-1 border-b px-3 py-1.5" style={{ borderColor: "var(--fg-elevated-border)" }}>
            <button
              className={`rounded px-2 py-1 text-xs transition ${mode === "preview" ? "font-medium" : ""}`}
              onClick={() => { setImageError(false); setMode("preview"); }}
              style={{
                color: mode === "preview" ? "var(--fg-text)" : "var(--fg-text-muted)",
                background: mode === "preview" ? "var(--fg-elevated)" : "transparent",
              }}
              type="button"
            >
              Preview
            </button>
            <button
              className={`rounded px-2 py-1 text-xs transition ${mode === "edit" ? "font-medium" : ""}`}
              onClick={() => {
                if (mode === "edit") {
                  setFileContent(savedContent);
                  latestContentRef.current = savedContent;
                  setDirty(false);
                  setImageError(false);
                  setMode("preview");
                } else {
                  setMode("edit");
                }
              }}
              style={{
                color: mode === "edit" ? "var(--fg-text)" : "var(--fg-text-muted)",
                background: mode === "edit" ? "var(--fg-elevated)" : "transparent",
              }}
              type="button"
            >
              {mode === "edit" ? (dirty ? "Cancel" : "Done") : "Edit"}
            </button>
            {mode === "edit" && previewMode === "markdown" && (
              <span className="ml-1"><EditVariantToggle onChange={setEditVariant} value={editVariant} /></span>
            )}
            {mode === "edit" && dirty && (
              <button
                className="ml-1 shrink-0 rounded px-3 py-1 text-[11px] font-medium transition hover:opacity-90 disabled:opacity-40"
                disabled={saving}
                onClick={saveFile}
                style={accentBtnStyle}
                type="button"
              >
                {saving ? "Saving…" : "Save"}
              </button>
            )}
            {mode === "edit" && !dirty && (
              <span className="ml-1 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>Saved</span>
            )}
          </div>
          {mode === "preview" ? (
            previewMode === "html" ? (
              <iframe
                className="flex-1 border-0"
                sandbox="allow-scripts allow-popups"
                srcDoc={fileContent}
                style={{ background: "#fff" }}
                title={filePath}
              />
            ) : previewMode === "svg" ? (
              renderImagePreview(filePath, svgDataUrl, String(mediaNonce))
            ) : previewMode === "markdown" ? (
              <div className="flex-1 overflow-y-auto p-4" style={{ fontFamily: "var(--fg-editor-font)", fontSize: "var(--fg-editor-font-size)" }}>
                <ManifestMarkdownPreview content={fileContent} />
              </div>
            ) : (
              <div className="flex-1 overflow-y-auto p-4" style={{ fontFamily: "var(--fg-editor-font)", fontSize: "var(--fg-editor-font-size)" }}>
                <pre className="whitespace-pre-wrap text-sm leading-7" style={{ color: "var(--fg-text)", fontFamily: "inherit" }}>
                  {fileContent}
                </pre>
              </div>
            )
          ) : (
            <MarkdownEditorBody
              onChange={(md) => { latestContentRef.current = md; setFileContent(md); setDirty(md !== savedContent); }}
              onSave={() => { if (dirty) void saveFile(); }}
              value={fileContent}
              variant={previewMode === "markdown" ? editVariant : "code"}
            />
          )}
        </div>
      ) : (
        <div className="flex flex-1 flex-col overflow-hidden">
          {/* Option 1 compact filter strip — no redundant Files header row */}
          <div className="flex shrink-0 flex-col gap-1.5 border-b px-2.5 py-2" style={{ borderColor: "var(--fg-elevated-border)" }}>
            <div className="flex min-w-0 items-center gap-1.5">
              {threadId && (
                <div aria-label="Files scope" className="flex shrink-0 items-center rounded-md border p-0.5" role="group" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
                  <button
                    aria-pressed={scope === "active"}
                    className="flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition"
                    onClick={() => { setScope("active"); setGridCwd(""); }}
                    style={scope === "active" ? { background: "var(--fg-accent-subtle-bg)", color: "var(--fg-text)" } : { color: "var(--fg-text-muted)" }}
                    title="Files edited or created in this chat"
                    type="button"
                  >
                    <span>Active</span>
                    <span className="text-[10px] tabular-nums" style={{ color: "var(--fg-text-dim)" }}>{activeCount}</span>
                  </button>
                  <button
                    aria-pressed={scope === "all"}
                    className="rounded px-2 py-0.5 text-[11px] font-medium transition"
                    onClick={() => { setScope("all"); setGridCwd(""); }}
                    style={scope === "all" ? { background: "var(--fg-accent-subtle-bg)", color: "var(--fg-text)" } : { color: "var(--fg-text-muted)" }}
                    title="All files in this workspace"
                    type="button"
                  >
                    All
                  </button>
                </div>
              )}
              <label className="flex h-6 min-w-0 flex-1 items-center gap-1.5 rounded-md border px-2" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-input-bg, var(--fg-page-bg))" }}>
                <span className="shrink-0" style={{ color: "var(--fg-text-dim)" }}>{Icons.search}</span>
                <span className="sr-only">Filter files</span>
                <input
                  className="min-w-0 flex-1 bg-transparent text-xs outline-none"
                  onChange={(e) => setFilterText(e.target.value)}
                  placeholder="Filter files…"
                  style={{ color: "var(--fg-text)" }}
                  type="text"
                  value={filterText}
                />
                {filterText && (
                  <button aria-label="Clear filter" className="shrink-0 text-[11px] hover:opacity-70" onClick={() => setFilterText("")} style={{ color: "var(--fg-text-dim)" }} type="button">
                    ×
                  </button>
                )}
              </label>
              <button
                aria-label={viewMode === "list" ? "Switch to Icon grid view" : "Switch to List view"}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border transition hover:opacity-80"
                onClick={toggleViewMode}
                style={viewMode === "grid" ? { borderColor: "var(--fg-accent-subtle-border)", background: "var(--fg-accent-subtle-bg)", color: "var(--fg-text)" } : { borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text-muted)" }}
                title={viewMode === "list" ? "Icon grid view" : "List tree view"}
                type="button"
              >
                {viewMode === "list" ? GRID_VIEW_ICONS.grid : GRID_VIEW_ICONS.list}
              </button>
              {!isRunAs && (
                <button
                  aria-label={effectiveHideDotfiles ? "Show hidden files (.dotfiles)" : "Hide hidden files (.dotfiles)"}
                  aria-pressed={effectiveHideDotfiles}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border transition hover:opacity-80"
                  onClick={toggleHideDotfiles}
                  style={effectiveHideDotfiles ? { borderColor: "var(--fg-accent-subtle-border)", background: "var(--fg-accent-subtle-bg)", color: "var(--fg-text)" } : { borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text-muted)" }}
                  title={effectiveHideDotfiles ? "Hidden files (.dotfiles) hidden — click to show" : "Showing hidden files (.dotfiles)"}
                  type="button"
                >
                  {GRID_VIEW_ICONS.eyeOff}
                </button>
              )}
              {!headerInCard && (
                <button
                  aria-label="Refresh files"
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border transition hover:opacity-80"
                  onClick={triggerRefresh}
                  style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text-muted)" }}
                  title="Refresh files"
                  type="button"
                >
                  <span className={treeRefreshing || smartFiles.loading ? "animate-spin" : ""}>{fileTreeIcons.refresh}</span>
                </button>
              )}
            </div>
            {smartMode && referenced.length > 0 && (
              <div className="flex items-center justify-between text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
                <span>This chat&apos;s files</span>
                <button
                  aria-pressed={includeRead}
                  className="rounded border px-1.5 py-0.5 text-[10px] font-medium transition hover:opacity-80"
                  onClick={() => setIncludeRead((v) => !v)}
                  style={includeRead ? { borderColor: "var(--fg-accent-subtle-border)", background: "var(--fg-accent-subtle-bg)", color: "var(--fg-text)" } : { borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
                  title="Include files read in this chat"
                  type="button"
                >
                  + Read ({referenced.length})
                </button>
              </div>
            )}
          </div>

          {viewMode === "grid" ? (
            <FilesGridBrowser
              downloadUrlFor={downloadUrlFor}
              edited={edited}
              filterText={filterText}
              gridCwd={gridCwd}
              hideDotfiles={effectiveHideDotfiles}
              includeRead={includeRead}
              loadChildren={loadChildren}
              onNavigate={setGridCwd}
              onOpenFile={openFile}
              onOpenPublished={setOpenPublished}
              published={published}
              referenced={referenced}
              refreshNonce={combinedNonce}
              smartMode={smartMode}
            />
          ) : smartMode ? (
            <SmartTreeBrowser
              canLinkPublished={canLinkPublished}
              downloadUrlFor={downloadUrlFor}
              edited={edited}
              filterText={filterText}
              hideDotfiles={effectiveHideDotfiles}
              includeRead={includeRead}
              loadChildren={loadChildren}
              onLinkedChanged={smartFiles.refresh}
              onOpenFile={openFile}
              onOpenPublished={setOpenPublished}
              onShowAllFiles={() => setScope("all")}
              onTogglePublished={() => setPublishedOpen((v) => !v)}
              published={published}
              publishedOpen={publishedOpen}
              readOnly={readOnly}
              referenced={referenced}
              refreshNonce={combinedNonce}
              selectedPath={filePath}
              threadId={threadId}
            />
          ) : (
            <FileTree
              fileActions={renderFileDownloadAction}
              filterText={filterText}
              focus={!threadId && focusDirs?.length && onShowAllFiles ? {
                dirs: focusDirs,
                // Back to the whole tree, with the project folder still open where it sits.
                onShowAll: () => { setReveal({ path: focusDirs[0], nonce: Date.now() }); onShowAllFiles(); },
              } : null}
              hideDotfiles={effectiveHideDotfiles}
              loadChildren={loadChildren}
              onOpenFile={openFile}
              onRefreshingChange={setTreeRefreshing}
              refreshNonce={combinedNonce}
              reveal={reveal}
              rootExtras={(published.length > 0 || (canLinkPublished && !readOnly && threadId)) ? (
                <div className="mb-1">
                  <div className="flex items-center gap-1 rounded-lg px-2 py-1.5 hover:bg-[var(--fg-accent-subtle-bg)]">
                    <button
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs font-medium"
                      onClick={() => setPublishedOpen((v) => !v)}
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
                      <span className="ml-auto text-[10px] tabular-nums" style={{ color: "var(--fg-text-dim)" }}>{filteredPublished.length}</span>
                    </button>
                    {canLinkPublished && !readOnly && threadId && (
                      <LinkPublishedInline linkedCodes={published.map((p) => p.shortCode)} onLinked={smartFiles.refresh} threadId={threadId} />
                    )}
                  </div>
                  {publishedOpen && (
                    <div className="space-y-0.5 pl-4">
                      {filteredPublished.length === 0 ? (
                        <div className="px-3 py-1 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
                          {qLower ? "No matching published artifacts" : "No published artifacts linked yet"}
                        </div>
                      ) : (
                        filteredPublished.map((p) => (
                          <button
                            key={p.shortCode}
                            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition hover:bg-[var(--fg-accent-subtle-bg)]"
                            onClick={() => setOpenPublished(p)}
                            style={{ color: "var(--fg-text)" }}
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
              ) : undefined}
            />
          )}
        </div>
      )}
    </div>
  );
}

function WorkspaceManifestEditor({
  workspace,
  onWorkspaceSaved,
}: {
  workspace: Workspace;
  onWorkspaceSaved: (workspace: Workspace) => void;
}) {
  const [manifest, setManifest] = useState<ManifestRaw | null>(null);
  const [content, setContent] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [mode, setMode] = useState<WorkspaceFileMode>("preview");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = content !== savedContent;

  useEffect(() => {
    if (workspace.kind !== "managed") return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetch(`/api/workspaces/${workspace.id}?manifest=raw`)
      .then((r) => r.json().then((data) => ({ ok: r.ok, data })))
      .then(({ ok, data }) => {
        if (cancelled) return;
        if (!ok) throw new Error(data.error || "Failed to load manifest");
        setManifest(data);
        setContent(data.content || "");
        setSavedContent(data.content || "");
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load manifest");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [workspace.id, workspace.kind]);

  async function saveManifest() {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/workspaces/${workspace.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ manifestContent: content }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Save failed");
      setSavedContent(content);
      setMode("preview");
      onWorkspaceSaved(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setSaving(false);
    }
  }

  if (workspace.kind !== "managed") {
    return <div className="p-4 text-xs" style={{ color: "var(--fg-text-dim)" }}>Linked workspaces do not have a manifest.</div>;
  }

  if (loading) {
    return <div className="p-4 text-xs" style={{ color: "var(--fg-text-dim)" }}>Loading manifest…</div>;
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {error && (
        <div className="px-3 py-1.5 text-[11px]" style={{ color: "rgb(248, 113, 113)" }}>{error}</div>
      )}
      {manifest?.savesAsLocalOverride && (
        <div className="border-b px-3 py-1 text-[11px]" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-dim)" }}>
          <WorkspaceBadge>saves local override</WorkspaceBadge>
        </div>
      )}
      <div className="flex items-center gap-1 border-b px-3 py-1.5" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <button
          className={`rounded px-2 py-1 text-xs transition ${mode === "preview" ? "font-medium" : ""}`}
          onClick={() => setMode("preview")}
          style={{
            color: mode === "preview" ? "var(--fg-text)" : "var(--fg-text-muted)",
            background: mode === "preview" ? "var(--fg-elevated)" : "transparent",
          }}
          type="button"
        >
          Preview
        </button>
        <button
          className={`rounded px-2 py-1 text-xs transition ${mode === "edit" ? "font-medium" : ""}`}
          onClick={() => {
            if (mode === "edit") {
              setContent(savedContent);
              setMode("preview");
            } else {
              setMode("edit");
            }
          }}
          style={{
            color: mode === "edit" ? "var(--fg-text)" : "var(--fg-text-muted)",
            background: mode === "edit" ? "var(--fg-elevated)" : "transparent",
          }}
          type="button"
        >
          {mode === "edit" && dirty ? "Cancel" : "Edit"}
        </button>
        {mode === "edit" && dirty && (
          <button
            className="ml-1 rounded px-2.5 py-1 text-xs font-medium transition disabled:opacity-40"
            disabled={saving}
            onClick={saveManifest}
            style={accentBtnStyle}
            type="button"
          >
            {saving ? "Saving…" : "Save & rebuild"}
          </button>
        )}
      </div>
      {mode === "preview" ? (
        <div className="flex-1 overflow-y-auto p-4" style={{ fontFamily: "var(--fg-editor-font)", fontSize: "var(--fg-editor-font-size)" }}>
          <ManifestMarkdownPreview content={content} />
        </div>
      ) : (
        <textarea
          className="flex-1 resize-none p-3 outline-none"
          onChange={(e) => setContent(e.target.value)}
          spellCheck={false}
          style={{
            background: "var(--fg-page-bg)",
            color: "var(--fg-text)",
            fontFamily: "var(--fg-editor-font, monospace)",
            fontSize: "var(--fg-editor-font-size, 13px)",
          }}
          value={content}
        />
      )}
    </div>
  );
}

function WorkspaceSourceManifestPreview({ source }: { source: WorkspaceSource }) {
  const [manifest, setManifest] = useState<ManifestRaw | null>(null);
  const [content, setContent] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [mode, setMode] = useState<WorkspaceFileMode>("preview");
  const [editVariant, setEditVariant] = useStoredEditVariant(WORKSPACE_EDIT_VARIANT_KEY);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = content !== savedContent;

  useEffect(() => {
    if (source.kind !== "manifest" || !source.manifest_id) {
      setManifest(null);
      setContent("");
      setSavedContent("");
      setMode("preview");
      setError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetch(`/api/workspaces/templates/${encodeURIComponent(source.manifest_id)}`)
      .then((r) => r.json().then((data) => ({ ok: r.ok, data })))
      .then(({ ok, data }) => {
        if (cancelled) return;
        if (!ok) throw new Error(data.error || "Failed to load manifest");
        setManifest(data);
        setContent(data.content || "");
        setSavedContent(data.content || "");
        setMode("preview");
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load manifest");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [source.kind, source.manifest_id]);

  const displayContent = source.kind === "linked" ? linkedWorkspaceSourceManifest(source) : content;

  async function saveTemplateManifest() {
    if (source.kind !== "manifest" || !source.manifest_id || !manifest?.editable) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/workspaces/templates/${encodeURIComponent(source.manifest_id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Save failed");
      setManifest(data);
      setContent(data.content || content);
      setSavedContent(data.content || content);
      setMode("preview");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {loading ? (
        <div className="p-4 text-xs" style={{ color: "var(--fg-text-dim)" }}>Loading manifest...</div>
      ) : error ? (
        <div className="p-4 text-xs" style={{ color: "rgb(248, 113, 113)" }}>{error}</div>
      ) : (
        <>
          {source.kind === "manifest" && manifest?.editable && (
            <div className="flex items-center gap-1 border-b px-3 py-1.5" style={{ borderColor: "var(--fg-elevated-border)" }}>
              <button
                className={`rounded px-2 py-1 text-xs transition ${mode === "preview" ? "font-medium" : ""}`}
                onClick={() => setMode("preview")}
                style={{ color: mode === "preview" ? "var(--fg-text)" : "var(--fg-text-muted)", background: mode === "preview" ? "var(--fg-elevated)" : "transparent" }}
                type="button"
              >
                Preview
              </button>
              <button
                className={`rounded px-2 py-1 text-xs transition ${mode === "edit" ? "font-medium" : ""}`}
                onClick={() => {
                  if (mode === "edit") {
                    setContent(savedContent);
                    setMode("preview");
                  } else {
                    setMode("edit");
                  }
                }}
                style={{ color: mode === "edit" ? "var(--fg-text)" : "var(--fg-text-muted)", background: mode === "edit" ? "var(--fg-elevated)" : "transparent" }}
                type="button"
              >
                {mode === "edit" && dirty ? "Cancel" : "Edit"}
              </button>
              {mode === "edit" && (
                <span className="ml-1"><EditVariantToggle onChange={setEditVariant} value={editVariant} /></span>
              )}
              {mode === "edit" && dirty && (
                <button
                  className="ml-1 shrink-0 rounded px-3 py-1 text-[11px] font-medium transition hover:opacity-90 disabled:opacity-40"
                  disabled={saving}
                  onClick={saveTemplateManifest}
                  style={accentBtnStyle}
                  type="button"
                >
                  {saving ? "Saving..." : "Save for future uses"}
                </button>
              )}
              {mode === "edit" && !dirty && (
                <span className="ml-1 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>Saved</span>
              )}
              <span className="ml-auto truncate text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
                Editing affects future workspace instances only.
              </span>
            </div>
          )}
          {source.kind === "manifest" && manifest && !manifest.editable && (
            <div className="border-b px-3 py-1.5 text-[11px]" style={{ borderColor: "var(--fg-elevated-border)", color: "rgb(217, 119, 6)" }}>
              {manifest.readOnlyReason || "This template is read-only."}
            </div>
          )}
          {mode === "edit" && source.kind === "manifest" && manifest?.editable ? (
            <MarkdownEditorBody onChange={(md) => setContent(md)} value={content} variant={editVariant} />
          ) : (
            <div className="flex-1 overflow-y-auto p-4" style={{ fontFamily: "var(--fg-editor-font)", fontSize: "var(--fg-editor-font-size)" }}>
              <ManifestMarkdownPreview content={displayContent || ""} />
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ─── Picker / create ───

function WorkspacePicker({ onAttach }: { onAttach: (id: string) => void }) {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [templates, setTemplates] = useState<TemplateInfo[]>([]);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<{ name: string; kind: "linked" | "managed"; rootPath: string; manifestId: string }>({
    name: "",
    kind: "linked",
    rootPath: "",
    manifestId: "",
  });
  const [showCreate, setShowCreate] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/workspaces?probe=1");
      if (!res.ok) return;
      const data = await res.json();
      setWorkspaces(data.workspaces || []);
      setTemplates(data.templates || []);
    } catch { /* network error — leave list as-is */ }
  }, []);
  useEffect(() => { refresh(); }, [refresh]);

  async function handleCreate() {
    setCreating(true);
    setError(null);
    try {
      const res = await fetch("/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: form.name,
          kind: form.kind,
          rootPath: form.kind === "linked" ? form.rootPath : undefined,
          manifestId: form.kind === "managed" ? form.manifestId : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Create failed");
      if (data.status === "error") throw new Error(`Build failed: ${JSON.parse(data.meta || "{}").error || "unknown"}`);
      onAttach(data.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Create failed");
    } finally {
      setCreating(false);
    }
  }

  const ready = workspaces.filter((w) => w.status === "ready");
  const selectedTemplate = templates.find((t) => t.slug === form.manifestId) || null;

  return (
    <div className="flex-1 overflow-y-auto p-3">
      <div className="mb-2 text-xs font-medium" style={{ color: "var(--fg-text)" }}>Attach a workspace</div>
      <div className="mb-4 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
        This chat becomes a session inside the workspace: the agent&apos;s file and shell tools re-root to it, and you get a file browser + terminal here.
      </div>

      {ready.length > 0 && (
        <div className="mb-4 space-y-1">
          {ready.map((w) => (
            <button
              key={w.id}
              className="flex w-full flex-col rounded-lg border px-3 py-2 text-left transition hover:opacity-80"
              onClick={() => onAttach(w.id)}
              style={{ borderColor: "var(--fg-elevated-border)" }}
              type="button"
            >
              <span className="flex items-center gap-2 text-xs font-medium" style={{ color: "var(--fg-text)" }}>
                <span className="min-w-0 truncate">{w.name}</span>
                <WritableBadge writable={w.writable} />
                <SourceBadge source={w.manifest?.source} />
              </span>
              <span className="text-[10px]" style={{ color: "var(--fg-text-dim)" }}>{w.kind} · {w.root_path}</span>
            </button>
          ))}
        </div>
      )}

      {!showCreate ? (
        <button className="rounded-lg border px-3 py-1.5 text-xs transition hover:opacity-80" onClick={() => setShowCreate(true)} style={btnStyle} type="button">
          + New workspace
        </button>
      ) : (
        <div className="space-y-2 rounded-lg border p-3" style={{ borderColor: "var(--fg-elevated-border)" }}>
          <input
            className="w-full rounded border px-2 py-1.5 text-xs outline-none"
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            placeholder="Workspace name"
            style={{ ...btnStyle, background: "var(--fg-page-bg)", color: "var(--fg-text)" }}
            value={form.name}
          />
          <div className="flex gap-2 text-[11px]">
            {(["linked", "managed"] as const).map((k) => (
              <button
                key={k}
                className="rounded border px-2 py-1 transition"
                onClick={() => setForm({ ...form, kind: k })}
                style={form.kind === k ? accentBtnStyle : btnStyle}
                type="button"
              >
                {k === "linked" ? "Link a directory" : "Build from manifest"}
              </button>
            ))}
          </div>
          {form.kind === "linked" ? (
            <input
              className="w-full rounded border px-2 py-1.5 text-xs outline-none"
              onChange={(e) => setForm({ ...form, rootPath: e.target.value })}
              placeholder="/absolute/path/on/the/box"
              style={{ ...btnStyle, background: "var(--fg-page-bg)", color: "var(--fg-text)", fontFamily: "monospace" }}
              value={form.rootPath}
            />
          ) : templates.length > 0 ? (
            <select
              className="w-full rounded border px-2 py-1.5 text-xs outline-none"
              onChange={(e) => setForm({ ...form, manifestId: e.target.value })}
              style={{ ...btnStyle, background: "var(--fg-page-bg)", color: "var(--fg-text)" }}
              value={form.manifestId}
            >
              <option value="">Pick a manifest…</option>
              {templates.map((t) => (
                <option key={t.slug} value={t.slug}>
                  {t.source?.type === "plugin" ? `[${t.source.plugin || "plugin"}] ` : "[local] "}
                  {t.name} — {t.description}
                </option>
              ))}
            </select>
          ) : (
            <div className="text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
              No manifests yet. Add one at DATA_DIR/workspaces/templates/&lt;slug&gt;.md
            </div>
          )}
          {form.kind === "managed" && selectedTemplate && (
            <div className="space-y-2">
              <div className="flex items-center gap-2 text-[11px]" style={{ color: "var(--fg-text-muted)" }}>
                <span className="min-w-0 truncate">{selectedTemplate.name}</span>
                <SourceBadge source={selectedTemplate.source} />
              </div>
              <CapabilitySummary policy={selectedTemplate.policy} compact />
            </div>
          )}
          {error && <div className="text-[11px]" style={{ color: "rgb(248, 113, 113)" }}>{error}</div>}
          <div className="flex gap-2">
            <button
              className="rounded px-3 py-1.5 text-xs font-medium transition hover:opacity-90 disabled:opacity-40"
              disabled={creating || !form.name.trim() || (form.kind === "linked" ? !form.rootPath.trim() : !form.manifestId)}
              onClick={handleCreate}
              style={accentBtnStyle}
              type="button"
            >
              {creating ? "Creating…" : "Create & attach"}
            </button>
            <button className="rounded border px-3 py-1.5 text-xs transition hover:opacity-80" onClick={() => setShowCreate(false)} style={btnStyle} type="button">
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function WorkspaceCreateForm({
  templates,
  onCancel,
  onCreated,
}: {
  templates: TemplateInfo[];
  onCancel: () => void;
  onCreated: (workspace: Workspace) => void;
}) {
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<{ name: string; kind: "linked" | "managed"; rootPath: string; manifestId: string }>({
    name: "",
    kind: "linked",
    rootPath: "",
    manifestId: "",
  });
  const selectedTemplate = templates.find((t) => t.slug === form.manifestId) || null;

  async function handleCreate() {
    setCreating(true);
    setError(null);
    try {
      const res = await fetch("/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: form.name,
          kind: form.kind,
          rootPath: form.kind === "linked" ? form.rootPath : undefined,
          manifestId: form.kind === "managed" ? form.manifestId : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Create failed");
      onCreated(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Create failed");
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="rounded-lg border p-3" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
      <div className="mb-3 text-sm font-medium" style={{ color: "var(--fg-text)" }}>New workspace</div>
      <div className="grid gap-2">
        <input
          className="w-full rounded border px-2 py-1.5 text-sm outline-none"
          onChange={(e) => setForm({ ...form, name: e.target.value })}
          placeholder="Workspace name"
          style={{ ...btnStyle, background: "var(--fg-page-bg)", color: "var(--fg-text)" }}
          value={form.name}
        />
        <div className="flex flex-wrap gap-2 text-xs">
          {(["linked", "managed"] as const).map((kind) => (
            <button
              key={kind}
              className="rounded border px-2.5 py-1.5 transition hover:opacity-80"
              onClick={() => setForm({ ...form, kind })}
              style={form.kind === kind ? accentBtnStyle : btnStyle}
              type="button"
            >
              {kind === "linked" ? "Link directory" : "Build from manifest"}
            </button>
          ))}
        </div>
        {form.kind === "linked" ? (
          <input
            className="w-full rounded border px-2 py-1.5 text-sm outline-none"
            onChange={(e) => setForm({ ...form, rootPath: e.target.value })}
            placeholder="/absolute/path/on/the/box"
            style={{ ...btnStyle, background: "var(--fg-page-bg)", color: "var(--fg-text)", fontFamily: "monospace" }}
            value={form.rootPath}
          />
        ) : templates.length > 0 ? (
          <select
            className="w-full rounded border px-2 py-1.5 text-sm outline-none"
            onChange={(e) => setForm({ ...form, manifestId: e.target.value })}
            style={{ ...btnStyle, background: "var(--fg-page-bg)", color: "var(--fg-text)" }}
            value={form.manifestId}
          >
            <option value="">Pick a manifest…</option>
            {templates.map((template) => (
              <option key={template.slug} value={template.slug}>
                {template.source?.type === "plugin" ? `[${template.source.plugin || "plugin"}] ` : "[local] "}
                {template.name} — {template.description}
              </option>
            ))}
          </select>
        ) : (
          <div className="text-xs" style={{ color: "var(--fg-text-muted)" }}>
            No manifests found.
          </div>
        )}
        {selectedTemplate && (
          <div className="flex items-center gap-2 text-xs" style={{ color: "var(--fg-text-muted)" }}>
            <span className="min-w-0 truncate">{selectedTemplate.description || selectedTemplate.name}</span>
            <SourceBadge source={selectedTemplate.source} />
          </div>
        )}
        {error && <div className="text-xs" style={{ color: "rgb(248, 113, 113)" }}>{error}</div>}
        <div className="flex gap-2">
          <button
            className="rounded px-3 py-1.5 text-sm font-medium transition hover:opacity-90 disabled:opacity-40"
            disabled={creating || !form.name.trim() || (form.kind === "linked" ? !form.rootPath.trim() : !form.manifestId)}
            onClick={handleCreate}
            style={accentBtnStyle}
            type="button"
          >
            {creating ? "Creating…" : "Create"}
          </button>
          <button className="rounded border px-3 py-1.5 text-sm transition hover:opacity-80" onClick={onCancel} style={btnStyle} type="button">
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

function WorkspaceAdminInspector({
  workspace,
  onWorkspaceUpdated,
  onWorkspaceChange,
}: {
  workspace: Workspace;
  onWorkspaceUpdated: (ws: Workspace) => void;
  onWorkspaceChange: (id: string | null) => void;
}) {
  const { isEnabled: featureEnabled } = useFeatures();
  const sessionsOn = featureEnabled("sessions");
  const projectFocusOn = featureEnabled("workspace.project_focus");
  const isManaged = workspace.kind === "managed";
  const tabs = workspaceInspectorTabs(workspace.kind);
  const [tab, setTab] = useState<WorkspaceInspectorTab>("settings");
  const activeTab: WorkspaceInspectorTab = tab === "manifest" && !isManaged ? "settings" : tab;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b px-4 py-2" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-xs font-medium" style={{ color: "var(--fg-text)" }}>{workspace.name}</span>
          <WorkspaceBadge>{workspace.kind}</WorkspaceBadge>
        </div>
        <span className="min-w-0 truncate font-mono text-[11px]" style={{ color: "var(--fg-text-dim)" }} title={workspace.root_path}>
          {workspace.root_path}
        </span>
      </div>
      <div className="flex gap-1 border-b px-3 py-1.5" style={{ borderColor: "var(--fg-elevated-border)" }}>
        {tabs.map((t) => (
          <button
            key={t}
            className="rounded px-2.5 py-1 text-[11px] font-medium capitalize transition"
            onClick={() => setTab(t)}
            style={activeTab === t ? accentBtnStyle : { color: "var(--fg-text-muted)" }}
            type="button"
          >
            {t}
          </button>
        ))}
      </div>
      {activeTab === "settings" ? (
        <div className="flex-1 overflow-y-auto">
          {projectFocusOn && (
            <ProjectFoldersSetting
              key={workspace.id}
              onSaved={(ws) => onWorkspaceUpdated({ ...workspace, ...ws })}
              workspace={workspace}
            />
          )}
          {sessionsOn && (
            <WorkspaceRunSettings
              key={workspace.id}
              onSaved={(ws) => onWorkspaceUpdated({ ...workspace, ...ws })}
              workspace={workspace}
            />
          )}
          {!projectFocusOn && !sessionsOn && (
            <div className="p-4 text-xs" style={{ color: "var(--fg-text-dim)" }}>
              No configurable settings for this workspace.
            </div>
          )}
        </div>
      ) : activeTab === "manifest" && isManaged ? (
        <WorkspaceManifestEditor
          workspace={workspace}
          onWorkspaceSaved={(ws) => onWorkspaceUpdated({ ...workspace, ...ws })}
        />
      ) : (
        <WorkspacePane
          isAdmin
          workspaceId={workspace.id}
          onWorkspaceChange={onWorkspaceChange}
          readOnly
        />
      )}
    </div>
  );
}

export function WorkspacesView({ refreshKey = 0 }: { refreshKey?: number }) {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [templates, setTemplates] = useState<TemplateInfo[]>([]);
  const [sources, setSources] = useState<WorkspaceSource[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  const selectedSourceIdRef = useRef<string | null>(null);
  const [expandedSourceIds, setExpandedSourceIds] = useState<Set<string>>(new Set());
  const [showCreate, setShowCreate] = useState(false);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => { selectedIdRef.current = selectedId; }, [selectedId]);
  useEffect(() => { selectedSourceIdRef.current = selectedSourceId; }, [selectedSourceId]);

  const selectSource = useCallback((sourceId: string | null, workspaceId: string | null) => {
    selectedSourceIdRef.current = sourceId;
    selectedIdRef.current = workspaceId;
    setSelectedSourceId(sourceId);
    setSelectedId(workspaceId);
  }, []);

  const refresh = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const query = new URLSearchParams();
      if (!silent) query.set("probe", "1");
      if (includeArchived) query.set("archived", "1");
      const qs = query.toString();
      const res = await fetch(`/api/workspaces${qs ? `?${qs}` : ""}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to load workspaces");
      const next = (data.workspaces || []) as Workspace[];
      const nextSources = ((data.sources || []) as WorkspaceSource[]).filter((source) => source.kind !== "virtual");
      setWorkspaces((prev) => {
        if (!silent) return next;
        const prevWritable = new Map(prev.map((w) => [w.id, w.writable]));
        return next.map((w) => (w.writable == null && prevWritable.has(w.id) ? { ...w, writable: prevWritable.get(w.id) } : w));
      });
      setTemplates(data.templates || []);
      setSources(nextSources);

      const curSelectedId = selectedIdRef.current;
      let nextSelectedId = curSelectedId && next.some((w) => w.id === curSelectedId) ? curSelectedId : null;
      const curSourceId = selectedSourceIdRef.current;
      let nextSourceId: string | null = curSourceId && nextSources.some((source) => source.id === curSourceId) ? curSourceId : null;
      if (!nextSourceId) {
        const selectedWorkspace = nextSelectedId ? next.find((workspace) => workspace.id === nextSelectedId) || null : null;
        if (selectedWorkspace?.kind === "managed" && selectedWorkspace.manifest_id) nextSourceId = `manifest:${selectedWorkspace.manifest_id}`;
        else if (selectedWorkspace?.kind === "linked") nextSourceId = `linked:${selectedWorkspace.id}`;
        else nextSourceId = nextSources[0]?.id ?? null;
      }
      if (!nextSelectedId && nextSourceId) {
        const autoSource = nextSources.find((source) => source.id === nextSourceId);
        if (autoSource?.kind === "linked" && autoSource.workspace_id && next.some((w) => w.id === autoSource.workspace_id)) {
          nextSelectedId = autoSource.workspace_id;
        }
      }
      selectedIdRef.current = nextSelectedId;
      selectedSourceIdRef.current = nextSourceId;
      setSelectedId(nextSelectedId);
      setSelectedSourceId(nextSourceId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load workspaces");
    } finally {
      if (!silent) setLoading(false);
    }
  }, [includeArchived]);

  useEffect(() => { void refresh(); }, [refresh, refreshKey]);

  const handleWorkspaceUpdated = useCallback((updated: Workspace) => {
    setWorkspaces((prev) => prev.map((w) => (w.id === updated.id ? updated : w)));
    void refresh(true);
  }, [refresh]);

  async function workspaceAction(id: string, action: "rebuild" | "archive" | "delete") {
    setBusyId(id);
    setError(null);
    try {
      const res = await fetch(`/api/workspaces/${id}`, {
        method: action === "delete" ? "DELETE" : "PATCH",
        headers: action === "delete" ? undefined : { "Content-Type": "application/json" },
        body: action === "delete" ? undefined : JSON.stringify({ action }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `${action} failed`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : `${action} failed`);
    } finally {
      setBusyId(null);
    }
  }

  async function startSource(source: WorkspaceSource) {
    if (source.kind === "linked" && source.workspace_id) {
      selectSource(source.id, source.workspace_id);
      return;
    }
    if (source.kind !== "manifest" || !source.manifest_id) return;
    setBusyId(source.id);
    setError(null);
    try {
      const res = await fetch("/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "managed", manifestId: source.manifest_id }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Create failed");
      selectSource(source.id, data.id);
      setExpandedSourceIds((current) => new Set(current).add(source.id));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Create failed");
    } finally {
      setBusyId(null);
    }
  }

  const selected = workspaces.find((workspace) => workspace.id === selectedId) || null;
  const selectedSource = sources.find((source) => source.id === selectedSourceId) || null;
  function instancesForSource(source: WorkspaceSource): Workspace[] {
    if (source.kind === "manifest") {
      return workspaces.filter((workspace) => workspace.kind === "managed" && workspace.manifest_id === source.manifest_id);
    }
    if (source.kind === "linked" && source.workspace_id) {
      return workspaces.filter((workspace) => workspace.id === source.workspace_id);
    }
    return [];
  }

  function toggleSourceInstances(sourceId: string) {
    setExpandedSourceIds((current) => {
      const next = new Set(current);
      if (next.has(sourceId)) next.delete(sourceId);
      else next.add(sourceId);
      return next;
    });
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex items-center justify-between gap-3 border-b px-4 py-3" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <div className="min-w-0">
          <div className="text-sm font-medium" style={{ color: "var(--fg-text)" }}>Workspaces</div>
          <div className="text-xs" style={{ color: "var(--fg-text-muted)" }}>
            Manage linked folders and manifest-built workspaces.
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <label className="flex items-center gap-1.5 text-xs" style={{ color: "var(--fg-text-muted)" }}>
            <input checked={includeArchived} onChange={(e) => setIncludeArchived(e.target.checked)} type="checkbox" />
            Show Archived
          </label>
          <button className="shrink-0 whitespace-nowrap rounded-lg border px-3 py-1.5 text-sm transition hover:opacity-80" onClick={() => setShowCreate(true)} style={{ borderColor: "var(--fg-accent)", color: "var(--fg-accent)" }} type="button">
            + New workspace
          </button>
        </div>
      </div>

      {error && (
        <div className="border-b px-4 py-2 text-xs" style={{ borderColor: "var(--fg-elevated-border)", color: "rgb(248, 113, 113)" }}>{error}</div>
      )}

      <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden md:grid-cols-[minmax(260px,360px)_1fr]">
        <div className="min-h-0 overflow-y-auto border-r p-3" style={{ borderColor: "var(--fg-elevated-border)" }}>
          {showCreate && (
            <div className="mb-3">
              <WorkspaceCreateForm
                templates={templates}
                onCancel={() => setShowCreate(false)}
                onCreated={(workspace) => {
                  setShowCreate(false);
                  const nextSourceId = workspace.kind === "linked"
                    ? `linked:${workspace.id}`
                    : workspace.manifest_id ? `manifest:${workspace.manifest_id}` : null;
                  selectSource(nextSourceId, workspace.id);
                  void refresh();
                }}
              />
            </div>
          )}
          {loading ? (
            <div className="p-3 text-xs" style={{ color: "var(--fg-text-muted)" }}>Loading workspaces…</div>
          ) : sources.length === 0 && workspaces.length === 0 ? (
            <div className="rounded-lg border p-3 text-sm" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}>
              No workspaces yet.
            </div>
          ) : (
            <div className="space-y-2">
              {sources.map((source) => {
                const active = source.id === selectedSourceId;
                const instances = instancesForSource(source);
                return (
                  <div key={source.id} className="rounded-lg border" style={{ borderColor: active ? "var(--fg-accent)" : "var(--fg-elevated-border)", background: active ? "var(--fg-accent-subtle-bg)" : "var(--fg-elevated)" }}>
                    <button
                      className="w-full px-3 py-2.5 text-left transition hover:opacity-80"
                      onClick={() => {
                        if (source.kind === "linked") {
                          selectSource(source.id, instances[0]?.id ?? null);
                        } else {
                          selectSource(source.id, null);
                        }
                      }}
                      type="button"
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="min-w-0 truncate text-sm font-medium" style={{ color: "var(--fg-text)" }}>{source.name}</span>
                        <WorkspaceBadge>{source.kind === "manifest" ? "template" : "linked"}</WorkspaceBadge>
                      </div>
                      <div className="mt-1 flex min-w-0 items-center gap-2 text-xs" style={{ color: "var(--fg-text-muted)" }}>
                        <span className="shrink-0">{source.kind === "manifest" ? "template" : "linked"}</span>
                        <span className="min-w-0 truncate">{source.description || source.root_path}</span>
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <SourceBadge source={source.source} />
                        <WorkspaceBadge>
                          {instances.length} {instances.length === 1 ? "instance" : "instances"}
                        </WorkspaceBadge>
                        {!!source.activeThreadCount && (
                          <WorkspaceBadge tone="amber">
                            {source.activeThreadCount} active
                          </WorkspaceBadge>
                        )}
                      </div>
                    </button>
                    <div className="space-y-2 border-t px-3 py-2" style={{ borderColor: "var(--fg-elevated-border)" }}>
                      <div className="flex flex-wrap gap-1">
                        {source.kind === "manifest" && (
                          <button className="rounded border px-2 py-1 text-[11px] transition hover:opacity-80 disabled:opacity-40" disabled={busyId === source.id} onClick={() => { void startSource(source); }} style={btnStyle} type="button">
                            {busyId === source.id ? "Starting..." : "Start new instance"}
                          </button>
                        )}
                        {instances.length > 0 && (
                          <button className="rounded border px-2 py-1 text-[11px] transition hover:opacity-80" onClick={() => toggleSourceInstances(source.id)} style={btnStyle} type="button">
                            {expandedSourceIds.has(source.id) ? "Hide Instances" : "Show Instances"}
                          </button>
                        )}
                      </div>
                      {instances.length > 0 && expandedSourceIds.has(source.id) && (
                        <div className="space-y-1">
                          {instances.map((workspace) => (
                            <div key={workspace.id} className="rounded border px-2 py-2" style={{ borderColor: workspace.id === selectedId ? "var(--fg-accent)" : "var(--fg-elevated-border)", background: "var(--fg-page-bg)" }}>
                              <button className="w-full text-left transition hover:opacity-80" onClick={() => selectSource(source.id, workspace.id)} type="button">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <span className="min-w-0 truncate text-xs font-medium" style={{ color: "var(--fg-text)" }}>{workspace.name}</span>
                                  <WorkspaceBadge>{workspace.status}</WorkspaceBadge>
                                </div>
                                <div className="mt-1 min-w-0 truncate text-[10px]" style={{ color: "var(--fg-text-dim)" }}>{workspace.root_path}</div>
                              </button>
                              <div className="mt-2 flex flex-wrap items-center gap-1">
                                <WritableBadge writable={workspace.writable} />
                                {!!workspace.activeThreadCount && (
                                  <WorkspaceBadge tone="amber">
                                    {workspace.activeThreadCount} active
                                  </WorkspaceBadge>
                                )}
                                {workspace.kind === "managed" && (
                                  <button className="rounded border px-2 py-1 text-[11px] transition hover:opacity-80 disabled:opacity-40" disabled={busyId === workspace.id} onClick={() => { void workspaceAction(workspace.id, "rebuild"); }} style={btnStyle} type="button">Rebuild</button>
                                )}
                                {workspace.status !== "archived" && (
                                  <button className="rounded border px-2 py-1 text-[11px] transition hover:opacity-80 disabled:opacity-40" disabled={busyId === workspace.id} onClick={() => { void workspaceAction(workspace.id, "archive"); }} style={btnStyle} type="button">Archive</button>
                                )}
                                <button className="rounded border px-2 py-1 text-[11px] transition hover:opacity-80 disabled:opacity-40" disabled={busyId === workspace.id} onClick={() => { if (confirm(`Delete workspace "${workspace.name}"?`)) void workspaceAction(workspace.id, "delete"); }} style={{ borderColor: "var(--fg-elevated-border)", color: "rgb(248, 113, 113)" }} type="button">Delete</button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex min-h-0 flex-col overflow-hidden">
          {selected ? (
            <WorkspaceAdminInspector
              key={selected.id}
              workspace={selected}
              onWorkspaceChange={(id) => selectSource(selectedSourceId, id)}
              onWorkspaceUpdated={handleWorkspaceUpdated}
            />
          ) : selectedSource ? (
            <WorkspaceSourceManifestPreview source={selectedSource} />
          ) : (
            <div className="flex h-full items-center justify-center p-6 text-sm" style={{ color: "var(--fg-text-muted)" }}>
              Select or create a workspace.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Pane root ───

export function WorkspacePane({
  workspaceId,
  onWorkspaceChange,
  onBreadcrumb,
  showTreeNonce = 0,
  readOnly = false,
  refreshNonce = 0,
  openPath = null,
  focusDirs,
  onShowAllFiles,
  threadId = null,
  visible = true,
  canLinkPublished = false,
  headerInCard = false,
  threadReadOnly = false,
  isAdmin = false,
  onRefreshingChange,
  onDirtyChange,
  isFullscreen = false,
  onToggleFullscreen,
}: {
  workspaceId: string | null;
  onWorkspaceChange: (id: string | null) => void;
  /** A breadcrumb was clicked in the file viewer; return true when the host handled it. */
  onBreadcrumb?: (dirPath: string) => boolean;
  /** Bump to close the open file and show the tree. */
  showTreeNonce?: number;
  readOnly?: boolean;
  /** Open this file in the Files view (bump `nonce` to reopen). */
  openPath?: { path: string; nonce: number } | null;
  /** Bump when the host detects file mutations (agent tool writes) to revalidate the tree. */
  refreshNonce?: number;
  /** Project folders the chat is working in: the tree shows just these until `onShowAllFiles`. */
  focusDirs?: string[];
  onShowAllFiles?: () => void;
  threadId?: string | null;
  visible?: boolean;
  canLinkPublished?: boolean;
  headerInCard?: boolean;
  threadReadOnly?: boolean;
  isAdmin?: boolean;
  onRefreshingChange?: (refreshing: boolean) => void;
  /** Reports whether the file editor inside this pane currently has unsaved changes. */
  onDirtyChange?: (dirty: boolean) => void;
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
}) {
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (!workspaceId) return;
    let cancelled = false;
    fetch(`/api/workspaces/${workspaceId}`)
      .then((r) => r.json().then((data) => ({ ok: r.ok, data })))
      .then(({ ok, data }) => {
        if (cancelled) return;
        if (!ok) throw new Error(data.error || "Failed to load workspace");
        setWorkspace(data);
        setLoadError(null);
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err instanceof Error ? err.message : "Failed to load workspace");
      });
    return () => { cancelled = true; };
  }, [workspaceId]);

  if (!workspaceId) {
    if (readOnly) {
      return <div className="p-4 text-xs" style={{ color: "var(--fg-text-dim)" }}>No workspace attached.</div>;
    }
    return <WorkspacePicker onAttach={onWorkspaceChange} />;
  }

  if (loadError) {
    return (
      <div className="space-y-2 p-4 text-xs" style={{ color: "var(--fg-text-muted)" }}>
        <div style={{ color: "rgb(248, 113, 113)" }}>{loadError}</div>
        <button className="rounded border px-2 py-1 transition hover:opacity-80" onClick={() => onWorkspaceChange(null)} style={btnStyle} type="button">Detach workspace</button>
      </div>
    );
  }
  if (!workspace || workspace.id !== workspaceId) {
    return <div className="p-4 text-xs" style={{ color: "var(--fg-text-dim)" }}>Loading workspace…</div>;
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {workspace.status !== "ready" ? (
        <div className="p-4 text-xs" style={{ color: "var(--fg-text-dim)" }}>
          Workspace is {workspace.status}.
          {workspace.status === "error" && ` ${(() => { try { return JSON.parse(workspace.meta || "{}").error || ""; } catch { return ""; } })()}`}
        </div>
      ) : (
        <WorkspaceFiles
          canLinkPublished={canLinkPublished}
          focusDirs={focusDirs}
          headerInCard={headerInCard}
          isAdmin={isAdmin}
          isFullscreen={isFullscreen}
          onBreadcrumb={onBreadcrumb}
          onDirtyChange={onDirtyChange}
          onRefreshingChange={onRefreshingChange}
          onShowAllFiles={onShowAllFiles}
          onToggleFullscreen={onToggleFullscreen}
          openPath={openPath}
          readOnly={threadReadOnly}
          refreshNonce={refreshNonce}
          showTreeNonce={showTreeNonce}
          threadId={threadId}
          visible={visible}
          workspace={workspace}
        />
      )}
    </div>
  );
}
