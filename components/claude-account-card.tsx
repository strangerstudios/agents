"use client";

import { useEffect, useState } from "react";

// A person's own Claude login for Claude Code sessions: Settings → General, and inline when a session needs one.

const CARD_STYLE = { borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" };
const PRIMARY_BUTTON = "rounded-lg px-3 py-1.5 text-xs font-medium transition hover:opacity-80 disabled:opacity-50";
const SECONDARY_BUTTON = "rounded-lg border px-3 py-1.5 text-xs font-medium transition hover:opacity-80 disabled:opacity-50";
const INPUT_CLASS = "w-full rounded-lg border bg-transparent px-3 py-2 text-sm outline-none";

async function claudeAccountCall(method: "GET" | "POST" | "DELETE", body?: unknown) {
  const res = await fetch("/api/manage/claude-account", {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/** `onConnected` runs after a sign-in or pasted token saves; `intro` replaces the default description. */
export function ClaudeAccountCard({ onConnected, intro }: { onConnected?: () => void; intro?: string } = {}) {
  const [status, setStatus] = useState<{ connected: boolean; updatedAt: string | null } | null>(null);
  const [step, setStep] = useState<"idle" | "starting" | "code" | "paste">("idle");
  const [url, setUrl] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    claudeAccountCall("GET").then(setStatus).catch(() => setStatus({ connected: false, updatedAt: null }));
  }, []);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setMessage(null);
    try { await fn(); } catch (e) { setMessage(e instanceof Error ? e.message : "Something went wrong"); } finally { setBusy(false); }
  }

  const start = () => run(async () => {
    setStep("starting");
    try {
      const data = await claudeAccountCall("POST", { action: "start" });
      setUrl(data.url);
      setStep("code");
    } catch (e) {
      setStep("idle");
      throw e;
    }
  });
  const finish = () => run(async () => {
    try {
      setStatus(await claudeAccountCall("POST", { action: "finish", code }));
      setMessage("Connected");
      onConnected?.();
    } finally {
      // The server ends the sign-in either way; a retry needs a fresh Connect.
      setCode(""); setUrl(null); setStep("idle");
    }
  });
  const saveToken = () => run(async () => {
    setStatus(await claudeAccountCall("POST", { action: "token", token }));
    setToken(""); setStep("idle"); setMessage("Connected");
    onConnected?.();
  });
  const cancel = () => run(async () => {
    if (step === "code") await claudeAccountCall("POST", { action: "cancel" });
    setCode(""); setToken(""); setUrl(null); setStep("idle");
  });
  const disconnect = () => run(async () => {
    setStatus(await claudeAccountCall("DELETE"));
    setMessage("Disconnected");
  });

  const connected = !!status?.connected;
  return (
    <div className="rounded-xl border p-4" style={CARD_STYLE}>
      <div className="mb-3 flex items-start justify-between gap-3">
        <div>
          <div className="text-sm font-medium" style={{ color: "var(--fg-text)" }}>Claude account</div>
          <div className="mt-1 text-xs leading-5" style={{ color: "var(--fg-text-muted)" }}>
            {intro ?? "Connect your own Claude subscription (Pro or Max). Your Claude Code sessions run on it."}
          </div>
        </div>
        <span
          className="shrink-0 rounded px-1.5 py-0.5 text-[10px]"
          style={{ background: connected ? "var(--fg-accent-subtle-bg)" : "var(--fg-elevated-border)", color: connected ? "var(--fg-accent)" : "var(--fg-text-dim)" }}
        >
          {status === null ? "…" : connected ? "Connected" : "Not connected"}
        </span>
      </div>

      {connected && status?.updatedAt && step === "idle" && (
        <div className="mb-3 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
          Connected {new Date(status.updatedAt + (status.updatedAt.endsWith("Z") ? "" : "Z")).toLocaleString()}
        </div>
      )}

      {step === "code" && url && (
        <div className="mb-3 space-y-2 text-xs leading-5" style={{ color: "var(--fg-text-muted)" }}>
          <div>Step 1: Sign in to Claude in a new tab and approve access.</div>
          <a className={`${PRIMARY_BUTTON} inline-block no-underline`} href={url} rel="noreferrer" style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }} target="_blank">
            Sign in to Claude ↗
          </a>
          <div>Step 2: Claude shows a code. Copy it, come back to this tab, and paste it here:</div>
          <input aria-label="Code from Claude" autoComplete="off" className={INPUT_CLASS} disabled={busy} onChange={(e) => setCode(e.target.value)} placeholder="Code from Claude" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }} value={code} />
        </div>
      )}

      {step === "paste" && (
        <div className="mb-3 space-y-2 text-xs leading-5" style={{ color: "var(--fg-text-muted)" }}>
          <div>On your own computer, run <code>claude setup-token</code>, sign in, and paste the token it prints (it starts with <code>sk-ant-oat01-</code>).</div>
          <input aria-label="Claude token" autoComplete="off" className={INPUT_CLASS} disabled={busy} onChange={(e) => setToken(e.target.value)} placeholder="sk-ant-oat01-…" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }} type="password" value={token} />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {step === "idle" && (
          <>
            <button className={PRIMARY_BUTTON} disabled={busy || status === null} onClick={start} style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }} type="button">
              {connected ? "Reconnect" : "Connect Claude"}
            </button>
            <button className={SECONDARY_BUTTON} disabled={busy} onClick={() => { setStep("paste"); setMessage(null); }} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }} type="button">
              Paste a token
            </button>
            {connected && (
              <button className={SECONDARY_BUTTON} disabled={busy} onClick={disconnect} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }} type="button">
                Disconnect
              </button>
            )}
          </>
        )}
        {step === "starting" && <span className="text-xs" style={{ color: "var(--fg-text-muted)" }}>Starting the Claude sign-in…</span>}
        {step === "code" && (
          <button className={PRIMARY_BUTTON} disabled={busy || !code.trim()} onClick={finish} style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }} type="button">
            {busy ? "Checking…" : "Finish"}
          </button>
        )}
        {step === "paste" && (
          <button className={PRIMARY_BUTTON} disabled={busy || !token.trim()} onClick={saveToken} style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }} type="button">
            Save
          </button>
        )}
        {(step === "code" || step === "paste") && (
          <button className={SECONDARY_BUTTON} disabled={busy} onClick={cancel} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }} type="button">
            Cancel
          </button>
        )}
        {message && (
          <span className="text-xs" style={{ color: message === "Connected" || message === "Disconnected" ? "var(--fg-text-muted)" : "var(--fg-accent)" }}>
            {message}
          </span>
        )}
      </div>
    </div>
  );
}
