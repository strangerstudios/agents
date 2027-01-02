const TIMEOUT_MS = 5000;
const DEEP_RECALL_TIMEOUT_MS = 20000;

// Read at call time, not import time: entry points (check-config, the
// gateway) load .env after their imports are evaluated.
const AUTOMEM_ENDPOINT = () => process.env.AUTOMEM_ENDPOINT || "http://127.0.0.1:8001";
const AUTOMEM_API_KEY = () => process.env.AUTOMEM_API_KEY || "";

// The gateway's own AutoMem endpoint and key. Skill runs never receive these;
// the scoped proxy (scoped-proxy.js) forwards to them on a skill's behalf.
export function automemUpstream() {
  return { endpoint: AUTOMEM_ENDPOINT(), apiKey: AUTOMEM_API_KEY() };
}

// Explicit remembering language opts a query into the expensive recall options
// (auto_decompose + expand_entities) and the longer timeout; everything else
// gets a fast plain vector recall.
const MEMORY_WORDS = /\b(remember|remind me|recall|memor(?:y|ies)|last time|you (?:said|told|mentioned)|we (?:discussed|talked about|decided|agreed)|did i (?:say|mention|tell)|previously|back when|a while (?:ago|back))\b/i;
export function wantsDeepRecall(text) {
  return MEMORY_WORDS.test(String(text || ""));
}

function workspaceTag(workspace) {
  return `ws:${workspace || "unknown"}`;
}

function getTags(entry) {
  const tags = entry?.tags || entry?.metadata?.tags || [];
  return Array.isArray(tags) ? tags.filter(Boolean) : [];
}

const privateRuleCache = new WeakMap();

function compilePrivateRules(privateTags) {
  if (!privateTags || typeof privateTags !== "object") return [];
  if (privateRuleCache.has(privateTags)) return privateRuleCache.get(privateTags);
  const rules = Object.entries(privateTags).map(([tag, rule = {}]) => {
    const words = (rule.when_query_matches || []).map((w) => String(w).trim()).filter(Boolean);
    const escaped = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"));
    return {
      tag: tag.toLowerCase(),
      deny: new Set((rule.deny || []).map(String)),
      allow: new Set((rule.allow || []).map(String)),
      // Word-start match so "holding" also matches "holdings".
      query: escaped.length ? new RegExp(`\\b(?:${escaped.join("|")})`, "i") : null,
    };
  });
  privateRuleCache.set(privateTags, rules);
  return rules;
}

// A private tag is served in its allow workspaces, never in its deny
// workspaces, and elsewhere only when the query matches one of its words.
function passesPrivateRules(tags, workspace, query, rules) {
  if (!rules.length) return true;
  const lower = tags.map((t) => String(t).toLowerCase());
  for (const rule of rules) {
    if (!lower.includes(rule.tag)) continue;
    if (rule.deny.has(workspace)) return false;
    if (rule.allow.has(workspace)) continue;
    if (!rule.query || !rule.query.test(String(query || ""))) return false;
  }
  return true;
}

export function filterMemoriesForWorkspace(memories = [], workspace, { allowUntagged = true, privateTags } = {}, query = "") {
  const currentTag = workspaceTag(workspace).toLowerCase();
  const rules = compilePrivateRules(privateTags);
  return memories.filter((entry) => {
    const tags = getTags(entry);
    if (!passesPrivateRules(tags, workspace || "unknown", query, rules)) return false;
    // AutoMem matches tags case-insensitively, so "WS:finance" is the same
    // workspace tag as "ws:finance" and must not read as untagged.
    const workspaceTags = tags.map((tag) => String(tag).trim().toLowerCase()).filter((tag) => tag.startsWith("ws:"));
    if (!workspaceTags.length) return allowUntagged;
    return workspaceTags.includes(currentTag) || workspaceTags.includes("ws:public");
  });
}

async function withTimeout(url, options = {}, timeoutMs = TIMEOUT_MS) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

function buildHeaders(extra = {}) {
  return {
    "X-API-Key": AUTOMEM_API_KEY(),
    ...extra,
  };
}

// Tags used to scope recall queries. `recall_tags` (when set) is independent
// of `tags`, which archiveExchange/storeMemory stamp on writes — an explicit
// empty list means unscoped recall across the whole corpus. Absent, recall
// falls back to scoping by the store tags (legacy behavior).
export function recallTagsFor(config = {}) {
  if (Array.isArray(config.recall_tags)) return config.recall_tags.filter(Boolean);
  return (config.tags || []).filter(Boolean);
}

const RECALL_QUERY_MAX_ENCODED = 3000;

// Bytes one character takes in a URLSearchParams value (application/x-www-form-urlencoded):
// alphanumerics and *-._ stay, space is "+", everything else is %XX per UTF-8 byte.
// encodeURIComponent undercounts !'()~ (it leaves them bare; URLSearchParams escapes them).
function formEncodedLength(char) {
  if (/^[A-Za-z0-9*\-._ ]$/.test(char)) return 1;
  return Buffer.byteLength(char) * 3;
}

export function boundedRecallQuery(query) {
  let result = "";
  let size = 0;
  for (const char of String(query || "").toWellFormed()) {
    size += formEncodedLength(char);
    if (size > RECALL_QUERY_MAX_ENCODED) break;
    result += char;
  }
  return result;
}

export async function recallMemories(query, config = {}, context = {}) {
  query = boundedRecallQuery(query);
  if (!AUTOMEM_API_KEY() || !config?.enabled || !query) return [];

  const params = new URLSearchParams({
    query,
    limit: String(config.recall_limit || 5),
  });
  for (const tag of recallTagsFor(config)) {
    params.append("tags", tag);
  }
  if (config.tag_match) params.append("tag_match", config.tag_match);
  const deep = wantsDeepRecall(query);
  params.append("auto_decompose", String(deep));
  params.append("expand_entities", String(deep));

  try {
    const response = await withTimeout(`${AUTOMEM_ENDPOINT()}/recall?${params.toString()}`, {
      headers: buildHeaders({ Accept: "application/json" }),
    }, deep ? DEEP_RECALL_TIMEOUT_MS : TIMEOUT_MS);
    if (!response.ok) {
      console.warn(`[memory] recall failed status=${response.status}`);
      return [];
    }
    const data = await response.json();
    const results = data.memories || data.results || [];
    const memories = results.map((entry) => entry.memory || entry);
    const filteredMemories = context.workspace
      ? filterMemoriesForWorkspace(memories, context.workspace, config.privacy || {}, query)
      : memories;
    console.log(`[memory] recall returned=${memories.length} kept=${filteredMemories.length} workspace=${context.workspace || "none"} deep=${deep}`);
    return filteredMemories;
  } catch (error) {
    console.warn(`[memory] recall error: ${error?.message || error}`);
    return [];
  }
}

export async function lookupMemories({ query, tags = [], limit = 5, autoDecompose = true, expandEntities = true, workspace, privacy = {}, tagMatch } = {}) {
  query = boundedRecallQuery(query);
  if (!AUTOMEM_API_KEY() || !query) return [];

  const params = new URLSearchParams({
    query,
    limit: String(limit),
    auto_decompose: String(Boolean(autoDecompose)),
    expand_entities: String(Boolean(expandEntities)),
  });
  for (const tag of tags) {
    params.append("tags", tag);
  }
  if (tagMatch) params.append("tag_match", tagMatch);

  try {
    const response = await withTimeout(`${AUTOMEM_ENDPOINT()}/recall?${params.toString()}`, {
      headers: buildHeaders({ Accept: "application/json" }),
    }, autoDecompose || expandEntities ? DEEP_RECALL_TIMEOUT_MS : TIMEOUT_MS);
    if (!response.ok) {
      console.warn(`[memory] recall failed status=${response.status}`);
      return [];
    }
    const data = await response.json();
    const results = data.memories || data.results || [];
    const memories = results.map((entry) => entry.memory || entry);
    const filteredMemories = workspace
      ? filterMemoriesForWorkspace(memories, workspace, privacy, query)
      : memories;
    console.log(`[memory] recall returned=${memories.length} kept=${filteredMemories.length} workspace=${workspace || "none"}`);
    return filteredMemories;
  } catch (error) {
    console.warn(`[memory] recall error: ${error?.message || error}`);
    return [];
  }
}

export async function storeMemory({ content, tags = [], importance = 0.5, type = "Context", workspace } = {}) {
  if (!AUTOMEM_API_KEY() || !content) return false;
  const finalTags = [...new Set([
    ...tags,
    ...(workspace ? [workspaceTag(workspace)] : []),
  ])];

  try {
    const response = await withTimeout(`${AUTOMEM_ENDPOINT()}/memory`, {
      method: "POST",
      headers: buildHeaders({
        "Content-Type": "application/json",
      }),
      body: JSON.stringify({
        content,
        tags: finalTags,
        importance,
        type,
      }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function archiveExchange({ deploymentId, query, responseText, context, memoryConfig }) {
  if (!AUTOMEM_API_KEY() || !memoryConfig?.enabled || !memoryConfig.archive_messages) return false;
  if (!query || query.trim().length < 5) return false;

  const tags = [
    deploymentId,
    ...(memoryConfig.tags || []),
    `platform:${context.platform}`,
    `workspace:${context.workspace || "unknown"}`,
    workspaceTag(context.workspace),
  ];

  const content = `[${context.userName} -> ${context.assistantName} in ${context.location}] Q: ${query.slice(0, 200)} A: ${(responseText || "").slice(0, 260)}`;

  try {
    const response = await withTimeout(`${AUTOMEM_ENDPOINT()}/memory`, {
      method: "POST",
      headers: buildHeaders({
        "Content-Type": "application/json",
      }),
      body: JSON.stringify({
        content,
        tags,
        importance: 0.5,
      }),
    });
    return response.ok;
  } catch {
    return false;
  }
}
