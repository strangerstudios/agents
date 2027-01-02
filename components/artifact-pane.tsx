"use client";

import { useState, useRef, useEffect, useCallback, useMemo, useSyncExternalStore } from "react";
import { useBranding } from "./branding-provider";
import { useFeatures } from "@/lib/features-client";
import { MarkdownContent } from "./markdown-content";

/**
 * NOTE: this component shares editor concerns with `ContextFileEditor` in
 * `components/context-panel.tsx`. The Rich/Code toggle is mirrored. If you
 * change behavior in one, mirror it in the other (or refactor to a shared
 * editor component). See `AGENTS.md` → "Parallel markdown editors".
 */

/**
 * Per-user preference for the artifact edit variant.
 *   - "rich" — TipTap WYSIWYG (default).
 *   - "code" — Plaintext textarea (original behavior).
 * Key intentionally distinct from the context-panel key so an artifact and
 * a context file can have different defaults.
 */
const ARTIFACT_EDIT_VARIANT_KEY = "agents-artifact-edit-variant";

import type { Artifact } from "@/lib/artifacts";
import {
  saveUserVersion,
  markdownToWPBlocks,
  resolveArtifactRenderMode,
  shouldRenderWorkspaceMedia,
} from "@/lib/artifacts";
import { FileTree, type FileTreeEntry } from "./file-tree";
import { EditVariantToggle, MarkdownEditorBody, useStoredEditVariant } from "./markdown-editor";
import { applyFilters } from "@/lib/plugins/hooks";
import { getComponent, type ArtifactPreviewSpec, type PluginToolbarItem } from "@/lib/plugins/types";
import "@/lib/plugins/client";
import { computeDiff } from "@/lib/diff";
import { FRAME_RELOAD_MESSAGE, publishedViewerSrc } from "@/lib/published-links-core";
import { usePublishedLinks } from "./use-published-links";
import { userGet, userSet } from "@/lib/user-storage";
import { WorkspaceFullscreenIcon } from "./workspace/workspace-panel";

const openPublishedKey = (threadId: string) => `agents-published-open:${threadId}`;
const noopSubscribe = () => () => {};
function readOpenPublished(threadId: string): string | null {
  try { return userGet(openPublishedKey(threadId)) || null; } catch { return null; }
}

type AttachmentMeta = {
  id: string;
  thread_id: string;
  filename: string;
  original_name: string;
  mime_type: string;
  size: number;
  thumbnail_path: string | null;
  description: string | null;
  created_at: string;
  recording?: string | null;
  expires_at?: string | null;
  media_removed_at?: string | null;
};

/** A published bundle linked to this chat (artifacts.published_links). */
export type PublishedLink = {
  shortCode: string;
  url: string;
  title: string;
  rootPath: string;
  fileCount: number;
  visibility: "public" | "private";
  createdBy?: number | null;
  updatedAt: string;
};

export type PendingDiff = {
  artifactId: string;
  path: string;
  oldContent: string;
  newContent: string;
};

type ArtifactPaneProps = {
  artifacts: Artifact[];
  activeArtifactId: string | null;
  threadId: string;
  isStreaming: boolean;
  onArtifactChange: (artifact: Artifact, isUserEdit?: boolean) => void;
  onSelectArtifact: (artifactId: string | null) => void;
  onDeleteArtifact: (artifactId: string) => void;
  readOnly?: boolean;
  attachments?: AttachmentMeta[];
  onDeleteAttachment?: (id: string) => void;
  pendingDiff?: PendingDiff | null;
  onAcceptDiff?: () => void;
  onCancelDiff?: () => void;
  requestedVersion?: number | null;
  onRequestedVersionHandled?: () => void;
  /** Admin role — can manage any published bundle. */
  isAdmin?: boolean;
  /** Whether the signed-in user may publish/manage their own bundles (false for invited outsiders). */
  canPublish?: boolean;
  /** Signed-in user ID — can publish and manage bundles they created. */
  currentUserId?: number | null;
  /** Active agent's display name — used in empty-state prompts instead of the app name. */
  agentName?: string | null;
  /** Persist edits through onArtifactChange instead of the legacy browser/DB artifact store. */
  externalPersistence?: boolean;
  /** Show this chat's linked published bundles, live (artifacts.published_links on). */
  canLinkPublished?: boolean;
  /** Whether the pane is currently visible; hides raw media requests while closed/collapsed. */
  visible?: boolean;
  /** Whether this pane's host panel is currently full screen. */
  isFullscreen?: boolean;
  /** Toggle full-viewport fullscreen on the host panel. */
  onToggleFullscreen?: () => void;
};

// --- Icons ---
const I = {
  reload: (
    <svg className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24">
      <path d="M16.023 9.348h4.992V4.356M2.985 19.644v-4.992h4.992m0 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  edit: (
    <svg
      className="h-4 w-4"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      viewBox="0 0 24 24"
    >
      <path
        d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L10.582 16.07a4.5 4.5 0 01-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 011.13-1.897l8.932-8.931z"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M19.5 7.125M18 14v4.75A2.25 2.25 0 0115.75 21H5.25A2.25 2.25 0 013 18.75V8.25A2.25 2.25 0 015.25 6H10"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  eye: (
    <svg
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      viewBox="0 0 24 24"
    >
      <path
        d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178z"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  copy: (
    <svg
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      viewBox="0 0 24 24"
    >
      <rect height="13" rx="2" width="13" x="9" y="9" />
      <path
        d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  check: (
    <svg
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      viewBox="0 0 24 24"
    >
      <path d="M5 13l4 4L19 7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  toc: (
    <svg
      className="h-4 w-4"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      viewBox="0 0 24 24"
    >
      <path
        d="M8.25 6.75h12M8.25 12h12M8.25 17.25h12M3.75 6.75h.007v.008H3.75V6.75zm0 5.25h.007v.008H3.75V12zm0 5.25h.007v.008H3.75v-.008z"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  chevDown: (
    <svg
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      viewBox="0 0 24 24"
    >
      <path d="M19 9l-7 7-7-7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  chevRight: (
    <svg
      className="h-3 w-3"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      viewBox="0 0 24 24"
    >
      <path d="M9 5l7 7-7 7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  folder: (
    <svg
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      viewBox="0 0 24 24"
    >
      <path
        d="M2.25 12.75V12A2.25 2.25 0 014.5 9.75h15A2.25 2.25 0 0121.75 12v.75m-8.69-6.44l-2.12-2.12a1.5 1.5 0 00-1.061-.44H4.5A2.25 2.25 0 002.25 6v12a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9a2.25 2.25 0 00-2.25-2.25h-5.379a1.5 1.5 0 01-1.06-.44z"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  trash: (
    <svg
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      viewBox="0 0 24 24"
    >
      <path
        d="M14.74 9l-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 01-2.244 2.077H8.084a2.25 2.25 0 01-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 00-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 013.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 00-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 00-7.5 0"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  file: (
    <svg
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      viewBox="0 0 24 24"
    >
      <path
        d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m2.25 0H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  printer: (
    <svg
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      viewBox="0 0 24 24"
    >
      <path
        d="M6.72 13.829c-.24.03-.48.062-.72.096m.72-.096a42.415 42.415 0 0110.56 0m-10.56 0L6.34 18m10.94-4.171c.24.03.48.062.72.096m-.72-.096L17.66 18m0 0l.229 2.523a1.125 1.125 0 01-1.12 1.227H7.231c-.662 0-1.18-.568-1.12-1.227L6.34 18m11.318 0h1.091A2.25 2.25 0 0021 15.75V9.456c0-1.081-.768-2.015-1.837-2.175a48.055 48.055 0 00-1.913-.247M6.34 18H5.25A2.25 2.25 0 013 15.75V9.456c0-1.081.768-2.015 1.837-2.175a48.041 48.041 0 011.913-.247m10.5 0a48.536 48.536 0 00-10.5 0m10.5 0V3.375c0-.621-.504-1.125-1.125-1.125h-8.25c-.621 0-1.125.504-1.125 1.125v3.659"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  ellipsis: (
    <svg
      className="h-4 w-4"
      fill="currentColor"
      viewBox="0 0 24 24"
    >
      <circle cx="5" cy="12" r="1.5" />
      <circle cx="12" cy="12" r="1.5" />
      <circle cx="19" cy="12" r="1.5" />
    </svg>
  ),
  globe: (
    <svg
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      viewBox="0 0 24 24"
    >
      <path
        d="M12 21a9.004 9.004 0 008.716-6.747M12 21a9.004 9.004 0 01-8.716-6.747M12 21c2.485 0 4.5-4.03 4.5-9S14.485 3 12 3m0 18c-2.485 0-4.5-4.03-4.5-9S9.515 3 12 3m0 0a8.997 8.997 0 017.843 4.582M12 3a8.997 8.997 0 00-7.843 4.582m15.686 0A11.953 11.953 0 0112 10.5c-2.998 0-5.74-1.1-7.843-2.918m15.686 0A8.959 8.959 0 0121 12c0 .778-.099 1.533-.284 2.253m-18.432 0A8.959 8.959 0 013 12c0-.778.099-1.533.284-2.253"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
};

function copyToClipboard(text: string) {
  navigator.clipboard.writeText(text).catch(() => {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
  });
}

async function copyRichText(markdown: string, html: string) {
  try {
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/html": new Blob([html], { type: "text/html" }),
        "text/plain": new Blob([markdown], { type: "text/plain" }),
      }),
    ]);
  } catch {
    copyToClipboard(markdown);
  }
}

// Print stylesheet for the PDF-export frame. The cloned preview DOM loses its
// Tailwind classes and theme CSS vars inside the frame, so element selectors
// carry all the styling — deterministic light-on-white output for print.
const PRINT_CSS = `
@page { margin: 16mm; }
* { -webkit-print-color-adjust: exact; print-color-adjust: exact; box-sizing: border-box; }
body { margin: 0; font-family: -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color: #111827; font-size: 12px; line-height: 1.6; }
h1 { font-size: 20px; margin: 0 0 12px; }
h2 { font-size: 16px; margin: 18px 0 8px; }
h3 { font-size: 14px; margin: 14px 0 6px; }
h1, h2, h3, h4 { page-break-after: avoid; color: #000; }
p, ul, ol { margin: 0 0 10px; }
ul, ol { padding-left: 22px; }
table { width: 100%; border-collapse: collapse; margin: 0 0 12px; font-size: 11px; }
tr { page-break-inside: avoid; }
th, td { border: 1px solid #d1d5db; padding: 6px 10px; text-align: left; vertical-align: top; }
th { background: #f3f4f6; font-weight: 600; }
pre { white-space: pre-wrap; word-break: break-word; background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 6px; padding: 10px; margin: 0 0 12px; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
blockquote { border-left: 3px solid #d1d5db; margin: 0 0 10px; padding-left: 12px; color: #4b5563; font-style: italic; }
a { color: #1d4ed8; }
img, svg { max-width: 100%; }
hr { border: 0; border-top: 1px solid #e5e7eb; margin: 16px 0; }
button { display: none !important; }
`;

function escapeHtml(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const PRINT_FRAME_ID = "agents-artifact-print-frame";

// Print-driving script appended into the sandboxed frame's srcdoc. The frame
// is opaque-origin (no allow-same-origin), so the parent can't reach
// win.document/win.print() — the script inside does that and postMessages the
// parent token on afterprint so the frame gets removed.
function printFrameScript(title: string, token: string): string {
  const titleLiteral = JSON.stringify(title).replace(/</g, "\\u003c");
  const tokenLiteral = JSON.stringify(token);
  return `<script>(function(){
  var token = ${tokenLiteral};
  function start(){
    if (!document.title) document.title = ${titleLiteral};
    setTimeout(function(){ window.print(); }, 150);
  }
  window.addEventListener("afterprint", function(){
    setTimeout(function(){ parent.postMessage({ type: "agents-artifact-print-done", token: token }, "*"); }, 500);
  });
  if (document.readyState === "complete") start();
  else window.addEventListener("load", start);
})();</script>`;
}

// Renders the given HTML in a hidden sandboxed iframe and opens the browser
// print dialog on it — "Save as PDF" preserves the rendered layout (tables
// included). `fullHtml` prints an HTML artifact as-is with its own styles;
// `bodyHtml` wraps cloned preview markup in the print stylesheet above.
let activePrintCleanup: (() => void) | null = null;

function printArtifactPdf(title: string, opts: { fullHtml?: string; bodyHtml?: string }) {
  // Superseded print frames leave their message listener behind unless we
  // clean the whole (frame + listener + timer) set together.
  activePrintCleanup?.();
  activePrintCleanup = null;
  const frame = document.createElement("iframe");
  frame.id = PRINT_FRAME_ID;
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
  // Opaque-origin frame: artifact scripts run for the print preview but can't
  // reach the dashboard session.
  frame.sandbox = "allow-scripts allow-modals";
  const token = `print-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const printScript = printFrameScript(title, token);
  const baseHtml =
    opts.fullHtml ??
    `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>${PRINT_CSS}</style></head><body>${opts.bodyHtml ?? ""}</body></html>`;
  // Insert before the LAST </body> — an earlier one may sit inside a script
  // string or comment in the artifact's own markup.
  const bodyCloses = [...baseHtml.matchAll(/<\/body>/gi)];
  const lastClose = bodyCloses[bodyCloses.length - 1];
  frame.srcdoc = lastClose
    ? baseHtml.slice(0, lastClose.index) + printScript + baseHtml.slice(lastClose.index)
    : baseHtml + printScript;
  const onMessage = (event: MessageEvent) => {
    if (event.data?.type !== "agents-artifact-print-done" || event.data?.token !== token) return;
    cleanup();
  };
  const cleanup = () => {
    window.removeEventListener("message", onMessage);
    clearTimeout(fallbackTimer);
    frame.remove();
    activePrintCleanup = null;
  };
  activePrintCleanup = cleanup;
  window.addEventListener("message", onMessage);
  // Fallback: an artifact's own CSP meta can block the injected inline script,
  // so nothing would ever print or message back — drop the frame instead.
  const fallbackTimer = setTimeout(cleanup, 60_000);
  document.body.appendChild(frame);
}

type Heading = { level: number; text: string; line: number };

function parseHeadings(markdown: string): Heading[] {
  const lines = markdown.split("\n");
  const headings: Heading[] = [];
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^(#{1,6})\s+(.+)$/);
    if (match) {
      headings.push({ level: match[1].length, text: match[2], line: i });
    }
  }
  return headings;
}

// --- Frontmatter parser ---
type FrontmatterData = {
  fields: Array<{ key: string; value: string }>;
  body: string;
};

function parseFrontmatter(markdown: string): FrontmatterData {
  const match = markdown.match(/^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/);
  if (!match) return { fields: [], body: markdown };
  const raw = match[1];
  const body = match[2];
  const fields: Array<{ key: string; value: string }> = [];
  for (const line of raw.split("\n")) {
    const kv = line.match(/^(\w[\w\s-]*):\s*(.+)$/);
    if (kv) {
      let val = kv[2].trim();
      if (val.startsWith("[") && val.endsWith("]")) {
        val = val
          .slice(1, -1)
          .split(",")
          .map((s) => s.trim())
          .join(", ");
      }
      fields.push({ key: kv[1].trim(), value: val });
    }
  }
  return { fields, body };
}

function ContentBrief({
  fields,
}: {
  fields: Array<{ key: string; value: string }>;
}) {
  const [open, setOpen] = useState(false);
  if (fields.length === 0) return null;
  return (
    <div
      className="mb-4 rounded-lg border"
      style={{
        borderColor: "var(--fg-elevated-border)",
        background: "var(--fg-elevated)",
      }}
    >
      <button
        className="flex w-full items-center gap-2 px-3 py-2 text-xs font-medium transition hover:opacity-80"
        onClick={() => setOpen(!open)}
        style={{ color: "var(--fg-text-muted)" }}
        type="button"
      >
        <svg
          className="h-3 w-3 transition-transform"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          style={{ transform: open ? "rotate(90deg)" : "rotate(0deg)" }}
          viewBox="0 0 24 24"
        >
          <path
            d="M9 5l7 7-7 7"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        Content Brief
        <span
          className="rounded px-1.5 py-0.5 text-[10px]"
          style={{
            background: "var(--fg-panel)",
            color: "var(--fg-text-dim)",
          }}
        >
          {fields.length} {fields.length === 1 ? "field" : "fields"}
        </span>
      </button>
      {open && (
        <div
          className="border-t px-3 py-2"
          style={{ borderColor: "var(--fg-elevated-border)" }}
        >
          <div
            className="grid gap-1.5"
            style={{ gridTemplateColumns: "auto 1fr" }}
          >
            {fields.map((f, i) => (
              <div key={i} className="contents">
                <span
                  className="text-xs font-medium"
                  style={{ color: "var(--fg-text-muted)" }}
                >
                  {f.key}
                </span>
                <span
                  className="text-xs"
                  style={{ color: "var(--fg-text-secondary)" }}
                >
                  {f.value}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// --- Undo/Redo history manager ---
function useUndoHistory(initial: string) {
  const stackRef = useRef<string[]>([initial]);
  const indexRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  function reset(content: string) {
    stackRef.current = [content];
    indexRef.current = 0;
  }

  function pushDebounced(content: string) {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      const stack = stackRef.current;
      const idx = indexRef.current;
      if (stack[idx] === content) return;
      stack.splice(idx + 1);
      stack.push(content);
      indexRef.current = stack.length - 1;
      if (stack.length > 200) {
        stack.shift();
        indexRef.current--;
      }
    }, 600);
  }

  function pushImmediate(content: string) {
    if (timerRef.current) clearTimeout(timerRef.current);
    const stack = stackRef.current;
    const idx = indexRef.current;
    if (stack[idx] === content) return;
    stack.splice(idx + 1);
    stack.push(content);
    indexRef.current = stack.length - 1;
  }

  function undo(): string | null {
    if (timerRef.current) clearTimeout(timerRef.current);
    const idx = indexRef.current;
    if (idx <= 0) return null;
    indexRef.current = idx - 1;
    return stackRef.current[idx - 1];
  }

  function redo(): string | null {
    const stack = stackRef.current;
    const idx = indexRef.current;
    if (idx >= stack.length - 1) return null;
    indexRef.current = idx + 1;
    return stack[idx + 1];
  }

  return { reset, pushDebounced, pushImmediate, undo, redo };
}

// ─── Breadcrumbs ───


// ─── File browser ───
// Rendering is the shared <FileTree> (components/file-tree.tsx) — the same
// component behind the workspace pane's browser, adapted to the in-memory
// artifact list via a synchronous childrenByPath derivation.

function listArtifactChildren(artifacts: Artifact[], dirPath: string): FileTreeEntry[] {
  const prefix = dirPath.replace(/^\/+|\/+$/g, "");
  const seen = new Map<string, FileTreeEntry>();
  for (const artifact of artifacts) {
    const normalized = artifact.path.replace(/^\/+/, "");
    if (prefix && normalized !== prefix && !normalized.startsWith(`${prefix}/`)) continue;
    const rest = prefix ? normalized.slice(prefix.length).replace(/^\/+/, "") : normalized;
    if (!rest) continue;
    const [name, ...tail] = rest.split("/");
    if (tail.length) {
      if (!seen.has(name)) seen.set(name, { name, type: "directory" });
    } else {
      seen.set(name, { name, type: "file", size: artifact.content?.length ?? null });
    }
  }
  return Array.from(seen.values()).sort((a, b) => {
    if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function FileBrowser({
  artifacts,
  onSelectFile,
  onDeleteFile,
  focusPath,
  readOnly,
  agentName,
}: {
  artifacts: Artifact[];
  onSelectFile: (artifact: Artifact) => void;
  onDeleteFile: (artifact: Artifact) => void;
  focusPath: string | null;
  readOnly: boolean;
  agentName?: string | null;
}) {
  const branding = useBranding();
  const askName = agentName?.trim() || branding.assistantName;
  const artifactsRef = useRef(artifacts);
  useEffect(() => {
    artifactsRef.current = artifacts;
  }, [artifacts]);
  const loadChildren = useCallback(
    async (path: string) => listArtifactChildren(artifactsRef.current, path),
    [],
  );

  // Revalidate the tree whenever the artifact set actually changes: a pure
  // hash of the (path, updatedAt) signature feeds FileTree's refreshNonce.
  const signature = artifacts.map((a) => `${a.path}:${a.updatedAt}`).join("|");
  const refreshNonce = useMemo(() => {
    let h = 0;
    for (let i = 0; i < signature.length; i++) h = (h * 31 + signature.charCodeAt(i)) | 0;
    return h;
  }, [signature]);

  const reveal = useMemo(
    () => (focusPath ? { path: focusPath, nonce: 0 } : null),
    [focusPath],
  );

  if (artifacts.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        <div className="text-center">
          <div className="text-sm" style={{ color: "var(--fg-text-muted)" }}>
            No files yet
          </div>
          <div
            className="mt-2 text-xs"
            style={{ color: "var(--fg-text-dim)" }}
          >
            {`Ask ${askName}`} to write a document and it will appear here
          </div>
        </div>
      </div>
    );
  }

  return (
    <FileTree
      fileActions={readOnly ? undefined : (path) => {
        const artifact = artifactsRef.current.find((a) => a.path.replace(/^\/+/, "") === path);
        if (!artifact) return null;
        return (
          <button
            className="rounded p-1 transition hover:opacity-70"
            onClick={() => onDeleteFile(artifact)}
            style={{ color: "var(--fg-text-dim)" }}
            title="Delete file"
            type="button"
          >
            {I.trash}
          </button>
        );
      }}
      loadChildren={loadChildren}
      onOpenFile={(path) => {
        const artifact = artifactsRef.current.find((a) => a.path.replace(/^\/+/, "") === path);
        if (artifact) onSelectFile(artifact);
      }}
      refreshNonce={refreshNonce}
      reveal={reveal}
    />
  );
}

// ─── Link a published bundle to this chat ───

function LinkPublishedPicker({ threadId, linked, onLinked }: { threadId: string; linked: string[]; onLinked?: () => void }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<PublishedLink[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const t = setTimeout(() => {
      fetch(`/api/published-artifacts?limit=8${q.trim() ? `&q=${encodeURIComponent(q.trim())}` : ""}`)
        .then((r) => (r.ok ? r.json() : []))
        .then((data: PublishedLink[]) => { if (!cancelled) setRows(Array.isArray(data) ? data : []); })
        .catch(() => { if (!cancelled) setRows([]); });
    }, 200);
    return () => { cancelled = true; clearTimeout(t); };
  }, [open, q]);

  async function link(code: string) {
    setError(null);
    const res = await fetch(`/api/threads/${encodeURIComponent(threadId)}/published-links`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shortCode: code }),
    });
    if (!res.ok) {
      setError("Couldn't link it");
      return;
    }
    setOpen(false);
    setQ("");
    onLinked?.();
  }

  if (!open) {
    return (
      <button
        className="rounded px-1.5 py-0.5 text-[10px] transition hover:opacity-70"
        onClick={() => setOpen(true)}
        style={{ color: "var(--fg-text-dim)" }}
        title="Show a published artifact in this chat, live"
        type="button"
      >
        + Link published
      </button>
    );
  }
  return (
    <div className="w-full rounded-lg border p-2" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-panel)" }}>
      <div className="flex items-center gap-2">
        <input
          autoFocus
          className="min-w-0 flex-1 rounded border px-2 py-1 text-xs"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Escape") setOpen(false); }}
          placeholder="Search published artifacts"
          style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-input-bg, transparent)", color: "var(--fg-text)" }}
          value={q}
        />
        <button className="text-[10px] hover:opacity-70" onClick={() => setOpen(false)} style={{ color: "var(--fg-text-dim)" }} type="button">Cancel</button>
      </div>
      {error && <div className="mt-1 text-[10px]" style={{ color: "var(--fg-error-text)" }}>{error}</div>}
      <div className="mt-1 max-h-48 overflow-y-auto">
        {rows.length === 0 && <div className="px-2 py-1 text-[10px]" style={{ color: "var(--fg-text-dim)" }}>No matches</div>}
        {rows.map((r) => {
          const already = linked.includes(r.shortCode);
          return (
            <button
              key={r.shortCode}
              className="flex w-full min-w-0 items-center gap-2 rounded px-2 py-1 text-left text-xs transition hover:opacity-80 disabled:opacity-50"
              disabled={already}
              onClick={() => void link(r.shortCode)}
              style={{ color: "var(--fg-text)" }}
              type="button"
            >
              <span className="truncate">{r.title}</span>
              <span className="ml-auto shrink-0 text-[10px]" style={{ color: "var(--fg-text-dim)" }}>{already ? "linked" : r.shortCode}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ─── Published bundle viewer ───

/** A linked published bundle, rendered live; reloads whenever the bundle's updatedAt changes. */
function PublishedViewer({
  link,
  threadId,
  canManage,
  canUnlink,
  onBack,
  onChanged,
  isFullscreen = false,
  onToggleFullscreen,
}: {
  link: PublishedLink;
  threadId: string;
  canManage: boolean;
  canUnlink: boolean;
  onBack: () => void;
  onChanged?: () => void;
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const firstUpdate = useRef(link.updatedAt);
  useEffect(() => {
    if (link.updatedAt === firstUpdate.current) return;
    firstUpdate.current = link.updatedAt;
    setFlash("Updated");
    const t = setTimeout(() => setFlash(null), 1800);
    return () => clearTimeout(t);
  }, [link.updatedAt]);

  const src = publishedViewerSrc(link.shortCode, link.updatedAt);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const hoverRef = useRef(false);
  // The bundle page reloads itself (keeping any page it navigated to); see injectFrameHelper.
  const reloadFrame = useCallback(() => {
    frameRef.current?.contentWindow?.postMessage({ type: FRAME_RELOAD_MESSAGE }, "*");
  }, []);
  // Ctrl/Cmd+R or F5 with the pointer over the bundle reloads just the bundle.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!hoverRef.current) return;
      const k = e.key;
      if (k === "F5" || ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (k === "r" || k === "R"))) {
        e.preventDefault();
        reloadFrame();
      }
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [reloadFrame]);
  const absoluteUrl = typeof window === "undefined" ? link.url : `${window.location.origin}${link.url}`;

  async function toggleVisibility() {
    if (busy) return;
    const next = link.visibility === "public" ? "private" : "public";
    if (next === "public" && !confirm(`Make "${link.title}" public? Anyone with the link can view it.`)) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/published-artifacts/${encodeURIComponent(link.shortCode)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-Agents-Thread": threadId },
        body: JSON.stringify({ visibility: next }),
      });
      if (res.ok) {
        onChanged?.();
      } else {
        const err = await res.json().catch(() => null);
        setFlash(err?.error || "Update failed");
        setTimeout(() => setFlash(null), 4000);
      }
    } finally {
      setBusy(false);
    }
  }

  async function unlink() {
    if (busy || !confirm(`Remove "${link.title}" from this chat? The published artifact stays.`)) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/threads/${encodeURIComponent(threadId)}/published-links?code=${encodeURIComponent(link.shortCode)}`, { method: "DELETE" });
      if (res.ok) {
        onBack();
        onChanged?.();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <div className="border-b px-4 py-2" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <div className="flex items-center gap-1 text-xs" style={{ color: "var(--fg-text-muted)" }}>
          <button className="hover:underline" onClick={onBack} type="button">Files</button>
          <span style={{ color: "var(--fg-text-dim)" }}>/</span>
          <span style={{ color: "var(--fg-text)" }}>Published</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="min-w-0 truncate text-sm font-medium" style={{ color: "var(--fg-text)" }} title={link.title}>{link.title}</span>
          {canManage ? (
            <button
              className="shrink-0 rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wider transition hover:opacity-70"
              disabled={busy}
              onClick={toggleVisibility}
              style={{ background: "var(--fg-elevated)", color: link.visibility === "public" ? "var(--fg-accent)" : "var(--fg-text-dim)" }}
              title={link.visibility === "public" ? "Public: anyone with the link. Click to make it team-only." : "Team-only: signed-in users. Click to make it public."}
              type="button"
            >
              {link.visibility === "public" ? "public" : "team"}
            </button>
          ) : (
            <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wider" style={{ background: "var(--fg-elevated)", color: "var(--fg-text-dim)" }}>
              {link.visibility === "public" ? "public" : "team"}
            </span>
          )}
          {flash && <span className="shrink-0 text-[10px]" style={{ color: "var(--fg-accent)" }}>{flash}</span>}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <button className="rounded p-1 transition hover:opacity-70" onClick={reloadFrame} style={{ color: "var(--fg-text-dim)" }} title="Reload (Ctrl+R while over the artifact)" type="button">
              {I.reload}
            </button>
            {onToggleFullscreen && (
              <button
                aria-label={isFullscreen ? "Exit full screen" : "Full screen"}
                aria-pressed={isFullscreen}
                className="rounded p-1 transition hover:opacity-70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)]"
                onClick={onToggleFullscreen}
                style={{ color: isFullscreen ? "var(--fg-accent)" : "var(--fg-text-dim)" }}
                title={isFullscreen ? "Exit full screen (Esc)" : "Full screen"}
                type="button"
              >
                <WorkspaceFullscreenIcon active={isFullscreen} />
              </button>
            )}
            <button
              className="rounded p-1 transition hover:opacity-70"
              onClick={() => { copyToClipboard(absoluteUrl); setFlash("Link copied"); setTimeout(() => setFlash(null), 1500); }}
              style={{ color: "var(--fg-text-dim)" }}
              title="Copy link"
              type="button"
            >
              {I.copy}
            </button>
            <a
              className="rounded p-1 transition hover:opacity-70"
              href={link.url}
              rel="noopener noreferrer"
              style={{ color: "var(--fg-text-dim)" }}
              target="_blank"
              title="Open artifact"
            >
              {I.globe}
            </a>
            {canUnlink && (
              <button className="rounded p-1 transition hover:opacity-70" disabled={busy} onClick={unlink} style={{ color: "var(--fg-text-dim)" }} title="Remove from this chat" type="button">
                {I.trash}
              </button>
            )}
          </div>
        </div>
      </div>
      <iframe
        key={src}
        ref={frameRef}
        className="min-h-0 flex-1 border-0"
        onMouseEnter={() => { hoverRef.current = true; }}
        onMouseLeave={() => { hoverRef.current = false; }}
        sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-downloads allow-modals"
        src={src}
        style={{ background: "#fff" }}
        title={link.title}
      />
    </div>
  );
}

// ─── Diff view ───

function DiffView({
  oldContent,
  newContent,
  path,
  onAccept,
  onCancel,
}: {
  oldContent: string;
  newContent: string;
  path: string;
  onAccept: () => void;
  onCancel: () => void;
}) {
  const diff = useMemo(() => computeDiff(oldContent, newContent), [oldContent, newContent]);

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {/* Header */}
      <div
        className="flex items-center justify-between border-b px-4 py-2"
        style={{ borderColor: "var(--fg-elevated-border)" }}
      >
        <div>
          <div className="text-xs font-medium" style={{ color: "var(--fg-text)" }}>
            Review changes to {path}
          </div>
          <div className="mt-0.5 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
            <span style={{ color: "rgb(74, 222, 128)" }}>+{diff.added} added</span>
            {" "}
            <span style={{ color: "rgb(248, 113, 113)" }}>-{diff.removed} removed</span>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            className="rounded-lg border px-3 py-1.5 text-xs font-medium transition hover:opacity-80"
            onClick={onCancel}
            style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
            type="button"
          >
            Revert
          </button>
          <button
            className="rounded-lg px-3 py-1.5 text-xs font-medium transition hover:opacity-90"
            onClick={onAccept}
            style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
            type="button"
          >
            Accept
          </button>
        </div>
      </div>
      {/* Diff lines */}
      <div className="flex-1 overflow-auto" style={{ background: "var(--fg-page-bg)" }}>
        <table className="w-full border-collapse" style={{ fontFamily: "\'JetBrains Mono\', \'SF Mono\', \'Fira Code\', monospace", fontSize: "12px", lineHeight: "20px" }}>
          <tbody>
            {diff.lines.map((dl, i) => {
              const bgColor =
                dl.type === "added"
                  ? "rgba(34, 197, 94, 0.08)"
                  : dl.type === "removed"
                    ? "rgba(239, 68, 68, 0.08)"
                    : "transparent";
              const borderLeft =
                dl.type === "added"
                  ? "2px solid rgba(34, 197, 94, 0.4)"
                  : dl.type === "removed"
                    ? "2px solid rgba(239, 68, 68, 0.4)"
                    : "2px solid transparent";
              const textColor =
                dl.type === "added"
                  ? "rgb(74, 222, 128)"
                  : dl.type === "removed"
                    ? "rgb(248, 113, 113)"
                    : "var(--fg-text-muted)";
              const prefix = dl.type === "added" ? "+" : dl.type === "removed" ? "-" : " ";

              return (
                <tr key={i} style={{ background: bgColor }}>
                  <td
                    className="select-none px-2 text-right"
                    style={{
                      color: "var(--fg-text-dim)",
                      width: "40px",
                      minWidth: "40px",
                      opacity: dl.type === "added" ? 0 : 0.5,
                      userSelect: "none",
                    }}
                  >
                    {dl.oldLineNum ?? ""}
                  </td>
                  <td
                    className="select-none px-2 text-right"
                    style={{
                      color: "var(--fg-text-dim)",
                      width: "40px",
                      minWidth: "40px",
                      opacity: dl.type === "removed" ? 0 : 0.5,
                      userSelect: "none",
                    }}
                  >
                    {dl.newLineNum ?? ""}
                  </td>
                  <td
                    className="select-none px-1"
                    style={{
                      color: textColor,
                      width: "16px",
                      minWidth: "16px",
                      borderLeft,
                      userSelect: "none",
                      fontWeight: dl.type !== "unchanged" ? 600 : 400,
                    }}
                  >
                    {prefix}
                  </td>
                  <td
                    className="whitespace-pre-wrap pr-4"
                    style={{ color: textColor }}
                  >
                    {dl.line || "\u00A0"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ─── Main pane ───

const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml", "image/bmp"]);
const EDITABLE_MIMES = new Set(["text/markdown", "text/html", "text/plain", "text/css", "application/json", "text/csv", "text/xml", "application/xml"]);
function humanSize(bytes: number) { if (bytes < 1024) return `${bytes} B`; if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`; return `${(bytes / (1024 * 1024)).toFixed(1)} MB`; }

export function ArtifactPane({
  artifacts,
  activeArtifactId,
  threadId,
  isStreaming,
  onArtifactChange,
  onSelectArtifact,
  onDeleteArtifact,
  readOnly = false,
  attachments = [],
  onDeleteAttachment,
  pendingDiff,
  onAcceptDiff,
  onCancelDiff,
  requestedVersion,
  onRequestedVersionHandled,
  isAdmin = false,
  canPublish,
  currentUserId = null,
  agentName = null,
  externalPersistence = false,
  canLinkPublished = false,
  visible = true,
  isFullscreen = false,
  onToggleFullscreen,
}: ArtifactPaneProps) {
  const branding = useBranding();
  const { isEnabled: featureEnabled } = useFeatures();
  // Empty-state prompts address the active agent by name, falling back to the app name.
  const askName = agentName?.trim() || branding.assistantName;
  const artifact =
    artifacts.find((a) => a.id === activeArtifactId) || null;
  // A skill's own file opened as an artifact saves back to the skill, only while the Skills UI is on.
  // "voice:" ids came from the retired voices UI; they save as plain artifacts now.
  const skillArtifactId = featureEnabled("skills.ui") && artifact?.skillId && !artifact.skillId.startsWith("voice:") ? artifact.skillId : null;
  const [mode, setMode] = useState<"preview" | "edit">("preview");
  const [editContent, setEditContent] = useState("");
  const [dirty, setDirty] = useState(false);
  const [showCopyMenu, setShowCopyMenu] = useState(false);
  const [showMoreMenu, setShowMoreMenu] = useState(false);
  const [showToc, setShowToc] = useState(false);
  const [showVersions, setShowVersions] = useState(false);
  const [copied, setCopied] = useState("");
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [savedFlash, setSavedFlash] = useState(false);
  const [saveErrorFlash, setSaveErrorFlash] = useState(false);
  const [browsingFolder, setBrowsingFolder] = useState<string | null>(null);
  const [activeAttachmentId, setActiveAttachmentId] = useState<string | null>(null);
  const [attachmentTextContent, setAttachmentTextContent] = useState<string | null>(null);
  // Polled only while this pane is visible, so a closed/collapsed Artifacts view costs nothing.
  const { links: published, refresh: onPublishedChanged } = usePublishedLinks(threadId, canLinkPublished && visible);
  // The open bundle is remembered per chat, so switching chats or remounting the view reopens it.
  const [openOverride, setOpenOverride] = useState<{ threadId: string; code: string | null } | null>(null);
  const storedPublishedCode = useSyncExternalStore(noopSubscribe, () => readOpenPublished(threadId), () => null);
  const activePublishedCode = openOverride?.threadId === threadId ? openOverride.code : storedPublishedCode;
  const setActivePublishedCode = useCallback((code: string | null) => {
    setOpenOverride({ threadId, code });
    try { userSet(openPublishedKey(threadId), code ?? ""); } catch { /* storage unavailable */ }
  }, [threadId]);
  const activePublished = published.find((p) => p.shortCode === activePublishedCode) || null;
  // Publishes and edits made here link the bundle to this chat.
  const linkHeaders = { "Content-Type": "application/json", "X-Agents-Thread": threadId };
  // Published-artifact state for the active artifact. Lazy-fetched when an
  // artifact is selected; null = unpublished, undefined = not-yet-checked.
  type PublishedRow = {
    shortCode: string;
    url: string;
    visibility: "public" | "private";
    createdBy?: number | null;
  };
  const [publishedRow, setPublishedRow] = useState<PublishedRow | null | undefined>(undefined);
  const [publishing, setPublishing] = useState(false);
  const [publishFlash, setPublishFlash] = useState<string | null>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const history = useUndoHistory(artifact?.content || "");

  // Rich/Code edit-variant. See top-of-file note about keeping this in sync
  // with ContextFileEditor in components/context-panel.tsx.
  const [editVariant, setEditVariant] = useStoredEditVariant(ARTIFACT_EDIT_VARIANT_KEY);

  const saveEdit = useCallback((content: string): Artifact | null => {
    if (!artifact) return null;
    if (!externalPersistence) return saveUserVersion(threadId, artifact.id, content);

    // Disk-workspace history is server-side and keeps every save, so append rather than consolidate.
    const now = new Date().toISOString();
    const versions = [...artifact.versions, { content, createdAt: now, label: "Your edit", source: "user" as const }];
    return { ...artifact, content, versions, updatedAt: now };
  }, [artifact, externalPersistence, threadId]);

  const activeAttachment = attachments.find((a) => a.id === activeAttachmentId) || null;

  // Jump to a specific version when requested by parent (e.g. clicking artifact card in chat)
  useEffect(() => {
    if (requestedVersion != null && artifact && requestedVersion < artifact.versions.length) {
      setSelectedVersion(requestedVersion);
      const ver = artifact.versions[requestedVersion];
      if (ver) {
        setEditContent(ver.content);
        if (mode === "edit") setMode("preview");
      }
      onRequestedVersionHandled?.();
    }
  }, [requestedVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  // Show file browser when no artifact/attachment selected or browsing a folder
  const showBrowser = (!artifact && !activeAttachment && !activePublished) || browsingFolder !== null;

  // Opening a file from elsewhere (a chat card, the workspace) leaves the published viewer.
  // Only a pick within the same chat counts; a file auto-selected on mount or chat switch keeps the bundle open.
  const prevSelRef = useRef({ threadId, activeArtifactId });
  useEffect(() => {
    const prev = prevSelRef.current;
    prevSelRef.current = { threadId, activeArtifactId };
    if (prev.threadId !== threadId || prev.activeArtifactId === activeArtifactId) return;
    if (activeArtifactId) setActivePublishedCode(null);
  }, [threadId, activeArtifactId, setActivePublishedCode]);


  const allowPublish = canPublish ?? isAdmin;

  // Look up publish status for the active artifact.
  useEffect(() => {
    if (!allowPublish || !artifact) {
      setPublishedRow(undefined);
      return;
    }
    // Workspace files have synthetic ids with no source row to look up.
    if (artifact.id.startsWith("wsfile:")) {
      setPublishedRow(null);
      return;
    }
    let cancelled = false;
    setPublishedRow(undefined);
    fetch(`/api/published-artifacts?sourceArtifactId=${encodeURIComponent(artifact.id)}`)
      .then((r) => (r.ok ? r.json() : []))
      .then((rows: Array<{ shortCode: string; url: string; visibility: "public" | "private"; createdBy?: number | null }>) => {
        if (cancelled) return;
        setPublishedRow(Array.isArray(rows) && rows[0] ? rows[0] : null);
      })
      .catch(() => {
        if (!cancelled) setPublishedRow(null);
      });
    return () => { cancelled = true; };
  }, [allowPublish, artifact?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const canManagePublishedRow = Boolean(
    allowPublish && (isAdmin || (currentUserId != null && publishedRow?.createdBy === currentUserId)),
  );

  async function handlePublish(visibility: "public" | "private") {
    if (!artifact || publishing) return;
    setPublishing(true);
    setPublishFlash(null);
    try {
      // Disk-workspace files use synthetic `wsfile:` ids with no DB artifact
      // row, so publish them by content instead of by source id.
      const isWsFile = artifact.id.startsWith("wsfile:");
      const body = isWsFile
        ? {
            content: artifact.content,
            title: artifact.title || artifact.path,
            rootPath: artifact.path.split("/").pop() || artifact.path,
            visibility,
          }
        : { sourceArtifactId: artifact.id, visibility };
      const res = await fetch("/api/published-artifacts", {
        method: "POST",
        headers: linkHeaders,
        body: JSON.stringify(body),
      });
      if (res.ok) {
        const row = await res.json();
        setPublishedRow({
          shortCode: row.shortCode,
          url: row.url,
          visibility: row.visibility,
          createdBy: row.createdBy ?? currentUserId ?? null,
        });
        onPublishedChanged?.();
        try {
          await navigator.clipboard?.writeText(`${window.location.origin}${row.url}`);
          setPublishFlash("URL copied");
        } catch {
          setPublishFlash("Published");
        }
        setTimeout(() => setPublishFlash(null), 1800);
      } else {
        const err = await res.json().catch(() => null);
        setPublishFlash(err?.error ? `Publish failed: ${err.error}` : "Publish failed");
        setTimeout(() => setPublishFlash(null), 4000);
      }
    } finally {
      setPublishing(false);
    }
  }

  async function handleRepublish() {
    if (!artifact || !publishedRow || publishing) return;
    setPublishing(true);
    setPublishFlash(null);
    try {
      const res = await fetch(`/api/published-artifacts/${publishedRow.shortCode}`, {
        method: "PATCH",
        headers: linkHeaders,
        body: JSON.stringify({ republish: true }),
      });
      if (res.ok) {
        setPublishFlash("Re-published");
        setTimeout(() => setPublishFlash(null), 1800);
      }
    } finally {
      setPublishing(false);
    }
  }

  async function handleTogglePublishedVisibility() {
    if (!publishedRow || publishing) return;
    const next: "public" | "private" = publishedRow.visibility === "public" ? "private" : "public";
    if (next === "public" && !confirm("Make this artifact public? Anyone with the link can view it.")) return;
    setPublishing(true);
    try {
      const res = await fetch(`/api/published-artifacts/${publishedRow.shortCode}`, {
        method: "PATCH",
        headers: linkHeaders,
        body: JSON.stringify({ visibility: next }),
      });
      if (res.ok) {
        setPublishedRow({ ...publishedRow, visibility: next });
      } else {
        const err = await res.json().catch(() => null);
        setPublishFlash(err?.error ? `Update failed: ${err.error}` : "Update failed");
        setTimeout(() => setPublishFlash(null), 4000);
      }
    } finally {
      setPublishing(false);
    }
  }

  // Sync edit content when artifact changes externally.
  // If the user has unsaved edits, auto-save them as a user version first.
  const prevContentRef = useRef(artifact?.content);
  useEffect(() => {
    if (artifact) {
      // Detect external content change (e.g. LLM updated the artifact)
      const contentChanged = prevContentRef.current !== undefined && prevContentRef.current !== artifact.content;
      prevContentRef.current = artifact.content;

      // Auto-save dirty edits before syncing to new content
      if (contentChanged && dirty && editContent !== artifact.content) {
        saveUserVersion(threadId, artifact.id, editContent);
      }

      // When content changes externally (LLM update/patch), reset to latest version
      if (contentChanged && selectedVersion !== null) {
        setSelectedVersion(null);
      }

      if (!contentChanged && selectedVersion !== null && artifact.versions[selectedVersion]) {
        setEditContent(artifact.versions[selectedVersion].content);
      } else {
        setEditContent(artifact.content);
        history.reset(artifact.content);
      }
      setDirty(false);
      setBrowsingFolder(null); // Exit browser when file selected
    }
  }, [artifact?.id, artifact?.content, artifact?.updatedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  // Lock editing during streaming
  useEffect(() => {
    if ((isStreaming || readOnly) && mode === "edit") {
      setMode("preview");
    }
  }, [isStreaming, readOnly]); // eslint-disable-line react-hooks/exhaustive-deps

  const [skillSaveStatus, setSkillSaveStatus] = useState<
    "" | "saving" | "saved" | "error"
  >("");

  const handleSave = useCallback(() => {
    if (!artifact || isStreaming || readOnly || !dirty) return;
    history.pushImmediate(editContent);
    const updated = saveEdit(editContent);
    if (!updated) {
      setSaveErrorFlash(true);
      setTimeout(() => setSaveErrorFlash(false), 2000);
      return;
    }

    onArtifactChange(updated, true);
    setDirty(false);
    setSavedFlash(true);
    setTimeout(() => setSavedFlash(false), 1200);

    // A skill artifact also saves back to its skill.
    if (skillArtifactId) {
      setSkillSaveStatus("saving");
      fetch("/api/skills", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: skillArtifactId, content: editContent }),
      })
        .then((r) => {
          setSkillSaveStatus(r.ok ? "saved" : "error");
          setTimeout(() => setSkillSaveStatus(""), 2000);
        })
        .catch(() => {
          setSkillSaveStatus("error");
          setTimeout(() => setSkillSaveStatus(""), 2000);
        });
    }
  }, [
    artifact,
    skillArtifactId,
    editContent,
    threadId,
    isStreaming,
    dirty,
    onArtifactChange,
    history,
    readOnly,
    saveEdit,
  ]);

  function handleEditChange(value: string) {
    if (readOnly) return;
    setEditContent(value);
    setDirty(true);
    history.pushDebounced(value);
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key === "s") {
      e.preventDefault();
      handleSave();
      return;
    }
    if (mod && e.key === "z") {
      e.preventDefault();
      if (e.shiftKey) {
        const content = history.redo();
        if (content !== null) {
          setEditContent(content);
          setDirty(content !== artifact?.content);
        }
      } else {
        const content = history.undo();
        if (content !== null) {
          setEditContent(content);
          setDirty(content !== artifact?.content);
        }
      }
    }
  }

  function handleCopy(type: "markdown" | "wpblocks" | "richtext") {
    const content = editContent || artifact?.content || "";
    if (!content) return;
    if (type === "markdown") {
      copyToClipboard(content);
      setCopied("markdown");
    } else if (type === "wpblocks") {
      copyToClipboard(markdownToWPBlocks(content));
      setCopied("wpblocks");
    } else {
      const tempDiv = document.createElement("div");
      tempDiv.innerHTML = content
        .replace(/^### (.+)$/gm, "<h3>$1</h3>")
        .replace(/^## (.+)$/gm, "<h2>$1</h2>")
        .replace(/^# (.+)$/gm, "<h1>$1</h1>")
        .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
        .replace(/\*(.+?)\*/g, "<em>$1</em>")
        .replace(/^- (.+)$/gm, "<li>$1</li>")
        .replace(/\n\n/g, "</p><p>")
        .replace(/^/, "<p>")
        .replace(/$/, "</p>");
      copyRichText(content, tempDiv.innerHTML);
      setCopied("richtext");
    }
    setTimeout(() => setCopied(""), 1500);
    setShowCopyMenu(false);
  }

  function handleDownloadPdf() {
    if (!artifact) return;
    const title = artifact.title || artifact.path;
    const renderMode = applyFilters<ArtifactPreviewSpec>(
      "artifact:preview",
      { mode: resolveArtifactRenderMode(artifact), content: editContent || artifact.content },
      artifact,
    ).mode;
    if (renderMode === "html") {
      printArtifactPdf(title, { fullHtml: editContent || artifact.content });
    } else if (previewRef.current) {
      printArtifactPdf(title, { bodyHtml: previewRef.current.innerHTML });
    }
  }

  function handleVersionSelect(idx: number) {
    setSelectedVersion(idx);
    const ver = artifact?.versions[idx];
    if (ver) {
      setEditContent(ver.content);
      if (mode === "edit") setMode("preview");
    }
    setShowVersions(false);
  }

  function handleRestoreVersion() {
    if (readOnly) return;
    if (!artifact || selectedVersion === null) return;
    const ver = artifact.versions[selectedVersion];
    if (!ver) return;
    const updated = saveEdit(ver.content);
    if (updated) {
      onArtifactChange(updated, true);
    }
    setEditContent(ver.content);
    setSelectedVersion(null);
    setDirty(false);
  }

  function jumpToHeading(line: number) {
    if (mode === "preview" && previewRef.current) {
      const headings = previewRef.current.querySelectorAll(
        "h1, h2, h3, h4, h5, h6"
      );
      const mdHeadings = parseHeadings(
        editContent || artifact?.content || ""
      );
      const targetIdx = mdHeadings.findIndex((h) => h.line === line);
      if (targetIdx >= 0 && headings[targetIdx]) {
        headings[targetIdx].scrollIntoView({
          behavior: "smooth",
          block: "start",
        });
      }
    } else if (editorRef.current) {
      const lines = (editContent || "").split("\n");
      let charIdx = 0;
      for (let i = 0; i < line && i < lines.length; i++) {
        charIdx += lines[i].length + 1;
      }
      editorRef.current.focus();
      editorRef.current.setSelectionRange(charIdx, charIdx);
      const lineHeight = 28;
      editorRef.current.scrollTop = Math.max(0, line * lineHeight - 100);
    }
    setShowToc(false);
  }

  function handleNavigateBreadcrumb(path: string | null) {
    if (path === null) {
      // Go to root file browser
      onSelectArtifact(null);
      setBrowsingFolder(null);
    } else {
      // Navigate to folder
      setBrowsingFolder(path);
      onSelectArtifact(null);
    }
  }

  function handleSelectFileFromBrowser(a: Artifact) {
    onSelectArtifact(a.id);
    setActivePublishedCode(null);
    setActiveAttachmentId(null);
    setAttachmentTextContent(null);
    setBrowsingFolder(null);
  }

  function handleDeleteFile(a: Artifact) {
    if (readOnly) return;
    if (!confirm(`Delete "${a.title || a.path}"?`)) return;
    onDeleteArtifact(a.id);
    // If we just deleted the active file, go back to browser
    if (a.id === activeArtifactId) {
      onSelectArtifact(null);
    }
  }

  // Close dropdowns on outside click
  useEffect(() => {
    if (!showCopyMenu && !showMoreMenu && !showToc && !showVersions) return;
    function close() {
      setShowCopyMenu(false);
      setShowMoreMenu(false);
      setShowToc(false);
      setShowVersions(false);
    }
    const timer = setTimeout(
      () => document.addEventListener("click", close, { once: true }),
      0
    );
    return () => clearTimeout(timer);
  }, [showCopyMenu, showMoreMenu, showToc, showVersions]);

  // ─── Published bundle viewer ───
  if (activePublished && !activeAttachment) {
    return (
      <PublishedViewer
        canManage={Boolean(allowPublish && (isAdmin || (currentUserId != null && activePublished.createdBy === currentUserId)))}
        canUnlink={!readOnly}
        isFullscreen={isFullscreen}
        link={activePublished}
        onBack={() => setActivePublishedCode(null)}
        onChanged={onPublishedChanged}
        onToggleFullscreen={isFullscreen ? undefined : onToggleFullscreen}
        threadId={threadId}
      />
    );
  }

  // ─── Attachment viewer ───
  if (activeAttachment && !artifact) {
    const isImg = IMAGE_MIMES.has(activeAttachment.mime_type);
    const isEditable = EDITABLE_MIMES.has(activeAttachment.mime_type);
    const ext = activeAttachment.original_name.split(".").pop()?.toLowerCase() || "";

    return (
      <div className="flex flex-1 flex-col overflow-hidden">
        <div className="border-b px-4 py-2" style={{ borderColor: "var(--fg-elevated-border)" }}>
          <div className="flex items-center gap-1 text-xs" style={{ color: "var(--fg-text-muted)" }}>
            <button className="hover:underline" onClick={() => { setActiveAttachmentId(null); setAttachmentTextContent(null); }} type="button">Files</button>
            <span style={{ color: "var(--fg-text-dim)" }}>/</span>
            <span style={{ color: "var(--fg-text)" }}>{activeAttachment.original_name}</span>
          </div>
          <div className="flex items-center gap-2 text-sm font-medium" style={{ color: "var(--fg-text)" }}>
            {activeAttachment.original_name}
            <span className="rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wider" style={{ background: "var(--fg-elevated)", color: "var(--fg-text-dim)" }}>attachment</span>
          </div>
        </div>
        {/* Toolbar */}
        <div className="flex items-center gap-1 border-b px-3 py-1.5" style={{ borderColor: "var(--fg-elevated-border)" }}>
          <button className="flex items-center gap-1 rounded px-2 py-1 text-xs transition hover:opacity-70" onClick={() => { setActiveAttachmentId(null); setAttachmentTextContent(null); }} style={{ color: "var(--fg-text-muted)" }} type="button">
            {I.folder} Files
          </button>
          <div className="ml-auto flex items-center gap-1">
            <span className="text-[10px]" style={{ color: "var(--fg-text-dim)" }}>{humanSize(activeAttachment.size)} · {ext.toUpperCase()}</span>
            {onDeleteAttachment && !readOnly && (
              <button className="rounded p-1 transition hover:opacity-70" onClick={() => { if (confirm(`Delete "${activeAttachment.original_name}"?`)) { onDeleteAttachment(activeAttachment.id); setActiveAttachmentId(null); } }} style={{ color: "var(--fg-text-dim)" }} title="Delete attachment" type="button">{I.trash}</button>
            )}
          </div>
        </div>
        {/* Content */}
        <div className="flex-1 overflow-auto p-4">
          {isImg ? (
            <div className="flex flex-col items-center gap-3">
              <img src={`/api/attachments/${activeAttachment.id}`} alt={activeAttachment.original_name} className="max-h-[70vh] max-w-full rounded-lg border object-contain" style={{ borderColor: "var(--fg-elevated-border)" }} />
              <div className="text-xs" style={{ color: "var(--fg-text-dim)" }}>{activeAttachment.original_name} · {humanSize(activeAttachment.size)}</div>
            </div>
          ) : isEditable ? (
            <div>
              {attachmentTextContent === null ? (
                <button className="rounded-lg border px-4 py-2 text-sm transition hover:opacity-80" onClick={() => {
                  fetch(`/api/attachments/${activeAttachment.id}`).then((r) => r.text()).then((t) => setAttachmentTextContent(t)).catch(() => setAttachmentTextContent("(failed to load)"));
                }} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }} type="button">Load content</button>
              ) : (
                <div className="prose-agents overflow-auto">
                  {activeAttachment.mime_type === "text/markdown" ? (
                    <MarkdownContent content={attachmentTextContent} />
                  ) : (
                    <pre className="whitespace-pre-wrap text-xs leading-6" style={{ color: "var(--fg-text)", fontFamily: "var(--fg-editor-font, monospace)" }}>{attachmentTextContent}</pre>
                  )}
                </div>
              )}
            </div>
          ) : activeAttachment.mime_type.startsWith("video/") ? (
            <div className="flex flex-col items-center gap-3">
              {activeAttachment.media_removed_at ? (
                <div className="rounded-lg border px-4 py-6 text-center text-sm" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}>
                  This video was removed on {new Date(activeAttachment.media_removed_at).toLocaleDateString()}. Its transcript was kept.
                </div>
              ) : (
                <video className="max-h-[70vh] max-w-full rounded-lg border" controls preload="metadata" src={`/api/attachments/${activeAttachment.id}`} style={{ borderColor: "var(--fg-elevated-border)" }} />
              )}
              <div className="text-center text-xs" style={{ color: "var(--fg-text-dim)" }}>
                {activeAttachment.original_name} · {humanSize(activeAttachment.size)}
                {activeAttachment.recording === "hq" ? " · HQ" : ""}
                {activeAttachment.expires_at && !activeAttachment.media_removed_at ? ` · video kept until ${new Date(activeAttachment.expires_at).toLocaleDateString()}` : ""}
              </div>
              {!activeAttachment.media_removed_at && (
                <a href={`/api/attachments/${activeAttachment.id}`} download={activeAttachment.original_name} className="rounded-lg border px-4 py-2 text-xs transition hover:opacity-80" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}>Download</a>
              )}
            </div>
          ) : (
            <div className="flex flex-col items-center gap-4 py-8">
              <div className="flex h-16 w-16 items-center justify-center rounded-2xl" style={{ background: "var(--fg-elevated)" }}>
                <span className="text-2xl font-bold uppercase" style={{ color: "var(--fg-text-dim)" }}>{ext || "?"}</span>
              </div>
              <div className="text-center">
                <div className="text-sm font-medium" style={{ color: "var(--fg-text)" }}>{activeAttachment.original_name}</div>
                <div className="mt-1 text-xs" style={{ color: "var(--fg-text-dim)" }}>{humanSize(activeAttachment.size)} · {activeAttachment.mime_type}</div>
                <div className="mt-1 text-xs" style={{ color: "var(--fg-text-dim)" }}>Uploaded {new Date(activeAttachment.created_at).toLocaleString()}</div>
              </div>
              <a href={`/api/attachments/${activeAttachment.id}`} download={activeAttachment.original_name} className="rounded-lg border px-4 py-2 text-xs transition hover:opacity-80" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}>Download</a>
            </div>
          )}
        </div>
      </div>
    );
  }

  // ─── File browser view ───
  if (showBrowser && !artifact) {
    const totalFiles = artifacts.length + attachments.length + published.length;

    if (totalFiles === 0) {
      return (
        <div className="flex flex-1 items-center justify-center p-8">
          <div className="text-center">
            <div className="text-sm" style={{ color: "var(--fg-text-muted)" }}>
              No files yet
            </div>
            <div className="mt-2 text-xs" style={{ color: "var(--fg-text-dim)" }}>
              {`Ask ${askName}`} to write a document or attach a file
            </div>
            {canLinkPublished && !readOnly && (
              <div className="mt-3 flex justify-center">
                <LinkPublishedPicker linked={[]} onLinked={onPublishedChanged} threadId={threadId} />
              </div>
            )}
          </div>
        </div>
      );
    }

    return (
      <div className="flex flex-1 flex-col overflow-hidden">
        {/* Header */}
        <div
          className="border-b px-4 py-2"
          style={{ borderColor: "var(--fg-elevated-border)" }}
        >
          <div className="flex items-center gap-2">
            <span
              className="text-xs font-medium"
              style={{ color: "var(--fg-text-muted)" }}
            >
              Files
            </span>
            <span
              className="rounded px-1.5 py-0.5 text-[10px]"
              style={{
                background: "var(--fg-panel)",
                color: "var(--fg-text-dim)",
              }}
            >
              {totalFiles}
            </span>
            {canLinkPublished && !readOnly && (
              <span className="ml-auto">
                <LinkPublishedPicker linked={published.map((p) => p.shortCode)} onLinked={onPublishedChanged} threadId={threadId} />
              </span>
            )}
          </div>
        </div>
        <div className="flex-1 overflow-y-auto">
          {/* Artifacts */}
          {artifacts.length > 0 && (
            <FileBrowser
              artifacts={artifacts}
              onSelectFile={handleSelectFileFromBrowser}
              onDeleteFile={handleDeleteFile}
              focusPath={browsingFolder}
              readOnly={readOnly}
              agentName={agentName}
            />
          )}
          {/* Attachments section */}
          {attachments.length > 0 && (
            <div className={artifacts.length > 0 ? "border-t p-2" : "p-2"} style={artifacts.length > 0 ? { borderColor: "var(--fg-elevated-border)" } : {}}>
              <div className="mb-1 px-2 text-[10px] uppercase tracking-[0.18em]" style={{ color: "var(--fg-text-dim)" }}>Attachments</div>
              {attachments.map((att) => (
                <div key={att.id} className="group/att flex items-center rounded-lg transition hover:opacity-80" style={{ paddingLeft: "8px" }}>
                  <button className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left text-xs" onClick={() => { setActiveAttachmentId(att.id); setAttachmentTextContent(null); setActivePublishedCode(null); onSelectArtifact(null); }} style={{ color: "var(--fg-text)" }} type="button">
                    {IMAGE_MIMES.has(att.mime_type) ? (
                      <img src={`/api/attachments/${att.id}?thumb=1`} alt="" className="h-6 w-6 shrink-0 rounded object-cover" />
                    ) : (
                      <span className="shrink-0" style={{ color: "var(--fg-text-dim)" }}>{I.file}</span>
                    )}
                    <span className="truncate">{att.original_name}</span>
                    <span className="ml-auto shrink-0 text-[10px]" style={{ color: "var(--fg-text-dim)" }}>{humanSize(att.size)}</span>
                  </button>
                  {onDeleteAttachment && !readOnly && (
                    <button className="shrink-0 rounded p-1 opacity-0 transition-opacity hover:opacity-70 group-hover/att:opacity-100" onClick={() => { if (confirm(`Delete "${att.original_name}"?`)) onDeleteAttachment(att.id); }} style={{ color: "var(--fg-text-dim)" }} title="Delete attachment" type="button">{I.trash}</button>
                  )}
                </div>
              ))}
            </div>
          )}
          {/* Published bundles linked to this chat */}
          {published.length > 0 && (
            <div className={artifacts.length + attachments.length > 0 ? "border-t p-2" : "p-2"} style={artifacts.length + attachments.length > 0 ? { borderColor: "var(--fg-elevated-border)" } : {}}>
              <div className="mb-1 px-2 text-[10px] uppercase tracking-[0.18em]" style={{ color: "var(--fg-text-dim)" }}>Published</div>
              {published.map((p) => (
                <button
                  key={p.shortCode}
                  className="flex w-full min-w-0 items-center gap-2 rounded-lg px-4 py-1.5 text-left text-xs transition hover:opacity-80"
                  onClick={() => { setActivePublishedCode(p.shortCode); setActiveAttachmentId(null); setAttachmentTextContent(null); setBrowsingFolder(null); onSelectArtifact(null); }}
                  style={{ color: "var(--fg-text)" }}
                  title={`${p.title} (/artifacts/${p.shortCode})`}
                  type="button"
                >
                  <span className="shrink-0" style={{ color: "var(--fg-text-dim)" }}>{I.globe}</span>
                  <span className="truncate">{p.title}</span>
                  <span className="ml-auto shrink-0 text-[10px] uppercase tracking-wider" style={{ color: p.visibility === "public" ? "var(--fg-accent)" : "var(--fg-text-dim)" }}>
                    {p.visibility === "public" ? "public" : "team"}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  // ─── Diff view (when pending diff for current artifact) ───
  if (!readOnly && pendingDiff && artifact && pendingDiff.artifactId === artifact.id && onAcceptDiff && onCancelDiff) {
    return (
      <DiffView
        oldContent={pendingDiff.oldContent}
        newContent={pendingDiff.newContent}
        path={pendingDiff.path}
        onAccept={onAcceptDiff}
        onCancel={onCancelDiff}
      />
    );
  }

  if (!artifact) {
    // Shouldn't reach here if attachments exist (handled above), but just in case
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        <div className="text-center">
          <div className="text-sm" style={{ color: "var(--fg-text-muted)" }}>
            No files yet
          </div>
          <div className="mt-2 text-xs" style={{ color: "var(--fg-text-dim)" }}>
            {`Ask ${askName}`} to write a document or attach a file
          </div>
        </div>
      </div>
    );
  }

  // ─── Audio artifact: inline player + download (workspace files only) ───
  if (artifact.contentType === "audio" && artifact.id.startsWith("wsfile:")) {
    const rawUrl = `/api/threads/${threadId}/workspace-artifacts?raw=${encodeURIComponent(artifact.path)}`;
    return (
      <div className="flex flex-1 flex-col overflow-hidden">
        <div className="border-b px-4 py-2" style={{ borderColor: "var(--fg-elevated-border)" }}>
          <div className="flex items-center gap-1 text-xs" style={{ color: "var(--fg-text-muted)" }}>
            <button className="hover:underline" onClick={() => { onSelectArtifact(null); setBrowsingFolder(null); }} style={{ color: "var(--fg-text-muted)" }} type="button">Files</button>
            <span style={{ color: "var(--fg-text-dim)" }}>/</span>
            <span style={{ color: "var(--fg-text)" }}>{artifact.title}</span>
            <span className="ml-1 rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wider" style={{ background: "var(--fg-elevated)", color: "var(--fg-text-dim)" }}>audio</span>
          </div>
        </div>
        <div className="flex flex-1 flex-col items-center justify-center gap-6 p-8">
          <div className="text-sm" style={{ color: "var(--fg-text)" }}>{artifact.title}</div>
          {shouldRenderWorkspaceMedia(artifact.contentType, visible) && <audio className="w-full max-w-xl" controls preload="metadata" src={rawUrl} />}
          <a
            className="rounded-lg border px-4 py-2 text-xs transition hover:opacity-80"
            href={`${rawUrl}&download=1`}
            style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
          >
            Download {artifact.title}
          </a>
        </div>
      </div>
    );
  }

  // ─── Image artifact: inline image + download (workspace files only) ───
  if (artifact.contentType === "image" && artifact.id.startsWith("wsfile:")) {
    const rawUrl = `/api/threads/${threadId}/workspace-artifacts?raw=${encodeURIComponent(artifact.path)}`;
    return (
      <div className="flex flex-1 flex-col overflow-hidden">
        <div className="border-b px-4 py-2" style={{ borderColor: "var(--fg-elevated-border)" }}>
          <div className="flex items-center gap-1 text-xs" style={{ color: "var(--fg-text-muted)" }}>
            <button className="hover:underline" onClick={() => { onSelectArtifact(null); setBrowsingFolder(null); }} style={{ color: "var(--fg-text-muted)" }} type="button">Files</button>
            <span style={{ color: "var(--fg-text-dim)" }}>/</span>
            <span style={{ color: "var(--fg-text)" }}>{artifact.title}</span>
            <span className="ml-1 rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wider" style={{ background: "var(--fg-elevated)", color: "var(--fg-text-dim)" }}>image</span>
          </div>
        </div>
        <div className="flex flex-1 flex-col items-center justify-center gap-4 overflow-auto p-6">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {shouldRenderWorkspaceMedia(artifact.contentType, visible) && <img alt={artifact.title} className="max-h-[75vh] max-w-full rounded-lg border object-contain" src={rawUrl} style={{ borderColor: "var(--fg-elevated-border)" }} />}
          <a
            className="rounded-lg border px-4 py-2 text-xs transition hover:opacity-80"
            href={`${rawUrl}&download=1`}
            style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
          >
            Download {artifact.title}
          </a>
        </div>
      </div>
    );
  }

  // ─── Binary artifact: download link only (workspace files only) ───
  if (artifact.contentType === "binary" && artifact.id.startsWith("wsfile:")) {
    const rawUrl = `/api/threads/${threadId}/workspace-artifacts?raw=${encodeURIComponent(artifact.path)}`;
    return (
      <div className="flex flex-1 flex-col overflow-hidden">
        <div className="border-b px-4 py-2" style={{ borderColor: "var(--fg-elevated-border)" }}>
          <div className="flex items-center gap-1 text-xs" style={{ color: "var(--fg-text-muted)" }}>
            <button className="hover:underline" onClick={() => { onSelectArtifact(null); setBrowsingFolder(null); }} style={{ color: "var(--fg-text-muted)" }} type="button">Files</button>
            <span style={{ color: "var(--fg-text-dim)" }}>/</span>
            <span style={{ color: "var(--fg-text)" }}>{artifact.title}</span>
            <span className="ml-1 rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wider" style={{ background: "var(--fg-elevated)", color: "var(--fg-text-dim)" }}>binary</span>
          </div>
        </div>
        <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8">
          <div className="text-sm" style={{ color: "var(--fg-text)" }}>{artifact.title}</div>
          <div className="text-xs" style={{ color: "var(--fg-text-dim)" }}>Binary file preview isn&apos;t available in text view.</div>
          <a
            className="rounded-lg border px-4 py-2 text-xs transition hover:opacity-80"
            href={`${rawUrl}&download=1`}
            style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
          >
            Download {artifact.title}
          </a>
        </div>
      </div>
    );
  }

  const displayContent = editContent || artifact.content;
  const preview = applyFilters<ArtifactPreviewSpec>(
    "artifact:preview",
    {
      mode: resolveArtifactRenderMode(artifact),
      content: displayContent,
    },
    artifact,
  );
  const { fields: frontmatterFields, body: previewContent } =
    preview.mode === "markdown"
      ? parseFrontmatter(preview.content)
      : { fields: [], body: preview.content };
  const headings = preview.mode === "markdown" ? parseHeadings(previewContent) : [];
  const isViewingOldVersion =
    selectedVersion !== null &&
    selectedVersion < artifact.versions.length - 1;

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {/* Header: breadcrumbs + title */}
      <div
        className="border-b px-4 py-2"
        style={{ borderColor: "var(--fg-elevated-border)" }}
      >
        <div className="flex items-center gap-1 text-xs" style={{ color: "var(--fg-text-muted)" }}>
          <button
            className="hover:underline"
            onClick={() => { onSelectArtifact(null); setBrowsingFolder(null); }}
            style={{ color: "var(--fg-text-muted)" }}
            type="button"
          >
            Files
          </button>
          {artifacts.length > 1 && (
            <span className="rounded px-1 py-0.5 text-[10px]" style={{ background: "var(--fg-panel)", color: "var(--fg-text-dim)" }}>{artifacts.length}</span>
          )}
          {artifact.path.split("/").map((part, i, parts) => (
            <span key={i} className="flex items-center gap-1">
              <span style={{ color: "var(--fg-text-dim)" }}>/</span>
              {i === parts.length - 1 ? (
                <span style={{ color: "var(--fg-text)" }}>{part}</span>
              ) : (
                <button
                  className="hover:underline"
                  onClick={() => handleNavigateBreadcrumb(parts.slice(0, i + 1).join("/"))}
                  type="button"
                >
                  {part}
                </button>
              )}
            </span>
          ))}
          {skillArtifactId && (
            <span
              className="ml-1 rounded px-1.5 py-0.5 text-[10px] uppercase tracking-wider"
              style={{ background: "var(--fg-accent-badge-bg)", color: "var(--fg-accent-badge-text)" }}
            >
              skill
            </span>
          )}
        </div>
        {isViewingOldVersion && (
          <div className="mt-1 flex items-center gap-2">
            <span className="text-xs" style={{ color: "var(--fg-accent-subtle-text)" }}>
              Viewing {artifact.versions[selectedVersion!].label}
            </span>
            {!readOnly && (
              <button
                className="text-xs underline hover:opacity-70"
                onClick={handleRestoreVersion}
                style={{ color: "var(--fg-accent-subtle-text)" }}
                type="button"
              >
                Restore this version
              </button>
            )}
            <button
              className="text-xs underline hover:opacity-70"
              onClick={() => { setSelectedVersion(null); setEditContent(artifact.content); }}
              style={{ color: "var(--fg-text-muted)" }}
              type="button"
            >
              Back to current
            </button>
          </div>
        )}
      </div>

      {/* Toolbar */}
      <div
        className="flex items-center gap-1 border-b px-3 py-1.5"
        style={{ borderColor: "var(--fg-elevated-border)" }}
      >

        {/* Plugin toolbar items (start) */}
        {(() => {
          const items: PluginToolbarItem[] = applyFilters("artifact:toolbarStart", []);
          return items.map((item) => {
            const C = getComponent(item.component);
            if (!C) return null;
            return <C key={item.id} threadId={threadId} />;
          });
        })()}

        {/* Preview / Edit toggle */}
        <button
          className={`rounded px-2 py-1 text-xs transition ${mode === "preview" ? "font-medium" : ""}`}
          onClick={() => setMode("preview")}
          style={{
            color:
              mode === "preview"
                ? "var(--fg-text)"
                : "var(--fg-text-muted)",
            background:
              mode === "preview" ? "var(--fg-elevated)" : "transparent",
          }}
          type="button"
        >
          Preview
        </button>
        {!readOnly && (
          <button
            className={`rounded px-2 py-1 text-xs transition ${mode === "edit" ? "font-medium" : ""}`}
            disabled={isStreaming && mode !== "edit"}
            onClick={() => {
              if (mode === "edit") {
                setEditContent(artifact.content);
                setDirty(false);
                setMode("preview");
              } else {
                setMode("edit");
                setSelectedVersion(null);
                setEditContent(artifact.content);
                history.reset(artifact.content);
                setDirty(false);
              }
            }}
            style={{
              color:
                mode === "edit" ? "var(--fg-text)" : "var(--fg-text-muted)",
              background:
                mode === "edit" ? "var(--fg-elevated)" : "transparent",
              opacity: isStreaming && mode !== "edit" ? 0.5 : 1,
            }}
            type="button"
          >
            {mode === "edit" ? (dirty ? "Cancel" : "Done") : "Edit"}
          </button>
        )}

        {/* Rich / Code toggle (markdown artifacts in edit mode only) */}
        {mode === "edit" && !readOnly && preview.mode === "markdown" && (
          <span className="ml-1"><EditVariantToggle onChange={setEditVariant} value={editVariant} /></span>
        )}

        {/* Save button */}
        {mode === "edit" && dirty && !readOnly && (
          <button
            className="ml-1 rounded px-2.5 py-1 text-xs font-medium transition"
            onClick={handleSave}
            style={{
              background: "var(--fg-accent)",
              color: "var(--fg-accent-text)",
            }}
            type="button"
          >
            Save
          </button>
        )}
        {savedFlash && (
          <span
            className="ml-1 text-xs"
            style={{ color: "var(--fg-accent-subtle-text)" }}
          >
            Saved
          </span>
        )}
        {saveErrorFlash && (
          <span
            className="ml-1 text-xs"
            style={{ color: "var(--fg-error-text)" }}
          >
            Save failed
          </span>
        )}
        {skillSaveStatus === "saving" && (
          <span
            className="ml-1 text-xs"
            style={{ color: "var(--fg-text-muted)" }}
          >
            Publishing...
          </span>
        )}
        {skillSaveStatus === "saved" && (
          <span
            className="ml-1 text-xs"
            style={{ color: "var(--fg-accent-subtle-text)" }}
          >
            Published
          </span>
        )}
        {skillSaveStatus === "error" && (
          <span
            className="ml-1 text-xs"
            style={{ color: "var(--fg-error-text)" }}
          >
            Publish failed
          </span>
        )}

        <div
          className="mx-1 h-4 w-px"
          style={{ background: "var(--fg-elevated-border)" }}
        />

        {/* Copy dropdown */}
        <div className="relative">
          <button
            className="flex items-center gap-1 rounded px-2 py-1 text-xs transition hover:opacity-70"
            onClick={(e) => {
              e.stopPropagation();
              setShowCopyMenu(!showCopyMenu);
            }}
            style={{ color: "var(--fg-text-muted)" }}
            type="button"
          >
            {I.copy}
            <span>Copy</span>
            {I.chevDown}
          </button>
          {showCopyMenu && (
            <div
              className="absolute left-0 top-full z-30 mt-1 w-44 rounded-lg border py-1 shadow-lg"
              style={{
                background: "var(--fg-panel)",
                borderColor: "var(--fg-panel-border)",
              }}
            >
              <button
                className="flex w-full items-center gap-2 px-3 py-1.5 text-xs hover:opacity-70"
                onClick={() => handleCopy("markdown")}
                style={{
                  color:
                    copied === "markdown"
                      ? "var(--fg-accent)"
                      : "var(--fg-text-secondary)",
                }}
                type="button"
              >
                {copied === "markdown" ? I.check : I.copy} Copy Markdown
              </button>
              <button
                className="flex w-full items-center gap-2 px-3 py-1.5 text-xs hover:opacity-70"
                onClick={() => handleCopy("wpblocks")}
                style={{
                  color:
                    copied === "wpblocks"
                      ? "var(--fg-accent)"
                      : "var(--fg-text-secondary)",
                }}
                type="button"
              >
                {copied === "wpblocks" ? I.check : I.copy} Copy WP Blocks
              </button>
              <button
                className="flex w-full items-center gap-2 px-3 py-1.5 text-xs hover:opacity-70"
                onClick={() => handleCopy("richtext")}
                style={{
                  color:
                    copied === "richtext"
                      ? "var(--fg-accent)"
                      : "var(--fg-text-secondary)",
                }}
                type="button"
              >
                {copied === "richtext" ? I.check : I.copy} Copy Rich Text
              </button>
            </div>
          )}
        </div>

        {publishFlash && (
          <span className="ml-1 text-xs" style={{ color: "var(--fg-accent-subtle-text)" }}>{publishFlash}</span>
        )}

        {/* TOC */}
        {headings.length > 0 && (
          <div className="relative">
            <button
              className="flex items-center gap-1 rounded px-2 py-1 text-xs transition hover:opacity-70"
              onClick={(e) => {
                e.stopPropagation();
                setShowToc(!showToc);
              }}
              style={{ color: "var(--fg-text-muted)" }}
              title="Table of contents"
              type="button"
            >
              {I.toc}
            </button>
            {showToc && (
              <div
                className="absolute left-0 top-full z-30 mt-1 max-h-64 w-56 overflow-y-auto rounded-lg border py-1 shadow-lg"
                style={{
                  background: "var(--fg-panel)",
                  borderColor: "var(--fg-panel-border)",
                }}
              >
                {headings.map((h, i) => (
                  <button
                    className="block w-full truncate px-3 py-1.5 text-left text-xs hover:opacity-70"
                    key={i}
                    onClick={() => jumpToHeading(h.line)}
                    style={{
                      color: "var(--fg-text-secondary)",
                      paddingLeft: `${(h.level - 1) * 12 + 12}px`,
                      fontWeight: h.level <= 2 ? 600 : 400,
                    }}
                    type="button"
                  >
                    {h.text}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* More actions (…): Print, Publish, Delete */}
        <div className="relative">
          <button
            className="flex items-center rounded px-2 py-1 text-xs transition hover:opacity-70"
            onClick={(e) => {
              e.stopPropagation();
              setShowMoreMenu(!showMoreMenu);
            }}
            style={{ color: "var(--fg-text-muted)" }}
            title="More actions"
            type="button"
          >
            {I.ellipsis}
          </button>
          {showMoreMenu && (
            <div
              className="absolute right-0 top-full z-30 mt-1 w-60 rounded-lg border py-1 shadow-lg"
              style={{
                background: "var(--fg-panel)",
                borderColor: "var(--fg-panel-border)",
              }}
            >
              {mode === "preview" && (
                <button
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs hover:opacity-70"
                  onClick={() => {
                    setShowMoreMenu(false);
                    handleDownloadPdf();
                  }}
                  style={{ color: "var(--fg-text-secondary)" }}
                  title="Opens your browser's print dialog — choose “Save as PDF” to download"
                  type="button"
                >
                  <span className="shrink-0">{I.printer}</span> Print
                </button>
              )}
              {!readOnly && allowPublish && publishedRow === null && (
                <button
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs hover:opacity-70"
                  disabled={publishing}
                  onClick={() => {
                    setShowMoreMenu(false);
                    handlePublish("private");
                  }}
                  style={{ color: "var(--fg-text-secondary)" }}
                  title="Creates a private shareable link — toggle it public afterwards"
                  type="button"
                >
                  <span className="shrink-0">{I.globe}</span> {publishing ? "Publishing…" : `Publish in ${branding.appName}`}
                </button>
              )}
              {publishedRow && (
                <>
                  <a
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs hover:opacity-70"
                    href={publishedRow.url}
                    rel="noopener noreferrer"
                    style={{ color: "var(--fg-text-secondary)" }}
                    target="_blank"
                    title={`Published (${publishedRow.visibility}) — open`}
                  >
                    <span className="shrink-0">{I.globe}</span> Published: /artifacts/{publishedRow.shortCode}
                  </a>
                  {!readOnly && canManagePublishedRow && (
                    <button
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs hover:opacity-70"
                      disabled={publishing}
                      onClick={() => {
                        setShowMoreMenu(false);
                        handleTogglePublishedVisibility();
                      }}
                      style={{ color: "var(--fg-text-secondary)" }}
                      title="Toggle whether the published link is public or private"
                      type="button"
                    >
                      <span className="shrink-0">{I.eye}</span> Make {publishedRow.visibility === "public" ? "private" : "public"}
                    </button>
                  )}
                  {!readOnly && canManagePublishedRow && (
                    <button
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs hover:opacity-70"
                      disabled={publishing}
                      onClick={() => {
                        setShowMoreMenu(false);
                        handleRepublish();
                      }}
                      style={{ color: "var(--fg-text-secondary)" }}
                      title="Re-snapshot the latest content into the published URL"
                      type="button"
                    >
                      <span className="shrink-0">{I.copy}</span> Re-publish latest content
                    </button>
                  )}
                </>
              )}
              {!readOnly && (
                <button
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs hover:opacity-70"
                  onClick={() => {
                    setShowMoreMenu(false);
                    handleDeleteFile(artifact);
                  }}
                  style={{ color: "var(--fg-error-text)" }}
                  type="button"
                >
                  <span className="shrink-0">{I.trash}</span> Delete File
                </button>
              )}
            </div>
          )}
        </div>

        {artifact.versions.length > 0 && (
          <div className="relative ml-auto">
            <button
              className="flex items-center gap-1 rounded px-2 py-1 text-xs transition hover:opacity-70"
              onClick={(e) => {
                if (artifact.versions.length > 1) {
                  e.stopPropagation();
                  setShowVersions(!showVersions);
                }
              }}
              style={{ color: "var(--fg-text-muted)", cursor: artifact.versions.length > 1 ? "pointer" : "default" }}
              title={artifact.versions.length > 1 ? "View version history" : "Current version"}
              type="button"
            >
              {selectedVersion !== null
                ? artifact.versions[selectedVersion].label
                : artifact.versions[artifact.versions.length - 1].label}
              {artifact.versions.length > 1 && I.chevDown}
            </button>
            {showVersions && (
              <div
                className="absolute right-0 top-full z-30 mt-1 max-h-48 w-48 overflow-y-auto rounded-lg border py-1 shadow-lg"
                style={{
                  background: "var(--fg-panel)",
                  borderColor: "var(--fg-panel-border)",
                }}
              >
                {artifact.versions.map((v, i) => (
                  <button
                    className="flex w-full items-center justify-between px-3 py-1.5 text-xs hover:opacity-70"
                    key={i}
                    onClick={() => handleVersionSelect(i)}
                    style={{
                      color:
                        selectedVersion === i ||
                        (selectedVersion === null &&
                          i === artifact.versions.length - 1)
                          ? "var(--fg-text)"
                          : "var(--fg-text-secondary)",
                      fontWeight:
                        selectedVersion === i ||
                        (selectedVersion === null &&
                          i === artifact.versions.length - 1)
                          ? 600
                          : 400,
                      fontStyle: v.source === "user" ? "italic" : "normal",
                    }}
                    type="button"
                  >
                    <span>{v.label}</span>
                    <span style={{ color: "var(--fg-text-dim)" }}>
                      {new Date(v.createdAt).toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {onToggleFullscreen && !isFullscreen && (
          <button
            aria-label="Full screen"
            aria-pressed={false}
            className={`${artifact.versions.length > 0 ? "" : "ml-auto "}flex items-center gap-1 rounded px-2 py-1 text-xs transition hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--fg-accent)]`}
            onClick={onToggleFullscreen}
            style={{ color: "var(--fg-text-muted)" }}
            title="Full screen"
            type="button"
          >
            <WorkspaceFullscreenIcon active={false} />
            <span className="hidden sm:inline">Full screen</span>
          </button>
        )}
      </div>

      {/* Content */}
      {mode === "preview" ? (
        preview.mode === "html" ? (
          <iframe
            className="flex-1 border-0"
            sandbox="allow-scripts allow-popups"
            srcDoc={preview.content}
            style={{ background: "#fff" }}
            title={artifact.title}
          />
        ) : preview.mode === "plain-text" ? (
          <div className="flex-1 overflow-y-auto p-4" ref={previewRef} style={{ fontFamily: "var(--fg-editor-font)", fontSize: "var(--fg-editor-font-size)" }}>
            <pre className="whitespace-pre-wrap text-sm leading-7" style={{ color: "var(--fg-text)", fontFamily: "inherit" }}>
              {preview.content}
            </pre>
          </div>
        ) : (
          <div className="flex-1 overflow-y-auto p-4" ref={previewRef} style={{ fontFamily: "var(--fg-editor-font)", fontSize: "var(--fg-editor-font-size)" }}>
            <ContentBrief fields={frontmatterFields} />
            <div className="prose-sm max-w-none">
              <MarkdownContent content={previewContent} />
            </div>
          </div>
        )
      ) : preview.mode === "markdown" && editVariant === "rich" && !readOnly && !isStreaming ? (
        <MarkdownEditorBody
          onChange={(md) => handleEditChange(md)}
          onSave={handleSave}
          value={editContent}
          variant="rich"
        />
      ) : (
        <textarea
          className="flex-1 resize-none bg-transparent p-4 leading-7 outline-none"
          disabled={isStreaming || readOnly}
          onChange={(e) => handleEditChange(e.target.value)}
          onKeyDown={handleKeyDown}
          ref={editorRef}
          style={{
            color: "var(--fg-text)",
            opacity: isStreaming || readOnly ? 0.5 : 1,
            fontFamily: "var(--fg-editor-font)",
            fontSize: "var(--fg-editor-font-size)",
          }}
          value={editContent}
        />
      )}
    </div>
  );
}
