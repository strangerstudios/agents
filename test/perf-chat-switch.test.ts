// Tests for WAN chat-switching quick wins:
// 1) SessionView LRU cache, ?after= delta catch-up, deduped prefetch, and user eviction
// 2) DecisionsPanel open-first (status=open + resolvedCount), lazy resolved, and LRU cache
// 3) Workspace artifact binary/size gating and panel visibility gating
// 4) compressedJson() gzip headers on hot chat-switching routes
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const tmp = mkdtempSync(join(tmpdir(), "perf-chat-switch-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-perf-chat-switch-0123456789";
process.env.STRANGER_AGENTS_FEATURES = "sessions,orchestrator,orchestrator.session_decisions,workspace.views,workspace.project_focus";
(process.env as Record<string, string>).NODE_ENV = "test";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const wsRoot = join(tmp, "ws");
const artDir = join(wsRoot, "artifacts");
mkdirSync(artDir, { recursive: true });
writeFileSync(join(artDir, "large.md"), "# Report\n" + "line of markdown content for gzip test\n".repeat(400));
writeFileSync(join(artDir, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

const { getDb, createThread, insertApiKey } = await import("../lib/db" + ".ts");
const { hashApiKey } = await import("../lib/api-auth" + ".ts");
const store = await import("../lib/orchestrator/store" + ".ts");
const sessionCache = await import("../lib/session-cache" + ".ts");
const decisionsCache = await import("../lib/decisions-cache" + ".ts");
const artifacts = await import("../lib/artifacts" + ".ts");
const focusView = await import("../lib/project-focus-view" + ".ts");
const turnAttach = await import("../lib/chat-turn-attach" + ".ts");
const decisionsRoute = await import("../app/api/orchestrator/decisions/route" + ".ts");
const workersRoute = await import("../app/api/orchestrator/workers/route" + ".ts");
const wsArtifactsRoute = await import("../app/api/threads/[id]/workspace-artifacts/route" + ".ts");
const wsChangesRoute = await import("../app/api/threads/[id]/workspace-changes/route" + ".ts");

after(() => rmSync(tmp, { recursive: true, force: true }));

const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role) VALUES (1, 'admin@example.com', 'Admin', 'admin')").run();
insertApiKey({ id: "k1", userId: 1, name: "t", keyHash: hashApiKey("fg_perfkey1"), keyPrefix: "fg_perf" });
db.prepare("INSERT INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES ('ws-1', 'WS', 'linked', ?, 'botley', 'ready', ?, 1)")
  .run(wsRoot, JSON.stringify({ sessions: { harnesses: [{ id: "claude" }], default: "claude", orchestrator: true } }));

const authedReq = (url: string, extraHeaders: Record<string, string> = {}) =>
  new Request(`http://127.0.0.1${url}`, {
    headers: { authorization: "Bearer fg_perfkey1", ...extraHeaders },
  });

async function readMaybeGzipJson(res: Response): Promise<unknown> {
  const buf = Buffer.from(await res.arrayBuffer());
  const text = res.headers.get("content-encoding") === "gzip" ? gunzipSync(buf).toString("utf8") : buf.toString("utf8");
  return JSON.parse(text);
}

// ─── 1. Session cache LRU + delta catch-up + deduped prefetch ───

test("session cache enforces bounded LRU, refreshes recency, and clears on user switch", () => {
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("alice@example.com");

  for (let i = 0; i < sessionCache.SESSION_CACHE_MAX_ENTRIES + 5; i++) {
    sessionCache.setCachedSession(`t-${i}`, {
      items: [{ id: `m-${i}`, role: "assistant", text: `hi ${i}` }],
      liveCursor: `cur-${i}`,
      fetchedAt: 1000 + i,
    });
  }
  // Oldest 5 evicted (t-0..t-4), newest 20 kept.
  assert.equal(sessionCache.getCachedSession("t-0"), null);
  assert.equal(sessionCache.getCachedSession("t-4"), null);
  assert.ok(sessionCache.getCachedSession("t-5"));

  // Accessing t-5 refreshes it, so adding one more evicts t-6 instead of t-5.
  sessionCache.setCachedSession("t-extra", { items: [], liveCursor: "cur-extra", fetchedAt: 9999 });
  assert.ok(sessionCache.getCachedSession("t-5"));
  assert.equal(sessionCache.getCachedSession("t-6"), null);

  // User switch evicts all cached sessions.
  sessionCache.setSessionCacheUser("bob@example.com");
  assert.equal(sessionCache.getCachedSession("t-5"), null);
  assert.equal(sessionCache.getCachedSession("t-extra"), null);
  sessionCache.clearSessionCache();
});

test("session cache applies ?after= deltas, preserves beforeCursor, and handles reset", () => {
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("alice@example.com");

  sessionCache.applyTranscriptToCache("t-delta", {
    items: [
      { id: "1", role: "user", text: "hello" },
      { id: "2", role: "assistant", text: "partial" },
    ],
    before_cursor: "before-1",
    live_cursor: "cur-1",
  }, null, 1000);

  // Incremental delta updates item 2 and appends item 3 while keeping beforeCursor.
  const merged = sessionCache.applyTranscriptToCache("t-delta", {
    items: [
      { id: "2", role: "assistant", text: "final answer" },
      { id: "3", role: "assistant", text: "follow-up" },
    ],
    live_cursor: "cur-2",
  }, "cur-1", 2000);

  assert.equal(merged.items.length, 3);
  assert.equal(merged.items[1].text, "final answer");
  assert.equal(merged.items[2].text, "follow-up");
  assert.equal(merged.beforeCursor, "before-1");
  assert.equal(merged.liveCursor, "cur-2");

  // Reset replaces items and beforeCursor cleanly.
  const reset = sessionCache.applyTranscriptToCache("t-delta", {
    items: [{ id: "new-1", role: "user", text: "fresh" }],
    before_cursor: null,
    live_cursor: "cur-new",
    reset: true,
    reset_reason: "file",
  }, "cur-2", 3000);

  assert.deepEqual(reset.items.map((i: { id: string }) => i.id), ["new-1"]);
  assert.equal(reset.beforeCursor, null);
  assert.equal(reset.liveCursor, "cur-new");
  sessionCache.clearSessionCache();
});

test("pending transcript reads leave cached messages, cursors, and freshness intact", async (t) => {
  sessionCache.clearSessionCache();
  t.after(() => sessionCache.clearSessionCache());
  const cached = sessionCache.setCachedSession("t-pending", {
    items: [{ id: "a1", role: "assistant", text: "Cached reply" }],
    beforeCursor: "before-1",
    liveCursor: "cur-1",
    fetchedAt: 1000,
  });
  t.mock.method(globalThis, "fetch", async () => Response.json({
    items: [], pending: true, live_cursor: "pending-cursor",
  }));

  for (const opts of [{ limit: 60 }, { after: "cur-1" }]) {
    const result = await sessionCache.fetchSessionTranscript("t-pending", opts);
    assert.equal(result.data?.pending, true);
    assert.equal(sessionCache.getCachedSession("t-pending"), cached);
  }
  await sessionCache.fetchSessionTranscript("t-not-cached");
  assert.equal(sessionCache.getCachedSession("t-not-cached"), null);
});

test("prefetchSession deduplicates in-flight fetches and uses ?after= when cursor is cached", async () => {
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("alice@example.com");
  const savedFetch = globalThis.fetch;
  const requested: string[] = [];
  let releaseTranscript!: () => void;
  const gate = new Promise<void>((r) => { releaseTranscript = r; });

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    requested.push(url);
    if (url.includes("/transcript")) {
      await gate;
      return new Response(JSON.stringify({
        items: [{ id: "m1", role: "assistant", text: "cached reply" }],
        before_cursor: "b1",
        live_cursor: "c1",
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      session: { harness: "claude", model: "claude-opus-5-5", cwd: "/tmp", closed_at: null },
      pane: null,
    }), { status: 200 });
  }) as typeof fetch;

  try {
    sessionCache.prefetchSession("t-pre", 10_000);
    // Second rapid hover while in flight must not double-fetch.
    sessionCache.prefetchSession("t-pre", 10_100);
    releaseTranscript();
    await new Promise((r) => setTimeout(r, 10));

    assert.deepEqual(requested, [
      "/api/sessions/t-pre",
      "/api/sessions/t-pre/transcript?limit=60",
    ]);
    const entry = sessionCache.getCachedSession("t-pre");
    assert.equal(entry?.liveCursor, "c1");
    assert.equal(entry?.session?.harness, "claude");

    // Within freshness window (15s), prefetch skips.
    sessionCache.prefetchSession("t-pre", 15_000);
    assert.equal(requested.length, 2);

    // After freshness window, prefetch uses ?after=c1 instead of ?limit=60.
    sessionCache.prefetchSession("t-pre", Date.now() + 60_000);
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(requested.includes("/api/sessions/t-pre/transcript?after=c1"));
  } finally {
    globalThis.fetch = savedFetch;
    sessionCache.clearSessionCache();
  }
});

// ─── 2. Decisions open-first + lazy resolved + LRU cache + gzip ───

test("decisions status=open returns pending, awaiting, and snoozed plus resolvedCount, and compresses large payloads", async () => {
  const thread = createThread({ title: "Orch test", userId: 1, workspaceId: "ws-1" });

  // Pending card
  store.createOrUpsertDecision({
    threadId: thread.id, userId: 1, title: "Pending choice", problem: "Pick one",
    options: [{ label: "A" }, { label: "B" }], priority: "high",
  });
  // Snoozed card (must stay in status=open!)
  const { decision: snoozed } = store.createOrUpsertDecision({
    threadId: thread.id, userId: 1, title: "Snoozed choice", problem: "Later",
    options: [{ label: "Wait" }],
  });
  db.prepare("UPDATE orchestrator_decisions SET snoozed_until = ? WHERE id = ?")
    .run(new Date(Date.now() + 3_600_000).toISOString(), snoozed.id);

  // Awaiting-orchestrator card (answered in chat, must stay in status=open!)
  const { decision: awaiting } = store.createOrUpsertDecision({
    threadId: thread.id, userId: 1, title: "Awaiting card", problem: "Answered in chat",
    options: [{ label: "Yes" }],
  });
  db.prepare("UPDATE orchestrator_decisions SET chat_answered_at = datetime('now') WHERE id = ?").run(awaiting.id);

  // Resolved cards (heavy history — enough to exceed compressedJson 8KB threshold!)
  const longProblem = "Historical resolved decision detail. ".repeat(40);
  for (let i = 0; i < 12; i++) {
    const { decision: res } = store.createOrUpsertDecision({
      threadId: thread.id, userId: 1, title: `Resolved #${i}`, problem: longProblem,
      options: [{ label: "Done", description: longProblem.slice(0, 400) }],
    });
    db.prepare("UPDATE orchestrator_decisions SET status = 'resolved', resolved_at = datetime('now') WHERE id = ?").run(res.id);
  }

  // status=open returns all 3 non-resolved cards + exact resolvedCount=12
  const openRes = await decisionsRoute.GET(authedReq(`/api/orchestrator/decisions?threadId=${thread.id}&status=open`, { "accept-encoding": "gzip" }));
  assert.equal(openRes.status, 200);
  assert.equal(openRes.headers.get("vary"), "Accept-Encoding");
  const openBody = await readMaybeGzipJson(openRes) as { items: Array<{ title: string }>; resolvedCount: number };
  assert.equal(openBody.items.length, 3);
  assert.equal(openBody.resolvedCount, 12);
  assert.deepEqual(
    openBody.items.map((d) => d.title).sort(),
    ["Awaiting card", "Pending choice", "Snoozed choice"],
  );

  // status=resolved lazily returns the 12 resolved items AND gzips (>8KB)
  const resolvedRes = await decisionsRoute.GET(authedReq(`/api/orchestrator/decisions?threadId=${thread.id}&status=resolved`, { "accept-encoding": "gzip" }));
  assert.equal(resolvedRes.status, 200);
  assert.equal(resolvedRes.headers.get("content-encoding"), "gzip");
  const resolvedBody = await readMaybeGzipJson(resolvedRes) as { items: unknown[] };
  assert.equal(resolvedBody.items.length, 12);
});

test("decisions cache stores open/resolved per thread and clears on user switch", () => {
  decisionsCache.clearDecisionsCache();
  decisionsCache.setDecisionsCacheUser("alice@example.com");
  decisionsCache.setCachedDecisions("t1", {
    openItems: [{ id: "d1" }],
    resolvedCount: 5,
    resolvedLoaded: false,
    workers: [{ threadId: "w1" }],
    fetchedAt: 1000,
  });
  const hit = decisionsCache.getCachedDecisions("t1");
  assert.equal(hit?.openItems.length, 1);
  assert.equal(hit?.resolvedCount, 5);
  assert.equal(hit?.resolvedLoaded, false);

  decisionsCache.setDecisionsCacheUser("bob@example.com");
  assert.equal(decisionsCache.getCachedDecisions("t1"), null);
  decisionsCache.clearDecisionsCache();
});

// ─── 3. Workspace artifact binary/image skip & pane visibility gating ───

test("artifact binary helpers exclude images, audio, and binaries while allowing text", () => {
  for (const p of [
    "artifacts/shot.png", "artifacts/a.JPG", "artifacts/b.jpeg", "artifacts/c.gif",
    "artifacts/d.webp", "artifacts/e.ico", "artifacts/f.pdf", "artifacts/g.zip",
    "artifacts/h.mp4", "artifacts/i.mov", "artifacts/j.woff2", "artifacts/k.ttf",
    "artifacts/l.mp3", "artifacts/m.wav",
  ]) {
    assert.equal(artifacts.isBinaryArtifactPath(p), true, `expected binary: ${p}`);
    assert.equal(artifacts.shouldReadWorkspaceArtifactText(p, 1024, 256 * 1024), false, `must not text-read: ${p}`);
  }
  assert.equal(artifacts.isImagePath("artifacts/shot.png"), true);
  assert.equal(artifacts.isImagePath("artifacts/note.md"), false);

  for (const p of ["artifacts/report.md", "artifacts/out.txt", "artifacts/patch.diff", "artifacts/index.html", "artifacts/data.json"]) {
    assert.equal(artifacts.isBinaryArtifactPath(p), false, `expected text: ${p}`);
    assert.equal(artifacts.shouldReadWorkspaceArtifactText(p, 1024, 256 * 1024), true);
    assert.equal(artifacts.shouldReadWorkspaceArtifactText(p, 300 * 1024, 256 * 1024), false, "exceeds size cap");
  }
});

test("workspaceViewsVisible gates artifacts and changed views accurately", () => {
  const layout = (open: string[], collapsed: string[] = [], maximized: string | null = null) => ({ open, collapsed, maximized });
  assert.equal(focusView.workspaceViewsVisible({ loaded: false, raw: layout(["artifacts"]) }, "changed", true, ["artifacts"]), false);
  assert.equal(focusView.workspaceViewsVisible({ loaded: true, raw: null }, "changed", true, ["artifacts"]), false);
  assert.equal(focusView.workspaceViewsVisible({ loaded: true, raw: null }, "changed", true, ["changed"]), true);
  assert.equal(focusView.workspaceViewsVisible({ loaded: true, raw: layout(["changed", "artifacts"], ["artifacts"]) }, "changed", true, ["artifacts"]), false);
  assert.equal(focusView.workspaceViewsVisible({ loaded: true, raw: layout(["changed", "artifacts"]) }, "changed", true, ["artifacts"]), true);
  assert.equal(focusView.workspaceViewsVisible({ loaded: true, raw: layout(["changed", "artifacts"]) }, "changed", false, ["artifacts"]), false);
});

// ─── 4. compressedJson() gzip headers on hot routes ───

test("hot chat-switch routes return gzip Content-Encoding and Vary for >=8KB payloads", async () => {
  const thread = createThread({ title: "Compression test", userId: 1, workspaceId: "ws-1" });

  // workspace-artifacts ?read= on a >8KB markdown file compresses cleanly
  const readRes = await wsArtifactsRoute.GET(
    authedReq(`/api/threads/${thread.id}/workspace-artifacts?read=artifacts%2Flarge.md`, { "accept-encoding": "gzip" }),
    { params: Promise.resolve({ id: thread.id }) },
  );
  assert.equal(readRes.status, 200);
  assert.equal(readRes.headers.get("content-encoding"), "gzip");
  assert.equal(readRes.headers.get("vary"), "Accept-Encoding");
  const readJson = await readMaybeGzipJson(readRes) as { path: string; content: string };
  assert.equal(readJson.path, "artifacts/large.md");
  assert.ok(readJson.content.startsWith("# Report"));

  // workers + workspace-changes carry Vary: Accept-Encoding from compressedJson()
  const workersRes = await workersRoute.GET(authedReq(`/api/orchestrator/workers?threadId=${thread.id}`, { "accept-encoding": "gzip" }));
  assert.equal(workersRes.status, 200);
  assert.equal(workersRes.headers.get("vary"), "Accept-Encoding");

  const changesRes = await wsChangesRoute.GET(
    authedReq(`/api/threads/${thread.id}/workspace-changes`, { "accept-encoding": "gzip" }),
    { params: Promise.resolve({ id: thread.id }) },
  );
  assert.equal(changesRes.status, 200);
  assert.equal(changesRes.headers.get("vary"), "Accept-Encoding");
});

// ─── 5. Round-1 review regressions ───

test("delayed session & decisions fetches cannot repopulate cache across user/logout boundaries", async () => {
  sessionCache.clearSessionCache();
  decisionsCache.clearDecisionsCache();
  sessionCache.setSessionCacheUser("alice@example.com|admin|1");
  decisionsCache.setDecisionsCacheUser("alice@example.com|admin|1");
  const aliceSessGen = sessionCache.getSessionCacheGeneration();
  const aliceDecGen = decisionsCache.getDecisionsCacheGeneration();

  const savedFetch = globalThis.fetch;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    await gate;
    if (url.includes("/transcript")) {
      return new Response(JSON.stringify({
        items: [{ id: "secret-1", role: "assistant", text: "Alice private transcript" }],
        live_cursor: "c-secret",
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      session: { harness: "claude", model: "claude-opus-5-5", cwd: "/alice", closed_at: null },
      pane: null,
    }), { status: 200 });
  }) as typeof fetch;

  try {
    const pInfo = sessionCache.fetchSessionInfo("t-alice");
    const pTx = sessionCache.fetchSessionTranscript("t-alice", { limit: 60 });

    // Switch to Bob (or logout) while Alice's requests are in flight.
    sessionCache.setSessionCacheUser("bob@example.com|member|0");
    decisionsCache.setDecisionsCacheUser("bob@example.com|member|0");
    release();

    const [infoRes, txRes] = await Promise.all([pInfo, pTx]);
    assert.equal(infoRes.stale, true);
    assert.equal(txRes.stale, true);
    assert.equal(sessionCache.getCachedSession("t-alice"), null);
    assert.equal(sessionCache.setCachedSession("t-alice", { items: [{ id: "x", role: "user", text: "stale" }] }, aliceSessGen), null);

    // Decisions cache rejects writes using Alice's stale generation.
    assert.equal(decisionsCache.setCachedDecisions("t-alice", { openItems: [{ id: "d1" }] }, aliceDecGen), null);
    assert.equal(decisionsCache.applyOpenDecisionsUpdate("t-alice", { openItems: [{ id: "d1" }], resolvedCount: 1 }, aliceDecGen), null);
    assert.equal(decisionsCache.getCachedDecisions("t-alice"), null);
  } finally {
    globalThis.fetch = savedFetch;
    sessionCache.clearSessionCache();
    decisionsCache.clearDecisionsCache();
  }
});

test("access-denied 404/403/401 evicts warm session cache while explicit no_transcript 404 does not report denied", async () => {
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("member@example.com");
  const savedFetch = globalThis.fetch;

  const seedWarm = () => sessionCache.setCachedSession("t-revoked", {
    session: { harness: "claude", model: "claude-opus-5-5", cwd: "/priv", closed_at: null },
    items: [{ id: "m1", role: "assistant", text: "Previously cached private data" }],
    beforeCursor: "b1",
    liveCursor: "c1",
    noTranscript: false,
    fetchedAt: 1000,
  });

  try {
    // 1) Guard 404 (revoked chat.team_read / workspace access — no `no_transcript` code) must evict.
    seedWarm();
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "Not found" }), { status: 404 })) as typeof fetch;
    const tx404 = await sessionCache.fetchSessionTranscript("t-revoked", { after: "c1" });
    assert.equal(tx404.denied, true);
    assert.equal(sessionCache.getCachedSession("t-revoked"), null);

    // 2) Guard 403 must evict.
    seedWarm();
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 })) as typeof fetch;
    const tx403 = await sessionCache.fetchSessionTranscript("t-revoked", { after: "c1" });
    assert.equal(tx403.denied, true);
    assert.equal(sessionCache.getCachedSession("t-revoked"), null);

    // 3) Info 404/401 must evict.
    seedWarm();
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "Not authenticated" }), { status: 401 })) as typeof fetch;
    const info401 = await sessionCache.fetchSessionInfo("t-revoked");
    assert.equal(info401.denied, true);
    assert.equal(sessionCache.getCachedSession("t-revoked"), null);

    // 4) Legitimate `no_transcript` 404 marks noTranscript without denied, clearing old items.
    seedWarm();
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "No transcript", code: "no_transcript" }), { status: 404 })) as typeof fetch;
    const txEmpty = await sessionCache.fetchSessionTranscript("t-revoked", { limit: 60 });
    assert.equal(txEmpty.denied, false);
    assert.equal(txEmpty.code, "no_transcript");
    const cached = sessionCache.getCachedSession("t-revoked");
    assert.equal(cached?.noTranscript, true);
    assert.deepEqual(cached?.items, []);
  } finally {
    globalThis.fetch = savedFetch;
    sessionCache.clearSessionCache();
  }
});

test("decisions resolvedCount invalidation persists synchronously to cache", () => {
  decisionsCache.clearDecisionsCache();
  decisionsCache.setDecisionsCacheUser("admin@example.com");
  const gen = decisionsCache.getDecisionsCacheGeneration();

  // Warm cache with 1 resolved decision loaded.
  decisionsCache.setCachedDecisions("t-orch", {
    openItems: [{ id: "o1" }],
    resolvedItems: [{ id: "r1" }],
    resolvedLoaded: true,
    resolvedCount: 1,
    workers: [],
    fetchedAt: 1000,
  }, gen);

  // Open refresh reports resolvedCount=2 while on Open tab → must invalidate resolvedLoaded in cache immediately.
  const updated = decisionsCache.applyOpenDecisionsUpdate("t-orch", {
    openItems: [],
    resolvedCount: 2,
    tab: "open",
    fetchedAt: 2000,
  }, gen);
  assert.ok(updated);
  assert.equal(updated.resolvedInvalidated, true);
  assert.equal(updated.entry.resolvedLoaded, false);
  assert.equal(updated.entry.resolvedCount, 2);
  assert.deepEqual(updated.entry.resolvedItems, []);

  // Reading back after a thread switch sees the invalidated flag & updated count.
  const afterSwitch = decisionsCache.getCachedDecisions("t-orch");
  assert.equal(afterSwitch?.resolvedLoaded, false);
  assert.equal(afterSwitch?.resolvedCount, 2);
  assert.deepEqual(afterSwitch?.resolvedItems, []);
  decisionsCache.clearDecisionsCache();
});

test("evicted base discards in-flight ?after= delta instead of storing truncated history", async () => {
  sessionCache.clearSessionCache();
  sessionCache.setSessionCacheUser("admin@example.com");
  const savedFetch = globalThis.fetch;

  // Seed t-old with full history + beforeCursor.
  sessionCache.setCachedSession("t-old", {
    items: [
      { id: "m1", role: "user", text: "first" },
      { id: "m2", role: "assistant", text: "second" },
    ],
    beforeCursor: "b-old",
    liveCursor: "c-1",
    fetchedAt: 1000,
  });

  let releaseDelta!: () => void;
  const gate = new Promise<void>((r) => { releaseDelta = r; });
  globalThis.fetch = (async () => {
    await gate;
    return new Response(JSON.stringify({
      items: [{ id: "m3", role: "assistant", text: "delta only" }],
      live_cursor: "c-2",
    }), { status: 200 });
  }) as typeof fetch;

  try {
    const pendingDelta = sessionCache.fetchSessionTranscript("t-old", { after: "c-1" });
    // Evict t-old from LRU while delta is in flight.
    for (let i = 0; i < sessionCache.SESSION_CACHE_MAX_ENTRIES + 2; i++) {
      sessionCache.setCachedSession(`t-evict-${i}`, { items: [], liveCursor: `ce-${i}`, fetchedAt: 2000 + i });
    }
    assert.equal(sessionCache.getCachedSession("t-old"), null);

    releaseDelta();
    const result = await pendingDelta;
    assert.equal(result.baseEvicted, true);
    // Must NOT have stored the partial delta as a full transcript!
    assert.equal(sessionCache.getCachedSession("t-old"), null);
  } finally {
    globalThis.fetch = savedFetch;
    sessionCache.clearSessionCache();
  }
});

test("shouldAttachChatTurn attaches on cold load, missing inbox row, or working row, and skips session/idle rows", () => {
  assert.equal(turnAttach.shouldAttachChatTurn({ isSessionThread: false, inboxLoaded: false, inboxRow: undefined }), true);
  assert.equal(turnAttach.shouldAttachChatTurn({ isSessionThread: false, inboxLoaded: true, inboxRow: undefined }), true);
  assert.equal(turnAttach.shouldAttachChatTurn({ isSessionThread: false, inboxLoaded: true, inboxRow: { working: true } }), true);
  assert.equal(turnAttach.shouldAttachChatTurn({ isSessionThread: false, inboxLoaded: true, inboxRow: { working: false } }), false);
  assert.equal(turnAttach.shouldAttachChatTurn({ isSessionThread: true, inboxLoaded: false, inboxRow: undefined }), false);
  assert.equal(turnAttach.shouldAttachChatTurn({ isSessionThread: false, inboxLoaded: true, inboxRow: { working: true, harness: "claude" } }), false);
});

test("hidden ArtifactPane omits raw <img> and <audio> elements until visible", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");

  assert.equal(artifacts.shouldRenderWorkspaceMedia("image", false), false);
  assert.equal(artifacts.shouldRenderWorkspaceMedia("audio", false), false);
  assert.equal(artifacts.shouldRenderWorkspaceMedia("image", true), true);
  assert.equal(artifacts.shouldRenderWorkspaceMedia("audio", true), true);
  assert.equal(artifacts.shouldRenderWorkspaceMedia("binary", true), false);
  assert.equal(artifacts.shouldRenderWorkspaceMedia("markdown", true), false);

  const paneSrc = readFileSync(fileURLToPath(new URL("../components/artifact-pane.tsx", import.meta.url)), "utf8");
  assert.ok(paneSrc.includes("shouldRenderWorkspaceMedia(artifact.contentType, visible) && <img"));
  assert.ok(paneSrc.includes("shouldRenderWorkspaceMedia(artifact.contentType, visible) && <audio"));
  assert.ok(paneSrc.includes("usePublishedLinks(threadId, canLinkPublished && visible)"));

  const workspaceSrc = readFileSync(fileURLToPath(new URL("../components/brew-chat-workspace.tsx", import.meta.url)), "utf8");
  assert.ok(workspaceSrc.includes("visible={wsArtifactsPaneOpen}"));
});
