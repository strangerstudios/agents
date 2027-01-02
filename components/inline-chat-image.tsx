"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ResolvedWorkspaceImageRef } from "@/lib/workspace-file-links";

type InlineChatImageProps = {
  src: string;
  alt?: string;
  workspaceFile?: ResolvedWorkspaceImageRef;
  onOpenFile?: (relPath: string) => void;
};

/**
 * Inline image card for chat markdown: workspace-jailed images (with Open-in-Files
 * and Download actions) and external http(s) images, with click-to-expand lightbox
 * and a clean load-error fallback.
 */
export function InlineChatImage({
  src,
  alt,
  workspaceFile,
  onOpenFile,
}: InlineChatImageProps) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const skipFocusRestoreRef = useRef(false);

  const failed = failedSrc === src;
  const caption = alt?.trim() || "";
  const label = caption || workspaceFile?.filename || "Image";

  useEffect(() => {
    if (!lightboxOpen) return;
    skipFocusRestoreRef.current = false;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeButtonRef.current?.focus();

    function onKeyDown(ev: KeyboardEvent) {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        setLightboxOpen(false);
      }
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      document.body.style.overflow = prevOverflow;
      const skipRestore = skipFocusRestoreRef.current;
      skipFocusRestoreRef.current = false;
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (!skipRestore && prev && prev.isConnected) {
        prev.focus();
      }
    };
  }, [lightboxOpen]);

  if (failed) {
    return (
      <div
        className="my-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-xs"
        data-inline-image-error={workspaceFile?.relPath || src}
        style={{
          borderColor: "var(--fg-elevated-border)",
          background: "var(--fg-tool-bg)",
          color: "var(--fg-text-secondary)",
        }}
      >
        <div className="min-w-0">
          <div className="font-medium" style={{ color: "var(--fg-text)" }}>
            Could not load image{label ? `: ${label}` : ""}
          </div>
          <div className="truncate" style={{ color: "var(--fg-text-muted)" }}>
            {workspaceFile ? workspaceFile.relPath : src}
          </div>
        </div>
        {workspaceFile && (
          <div className="flex items-center gap-2">
            {onOpenFile && (
              <button
                className="rounded border px-2 py-1 text-[11px] font-medium transition hover:opacity-80"
                data-workspace-image-open={workspaceFile.relPath}
                onClick={() => onOpenFile(workspaceFile.relPath)}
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
              data-workspace-image-download={workspaceFile.relPath}
              download={workspaceFile.filename}
              href={workspaceFile.downloadUrl}
              style={{
                borderColor: "var(--fg-elevated-border)",
                color: "var(--fg-text-secondary)",
              }}
            >
              Download
            </a>
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      <figure
        className="my-3 inline-flex max-w-full flex-col overflow-hidden rounded-xl border"
        data-inline-chat-image={workspaceFile ? "workspace" : "external"}
        data-workspace-image-path={workspaceFile?.relPath}
        style={{
          borderColor: "var(--fg-elevated-border)",
          background: "var(--fg-tool-bg)",
        }}
      >
        <button
          aria-label={`Expand ${label}`}
          className="group relative block max-w-full cursor-zoom-in overflow-hidden p-1.5 text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--fg-accent)]"
          onClick={() => setLightboxOpen(true)}
          type="button"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            alt={label}
            className="block max-h-[460px] w-auto max-w-full rounded-lg object-contain"
            loading="lazy"
            onError={() => setFailedSrc(src)}
            referrerPolicy="no-referrer"
            src={src}
          />
        </button>

        {(caption || workspaceFile) && (
          <figcaption
            className="flex flex-wrap items-center justify-between gap-2 border-t px-3 py-1.5 text-xs"
            style={{
              borderColor: "var(--fg-elevated-border)",
              background: "var(--fg-elevated)",
            }}
          >
            <span
              className="min-w-0 truncate"
              style={{ color: caption ? "var(--fg-text-secondary)" : "var(--fg-text-muted)" }}
              title={workspaceFile?.relPath || caption}
            >
              {caption || workspaceFile?.filename}
            </span>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                className="rounded px-1.5 py-0.5 text-[11px] font-medium transition hover:opacity-80"
                onClick={() => setLightboxOpen(true)}
                style={{ color: "var(--fg-text-muted)" }}
                title="Expand image"
                type="button"
              >
                Expand
              </button>

              {workspaceFile && onOpenFile && (
                <button
                  className="rounded px-1.5 py-0.5 text-[11px] font-medium transition hover:opacity-80"
                  data-workspace-image-open={workspaceFile.relPath}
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
                  data-workspace-image-download={workspaceFile.relPath}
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
          </figcaption>
        )}
      </figure>

      {lightboxOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            aria-label={label}
            aria-modal="true"
            className="fixed inset-0 z-[70] flex flex-col items-center justify-center p-4 backdrop-blur-sm"
            data-inline-image-lightbox="1"
            onMouseDown={(ev) => {
              if (ev.target === ev.currentTarget) setLightboxOpen(false);
            }}
            role="dialog"
            style={{ background: "rgba(0, 0, 0, 0.82)" }}
          >
            <div className="relative flex max-h-[92vh] max-w-[94vw] flex-col items-center gap-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                alt={label}
                className="max-h-[82vh] max-w-[92vw] rounded-lg object-contain shadow-2xl"
                referrerPolicy="no-referrer"
                src={src}
              />

              <div
                className="flex flex-wrap items-center justify-center gap-3 rounded-xl border px-3.5 py-2 text-xs shadow-lg"
                style={{
                  borderColor: "var(--fg-elevated-border)",
                  background: "var(--fg-panel)",
                  color: "var(--fg-text)",
                }}
              >
                <span className="max-w-[50vw] truncate font-medium" title={workspaceFile?.relPath || label}>
                  {label}
                </span>

                {workspaceFile && onOpenFile && (
                  <button
                    className="rounded border px-2 py-1 text-[11px] font-medium transition hover:opacity-80"
                    onClick={() => {
                      skipFocusRestoreRef.current = true;
                      setLightboxOpen(false);
                      onOpenFile(workspaceFile.relPath);
                    }}
                    style={{
                      borderColor: "var(--fg-elevated-border)",
                      color: "var(--fg-accent-subtle-text)",
                    }}
                    type="button"
                  >
                    Open in Files
                  </button>
                )}

                {workspaceFile && (
                  <a
                    className="rounded border px-2 py-1 text-[11px] font-medium transition hover:opacity-80"
                    download={workspaceFile.filename}
                    href={workspaceFile.downloadUrl}
                    style={{
                      borderColor: "var(--fg-elevated-border)",
                      color: "var(--fg-text-secondary)",
                    }}
                  >
                    Download
                  </a>
                )}

                <button
                  aria-label="Close image preview"
                  className="rounded border px-2 py-1 text-[11px] font-medium transition hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fg-accent)]"
                  onClick={() => setLightboxOpen(false)}
                  ref={closeButtonRef}
                  style={{
                    borderColor: "var(--fg-elevated-border)",
                    color: "var(--fg-text-secondary)",
                  }}
                  type="button"
                >
                  Close
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
