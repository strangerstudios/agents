"use client";

import { useState, useEffect, type ReactNode } from "react";
import { userGet, userSet } from "@/lib/user-storage";
import { applyBlurOlderRecent, readBlurOlderRecent, writeBlurOlderRecent } from "@/lib/display-settings";
import "@/lib/plugins/client";
import { ACTIVITY_LEVELS, DEFAULT_ACTIVITY_LEVEL, type ActivityLevel } from "@/lib/stream/config";
import { setFeatures, useFeatures, type ClientFeature } from "@/lib/features-client";
import { ClaudeAccountCard } from "./claude-account-card";
import { GitHubAccountCard } from "./github-account-card";
import { PushStatusCard } from "./push-status-card";
import { dropPushSubscription } from "./nav/web-push";
import { clearSessionCache } from "@/lib/session-cache";
import { clearDecisionsCache } from "@/lib/decisions-cache";
import { useBranding } from "./branding-provider";
import { getAllColorSchemes, resolveDefaultScheme } from "@/config/branding";

type SettingsPanelProps = {
  adminMode: boolean;
  onAdminModeChange: (enabled: boolean) => void;
  currentUser?: { email: string; role: string } | null;
  scheme?: string;
  onSchemeChange?: (scheme: string) => void;
  activityLevel?: ActivityLevel;
  onActivityLevelChange?: (level: ActivityLevel) => void;
};

type SettingsTab = "general" | "display" | "features" | "plugins";

// ─── Shared components ───

const FONTS = [
  { value: "system-ui, sans-serif", label: "System Default" },
  { value: "'Inter', sans-serif", label: "Inter" },
  { value: "'IBM Plex Sans', sans-serif", label: "IBM Plex Sans" },
  { value: "'Literata', serif", label: "Literata" },
  { value: "'Lora', serif", label: "Lora" },
  { value: "'Source Serif 4', serif", label: "Source Serif 4" },
  { value: "'Merriweather', serif", label: "Merriweather" },
  { value: "'Crimson Pro', serif", label: "Crimson Pro" },
  { value: "Georgia, serif", label: "Georgia" },
  { value: "'JetBrains Mono', monospace", label: "JetBrains Mono" },
];

const GOOGLE_FONTS_URL =
  "https://fonts.googleapis.com/css2?family=Crimson+Pro:ital,wght@0,400;0,600;1,400&family=IBM+Plex+Sans:wght@400;500;600&family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400;500&family=Literata:ital,wght@0,400;0,600;1,400&family=Lora:ital,wght@0,400;0,600;1,400&family=Merriweather:ital,wght@0,400;0,700;1,400&family=Source+Serif+4:ital,wght@0,400;0,600;1,400&display=swap";

function loadGoogleFonts() {
  if (typeof document === "undefined") return;
  if (document.getElementById("agents-google-fonts")) return;
  const link = document.createElement("link");
  link.id = "agents-google-fonts";
  link.rel = "stylesheet";
  link.href = GOOGLE_FONTS_URL;
  document.head.appendChild(link);
}

function Toggle({
  enabled,
  onToggle,
  disabled,
  ariaLabel,
}: {
  enabled: boolean;
  onToggle: () => void;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  return (
    <button
      aria-checked={enabled}
      aria-label={ariaLabel}
      className="relative h-6 w-11 shrink-0 rounded-full transition-colors disabled:opacity-50"
      disabled={disabled}
      onClick={onToggle}
      role="switch"
      style={{ background: enabled ? "var(--fg-accent)" : "var(--fg-elevated-border)" }}
      type="button"
    >
      <span
        className="absolute left-0.5 top-0.5 h-5 w-5 rounded-full transition-transform"
        style={{
          background: "var(--fg-panel)",
          transform: enabled ? "translateX(20px)" : "translateX(0px)",
          boxShadow: "0 1px 3px rgba(0,0,0,0.2)",
        }}
      />
    </button>
  );
}

function FontSection({
  label,
  description,
  fontKey,
  sizeKey,
  fontVar,
  sizeVar,
  minSize,
  maxSize,
  previewText,
  children,
}: {
  label: string;
  description: string;
  fontKey: string;
  sizeKey: string;
  fontVar: string;
  sizeVar: string;
  minSize: number;
  maxSize: number;
  previewText: string;
  children?: ReactNode;
}) {
  const [font, setFont] = useState("system-ui, sans-serif");
  const [size, setSize] = useState(14);

  useEffect(() => {
    const f = userGet(fontKey);
    if (f) setFont(f);
    const s = userGet(sizeKey);
    if (s) setSize(parseInt(s));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  function handleFontChange(v: string) {
    setFont(v);
    userSet(fontKey, v);
    document.documentElement.style.setProperty(fontVar, v);
  }

  function handleSizeChange(v: number) {
    setSize(v);
    userSet(sizeKey, String(v));
    document.documentElement.style.setProperty(sizeVar, v + "px");
  }

  return (
    <div
      className="rounded-xl border p-4"
      style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}
    >
      <div className="mb-1 text-sm font-medium" style={{ color: "var(--fg-text)" }}>
        {label}
      </div>
      <div className="mb-3 text-xs" style={{ color: "var(--fg-text-dim)" }}>
        {description}
      </div>

      {children}

      {/* Font selector */}
      <div className="mb-3">
        <label className="mb-1 block text-[10px] font-medium uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>
          Font Family
        </label>
        <select
          className="w-full rounded-lg border bg-transparent px-3 py-2 text-sm outline-none"
          onChange={(e) => handleFontChange(e.target.value)}
          style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
          value={font}
        >
          {FONTS.map((f) => (
            <option key={f.value} value={f.value} style={{ background: "var(--fg-page-bg)", color: "var(--fg-text)" }}>
              {f.label}
            </option>
          ))}
        </select>
      </div>

      {/* Size slider */}
      <div className="mb-3">
        <label className="mb-1 block text-[10px] font-medium uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>
          Font Size
        </label>
        <input
          className="w-full"
          max={maxSize}
          min={minSize}
          onChange={(e) => handleSizeChange(parseInt(e.target.value))}
          step={1}
          type="range"
          value={size}
          style={{ accentColor: "var(--fg-accent)" }}
        />
        <div className="mt-1 flex justify-between text-xs" style={{ color: "var(--fg-text-dim)" }}>
          <span>{minSize}px</span>
          <span style={{ color: "var(--fg-text-muted)" }}>{size}px</span>
          <span>{maxSize}px</span>
        </div>
      </div>

      {/* Preview */}
      <div
        className="rounded-lg border p-3 leading-relaxed"
        style={{
          borderColor: "var(--fg-elevated-border)",
          background: "var(--fg-page-bg)",
          color: "var(--fg-text-secondary)",
          fontFamily: font,
          fontSize: size + "px",
        }}
      >
        {previewText}
      </div>
    </div>
  );
}

// ─── Response passes (server-side per-user settings) ───

const MESSAGE_FORMATS = [
  { id: "markdown", label: "Markdown", description: "The agent replies in markdown (default)." },
  { id: "html", label: "HTML", description: "The agent is instructed to write every reply as rich HTML." },
  { id: "auto", label: "Auto", description: "A fast router decides per message whether markdown or rich HTML fits the request better." },
];

function saveUserSettings(patch: { verificationPass?: boolean; messageFormat?: string }) {
  fetch("/api/manage/settings", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  }).catch(() => {});
}

function ResponsePassesSection() {
  const [verificationPass, setVerificationPass] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    fetch("/api/manage/settings")
      .then((r) => r.json())
      .then((data) => {
        setVerificationPass(!!data.verificationPass);
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, []);

  if (!loaded) return null;

  return (
    <div
      className="rounded-xl border p-4"
      style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}
    >
      <div className="flex items-center justify-between">
        <div>
          <div className="text-sm font-medium" style={{ color: "var(--fg-text)" }}>Verification Pass</div>
          <div className="mt-1 text-xs leading-5" style={{ color: "var(--fg-text-muted)" }}>
            Replies with checkable factual claims get a second LLM review before you see the final answer.
          </div>
        </div>
        <Toggle
          enabled={verificationPass}
          onToggle={() => {
            const next = !verificationPass;
            setVerificationPass(next);
            saveUserSettings({ verificationPass: next });
          }}
        />
      </div>
    </div>
  );
}

/** Agent Message Format selector — lives in the Chat box on the Display tab. */
function MessageFormatSetting() {
  const [messageFormat, setMessageFormat] = useState("markdown");
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    fetch("/api/manage/settings")
      .then((r) => r.json())
      .then((data) => {
        setMessageFormat(data.messageFormat || "markdown");
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, []);

  if (!loaded) return null;

  return (
    <div className="mb-3">
      <label className="mb-1 block text-[10px] font-medium uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>
        Agent Message Format
      </label>
      <select
        className="w-full rounded-lg border bg-transparent px-3 py-2 text-sm outline-none"
        onChange={(e) => {
          setMessageFormat(e.target.value);
          saveUserSettings({ messageFormat: e.target.value });
        }}
        style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
        value={messageFormat}
      >
        {MESSAGE_FORMATS.map((f) => (
          <option key={f.id} value={f.id} style={{ background: "var(--fg-page-bg)", color: "var(--fg-text)" }}>
            {f.label}
          </option>
        ))}
      </select>
      <div className="mt-1.5 text-[11px]" style={{ color: "var(--fg-text-muted)" }}>
        {MESSAGE_FORMATS.find((f) => f.id === messageFormat)?.description}
      </div>
    </div>
  );
}

// ─── Plugin secrets (per-user credentials registered by plugins) ───

type SharedSettingDef = {
  key: string;
  label: string;
  description?: string;
  type: "toggle" | "select";
  defaultValue: string;
  options?: Array<{ value: string; label: string; description?: string }>;
};

type UserSecretForm = {
  plugin: string;
  label: string;
  description?: string;
  helpUrl?: string;
  helpLabel?: string;
  fields: Array<{ key: string; label: string; secret?: boolean }>;
  /** Has a "Test connection" check (the server answers whose account it is). */
  testable?: true;
  /** Sign in with the service instead of typing values: the button label. */
  connectLabel?: string;
  /** Env var the person's sessions reach this connection through. */
  sessionEnv?: string;
  /** Switched off here: only Remove is offered. */
  removeOnly?: true;
  configured: boolean;
  updatedAt: string | null;
  connectedBy?: string | null;
  summary?: string | null;
  settings?: SharedSettingDef[];
  settingsValues?: Record<string, string>;
  workspaces?: Array<{ id: string; name: string }>;
  canManage?: boolean;
};

function PluginSecretsSections() {
  const [forms, setForms] = useState<UserSecretForm[]>([]);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");

  useEffect(() => {
    fetch("/api/manage/plugin-secrets")
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((data) => {
        setForms(Array.isArray(data.forms) ? data.forms : []);
        setStatus("ready");
      })
      .catch(() => setStatus("error"));
  }, []);

  if (status !== "ready") {
    return (
      <div
        className="rounded-xl border p-4 text-xs"
        style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text-muted)" }}
      >
        {status === "loading" ? "Loading integrations..." : "Could not load integration settings. Reload the page to try again."}
      </div>
    );
  }

  return (
    <>
      {forms.map((form) => (
        // Keyed on updatedAt too, so a future re-fetch that brings newer
        // server state remounts the section instead of showing stale seeds.
        <PluginSecretSection form={form} key={`${form.plugin}:${form.updatedAt ?? ""}`} mode="user" />
      ))}
    </>
  );
}

function SharedSecretsSections() {
  const [forms, setForms] = useState<UserSecretForm[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    fetch("/api/manage/shared-secrets")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (Array.isArray(data?.forms)) setForms(data.forms);
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, []);

  if (!loaded || forms.length === 0) return null;

  return (
    <div className="space-y-3">
      <div className="px-1 text-xs font-medium uppercase tracking-wide" style={{ color: "var(--fg-text-dim)" }}>
        Shared connections
      </div>
      {forms.map((form) => (
        <PluginSecretSection form={form} key={`shared:${form.plugin}:${form.updatedAt ?? ""}`} mode="shared" />
      ))}
    </div>
  );
}

/** "Connected" or the error a sign-in callback sent back for this plugin, if any. */
function connectOutcome(plugin: string, queryKey: "connection" | "sharedConnection"): string | null {
  if (typeof window === "undefined") return null;
  const q = new URLSearchParams(window.location.search);
  if (q.get(queryKey) !== plugin) return null;
  return q.get("result") === "connected" ? "Connected" : q.get("message") || "Couldn't connect";
}

function PluginSecretSection({ form, mode }: { form: UserSecretForm; mode: "user" | "shared" }) {
  const { isEnabled } = useFeatures();
  const isShared = mode === "shared";
  const canManage = !isShared || form.canManage !== false;
  const queryKey = isShared ? "sharedConnection" : "connection";
  const emptyValues = () => Object.fromEntries(form.fields.map((f) => [f.key, ""]));
  const [configured, setConfigured] = useState(form.configured);
  const [updatedAt, setUpdatedAt] = useState<string | null>(form.updatedAt);
  const [connectedBy, setConnectedBy] = useState<string | null>(form.connectedBy ?? null);
  const [summary, setSummary] = useState<string | null>(form.summary ?? null);
  const [settingsValues, setSettingsValues] = useState<Record<string, string>>(form.settingsValues ?? {});
  const [values, setValues] = useState<Record<string, string>>(emptyValues);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState(false);
  // A "Connect with …" sign-in comes back to Settings with its outcome in the query.
  const [message, setMessage] = useState<string | null>(() => connectOutcome(form.plugin, queryKey));
  const base = isShared ? "/api/manage/shared-secrets" : "/api/manage/plugin-secrets";
  const endpoint = `${base}/${encodeURIComponent(form.plugin)}`;
  const complete = form.fields.every((f) => values[f.key]?.trim());

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.get(queryKey) !== form.plugin) return;
    for (const k of [queryKey, "result", "message"]) q.delete(k);
    const rest = q.toString();
    history.replaceState(null, "", `${window.location.pathname}${rest ? `?${rest}` : ""}${window.location.hash}`);
  }, [form.plugin, queryKey]);

  async function saveCredentials() {
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch(endpoint, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(values),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not save credentials");
      setConfigured(!!data.configured);
      setUpdatedAt(data.updatedAt || null);
      if ("connectedBy" in data) setConnectedBy(data.connectedBy || null);
      if ("summary" in data) setSummary(data.summary ?? null);
      if (data.settingsValues && typeof data.settingsValues === "object") setSettingsValues(data.settingsValues);
      setValues(emptyValues());
      setEditing(false);
      setMessage(typeof data.account === "string" ? `Saved. Signed in as ${data.account}` : "Saved");
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Could not save credentials");
    } finally {
      setSaving(false);
    }
  }

  async function testConnection() {
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch(`${endpoint}/test`, { method: "POST" });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || "The connection check failed");
      setMessage(`Connected as ${data.account}`);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "The connection check failed");
    } finally {
      setSaving(false);
    }
  }

  async function removeCredentials() {
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch(endpoint, { method: "DELETE" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not remove credentials");
      setConfigured(false);
      setUpdatedAt(null);
      setConnectedBy(null);
      setSummary(null);
      setSettingsValues(Object.fromEntries((form.settings ?? []).map((s) => [s.key, s.defaultValue])));
      setValues(emptyValues());
      setEditing(false);
      setMessage(typeof data.warning === "string" ? `Removed. ${data.warning}` : "Removed");
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Could not remove credentials");
    } finally {
      setSaving(false);
    }
  }

  async function updateSetting(key: string, nextValue: string) {
    setSaving(true);
    setMessage(null);
    try {
      const res = await fetch(endpoint, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [key]: nextValue }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not update setting");
      if (data.settingsValues && typeof data.settingsValues === "object") setSettingsValues(data.settingsValues);
      if ("summary" in data) setSummary(data.summary ?? null);
      setMessage("Saved");
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Could not update setting");
    } finally {
      setSaving(false);
    }
  }

  const updatedLabel = updatedAt ? new Date(updatedAt).toLocaleString() : null;

  return (
    <div
      className="rounded-xl border p-4"
      style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}
    >
      <div className="mb-3 flex items-start justify-between gap-3">
        <div>
          <div className="text-sm font-medium" style={{ color: "var(--fg-text)" }}>{form.label}</div>
          {(form.description || form.helpUrl) && (
            <div className="mt-1 text-xs leading-5" style={{ color: "var(--fg-text-muted)" }}>
              {form.description}
              {form.helpUrl && (
                <>
                  {form.description ? " " : ""}
                  <a
                    className="underline transition hover:opacity-80"
                    href={form.helpUrl}
                    rel="noreferrer"
                    style={{ color: "var(--fg-accent)" }}
                    target="_blank"
                  >
                    {form.helpLabel || form.helpUrl}
                  </a>
                  .
                </>
              )}
            </div>
          )}
        </div>
        <span
          className="shrink-0 rounded px-1.5 py-0.5 text-[10px]"
          style={{
            background: configured ? "var(--fg-accent-subtle-bg)" : "var(--fg-elevated-border)",
            color: configured ? "var(--fg-accent)" : "var(--fg-text-dim)",
          }}
        >
          {configured ? (isShared ? "Connected" : "Configured") : (isShared ? "Not connected" : "Unconfigured")}
        </span>
      </div>

      {isShared && configured && summary && (
        <div className="mb-2 text-xs font-medium" style={{ color: "var(--fg-text)" }}>
          {summary}
        </div>
      )}

      {updatedLabel && (
        <div className="mb-2 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
          {isShared
            ? `Connected${connectedBy ? ` by ${connectedBy}` : ""} · ${updatedLabel}`
            : `Updated ${updatedLabel}`}
        </div>
      )}

      {isShared && (
        <div className="mb-3 text-[11px] leading-4" style={{ color: "var(--fg-text-dim)" }}>
          {form.workspaces && form.workspaces.length > 0
            ? `Available in: ${form.workspaces.map((w) => w.name).join(", ")}.`
            : canManage
              ? "Not enabled in any workspace yet (turn it on under Workspaces → Settings → Shared connections)."
              : null}
        </div>
      )}

      {form.sessionEnv && isEnabled("sessions.connections") && (
        <div className="mb-3 text-[11px] leading-4" style={{ color: "var(--fg-text-dim)" }}>
          Agents use it through <code>${form.sessionEnv}</code> and never see {isShared ? "the credentials" : "your credentials"}.
        </div>
      )}

      {isShared && canManage && configured && !form.removeOnly && form.settings && form.settings.length > 0 && (
        <div
          className="mb-3 space-y-2.5 rounded-lg border p-3"
          style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-panel)" }}
        >
          {form.settings.map((setting) => {
            const current = settingsValues[setting.key] ?? setting.defaultValue;
            return (
              <div className="flex items-start justify-between gap-3" key={setting.key}>
                <div className="min-w-0">
                  <div className="text-xs font-medium" style={{ color: "var(--fg-text)" }}>{setting.label}</div>
                  {setting.description && (
                    <div className="mt-0.5 text-[11px] leading-4" style={{ color: "var(--fg-text-dim)" }}>
                      {setting.description}
                    </div>
                  )}
                </div>
                {setting.type === "toggle" ? (
                  <Toggle
                    ariaLabel={setting.label}
                    disabled={saving}
                    enabled={current === "true"}
                    onToggle={() => void updateSetting(setting.key, current === "true" ? "false" : "true")}
                  />
                ) : (
                  <select
                    aria-label={setting.label}
                    className="shrink-0 rounded-lg border bg-transparent px-2.5 py-1 text-xs outline-none"
                    disabled={saving}
                    onChange={(e) => void updateSetting(setting.key, e.target.value)}
                    style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
                    value={current}
                  >
                    {(setting.options ?? []).map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                )}
              </div>
            );
          })}
        </div>
      )}

      {canManage && (!configured || editing) && form.fields.length > 0 && (
        <div className={form.fields.length > 1 ? "grid gap-2 sm:grid-cols-2" : "grid gap-2"}>
          {form.fields.map((field) => (
            <input
              aria-label={field.label}
              className="rounded-lg border bg-transparent px-3 py-2 text-sm outline-none"
              disabled={saving}
              key={field.key}
              onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
              autoComplete="off"
              placeholder={field.label}
              style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
              type={field.secret === false ? "text" : "password"}
              value={values[field.key] ?? ""}
            />
          ))}
        </div>
      )}

      {canManage && <div className="mt-3 flex items-center gap-2">
        {form.connectLabel && (
          <a
            className={configured
              ? "rounded-lg border px-3 py-1.5 text-xs font-medium transition hover:opacity-80"
              : "rounded-lg px-3 py-1.5 text-xs font-medium transition hover:opacity-80"}
            href={`${endpoint}/connect`}
            style={configured ? { borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" } : { background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
          >
            {configured ? "Reconnect" : form.connectLabel}
          </a>
        )}
        {!form.connectLabel && !form.removeOnly && (!configured || editing) && (
          <button
            className="rounded-lg px-3 py-1.5 text-xs font-medium transition hover:opacity-80 disabled:opacity-50"
            disabled={saving || !complete}
            onClick={saveCredentials}
            style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
            type="button"
          >
            Save
          </button>
        )}
        {!form.connectLabel && !form.removeOnly && configured && !editing && (
          <button
            className="rounded-lg px-3 py-1.5 text-xs font-medium transition hover:opacity-80 disabled:opacity-50"
            disabled={saving}
            onClick={() => { setEditing(true); setMessage(null); }}
            style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
            type="button"
          >
            Change
          </button>
        )}
        {configured && !editing && form.testable && (
          <button
            className="rounded-lg border px-3 py-1.5 text-xs font-medium transition hover:opacity-80 disabled:opacity-50"
            disabled={saving}
            onClick={testConnection}
            style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
            type="button"
          >
            Test connection
          </button>
        )}
        {configured && editing && (
          <button
            className="rounded-lg border px-3 py-1.5 text-xs font-medium transition hover:opacity-80 disabled:opacity-50"
            disabled={saving}
            onClick={() => { setEditing(false); setValues(emptyValues()); setMessage(null); }}
            style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
            type="button"
          >
            Cancel
          </button>
        )}
        <button
          className="rounded-lg border px-3 py-1.5 text-xs font-medium transition hover:opacity-80 disabled:opacity-50"
          disabled={saving || !configured}
          onClick={removeCredentials}
          style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
          type="button"
        >
          Remove
        </button>
        {message && (
          <span className="text-xs" style={{ color: /^(Saved|Removed|Connected)\b/.test(message) ? "var(--fg-text-muted)" : "var(--fg-accent)" }}>
            {message}
          </span>
        )}
      </div>}
    </div>
  );
}

// ─── Tab: General ───

function formatBuildVersion(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `v${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function GeneralTab({ adminMode, onAdminModeChange, currentUser }: SettingsPanelProps) {
  const { isEnabled } = useFeatures();
  return (
    <div className="space-y-4">
      {/* Account */}
      {currentUser && (
        <div
          className="rounded-xl border p-4"
          style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}
        >
          <div className="flex items-center justify-between">
            <div>
              <div className="text-sm font-medium" style={{ color: "var(--fg-text)" }}>
                {currentUser.email}
              </div>
              <div className="mt-0.5 text-xs" style={{ color: "var(--fg-text-dim)" }}>
                {currentUser.role}
              </div>
            </div>
            <button
              className="rounded-lg border px-3 py-1.5 text-xs font-medium transition hover:opacity-80"
              onClick={() => { clearSessionCache(); clearDecisionsCache(); void dropPushSubscription().then(() => fetch("/api/auth/logout", { method: "POST" })).then(() => { window.location.href = "/login"; }); }}
              style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}
              type="button"
            >
              Sign out
            </button>
          </div>
        </div>
      )}

      {isEnabled("sessions.claude_account") && <ClaudeAccountCard />}
      {isEnabled("sessions.github_grants") && <GitHubAccountCard />}
      {isEnabled("notifications.push") && <PushStatusCard />}

      <PluginSecretsSections />
      <SharedSecretsSections />

      {/* Response passes — verification + message format */}
      {isEnabled("chat.verification") && <ResponsePassesSection />}

      {/* Admin Mode — only visible to users with admin role */}
      {currentUser?.role === "admin" && (
        <div
          className="rounded-xl border p-4"
          style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}
        >
          <div className="flex items-center justify-between">
            <div>
              <div className="text-sm font-medium" style={{ color: "var(--fg-text)" }}>Admin Mode</div>
              <div className="mt-1 text-xs leading-5" style={{ color: "var(--fg-text-muted)" }}>
                Show admin views and tools: agents, workspaces, the dashboard, usage, and debug.
              </div>
            </div>
            <Toggle enabled={adminMode} onToggle={() => onAdminModeChange(!adminMode)} />
          </div>
        </div>
      )}

      {/* Build version — admin only */}
      {currentUser?.role === "admin" && process.env.NEXT_PUBLIC_BUILD_TIMESTAMP && (
        <div className="pt-2 text-center text-xs" style={{ color: "var(--fg-text-dim)" }}>
          <div>{formatBuildVersion(process.env.NEXT_PUBLIC_BUILD_TIMESTAMP)}</div>
          {process.env.NEXT_PUBLIC_BUILD_SHA && (
            <div className="mt-1 font-mono">
              {process.env.NEXT_PUBLIC_BUILD_SHA}
              {process.env.NEXT_PUBLIC_BUILD_BRANCH ? ` @ ${process.env.NEXT_PUBLIC_BUILD_BRANCH}` : ""}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Tab: Display ───

function DisplayTab({ scheme, onSchemeChange, activityLevel, onActivityLevelChange }: { scheme?: string; onSchemeChange?: (s: string) => void; activityLevel?: ActivityLevel; onActivityLevelChange?: (level: ActivityLevel) => void }) {
  const { isEnabled } = useFeatures();
  const branding = useBranding();
  const colorSchemes = getAllColorSchemes(branding);
  const defaultScheme = resolveDefaultScheme(branding);
  const [showDiffs, setShowDiffs] = useState(false);
  const [blurOlderRecent, setBlurOlderRecent] = useState(() => readBlurOlderRecent());

  useEffect(() => {
    loadGoogleFonts();
    const stored = userGet("agents-show-diffs");
    if (stored === "true") setShowDiffs(true);
  }, []);

  useEffect(() => {
    applyBlurOlderRecent(blurOlderRecent);
  }, [blurOlderRecent]);

  function handleDiffToggle() {
    const next = !showDiffs;
    setShowDiffs(next);
    userSet("agents-show-diffs", String(next));
  }

  function handleBlurOlderRecentToggle() {
    const next = !blurOlderRecent;
    setBlurOlderRecent(next);
    writeBlurOlderRecent(next);
  }

  return (
    <div className="space-y-4">
      {/* Diff view toggle */}
      <div
        className="rounded-xl border p-4"
        style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}
      >
        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="text-sm font-medium" style={{ color: "var(--fg-text)" }}>Show diffs on artifact updates</div>
            <div className="mt-1 text-xs leading-5" style={{ color: "var(--fg-text-muted)" }}>
              Review changes before accepting when an agent updates a document.
            </div>
          </div>
          <Toggle enabled={showDiffs} onToggle={handleDiffToggle} />
        </div>
      </div>

      {/* Dim older recent chats toggle */}
      <div
        className="rounded-xl border p-4"
        style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}
      >
        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="text-sm font-medium" style={{ color: "var(--fg-text)" }}>Dim older recent chats</div>
            <div className="mt-1 text-xs leading-5" style={{ color: "var(--fg-text-muted)" }}>
              Fade recent chats untouched for over 2 hours with grayscale avatars; hover or focus restores full contrast.
            </div>
          </div>
          <Toggle
            ariaLabel="Dim older recent chats"
            enabled={blurOlderRecent}
            onToggle={handleBlurOlderRecentToggle}
          />
        </div>
      </div>

      {/* Color scheme picker */}
      <div
        className="rounded-xl border p-4"
        style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}
      >
        <div className="mb-1 text-sm font-medium" style={{ color: "var(--fg-text)" }}>
          Color Scheme
        </div>
        <div className="mb-3 text-xs" style={{ color: "var(--fg-text-dim)" }}>
          Choose a color palette. Light/dark mode works with any scheme.
        </div>
        <div className="grid grid-cols-2 gap-2">
          {colorSchemes.map((s) => {
            const active = (scheme || defaultScheme) === s.id;
            return (
              <button
                key={s.id}
                className="rounded-lg border p-3 text-left transition"
                onClick={() => onSchemeChange?.(s.id)}
                style={{
                  borderColor: active ? "var(--fg-accent)" : "var(--fg-elevated-border)",
                  background: active ? "var(--fg-accent-subtle-bg)" : "var(--fg-page-bg)",
                  outline: active ? "2px solid var(--fg-accent)" : "none",
                  outlineOffset: "-2px",
                }}
                type="button"
              >
                <div className="mb-2 flex gap-1.5">
                  {s.colors.map((c, i) => (
                    <span key={i} className="h-5 w-5 rounded-full" style={{ background: c, boxShadow: "inset 0 0 0 1px rgba(128,128,128,0.2)" }} />
                  ))}
                </div>
                <div className="text-xs font-medium" style={{ color: "var(--fg-text)" }}>{s.label}</div>
                <div className="text-[10px]" style={{ color: "var(--fg-text-muted)" }}>{s.description}</div>
              </button>
            );
          })}
        </div>
      </div>

      <FontSection
        label="Chat"
        description="How chat messages look and behave."
        fontKey="agents-chat-font"
        sizeKey="agents-chat-font-size"
        fontVar="--fg-chat-font"
        sizeVar="--fg-chat-font-size"
        minSize={12}
        maxSize={20}
        previewText="The quick brown fox jumps over the lazy dog. This is how your chat messages will look."
      >
        <div className="mb-3">
          <label className="mb-1 block text-[10px] font-medium uppercase tracking-wider" style={{ color: "var(--fg-text-dim)" }}>
            Chat Activity Style
          </label>
          <select
            className="w-full rounded-lg border bg-transparent px-3 py-2 text-sm outline-none"
            value={activityLevel || DEFAULT_ACTIVITY_LEVEL}
            onChange={(e) => onActivityLevelChange?.(e.target.value as ActivityLevel)}
            style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text)" }}
          >
            {ACTIVITY_LEVELS.map((l) => (
              <option key={l.id} value={l.id} style={{ background: "var(--fg-page-bg)", color: "var(--fg-text)" }}>{l.label}</option>
            ))}
          </select>
          <div className="mt-1.5 text-[11px]" style={{ color: "var(--fg-text-muted)" }}>
            {ACTIVITY_LEVELS.find((l) => l.id === (activityLevel || DEFAULT_ACTIVITY_LEVEL))?.description}
          </div>
        </div>
        {isEnabled("chat.html_replies") && <MessageFormatSetting />}
      </FontSection>
      <FontSection
        label="Editor"
        description="Font for the artifact editor and preview pane."
        fontKey="agents-editor-font"
        sizeKey="agents-editor-font-size"
        fontVar="--fg-editor-font"
        sizeVar="--fg-editor-font-size"
        minSize={12}
        maxSize={24}
        previewText="The quick brown fox jumps over the lazy dog. Writing is thinking on paper."
      />
    </div>
  );
}

// ─── Tab: Plugins ───

type PluginInfo = { name: string; label: string; description?: string; enabled: boolean };

function PluginsTab() {
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch("/api/plugins")
      .then((r) => r.json())
      .then((data) => { setPlugins(data.plugins || []); setLoading(false); })
      .catch(() => setLoading(false));
  }, []);

  if (loading) {
    return (
      <div className="py-8 text-center text-xs" style={{ color: "var(--fg-text-dim)" }}>
        Loading plugins...
      </div>
    );
  }

  if (plugins.length === 0) {
    return (
      <div
        className="rounded-xl border p-6 text-center"
        style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}
      >
        <div className="text-sm" style={{ color: "var(--fg-text-muted)" }}>No plugins available</div>
        <div className="mt-1 text-xs" style={{ color: "var(--fg-text-dim)" }}>
          Add plugin directories to plugins/ to get started.
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="mb-3 text-xs" style={{ color: "var(--fg-text-dim)" }}>
        Plugins are managed in config/plugins.json on the server. Enabling or disabling a plugin requires a server restart.
      </div>
      {plugins.map((p) => (
        <div
          key={p.name}
          className="rounded-xl border p-4"
          style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}
        >
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium" style={{ color: "var(--fg-text)" }}>
              {p.label}
            </span>
            <span
              className="rounded px-1.5 py-0.5 text-[10px]"
              style={{
                background: p.enabled ? "var(--fg-accent-subtle-bg)" : "var(--fg-elevated-border)",
                color: p.enabled ? "var(--fg-accent)" : "var(--fg-text-dim)",
              }}
            >
              {p.enabled ? "Active" : "Available"}
            </span>
          </div>
          {p.description && (
            <div className="mt-1 text-xs" style={{ color: "var(--fg-text-muted)" }}>
              {p.description}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

// ─── Tab: Features ───

const STAGE_BADGE: Record<ClientFeature["stage"], { label: string; bg: string; fg: string } | null> = {
  stable: null,
  beta: { label: "Beta", bg: "var(--fg-accent-subtle-bg)", fg: "var(--fg-accent)" },
  experimental: { label: "Experimental", bg: "var(--fg-error-bg)", fg: "var(--fg-error-text)" },
  deprecated: { label: "Deprecated", bg: "var(--fg-elevated-border)", fg: "var(--fg-text-secondary)" },
};

function featureDepth(feature: ClientFeature, byId: Map<string, ClientFeature>): number {
  let depth = 0;
  for (let p = feature.parent; p && depth < 5; p = byId.get(p)?.parent) depth++;
  return depth;
}

function FeaturesTab() {
  const { loaded, features } = useFeatures();
  const [saving, setSaving] = useState<string | null>(null);
  const byId = new Map(features.map((f) => [f.id, f]));

  // Group by the id's first segment ("feeds.weekly_digest" → "feeds"), parents
  // ahead of their children, so sub-features sit under the feature they extend.
  const groups = new Map<string, ClientFeature[]>();
  const ordered = [...features].sort((a, b) => a.id.localeCompare(b.id));
  for (const f of ordered) {
    const key = f.id.split(".")[0];
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }

  const save = (id: string, enabled: boolean | null) => {
    setSaving(id);
    fetch("/api/features", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, enabled }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => { if (Array.isArray(data?.features)) setFeatures(data.features); })
      .catch(() => {})
      .finally(() => setSaving(null));
  };

  if (!loaded) {
    return <div className="py-8 text-center text-xs" style={{ color: "var(--fg-text-dim)" }}>Loading features...</div>;
  }

  return (
    <div className="space-y-4">
      <div className="text-xs" style={{ color: "var(--fg-text-dim)" }}>
        Turn beta, experimental, and deprecated features on or off for everyone on this install. Changes apply right away.
        Features that are off don&apos;t show up in the app, and their scheduled jobs and agent tools don&apos;t run.
      </div>
      {[...groups.entries()].map(([key, items]) => {
        const root = byId.get(key);
        return (
          <div
            key={key}
            className="rounded-xl border p-4"
            style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}
          >
            {!root && (
              <div className="mb-2 text-[11px] font-medium uppercase tracking-wide" style={{ color: "var(--fg-text-dim)" }}>
                {key}
              </div>
            )}
            <div className="space-y-3">
              {items.map((f) => {
                const badge = STAGE_BADGE[f.stage];
                const parent = f.parent ? byId.get(f.parent) : undefined;
                const blocked = !!parent && !parent.enabled;
                const ownOn = f.override ?? f.enabled;
                return (
                  <div key={f.id} className="flex items-start justify-between gap-3" style={{ paddingLeft: featureDepth(f, byId) * 16, opacity: blocked ? 0.55 : 1 }}>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium" style={{ color: "var(--fg-text)" }}>{f.label}</span>
                        {badge && (
                          <span className="rounded px-1.5 py-0.5 text-[10px]" style={{ background: badge.bg, color: badge.fg }}>{badge.label}</span>
                        )}
                      </div>
                      {f.description && (
                        <div className="mt-0.5 text-xs" style={{ color: "var(--fg-text-muted)" }}>{f.description}</div>
                      )}
                      <div className="mt-1 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
                        {blocked
                          ? `Needs ${parent!.label} on.`
                          : f.override === null
                            ? `Default (${f.enabled ? "on" : "off"}).`
                            : (
                              <>
                                Set by an admin.{" "}
                                <button className="underline" onClick={() => save(f.id, null)} type="button">Reset to default</button>
                              </>
                            )}
                      </div>
                    </div>
                    <div className="shrink-0" style={{ pointerEvents: saving === f.id ? "none" : undefined }} aria-label={`${f.label}: ${ownOn ? "on" : "off"}`}>
                      <Toggle enabled={ownOn} onToggle={() => save(f.id, !ownOn)} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ─── Main Settings Panel ───

const TABS: { id: SettingsTab; label: string }[] = [
  { id: "general", label: "General" },
  { id: "display", label: "Display" },
  { id: "features", label: "Features" },
  { id: "plugins", label: "Plugins" },
];

export function SettingsPanel({ adminMode, onAdminModeChange, currentUser, scheme, onSchemeChange, activityLevel, onActivityLevelChange }: SettingsPanelProps) {
  const [tab, setTab] = useState<SettingsTab>("general");
  const isAdmin = currentUser?.role === "admin";
  const visibleTabs = isAdmin ? TABS : TABS.filter((t) => t.id !== "plugins" && t.id !== "features");

  useEffect(() => {
    if (!isAdmin && (tab === "plugins" || tab === "features")) setTab("general");
  }, [isAdmin, tab]);

  return (
    // flex-1 + min-h-0 (not h-full): the parent section is a flex column, so
    // h-full has no height to resolve against — the panel overflowed and the
    // bottom of long tabs couldn't scroll into view.
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-end gap-1 border-b px-4 pt-1" style={{ borderColor: "var(--fg-elevated-border)" }}>
        {visibleTabs.map((t) => (
          <button
            key={t.id}
            className="relative px-3 py-2 text-xs font-medium transition"
            onClick={() => setTab(t.id)}
            style={{ color: tab === t.id ? "var(--fg-text)" : "var(--fg-text-muted)" }}
            type="button"
          >
            {t.label}
            {tab === t.id && (
              <span
                className="absolute bottom-0 left-0 right-0 h-0.5"
                style={{ background: "var(--fg-accent)" }}
              />
            )}
          </button>
        ))}
      </div>

      {/* Tab content */}
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="mx-auto max-w-2xl">
          {tab === "general" && (
            <GeneralTab adminMode={adminMode} onAdminModeChange={onAdminModeChange} currentUser={currentUser} />
          )}
          {tab === "display" && <DisplayTab scheme={scheme} onSchemeChange={onSchemeChange} activityLevel={activityLevel} onActivityLevelChange={onActivityLevelChange} />}
          {isAdmin && tab === "features" && <FeaturesTab />}
          {isAdmin && tab === "plugins" && <PluginsTab />}
        </div>
      </div>
    </div>
  );
}
