/**
 * File management tools — readFile, listDirectory, writeFile, addIdea.
 *
 * Built per-request via createFileTools({ workspace }): in a workspace
 * session, reads/writes are realpath-jailed to the workspace root (plus the
 * manifest's read-only code_lookup paths) and relative paths resolve against
 * the root. Without a workspace, behavior is the legacy allowed-roots model.
 */
import { tool } from "ai";
import { z } from "zod";
import {
  readFile,
  readdir,
  writeFile as fsWriteFile,
  mkdir,
} from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, sep } from "node:path";
import { DATA_DIR, IDEAS_PATH, isPathAllowed } from "./helpers";
import {
  resolveWorkspacePath,
  workspaceCodeLookupPaths,
  type DbWorkspace,
} from "@/lib/workspaces";
import { writeWorkspaceDiskFile, patchWorkspaceDiskFile } from "./artifact";
import { workspaceLocalDiskBlock } from "@/lib/workspace-locality";
import { executeWorkspaceUiAction } from "@/lib/workspace-ui-actions";
import { WORKSPACE_UI_VIEWS } from "@/lib/workspace-ui-events";

type FileToolsOpts = {
  workspace?: DbWorkspace | null;
  threadId?: string | null;
  user?: { userId?: number; email: string; role: string; capabilities?: string[] } | null;
};

/** Resolve a read path. Returns the absolute path to read, or null if denied. */
function resolveReadPath(path: string, ws: DbWorkspace | null): string | null {
  if (!ws) {
    return isPathAllowed(path) ? path : null;
  }
  if (workspaceLocalDiskBlock(ws)) return null;
  if (!isAbsolute(path)) {
    try {
      return resolveWorkspacePath(ws, path);
    } catch {
      return null;
    }
  }
  // Absolute: allow inside the workspace root or any code_lookup root.
  try {
    const real = realpathSync(path);
    const roots = [ws.root_path, ...workspaceCodeLookupPaths(ws)];
    for (const root of roots) {
      let realRoot: string;
      try {
        realRoot = realpathSync(root);
      } catch {
        continue;
      }
      if (real === realRoot || real.startsWith(realRoot + sep)) return real;
    }
  } catch {
    return null;
  }
  return null;
}

export function createFileTools(opts: FileToolsOpts = {}) {
  const ws = opts.workspace ?? null;
  const blocked = ws ? workspaceLocalDiskBlock(ws) : null;
  const scopeNote = ws
    ? ` Paths are scoped to the session workspace (root: ${ws.root_path}); relative paths resolve against it.`
    : "";

  return {
    readFile: tool({
      description:
        `Read a file from the configured data workspace or other allowed roots. Use to check code, configs, notes, or project files.${scopeNote}`,
      inputSchema: z.object({
        path: z.string().describe(ws ? "File path (relative to workspace root, or absolute)" : "Absolute file path"),
        maxLines: z
          .number()
          .optional()
          .default(200)
          .describe("Max lines to return"),
      }),
      execute: async ({ path, maxLines }) => {
        const resolved = resolveReadPath(path, ws);
        if (!resolved) {
          return { error: blocked ? `${blocked.message}.` : `Path not allowed: ${path}` };
        }

        try {
          const content = await readFile(resolved, "utf8");
          const lines = content.split("\n");
          const truncated = lines.length > (maxLines || 200);
          return {
            content: lines.slice(0, maxLines || 200).join("\n"),
            lines: lines.length,
            truncated,
          };
        } catch {
          return { error: `Could not read file: ${path}` };
        }
      },
    }),

    listDirectory: tool({
      description:
        `List files and directories in a given path. Use this BEFORE readFile to discover what files exist. Returns names with trailing / for directories.${scopeNote}`,
      inputSchema: z.object({
        path: z.string().describe(ws ? "Directory path (relative to workspace root, or absolute)" : "Absolute directory path to list"),
      }),
      execute: async ({ path }) => {
        const resolved = resolveReadPath(path, ws);
        if (!resolved) {
          return { error: blocked ? `${blocked.message}.` : `Path not allowed: ${path}` };
        }

        try {
          const entries = await readdir(resolved, { withFileTypes: true });
          const items = entries
            .map((entry) => ({
              name: entry.isDirectory() ? `${entry.name}/` : entry.name,
              type: (entry.isDirectory() ? "directory" : "file") as
                | "directory"
                | "file",
            }))
            .sort((a, b) => {
              if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
              return a.name.localeCompare(b.name);
            });

          return { path, count: items.length, items };
        } catch {
          return { error: `Could not list directory: ${path}` };
        }
      },
    }),

    writeFile: tool({
      description: ws
        ? "Write content to a file inside the session workspace. Creates parent directories if needed. Use carefully."
        : "Write content to a file. Creates parent directories if needed. Use carefully.",
      inputSchema: z.object({
        path: z
          .string()
          .describe(
            ws
              ? "File path (relative to the workspace root)"
              : "File path (relative to the configured data dir or absolute)",
          ),
        content: z.string().describe("File content to write"),
      }),
      execute: async ({ path, content }, options) => {
        if (ws) {
          // Same result shape as virtual-file writes so the chat UI renders
          // the write card and updates the artifact pane live.
          return writeWorkspaceDiskFile(ws, path, content, { threadId: opts.threadId, toolCallId: options?.toolCallId });
        }

        const fullPath = path.startsWith("/") ? path : `${DATA_DIR}/${path}`;
        if (!fullPath.startsWith(DATA_DIR)) {
          return { error: `Can only write to ${DATA_DIR}.` };
        }
        try {
          const dir = dirname(fullPath);
          if (!existsSync(dir)) await mkdir(dir, { recursive: true });
          await fsWriteFile(fullPath, content, "utf-8");
          return { success: true, path: fullPath };
        } catch (err) {
          return {
            error: `Error writing file: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      },
    }),

    ...(ws ? {
      patchFile: tool({
        description:
          "Apply exact search-and-replace edits to an existing workspace file. Prefer this over writeFile for small and medium edits.",
        inputSchema: z.object({
          path: z.string().describe("Path of the existing file, relative to the workspace root"),
          operations: z.array(z.object({
            type: z.literal("replace"),
            search: z.string().describe("Exact text to find"),
            replace: z.string().describe("Replacement text (empty string = delete the matched text)"),
          })).describe("Ordered list of search-and-replace operations to apply sequentially"),
        }),
        execute: async ({ path, operations }, options) =>
          patchWorkspaceDiskFile(ws, path, operations, { threadId: opts.threadId, toolCallId: options?.toolCallId }),
      }),
      show_in_workspace: tool({
        description:
          "Open a workspace file, switch the 3rd-column workspace panel view (files, artifacts, changed, decisions, browser), or enter/exit full-screen mode in the user's browser for this chat.",
        inputSchema: z.object({
          action: z
            .enum(["open_file", "show_view", "set_fullscreen"])
            .describe("Whether to open a file, switch to a workspace panel view, or enter/exit full-screen mode"),
          path: z
            .string()
            .max(512)
            .optional()
            .describe("Workspace-relative (or in-workspace absolute) file path when action is 'open_file'"),
          view: z
            .enum(WORKSPACE_UI_VIEWS)
            .optional()
            .describe("Panel view to show when action is 'show_view' (required) or 'set_fullscreen' (optional target panel)"),
          fullscreen: z
            .boolean()
            .optional()
            .describe("Set true to enter full-screen mode or false to exit full-screen mode (required for 'set_fullscreen'; optional with 'open_file' or 'show_view')"),
        }),
        execute: async ({ action, path, view, fullscreen }) => {
          if (!opts.threadId) {
            return { ok: false, error: "No active chat thread for workspace UI action." };
          }
          if (typeof opts.user?.userId !== "number") {
            return { ok: false, error: "User authentication context is required." };
          }
          const result = await executeWorkspaceUiAction({
            threadId: opts.threadId,
            caller: { userId: opts.user.userId, isAdmin: opts.user.role === "admin" },
            input: { action, path, view, ...(fullscreen !== undefined ? { fullscreen } : {}) },
            source: "chat",
          });
          if (!result.ok) {
            return { ok: false, error: result.error };
          }
          return {
            ok: true,
            id: result.event.id,
            action: result.event.action,
            ...(result.event.path ? { path: result.event.path } : {}),
            ...(result.event.view ? { view: result.event.view } : {}),
            ...(typeof result.event.fullscreen === "boolean" ? { fullscreen: result.event.fullscreen } : {}),
            delivered: result.delivered,
          };
        },
      }),
    } : {}),

    addIdea: tool({
      description:
        "Add an idea to IDEAS.md. Use when the user shares something worth tracking. Do NOT use readFile + writeFile to update IDEAS.md — use this tool instead.",
      inputSchema: z.object({
        author: z
          .string()
          .describe('Who suggested it (e.g., "user", "agent")'),
        title: z
          .string()
          .describe("Short bold title for the idea (3-8 words)"),
        description: z
          .string()
          .describe("1-2 sentence description of the idea"),
      }),
      execute: async ({ author, title, description }) => {
        const ideasPath = IDEAS_PATH;
        try {
          let content;
          try {
            content = await readFile(ideasPath, "utf-8");
          } catch {
            content = "# Ideas\n\nRaw ideas go here. Label with `[Author]` and a 1-2 sentence description.\n\n## Current Ideas\n";
          }
          const entry = `- [${author}] **${title}** — ${description}`;
          const updated = content.trimEnd() + "\n" + entry + "\n";
          await fsWriteFile(ideasPath, updated, "utf-8");
          return { success: true, entry: `[${author}] **${title}**` };
        } catch (err) {
          return {
            error: `Error adding idea: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      },
    }),
  };
}

export const fileTools = createFileTools();
