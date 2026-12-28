import test, { after, mock } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cleanupCache, getCachePath, isSkillCacheEnabled, readCache, writeCache } from "../src/runtime/skills/cache.js";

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

test("writeCache copies [UPLOAD:] files into files/ so replay survives temp cleanup", () => {
  const dir = freshDir();
  const scratch = freshDir();
  const chart = join(scratch, "chart.png");
  writeFileSync(chart, "png-bytes");
  const cachePath = join(dir, "acme-report-2026-03-04.txt");

  writeCache(cachePath, `Here you go [UPLOAD: ${chart} ] and [UPLOAD:${join(scratch, "gone.png")}]`, dir, { allowedRoots: [scratch] });

  const persisted = join(dir, "files", "acme-report-2026-03-04-chart.png");
  assert.equal(readFileSync(persisted, "utf8"), "png-bytes");
  const { rawOutput } = readCache(cachePath);
  assert.equal(rawOutput, `Here you go [UPLOAD:${persisted}] and [UPLOAD:${join(scratch, "gone.png")}]`);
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

  const persisted = join(dir, "files", "acme-report-2026-03-04-report.md");
  assert.equal(readCache(cachePath).rawOutput, `[UPLOAD:${persisted}] [UPLOAD:${outside}] [UPLOAD:${secret}]`);
  assert.equal(existsSync(join(dir, "files", "acme-report-2026-03-04-private.md")), false);
  assert.equal(existsSync(join(dir, "files", "acme-report-2026-03-04-deploy.env")), false);
});

test("writeCache swallows write failures instead of throwing", () => {
  const dir = freshDir();
  const blocker = join(dir, "is-a-file");
  writeFileSync(blocker, "");
  assert.doesNotThrow(() => writeCache(join(blocker, "x.txt"), "body", blocker));
});

test("cleanupCache removes only entries older than maxAgeMs, in both the cache and files/ dirs", async () => {
  const dir = freshDir();
  mkdirSync(join(dir, "files"));
  const old = (Date.now() - 3 * 60 * 60 * 1000) / 1000;
  for (const name of ["stale.txt", "files/stale.png"]) {
    writeFileSync(join(dir, name), "x");
    utimesSync(join(dir, name), old, old);
  }
  writeFileSync(join(dir, "fresh.txt"), "x");
  writeFileSync(join(dir, "files", "fresh.png"), "x");

  const removed = await cleanupCache(dir, { maxAgeMs: 60 * 60 * 1000 });

  assert.equal(removed, 2);
  assert.equal(existsSync(join(dir, "stale.txt")), false);
  assert.equal(existsSync(join(dir, "files", "stale.png")), false);
  assert.equal(existsSync(join(dir, "fresh.txt")), true);
  assert.equal(existsSync(join(dir, "files", "fresh.png")), true);
  assert.equal(existsSync(join(dir, "files")), true);
});

test("cleanupCache tolerates a missing or unset cache dir", async () => {
  assert.equal(await cleanupCache(undefined), 0);
  assert.equal(await cleanupCache(join(root, "does-not-exist")), 0);
});
