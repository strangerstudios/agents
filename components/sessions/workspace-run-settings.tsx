"use client";

import { useEffect, useRef, useState } from "react";
import { useFeatures } from "@/lib/features-client";
import { BOUNDARY_COMPACT_AT_DEFAULT, CHAT_HARNESS, COMPACT_AT_DEFAULT, COMPACT_AT_MAX, COMPACT_AT_MIN, type CatalogHarness, readSessionsConfig, type SessionEffort, sessionsUsersAllowed, type WorkspaceSessionsConfig } from "@/lib/sessions/workspace-config";

type WorkspaceRow = { id: string; name: string; kind: "linked" | "managed"; root_path: string; agent_id: string | null; meta: string };

const btn = { borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" };

/**
 * Workspaces → Settings: the agent the workspace belongs to, how a chat in
 * it runs (Chat and/or harnesses), and which models each harness may use.
 * Admin + `sessions` flag (the catalog route 404s otherwise and this hides).
 * "People" lists non-admins who may run sessions here (and use its Files and Terminal);
 * shown only for a workspace on a herdr server that runs as its own unix user.
 */
export function WorkspaceRunSettings({ workspace, onSaved }: { workspace: WorkspaceRow; onSaved: (ws: WorkspaceRow) => void }) {
  const [catalog, setCatalog] = useState<CatalogHarness[] | null>(null);
  const [agents, setAgents] = useState<Array<{ id: string; name: string }>>([]);
  const [runAsServers, setRunAsServers] = useState<string[]>([]);
  const [availableProxies, setAvailableProxies] = useState<Array<{ id: string; label: string }>>([]);
  const [people, setPeople] = useState<Array<{ id: number; email: string; name: string | null }>>([]);
  const { isEnabled: featureOn } = useFeatures();
  const personalClaudeLogins = featureOn("sessions.claude_account");
  const orchestratorOn = featureOn("orchestrator");
  const [agentId, setAgentId] = useState<string | null>(workspace.agent_id);
  const [config, setConfig] = useState<WorkspaceSessionsConfig>(() => readSessionsConfig(workspace));
  const [compactDraft, setCompactDraft] = useState(() => String((readSessionsConfig(workspace).orchestratorCompactAt ?? COMPACT_AT_DEFAULT) / 1000));
  const [boundaryDraft, setBoundaryDraft] = useState(() => String((readSessionsConfig(workspace).orchestratorBoundaryCompactAt ?? BOUNDARY_COMPACT_AT_DEFAULT) / 1000));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const dirtyRef = useRef(false);
  const sessionsKey = JSON.stringify(readSessionsConfig(workspace));

  useEffect(() => {
    let cancelled = false;
    fetch("/api/sessions/catalog").then((r) => (r.ok ? r.json() : null)).then((d) => { if (!cancelled && d?.harnesses) { setCatalog(d.harnesses); setRunAsServers(Array.isArray(d.runAsServers) ? d.runAsServers : []); } }).catch(() => {});
    fetch("/api/manage/shared-secrets").then((r) => (r.ok ? r.json() : null)).then((d) => { if (!cancelled && Array.isArray(d?.proxies)) setAvailableProxies(d.proxies); }).catch(() => {});
    fetch("/api/context").then((r) => r.json()).then((d) => {
      if (cancelled) return;
      setAgents(((d.folders?.agents || []) as Array<{ id: string; name: string }>).map((a) => ({ id: a.id, name: a.name })));
    }).catch(() => {});
    fetch("/api/manage/users").then((r) => (r.ok ? r.json() : [])).then((rows: Array<{ id: number; email: string; name: string | null; role: string }>) => {
      if (!cancelled && Array.isArray(rows)) setPeople(rows.filter((u) => u.role !== "admin").map((u) => ({ id: u.id, email: u.email, name: u.name })));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (dirtyRef.current) return;
    setAgentId(workspace.agent_id);
    const next = JSON.parse(sessionsKey) as WorkspaceSessionsConfig;
    setConfig(next);
    setCompactDraft(String((next.orchestratorCompactAt ?? COMPACT_AT_DEFAULT) / 1000));
    setBoundaryDraft(String((next.orchestratorBoundaryCompactAt ?? BOUNDARY_COMPACT_AT_DEFAULT) / 1000));
  }, [workspace.id, workspace.kind, workspace.agent_id, sessionsKey]);

  if (!catalog) return <div className="p-4 text-xs" style={{ color: "var(--fg-text-dim)" }}>Loading…</div>;

  const options: Array<{ id: string; label: string; kind: string | null; models: CatalogHarness["models"] }> = [
    { id: CHAT_HARNESS, label: "Chat", kind: null, models: [] },
    ...catalog,
  ];
  const entry = (id: string) => config.harnesses.find((h) => h.id === id);
  const needsAgent = config.harnesses.some((h) => options.find((o) => o.id === h.id)?.kind);

  function update(next: WorkspaceSessionsConfig) {
    dirtyRef.current = true;
    const def = next.harnesses.some((h) => h.id === next.default) ? next.default : (next.harnesses[0]?.id ?? CHAT_HARNESS);
    setConfig({ ...next, default: def });
    setSaved(false);
  }
  function toggleHarness(id: string, on: boolean) {
    const harnesses = on ? [...config.harnesses, { id }] : config.harnesses.filter((h) => h.id !== id);
    update({ ...config, harnesses });
  }
  function toggleModel(hid: string, mid: string, on: boolean, all: string[]) {
    update({
      ...config,
      harnesses: config.harnesses.map((h) => {
        if (h.id !== hid) return h;
        const current = h.models?.length ? h.models : all;
        const models = on ? Array.from(new Set([...current, mid])) : current.filter((m) => m !== mid);
        const out = { ...h, models: models.length === all.length ? undefined : models };
        if (out.default && !(out.models ?? all).includes(out.default)) delete out.default;
        return out;
      }),
    });
  }
  function toggleUser(id: number, on: boolean) {
    const users = on ? Array.from(new Set([...(config.users ?? []), id])) : (config.users ?? []).filter((u) => u !== id);
    update({ ...config, users: users.length ? users : undefined });
  }
  function toggleProxy(id: string, on: boolean) {
    const proxies = on ? Array.from(new Set([...(config.proxies ?? []), id])) : (config.proxies ?? []).filter((p) => p !== id);
    update({ ...config, proxies: proxies.length ? proxies : undefined });
  }
  function setDefaultModel(hid: string, mid: string) {
    update({ ...config, harnesses: config.harnesses.map((h) => (h.id === hid ? { ...h, default: mid || undefined } : h)) });
  }
  function setDefaultEffort(hid: string, eff: string) {
    const defaultEffort = (eff || undefined) as SessionEffort | undefined;
    update({ ...config, harnesses: config.harnesses.map((h) => (h.id === hid ? { ...h, defaultEffort } : h)) });
  }

  async function save() {
    setSaving(true);
    setError(null);
    try {
      // A Chat-only workspace stores no config, unless it's pinned as the New default.
      const chatOnly = config.harnesses.length === 1 && config.harnesses[0].id === CHAT_HARNESS && !config.newChatDefault;
      const res = await fetch(`/api/workspaces/${workspace.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        // People only stay on a config that can list them.
        body: JSON.stringify({ agentId, sessions: chatOnly ? null : { ...config, ...(sessionsUsersAllowed(config, runAsServers) ? {} : { users: undefined, allUsers: undefined }) } }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Save failed");
      dirtyRef.current = false;
      onSaved(data);
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4 p-4 text-xs" style={{ color: "var(--fg-text-muted)" }}>
      <label className="block space-y-1">
        <div className="font-medium" style={{ color: "var(--fg-text)" }}>Agent</div>
        <select className="w-full rounded border bg-transparent px-2 py-1.5 outline-none" onChange={(e) => { dirtyRef.current = true; setAgentId(e.target.value || null); setSaved(false); }} style={{ ...btn, color: "var(--fg-text)" }} value={agentId ?? ""}>
          <option style={{ background: "var(--fg-page-bg)" }} value="">Any agent</option>
          {agents.map((a) => <option key={a.id} style={{ background: "var(--fg-page-bg)" }} value={a.id}>{a.name}</option>)}
        </select>
        <div style={{ color: "var(--fg-text-dim)" }}>
          New chats only offer this workspace for its agent.{needsAgent && " Harnesses read the persona from this folder, so they need an agent."}
        </div>
      </label>

      <div className="space-y-2">
        <div className="font-medium" style={{ color: "var(--fg-text)" }}>Run with</div>
        {options.map((o) => {
          const on = !!entry(o.id);
          const h = entry(o.id);
          const all = o.models.map((m) => m.id);
          const allowed = h?.models?.length ? h.models : all;
          return (
            <div key={o.id} className="rounded border p-2" style={{ borderColor: "var(--fg-elevated-border)" }}>
              <div className="flex items-center gap-2">
                <label className="flex flex-1 items-center gap-2">
                  <input checked={on} onChange={(e) => toggleHarness(o.id, e.target.checked)} type="checkbox" />
                  <span style={{ color: "var(--fg-text)" }}>{o.label}</span>
                </label>
                {on && config.harnesses.length > 1 && (
                  <label className="flex items-center gap-1">
                    <input checked={config.default === o.id} name="default-harness" onChange={() => update({ ...config, default: o.id })} type="radio" />
                    default
                  </label>
                )}
              </div>
              {on && o.kind && o.models.length > 0 && (
                <div className="mt-2 space-y-1 pl-6">
                  {o.models.map((m) => (
                    <label key={m.id} className="flex items-center gap-2">
                      <input checked={allowed.includes(m.id)} onChange={(e) => toggleModel(o.id, m.id, e.target.checked, all)} type="checkbox" />
                      <span className="flex-1">{m.label}</span>
                      {allowed.includes(m.id) && (
                        <span className="flex items-center gap-1">
                          <input checked={(h?.default ?? "") === m.id} name={`default-model-${o.id}`} onChange={() => setDefaultModel(o.id, m.id)} type="radio" />
                          default
                        </span>
                      )}
                    </label>
                  ))}
                  {o.kind !== "agy" && (
                    <label className="flex items-center gap-2 pt-1">
                      <span style={{ color: "var(--fg-text-dim)" }}>Default effort</span>
                      <select
                        aria-label={`${o.label} default effort`}
                        className="rounded border bg-transparent px-1.5 py-0.5 text-xs outline-none"
                        onChange={(e) => setDefaultEffort(o.id, e.target.value)}
                        style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
                        value={h?.defaultEffort ?? ""}
                      >
                        <option style={{ background: "var(--fg-page-bg)" }} value="">Harness default</option>
                        <option style={{ background: "var(--fg-page-bg)" }} value="low">low</option>
                        <option style={{ background: "var(--fg-page-bg)" }} value="medium">medium</option>
                        <option style={{ background: "var(--fg-page-bg)" }} value="high">high</option>
                        <option style={{ background: "var(--fg-page-bg)" }} value="xhigh">xhigh</option>
                        <option style={{ background: "var(--fg-page-bg)" }} value="max">max</option>
                      </select>
                    </label>
                  )}
                </div>
              )}
            </div>
          );
        })}
        <div style={{ color: "var(--fg-text-dim)" }}>Harnesses run in <span className="font-mono">{workspace.root_path}</span> with their permission prompts skipped.</div>
      </div>

      <div className="space-y-1.5 rounded border p-2.5" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <label className="flex items-center gap-2">
          <input
            checked={config.newChatDefault === true}
            disabled={!agentId}
            onChange={(e) => update({ ...config, newChatDefault: e.target.checked || undefined })}
            type="checkbox"
          />
          <span className="font-medium" style={{ color: "var(--fg-text)" }}>Default for New</span>
        </label>
        <div style={{ color: "var(--fg-text-dim)" }}>
          {agentId
            ? "The inbox New button starts here, as this workspace's agent, for everyone who can use it. Their other usual pairs move to its menu. Turning this on turns it off on any other workspace."
            : "Bind an agent above to make this the New button's default."}
        </div>
      </div>

      {orchestratorOn && (
        <div className="space-y-1.5 rounded border p-2.5" style={{ borderColor: "var(--fg-elevated-border)" }}>
          <label className="flex items-center gap-2">
            <input
              checked={config.orchestrator === true}
              onChange={(e) => update({ ...config, orchestrator: e.target.checked || undefined, ...(e.target.checked ? {} : { orchestratorCompactAt: undefined, orchestratorBoundaryCompactAt: undefined }) })}
              type="checkbox"
            />
            <span className="font-medium" style={{ color: "var(--fg-text)" }}>Orchestrator workspace</span>
          </label>
          <div style={{ color: "var(--fg-text-dim)" }}>
            Auto-pins chats started here, opens the Decisions panel by default, and injects orchestrator instructions + thread ID at launch.
          </div>
          {config.orchestrator === true && (
            <div className="space-y-1 pl-6">
              <label className="flex flex-wrap items-center gap-2">
                <input
                  checked={config.orchestratorCompactAt !== undefined}
                  onChange={(e) => {
                    setCompactDraft(String(COMPACT_AT_DEFAULT / 1000));
                    update({ ...config, orchestratorCompactAt: e.target.checked ? COMPACT_AT_DEFAULT : undefined });
                  }}
                  type="checkbox"
                />
                <span style={{ color: "var(--fg-text)" }}>Compact earlier, at about</span>
                <input
                  aria-label="Compact at (thousand tokens)"
                  className="w-20 rounded border px-1.5 py-0.5"
                  disabled={config.orchestratorCompactAt === undefined}
                  max={COMPACT_AT_MAX / 1000}
                  min={COMPACT_AT_MIN / 1000}
                  onBlur={() => {
                    const k = Math.round(Number(compactDraft));
                    const tokens = Number.isFinite(k) && compactDraft.trim() ? Math.min(COMPACT_AT_MAX, Math.max(COMPACT_AT_MIN, k * 1000)) : COMPACT_AT_DEFAULT;
                    setCompactDraft(String(tokens / 1000));
                    if (tokens !== config.orchestratorCompactAt) update({ ...config, orchestratorCompactAt: tokens });
                  }}
                  onChange={(e) => setCompactDraft(e.target.value)}
                  step={10}
                  style={{ borderColor: "var(--fg-elevated-border)", background: "transparent", color: "var(--fg-text)" }}
                  type="number"
                  value={compactDraft}
                />
                <span style={{ color: "var(--fg-text)" }}>k tokens</span>
              </label>
              <label className="flex flex-wrap items-center gap-2">
                <input
                  checked={config.orchestratorBoundaryCompactAt !== undefined}
                  onChange={(e) => {
                    setBoundaryDraft(String(BOUNDARY_COMPACT_AT_DEFAULT / 1000));
                    update({ ...config, orchestratorBoundaryCompactAt: e.target.checked ? BOUNDARY_COMPACT_AT_DEFAULT : undefined });
                  }}
                  type="checkbox"
                />
                <span style={{ color: "var(--fg-text)" }}>Soft compact at quiet boundaries above</span>
                <input
                  aria-label="Soft boundary compact at (thousand tokens)"
                  className="w-20 rounded border px-1.5 py-0.5"
                  disabled={config.orchestratorBoundaryCompactAt === undefined}
                  max={COMPACT_AT_MAX / 1000}
                  min={COMPACT_AT_MIN / 1000}
                  onBlur={() => {
                    const k = Math.round(Number(boundaryDraft));
                    const tokens = Number.isFinite(k) && boundaryDraft.trim() ? Math.min(COMPACT_AT_MAX, Math.max(COMPACT_AT_MIN, k * 1000)) : BOUNDARY_COMPACT_AT_DEFAULT;
                    setBoundaryDraft(String(tokens / 1000));
                    if (tokens !== config.orchestratorBoundaryCompactAt) update({ ...config, orchestratorBoundaryCompactAt: tokens });
                  }}
                  onChange={(e) => setBoundaryDraft(e.target.value)}
                  step={10}
                  style={{ borderColor: "var(--fg-elevated-border)", background: "transparent", color: "var(--fg-text)" }}
                  type="number"
                  value={boundaryDraft}
                />
                <span style={{ color: "var(--fg-text)" }}>k tokens</span>
              </label>
              <div style={{ color: "var(--fg-text-dim)" }}>
                Soft compact runs /compact between finished worker turns (Claude Code, Codex). The hard ceiling above is the safety net if one long turn runs past it. After each compaction the app sends the orchestrator its workers, open decisions, and API notes.
              </div>
            </div>
          )}
        </div>
      )}

      {sessionsUsersAllowed(config, runAsServers) && (
        <div className="space-y-2">
          <div className="font-medium" style={{ color: "var(--fg-text)" }}>People</div>
          <label className="flex items-center gap-2">
            <input checked={config.allUsers === true} onChange={(e) => update({ ...config, allUsers: e.target.checked || undefined })} type="checkbox" />
            <span style={{ color: "var(--fg-text)" }}>Everyone</span>
            <span style={{ color: "var(--fg-text-dim)" }}>every signed-in user, including people added later</span>
          </label>
          {personalClaudeLogins && (config.allUsers === true || (config.users ?? []).length >= 2) && (
            <div className="rounded-lg border px-3 py-2" style={{ borderColor: "var(--fg-accent)", color: "var(--fg-text)" }}>
              Everyone here runs as the same unix user, so each person&apos;s sessions and Terminal can read the Claude logins of everyone else using this workspace&apos;s server (and any login stored for that user). Share it only among people who trust each other; for real separation, give each person their own herdr server.
            </div>
          )}
          {people.map((u) => (
            <label key={u.id} className="flex items-center gap-2">
              <input checked={config.allUsers === true || (config.users ?? []).includes(u.id)} disabled={config.allUsers === true} onChange={(e) => toggleUser(u.id, e.target.checked)} type="checkbox" />
              <span style={{ color: "var(--fg-text)" }}>{u.name || u.email}</span>
              {u.name && <span style={{ color: "var(--fg-text-dim)" }}>{u.email}</span>}
            </label>
          ))}
          <div style={{ color: "var(--fg-text-dim)" }}>
            Non-admins checked here can start and resume sessions in this workspace and use its Files and Terminal; admins always can. They act as this workspace&apos;s herdr server user, in its folder.
          </div>
        </div>
      )}

      {availableProxies.length > 0 && (
        <div className="space-y-2">
          <div className="font-medium" style={{ color: "var(--fg-text)" }}>Shared connections</div>
          {availableProxies.map((p) => (
            <label key={p.id} className="flex items-center gap-2">
              <input checked={(config.proxies ?? []).includes(p.id)} onChange={(e) => toggleProxy(p.id, e.target.checked)} type="checkbox" />
              <span style={{ color: "var(--fg-text)" }}>{p.label}</span>
              <span className="font-mono text-[11px]" style={{ color: "var(--fg-text-dim)" }}>{p.id}</span>
            </label>
          ))}
          <div style={{ color: "var(--fg-text-dim)" }}>
            Sessions in this workspace can call checked shared connections through their proxy env var.
          </div>
        </div>
      )}

      {error && <div style={{ color: "var(--fg-error-text)" }}>{error}</div>}
      <div className="flex items-center gap-2">
        <button className="rounded border px-3 py-1.5 transition hover:opacity-80 disabled:opacity-40" disabled={saving || config.harnesses.length === 0} onClick={() => { void save(); }} style={btn} type="button">{saving ? "Saving…" : "Save"}</button>
        {saved && <span>Saved</span>}
      </div>
    </div>
  );
}
