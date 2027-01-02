/**
 * Client-side LRU cache for harness session chats (SessionView): stores the
 * last fetched session info, pane snapshot, transcript items, cursors, and
 * in-flight pending sends per thread so switching chats or reloading the tab
 * keeps mid-turn steers visible until the transcript catches up.
 */
import { filterWaitingPendingSends, rebaseOnReset, type PendingSend } from "./sessions/pending-sends";
import type { TurnMetadata } from "./turn-metadata";

export type CachedSessionInfo = {
  harness: string;
  model: string | null;
  cwd: string;
  closed_at: string | null;
  pending_prompt?: string | null;
};

export type CachedSessionItem = {
  id: string;
  role: "user" | "assistant" | "tool" | "system";
  text: string;
  tool?: unknown;
  ts?: string | null;
  from?: string | null;
  meta?: TurnMetadata;
};

export type CachedTranscriptPayload = {
  items: CachedSessionItem[];
  before_cursor?: string | null;
  live_cursor?: string;
  reset?: boolean;
  reset_reason?: "file" | "rewrite";
};

export type SessionCacheEntry<P = unknown> = {
  session: CachedSessionInfo | null;
  pane: P | null;
  items: CachedSessionItem[];
  beforeCursor: string | null;
  liveCursor: string | null;
  noTranscript: boolean;
  fetchedAt: number;
  infoFetchedAt: number;
};

export type FetchSessionInfoResult = {
  status: number;
  denied: boolean;
  stale?: boolean;
  session?: CachedSessionInfo | null;
  pane?: unknown;
};

export type FetchSessionTranscriptResult = {
  status: number;
  denied: boolean;
  code?: string | null;
  stale?: boolean;
  /** True when an `?after=` delta returned after its base cache entry was evicted or replaced. */
  baseEvicted?: boolean;
  /** True when `applyTranscriptToCache` already rebased `pendingSends` for a `reset` payload. */
  pendingRebased?: boolean;
  data: CachedTranscriptPayload | null;
};

export const SESSION_CACHE_MAX_ENTRIES = 20;
const PREFETCH_FRESH_MS = 15_000;

export const PENDING_SENDS_STORAGE_KEY = "agents-session-pending-sends";
export const PENDING_SENDS_TTL_MS = 2 * 60 * 60 * 1000;
export const PENDING_SENDS_MAX_THREADS = 30;
export const PENDING_SENDS_MAX_PER_THREAD = 20;
export const PENDING_SENDS_MAX_CHARS = 100_000;

type StoredPendingThread = {
  sends: PendingSend[];
  updatedAt: number;
};

type StoredPendingMap = {
  v: 1;
  user: string | null;
  threads: Record<string, StoredPendingThread>;
};

type PendingSendsListener = (sends: PendingSend[]) => void;

const cache = new Map<string, SessionCacheEntry>();
const pendingSendsMap = new Map<string, StoredPendingThread>();
const pendingSendsListeners = new Map<string, Set<PendingSendsListener>>();
const threadGen = new Map<string, number>();
const inflightInfo = new Map<string, Promise<FetchSessionInfoResult>>();
const inflightTranscript = new Map<string, Promise<FetchSessionTranscriptResult>>();
let activeUserKey: string | null = null;
let generation = 0;
let pendingStorageHydrated = false;
let pendingStorageHydratedUser: string | null = null;

function samePendingSends(a: ReadonlyArray<PendingSend>, b: ReadonlyArray<PendingSend>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].id !== b[i].id
      || a[i].text !== b[i].text
      || a[i].need !== b[i].need
      || a[i].after !== b[i].after
      || a[i].ahead !== b[i].ahead
      || a[i].sentAt !== b[i].sentAt
    ) return false;
  }
  return true;
}

function notifyPendingSends(threadId: string, sends: ReadonlyArray<PendingSend>): void {
  const set = pendingSendsListeners.get(threadId);
  if (!set || set.size === 0) return;
  for (const fn of [...set]) fn([...sends]);
}

function notifyAllPendingSendsCleared(): void {
  for (const [, set] of [...pendingSendsListeners.entries()]) {
    for (const fn of [...set]) fn([]);
  }
}

/** Subscribe to per-thread pendingSends updates (e.g. an unmounted send failing after the thread reopened). */
export function subscribePendingSends(threadId: string, listener: PendingSendsListener): () => void {
  let set = pendingSendsListeners.get(threadId);
  if (!set) {
    set = new Set();
    pendingSendsListeners.set(threadId, set);
  }
  set.add(listener);
  return () => {
    const cur = pendingSendsListeners.get(threadId);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) pendingSendsListeners.delete(threadId);
  };
}

function userOfScope(scopeKey: string | null): string | null {
  if (!scopeKey) return null;
  const idx = scopeKey.indexOf("|");
  return idx === -1 ? scopeKey : scopeKey.slice(0, idx);
}

function getSessionStorage(): Storage | null {
  try {
    if (typeof window === "undefined" || !window.sessionStorage) return null;
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function normalizePendingSend(raw: unknown): PendingSend | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || !obj.id) return null;
  if (typeof obj.text !== "string") return null;
  if (typeof obj.need !== "number" || !Number.isFinite(obj.need) || obj.need < 1) return null;
  if (obj.after !== undefined && obj.after !== null && typeof obj.after !== "string") return null;
  if (obj.ahead !== undefined && (typeof obj.ahead !== "number" || !Number.isFinite(obj.ahead) || obj.ahead < 0)) return null;
  if (obj.sentAt !== undefined && (typeof obj.sentAt !== "number" || !Number.isFinite(obj.sentAt))) return null;
  const out: PendingSend = { id: obj.id, text: obj.text, need: obj.need };
  if (obj.after !== undefined) out.after = obj.after as string | null;
  if (obj.ahead !== undefined) out.ahead = obj.ahead as number;
  if (obj.sentAt !== undefined) out.sentAt = obj.sentAt as number;
  return out;
}

function isPendingExpired(p: PendingSend, updatedAt: number, now: number): boolean {
  const ts = p.sentAt ?? updatedAt;
  if (!Number.isFinite(ts)) return true;
  return now - ts >= PENDING_SENDS_TTL_MS;
}

function prunePendingList(sends: ReadonlyArray<PendingSend>, updatedAt: number, now: number): PendingSend[] {
  const kept: PendingSend[] = [];
  for (const raw of sends) {
    const p = normalizePendingSend(raw);
    if (p && !isPendingExpired(p, updatedAt, now)) kept.push(p);
  }
  return kept.slice(-PENDING_SENDS_MAX_PER_THREAD);
}

function totalPendingChars(entries: Array<[string, StoredPendingThread]>): number {
  let total = 0;
  for (const [, entry] of entries) {
    for (const p of entry.sends) total += p.text.length;
  }
  return total;
}

function trimThreadsForStorage(
  threads: Record<string, StoredPendingThread>,
  now: number,
): Record<string, StoredPendingThread> {
  // Keep valid unexpired entries, newest threads first, bounded by thread/send/char caps.
  const valid: Array<[string, StoredPendingThread]> = [];
  for (const [tid, entry] of Object.entries(threads)) {
    if (!tid || !entry || !Array.isArray(entry.sends) || !Number.isFinite(entry.updatedAt)) continue;
    const sends = prunePendingList(entry.sends, entry.updatedAt, now);
    if (sends.length > 0) valid.push([tid, { sends, updatedAt: entry.updatedAt }]);
  }
  valid.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  const kept = valid.slice(0, PENDING_SENDS_MAX_THREADS);
  while (kept.length > 1 && totalPendingChars(kept) > PENDING_SENDS_MAX_CHARS) {
    kept.pop();
  }
  if (kept.length === 1 && totalPendingChars(kept) > PENDING_SENDS_MAX_CHARS) {
    const [tid, entry] = kept[0];
    const trimmed = [...entry.sends];
    let chars = trimmed.reduce((n, p) => n + p.text.length, 0);
    while (trimmed.length > 1 && chars > PENDING_SENDS_MAX_CHARS) {
      chars -= trimmed.shift()!.text.length;
    }
    kept[0] = [tid, { sends: trimmed, updatedAt: entry.updatedAt }];
  }
  return Object.fromEntries(kept);
}

function removeStoredPendingMap(): void {
  const storage = getSessionStorage();
  if (!storage) return;
  try {
    storage.removeItem(PENDING_SENDS_STORAGE_KEY);
  } catch {
    // Ignore storage access errors (sandboxed/private contexts).
  }
}

function readStoredPendingMap(now: number): { map: StoredPendingMap; dirty: boolean } | null {
  const storage = getSessionStorage();
  if (!storage) return null;
  let raw: string | null = null;
  try {
    raw = storage.getItem(PENDING_SENDS_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    removeStoredPendingMap();
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    removeStoredPendingMap();
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.v !== 1 || (obj.user !== null && typeof obj.user !== "string") || !obj.threads || typeof obj.threads !== "object" || Array.isArray(obj.threads)) {
    removeStoredPendingMap();
    return null;
  }
  const rawThreads = obj.threads as Record<string, StoredPendingThread>;
  const cleaned = trimThreadsForStorage(rawThreads, now);
  const rawCount = Object.keys(rawThreads).length;
  const cleanedCount = Object.keys(cleaned).length;
  let dirty = rawCount !== cleanedCount;
  if (!dirty) {
    for (const [tid, entry] of Object.entries(cleaned)) {
      const orig = rawThreads[tid];
      if (!orig || !Array.isArray(orig.sends) || orig.sends.length !== entry.sends.length) {
        dirty = true;
        break;
      }
    }
  }
  return {
    map: { v: 1, user: obj.user as string | null, threads: cleaned },
    dirty,
  };
}

function writeStoredPendingMap(user: string | null, threads: Record<string, StoredPendingThread>, now: number): void {
  const storage = getSessionStorage();
  if (!storage) return;
  const trimmed = trimThreadsForStorage(threads, now);
  const entries = Object.entries(trimmed).sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  if (entries.length === 0) {
    removeStoredPendingMap();
    return;
  }
  // Evict oldest threads on quota errors; never throw.
  const remaining = [...entries];
  while (remaining.length > 0) {
    const payload: StoredPendingMap = { v: 1, user, threads: Object.fromEntries(remaining) };
    try {
      storage.setItem(PENDING_SENDS_STORAGE_KEY, JSON.stringify(payload));
      return;
    } catch {
      if (remaining.length > 1) {
        remaining.pop();
      } else {
        const [tid, entry] = remaining[0];
        if (entry.sends.length > 1) {
          remaining[0] = [tid, { sends: entry.sends.slice(1), updatedAt: entry.updatedAt }];
        } else {
          break;
        }
      }
    }
  }
}

function syncPendingMemoryLru(threadId: string, entry: StoredPendingThread): void {
  pendingSendsMap.delete(threadId);
  pendingSendsMap.set(threadId, entry);
  while (pendingSendsMap.size > PENDING_SENDS_MAX_THREADS) {
    const oldest = pendingSendsMap.keys().next().value;
    if (oldest === undefined) break;
    pendingSendsMap.delete(oldest);
  }
}

function ensurePendingHydrated(user: string | null, now: number): void {
  if (pendingStorageHydrated && pendingStorageHydratedUser === user) return;
  pendingStorageHydrated = true;
  pendingStorageHydratedUser = user;
  const stored = readStoredPendingMap(now);
  if (!stored || stored.map.user !== user) return;
  for (const [tid, entry] of Object.entries(stored.map.threads)) {
    if (!pendingSendsMap.has(tid) && entry.sends.length > 0) {
      syncPendingMemoryLru(tid, entry);
    }
  }
  if (stored.dirty) {
    writeStoredPendingMap(user, Object.fromEntries(pendingSendsMap.entries()), now);
  }
}

/** Read unexpired pending sends for a thread from memory (hydrating once per user from sessionStorage). */
export function getCachedPendingSends(threadId: string, now = Date.now()): PendingSend[] {
  const user = userOfScope(activeUserKey);
  ensurePendingHydrated(user, now);
  const mem = pendingSendsMap.get(threadId);
  if (!mem) return [];
  const kept = prunePendingList(mem.sends, mem.updatedAt, now);
  if (kept.length !== mem.sends.length) {
    setCachedPendingSends(threadId, kept, now);
  }
  return [...kept];
}

/** Persist pending sends for a thread in memory and tab-scoped sessionStorage. */
export function setCachedPendingSends(
  threadId: string,
  sends: ReadonlyArray<PendingSend>,
  now = Date.now(),
): PendingSend[] {
  const user = userOfScope(activeUserKey);
  ensurePendingHydrated(user, now);
  const prev = pendingSendsMap.get(threadId)?.sends ?? [];
  const kept = prunePendingList(sends, now, now);
  if (kept.length === 0) {
    if (!pendingSendsMap.has(threadId)) return [];
    pendingSendsMap.delete(threadId);
    writeStoredPendingMap(user, Object.fromEntries(pendingSendsMap.entries()), now);
    notifyPendingSends(threadId, []);
    return [];
  }
  const changed = !samePendingSends(prev, kept);
  const entry: StoredPendingThread = { sends: kept, updatedAt: now };
  syncPendingMemoryLru(threadId, entry);
  if (changed) {
    writeStoredPendingMap(user, Object.fromEntries(pendingSendsMap.entries()), now);
    notifyPendingSends(threadId, kept);
  }
  return [...kept];
}

/** Remove any persisted pending sends for a thread from memory and sessionStorage. */
export function clearCachedPendingSends(threadId: string): void {
  setCachedPendingSends(threadId, []);
}

function bumpThreadGen(threadId: string): void {
  threadGen.set(threadId, (threadGen.get(threadId) ?? 0) + 1);
}

function currentThreadGen(threadId: string): number {
  return threadGen.get(threadId) ?? 0;
}

/** Monotonic token incremented on every user/scope change or cache clear. */
export function getSessionCacheGeneration(): number {
  return generation;
}

/** Monotonic per-thread token incremented whenever a thread is evicted/denied. */
export function getSessionThreadGeneration(threadId: string): number {
  return currentThreadGen(threadId);
}

function touchLru(threadId: string, entry: SessionCacheEntry): void {
  cache.delete(threadId);
  cache.set(threadId, entry);
  while (cache.size > SESSION_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function getCachedSession<P = unknown>(threadId: string): SessionCacheEntry<P> | null {
  const entry = cache.get(threadId);
  if (!entry) return null;
  touchLru(threadId, entry);
  return entry as SessionCacheEntry<P>;
}

export function setCachedSession<P = unknown>(
  threadId: string,
  patch: Partial<SessionCacheEntry<P>>,
  expectedGen?: number,
  expectedThreadGen?: number,
): SessionCacheEntry<P> | null {
  if (expectedGen !== undefined && expectedGen !== generation) return null;
  if (expectedThreadGen !== undefined && expectedThreadGen !== currentThreadGen(threadId)) return null;
  const prev = cache.get(threadId);
  const next: SessionCacheEntry = {
    session: prev?.session ?? null,
    pane: prev?.pane ?? null,
    items: prev?.items ?? [],
    beforeCursor: prev?.beforeCursor ?? null,
    liveCursor: prev?.liveCursor ?? null,
    noTranscript: prev?.noTranscript ?? false,
    fetchedAt: prev?.fetchedAt ?? 0,
    infoFetchedAt: prev?.infoFetchedAt ?? 0,
    ...patch,
  };
  touchLru(threadId, next);
  return next as SessionCacheEntry<P>;
}

export function forgetSession(threadId: string): void {
  cache.delete(threadId);
  clearCachedPendingSends(threadId);
  bumpThreadGen(threadId);
  inflightInfo.delete(threadId);
  for (const key of inflightTranscript.keys()) {
    if (key.startsWith(`${threadId}?`)) inflightTranscript.delete(key);
  }
}

export function clearSessionCache(): void {
  generation += 1;
  activeUserKey = null;
  cache.clear();
  pendingSendsMap.clear();
  pendingStorageHydrated = false;
  pendingStorageHydratedUser = null;
  threadGen.clear();
  inflightInfo.clear();
  inflightTranscript.clear();
  removeStoredPendingMap();
  notifyAllPendingSendsCleared();
}

/** Evict cached sessions whenever the signed-in user or access scope changes. */
export function setSessionCacheUser(scopeKey: string | null): void {
  if (activeUserKey === scopeKey) return;
  const prevUser = userOfScope(activeUserKey);
  const nextUser = userOfScope(scopeKey);
  activeUserKey = scopeKey;
  generation += 1;
  cache.clear();
  threadGen.clear();
  inflightInfo.clear();
  inflightTranscript.clear();
  // Drop stored pending sends on logout or user switch; keep the same user's
  // tab-scoped pending sends across initial reload/feature hydration.
  if (nextUser === null || (prevUser !== null && prevUser !== nextUser)) {
    pendingSendsMap.clear();
    pendingStorageHydrated = false;
    pendingStorageHydratedUser = null;
    removeStoredPendingMap();
    notifyAllPendingSendsCleared();
  } else if (prevUser !== nextUser) {
    pendingSendsMap.clear();
    pendingStorageHydrated = false;
    pendingStorageHydratedUser = null;
    const stored = readStoredPendingMap(Date.now());
    if (stored && stored.map.user !== nextUser) {
      removeStoredPendingMap();
    }
  }
}

/**
 * Merge a full or `?after=` transcript response into the cache entry.
 * Returns `null` if the generation changed or if a non-reset `?after=` delta
 * arrives after its base entry was evicted/replaced (so an incomplete delta
 * never masquerades as a full transcript).
 */
export function applyTranscriptToCache(
  threadId: string,
  data: CachedTranscriptPayload,
  usedAfter: string | null,
  now = Date.now(),
  expectedGen?: number,
): SessionCacheEntry | null {
  if (expectedGen !== undefined && expectedGen !== generation) return null;
  const prev = cache.get(threadId);
  const existingPending = getCachedPendingSends(threadId, now);
  if (!usedAfter || data.reset) {
    if (existingPending.length > 0) {
      if (data.reset) {
        if (prev) {
          const nextPending = rebaseOnReset(existingPending, prev.items, data.items, data.reset_reason);
          if (!samePendingSends(existingPending, nextPending)) {
            setCachedPendingSends(threadId, nextPending, now);
          }
        }
      } else {
        const nextPending = filterWaitingPendingSends(existingPending, data.items);
        if (!samePendingSends(existingPending, nextPending)) {
          setCachedPendingSends(threadId, nextPending, now);
        }
      }
    }
    return setCachedSession(threadId, {
      items: data.items,
      beforeCursor: data.before_cursor ?? null,
      liveCursor: data.live_cursor ?? prev?.liveCursor ?? null,
      noTranscript: false,
      fetchedAt: now,
    }, expectedGen);
  }
  // Evicted or mismatched base: never store a partial delta as full history.
  if (!prev || prev.liveCursor !== usedAfter) return null;

  let items = prev.items;
  if (data.items.length > 0) {
    const byId = new Map(prev.items.map((it, i) => [it.id, i]));
    const next = [...prev.items];
    for (const it of data.items) {
      const idx = byId.get(it.id);
      if (idx === undefined) next.push(it);
      else next[idx] = it;
    }
    items = next;
  }
  if (existingPending.length > 0) {
    const nextPending = filterWaitingPendingSends(existingPending, items);
    if (!samePendingSends(existingPending, nextPending)) {
      setCachedPendingSends(threadId, nextPending, now);
    }
  }
  return setCachedSession(threadId, {
    items,
    liveCursor: data.live_cursor ?? prev.liveCursor,
    noTranscript: false,
    fetchedAt: now,
  }, expectedGen);
}

function isAuthOrMissingStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 404;
}

/** Fetch `/api/sessions/:id` with in-flight deduplication and generation/denial guards. */
export function fetchSessionInfo(threadId: string): Promise<FetchSessionInfoResult> {
  const existing = inflightInfo.get(threadId);
  if (existing) return existing;
  const genAtStart = generation;
  const tGenAtStart = currentThreadGen(threadId);
  const req = fetch(`/api/sessions/${encodeURIComponent(threadId)}`)
    .then(async (r): Promise<FetchSessionInfoResult> => {
      if (generation !== genAtStart || currentThreadGen(threadId) !== tGenAtStart) {
        return { status: r.status, denied: false, stale: true };
      }
      if (isAuthOrMissingStatus(r.status)) {
        forgetSession(threadId);
        return { status: r.status, denied: true };
      }
      if (!r.ok) return { status: r.status, denied: false };
      const d = (await r.json()) as { session?: CachedSessionInfo | null; pane?: unknown };
      if (generation !== genAtStart || currentThreadGen(threadId) !== tGenAtStart) {
        return { status: r.status, denied: false, stale: true };
      }
      if (d.session?.closed_at) {
        clearCachedPendingSends(threadId);
      }
      setCachedSession(threadId, {
        ...(d.session ? { session: d.session } : {}),
        pane: d.pane ?? null,
        infoFetchedAt: Date.now(),
      }, genAtStart);
      return { status: r.status, denied: false, session: d.session ?? null, pane: d.pane ?? null };
    })
    .catch((): FetchSessionInfoResult => ({ status: 0, denied: false }))
    .finally(() => {
      if (inflightInfo.get(threadId) === req) inflightInfo.delete(threadId);
    });
  inflightInfo.set(threadId, req);
  return req;
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (e) => { signal.removeEventListener("abort", onAbort); reject(e); },
    );
  });
}

/** Fetch `/api/sessions/:id/transcript` with deduplication, generation checks, and denial eviction. */
export function fetchSessionTranscript(
  threadId: string,
  opts: { after?: string | null; limit?: number; signal?: AbortSignal; force?: boolean } = {},
): Promise<FetchSessionTranscriptResult> {
  const after = opts.after ?? null;
  const query = after ? `?after=${encodeURIComponent(after)}` : `?limit=${opts.limit ?? 60}`;
  const key = `${threadId}${query}`;
  if (!opts.force) {
    const existing = inflightTranscript.get(key);
    if (existing) return raceAbort(existing, opts.signal);
  }
  const genAtStart = generation;
  const tGenAtStart = currentThreadGen(threadId);
  const req = fetch(`/api/sessions/${encodeURIComponent(threadId)}/transcript${query}`, opts.signal ? { signal: opts.signal } : undefined)
    .then(async (res): Promise<FetchSessionTranscriptResult> => {
      if (generation !== genAtStart || currentThreadGen(threadId) !== tGenAtStart) {
        return { status: res.status, denied: false, stale: true, data: null };
      }
      if (isAuthOrMissingStatus(res.status)) {
        const errBody = await res.json().catch(() => null) as { code?: string } | null;
        const code = typeof errBody?.code === "string" ? errBody.code : null;
        if (generation !== genAtStart || currentThreadGen(threadId) !== tGenAtStart) {
          return { status: res.status, denied: false, stale: true, code, data: null };
        }
        // Only an explicit `no_transcript` 404 is a legitimate empty-log state;
        // every other 401/403/404 is access denial or missing session and must evict cached private data.
        if (res.status === 404 && code === "no_transcript") {
          setCachedSession(threadId, {
            items: [],
            beforeCursor: null,
            liveCursor: null,
            noTranscript: true,
            fetchedAt: Date.now(),
          }, genAtStart);
          return { status: 404, denied: false, code, data: null };
        }
        forgetSession(threadId);
        return { status: res.status, denied: true, code, data: null };
      }
      if (!res.ok) return { status: res.status, denied: false, data: null };
      const data = (await res.json()) as CachedTranscriptPayload;
      if (generation !== genAtStart || currentThreadGen(threadId) !== tGenAtStart) {
        return { status: res.status, denied: false, stale: true, data: null };
      }
      const hadBaseBeforeApply = cache.has(threadId);
      const applied = applyTranscriptToCache(threadId, data, after, Date.now(), genAtStart);
      const baseEvicted = Boolean(after && !data.reset && applied === null);
      const pendingRebased = Boolean(data.reset && hadBaseBeforeApply && applied !== null);
      return { status: res.status, denied: false, baseEvicted, pendingRebased, data };
    })
    .finally(() => {
      if (inflightTranscript.get(key) === req) inflightTranscript.delete(key);
    });
  if (!opts.signal) {
    inflightTranscript.set(key, req);
  }
  return req;
}

/**
 * Fetch an older transcript page (`?before=<cursor>&limit=60`) with global + per-thread
 * generation checks and access-denial eviction.
 */
export async function fetchSessionTranscriptBefore(
  threadId: string,
  beforeCursor: string,
  limit = 60,
): Promise<FetchSessionTranscriptResult> {
  const genAtStart = generation;
  const tGenAtStart = currentThreadGen(threadId);
  const res = await fetch(`/api/sessions/${encodeURIComponent(threadId)}/transcript?before=${encodeURIComponent(beforeCursor)}&limit=${limit}`);
  if (generation !== genAtStart || currentThreadGen(threadId) !== tGenAtStart) {
    return { status: res.status, denied: false, stale: true, data: null };
  }
  if (isAuthOrMissingStatus(res.status)) {
    const errBody = await res.json().catch(() => null) as { code?: string } | null;
    const code = typeof errBody?.code === "string" ? errBody.code : null;
    if (generation !== genAtStart || currentThreadGen(threadId) !== tGenAtStart) {
      return { status: res.status, denied: false, stale: true, code, data: null };
    }
    if (res.status === 404 && code === "no_transcript") {
      return { status: 404, denied: false, code, data: null };
    }
    forgetSession(threadId);
    return { status: res.status, denied: true, code, data: null };
  }
  if (!res.ok) return { status: res.status, denied: false, data: null };
  const data = (await res.json()) as CachedTranscriptPayload;
  if (generation !== genAtStart || currentThreadGen(threadId) !== tGenAtStart) {
    return { status: res.status, denied: false, stale: true, data: null };
  }
  return { status: res.status, denied: false, data };
}

/** Warm the session cache on inbox hover or keyboard focus (deduped, skips fresh entries). */
export function prefetchSession(threadId: string, now = Date.now()): void {
  const entry = cache.get(threadId);
  if (entry && now - entry.fetchedAt < PREFETCH_FRESH_MS) return;
  void fetchSessionInfo(threadId);
  void fetchSessionTranscript(threadId, entry?.liveCursor ? { after: entry.liveCursor } : { limit: 60 }).catch(() => {});
}
