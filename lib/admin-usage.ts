/**
 * Admin Usage & Spend collector + configuration store.
 *
 * Collects subscription quota meters (Claude, Codex, Google/Antigravity, Grok, Kimi)
 * and daily/MTD dollar spend (OpenRouter, Claude overage, Anthropic API, OpenAI API,
 * Grok included credits), backed by a rolling JSONL delta ledger and an encrypted
 * secret store (lib/secrets.ts) with env / local-credential fallbacks.
 */
import crypto from "node:crypto";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { appConfig } from "@/config/app";
import { claudeAccountToken } from "@/lib/claude-account";
import { getDb } from "@/lib/db";
import { isFeatureEnabled } from "@/lib/features";
import { deleteUserPluginSecret, getUserPluginSecret, setUserPluginSecret } from "@/lib/secrets";

export const PROVIDER_IDS = [
  "claude",
  "codex",
  "google",
  "grok",
  "kimi",
  "openrouter",
  "anthropic_api",
  "openai_api",
] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

export const SECRET_NAMES = [
  "openrouter_api_key",
  "openrouter_provisioning_key",
  "anthropic_admin_key",
  "openai_admin_key",
] as const;

export type UsageSecretName = (typeof SECRET_NAMES)[number];

const SECRET_ENV_MAP: Record<UsageSecretName, string> = {
  openrouter_api_key: "OPENROUTER_API_KEY",
  openrouter_provisioning_key: "OPENROUTER_PROVISIONING_KEY",
  anthropic_admin_key: "ANTHROPIC_ADMIN_KEY",
  openai_admin_key: "OPENAI_ADMIN_KEY",
};

export type ProviderConfig = {
  enabled: boolean;
  visibleToMembers: boolean;
  monthlySubUsd: number | null;
  weeklyTokenBudget: number | null;
  weeklyUsdCap: number | null;
  fiveHourUsdCap: number | null;
  planLabel: string | null;
};

export type UsageDashboardConfig = {
  timezone: string;
  defaultDays: 7 | 14 | 30;
  providers: Record<ProviderId, ProviderConfig>;
  paths: {
    aiSpendJson: string | null;
    aiSpendHistory: string | null;
    claudeCredentials: string | null;
    codexSessionsDir: string | null;
    agyBrainDir: string | null;
    agyQuotaSnapshot: string | null;
    piAuthFile: string | null;
    envFile: string | null;
  };
  budgets: {
    dailyUsd: number | null;
    monthlyUsd: number | null;
  };
};

export type UsageSecretMeta = {
  configured: boolean;
  source: "db" | "env" | "env_file" | null;
  updatedAt: string | null;
};

export type ClaudeSubQuota = {
  weekly_pct: number | null;
  weekly_resets_at: string | null;
  five_hour_pct: number | null;
  five_hour_resets_at: string | null;
  scoped: Array<{ name: string; pct: number | null; resets_at: string | null }>;
  plan: string | null;
  overage: {
    enabled: boolean;
    used_usd: number | null;
    limit_usd: number | null;
    pct: number | null;
  } | null;
  stale: boolean;
  error: string | null;
};

export type CodexSubQuota = {
  weekly_pct: number | null;
  weekly_resets_at: string | null;
  five_hour_pct: number | null;
  five_hour_resets_at: string | null;
  plan: string | null;
  as_of: string | null;
  credits: { has_credits?: boolean; unlimited?: boolean; balance?: number | null } | null;
  stale: boolean;
  error: string | null;
};

export type GoogleUsageSummary = {
  today_tokens: number;
  today_usd_equiv: number;
  five_hour_tokens: number;
  five_hour_usd_equiv: number;
  five_hour_pct: number | null;
  five_hour_resets_at: string | null;
  five_hour_usd_cap: number | null;
  week_tokens: number;
  week_usd_equiv: number;
  mtd_tokens: number;
  mtd_usd_equiv: number;
  period_tokens: number;
  week_calls: number;
  mtd_calls: number;
  weekly_pct: number | null;
  weekly_resets_at: string | null;
  weekly_usd_cap: number | null;
  weekly_token_budget: number | null;
  estimated: boolean;
  quota_as_of: string | null;
  scoped: Array<{ name: string; pct: number | null; resets_at: string | null }>;
  daily_tokens: number[];
  by_model: Array<{ model: string; tokens: number; usd_equiv: number; calls: number }>;
  plan: string | null;
  sources: string[];
  stale: boolean;
  error: string | null;
};

export type GrokSubQuota = {
  monthly_used_usd: number | null;
  monthly_limit_usd: number | null;
  pct: number | null;
  period_end: string | null;
  weekly: { pct: number | null; ends_at: string | null } | null;
  stale: boolean;
  error: string | null;
};

export type KimiSubQuota = {
  weekly_used: number | null;
  weekly_limit: number | null;
  weekly_remaining: number | null;
  pct: number | null;
  weekly_resets_at: string | null;
  five_hour_pct: number | null;
  five_hour_used: number | null;
  five_hour_limit: number | null;
  five_hour_resets_at: string | null;
  plan: string | null;
  stale: boolean;
  error: string | null;
};

export type SpendSeries = {
  key: string;
  label: string;
  color: string;
  usd: Array<number | null>;
  today_usd: number | null;
  week_usd: number | null;
  period_usd: number | null;
  mtd_usd: number | null;
  source: "api" | "activity" | "delta" | "external" | "quota" | "unconfigured";
  needs_key?: string | null;
  kind?: "real" | "included_credits" | "quota";
  note?: string | null;
  models?: Record<string, number>;
};

export type UsageSnapshot = {
  generated_at: string;
  claude_token_fingerprint?: string | null;
  cached: boolean;
  days_count: number;
  subs: {
    claude: ClaudeSubQuota;
    codex: CodexSubQuota;
    google: GoogleUsageSummary;
    grok: GrokSubQuota;
    kimi: KimiSubQuota;
  };
  daily: {
    days: string[];
    totals_by_day: number[];
    series: Record<string, SpendSeries>;
  };
  totals: {
    today_usd: number | null;
    week_usd: number | null;
    period_usd: number | null;
    avg_daily_usd: number | null;
    mtd_usd: number | null;
    projected_month_usd: number | null;
    subscriptions_monthly_usd: number | null;
    all_in_mtd_usd: number | null;
    all_in_projected_usd: number | null;
  };
  openrouter_credits: {
    total: number | null;
    used: number | null;
    remaining: number | null;
    pct_used: number | null;
    daily_burn_usd?: number | null;
    days_left?: number | null;
  } | null;
  openrouter_limit?: {
    limit_usd: number;
    used_usd: number;
    remaining_usd: number;
    pct_used: number;
    reset_interval: string | null;
    resets_at: string | null;
    keys_with_limit?: number;
  } | null;
  errors: string[];
};

type LedgerEntry = { ts: string; counters: Record<string, number> };

const PLUGIN_SECRET_NS = "admin-usage";
const CACHE_TTL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;

function dataDir(): string {
  return process.env.DATA_DIR || appConfig.paths.dataDir || ".data";
}

function configFilePath(): string {
  return path.join(dataDir(), "admin-usage-config.json");
}

function cacheFilePath(): string {
  return path.join(dataDir(), "admin-usage-cache.json");
}

function ledgerFilePath(): string {
  return path.join(dataDir(), "admin-usage-history.jsonl");
}

export const DEFAULT_GOOGLE_WEEKLY_USD_CAP = 250;
export const DEFAULT_GOOGLE_FIVE_HOUR_USD_CAP = 40;

export function defaultUsageConfig(): UsageDashboardConfig {
  return {
    timezone: "America/New_York",
    defaultDays: 7,
    providers: {
      claude: { enabled: true, visibleToMembers: true, monthlySubUsd: null, weeklyTokenBudget: null, weeklyUsdCap: null, fiveHourUsdCap: null, planLabel: null },
      codex: { enabled: true, visibleToMembers: false, monthlySubUsd: null, weeklyTokenBudget: null, weeklyUsdCap: null, fiveHourUsdCap: null, planLabel: null },
      google: {
        enabled: true,
        visibleToMembers: false,
        monthlySubUsd: null,
        weeklyTokenBudget: null,
        weeklyUsdCap: DEFAULT_GOOGLE_WEEKLY_USD_CAP,
        fiveHourUsdCap: DEFAULT_GOOGLE_FIVE_HOUR_USD_CAP,
        planLabel: "AI Ultra",
      },
      grok: { enabled: true, visibleToMembers: false, monthlySubUsd: null, weeklyTokenBudget: null, weeklyUsdCap: null, fiveHourUsdCap: null, planLabel: null },
      kimi: { enabled: true, visibleToMembers: false, monthlySubUsd: null, weeklyTokenBudget: null, weeklyUsdCap: null, fiveHourUsdCap: null, planLabel: null },
      openrouter: { enabled: true, visibleToMembers: false, monthlySubUsd: null, weeklyTokenBudget: null, weeklyUsdCap: null, fiveHourUsdCap: null, planLabel: null },
      anthropic_api: { enabled: true, visibleToMembers: false, monthlySubUsd: null, weeklyTokenBudget: null, weeklyUsdCap: null, fiveHourUsdCap: null, planLabel: null },
      openai_api: { enabled: true, visibleToMembers: false, monthlySubUsd: null, weeklyTokenBudget: null, weeklyUsdCap: null, fiveHourUsdCap: null, planLabel: null },
    },
    paths: {
      aiSpendJson: null,
      aiSpendHistory: null,
      claudeCredentials: null,
      codexSessionsDir: null,
      agyBrainDir: null,
      agyQuotaSnapshot: null,
      piAuthFile: null,
      envFile: null,
    },
    budgets: {
      dailyUsd: null,
      monthlyUsd: null,
    },
  };
}

function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function nonNegNumberOrNull(value: unknown): number | null {
  const n = numberOrNull(value);
  return n !== null && n >= 0 ? n : null;
}

function roundMoney(value: number | null): number | null {
  return value === null ? null : Math.round((value + Number.EPSILON) * 100) / 100;
}

function cleanStr(value: unknown, maxLen = 240): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

function resolveUserPath(value: string | null | undefined, fallback: string): string {
  const raw = value && value.trim() ? value.trim() : fallback;
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/")) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

function realish(p: string): string {
  const abs = path.resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    return parent === abs ? abs : path.join(realish(parent), path.basename(abs));
  }
}

/** Confines admin-configured local paths (with symlinks resolved) to the service user's home directory or DATA_DIR. */
export function isAllowedUsagePath(candidate: string): boolean {
  const expanded = candidate === "~" ? os.homedir() : candidate.startsWith("~/") ? path.join(os.homedir(), candidate.slice(2)) : candidate;
  const resolved = realish(expanded);
  const allowedRoots = [realish(os.homedir()), realish(dataDir())];
  return allowedRoots.some((root) => resolved === root || resolved.startsWith(root + path.sep));
}

/** Returns any submitted `paths.*` keys whose values point outside HOME or DATA_DIR. */
export function findDisallowedUsagePaths(raw: unknown): string[] {
  if (!raw || typeof raw !== "object") return [];
  const paths = (raw as { paths?: unknown }).paths;
  if (!paths || typeof paths !== "object") return [];
  const bad: string[] = [];
  for (const [k, v] of Object.entries(paths as Record<string, unknown>)) {
    if (typeof v !== "string" || !v.trim()) continue;
    if (!isAllowedUsagePath(v.trim())) bad.push(k);
  }
  return bad;
}

function cleanSafePath(value: unknown, maxLen = 300): string | null {
  const s = cleanStr(value, maxLen);
  if (!s) return null;
  return isAllowedUsagePath(s) ? s : null;
}

export function normalizeUsageConfig(raw: unknown): UsageDashboardConfig {
  const base = defaultUsageConfig();
  if (!raw || typeof raw !== "object") return base;
  const obj = raw as Record<string, unknown>;

  if (typeof obj.timezone === "string" && obj.timezone.trim()) {
    try {
      Intl.DateTimeFormat("en-CA", { timeZone: obj.timezone.trim() });
      base.timezone = obj.timezone.trim();
    } catch { /* keep default */ }
  }
  if (obj.defaultDays === 7 || obj.defaultDays === 14 || obj.defaultDays === 30) {
    base.defaultDays = obj.defaultDays;
  }

  const rawProviders = obj.providers && typeof obj.providers === "object" ? (obj.providers as Record<string, unknown>) : {};
  for (const id of PROVIDER_IDS) {
    const p = rawProviders[id];
    if (!p || typeof p !== "object") continue;
    const rec = p as Record<string, unknown>;
    base.providers[id] = {
      enabled: typeof rec.enabled === "boolean" ? rec.enabled : base.providers[id].enabled,
      visibleToMembers: typeof rec.visibleToMembers === "boolean" ? rec.visibleToMembers : base.providers[id].visibleToMembers,
      monthlySubUsd: nonNegNumberOrNull(rec.monthlySubUsd),
      weeklyTokenBudget: nonNegNumberOrNull(rec.weeklyTokenBudget),
      weeklyUsdCap: Object.hasOwn(rec, "weeklyUsdCap") ? nonNegNumberOrNull(rec.weeklyUsdCap) : base.providers[id].weeklyUsdCap,
      fiveHourUsdCap: Object.hasOwn(rec, "fiveHourUsdCap") ? nonNegNumberOrNull(rec.fiveHourUsdCap) : base.providers[id].fiveHourUsdCap,
      planLabel: cleanStr(rec.planLabel, 60) ?? base.providers[id].planLabel,
    };
  }

  const rawPaths = obj.paths && typeof obj.paths === "object" ? (obj.paths as Record<string, unknown>) : {};
  base.paths = {
    aiSpendJson: cleanSafePath(rawPaths.aiSpendJson),
    aiSpendHistory: cleanSafePath(rawPaths.aiSpendHistory),
    claudeCredentials: cleanSafePath(rawPaths.claudeCredentials),
    codexSessionsDir: cleanSafePath(rawPaths.codexSessionsDir),
    agyBrainDir: cleanSafePath(rawPaths.agyBrainDir),
    agyQuotaSnapshot: cleanSafePath(rawPaths.agyQuotaSnapshot),
    piAuthFile: cleanSafePath(rawPaths.piAuthFile),
    envFile: cleanSafePath(rawPaths.envFile),
  };

  const rawBudgets = obj.budgets && typeof obj.budgets === "object" ? (obj.budgets as Record<string, unknown>) : {};
  base.budgets = {
    dailyUsd: nonNegNumberOrNull(rawBudgets.dailyUsd),
    monthlyUsd: nonNegNumberOrNull(rawBudgets.monthlyUsd),
  };

  return base;
}

export async function readUsageConfig(): Promise<UsageDashboardConfig> {
  try {
    const raw = JSON.parse(await fs.readFile(configFilePath(), "utf8"));
    return normalizeUsageConfig(raw);
  } catch {
    return defaultUsageConfig();
  }
}

async function atomicWriteJson(file: string, data: unknown, mode?: number): Promise<void> {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, mode ? { mode } : undefined);
  await fs.rename(tmp, file);
}

export async function writeUsageConfig(input: unknown): Promise<UsageDashboardConfig> {
  const normalized = normalizeUsageConfig(input);
  await atomicWriteJson(configFilePath(), normalized, 0o600);
  return normalized;
}

// ── Env & Encrypted Secret Resolution ───────────────────────────────────

export function parseEnvFile(content: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      const q = value[0];
      value = value.slice(1, -1);
      if (q === '"') value = value.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    env[m[1]] = value;
  }
  return env;
}

async function loadEnvFileMap(cfg: UsageDashboardConfig): Promise<Record<string, string>> {
  const envPath = resolveUserPath(cfg.paths.envFile, path.join(os.homedir(), ".env"));
  try {
    return parseEnvFile(await fs.readFile(envPath, "utf8"));
  } catch {
    return {};
  }
}

function splitKeys(raw: string | undefined | null): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))];
}

function getDbAdminSecret(name: UsageSecretName): { value: string; updatedAt: string } | null {
  try {
    const row = getDb()
      .prepare("SELECT user_id FROM user_plugin_secrets WHERE plugin = ? AND name = ? ORDER BY updated_at DESC LIMIT 1")
      .get(PLUGIN_SECRET_NS, name) as { user_id: number } | undefined;
    if (!row) return null;
    const secret = getUserPluginSecret<{ value?: string } | string>(row.user_id, PLUGIN_SECRET_NS, name);
    if (!secret) return null;
    const value = typeof secret.value === "string" ? secret.value : secret.value?.value;
    return value && value.trim() ? { value: value.trim(), updatedAt: secret.updatedAt } : null;
  } catch {
    return null;
  }
}

export async function getUsageSecretsMeta(cfg: UsageDashboardConfig): Promise<Record<UsageSecretName, UsageSecretMeta>> {
  const envFile = await loadEnvFileMap(cfg);
  const out = {} as Record<UsageSecretName, UsageSecretMeta>;
  for (const name of SECRET_NAMES) {
    const dbHit = getDbAdminSecret(name);
    if (dbHit) {
      out[name] = { configured: true, source: "db", updatedAt: dbHit.updatedAt };
      continue;
    }
    const envVar = SECRET_ENV_MAP[name];
    if (process.env[envVar] || process.env[`${envVar}S`]) {
      out[name] = { configured: true, source: "env", updatedAt: null };
      continue;
    }
    if (envFile[envVar] || envFile[`${envVar}S`]) {
      out[name] = { configured: true, source: "env_file", updatedAt: null };
      continue;
    }
    out[name] = { configured: false, source: null, updatedAt: null };
  }
  return out;
}

export function updateUsageSecrets(userId: number, patch: Partial<Record<UsageSecretName, string | null>>): void {
  for (const name of SECRET_NAMES) {
    if (!Object.prototype.hasOwnProperty.call(patch, name)) continue;
    const raw = patch[name];
    if (raw === null || (typeof raw === "string" && raw.trim() === "")) {
      // Remove any saved admin-usage rows for this key so clearing works regardless of which admin saved it.
      try {
        getDb().prepare("DELETE FROM user_plugin_secrets WHERE plugin = ? AND name = ?").run(PLUGIN_SECRET_NS, name);
      } catch {
        deleteUserPluginSecret(userId, PLUGIN_SECRET_NS, name);
      }
    } else if (typeof raw === "string" && raw.trim()) {
      setUserPluginSecret(userId, PLUGIN_SECRET_NS, name, { value: raw.trim() });
    }
  }
}

function resolveSecretKeys(name: UsageSecretName, envFile: Record<string, string>): string[] {
  const dbHit = getDbAdminSecret(name);
  if (dbHit) return splitKeys(dbHit.value);
  const envVar = SECRET_ENV_MAP[name];
  const fromProc = [...splitKeys(process.env[envVar]), ...splitKeys(process.env[`${envVar}S`])];
  if (fromProc.length) return [...new Set(fromProc)];
  return [...new Set([...splitKeys(envFile[envVar]), ...splitKeys(envFile[`${envVar}S`])])];
}

// ── Date & HTTP Helpers ─────────────────────────────────────────────────

export function tzDate(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

export function calendarDays(count: number, timeZone: string, now = new Date()): string[] {
  const [y, m, d] = tzDate(now, timeZone).split("-").map(Number);
  return Array.from({ length: count }, (_, i) => {
    const dt = new Date(Date.UTC(y, m - 1, d - (count - i - 1), 12));
    return dt.toISOString().slice(0, 10);
  });
}

function daysInMonth(year: number, month1Based: number): number {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

async function readJsonFile<T = unknown>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

export class UsageHttpError extends Error {
  readonly status: number;
  readonly retryAfter: string | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;

  constructor(
    status: number,
    retryAfter: string | null,
    errorCode: string | null = null,
    errorMessage: string | null = null,
  ) {
    super(`HTTP ${status}`);
    this.status = status;
    this.retryAfter = retryAfter;
    this.errorCode = errorCode;
    this.errorMessage = errorMessage;
  }
}

function parseHttpErrorBody(bodyText: string): { errorCode: string | null; errorMessage: string | null } {
  if (!bodyText) return { errorCode: null, errorMessage: null };
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const errObj = (parsed.error && typeof parsed.error === "object" ? parsed.error : null) as Record<string, unknown> | null;
    const details = (errObj?.details && typeof errObj.details === "object" ? errObj.details : null) as Record<string, unknown> | null;
    const errorCode =
      cleanStr(details?.error_code, 120) ??
      cleanStr(errObj?.error_code, 120) ??
      cleanStr(errObj?.code, 120) ??
      cleanStr(parsed.error_code, 120);
    const errorMessage = cleanStr(errObj?.message, 240) ?? cleanStr(parsed.message, 240);
    return { errorCode, errorMessage };
  } catch {
    return { errorCode: null, errorMessage: null };
  }
}

async function fetchJsonWithTimeout<T = Record<string, unknown>>(url: string | URL, init: RequestInit = {}): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      const { errorCode, errorMessage } = parseHttpErrorBody(bodyText);
      throw new UsageHttpError(res.status, res.headers.get("Retry-After"), errorCode, errorMessage);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

function keyHash(key: string): string {
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 8);
}

function findNested(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== "object") return null;
  const rec = obj as Record<string, unknown>;
  if (Object.hasOwn(rec, key)) return rec[key];
  for (const val of Object.values(rec)) {
    const found = findNested(val, key);
    if (found !== null) return found;
  }
  return null;
}

function moneyValue(value: unknown): number | null {
  if (typeof value === "number" || typeof value === "string") return numberOrNull(value);
  if (!value || typeof value !== "object") return null;
  const rec = value as Record<string, unknown>;
  for (const k of ["amount", "value", "usd", "amount_usd", "units", "val"]) {
    const parsed = numberOrNull(rec[k]);
    if (parsed !== null) return parsed;
  }
  return null;
}

function isoFromEpochSeconds(value: unknown): string | null {
  const n = numberOrNull(value);
  return n === null ? null : new Date(n * 1000).toISOString();
}

function sumSeries(seriesList: Array<Array<number | null>>): Array<number | null> {
  if (!seriesList.length) return [];
  return seriesList[0].map((_, idx) => {
    const known = seriesList.map((s) => s[idx]).filter((v): v is number => v !== null);
    return known.length ? roundMoney(known.reduce((a, b) => a + b, 0)) : null;
  });
}

function knownSum(values: Array<number | null | undefined>): number | null {
  const known = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  return known.length ? roundMoney(known.reduce((a, b) => a + b, 0)) : null;
}

function seriesSum(series: Array<number | null> | null | undefined): number | null {
  if (!Array.isArray(series)) return null;
  return knownSum(series);
}

// ── External Collector Fallback (optional external ai-spend.json) ──

type ExternalAiSpend = {
  generated_at?: string;
  subs?: Record<string, Record<string, unknown>>;
  daily?: { days?: string[]; series?: Record<string, Record<string, unknown>> };
  openrouter_credits?: { total?: number | null; used?: number | null; remaining?: number | null };
};

async function readExternalSpend(cfg: UsageDashboardConfig): Promise<ExternalAiSpend | null> {
  if (!cfg.paths.aiSpendJson) return null;
  return readJsonFile<ExternalAiSpend>(resolveUserPath(cfg.paths.aiSpendJson, ""));
}

// ── Provider Collectors ─────────────────────────────────────────────────

// Read-only lookup from ~/.pi/agent/auth.json; never refreshes tokens because xAI rotates refresh tokens on every refresh.
async function getPiProviderToken(piAuthPath: string, provider: string): Promise<{ access: string }> {
  const auth = (await readJsonFile<Record<string, { access?: string; expires?: number }>>(piAuthPath)) || {};
  const token = auth[provider];
  if (!token?.access) throw new Error("missing credentials");
  const expires = numberOrNull(token.expires);
  if (expires !== null && expires < Date.now() + 60_000) {
    throw new Error("token expired (run pi /login)");
  }
  return { access: token.access };
}

/** Returns only the requesting user's connected Claude OAuth token. */
export function resolveAdminClaudeToken(userId?: number | null): string | null {
  if (typeof userId !== "number" || !isFeatureEnabled("sessions.claude_account")) return null;
  return claudeAccountToken(userId);
}

export type UserClaudeQuota = {
  featureEnabled: boolean;
  connected: boolean;
  weekly_pct: number | null;
  weekly_resets_at: string | null;
  five_hour_pct: number | null;
  five_hour_resets_at: string | null;
  scoped: Array<{ name: string; pct: number | null; resets_at: string | null }>;
  plan: string | null;
  overage: {
    enabled: boolean;
    pct: number | null;
  } | null;
  stale: boolean;
  error: string | null;
};

const USER_CLAUDE_REFRESH_COOLDOWN_MS = 60_000;
const CLAUDE_RATE_LIMIT_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_CLAUDE_429_COOLDOWN_MS = 60 * 60 * 1000;
const CLAUDE_RECONNECT_ERROR = "Reconnect your Claude account in Settings";
export const CLAUDE_SCOPE_INSUFFICIENT_ERROR =
  "Connected Claude setup-token lacks quota-read scope (user:profile)";
type ClaudeFetcher = <T = Record<string, unknown>>(url: string | URL, init?: RequestInit) => Promise<T>;
type ClaudeQuotaCacheEntry = {
  at: number;
  quota?: ClaudeSubQuota;
  lastGood?: ClaudeSubQuota;
  cooldownUntil: number;
  authFailed?: boolean;
  scopeInsufficient?: boolean;
  pending?: Promise<ClaudeSubQuota>;
};
type UsageCacheState = {
  claudeQuotaCache: Map<string, ClaudeQuotaCacheEntry>;
  memoryCache: Map<string, { at: number; snapshot: UsageSnapshot }>;
  inFlight: Map<string, Promise<UsageSnapshot>>;
  generation: number;
};
const usageCacheGlobal = globalThis as typeof globalThis & { __agentsUsageCache?: UsageCacheState };
const usageCache = (usageCacheGlobal.__agentsUsageCache ??= {
  claudeQuotaCache: new Map(), memoryCache: new Map(), inFlight: new Map(), generation: 0,
});
const { claudeQuotaCache, memoryCache, inFlight } = usageCache;

function claudeTokenFingerprint(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function hasClaudeMeters(quota?: Partial<ClaudeSubQuota> | null): boolean {
  return quota?.weekly_pct != null || quota?.five_hour_pct != null;
}

function emptyClaudeQuota(): ClaudeSubQuota {
  return { weekly_pct: null, weekly_resets_at: null, five_hour_pct: null, five_hour_resets_at: null,
    scoped: [], plan: null, overage: null, stale: true, error: null };
}

type ClaudeCredentials = { claudeAiOauth?: { accessToken?: string; subscriptionType?: string; rateLimitTier?: string } } | null;

async function readClaudeCredentials(cfg: UsageDashboardConfig): Promise<ClaudeCredentials> {
  const credPath = resolveUserPath(cfg.paths.claudeCredentials, path.join(os.homedir(), ".claude", ".credentials.json"));
  return readJsonFile<ClaudeCredentials>(credPath);
}

export function invalidateUserClaudeCache(userId: number): void {
  const token = claudeAccountToken(userId);
  const entry = token ? claudeQuotaCache.get(claudeTokenFingerprint(token)) : null;
  // Keep in-flight work, last-good meters and rate-limit cooldowns across reconnect refreshes.
  if (entry) entry.at = 0;
}

function isClaudeScopeInsufficientError(err: unknown, status: number): boolean {
  if (status !== 403) return false;
  if (err instanceof UsageHttpError) {
    if (err.errorCode === "oauth_scope_insufficient") return true;
    if (err.errorMessage && /does not meet scope requirement/i.test(err.errorMessage)) return true;
  }
  const msg = err instanceof Error ? err.message : "";
  return /oauth_scope_insufficient|does not meet scope requirement/i.test(msg);
}

async function collectClaudeTokenQuota(
  token: string,
  fetchUsage: ClaudeFetcher,
  fallback?: ClaudeSubQuota | null,
  force = false,
): Promise<ClaudeSubQuota> {
  const fingerprint = claudeTokenFingerprint(token);
  let entry = claudeQuotaCache.get(fingerprint);
  if (!entry) {
    entry = { at: 0, cooldownUntil: 0 };
    claudeQuotaCache.set(fingerprint, entry);
  }
  if (!entry.authFailed && !entry.scopeInsufficient && !entry.lastGood && hasClaudeMeters(fallback)) {
    entry.lastGood = { ...fallback! };
    if (entry.quota?.stale) entry.quota = { ...entry.lastGood, stale: true, error: null };
  }
  if (entry.pending) return entry.pending;
  if (entry.quota && (Date.now() < entry.cooldownUntil ||
      Date.now() - entry.at < (force ? USER_CLAUDE_REFRESH_COOLDOWN_MS : CACHE_TTL_MS))) {
    return entry.quota;
  }
  const state = entry;
  const job = (async (): Promise<ClaudeSubQuota> => {
    try {
      const body = await fetchUsage<Record<string, unknown>>("https://api.anthropic.com/api/oauth/usage", {
        headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20", "Content-Type": "application/json" },
      });
      const quota = { ...parseAnthropicOAuthUsageResponse(body), stale: false, error: null };
      if (hasClaudeMeters(quota)) state.lastGood = quota;
      state.cooldownUntil = 0;
      state.authFailed = false;
      state.scopeInsufficient = false;
      state.quota = quota;
    } catch (err) {
      const status = err instanceof UsageHttpError ? err.status : Number((err instanceof Error ? err.message : "").match(/^HTTP (\d{3})\b/)?.[1]);
      const scopeError = isClaudeScopeInsufficientError(err, status);
      const authError = (status === 401 || status === 403) && !scopeError;
      const transient = !status || status === 429 || status >= 500;
      if (status === 429) {
        const retryAfter = err instanceof UsageHttpError ? err.retryAfter : null;
        const seconds = retryAfter?.trim() ? Number(retryAfter) : NaN;
        const retryAfterMs = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter || "") - Date.now();
        state.cooldownUntil = Date.now() + Math.min(MAX_CLAUDE_429_COOLDOWN_MS,
          Math.max(CLAUDE_RATE_LIMIT_COOLDOWN_MS, retryAfterMs || 0));
      }
      const good = transient ? state.lastGood : null;
      if (scopeError) {
        state.lastGood = undefined;
        state.authFailed = false;
        state.scopeInsufficient = true;
      } else if (authError) {
        state.lastGood = undefined;
        state.scopeInsufficient = false;
        state.authFailed = true;
      }
      state.quota = {
        ...(good || emptyClaudeQuota()), stale: true,
        error: state.scopeInsufficient ? CLAUDE_SCOPE_INSUFFICIENT_ERROR :
          state.authFailed ? CLAUDE_RECONNECT_ERROR :
          good ? null : status === 429 ? "Rate limited — retrying later" : status ? `HTTP ${status}` : "Quota temporarily unavailable",
      };
    }
    state.at = Date.now();
    return state.quota!;
  })().finally(() => { if (state.pending === job) state.pending = undefined; });
  state.pending = job;
  return job;
}

/** Parses Anthropic's /api/oauth/usage payload into normalized quota meters. */
export function parseAnthropicOAuthUsageResponse(
  body: Record<string, unknown>,
): Omit<ClaudeSubQuota, "stale" | "error"> {
  const limits = Array.isArray(body.limits) ? (body.limits as Array<Record<string, unknown>>) : [];
  const weeklyLimits = limits.filter((l) => l.group === "weekly");
  const weeklyAll = weeklyLimits.find((l) => l.kind === "weekly_all");
  const scoped = weeklyLimits
    .filter((l) => l.kind === "weekly_scoped")
    .map((l) => ({
      name: String(((l.scope as Record<string, unknown>)?.model as Record<string, unknown>)?.display_name || "Scoped"),
      pct: numberOrNull(l.percent),
      resets_at: typeof l.resets_at === "string" ? l.resets_at : null,
    }));
  const extra = (body.extra_usage || {}) as Record<string, unknown>;
  const decimals = numberOrNull(extra.decimal_places) ?? 2;
  const div = 10 ** decimals;
  const usedCredits = numberOrNull(extra.used_credits);
  const monthlyLimit = numberOrNull(extra.monthly_limit);
  const sevenDay = (body.seven_day || {}) as Record<string, unknown>;
  const fiveHour = (body.five_hour || {}) as Record<string, unknown>;
  return {
    weekly_pct: numberOrNull(sevenDay.utilization ?? weeklyAll?.percent),
    weekly_resets_at: (typeof sevenDay.resets_at === "string" ? sevenDay.resets_at : null) ?? (typeof weeklyAll?.resets_at === "string" ? weeklyAll.resets_at : null),
    five_hour_pct: numberOrNull(fiveHour.utilization),
    five_hour_resets_at: typeof fiveHour.resets_at === "string" ? fiveHour.resets_at : null,
    scoped,
    plan: null,
    overage: {
      enabled: Boolean(extra.is_enabled),
      used_usd: usedCredits === null ? null : roundMoney(usedCredits / div),
      limit_usd: monthlyLimit === null ? null : roundMoney(monthlyLimit / div),
      pct: numberOrNull(extra.utilization),
    },
  };
}

/** Fetches a single user's connected Claude Code OAuth quota with strict per-user cache isolation and no USD or server-credential fallback. */
export async function collectUserClaudeQuota(
  userId: number,
  opts: {
    force?: boolean;
    fetchUsage?: <T = Record<string, unknown>>(url: string | URL, init?: RequestInit) => Promise<T>;
  } = {},
): Promise<UserClaudeQuota> {
  const baseEmpty: UserClaudeQuota = {
    featureEnabled: false,
    connected: false,
    weekly_pct: null,
    weekly_resets_at: null,
    five_hour_pct: null,
    five_hour_resets_at: null,
    scoped: [],
    plan: null,
    overage: null,
    stale: false,
    error: null,
  };
  if (!isFeatureEnabled("sessions.claude_account")) return baseEmpty;
  const token = claudeAccountToken(userId);
  if (!token) return { ...baseEmpty, featureEnabled: true };

  const parsed = await collectClaudeTokenQuota(token, opts.fetchUsage ?? fetchJsonWithTimeout, null, opts.force);
  return {
    featureEnabled: true, connected: true,
    weekly_pct: parsed.weekly_pct, weekly_resets_at: parsed.weekly_resets_at,
    five_hour_pct: parsed.five_hour_pct, five_hour_resets_at: parsed.five_hour_resets_at,
    scoped: parsed.scoped, plan: parsed.plan,
    overage: parsed.overage ? { enabled: parsed.overage.enabled, pct: parsed.overage.pct } : null,
    stale: parsed.stale, error: parsed.error,
  };
}

export async function collectClaude(
  cfg: UsageDashboardConfig,
  ext: ExternalAiSpend | null,
  errors: string[],
  userId?: number | null,
  fetchUsage: ClaudeFetcher = fetchJsonWithTimeout,
  credentials?: ClaudeCredentials,
): Promise<ClaudeSubQuota> {
  const empty = emptyClaudeQuota();
  if (!cfg.providers.claude.enabled) return { ...empty, stale: false };
  const creds = credentials === undefined ? await readClaudeCredentials(cfg) : credentials;
  const fileToken = creds?.claudeAiOauth?.accessToken || null;
  const userToken = resolveAdminClaudeToken(userId);
  const isLocalToken = !userToken || (fileToken !== null && claudeTokenFingerprint(userToken) === claudeTokenFingerprint(fileToken));

  const fallback = (ext?.subs?.claude || null) as Partial<ClaudeSubQuota> | null;
  const normalizedFallback: ClaudeSubQuota | null = fallback ? {
    weekly_pct: numberOrNull(fallback.weekly_pct),
    weekly_resets_at: typeof fallback.weekly_resets_at === "string" ? fallback.weekly_resets_at : null,
    five_hour_pct: numberOrNull(fallback.five_hour_pct),
    five_hour_resets_at: typeof fallback.five_hour_resets_at === "string" ? fallback.five_hour_resets_at : null,
    scoped: Array.isArray(fallback.scoped) ? fallback.scoped : [],
    plan: typeof fallback.plan === "string" ? fallback.plan : null,
    overage: fallback.overage || null, stale: Boolean(fallback.stale), error: null,
  } : null;
  const localPlan = cfg.providers.claude.planLabel ||
    [creds?.claudeAiOauth?.subscriptionType, creds?.claudeAiOauth?.rateLimitTier].filter(Boolean).join(" / ") || null;

  const collectLocal = async (): Promise<ClaudeSubQuota | null> => {
    if (!fileToken) {
      return normalizedFallback;
    }
    let seed = normalizedFallback;
    if (!hasClaudeMeters(seed)) {
      const disk = await readJsonFile<UsageSnapshot>(cacheFilePath());
      if (disk && (!disk.claude_token_fingerprint || disk.claude_token_fingerprint === claudeTokenFingerprint(fileToken))) {
        seed = disk.subs?.claude || null;
      }
    }
    const quota = await collectClaudeTokenQuota(fileToken, fetchUsage, seed);
    const error = quota.error === CLAUDE_RECONNECT_ERROR
      ? "Server Claude credentials expired (run claude auth login)" : quota.error;
    return { ...quota, error, plan: localPlan || quota.plan || seed?.plan || null };
  };

  if (isLocalToken) {
    const local = await collectLocal();
    if (!local) {
      errors.push("claude: no local credentials");
      return { ...empty, error: "no local credentials" };
    }
    if (local.error) errors.push(`claude: ${local.error}`);
    return local;
  }

  const quota = await collectClaudeTokenQuota(userToken!, fetchUsage, null);
  // Fall back to server credentials when an admin's personal setup-token lacks user:profile scope.
  if (quota.error === CLAUDE_SCOPE_INSUFFICIENT_ERROR) {
    const serverFallback = await collectLocal();
    if (serverFallback && (hasClaudeMeters(serverFallback) || serverFallback.overage?.used_usd != null)) {
      if (serverFallback.error) errors.push(`claude: ${serverFallback.error}`);
      return serverFallback;
    }
  }
  if (quota.error) errors.push(`claude: ${quota.error}`);
  return { ...quota, plan: cfg.providers.claude.planLabel || quota.plan || null };
}

function resolveCodexWindow(
  pct: number | null,
  resetsAt: string | null,
  nowMs: number,
): { pct: number | null; resets_at: string | null; expired: boolean } {
  const resetMs = resetsAt ? Date.parse(resetsAt) : NaN;
  if (Number.isFinite(resetMs) && resetMs <= nowMs) {
    return { pct: pct !== null ? 0 : null, resets_at: null, expired: true };
  }
  return { pct, resets_at: resetsAt, expired: false };
}

export function normalizeCodexLimits(
  limits: {
    primary?: { used_percent?: unknown; resets_at?: unknown; window_minutes?: unknown };
    secondary?: { used_percent?: unknown; resets_at?: unknown; window_minutes?: unknown };
    plan_type?: unknown;
    credits?: unknown;
  },
  asOf: string | null,
  planOverride: string | null = null,
  nowMs = Date.now(),
): CodexSubQuota {
  // Codex reports primary (often 300m / 5h) and secondary (often 10080m / 7d). Map by window duration.
  const buckets = [limits.primary, limits.secondary].filter((b): b is NonNullable<typeof b> => Boolean(b));
  const weekly = buckets.find((b) => (numberOrNull(b.window_minutes) ?? 0) >= 1440) ?? limits.secondary ?? limits.primary;
  const fiveHour = buckets.find((b) => {
    const w = numberOrNull(b.window_minutes);
    return w !== null && w > 0 && w < 1440;
  }) ?? null;
  const weeklyWin = resolveCodexWindow(numberOrNull(weekly?.used_percent), isoFromEpochSeconds(weekly?.resets_at), nowMs);
  const fiveHourWin = resolveCodexWindow(numberOrNull(fiveHour?.used_percent), isoFromEpochSeconds(fiveHour?.resets_at), nowMs);
  const asOfMs = asOf ? Date.parse(asOf) : NaN;
  const stale = weeklyWin.expired || fiveHourWin.expired || (Number.isFinite(asOfMs) && nowMs - asOfMs > 24 * 3600_000);
  return {
    weekly_pct: weeklyWin.pct,
    weekly_resets_at: weeklyWin.resets_at,
    five_hour_pct: fiveHourWin.pct,
    five_hour_resets_at: fiveHourWin.resets_at,
    plan: planOverride || (typeof limits.plan_type === "string" ? limits.plan_type : null),
    as_of: asOf,
    credits: (limits.credits && typeof limits.credits === "object" ? limits.credits : null) as CodexSubQuota["credits"],
    stale,
    error: null,
  };
}

export async function collectCodex(cfg: UsageDashboardConfig, ext: ExternalAiSpend | null, now: Date, errors: string[]): Promise<CodexSubQuota> {
  const empty: CodexSubQuota = {
    weekly_pct: null, weekly_resets_at: null, five_hour_pct: null, five_hour_resets_at: null,
    plan: cfg.providers.codex.planLabel, as_of: null, credits: null, stale: true, error: null,
  };
  if (!cfg.providers.codex.enabled) return { ...empty, stale: false };

  const root = resolveUserPath(cfg.paths.codexSessionsDir, path.join(os.homedir(), ".codex", "sessions"));
  const recentDays = calendarDays(14, cfg.timezone, now).reverse();
  const files: Array<{ file: string; mtimeMs: number }> = [];
  for (const day of recentDays) {
    const [y, m, d] = day.split("-");
    const dir = path.join(root, y, m, d);
    try {
      for (const name of await fs.readdir(dir)) {
        if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
        const file = path.join(dir, name);
        const st = await fs.stat(file);
        files.push({ file, mtimeMs: st.mtimeMs });
      }
    } catch { /* missing day */ }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const item of files.slice(0, 25)) {
    try {
      const lines = (await fs.readFile(item.file, "utf8")).trim().split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes("rate_limits")) continue;
        const ev = JSON.parse(lines[i]) as Record<string, unknown>;
        const rl = findNested(ev, "rate_limits");
        if (rl && typeof rl === "object") {
          const ts = typeof ev.timestamp === "string" ? ev.timestamp : new Date(item.mtimeMs).toISOString();
          return normalizeCodexLimits(rl as Parameters<typeof normalizeCodexLimits>[0], ts, cfg.providers.codex.planLabel, now.getTime());
        }
      }
    } catch { /* skip unreadable */ }
  }
  // Fallback to external collector if present.
  const ex = ext?.subs?.codex as Record<string, unknown> | undefined;
  if (ex) {
    const sec = (ex.secondary || null) as Record<string, unknown> | null;
    const isPrimaryShort = (numberOrNull(ex.window_minutes) ?? 10080) < 1440;
    const rawWeeklyPct = isPrimaryShort && sec ? numberOrNull(sec.used_pct) : numberOrNull(ex.weekly_pct);
    const rawWeeklyReset = isPrimaryShort && sec && typeof sec.resets_at === "string" ? sec.resets_at : (typeof ex.weekly_resets_at === "string" ? ex.weekly_resets_at : null);
    const rawFivePct = isPrimaryShort ? numberOrNull(ex.weekly_pct) : null;
    const rawFiveReset = isPrimaryShort && typeof ex.weekly_resets_at === "string" ? ex.weekly_resets_at : null;
    const nowMs = now.getTime();
    const weeklyWin = resolveCodexWindow(rawWeeklyPct, rawWeeklyReset, nowMs);
    const fiveHourWin = resolveCodexWindow(rawFivePct, rawFiveReset, nowMs);
    const asOf = typeof ex.as_of === "string" ? ex.as_of : null;
    const asOfMs = asOf ? Date.parse(asOf) : NaN;
    const stale = Boolean(ex.stale) || weeklyWin.expired || fiveHourWin.expired || (Number.isFinite(asOfMs) && nowMs - asOfMs > 24 * 3600_000);
    return {
      weekly_pct: weeklyWin.pct,
      weekly_resets_at: weeklyWin.resets_at,
      five_hour_pct: fiveHourWin.pct,
      five_hour_resets_at: fiveHourWin.resets_at,
      plan: cfg.providers.codex.planLabel || (typeof ex.plan === "string" ? ex.plan : null),
      as_of: asOf,
      credits: (ex.credits as CodexSubQuota["credits"]) || null,
      stale,
      error: typeof ex.error === "string" ? ex.error : null,
    };
  }
  errors.push("codex: no session usage in 14 days");
  return { ...empty, error: "no Codex session usage in 14 days" };
}

type AgyTurnPoint = {
  ts: number;
  day: string;
  model: string;
  tokens: number;
  usdEquiv: number;
};

type AgyLogStats = {
  mtimeMs: number;
  size: number;
  turns: AgyTurnPoint[];
};

const agyLogCache = new Map<string, AgyLogStats>();

/** API-equivalent $/1M token rates used to estimate compute-weighted Antigravity / Google quota burn. */
export function estimateModelUsd(model: string, inputTokens: number, outputTokens: number, cacheReadTokens: number): number {
  const m = String(model || "").toLowerCase();
  let rates = { input: 2.0, output: 10.0, cacheRead: 0.2 };
  if (m.includes("neon")) rates = { input: 3.0, output: 15.0, cacheRead: 0.15 };
  // Gemini Helium published standard API tier ($1.50/M in, $7.50/M out, $0.075/M cache read).
  else if (m.includes("helium")) rates = { input: 1.5, output: 7.5, cacheRead: 0.075 };
  else if (m.includes("carbon")) rates = { input: 1.25, output: 10.0, cacheRead: 0.125 };
  else if (m.includes("argon") || m.includes("hydrogen")) rates = { input: 2.5, output: 15.0, cacheRead: 0.25 };
  else if (m.includes("flash")) rates = { input: 0.3, output: 2.5, cacheRead: 0.03 };
  else if (m.includes("opus")) rates = { input: 4.0, output: 20.0, cacheRead: 0.4 };
  else if (m.includes("sonnet")) rates = { input: 3.0, output: 15.0, cacheRead: 0.3 };
  else if (m.includes("gpt-oss")) rates = { input: 0.5, output: 2.0, cacheRead: 0.05 };
  return (inputTokens * rates.input + outputTokens * rates.output + cacheReadTokens * rates.cacheRead) / 1_000_000;
}

type ParsedAgyQuota = {
  weekly_pct: number | null;
  weekly_resets_at: string | null;
  five_hour_pct: number | null;
  five_hour_resets_at: string | null;
  scoped: Array<{ name: string; pct: number | null; resets_at: string | null }>;
  plan_tier: string | null;
  as_of: string | null;
  stale: boolean;
};

/** Parses an Antigravity CLI statusLine quota snapshot JSON into normalized used percentages and reset timestamps. */
export function parseAgyQuotaSnapshot(raw: unknown, nowMs: number, fallbackAsOf?: string | null): ParsedAgyQuota | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const quota = obj.quota;
  if (!quota || typeof quota !== "object") return null;
  const buckets = quota as Record<string, unknown>;

  const rawAsOf = typeof obj.captured_at === "string" && Number.isFinite(Date.parse(obj.captured_at))
    ? new Date(obj.captured_at).toISOString()
    : fallbackAsOf && Number.isFinite(Date.parse(fallbackAsOf))
      ? new Date(fallbackAsOf).toISOString()
      : null;
  const asOfMs = rawAsOf ? Date.parse(rawAsOf) : null;
  if (asOfMs !== null && nowMs - asOfMs > 7 * 86400_000) return null;

  const parseBucket = (entry: unknown): { pct: number; resets_at: string | null; expired: boolean } | null => {
    if (!entry || typeof entry !== "object") return null;
    const b = entry as Record<string, unknown>;
    if (b.disabled === true) return null;
    const frac = numberOrNull(b.remaining_fraction);
    if (frac === null) return null;
    const resetMs = typeof b.reset_time === "string" ? Date.parse(b.reset_time) : NaN;
    const hasReset = Number.isFinite(resetMs);
    if (hasReset && resetMs <= nowMs) {
      return { pct: 0, resets_at: null, expired: true };
    }
    const clamped = Math.max(0, Math.min(1, frac));
    return {
      pct: roundMoney((1 - clamped) * 100) ?? 0,
      resets_at: hasReset ? new Date(resetMs).toISOString() : null,
      expired: false,
    };
  };

  const pickBucket = (preferred: string, pattern: RegExp) => {
    if (Object.hasOwn(buckets, preferred)) return parseBucket(buckets[preferred]);
    for (const [k, v] of Object.entries(buckets)) {
      if (pattern.test(k)) return parseBucket(v);
    }
    return null;
  };

  const weekly = pickBucket("gemini-weekly", /^gemini.*weekly/i);
  const fiveHour = pickBucket("gemini-5h", /^gemini.*5h/i);
  if (!weekly && !fiveHour) return null;

  const scoped: Array<{ name: string; pct: number | null; resets_at: string | null }> = [];
  const partnerWeekly = parseBucket(buckets["3p-weekly"]);
  const partner5h = parseBucket(buckets["3p-5h"]);
  if (partnerWeekly) scoped.push({ name: "Partner (weekly)", pct: partnerWeekly.pct, resets_at: partnerWeekly.resets_at });
  if (partner5h && partner5h.pct > 0) scoped.push({ name: "Partner (5h)", pct: partner5h.pct, resets_at: partner5h.resets_at });

  const stale = asOfMs !== null && nowMs - asOfMs > 24 * 3600_000;
  return {
    weekly_pct: weekly ? weekly.pct : null,
    weekly_resets_at: weekly ? weekly.resets_at : null,
    five_hour_pct: fiveHour ? fiveHour.pct : null,
    five_hour_resets_at: fiveHour ? fiveHour.resets_at : null,
    scoped,
    plan_tier: cleanStr(obj.plan_tier, 60),
    as_of: rawAsOf,
    stale,
  };
}

/** Scans local Antigravity CLI transcripts, live statusLine quota snapshots, and in-app Gemini SQLite usage. */
export async function collectGoogle(cfg: UsageDashboardConfig, days: string[], now: Date): Promise<GoogleUsageSummary> {
  const tokenBudget = cfg.providers.google.weeklyTokenBudget;
  const weeklyUsdCap = cfg.providers.google.weeklyUsdCap;
  const fiveHourUsdCap = cfg.providers.google.fiveHourUsdCap;
  const empty: GoogleUsageSummary = {
    today_tokens: 0,
    today_usd_equiv: 0,
    five_hour_tokens: 0,
    five_hour_usd_equiv: 0,
    five_hour_pct: fiveHourUsdCap ? 0 : null,
    five_hour_resets_at: null,
    five_hour_usd_cap: fiveHourUsdCap,
    week_tokens: 0,
    week_usd_equiv: 0,
    mtd_tokens: 0,
    mtd_usd_equiv: 0,
    period_tokens: 0,
    week_calls: 0,
    mtd_calls: 0,
    weekly_pct: weeklyUsdCap || tokenBudget ? 0 : null,
    weekly_resets_at: null,
    weekly_usd_cap: weeklyUsdCap,
    weekly_token_budget: tokenBudget,
    estimated: true,
    quota_as_of: null,
    scoped: [],
    daily_tokens: days.map(() => 0),
    by_model: [],
    plan: cfg.providers.google.planLabel || "AI Ultra",
    sources: [],
    stale: false,
    error: null,
  };
  if (!cfg.providers.google.enabled) return empty;

  const brainDir = resolveUserPath(cfg.paths.agyBrainDir, path.join(os.homedir(), ".gemini", "antigravity-cli", "brain"));
  const quotaSnapshotPath = resolveUserPath(
    cfg.paths.agyQuotaSnapshot,
    path.join(path.dirname(brainDir), "cache", "quota-snapshot.json"),
  );
  const nowMs = now.getTime();
  const fiveHourCutoff = nowMs - 5 * 3600_000;
  const weekCutoff = nowMs - 7 * 86400_000;
  const todayKey = tzDate(now, cfg.timezone);
  const monthPrefix = todayKey.slice(0, 7);
  const dayTotals: Record<string, { tokens: number; usd: number; calls: number }> = {};
  const modelTotals: Record<string, { tokens: number; usd: number; calls: number }> = {};
  const sources = new Set<string>();

  let fiveHourTokens = 0;
  let fiveHourUsd = 0;
  let oldest5hTs: number | null = null;
  let weekTokens = 0;
  let weekUsd = 0;
  let weekCalls = 0;
  let oldest7dTs: number | null = null;
  let mtdTokens = 0;
  let mtdUsd = 0;
  let mtdCalls = 0;

  const addTurn = (turn: AgyTurnPoint) => {
    if (!turn.day || turn.tokens <= 0) return;
    if (!dayTotals[turn.day]) dayTotals[turn.day] = { tokens: 0, usd: 0, calls: 0 };
    dayTotals[turn.day].tokens += turn.tokens;
    dayTotals[turn.day].usd += turn.usdEquiv;
    dayTotals[turn.day].calls += 1;

    if (turn.ts >= fiveHourCutoff && turn.ts <= nowMs + 60_000) {
      fiveHourTokens += turn.tokens;
      fiveHourUsd += turn.usdEquiv;
      if (oldest5hTs === null || turn.ts < oldest5hTs) oldest5hTs = turn.ts;
    }
    if (turn.ts >= weekCutoff && turn.ts <= nowMs + 60_000) {
      weekTokens += turn.tokens;
      weekUsd += turn.usdEquiv;
      weekCalls += 1;
      if (oldest7dTs === null || turn.ts < oldest7dTs) oldest7dTs = turn.ts;
    }
    if (turn.day.startsWith(monthPrefix)) {
      mtdTokens += turn.tokens;
      mtdUsd += turn.usdEquiv;
      mtdCalls += 1;
    }
    if (turn.ts >= weekCutoff || turn.day.startsWith(monthPrefix)) {
      const m = turn.model || "google";
      if (!modelTotals[m]) modelTotals[m] = { tokens: 0, usd: 0, calls: 0 };
      modelTotals[m].tokens += turn.tokens;
      modelTotals[m].usd += turn.usdEquiv;
      modelTotals[m].calls += 1;
    }
  };

  // 1. Antigravity CLI brain transcripts
  try {
    const entries = await fs.readdir(brainDir, { withFileTypes: true });
    const cutoffMs = nowMs - 45 * 86400_000;
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const logPath = path.join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl");
      let st;
      try { st = await fs.stat(logPath); } catch { continue; }
      if (!st.isFile() || st.mtimeMs < cutoffMs) continue;
      sources.add("Antigravity CLI");
      let parsed = agyLogCache.get(logPath);
      if (!parsed || parsed.mtimeMs !== st.mtimeMs || parsed.size !== st.size) {
        const turns: AgyTurnPoint[] = [];
        try {
          const text = await fs.readFile(logPath, "utf8");
          for (const line of text.split("\n")) {
            if (!line || !line.includes('"PLANNER_RESPONSE"')) continue;
            try {
              const o = JSON.parse(line) as {
                type?: string;
                created_at?: string;
                model?: string;
                input_tokens?: number;
                cache_read_tokens?: number;
                output_tokens?: number;
              };
              if (o.type !== "PLANNER_RESPONSE") continue;
              const inp = Number(o.input_tokens) || 0;
              const cache = Number(o.cache_read_tokens) || 0;
              const out = Number(o.output_tokens) || 0;
              const tokens = inp + cache + out;
              if (tokens <= 0) continue;
              const dt = o.created_at ? new Date(o.created_at) : new Date(st.mtimeMs);
              const ts = Number.isNaN(dt.getTime()) ? st.mtimeMs : dt.getTime();
              const day = tzDate(new Date(ts), cfg.timezone);
              const model = typeof o.model === "string" && o.model ? o.model : "antigravity";
              turns.push({ ts, day, model, tokens, usdEquiv: estimateModelUsd(model, inp, out, cache) });
            } catch { /* ignore malformed line */ }
          }
        } catch { /* ignore unreadable */ }
        parsed = { mtimeMs: st.mtimeMs, size: st.size, turns };
        agyLogCache.set(logPath, parsed);
      }
      for (const t of parsed.turns) addTurn(t);
    }
  } catch { /* no agy brain dir */ }

  // 2. In-app Gemini / Google chat usage from SQLite
  try {
    const since = new Date(nowMs - 35 * 86400_000).toISOString();
    const rows = getDb()
      .prepare("SELECT created_at, usage FROM messages WHERE role = 'assistant' AND usage IS NOT NULL AND created_at >= ?")
      .all(since) as Array<{ created_at: string; usage: string }>;
    for (const row of rows) {
      try {
        const u = JSON.parse(row.usage || "{}") as {
          model?: string;
          inputTokens?: number;
          outputTokens?: number;
          cacheReadTokens?: number;
          cacheWriteTokens?: number;
        };
        const model = String(u.model || "");
        if (!/(^google\/|gemini)/i.test(model)) continue;
        const inp = Number(u.inputTokens) || 0;
        const out = Number(u.outputTokens) || 0;
        const cache = Number(u.cacheReadTokens) || 0;
        const cacheW = Number(u.cacheWriteTokens) || 0;
        const tokens = inp + out + cache + cacheW;
        if (tokens <= 0) continue;
        sources.add("In-app Gemini");
        const ts = Date.parse(row.created_at);
        if (!Number.isFinite(ts)) continue;
        addTurn({ ts, day: tzDate(new Date(ts), cfg.timezone), model, tokens, usdEquiv: estimateModelUsd(model, inp + cacheW, out, cache) });
      } catch { /* ignore */ }
    }
  } catch { /* DB not initialized in unit tests */ }

  // 3. Live Antigravity statusLine quota snapshot (replaces estimated % when present and fresh)
  let liveQuota: ParsedAgyQuota | null = null;
  try {
    const [st, rawText] = await Promise.all([
      fs.stat(quotaSnapshotPath),
      fs.readFile(quotaSnapshotPath, "utf8"),
    ]);
    liveQuota = parseAgyQuotaSnapshot(JSON.parse(rawText), nowMs, new Date(st.mtimeMs).toISOString());
    if (liveQuota) sources.add("Antigravity quota");
  } catch { /* no snapshot yet; keep estimate */ }

  const dailyTokens = days.map((d) => dayTotals[d]?.tokens ?? 0);
  const periodTokens = dailyTokens.reduce((a, b) => a + b, 0);
  const estWeeklyPct =
    weeklyUsdCap && weeklyUsdCap > 0
      ? roundMoney((weekUsd / weeklyUsdCap) * 100)
      : tokenBudget && tokenBudget > 0
        ? roundMoney((weekTokens / tokenBudget) * 100)
        : null;
  const estFiveHourPct = fiveHourUsdCap && fiveHourUsdCap > 0 ? roundMoney((fiveHourUsd / fiveHourUsdCap) * 100) : null;
  const estFiveHourResetsAt = oldest5hTs !== null ? new Date(oldest5hTs + 5 * 3600_000).toISOString() : null;
  const estWeeklyResetsAt = oldest7dTs !== null ? new Date(oldest7dTs + 7 * 86400_000).toISOString() : null;

  return {
    today_tokens: dayTotals[todayKey]?.tokens ?? 0,
    today_usd_equiv: roundMoney(dayTotals[todayKey]?.usd ?? 0) ?? 0,
    five_hour_tokens: fiveHourTokens,
    five_hour_usd_equiv: roundMoney(fiveHourUsd) ?? 0,
    five_hour_pct: liveQuota ? liveQuota.five_hour_pct : estFiveHourPct,
    five_hour_resets_at: liveQuota ? liveQuota.five_hour_resets_at : estFiveHourResetsAt,
    five_hour_usd_cap: fiveHourUsdCap,
    week_tokens: weekTokens,
    week_usd_equiv: roundMoney(weekUsd) ?? 0,
    mtd_tokens: mtdTokens,
    mtd_usd_equiv: roundMoney(mtdUsd) ?? 0,
    period_tokens: periodTokens,
    week_calls: weekCalls,
    mtd_calls: mtdCalls,
    weekly_pct: liveQuota ? liveQuota.weekly_pct : estWeeklyPct,
    weekly_resets_at: liveQuota ? liveQuota.weekly_resets_at : estWeeklyResetsAt,
    weekly_usd_cap: weeklyUsdCap,
    weekly_token_budget: tokenBudget,
    estimated: !liveQuota,
    quota_as_of: liveQuota?.as_of ?? null,
    scoped: liveQuota?.scoped ?? [],
    daily_tokens: dailyTokens,
    by_model: Object.entries(modelTotals)
      .map(([model, v]) => ({ model, tokens: v.tokens, usd_equiv: roundMoney(v.usd) ?? 0, calls: v.calls }))
      .sort((a, b) => b.usd_equiv - a.usd_equiv || b.tokens - a.tokens)
      .slice(0, 8),
    plan: liveQuota?.plan_tier || cfg.providers.google.planLabel || "AI Ultra",
    sources: [...sources],
    stale: liveQuota?.stale ?? false,
    error: null,
  };
}

async function collectGrok(cfg: UsageDashboardConfig, ext: ExternalAiSpend | null, errors: string[]): Promise<GrokSubQuota> {
  const fb = (ext?.subs?.grok || {}) as Partial<GrokSubQuota>;
  const empty: GrokSubQuota = {
    monthly_used_usd: numberOrNull(fb.monthly_used_usd),
    monthly_limit_usd: numberOrNull(fb.monthly_limit_usd),
    pct: numberOrNull(fb.pct),
    period_end: typeof fb.period_end === "string" ? fb.period_end : null,
    weekly: fb.weekly || null,
    stale: !ext?.subs?.grok,
    error: null,
  };
  if (!cfg.providers.grok.enabled) return { ...empty, stale: false };
  try {
    const piAuth = resolveUserPath(cfg.paths.piAuthFile, path.join(os.homedir(), ".pi", "agent", "auth.json"));
    const token = await getPiProviderToken(piAuth, "grok-build");
    const body = await fetchJsonWithTimeout<Record<string, unknown>>("https://cli-chat-proxy.grok.com/v1/billing", {
      headers: { Authorization: `Bearer ${token.access}`, "x-xai-token-auth": "xai-grok-cli" },
    });
    const monthly = (body.config || body.monthly || {}) as Record<string, unknown>;
    const cents = Boolean(body.config);
    const rawUsed = moneyValue(monthly.used);
    const rawLimit = moneyValue(monthly.monthlyLimit);
    const used = rawUsed === null ? null : roundMoney(cents ? rawUsed / 100 : rawUsed);
    const limit = rawLimit === null ? null : roundMoney(cents ? rawLimit / 100 : rawLimit);
    const weeklyPct = numberOrNull(monthly.creditUsagePercent);
    const currentPeriod = (monthly.currentPeriod || {}) as Record<string, unknown>;
    return {
      monthly_used_usd: used,
      monthly_limit_usd: limit,
      pct: rawUsed !== null && rawLimit ? roundMoney((rawUsed / rawLimit) * 100) : null,
      period_end: typeof monthly.billingPeriodEnd === "string" ? monthly.billingPeriodEnd : null,
      weekly: weeklyPct !== null ? { pct: weeklyPct, ends_at: typeof currentPeriod.end === "string" ? currentPeriod.end : null } : null,
      stale: false,
      error: null,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "request failed";
    errors.push(`grok: ${msg}`);
    return { ...empty, stale: true, error: ext?.subs?.grok ? null : msg };
  }
}

export async function collectKimi(cfg: UsageDashboardConfig, ext: ExternalAiSpend | null, errors: string[]): Promise<KimiSubQuota> {
  const fb = (ext?.subs?.kimi || {}) as Record<string, unknown>;
  const fbFive = (fb.five_hour as Record<string, unknown> | null)?.detail as Record<string, unknown> | undefined;
  const fbFiveUsed = numberOrNull(fbFive?.used);
  const fbFiveLimit = numberOrNull(fbFive?.limit);
  const empty: KimiSubQuota = {
    weekly_used: numberOrNull(fb.weekly_used),
    weekly_limit: numberOrNull(fb.weekly_limit),
    weekly_remaining: numberOrNull(fb.weekly_remaining),
    pct: numberOrNull(fb.pct),
    weekly_resets_at: typeof fb.weekly_resets_at === "string" ? fb.weekly_resets_at : null,
    five_hour_used: fbFiveUsed,
    five_hour_limit: fbFiveLimit,
    five_hour_pct: fbFiveUsed !== null && fbFiveLimit ? roundMoney((fbFiveUsed / fbFiveLimit) * 100) : null,
    five_hour_resets_at: typeof fbFive?.resetTime === "string" ? fbFive.resetTime : null,
    plan: cfg.providers.kimi.planLabel || (typeof fb.membership === "string" ? fb.membership : null),
    stale: !ext?.subs?.kimi,
    error: null,
  };
  if (!cfg.providers.kimi.enabled) return { ...empty, stale: false };
  try {
    const piAuth = resolveUserPath(cfg.paths.piAuthFile, path.join(os.homedir(), ".pi", "agent", "auth.json"));
    const token = await getPiProviderToken(piAuth, "kimi-coding");
    const body = await fetchJsonWithTimeout<Record<string, unknown>>("https://api.kimi.com/coding/v1/usages", {
      headers: { Authorization: `Bearer ${token.access}` },
    });
    const usage = (body.usage || {}) as Record<string, unknown>;
    const used = numberOrNull(usage.used);
    const limit = numberOrNull(usage.limit);
    const limits = Array.isArray(body.limits) ? (body.limits as Array<Record<string, unknown>>) : [];
    const fiveHour = limits.find((item) => {
      const win = (item.window || {}) as Record<string, unknown>;
      return Number(win.duration) === 300 && win.timeUnit === "TIME_UNIT_MINUTE";
    });
    const detail = (fiveHour?.detail || {}) as Record<string, unknown>;
    const fUsed = numberOrNull(detail.used);
    const fLimit = numberOrNull(detail.limit);
    const userObj = (body.user || {}) as Record<string, unknown>;
    const membership = (userObj.membership || {}) as Record<string, unknown>;
    return {
      weekly_used: used,
      weekly_limit: limit,
      weekly_remaining: numberOrNull(usage.remaining),
      pct: used !== null && limit ? roundMoney((used / limit) * 100) : null,
      weekly_resets_at: typeof usage.resetTime === "string" ? usage.resetTime : null,
      five_hour_used: fUsed,
      five_hour_limit: fLimit,
      five_hour_pct: fUsed !== null && fLimit ? roundMoney((fUsed / fLimit) * 100) : null,
      five_hour_resets_at: typeof detail.resetTime === "string" ? detail.resetTime : null,
      plan: cfg.providers.kimi.planLabel || (typeof membership.level === "string" ? membership.level : null),
      stale: false,
      error: null,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "request failed";
    errors.push(`kimi: ${msg}`);
    return { ...empty, stale: true, error: msg };
  }
}

// ── Cost API Collectors ─────────────────────────────────────────────────

function costWindowStart(daysCount: number, timeZone: string, now: Date): Date {
  const windowAgo = new Date(now);
  windowAgo.setUTCHours(0, 0, 0, 0);
  windowAgo.setUTCDate(windowAgo.getUTCDate() - Math.max(daysCount, 7));
  const monthStart = new Date(`${tzDate(now, timeZone).slice(0, 7)}-01T00:00:00Z`);
  return monthStart < windowAgo ? monthStart : windowAgo;
}

function sumResultAmounts(results: unknown): number | null {
  if (!Array.isArray(results)) return null;
  let total = 0;
  let found = false;
  for (const r of results) {
    const rec = (r || {}) as Record<string, unknown>;
    const v = moneyValue(rec.amount ?? rec.cost ?? r);
    if (v === null) continue;
    total += v;
    found = true;
  }
  return found ? total : null;
}

export function aggregateCostBuckets(
  pages: Array<Record<string, unknown>>,
  days: string[],
  timeZone: string,
  now: Date,
  opts: { divisor?: number } = {},
) {
  const divisor = opts.divisor ?? 1;
  const totals: Record<string, number> = {};
  for (const page of pages) {
    const buckets = (page.data || page.buckets || []) as Array<Record<string, unknown>>;
    for (const bucket of buckets) {
      const rawDate = bucket.starting_at || bucket.start_time || bucket.date;
      const day = typeof rawDate === "number"
        ? new Date(rawDate * 1000).toISOString().slice(0, 10)
        : String(rawDate || "").slice(0, 10);
      if (!day) continue;
      const amount = sumResultAmounts(bucket.results) ?? moneyValue(bucket.amount ?? bucket.cost);
      if (amount === null) continue;
      totals[day] = (totals[day] || 0) + amount / divisor;
    }
  }
  const monthPrefix = tzDate(now, timeZone).slice(0, 7);
  const monthDays = Object.keys(totals).filter((d) => d.startsWith(monthPrefix));
  return {
    usd: days.map((d) => (Object.hasOwn(totals, d) ? roundMoney(totals[d]) : null)),
    mtd_usd: monthDays.length ? roundMoney(monthDays.reduce((s, d) => s + totals[d], 0)) : null,
  };
}

function aggregateOpenRouterActivity(body: unknown, days: string[], timeZone: string, now: Date) {
  const rec = (body || {}) as Record<string, unknown>;
  const rows = Array.isArray(body) ? body : ((rec.data || rec.activity || []) as Array<Record<string, unknown>>);
  const byDay: Record<string, number> = {};
  const models: Record<string, number> = {};
  const daySet = new Set(days);
  for (const row of rows) {
    const day = String(row.date || "").slice(0, 10);
    const usage = numberOrNull(row.usage);
    if (!day || usage === null) continue;
    byDay[day] = (byDay[day] || 0) + usage;
    if (daySet.has(day)) {
      const m = String(row.model || "unknown");
      models[m] = (models[m] || 0) + usage;
    }
  }
  const monthPrefix = tzDate(now, timeZone).slice(0, 7);
  const monthDays = Object.keys(byDay).filter((d) => d.startsWith(monthPrefix));
  return {
    usd: days.map((d) => (Object.hasOwn(byDay, d) ? roundMoney(byDay[d]) : null)),
    mtd_usd: monthDays.length ? roundMoney(monthDays.reduce((s, d) => s + byDay[d], 0)) : null,
    models: Object.fromEntries(
      Object.entries(models)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([name, val]) => [name, roundMoney(val) ?? 0]),
    ),
  };
}

async function collectOpenRouter(
  cfg: UsageDashboardConfig,
  envFile: Record<string, string>,
  days: string[],
  now: Date,
  errors: string[],
) {
  if (!cfg.providers.openrouter.enabled) {
    return { credits: null, limit: null, accounts: [] as Array<{ id: string; used: number }>, activity: null, needs_key: null as string | null };
  }
  const accountKeys = resolveSecretKeys("openrouter_api_key", envFile);
  const provKeys = resolveSecretKeys("openrouter_provisioning_key", envFile);
  if (!accountKeys.length && !provKeys.length) {
    return { credits: null, limit: null, accounts: [], activity: null, needs_key: "OPENROUTER_API_KEY" };
  }
  const accounts: Array<{ id: string; used: number }> = [];
  let total: number | null = null;
  let used: number | null = null;
  for (const key of accountKeys) {
    try {
      const body = await fetchJsonWithTimeout<{ data?: { total_credits?: unknown; total_usage?: unknown } }>(
        "https://openrouter.ai/api/v1/credits",
        { headers: { Authorization: `Bearer ${key}` } },
      );
      const t = numberOrNull(body.data?.total_credits);
      const u = numberOrNull(body.data?.total_usage);
      if (t !== null) total = (total ?? 0) + t;
      if (u !== null) {
        used = (used ?? 0) + u;
        accounts.push({ id: keyHash(key), used: u });
      }
    } catch (err) {
      errors.push(`openrouter[${keyHash(key)}]: ${err instanceof Error ? err.message : "request failed"}`);
    }
  }
  const keyLimits = await Promise.all(
    accountKeys.map(async (key) => {
      try {
        const body = await fetchJsonWithTimeout<{ data?: Record<string, unknown> }>(
          "https://openrouter.ai/api/v1/key",
          { headers: { Authorization: `Bearer ${key}` } },
        );
        return parseOpenRouterKeyLimit(body.data);
      } catch (err) {
        errors.push(`openrouter-key[${keyHash(key)}]: ${err instanceof Error ? err.message : "request failed"}`);
        return null;
      }
    }),
  );
  const limit = pickHottestOpenRouterLimit(keyLimits);
  const parts: Array<ReturnType<typeof aggregateOpenRouterActivity>> = [];
  for (const key of provKeys) {
    try {
      const body = await fetchJsonWithTimeout("https://openrouter.ai/api/v1/activity", {
        headers: { Authorization: `Bearer ${key}` },
      });
      parts.push(aggregateOpenRouterActivity(body, days, cfg.timezone, now));
    } catch (err) {
      errors.push(`openrouter-activity[${keyHash(key)}]: ${err instanceof Error ? err.message : "request failed"}`);
    }
  }
  const models: Record<string, number> = {};
  for (const p of parts) {
    for (const [m, v] of Object.entries(p.models)) models[m] = roundMoney((models[m] || 0) + v) ?? 0;
  }
  const activity = parts.length
    ? {
        usd: sumSeries(parts.map((p) => p.usd)),
        mtd_usd: knownSum(parts.map((p) => p.mtd_usd)),
        models: Object.fromEntries(Object.entries(models).sort((a, b) => b[1] - a[1]).slice(0, 6)),
      }
    : null;
  const remaining = total !== null && used !== null ? roundMoney(total - used) : null;
  const pctUsed = total && used !== null ? roundMoney((used / total) * 100) : null;
  return {
    credits: total !== null || used !== null ? { total: roundMoney(total), used: roundMoney(used), remaining, pct_used: pctUsed } : null,
    limit,
    accounts,
    activity,
    needs_key: activity ? null : "OPENROUTER_PROVISIONING_KEY",
  };
}

// Picks the key closest to its own cap; limits are never summed because OpenRouter enforces them per key.
export function pickHottestOpenRouterLimit(
  keyLimits: Array<NonNullable<UsageSnapshot["openrouter_limit"]> | null>,
): UsageSnapshot["openrouter_limit"] {
  const limited = keyLimits.filter((k): k is NonNullable<typeof k> => k !== null);
  const hottest = limited.reduce<(typeof limited)[number] | null>((a, k) => (!a || k.pct_used > a.pct_used ? k : a), null);
  if (!hottest) return null;
  return {
    ...hottest,
    limit_usd: roundMoney(hottest.limit_usd) ?? 0,
    used_usd: roundMoney(hottest.used_usd) ?? 0,
    remaining_usd: roundMoney(hottest.remaining_usd) ?? 0,
    pct_used: roundMoney(hottest.pct_used) ?? 0,
    keys_with_limit: limited.length,
  };
}

// Reads a key's spend cap from /api/v1/key; null when the key has no limit.
export function parseOpenRouterKeyLimit(data: Record<string, unknown> | undefined | null): NonNullable<UsageSnapshot["openrouter_limit"]> | null {
  if (!data) return null;
  const rawBudget = (data.effective_budget && typeof data.effective_budget === "object" ? data.effective_budget : null) as Record<string, unknown> | null;
  // Use effective_budget only when it carries its own limit, so its spend is never paired with the legacy limit.
  const budget = numberOrNull(rawBudget?.limit_usd) !== null ? rawBudget : null;
  const limitUsd = numberOrNull(budget?.limit_usd) ?? numberOrNull(data.limit);
  if (limitUsd === null || limitUsd <= 0) return null;
  const remaining = numberOrNull(budget?.remaining_usd) ?? numberOrNull(data.limit_remaining);
  const spent = numberOrNull(budget?.spend_usd) ?? (remaining !== null ? limitUsd - remaining : null);
  if (spent === null) return null;
  return {
    limit_usd: limitUsd,
    used_usd: spent,
    remaining_usd: remaining ?? limitUsd - spent,
    pct_used: (spent / limitUsd) * 100,
    reset_interval: typeof budget?.reset_interval === "string" ? budget.reset_interval : typeof data.limit_reset === "string" ? data.limit_reset : null,
    resets_at: typeof budget?.resets_at === "string" ? budget.resets_at : null,
  };
}

async function collectAnthropicApi(
  cfg: UsageDashboardConfig,
  envFile: Record<string, string>,
  days: string[],
  now: Date,
  errors: string[],
) {
  if (!cfg.providers.anthropic_api.enabled) return { usd: null, mtd_usd: null, needs_key: null as string | null };
  const keys = resolveSecretKeys("anthropic_admin_key", envFile);
  if (!keys.length) return { usd: null, mtd_usd: null, needs_key: "ANTHROPIC_ADMIN_KEY" };
  const pages: Array<Record<string, unknown>> = [];
  let fetched = 0;
  for (const key of keys) {
    try {
      let nextPage: string | null = null;
      do {
        const url = new URL("https://api.anthropic.com/v1/organizations/cost_report");
        url.searchParams.set("starting_at", costWindowStart(days.length, cfg.timezone, now).toISOString());
        url.searchParams.set("limit", "31");
        if (nextPage) url.searchParams.set("page", nextPage);
        const page = await fetchJsonWithTimeout<Record<string, unknown>>(url, {
          headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
        });
        pages.push(page);
        nextPage = page.has_more && typeof page.next_page === "string" ? page.next_page : null;
      } while (nextPage);
      fetched++;
    } catch (err) {
      errors.push(`anthropic_api[${keyHash(key)}]: ${err instanceof Error ? err.message : "request failed"}`);
    }
  }
  if (!fetched) return { usd: null, mtd_usd: null, needs_key: null };
  // Anthropic /v1/organizations/cost_report returns amounts as decimal strings in USD cents.
  return { ...aggregateCostBuckets(pages, days, cfg.timezone, now, { divisor: 100 }), needs_key: null };
}

async function collectOpenAiApi(
  cfg: UsageDashboardConfig,
  envFile: Record<string, string>,
  days: string[],
  now: Date,
  errors: string[],
) {
  if (!cfg.providers.openai_api.enabled) return { usd: null, mtd_usd: null, needs_key: null as string | null };
  const keys = resolveSecretKeys("openai_admin_key", envFile);
  if (!keys.length) return { usd: null, mtd_usd: null, needs_key: "OPENAI_ADMIN_KEY" };
  const pages: Array<Record<string, unknown>> = [];
  let fetched = 0;
  for (const key of keys) {
    try {
      let nextPage: string | null = null;
      do {
        const url = new URL("https://api.openai.com/v1/organization/costs");
        url.searchParams.set("start_time", String(Math.floor(costWindowStart(days.length, cfg.timezone, now).getTime() / 1000)));
        url.searchParams.set("bucket_width", "1d");
        url.searchParams.set("limit", "31");
        if (nextPage) url.searchParams.set("page", nextPage);
        const page = await fetchJsonWithTimeout<Record<string, unknown>>(url, {
          headers: { Authorization: `Bearer ${key}` },
        });
        pages.push(page);
        nextPage = page.has_more && typeof page.next_page === "string" ? page.next_page : null;
      } while (nextPage);
      fetched++;
    } catch (err) {
      errors.push(`openai_api[${keyHash(key)}]: ${err instanceof Error ? err.message : "request failed"}`);
    }
  }
  if (!fetched) return { usd: null, mtd_usd: null, needs_key: null };
  return { ...aggregateCostBuckets(pages, days, cfg.timezone, now), needs_key: null };
}

// ── Rolling Delta Ledger ────────────────────────────────────────────────

async function readLedgerFile(file: string, cutoffMs: number): Promise<LedgerEntry[]> {
  try {
    const raw = await fs.readFile(file, "utf8");
    const out: LedgerEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as LedgerEntry;
        if (entry && typeof entry.ts === "string" && Date.parse(entry.ts) >= cutoffMs && entry.counters) {
          out.push(entry);
        }
      } catch { /* ignore */ }
    }
    return out;
  } catch {
    return [];
  }
}

let ledgerLock: Promise<void> = Promise.resolve();

function withLedgerLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = ledgerLock.catch(() => {}).then(fn);
  ledgerLock = run.then(() => {}, () => {});
  return run;
}

async function updateAndMergeLedger(cfg: UsageDashboardConfig, counters: Record<string, number>, now: Date): Promise<LedgerEntry[]> {
  return withLedgerLock(async () => {
    const cutoff = now.getTime() - 45 * 86400_000;
    const own = await readLedgerFile(ledgerFilePath(), cutoff);
    if (Object.keys(counters).length > 0) {
      // Avoid writing duplicate entries within 5 minutes of the last snapshot.
      const lastTs = own.length ? Date.parse(own[own.length - 1].ts) : 0;
      if (now.getTime() - lastTs >= 5 * 60_000) {
        own.push({ ts: now.toISOString(), counters });
        try {
          await fs.mkdir(path.dirname(ledgerFilePath()), { recursive: true });
          const tmp = `${ledgerFilePath()}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
          await fs.writeFile(tmp, own.map((e) => JSON.stringify(e)).join("\n") + "\n", { mode: 0o600 });
          await fs.rename(tmp, ledgerFilePath());
        } catch { /* non-fatal */ }
      }
    }
    const external = cfg.paths.aiSpendHistory
      ? await readLedgerFile(resolveUserPath(cfg.paths.aiSpendHistory, ""), cutoff)
      : [];
    return [...external, ...own].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  });
}

export function counterByDay(entries: LedgerEntry[], counter: string, timeZone: string) {
  const firstByDay: Record<string, number> = {};
  const lastByDay: Record<string, number> = {};
  for (const entry of entries) {
    const val = numberOrNull(entry.counters?.[counter]);
    if (val === null) continue;
    const day = tzDate(new Date(entry.ts), timeZone);
    if (!Object.hasOwn(firstByDay, day)) firstByDay[day] = val;
    lastByDay[day] = val;
  }
  return { firstByDay, lastByDay };
}

export function counterDaily(entries: LedgerEntry[], counter: string, days: string[], timeZone: string): Array<number | null> {
  const { firstByDay, lastByDay } = counterByDay(entries, counter, timeZone);
  const recordedDays = Object.keys(lastByDay).sort();
  return days.map((day) => {
    if (!Object.hasOwn(lastByDay, day)) return null;
    // Anchor to the most recent recorded day before `day` so gaps on unviewed days are not dropped.
    let priorDay: string | null = null;
    for (let i = recordedDays.length - 1; i >= 0; i--) {
      if (recordedDays[i] < day) { priorDay = recordedDays[i]; break; }
    }
    const baseline = priorDay !== null ? lastByDay[priorDay] : firstByDay[day];
    const delta = lastByDay[day] - baseline;
    return roundMoney(delta < 0 ? lastByDay[day] : delta);
  });
}

// Spend per day from cumulative counters over the elapsed time since the oldest sample in the window; gaps can't skew it.
export function counterBurnPerDay(entries: LedgerEntry[], counters: string[], now: Date, windowDays = 7): number | null {
  const since = now.getTime() - windowDays * 86_400_000;
  let total: number | null = null;
  for (const counter of counters) {
    const samples = entries
      .map((e) => ({ t: Date.parse(e.ts), v: e.counters?.[counter] }))
      .filter((x): x is { t: number; v: number } => Number.isFinite(x.t) && typeof x.v === "number" && Number.isFinite(x.v))
      .sort((x, y) => x.t - y.t);
    const latest = samples[samples.length - 1];
    const base = samples.find((x) => x.t >= since);
    if (!latest || !base) continue;
    const elapsedDays = (latest.t - base.t) / 86_400_000;
    if (elapsedDays < 1 || latest.v < base.v) continue;
    total = (total ?? 0) + (latest.v - base.v) / elapsedDays;
  }
  return total !== null && total > 0 ? roundMoney(total) : null;
}

export function counterMonthToDate(entries: LedgerEntry[], counter: string, timeZone: string, now: Date): number | null {
  const { firstByDay, lastByDay } = counterByDay(entries, counter, timeZone);
  const monthPrefix = tzDate(now, timeZone).slice(0, 7);
  const monthDays = Object.keys(lastByDay).filter((d) => d.startsWith(monthPrefix)).sort();
  if (!monthDays.length) return null;
  const priorDays = Object.keys(lastByDay).filter((d) => d < `${monthPrefix}-01`).sort();
  const baseline = priorDays.length ? lastByDay[priorDays[priorDays.length - 1]] : firstByDay[monthDays[0]];
  const latest = lastByDay[monthDays[monthDays.length - 1]];
  const delta = latest - baseline;
  return roundMoney(delta < 0 ? latest : delta);
}

// ── Main Snapshot Collector ─────────────────────────────────────────────

export function usageSnapshotForResponse(snapshot: UsageSnapshot): Omit<UsageSnapshot, "claude_token_fingerprint"> {
  const publicSnapshot = { ...snapshot };
  delete publicSnapshot.claude_token_fingerprint;
  return publicSnapshot;
}

export function invalidateUsageCache(): void {
  usageCache.generation += 1;
  memoryCache.clear();
  inFlight.clear();
  claudeQuotaCache.clear();
}

async function overlayAdminClaude(
  sharedSnap: UsageSnapshot,
  cfg: UsageDashboardConfig,
  userId: number,
  cached: boolean,
  gen: number,
  cacheKey: string,
  cacheAt: number,
): Promise<UsageSnapshot> {
  const userToken = resolveAdminClaudeToken(userId);
  const sharedFingerprint = sharedSnap.claude_token_fingerprint;
  let reuseShared = !cfg.providers.claude.enabled || !userToken || claudeTokenFingerprint(userToken) === sharedFingerprint;
  let nextErrors = sharedSnap.errors;
  let claude = sharedSnap.subs.claude;

  if (!reuseShared) {
    const personalQuota = await collectClaudeTokenQuota(userToken!, fetchJsonWithTimeout, null);
    if (
      personalQuota.error === CLAUDE_SCOPE_INSUFFICIENT_ERROR &&
      (hasClaudeMeters(sharedSnap.subs.claude) || sharedSnap.subs.claude.overage?.used_usd != null)
    ) {
      reuseShared = true;
    } else {
      nextErrors = sharedSnap.errors.filter((e) => !e.startsWith("claude:"));
      claude = await collectClaude(cfg, null, nextErrors, userId);
    }
  }

  let nextSeries = sharedSnap.daily.series;
  let nextTotals = sharedSnap.totals;
  const prevClaudeSeries = sharedSnap.daily.series.claude_overage;
  if (prevClaudeSeries) {
    const nextClaudeMtd = reuseShared ? prevClaudeSeries.mtd_usd : claude.overage?.used_usd ?? null;
    if (nextClaudeMtd !== prevClaudeSeries.mtd_usd) {
      nextSeries = {
        ...sharedSnap.daily.series,
        claude_overage: { ...prevClaudeSeries, mtd_usd: nextClaudeMtd },
      };
      const realSources = Object.values(nextSeries).filter((s) => s.kind === "real");
      const mtdUsd = knownSum(realSources.map((s) => s.mtd_usd));
      const todayKey = tzDate(new Date(sharedSnap.generated_at), cfg.timezone);
      const [yNum, mNum, dNum] = todayKey.split("-").map(Number);
      const totalMonthDays = daysInMonth(yNum, mNum);
      const projectedMonthUsd = mtdUsd !== null && dNum > 0 ? roundMoney((mtdUsd / dNum) * totalMonthDays) : null;
      const subsUsd = sharedSnap.totals.subscriptions_monthly_usd;
      const allInMtdUsd = mtdUsd !== null || subsUsd !== null ? roundMoney((mtdUsd ?? 0) + (subsUsd ?? 0)) : null;
      const allInProjectedUsd =
        projectedMonthUsd !== null || subsUsd !== null ? roundMoney((projectedMonthUsd ?? 0) + (subsUsd ?? 0)) : null;
      nextTotals = {
        ...sharedSnap.totals,
        mtd_usd: mtdUsd,
        projected_month_usd: projectedMonthUsd,
        all_in_mtd_usd: allInMtdUsd,
        all_in_projected_usd: allInProjectedUsd,
      };
    }
  }

  const overlay: UsageSnapshot = {
    ...sharedSnap,
    cached,
    subs: { ...sharedSnap.subs, claude },
    daily: nextSeries === sharedSnap.daily.series ? sharedSnap.daily : { ...sharedSnap.daily, series: nextSeries },
    totals: nextTotals,
    errors: nextErrors,
  };
  if (gen === usageCache.generation) {
    memoryCache.set(cacheKey, { at: cacheAt, snapshot: overlay });
  }
  return overlay;
}

export async function getUsageSnapshot(opts: { days?: number; force?: boolean; config?: UsageDashboardConfig; userId?: number | null } = {}): Promise<UsageSnapshot> {
  const cfg = opts.config ?? (await readUsageConfig());
  const daysCount: 7 | 14 | 30 = opts.days === 14 ? 14 : opts.days === 30 ? 30 : opts.days === 7 ? 7 : cfg.defaultDays;
  const hasUserId = typeof opts.userId === "number";
  const credentials = await readClaudeCredentials(cfg);
  const fileToken = credentials?.claudeAiOauth?.accessToken;
  const sharedFingerprint = fileToken ? claudeTokenFingerprint(fileToken) : null;
  const userToken = hasUserId ? resolveAdminClaudeToken(opts.userId) : null;
  const sharedKey = `${daysCount}:shared:${sharedFingerprint}`;
  const cacheKey = hasUserId ? `${daysCount}:${opts.userId}:${userToken ? claudeTokenFingerprint(userToken) : sharedFingerprint}` : sharedKey;
  const gen = usageCache.generation;

  if (!opts.force) {
    const mem = memoryCache.get(cacheKey);
    if (mem && Date.now() - mem.at < CACHE_TTL_MS) {
      return { ...mem.snapshot, cached: true };
    }
    const pendingUser = inFlight.get(cacheKey);
    if (pendingUser) return pendingUser;

    const sharedMem = memoryCache.get(sharedKey);
    let sharedSnap: UsageSnapshot | null =
      sharedMem && Date.now() - sharedMem.at < CACHE_TTL_MS ? sharedMem.snapshot : null;
    let sharedAt = sharedMem?.at ?? 0;
    if (!sharedSnap) {
      const disk = await readJsonFile<UsageSnapshot>(cacheFilePath());
      if (disk && (!disk.claude_token_fingerprint || disk.claude_token_fingerprint === sharedFingerprint) && disk.days_count === daysCount && Date.now() - Date.parse(disk.generated_at) < CACHE_TTL_MS) {
        sharedSnap = { ...disk, claude_token_fingerprint: sharedFingerprint };
        sharedAt = Date.parse(disk.generated_at);
        if (gen === usageCache.generation) {
          memoryCache.set(sharedKey, { at: sharedAt, snapshot: sharedSnap });
        }
      }
    }
    if (sharedSnap) {
      if (hasUserId) {
        return overlayAdminClaude(sharedSnap, cfg, opts.userId!, true, gen, cacheKey, sharedAt);
      }
      return { ...sharedSnap, cached: true };
    }
  }

  const collectShared = (): Promise<UsageSnapshot> => {
    if (!opts.force) {
      const pendingShared = inFlight.get(sharedKey);
      if (pendingShared) return pendingShared;
    }
    const job = collectUsageSnapshotUncached(cfg, daysCount, gen, sharedKey, sharedFingerprint, credentials).finally(() => {
      if (inFlight.get(sharedKey) === job) inFlight.delete(sharedKey);
    });
    inFlight.set(sharedKey, job);
    return job;
  };

  if (!hasUserId) {
    return collectShared();
  }

  const userJob = collectShared()
    .then((sharedSnap) => overlayAdminClaude(sharedSnap, cfg, opts.userId!, false, gen, cacheKey, Date.parse(sharedSnap.generated_at) || Date.now()))
    .finally(() => {
      if (inFlight.get(cacheKey) === userJob) inFlight.delete(cacheKey);
    });
  inFlight.set(cacheKey, userJob);
  return userJob;
}

async function collectUsageSnapshotUncached(cfg: UsageDashboardConfig, daysCount: 7 | 14 | 30, gen: number, sharedKey: string, sharedFingerprint: string | null, credentials: ClaudeCredentials): Promise<UsageSnapshot> {
  const now = new Date();
  const days = calendarDays(daysCount, cfg.timezone, now);
  const last7Set = new Set(calendarDays(7, cfg.timezone, now));
  const todayKey = tzDate(now, cfg.timezone);
  const errors: string[] = [];

  const [envFile, ext] = await Promise.all([loadEnvFileMap(cfg), readExternalSpend(cfg)]);

  const [claude, codex, google, grok, kimi, openrouter, anthropicApi, openaiApi] = await Promise.all([
    collectClaude(cfg, ext, errors, null, undefined, credentials),
    collectCodex(cfg, ext, now, errors),
    collectGoogle(cfg, days, now),
    collectGrok(cfg, ext, errors),
    collectKimi(cfg, ext, errors),
    collectOpenRouter(cfg, envFile, days, now, errors),
    collectAnthropicApi(cfg, envFile, days, now, errors),
    collectOpenAiApi(cfg, envFile, days, now, errors),
  ]);

  const counters: Record<string, number> = {};
  for (const acc of openrouter.accounts) counters[`openrouter_usage_${acc.id}`] = acc.used;
  if (!claude.stale && claude.overage?.used_usd !== null && claude.overage?.used_usd !== undefined) {
    counters.claude_overage_used = claude.overage.used_usd;
  }
  if (!grok.stale && grok.monthly_used_usd !== null) counters.grok_monthly_used = grok.monthly_used_usd;

  const ledger = await updateAndMergeLedger(cfg, counters, now);

  const primaryOrId = openrouter.accounts[0]?.id;
  const orLedger = primaryOrId
    ? ledger.map((entry) => {
        const c = entry.counters || {};
        return Object.hasOwn(c, "openrouter_total_usage") && !Object.hasOwn(c, `openrouter_usage_${primaryOrId}`)
          ? { ...entry, counters: { ...c, [`openrouter_usage_${primaryOrId}`]: c.openrouter_total_usage } }
          : entry;
      })
    : ledger;

  // If no OpenRouter API keys are configured directly, still try any openrouter_usage_* counter from merged history.
  let orAccountIds = openrouter.accounts.map((a) => a.id);
  if (!orAccountIds.length && ledger.length) {
    const seen = new Set<string>();
    for (const entry of ledger.slice(-20)) {
      for (const k of Object.keys(entry.counters || {})) {
        const m = /^openrouter_usage_(.+)$/.exec(k);
        if (m) seen.add(m[1]);
      }
    }
    orAccountIds = [...seen];
  }

  const orDeltaSeries = orAccountIds.map((id) => counterDaily(orLedger, `openrouter_usage_${id}`, days, cfg.timezone));
  const orDeltaSum = orDeltaSeries.length ? sumSeries(orDeltaSeries) : days.map(() => null);
  // Prefer OpenRouter activity per completed day, falling back to ledger delta (notably for today).
  const openrouterUsd = openrouter.activity
    ? days.map((_, i) => openrouter.activity!.usd[i] ?? orDeltaSum[i] ?? null)
    : orDeltaSum;
  const orDeltaMtd = orAccountIds.length
    ? knownSum(orAccountIds.map((id) => counterMonthToDate(orLedger, `openrouter_usage_${id}`, cfg.timezone, now)))
    : null;
  const openrouterMtd =
    openrouter.activity?.mtd_usd !== null && openrouter.activity?.mtd_usd !== undefined
      ? Math.max(openrouter.activity.mtd_usd, orDeltaMtd ?? 0)
      : orDeltaMtd;

  const claudeUsd = counterDaily(ledger, "claude_overage_used", days, cfg.timezone);
  const claudeMtd = claude.overage?.used_usd ?? counterMonthToDate(ledger, "claude_overage_used", cfg.timezone, now);
  const grokUsd = counterDaily(ledger, "grok_monthly_used", days, cfg.timezone);
  const grokMtd = grok.monthly_used_usd ?? counterMonthToDate(ledger, "grok_monthly_used", cfg.timezone, now);

  const weekSliceSum = (arr: Array<number | null> | null): number | null => {
    if (!Array.isArray(arr)) return null;
    const vals = arr.filter((_, i) => last7Set.has(days[i]));
    return seriesSum(vals);
  };
  const todayOf = (arr: Array<number | null> | null): number | null => {
    if (!Array.isArray(arr)) return null;
    const idx = days.indexOf(todayKey);
    return idx >= 0 ? arr[idx] ?? null : null;
  };

  const series: Record<string, SpendSeries> = {};
  if (cfg.providers.openrouter.enabled) {
    series.openrouter = {
      key: "openrouter",
      label: "OpenRouter",
      color: "#8b5cf6",
      usd: openrouterUsd,
      today_usd: todayOf(openrouterUsd),
      week_usd: weekSliceSum(openrouterUsd),
      period_usd: seriesSum(openrouterUsd),
      mtd_usd: openrouterMtd,
      source: openrouter.activity ? "activity" : orDeltaSeries.length ? "delta" : "unconfigured",
      needs_key: openrouter.needs_key,
      kind: "real",
      models: openrouter.activity?.models || {},
    };
  }
  if (cfg.providers.claude.enabled) {
    series.claude_overage = {
      key: "claude_overage",
      label: "Claude overage",
      color: "#f97316",
      usd: claudeUsd,
      today_usd: todayOf(claudeUsd),
      week_usd: weekSliceSum(claudeUsd),
      period_usd: seriesSum(claudeUsd),
      mtd_usd: claudeMtd,
      source: "delta",
      kind: "real",
    };
  }
  if (cfg.providers.anthropic_api.enabled) {
    series.anthropic_api = {
      key: "anthropic_api",
      label: "Anthropic API",
      color: "#eab308",
      usd: anthropicApi.usd ?? days.map(() => null),
      today_usd: todayOf(anthropicApi.usd),
      week_usd: weekSliceSum(anthropicApi.usd),
      period_usd: seriesSum(anthropicApi.usd),
      mtd_usd: anthropicApi.mtd_usd,
      source: anthropicApi.usd ? "api" : "unconfigured",
      needs_key: anthropicApi.needs_key,
      kind: "real",
    };
  }
  if (cfg.providers.openai_api.enabled) {
    series.openai_api = {
      key: "openai_api",
      label: "OpenAI API",
      color: "#22c55e",
      usd: openaiApi.usd ?? days.map(() => null),
      today_usd: todayOf(openaiApi.usd),
      week_usd: weekSliceSum(openaiApi.usd),
      period_usd: seriesSum(openaiApi.usd),
      mtd_usd: openaiApi.mtd_usd,
      source: openaiApi.usd ? "api" : "unconfigured",
      needs_key: openaiApi.needs_key,
      kind: "real",
    };
  }
  if (cfg.providers.grok.enabled) {
    series.grok = {
      key: "grok",
      label: "Grok credits",
      color: "#06b6d4",
      usd: grokUsd,
      today_usd: todayOf(grokUsd),
      week_usd: weekSliceSum(grokUsd),
      period_usd: seriesSum(grokUsd),
      mtd_usd: grokMtd,
      source: "delta",
      kind: "included_credits",
      note: "included plan credits",
    };
  }

  // Real-spend totals exclude included plan credits (like Grok).
  const realSources = Object.values(series).filter((s) => s.kind === "real");
  const totalsByDay = days.map((_, i) => {
    const sum = realSources.reduce((acc, s) => acc + (s.usd[i] ?? 0), 0);
    return roundMoney(sum) ?? 0;
  });

  const todayUsd = knownSum(realSources.map((s) => s.today_usd));
  const weekUsd = knownSum(realSources.map((s) => s.week_usd));
  const periodUsd = knownSum(realSources.map((s) => s.period_usd));
  const mtdUsd = knownSum(realSources.map((s) => s.mtd_usd));

  const activeDaysInPeriod = days.filter((_, i) => realSources.some((s) => s.usd[i] !== null)).length;
  const avgDailyUsd = periodUsd !== null && activeDaysInPeriod > 0 ? roundMoney(periodUsd / activeDaysInPeriod) : null;

  const [yNum, mNum, dNum] = todayKey.split("-").map(Number);
  const totalMonthDays = daysInMonth(yNum, mNum);
  const projectedMonthUsd = mtdUsd !== null && dNum > 0 ? roundMoney((mtdUsd / dNum) * totalMonthDays) : null;

  const subPrices = PROVIDER_IDS.filter((id) => cfg.providers[id].enabled)
    .map((id) => cfg.providers[id].monthlySubUsd)
    .filter((v): v is number => v !== null && v > 0);
  const subscriptionsMonthlyUsd = subPrices.length ? roundMoney(subPrices.reduce((a, b) => a + b, 0)) : null;

  const allInMtdUsd = mtdUsd !== null || subscriptionsMonthlyUsd !== null ? roundMoney((mtdUsd ?? 0) + (subscriptionsMonthlyUsd ?? 0)) : null;
  const allInProjectedUsd =
    projectedMonthUsd !== null || subscriptionsMonthlyUsd !== null
      ? roundMoney((projectedMonthUsd ?? 0) + (subscriptionsMonthlyUsd ?? 0))
      : null;

  const orCredits =
    openrouter.credits ??
    (ext?.openrouter_credits
      ? {
          total: numberOrNull(ext.openrouter_credits.total),
          used: numberOrNull(ext.openrouter_credits.used),
          remaining: numberOrNull(ext.openrouter_credits.remaining),
          pct_used:
            numberOrNull(ext.openrouter_credits.total) && numberOrNull(ext.openrouter_credits.used) !== null
              ? roundMoney((Number(ext.openrouter_credits.used) / Number(ext.openrouter_credits.total)) * 100)
              : null,
        }
      : null);

  const orDailyBurn = counterBurnPerDay(orLedger, orAccountIds.map((id) => `openrouter_usage_${id}`), now);
  const orCreditsWithRunway = orCredits
    ? {
        ...orCredits,
        daily_burn_usd: orDailyBurn,
        days_left:
          orCredits.remaining !== null && orDailyBurn
            ? Math.round((Math.max(0, orCredits.remaining) / orDailyBurn) * 10) / 10
            : null,
      }
    : null;

  const snapshot: UsageSnapshot = {
    generated_at: now.toISOString(),
    claude_token_fingerprint: sharedFingerprint,
    cached: false,
    days_count: daysCount,
    subs: { claude, codex, google, grok, kimi },
    daily: { days, totals_by_day: totalsByDay, series },
    totals: {
      today_usd: todayUsd,
      week_usd: weekUsd,
      period_usd: periodUsd,
      avg_daily_usd: avgDailyUsd,
      mtd_usd: mtdUsd,
      projected_month_usd: projectedMonthUsd,
      subscriptions_monthly_usd: subscriptionsMonthlyUsd,
      all_in_mtd_usd: allInMtdUsd,
      all_in_projected_usd: allInProjectedUsd,
    },
    openrouter_credits: orCreditsWithRunway,
    openrouter_limit: openrouter.limit,
    errors,
  };

  if (gen === usageCache.generation) {
    memoryCache.set(sharedKey, { at: now.getTime(), snapshot });
    try { await atomicWriteJson(cacheFilePath(), snapshot, 0o600); } catch { /* non-fatal */ }
  }
  return snapshot;
}
