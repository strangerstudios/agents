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
};

export type ResolvedWorkspaceImageRef = ResolvedWorkspaceFileLink & {
  ext: string;
  rawUrl: string;
};

export type ResolvedWorkspaceHtmlSnippetRef = ResolvedWorkspaceFileLink & {
  ext: "html" | "htm";
  readUrl: string;
};

export const WORKSPACE_INLINE_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "bmp",
  "svg",
]);

export const WORKSPACE_HTML_SNIPPET_EXTENSIONS: ReadonlySet<string> = new Set([
  "html",
  "htm",
]);

export type WorkspaceFileTextSegment =
  | { type: "text"; text: string }
  | { type: "file"; text: string; file: ResolvedWorkspaceFileLink };

/** Raw-bytes inline URL for a file inside a workspace (`?raw=1`). */
export function workspaceFileRawUrl(workspaceId: string, relPath: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/files?path=${encodeURIComponent(relPath)}&raw=1`;
}

/** Text-read JSON URL for a file inside a workspace (`?read=1`). */
export function workspaceFileReadUrl(workspaceId: string, relPath: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/files?path=${encodeURIComponent(relPath)}&read=1`;
}

export { workspaceFileDownloadUrl };

const FILE_SCHEME_RE = /^file:/i;
const FILE_URL_PATH_RE = /^file:\/\/(?:localhost)?(\/.*)$/i;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const RELATIVE_FILE_WITH_LINE_RE = /^[^/:]+\.[a-zA-Z0-9]{1,15}:\d+(?::\d+|-\d+)?$/;
const BARE_LINE_SUFFIX_RE = /(?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:\d+(?::\d+|-\d+)?)$/i;
const COLON_LINE_SUFFIX_RE = /:\d+(?::\d+|-\d+)?$/;
const ENCODED_TRAVERSAL_RE = /(?:^|\/)(?:\.|%2e){2}(?:\/|$)/i;
const ALLOWED_PRECEDING_CHAR_RE = /[\s(\[{"'<>]/;
const BARE_DOMAIN_HOST_RE = /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/;
const TRAILING_PUNCT_CHARS = new Set([".", ",", ";", ":", "!", "?", ")", "]", "}", "\"", "'"]);
const COMMON_DOMAIN_TLDS = new Set([
  "com", "org", "net", "io", "co", "dev", "app", "ai", "edu", "gov",
  "uk", "de", "ca", "xyz", "me", "gg", "tv", "info", "biz", "so", "to",
]);

const ROOT_MATCHER_CACHE_MAX = 32;
const rootMatcherCache = new Map<string, RegExp>();

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getRootPathMatcher(root: string): RegExp {
  let matcher = rootMatcherCache.get(root);
  if (!matcher) {
    if (rootMatcherCache.size >= ROOT_MATCHER_CACHE_MAX) {
      const oldestKey = rootMatcherCache.keys().next().value;
      if (oldestKey !== undefined) rootMatcherCache.delete(oldestKey);
    }
    const prefix = root === "/" ? "/" : `${escapeRegExp(root)}/`;
    matcher = new RegExp(
      `(?:[fF][iI][lL][eE]:\\/\\/(?:[lL][oO][cC][aA][lL][hH][oO][sS][tT])?)?${prefix}[^\\s<>"'\`]+`,
      "g",
    );
    rootMatcherCache.set(root, matcher);
  }
  matcher.lastIndex = 0;
  return matcher;
}

function hasUnsafePathChars(raw: string): boolean {
  if (!raw) return true;
  if (raw.includes("\0") || raw.includes("\\")) return true;
  if (/%00|%5c|%2f|%252e/i.test(raw)) return true;
  if (ENCODED_TRAVERSAL_RE.test(raw)) return true;
  return false;
}

function looksLikeBareDomainSegment(segment: string): boolean {
  const dot = segment.lastIndexOf(".");
  if (dot <= 0 || dot === segment.length - 1) return false;
  const tld = segment.slice(dot + 1).toLowerCase();
  return COMMON_DOMAIN_TLDS.has(tld) && BARE_DOMAIN_HOST_RE.test(segment);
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

function stripBareLineSuffix(value: string): string {
  const match = BARE_LINE_SUFFIX_RE.exec(value);
  return match ? value.slice(0, match.index) : value;
}

function stripHrefLineAndFragment(raw: string): string | null {
  const hashIdx = raw.indexOf("#");
  const beforeHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  if (beforeHash.includes("?")) return null;
  if (hashIdx >= 0) return beforeHash;

  const colonMatch = COLON_LINE_SUFFIX_RE.exec(beforeHash);
  return colonMatch ? beforeHash.slice(0, colonMatch.index) : beforeHash;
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
  };
}

function resolveAbsolutePathInRoot(
  absPath: string,
  ctx: WorkspaceFileLinkContext,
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
  return buildResolvedFile(ctx.workspaceId, relPath);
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
    const pathPart = stripHrefLineAndFragment(fileMatch[1]);
    if (!pathPart) return null;
    const decoded = safeDecodeUrlPath(pathPart);
    if (!decoded) return null;
    return resolveAbsolutePathInRoot(decoded, { workspaceId: ctx.workspaceId, rootPath: root });
  }

  // 2. Explicit absolute POSIX path
  if (trimmed.startsWith("/")) {
    const pathPart = stripHrefLineAndFragment(trimmed);
    if (!pathPart) return null;
    const decoded = safeDecodeUrlPath(pathPart);
    if (!decoded) return null;
    return resolveAbsolutePathInRoot(decoded, { workspaceId: ctx.workspaceId, rootPath: root });
  }

  // 3. Reject URL schemes (https:, mailto:, javascript:, etc.), allowing filename.ext:42
  if (URL_SCHEME_RE.test(trimmed) && !RELATIVE_FILE_WITH_LINE_RE.test(trimmed)) {
    return null;
  }

  // 4. Explicit relative markdown link (e.g. notes/report.pdf or ./notes/report.pdf)
  const pathPart = stripHrefLineAndFragment(trimmed);
  if (!pathPart) return null;
  const decoded = safeDecodeUrlPath(pathPart);
  if (!decoded) return null;

  const explicitDotSlash = decoded.startsWith("./");
  const relPath = explicitDotSlash ? decoded.slice(2) : decoded;
  if (!relPath || relPath.startsWith("/") || relPath.endsWith("/")) return null;
  if (!explicitDotSlash && looksLikeBareDomainSegment(relPath.split("/")[0])) {
    return null;
  }
  return buildResolvedFile(ctx.workspaceId, relPath);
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

  const pathPart = stripBareLineSuffix(trimmed);
  return resolveAbsolutePathInRoot(pathPart, ctx);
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

  const matcher = getRootPathMatcher(root);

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
      const pathPart = stripBareLineSuffix(core);
      resolved = resolveAbsolutePathInRoot(pathPart, { workspaceId: ctx.workspaceId, rootPath: root });
    }

    if (!resolved) continue;

    pushText(text.slice(cursor, start));
    segments.push({ type: "file", text: core, file: resolved });
    cursor = start + core.length;
    if (trailing) {
      pushText(trailing);
      cursor = start + raw.length;
    }
  }

  if (segments.length === 0) return [{ type: "text", text }];
  if (cursor < text.length) pushText(text.slice(cursor));
  return segments;
}

function fileExtensionLower(filename: string): string | null {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return null;
  return filename.slice(dot + 1).toLowerCase();
}

/**
 * Resolve a markdown image `src` against a workspace root, enforcing the strict
 * inline image extension allowlist and failing closed outside `rootPath`.
 */
export function resolveWorkspaceImageRef(
  url: string | null | undefined,
  ctx: WorkspaceFileLinkContext | null | undefined,
): ResolvedWorkspaceImageRef | null {
  const resolved = resolveWorkspaceFileHref(url, ctx);
  if (!resolved || !ctx) return null;
  const ext = fileExtensionLower(resolved.filename);
  if (!ext || !WORKSPACE_INLINE_IMAGE_EXTENSIONS.has(ext)) return null;
  return {
    ...resolved,
    ext,
    rawUrl: workspaceFileRawUrl(ctx.workspaceId, resolved.relPath),
  };
}

/**
 * Resolve a markdown embed `src` to a workspace `.html`/`.htm` file inside
 * `rootPath`, failing closed outside the workspace boundary.
 */
export function resolveWorkspaceHtmlSnippetRef(
  url: string | null | undefined,
  ctx: WorkspaceFileLinkContext | null | undefined,
): ResolvedWorkspaceHtmlSnippetRef | null {
  const resolved = resolveWorkspaceFileHref(url, ctx);
  if (!resolved || !ctx) return null;
  const ext = fileExtensionLower(resolved.filename);
  if (ext !== "html" && ext !== "htm") return null;
  return {
    ...resolved,
    ext,
    readUrl: workspaceFileReadUrl(ctx.workspaceId, resolved.relPath),
  };
}

export type WorkspaceMarkdownUrlTransformOptions = {
  /** Allow workspace `.html`/`.htm` embeds on `img[src]` (fails closed by default). */
  allowHtmlEmbeds?: boolean;
};

/**
 * Safe `urlTransform` for `ReactMarkdown`: lets resolved workspace hrefs (including
 * `file://` inside `rootPath` and `main.ts:42`) and workspace-scoped image (and
 * optionally `.html`/`.htm` when `allowHtmlEmbeds` is true) `src` values through
 * when a workspace context is active, strips non-workspace `file:` URLs, and
 * delegates everything else to `defaultTransform`.
 */
export function workspaceMarkdownUrlTransform(
  url: string,
  key: string,
  ctx: WorkspaceFileLinkContext | null | undefined,
  defaultTransform: (value: string) => string,
  options?: WorkspaceMarkdownUrlTransformOptions,
): string {
  const trimmed = url.trim();
  if (ctx && key === "href" && resolveWorkspaceFileHref(trimmed, ctx)) {
    return trimmed;
  }
  if (ctx && key === "src") {
    if (resolveWorkspaceImageRef(trimmed, ctx)) {
      return trimmed;
    }
    if (options?.allowHtmlEmbeds && resolveWorkspaceHtmlSnippetRef(trimmed, ctx)) {
      return trimmed;
    }
  }
  if (FILE_SCHEME_RE.test(trimmed)) {
    return "";
  }
  return defaultTransform(url);
}
