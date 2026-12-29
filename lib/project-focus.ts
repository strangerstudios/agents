/**
 * The project folders (lib/project-folders) a chat is working in, for the Files
 * view to follow. Only this chat's own work counts:
 *   - files it wrote through the app's file tools (workspace_file_versions), and
 *   - files its own harness session edited, from that session's log
 *     (lib/sessions/edited-files).
 * Another chat's or a person's changes in the same workspace never move this
 * chat's focus. A folder only counts while it exists as a directory, checked
 * with one listing per project root, through the runAs file helper when the
 * workspace's server has one (so isolated workspaces work). Async, and cached
 * for a few seconds so polling tabs share the work.
 */
import { readdir } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { getDb } from "@/lib/db";
import { sessionEditedFiles } from "@/lib/sessions/edited-files";
import { projectDirOf, projectFoldersOf } from "@/lib/project-folders";
import { listFilesAs, workspaceRunAs } from "@/lib/workspace-files-runas";
import { assertWorkspaceLocal } from "@/lib/workspace-locality";
import { resolveWorkspacePath, type DbWorkspace } from "@/lib/workspaces";

/** Most project folders a chat follows at once. */
export const MAX_ACTIVE_PROJECTS = 5;
const CACHE_MS = 5000;
const cache = new Map<string, { at: number; dirs: Promise<string[]> }>();

/** SQLite "YYYY-MM-DD HH:MM:SS" (UTC) or ISO → ms; 0 when missing or unparseable (sorts last, matches nothing). */
export function stampMs(stamp: string | null | undefined): number {
  if (!stamp) return 0;
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(stamp) ? stamp : `${stamp.replace(" ", "T")}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/** Workspace-relative form of a path a harness wrote (absolute, or relative to its cwd), or null outside the root. */
export function workspaceRelative(path: string, root: string, cwd: string | null): string | null {
  const abs = isAbsolute(path) ? path : cwd ? join(cwd, path) : null;
  if (!abs) return null;
  const rel = relative(root, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel.split(sep).join("/");
}

/** Names of the real (non-symlink) directories directly under a workspace folder; empty when it can't be listed. */
async function childDirs(ws: DbWorkspace, folder: string): Promise<Set<string>> {
  try {
    const runAs = workspaceRunAs(ws);
    if (runAs) return new Set((await listFilesAs(runAs, ws, folder)).filter((e) => e.type === "directory").map((e) => e.name));
    const entries = await readdir(resolveWorkspacePath(ws, folder), { withFileTypes: true });
    return new Set(entries.filter((e) => e.isDirectory()).map((e) => e.name));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" && !(err instanceof Error && err.message.startsWith("Not found:"))) {
      console.warn(`[project-focus] ${ws.id} folder check failed:`, err);
    }
    return new Set();
  }
}

async function compute(ws: DbWorkspace, threadId: string): Promise<string[]> {
  const folders = projectFoldersOf(ws.meta);
  if (!folders.length || !ws.root_path) return [];
  const latest = new Map<string, number>(); // project folder → newest edit (ms)
  const note = (rel: string | null, at: number) => {
    const dir = rel ? projectDirOf(rel, folders) : null;
    if (dir) latest.set(dir, Math.max(latest.get(dir) ?? 0, at));
  };

  const written = getDb()
    .prepare("SELECT path, MAX(created_at) AS at FROM workspace_file_versions WHERE workspace_id = ? AND thread_id = ? GROUP BY path ORDER BY at DESC LIMIT 200")
    .all(ws.id, threadId) as Array<{ path: string; at: string | null }>;
  for (const r of written) note(r.path, stampMs(r.at));

  const session = getDb()
    .prepare("SELECT transcript_source AS source, transcript_path AS path, herdr_server AS server, cwd FROM agent_sessions WHERE thread_id = ?")
    .get(threadId) as { source: string | null; path: string | null; server: string | null; cwd: string | null } | undefined;
  if (session) {
    for (const f of await sessionEditedFiles(session)) note(workspaceRelative(f.path, ws.root_path, session.cwd), f.at);
  }
  if (!latest.size) return [];

  // Only folders that exist as directories now (deleted or renamed ones drop out).
  const roots = [...new Set([...latest.keys()].map((d) => d.slice(0, d.lastIndexOf("/"))))];
  const present = new Map(await Promise.all(roots.map(async (r) => [r, await childDirs(ws, r)] as const)));
  return [...latest]
    .filter(([dir]) => present.get(dir.slice(0, dir.lastIndexOf("/")))?.has(dir.slice(dir.lastIndexOf("/") + 1)))
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_ACTIVE_PROJECTS)
    .map(([dir]) => dir);
}

/** The project folders this chat is working in, newest first. */
export function chatProjectDirs(ws: DbWorkspace, threadId: string, now = Date.now()): Promise<string[]> {
  assertWorkspaceLocal(ws);
  const key = `${ws.id}/${threadId}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_MS) return hit.dirs;
  const dirs = compute(ws, threadId).catch((err) => {
    console.warn(`[project-focus] ${ws.id}/${threadId} focus failed:`, err);
    return [] as string[];
  });
  cache.set(key, { at: now, dirs });
  for (const [k, v] of cache) if (now - v.at >= CACHE_MS) cache.delete(k);
  return dirs;
}

export function _resetProjectFocusCache(): void {
  cache.clear();
}
