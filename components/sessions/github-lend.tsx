"use client";

import { useCallback, useEffect, useState } from "react";
import { useFeatures } from "@/lib/features-client";

// One line above a session's composer: lend this session your GitHub token for a while, or stop.

type State = { available: boolean; lent: boolean; expiresAt: string | null; account: { connected: boolean; login: string | null } };

const minutesLeft = (expiresAt: string) => Math.max(0, Math.ceil((Date.parse(expiresAt.replace(" ", "T") + "Z") - Date.now()) / 60_000));

export function GitHubLend({ threadId }: { threadId: string }) {
  const { isEnabled } = useFeatures();
  const on = isEnabled("sessions.github_grants");
  const [state, setState] = useState<State | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [, tick] = useState(0);

  const call = useCallback(async (method: "GET" | "POST" | "DELETE", body?: unknown) => {
    const res = await fetch(`/api/sessions/${threadId}/github`, { method, headers: body ? { "Content-Type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data as State;
  }, [threadId]);

  useEffect(() => {
    if (!on) return;
    let live = true;
    const load = () => call("GET").then((s) => { if (live) setState(s); }).catch(() => {});
    load();
    // Re-read every minute: the countdown, and the window closing on its own.
    const iv = setInterval(() => { tick((n) => n + 1); load(); }, 60_000);
    return () => { live = false; clearInterval(iv); };
  }, [on, call]);

  if (!on || !state?.available) return null;
  const run = async (method: "POST" | "DELETE", body?: unknown) => {
    setBusy(true); setError(null);
    try { setState(await call(method, body)); } catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); } finally { setBusy(false); }
  };
  const link = "underline-offset-2 transition hover:underline disabled:opacity-50";

  return (
    <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
      {!state.account.connected ? (
        <>
          <span>GitHub: no token saved.</span>
          <span>Add one in Settings → General.</span>
        </>
      ) : state.lent && state.expiresAt ? (
        <>
          <span style={{ color: "var(--fg-accent)" }}>● GitHub lent{state.account.login ? ` as ${state.account.login}` : ""} · {minutesLeft(state.expiresAt)} min left</span>
          <button className={link} disabled={busy} onClick={() => run("POST", { minutes: 15 })} style={{ color: "var(--fg-text-muted)" }} type="button">+15 min</button>
          <button className={link} disabled={busy} onClick={() => run("DELETE")} style={{ color: "var(--fg-text-muted)" }} type="button">Stop</button>
        </>
      ) : (
        <>
          <span>GitHub: not lent. The agent can read public repos but can&apos;t push.</span>
          <button className={link} disabled={busy} onClick={() => run("POST", { minutes: 15 })} style={{ color: "var(--fg-accent)" }} type="button">
            Lend GitHub{state.account.login ? ` (${state.account.login})` : ""} · 15 min
          </button>
        </>
      )}
      {error && <span style={{ color: "var(--fg-error-text)" }}>{error}</span>}
    </div>
  );
}
