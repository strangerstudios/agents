import test, { after, mock } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CACHE_FILES_POLICY, cacheFilesDir, cleanupCache, getCachePath, isSkillCacheEnabled, readCache, writeCache } from "../src/runtime/skills/cache.js";
import { filterUploadPaths } from "../src/runtime/upload-paths.js";
import { postSkillOutput } from "../src/runtime/skills/output.js";

const root = mkdtempSync(join(tmpdir(), "skill-cache-"));
after(() => rmSync(root, { recursive: true, force: true }));

let dirCount = 0;
function freshDir() {
  const dir = join(root, `case-${dirCount += 1}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function withDate(iso, fn) {
  mock.timers.enable({ apis: ["Date"], now: new Date(iso) });
  try {
    return fn();
  } finally {
    mock.timers.reset();
  }
}

test("isSkillCacheEnabled defaults on when the skill says nothing about caching", () => {
  assert.equal(isSkillCacheEnabled(), true);
  assert.equal(isSkillCacheEnabled({}), true);
  assert.equal(isSkillCacheEnabled({ name: "acme-report" }), true);
});

test("isSkillCacheEnabled honours every opt-out spelling of cache:", () => {
  for (const value of [false, 0, "false", "FALSE", " no ", "off", "never", "none", "0"]) {
    assert.equal(isSkillCacheEnabled({ cache: value }), false, `cache: ${JSON.stringify(value)}`);
  }
  for (const value of [true, "true", "yes", "daily", 1]) {
    assert.equal(isSkillCacheEnabled({ cache: value }), true, `cache: ${JSON.stringify(value)}`);
  }
});

test("isSkillCacheEnabled: no_cache / skip_cache truthy values opt out and override cache: true", () => {
  for (const value of [true, "true", "Yes", "1", "on", " ON "]) {
    assert.equal(isSkillCacheEnabled({ no_cache: value }), false, `no_cache: ${JSON.stringify(value)}`);
    assert.equal(isSkillCacheEnabled({ skip_cache: value, cache: true }), false, `skip_cache: ${JSON.stringify(value)}`);
  }
  for (const value of [false, "false", "no", "", null, undefined]) {
    assert.equal(isSkillCacheEnabled({ no_cache: value }), true, `no_cache: ${JSON.stringify(value)}`);
  }
});

test("getCachePath returns null without a cache dir so callers skip caching", () => {
  assert.equal(getCachePath("acme-report", { q: "x" }, ""), null);
  assert.equal(getCachePath("acme-report", { q: "x" }, undefined), null);
});

test("getCachePath keys by skill, first non-empty param (sanitized, upper-cased) and UTC date", () => {
  withDate("2026-03-04T23:30:00Z", () => {
    assert.equal(getCachePath("acme-report", {}, "/cache"), "/cache/acme-report-2026-03-04.txt");
    assert.equal(getCachePath("acme-report", null, "/cache"), "/cache/acme-report-2026-03-04.txt");
    assert.equal(
      getCachePath("acme-report", { empty: "", repo: "acme/widgets" }, "/cache"),
      "/cache/acme-report-ACME_WIDGETS-2026-03-04.txt",
    );
    assert.equal(getCachePath("acme-report", { n: 42 }, "/cache"), "/cache/acme-report-42-2026-03-04.txt");
  });
});

test("getCachePath keys roll over at the UTC day boundary", () => {
  const before = withDate("2026-03-04T23:59:59Z", () => getCachePath("acme-report", {}, "/cache"));
  const afterMidnight = withDate("2026-03-05T00:00:00Z", () => getCachePath("acme-report", {}, "/cache"));
  assert.notEqual(before, afterMidnight);
});

test("getCachePath param values cannot escape the cache dir", () => {
  withDate("2026-03-04T12:00:00Z", () => {
    const path = getCachePath("acme-report", { file: "../../etc/passwd" }, "/cache");
    assert.equal(path, "/cache/acme-report-______ETC_PASSWD-2026-03-04.txt");
    assert.ok(path.startsWith("/cache/"));
  });
});

test("getCachePath gives different requests different keys", { todo: "key uses only the first param and folds case/punctuation, so distinct requests share one cached result" }, () => {
  withDate("2026-03-04T12:00:00Z", () => {
    const keys = [
      getCachePath("acme-report", { repo: "acme/widgets", depth: "quick" }, "/cache"),
      getCachePath("acme-report", { repo: "acme/widgets", depth: "deep" }, "/cache"),
      getCachePath("acme-report", { repo: "acme-widgets" }, "/cache"),
    ];
    assert.equal(new Set(keys).size, keys.length);
  });
});

test("readCache returns null for a missing path, a missing file, or a blank file", () => {
  const dir = freshDir();
  assert.equal(readCache(null), null);
  assert.equal(readCache(join(dir, "nope.txt")), null);
  writeFileSync(join(dir, "blank.txt"), "  \n");
  assert.equal(readCache(join(dir, "blank.txt")), null);
});

test("readCache reads the JSON format, the legacy {text} shape and legacy plain text", () => {
  const dir = freshDir();
  writeFileSync(join(dir, "current.txt"), JSON.stringify({ rawOutput: "report body" }));
  writeFileSync(join(dir, "legacy-json.txt"), JSON.stringify({ text: "old body" }));
  writeFileSync(join(dir, "legacy-plain.txt"), "# Plain markdown report\n- item");
  assert.deepEqual(readCache(join(dir, "current.txt")), { rawOutput: "report body" });
  assert.deepEqual(readCache(join(dir, "legacy-json.txt")), { rawOutput: "old body" });
  assert.deepEqual(readCache(join(dir, "legacy-plain.txt")), { rawOutput: "# Plain markdown report\n- item" });
});

test("readCache treats JSON without usable output as a miss", () => {
  const dir = freshDir();
  writeFileSync(join(dir, "empty.txt"), JSON.stringify({ rawOutput: "" }));
  writeFileSync(join(dir, "other.txt"), JSON.stringify({ unrelated: true }));
  assert.equal(readCache(join(dir, "empty.txt")), null);
  assert.equal(readCache(join(dir, "other.txt")), null);
});

test("writeCache round-trips through readCache and creates the cache dir", () => {
  const dir = join(freshDir(), "nested", "cache");
  const cachePath = join(dir, "acme-report-2026-03-04.txt");
  writeCache(cachePath, "line one\nline two ✓", dir);
  assert.deepEqual(readCache(cachePath), { rawOutput: "line one\nline two ✓" });
});

test("writeCache is a no-op without a path or dir", () => {
  const dir = freshDir();
  writeCache(null, "body", dir);
  writeCache(join(dir, "x.txt"), "body", null);
  assert.equal(existsSync(join(dir, "x.txt")), false);
});

test("writeCache copies [UPLOAD:] files into the entry's files dir so replay survives temp cleanup", () => {
  const dir = freshDir();
  const scratch = freshDir();
  const chart = join(scratch, "chart.png");
  writeFileSync(chart, "png-bytes");
  const cachePath = join(dir, "acme-report-2026-03-04.txt");

  writeCache(cachePath, `Here you go [UPLOAD: ${chart} ] and [UPLOAD:${join(scratch, "gone.png")}]`, dir, { allowedRoots: [scratch] });

  const entryDir = cacheFilesDir(cachePath, dir);
  assert.equal(entryDir, join(dir, "files", "acme-report-2026-03-04"));
  const persisted = join(entryDir, "chart.png");
  assert.equal(readFileSync(persisted, "utf8"), "png-bytes");
  assert.equal(statSync(persisted).mode & 0o777, 0o600);
  const { rawOutput } = readCache(cachePath);
  assert.equal(rawOutput, `Here you go [UPLOAD:${persisted}] and [UPLOAD:${join(scratch, "gone.png")}]`);
  assert.equal(JSON.parse(readFileSync(cachePath, "utf8")).filesPolicy, CACHE_FILES_POLICY);
});

test("writeCache copies only files the upload filter allows, so replay cannot launder outside paths", () => {
  const dir = freshDir();
  const allowedRoot = freshDir();
  const outsideRoot = freshDir();
  const report = join(allowedRoot, "report.md");
  const outside = join(outsideRoot, "private.md");
  const secret = join(allowedRoot, "deploy.env");
  for (const path of [report, outside, secret]) writeFileSync(path, "synthetic");
  const cachePath = join(dir, "acme-report-2026-03-04.txt");

  writeCache(cachePath, `[UPLOAD:${report}] [UPLOAD:${outside}] [UPLOAD:${secret}]`, dir, { allowedRoots: [allowedRoot] });

  const entryDir = cacheFilesDir(cachePath, dir);
  assert.equal(readCache(cachePath).rawOutput, `[UPLOAD:${join(entryDir, "report.md")}] [UPLOAD:${outside}] [UPLOAD:${secret}]`);
  assert.equal(existsSync(join(entryDir, "private.md")), false);
  assert.equal(existsSync(join(entryDir, "deploy.env")), false);
});

test("readCache treats a legacy entry with upload markers as a miss, keeping text-only legacy entries", () => {
  const dir = freshDir();
  mkdirSync(join(dir, "files"));
  const legacyCopy = join(dir, "files", "acme-report-2026-03-04-credentials.json");
  writeFileSync(legacyCopy, "{\"token\":\"synthetic\"}");
  writeFileSync(join(dir, "legacy-upload.txt"), JSON.stringify({ rawOutput: `Report [UPLOAD:${legacyCopy}]` }));
  writeFileSync(join(dir, "legacy-text.txt"), JSON.stringify({ text: `Report [UPLOAD:${legacyCopy}]` }));
  writeFileSync(join(dir, "legacy-plain.txt"), `Report\n[UPLOAD:${legacyCopy}]`);
  writeFileSync(join(dir, "old-policy.txt"), JSON.stringify({ filesPolicy: 1, rawOutput: `[UPLOAD:${legacyCopy}]` }));
  writeFileSync(join(dir, "legacy-no-upload.txt"), JSON.stringify({ rawOutput: "text only" }));
  for (const name of ["legacy-upload.txt", "legacy-text.txt", "legacy-plain.txt", "old-policy.txt"]) {
    assert.equal(readCache(join(dir, name)), null, name);
  }
  assert.deepEqual(readCache(join(dir, "legacy-no-upload.txt")), { rawOutput: "text only" });
});

test("a legacy cached copy like <key>-credentials.json is refused even if replayed", async (t) => {
  const dir = freshDir();
  mkdirSync(join(dir, "files"));
  const legacyCopy = join(dir, "files", "acme-report-2026-03-04-credentials.json");
  const numbered = join(dir, "files", "0-credentials.json");
  writeFileSync(legacyCopy, "synthetic");
  writeFileSync(numbered, "synthetic");
  const cachePath = join(dir, "acme-report-2026-03-04.txt");
  // Replay trusts only this entry's own dir, never all of files/.
  const extraRoots = [cacheFilesDir(cachePath, dir)];
  assert.deepEqual(filterUploadPaths([legacyCopy, numbered], { allowedRoots: [], extraRoots }).denied.map(({ reason }) => reason),
    ["sensitive basename", "outside allowed roots"]);
  // Even under an operator root that covers files/, the cache-key prefix does
  // not hide the sensitive name.
  assert.deepEqual(filterUploadPaths([legacyCopy], { allowedRoots: [dir] }).denied, [{ path: legacyCopy, reason: "sensitive basename" }]);
  t.mock.method(console, "warn", () => {});
  const posts = [];
  const uploads = [];
  const client = { chat: { async postMessage(a) { posts.push(a); } }, files: { async uploadV2(a) { uploads.push(a); } } };
  await postSkillOutput({ client, channelId: "C", platform: "slack", allowedRoots: [], extraRoots, rawOutput: `[UPLOAD:${legacyCopy}]` });
  assert.deepEqual(uploads, []);
  assert.deepEqual(posts.map(({ text }) => text), ["_Attachment skipped: `acme-report-2026-03-04-credentials.json` looks like a sensitive file and was not attached._"]);
});

test("writeCache replaces an entry's files on refresh", () => {
  const dir = freshDir();
  const scratch = freshDir();
  writeFileSync(join(scratch, "a.png"), "a");
  writeFileSync(join(scratch, "b.png"), "b");
  const cachePath = join(dir, "acme-report-2026-03-04.txt");
  writeCache(cachePath, `[UPLOAD:${join(scratch, "a.png")}]`, dir, { allowedRoots: [scratch] });
  writeCache(cachePath, `[UPLOAD:${join(scratch, "b.png")}]`, dir, { allowedRoots: [scratch] });
  assert.deepEqual(readdirSync(cacheFilesDir(cachePath, dir)), ["b.png"]);
});

test("writeCache swallows write failures instead of throwing", () => {
  const dir = freshDir();
  const blocker = join(dir, "is-a-file");
  writeFileSync(blocker, "");
  assert.doesNotThrow(() => writeCache(join(blocker, "x.txt"), "body", blocker));
});

test("cleanupCache removes stale entries and per-entry files, and every legacy flat copy in files/", async () => {
  const dir = freshDir();
  mkdirSync(join(dir, "files", "stale-entry"), { recursive: true });
  mkdirSync(join(dir, "files", "fresh-entry"), { recursive: true });
  const old = (Date.now() - 3 * 60 * 60 * 1000) / 1000;
  for (const name of ["stale.txt", "files/stale-entry/chart.png"]) {
    writeFileSync(join(dir, name), "x");
    utimesSync(join(dir, name), old, old);
  }
  writeFileSync(join(dir, "fresh.txt"), "x");
  writeFileSync(join(dir, "files", "fresh-entry", "chart.png"), "x");
  // Pre-policy flat copy: dropped however fresh it is.
  writeFileSync(join(dir, "files", "acme-report-2026-03-04-credentials.json"), "x");

  const removed = await cleanupCache(dir, { maxAgeMs: 60 * 60 * 1000 });

  assert.equal(removed, 3);
  assert.equal(existsSync(join(dir, "stale.txt")), false);
  assert.equal(existsSync(join(dir, "files", "stale-entry")), false);
  assert.equal(existsSync(join(dir, "files", "acme-report-2026-03-04-credentials.json")), false);
  assert.equal(existsSync(join(dir, "fresh.txt")), true);
  assert.equal(existsSync(join(dir, "files", "fresh-entry", "chart.png")), true);
  assert.equal(existsSync(join(dir, "files")), true);
});

test("cleanupCache tolerates a missing or unset cache dir", async () => {
  assert.equal(await cleanupCache(undefined), 0);
  assert.equal(await cleanupCache(join(root, "does-not-exist")), 0);
});
