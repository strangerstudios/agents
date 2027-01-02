"use client";

import { useEffect, useState } from "react";

// Settings → General: the GitHub token a person lends to their sessions. Write-only once saved.

type Status = { connected: boolean; login: string | null; last4: string | null; updatedAt: string | null; commitEmail: string | null; commitEmailCustom: boolean; commitEmailSource: "custom" | "github" | "signin" | null };

const CARD_STYLE = { borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" };
const PRIMARY_BUTTON = "rounded-lg px-3 py-1.5 text-xs font-medium transition hover:opacity-80 disabled:opacity-50";
const SECONDARY_BUTTON = "rounded-lg border px-3 py-1.5 text-xs font-medium transition hover:opacity-80 disabled:opacity-50";

async function call(method: "GET" | "POST" | "DELETE", body?: unknown): Promise<Status> {
  const res = await fetch("/api/manage/github-account", { method, headers: body ? { "Content-Type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export function GitHubAccountCard() {
  const [status, setStatus] = useState<Status | null>(null);
  const [editing, setEditing] = useState(false);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [emailEditing, setEmailEditing] = useState(false);
  const [email, setEmail] = useState("");

  useEffect(() => { call("GET").then(setStatus).catch(() => setStatus({ connected: false, login: null, last4: null, updatedAt: null, commitEmail: null, commitEmailCustom: false, commitEmailSource: null })); }, []);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setMessage(null);
    try { await fn(); } catch (e) { setMessage(e instanceof Error ? e.message : "Something went wrong"); } finally { setBusy(false); }
  };
  const save = () => run(async () => { setStatus(await call("POST", { token })); setToken(""); setEditing(false); setMessage("Saved"); });
  const saveEmail = (value: string | null) => run(async () => { setStatus(await call("POST", { commitEmail: value })); setEmailEditing(false); setEmail(""); setMessage("Saved"); });
  const remove = () => run(async () => { setStatus(await call("DELETE")); setMessage("Removed"); });
  const connected = !!status?.connected;

  return (
    <div className="rounded-xl border p-4" style={CARD_STYLE}>
      <div className="mb-3 flex items-start justify-between gap-3">
        <div>
          <div className="text-sm font-medium" style={{ color: "var(--fg-text)" }}>GitHub token</div>
          <div className="mt-1 text-xs leading-5" style={{ color: "var(--fg-text-muted)" }}>
            Lend it to a session from the chat, 15 minutes at a time. The session&apos;s git goes through this server, which adds the token, so the agent never sees it. Only offered in workspaces whose sessions run as their own user.
          </div>
        </div>
        <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px]" style={{ background: connected ? "var(--fg-accent-subtle-bg)" : "var(--fg-elevated-border)", color: connected ? "var(--fg-accent)" : "var(--fg-text-dim)" }}>
          {status === null ? "…" : connected ? `${status.login || "Saved"} · …${status.last4}` : "Not set"}
        </span>
      </div>
      {editing && (
        <div className="mb-3 space-y-2 text-xs leading-5" style={{ color: "var(--fg-text-muted)" }}>
          <div>
            Make a <a className="underline" href="https://github.com/settings/tokens/new" rel="noreferrer" style={{ color: "var(--fg-accent)" }} target="_blank">classic token ↗</a> with <code>public_repo</code> (for public repos only) or <code>repo</code> (needed for private repos) and a short expiry — classic tokens work across both your forks and org repos. Note: a classic <code>repo</code> token lets a lent session read and push to every repo your account can access, including private and org repos, so lend only for short windows. A <a className="underline" href="https://github.com/settings/personal-access-tokens/new" rel="noreferrer" style={{ color: "var(--fg-accent)" }} target="_blank">fine-grained token ↗</a> also works if you only need one account or org. Paste it here:
          </div>
          <input aria-label="GitHub token" autoComplete="off" className="w-full rounded-lg border bg-transparent px-3 py-2 text-sm outline-none" disabled={busy} onChange={(e) => setToken(e.target.value)} placeholder="ghp_… or github_pat_…" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }} type="password" value={token} />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {editing ? (
          <>
            <button className={PRIMARY_BUTTON} disabled={busy || !token.trim()} onClick={save} style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }} type="button">{busy ? "Checking…" : "Save"}</button>
            <button className={SECONDARY_BUTTON} disabled={busy} onClick={() => { setEditing(false); setToken(""); }} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }} type="button">Cancel</button>
          </>
        ) : (
          <>
            <button className={PRIMARY_BUTTON} disabled={busy || status === null} onClick={() => { setEditing(true); setMessage(null); }} style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }} type="button">{connected ? "Replace" : "Add a token"}</button>
            {connected && <button className={SECONDARY_BUTTON} disabled={busy} onClick={remove} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }} type="button">Remove</button>}
          </>
        )}
        {message && <span className="text-xs" style={{ color: message === "Saved" || message === "Removed" ? "var(--fg-text-muted)" : "var(--fg-accent)" }}>{message}</span>}
      </div>
      {status && (
        <div className="mt-3 border-t pt-3 text-xs leading-5" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}>
          {emailEditing ? (
            <div className="space-y-2">
              <div>Commit email (use one that&apos;s on your GitHub account so commits link to you):</div>
              <input aria-label="Commit email" autoComplete="email" className="w-full rounded-lg border bg-transparent px-3 py-2 text-sm outline-none" disabled={busy} onChange={(e) => setEmail(e.target.value)} placeholder={status.commitEmail ?? "you@example.com"} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }} type="email" value={email} />
              <div className="flex flex-wrap gap-2">
                <button className={PRIMARY_BUTTON} disabled={busy || !email.trim()} onClick={() => saveEmail(email)} style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }} type="button">Save</button>
                {status.commitEmailCustom && <button className={SECONDARY_BUTTON} disabled={busy} onClick={() => saveEmail(null)} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }} type="button">Use the default</button>}
                <button className={SECONDARY_BUTTON} disabled={busy} onClick={() => { setEmailEditing(false); setEmail(""); }} style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }} type="button">Cancel</button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-x-2">
              <span>Your sessions&apos; commits are authored as you, at <span style={{ color: "var(--fg-text)" }}>{status.commitEmail ?? "no email yet"}</span>{status.commitEmailSource === "github" ? " (GitHub's private no-reply address for your account)" : status.commitEmailSource === "signin" ? " (your sign-in email)" : ""}.</span>
              <button className="underline-offset-2 transition hover:underline" onClick={() => { setEmailEditing(true); setMessage(null); }} style={{ color: "var(--fg-accent)" }} type="button">Change</button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
