/**
 * Isolated ephemeral Next.js production server + temp SQLite DATA_DIR harness
 * for real-Chromium Voice UX E2E tests.
 *
 * Never touches port 3018 or any real user data directory.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SignJWT } from "jose";

const REPO_ROOT = resolve(process.cwd());
const SESSION_COOKIE_NAME = "fg-session";

const SAFE_BASE_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "TZ",
  "SYSTEMROOT",
  "COMSPEC",
] as const;

/** Construct a minimal allowlisted environment so child processes never inherit live API keys or Herdr sockets. */
function buildIsolatedEnv(
  extra: { NODE_ENV: "development" | "production" | "test" } & Record<string, string>,
): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const key of SAFE_BASE_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  return { ...env, ...extra };
}

async function terminateChild(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM", waitMs = 5_000): Promise<void> {
  if (child.exitCode !== null || child.killed) return;
  const pid = child.pid;
  const sendSignal = (sig: NodeJS.Signals) => {
    try {
      if (pid && process.platform !== "win32") {
        // Negative PID targets the detached process group so any grandchild exits too.
        process.kill(-pid, sig);
      } else {
        child.kill(sig);
      }
    } catch {
      try { child.kill(sig); } catch { /* already exited */ }
    }
  };
  sendSignal(signal);
  await new Promise<void>((resolveExit) => {
    const timer = setTimeout(() => {
      if (signal !== "SIGKILL") sendSignal("SIGKILL");
      resolveExit();
    }, waitMs);
    timer.unref();
    child.once("exit", () => {
      clearTimeout(timer);
      resolveExit();
    });
  });
}

export type VoiceE2eServer = {
  baseUrl: string;
  port: number;
  dataDir: string;
  workspaceRoot: string;
  jwtSecret: string;
  cookieName: string;
  sessionToken: string;
  userId: number;
  userEmail: string;
  agentSlug: string;
  agentName: string;
  plainThreadId: string;
  orchestratorWorkspaceId: string;
  orchestratorThreadId: string;
  stop: () => Promise<void>;
};

async function findFreePort(): Promise<number> {
  return await new Promise<number>((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Could not acquire ephemeral port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

function newestSourceMtimeMs(dir: string): number {
  if (!existsSync(dir)) return 0;
  let max = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = newestSourceMtimeMs(full);
      if (sub > max) max = sub;
    } else if (/\.(ts|tsx|js|mjs|css)$/i.test(entry.name)) {
      const m = statSync(full).mtimeMs;
      if (m > max) max = m;
    }
  }
  return max;
}

/** Build `.next` only when missing or older than app/component/lib source files. */
function ensureFreshProductionBuild(): void {
  const buildIdPath = join(REPO_ROOT, ".next", "BUILD_ID");
  const force = process.env.VOICE_E2E_FORCE_BUILD === "1";

  let needsBuild = force || !existsSync(buildIdPath);
  if (!needsBuild) {
    const buildMtime = statSync(buildIdPath).mtimeMs;
    const watchedDirs = ["app", "components", "lib", "config"];
    const watchedFiles = ["server.mjs", "proxy.ts", "next.config.ts"];
    for (const d of watchedDirs) {
      if (newestSourceMtimeMs(join(REPO_ROOT, d)) > buildMtime) {
        needsBuild = true;
        break;
      }
    }
    if (!needsBuild) {
      for (const f of watchedFiles) {
        const p = join(REPO_ROOT, f);
        if (existsSync(p) && statSync(p).mtimeMs > buildMtime) {
          needsBuild = true;
          break;
        }
      }
    }
  }

  if (!needsBuild) return;

  const nodeBin = process.execPath;
  const nextCli = join(REPO_ROOT, "node_modules", "next", "dist", "bin", "next");
  const res = spawnSync(nodeBin, [nextCli, "build"], {
    cwd: REPO_ROOT,
    env: buildIsolatedEnv({
      NODE_ENV: "production",
      NEXT_TELEMETRY_DISABLED: "1",
    }),
    stdio: "pipe",
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(
      `next build failed (exit ${res.status}):\n${res.stdout ?? ""}\n${res.stderr ?? ""}`,
    );
  }
}

async function seedIsolatedDatabase(opts: {
  dataDir: string;
  workspaceRoot: string;
  userEmail: string;
  agentSlug: string;
  agentName: string;
  plainThreadId: string;
  orchestratorWorkspaceId: string;
  orchestratorThreadId: string;
}): Promise<void> {
  // Seed the SQLite schema via an isolated child Node process so `lib/db.ts` never
  // mutates env or singleton connections inside the main test runner process.
  const seedScript = `
    import { register } from "node:module";
    import { pathToFileURL } from "node:url";
    register(pathToFileURL(${JSON.stringify(join(REPO_ROOT, "scripts", "test-ts-loader.mjs"))}).href);
    const { getDb, closeDb } = await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, "lib", "db.ts"))}).href);
    const db = getDb();

    db.prepare(
      "INSERT OR REPLACE INTO users (id, email, name, role, default_model, tool_profile) VALUES (?, ?, ?, 'admin', 'gpt-5.4-mini', 'full')"
    ).run(1, ${JSON.stringify(opts.userEmail)}, "Voice Tester");

    db.prepare(
      "INSERT OR REPLACE INTO agents (slug, name, scope, owner_id, emoji, accent_color, active) VALUES (?, ?, 'shared', 1, '🤖', '#4f46e5', 1)"
    ).run(${JSON.stringify(opts.agentSlug)}, ${JSON.stringify(opts.agentName)});

    db.prepare(
      "INSERT OR REPLACE INTO threads (id, user_id, title, model, agent_id) VALUES (?, 1, 'Voice UX E2E Plain', 'gpt-5.4-mini', ?)"
    ).run(${JSON.stringify(opts.plainThreadId)}, ${JSON.stringify(opts.agentSlug)});

    const orchMeta = JSON.stringify({
      sessions: {
        harnesses: [{ id: "claude", label: "Claude Code" }],
        default: "claude",
        orchestrator: true,
        allUsers: true,
      },
    });
    db.prepare(
      "INSERT OR REPLACE INTO workspaces (id, name, kind, root_path, agent_id, status, meta, created_by) VALUES (?, 'Orchestrator E2E', 'linked', ?, ?, 'ready', ?, 1)"
    ).run(${JSON.stringify(opts.orchestratorWorkspaceId)}, ${JSON.stringify(opts.workspaceRoot)}, ${JSON.stringify(opts.agentSlug)}, orchMeta);

    db.prepare(
      "INSERT OR REPLACE INTO threads (id, user_id, title, model, workspace_id, agent_id) VALUES (?, 1, 'Voice UX E2E Orchestrator', 'claude', ?, ?)"
    ).run(${JSON.stringify(opts.orchestratorThreadId)}, ${JSON.stringify(opts.orchestratorWorkspaceId)}, ${JSON.stringify(opts.agentSlug)});

    db.prepare(
      "INSERT OR REPLACE INTO agent_sessions (thread_id, pane_id, harness, model, cwd, workspace_id, agent_id, last_status, prompt_expected) VALUES (?, 'e2e-fake-w0:p0', 'claude', 'claude-sonnet-4-6', ?, ?, ?, 'idle', 0)"
    ).run(${JSON.stringify(opts.orchestratorThreadId)}, ${JSON.stringify(opts.workspaceRoot)}, ${JSON.stringify(opts.orchestratorWorkspaceId)}, ${JSON.stringify(opts.agentSlug)});

    for (const flag of ["chat.voice", "orchestrator", "sessions"]) {
      db.prepare(
        "INSERT OR REPLACE INTO feature_flags (id, enabled, grandfathered, updated_by) VALUES (?, 1, 1, 1)"
      ).run(flag);
    }

    closeDb();
  `;

  const res = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", seedScript],
    {
      cwd: REPO_ROOT,
      env: buildIsolatedEnv({
        DATA_DIR: opts.dataDir,
        NODE_ENV: "test",
        HERDR_SOCKET: join(opts.dataDir, "herdr.sock"),
        HERDR_BIN: join(opts.dataDir, "no-herdr-bin"),
        HERDR_APP_PANES_FILE: join(opts.dataDir, "sessions", "herdr-app-panes.json"),
        HERDR_DEFAULT_CWD: opts.workspaceRoot,
      }),
      stdio: "pipe",
      encoding: "utf8",
    },
  );
  if (res.status !== 0) {
    throw new Error(`Failed to seed isolated E2E DB (exit ${res.status}):\n${res.stdout ?? ""}\n${res.stderr ?? ""}`);
  }
}

async function waitForServerReady(baseUrl: string, sessionToken: string, child: ChildProcess, getLogs: () => string): Promise<void> {
  const deadline = Date.now() + 30_000;
  let exited = false;
  let exitCode: number | null = null;
  child.once("exit", (code) => {
    exited = true;
    exitCode = code;
  });

  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(`Voice E2E server exited prematurely (code=${exitCode}):\n${getLogs()}`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`, {
        headers: { Cookie: `${SESSION_COOKIE_NAME}=${sessionToken}` },
      });
      if (res.ok) return;
    } catch {
      // Server still booting.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for Voice E2E server at ${baseUrl}:\n${getLogs()}`);
}

export async function startVoiceE2eServer(): Promise<VoiceE2eServer> {
  ensureFreshProductionBuild();

  const dataDir = mkdtempSync(join(tmpdir(), "agents-voice-e2e-"));
  const workspaceRoot = join(dataDir, "orchestrator-ws");
  const contextAgentsDir = join(dataDir, "context", "agents", "botley");
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(contextAgentsDir, { recursive: true });
  writeFileSync(
    join(contextAgentsDir, "IDENTITY.md"),
    "# IDENTITY.md\n\n- **Name:** Botley\n- **Emoji:** 🤖\n",
    "utf8",
  );

  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const jwtSecret = randomBytes(32).toString("hex");
  const userId = 1;
  const userEmail = "voice-e2e@example.test";
  const agentSlug = "botley";
  const agentName = "Botley";
  const plainThreadId = "t_voice_e2e_plain";
  const orchestratorWorkspaceId = "ws_voice_e2e_orch";
  const orchestratorThreadId = "t_voice_e2e_orch";

  let child: ChildProcess | null = null;

  try {
    await seedIsolatedDatabase({
      dataDir,
      workspaceRoot,
      userEmail,
      agentSlug,
      agentName,
      plainThreadId,
      orchestratorWorkspaceId,
      orchestratorThreadId,
    });

    const sessionToken = await new SignJWT({
      userId,
      email: userEmail,
      role: "admin",
      toolProfile: "full",
      capabilities: [],
      name: "Voice Tester",
    })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuedAt()
      .setExpirationTime("2h")
      .sign(new TextEncoder().encode(jwtSecret));

    const logs: string[] = [];
    child = spawn(process.execPath, [join(REPO_ROOT, "server.mjs")], {
      cwd: REPO_ROOT,
      detached: process.platform !== "win32",
      env: buildIsolatedEnv({
        NODE_ENV: "production",
        HOST: "127.0.0.1",
        PORT: String(port),
        DATA_DIR: dataDir,
        STRANGER_AGENTS_JWT_SECRET: jwtSecret,
        STRANGER_AGENTS_URL: baseUrl,
        STRANGER_AGENTS_FEATURES: "chat.voice,orchestrator,sessions",
        NEXT_TELEMETRY_DISABLED: "1",
        // Isolate Herdr so the test server never probes the host's live ~/.config/herdr/herdr.sock.
        HERDR_SOCKET: join(dataDir, "herdr.sock"),
        HERDR_BIN: join(dataDir, "no-herdr-bin"),
        HERDR_APP_PANES_FILE: join(dataDir, "sessions", "herdr-app-panes.json"),
        HERDR_DEFAULT_CWD: workspaceRoot,
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });

    child.stdout?.on("data", (chunk: Buffer) => logs.push(chunk.toString("utf8")));
    child.stderr?.on("data", (chunk: Buffer) => logs.push(chunk.toString("utf8")));

    await waitForServerReady(baseUrl, sessionToken, child, () => logs.join(""));

    const runningChild = child;
    const stop = async () => {
      await terminateChild(runningChild, "SIGTERM", 5_000);
      rmSync(dataDir, { recursive: true, force: true });
    };

    return {
      baseUrl,
      port,
      dataDir,
      workspaceRoot,
      jwtSecret,
      cookieName: SESSION_COOKIE_NAME,
      sessionToken,
      userId,
      userEmail,
      agentSlug,
      agentName,
      plainThreadId,
      orchestratorWorkspaceId,
      orchestratorThreadId,
      stop,
    };
  } catch (err) {
    if (child) {
      await terminateChild(child, "SIGKILL", 2_000);
    }
    rmSync(dataDir, { recursive: true, force: true });
    throw err;
  }
}
