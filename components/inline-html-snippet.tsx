"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  INLINE_HTML_DEFAULT_HEIGHT,
  INLINE_HTML_EXPANDED_HEIGHT,
  INLINE_HTML_MAX_BYTES,
  buildSandboxedInlineHtmlDoc,
  clampInlineHtmlHeight,
  sanitizeInlineHtmlSnippet,
} from "@/lib/inline-html-snippet";
import type { ResolvedWorkspaceHtmlSnippetRef } from "@/lib/workspace-file-links";

function subscribeTheme(onChange: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });
  return () => observer.disconnect();
}

function getIsDarkTheme(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.getAttribute("data-theme") === "dark";
}

function useIsDarkTheme(): boolean {
  return useSyncExternalStore(subscribeTheme, getIsDarkTheme, () => false);
}

type InlineHtmlSnippetProps = {
  html: string;
  title?: string;
  initialHeight?: number;
  workspaceFile?: {
    relPath: string;
    filename: string;
    downloadUrl: string;
  };
  onOpenFile?: (relPath: string) => void;
};

/**
 * Render an untrusted HTML/SVG snippet inside a strictly zero-JS sandboxed iframe
 * (`sandbox=""` + strict CSP `default-src 'none'`).
 */
export function InlineHtmlSnippet({
  html,
  title,
  initialHeight,
  workspaceFile,
  onOpenFile,
}: InlineHtmlSnippetProps) {
  const dark = useIsDarkTheme();
  const baseHeight = clampInlineHtmlHeight(initialHeight ?? INLINE_HTML_DEFAULT_HEIGHT);
  const expandedHeight = Math.max(INLINE_HTML_EXPANDED_HEIGHT, baseHeight + 180);
  const [expanded, setExpanded] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);

  const sanitized = useMemo(() => sanitizeInlineHtmlSnippet(html), [html]);
  const label = title?.trim() || workspaceFile?.filename || "HTML · no JS";
  const showBadge = Boolean(title?.trim() || workspaceFile?.filename);
  const srcDoc = useMemo(
    () => buildSandboxedInlineHtmlDoc(sanitized, { dark, title: label }),
    [sanitized, dark, label],
  );

  const frameHeight = expanded ? expandedHeight : baseHeight;

  function handleCopy() {
    navigator.clipboard.writeText(html).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div
      className="my-3 overflow-hidden rounded-xl border"
      data-inline-html-snippet="1"
      data-workspace-html-file={workspaceFile?.relPath}
      style={{
        borderColor: "var(--fg-elevated-border)",
        background: "var(--fg-tool-bg)",
      }}
    >
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5"
        style={{
          borderColor: "var(--fg-elevated-border)",
          background: "var(--fg-elevated)",
        }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="truncate text-xs font-medium"
            style={{ color: "var(--fg-text)" }}
            title={workspaceFile?.relPath || label}
          >
            {label}
          </span>
          {showBadge && (
            <span
              className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider"
              style={{
                background: "var(--fg-panel)",
                color: "var(--fg-text-dim)",
                border: "1px solid var(--fg-elevated-border)",
              }}
            >
              HTML · no JS
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          <button
            className="rounded px-2 py-0.5 text-[11px] font-medium transition hover:opacity-80"
            onClick={() => setShowSource((v) => !v)}
            style={{ color: "var(--fg-text-secondary)" }}
            title={showSource ? "Show preview" : "View HTML source"}
            type="button"
          >
            {showSource ? "Preview" : "View source"}
          </button>

          {showSource && (
            <button
              className="rounded px-2 py-0.5 text-[11px] font-medium transition hover:opacity-80"
              onClick={handleCopy}
              style={{ color: "var(--fg-text-secondary)" }}
              title={copied ? "Copied!" : "Copy HTML source"}
              type="button"
            >
              {copied ? "Copied" : "Copy"}
            </button>
          )}

          {!showSource && (
            <button
              className="rounded px-2 py-0.5 text-[11px] font-medium transition hover:opacity-80"
              onClick={() => setExpanded((v) => !v)}
              style={{ color: "var(--fg-text-secondary)" }}
              title={expanded ? "Collapse preview height" : "Expand preview height"}
              type="button"
            >
              {expanded ? "Collapse" : "Expand"}
            </button>
          )}

          {workspaceFile && onOpenFile && (
            <button
              className="rounded px-2 py-0.5 text-[11px] font-medium transition hover:opacity-80"
              data-workspace-html-open={workspaceFile.relPath}
              onClick={() => onOpenFile(workspaceFile.relPath)}
              style={{ color: "var(--fg-accent-subtle-text)" }}
              title={`Open ${workspaceFile.relPath} in Files`}
              type="button"
            >
              Open in Files
            </button>
          )}

          {workspaceFile && (
            <a
              aria-label={`Download ${workspaceFile.filename}`}
              className="inline-flex h-6 w-6 items-center justify-center rounded transition hover:opacity-80"
              data-workspace-html-download={workspaceFile.relPath}
              download={workspaceFile.filename}
              href={workspaceFile.downloadUrl}
              style={{ color: "var(--fg-text-muted)" }}
              title={`Download ${workspaceFile.filename}`}
            >
              <svg aria-hidden="true" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24">
                <path d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </a>
          )}
        </div>
      </div>

      {showSource ? (
        <pre
          className="overflow-auto p-3 text-[12.5px] font-mono leading-5"
          style={{
            maxHeight: `${Math.max(frameHeight, 360)}px`,
            color: "var(--fg-text-secondary)",
            background: "var(--fg-tool-bg)",
          }}
        >
          <code>{html}</code>
        </pre>
      ) : (
        <div
          className="relative w-full resize-y overflow-hidden"
          style={{
            height: `${frameHeight}px`,
            minHeight: "120px",
            maxHeight: "960px",
            background: dark ? "#18130F" : "#FFFFFF",
          }}
        >
          <iframe
            className="block h-full w-full border-0"
            referrerPolicy="no-referrer"
            sandbox=""
            srcDoc={srcDoc}
            title={label}
          />
        </div>
      )}
    </div>
  );
}

type FetchState = {
  url: string;
  html: string | null;
  error: string | null;
};

type InlineHtmlSnippetFileProps = {
  file: ResolvedWorkspaceHtmlSnippetRef;
  caption?: string;
  onOpenFile?: (relPath: string) => void;
};

/**
 * Fetch a workspace `.html`/`.htm` file via `?read=1` with a strict 128 KB client
 * size cap and render it in `<InlineHtmlSnippet />`.
 */
export function InlineHtmlSnippetFile({
  file,
  caption,
  onOpenFile,
}: InlineHtmlSnippetFileProps) {
  const [state, setState] = useState<FetchState>({
    url: "",
    html: null,
    error: null,
  });

  useEffect(() => {
    const controller = new AbortController();
    const url = file.readUrl;

    fetch(url, { signal: controller.signal, credentials: "same-origin" })
      .then(async (res) => {
        if (!res.ok) {
          let message = `Could not load ${file.filename} (HTTP ${res.status})`;
          try {
            const payload = (await res.json()) as { error?: string };
            if (payload.error) message = payload.error;
          } catch {
            // Non-JSON error body
          }
          throw new Error(message);
        }
        const data = (await res.json()) as {
          content?: unknown;
          truncated?: boolean;
        };
        if (typeof data.content !== "string") {
          throw new Error(`Invalid response reading ${file.filename}`);
        }
        const byteLength = new TextEncoder().encode(data.content).length;
        if (data.truncated || byteLength > INLINE_HTML_MAX_BYTES) {
          throw new Error(
            `${file.filename} exceeds the ${Math.round(INLINE_HTML_MAX_BYTES / 1024)} KB inline preview limit.`,
          );
        }
        setState({ url, html: data.content, error: null });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const msg = err instanceof Error ? err.message : `Failed to load ${file.filename}`;
        setState({ url, html: null, error: msg });
      });

    return () => controller.abort();
  }, [file.readUrl, file.filename]);

  const loading = state.url !== file.readUrl;
  const label = caption?.trim() || file.filename;

  if (loading) {
    return (
      <div
        className="my-3 flex items-center justify-between gap-2 rounded-xl border px-3.5 py-3 text-xs"
        data-inline-html-loading={file.relPath}
        style={{
          borderColor: "var(--fg-elevated-border)",
          background: "var(--fg-tool-bg)",
          color: "var(--fg-text-muted)",
        }}
      >
        <span>Loading HTML snippet: {label}…</span>
        {onOpenFile && (
          <button
            className="shrink-0 underline underline-offset-2 transition hover:opacity-80"
            onClick={() => onOpenFile(file.relPath)}
            style={{ color: "var(--fg-accent-subtle-text)" }}
            type="button"
          >
            Open in Files
          </button>
        )}
      </div>
    );
  }

  if (state.error !== null || state.html === null) {
    return (
      <div
        className="my-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-xs"
        data-inline-html-error={file.relPath}
        style={{
          borderColor: "var(--fg-elevated-border)",
          background: "var(--fg-tool-bg)",
          color: "var(--fg-text-secondary)",
        }}
      >
        <div className="min-w-0">
          <div className="font-medium" style={{ color: "var(--fg-text)" }}>{label}</div>
          <div style={{ color: "var(--fg-text-muted)" }}>{state.error || "Unable to render HTML snippet."}</div>
        </div>
        <div className="flex items-center gap-2">
          {onOpenFile && (
            <button
              className="rounded border px-2 py-1 text-[11px] font-medium transition hover:opacity-80"
              onClick={() => onOpenFile(file.relPath)}
              style={{
                borderColor: "var(--fg-elevated-border)",
                color: "var(--fg-accent-subtle-text)",
              }}
              type="button"
            >
              Open in Files
            </button>
          )}
          <a
            className="rounded border px-2 py-1 text-[11px] font-medium transition hover:opacity-80"
            download={file.filename}
            href={file.downloadUrl}
            style={{
              borderColor: "var(--fg-elevated-border)",
              color: "var(--fg-text-secondary)",
            }}
          >
            Download
          </a>
        </div>
      </div>
    );
  }

  return (
    <InlineHtmlSnippet
      html={state.html}
      onOpenFile={onOpenFile}
      title={caption?.trim() || file.filename}
      workspaceFile={file}
    />
  );
}
