/**
 * GET     — metadata for a single bundle (root path, file count, etc).
 * PATCH   — toggle visibility, change title/rootPath, replace whole bundle
 *           via multipart, swap individual files via JSON, or republish
 *           from the original source thread. Files too big for one request
 *           go through PUT files/<path> (./files/[...path]/route.ts).
 * DELETE  — drop the DB row + remove the bundle directory.
 */
import {
  deletePublishedArtifact,
  getPublishedArtifact,
  getThread,
  listArtifactsForThread,
  updatePublishedArtifact,
  type DbPublishedArtifact,
  type PublishedVisibility,
} from "@/lib/db";
import { getApiSession, type ApiSession } from "@/lib/api-auth";
import {
  isScopedArtifactPublisher,
  PUBLISH_ARTIFACTS_SCOPE,
  requireArtifactPublishSession,
  requireArtifactWriteAccess,
  resolveArtifactVisibility,
} from "@/lib/published-artifacts-auth";
import { linkAfterWrite } from "@/lib/published-links";
import {
  atomicReplaceBundle,
  bundleSize,
  deleteBundle,
  isSafeRelativePath,
  listBundleFiles,
  MAX_BUNDLE_BYTES,
  maxMediaBundleBytes,
  writeBundleFile,
} from "@/lib/published-artifacts-storage";
import { serializePublishedArtifact } from "@/lib/published-artifact-json";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ code: string }> },
) {
  const { code } = await params;
  const row = getPublishedArtifact(code);
  if (!row) return Response.json({ error: "Not found" }, { status: 404 });

  if (row.visibility === "private") {
    const session = await getApiSession(request, { scope: PUBLISH_ARTIFACTS_SCOPE });
    if (!session) {
      return Response.json({ error: "Not authenticated" }, { status: 401 });
    }
    if (isScopedArtifactPublisher(session) && row.created_by !== session.userId) {
      return Response.json({ error: "You can only access artifacts you published" }, { status: 403 });
    }
  }

  const url = new URL(request.url);
  const includeFiles = url.searchParams.get("files") === "1";
  const body: Record<string, unknown> = serializePublishedArtifact(row);
  if (includeFiles) body.files = listBundleFiles(code);
  return Response.json(body);
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ code: string }> },
) {
  const { code } = await params;
  const session = await getApiSession(request, { scope: PUBLISH_ARTIFACTS_SCOPE });
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });

  const denied = requireArtifactPublishSession(session);
  if (denied) return denied;

  const existing = getPublishedArtifact(code);
  if (!existing) return Response.json({ error: "Not found" }, { status: 404 });

  const writeDenied = requireArtifactWriteAccess(session, existing);
  if (writeDenied) return writeDenied;

  return linkAfterWrite(request, await patchBundle(request, code, session, existing), code, session.userId);
}

async function patchBundle(
  request: Request,
  code: string,
  session: ApiSession,
  existing: DbPublishedArtifact,
): Promise<Response> {
  const contentType = request.headers.get("content-type") || "";

  // ─── Multipart: replace the entire bundle ──────────────────────────
  if (contentType.startsWith("multipart/form-data")) {
    const form = await request.formData();
    const titleField = form.get("title");
    const rootPathField = form.get("rootPath") || form.get("root_path");
    const visibilityField = form.get("visibility");
    let nextVisibility: PublishedVisibility = existing.visibility;
    if (visibilityField != null && String(visibilityField) !== "") {
      const visResult = resolveArtifactVisibility(String(visibilityField));
      if ("error" in visResult) return visResult.error;
      nextVisibility = visResult.visibility;
    }

    const files: { path: string; content: Buffer }[] = [];
    let totalBytes = 0;
    for (const [key, value] of form.entries()) {
      if (!key.startsWith("file:")) continue;
      const relPath = key.slice("file:".length);
      if (!isSafeRelativePath(relPath)) {
        return Response.json({ error: `Invalid bundle path: ${relPath}` }, { status: 400 });
      }
      const buf =
        typeof value === "string"
          ? Buffer.from(value, "utf-8")
          : Buffer.from(await value.arrayBuffer());
      totalBytes += buf.length;
      files.push({ path: relPath, content: buf });
      if (totalBytes > MAX_BUNDLE_BYTES) {
        return Response.json(
          { error: `Bundle exceeds ${MAX_BUNDLE_BYTES} bytes` },
          { status: 413 },
        );
      }
    }
    if (files.length === 0) {
      return Response.json({ error: "No files in upload" }, { status: 400 });
    }

    const desiredRoot = rootPathField
      ? String(rootPathField)
      : existing.root_path;
    if (!files.some((f) => f.path === desiredRoot)) {
      return Response.json(
        { error: `Root file "${desiredRoot}" not in upload` },
        { status: 400 },
      );
    }

    const result = atomicReplaceBundle(code, files);
    const updated = updatePublishedArtifact(code, {
      title: titleField ? String(titleField) : existing.title,
      rootPath: desiredRoot,
      fileCount: result.fileCount,
      totalBytes: result.totalBytes,
      visibility: nextVisibility,
    });
    return Response.json(serializePublishedArtifact(updated!));
  }

  // ─── JSON: metadata-only edits, per-file swaps, or republish ────────
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;

  // (a) Republish from the source thread (re-snapshot every file).
  if (body.republish === true) {
    if (!existing.source_thread_id) {
      return Response.json(
        { error: "No source_thread_id on row — cannot republish" },
        { status: 400 },
      );
    }
    if (session.role !== "admin" && getThread(existing.source_thread_id)?.user_id !== session.userId) {
      return Response.json({ error: "You can only republish from your own threads" }, { status: 403 });
    }
    let nextVisibility: PublishedVisibility | undefined;
    if (body.visibility !== undefined && body.visibility !== null && body.visibility !== "") {
      const visResult = resolveArtifactVisibility(body.visibility);
      if ("error" in visResult) return visResult.error;
      nextVisibility = visResult.visibility;
    }
    const allArtifacts = listArtifactsForThread(existing.source_thread_id);
    if (allArtifacts.length === 0) {
      return Response.json(
        { error: "Source thread has no artifacts" },
        { status: 400 },
      );
    }
    const files = allArtifacts
      .filter((a) => isSafeRelativePath(a.path))
      .map((a) => ({ path: a.path, content: Buffer.from(a.content ?? "", "utf-8") }));
    const desiredRoot =
      typeof body.rootPath === "string" && files.some((f) => f.path === body.rootPath)
        ? (body.rootPath as string)
        : files.some((f) => f.path === existing.root_path)
          ? existing.root_path
          : (allArtifacts.find((a) => a.is_primary === 1)?.path ?? files[0].path);

    const result = atomicReplaceBundle(code, files);
    const updated = updatePublishedArtifact(code, {
      rootPath: desiredRoot,
      fileCount: result.fileCount,
      totalBytes: result.totalBytes,
      ...(nextVisibility ? { visibility: nextVisibility } : {}),
    });
    return Response.json(serializePublishedArtifact(updated!));
  }

  // (b) Per-file swap: { paths: { "foo.html": "new content" } }
  if (body.paths && typeof body.paths === "object") {
    let nextVisibility: PublishedVisibility | undefined;
    if (body.visibility !== undefined && body.visibility !== null && body.visibility !== "") {
      const visResult = resolveArtifactVisibility(body.visibility);
      if ("error" in visResult) return visResult.error;
      nextVisibility = visResult.visibility;
    }
    const entries = Object.entries(body.paths as Record<string, unknown>);
    for (const [p] of entries) {
      if (!isSafeRelativePath(p)) {
        return Response.json({ error: `Invalid path: ${p}` }, { status: 400 });
      }
    }
    const writes = entries.map(([p, c]) => ({
      path: p,
      content: Buffer.from(typeof c === "string" ? c : String(c ?? ""), "utf-8"),
    }));
    // Request bodies stay under MAX_BUNDLE_BYTES; the bundle as a whole may hold
    // streamed media up to the media cap.
    const swapBytes = writes.reduce((acc, w) => acc + w.content.length, 0);
    if (swapBytes > MAX_BUNDLE_BYTES) {
      return Response.json({ error: `Swap exceeds ${MAX_BUNDLE_BYTES} bytes` }, { status: 413 });
    }
    const current = listBundleFiles(code);
    const replacedBytes = current
      .filter((f) => writes.some((w) => w.path === f.path))
      .reduce((acc, f) => acc + f.size, 0);
    const bundleCap = maxMediaBundleBytes();
    if (current.reduce((acc, f) => acc + f.size, 0) - replacedBytes + swapBytes > bundleCap) {
      return Response.json(
        { error: `Bundle would exceed ${bundleCap} bytes after swap` },
        { status: 413 },
      );
    }
    for (const w of writes) writeBundleFile(code, w.path, w.content);
    const files = listBundleFiles(code);
    const totalBytes = files.reduce((acc, f) => acc + f.size, 0);
    const updated = updatePublishedArtifact(code, {
      title: typeof body.title === "string" ? body.title : undefined,
      fileCount: files.length,
      totalBytes,
      visibility: nextVisibility,
    });
    return Response.json(serializePublishedArtifact(updated!));
  }

  // (c) Metadata-only edit (title / rootPath / visibility).
  const patch: {
    title?: string;
    rootPath?: string;
    visibility?: PublishedVisibility;
  } = {};
  if (typeof body.title === "string") patch.title = body.title;
  if (typeof body.rootPath === "string") {
    // Verify the new root exists in the current bundle.
    if (!listBundleFiles(code).some((f) => f.path === body.rootPath)) {
      return Response.json(
        { error: `Root file "${body.rootPath}" not in bundle` },
        { status: 400 },
      );
    }
    patch.rootPath = body.rootPath as string;
  }
  if (body.visibility !== undefined && body.visibility !== null && body.visibility !== "") {
    const visResult = resolveArtifactVisibility(body.visibility);
    if ("error" in visResult) return visResult.error;
    patch.visibility = visResult.visibility;
  }
  if (Object.keys(patch).length === 0) {
    return Response.json(
      { error: "Provide multipart files, paths, republish, or metadata fields." },
      { status: 400 },
    );
  }
  // Refresh size if the bundle changed on disk between requests.
  const totalBytes = bundleSize(code);
  const updated = updatePublishedArtifact(code, {
    ...patch,
    totalBytes,
  });
  return Response.json(serializePublishedArtifact(updated!));
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ code: string }> },
) {
  const { code } = await params;
  const session = await getApiSession(request, { scope: PUBLISH_ARTIFACTS_SCOPE });
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });

  const denied = requireArtifactPublishSession(session);
  if (denied) return denied;

  const existing = getPublishedArtifact(code);
  if (!existing) return Response.json({ error: "Not found" }, { status: 404 });

  const writeDenied = requireArtifactWriteAccess(session, existing);
  if (writeDenied) return writeDenied;

  // Drop the DB row first so the index reflects the delete immediately,
  // then best-effort remove the directory.
  deletePublishedArtifact(code);
  const removed = deleteBundle(code);
  if (!removed) {
    console.warn(`[published-artifacts] DB row ${code} deleted but bundle dir cleanup failed`);
  }
  return Response.json({ ok: true, bundleRemoved: removed });
}
