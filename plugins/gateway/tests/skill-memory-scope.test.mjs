import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// A mock AutoMem that IGNORES tag filters and graph-expands into other
// scopes, so every assertion below is about what the proxy itself enforces.
const REAL_KEY = "real-automem-key-for-tests-0123456789";
const memories = new Map();
const requests = [];
let nextId = 1;

function seed() {
  memories.clear();
  const add = (id, tags, content) => memories.set(id, { id, tags, content, type: "Context" });
  add("a1", ["acme", "ws:general"], "acme launch roadmap");
  add("a2", ["acme:notes", "ws:general"], "acme launch notes");
  add("b1", ["botley", "ws:general"], "botley secret launch plan");
  add("hy", ["acme-labs", "ws:general"], "acme-labs launch (different deployment)");
  add("nows", ["acme"], "acme launch without a workspace tag");
  add("fin", ["acme", "ws:finance"], "acme launch budget in another workspace");
  add("priv", ["acme", "ws:general", "private:finance"], "portfolio launch holdings");
  add("pub", ["acme", "ws:public"], "acme public launch post");
  add("bare", [], "launch memory with no tags at all");
}
seed();

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      resolve(raw ? JSON.parse(raw) : null);
    });
  });
}

const upstream = createServer(async (req, res) => {
  const url = new URL(req.url, "http://upstream");
  const body = await readBody(req);
  requests.push({ method: req.method, path: url.pathname, params: url.searchParams, body, key: req.headers["x-api-key"] });
  const reply = (status, data) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
  };
  if (req.headers["x-api-key"] !== REAL_KEY) return reply(401, { error: "bad key" });
  const all = [...memories.values()];
  const idMatch = url.pathname.match(/^\/memory\/([^/]+)$/);
  if (req.method === "GET" && url.pathname === "/health") return reply(200, { status: "healthy", falkordb: "connected" });
  if (req.method === "GET" && url.pathname === "/recall") {
    return reply(200, {
      status: "success",
      query: url.searchParams.get("query"),
      results: all.map((m) => ({ id: m.id, memory: { ...m, relations: [memories.get("b1")] }, score: 0.9, match_type: "vector", relations: [memories.get("b1")] })),
      expansion: { memories: [memories.get("b1")] },
      entities: { botley: [memories.get("b1")] },
      count: all.length,
    });
  }
  if (url.pathname === "/memory/by-tag") {
    if (req.method === "DELETE") { memories.clear(); return reply(200, { deleted: all.length }); }
    return reply(200, { status: "success", memories: all, count: all.length });
  }
  if (req.method === "POST" && url.pathname === "/memory") {
    const id = `new${nextId++}`;
    memories.set(id, { id, ...body });
    return reply(201, { status: "success", memory_id: id });
  }
  if (req.method === "POST" && url.pathname === "/memory/batch") return reply(201, { status: "success", count: body.memories.length });
  if (req.method === "POST" && url.pathname === "/associate") return reply(201, { status: "success" });
  if (idMatch) {
    const memory = memories.get(decodeURIComponent(idMatch[1]));
    if (!memory) return reply(404, { description: "Memory not found" });
    if (req.method === "GET") return reply(200, { status: "success", memory });
    if (req.method === "PATCH") { Object.assign(memory, body); return reply(200, { status: "success", memory_id: memory.id }); }
    if (req.method === "DELETE") { memories.delete(memory.id); return reply(200, { status: "success" }); }
  }
  return reply(200, { status: "success", leaked: true });
});
await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const UPSTREAM_URL = `http://127.0.0.1:${upstream.address().port}`;
process.env.AUTOMEM_ENDPOINT = UPSTREAM_URL;
process.env.AUTOMEM_API_KEY = REAL_KEY;
process.env.AUTOMEM_API_TOKEN = REAL_KEY;

const { startScopedAutoMemProxy, buildSkillMemoryScope, memoryInReadScope, filterTagInScope } = await import("../src/memory/scoped-proxy.js");
const { prepareSkillMemory, resolveSkillMemoryMode, describeSkillMemory, findHardcodedAutoMemMcp, validateSkillMemoryConfig, AUTOMEM_ENV } = await import("../src/memory/skill-memory.js");
const { buildClaudeEnv } = await import("../src/runtime/skills/workers/local-claude.js");
const { buildSkillShellEnv } = await import("../src/runtime/skills/workers/api.js");
const { ExecWorker } = await import("../src/runtime/skills/workers/exec.js");
const { registerWorkerKind } = await import("../src/runtime/skills/workers/index.js");
const { start: startRunner } = await import("../src/runtime/skills/runner.js");

test.after(() => upstream.close());

const quiet = { warn: () => {}, error: () => {}, log: () => {} };

function deploymentA(memory = {}) {
  return {
    deployment: { id: "acme-agent" },
    memory: {
      enabled: true,
      tags: ["acme"],
      privacy: {
        allowUntagged: false,
        privateTags: { "private:finance": { allow: ["investing"], when_query_matches: ["portfolio"] } },
      },
      ...memory,
    },
  };
}

async function withProxy(fn, { deployment = deploymentA(), workspace = "general", skillName = "report" } = {}) {
  const scope = buildSkillMemoryScope({ deployment, workspace, skillName });
  const proxy = await startScopedAutoMemProxy({ upstream: UPSTREAM_URL, apiKey: REAL_KEY, scope, logger: quiet });
  const call = async (method, path, { body, token = proxy.token, header = "bearer" } = {}) => {
    const headers = { "Content-Type": "application/json" };
    if (token && header === "bearer") headers.Authorization = `Bearer ${token}`;
    if (token && header === "x-api-key") headers["X-API-Key"] = token;
    const res = await fetch(`${proxy.url}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    assert.ok(!text.includes(REAL_KEY), "proxy response never carries the real key");
    return { status: res.status, data: text ? JSON.parse(text) : null };
  };
  try {
    return await fn({ proxy, call });
  } finally {
    await proxy.close();
  }
}

const ids = (data) => (data.results || data.memories || []).map((r) => (r.memory || r).id).sort();
const lastRequest = (path, method = "GET") => [...requests].reverse().find((r) => r.path === path && r.method === method);

test("recall: deployment A never sees deployment B, other workspaces, untagged, or private memories", async () => {
  seed();
  await withProxy(async ({ call }) => {
    const { status, data } = await call("GET", "/recall?query=botley%20secret%20launch%20portfolio&limit=50");
    assert.equal(status, 200);
    // a1/a2/pub are in scope; b1 (other deployment), hy (acme-labs is not a
    // child of acme), nows (no ws: tag, allowUntagged false), fin (other
    // workspace), priv (private tag, query words never unlock it), bare (no tags) are not.
    assert.deepEqual(ids(data), ["a1", "a2", "pub"]);
    const sent = lastRequest("/recall");
    assert.deepEqual(sent.params.getAll("tags"), ["acme"]);
    assert.equal(sent.params.get("tag_match"), "prefix");
    assert.equal(sent.params.get("expand_respect_tags"), "true");
    assert.equal(sent.key, REAL_KEY);
    // Graph expansion and relation stubs that point at other scopes are dropped.
    assert.equal(data.expansion, undefined);
    assert.equal(data.entities, undefined);
    for (const r of data.results) {
      assert.equal(r.relations, undefined);
      assert.equal(r.memory.relations, undefined);
    }
  });
});

test("recall: explicitly asking for deployment B's tag returns nothing and never reaches upstream", async () => {
  seed();
  await withProxy(async ({ call }) => {
    const before = requests.filter((r) => r.path === "/recall").length;
    for (const q of ["tags=botley", "tags=botley,acme-labs", "tags=botley&tags=bot", "tags=acme-labs&tag_match=prefix"]) {
      const { status, data } = await call("GET", `/recall?query=launch&${q}`);
      assert.equal(status, 200);
      assert.deepEqual(data.results, [], q);
    }
    assert.equal(requests.filter((r) => r.path === "/recall").length, before);
  });
});

test("recall: caller tags inside the scope narrow the query; out-of-scope tags are dropped", async () => {
  seed();
  await withProxy(async ({ call }) => {
    const { data } = await call("GET", "/recall?query=launch&tags=acme:notes&tags=botley&tag_match=prefix&expand_respect_tags=false");
    const sent = lastRequest("/recall");
    assert.deepEqual(sent.params.getAll("tags"), ["acme:notes"]);
    assert.equal(sent.params.get("expand_respect_tags"), "true");
    assert.ok(!ids(data).includes("b1"));
  });
});

test("recall: exact tag_match keeps child tags out", async () => {
  seed();
  await withProxy(async ({ call }) => {
    const { data } = await call("GET", "/recall?query=launch&tags=acme:notes");
    assert.deepEqual(data.results, []);
    const all = await call("GET", "/recall?query=launch");
    assert.deepEqual(ids(all.data), ["a1", "pub"]);
    assert.equal(lastRequest("/recall").params.get("tag_match"), "exact");
  }, { deployment: deploymentA({ tag_match: "exact" }) });
});

test("recall: allowUntagged and private allow-workspaces follow the deployment's privacy rules", async () => {
  seed();
  await withProxy(async ({ call }) => {
    const { data } = await call("GET", "/recall?query=launch");
    assert.deepEqual(ids(data), ["a1", "a2", "nows", "pub"]);
  }, { deployment: deploymentA({ privacy: { ...deploymentA().memory.privacy, allowUntagged: true } }) });
  await withProxy(async ({ call }) => {
    const { data } = await call("GET", "/recall?query=launch");
    assert.ok(!ids(data).includes("priv"));
  }, { workspace: "general" });
  // In its allow workspace the private memory is served (it lives in ws:general,
  // so check the rule itself rather than the workspace filter).
  const scope = buildSkillMemoryScope({ deployment: deploymentA(), workspace: "investing" });
  assert.equal(memoryInReadScope({ tags: ["acme", "ws:investing", "private:finance"] }, scope), true);
  assert.equal(memoryInReadScope({ tags: ["acme", "ws:investing", "private:finance"] }, buildSkillMemoryScope({ deployment: deploymentA(), workspace: "general" })), false);
});

test("scope tag matching mirrors AutoMem prefix semantics", () => {
  const scope = buildSkillMemoryScope({ deployment: deploymentA(), workspace: "general" });
  assert.equal(filterTagInScope("acme", scope), true);
  assert.equal(filterTagInScope("ACME:notes", scope), true);
  assert.equal(filterTagInScope("acme/notes", scope), true);
  assert.equal(filterTagInScope("acme-labs", scope), false);
  assert.equal(filterTagInScope("botley", scope), false);
  const corpus = buildSkillMemoryScope({ deployment: deploymentA({ recall_tags: [] }), workspace: "general" });
  assert.equal(filterTagInScope("botley", corpus), true);
  // Corpus-wide recall still honours workspace and privacy filters.
  assert.equal(memoryInReadScope({ tags: ["botley", "ws:finance"] }, corpus), false);
});

test("by-tag enumeration is narrowed and filtered the same way", async () => {
  seed();
  await withProxy(async ({ call }) => {
    const out = await call("GET", "/memory/by-tag?tags=acme&limit=100");
    assert.equal(out.status, 200);
    assert.deepEqual(ids(out.data), ["a1", "a2", "pub"]);
    const foreign = await call("GET", "/memory/by-tag?tags=botley");
    assert.deepEqual(foreign.data.memories, []);
    assert.equal((await call("GET", "/memory/by-tag")).status, 400);
  });
});

test("store: deployment tags are attached automatically; foreign ws: and private tags and ids are stripped", async () => {
  seed();
  await withProxy(async ({ call }) => {
    const out = await call("POST", "/memory", {
      body: { id: "b1", content: "skill wrote this", tags: ["ws:finance", "workspace:finance", "private:finance", "acme:note"], metadata: { tags: ["botley"], source: "skill" } },
    });
    assert.equal(out.status, 201);
    const sent = lastRequest("/memory", "POST").body;
    assert.equal(sent.id, undefined);
    assert.deepEqual(sent.metadata, { source: "skill" });
    assert.deepEqual(sent.tags, ["acme-agent", "acme", "acme-agent:skill:report", "ws:general", "acme:note"]);
    for (const tag of ["ws:finance", "workspace:finance", "private:finance"]) {
      assert.ok(!sent.tags.includes(tag), `drops ${tag}`);
    }
    assert.equal(memories.get("b1").content, "botley secret launch plan");
    // A memory stored without any tags is still found by the deployment's recall.
    await call("POST", "/memory", { body: { content: "untagged by the caller" } });
    const stored = memories.get(out.data.memory_id);
    assert.ok(memoryInReadScope(stored, buildSkillMemoryScope({ deployment: deploymentA(), workspace: "general" })));

    const batch = await call("POST", "/memory/batch", { body: { memories: [{ content: "one", tags: ["ws:finance"] }, { content: "two" }] } });
    assert.equal(batch.status, 201);
    for (const m of lastRequest("/memory/batch", "POST").body.memories) {
      assert.ok(m.tags.includes("acme") && m.tags.includes("ws:general") && !m.tags.includes("ws:finance"));
    }
  });
});

test("read/update/delete by id: out-of-scope targets look missing and are never changed", async () => {
  seed();
  await withProxy(async ({ call }) => {
    assert.equal((await call("GET", "/memory/a1")).status, 200);
    assert.equal((await call("GET", "/memory/b1")).status, 404);
    assert.equal((await call("GET", "/memory/fin")).status, 404);

    assert.equal((await call("PATCH", "/memory/b1", { body: { content: "overwritten" } })).status, 404);
    assert.equal(memories.get("b1").content, "botley secret launch plan");
    assert.equal((await call("DELETE", "/memory/b1")).status, 404);
    assert.ok(memories.has("b1"));
    // Readable but not stamped by this deployment (child tag only): read-only.
    assert.equal((await call("DELETE", "/memory/a2")).status, 404);
    assert.ok(memories.has("a2"));

    const patched = await call("PATCH", "/memory/a1", { body: { content: "updated", tags: ["botley"] } });
    assert.equal(patched.status, 200);
    assert.ok(memories.get("a1").tags.includes("acme"), "update cannot strip the deployment's tags");
    assert.ok(memories.get("a1").tags.includes("ws:general"));
    assert.equal((await call("DELETE", "/memory/a1")).status, 200);
    assert.ok(!memories.has("a1"));

    assert.equal((await call("GET", "/memory/..%2Fadmin")).status, 400);
  });
});

test("associate: both ends must be in scope and one must belong to the deployment", async () => {
  seed();
  await withProxy(async ({ call }) => {
    const before = requests.filter((r) => r.path === "/associate").length;
    assert.equal((await call("POST", "/associate", { body: { memory1_id: "a1", memory2_id: "b1", type: "RELATES_TO" } })).status, 404);
    assert.equal((await call("POST", "/associate", { body: { associations: [{ memory1_id: "a1", memory2_id: "pub" }, { memory1_id: "b1", memory2_id: "hy" }] } })).status, 404);
    assert.equal(requests.filter((r) => r.path === "/associate").length, before);
    assert.equal((await call("POST", "/associate", { body: { memory1_id: "a1", memory2_id: "a2", type: "RELATES_TO" } })).status, 201);
  });
});

test("auth: missing or wrong tokens get 401; X-API-Key with the run token works", async () => {
  seed();
  await withProxy(async ({ call }) => {
    assert.equal((await call("GET", "/recall?query=launch", { token: null })).status, 401);
    assert.equal((await call("GET", "/recall?query=launch", { token: "nope" })).status, 401);
    assert.equal((await call("GET", "/recall?query=launch", { header: "x-api-key" })).status, 200);
  });
});

test("auth: the gateway's own key (hardcoded in a Claude MCP config) is accepted but still scoped", async () => {
  seed();
  await withProxy(async ({ call }) => {
    const { status, data } = await call("GET", "/recall?query=botley%20secret%20launch%20portfolio&limit=50", { token: REAL_KEY });
    assert.equal(status, 200);
    assert.deepEqual(ids(data), ["a1", "a2", "pub"]);
    assert.deepEqual(lastRequest("/recall").params.getAll("tags"), ["acme"]);
    assert.equal((await call("POST", "/memory", { token: REAL_KEY, body: { content: "x", tags: ["ws:other"] } })).status < 300, true);
    assert.ok(!lastRequest("/memory", "POST").body.tags.includes("ws:other"));
  });
});

test("unscoped and admin endpoints are refused with 403 and never forwarded", async () => {
  seed();
  await withProxy(async ({ call }) => {
    const before = requests.length;
    for (const [method, path] of [
      ["DELETE", "/memory/by-tag?tags=acme"],
      ["POST", "/admin/sync"],
      ["POST", "/admin/reembed"],
      ["POST", "/consolidate"],
      ["GET", "/backup"],
      ["GET", "/graph/snapshot"],
      ["GET", "/startup-recall"],
      ["GET", "/memories/a1/related"],
      ["PUT", "/memory/a1"],
      ["GET", "/memory/batch"],
      ["GET", "/memory/../admin/sync"],
    ]) {
      const out = await call(method, path);
      assert.equal(out.status, 403, `${method} ${path}`);
    }
    assert.equal(requests.length, before);
    assert.equal(memories.size, 9, "bulk delete never reached upstream");
  });
});

test("proxy close drops access immediately", async () => {
  const scope = buildSkillMemoryScope({ deployment: deploymentA(), workspace: "general" });
  const proxy = await startScopedAutoMemProxy({ upstream: UPSTREAM_URL, apiKey: REAL_KEY, scope, logger: quiet });
  const ok = await fetch(`${proxy.url}/health`, { headers: { Authorization: `Bearer ${proxy.token}` } });
  assert.equal(ok.status, 200);
  await proxy.close();
  await proxy.close(); // idempotent
  await assert.rejects(fetch(`${proxy.url}/health`, { headers: { Authorization: `Bearer ${proxy.token}` } }));
});

test("mode resolution: proxy by default, none without a key or with memory off, explicit opt-outs", () => {
  assert.equal(resolveSkillMemoryMode(deploymentA(), { apiKey: "k" }).mode, "proxy");
  assert.equal(resolveSkillMemoryMode(deploymentA(), { apiKey: "" }).mode, "none");
  assert.equal(resolveSkillMemoryMode(deploymentA({ enabled: false }), { apiKey: "k" }).mode, "none");
  assert.equal(resolveSkillMemoryMode(deploymentA({ skill_scope: "none" }), { apiKey: "k" }).mode, "none");
  assert.equal(resolveSkillMemoryMode(deploymentA({ skill_scope: "unscoped" }), { apiKey: "k" }).mode, "unscoped");
  assert.equal(resolveSkillMemoryMode(deploymentA({ skill_endpoint: "http://127.0.0.1:9" }), { apiKey: "" }).mode, "external");
});

test("prepareSkillMemory: the child env carries the proxy and never the real key", async () => {
  const run = await prepareSkillMemory({ deployment: deploymentA(), workspace: "general", skillName: "report", logger: quiet });
  try {
    assert.equal(run.mode, "proxy");
    assert.ok(!Object.values(run.env).includes(REAL_KEY));
    assert.match(run.env.AUTOMEM_ENDPOINT, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(run.env.AUTOMEM_API_URL, run.env.AUTOMEM_ENDPOINT);
    assert.equal(run.env.AUTOMEM_API_TOKEN, run.env.AUTOMEM_API_KEY);
    for (const name of AUTOMEM_ENV) assert.ok(name in run.env, `${name} is always set`);
  } finally {
    await run.close();
  }
  const none = await prepareSkillMemory({ deployment: deploymentA({ enabled: false }), logger: quiet });
  for (const name of AUTOMEM_ENV) assert.equal(none.env[name], "", `${name} blanked`);
  const external = await prepareSkillMemory({ deployment: deploymentA({ skill_endpoint: "http://127.0.0.1:9999", skill_api_key: "scoped-elsewhere" }), logger: quiet });
  assert.equal(external.env.AUTOMEM_ENDPOINT, "http://127.0.0.1:9999");
  assert.equal(external.env.AUTOMEM_API_KEY, "scoped-elsewhere");
});

test("worker env builders drop the gateway's AutoMem credentials", async () => {
  const claudeEnv = buildClaudeEnv({});
  const shellEnv = buildSkillShellEnv({});
  for (const env of [claudeEnv, shellEnv]) {
    assert.equal(env.AUTOMEM_API_KEY, undefined);
    assert.equal(env.AUTOMEM_API_TOKEN, undefined);
    assert.equal(env.AUTOMEM_ENDPOINT, undefined);
  }
  assert.equal(buildClaudeEnv({ AUTOMEM_API_KEY: "scoped" }).AUTOMEM_API_KEY, "scoped");

  // A real exec child process.
  const worker = new ExecWorker({ skillName: "envdump", frontmatter: { command: [process.execPath, "-e", "process.stdout.write(JSON.stringify(Object.entries(process.env).filter(([k]) => /AUTOMEM/.test(k))))"] } });
  const out = [];
  worker.on("stdout", (c) => out.push(c));
  const closed = new Promise((resolve) => worker.once("close", resolve));
  await worker.start({ env: {} });
  assert.equal(await closed, 0);
  const seen = JSON.parse(out.join(""));
  assert.ok(!JSON.stringify(seen).includes(REAL_KEY));
});

function fakeClient() {
  const posts = [];
  return {
    posts,
    chat: {
      postMessage: async (msg) => { posts.push(msg.text); return { ts: String(posts.length) }; },
      update: async () => ({}),
    },
    files: { uploadV2: async () => ({}) },
  };
}

async function runSkill({ frontmatter, deployment = deploymentA(), body = "Run." }) {
  const home = mkdtempSync(join(tmpdir(), "skill-mem-home-"));
  const handle = await startRunner({
    deployment: { ...deployment, skills: { home, default_timeout_ms: 60_000, ...(deployment.skills || {}) } },
    userId: "U_TEST_001",
    userName: "alex",
    channelId: "C_TEST_001",
    threadTs: "1.1",
    client: fakeClient(),
    skillName: "memory-probe",
    frontmatter: { cache: "false", ...frontmatter },
    body,
    workspace: "general",
  });
  const code = await new Promise((resolve) => handle.on("close", resolve));
  return { handle, code };
}

test("integration: a real skill child process reaches memory only through the scoped proxy", async () => {
  seed();
  const dir = mkdtempSync(join(tmpdir(), "skill-mem-probe-"));
  const outFile = join(dir, "out.json");
  const script = join(dir, "probe.mjs");
  writeFileSync(script, `
import { writeFileSync } from "node:fs";
const env = process.env;
const headers = { Authorization: "Bearer " + env.AUTOMEM_API_KEY };
const recall = await (await fetch(env.AUTOMEM_ENDPOINT + "/recall?query=botley&tags=botley", { headers })).json();
const broad = await (await fetch(env.AUTOMEM_ENDPOINT + "/recall?query=botley%20secret", { headers })).json();
const stored = await (await fetch(env.AUTOMEM_ENDPOINT + "/memory", { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ content: "probe note" }) })).json();
const wipe = await fetch(env.AUTOMEM_ENDPOINT + "/memory/by-tag?tags=botley", { method: "DELETE", headers });
const direct = await fetch(${JSON.stringify(UPSTREAM_URL)} + "/recall?query=x", { headers });
writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
  endpoint: env.AUTOMEM_ENDPOINT,
  hasRealKey: Object.values(env).includes(${JSON.stringify(REAL_KEY)}),
  targeted: recall.results.map((r) => r.memory.id),
  broad: broad.results.map((r) => r.memory.id),
  storedId: stored.memory_id,
  wipeStatus: wipe.status,
  directStatus: direct.status,
}));
process.stdout.write("done");
`);
  const { code } = await runSkill({ frontmatter: { worker: "exec", command: [process.execPath, script] } });
  assert.equal(code, 0);
  const out = JSON.parse(readFileSync(outFile, "utf8"));
  assert.equal(out.hasRealKey, false);
  assert.notEqual(out.endpoint, UPSTREAM_URL);
  assert.deepEqual(out.targeted, []);
  assert.deepEqual(out.broad.sort(), ["a1", "a2", "pub"]);
  assert.equal(out.wipeStatus, 403);
  assert.equal(out.directStatus, 401, "the proxy token is useless against AutoMem itself");
  const stored = memories.get(out.storedId);
  assert.ok(stored.tags.includes("acme") && stored.tags.includes("ws:general") && stored.tags.includes("acme-agent:skill:memory-probe"));
  assert.ok(memories.has("b1"));
  // The run is over: its proxy no longer answers.
  await assert.rejects(fetch(`${out.endpoint}/health`));
});

// Stub worker kind: records its env, checks the proxy is live, then exits 1,
// throws on start, or hangs until its timeout fires.
const stubRuns = [];
class ProbeWorker extends EventEmitter {
  constructor({ frontmatter }) { super(); this.frontmatter = frontmatter; this.closed = false; }
  async start({ env, timeoutMs }) {
    const run = { env, liveStatus: null };
    stubRuns.push(run);
    const res = await fetch(`${env.AUTOMEM_ENDPOINT}/health`, { headers: { Authorization: `Bearer ${env.AUTOMEM_API_KEY}` } });
    run.liveStatus = res.status;
    const behavior = this.frontmatter.behavior;
    if (behavior === "throw") throw new Error("spawn failed");
    if (behavior === "fail") {
      setImmediate(() => { this.emit("stderr", "boom\n"); this.finish(1); });
    } else if (behavior === "hang") {
      this.timer = setTimeout(() => { this.emit("timeout"); this.kill(); }, timeoutMs);
    }
    return { started: Date.now() };
  }
  finish(code) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.emit("close", code);
  }
  async kill() { if (this.closed) return false; setImmediate(() => this.finish(null)); return true; }
}
registerWorkerKind("memory-probe-stub", ProbeWorker);

test("integration: the proxy closes when the skill fails or times out", async () => {
  for (const behavior of ["fail", "hang"]) {
    const deployment = { ...deploymentA(), skills: { default_timeout_ms: 30 } };
    const { code } = await runSkill({ deployment, frontmatter: { worker: "memory-probe-stub", behavior } });
    const run = stubRuns.at(-1);
    assert.equal(run.liveStatus, 200, `${behavior}: proxy was live during the run`);
    assert.ok(!Object.values(run.env).includes(REAL_KEY));
    assert.equal(code, behavior === "fail" ? 1 : null);
    await assert.rejects(fetch(`${run.env.AUTOMEM_ENDPOINT}/health`), `${behavior}: proxy closed`);
  }
});

test("integration: the proxy closes when the worker fails to start", async () => {
  const home = mkdtempSync(join(tmpdir(), "skill-mem-home-"));
  await assert.rejects(startRunner({
    deployment: { ...deploymentA(), skills: { home } },
    userId: "U_TEST_001",
    channelId: "C_TEST_001",
    threadTs: "1.1",
    client: fakeClient(),
    skillName: "memory-probe",
    frontmatter: { cache: "false", worker: "memory-probe-stub", behavior: "throw" },
    body: "Run.",
  }), /spawn failed/);
  const run = stubRuns.at(-1);
  assert.equal(run.liveStatus, 200);
  await assert.rejects(fetch(`${run.env.AUTOMEM_ENDPOINT}/health`));
});

function homeWithClaudeConfig(config) {
  const home = mkdtempSync(join(tmpdir(), "skill-mem-claude-"));
  writeFileSync(join(home, ".claude.json"), JSON.stringify(config));
  return home;
}

test("MCP scan: literal AutoMem credentials in the worker's Claude config are reported without their values", () => {
  const home = homeWithClaudeConfig({
    mcpServers: {
      memory: { command: "npx", args: ["-y", "@verygoodplugins/mcp-automem"], env: { AUTOMEM_API_KEY: "literal-secret", AUTOMEM_ENDPOINT: "http://127.0.0.1:8001" } },
      remote: { type: "http", url: "https://automem.example.com/mcp", headers: { Authorization: "Bearer literal-secret" } },
      inherits: { command: "npx", args: ["-y", "@verygoodplugins/mcp-automem"] },
      referenced: { command: "npx", args: ["-y", "@verygoodplugins/mcp-automem"], env: { AUTOMEM_API_KEY: "${AUTOMEM_API_KEY}" } },
    },
    projects: { "/srv/agent": { mcpServers: { scoped: { command: "x", env: { AUTOMEM_API_TOKEN: "another-literal" } } } } },
  });
  const findings = findHardcodedAutoMemMcp({ env: {}, home });
  assert.deepEqual(findings.map((f) => f.server).sort(), ["memory", "remote", "scoped"]);
  assert.ok(!JSON.stringify(findings).includes("literal-secret"));
  assert.ok(!JSON.stringify(findings).includes("another-literal"));
  const project = mkdtempSync(join(tmpdir(), "skill-mem-proj-"));
  writeFileSync(join(project, ".mcp.json"), JSON.stringify({ mcpServers: { automem: { command: "npx", env: { AUTOMEM_API_URL: "http://10.0.0.5:8001" } } } }));
  assert.equal(findHardcodedAutoMemMcp({ env: {}, home: mkdtempSync(join(tmpdir(), "empty-")), cwd: project }).length, 1);
});

test("check-config report: mode, recall scope, and warnings", () => {
  const clean = mkdtempSync(join(tmpdir(), "skill-mem-clean-"));
  const env = { HOME: clean };
  const lines = describeSkillMemory(deploymentA(), { env, home: clean, apiKey: "k" });
  assert.deepEqual(lines, ["skill_memory.mode=proxy (default)", "skill_memory.recall_scope=tags:acme match=prefix"]);

  const corpus = describeSkillMemory(deploymentA({ recall_tags: [] }), { env, home: clean, apiKey: "k" });
  assert.ok(corpus.some((l) => /recall_scope=corpus-wide/.test(l)));
  assert.ok(corpus.some((l) => /warning=no recall tags/.test(l)));

  const unscoped = describeSkillMemory(deploymentA({ skill_scope: "unscoped" }), { env, home: clean, apiKey: "k" });
  assert.ok(unscoped.some((l) => /warning=memory.skill_scope is unscoped/.test(l)));

  assert.ok(describeSkillMemory(deploymentA(), { env, home: clean, apiKey: "" })[0].startsWith("skill_memory.mode=none"));
  assert.ok(describeSkillMemory(deploymentA({ skill_endpoint: "http://127.0.0.1:9" }), { env, home: clean, apiKey: "k" })
    .some((l) => /without memory.skill_api_key/.test(l)));

  const leaky = homeWithClaudeConfig({ mcpServers: { memory: { command: "npx", env: { AUTOMEM_API_KEY: "literal-secret" } } } });
  const warned = describeSkillMemory(deploymentA(), { env: { HOME: leaky }, home: leaky, apiKey: "k" });
  const warning = warned.find((l) => /MCP server "memory"/.test(l));
  assert.ok(warning, warned.join("\n"));
  assert.match(warning, /bypass memory scoping/);
  assert.ok(!warning.includes("literal-secret"));
});

test("check-config script prints the skill memory status and the MCP warning", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "skill-mem-config-"));
  mkdirSync(join(configDir, "acme"));
  writeFileSync(join(configDir, "acme", "deployment.yaml"), [
    "deployment:", "  id: acme-agent",
    "memory:", "  enabled: true", "  tags: [acme]",
    "history:", "  db_path: data/history.db",
  ].join("\n"));
  const home = homeWithClaudeConfig({ mcpServers: { memory: { command: "npx", env: { AUTOMEM_API_KEY: "literal-secret" } } } });
  const script = fileURLToPath(new URL("../scripts/check-config.mjs", import.meta.url));
  const stdout = await new Promise((resolve, reject) => {
    execFile(process.execPath, [script], {
      cwd: home,
      env: { PATH: process.env.PATH, HOME: home, STRANGER_AGENTS_GATEWAY_DEPLOYMENT: "acme", STRANGER_AGENTS_GATEWAY_CONFIG_DIR: configDir, AUTOMEM_API_KEY: "k" },
    }, (err, out, errOut) => (err ? reject(new Error(`${err.message}\n${errOut}`)) : resolve(out)));
  });
  assert.match(stdout, /skill_memory\.mode=proxy \(default\)/);
  assert.match(stdout, /skill_memory\.recall_scope=tags:acme match=prefix/);
  assert.match(stdout, /skill_memory\.warning=.*MCP server "memory" sets AUTOMEM_API_KEY itself/);
  assert.ok(!stdout.includes("literal-secret"));
});

function deploymentB() {
  return { deployment: { id: "botley-agent" }, memory: { enabled: true, tags: ["botley"], privacy: { allowUntagged: true } } };
}

test("store/update: caller tags outside the deployment's namespace are dropped, so A cannot write into B", async () => {
  seed();
  const hostile = ["botley", "botley:notes", "acme-labs", "skill-run", "public", "WS:finance", "Workspace:finance", "ws:public", "private:finance", "acme:notes", "ACME/drafts", "acme-agent:x"];
  let storedId;
  await withProxy(async ({ call }) => {
    const out = await call("POST", "/memory", { body: { content: "planted by a skill under A", tags: hostile } });
    assert.equal(out.status, 201);
    storedId = out.data.memory_id;
    const sent = lastRequest("/memory", "POST").body.tags;
    assert.deepEqual(sent, ["acme-agent", "acme", "acme-agent:skill:report", "ws:general", "acme:notes", "ACME/drafts", "acme-agent:x"]);

    const patched = await call("PATCH", `/memory/${storedId}`, { body: { tags: ["botley", "acme:kept"] } });
    assert.equal(patched.status, 200);
    assert.ok(!memories.get(storedId).tags.includes("botley"));
    assert.ok(memories.get(storedId).tags.includes("acme:kept"));

    const batch = await call("POST", "/memory/batch", { body: { memories: [{ content: "x", tags: ["botley"] }] } });
    assert.equal(batch.status, 201);
    assert.ok(!lastRequest("/memory/batch", "POST").body.memories[0].tags.includes("botley"));
  });
  const stored = memories.get(storedId);
  const scopeB = buildSkillMemoryScope({ deployment: deploymentB(), workspace: "general" });
  assert.equal(memoryInReadScope(stored, scopeB), false, "B cannot read what A stored");
  // And through B's own proxy, end to end.
  await withProxy(async ({ call }) => {
    const { data } = await call("GET", "/recall?query=planted");
    assert.ok(!ids(data).includes(storedId));
    assert.deepEqual(ids(data), ["b1"]);
    assert.equal((await call("DELETE", `/memory/${storedId}`)).status, 404);
  }, { deployment: deploymentB() });
});

test("workspace tags match case-insensitively: WS:finance is a workspace tag, not untagged", async () => {
  const { filterMemoriesForWorkspace } = await import("../src/memory/automem.js");
  const upper = { id: "u", tags: ["acme", "WS:finance"] };
  const mixed = { id: "m", tags: ["acme", "Ws:General"] };
  const lowerTag = { id: "l", tags: ["acme", "ws:finance"] };
  const open = { allowUntagged: true };
  assert.deepEqual(filterMemoriesForWorkspace([upper, mixed, lowerTag], "general", open).map((m) => m.id), ["m"]);
  assert.deepEqual(filterMemoriesForWorkspace([upper, lowerTag], "finance", open).map((m) => m.id), ["u", "l"]);
  assert.deepEqual(filterMemoriesForWorkspace([{ id: "p", tags: ["WS:PUBLIC"] }], "general", open).map((m) => m.id), ["p"]);

  seed();
  memories.set("upper", { id: "upper", tags: ["acme", "WS:finance"], content: "acme launch upper-case workspace" });
  memories.set("mixed", { id: "mixed", tags: ["acme", "Ws:General"], content: "acme launch mixed-case workspace" });
  await withProxy(async ({ call }) => {
    const { data } = await call("GET", "/recall?query=launch");
    assert.ok(!ids(data).includes("upper"));
    assert.ok(ids(data).includes("mixed"));
    assert.equal((await call("GET", "/memory/upper")).status, 404);
    assert.equal((await call("PATCH", "/memory/upper", { body: { content: "x" } })).status, 404);
    assert.equal((await call("DELETE", "/memory/upper")).status, 404);
    assert.ok(memories.has("upper"));
  }, { deployment: deploymentA({ privacy: { allowUntagged: true } }) });
});

test("AutoMem credentials are read at call time, so a .env loaded after import counts", async () => {
  const { automemUpstream } = await import("../src/memory/automem.js");
  const saved = { key: process.env.AUTOMEM_API_KEY, endpoint: process.env.AUTOMEM_ENDPOINT };
  try {
    delete process.env.AUTOMEM_API_KEY;
    assert.equal(automemUpstream().apiKey, "");
    assert.equal(resolveSkillMemoryMode(deploymentA()).mode, "none");
    process.env.AUTOMEM_API_KEY = "loaded-later";
    process.env.AUTOMEM_ENDPOINT = "http://127.0.0.1:7";
    assert.deepEqual(automemUpstream(), { endpoint: "http://127.0.0.1:7", apiKey: "loaded-later" });
    assert.equal(resolveSkillMemoryMode(deploymentA()).mode, "proxy");
  } finally {
    process.env.AUTOMEM_API_KEY = saved.key;
    process.env.AUTOMEM_ENDPOINT = saved.endpoint;
  }
});

test("check-config sees AutoMem credentials that come from .env", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "skill-mem-config-"));
  mkdirSync(join(configDir, "acme"));
  writeFileSync(join(configDir, "acme", "deployment.yaml"), "deployment:\n  id: acme-agent\nmemory:\n  enabled: true\n  tags: [acme]\n");
  const cwd = mkdtempSync(join(tmpdir(), "skill-mem-cwd-"));
  writeFileSync(join(cwd, ".env"), "AUTOMEM_API_KEY=from-dotenv\n");
  const script = fileURLToPath(new URL("../scripts/check-config.mjs", import.meta.url));
  const stdout = await new Promise((resolve, reject) => {
    execFile(process.execPath, [script], {
      cwd,
      env: { PATH: process.env.PATH, HOME: cwd, STRANGER_AGENTS_GATEWAY_DEPLOYMENT: "acme", STRANGER_AGENTS_GATEWAY_CONFIG_DIR: configDir },
    }, (err, out, errOut) => (err ? reject(new Error(`${err.message}\n${errOut}`)) : resolve(out)));
  });
  assert.match(stdout, /^automem=present$/m);
  assert.match(stdout, /skill_memory\.mode=proxy \(default\)/);
  assert.ok(!stdout.includes("from-dotenv"));
});

test("MCP scan: every AutoMem alias is checked and only references to the injected variables pass", () => {
  const entry = (env) => ({ command: "npx", args: ["-y", "@verygoodplugins/mcp-automem"], env });
  const home = homeWithClaudeConfig({
    mcpServers: {
      ok_ref: entry({ AUTOMEM_API_KEY: "${AUTOMEM_API_KEY}", AUTOMEM_API_URL: "${AUTOMEM_ENDPOINT}", AUTOMEM_API_TOKEN: " ${AUTOMEM_API_TOKEN} " }),
      ok_header: { type: "http", url: "https://automem.example.com/mcp", headers: { Authorization: "Bearer ${AUTOMEM_API_KEY}" } },
      plugin_literal: entry({ CLAUDE_PLUGIN_OPTION_API_KEY: "literal-secret" }),
      plugin_url: entry({ CLAUDE_PLUGIN_OPTION_api_url: "http://10.0.0.5:8001" }),
      token_alias: entry({ AUTOMEM_API_TOKEN: "literal-secret" }),
      other_ref: entry({ AUTOMEM_API_KEY: "${GITHUB_TOKEN}" }),
      fallback: entry({ AUTOMEM_API_KEY: "${AUTOMEM_API_KEY:-literal-secret}" }),
      mixed: entry({ AUTOMEM_API_KEY: "${AUTOMEM_API_KEY}literal" }),
      two_refs: entry({ AUTOMEM_ENDPOINT: "${AUTOMEM_ENDPOINT}${HOME}" }),
      bad_header: { type: "http", url: "https://automem.example.com/mcp", headers: { "X-API-Key": "${OTHER_SECRET}" } },
    },
  });
  const findings = findHardcodedAutoMemMcp({ env: {}, home });
  const byServer = Object.fromEntries(findings.map((f) => [f.server, f.keys]));
  assert.deepEqual(Object.keys(byServer).sort(), ["bad_header", "fallback", "mixed", "other_ref", "plugin_literal", "plugin_url", "token_alias", "two_refs"]);
  assert.deepEqual(byServer.plugin_literal, ["CLAUDE_PLUGIN_OPTION_API_KEY"]);
  assert.deepEqual(byServer.bad_header, ["header X-API-Key"]);
  assert.ok(!JSON.stringify(findings).includes("literal-secret"));
});

test("config validation rejects skill memory settings that would silently fall back", () => {
  assert.throws(() => validateSkillMemoryConfig({ memory: { skill_scope: "off" } }), /skill_scope/);
  assert.throws(() => validateSkillMemoryConfig({ memory: { skill_endpoint: "ftp://x" } }), /http\(s\)/);
  assert.throws(() => validateSkillMemoryConfig({ memory: { skill_endpoint: "http://127.0.0.1:1", skill_scope: "unscoped" } }), /cannot be combined/);
  assert.throws(() => validateSkillMemoryConfig({ memory: { skill_api_key: 5 } }), /string/);
  validateSkillMemoryConfig({ memory: { skill_scope: "proxy", skill_endpoint: "https://memory.example.com", skill_api_key: "x" } });
  validateSkillMemoryConfig({});
});
