import {
  closeSync, constants as fsConstants, createReadStream, fstatSync, lstatSync, mkdtempSync,
  openSync, readFileSync, readlinkSync, readSync, realpathSync, statSync, writeFileSync, writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { tmpdir } from "node:os";

// Built-in exports (export_content, summarize_chat, skill snippets) live in a
// private per-process directory, not loose in the shared temp dir. A loose
// `/tmp/agents-gateway-*` allowance let any local process plant an attachable
// file, and let one conversation attach another's export by guessing its
// timestamped name. Each export gets an unguessable name, so only a turn that
// saw the tool result can reference it.
const BUILTIN_EXPORT_PREFIX = "agents-gateway-";
const BUILTIN_EXPORT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/;
let builtinExportDir = null;

function isOwnPrivateDir(dir) {
  try {
    const stat = lstatSync(dir);
    return stat.isDirectory() && (typeof process.getuid !== "function" || stat.uid === process.getuid());
  } catch {
    return false;
  }
}

function exportDir() {
  // A temp cleaner may delete the dir; never re-create the same (visible) name,
  // which another local user could have claimed in the meantime.
  if (!builtinExportDir || !isOwnPrivateDir(builtinExportDir)) {
    builtinExportDir = realpathSync(mkdtempSync(path.join(tmpdir(), BUILTIN_EXPORT_PREFIX)));
  }
  return builtinExportDir;
}

/** Write a built-in export the upload filter will accept. Returns its path. */
export function writeBuiltinExport(filename, content) {
  const safeName = String(filename || "export").replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 120) || "export";
  const filePath = path.join(exportDir(), `${randomUUID()}-${safeName}`);
  writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
  return filePath;
}

function isBuiltinUploadPath(resolved) {
  return builtinExportDir !== null
    && path.dirname(resolved) === builtinExportDir
    && BUILTIN_EXPORT_ID.test(path.basename(resolved));
}

function isInsideRoot(candidate, root) {
  return candidate.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
}

const SENSITIVE_UPLOAD_BASENAMES = [
  /^\./i, /^wp-config/i, /\.env$/i, /^\.?env(\.|$)/i,
  /^id_(rsa|ed25519|ecdsa|dsa)/i, /\.(pem|key|p12|pfx)$/i,
  /^(credentials?|secrets?|tokens?)(\.|$)/i, /^database\.ya?ml$/i,
  /\.(db|sqlite3?)(-wal|-shm)?$/i,
];
const CACHE_KEY_DATE = /-\d{4}-\d{2}-\d{2}-/g;
const SYSTEM_UPLOAD_PREFIXES = ["/etc/", "/proc/", "/sys/", "/root/", "/var/run/"];

function resolveUploadPath(filePath, cwd) {
  const resolved = path.resolve(cwd, filePath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

// Every [UPLOAD:] handler must run marker paths through this before
// classifyUploadPaths: a model reply (or injected tool output) can name any
// readable file. `allowedRoots` is the deployment's `uploads.allowed_roots`
// (default data/uploads); `extraRoots` adds caller-owned roots on top, such
// as the skill cache's copied-files dir.
export function filterUploadPaths(paths = [], { allowedRoots, extraRoots = [], cwd = process.cwd() } = {}) {
  const roots = [...(allowedRoots ?? [path.join(cwd, "data", "uploads")]), ...extraRoots]
    .map((root) => ({ absolute: path.resolve(cwd, root), resolved: resolveUploadPath(root, cwd) }));
  const allowed = [];
  const denied = [];
  const seen = new Set();
  for (const rawPath of paths) {
    const filePath = String(rawPath || "").trim();
    if (!filePath || seen.has(filePath)) continue;
    seen.add(filePath);
    const absolute = path.resolve(cwd, filePath);
    const resolved = resolveUploadPath(absolute, cwd);
    const builtin = isBuiltinUploadPath(resolved);
    const matchedRoot = roots.find((root) => isInsideRoot(resolved, root.resolved));
    const components = [absolute, resolved].flatMap((candidate, index) => {
      const root = index === 0 && matchedRoot && isInsideRoot(candidate, matchedRoot.absolute)
        ? matchedRoot.absolute : matchedRoot?.resolved;
      return (root && isInsideRoot(candidate, root) ? path.relative(root, candidate) : path.basename(candidate)).split(path.sep);
    });
    // The random export id does not hide a sensitive basename.
    if (builtin) components.push(path.basename(resolved).replace(BUILTIN_EXPORT_ID, ""));
    // Nor does a legacy skill-cache copy name (`<skill>[-<param>]-YYYY-MM-DD-<file>`).
    for (const candidate of [absolute, resolved]) {
      const basename = path.basename(candidate);
      for (const match of basename.matchAll(CACHE_KEY_DATE)) components.push(basename.slice(match.index + match[0].length));
    }
    let reason;
    if (SYSTEM_UPLOAD_PREFIXES.some((prefix) => absolute.startsWith(prefix) || resolved.startsWith(prefix))) {
      reason = "system path";
    } else if (components.some((component) => SENSITIVE_UPLOAD_BASENAMES.some((pattern) => pattern.test(component)))) {
      reason = "sensitive basename";
    } else if (!builtin && !matchedRoot) {
      reason = "outside allowed roots";
    }
    if (reason) denied.push({ path: filePath, reason });
    else allowed.push(resolved);
  }
  return { allowed, denied };
}

// filterUploadPaths approves a canonical path, but the bytes are read later
// (after notices post, while streams queue). A local writer could swap the
// file, or a parent directory, for a symlink in between. So uploads never
// re-open by path: open once without following a final symlink, confirm the
// open fd is still a regular file at exactly the approved canonical path, and
// read only from that fd.
export const UPLOAD_CHANGED = "changed";
const UPLOAD_OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
const COPY_DEST_FLAGS = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);

export class UploadChangedError extends Error {
  constructor(filePath, detail) {
    super(`upload source changed after validation: ${path.basename(String(filePath || ""))} (${detail})`);
    this.reason = UPLOAD_CHANGED;
  }
}

export class UploadTooLargeError extends Error {
  constructor(filePath, maxBytes) {
    super(`upload exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit: ${path.basename(String(filePath || ""))}`);
    this.reason = "too large";
  }
}

const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.size === b.size;

// Non-procfs fallback, best effort (no openat in Node): the path must be
// canonical both before and after the open, and the inode at that path,
// looked up without following a final symlink on both sides of the
// post-open realpath, must be the one that was opened.
function fdMatchesPathWithoutProcfs(canonicalPath, stat) {
  try {
    const before = lstatSync(canonicalPath);
    const canonical = realpathSync(canonicalPath) === canonicalPath;
    const after = lstatSync(canonicalPath);
    return canonical && before.isFile() && sameFile(before, stat) && sameFile(after, stat);
  } catch {
    return false;
  }
}

function fdMatchesPath(fd, canonicalPath, stat) {
  let opened;
  try {
    opened = readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    return fdMatchesPathWithoutProcfs(canonicalPath, stat);
  }
  return opened === canonicalPath;
}

function openVerified(canonicalPath) {
  let fd;
  try {
    // Refuse a path that is already non-canonical at open time (the procfs
    // check would catch it too; the fallback relies on it).
    if (realpathSync(canonicalPath) !== canonicalPath) throw new UploadChangedError(canonicalPath, "resolves elsewhere");
    fd = openSync(canonicalPath, UPLOAD_OPEN_FLAGS);
  } catch (error) {
    if (error instanceof UploadChangedError) throw error;
    throw new UploadChangedError(canonicalPath, error.code || error.message);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new UploadChangedError(canonicalPath, "not a regular file");
    if (!fdMatchesPath(fd, canonicalPath, stat)) throw new UploadChangedError(canonicalPath, "resolves elsewhere");
    return { fd, stat };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Open a filterUploadPaths-approved canonical path; returns a verified fd. */
export function openVerifiedUpload(canonicalPath) {
  return openVerified(canonicalPath).fd;
}

/**
 * Readable stream over a verified fd (closed when the stream ends or is
 * destroyed). `uploadPath` names the source for logs; it is deliberately not
 * `path`, which some upload libraries would re-open by name.
 */
export function openUploadStream(canonicalPath) {
  const stream = createReadStream(null, { fd: openVerifiedUpload(canonicalPath) });
  stream.uploadPath = canonicalPath;
  return stream;
}

/**
 * Open every screened path right before sending. `opened` streams must be
 * consumed or destroyed (see closeUploadStreams); `changed` entries take the
 * usual skipped notice.
 */
export function openUploadStreams(canonicalPaths = []) {
  const opened = [];
  const changed = [];
  for (const filePath of canonicalPaths) {
    try {
      opened.push({ path: filePath, name: uploadDisplayName(filePath), stream: openUploadStream(filePath) });
    } catch (error) {
      if (!(error instanceof UploadChangedError)) throw error;
      changed.push({ path: filePath, reason: UPLOAD_CHANGED });
    }
  }
  return { opened, changed };
}

/** Release fds of streams a failed send never read. */
export function closeUploadStreams(opened = []) {
  for (const { stream } of opened) stream.destroy();
}

/**
 * Whole file from a verified fd. With `maxBytes`, an oversized file is
 * refused from fstat before any buffer is allocated, and the read stops at
 * maxBytes + 1 in case the file grows after the check.
 */
export function readVerifiedUpload(canonicalPath, { maxBytes } = {}) {
  const { fd, stat } = openVerified(canonicalPath);
  try {
    if (maxBytes === undefined) return readFileSync(fd);
    if (stat.size > maxBytes) throw new UploadTooLargeError(canonicalPath, maxBytes);
    const buffer = Buffer.alloc(Math.min(stat.size, maxBytes) + 1);
    let total = 0;
    let read;
    while (total < buffer.length && (read = readSync(fd, buffer, total, buffer.length - total, null)) > 0) total += read;
    if (total > maxBytes) throw new UploadTooLargeError(canonicalPath, maxBytes);
    // Grew or shrank mid-read: never hand back a silently truncated file.
    if (total !== stat.size) throw new UploadChangedError(canonicalPath, "size changed while reading");
    return buffer.subarray(0, total);
  } finally {
    closeSync(fd);
  }
}

/** Copy from a verified fd into a new file (never through an existing path or symlink). */
export function copyVerifiedUpload(canonicalPath, destPath) {
  const source = openVerifiedUpload(canonicalPath);
  try {
    const dest = openSync(destPath, COPY_DEST_FLAGS, 0o600);
    try {
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      let read;
      while ((read = readSync(source, buffer, 0, buffer.length, null)) > 0) {
        let written = 0;
        while (written < read) written += writeSync(dest, buffer, written, read - written);
      }
    } finally {
      closeSync(dest);
    }
  } finally {
    closeSync(source);
  }
}

/** Attachment filename to show users: built-in exports drop their random id. */
export function uploadDisplayName(filePath) {
  const basename = path.basename(String(filePath || ""));
  return isBuiltinUploadPath(filePath) ? basename.replace(BUILTIN_EXPORT_ID, "") : basename;
}

/** User-facing notice for a path filterUploadPaths denied (Slack/Discord/Android markdown). */
export function buildUploadSkippedNotice(filePath, reason) {
  const description = reason === "sensitive basename"
    ? "looks like a sensitive file and was not attached"
    : reason === "system path" ? "is a system file and was not attached"
      : reason === UPLOAD_CHANGED ? "changed before it could be attached and was not sent"
        : "is outside the allowed upload locations";
  return `_Attachment skipped: \`${path.basename(String(filePath || ""))}\` ${description}._`;
}

/**
 * Upload-path classification shared by every platform's chat flow and the
 * skills output pipeline (after filterUploadPaths; see screenUploadPaths).
 * Splits [UPLOAD:] marker paths into:
 * - valid: existing regular files, ready to upload
 * - missing: concrete paths with no file behind them (user-visible error)
 * - placeholders: unresolved template paths copied from docs/examples
 *
 * Deduped, first-seen order preserved.
 */

// Protocol rule: upload paths never contain angle brackets, quotes,
// backslashes, or newlines — those only appear when a marker is an unresolved
// doc-example placeholder or was scraped across a JSON string boundary.
// Skill docs also stamp their example filenames with an EXAMPLE token so a
// model that copies one verbatim gets a silent drop, not a visible failure.
// The system prompt's own syntax examples (`/absolute/path`, `/absolute/path/to/file`)
// get echoed when the model quotes the protocol while discussing the gateway.
const PROMPT_EXAMPLE_BASENAMES = new Set(["path", "file", "filename", "to", "..."]);

export function isPlaceholderUploadPath(filePath) {
  const path = String(filePath || "");
  if (/[<>"\\\n\r]/.test(path)) return true;
  if (/^\/absolute(\/|$)/.test(path)) return true;
  const base = path.split("/").pop();
  if (PROMPT_EXAMPLE_BASENAMES.has(base)) return true;
  return /EXAMPLE/.test(base);
}

export const PLACEHOLDER_ONLY_NOTICE =
  "_I referenced an unresolved attachment path, so no file was attached — the generation step may have failed._";

function isRegularFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function classifyUploadPaths(uploadPaths = []) {
  const seen = new Set();
  const valid = [];
  const missing = [];
  const placeholders = [];
  for (const rawPath of uploadPaths) {
    const filePath = String(rawPath || "").trim();
    if (!filePath || seen.has(filePath)) continue;
    seen.add(filePath);
    if (isPlaceholderUploadPath(filePath)) {
      placeholders.push(filePath);
    } else if (isRegularFile(filePath)) {
      valid.push(filePath);
    } else {
      missing.push(filePath);
    }
  }
  return { valid, missing, placeholders };
}

/**
 * The full [UPLOAD:] gate for a platform handler: unresolved placeholders are
 * set aside first (they get the quiet placeholder handling, not a "skipped"
 * notice), the rest go through filterUploadPaths, and only allowed paths are
 * checked on disk, so a denied path never reveals whether it exists.
 */
export function screenUploadPaths(uploadPaths = [], options = {}) {
  const isPlaceholder = (filePath) => isPlaceholderUploadPath(String(filePath || "").trim());
  const { allowed, denied } = filterUploadPaths(uploadPaths.filter((filePath) => !isPlaceholder(filePath)), options);
  const { placeholders } = classifyUploadPaths(uploadPaths.filter(isPlaceholder));
  const { valid, missing } = classifyUploadPaths(allowed);
  return { valid, missing, placeholders, denied };
}

