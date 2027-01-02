// Comprehensive tests for Agent-to-Browser 3rd-column workspace control:
// - in-process event bus (lib/workspace-ui-events.ts)
// - shared validator + publisher (lib/workspace-ui-actions.ts) across local & runAs workspaces
// - POST /api/threads/[id]/ui-action (auth, eligibility, path security, show_view, id="current")
// - GET /api/inbox/stream (cookie sessions receive ui_action; inbox:read API keys do NOT)
// - Plain Chat show_in_workspace tool (lib/tools/files.ts + workspace policy filter)
// - Client dedupe & non-destructive guard helper (lib/workspace-ui-client.ts)
// - agents-cli show end-to-end CLI invocation (bin/agents-cli.mjs)
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as AuthModule from "../lib/auth";
import type * as DbModule from "../lib/db";
import type * as FilesToolModule from "../lib/tools/files";
import type * as WorkspacesModule from "../lib/workspaces";
import type * as UiActionsModule from "../lib/workspace-ui-actions";
import type * as UiClientModule from "../lib/workspace-ui-client";
import type * as UiEventsModule from "../lib/workspace-ui-events";

const execFileAsync = promisify(execFile);
const repo = fileURLToPath(new URL("..", import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), "ws-ui-control-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-workspace-ui-control-0123456789abcdef";
process.env.STRANGER_AGENTS_FEATURES = "sessions";
process.env.STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY = "1";
process.env.STRANGER_AGENTS_SUDO = fileURLToPath(new URL("./fixtures/fake-sudo.mjs", import.meta.url));
process.env.FAKE_SUDO_LOG = join(tmp, "sudo.log");
(process.env as Record<string, string>).NODE_ENV = "test";

// Set up local, runAs, outside, and config directories before importing modules.
const localRoot = join(tmp, "local-ws");
const runAsRoot = join(tmp, "runas-ws");
const outsideDir = join(tmp, "outside");
const etcDir = join(tmp, "etc");
const configDir = join(tmp, "config");
for (const dir of [localRoot, runAsRoot, outsideDir, etcDir, configDir]) {
  mkdirSync(dir, { recursive: true, mode: 0o755 });
}

// Local workspace files + sensitive targets + symlinks
mkdirSync(join(localRoot, "src"), { recursive: true });
mkdirSync(join(localRoot, "artifacts"), { recursive: true });
mkdirSync(join(localRoot, ".git"), { recursive: true });
mkdirSync(join(localRoot, ".ssh"), { recursive: true });
mkdirSync(join(localRoot, "node_modules", "pkg"), { recursive: true });
writeFileSync(join(localRoot, "README.md"), "# Hello\n");
writeFileSync(join(localRoot, "src", "index.ts"), "export const x = 1;\n");
writeFileSync(join(localRoot, "artifacts", "report.md"), "# Report\n");
writeFileSync(join(localRoot, ".env"), "SECRET=123\n");
writeFileSync(join(localRoot, ".git", "config"), "[core]\n");
writeFileSync(join(localRoot, ".ssh", "id_rsa"), "PRIVATE\n");
writeFileSync(join(localRoot, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
writeFileSync(join(outsideDir, "secret.txt"), "outside secret\n");
symlinkSync(join(outsideDir, "secret.txt"), join(localRoot, "escape-link.txt"));
symlinkSync(join(localRoot, ".env"), join(localRoot, "env-symlink.txt"));
symlinkSync(join(localRoot, "node_modules", "pkg", "index.js"), join(localRoot, "nm-symlink.js"));

// RunAs workspace files + helper roots allowlist
mkdirSync(join(runAsRoot, "docs"), { recursive: true });
mkdirSync(join(runAsRoot, ".git"), { recursive: true });
mkdirSync(join(runAsRoot, "node_modules", "foo"), { recursive: true });
writeFileSync(join(runAsRoot, "docs", "guide.md"), "# RunAs Guide\n");
writeFileSync(join(runAsRoot, ".env"), "RUNAS_SECRET=1\n");
writeFileSync(join(runAsRoot, ".git", "config"), "[core]\n");
writeFileSync(join(runAsRoot, "node_modules", "foo", "index.js"), "module.exports = 1;\n");

const rootsFile = join(etcDir, "workspace-roots");
writeFileSync(rootsFile, `${runAsRoot}\n`, { mode: 0o644 });
process.env.WORKSPACE_FILES_HELPER_ROOTS = rootsFile;

const helperPath = join(repo, "bin", "workspace-files-helper.mjs");
writeFileSync(
  join(configDir, "sessions.json"),
  JSON.stringify({
    harnesses: [
      { id: "claude", label: "Claude Code", kind: "claude", models: [], args: [] },
    ],
    servers: {
      botley: {
        socket: join(tmp, "botley.sock"),
        defaultCwd: runAsRoot,
        runAs: "botley",
        fileHelper: helperPath,
      },
      remotebox: {
        socket: join(tmp, "remote.sock"),
        remote: true,
      },
    },
  }),
);

register("../scripts/test-ts-loader.mjs", import.meta.url);
const prevCwd = process.cwd();
process.chdir(tmp);

const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { createSessionToken }: typeof AuthModule = await import("../lib/auth" + ".ts");
const { getDb, createThread }: typeof DbModule = await import("../lib/db" + ".ts");
const { createFileTools }: typeof FilesToolModule = await import("../lib/tools/files" + ".ts");
const { filterToolsForWorkspacePolicy, getWorkspace }: typeof WorkspacesModule = await import("../lib/workspaces" + ".ts");
const uiEvents: typeof UiEventsModule = await import("../lib/workspace-ui-events" + ".ts");
const uiActions: typeof UiActionsModule = await import("../lib/workspace-ui-actions" + ".ts");
const uiClient: typeof UiClientModule = await import("../lib/workspace-ui-client" + ".ts");
const uiActionRoute = await import("../app/api/threads/[id]/ui-action/route" + ".ts");
const streamRoute = await import("../app/api/inbox/stream/route" + ".ts");

after(() => {
  process.chdir(prevCwd);
  rmSync(tmp, { recursive: true, force: true });
});

// Seed users, workspaces, and threads
const db = getDb();
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (?, ?, ?, ?, ?)").run(1, "admin@example.com", "Admin", "admin", "admin");
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (?, ?, ?, ?, ?)").run(2, "member@example.com", "Member", "member", "team");
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (?, ?, ?, ?, ?)").run(3, "other-admin@example.com", "Other Admin", "admin", "admin");
db.prepare("INSERT INTO users (id, email, name, role, tool_profile) VALUES (?, ?, ?, ?, ?)").run(4, "unlisted@example.com", "Unlisted", "member", "team");

const runAsMeta = JSON.stringify({
  sessions: {
    harnesses: [{ id: "claude" }],
    default: "claude",
    server: "botley",
    users: [2],
  },
});
const remoteMeta = JSON.stringify({
  remote: "remotebox",
  sessions: { harnesses: [{ id: "claude" }], default: "claude", server: "remotebox" },
});

db.prepare("INSERT INTO workspaces (id, name, kind, root_path, status, meta, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
  "ws-local", "Local", "linked", localRoot, "ready", "{}", 1,
);
db.prepare("INSERT INTO workspaces (id, name, kind, root_path, status, meta, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
  "ws-runas", "RunAs", "linked", runAsRoot, "ready", runAsMeta, 1,
);
db.prepare("INSERT INTO workspaces (id, name, kind, root_path, status, meta, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
  "ws-archived", "Archived", "linked", localRoot, "archived", "{}", 1,
);
db.prepare("INSERT INTO workspaces (id, name, kind, root_path, status, meta, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
  "ws-remote", "Remote", "linked", "/remote/app", "ready", remoteMeta, 1,
);

createThread({ id: "t-local", userId: 1, title: "Admin Local" });
createThread({ id: "t-shared", userId: 1, title: "Shared Local" });
createThread({ id: "t-no-ws", userId: 1, title: "No Workspace" });
createThread({ id: "t-archived", userId: 1, title: "Archived WS" });
createThread({ id: "t-virtual", userId: 1, title: "Virtual WS" });
createThread({ id: "t-remote", userId: 1, title: "Remote WS" });
createThread({ id: "t-member-runas", userId: 2, title: "Member RunAs" });
createThread({ id: "t-member-local", userId: 2, title: "Member Unlisted Local" });
createThread({ id: "t-unlisted-runas", userId: 4, title: "Unlisted Member RunAs" });

db.prepare("UPDATE threads SET workspace_id = 'ws-local' WHERE id IN ('t-local', 't-member-local')").run();
db.prepare("UPDATE threads SET shared = 1, is_private = 0, workspace_id = 'ws-runas' WHERE id = 't-shared'").run();
db.prepare("UPDATE threads SET workspace_id = 'ws-archived' WHERE id = 't-archived'").run();
// Virtual / Limited Chat threads have workspace_id IS NULL (enforced by FK + CHECK constraint).
db.prepare("UPDATE threads SET workspace_id = 'ws-remote' WHERE id = 't-remote'").run();
db.prepare("UPDATE threads SET workspace_id = 'ws-runas' WHERE id IN ('t-member-runas', 't-unlisted-runas')").run();

// Open session pane for id="current" pane resolution tests
db.prepare(
  `INSERT INTO agent_sessions (thread_id, pane_id, harness, cwd, workspace_id, closed_at)
   VALUES ('t-local', 'w1:p9', 'claude', ?, 'ws-local', NULL)`,
).run(localRoot);

const adminKey = generateApiKey(1, "admin-cli").rawKey;
const adminInboxReadKey = generateApiKey(1, "inbox-only", ["inbox:read"]).rawKey;
const otherAdminKey = generateApiKey(3, "other-admin-cli").rawKey;
const memberKey = generateApiKey(2, "member-cli").rawKey;
const unlistedKey = generateApiKey(4, "unlisted-cli").rawKey;

const adminJwt = await createSessionToken(1, "admin@example.com", "admin", "admin", [], "Admin");
const memberJwt = await createSessionToken(2, "member@example.com", "member", "team", [], "Member");

async function postUiAction(
  id: string,
  body: unknown,
  token: string | null,
  extraHeaders: Record<string, string> = {},
) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...extraHeaders,
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const req = new Request(`http://example.com/api/threads/${id}/ui-action`, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return uiActionRoute.POST(req, { params: Promise.resolve({ id }) });
}

// ─── 1. In-process event bus ───

test("workspace-ui-events: publish/subscribe, user isolation, unsubscribe cleanup, and bad listener isolation", () => {
  const user1Events: UiEventsModule.WorkspaceUiActionEvent[] = [];
  const user2Events: UiEventsModule.WorkspaceUiActionEvent[] = [];

  const unsub1a = uiEvents.subscribeWorkspaceUiAction(101, (ev) => user1Events.push(ev));
  const unsub1b = uiEvents.subscribeWorkspaceUiAction(101, () => {
    throw new Error("boom");
  });
  const unsub2 = uiEvents.subscribeWorkspaceUiAction(202, (ev) => user2Events.push(ev));

  assert.equal(uiEvents.workspaceUiListenerCount(101), 2);
  assert.equal(uiEvents.workspaceUiListenerCount(202), 1);

  const ev: UiEventsModule.WorkspaceUiActionEvent = {
    id: "ev-1",
    threadId: "t-local",
    userId: 101,
    action: "open_file",
    path: "README.md",
    source: "api",
    ts: Date.now(),
  };
  // Only non-throwing listener increments delivered; user 202 never sees it.
  const delivered = uiEvents.publishWorkspaceUiAction(ev);
  assert.equal(delivered, 1);
  assert.equal(user1Events.length, 1);
  assert.equal(user1Events[0].id, "ev-1");
  assert.equal(user2Events.length, 0);

  unsub1a();
  unsub1b();
  unsub2();
  assert.equal(uiEvents.workspaceUiListenerCount(101), 0);
  assert.equal(uiEvents.workspaceUiListenerCount(202), 0);
  assert.equal(uiEvents.publishWorkspaceUiAction(ev), 0);
});

// ─── 2. Route auth & ownership ───

test("POST /api/threads/[id]/ui-action: enforces owner-only auth and rejects scoped inbox:read keys", async () => {
  // Invalid bearer token -> 401
  assert.equal((await postUiAction("t-local", { action: "show_view", view: "files" }, "fg_invalid_token")).status, 401);

  // Narrowly scoped inbox:read API key -> rejected (401)
  assert.equal((await postUiAction("t-local", { action: "show_view", view: "files" }, adminInboxReadKey)).status, 401);

  // Non-owner admin -> 403 (requireOwner = true)
  assert.equal((await postUiAction("t-local", { action: "show_view", view: "files" }, otherAdminKey)).status, 403);

  // Shared reader (non-owner member on shared thread) -> 403
  assert.equal((await postUiAction("t-shared", { action: "show_view", view: "files" }, memberKey)).status, 403);

  // Owner via unscoped API key -> 200
  const okApi = await postUiAction("t-local", { action: "show_view", view: "changed" }, adminKey);
  assert.equal(okApi.status, 200);
  const apiJson = (await okApi.json()) as { ok: boolean; id: string; threadId: string; action: string; view: string };
  assert.equal(apiJson.ok, true);
  assert.equal(apiJson.threadId, "t-local");
  assert.equal(apiJson.action, "show_view");
  assert.equal(apiJson.view, "changed");
  assert.ok(apiJson.id);

  // Owner via session JWT (cookie authMethod) -> 200
  const okJwt = await postUiAction("t-local", { action: "open_file", path: "README.md" }, adminJwt);
  assert.equal(okJwt.status, 200);
});

// ─── 3. Workspace eligibility & non-admin authorization ───

test("POST /api/threads/[id]/ui-action: checks workspace eligibility (409) and non-admin sessions access (403/200)", async () => {
  // No workspace, archived, virtual, remote -> 409 (and ignores injected workspaceId in body!)
  assert.equal((await postUiAction("t-no-ws", { action: "show_view", view: "files", workspaceId: "ws-local" }, adminKey)).status, 409);
  assert.equal((await postUiAction("t-archived", { action: "show_view", view: "files" }, adminKey)).status, 409);
  assert.equal((await postUiAction("t-virtual", { action: "show_view", view: "files" }, adminKey)).status, 409);
  assert.equal((await postUiAction("t-remote", { action: "show_view", view: "files" }, adminKey)).status, 409);

  // Non-admin NOT listed in sessions.users (or workspace not on runAs) -> 403
  assert.equal((await postUiAction("t-member-local", { action: "open_file", path: "README.md" }, memberKey)).status, 403);
  assert.equal((await postUiAction("t-unlisted-runas", { action: "open_file", path: "docs/guide.md" }, unlistedKey)).status, 403);

  // Non-admin listed in sessions.users on runAs workspace -> 200 (validated via statFileAs!)
  const okRunAs = await postUiAction("t-member-runas", { action: "open_file", path: "docs/guide.md" }, memberKey);
  assert.equal(okRunAs.status, 200);
  const runAsJson = (await okRunAs.json()) as { ok: boolean; path: string };
  assert.equal(runAsJson.ok, true);
  assert.equal(runAsJson.path, "docs/guide.md");

  // Shared helper checkThreadWorkspaceFilesAccess (also used by Live Voice session route) matches 1:1
  assert.equal(uiActions.checkThreadWorkspaceFilesAccess("t-local", { userId: 1, isAdmin: true }).ok, true);
  assert.equal(uiActions.checkThreadWorkspaceFilesAccess("t-member-runas", { userId: 2, isAdmin: false }).ok, true);
  assert.equal(uiActions.checkThreadWorkspaceFilesAccess("t-member-local", { userId: 2, isAdmin: false }).ok, false);
  assert.equal(uiActions.checkThreadWorkspaceFilesAccess("t-unlisted-runas", { userId: 4, isAdmin: false }).ok, false);
  assert.equal(uiActions.checkThreadWorkspaceFilesAccess("t-no-ws", { userId: 1, isAdmin: true }).ok, false);
  assert.equal(uiActions.checkThreadWorkspaceFilesAccess("t-archived", { userId: 1, isAdmin: true }).ok, false);
  assert.equal(uiActions.checkThreadWorkspaceFilesAccess("t-remote", { userId: 1, isAdmin: true }).ok, false);
});

// ─── 4. Path security (local AND runAs) ───

test("POST /api/threads/[id]/ui-action: path normalization, traversal/sensitive refusal, and file type/existence on local & runAs", async () => {
  // Relative & leading ./ normalized
  const rRel = await postUiAction("t-local", { action: "open_file", path: "./src/index.ts" }, adminKey);
  assert.equal(rRel.status, 200);
  assert.equal(((await rRel.json()) as { path: string }).path, "src/index.ts");

  // Absolute path inside root -> canonical relative path
  const rAbs = await postUiAction("t-local", { action: "open_file", path: join(localRoot, "src", "index.ts") }, adminKey);
  assert.equal(rAbs.status, 200);
  assert.equal(((await rAbs.json()) as { path: string }).path, "src/index.ts");

  // file:// URL inside root -> canonical relative path
  const rFileUrl = await postUiAction("t-local", { action: "open_file", path: `file://${join(localRoot, "README.md")}` }, adminKey);
  assert.equal(rFileUrl.status, 200);
  assert.equal(((await rFileUrl.json()) as { path: string }).path, "README.md");

  // Absolute path outside root -> 403
  assert.equal((await postUiAction("t-local", { action: "open_file", path: join(outsideDir, "secret.txt") }, adminKey)).status, 403);

  // Traversal, dotfiles, node_modules, symlinks to outside/sensitive -> 403 on local
  for (const badPath of [
    "../outside/secret.txt",
    "src/../../outside/secret.txt",
    `${localRoot}/../outside/secret.txt`,
    ".env",
    ".git/config",
    ".ssh/id_rsa",
    "node_modules/pkg/index.js",
    "escape-link.txt",
    "env-symlink.txt",
    "nm-symlink.js",
  ]) {
    const res = await postUiAction("t-local", { action: "open_file", path: badPath }, adminKey);
    assert.equal(res.status, 403, `expected 403 for local path ${badPath}, got ${res.status}`);
  }

  // Over-length path (>512 chars), empty path, directory -> 400; missing file -> 404 (local)
  assert.equal((await postUiAction("t-local", { action: "open_file", path: "a".repeat(513) }, adminKey)).status, 400);
  assert.equal((await postUiAction("t-local", { action: "open_file", path: "" }, adminKey)).status, 400);
  assert.equal((await postUiAction("t-local", { action: "open_file", path: "src" }, adminKey)).status, 400);
  assert.equal((await postUiAction("t-local", { action: "open_file", path: "does-not-exist.md" }, adminKey)).status, 404);

  // RunAs workspace: absolute path inside runAsRoot normalized, dotfiles/node_modules/traversal rejected, dir -> 400, missing -> 404
  const rRunAsAbs = await postUiAction("t-member-runas", { action: "open_file", path: join(runAsRoot, "docs", "guide.md") }, memberKey);
  assert.equal(rRunAsAbs.status, 200);
  assert.equal(((await rRunAsAbs.json()) as { path: string }).path, "docs/guide.md");

  for (const badPath of [
    ".env",
    ".git/config",
    "node_modules/foo/index.js",
    "../outside/secret.txt",
    join(outsideDir, "secret.txt"),
  ]) {
    const res = await postUiAction("t-member-runas", { action: "open_file", path: badPath }, memberKey);
    assert.equal(res.status, 403, `expected 403 for runAs path ${badPath}, got ${res.status}`);
  }
  assert.equal((await postUiAction("t-member-runas", { action: "open_file", path: "docs" }, memberKey)).status, 400);
  assert.equal((await postUiAction("t-member-runas", { action: "open_file", path: "docs/missing.md" }, memberKey)).status, 404);
});

// ─── 5. show_view allowlist & id === "current" ───

test("POST /api/threads/[id]/ui-action: validates show_view allowlist and resolves id='current' via headers", async () => {
  for (const view of ["files", "artifacts", "changed", "decisions", "browser"]) {
    const res = await postUiAction("t-local", { action: "show_view", view }, adminKey);
    assert.equal(res.status, 200, `expected 200 for view ${view}`);
  }
  for (const badView of ["terminal", "voice-debug", "settings", "", 123]) {
    const res = await postUiAction("t-local", { action: "show_view", view: badView }, adminKey);
    assert.equal(res.status, 400, `expected 400 for view ${String(badView)}`);
  }
  assert.equal((await postUiAction("t-local", { action: "delete_all" }, adminKey)).status, 400);

  // id="current" resolves via X-Agents-Thread when owned by caller
  const viaThread = await postUiAction(
    "current",
    { action: "open_file", path: "README.md" },
    adminKey,
    { "X-Agents-Thread": "t-local" },
  );
  assert.equal(viaThread.status, 200);
  assert.equal(((await viaThread.json()) as { threadId: string }).threadId, "t-local");

  // id="current" resolves via X-Agents-Pane for caller's open session
  const viaPane = await postUiAction(
    "current",
    { action: "show_view", view: "changed" },
    adminKey,
    { "X-Agents-Pane": "w1:p9" },
  );
  assert.equal(viaPane.status, 200);
  assert.equal(((await viaPane.json()) as { threadId: string }).threadId, "t-local");

  // id="current" rejects another user's thread or pane
  const stolenThread = await postUiAction(
    "current",
    { action: "show_view", view: "files" },
    otherAdminKey,
    { "X-Agents-Thread": "t-local" },
  );
  assert.equal(stolenThread.status, 404);
  const stolenPane = await postUiAction(
    "current",
    { action: "show_view", view: "files" },
    otherAdminKey,
    { "X-Agents-Pane": "w1:p9" },
  );
  assert.equal(stolenPane.status, 404);
});

// ─── 5b. Full-screen control (`set_fullscreen` + optional `fullscreen` on `open_file`/`show_view`) ───

test("POST /api/threads/[id]/ui-action: validates set_fullscreen and optional fullscreen on open_file/show_view", async () => {
  const received: UiEventsModule.WorkspaceUiActionEvent[] = [];
  const unsub = uiEvents.subscribeWorkspaceUiAction(1, (ev) => received.push(ev));
  try {
    // set_fullscreen true/false without view
    const fsOn = await postUiAction("t-local", { action: "set_fullscreen", fullscreen: true }, adminKey);
    assert.equal(fsOn.status, 200);
    const fsOnJson = (await fsOn.json()) as { ok: boolean; action: string; fullscreen: boolean; view?: string; delivered: number };
    assert.equal(fsOnJson.ok, true);
    assert.equal(fsOnJson.action, "set_fullscreen");
    assert.equal(fsOnJson.fullscreen, true);
    assert.equal(fsOnJson.view, undefined);
    assert.equal(fsOnJson.delivered, 1);

    const fsOff = await postUiAction("t-local", { action: "set_fullscreen", fullscreen: false }, adminKey);
    assert.equal(fsOff.status, 200);
    const fsOffJson = (await fsOff.json()) as { ok: boolean; action: string; fullscreen: boolean };
    assert.equal(fsOffJson.action, "set_fullscreen");
    assert.equal(fsOffJson.fullscreen, false);

    // set_fullscreen with optional view
    for (const view of ["files", "artifacts", "changed", "decisions", "browser"]) {
      const res = await postUiAction("t-local", { action: "set_fullscreen", fullscreen: true, view }, adminKey);
      assert.equal(res.status, 200, `expected 200 for set_fullscreen view=${view}`);
      const j = (await res.json()) as { action: string; fullscreen: boolean; view: string };
      assert.equal(j.action, "set_fullscreen");
      assert.equal(j.fullscreen, true);
      assert.equal(j.view, view);
    }

    // open_file + fullscreen: true/false
    const openFs = await postUiAction(
      "t-local",
      { action: "open_file", path: "artifacts/report.md", fullscreen: true },
      adminKey,
    );
    assert.equal(openFs.status, 200);
    const openFsJson = (await openFs.json()) as { action: string; path: string; fullscreen: boolean };
    assert.equal(openFsJson.action, "open_file");
    assert.equal(openFsJson.path, "artifacts/report.md");
    assert.equal(openFsJson.fullscreen, true);

    const openFsOff = await postUiAction(
      "t-local",
      { action: "open_file", path: "README.md", fullscreen: false },
      adminKey,
    );
    assert.equal(openFsOff.status, 200);
    assert.equal(((await openFsOff.json()) as { fullscreen: boolean }).fullscreen, false);

    // show_view + fullscreen: true/false
    const viewFs = await postUiAction(
      "t-local",
      { action: "show_view", view: "browser", fullscreen: true },
      adminKey,
    );
    assert.equal(viewFs.status, 200);
    const viewFsJson = (await viewFs.json()) as { action: string; view: string; fullscreen: boolean };
    assert.equal(viewFsJson.action, "show_view");
    assert.equal(viewFsJson.view, "browser");
    assert.equal(viewFsJson.fullscreen, true);

    const viewFsOff = await postUiAction(
      "t-local",
      { action: "show_view", view: "changed", fullscreen: false },
      adminKey,
    );
    assert.equal(viewFsOff.status, 200);
    assert.equal(((await viewFsOff.json()) as { fullscreen: boolean }).fullscreen, false);

    // id="current" works with set_fullscreen
    const currentFs = await postUiAction(
      "current",
      { action: "set_fullscreen", fullscreen: true },
      adminKey,
      { "X-Agents-Thread": "t-local" },
    );
    assert.equal(currentFs.status, 200);
    const currentFsJson = (await currentFs.json()) as { threadId: string; fullscreen: boolean };
    assert.equal(currentFsJson.threadId, "t-local");
    assert.equal(currentFsJson.fullscreen, true);

    const countBeforeBad = received.length;

    // Invalid fullscreen types & missing fullscreen on set_fullscreen -> 400
    for (const badBody of [
      { action: "set_fullscreen" },
      { action: "set_fullscreen", fullscreen: "true" },
      { action: "set_fullscreen", fullscreen: 1 },
      { action: "set_fullscreen", fullscreen: null },
      { action: "set_fullscreen", fullscreen: true, view: "terminal" },
      { action: "set_fullscreen", fullscreen: true, view: "voice-debug" },
      { action: "set_fullscreen", fullscreen: true, view: "" },
      { action: "open_file", path: "README.md", fullscreen: "yes" },
      { action: "show_view", view: "files", fullscreen: 0 },
    ]) {
      const res = await postUiAction("t-local", badBody, adminKey);
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(badBody)}, got ${res.status}`);
    }
    assert.equal(received.length, countBeforeBad, "invalid payloads must not publish events");
  } finally {
    unsub();
  }
});

// ─── 6. SSE delivery: cookie sessions only, user-isolated, never inbox:read API keys ───

test("GET /api/inbox/stream: cookie session receives own ui_action events; inbox:read API key does NOT", async () => {
  const cookieCtrl = new AbortController();
  const otherCookieCtrl = new AbortController();
  const apiKeyCtrl = new AbortController();

  const cookieRes = await streamRoute.GET(
    new Request("http://example.com/api/inbox/stream", {
      headers: { Authorization: `Bearer ${adminJwt}` },
      signal: cookieCtrl.signal,
    }),
  );
  const otherCookieRes = await streamRoute.GET(
    new Request("http://example.com/api/inbox/stream", {
      headers: { Authorization: `Bearer ${memberJwt}` },
      signal: otherCookieCtrl.signal,
    }),
  );
  const apiKeyRes = await streamRoute.GET(
    new Request("http://example.com/api/inbox/stream", {
      headers: { Authorization: `Bearer ${adminInboxReadKey}` },
      signal: apiKeyCtrl.signal,
    }),
  );

  assert.equal(cookieRes.status, 200);
  assert.equal(otherCookieRes.status, 200);
  assert.equal(apiKeyRes.status, 200);

  const decoder = new TextDecoder();
  const cookieReader = cookieRes.body!.getReader();
  const otherReader = otherCookieRes.body!.getReader();
  const apiKeyReader = apiKeyRes.body!.getReader();

  const readUntilSnapshot = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
    let text = "";
    while (!text.includes("event: snapshot")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    return text;
  };
  await Promise.all([
    readUntilSnapshot(cookieReader),
    readUntilSnapshot(otherReader),
    readUntilSnapshot(apiKeyReader),
  ]);

  // Only the cookie stream for user 1 should be subscribed (not the inbox:read API key stream!)
  assert.equal(uiEvents.workspaceUiListenerCount(1), 1);
  assert.equal(uiEvents.workspaceUiListenerCount(2), 1);

  // Trigger a UI action for user 1
  const postRes = await postUiAction("t-local", { action: "open_file", path: "src/index.ts" }, adminKey);
  assert.equal(postRes.status, 200);
  const postJson = (await postRes.json()) as { id: string; delivered: number };
  assert.equal(postJson.delivered, 1, "only cookie stream counts as delivered");

  // Cookie stream for user 1 receives the ui_action frame immediately
  const chunk = await cookieReader.read();
  const frame = decoder.decode(chunk.value);
  assert.match(frame, /^event: ui_action\ndata: /);
  const ev = JSON.parse(frame.split("data: ")[1].trim()) as UiEventsModule.WorkspaceUiActionEvent;
  assert.equal(ev.id, postJson.id);
  assert.equal(ev.threadId, "t-local");
  assert.equal(ev.path, "src/index.ts");

  // Neither user 2's cookie stream nor user 1's inbox:read API key stream receives anything
  const readWithTimeout = async (reader: ReadableStreamDefaultReader<Uint8Array>) =>
    Promise.race([
      reader.read().then((r) => ({ gotData: !r.done, text: r.value ? decoder.decode(r.value) : "" })),
      new Promise<{ gotData: false; text: string }>((r) => setTimeout(() => r({ gotData: false, text: "" }), 40)),
    ]);

  const [otherCheck, apiKeyCheck] = await Promise.all([
    readWithTimeout(otherReader),
    readWithTimeout(apiKeyReader),
  ]);
  assert.equal(otherCheck.gotData, false, "other user must not receive user 1 ui_action");
  assert.equal(apiKeyCheck.gotData, false, "inbox:read API key must not receive ui_action");

  cookieCtrl.abort();
  otherCookieCtrl.abort();
  apiKeyCtrl.abort();
  await Promise.all([cookieReader.cancel(), otherReader.cancel(), apiKeyReader.cancel()]);
  assert.equal(uiEvents.workspaceUiListenerCount(1), 0);
  assert.equal(uiEvents.workspaceUiListenerCount(2), 0);
});

// ─── 7. Plain Chat tool (`show_in_workspace` in createFileTools) ───

test("createFileTools: exposes show_in_workspace only with workspace, validates via shared publisher, and respects workspace policy", async () => {
  const withoutWs = createFileTools();
  assert.equal("show_in_workspace" in withoutWs, false);

  const wsLocal = getWorkspace("ws-local")!;
  const withWs = createFileTools({
    workspace: wsLocal,
    threadId: "t-local",
    user: { userId: 1, email: "admin@example.com", role: "admin" },
  }) as unknown as Record<string, { execute: (args: Record<string, unknown>) => Promise<Record<string, unknown>> }>;
  assert.equal("show_in_workspace" in withWs, true);

  const received: UiEventsModule.WorkspaceUiActionEvent[] = [];
  const unsub = uiEvents.subscribeWorkspaceUiAction(1, (ev) => received.push(ev));
  try {
    const okRes = await withWs.show_in_workspace.execute({ action: "open_file", path: "artifacts/report.md" });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.path, "artifacts/report.md");
    assert.equal(okRes.delivered, 1);
    assert.equal(received.length, 1);
    assert.equal(received[0].source, "chat");

    const badRes = await withWs.show_in_workspace.execute({ action: "open_file", path: ".env" });
    assert.equal(badRes.ok, false);
    assert.equal(received.length, 1, "rejected path must not publish event");

    const browserRes = await withWs.show_in_workspace.execute({ action: "show_view", view: "browser" });
    assert.equal(browserRes.ok, true);
    assert.equal(browserRes.view, "browser");
    assert.equal(received.length, 2);
    assert.equal(received[1].view, "browser");

    const terminalRes = await withWs.show_in_workspace.execute({ action: "show_view", view: "terminal" });
    assert.equal(terminalRes.ok, false);
    const voiceDebugRes = await withWs.show_in_workspace.execute({ action: "show_view", view: "voice-debug" });
    assert.equal(voiceDebugRes.ok, false);
    assert.equal(received.length, 2, "disallowed views must not publish events");

    const openFsRes = await withWs.show_in_workspace.execute({
      action: "open_file",
      path: "artifacts/report.md",
      fullscreen: true,
    });
    assert.equal(openFsRes.ok, true);
    assert.equal(openFsRes.path, "artifacts/report.md");
    assert.equal(openFsRes.fullscreen, true);
    assert.equal(received[2].fullscreen, true);

    const setFsRes = await withWs.show_in_workspace.execute({
      action: "set_fullscreen",
      fullscreen: true,
      view: "browser",
    });
    assert.equal(setFsRes.ok, true);
    assert.equal(setFsRes.action, "set_fullscreen");
    assert.equal(setFsRes.view, "browser");
    assert.equal(setFsRes.fullscreen, true);

    const exitFsRes = await withWs.show_in_workspace.execute({
      action: "set_fullscreen",
      fullscreen: false,
    });
    assert.equal(exitFsRes.ok, true);
    assert.equal(exitFsRes.fullscreen, false);

    const badFsRes = await withWs.show_in_workspace.execute({ action: "set_fullscreen" });
    assert.equal(badFsRes.ok, false);
    assert.equal(received.length, 5);
  } finally {
    unsub();
  }

  // Respects filterToolsForWorkspacePolicy
  const filtered = filterToolsForWorkspacePolicy(withWs, { tools: { deny: ["show_in_workspace"] } });
  assert.equal("show_in_workspace" in filtered, false);
});

// ─── 8. Client dedupe & non-destructive banner helper ───

test("workspace-ui-client: bounded event-ID dedupe and non-destructive apply-vs-prompt guard", () => {
  const deduper = new uiClient.WorkspaceUiEventDeduper(3);
  assert.equal(deduper.seenOrMark("a"), false);
  assert.equal(deduper.seenOrMark("a"), true);
  assert.equal(deduper.seenOrMark("b"), false);
  assert.equal(deduper.seenOrMark("c"), false);
  assert.equal(deduper.seenOrMark("d"), false); // evicts "a"
  assert.equal(deduper.size, 3);
  assert.equal(deduper.seenOrMark("a"), false); // evicted, so accepted again
  assert.equal(deduper.seenOrMark("c"), true);

  const baseState: UiClientModule.WorkspaceUiClientState = {
    activeThreadId: "t-1",
    wsHasPanel: true,
    wsCanFiles: true,
    decisionsViewOn: true,
    browserViewOn: true,
    centerView: "chat",
    contextEditOpen: false,
    skillEditOpen: false,
    filesEditorDirty: false,
    isMobile: false,
  };
  const openEv: UiEventsModule.WorkspaceUiActionEvent = {
    id: "ev-open",
    threadId: "t-1",
    userId: 1,
    action: "open_file",
    path: "src/app.ts",
    ts: 1,
  };

  // Clean desktop chat -> apply immediately
  assert.deepEqual(uiClient.decideWorkspaceUiAction(openEv, baseState), {
    kind: "apply",
    target: { kind: "open_file", path: "src/app.ts" },
  });

  // Other thread -> ignore
  assert.equal(uiClient.decideWorkspaceUiAction({ ...openEv, threadId: "t-other" }, baseState).kind, "ignore");

  // No workspace panel -> ignore
  assert.equal(uiClient.decideWorkspaceUiAction(openEv, { ...baseState, wsHasPanel: false }).kind, "ignore");

  // !wsCanFiles: artifacts/* falls back to open_artifact, other paths ignored
  assert.deepEqual(
    uiClient.decideWorkspaceUiAction({ ...openEv, path: "artifacts/out.md" }, { ...baseState, wsCanFiles: false }),
    { kind: "apply", target: { kind: "open_artifact", path: "artifacts/out.md" } },
  );
  assert.equal(
    uiClient.decideWorkspaceUiAction(openEv, { ...baseState, wsCanFiles: false }).kind,
    "ignore",
  );

  // show_view fallbacks and guards
  assert.deepEqual(
    uiClient.decideWorkspaceUiAction(
      { id: "v1", threadId: "t-1", userId: 1, action: "show_view", view: "files", ts: 1 },
      { ...baseState, wsCanFiles: false },
    ),
    { kind: "apply", target: { kind: "show_view", view: "artifacts" } },
  );
  assert.deepEqual(
    uiClient.decideWorkspaceUiAction(
      { id: "v2", threadId: "t-1", userId: 1, action: "show_view", view: "artifacts", ts: 1 },
      { ...baseState, wsCanFiles: true },
    ),
    { kind: "apply", target: { kind: "show_view", view: "files" } },
  );
  assert.equal(
    uiClient.decideWorkspaceUiAction(
      { id: "v3", threadId: "t-1", userId: 1, action: "show_view", view: "decisions", ts: 1 },
      { ...baseState, decisionsViewOn: false },
    ).kind,
    "ignore",
  );
  assert.deepEqual(
    uiClient.decideWorkspaceUiAction(
      { id: "v4", threadId: "t-1", userId: 1, action: "show_view", view: "browser", ts: 1 },
      { ...baseState, browserViewOn: true },
    ),
    { kind: "apply", target: { kind: "show_view", view: "browser" } },
  );
  assert.deepEqual(
    uiClient.decideWorkspaceUiAction(
      { id: "v5", threadId: "t-1", userId: 1, action: "show_view", view: "browser", ts: 1 },
      { ...baseState, browserViewOn: false },
    ),
    { kind: "ignore", reason: "browser_unavailable" },
  );

  // Every non-destructive guard condition triggers a prompt instead of stealing focus
  for (const [patch, expectedReason] of [
    [{ contextEditOpen: true }, "context_edit"],
    [{ skillEditOpen: true }, "skill_edit"],
    [{ filesEditorDirty: true }, "files_dirty"],
    [{ centerView: "settings" }, "away_from_chat"],
    [{ isMobile: true }, "mobile"],
  ] as const) {
    const decision = uiClient.decideWorkspaceUiAction(openEv, { ...baseState, ...patch });
    assert.equal(decision.kind, "prompt", `expected prompt for ${expectedReason}`);
    if (decision.kind === "prompt") {
      assert.equal(decision.reason, expectedReason);
      assert.deepEqual(decision.target, { kind: "open_file", path: "src/app.ts" });
    }
  }

  assert.equal(
    uiClient.formatWorkspaceUiPromptLabel({ kind: "open_file", path: "src/app.ts" }, "Flint"),
    "Flint wants to show src/app.ts",
  );
  assert.equal(
    uiClient.formatWorkspaceUiPromptLabel({ kind: "show_view", view: "changed" }, "Flint"),
    "Flint wants to open Changed",
  );
  assert.equal(
    uiClient.formatWorkspaceUiPromptLabel({ kind: "show_view", view: "browser" }, "Flint"),
    "Flint wants to open Browser",
  );

  // Destructive guard reasons warn about unsaved changes and label the action "Discard & Open"
  for (const destructiveReason of ["files_dirty", "context_edit", "skill_edit"] as const) {
    assert.equal(uiClient.isDestructiveUiGuardReason(destructiveReason), true);
    const meta = uiClient.formatWorkspaceUiPromptMeta({ kind: "open_file", path: "src/app.ts" }, destructiveReason, "Flint");
    assert.equal(meta.title, "Flint wants to show src/app.ts");
    assert.equal(meta.warning, "Unsaved changes will be lost.");
    assert.equal(meta.openLabel, "Discard & Open");
  }
  for (const nonDestructiveReason of ["away_from_chat", "mobile"] as const) {
    assert.equal(uiClient.isDestructiveUiGuardReason(nonDestructiveReason), false);
    const meta = uiClient.formatWorkspaceUiPromptMeta({ kind: "show_view", view: "changed" }, nonDestructiveReason, "Flint");
    assert.equal(meta.warning, null);
    assert.equal(meta.openLabel, "Open");
  }

  // Fullscreen targets: open_file + fullscreen preserves dirty guard; set_fullscreen exit is non-destructive
  const openFsEv: UiEventsModule.WorkspaceUiActionEvent = {
    id: "ev-open-fs",
    threadId: "t-1",
    userId: 1,
    action: "open_file",
    path: "artifacts/report.md",
    fullscreen: true,
    ts: 2,
  };
  assert.deepEqual(uiClient.decideWorkspaceUiAction(openFsEv, baseState), {
    kind: "apply",
    target: { kind: "open_file", path: "artifacts/report.md", fullscreen: true },
  });
  const dirtyOpenFs = uiClient.decideWorkspaceUiAction(openFsEv, { ...baseState, filesEditorDirty: true });
  assert.equal(dirtyOpenFs.kind, "prompt");
  if (dirtyOpenFs.kind === "prompt") {
    assert.equal(dirtyOpenFs.reason, "files_dirty");
    const meta = uiClient.formatWorkspaceUiPromptMeta(dirtyOpenFs.target, dirtyOpenFs.reason, "Flint");
    assert.equal(meta.title, "Flint wants to show artifacts/report.md in full screen");
    assert.equal(meta.warning, "Unsaved changes will be lost.");
    assert.equal(meta.openLabel, "Discard & Open");
  }

  // show_view + fullscreen: true/false
  assert.deepEqual(
    uiClient.decideWorkspaceUiAction(
      { id: "ev-view-fs", threadId: "t-1", userId: 1, action: "show_view", view: "browser", fullscreen: true, ts: 3 },
      baseState,
    ),
    { kind: "apply", target: { kind: "show_view", view: "browser", fullscreen: true } },
  );
  assert.deepEqual(
    uiClient.decideWorkspaceUiAction(
      { id: "ev-view-fs-off", threadId: "t-1", userId: 1, action: "show_view", view: "changed", fullscreen: false, ts: 4 },
      baseState,
    ),
    { kind: "apply", target: { kind: "show_view", view: "changed", fullscreen: false } },
  );

  // set_fullscreen exit always applies immediately (never discards edits or steals focus)
  assert.deepEqual(
    uiClient.decideWorkspaceUiAction(
      { id: "ev-fs-off", threadId: "t-1", userId: 1, action: "set_fullscreen", fullscreen: false, ts: 5 },
      { ...baseState, filesEditorDirty: true, centerView: "settings", isMobile: true },
    ),
    { kind: "apply", target: { kind: "set_fullscreen", fullscreen: false } },
  );

  // set_fullscreen enter without view applies even when filesEditorDirty (mounted editor is preserved)
  assert.deepEqual(
    uiClient.decideWorkspaceUiAction(
      { id: "ev-fs-on", threadId: "t-1", userId: 1, action: "set_fullscreen", fullscreen: true, ts: 6 },
      { ...baseState, filesEditorDirty: true },
    ),
    { kind: "apply", target: { kind: "set_fullscreen", fullscreen: true } },
  );
  // set_fullscreen enter switching to another view while filesEditorDirty prompts
  assert.equal(
    uiClient.decideWorkspaceUiAction(
      { id: "ev-fs-browser-dirty", threadId: "t-1", userId: 1, action: "set_fullscreen", fullscreen: true, view: "browser", ts: 7 },
      { ...baseState, filesEditorDirty: true },
    ).kind,
    "prompt",
  );
  // set_fullscreen enter maps artifacts -> files when wsCanFiles=true, artifacts when wsCanFiles=false
  assert.deepEqual(
    uiClient.decideWorkspaceUiAction(
      { id: "ev-fs-art-1", threadId: "t-1", userId: 1, action: "set_fullscreen", fullscreen: true, view: "artifacts", ts: 8 },
      { ...baseState, wsCanFiles: true },
    ),
    { kind: "apply", target: { kind: "set_fullscreen", fullscreen: true, view: "files" } },
  );
  assert.deepEqual(
    uiClient.decideWorkspaceUiAction(
      { id: "ev-fs-art-2", threadId: "t-1", userId: 1, action: "set_fullscreen", fullscreen: true, view: "artifacts", ts: 9 },
      { ...baseState, wsCanFiles: false },
    ),
    { kind: "apply", target: { kind: "set_fullscreen", fullscreen: true, view: "artifacts" } },
  );
  // set_fullscreen enter while away_from_chat prompts with "Full screen" CTA
  const awayFs = uiClient.decideWorkspaceUiAction(
    { id: "ev-fs-away", threadId: "t-1", userId: 1, action: "set_fullscreen", fullscreen: true, ts: 10 },
    { ...baseState, centerView: "settings" },
  );
  assert.equal(awayFs.kind, "prompt");
  if (awayFs.kind === "prompt") {
    const meta = uiClient.formatWorkspaceUiPromptMeta(awayFs.target, awayFs.reason, "Flint");
    assert.equal(meta.title, "Flint wants to enter full screen");
    assert.equal(meta.warning, null);
    assert.equal(meta.openLabel, "Full screen");
  }

  // resolveFullscreenTargetPanel covers every panel state without ever landing on a blank panel
  assert.deepEqual(
    uiClient.resolveFullscreenTargetPanel("browser", {
      canStackViews: true,
      effectiveFullscreenView: null,
      openIds: ["files"],
      collapsedIds: [],
      maximizedId: null,
      wsCanFiles: true,
      wsView: "files",
      wsDefaultView: "changed",
    }),
    { fullscreenId: "browser", openViewId: "browser" },
  );
  assert.deepEqual(
    uiClient.resolveFullscreenTargetPanel(undefined, {
      canStackViews: true,
      effectiveFullscreenView: null,
      openIds: ["changed", "files"],
      collapsedIds: [],
      maximizedId: null,
      wsCanFiles: true,
      wsView: "changed",
      wsDefaultView: "changed",
      hasOpenFile: true,
    }),
    { fullscreenId: "files" },
  );
  assert.deepEqual(
    uiClient.resolveFullscreenTargetPanel(undefined, {
      canStackViews: true,
      effectiveFullscreenView: null,
      openIds: ["voice-debug"],
      collapsedIds: [],
      maximizedId: null,
      wsCanFiles: true,
      wsView: "changed",
      wsDefaultView: "changed",
    }),
    { fullscreenId: "voice-debug" },
  );
  assert.deepEqual(
    uiClient.resolveFullscreenTargetPanel(undefined, {
      canStackViews: true,
      effectiveFullscreenView: null,
      openIds: ["changed", "files"],
      collapsedIds: ["changed", "files"],
      maximizedId: null,
      wsCanFiles: true,
      wsView: "changed",
      wsDefaultView: "changed",
    }),
    { fullscreenId: "files" },
  );
  assert.deepEqual(
    uiClient.resolveFullscreenTargetPanel(undefined, {
      canStackViews: true,
      effectiveFullscreenView: null,
      openIds: [],
      collapsedIds: [],
      maximizedId: null,
      wsCanFiles: true,
      wsView: "changed",
      wsDefaultView: "changed",
    }),
    { fullscreenId: "files", openViewId: "files" },
  );
  assert.deepEqual(
    uiClient.resolveFullscreenTargetPanel(undefined, {
      canStackViews: false,
      effectiveFullscreenView: null,
      openIds: ["files"],
      collapsedIds: [],
      maximizedId: null,
      wsCanFiles: true,
      wsView: "files",
      wsDefaultView: "changed",
    }),
    { fullscreenId: "__pane__" },
  );
});

// ─── 9. CLI `agents-cli show` end-to-end ───

test("agents-cli show: builds correct requests for <path>, --view, --thread, and pane/thread env headers", async () => {
  const cliPath = resolve(repo, "bin/agents-cli.mjs");
  const recorded: Array<{ method: string; path: string; body: Record<string, unknown>; headers: http.IncomingHttpHeaders }> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      recorded.push({ method: req.method || "", path: req.url || "", body, headers: req.headers });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, id: "cli-ev-1", threadId: "t-resolved", ...body, delivered: 1 }));
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const runShow = (args: string[], extraEnv: Record<string, string> = {}, cwd: string = localRoot) =>
      execFileAsync(process.execPath, [cliPath, "show", ...args], {
        cwd,
        env: {
          ...process.env,
          STRANGER_AGENTS_URL: baseUrl,
          STRANGER_AGENTS_API_KEY: "fg_test_key",
          STRANGER_AGENTS_THREAD_ID: "",
          HERDR_PANE_ID: "",
          ...extraEnv,
        },
      });

    // 1. Default current thread via HERDR_PANE_ID — resolves relative path against process.cwd()
    const r1 = await runShow(["src/index.ts"], { HERDR_PANE_ID: "w1:p9" }, localRoot);
    assert.equal(JSON.parse(r1.stdout).ok, true);
    assert.equal(recorded[0].method, "POST");
    assert.equal(recorded[0].path, "/api/threads/current/ui-action");
    assert.deepEqual(recorded[0].body, { action: "open_file", path: join(localRoot, "src", "index.ts") });
    assert.equal(recorded[0].headers["x-agents-pane"], "w1:p9");
    assert.equal(recorded[0].headers["authorization"], "Bearer fg_test_key");

    // 2. Relative path from a project subfolder resolves against that subfolder's cwd
    await runShow(["index.ts"], { HERDR_PANE_ID: "w1:p9" }, join(localRoot, "src"));
    assert.deepEqual(recorded[1].body, { action: "open_file", path: join(localRoot, "src", "index.ts") });

    // 3. file:// URL is preserved without cwd prefixing
    const fileUrl = `file://${join(localRoot, "README.md")}`;
    await runShow([fileUrl], { HERDR_PANE_ID: "w1:p9" }, join(localRoot, "src"));
    assert.deepEqual(recorded[2].body, { action: "open_file", path: fileUrl });

    // 4. --view with explicit --thread (decisions and browser)
    await runShow(["--view", "decisions", "--thread", "t_abc123"]);
    assert.equal(recorded[3].path, "/api/threads/t_abc123/ui-action");
    assert.deepEqual(recorded[3].body, { action: "show_view", view: "decisions" });

    await runShow(["--view", "browser", "--thread", "t_abc123"]);
    assert.equal(recorded[4].path, "/api/threads/t_abc123/ui-action");
    assert.deepEqual(recorded[4].body, { action: "show_view", view: "browser" });

    // 5. <path> with --thread before path
    await runShow(["--thread", "t_xyz", "README.md"], {}, localRoot);
    assert.equal(recorded[5].path, "/api/threads/t_xyz/ui-action");
    assert.deepEqual(recorded[5].body, { action: "open_file", path: join(localRoot, "README.md") });

    // 5b. --fullscreen and --exit-fullscreen flags (standalone, with <path>, and with --view)
    await runShow(["artifacts/report.md", "--fullscreen", "--thread", "t_fs"], {}, localRoot);
    assert.equal(recorded[6].path, "/api/threads/t_fs/ui-action");
    assert.deepEqual(recorded[6].body, {
      action: "open_file",
      path: join(localRoot, "artifacts", "report.md"),
      fullscreen: true,
    });

    await runShow(["--view", "browser", "--fullscreen", "--thread", "t_fs"]);
    assert.deepEqual(recorded[7].body, { action: "show_view", view: "browser", fullscreen: true });

    await runShow(["--fullscreen", "--thread", "t_fs"]);
    assert.deepEqual(recorded[8].body, { action: "set_fullscreen", fullscreen: true });

    await runShow(["--exit-fullscreen", "--thread", "t_fs"]);
    assert.deepEqual(recorded[9].body, { action: "set_fullscreen", fullscreen: false });

    await runShow(["--no-fullscreen", "--thread", "t_fs"]);
    assert.deepEqual(recorded[10].body, { action: "set_fullscreen", fullscreen: false });

    // 6. Invalid args rejected with non-zero exit (including UI-only terminal & voice-debug)
    await assert.rejects(() => runShow([]), /Usage: agents-cli show/);
    await assert.rejects(() => runShow(["README.md", "--view", "files"]), /not both/);
    await assert.rejects(() => runShow(["--fullscreen", "--exit-fullscreen"]), /not both/);
    await assert.rejects(() => runShow(["--view", "bogus"]), /Invalid view/);
    await assert.rejects(() => runShow(["--view", "terminal"]), /Invalid view/);
    await assert.rejects(() => runShow(["--view", "voice-debug"]), /Invalid view/);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
