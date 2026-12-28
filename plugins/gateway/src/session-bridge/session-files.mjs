import { constants as fsConstants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  stat,
} from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

export const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024;
export const DEFAULT_MAX_BATCH_BYTES = 50 * 1024 * 1024;

const MANIFEST_VERSION = 1;
const IDENTITY_FIELDS = ["serverId", "terminalId", "nativeSessionId"];

export class SessionFileError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = "SessionFileError";
    this.code = code;
    if (options.failures) this.failures = options.failures;
  }
}

/**
 * Persistent files owned by a native terminal session.
 *
 * Mutation ordering is serialized per SessionFileStore instance. Deployments must
 * route a given root/session tuple to one writer process; this class does not claim
 * to provide a cross-process manifest merge or filesystem lock. resolveInput
 * verifies content through an opened descriptor, but adapters that accept only a
 * pathname must consume it immediately: a same-UID process can still replace that
 * pathname after verification and before the adapter opens it.
 */
export class SessionFileStore {
  constructor({
    root,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    maxBatchBytes = DEFAULT_MAX_BATCH_BYTES,
  } = {}) {
    if (typeof root !== "string" || !path.isAbsolute(root)) {
      throw new SessionFileError("INVALID_ROOT", "session file root must be an absolute path");
    }
    if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 0) {
      throw new SessionFileError("INVALID_LIMIT", "maxFileBytes must be a non-negative safe integer");
    }
    if (!Number.isSafeInteger(maxBatchBytes) || maxBatchBytes < 0) {
      throw new SessionFileError("INVALID_LIMIT", "maxBatchBytes must be a non-negative safe integer");
    }
    this.root = path.resolve(root);
    this.maxFileBytes = maxFileBytes;
    this.maxBatchBytes = maxBatchBytes;
    this.mutations = new Map();
  }

  async saveBatch({ session, workspaceId, attachments } = {}) {
    const identity = validateSession(session);
    const workspace = validateIdentifier(workspaceId, "workspaceId");
    const failures = validateAttachments(attachments, this.maxFileBytes, this.maxBatchBytes);
    if (failures.length > 0) return { ok: false, failures };

    const preparedByHandle = new Map();
    for (const [index, attachment] of attachments.entries()) {
      const item = prepareAttachment(workspace, attachment, index);
      if (!preparedByHandle.has(item.entry.handle)) preparedByHandle.set(item.entry.handle, item);
    }
    const prepared = [...preparedByHandle.values()];
    return this.#serialize(identity, async () => {
      const current = await this.#readState(identity);
      const filesByHandle = new Map(current.manifest.inputs.map((entry) => [entry.handle, entry]));
      const conflicts = [];
      for (const item of prepared) {
        const existing = filesByHandle.get(item.entry.handle);
        if (existing && existing.sha256 !== item.entry.sha256) {
          conflicts.push({
            index: item.index,
            providerFileId: item.entry.providerFileId,
            code: "PROVIDER_FILE_CONFLICT",
            message: "provider file ID is already bound to different content in this workspace",
          });
        } else if (!existing) {
          filesByHandle.set(item.entry.handle, item.entry);
        }
      }
      if (conflicts.length > 0) return { ok: false, failures: conflicts };

      const additions = prepared.filter((item) => !current.manifest.inputs.some((entry) => entry.handle === item.entry.handle));
      if (additions.length === 0) {
        const wanted = new Set(prepared.map((item) => item.entry.handle));
        return {
          ok: true,
          files: current.manifest.inputs.filter((entry) => wanted.has(entry.handle)),
          manifest: structuredClone(current.manifest),
        };
      }

      for (const item of additions) await this.#persistBlob(current.sessionDir, item);

      const nextManifest = {
        version: MANIFEST_VERSION,
        session: identity,
        inputs: [...filesByHandle.values()],
        published: current.manifest.published,
        updatedAt: new Date().toISOString(),
      };
      const committed = await this.#commitGeneration(current, nextManifest);
      const wanted = new Set(prepared.map((item) => item.entry.handle));
      return {
        ok: true,
        files: committed.inputs.filter((entry) => wanted.has(entry.handle)),
        manifest: committed,
      };
    });
  }

  async readManifest({ session } = {}) {
    const identity = validateSession(session);
    const { manifest } = await this.#readState(identity);
    return structuredClone(manifest);
  }

  async resolveInput({ session, handle } = {}) {
    const identity = validateSession(session);
    validateHandle(handle, "input:");
    const current = await this.#readState(identity);
    const entry = current.manifest.inputs.find((candidate) => candidate.handle === handle);
    if (!entry) throw new SessionFileError("UNKNOWN_HANDLE", "input handle is not owned by this native session");
    const filePath = containedPath(current.sessionDir, entry.relativePath);
    await assertDirectoryNoSymlink(path.dirname(filePath));
    await verifyStoredBlob(filePath, entry);
    return { ...structuredClone(entry), path: filePath };
  }

  async publishArtifact({ session, allowedRoot, filePath } = {}) {
    const identity = validateSession(session);
    const published = await inspectPublishedPath(allowedRoot, filePath);
    const handle = `output:${digest(`${published.allowedRoot}\0${published.path}`)}`;
    return this.#serialize(identity, async () => {
      const current = await this.#readState(identity);
      const outputs = new Map(current.manifest.published.map((entry) => [entry.handle, entry]));
      const entry = {
        handle,
        path: published.path,
        allowedRoot: published.allowedRoot,
        size: published.size,
        publishedAt: new Date().toISOString(),
      };
      outputs.set(handle, entry);
      const nextManifest = {
        ...current.manifest,
        published: [...outputs.values()],
        updatedAt: new Date().toISOString(),
      };
      await this.#commitGeneration(current, nextManifest);
      return structuredClone(entry);
    });
  }

  async resolvePublishedArtifact({ session, handle, allowedRoot } = {}) {
    const identity = validateSession(session);
    validateHandle(handle, "output:");
    const current = await this.#readState(identity);
    const entry = current.manifest.published.find((candidate) => candidate.handle === handle);
    if (!entry) throw new SessionFileError("UNKNOWN_HANDLE", "output handle is not owned by this native session");
    const requestedRoot = await realpathAbsoluteDirectory(allowedRoot, "allowedRoot");
    if (requestedRoot !== entry.allowedRoot) {
      throw new SessionFileError("ROOT_MISMATCH", "output handle was not published from this allowed root");
    }
    const inspected = await inspectPublishedPath(requestedRoot, entry.path);
    return { ...structuredClone(entry), path: inspected.path, size: inspected.size };
  }

  #serialize(identity, operation) {
    const key = sessionKey(identity);
    const previous = this.mutations.get(key) ?? Promise.resolve();
    const running = previous.catch(() => {}).then(operation);
    this.mutations.set(key, running);
    return running.finally(() => {
      if (this.mutations.get(key) === running) this.mutations.delete(key);
    });
  }

  async #readState(identity) {
    const sessionDir = await this.#ensureSessionDirectory(identity);
    const currentPath = path.join(sessionDir, "CURRENT");
    let generation;
    try {
      await assertRegularFileNoSymlink(currentPath);
      generation = (await readFileNoSymlink(currentPath, 256)).toString("utf8").trim();
    } catch (error) {
      if (error?.code === "ENOENT") {
        return { sessionDir, manifest: emptyManifest(identity) };
      }
      throw error;
    }
    if (!/^g-[a-f0-9-]{36}$/.test(generation)) {
      throw new SessionFileError("CORRUPT_MANIFEST", "invalid session generation pointer");
    }
    const generationDir = containedPath(path.join(sessionDir, "generations"), generation);
    await assertDirectoryNoSymlink(generationDir);
    const manifestPath = path.join(generationDir, "manifest.json");
    await assertRegularFileNoSymlink(manifestPath);
    let manifest;
    try {
      manifest = JSON.parse((await readFileNoSymlink(manifestPath, 8 * 1024 * 1024)).toString("utf8"));
    } catch (error) {
      if (error instanceof SessionFileError) throw error;
      throw new SessionFileError("CORRUPT_MANIFEST", "session file manifest is invalid", { cause: error });
    }
    validateStoredManifest(manifest, identity);
    return { sessionDir, manifest };
  }

  async #ensureSessionDirectory(identity) {
    await ensurePrivateRoot(this.root);
    const sessionsDir = path.join(this.root, "sessions");
    await ensurePrivateDirectory(sessionsDir);
    const sessionDir = path.join(sessionsDir, sessionKey(identity));
    await ensurePrivateDirectory(sessionDir);
    await ensurePrivateDirectory(path.join(sessionDir, "files"));
    await ensurePrivateDirectory(path.join(sessionDir, "generations"));
    return sessionDir;
  }

  async #persistBlob(sessionDir, item) {
    const filePath = containedPath(sessionDir, item.entry.relativePath);
    try {
      await writeExclusive(filePath, item.buffer);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      await assertDirectoryNoSymlink(path.dirname(filePath));
      await assertRegularFileNoSymlink(filePath);
      const existing = await readFileNoSymlink(filePath, this.maxFileBytes);
      if (digest(existing) !== item.entry.sha256) {
        throw new SessionFileError("BLOB_CONFLICT", "stored blob path contains unexpected content");
      }
    }
  }

  async #commitGeneration(current, nextManifest) {
    const sessionDir = current.sessionDir;
    const generation = `g-${randomUUID()}`;
    const generationsDir = path.join(sessionDir, "generations");
    const stagingDir = path.join(generationsDir, `.staging-${randomUUID()}`);
    await mkdir(stagingDir, { mode: 0o700 });
    await chmod(stagingDir, 0o700);

    // On failure an incomplete staging directory or unpublished generation is
    // left orphaned. It is never referenced by CURRENT and can be cleaned later.
    await writeExclusive(
      path.join(stagingDir, "manifest.json"),
      Buffer.from(`${JSON.stringify(nextManifest, null, 2)}\n`),
    );
    const generationDir = path.join(generationsDir, generation);
    await rename(stagingDir, generationDir);
    await writeAtomicPointer(sessionDir, generation);
    return structuredClone(nextManifest);
  }
}

function validateSession(session) {
  if (!session || typeof session !== "object") {
    throw new SessionFileError("INVALID_SESSION", "native session identity is required");
  }
  return Object.fromEntries(
    IDENTITY_FIELDS.map((field) => [field, validateIdentifier(session[field], `session.${field}`)]),
  );
}

function validateIdentifier(value, label) {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024 || /[\u0000-\u001f]/u.test(value)) {
    throw new SessionFileError("INVALID_IDENTITY", `${label} must be a non-empty safe string`);
  }
  return value;
}

function validateAttachments(attachments, maxFileBytes, maxBatchBytes) {
  if (!Array.isArray(attachments)) {
    return [{ index: null, code: "INVALID_BATCH", message: "attachments must be an array" }];
  }
  const failures = [];
  const seen = new Map();
  let batchBytes = 0;
  attachments.forEach((attachment, index) => {
    if (!attachment || typeof attachment !== "object") {
      failures.push({ index, code: "INVALID_ATTACHMENT", message: "attachment must be an object" });
      return;
    }
    let providerFileId;
    try {
      providerFileId = validateIdentifier(attachment.providerFileId, "providerFileId");
    } catch (error) {
      failures.push({ index, code: "INVALID_PROVIDER_FILE_ID", message: error.message });
    }
    if (
      typeof attachment.filename !== "string"
      || attachment.filename.length === 0
      || Buffer.byteLength(attachment.filename) > 1024
      || /\u0000/u.test(attachment.filename)
    ) {
      failures.push({ index, providerFileId, code: "INVALID_FILENAME", message: "filename must be between 1 and 1024 UTF-8 bytes" });
    }
    if (typeof attachment.mime !== "string" || attachment.mime.length === 0 || /[\r\n\u0000]/u.test(attachment.mime)) {
      failures.push({ index, providerFileId, code: "INVALID_MIME", message: "mime must be a non-empty single-line string" });
    }
    if (!Buffer.isBuffer(attachment.buffer) && !(attachment.buffer instanceof Uint8Array)) {
      failures.push({ index, providerFileId, code: "INVALID_BUFFER", message: "buffer must be binary data" });
      return;
    }
    const size = attachment.buffer.byteLength;
    batchBytes += size;
    if (providerFileId) {
      const contentHash = digest(Buffer.from(attachment.buffer));
      const previousHash = seen.get(providerFileId);
      if (previousHash && previousHash !== contentHash) {
        failures.push({
          index,
          providerFileId,
          code: "PROVIDER_FILE_CONFLICT",
          message: "provider file ID occurs with different content in this batch",
        });
      } else if (!previousHash) {
        seen.set(providerFileId, contentHash);
      }
    }
    if (size > maxFileBytes) {
      failures.push({ index, providerFileId, code: "FILE_TOO_LARGE", message: `file exceeds ${maxFileBytes} bytes` });
    }
  });
  if (batchBytes > maxBatchBytes) {
    failures.push({ index: null, code: "BATCH_TOO_LARGE", message: `batch exceeds ${maxBatchBytes} bytes` });
  }
  return failures;
}

function prepareAttachment(workspaceId, attachment, index) {
  const workspaceKey = digest(workspaceId);
  const providerKey = digest(attachment.providerFileId);
  const safeName = safeFilename(attachment.filename);
  const handle = `input:${workspaceKey}:${providerKey}`;
  const buffer = Buffer.from(attachment.buffer);
  const contentHash = digest(buffer);
  return {
    index,
    buffer,
    entry: {
      handle,
      workspaceId,
      providerFileId: attachment.providerFileId,
      originalFilename: attachment.filename,
      filename: safeName,
      mime: attachment.mime,
      size: buffer.byteLength,
      sha256: contentHash,
      relativePath: `files/${contentHash}-${safeName}`,
    },
  };
}

function safeFilename(filename) {
  let value = path.basename(filename.replaceAll("\\", "/"));
  value = value.replace(/[\u0000-\u001f\u007f]/gu, "_").replace(/[^\p{L}\p{N}._ -]/gu, "_");
  if (value === "." || value === ".." || value.length === 0) value = "attachment";
  const encoded = Buffer.from(value);
  if (encoded.byteLength <= 180) return value;
  return encoded.subarray(0, 180).toString("utf8").replace(/\uFFFD+$/u, "") || "attachment";
}

function validateHandle(handle, prefix) {
  if (typeof handle !== "string" || !handle.startsWith(prefix) || handle.length > 256) {
    throw new SessionFileError("INVALID_HANDLE", `expected a ${prefix.slice(0, -1)} handle`);
  }
}

function sessionKey(identity) {
  return digest(IDENTITY_FIELDS.map((field) => identity[field]).join("\0"));
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function emptyManifest(identity) {
  return { version: MANIFEST_VERSION, session: identity, inputs: [], published: [], updatedAt: null };
}

function validateStoredManifest(manifest, identity) {
  if (!manifest || manifest.version !== MANIFEST_VERSION || !Array.isArray(manifest.inputs) || !Array.isArray(manifest.published)) {
    throw new SessionFileError("CORRUPT_MANIFEST", "session file manifest has an unsupported shape");
  }
  for (const field of IDENTITY_FIELDS) {
    if (manifest.session?.[field] !== identity[field]) {
      throw new SessionFileError("SESSION_MISMATCH", "manifest belongs to a different native session");
    }
  }
  for (const entry of manifest.inputs) {
    validateHandle(entry?.handle, "input:");
    if (typeof entry.relativePath !== "string" || !/^files\/[a-f0-9]{64}-[^/]+$/u.test(entry.relativePath)) {
      throw new SessionFileError("CORRUPT_MANIFEST", "manifest contains an invalid input path");
    }
  }
  for (const entry of manifest.published) validateHandle(entry?.handle, "output:");
}

async function ensurePrivateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new SessionFileError("UNSAFE_PATH", `expected a non-symlink directory: ${directory}`);
  }
  await chmod(directory, 0o700);
}

async function ensurePrivateRoot(root) {
  const parsed = path.parse(root);
  let current = parsed.root;
  for (const component of root.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try {
      const info = await lstat(current);
      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new SessionFileError("UNSAFE_PATH", `configured root has an unsafe path component: ${current}`);
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      await mkdir(current, { mode: 0o700 });
      const created = await lstat(current);
      if (!created.isDirectory() || created.isSymbolicLink()) {
        throw new SessionFileError("UNSAFE_PATH", `configured root has an unsafe path component: ${current}`);
      }
    }
  }
  if (await realpath(root) !== root) {
    throw new SessionFileError("UNSAFE_PATH", "configured root must not traverse symbolic links");
  }
  await chmod(root, 0o700);
}

async function assertDirectoryNoSymlink(directory) {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new SessionFileError("UNSAFE_PATH", `expected a non-symlink directory: ${directory}`);
  }
}

async function assertRegularFileNoSymlink(filePath) {
  const info = await lstat(filePath);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new SessionFileError("UNSAFE_PATH", `expected a non-symlink regular file: ${filePath}`);
  }
}

function containedPath(root, relative) {
  if (typeof relative !== "string" || path.isAbsolute(relative)) {
    throw new SessionFileError("UNSAFE_PATH", "path must be relative");
  }
  const candidate = path.resolve(root, relative);
  const difference = path.relative(path.resolve(root), candidate);
  if (difference === "" || difference === ".." || difference.startsWith(`..${path.sep}`) || path.isAbsolute(difference)) {
    throw new SessionFileError("UNSAFE_PATH", "path escapes its allowed root");
  }
  return candidate;
}

async function writeExclusive(filePath, bytes) {
  const handle = await open(
    filePath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await chmod(filePath, 0o600);
}

async function readFileNoSymlink(filePath, maxBytes) {
  const handle = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new SessionFileError("UNSAFE_PATH", "expected a regular file");
    if (info.size > maxBytes) throw new SessionFileError("FILE_TOO_LARGE", `stored file exceeds ${maxBytes} bytes`);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function verifyStoredBlob(filePath, entry) {
  let handle;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    if (error?.code === "ELOOP") {
      throw new SessionFileError("UNSAFE_PATH", "stored input must not be a symbolic link", { cause: error });
    }
    throw error;
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw new SessionFileError("UNSAFE_PATH", "stored input is not a regular file");
    if (opened.size !== entry.size) {
      throw new SessionFileError("CONTENT_CHANGED", "stored input size no longer matches its manifest");
    }
    const before = await lstat(filePath);
    if (!before.isFile() || before.isSymbolicLink() || before.dev !== opened.dev || before.ino !== opened.ino) {
      throw new SessionFileError("CONTENT_CHANGED", "stored input changed while it was being opened");
    }
    const bytes = await handle.readFile();
    if (digest(bytes) !== entry.sha256) {
      throw new SessionFileError("CONTENT_CHANGED", "stored input content no longer matches its manifest");
    }
    const after = await lstat(filePath);
    if (!after.isFile() || after.isSymbolicLink() || after.dev !== opened.dev || after.ino !== opened.ino) {
      throw new SessionFileError("CONTENT_CHANGED", "stored input changed during verification");
    }
  } finally {
    await handle.close();
  }
}

async function writeAtomicPointer(sessionDir, generation) {
  const temporary = path.join(sessionDir, `.CURRENT-${randomUUID()}`);
  await writeExclusive(temporary, Buffer.from(`${generation}\n`));
  await rename(temporary, path.join(sessionDir, "CURRENT"));
}

async function realpathAbsoluteDirectory(directory, label) {
  if (typeof directory !== "string" || !path.isAbsolute(directory)) {
    throw new SessionFileError("INVALID_ROOT", `${label} must be an absolute path`);
  }
  const canonical = await realpath(directory);
  const info = await stat(canonical);
  if (!info.isDirectory()) throw new SessionFileError("INVALID_ROOT", `${label} must be a directory`);
  return canonical;
}

async function inspectPublishedPath(allowedRoot, filePath) {
  const canonicalRoot = await realpathAbsoluteDirectory(allowedRoot, "allowedRoot");
  if (typeof filePath !== "string" || !path.isAbsolute(filePath)) {
    throw new SessionFileError("INVALID_PATH", "published file path must be absolute");
  }
  const canonicalFile = await realpath(filePath);
  const difference = path.relative(canonicalRoot, canonicalFile);
  if (difference === "" || difference === ".." || difference.startsWith(`..${path.sep}`) || path.isAbsolute(difference)) {
    throw new SessionFileError("UNSAFE_PATH", "published file escapes its allowed root");
  }
  const info = await stat(canonicalFile);
  if (!info.isFile()) throw new SessionFileError("INVALID_PATH", "published artifact must be a regular file");
  return { allowedRoot: canonicalRoot, path: canonicalFile, size: info.size };
}
