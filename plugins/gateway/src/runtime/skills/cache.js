import { readFileSync, writeFileSync, mkdirSync, rmSync } from "fs";
import { readdir, rmdir, stat, unlink } from "fs/promises";
import { basename, join } from "path";
import { copyVerifiedUpload, filterUploadPaths, uploadDisplayName } from "../upload-paths.js";

const DEFAULT_MAX_AGE_MS = 48 * 60 * 60 * 1000;

// Bump when the rules for what writeCache may copy into files/ change. Older
// entries that carry [UPLOAD:] markers are cache misses: their copies were
// made without the upload filter, under prefixed names that hide a sensitive
// basename from it.
export const CACHE_FILES_POLICY = 2;
const UPLOAD_MARKER = /\[UPLOAD:[^\]]+\]/;

/** Per-entry dir for copied [UPLOAD:] files; replay may attach from this dir only. */
export function cacheFilesDir(cachePath, cacheDir) {
  return join(cacheDir, "files", basename(cachePath, ".txt"));
}

function frontmatterFlagIsTrue(value) {
  return value === true || /^(1|true|yes|on)$/i.test(String(value || "").trim());
}

/**
 * Default cache-on. A skill opts out via:
 *   cache: false | never | no | off | none
 *   no_cache: true
 *   skip_cache: true
 */
export function isSkillCacheEnabled(frontmatter = {}) {
  if (frontmatterFlagIsTrue(frontmatter.no_cache) || frontmatterFlagIsTrue(frontmatter.skip_cache)) {
    return false;
  }
  if (!Object.prototype.hasOwnProperty.call(frontmatter, "cache")) return true;
  const value = String(frontmatter.cache).trim().toLowerCase();
  return !["0", "false", "no", "off", "never", "none"].includes(value);
}

/**
 * Cache key uses the first non-empty param value + today's date.
 * Skills with no params get a date-only key (one result per day).
 */
export function getCachePath(skillName, params, cacheDir) {
  if (!cacheDir) return null;
  const date = new Date().toISOString().split("T")[0];
  const firstVal = Object.values(params || {}).find((v) => v);
  const suffix = firstVal ? `-${String(firstVal).toUpperCase().replace(/[^A-Z0-9]/g, "_")}` : "";
  return join(cacheDir, `${skillName}${suffix}-${date}.txt`);
}

/**
 * Read a cache entry. Returns { rawOutput } or null on miss.
 * Handles current JSON format and legacy plain-text entries; a legacy entry
 * with upload markers is a miss (see CACHE_FILES_POLICY).
 */
export function readCache(cachePath) {
  if (!cachePath) return null;
  try {
    const raw = readFileSync(cachePath, "utf-8");
    if (!raw.trim()) return null;
    let rawOutput = raw;
    let policy = 0;
    try {
      const parsed = JSON.parse(raw);
      rawOutput = parsed?.rawOutput || parsed?.text;
      policy = Number(parsed?.filesPolicy) || 0;
    } catch {
      // Legacy plain-text entry.
    }
    if (!rawOutput || typeof rawOutput !== "string") return null;
    if (policy < CACHE_FILES_POLICY && UPLOAD_MARKER.test(rawOutput)) return null;
    return { rawOutput };
  } catch {
    return null;
  }
}

/**
 * Write rawOutput (markers preserved) and copy any [UPLOAD:] files into a
 * persistent per-entry files dir so cache replay survives /tmp cleanup.
 * Only files that pass the upload filter are copied, read from a verified fd:
 * replay trusts the entry's dir, so copying anything else would launder an
 * outside path into an allowed root.
 */
export function writeCache(cachePath, rawOutput, cacheDir, { allowedRoots } = {}) {
  if (!cachePath || !cacheDir) return;
  try {
    mkdirSync(cacheDir, { recursive: true });
    const filesDir = cacheFilesDir(cachePath, cacheDir);
    // A refresh replaces the entry, including its copied files.
    rmSync(filesDir, { recursive: true, force: true });

    const persistedOutput = String(rawOutput || "").replace(/\[UPLOAD:([^\]]+)\]/g, (marker, filePath) => {
      const [source] = filterUploadPaths([filePath.trim()], { allowedRoots }).allowed;
      if (!source) return marker;
      try {
        mkdirSync(filesDir, { recursive: true, mode: 0o700 });
        const dest = join(filesDir, uploadDisplayName(source));
        copyVerifiedUpload(source, dest);
        return `[UPLOAD:${dest}]`;
      } catch {
        return marker;
      }
    });

    writeFileSync(cachePath, JSON.stringify({ filesPolicy: CACHE_FILES_POLICY, rawOutput: persistedOutput }), "utf-8");
  } catch {
    // Cache write failures are not user-visible.
  }
}

/**
 * Drop entries older than maxAgeMs. Run once on startup; no cron needed.
 */
export async function cleanupCache(cacheDir, { maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
  if (!cacheDir) return 0;
  const now = Date.now();
  let removed = 0;
  const filesRoot = join(cacheDir, "files");
  const sweep = async (dir) => {
    let files;
    try { files = await readdir(dir); } catch { return; }
    for (const file of files) {
      const filePath = join(dir, file);
      if (filePath === filesRoot) continue;
      try {
        const info = await stat(filePath);
        // Flat files directly in files/ are pre-policy copies: always drop them.
        const legacyCopy = dir === filesRoot && info.isFile();
        if (info.isFile() && (legacyCopy || now - info.mtimeMs > maxAgeMs)) {
          await unlink(filePath);
          removed += 1;
        } else if (info.isDirectory() && dir === filesRoot) {
          // Per-entry files dirs.
          await sweep(filePath);
          await rmdir(filePath).catch(() => {});
        }
      } catch { /* skip */ }
    }
  };
  await sweep(cacheDir);
  await sweep(filesRoot);
  if (removed > 0) console.log(`[skills] cache cleanup: removed ${removed} stale file(s)`);
  return removed;
}
