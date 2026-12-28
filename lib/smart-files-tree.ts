/**
 * Pure smart-files tree helpers (zero Node imports — shared by server & client).
 */

export type SmartFileStatus = "added" | "modified" | "deleted" | "read";

export type SmartFileItem = {
  path: string;
  status: SmartFileStatus;
  at: number;
};

export type SmartPublishedItem = {
  shortCode: string;
  url: string;
  title: string;
  rootPath: string;
  fileCount: number;
  visibility: "public" | "private";
  updatedAt: string;
  source: "linked" | "mentioned";
};

export type SmartFilesPayload = {
  edited: SmartFileItem[];
  referenced: SmartFileItem[];
  published: SmartPublishedItem[];
  runAs: boolean;
};

export type SmartTreeNode = {
  name: string;
  path: string;
  type: "directory" | "file";
  status?: SmartFileStatus;
  at: number;
  hasEdit: boolean;
  children: SmartTreeNode[];
};

/**
 * Build a pruned sparse tree containing only ancestor directories leading to
 * active files. Deduplicates by path (`edited` wins over `referenced`).
 */
export function buildSmartTree(
  edited: SmartFileItem[],
  referenced: SmartFileItem[],
  includeRead: boolean,
): SmartTreeNode {
  const root: SmartTreeNode = {
    name: "",
    path: "",
    type: "directory",
    at: 0,
    hasEdit: false,
    children: [],
  };

  const byPath = new Map<string, SmartFileItem>();
  if (includeRead) {
    for (const item of referenced) {
      if (item.path) byPath.set(item.path, item);
    }
  }
  for (const item of edited) {
    if (item.path) byPath.set(item.path, item);
  }

  for (const item of byPath.values()) {
    const parts = item.path.split("/").filter(Boolean);
    if (!parts.length) continue;
    const isEdit = item.status !== "read";
    if (isEdit) root.hasEdit = true;
    root.at = Math.max(root.at, item.at);

    let cur = root;
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      const segPath = parts.slice(0, i + 1).join("/");
      const isFile = i === parts.length - 1;
      let existing = cur.children.find((c) => c.name === seg && c.type === (isFile ? "file" : "directory"));
      if (!existing) {
        existing = {
          name: seg,
          path: segPath,
          type: isFile ? "file" : "directory",
          status: isFile ? item.status : undefined,
          at: item.at,
          hasEdit: isEdit,
          children: [],
        };
        cur.children.push(existing);
      } else {
        existing.at = Math.max(existing.at, item.at);
        if (isEdit) existing.hasEdit = true;
        if (isFile) existing.status = item.status;
      }
      cur = existing;
    }
  }

  const sortNode = (node: SmartTreeNode) => {
    node.children.sort((a, b) => {
      if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
      if (a.hasEdit !== b.hasEdit) return a.hasEdit ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const child of node.children) {
      if (child.type === "directory") sortNode(child);
    }
  };
  sortNode(root);
  return root;
}

/**
 * Collapse single-child directory chains (e.g. `repos / strangerstudios / agents`)
 * unless any intermediate directory is expanded to show all disk siblings.
 */
export function compressSmartDir(
  node: SmartTreeNode,
  expandedAllDirs: Set<string>,
): { node: SmartTreeNode; label: string } {
  if (node.type !== "directory") return { node, label: node.name };
  let cur = node;
  const names = [cur.name];
  while (
    cur.type === "directory" &&
    !expandedAllDirs.has(cur.path) &&
    cur.children.length === 1 &&
    cur.children[0].type === "directory"
  ) {
    cur = cur.children[0];
    names.push(cur.name);
  }
  return { node: cur, label: names.join(" / ") };
}

/** Filter disk entries by dotfile visibility and case-insensitive substring query. */
export function filterDiskEntries<T extends { name: string; type: string }>(
  entries: T[],
  opts: { query?: string; hideDotfiles?: boolean },
): T[] {
  const q = (opts.query ?? "").trim().toLowerCase();
  const hideDots = !!opts.hideDotfiles;
  return entries.filter((entry) => {
    if (hideDots && entry.name.startsWith(".")) return false;
    if (q && !entry.name.toLowerCase().includes(q)) return false;
    return true;
  });
}

/** Filter a smart tree node recursively by case-insensitive path/name substring. */
export function filterSmartTree(node: SmartTreeNode, query: string): SmartTreeNode {
  const q = query.trim().toLowerCase();
  if (!q) return node;
  if (node.type === "file") return node;
  const children: SmartTreeNode[] = [];
  for (const child of node.children) {
    if (child.type === "file") {
      if (child.name.toLowerCase().includes(q) || child.path.toLowerCase().includes(q)) {
        children.push(child);
      }
    } else {
      if (child.name.toLowerCase().includes(q) || child.path.toLowerCase().includes(q)) {
        children.push(child);
      } else {
        const sub = filterSmartTree(child, q);
        if (sub.children.length > 0) children.push(sub);
      }
    }
  }
  return { ...node, children };
}

/** Find a directory node inside a SmartTreeNode by workspace-relative path. */
export function findSmartDir(root: SmartTreeNode, dirPath: string): SmartTreeNode | null {
  if (!dirPath) return root;
  const parts = dirPath.split("/").filter(Boolean);
  let cur: SmartTreeNode = root;
  for (const seg of parts) {
    const next = cur.children.find((c) => c.type === "directory" && c.name === seg);
    if (!next) return null;
    cur = next;
  }
  return cur;
}

const ARTIFACT_CODE_RE = /\/artifacts\/([a-zA-Z0-9_-]{6,16})(?:[/?#)\s"']|$)/g;

/** True when any segment of a workspace-relative path starts with `.`. */
export function hasDotSegment(relPath: string): boolean {
  return relPath.split("/").some((seg) => seg.startsWith("."));
}

/** Extract unique published-artifact short codes referenced in text, in first-seen order. */
export function extractMentionedArtifactCodes(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  ARTIFACT_CODE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ARTIFACT_CODE_RE.exec(text)) !== null) {
    const code = m[1];
    if (code && !seen.has(code)) {
      seen.add(code);
      out.push(code);
    }
  }
  return out;
}

/** Raw-bytes download URL for a file inside a workspace. */
export function workspaceFileDownloadUrl(workspaceId: string, relPath: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/files?path=${encodeURIComponent(relPath)}&raw=1&download=1`;
}
