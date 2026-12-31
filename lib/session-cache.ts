/**
 * Client-side LRU cache for harness session chats (SessionView): stores the
 * last fetched session info, pane snapshot, transcript items, and cursors per
 * thread so switching back renders immediately and catches up via `?after=`.
 */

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
};

export type CachedTranscriptPayload = {
  items: CachedSessionItem[];
  before_cursor?: string | null;
  live_cursor?: string;
  reset?: boolean;
  reset_reason?: "file" | "rewrite";
  /** The harness hasn't written its log yet: an empty read, not a loaded one. */
  pending?: boolean;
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
  data: CachedTranscriptPayload | null;
};

export const SESSION_CACHE_MAX_ENTRIES = 20;
const PREFETCH_FRESH_MS = 15_000;

const cache = new Map<string, SessionCacheEntry>();
const threadGen = new Map<string, number>();
const inflightInfo = new Map<string, Promise<FetchSessionInfoResult>>();
const inflightTranscript = new Map<string, Promise<FetchSessionTranscriptResult>>();
let activeUserKey: string | null = null;
let generation = 0;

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
  bumpThreadGen(threadId);
  inflightInfo.delete(threadId);
  for (const key of inflightTranscript.keys()) {
    if (key.startsWith(`${threadId}?`)) inflightTranscript.delete(key);
  }
}

export function clearSessionCache(): void {
  generation += 1;
  cache.clear();
  threadGen.clear();
  inflightInfo.clear();
  inflightTranscript.clear();
}

/** Evict cached sessions whenever the signed-in user or access scope changes. */
export function setSessionCacheUser(scopeKey: string | null): void {
  if (activeUserKey === scopeKey) return;
  activeUserKey = scopeKey;
  clearSessionCache();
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
  if (!usedAfter || data.reset) {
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
      // This is not a transcript page. Keep cached messages, cursors, and freshness intact.
      if (data.pending) return { status: res.status, denied: false, data };
      const applied = applyTranscriptToCache(threadId, data, after, Date.now(), genAtStart);
      const baseEvicted = Boolean(after && !data.reset && applied === null);
      return { status: res.status, denied: false, baseEvicted, data };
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
