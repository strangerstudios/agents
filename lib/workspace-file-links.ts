/**
 * Pure workspace file link resolution & bare-path linkification helpers
 * (zero Node imports — shared by client markdown rendering and unit tests).
 */

import { workspaceFileDownloadUrl } from "./smart-files-tree";

export type WorkspaceFileLinkContext = {
  workspaceId: string;
  rootPath: string;
};

export type ResolvedWorkspaceFileLink = {
  relPath: string;
  filename: string;
  downloadUrl: string;
  lineSuffix?: string;
};

export type WorkspaceFileTextSegment =
  | { type: "text"; text: string }
  | { type: "file"; text: string; file: ResolvedWorkspaceFileLink };

const FILE_SCHEME_RE = /^file:/i;
const FILE_URL_PATH_RE = /^file:\/\/(?:localhost)?(\/.*)$/i;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const RELATIVE_FILE_WITH_LINE_RE = /^[^/:]+\.[a-zA-Z0-9]{1,15}:\d+(?::\d+|-\d+)?$/;
const BARE_LINE_SUFFIX_RE = /(?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:\d+(?::\d+|-\d+)?)$/i;
const COLON_LINE_SUFFIX_RE = /:\d+(?::\d+|-\d+)?$/;
const ENCODED_TRAVERSAL_RE = /(?:^|\/)(?:\.|%2e){2}(?:\/|$)/i;
const ALLOWED_PRECEDING_CHAR_RE = /[\s(\[{"'<>]/;
const TRAILING_PUNCT_CHARS = new Set([".", ",", ";", ":", "!", "?", ")", "]", "}", "\"", "'"]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasUnsafePathChars(raw: string): boolean {
  if (!raw) return true;
  if (raw.includes("\0") || raw.includes("\\")) return true;
  if (/%00|%5c|%2f|%252e/i.test(raw)) return true;
  if (ENCODED_TRAVERSAL_RE.test(raw)) return true;
  return false;
}

/** Normalize a workspace POSIX root path (no trailing slash except `/`). */
export function normalizeWorkspaceRootPath(rootPath: string | null | undefined): string | null {
  if (!rootPath || typeof rootPath !== "string") return null;
  const trimmed = rootPath.trim();
  if (!trimmed || trimmed === "-" || !trimmed.startsWith("/")) return null;
  if (trimmed.includes("\0") || trimmed.includes("\\")) return null;

  const collapsed = trimmed.replace(/\/{2,}/g, "/");
  const normalized = collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed;
  if (!normalized.startsWith("/")) return null;

  const segments = normalized.split("/").slice(1);
  if (segments.some((seg) => seg === "." || seg === "..")) return null;
  return normalized;
}

/** True when a filename has a plausible file extension (excludes dotfiles without ext and directories). */
export function hasValidFileExtension(filename: string): boolean {
  if (!filename || filename === "." || filename === "..") return false;
  if (filename.includes("/") || filename.includes("\\") || filename.includes("\0")) return false;
  if (filename.trim() !== filename) return false;
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return false;
  const ext = filename.slice(dot + 1);
  return /^[a-zA-Z0-9]{1,15}$/.test(ext) && /[a-zA-Z]/.test(ext);
}

/** True when an href uses the `file:` URL scheme. */
export function isFileSchemeHref(href: string | null | undefined): boolean {
  return typeof href === "string" && FILE_SCHEME_RE.test(href.trim());
}

function splitBareLineSuffix(value: string): { pathPart: string; lineSuffix: string } {
  const match = BARE_LINE_SUFFIX_RE.exec(value);
  if (!match) return { pathPart: value, lineSuffix: "" };
  return {
    pathPart: value.slice(0, match.index),
    lineSuffix: match[0],
  };
}

function splitHrefLineAndFragment(raw: string): { pathPart: string; lineSuffix: string } | null {
  const hashIdx = raw.indexOf("#");
  const beforeHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const fragment = hashIdx >= 0 ? raw.slice(hashIdx) : "";
  if (beforeHash.includes("?")) return null;

  if (fragment) {
    return { pathPart: beforeHash, lineSuffix: fragment };
  }
  const colonMatch = COLON_LINE_SUFFIX_RE.exec(beforeHash);
  if (colonMatch) {
    return {
      pathPart: beforeHash.slice(0, colonMatch.index),
      lineSuffix: colonMatch[0],
    };
  }
  return { pathPart: beforeHash, lineSuffix: "" };
}

function safeDecodeUrlPath(raw: string): string | null {
  if (hasUnsafePathChars(raw)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (hasUnsafePathChars(decoded)) return null;
  return decoded;
}

function buildResolvedFile(
  workspaceId: string,
  relPath: string,
  lineSuffix: string,
): ResolvedWorkspaceFileLink | null {
  if (!workspaceId || !relPath || relPath.startsWith("/") || relPath.endsWith("/")) return null;
  if (hasUnsafePathChars(relPath)) return null;
  const segments = relPath.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) return null;
  const filename = segments[segments.length - 1];
  if (!hasValidFileExtension(filename)) return null;
  return {
    relPath,
    filename,
    downloadUrl: workspaceFileDownloadUrl(workspaceId, relPath),
    ...(lineSuffix ? { lineSuffix } : {}),
  };
}

function resolveAbsolutePathInRoot(
  absPath: string,
  ctx: WorkspaceFileLinkContext,
  lineSuffix: string,
): ResolvedWorkspaceFileLink | null {
  const root = normalizeWorkspaceRootPath(ctx.rootPath);
  if (!root || !ctx.workspaceId) return null;
  if (!absPath || !absPath.startsWith("/") || absPath.endsWith("/")) return null;
  if (hasUnsafePathChars(absPath)) return null;
  if (absPath.includes("//")) return null;

  let relPath: string;
  if (root === "/") {
    relPath = absPath.slice(1);
  } else {
    if (!absPath.startsWith(`${root}/`)) return null;
    relPath = absPath.slice(root.length + 1);
  }
  return buildResolvedFile(ctx.workspaceId, relPath, lineSuffix);
}

/**
 * Resolve an explicit markdown link `href` (`file://`, absolute POSIX path, or
 * safe relative file path) against a workspace root.
 */
export function resolveWorkspaceFileHref(
  href: string | null | undefined,
  ctx: WorkspaceFileLinkContext | null | undefined,
): ResolvedWorkspaceFileLink | null {
  if (!href || !ctx || !ctx.workspaceId) return null;
  const root = normalizeWorkspaceRootPath(ctx.rootPath);
  if (!root) return null;

  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("?") || trimmed.startsWith("//")) {
    return null;
  }

  // 1. Explicit file:// URL
  if (FILE_SCHEME_RE.test(trimmed)) {
    const fileMatch = FILE_URL_PATH_RE.exec(trimmed);
    if (!fileMatch) return null;
    const split = splitHrefLineAndFragment(fileMatch[1]);
    if (!split) return null;
    const decoded = safeDecodeUrlPath(split.pathPart);
    if (!decoded) return null;
    return resolveAbsolutePathInRoot(decoded, { workspaceId: ctx.workspaceId, rootPath: root }, split.lineSuffix);
  }

  // 2. Explicit absolute POSIX path
  if (trimmed.startsWith("/")) {
    const split = splitHrefLineAndFragment(trimmed);
    if (!split) return null;
    const decoded = safeDecodeUrlPath(split.pathPart);
    if (!decoded) return null;
    return resolveAbsolutePathInRoot(decoded, { workspaceId: ctx.workspaceId, rootPath: root }, split.lineSuffix);
  }

  // 3. Reject URL schemes (https:, mailto:, javascript:, etc.), allowing filename.ext:42
  if (URL_SCHEME_RE.test(trimmed) && !RELATIVE_FILE_WITH_LINE_RE.test(trimmed)) {
    return null;
  }

  // 4. Explicit relative markdown link (e.g. notes/report.pdf or ./notes/report.pdf)
  const split = splitHrefLineAndFragment(trimmed);
  if (!split) return null;
  const decoded = safeDecodeUrlPath(split.pathPart);
  if (!decoded) return null;

  const relPath = decoded.startsWith("./") ? decoded.slice(2) : decoded;
  if (!relPath || relPath.startsWith("/") || relPath.endsWith("/")) return null;
  return buildResolvedFile(ctx.workspaceId, relPath, split.lineSuffix);
}

/**
 * Resolve an inline `<code>` span whose entire content is an in-workspace
 * absolute path or `file://` URL (including paths containing spaces).
 */
export function resolveInlineCodeWorkspaceFile(
  codeText: string,
  ctx: WorkspaceFileLinkContext | null | undefined,
): ResolvedWorkspaceFileLink | null {
  if (!codeText || !ctx || !ctx.workspaceId) return null;
  if (codeText.includes("\n") || codeText.includes("\r")) return null;
  const trimmed = codeText.trim();
  if (!trimmed) return null;

  if (FILE_SCHEME_RE.test(trimmed)) {
    return resolveWorkspaceFileHref(trimmed, ctx);
  }
  if (!trimmed.startsWith("/")) return null;

  const { pathPart, lineSuffix } = splitBareLineSuffix(trimmed);
  return resolveAbsolutePathInRoot(pathPart, ctx, lineSuffix);
}

function stripTrailingSentencePunctuation(token: string): { core: string; trailing: string } {
  let end = token.length;
  while (end > 0 && TRAILING_PUNCT_CHARS.has(token[end - 1])) {
    end -= 1;
  }
  return {
    core: token.slice(0, end),
    trailing: token.slice(end),
  };
}

/**
 * Split plain text into text and resolved workspace-file segments for bare
 * in-workspace absolute paths (and bare `file://` paths inside `rootPath`).
 */
export function tokenizeWorkspaceFilePaths(
  text: string,
  ctx: WorkspaceFileLinkContext | null | undefined,
): WorkspaceFileTextSegment[] {
  if (!text) return [];
  if (!ctx || !ctx.workspaceId) return [{ type: "text", text }];
  const root = normalizeWorkspaceRootPath(ctx.rootPath);
  if (!root) return [{ type: "text", text }];

  const prefix = root === "/" ? "/" : `${escapeRegExp(root)}/`;
  const matcher = new RegExp(
    `(?:[fF][iI][lL][eE]:\\/\\/(?:[lL][oO][cC][aA][lL][hH][oO][sS][tT])?)?${prefix}[^\\s<>"'\`]+`,
    "g",
  );

  const segments: WorkspaceFileTextSegment[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;

  const pushText = (chunk: string) => {
    if (!chunk) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.type === "text") {
      prev.text += chunk;
    } else {
      segments.push({ type: "text", text: chunk });
    }
  };

  while ((match = matcher.exec(text)) !== null) {
    const start = match.index;
    const raw = match[0];

    // Enforce left token boundary so URLs like https://example.com/srv/acme/work/a.pdf never match.
    if (start > 0 && !ALLOWED_PRECEDING_CHAR_RE.test(text[start - 1])) {
      continue;
    }

    const { core, trailing } = stripTrailingSentencePunctuation(raw);
    if (!core) continue;

    let resolved: ResolvedWorkspaceFileLink | null;
    if (FILE_SCHEME_RE.test(core)) {
      resolved = resolveWorkspaceFileHref(core, { workspaceId: ctx.workspaceId, rootPath: root });
    } else {
      const { pathPart, lineSuffix } = splitBareLineSuffix(core);
      resolved = resolveAbsolutePathInRoot(pathPart, { workspaceId: ctx.workspaceId, rootPath: root }, lineSuffix);
    }

    if (!resolved) continue;

    pushText(text.slice(cursor, start));
    segments.push({ type: "file", text: core, file: resolved });
    cursor = start + core.length;
    if (trailing) {
      // Keep trailing punctuation as normal text; advance cursor naturally.
      pushText(trailing);
      cursor = start + raw.length;
    }
  }

  if (segments.length === 0) return [{ type: "text", text }];
  if (cursor < text.length) pushText(text.slice(cursor));
  return segments;
}

/**
 * Safe `urlTransform` for `ReactMarkdown`: lets `file://` hrefs through ONLY when
 * a workspace context is active and the URL resolves inside `ctx.rootPath`.
 */
export function workspaceMarkdownUrlTransform(
  url: string,
  key: string,
  ctx: WorkspaceFileLinkContext | null | undefined,
  defaultTransform: (value: string) => string,
): string {
  const trimmed = url.trim();
  if (FILE_SCHEME_RE.test(trimmed)) {
    if (ctx && key === "href" && resolveWorkspaceFileHref(trimmed, ctx)) {
      return trimmed;
    }
    return "";
  }
  return defaultTransform(url);
}
