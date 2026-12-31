import { createServer } from "http";
import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { filterMemoriesForWorkspace, recallTagsFor } from "./automem.js";

/**
 * Loopback AutoMem proxy for one skill run.
 *
 * Skill workers act on untrusted input (thread text, fetched pages, tool
 * output), so they never get the gateway's AutoMem key. The runner starts this
 * proxy on 127.0.0.1 with a random per-run token and hands the skill that
 * endpoint and token instead. Every request is checked against the
 * deployment's memory scope, the same scope chat turns use:
 *
 *   - recall / by-tag: tags are narrowed to the deployment's recall tags and
 *     every returned memory is filtered again here (tag scope, ws: workspace
 *     scope, privacy.allowUntagged, privacy.privateTags), so a server that
 *     widens a match (graph expansion, priority ids) cannot leak.
 *   - store / update: the deployment's tags and the run's ws: tag are always
 *     attached, and caller tags survive only inside the deployment's own
 *     namespace (`<own tag>` or `<own tag>:...`). A skill cannot tag a memory
 *     into another deployment, another workspace, or a private set.
 *   - read / update / delete / associate by id: the target is fetched first
 *     and must be in scope; mutations also need a deployment-owned tag.
 *   - anything else (admin, consolidate, export, bulk delete, graph, ...) is
 *     refused with 403.
 *
 * Private tags never unlock on query words inside a skill run: a prompt
 * injection controls the query, so they are served only in their `allow`
 * workspaces.
 */

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_BATCH = 500;
const UPSTREAM_TIMEOUT_MS = 30_000;
const MEMORY_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
// Memory fields that can carry other memories (graph neighbors, expansions).
const NESTED_MEMORY_KEY_RE = /relat|expan|neighbo|entit/i;

const lower = (value) => String(value || "").trim().toLowerCase();

function uniq(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const value = String(item || "").trim();
    const key = value.toLowerCase();
    if (!value || seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

// AutoMem accepts tags as a list or a comma-separated string.
function normalizeTags(raw) {
  if (Array.isArray(raw)) return raw.filter((t) => typeof t === "string" && t.trim()).map((t) => t.trim());
  if (typeof raw === "string") return raw.split(",").map((t) => t.trim()).filter(Boolean);
  return [];
}

function tagsOf(memory) {
  const tags = memory?.tags || memory?.metadata?.tags || [];
  return normalizeTags(tags);
}

// AutoMem's prefix match: "acme" matches "acme" and "acme:notes" / "acme/notes",
// not "acme-labs" (the server splits on ':' and '/').
function tagPrefixes(tag) {
  const parts = lower(tag).split(/[:/]/).filter(Boolean);
  return parts.map((_, i) => parts.slice(0, i + 1).join(":"));
}

/**
 * The scope a skill run gets, derived from the deployment's memory config.
 * `recallTags` empty means the deployment recalls corpus-wide (an explicit
 * `recall_tags: []`, or no tags at all), same as its chat turns.
 */
export function buildSkillMemoryScope({ deployment, workspace, skillName } = {}) {
  const memory = deployment?.memory || {};
  const deploymentId = deployment?.deployment?.id || "deployment";
  const ws = workspace || "unknown";
  const ownerTags = uniq([deploymentId, ...(memory.tags || [])]);
  return {
    deploymentId,
    workspace: ws,
    ownerTags,
    // Everything stamped here sits in the deployment's own namespace or is
    // the run's own workspace tag; nothing top-level another deployment could own.
    storeTags: uniq([
      ...ownerTags,
      ...(skillName ? [`${deploymentId}:skill:${skillName}`] : []),
      `ws:${ws}`,
    ]),
    recallTags: uniq(recallTagsFor(memory)),
    tagMatch: memory.tag_match === "exact" ? "exact" : "prefix",
    privacy: memory.privacy || {},
    privateTagNames: new Set(Object.keys(memory.privacy?.privateTags || {}).map(lower)),
  };
}

function tagMatchesScopeTag(tag, scopeTag, match) {
  if (match === "exact") return lower(tag) === lower(scopeTag);
  const full = tagPrefixes(scopeTag).at(-1);
  return Boolean(full) && tagPrefixes(tag).includes(full);
}

/** A caller-supplied filter tag that stays inside the recall scope. */
export function filterTagInScope(tag, scope) {
  if (!scope.recallTags.length) return true;
  return scope.recallTags.some((r) => tagMatchesScopeTag(tag, r, scope.tagMatch));
}

/** True when a memory is one this skill run may read. */
export function memoryInReadScope(memory, scope) {
  if (!memory || typeof memory !== "object") return false;
  const tags = tagsOf(memory);
  if (scope.recallTags.length && !tags.some((t) => filterTagInScope(t, scope))) return false;
  const shaped = { ...memory, tags };
  // Empty query: private tags never unlock on query words in a skill run.
  return filterMemoriesForWorkspace([shaped], scope.workspace, scope.privacy, "").length === 1;
}

/** Readable and stamped by this deployment: the only memories a skill may change. */
export function memoryOwnedByScope(memory, scope) {
  if (!memoryInReadScope(memory, scope)) return false;
  const tags = new Set(tagsOf(memory).map(lower));
  return scope.ownerTags.some((t) => tags.has(lower(t)));
}

/**
 * A caller tag a skill may attach: one of the deployment's own tags or a
 * sub-tag of one (`acme`, `acme:notes`, `acme/notes`), and never a workspace
 * or private tag. Anything else could name another deployment's namespace
 * (a store tagged `botley` would surface in, and belong to, that deployment).
 */
export function storeTagAllowed(tag, scope) {
  const prefixes = tagPrefixes(tag);
  if (!prefixes.length) return false;
  if (prefixes[0] === "ws" || prefixes[0] === "workspace") return false;
  if (scope.privateTagNames.has(lower(tag)) || scope.privateTagNames.has(prefixes.at(-1))) return false;
  return scope.ownerTags.some((own) => prefixes.includes(tagPrefixes(own).at(-1)));
}

/** The tags a skill store or update ends up with: forced scope tags plus allowed caller tags. */
export function scopedStoreTags(callerTags, scope) {
  return uniq([...scope.storeTags, ...normalizeTags(callerTags).filter((tag) => storeTagAllowed(tag, scope))]);
}

function sanitizeMemory(memory) {
  const out = {};
  for (const [key, value] of Object.entries(memory || {})) {
    if (NESTED_MEMORY_KEY_RE.test(key)) continue;
    out[key] = value;
  }
  return out;
}

// One recall result: scalar fields (scores, match type) plus the memory itself.
// Nested arrays/objects other than `memory` (relations, expansions) are dropped.
function sanitizeResult(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (!entry.memory || typeof entry.memory !== "object") return sanitizeMemory(entry);
  const out = {};
  for (const [key, value] of Object.entries(entry)) {
    if (key === "memory") out.memory = sanitizeMemory(value);
    else if (value === null || typeof value !== "object") out[key] = value;
  }
  return out;
}

function filterResults(list, scope) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((entry) => memoryInReadScope(entry?.memory && typeof entry.memory === "object" ? entry.memory : entry, scope))
    .map(sanitizeResult)
    .filter(Boolean);
}

function tokenDigest(value) {
  return createHash("sha256").update(String(value || "")).digest();
}

function presentedToken(req) {
  const auth = String(req.headers.authorization || "");
  const bearer = auth.match(/^Bearer\s+(.+)$/i);
  if (bearer) return bearer[1].trim();
  const apiKey = req.headers["x-api-key"];
  return typeof apiKey === "string" ? apiKey.trim() : "";
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, "Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        resolve(parsed);
      } catch {
        reject(new HttpError(400, "JSON object body required"));
      }
    });
    req.on("error", reject);
  });
}

function send(res, status, body) {
  if (res.headersSent) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}

/**
 * Start the proxy. Resolves to { url, token, port, close }. `close()` is
 * idempotent and drops open connections, so a skill that outlives its run
 * (orphaned MCP server, background curl) loses access immediately.
 */
export async function startScopedAutoMemProxy({ upstream, apiKey, scope, logger = console } = {}) {
  if (!upstream || !apiKey) throw new Error("scoped AutoMem proxy needs an upstream endpoint and key");
  if (!scope) throw new Error("scoped AutoMem proxy needs a scope");
  const base = String(upstream).replace(/\/+$/, "");
  const token = randomBytes(32).toString("hex");
  const expected = tokenDigest(token);
  // A Claude MCP config that hardcodes the gateway's own key still lands here; scope it instead of failing.
  const gatewayKey = tokenDigest(apiKey);
  let warnedGatewayKey = false;

  async function callUpstream(method, path, { query, body } = {}) {
    const url = `${base}${path}${query ? `?${query}` : ""}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        method,
        headers: {
          "X-API-Key": apiKey,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      let data = null;
      try { data = await response.json(); } catch { data = null; }
      return { status: response.status, ok: response.ok, data: data && typeof data === "object" ? data : {} };
    } catch (err) {
      throw new HttpError(502, `AutoMem upstream unavailable: ${err?.name === "AbortError" ? "timeout" : "error"}`);
    } finally {
      clearTimeout(timer);
    }
  }

  function upstreamError(result) {
    const message = typeof result.data?.description === "string" ? result.data.description
      : typeof result.data?.error === "string" ? result.data.error
        : typeof result.data?.message === "string" ? result.data.message
          : "AutoMem request failed";
    return { status: result.status || 502, body: { status: "error", error: message.slice(0, 300) } };
  }

  async function fetchMemory(id) {
    const result = await callUpstream("GET", `/memory/${encodeURIComponent(id)}`);
    if (!result.ok) return null;
    const memory = result.data.memory && typeof result.data.memory === "object" ? result.data.memory : null;
    return memory ? { id, ...memory } : null;
  }

  function checkId(raw) {
    let id;
    try { id = decodeURIComponent(raw); } catch { throw new HttpError(400, "Invalid memory id"); }
    if (!MEMORY_ID_RE.test(id)) throw new HttpError(400, "Invalid memory id");
    return id;
  }

  // Narrow caller filter tags to the recall scope; null means "nothing in
  // scope was asked for", which answers with no results without asking upstream.
  function scopedSearchParams(params) {
    const out = new URLSearchParams();
    for (const [key, value] of params) {
      if (["tags", "tag_match", "expand_respect_tags", "api_key", "api_token"].includes(key)) continue;
      out.append(key, value);
    }
    const requested = params.getAll("tags").flatMap((v) => normalizeTags(v));
    let tags;
    if (requested.length) {
      tags = uniq(requested.filter((t) => filterTagInScope(t, scope)));
      if (!tags.length) return null;
    } else {
      tags = scope.recallTags;
    }
    for (const tag of tags) out.append("tags", tag);
    const callerExact = lower(params.get("tag_match")) === "exact";
    if (tags.length) out.set("tag_match", callerExact ? "exact" : scope.tagMatch);
    // Graph expansion may stay inside the tag filter; the response filter below is the real guard.
    out.set("expand_respect_tags", "true");
    return out;
  }

  async function recall(params) {
    const scoped = scopedSearchParams(params);
    if (!scoped) return { status: 200, body: { status: "success", results: [], count: 0 } };
    const result = await callUpstream("GET", "/recall", { query: scoped.toString() });
    if (!result.ok) return upstreamError(result);
    const raw = Array.isArray(result.data.results) ? result.data.results : result.data.memories;
    const results = filterResults(raw, scope);
    const body = { status: result.data.status || "success", results, count: results.length };
    if (typeof result.data.query === "string") body.query = result.data.query;
    return { status: 200, body };
  }

  async function byTag(params) {
    if (!params.getAll("tags").length) throw new HttpError(400, "tags is required");
    const scoped = scopedSearchParams(params);
    if (!scoped) return { status: 200, body: { status: "success", memories: [], count: 0 } };
    const result = await callUpstream("GET", "/memory/by-tag", { query: scoped.toString() });
    if (!result.ok) return upstreamError(result);
    const memories = filterResults(result.data.memories, scope);
    return { status: 200, body: { status: result.data.status || "success", memories, count: memories.length } };
  }

  function scopedNewMemory(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new HttpError(400, "memory object required");
    // AutoMem assigns ids; a caller-chosen id or embedding never passes through.
    const { id: _id, memory_id: _memoryId, embedding: _embedding, ...rest } = input;
    const metadata = rest.metadata && typeof rest.metadata === "object" && !Array.isArray(rest.metadata)
      ? (({ tags: _t, ...m }) => m)(rest.metadata)
      : rest.metadata;
    return { ...rest, ...(metadata !== undefined ? { metadata } : {}), tags: scopedStoreTags(rest.tags, scope) };
  }

  async function store(body) {
    const result = await callUpstream("POST", "/memory", { body: scopedNewMemory(body) });
    return result.ok ? { status: result.status, body: result.data } : upstreamError(result);
  }

  async function storeBatch(body) {
    const list = Array.isArray(body.memories) ? body.memories : null;
    if (!list || !list.length) throw new HttpError(400, "memories must be a non-empty list");
    if (list.length > MAX_BATCH) throw new HttpError(400, `memories exceeds ${MAX_BATCH}`);
    const result = await callUpstream("POST", "/memory/batch", { body: { ...body, memories: list.map(scopedNewMemory) } });
    return result.ok ? { status: result.status, body: result.data } : upstreamError(result);
  }

  const notFound = { status: 404, body: { status: "error", error: "Memory not found" } };

  async function getOne(id) {
    const memory = await fetchMemory(id);
    if (!memory || !memoryInReadScope(memory, scope)) return notFound;
    return { status: 200, body: { status: "success", memory: sanitizeMemory(memory) } };
  }

  async function update(id, body) {
    const memory = await fetchMemory(id);
    if (!memory || !memoryOwnedByScope(memory, scope)) return notFound;
    const { id: _id, memory_id: _memoryId, embedding: _embedding, ...updates } = body;
    if ("tags" in updates) updates.tags = scopedStoreTags(updates.tags, scope);
    if (updates.metadata && typeof updates.metadata === "object" && !Array.isArray(updates.metadata)) {
      const { tags: _t, ...metadata } = updates.metadata;
      updates.metadata = metadata;
    }
    const result = await callUpstream("PATCH", `/memory/${encodeURIComponent(id)}`, { body: updates });
    return result.ok ? { status: result.status, body: result.data } : upstreamError(result);
  }

  async function remove(id) {
    const memory = await fetchMemory(id);
    if (!memory || !memoryOwnedByScope(memory, scope)) return notFound;
    const result = await callUpstream("DELETE", `/memory/${encodeURIComponent(id)}`);
    return result.ok ? { status: result.status, body: result.data } : upstreamError(result);
  }

  // Both ends readable, at least one stamped by this deployment: a skill can
  // link its own memories into what it can see, never rewire other scopes.
  async function associate(body) {
    const pairs = Array.isArray(body.associations) ? body.associations : [body];
    if (!pairs.length || pairs.length > MAX_BATCH) throw new HttpError(400, "invalid associations");
    const cache = new Map();
    const load = async (raw) => {
      const id = checkId(String(raw || ""));
      if (!cache.has(id)) cache.set(id, await fetchMemory(id));
      return cache.get(id);
    };
    for (const pair of pairs) {
      if (!pair || typeof pair !== "object") throw new HttpError(400, "invalid association");
      const a = await load(pair.memory1_id);
      const b = await load(pair.memory2_id);
      if (!a || !b || !memoryInReadScope(a, scope) || !memoryInReadScope(b, scope)) return notFound;
      if (!memoryOwnedByScope(a, scope) && !memoryOwnedByScope(b, scope)) {
        return { status: 403, body: { status: "error", error: "Forbidden: neither memory belongs to this deployment" } };
      }
    }
    const result = await callUpstream("POST", "/associate", { body });
    return result.ok ? { status: result.status, body: result.data } : upstreamError(result);
  }

  async function health() {
    const result = await callUpstream("GET", "/health");
    return { status: result.ok ? 200 : 503, body: { status: result.ok ? "healthy" : "unavailable", scoped: true } };
  }

  async function route(req) {
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method;
    const idMatch = path.match(/^\/memory\/([^/]+)$/);

    if (method === "GET" && path === "/health") return health();
    if (method === "GET" && path === "/recall") return recall(url.searchParams);
    if (method === "GET" && path === "/memory/by-tag") return byTag(url.searchParams);
    if (method === "POST" && path === "/memory") return store(await readJsonBody(req));
    if (method === "POST" && path === "/memory/batch") return storeBatch(await readJsonBody(req));
    if (method === "POST" && path === "/associate") return associate(await readJsonBody(req));
    if (idMatch && idMatch[1] !== "by-tag" && idMatch[1] !== "batch") {
      const id = checkId(idMatch[1]);
      if (method === "GET") return getOne(id);
      if (method === "PATCH") return update(id, await readJsonBody(req));
      if (method === "DELETE") return remove(id);
    }
    return { status: 403, body: { status: "error", error: "Forbidden: not available to skill runs" }, denied: true };
  }

  const sockets = new Set();
  const server = createServer(async (req, res) => {
    const presented = presentedToken(req);
    const digest = presented ? tokenDigest(presented) : null;
    const usedGatewayKey = Boolean(digest) && timingSafeEqual(digest, gatewayKey);
    if (!digest || (!timingSafeEqual(digest, expected) && !usedGatewayKey)) {
      req.resume();
      logger.warn?.(`[skill-memory] proxy rejected unauthenticated ${req.method} deployment=${scope.deploymentId}`);
      send(res, 401, { status: "error", error: "Unauthorized" });
      return;
    }
    if (usedGatewayKey && !warnedGatewayKey) {
      warnedGatewayKey = true;
      logger.warn?.(`[skill-memory] skill run sent the gateway's AutoMem key instead of its run token (literal key in a Claude MCP config); scoped anyway deployment=${scope.deploymentId}`);
    }
    try {
      const out = await route(req);
      if (out.denied || out.status === 404) {
        const where = new URL(req.url, "http://127.0.0.1").pathname;
        logger.warn?.(`[skill-memory] proxy denied ${req.method} ${where} status=${out.status} deployment=${scope.deploymentId}`);
      }
      send(res, out.status, out.body);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) logger.error?.(`[skill-memory] proxy error: ${err?.message || err}`);
      send(res, status, { status: "error", error: status === 500 ? "Internal error" : err.message });
    }
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address();

  let closing = null;
  const close = () => {
    if (!closing) {
      closing = new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      });
    }
    return closing;
  };

  return { url: `http://127.0.0.1:${port}`, token, port, close };
}
