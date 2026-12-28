import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  copyVerifiedUpload, filterUploadPaths, openUploadStream, openVerifiedUpload, readVerifiedUpload, UploadChangedError,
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
