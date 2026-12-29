/**
 * POST  — create a bundle. Accepts multipart/form-data (file:<path> entries
 *         + title/visibility/rootPath fields), or JSON pulling files from a
 *         thread, or legacy JSON { content, title } for a single-file bundle.
 * GET   — list bundles (metadata only, no file inventory);
 *         ?sourceArtifactId=<id> returns just the bundle published from that artifact.
 */
import {
  createPublishedArtifact,
  getArtifact,
  getThread,
  listArtifactsForThread,
  listPublishedArtifacts,
  getPublishedArtifactBySource,
  updatePublishedArtifact,
  type PublishedVisibility,
} from "@/lib/db";
import { getApiSession, type ApiSession } from "@/lib/api-auth";
import {
  isScopedArtifactPublisher,
  PUBLISH_ARTIFACTS_SCOPE,
  requireArtifactPublishSession,
  resolveArtifactVisibility,
} from "@/lib/published-artifacts-auth";
import {
  atomicReplaceBundle,
  isSafeRelativePath,
  MAX_BUNDLE_BYTES,
} from "@/lib/published-artifacts-storage";
import { serializePublishedArtifact } from "@/lib/published-artifact-json";
import { sanitizeArtifact } from "@/lib/artifact-sanitize";
import { autoLinkFromRequest } from "@/lib/published-links";

export async function GET(request: Request) {
  const session = await getApiSession(request, { scope: PUBLISH_ARTIFACTS_SCOPE });
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });

  const scoped = isScopedArtifactPublisher(session);
  const url = new URL(request.url);
  const sourceArtifactId = url.searchParams.get("sourceArtifactId");
  if (sourceArtifactId) {
    const row = getPublishedArtifactBySource(sourceArtifactId);
    if (scoped && row && row.created_by !== session.userId) {
      return Response.json([]);
    }
    return Response.json(row ? [serializePublishedArtifact(row)] : []);
  }
  const q = url.searchParams.get("q") ?? undefined;
  const visibilityParam = url.searchParams.get("visibility");
  const limit = url.searchParams.get("limit")
    ? Number(url.searchParams.get("limit"))
    : undefined;
  const offset = url.searchParams.get("offset")
    ? Number(url.searchParams.get("offset"))
    : undefined;

  const visibility: PublishedVisibility | "all" | undefined =
    visibilityParam === "public" ||
    visibilityParam === "private" ||
    visibilityParam === "all"
      ? visibilityParam
      : undefined;

  const rows = listPublishedArtifacts({
    q,
    visibility,
    limit,
    offset,
    ...(scoped ? { createdBy: session.userId } : {}),
  });
  return Response.json(rows.map(serializePublishedArtifact));
}

type FileInput = { path: string; content: Buffer | string };

export async function POST(request: Request) {
  const session = await getApiSession(request, { scope: PUBLISH_ARTIFACTS_SCOPE });
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });

  const denied = requireArtifactPublishSession(session);
  if (denied) return denied;

  const res = await createBundle(request, session);
  if (res.ok) {
    const row = await res.clone().json().catch(() => null) as { shortCode?: string; sourceThreadId?: string | null } | null;
    if (row?.shortCode) autoLinkFromRequest(request, session.userId, row.shortCode, row.sourceThreadId ?? null);
  }
  return res;
}

async function createBundle(request: Request, session: ApiSession): Promise<Response> {

  const userId = session.userId;
  const contentType = request.headers.get("content-type") || "";

  // ─── Multipart upload (CLI publishing a directory) ──────────────────
  if (contentType.startsWith("multipart/form-data")) {
    const form = await request.formData();
    const title = String(form.get("title") || "Untitled");
    const rootPath = String(form.get("rootPath") || form.get("root_path") || "index.html");
    const visResult = resolveArtifactVisibility(form.get("visibility"));
    if ("error" in visResult) return visResult.error;
    const visibility = visResult.visibility;
    const sourceArtifactIdField = form.get("sourceArtifactId");
    const sourceThreadIdField = form.get("sourceThreadId");
    const sourceArtifactId =
      typeof sourceArtifactIdField === "string" && sourceArtifactIdField
        ? sourceArtifactIdField
        : null;
    const sourceThreadId =
      typeof sourceThreadIdField === "string" && sourceThreadIdField
        ? sourceThreadIdField
        : null;

    if (session.role !== "admin") {
      if (sourceThreadId && getThread(sourceThreadId)?.user_id !== userId) {
        return Response.json({ error: "You can only publish from your own threads" }, { status: 403 });
      }
      if (sourceArtifactId) {
        const a = getArtifact(sourceArtifactId);
        if (!a || getThread(a.thread_id)?.user_id !== userId) {
          return Response.json({ error: "You can only publish your own artifacts" }, { status: 403 });
        }
      }
    }

    const files: FileInput[] = [];
    let totalBytes = 0;
    for (const [key, value] of form.entries()) {
      if (!key.startsWith("file:")) continue;
      const relPath = key.slice("file:".length);
      if (!isSafeRelativePath(relPath)) {
        return Response.json(
          { error: `Invalid bundle path: ${relPath}` },
          { status: 400 },
        );
      }
      if (typeof value === "string") {
        const buf = Buffer.from(value, "utf-8");
        totalBytes += buf.length;
        files.push({ path: relPath, content: buf });
      } else {
        const ab = await value.arrayBuffer();
        const buf = Buffer.from(ab);
        totalBytes += buf.length;
        files.push({ path: relPath, content: buf });
      }
      if (totalBytes > MAX_BUNDLE_BYTES) {
        return Response.json(
          { error: `Bundle exceeds ${MAX_BUNDLE_BYTES} bytes (${(MAX_BUNDLE_BYTES / 1024 / 1024) | 0} MB)` },
          { status: 413 },
        );
      }
    }
    if (files.length === 0) {
      return Response.json({ error: "No files provided" }, { status: 400 });
    }
    if (!files.some((f) => f.path === rootPath)) {
      return Response.json(
        { error: `Root file "${rootPath}" not in upload` },
        { status: 400 },
      );
    }
    return await persistNewBundle({
      title,
      rootPath,
      visibility,
      sourceArtifactId,
      sourceThreadId,
      files,
      createdBy: userId,
    });
  }

  // ─── JSON payloads ──────────────────────────────────────────────────
  const body = await request.json().catch(() => ({} as Record<string, unknown>));
  const title = body.title as string | undefined;
  const visResult = resolveArtifactVisibility(body.visibility);
  if ("error" in visResult) return visResult.error;
  const visibility = visResult.visibility;
  const rootPathInput = (body.rootPath as string | undefined) ?? "index.html";

  // (a) JSON: bundle from a thread (sourceThreadId + optional paths)
  if (body.sourceThreadId && typeof body.sourceThreadId === "string") {
    const threadId = body.sourceThreadId;
    if (session.role !== "admin" && getThread(threadId)?.user_id !== userId) {
      return Response.json({ error: "You can only publish from your own threads" }, { status: 403 });
    }
    const allArtifacts = listArtifactsForThread(threadId);
    if (allArtifacts.length === 0) {
      return Response.json(
        { error: "Thread has no artifacts to publish" },
        { status: 400 },
      );
    }
    // Optionally filter by explicit paths.
    const requestedPaths = Array.isArray(body.paths)
      ? (body.paths as unknown[]).filter((p): p is string => typeof p === "string")
      : null;
    const selected = requestedPaths
      ? allArtifacts.filter((a) => requestedPaths.includes(a.path))
      : allArtifacts;
    if (selected.length === 0) {
      return Response.json(
        { error: "None of the requested paths exist in the thread" },
        { status: 400 },
      );
    }

    let totalBytes = 0;
    const files: FileInput[] = [];
    for (const a of selected) {
      if (!isSafeRelativePath(a.path)) {
        return Response.json(
          { error: `Invalid artifact path: ${a.path}` },
          { status: 400 },
        );
      }
      const content = sanitizeArtifact(a.content ?? "", a.path, a.content_type);
      const buf = Buffer.from(content, "utf-8");
      totalBytes += buf.length;
      files.push({ path: a.path, content: buf });
    }
    if (totalBytes > MAX_BUNDLE_BYTES) {
      return Response.json(
        { error: `Bundle exceeds ${MAX_BUNDLE_BYTES} bytes` },
        { status: 413 },
      );
    }

    // Resolve root: explicit > primary artifact > first selected.
    const primary = selected.find((a) => a.is_primary === 1);
    const rootPath = files.some((f) => f.path === rootPathInput)
      ? rootPathInput
      : primary
        ? primary.path
        : files[0].path;

    // De-dupe by source artifact when there's a single-file bundle.
    if (selected.length === 1) {
      const existing = getPublishedArtifactBySource(selected[0].id);
      if (existing) {
        if (session.role !== "admin" && existing.created_by !== userId) {
          return Response.json(
            { error: "This artifact was already published by another user" },
            { status: 409 },
          );
        }
        return Response.json(serializePublishedArtifact(existing), { status: 200 });
      }
    }

    return await persistNewBundle({
      title: title || selected[0].title || rootPath,
      rootPath,
      visibility,
      sourceArtifactId: selected.length === 1 ? selected[0].id : null,
      sourceThreadId: threadId,
      files,
      createdBy: userId,
    });
  }

  // (b) JSON: single source artifact id (legacy single-file shape)
  if (body.sourceArtifactId && typeof body.sourceArtifactId === "string") {
    const a = getArtifact(body.sourceArtifactId);
    if (!a) return Response.json({ error: "Source artifact not found" }, { status: 404 });
    if (session.role !== "admin" && getThread(a.thread_id)?.user_id !== userId) {
      return Response.json({ error: "You can only publish your own artifacts" }, { status: 403 });
    }
    const existing = getPublishedArtifactBySource(a.id);
    if (existing) {
      if (session.role !== "admin" && existing.created_by !== userId) {
        return Response.json(
          { error: "This artifact was already published by another user" },
          { status: 409 },
        );
      }
      return Response.json(serializePublishedArtifact(existing), { status: 200 });
    }
    const sanitized = sanitizeArtifact(a.content ?? "", a.path, a.content_type);
    return await persistNewBundle({
      title: title || a.title || a.path,
      rootPath: a.path && isSafeRelativePath(a.path) ? a.path : "index.html",
      visibility,
      sourceArtifactId: a.id,
      sourceThreadId: a.thread_id,
      files: [
        {
          path: a.path && isSafeRelativePath(a.path) ? a.path : "index.html",
          content: Buffer.from(sanitized, "utf-8"),
        },
      ],
      createdBy: userId,
    });
  }

  // (c) JSON: raw single-file content (legacy CLI publish --file)
  if (typeof body.content === "string") {
    const content = body.content;
    const buf = Buffer.from(content, "utf-8");
    if (buf.length > MAX_BUNDLE_BYTES) {
      return Response.json({ error: `Bundle exceeds ${MAX_BUNDLE_BYTES} bytes` }, { status: 413 });
    }
    const rootPath = isSafeRelativePath(rootPathInput) ? rootPathInput : "index.html";
    return await persistNewBundle({
      title: title || "Untitled",
      rootPath,
      visibility,
      sourceArtifactId: null,
      sourceThreadId: null,
      files: [{ path: rootPath, content: buf }],
      createdBy: userId,
    });
  }

  return Response.json(
    { error: "Provide multipart files, sourceThreadId, sourceArtifactId, or content." },
    { status: 400 },
  );
}

async function persistNewBundle(input: {
  title: string;
  rootPath: string;
  visibility: PublishedVisibility;
  sourceArtifactId: string | null;
  sourceThreadId: string | null;
  files: FileInput[];
  createdBy: number;
}): Promise<Response> {
  // Insert row first to claim a short_code, then write files. If file
  // writes fail, roll back the row.
  const row = createPublishedArtifact({
    title: input.title,
    rootPath: input.rootPath,
    fileCount: 0,
    totalBytes: 0,
    visibility: input.visibility,
    sourceArtifactId: input.sourceArtifactId,
    sourceThreadId: input.sourceThreadId,
    createdBy: input.createdBy,
  });
  try {
    const result = atomicReplaceBundle(row.short_code, input.files);
    const updated = updatePublishedArtifact(row.short_code, {
      fileCount: result.fileCount,
      totalBytes: result.totalBytes,
    });
    return Response.json(serializePublishedArtifact(updated!), { status: 201 });
  } catch (err) {
    // Roll back the DB row so the index doesn't show a phantom bundle.
    const { deletePublishedArtifact } = await import("@/lib/db");
    deletePublishedArtifact(row.short_code);
    return Response.json(
      { error: `Failed to persist bundle: ${(err as Error).message}` },
      { status: 500 },
    );
  }
}
