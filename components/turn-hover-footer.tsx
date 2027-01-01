"use client";

import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icons } from "./nav/icons";
import {
  cleanReplyTextForCopy,
  copyTextToClipboard,
  formatTurnMetadataParts,
  formatTurnTokenDetail,
  type TurnMetadata,
} from "@/lib/turn-metadata";

export type TurnHoverFooterProps = {
  /** Raw reply text to copy; `<!-- spoken: ... -->` markers are stripped automatically. */
  copyText?: string | null;
  /** Optional real turn metadata rendered in a quiet dot-separated strip beside Copy. */
  metadata?: TurnMetadata | null;
  /** Whether to display USD dollar cost in turn metadata (admin-only; defaults to false). */
  showCost?: boolean;
  /** Keep the footer visible without hover (e.g., admin debug mode). */
  alwaysVisible?: boolean;
  /** Optional extra action buttons placed beside Copy (e.g., Retry in built-in chat). */
  actions?: ReactNode;
  /** Optional replacement right-side slot for admin debug telemetry. */
  debugContent?: ReactNode;
  /** Optional message identifier for data attributes and testing. */
  messageId?: string;
};

const COPIED_RESET_MS = 1500;

export function TurnHoverFooter({
  copyText,
  metadata,
  showCost = false,
  alwaysVisible = false,
  actions,
  debugContent,
  messageId,
}: TurnHoverFooterProps) {
  const [copied, setCopied] = useState(false);
  const mountedRef = useRef(true);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    };
  }, []);

  const cleanedCopyText = useMemo(
    () => (copyText ? cleanReplyTextForCopy(copyText) : ""),
    [copyText],
  );
  const metadataParts = useMemo(
    () => formatTurnMetadataParts(metadata, { showCost }),
    [metadata, showCost],
  );
  const tokenDetail = useMemo(() => formatTurnTokenDetail(metadata), [metadata]);

  const hasCopy = cleanedCopyText.length > 0;
  const hasMetadata = !debugContent && metadataParts.length > 0;

  if (!hasCopy && !actions && !hasMetadata && !debugContent) {
    return null;
  }

  function handleCopy() {
    if (!cleanedCopyText) return;
    void copyTextToClipboard(cleanedCopyText).then((ok) => {
      if (!ok || !mountedRef.current) return;
      setCopied(true);
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
      resetTimerRef.current = setTimeout(() => {
        if (!mountedRef.current) return;
        setCopied(false);
        resetTimerRef.current = null;
      }, COPIED_RESET_MS);
    });
  }

  const visibilityClass = alwaysVisible || copied
    ? "opacity-100"
    : "opacity-0 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100";

  return (
    <div
      className={`mt-1.5 flex min-h-[24px] flex-wrap items-center gap-x-2 gap-y-1 transition-opacity duration-150 ${visibilityClass}`}
      data-turn-footer={messageId || "true"}
    >
      <div className="flex items-center gap-1">
        {hasCopy && (
          <button
            aria-label={copied ? "Copied reply" : "Copy reply"}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium transition hover:bg-[var(--fg-elevated)] hover:text-[var(--fg-text)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fg-accent)]"
            data-turn-copy={messageId || "true"}
            onClick={handleCopy}
            style={{ color: copied ? "var(--fg-accent)" : "var(--fg-text-muted)" }}
            title={copied ? "Copied!" : "Copy reply"}
            type="button"
          >
            {copied ? Icons.check : Icons.copy}
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
        )}
        {hasCopy && (
          <span aria-live="polite" className="sr-only" role="status">
            {copied ? "Reply copied to clipboard" : ""}
          </span>
        )}
        {actions}
      </div>
      {debugContent ? (
        debugContent
      ) : hasMetadata ? (
        <span
          className="ml-auto flex min-w-0 flex-wrap items-center gap-x-1.5 text-[11px] tabular-nums"
          data-turn-meta={messageId || "true"}
          style={{ color: "var(--fg-text-dim)" }}
          title={tokenDetail}
        >
          {metadataParts.map((part, idx) => (
            <Fragment key={`${idx}-${part}`}>
              {idx > 0 && <span aria-hidden="true" className="opacity-60">·</span>}
              <span className="truncate">{part}</span>
            </Fragment>
          ))}
        </span>
      ) : null}
    </div>
  );
}
