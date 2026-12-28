/**
 * Artifact tool — allows agents to create/update files in the artifact pane.
 * Supports multiple files per chat with virtual filesystem paths.
 */
import { tool } from "ai";
import { z } from "zod";
import { readFileSync } from "node:fs";
import {
  getArtifactByPath,
  listArtifactsForThread,
  listAttachmentsForThread,
  upsertArtifactByPath,
} from "@/lib/db";
import type { ArtifactRenderMode } from "@/lib/artifacts";
import {
  readWorkspaceFile,
  writeWorkspaceFile,
  touchWorkspace,
  type DbWorkspace,
} from "@/lib/workspaces";
import { WorkspaceNotLocalError } from "@/lib/workspace-locality";

type ArtifactToolContext = {
  threadId?: string | null;
  workspace?: DbWorkspace | null;
};

type PatchOperation = { type: "replace"; search: string; replace: string };

function detectContentType(path: string, contentType?: string | null): string {
  if (contentType) return contentType;
  const ext = path.split(".").pop()?.toLowerCase();
  if (ext === "html" || ext === "htm") return "html";
  if (ext === "md" || ext === "markdown" || ext === "mdx") return "markdown";
  return "code";
}

function detectRenderMode(path: string, contentType?: string | null, renderMode?: ArtifactRenderMode): ArtifactRenderMode | undefined {
  if (renderMode) return renderMode;
  const type = detectContentType(path, contentType);
  if (type === "html") return "html";
  if (type === "code") return "plain-text";
  return "markdown";
}

function titleFromPath(path: string): string {
  const name = path.split("/").filter(Boolean).pop() || "document.md";
  return name.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ");
}

function listVirtualDirectory(threadId: string, dirPath = "") {
  const prefix = dirPath.replace(/^\/+|\/+$/g, "");
  const seen = new Map<string, { name: string; type: "directory" | "file"; size: number | null }>();
  const addPath = (fullPath: string, size: number | null) => {
    const normalized = fullPath.replace(/^\/+/, "");
    if (prefix && normalized !== prefix && !normalized.startsWith(`${prefix}/`)) return;
    const rest = prefix ? normalized.slice(prefix.length).replace(/^\/+/, "") : normalized;
    if (!rest) return;
    const [name, ...tail] = rest.split("/");
    seen.set(name, { name: tail.length ? `${name}/` : name, type: tail.length ? "directory" : "file", size: tail.length ? null : size });
  };
  for (const artifact of listArtifactsForThread(threadId)) {
    addPath(artifact.path, Buffer.byteLength(artifact.content || "", "utf8"));
  }
  for (const attachment of listAttachmentsForThread(threadId)) {
    addPath(`attachments/${attachment.original_name}`, attachment.size);
  }
  return Array.from(seen.values()).sort((a, b) => {
    if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function readVirtualFile(threadId: string, path: string) {
  const normalized = path.replace(/^\/+/, "");
  if (normalized.startsWith("attachments/")) {
    const wanted = normalized.slice("attachments/".length);
    const attachment = listAttachmentsForThread(threadId).find((a) => a.original_name === wanted || a.id === wanted);
    if (!attachment) return { error: `File not found: ${path}` };
    const isText =
      attachment.mime_type.startsWith("text/") ||
      ["application/json", "application/xml"].includes(attachment.mime_type);
    if (!isText) {
      return {
        path: normalized,
        attachmentId: attachment.id,
        mimeType: attachment.mime_type,
        size: attachment.size,
        url: `/api/attachments/${attachment.id}`,
        note: "Binary attachment; use the URL for display or vision context.",
      };
    }
    try {
      return {
        path: normalized,
        content: readFileSync(attachment.storage_path, "utf-8"),
        mimeType: attachment.mime_type,
      };
    } catch {
      return { error: `Could not read attachment: ${path}` };
    }
  }
  const artifact = getArtifactByPath(threadId, normalized);
  if (!artifact) return { error: `File not found: ${path}` };
  return {
    path: artifact.path,
    title: artifact.title,
    content: artifact.content || "",
    contentType: artifact.content_type || "markdown",
    renderMode: artifact.render_mode || undefined,
    versions: JSON.parse(artifact.versions || "[]"),
  };
}

function writeVirtualFile(
  threadId: string,
  path: string,
  content: string,
  opts: { title?: string; contentType?: string; renderMode?: ArtifactRenderMode } = {},
) {
  const fullPath = path.replace(/^\/+/, "") || "document.md";
  if (fullPath.startsWith("attachments/")) {
    return { error: "attachments/ files are read-only uploads. Create a new workspace file instead." };
  }
  const timestamp = new Date().toISOString();
  const existing = getArtifactByPath(threadId, fullPath);
  let versions: Array<Record<string, unknown>>;
  if (existing) {
    const existingVersions = JSON.parse(existing.versions || "[]");
    versions = Array.isArray(existingVersions) ? existingVersions : [];
    const agentCount = versions.filter((v) => v?.source !== "user").length;
    versions = [...versions, { content, createdAt: timestamp, label: `v${agentCount + 1}`, source: "agent" }];
  } else {
    versions = [{ content, createdAt: timestamp, label: "v1", source: "agent" }];
  }
  const contentType = detectContentType(fullPath, opts.contentType);
  const artifact = upsertArtifactByPath(threadId, fullPath, {
    title: opts.title || existing?.title || titleFromPath(fullPath),
    content,
    contentType,
    renderMode: detectRenderMode(fullPath, contentType, opts.renderMode),
    versions,
  });
  return {
    action: "file_write",
    path: artifact.path,
    title: artifact.title,
    content: artifact.content,
    contentType: artifact.content_type || "markdown",
    renderMode: (artifact.render_mode as ArtifactRenderMode | null) || undefined,
    artifactId: artifact.id,
    timestamp,
  };
}

function patchVirtualFile(threadId: string, path: string, operations: PatchOperation[]) {
  const existing = getArtifactByPath(threadId, path.replace(/^\/+/, ""));
  const timestamp = new Date().toISOString();
  if (!existing) {
    return {
      action: "file_patch",
      path,
      operations,
      appliedOperations: 0,
      skippedOperations: operations.length,
      skippedSearches: operations.map((op) => op.search).slice(0, 5),
      contentChanged: false,
      error: `File not found: ${path}`,
      timestamp,
    };
  }
  const oldContent = existing.content || "";
  let nextContent = oldContent;
  let appliedOperations = 0;
  const skippedSearches: string[] = [];
  for (const op of operations) {
    if (nextContent.includes(op.search)) {
      nextContent = nextContent.replace(op.search, op.replace);
      appliedOperations++;
    } else {
      skippedSearches.push(op.search);
    }
  }
  const contentChanged = nextContent !== oldContent;
  if (!contentChanged) {
    return {
      action: "file_patch",
      path,
      title: existing.title,
      content: oldContent,
      operations,
      appliedOperations,
      skippedOperations: skippedSearches.length,
      skippedSearches: skippedSearches.slice(0, 5),
      contentChanged,
      artifactId: existing.id,
      timestamp,
    };
  }
  const result = writeVirtualFile(threadId, existing.path, nextContent, {
    title: existing.title || existing.path,
    contentType: existing.content_type,
    renderMode: (existing.render_mode as ArtifactRenderMode | null) || undefined,
  });
  return {
    ...result,
    action: "file_patch",
    operations,
    appliedOperations,
    skippedOperations: skippedSearches.length,
    skippedSearches: skippedSearches.slice(0, 5),
    contentChanged,
  };
}

type WorkspaceWriteMeta = { threadId?: string | null; toolCallId?: string | null };

/**
 * Disk-workspace equivalents of the virtual-file helpers. Same result shapes
 * (action/path/title/content/contentType/renderMode/timestamp) so the chat UI
 * treats disk and DB writes identically. Used by updateArtifact/patchArtifact
 * in workspace sessions and by the files toolset's writeFile/patchFile.
 */
export function writeWorkspaceDiskFile(
  ws: DbWorkspace,
  path: string,
  content: string,
  opts: { title?: string; contentType?: string; renderMode?: ArtifactRenderMode } & WorkspaceWriteMeta = {},
) {
  const relPath = (path || "document.md").replace(/^\/+/, "");
  const timestamp = new Date().toISOString();
  try {
    writeWorkspaceFile(ws, relPath, content, { source: "agent", threadId: opts.threadId, toolCallId: opts.toolCallId });
    touchWorkspace(ws.id);
  } catch (err) {
    return { error: `Error writing file: ${err instanceof Error ? err.message : String(err)}` };
  }
  const contentType = detectContentType(relPath, opts.contentType);
  return {
    action: "file_write",
    path: relPath,
    title: opts.title || titleFromPath(relPath),
    content,
    contentType,
    renderMode: detectRenderMode(relPath, contentType, opts.renderMode),
    timestamp,
  };
}

export function patchWorkspaceDiskFile(ws: DbWorkspace, path: string, operations: PatchOperation[], meta: WorkspaceWriteMeta = {}) {
  const relPath = (path || "").replace(/^\/+/, "");
  const timestamp = new Date().toISOString();
  let oldContent: string;
  try {
    const read = readWorkspaceFile(ws, relPath);
    if (read.truncated) {
      return { action: "file_patch", path: relPath, operations, appliedOperations: 0, skippedOperations: operations.length, skippedSearches: [], contentChanged: false, error: `File too large to patch: ${relPath}`, timestamp };
    }
    oldContent = read.content;
  } catch (err) {
    const error = err instanceof WorkspaceNotLocalError ? `${err.message}.` : `File not found: ${relPath}`;
    return { action: "file_patch", path: relPath, operations, appliedOperations: 0, skippedOperations: operations.length, skippedSearches: operations.map((op) => op.search).slice(0, 5), contentChanged: false, error, timestamp };
  }
  let nextContent = oldContent;
  let appliedOperations = 0;
  const skippedSearches: string[] = [];
  for (const op of operations) {
    if (op.type !== "replace") continue;
    if (nextContent.includes(op.search)) {
      nextContent = nextContent.replace(op.search, op.replace);
      appliedOperations++;
    } else {
      skippedSearches.push(op.search);
    }
  }
  const contentChanged = nextContent !== oldContent;
  if (contentChanged) {
    const written = writeWorkspaceDiskFile(ws, relPath, nextContent, meta);
    if ("error" in written && written.error) return { ...written, action: "file_patch", operations, appliedOperations, skippedOperations: skippedSearches.length, contentChanged: false, timestamp };
  }
  const contentType = detectContentType(relPath);
  return {
    action: "file_patch",
    path: relPath,
    title: titleFromPath(relPath),
    content: nextContent,
    contentType,
    renderMode: detectRenderMode(relPath, contentType),
    operations,
    appliedOperations,
    skippedOperations: skippedSearches.length,
    skippedSearches: skippedSearches.slice(0, 5),
    contentChanged,
    timestamp,
  };
}

export function createArtifactTools(ctx: ArtifactToolContext = {}) {
  const virtualWorkspaceTools = !ctx.workspace && ctx.threadId ? {
    listDirectory: tool({
      description:
        "List files and folders in the current chat workspace. The default workspace is virtual and DB-backed; attachments appear under attachments/.",
      inputSchema: z.object({
        path: z.string().optional().default("").describe("Directory path relative to the workspace root"),
      }),
      execute: async ({ path }) => ({
        path: path || "",
        count: listVirtualDirectory(ctx.threadId!, path || "").length,
        items: listVirtualDirectory(ctx.threadId!, path || ""),
      }),
    }),
    readFile: tool({
      description:
        "Read a file from the current chat workspace. Use this for existing workspace files and text attachments.",
      inputSchema: z.object({
        path: z.string().describe("File path relative to the workspace root"),
      }),
      execute: async ({ path }) => readVirtualFile(ctx.threadId!, path),
    }),
    writeFile: tool({
      description:
        "Create or fully rewrite a file in the current chat workspace. Always provide the complete file content.",
      inputSchema: z.object({
        path: z.string().describe("File path relative to the workspace root, e.g. blog-post.md or social/linkedin.md"),
        content: z.string().describe("Complete file content"),
        title: z.string().optional().describe("Optional display title"),
        contentType: z.string().optional().describe("Optional content type: markdown, code, html"),
        renderMode: z.enum(["markdown", "html", "plain-text"]).optional(),
      }),
      execute: async ({ path, content, title, contentType, renderMode }) =>
        writeVirtualFile(ctx.threadId!, path, content, { title, contentType, renderMode }),
    }),
    editFile: tool({
      description:
        "Fully replace a workspace file with updated complete content. Alias for writeFile; use patchFile for surgical edits.",
      inputSchema: z.object({
        path: z.string().describe("File path relative to the workspace root"),
        content: z.string().describe("Complete updated file content"),
        title: z.string().optional(),
        contentType: z.string().optional(),
        renderMode: z.enum(["markdown", "html", "plain-text"]).optional(),
      }),
      execute: async ({ path, content, title, contentType, renderMode }) =>
        writeVirtualFile(ctx.threadId!, path, content, { title, contentType, renderMode }),
    }),
    patchFile: tool({
      description:
        "Apply exact search-and-replace edits to an existing workspace file. Prefer this for small and medium edits.",
      inputSchema: z.object({
        path: z.string().describe("Path of the existing workspace file"),
        operations: z.array(z.object({
          type: z.literal("replace"),
          search: z.string().describe("Exact text to find"),
          replace: z.string().describe("Replacement text"),
        })),
      }),
      execute: async ({ path, operations }) => patchVirtualFile(ctx.threadId!, path, operations),
    }),
  } : {};

  return {
    ...virtualWorkspaceTools,
    updateArtifact: tool({
    description:
      "Create or update a file in the artifact pane. " +
      "To UPDATE the file the user is currently viewing: use the SAME path as the file marked 'IN VIEW' in the Artifact Pane context. " +
      "To CREATE a new file (e.g. social post, slides, supporting doc): use a NEW descriptive path. " +
      "If the path matches an existing file, it will be versioned. Otherwise a new file is created. " +
      "Always provide the COMPLETE file content.",
    inputSchema: z.object({
      path: z
        .string()
        .describe(
          "Virtual file path relative to Files root, e.g. 'blog-post.md', 'components/Header.tsx', 'Slides/intro.md'"
        ),
      title: z
        .string()
        .describe("Display title for the file (e.g., 'Pricing Page Blog Post')"),
      content: z
        .string()
        .describe(
          "Full content of the file. Include all sections, headings, and body text. Must be the COMPLETE content."
        ),
      contentType: z
        .string()
        .optional()
        .describe(
          "Content type: 'markdown' (default), 'code', 'html'"
        ),
      renderMode: z
        .enum(["markdown", "html", "plain-text"])
        .optional()
        .describe(
          "Preview mode: 'markdown' (default), 'html', or 'plain-text'"
        ),
    }),
    execute: async ({ path, title, content, contentType, renderMode }, options) => {
      // Disk workspace session: updateArtifact IS a workspace file write.
      if (ctx.workspace) {
        const result = writeWorkspaceDiskFile(ctx.workspace, path, content, {
          title, contentType, renderMode, threadId: ctx.threadId, toolCallId: options?.toolCallId,
        });
        return "error" in result && result.error ? result : { ...result, action: "artifact_update" };
      }
      const timestamp = new Date().toISOString();
      if (ctx.threadId) {
        const fullPath = path || "document.md";
        const existing = getArtifactByPath(ctx.threadId, fullPath);
        let versions: Array<Record<string, unknown>>;
        if (existing) {
          const existingVersions = JSON.parse(existing.versions || "[]");
          versions = Array.isArray(existingVersions) ? existingVersions : [];
          const agentCount = versions.filter((v) => v?.source !== "user").length;
          versions = [
            ...versions,
            {
              content,
              createdAt: timestamp,
              label: `v${agentCount + 1}`,
              source: "agent",
            },
          ];
        } else {
          versions = [
            {
              content,
              createdAt: timestamp,
              label: "v1",
              source: "agent",
            },
          ];
        }
        const artifact = upsertArtifactByPath(ctx.threadId, fullPath, {
          title,
          content,
          contentType: contentType || "markdown",
          renderMode,
          versions,
        });
        return {
          action: "artifact_update",
          path: artifact.path,
          title: artifact.title,
          content: artifact.content,
          contentType: artifact.content_type || "markdown",
          renderMode: (artifact.render_mode as ArtifactRenderMode | null) || undefined,
          artifactId: artifact.id,
          timestamp,
        };
      }

      return {
        action: "artifact_update",
        path: path || "document.md",
        title,
        content,
        contentType: contentType || "markdown",
        renderMode: renderMode || undefined,
        timestamp,
      };
    },
    }),

    patchArtifact: tool({
    description:
      "Apply surgical edits to an existing artifact file without rewriting the whole thing. " +
      "Preferred over updateArtifact for small to medium edits (typo fixes, paragraph changes, section updates). " +
      "Use updateArtifact only for complete rewrites or new files. " +
      "Each operation finds exact `search` text in the current content and replaces it with `replace`. " +
      "Operations are applied sequentially — each one works on the result of the previous. " +
      "If `search` text is not found, that operation is skipped.",
    inputSchema: z.object({
      path: z
        .string()
        .describe(
          "Path of the existing artifact to patch (must match an existing file path)"
        ),
      operations: z.array(
        z.object({
          type: z
            .literal("replace")
            .describe(
              "Operation type — currently only 'replace' is supported"
            ),
          search: z
            .string()
            .describe("Exact text to find in the current content"),
          replace: z
            .string()
            .describe(
              "Text to replace it with (empty string = delete the matched text)"
            ),
        })
      ).describe(
        "Ordered list of search-and-replace operations to apply sequentially"
      ),
    }),
    execute: async ({ path, operations }, options) => {
      // Disk workspace session: patchArtifact IS a workspace file patch.
      if (ctx.workspace) {
        const result = patchWorkspaceDiskFile(ctx.workspace, path, operations as PatchOperation[], {
          threadId: ctx.threadId, toolCallId: options?.toolCallId,
        });
        return "error" in result && result.error ? result : { ...result, action: "artifact_patch" };
      }
      if (ctx.threadId) {
        const existing = getArtifactByPath(ctx.threadId, path);
        const timestamp = new Date().toISOString();

        if (!existing) {
          return {
            action: "artifact_patch",
            path,
            operations,
            appliedOperations: 0,
            skippedOperations: operations.length,
            skippedSearches: operations.map((op) => op.search).slice(0, 5),
            contentChanged: false,
            error: `Artifact not found: ${path}`,
            timestamp,
          };
        }

        const oldContent = existing.content || "";
        let nextContent = oldContent;
        let appliedOperations = 0;
        const skippedSearches: string[] = [];

        for (const op of operations) {
          if (op.type !== "replace") continue;
          if (nextContent.includes(op.search)) {
            nextContent = nextContent.replace(op.search, op.replace);
            appliedOperations++;
          } else {
            skippedSearches.push(op.search);
          }
        }

        const contentChanged = nextContent !== oldContent;
        let versions = JSON.parse(existing.versions || "[]") as Array<Record<string, unknown>>;
        if (!Array.isArray(versions)) versions = [];

        let artifactId = existing.id;
        if (contentChanged) {
          const agentCount = versions.filter((v) => v?.source !== "user").length;
          const nextVersions = [
            ...versions,
            {
              content: nextContent,
              createdAt: timestamp,
              label: `v${agentCount + 1}`,
              source: "agent",
            },
          ];
          const updated = upsertArtifactByPath(ctx.threadId, path, {
            title: existing.title || path,
            content: nextContent,
            contentType: existing.content_type,
            renderMode: (existing.render_mode as ArtifactRenderMode | null) || undefined,
            versions: nextVersions,
            skillId: existing.skill_id || undefined,
          });
          artifactId = updated.id;
        }

        return {
          action: "artifact_patch",
          path,
          title: existing.title,
          content: contentChanged ? nextContent : oldContent,
          contentType: existing.content_type || "markdown",
          renderMode: (existing.render_mode as ArtifactRenderMode | null) || undefined,
          operations,
          appliedOperations,
          skippedOperations: skippedSearches.length,
          skippedSearches: skippedSearches.slice(0, 5),
          contentChanged,
          artifactId,
          timestamp,
        };
      }

      // Fallback for contexts without a live thread (legacy behavior).
      return {
        action: "artifact_patch",
        path,
        operations,
        timestamp: new Date().toISOString(),
      };
    },
    }),
  };
}
