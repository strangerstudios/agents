/**
 * Chat-scoped Smart Files payload for the Workspace Files browser.
 *
 * Combines (1) built-in workspace_file_versions writes, (2) harness session
 * edits & reads (Claude Code, pi, Codex, Antigravity), and (3) linked or
 * mentioned published artifacts — without spending LLM tokens.
 */
import { existsSync } from "node:fs";
import { getDb, getPublishedArtifact } from "@/lib/db";
import { listLinkedPublished } from "@/lib/published-links";
import { stampMs, workspaceRelative } from "@/lib/project-focus";
import { sessionActivityFiles } from "@/lib/sessions/edited-files";
import {
  extractMentionedArtifactCodes,
  hasDotSegment,
  type SmartFileItem,
  type SmartFilesPayload,
  type SmartPublishedItem,
} from "@/lib/smart-files-tree";
import { workspaceRunAs } from "@/lib/workspace-files-runas";
import { assertWorkspaceLocal } from "@/lib/workspace-locality";
import { resolveWorkspacePath, type DbWorkspace } from "@/lib/workspaces";

const MAX_EDITED = 300;
const MAX_REFERENCED = 200;
const MAX_PUBLISHED = 50;
const MESSAGE_SCAN_LIMIT = 30;
const CACHE_MS = 3000;

const cache = new Map<string, { at: number; result: Promise<SmartFilesPayload> }>();

async function computeSmartFiles(
  ws: DbWorkspace,
  threadId: string,
  opts: { canLinkPublished: boolean; isAdmin: boolean; userId: number },
): Promise<SmartFilesPayload> {
  const db = getDb();
  const runAs = !!workspaceRunAs(ws);
  const editedMap = new Map<string, SmartFileItem>();
  const readMap = new Map<string, SmartFileItem>();

  // 1. Built-in tool writes (workspace_file_versions).
  const written = db
    .prepare(
      `SELECT path, MIN(id) AS first_id, MAX(created_at) AS at
         FROM workspace_file_versions
        WHERE workspace_id = ? AND thread_id = ?
        GROUP BY path
        ORDER BY MAX(id) DESC
        LIMIT 300`,
    )
    .all(ws.id, threadId) as Array<{ path: string; first_id: number; at: string | null }>;

  const earlierStmt = db.prepare(
    `SELECT 1 FROM workspace_file_versions
      WHERE workspace_id = ? AND path = ? AND id < ? AND (thread_id IS NULL OR thread_id != ?)
      LIMIT 1`,
  );

  for (const r of written) {
    if (!r.path || (runAs && hasDotSegment(r.path))) continue;
    let onDisk = true;
    if (!runAs) {
      try { onDisk = existsSync(resolveWorkspacePath(ws, r.path)); } catch { onDisk = false; }
    }
    const existedBefore = !!earlierStmt.get(ws.id, r.path, r.first_id, threadId);
    const status = !onDisk ? "deleted" : existedBefore ? "modified" : "added";
    editedMap.set(r.path, { path: r.path, status, at: stampMs(r.at) });
  }

  // 2. Harness session edits & reads.
  const session = db
    .prepare("SELECT transcript_source AS source, transcript_path AS path, herdr_server AS server, cwd FROM agent_sessions WHERE thread_id = ?")
    .get(threadId) as { source: string | null; path: string | null; server: string | null; cwd: string | null } | undefined;

  if (session && ws.root_path) {
    const activity = await sessionActivityFiles(session);
    for (const f of activity.edits) {
      const rel = workspaceRelative(f.path, ws.root_path, session.cwd);
      if (!rel || (runAs && hasDotSegment(rel))) continue;
      const existing = editedMap.get(rel);
      if (existing) {
        existing.at = Math.max(existing.at, f.at);
      } else {
        let onDisk = true;
        if (!runAs) {
          try { onDisk = existsSync(resolveWorkspacePath(ws, rel)); } catch { onDisk = false; }
        }
        const status = !onDisk ? "deleted" : f.op === "write" ? "added" : "modified";
        editedMap.set(rel, { path: rel, status, at: f.at });
      }
    }
    for (const f of activity.reads) {
      const rel = workspaceRelative(f.path, ws.root_path, session.cwd);
      if (!rel || (runAs && hasDotSegment(rel))) continue;
      if (editedMap.has(rel)) continue;
      const existing = readMap.get(rel);
      if (existing) {
        existing.at = Math.max(existing.at, f.at);
      } else {
        if (!runAs) {
          try { if (!existsSync(resolveWorkspacePath(ws, rel))) continue; } catch { continue; }
        }
        readMap.set(rel, { path: rel, status: "read", at: f.at });
      }
    }
  }

  // 3. Published artifacts linked to or mentioned in this chat.
  const published: SmartPublishedItem[] = [];
  if (opts.canLinkPublished) {
    const seenCodes = new Set<string>();
    for (const link of listLinkedPublished(threadId)) {
      if (published.length >= MAX_PUBLISHED) break;
      seenCodes.add(link.short_code);
      published.push({
        shortCode: link.short_code,
        url: `/artifacts/${encodeURIComponent(link.short_code)}/`,
        title: link.title,
        rootPath: link.root_path,
        fileCount: link.file_count,
        visibility: link.visibility,
        updatedAt: link.updated_at,
        source: "linked",
      });
    }

    if (published.length < MAX_PUBLISHED) {
      const recentMessages = db
        .prepare("SELECT parts FROM messages WHERE thread_id = ? ORDER BY rowid DESC LIMIT ?")
        .all(threadId, MESSAGE_SCAN_LIMIT) as Array<{ parts: string }>;

      for (const msg of recentMessages) {
        if (published.length >= MAX_PUBLISHED) break;
        for (const code of extractMentionedArtifactCodes(msg.parts || "")) {
          if (published.length >= MAX_PUBLISHED) break;
          if (seenCodes.has(code)) continue;
          const art = getPublishedArtifact(code);
          if (!art) continue;
          if (art.visibility !== "public" && !opts.isAdmin && art.created_by !== opts.userId) continue;
          seenCodes.add(code);
          published.push({
            shortCode: art.short_code,
            url: `/artifacts/${encodeURIComponent(art.short_code)}/`,
            title: art.title,
            rootPath: art.root_path,
            fileCount: art.file_count,
            visibility: art.visibility,
            updatedAt: art.updated_at,
            source: "mentioned",
          });
        }
      }
    }
  }

  const edited = [...editedMap.values()].sort((a, b) => b.at - a.at).slice(0, MAX_EDITED);
  const referenced = [...readMap.values()].sort((a, b) => b.at - a.at).slice(0, MAX_REFERENCED);

  return { edited, referenced, published, runAs };
}

/** Chat-scoped edited, read, and published files for a thread's workspace. */
export function getThreadSmartFiles(
  ws: DbWorkspace,
  threadId: string,
  opts: { canLinkPublished: boolean; isAdmin: boolean; userId: number; now?: number },
): Promise<SmartFilesPayload> {
  assertWorkspaceLocal(ws);
  const now = opts.now ?? Date.now();
  const key = `${ws.id}/${threadId}/${opts.userId}/${opts.canLinkPublished ? 1 : 0}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_MS) return hit.result;

  const result = computeSmartFiles(ws, threadId, opts).catch((err) => {
    console.warn(`[smart-files] ${ws.id}/${threadId} failed:`, err);
    if (cache.get(key)?.result === result) cache.delete(key);
    throw err;
  });
  cache.set(key, { at: now, result });
  for (const [k, v] of cache) if (now - v.at >= CACHE_MS) cache.delete(k);
  return result;
}

export function _resetSmartFilesCache(): void {
  cache.clear();
}
