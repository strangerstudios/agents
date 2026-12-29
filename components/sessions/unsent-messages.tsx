"use client";

import { useEffect, useState } from "react";
import { discardUnsent, subscribeUnsent, unsentFor, type UnsentRow } from "@/lib/unsent-messages";
import { formatCount } from "@/lib/sessions/limits.js";

// fetch()'s own errors (Chrome, Firefox, Safari): the request may still have reached the server.
const NETWORK_ERROR = /^(Failed to fetch|NetworkError|Load failed)/;

/**
 * Messages from this composer that didn't get through (or whose send a reload cut off), each with
 * Restore, Copy and Discard. A failed send only lands here when it couldn't go straight back into an
 * empty composer, so nothing typed is ever dropped.
 */
export function UnsentMessages({ draftKey, onRestore }: { draftKey: string; onRestore: (text: string) => void }) {
  const [rows, setRows] = useState<UnsentRow[]>([]);
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    const load = () => setRows(unsentFor(draftKey));
    load();
    return subscribeUnsent(load);
  }, [draftKey]);
  const shown = rows.filter((r) => !r.sending);
  if (!shown.length) return null;
  const btn = "shrink-0 rounded px-2 py-0.5 text-xs font-medium transition hover:opacity-80";
  return (
    <div className="mb-2 flex flex-col gap-1.5" data-testid="unsent-messages">
      {shown.map((r) => {
        const preview = r.text.replace(/\s+/g, " ").trim();
        return (
          <div className="rounded-lg border px-3 py-2 text-xs" key={r.id} role="alert" style={{ borderColor: "var(--fg-error-text)", background: "var(--fg-elevated)" }}>
            <div className="font-medium" style={{ color: "var(--fg-error-text, #ef4444)" }}>
              {r.error && !NETWORK_ERROR.test(r.error) ? `Not sent: ${r.error}` : "Couldn't confirm this message was sent (the connection dropped or the page reloaded first). Check the chat before sending it again."}
            </div>
            <div className="mt-1 flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate" style={{ color: "var(--fg-text-muted)" }} title={preview.slice(0, 400)}>
                {preview.slice(0, 140)} <span className="tabular-nums">({formatCount(r.text.length)} characters)</span>
              </span>
              <button className={btn} onClick={() => { onRestore(r.text); discardUnsent(r.id); }} style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }} type="button">Restore</button>
              <button
                className={`${btn} border`}
                onClick={() => {
                  void navigator.clipboard?.writeText(r.text).then(() => { setCopied(r.id); setTimeout(() => setCopied((c) => (c === r.id ? null : c)), 1500); }, () => {});
                }}
                style={{ borderColor: "var(--fg-panel-border)", color: "var(--fg-text-muted)" }}
                type="button"
              >
                {copied === r.id ? "Copied" : "Copy"}
              </button>
              <button className={btn} onClick={() => discardUnsent(r.id)} style={{ color: "var(--fg-text-dim)" }} title="Throw this message away" type="button">Discard</button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
