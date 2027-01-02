/**
 * Workspace file ops as another unix user. A workspace whose herdr server sets
 * `runAs` + `fileHelper` (config/sessions.json) has its Files view go through
 * `sudo -n -u <runAs> <fileHelper> <op> <root> <path>` (bin/workspace-files-helper.mjs),
 * so the service user never needs read or write access to that user's folder.
 */
import { spawn } from "node:child_process";
import { basename } from "node:path";
import { getDb } from "@/lib/db";
import { herdrServers } from "@/lib/sessions/herdr.js";
import { workspaceHerdrServer } from "@/lib/sessions/workspace-config";
import {
  backfillWorkspaceFileVersions,
  normalizeVersionPath,
  recordWorkspaceFileVersion,
  versionableTextFromBuffer,
  type WorkspaceFileVersionMeta,
} from "@/lib/workspace-file-versions";
import { RAW_CONTENT_TYPES, type DbWorkspace } from "@/lib/workspaces";

export type RunAs = { user: string; helper: string; server: string };

// Same limits as the in-app file API (lib/workspaces.ts) and the helper.
const READ_MAX = 1024 * 1024;
const RAW_MAX = 100 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

/** The unix user and helper for this workspace's file ops, or null to use the service user. */
export function workspaceRunAs(ws: Pick<DbWorkspace, "kind" | "root_path" | "meta"> | null | undefined): RunAs | null {
  const key = workspaceHerdrServer(ws);
  if (!key) return null;
  const srv = herdrServers().get(key);
  return srv?.runAs && srv.fileHelper ? { user: srv.runAs, helper: srv.fileHelper, server: key } : null;
}

/** sudo, or under NODE_ENV=test only, STRANGER_AGENTS_SUDO (which keeps the environment sudo would reset). */
export function sudoCommand(): { cmd: string; env: NodeJS.ProcessEnv } {
  const fake = process.env.NODE_ENV === "test" ? process.env.STRANGER_AGENTS_SUDO : undefined;
  if (fake) return { cmd: fake, env: process.env };
  return { cmd: "sudo", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv };
}

/** Run one helper op; resolves with stdout, rejects with the helper's own error message. */
export function runFileHelper(runAs: RunAs, args: string[], { input, maxBytes = RAW_MAX + 4096 }: { input?: Buffer; maxBytes?: number } = {}): Promise<Buffer> {
  const { cmd, env } = sudoCommand();
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, ["-n", "-u", runAs.user, runAs.helper, ...args], { stdio: ["pipe", "pipe", "pipe"], env });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let failed: Error | null = null;
    const timer = setTimeout(() => { failed = new Error("File operation timed out"); child.kill("SIGKILL"); }, TIMEOUT_MS);
    child.stdout.on("data", (d: Buffer) => {
      size += d.length;
      if (size > maxBytes) { failed = new Error("File too large"); child.kill("SIGKILL"); return; }
      out.push(d);
    });
    child.stderr.on("data", (d: Buffer) => { if (err.reduce((n, b) => n + b.length, 0) < 8192) err.push(d); });
    child.on("error", (e) => { clearTimeout(timer); reject(new Error(`File helper failed to start: ${e.message}`)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (failed) return reject(failed);
      if (code === 0) return resolve(Buffer.concat(out));
      const text = Buffer.concat(err).toString("utf8").trim();
      let message = "File operation failed";
      try { message = (JSON.parse(text) as { error?: string }).error || message; } catch {
        // sudo's own refusal (no sudoers rule, password required) isn't JSON.
        if (/sudo/i.test(text)) message = "The file helper isn't allowed to run (check the sudoers rule)";
      }
      if (!message.startsWith("Not found:")) console.warn(`[workspaces] ${runAs.server} file helper ${args[0]} failed: ${text.slice(0, 300)}`);
      reject(new Error(message));
    });
    child.stdin.on("error", () => { /* helper exited before reading */ });
    child.stdin.end(input ?? Buffer.alloc(0));
  });
}

function splitHeader(buf: Buffer): { header: { size: number; truncated: boolean }; bytes: Buffer } {
  const nl = buf.indexOf(10);
  if (nl < 0) throw new Error("File helper returned no header");
  return { header: JSON.parse(buf.subarray(0, nl).toString("utf8")), bytes: buf.subarray(nl + 1) };
}

export type FileEntry = { name: string; type: "directory" | "file"; size: number | null; mtime: number | null };
export type RunAsStat = { type: "directory" | "file" | "other"; size: number; mtime: number };

export async function listFilesAs(runAs: RunAs, ws: DbWorkspace, relDir = ""): Promise<FileEntry[]> {
  return JSON.parse((await runFileHelper(runAs, ["list", ws.root_path, relDir], { maxBytes: 16 * 1024 * 1024 })).toString("utf8"));
}

export async function statFileAs(runAs: RunAs, ws: DbWorkspace, relPath: string): Promise<RunAsStat> {
  return JSON.parse((await runFileHelper(runAs, ["stat", ws.root_path, relPath], { maxBytes: 16 * 1024 })).toString("utf8")) as RunAsStat;
}

export async function readFileAs(runAs: RunAs, ws: DbWorkspace, relPath: string): Promise<{ content: string; truncated: boolean }> {
  const { header, bytes } = splitHeader(await runFileHelper(runAs, ["read", ws.root_path, relPath], { maxBytes: READ_MAX + 4096 }));
  return { content: bytes.toString("utf-8"), truncated: header.truncated };
}

/** The ?raw= response (same headers as workspaceRawFileResponse). */
export async function rawFileResponseAs(runAs: RunAs, ws: DbWorkspace, relPath: string, download: boolean): Promise<Response> {
  let bytes: Buffer;
  try {
    ({ bytes } = splitHeader(await runFileHelper(runAs, ["raw", ws.root_path, relPath])));
  } catch (err) {
    if ((err as Error).message === "File too large") return Response.json({ error: "File too large" }, { status: 413 });
    throw err;
  }
  const ext = relPath.split(".").pop()?.toLowerCase() || "";
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": RAW_CONTENT_TYPES[ext] || "application/octet-stream",
      "Content-Length": String(bytes.length),
      "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${encodeURIComponent(basename(relPath))}"`,
      "Cache-Control": "private, max-age=60",
      ...(ext === "pdf" ? {} : { "Content-Security-Policy": "sandbox" }),
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** Write through the helper, keeping version history like writeWorkspaceFile (the file as it was, then the new content). */
export async function writeFileAs(runAs: RunAs, ws: DbWorkspace, relPath: string, content: string, version: WorkspaceFileVersionMeta = { source: "user" }): Promise<void> {
  const key = normalizeVersionPath(relPath);
  if (!key) throw new Error(`Path escapes workspace: ${relPath}`);
  const db = getDb();
  try {
    backfillWorkspaceFileVersions(db, ws.id);
    const before = splitHeader(await runFileHelper(runAs, ["read", ws.root_path, relPath], { maxBytes: READ_MAX + 4096 }));
    const text = before.header.truncated ? null : versionableTextFromBuffer(before.bytes);
    if (text !== null) recordWorkspaceFileVersion(db, ws.id, key, text, { source: "external", threadId: version.threadId });
  } catch { /* new file, or unreadable: nothing to snapshot */ }
  await runFileHelper(runAs, ["write", ws.root_path, relPath], { input: Buffer.from(content, "utf-8"), maxBytes: 4096 });
  try {
    recordWorkspaceFileVersion(db, ws.id, key, content, version);
  } catch (err) {
    console.warn(`[workspaces] version record failed for ${relPath}: ${(err as Error).message}`);
  }
}
