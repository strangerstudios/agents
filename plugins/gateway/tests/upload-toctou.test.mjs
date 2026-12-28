import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  copyVerifiedUpload, filterUploadPaths, openUploadStream, openVerifiedUpload, readVerifiedUpload, UploadChangedError, UploadTooLargeError,
} from "../src/runtime/upload-paths.js";
import { uploadFilesToThread } from "../src/platforms/slack/helpers.js";
import { postSkillOutput } from "../src/runtime/skills/output.js";
import { publishDiscordUploads } from "../src/platforms/discord/uploads.js";

// Layout: <base>/root/sub/report.md is allowed; <base>/outside holds a file
// with the same name that must never be read through a swap.
function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), "upload-toctou-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "root");
  const outside = join(base, "outside");
  mkdirSync(join(root, "sub"), { recursive: true });
  mkdirSync(outside);
  const report = join(root, "sub", "report.md");
  writeFileSync(report, "allowed-bytes");
  writeFileSync(join(outside, "report.md"), "outside-secret");
  const [canonical] = filterUploadPaths([report], { allowedRoots: [root] }).allowed;
  assert.equal(canonical, report);
  const swapFile = () => { rmSync(report); symlinkSync(join(outside, "report.md"), report); };
  const swapParent = () => { renameSync(join(root, "sub"), join(base, "old-sub")); symlinkSync(outside, join(root, "sub")); };
  return { base, root, outside, report, swapFile, swapParent };
}

async function readAll(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

test("a verified fd reads the approved file", async (t) => {
  const { report } = fixture(t);
  assert.equal(readVerifiedUpload(report).toString(), "allowed-bytes");
  const stream = openUploadStream(report);
  assert.equal(stream.uploadPath, report);
  assert.equal(stream.path, undefined, "never re-openable by path");
  assert.equal(await readAll(stream), "allowed-bytes");
});

test("a file swapped for a symlink after validation is refused", (t) => {
  const { report, swapFile } = fixture(t);
  swapFile();
  assert.throws(() => openVerifiedUpload(report), UploadChangedError);
  assert.throws(() => readVerifiedUpload(report), UploadChangedError);
});

test("a parent directory swapped for a symlink after validation is refused", (t) => {
  const { report, swapParent } = fixture(t);
  swapParent();
  // The path still opens (to the outside file), but the fd resolves elsewhere.
  assert.equal(readFileSync(report, "utf8"), "outside-secret");
  assert.throws(() => openVerifiedUpload(report), (error) => error instanceof UploadChangedError && /resolves elsewhere/.test(error.message));
});

test("a FIFO swapped in is refused without blocking", (t) => {
  const { report } = fixture(t);
  rmSync(report);
  try {
    execFileSync("mkfifo", [report]);
  } catch {
    t.skip("mkfifo unavailable");
    return;
  }
  assert.throws(() => openVerifiedUpload(report), /not a regular file/);
});

test("copyVerifiedUpload copies from the verified fd and never writes through an existing dest", (t) => {
  const { base, report, swapParent } = fixture(t);
  const dest = join(base, "copy.md");
  copyVerifiedUpload(report, dest);
  assert.equal(readFileSync(dest, "utf8"), "allowed-bytes");
  // A planted dest symlink is not followed (O_EXCL | O_NOFOLLOW).
  const planted = join(base, "planted.md");
  symlinkSync(join(base, "outside", "report.md"), planted);
  assert.throws(() => copyVerifiedUpload(report, planted), /EEXIST/);
  assert.equal(readFileSync(join(base, "outside", "report.md"), "utf8"), "outside-secret");
  swapParent();
  assert.throws(() => copyVerifiedUpload(report, join(base, "copy-2.md")), UploadChangedError);
});

test("Slack: a swap while skip notices post is caught at open, with a notice and no outside bytes", async (t) => {
  for (const swap of ["swapFile", "swapParent"]) {
    const fx = fixture(t);
    t.mock.method(console, "warn", () => {});
    const posts = [];
    const uploads = [];
    const client = {
      chat: { async postMessage(args) { posts.push(args.text); if (posts.length === 1) fx[swap](); return { ts: "1" }; } },
      files: { async uploadV2(args) { uploads.push(args); } },
    };
    // The denied path's notice posts after validation and before any open.
    await uploadFilesToThread(client, "C", "1.0", ["/etc/hosts", fx.report], { allowedRoots: [fx.root] });
    assert.deepEqual(uploads, [], swap);
    assert.deepEqual(posts, [
      "_Attachment skipped: `hosts` is a system file and was not attached._",
      "_Attachment skipped: `report.md` changed before it could be attached and was not sent._",
    ], swap);
  }
});

test("Slack: an unswapped file uploads from its verified fd", async (t) => {
  const { root, report } = fixture(t);
  const bodies = [];
  const client = {
    chat: { async postMessage() { return { ts: "1" }; } },
    files: { async uploadV2(args) { for (const { file } of args.file_uploads) bodies.push(await readAll(file)); } },
  };
  await uploadFilesToThread(client, "C", "1.0", [report], { allowedRoots: [root] });
  assert.deepEqual(bodies, ["allowed-bytes"]);
});

test("skill output: a swap while notices post is caught at open", async (t) => {
  const fx = fixture(t);
  t.mock.method(console, "warn", () => {});
  const posts = [];
  const uploads = [];
  const client = {
    chat: { async postMessage(args) { posts.push(args.text); if (posts.length === 1) fx.swapParent(); } },
    files: { async uploadV2(args) { uploads.push(args); } },
  };
  await postSkillOutput({ client, channelId: "C", platform: "slack", allowedRoots: [fx.root], rawOutput: `[UPLOAD:/etc/hosts][UPLOAD:${fx.report}]` });
  assert.deepEqual(uploads, []);
  assert.equal(posts[1], "_Attachment skipped: `report.md` changed before it could be attached and was not sent._");
});

test("Discord: a swap while notices send is caught at open", async (t) => {
  const fx = fixture(t);
  const sent = [];
  const channel = { async send(payload) { sent.push(payload); if (sent.length === 1) fx.swapFile(); } };
  await publishDiscordUploads({ channel, allowedRoots: [fx.root], uploadPaths: ["/etc/hosts", fx.report], logger: { warn() {}, error() {} } });
  assert.equal(sent.filter((payload) => payload.files).length, 0);
  assert.equal(sent[1].content, "_Attachment skipped: `report.md` changed before it could be attached and was not sent._");
});

test("readVerifiedUpload with maxBytes refuses an oversized file from fstat and keeps files at the cap", (t) => {
  const { base, root } = fixture(t);
  const huge = join(root, "huge.png");
  writeFileSync(huge, "");
  truncateSync(huge, 64 * 1024 * 1024);
  assert.throws(() => readVerifiedUpload(huge, { maxBytes: 1024 }), (error) => error instanceof UploadTooLargeError && /huge\.png/.test(error.message));
  const exact = join(root, "exact.bin");
  writeFileSync(exact, Buffer.alloc(1024, 1));
  assert.equal(readVerifiedUpload(exact, { maxBytes: 1024 }).length, 1024);
  assert.equal(readVerifiedUpload(join(root, "sub", "report.md"), { maxBytes: 1024 }).toString(), "allowed-bytes");
  assert.ok(base);
});

// Without procfs: force the fallback by making /proc/self/fd unreadable.
function withoutProcfs(t) {
  const original = fs.readlinkSync;
  t.mock.method(fs, "readlinkSync", (target, ...rest) => {
    if (String(target).startsWith("/proc/self/fd/")) throw Object.assign(new Error("no procfs"), { code: "ENOENT" });
    return original.call(fs, target, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}

// Run hooks around the nth realpathSync call made by openVerifiedUpload:
// `before(n)` runs before the path is resolved, `after(n)` once it has been.
function hookRealpath(t, { before = () => {}, after = () => {} }) {
  const original = fs.realpathSync;
  let calls = 0;
  t.mock.method(fs, "realpathSync", (target, ...rest) => {
    const n = (calls += 1);
    before(n);
    const result = original.call(fs, target, ...rest);
    after(n);
    return result;
  });
  syncBuiltinESMExports();
}

test("without procfs: an unswapped file passes, file and parent swaps are refused", (t) => {
  withoutProcfs(t);
  const fx = fixture(t);
  assert.equal(readVerifiedUpload(fx.report).toString(), "allowed-bytes");
  fx.swapParent();
  assert.throws(() => openVerifiedUpload(fx.report), UploadChangedError);
  const other = fixture(t);
  other.swapFile();
  assert.throws(() => openVerifiedUpload(other.report), UploadChangedError);
});

test("without procfs: a parent swapped just after the pre-open check is caught after the open", (t) => {
  withoutProcfs(t);
  const fx = fixture(t);
  // Swap right after the pre-open realpath: the open follows the swapped
  // parent to the outside file, and the post-open realpath catches it.
  hookRealpath(t, { after: (n) => { if (n === 1) fx.swapParent(); } });
  assert.throws(() => openVerifiedUpload(fx.report), UploadChangedError);
});

test("without procfs: swapping back during the post-open realpath is caught by the second lstat", (t) => {
  withoutProcfs(t);
  const fx = fixture(t);
  const restoreParent = () => { rmSync(join(fx.root, "sub")); renameSync(join(fx.base, "old-sub"), join(fx.root, "sub")); };
  // Pre-open check passes, then the parent is swapped so the open reads the
  // outside file; during the post-open realpath it is swapped back so the
  // path looks canonical again. The inode at the path no longer matches.
  hookRealpath(t, {
    after: (n) => { if (n === 1) fx.swapParent(); },
    before: (n) => { if (n === 2) restoreParent(); },
  });
  assert.throws(() => openVerifiedUpload(fx.report), UploadChangedError);
});
