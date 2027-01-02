/**
 * API key scope rules.
 *
 * Only scopes in ENFORCED_SCOPES restrict a key. A key carrying none of them
 * (empty scopes, or legacy labels such as "admin" that were stored but never
 * enforced) keeps full access to every route that doesn't demand a scope. A
 * key carrying an enforced scope only works on routes that name one of its
 * scopes, so a worker key can't drive the rest of the API.
 */
export type ScopeRequirement = {
  /** The scope this route grants to scoped keys. */
  scope?: string;
  /** Reject callers that don't carry `scope` explicitly (unscoped keys and cookie sessions). */
  requireScope?: boolean;
};

export const KNOWN_SCOPES = ["jobs", "jobs:worker", "sessions:adopt", "sessions:start", "inbox:read", "inbox:write", "feeds:reading-list", "artifacts:publish", "browser:extension", "browser:agent"] as const;
const ENFORCED_SCOPES = new Set<string>(KNOWN_SCOPES);
/** The narrow start-and-prompt scope for a companion app's server (see docs/sessions.md). */
export const SESSIONS_START_SCOPE = "sessions:start";
/** Body fields a `sessions:start` key may not send: managed-worker links, ledger tasks, and agent picks. */
export const SESSIONS_START_REFUSED_FIELDS = ["orchestratorThreadId", "taskId", "roleLabel", "agentId", "expectedMinutes"] as const;

/** Whether an API key carries `sessions:start`; such a caller gets the narrower start rules. */
export function isSessionsStartKey(scopes: string[] | undefined): boolean {
  return !!scopes?.includes(SESSIONS_START_SCOPE);
}

/** The first refused field present in a `sessions:start` request body, if any. */
export function sessionsStartRefusedField(body: Record<string, unknown>, fields: readonly string[] = SESSIONS_START_REFUSED_FIELDS): string | null {
  return fields.find((f) => body[f] !== undefined && body[f] !== null) ?? null;
}

/** Scopes only an admin may put on a new key. */
export const ADMIN_ONLY_SCOPES: readonly string[] = ["jobs:worker", "sessions:adopt", "sessions:start"];

export function parseScopes(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === "string" && s.trim() !== "") : [];
  } catch {
    return [];
  }
}

export function apiKeyScopeAllows(keyScopes: string[], req: ScopeRequirement = {}): boolean {
  const enforced = keyScopes.filter((s) => ENFORCED_SCOPES.has(s));
  if (enforced.length === 0) return !req.requireScope;
  return Boolean(req.scope && enforced.includes(req.scope));
}
