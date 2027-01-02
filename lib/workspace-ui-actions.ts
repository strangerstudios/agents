/**
 * Shared server-side validator and publisher for Agent-to-Browser 3rd-column
 * workspace control (`open_file`, `show_view`, and `set_fullscreen`).
 *
 * Used by:
 * - POST /api/threads/[id]/ui-action (CLI, external API callers, Live Voice)
 * - Plain Chat `show_in_workspace` tool (lib/tools/files.ts)
 * - Live Voice session tool gating (app/api/voice/realtime/session/route.ts)
 */

import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { relative, sep } from "node:path";
import { getThread, type DbThread } from "@/lib/db";
import { isFeatureEnabled } from "@/lib/features";
import { canUseSessions } from "@/lib/sessions/guard";
import { normalizeWorkspaceRootPath } from "@/lib/workspace-file-links";
import { statFileAs, workspaceRunAs, type RunAs } from "@/lib/workspace-files-runas";
import { workspaceLocalDiskBlock } from "@/lib/workspace-locality";
import {
  WORKSPACE_UI_VIEWS,
  publishWorkspaceUiAction,
  type WorkspaceUiActionEvent,
  type WorkspaceUiActionSource,
  type WorkspaceUiView,
} from "@/lib/workspace-ui-events";
import { getWorkspace, resolveWorkspacePath, type DbWorkspace } from "@/lib/workspaces";

export const MAX_WORKSPACE_UI_PATH_CHARS = 512;

const ALLOWED_VIEWS = new Set<string>(WORKSPACE_UI_VIEWS);
const FILE_URL_PREFIX_RE = /^file:\/\/(?:localhost)?(\/.*)$/i;
const SENSITIVE_DIR_NAMES = new Set(["node_modules"]);

export type WorkspaceUiCaller = {
  userId: number;
  isAdmin: boolean;
};

export type WorkspaceUiAccessResult =
  | { ok: true; thread: DbThread; workspace: DbWorkspace }
  | { ok: false; status: number; error: string; code?: string };

export type WorkspaceUiActionResult =
  | { ok: true; event: WorkspaceUiActionEvent; delivered: number }
  | { ok: false; status: number; error: string; code?: string };

export function isWorkspaceUiView(value: unknown): value is WorkspaceUiView {
  return typeof value === "string" && ALLOWED_VIEWS.has(value);
}

/** True when any path segment is empty, a traversal/dotfile (starts with "."), or node_modules. */
export function hasBlockedWorkspaceUiSegment(relPath: string): { blocked: boolean; reason?: "invalid" | "sensitive" } {
  if (!relPath || relPath.startsWith("/") || relPath.endsWith("/")) {
    return { blocked: true, reason: "invalid" };
  }
  const segments = relPath.split("/");
  for (const seg of segments) {
    if (!seg) return { blocked: true, reason: "invalid" };
    if (seg === "." || seg === ".." || seg.startsWith(".") || SENSITIVE_DIR_NAMES.has(seg)) {
      return { blocked: true, reason: "sensitive" };
    }
  }
  return { blocked: false };
}

/**
 * Verify thread ownership, workspace eligibility (non-virtual, non-archived, local disk),
 * and `requireFilesAccess` parity (admin OR sessions enabled + canUseSessions).
 * ALWAYS derives the workspace strictly from `thread.workspace_id`.
 */
export function checkThreadWorkspaceFilesAccess(
  threadId: string,
  caller: WorkspaceUiCaller,
): WorkspaceUiAccessResult {
  const thread = getThread(threadId);
  if (!thread) {
    return { ok: false, status: 404, error: "Not found" };
  }
  if (thread.user_id !== caller.userId) {
    return { ok: false, status: 403, error: "Forbidden" };
  }
  if (!thread.workspace_id) {
    return { ok: false, status: 409, error: "This thread does not have an attached workspace." };
  }
  const ws = getWorkspace(thread.workspace_id);
  if (!ws) {
    return { ok: false, status: 409, error: "This thread's workspace is unavailable." };
  }
  if ((ws.kind as string) === "virtual") {
    return { ok: false, status: 409, error: "Virtual workspaces do not have a workspace panel." };
  }
  if (!caller.isAdmin) {
    if (!isFeatureEnabled("sessions") || !canUseSessions(ws, { userId: caller.userId, isAdmin: false })) {
      return { ok: false, status: 403, error: "Forbidden" };
    }
  }
  if (ws.status === "archived") {
    return { ok: false, status: 409, error: "Workspace is archived." };
  }
  const block = workspaceLocalDiskBlock(ws);
  if (block) {
    return {
      ok: false,
      status: 409,
      error: `Workspace files are not available: ${block.message}`,
      code: block.code,
    };
  }
  return { ok: true, thread, workspace: ws };
}

function tryRealpath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * Normalize an incoming file path (relative or absolute inside ws.root_path) into a
 * canonical workspace-relative POSIX path, rejecting outside-root paths, traversal,
 * dotfiles, and `node_modules`.
 */
function normalizeCandidatePath(
  rawPath: unknown,
  ws: DbWorkspace,
  runAs: RunAs | null,
): { ok: true; relPath: string } | { ok: false; status: number; error: string } {
  if (typeof rawPath !== "string") {
    return { ok: false, status: 400, error: "Path must be a non-empty string." };
  }
  if (rawPath.length > MAX_WORKSPACE_UI_PATH_CHARS) {
    return { ok: false, status: 400, error: `Path exceeds maximum length (${MAX_WORKSPACE_UI_PATH_CHARS} chars).` };
  }
  let candidate = rawPath.trim();
  if (!candidate) {
    return { ok: false, status: 400, error: "Path must be a non-empty string." };
  }
  if (candidate.includes("\0") || candidate.includes("\\") || candidate.includes("\r") || candidate.includes("\n")) {
    return { ok: false, status: 400, error: "Invalid characters in path." };
  }

  // Align with PR #34 file links: unwrap explicit file:// URLs into an absolute POSIX path.
  const fileUrlMatch = FILE_URL_PREFIX_RE.exec(candidate);
  if (fileUrlMatch) {
    try {
      candidate = decodeURIComponent(fileUrlMatch[1]);
    } catch {
      return { ok: false, status: 400, error: "Invalid file URL encoding." };
    }
    if (candidate.includes("\0") || candidate.includes("\\")) {
      return { ok: false, status: 400, error: "Invalid characters in path." };
    }
  }

  let relPath: string;
  if (candidate.startsWith("/")) {
    if (candidate.endsWith("/")) {
      return { ok: false, status: 400, error: "Path must point to a file, not a directory." };
    }
    const rawAbsSegs = candidate.slice(1).split("/");
    if (rawAbsSegs.some((seg) => !seg || seg === "." || seg === "..")) {
      return { ok: false, status: 403, error: "Path traversal or invalid segments are not allowed." };
    }

    const configRoot = normalizeWorkspaceRootPath(ws.root_path);
    const realRoot = tryRealpath(ws.root_path);

    if ((realRoot && candidate === realRoot) || (configRoot && candidate === configRoot)) {
      return { ok: false, status: 400, error: "Path must point to a file, not a directory." };
    }
    if (realRoot && candidate.startsWith(`${realRoot}/`)) {
      relPath = candidate.slice(realRoot.length + 1);
    } else if (configRoot && candidate.startsWith(`${configRoot}/`)) {
      relPath = candidate.slice(configRoot.length + 1);
    } else if (!runAs && realRoot) {
      const resolvedAbs = tryRealpath(candidate);
      if (resolvedAbs === realRoot) {
        return { ok: false, status: 400, error: "Path must point to a file, not a directory." };
      }
      if (resolvedAbs && resolvedAbs.startsWith(realRoot + sep)) {
        relPath = relative(realRoot, resolvedAbs).split(sep).join("/");
      } else {
        return { ok: false, status: 403, error: "Absolute path is outside the workspace." };
      }
    } else {
      return { ok: false, status: 403, error: "Absolute path is outside the workspace." };
    }
  } else {
    // Allow a single leading "./" for ergonomic relative paths, then enforce strict segment checks.
    relPath = candidate.startsWith("./") ? candidate.slice(2) : candidate;
  }

  const check = hasBlockedWorkspaceUiSegment(relPath);
  if (check.blocked) {
    if (check.reason === "sensitive") {
      return { ok: false, status: 403, error: "Sensitive or hidden paths cannot be opened in the workspace panel." };
    }
    return { ok: false, status: 400, error: "Invalid file path." };
  }

  return { ok: true, relPath };
}

/** Verify the canonical relative path exists and is a regular file (supporting both local and runAs workspaces). */
async function verifyWorkspaceFileExists(
  ws: DbWorkspace,
  relPath: string,
  runAs: RunAs | null,
): Promise<{ ok: true; relPath: string } | { ok: false; status: number; error: string }> {
  if (runAs) {
    let st;
    try {
      st = await statFileAs(runAs, ws, relPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "File operation failed";
      if (msg.startsWith("Not found:")) {
        return { ok: false, status: 404, error: "File not found in workspace." };
      }
      if (/Dotfiles are off limits|Path escapes workspace/i.test(msg)) {
        return { ok: false, status: 403, error: "Path is not allowed in the workspace panel." };
      }
      return { ok: false, status: 400, error: msg };
    }
    if (st.type !== "file") {
      return { ok: false, status: 400, error: "Path must point to a file, not a directory." };
    }
    return { ok: true, relPath };
  }

  let absPath: string;
  try {
    absPath = resolveWorkspacePath(ws, relPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Invalid path";
    if (/escapes workspace/i.test(msg)) {
      return { ok: false, status: 403, error: "Path escapes workspace." };
    }
    return { ok: false, status: 400, error: msg };
  }

  let st;
  try {
    st = statSync(absPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, status: 404, error: "File not found in workspace." };
    }
    return { ok: false, status: 400, error: "Could not inspect workspace file." };
  }

  if (!st.isFile()) {
    return { ok: false, status: 400, error: "Path must point to a file, not a directory." };
  }

  // Re-check resolved symlink target against root and sensitive segments (blocks symlinks to .env / node_modules).
  const realRoot = tryRealpath(ws.root_path);
  const realTarget = tryRealpath(absPath);
  if (!realRoot || !realTarget || !realTarget.startsWith(realRoot + sep)) {
    return { ok: false, status: 403, error: "Path escapes workspace." };
  }
  const realRel = relative(realRoot, realTarget).split(sep).join("/");
  if (hasBlockedWorkspaceUiSegment(realRel).blocked) {
    return { ok: false, status: 403, error: "Sensitive or hidden paths cannot be opened in the workspace panel." };
  }

  return { ok: true, relPath };
}

/**
 * Validate caller access, workspace eligibility, and action payload, then publish
 * the resulting `WorkspaceUiActionEvent` on the in-process bus.
 */
export async function executeWorkspaceUiAction(opts: {
  threadId: string;
  caller: WorkspaceUiCaller;
  input: unknown;
  source?: WorkspaceUiActionSource;
}): Promise<WorkspaceUiActionResult> {
  const access = checkThreadWorkspaceFilesAccess(opts.threadId, opts.caller);
  if (!access.ok) return access;

  if (!opts.input || typeof opts.input !== "object" || Array.isArray(opts.input)) {
    return { ok: false, status: 400, error: "Expected a JSON object body." };
  }
  const body = opts.input as Record<string, unknown>;
  const action = body.action;

  if (body.fullscreen !== undefined && typeof body.fullscreen !== "boolean") {
    return { ok: false, status: 400, error: "fullscreen must be a boolean." };
  }
  const fullscreen = typeof body.fullscreen === "boolean" ? body.fullscreen : undefined;

  if (action === "open_file") {
    const runAs = workspaceRunAs(access.workspace);
    const normalized = normalizeCandidatePath(body.path, access.workspace, runAs);
    if (!normalized.ok) return normalized;

    const verified = await verifyWorkspaceFileExists(access.workspace, normalized.relPath, runAs);
    if (!verified.ok) return verified;

    const event: WorkspaceUiActionEvent = {
      id: randomUUID(),
      threadId: access.thread.id,
      userId: opts.caller.userId,
      action: "open_file",
      path: verified.relPath,
      ...(fullscreen !== undefined ? { fullscreen } : {}),
      source: opts.source ?? "api",
      ts: Date.now(),
    };
    const delivered = publishWorkspaceUiAction(event);
    return { ok: true, event, delivered };
  }

  if (action === "show_view") {
    if (!isWorkspaceUiView(body.view)) {
      return {
        ok: false,
        status: 400,
        error: `Invalid view. Must be one of: ${WORKSPACE_UI_VIEWS.join(", ")}.`,
      };
    }
    const event: WorkspaceUiActionEvent = {
      id: randomUUID(),
      threadId: access.thread.id,
      userId: opts.caller.userId,
      action: "show_view",
      view: body.view,
      ...(fullscreen !== undefined ? { fullscreen } : {}),
      source: opts.source ?? "api",
      ts: Date.now(),
    };
    const delivered = publishWorkspaceUiAction(event);
    return { ok: true, event, delivered };
  }

  if (action === "set_fullscreen") {
    if (fullscreen === undefined) {
      return {
        ok: false,
        status: 400,
        error: "set_fullscreen requires a boolean 'fullscreen' field.",
      };
    }
    let view: WorkspaceUiView | undefined;
    if (body.view !== undefined) {
      if (!isWorkspaceUiView(body.view)) {
        return {
          ok: false,
          status: 400,
          error: `Invalid view. Must be one of: ${WORKSPACE_UI_VIEWS.join(", ")}.`,
        };
      }
      view = body.view;
    }
    const event: WorkspaceUiActionEvent = {
      id: randomUUID(),
      threadId: access.thread.id,
      userId: opts.caller.userId,
      action: "set_fullscreen",
      ...(view !== undefined ? { view } : {}),
      fullscreen,
      source: opts.source ?? "api",
      ts: Date.now(),
    };
    const delivered = publishWorkspaceUiAction(event);
    return { ok: true, event, delivered };
  }

  return {
    ok: false,
    status: 400,
    error: "Invalid action. Must be 'open_file', 'show_view', or 'set_fullscreen'.",
  };
}
