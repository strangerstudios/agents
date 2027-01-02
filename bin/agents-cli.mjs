#!/usr/bin/env node
/**
 * Stranger Agents CLI — manage chats, artifacts, skills, voices, config from the terminal.
 *
 * Auth: Set STRANGER_AGENTS_URL and STRANGER_AGENTS_API_KEY env vars, or pass --url / --key flags.
 *
 * Usage: agents-cli <resource> <action> [args] [--flags]
 */

import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, sep, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const AGENTS_URL = process.env.STRANGER_AGENTS_URL || "http://localhost:3017";
const AGENTS_API_KEY = process.env.STRANGER_AGENTS_API_KEY || "";

function getFlag(name) {
  const idx = process.argv.indexOf(`--${name}`);
  return (idx !== -1 && process.argv[idx + 1]) ? process.argv[idx + 1] : null;
}
function getUrl() { return getFlag("url") || AGENTS_URL; }
function getKey() { return getFlag("key") || AGENTS_API_KEY; }

function headers() {
  const h = { "Content-Type": "application/json" };
  const key = getKey();
  if (key) h["Authorization"] = `Bearer ${key}`;
  // Name the chat this runs in, so bundles published or updated here link to it.
  const thread = getFlag("link-thread") || process.env.STRANGER_AGENTS_THREAD_ID;
  if (thread) h["X-Agents-Thread"] = thread;
  if (process.env.HERDR_PANE_ID) h["X-Agents-Pane"] = process.env.HERDR_PANE_ID;
  return h;
}

async function api(method, path, body) {
  const opts = { method, headers: headers() };
  if (body) opts.body = JSON.stringify(body);
  const res = await fetch(`${getUrl()}${path}`, opts);
  if (!res.ok) { console.error(`Error ${res.status}: ${await res.text()}`); process.exit(1); }
  return res.json();
}

/** Walk a directory and return { relPath, absPath, size } for every file. */
function walkDir(rootDir) {
  const root = resolve(rootDir);
  const skip = new Set([".DS_Store", "Thumbs.db", ".git", "node_modules", ".next"]);
  const out = [];
  (function recurse(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        recurse(abs);
      } else if (entry.isFile()) {
        const rel = relative(root, abs).split(sep).join("/");
        out.push({ relPath: rel, absPath: abs, size: statSync(abs).size });
      }
    }
  })(root);
  return out;
}

/** POST/PATCH multipart form-data with files keyed as `file:<relPath>`. */
async function sendBundle(method, urlPath, { title, rootPath, visibility, files }) {
  const form = new FormData();
  if (title) form.append("title", title);
  if (rootPath) form.append("rootPath", rootPath);
  if (visibility) form.append("visibility", visibility);
  for (const f of files) {
    const buf = readFileSync(f.absPath);
    form.append(`file:${f.relPath}`, new Blob([buf]), f.relPath);
  }
  const h = headers();
  delete h["Content-Type"]; // fetch sets the right multipart boundary
  const res = await fetch(`${getUrl()}${urlPath}`, { method, headers: h, body: form });
  if (!res.ok) { console.error(`Error ${res.status}: ${await res.text()}`); process.exit(1); }
  return res.json();
}

const MB = 1024 * 1024;
/** Files above this size are streamed one per request instead of riding in the multipart upload. */
const STREAM_THRESHOLD_BYTES = 8 * MB;

/** Byte size like the server's envBytes ("20000000", "20mb", "1.5GB"). */
function parseBytes(raw, fallback) {
  const m = /^(\d+(?:\.\d+)?)\s*(b|kb|k|mb|m|gb|g)?$/i.exec((raw || "").trim());
  if (!m) return fallback;
  const unit = (m[2] || "b").toLowerCase();
  const mult = unit.startsWith("g") ? 1024 * MB : unit.startsWith("m") ? MB : unit.startsWith("k") ? 1024 : 1;
  const n = Math.floor(Number(m[1]) * mult);
  return n > 0 ? n : fallback;
}

/**
 * Split a directory upload: the root file and small files go in one multipart
 * request (kept under the server's PUBLISHED_ARTIFACT_MAX_BYTES, with headroom
 * for multipart framing); everything else is streamed with PUT files/<path>.
 */
function planUpload(files, rootPath, opts = {}) {
  const threshold = opts.threshold ?? STREAM_THRESHOLD_BYTES;
  const batchCap = opts.batchCap ?? Math.floor(parseBytes(process.env.PUBLISHED_ARTIFACT_MAX_BYTES, 20 * MB) * 0.95);
  const rootFile = files.find((f) => f.relPath === rootPath);
  if (rootFile && rootFile.size > batchCap) {
    throw new Error(`Root file ${rootPath} is ${rootFile.size} bytes; it must fit the ${batchCap}-byte multipart upload`);
  }
  const multipart = rootFile ? [rootFile] : [];
  const streamed = [];
  let bytes = rootFile ? rootFile.size : 0;
  for (const f of [...files].sort((a, b) => a.size - b.size || a.relPath.localeCompare(b.relPath))) {
    if (f === rootFile) continue;
    if (f.size <= threshold && bytes + f.size <= batchCap) {
      multipart.push(f);
      bytes += f.size;
    } else {
      streamed.push(f);
    }
  }
  streamed.sort((a, b) => a.relPath.localeCompare(b.relPath));
  // Fail before the bundle is created or replaced, not after.
  const fileCap = opts.fileCap ?? parseBytes(process.env.PUBLISHED_MEDIA_MAX_FILE_BYTES, 95 * MB);
  const tooBig = streamed.filter((f) => f.size > fileCap);
  if (tooBig.length) {
    throw new Error(`${tooBig.map((f) => `${f.relPath} (${f.size} bytes)`).join(", ")} over the ${fileCap}-byte per-file cap; nothing was uploaded. Re-encode, or set PUBLISHED_MEDIA_MAX_FILE_BYTES if the server allows more.`);
  }
  return { multipart, streamed };
}

function fmtBytes(n) {
  return n >= MB ? `${(n / MB).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;
}

/** PUT a file body with node:http(s) so the read stream's backpressure bounds memory (fetch buffered it). */
function streamPut(url, hdrs, absPath, size, onProgress) {
  return new Promise((resolvePut, rejectPut) => {
    const target = new URL(url);
    const req = (target.protocol === "https:" ? https : http).request(target, { method: "PUT", headers: hdrs }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { text += d; });
      res.on("end", () => resolvePut({ status: res.statusCode, text }));
      res.on("error", rejectPut);
    });
    req.on("error", rejectPut);
    const source = createReadStream(absPath, { highWaterMark: MB });
    let sent = 0;
    source.on("data", (chunk) => { sent += chunk.length; onProgress(sent, size); });
    source.on("error", (err) => req.destroy(err));
    source.pipe(req);
  });
}

/** Stream one local file to PUT /api/published-artifacts/<code>/files/<path>, with a progress line on stderr. */
async function putFile(code, relPath, absPath, { onFail } = {}) {
  const size = statSync(absPath).size;
  const started = Date.now();
  const tty = process.stderr.isTTY;
  let lastPct = -1;
  const h = headers();
  h["Content-Type"] = "application/octet-stream";
  h["Content-Length"] = String(size);
  const encoded = relPath.split("/").map(encodeURIComponent).join("/");
  const url = `${getUrl()}/api/published-artifacts/${encodeURIComponent(code)}/files/${encoded}`;
  let res;
  try {
    res = await streamPut(url, h, absPath, size, (sent) => {
      const pct = size ? Math.floor((sent / size) * 100) : 100;
      if (tty && pct !== lastPct) {
        lastPct = pct;
        process.stderr.write(`\r  uploading ${relPath} (${fmtBytes(size)}) ${pct}%`);
      }
    });
  } catch (err) {
    if (tty) process.stderr.write("\n");
    console.error(`Upload of ${relPath} failed: ${err.message}`);
    if (onFail) console.error(onFail);
    process.exit(1);
  }
  if (tty) process.stderr.write("\r\x1b[K");
  if (res.status < 200 || res.status >= 300) {
    console.error(`Error ${res.status} uploading ${relPath}: ${res.text}`);
    if (onFail) console.error(onFail);
    process.exit(1);
  }
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  process.stderr.write(`  uploaded ${relPath} (${fmtBytes(size)}) in ${secs}s\n`);
  return JSON.parse(res.text);
}

/** Stream each large file after the multipart request, then return fresh bundle metadata. */
async function putStreamed(code, streamed, result, onFail) {
  if (streamed.length === 0) return result;
  for (const f of streamed) await putFile(code, f.relPath, f.absPath, { onFail });
  return api("GET", `/api/published-artifacts/${code}`);
}

function readFlagFile(name) {
  const path = getFlag(name);
  return path ? readFileSync(path, "utf-8") : null;
}

function out(data) { console.log(JSON.stringify(data, null, 2)); }

const DRIVE_BOOL_FLAGS = new Set(["trashed", "no-cache", "overwrite"]);
const DRIVE_EXT_MIME = {
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".svg": "image/svg+xml", ".pdf": "application/pdf",
  ".json": "application/json", ".txt": "text/plain", ".md": "text/markdown",
  ".csv": "text/csv", ".zip": "application/zip",
};
const DRIVE_EXPORT_DEFAULT = {
  "application/vnd.google-apps.document": "text/plain",
  "application/vnd.google-apps.spreadsheet": "text/csv",
  "application/vnd.google-apps.presentation": "application/pdf",
};
const DRIVE_EXPORT_EXT = {
  "text/plain": ".txt", "text/markdown": ".md", "text/csv": ".csv", "text/html": ".html",
  "application/pdf": ".pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
};

function parseDriveArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      if (DRIVE_BOOL_FLAGS.has(key)) {
        flags[key] = true;
      } else if (i + 1 < argv.length) {
        flags[key] = argv[++i];
      }
    } else {
      pos.push(arg);
    }
  }
  return { pos, flags };
}

function escapeDriveQ(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function driveApiBase() {
  const base = (process.env.AGENTS_GOOGLE_API || "").trim().replace(/\/+$/, "");
  if (!base) {
    console.error("AGENTS_GOOGLE_API is not set. Connect Google in Settings → General and run from an isolated workspace session.");
    process.exit(1);
  }
  return base;
}

async function driveFetch(method, subPath, { query, body, headers: extraHeaders, raw = false } = {}) {
  const base = driveApiBase();
  const qs = query ? new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null)).toString() : "";
  const url = `${base}/${subPath}${qs ? `?${qs}` : ""}`;
  const reqHeaders = { ...(extraHeaders || {}) };
  if (body !== undefined && !reqHeaders["Content-Type"]) reqHeaders["Content-Type"] = "application/json";
  const res = await fetch(url, {
    method,
    headers: reqHeaders,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  if (!res.ok) {
    console.error(`Error ${res.status}: ${await res.text()}`);
    process.exit(1);
  }
  return raw ? res : res.json();
}

function isAllowedUploadUrl(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { return false; }
  if (u.protocol === "https:" && (u.hostname === "www.googleapis.com" || u.hostname.endsWith(".googleapis.com"))) return true;
  const allowLoopback = process.env.STRANGER_DRIVE_ALLOW_LOOPBACK_UPLOAD === "1" || !!process.env.GOOGLE_CONNECTION_FAKE_BASE?.trim();
  return allowLoopback && u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
}

function pruneDriveCache(cacheDir, keepFile, maxBytes) {
  if (!(maxBytes > 0)) return;
  let total = 0;
  const entries = [];
  for (const entry of readdirSync(cacheDir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name.includes(".tmp.")) continue;
    const abs = join(cacheDir, entry.name);
    try {
      const st = statSync(abs);
      total += st.size;
      if (abs !== keepFile) entries.push({ abs, size: st.size, mtimeMs: st.mtimeMs });
    } catch {}
  }
  if (total <= maxBytes) return;
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const item of entries) {
    if (total <= maxBytes) break;
    try {
      rmSync(item.abs, { force: true });
      total -= item.size;
    } catch {}
  }
}

async function streamResponseToFile(res, destPath) {
  if (!res.body) throw new Error("Empty response body from Drive download");
  const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}`;
  mkdirSync(dirname(destPath), { recursive: true });
  try {
    await pipeline(Readable.fromWeb(res.body), createWriteStream(tmpPath));
    renameSync(tmpPath, destPath);
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

async function handleDrive(subAction, argv) {
  const { pos, flags } = parseDriveArgs(argv);
  const fieldsList = "files(id,name,mimeType,size,modifiedTime,md5Checksum,parents,driveId,trashed,webViewLink),nextPageToken";
  const fieldsOne = "id,name,mimeType,size,modifiedTime,md5Checksum,parents,driveId,trashed,webViewLink";

  if (subAction === "drives") {
    out(await driveFetch("GET", "drive/drives", {
      query: { pageSize: flags.limit || "50", fields: "drives(id,name),nextPageToken" },
    }));
    return;
  }

  if (subAction === "ls") {
    const folderId = pos[0];
    const clauses = [];
    if (!flags.trashed) clauses.push("trashed = false");
    if (folderId) clauses.push(`'${escapeDriveQ(folderId)}' in parents`);
    out(await driveFetch("GET", "drive/files", {
      query: {
        q: clauses.length ? clauses.join(" and ") : undefined,
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
        corpora: flags.drive ? "drive" : "allDrives",
        driveId: flags.drive,
        pageSize: flags.limit || "50",
        orderBy: "folder,name",
        fields: fieldsList,
      },
    }));
    return;
  }

  if (subAction === "search") {
    const queryText = pos[0];
    if (!queryText) {
      console.error("Usage: agents-cli drive search <query> [--folder <id>] [--drive <id>] [--mime <prefix>] [--limit N]");
      process.exit(1);
    }
    const esc = escapeDriveQ(queryText);
    const clauses = [`(name contains '${esc}' or fullText contains '${esc}')`];
    if (!flags.trashed) clauses.push("trashed = false");
    if (flags.folder) clauses.push(`'${escapeDriveQ(flags.folder)}' in parents`);
    if (flags.mime) clauses.push(`mimeType contains '${escapeDriveQ(flags.mime)}'`);
    out(await driveFetch("GET", "drive/files", {
      query: {
        q: clauses.join(" and "),
        supportsAllDrives: "true",
        includeItemsFromAllDrives: "true",
        corpora: flags.drive ? "drive" : "allDrives",
        driveId: flags.drive,
        pageSize: flags.limit || "50",
        fields: fieldsList,
      },
    }));
    return;
  }

  if (subAction === "info" && pos[0]) {
    out(await driveFetch("GET", `drive/files/${encodeURIComponent(pos[0])}`, {
      query: { supportsAllDrives: "true", fields: fieldsOne },
    }));
    return;
  }

  if (subAction === "pull" && pos[0]) {
    const fileId = pos[0];
    const meta = await driveFetch("GET", `drive/files/${encodeURIComponent(fileId)}`, {
      query: { supportsAllDrives: "true", fields: "id,name,mimeType,size,md5Checksum" },
    });
    let exportMime = flags.export || null;
    if (!exportMime && typeof meta.mimeType === "string" && meta.mimeType.startsWith("application/vnd.google-apps.")) {
      exportMime = DRIVE_EXPORT_DEFAULT[meta.mimeType] || null;
      if (!exportMime) {
        console.error(`File "${meta.name}" is a Google Workspace item (${meta.mimeType}). Pass --export <mimeType> (e.g. application/pdf).`);
        process.exit(1);
      }
    }
    const safeName = basename((meta.name || fileId).replace(/[/\\]/g, "_")) || fileId;
    const exportExt = exportMime ? (DRIVE_EXPORT_EXT[exportMime] || "") : "";
    const defaultName = exportExt && !safeName.toLowerCase().endsWith(exportExt) ? `${safeName}${exportExt}` : safeName;
    let destPath = pos[1] ? resolve(pos[1]) : resolve(defaultName);
    if (existsSync(destPath) && statSync(destPath).isDirectory()) {
      destPath = join(destPath, defaultName);
    }

    if (!exportMime && meta.md5Checksum && !flags["no-cache"]) {
      const cacheDir = process.env.STRANGER_DRIVE_CACHE_DIR || join(homedir(), ".cache", "stranger-drive");
      const cacheKey = `${fileId.replace(/[^A-Za-z0-9_-]/g, "_")}_${meta.md5Checksum.replace(/[^A-Za-z0-9_-]/g, "")}`;
      const cacheFile = join(cacheDir, cacheKey);
      if (existsSync(cacheFile)) {
        try { const now = new Date(); utimesSync(cacheFile, now, now); } catch {}
        mkdirSync(dirname(destPath), { recursive: true });
        copyFileSync(cacheFile, destPath);
        out({ fileId, name: meta.name, path: destPath, bytes: statSync(destPath).size, cached: true });
        return;
      }
      const res = await driveFetch("GET", `drive/files/${encodeURIComponent(fileId)}`, {
        query: { alt: "media", supportsAllDrives: "true" },
        raw: true,
      });
      await streamResponseToFile(res, cacheFile);
      const rawMax = process.env.STRANGER_DRIVE_CACHE_MAX_BYTES?.trim();
      const maxBytes = rawMax === "0" ? 0 : parseBytes(rawMax, 10 * 1024 * MB);
      pruneDriveCache(cacheDir, cacheFile, maxBytes);
      mkdirSync(dirname(destPath), { recursive: true });
      copyFileSync(cacheFile, destPath);
      out({ fileId, name: meta.name, path: destPath, bytes: statSync(destPath).size, cached: false });
      return;
    }

    const res = exportMime
      ? await driveFetch("GET", `drive/files/${encodeURIComponent(fileId)}/export`, { query: { mimeType: exportMime }, raw: true })
      : await driveFetch("GET", `drive/files/${encodeURIComponent(fileId)}`, { query: { alt: "media", supportsAllDrives: "true" }, raw: true });
    await streamResponseToFile(res, destPath);
    out({
      fileId,
      name: meta.name,
      path: destPath,
      bytes: statSync(destPath).size,
      cached: false,
      ...(exportMime ? { exportedAs: exportMime } : {}),
    });
    return;
  }

  if (subAction === "push" && pos[0]) {
    const absPath = resolve(pos[0]);
    if (!existsSync(absPath) || !statSync(absPath).isFile()) {
      console.error(`File not found: ${pos[0]}`);
      process.exit(1);
    }
    const size = statSync(absPath).size;
    const name = flags.name || basename(absPath);
    const mime = flags.mime || DRIVE_EXT_MIME[extname(name).toLowerCase()] || "application/octet-stream";
    let targetId = flags.update || null;

    if (!targetId) {
      if (!flags.folder) {
        console.error("Pass --folder <folderId> (for new uploads) or --update <fileId> (to overwrite an existing file).");
        process.exit(1);
      }
      const existing = await driveFetch("GET", "drive/files", {
        query: {
          q: `'${escapeDriveQ(flags.folder)}' in parents and name = '${escapeDriveQ(name)}' and trashed = false`,
          supportsAllDrives: "true",
          includeItemsFromAllDrives: "true",
          corpora: "allDrives",
          pageSize: "5",
          fields: "files(id,name)",
        },
      });
      const hit = Array.isArray(existing.files) ? existing.files[0] : null;
      if (hit) {
        if (!flags.overwrite) {
          console.error(`"${name}" already exists in that folder (id: ${hit.id}). Pass --overwrite or --update ${hit.id} to replace it.`);
          process.exit(1);
        }
        targetId = hit.id;
      }
    }

    const initPath = targetId ? `drive-upload/files/${encodeURIComponent(targetId)}` : "drive-upload/files";
    const initMethod = targetId ? "PATCH" : "POST";
    const initBody = targetId
      ? (flags.name ? { name: flags.name } : {})
      : { name, parents: [flags.folder], mimeType: mime };
    const initRes = await driveFetch(initMethod, initPath, {
      query: { uploadType: "resumable", supportsAllDrives: "true", fields: fieldsOne },
      headers: {
        "Content-Type": "application/json",
        "X-Upload-Content-Type": mime,
        "X-Upload-Content-Length": String(size),
      },
      body: initBody,
      raw: true,
    });
    const uploadUrl = initRes.headers.get("location");
    if (!uploadUrl || !isAllowedUploadUrl(uploadUrl)) {
      console.error(`Drive resumable upload init returned an unexpected Location header: ${uploadUrl || "(missing)"}`);
      process.exit(1);
    }

    const tty = process.stderr.isTTY;
    let lastPct = -1;
    const putRes = await streamPut(
      uploadUrl,
      { "Content-Type": mime, "Content-Length": String(size) },
      absPath,
      size,
      (sent) => {
        const pct = size ? Math.floor((sent / size) * 100) : 100;
        if (tty && pct !== lastPct) {
          lastPct = pct;
          process.stderr.write(`\r  uploading ${name} (${fmtBytes(size)}) ${pct}%`);
        }
      },
    );
    if (tty) process.stderr.write("\r\x1b[K");
    if (putRes.status < 200 || putRes.status >= 300) {
      console.error(`Error ${putRes.status} uploading ${name}: ${putRes.text}`);
      process.exit(1);
    }
    try { out(JSON.parse(putRes.text)); } catch { out({ ok: true, status: putRes.status, body: putRes.text }); }
    return;
  }

  if (subAction === "mkdir" && pos[0]) {
    const body = { name: pos[0], mimeType: "application/vnd.google-apps.folder" };
    if (flags.folder) body.parents = [flags.folder];
    out(await driveFetch("POST", "drive/files", {
      query: { supportsAllDrives: "true", fields: fieldsOne },
      body,
    }));
    return;
  }

  if (subAction === "mv" && pos[0] && (flags.name || flags.to)) {
    const fileId = pos[0];
    let removeParents;
    if (flags.to) {
      const cur = await driveFetch("GET", `drive/files/${encodeURIComponent(fileId)}`, {
        query: { supportsAllDrives: "true", fields: "parents" },
      });
      if (Array.isArray(cur.parents) && cur.parents.length) removeParents = cur.parents.join(",");
    }
    out(await driveFetch("PATCH", `drive/files/${encodeURIComponent(fileId)}`, {
      query: {
        supportsAllDrives: "true",
        addParents: flags.to,
        removeParents,
        fields: fieldsOne,
      },
      body: flags.name ? { name: flags.name } : {},
    }));
    return;
  }

  if (subAction === "trash" && pos[0]) {
    out(await driveFetch("PATCH", `drive/files/${encodeURIComponent(pos[0])}`, {
      query: { supportsAllDrives: "true", fields: "id,name,trashed" },
      body: { trashed: true },
    }));
    return;
  }

  if (subAction === "restore" && pos[0]) {
    out(await driveFetch("PATCH", `drive/files/${encodeURIComponent(pos[0])}`, {
      query: { supportsAllDrives: "true", fields: "id,name,trashed" },
      body: { trashed: false },
    }));
    return;
  }

  console.error("Usage: agents-cli drive <drives|ls|search|info|pull|push|mkdir|mv|trash|restore> [args] [--flags]");
  process.exit(1);
}

const SHOW_VIEWS = new Set(["files", "artifacts", "changed", "decisions", "browser"]);
const SHOW_VALUE_FLAGS = new Set(["view", "thread", "url", "key", "link-thread"]);

/**
 * Parse `agents-cli show` arguments:
 *   agents-cli show <path> [--fullscreen|--exit-fullscreen] [--thread <id>]
 *   agents-cli show --view <files|artifacts|changed|decisions|browser> [--fullscreen|--exit-fullscreen] [--thread <id>]
 *   agents-cli show --fullscreen|--exit-fullscreen [--thread <id>]
 *
 * Requires STRANGER_AGENTS_URL and STRANGER_AGENTS_API_KEY (or --url / --key),
 * matching other agents-cli commands; without --thread, targets `current` and
 * relies on X-Agents-Thread (STRANGER_AGENTS_THREAD_ID) / X-Agents-Pane (HERDR_PANE_ID).
 */
function parseShowArgs(argv) {
  const pos = [];
  const flags = {};
  let fullscreen;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      if (key === "fullscreen") {
        if (fullscreen === false) return { error: "Pass either --fullscreen or --exit-fullscreen, not both." };
        fullscreen = true;
      } else if (key === "exit-fullscreen" || key === "no-fullscreen") {
        if (fullscreen === true) return { error: "Pass either --fullscreen or --exit-fullscreen, not both." };
        fullscreen = false;
      } else if (SHOW_VALUE_FLAGS.has(key)) {
        if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) {
          return { error: `Flag --${key} requires a value.` };
        }
        flags[key] = argv[++i];
      } else {
        return { error: `Unknown flag for show: ${arg}` };
      }
    } else {
      pos.push(arg);
    }
  }

  if (flags.view && pos.length > 0) {
    return { error: "Pass either a file <path> or --view <view>, not both." };
  }
  if (!flags.view && pos.length === 0 && fullscreen === undefined) {
    return { error: "Usage: agents-cli show <path> | --view <files|artifacts|changed|decisions|browser> | --fullscreen | --exit-fullscreen [--thread <id>]" };
  }
  if (pos.length > 1) {
    return { error: "Too many positional arguments. Usage: agents-cli show <path> [--fullscreen|--exit-fullscreen] [--thread <id>]" };
  }

  const threadId = flags.thread || "current";
  if (flags.view) {
    if (!SHOW_VIEWS.has(flags.view)) {
      return { error: `Invalid view "${flags.view}". Expected one of: files, artifacts, changed, decisions, browser.` };
    }
    return {
      threadId,
      body: {
        action: "show_view",
        view: flags.view,
        ...(fullscreen !== undefined ? { fullscreen } : {}),
      },
    };
  }

  if (pos.length === 0) {
    return { threadId, body: { action: "set_fullscreen", fullscreen } };
  }

  const rawPath = pos[0];
  const resolvedPath = /^file:\/\//i.test(rawPath) ? rawPath : resolve(process.cwd(), rawPath);
  return {
    threadId,
    body: {
      action: "open_file",
      path: resolvedPath,
      ...(fullscreen !== undefined ? { fullscreen } : {}),
    },
  };
}

const [,, resource, action, ...rest] = process.argv;
const positional = rest.filter((a, i) => !a.startsWith("--") && (i === 0 || !rest[i - 1]?.startsWith("--")));

async function main() {
  if (!resource || resource === "help" || resource === "--help") {
    console.log(`
Stranger Agents CLI — manage your Stranger Agents instance from the command line.

Usage: agents-cli <resource> <action> [args] [--flags]

Resources:
  threads               List, get, send messages, delete threads
  artifacts             List, get, update artifacts in a thread
  published-artifacts   Publish artifacts to a shareable /artifacts/<code> URL (admin)
  skills                List, get, create, update, delete skills
  voices                List, create, delete voice profiles
  config                Get/set instance configuration (admin)
  settings              Get/set user settings
  users                 List/create users (admin)
  api-keys              List, create, delete API keys (--scopes jobs:worker,artifacts:publish)
  jobs                  Background jobs: types, list, get, enqueue <type> --input JSON, cancel
  models                List available models
  chat                  Stream a chat message
  show                  Open a file or switch the 3rd-column workspace panel view in the active chat
  feeds                 Manage per-agent feed subscriptions + research
  drive                 Browse, download (cached), upload, move, and Trash Google Drive files (uses AGENTS_GOOGLE_API)
  health tools          Which chat tools are hidden for missing config (admin; exit 2 if any)

Published artifacts (bundles served at /artifacts/<short-code>):
  published-artifacts list [--visibility public|private|all] [--q "search"]
  published-artifacts get <short-code> [--files]
  published-artifacts publish --dir <path> [--title ...] [--root index.html] [--visibility ...]
  published-artifacts publish --file <path> [--title ...] [--root ...] [--visibility ...]
  published-artifacts publish --thread <id> [--paths a,b,c] [--root ...] [--title ...]
  published-artifacts update <code> --dir <path>                  (replace whole bundle)
  published-artifacts update <code> --file <new> --path <bundle/path>   (swap one text file)
  published-artifacts put <code> <local-file> [--path <bundle/path>]    (stream one file, any type)
  published-artifacts rm <code> <bundle/path>                     (remove one file)
  published-artifacts update <code> --republish                   (re-snapshot from thread)
  published-artifacts update <code> [--title ...] [--root ...] [--visibility ...]
  published-artifacts delete <short-code>
  published-artifacts search "query" [--limit N]
  published-artifacts link <code> [--link-thread <id>]          (show it in a chat's Artifacts view)

  Inside a harness session's terminal, publish/update/put also link the bundle
  to that session's chat (via HERDR_PANE_ID); --link-thread or
  STRANGER_AGENTS_THREAD_ID names a chat explicitly.

  --dir uploads files over 8 MB (and anything past the multipart cap) one at a
  time through PUT /api/published-artifacts/<code>/files/<path>, so a long video
  just works. One file is capped at PUBLISHED_MEDIA_MAX_FILE_BYTES (default 95 MB,
  under Cloudflare's ~100 MB request limit), a bundle at PUBLISHED_MEDIA_MAX_BYTES
  (default 250 MB).

Feeds:
  feeds sub <agent> <url>                       Subscribe agent to a feed (resolves URL)
  feeds unsub <agent> <feed-url>                Unsubscribe (by feed URL)
  feeds list <agent>                            List an agent's subscriptions
  feeds refresh [agent]                         Refresh feeds (all if no agent)
  feeds items <agent> [--unseen] [--min=N]      List items for agent (min interest)
  feeds process <agent> <item-id> <depth>       skim | read | deep
  feeds run [agent] [--skim=N --read=M --deep=K --watch=W]  Run skim → read → deep (→ watch) passes
  feeds notes <agent> [--type=X]                List notes (summary|highlight|take)
  feeds sync-agents                             Re-sync agents cache from filesystem

Drive (Google Drive via AGENTS_GOOGLE_API in workspace sessions):
  drive drives                                  List Shared Drives you can access
  drive ls [folderId] [--drive <id>] [--limit N] [--trashed]
  drive search <query> [--folder <id>] [--drive <id>] [--mime <prefix>]
  drive info <fileId>                           Get file metadata (size, md5Checksum, parents)
  drive pull <fileId> [destPath] [--export <mime>] [--no-cache]
  drive push <localPath> --folder <id> [--name <n>] [--mime <t>] [--overwrite] [--update <id>]
  drive mkdir <name> [--folder <id>]            Create a folder
  drive mv <fileId> [--name <n>] [--to <id>]    Rename and/or move a file
  drive trash <fileId> / restore <fileId>       Move to or restore from Trash (no permanent delete)

Show (3rd-column workspace UI control; requires STRANGER_AGENTS_URL + STRANGER_AGENTS_API_KEY):
  show <path> [--fullscreen|--exit-fullscreen] [--thread <id>]
                                                Open a workspace file in the chat's 3rd column (optionally full screen)
  show --view <files|artifacts|changed|decisions|browser> [--fullscreen|--exit-fullscreen] [--thread <id>]
                                                Switch the chat's 3rd-column workspace panel view (optionally full screen)
  show --fullscreen | --exit-fullscreen [--thread <id>]
                                                Enter or exit full-screen mode on the active 3rd-column panel

  Without --thread, targets the current session chat via STRANGER_AGENTS_THREAD_ID
  or HERDR_PANE_ID (sent as X-Agents-Thread / X-Agents-Pane to /api/threads/current/ui-action).

Environment:
  STRANGER_AGENTS_URL      Base URL (default: http://localhost:3017)
  STRANGER_AGENTS_API_KEY  API key for authentication

Flags:
  --url <url>    Override STRANGER_AGENTS_URL
  --key <key>    Override STRANGER_AGENTS_API_KEY
  --file <path>  Read content from file
  --name <name>  Name parameter
  --model <id>   Model parameter
`);
    return;
  }

  switch (resource) {
    case "threads": {
      if (action === "list") out(await api("GET", "/api/threads"));
      else if (action === "get" && positional[0]) out(await api("GET", `/api/threads/${positional[0]}`));
      else if (action === "send" && positional[0] && positional[1]) await streamChat(positional[0], positional[1], getFlag("model") || "auto");
      else if (action === "delete" && positional[0]) out(await api("DELETE", `/api/threads/${positional[0]}`));
      else console.error("Usage: agents-cli threads <list|get|send|delete> [id] [message]");
      break;
    }
    case "artifacts": {
      if (action === "list" && positional[0]) out(await api("GET", `/api/threads/${positional[0]}/artifacts`));
      else if (action === "get" && positional[0] && positional[1]) {
        const data = await api("GET", `/api/threads/${positional[0]}/artifacts`);
        const art = data.find((a) => a.path === positional[1] || a.id === positional[1]);
        if (!art) { console.error("Not found"); process.exit(1); }
        if (process.stdout.isTTY) out(art);
        else process.stdout.write(art.content || "");
      } else if (action === "update" && positional[0] && positional[1]) {
        const content = readFlagFile("file") || positional[2];
        if (!content) { console.error("Provide content via --file or as 3rd arg"); process.exit(1); }
        out(await api("POST", `/api/threads/${positional[0]}/artifacts`, { path: positional[1], title: positional[1], content }));
      } else console.error("Usage: agents-cli artifacts <list|get|update> <thread-id> [path] [--file content.md]");
      break;
    }
    case "published-artifacts": {
      if (action === "list") {
        const qs = new URLSearchParams();
        const v = getFlag("visibility"); if (v) qs.set("visibility", v);
        const q = getFlag("q"); if (q) qs.set("q", q);
        const limit = getFlag("limit"); if (limit) qs.set("limit", limit);
        const tail = qs.toString() ? `?${qs}` : "";
        out(await api("GET", `/api/published-artifacts${tail}`));
      } else if (action === "get" && positional[0]) {
        const qs = process.argv.includes("--files") ? "?files=1" : "";
        out(await api("GET", `/api/published-artifacts/${positional[0]}${qs}`));
      } else if (action === "search" && positional[0]) {
        const qs = new URLSearchParams({ q: positional[0] });
        const limit = getFlag("limit"); if (limit) qs.set("limit", limit);
        out(await api("GET", `/api/published-artifacts/search?${qs}`));
      } else if (action === "publish") {
        const dir = getFlag("dir");
        const title = getFlag("title");
        const visibility = getFlag("visibility");
        const rootPath = getFlag("root") || getFlag("root-path");

        let result;
        if (dir) {
          // Bundle: walk the directory and post multipart.
          const files = walkDir(dir);
          if (files.length === 0) { console.error(`No files under ${dir}`); process.exit(1); }
          const root = rootPath || (files.some(f => f.relPath === "index.html") ? "index.html" : files[0].relPath);
          if (!files.some(f => f.relPath === root)) {
            console.error(`Root file "${root}" not in --dir. Files found: ${files.map(f=>f.relPath).join(", ")}`);
            process.exit(1);
          }
          const { multipart, streamed } = planUpload(files, root);
          result = await sendBundle("POST", "/api/published-artifacts", { title, rootPath: root, visibility, files: multipart });
          result = await putStreamed(result.shortCode, streamed, result,
            `Bundle ${result.shortCode} exists without this file. Finish with: agents-cli published-artifacts update ${result.shortCode} --dir ${dir}`);
        } else if (getFlag("file")) {
          // Single-file content via JSON.
          const content = readFlagFile("file");
          const body = { content, title, visibility };
          if (rootPath) body.rootPath = rootPath;
          result = await api("POST", "/api/published-artifacts", body);
        } else if (getFlag("thread")) {
          // Bundle from a thread (server pulls from DB).
          const body = { sourceThreadId: getFlag("thread"), title, visibility };
          if (rootPath) body.rootPath = rootPath;
          const pathsCsv = getFlag("paths");
          if (pathsCsv) body.paths = pathsCsv.split(",").map(s => s.trim()).filter(Boolean);
          result = await api("POST", "/api/published-artifacts", body);
        } else {
          console.error("publish requires --dir <path>, --file <path>, or --thread <id>");
          process.exit(1);
        }

        if (process.stdout.isTTY) {
          out(result);
        } else {
          console.log(`${getUrl()}${result.url}`);
        }
      } else if (action === "update" && positional[0]) {
        const code = positional[0];
        const dir = getFlag("dir");
        const title = getFlag("title");
        const rootPath = getFlag("root") || getFlag("root-path");
        const visibility = getFlag("visibility");

        if (dir) {
          // Multipart re-upload of the entire bundle.
          const files = walkDir(dir);
          if (files.length === 0) { console.error(`No files under ${dir}`); process.exit(1); }
          const root = rootPath || (await api("GET", `/api/published-artifacts/${code}`)).rootPath;
          if (!files.some(f => f.relPath === root)) {
            console.error(`Root file "${root}" not in --dir (pass --root to change it)`);
            process.exit(1);
          }
          const { multipart, streamed } = planUpload(files, root);
          const result = await sendBundle("PATCH", `/api/published-artifacts/${code}`, { title, rootPath, visibility, files: multipart });
          out(await putStreamed(code, streamed, result,
            `Bundle ${code} was replaced without this file. Retry with: agents-cli published-artifacts update ${code} --dir ${dir}`));
        } else if (getFlag("file") && getFlag("path")) {
          // Single-file swap: PATCH JSON with paths map.
          const content = readFlagFile("file");
          const body = { paths: { [getFlag("path")]: content } };
          if (title) body.title = title;
          if (rootPath) body.rootPath = rootPath;
          if (visibility) body.visibility = visibility;
          out(await api("PATCH", `/api/published-artifacts/${code}`, body));
        } else if (process.argv.includes("--republish")) {
          const body = { republish: true };
          if (title) body.title = title;
          if (rootPath) body.rootPath = rootPath;
          if (visibility) body.visibility = visibility;
          out(await api("PATCH", `/api/published-artifacts/${code}`, body));
        } else {
          const body = {};
          if (title) body.title = title;
          if (rootPath) body.rootPath = rootPath;
          if (visibility) body.visibility = visibility;
          if (!Object.keys(body).length) {
            console.error("Provide --dir, --file + --path, --republish, or --title/--root/--visibility");
            process.exit(1);
          }
          out(await api("PATCH", `/api/published-artifacts/${code}`, body));
        }
      } else if (action === "put" && positional[0] && positional[1]) {
        const local = positional[1];
        if (!statSync(local).isFile()) { console.error(`${local} is not a file`); process.exit(1); }
        out(await putFile(positional[0], getFlag("path") || basename(local), local));
      } else if (action === "rm" && positional[0] && positional[1]) {
        const encoded = positional[1].split("/").map(encodeURIComponent).join("/");
        out(await api("DELETE", `/api/published-artifacts/${encodeURIComponent(positional[0])}/files/${encoded}`));
      } else if (action === "delete" && positional[0]) {
        out(await api("DELETE", `/api/published-artifacts/${positional[0]}`));
      } else if (action === "link" && positional[0]) {
        out(await api("POST", `/api/published-artifacts/${encodeURIComponent(positional[0])}/link`, {}));
      } else {
        console.error("Usage: agents-cli published-artifacts <list|get|publish|update|put|rm|delete|search|link> [...]");
      }
      break;
    }
    case "skills": {
      if (action === "list") out(await api("GET", "/api/skills"));
      else if (action === "get" && positional[0]) {
        const data = await api("GET", `/api/skills?id=${positional[0]}`);
        if (process.stdout.isTTY) out(data);
        else process.stdout.write(data.content || "");
      } else if (action === "create" && positional[0]) {
        const content = readFlagFile("file"); if (!content) { console.error("--file required"); process.exit(1); }
        out(await api("POST", "/api/skills", { id: positional[0], content }));
      } else if (action === "update" && positional[0]) {
        const content = readFlagFile("file"); if (!content) { console.error("--file required"); process.exit(1); }
        out(await api("PATCH", `/api/skills?id=${positional[0]}`, { content }));
      } else if (action === "delete" && positional[0]) out(await api("DELETE", `/api/skills?id=${positional[0]}`));
      else console.error("Usage: agents-cli skills <list|get|create|update|delete> [id] [--file skill.md]");
      break;
    }
    case "voices": {
      if (action === "list") out(await api("GET", "/api/plugins/voices"));
      else if (action === "create" && positional[0]) {
        const content = readFlagFile("file"); if (!content) { console.error("--file required"); process.exit(1); }
        out(await api("POST", "/api/plugins/voices", { id: positional[0], content }));
      } else if (action === "delete" && positional[0]) out(await api("DELETE", `/api/plugins/voices?id=${positional[0]}`));
      else console.error("Usage: agents-cli voices <list|create|delete> [id] [--file voice.md]");
      break;
    }
    case "config": {
      if (action === "get") out(await api("GET", "/api/manage/config"));
      else if (action === "set") {
        const body = {};
        const m = getFlag("models"); if (m) body.models = JSON.parse(readFileSync(m, "utf-8"));
        const b = getFlag("branding"); if (b) body.branding = JSON.parse(readFileSync(b, "utf-8"));
        const p = getFlag("plugins"); if (p) body.plugins = JSON.parse(readFileSync(p, "utf-8"));
        if (!Object.keys(body).length) { console.error("Provide --models, --branding, or --plugins"); process.exit(1); }
        out(await api("PATCH", "/api/manage/config", body));
      } else console.error("Usage: agents-cli config <get|set> [--models file.json]");
      break;
    }
    case "settings": {
      const qs = getFlag("email") ? `?email=${encodeURIComponent(getFlag("email"))}` : "";
      if (action === "get") out(await api("GET", `/api/manage/settings${qs}`));
      else if (action === "set") {
        const body = {};
        for (const [flag, key] of [["name","name"],["model","defaultModel"],["voice","voiceProfile"],["tool-profile","toolProfile"],["role","role"]]) {
          const v = getFlag(flag); if (v) body[key] = v;
        }
        out(await api("PATCH", `/api/manage/settings${qs}`, body));
      } else console.error("Usage: agents-cli settings <get|set> [--name X] [--model X]");
      break;
    }
    case "users": {
      if (action === "list") out(await api("GET", "/api/manage/users"));
      else if (action === "create") {
        const email = positional[0] || getFlag("email");
        if (!email) { console.error("Provide email"); process.exit(1); }
        out(await api("POST", "/api/manage/users", { email, name: getFlag("name"), role: getFlag("role"), toolProfile: getFlag("tool-profile") }));
      } else console.error("Usage: agents-cli users <list|create> [email]");
      break;
    }
    case "api-keys": {
      if (action === "list") out(await api("GET", "/api/auth/api-keys"));
      else if (action === "create") {
        const scopes = (getFlag("scopes") || "").split(",").map((x) => x.trim()).filter(Boolean);
        const data = await api("POST", "/api/auth/api-keys", { name: getFlag("name") || "CLI Key", ...(scopes.length ? { scopes } : {}) });
        const envName = scopes.includes("jobs:worker") ? "STRANGER_AGENTS_WORKER_KEY" : "STRANGER_AGENTS_API_KEY";
        console.log(`\n  Key:    ${data.key}\n  Name:   ${data.name}${scopes.length ? `\n  Scopes: ${scopes.join(",")}` : ""}\n\n  Save this key — it will not be shown again.\n  export ${envName}="${data.key}"\n`);
      } else if (action === "delete" && positional[0]) out(await api("DELETE", `/api/auth/api-keys?id=${positional[0]}`));
      else console.error("Usage: agents-cli api-keys <list|create|delete> [id] [--name X] [--scopes jobs:worker,artifacts:publish]");
      break;
    }
    case "jobs": {
      if (action === "types") out(await api("GET", "/api/jobs/types"));
      else if (action === "list") {
        const q = new URLSearchParams();
        if (getFlag("thread")) q.set("thread", getFlag("thread"));
        if (getFlag("status")) q.set("status", getFlag("status"));
        if (process.argv.includes("--all")) q.set("all", "1");
        out(await api("GET", `/api/jobs${q.size ? `?${q}` : ""}`));
      } else if (action === "get" && positional[0]) out(await api("GET", `/api/jobs/${positional[0]}`));
      else if (action === "cancel" && positional[0]) out(await api("POST", `/api/jobs/${positional[0]}/cancel`));
      else if (action === "enqueue" && positional[0]) {
        const inputRaw = getFlag("input") || readFlagFile("input-file") || "{}";
        let input;
        try { input = JSON.parse(inputRaw); } catch { console.error("--input must be JSON"); process.exit(1); }
        out(await api("POST", "/api/jobs", { type: positional[0], input, title: getFlag("title") || undefined, threadId: getFlag("thread") || undefined }));
      } else console.error("Usage: agents-cli jobs <types|list|get|cancel|enqueue> [id|type] [--input JSON] [--title X] [--thread ID] [--status a,b] [--all]");
      break;
    }
    case "health": {
      if (action !== "tools") { console.error("Usage: agents-cli health tools [--json]"); process.exit(1); }
      const report = await api("GET", "/api/health/tools");
      if (process.argv.includes("--json")) out(report);
      else {
        for (const req of report.requirements || []) {
          const line = req.ok ? "ok    " : "HIDDEN";
          console.log(`${line} ${req.label} [${req.plugin}] tools: ${req.tools.join(", ")}`);
          if (!req.ok) console.log(`       missing: ${req.missing.join(", ")}${req.hint ? `\n       fix: ${req.hint}` : ""}`);
        }
        console.log(report.ok ? "All declared tools are configured." : `${report.hiddenTools.length} tool(s) hidden from chat.`);
      }
      if (!report.ok) process.exit(2);
      break;
    }
    case "models": { out(await api("GET", "/api/models")); break; }
    case "feeds": {
      if (action === "sub" && positional[0] && positional[1]) {
        const priority = getFlag("priority");
        out(await api("POST", "/api/feeds", {
          agentSlug: positional[0],
          url: positional[1],
          ...(priority ? { priority: parseInt(priority, 10) } : {}),
        }));
      } else if (action === "unsub" && positional[0] && positional[1]) {
        const target = positional[1];
        const qs = /^\d+$/.test(target)
          ? `agent=${encodeURIComponent(positional[0])}&feedId=${target}`
          : `agent=${encodeURIComponent(positional[0])}&feedUrl=${encodeURIComponent(target)}`;
        out(await api("DELETE", `/api/feeds?${qs}`));
      } else if (action === "list" && positional[0]) {
        out(await api("GET", `/api/feeds?agent=${encodeURIComponent(positional[0])}`));
      } else if (action === "refresh") {
        const body = positional[0] ? { agentSlug: positional[0] } : {};
        out(await api("POST", "/api/feeds/refresh", body));
      } else if (action === "items" && positional[0]) {
        const limit = getFlag("limit") || "50";
        const unseen = process.argv.includes("--unseen") ? "&unseen=1" : "";
        const min = getFlag("min");
        const minQs = min ? `&minInterest=${min}` : "";
        out(await api("GET", `/api/feeds/items?agent=${encodeURIComponent(positional[0])}&limit=${limit}${unseen}${minQs}`));
      } else if (action === "process" && positional[0] && positional[1] && positional[2]) {
        out(await api("POST", "/api/feeds/process", {
          agentSlug: positional[0],
          itemId: parseInt(positional[1], 10),
          depth: positional[2],
        }));
      } else if (action === "run") {
        const skim = getFlag("skim");
        const read = getFlag("read");
        const deep = getFlag("deep");
        const watch = getFlag("watch");
        const body = {
          ...(positional[0] ? { agentSlug: positional[0] } : {}),
          ...(skim ? { skim: parseInt(skim, 10) } : {}),
          ...(read ? { read: parseInt(read, 10) } : {}),
          ...(deep ? { deep: parseInt(deep, 10) } : {}),
          ...(watch ? { watch: parseInt(watch, 10) } : {}),
        };
        out(await api("POST", "/api/feeds/run", body));
      } else if (action === "notes" && positional[0]) {
        const type = getFlag("type");
        const limit = getFlag("limit") || "100";
        const typeQs = type ? `&type=${type}` : "";
        out(await api("GET", `/api/feeds/notes?agent=${encodeURIComponent(positional[0])}&limit=${limit}${typeQs}`));
      } else if (action === "sync-agents") {
        out(await api("POST", "/api/feeds/sync-agents", {}));
      } else {
        console.error(`Usage: agents-cli feeds <sub|unsub|list|refresh|items|process|run|notes|sync-agents> [args]`);
        process.exit(1);
      }
      break;
    }
    case "chat": {
      if (!action || !positional[0]) { console.error("Usage: agents-cli chat <thread-id> \"message\" [--model X]"); process.exit(1); }
      await streamChat(action, positional[0], getFlag("model") || "auto");
      break;
    }
    case "show": {
      const parsed = parseShowArgs(process.argv.slice(3));
      if (parsed.error) { console.error(parsed.error); process.exit(1); }
      out(await api("POST", `/api/threads/${encodeURIComponent(parsed.threadId)}/ui-action`, parsed.body));
      break;
    }
    case "drive": {
      await handleDrive(action, rest);
      break;
    }
    default: console.error(`Unknown resource: ${resource}. Run agents-cli help`); process.exit(1);
  }
}

async function streamChat(threadId, message, model) {
  const res = await fetch(`${getUrl()}/api/chat`, {
    method: "POST", headers: headers(),
    body: JSON.stringify({ threadId, model, messages: [{ id: `cli-${Date.now()}`, role: "user", parts: [{ type: "text", text: message }], content: message }] }),
  });
  if (!res.ok) { console.error(`Error ${res.status}: ${await res.text()}`); process.exit(1); }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      try {
        const chunk = JSON.parse(line.slice(6));
        if (chunk.type === "text-delta") process.stdout.write(chunk.delta);
      } catch {}
    }
  }
  process.stdout.write("\n");
}

main().catch((err) => { console.error(err.message || err); process.exit(1); });
