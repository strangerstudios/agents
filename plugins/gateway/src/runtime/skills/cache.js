import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync } from "fs";
import { readdir, stat, unlink } from "fs/promises";
import { join } from "path";
import { filterUploadPaths, uploadDisplayName } from "../upload-paths.js";

const DEFAULT_MAX_AGE_MS = 48 * 60 * 60 * 1000;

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
 * Handles current JSON format and legacy plain-text entries.
 */
export function readCache(cachePath) {
  if (!cachePath) return null;
  try {
    const raw = readFileSync(cachePath, "utf-8");
    if (!raw.trim()) return null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed?.rawOutput) return { rawOutput: parsed.rawOutput };
      if (parsed?.text) return { rawOutput: parsed.text };
    } catch {
      return { rawOutput: raw };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Write rawOutput (markers preserved) and copy any [UPLOAD:] files into a
 * persistent files/ subdir so cache replay survives /tmp cleanup.
 * Only files that pass the upload filter are copied: replay trusts files/, so
 * copying anything else would launder an outside path into an allowed root.
 */
export function writeCache(cachePath, rawOutput, cacheDir, { allowedRoots } = {}) {
  if (!cachePath || !cacheDir) return;
  try {
    mkdirSync(cacheDir, { recursive: true });
    const filesDir = join(cacheDir, "files");
    const cacheKey = cachePath.split("/").pop().replace(".txt", "");

    const persistedOutput = String(rawOutput || "").replace(/\[UPLOAD:([^\]]+)\]/g, (marker, filePath) => {
      const src = filePath.trim();
      if (!existsSync(src)) return marker;
      if (!filterUploadPaths([src], { allowedRoots }).allowed.length) return marker;
      mkdirSync(filesDir, { recursive: true });
      const filename = uploadDisplayName(src);
      const dest = join(filesDir, `${cacheKey}-${filename}`);
      try {
        copyFileSync(src, dest);
        return `[UPLOAD:${dest}]`;
      } catch {
        return marker;
      }
    });

    writeFileSync(cachePath, JSON.stringify({ rawOutput: persistedOutput }), "utf-8");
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
  for (const dir of [cacheDir, join(cacheDir, "files")]) {
    let files;
    try { files = await readdir(dir); } catch { continue; }
    for (const file of files) {
      if (file === "files") continue;
      const filePath = join(dir, file);
      try {
        const info = await stat(filePath);
        if (info.isFile() && now - info.mtimeMs > maxAgeMs) {
          await unlink(filePath);
          removed += 1;
        }
      } catch { /* skip */ }
    }
  }
  if (removed > 0) console.log(`[skills] cache cleanup: removed ${removed} stale file(s)`);
  return removed;
}
