import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { publishDiscordUploads } from "../src/platforms/discord/uploads.js";
import { PLACEHOLDER_ONLY_NOTICE, writeBuiltinExport } from "../src/runtime/upload-paths.js";

// Uploads arrive as fd-backed streams; compare them by the path they were opened from.
const byPath = (payload) => (payload.files
  ? { ...payload, files: payload.files.map((file) => ({ ...file, attachment: file.attachment?.uploadPath ?? file.attachment })) }
  : payload);

function setup(t, count = 0) {
  const dir = mkdtempSync(fileURLToPath(new URL("discord-uploads-", import.meta.url)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = Array.from({ length: count }, (_, index) => {
    const path = join(dir, `report-${index}.txt`);
    writeFileSync(path, "example report");
    return path;
  });
  const sent = [];
  const errors = [];
  const warnings = [];
  const channel = { async send(payload) { sent.push(byPath(payload)); } };
  const logger = { error(text) { errors.push(text); }, warn(text) { warnings.push(text); } };
  return { dir, paths, sent, errors, warnings, channel, logger, allowedRoots: [dir] };
}

test("real files are sent with their basenames", async (t) => {
  const { paths, sent, channel, logger, allowedRoots } = setup(t, 2);
  await publishDiscordUploads({ channel, allowedRoots, uploadPaths: paths, logger });
  assert.deepEqual(sent, [{ files: paths.map((path, index) => ({ attachment: path, name: `report-${index}.txt` })), allowedMentions: { parse: [], repliedUser: false } }]);
});

test("uploads are batched into at most ten files per message", async (t) => {
  const { paths, sent, channel, logger, allowedRoots } = setup(t, 21);
  await publishDiscordUploads({ channel, allowedRoots, uploadPaths: paths, logger });
  assert.deepEqual(sent.map((payload) => payload.files.length), [10, 10, 1]);
  assert.deepEqual(sent.flatMap((payload) => payload.files.map((file) => file.attachment)), paths);
});

test("placeholder-only uploads produce the existing notice", async (t) => {
  const { sent, warnings, channel, logger, allowedRoots } = setup(t);
  await publishDiscordUploads({ channel, allowedRoots, uploadPaths: [join(allowedRoots[0], "imgen-<short>.png"), join(allowedRoots[0], "EXAMPLE-report.pdf")], logger });
  assert.deepEqual(sent, [{ content: PLACEHOLDER_ONLY_NOTICE, allowedMentions: { parse: [], repliedUser: false } }]);
  assert.equal(warnings.length, 1);
});

test("missing uploads produce a basename notice", async (t) => {
  const { dir, sent, channel, logger, allowedRoots } = setup(t);
  await publishDiscordUploads({ channel, allowedRoots, uploadPaths: [join(dir, "missing.txt")], logger });
  assert.deepEqual(sent, [{ content: "_Attachment failed: `missing.txt` was referenced but doesn't exist on disk._", allowedMentions: { parse: [], repliedUser: false } }]);
});

test("send failures are logged and later batches still send", async (t) => {
  const { paths, sent, errors, channel, logger, allowedRoots } = setup(t, 11);
  let attempts = 0;
  channel.send = async (payload) => {
    attempts += 1;
    if (attempts === 1) throw new Error("attachment rejected");
    sent.push(byPath(payload));
  };
  await assert.doesNotReject(publishDiscordUploads({ channel, allowedRoots, uploadPaths: paths, logger }));
  assert.equal(attempts, 2);
  assert.equal(sent[0].files[0].attachment, paths[10]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /attachment rejected/);
});

test("upload paths are deduped after whitespace normalization", async (t) => {
  const { paths, sent, channel, logger, allowedRoots } = setup(t, 1);
  await publishDiscordUploads({ channel, allowedRoots, uploadPaths: [paths[0], ` ${paths[0]} `, paths[0]], logger });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].files.length, 1);
});

test("mixed uploads post missing notices and files without a placeholder notice", async (t) => {
  const { dir, paths, sent, channel, logger, allowedRoots } = setup(t, 1);
  await publishDiscordUploads({ channel, allowedRoots, uploadPaths: [join(dir, "EXAMPLE-report.pdf"), join(dir, "missing.txt"), ...paths], logger });
  assert.equal(sent.length, 2);
  assert.match(sent[0].content, /missing.txt/);
  assert.equal(sent[1].files[0].attachment, paths[0]);
});

test("notice send failures are logged without aborting uploads", async (t) => {
  const { dir, paths, errors, sent, channel, logger, allowedRoots } = setup(t, 1);
  channel.send = async (payload) => {
    if (payload.content) throw new Error("notice rejected");
    sent.push(byPath(payload));
  };
  await assert.doesNotReject(publishDiscordUploads({ channel, allowedRoots, uploadPaths: [join(dir, "missing.txt"), ...paths], logger }));
  assert.equal(errors.length, 1);
  assert.equal(sent.length, 1);
});


test("sensitive basenames post skipped notices and never send files", async (t) => {
  const { dir, paths, sent, warnings, channel, logger, allowedRoots } = setup(t, 1);
  const blockedPaths = [".hidden", "wp-config.php", "prod.env", "id_rsa", "credentials.json", "SECRET.txt", "tokens.json"].map((name) => {
    const path = join(dir, name);
    writeFileSync(path, "private data");
    return path;
  });
  await publishDiscordUploads({ channel, allowedRoots, uploadPaths: [...blockedPaths, ...paths], logger });
  assert.equal(warnings.length, blockedPaths.length);
  assert.ok(warnings.every((line) => line.includes("sensitive basename")));
  assert.equal(sent.length, blockedPaths.length + 1);
  for (const payload of sent.slice(0, -1)) {
    assert.match(payload.content, /_Attachment skipped: `.+` looks like a sensitive file and was not attached\._/);
    assert.deepEqual(payload.allowedMentions, { parse: [], repliedUser: false });
    assert.equal(payload.files, undefined);
  }
  assert.deepEqual(sent.at(-1).files.map((file) => file.attachment), paths);
});

test("files outside the configured roots post suppressed skipped notices", async (t) => {
  const { dir, paths, sent, warnings, channel, logger } = setup(t, 1);
  const root = join(dir, "allowed");
  mkdirSync(root);
  await publishDiscordUploads({ channel, allowedRoots: [root], uploadPaths: paths, logger });
  assert.deepEqual(sent, [{ content: "_Attachment skipped: `report-0.txt` is outside the allowed upload locations._", allowedMentions: { parse: [], repliedUser: false } }]);
  assert.match(warnings[0], /outside allowed roots/);
});

test("tokenizer notes under an allowed root upload normally", async (t) => {
  const { dir, sent, channel, logger, allowedRoots } = setup(t);
  const path = join(dir, "tokenizer-notes.md");
  writeFileSync(path, "example notes");
  await publishDiscordUploads({ channel, allowedRoots, uploadPaths: [path], logger });
  assert.deepEqual(sent[0].files, [{ attachment: path, name: "tokenizer-notes.md" }]);
});

test("model-derived missing filenames cannot trigger mentions", async (t) => {
  const { dir, sent, channel, logger, allowedRoots } = setup(t);
  await publishDiscordUploads({ channel, allowedRoots, uploadPaths: [join(dir, "x@everyone")], logger });
  assert.match(sent[0].content, /x@everyone/);
  assert.deepEqual(sent[0].allowedMentions, { parse: [], repliedUser: false });
});


test("built-in exports are sent with default upload roots under their plain filename", async (t) => {
  const { channel, logger, sent } = setup(t);
  const path = writeBuiltinExport("example-export.md", "example export");
  t.after(() => rmSync(dirname(path), { recursive: true, force: true }));
  await publishDiscordUploads({ channel, logger, uploadPaths: [path] });
  assert.deepEqual(sent, [{ files: [{ attachment: path, name: "example-export.md" }], allowedMentions: { parse: [], repliedUser: false } }]);
});

test("loose agents-gateway-* files in the shared temp dir are no longer trusted", async (t) => {
  const { channel, logger, sent } = setup(t);
  const path = join(tmpdir(), `agents-gateway-export-discord-test-${process.pid}.md`);
  writeFileSync(path, "planted");
  t.after(() => rmSync(path, { force: true }));
  await publishDiscordUploads({ channel, logger, uploadPaths: [path] });
  assert.deepEqual(sent, [{ content: `_Attachment skipped: \`agents-gateway-export-discord-test-${process.pid}.md\` is outside the allowed upload locations._`, allowedMentions: { parse: [], repliedUser: false } }]);
});

test("system paths produce a system-file notice with mentions suppressed", async (t) => {
  const { channel, logger, sent } = setup(t);
  await publishDiscordUploads({ channel, logger, uploadPaths: ["/etc/passwd"] });
  assert.deepEqual(sent, [{ content: "_Attachment skipped: `passwd` is a system file and was not attached._", allowedMentions: { parse: [], repliedUser: false } }]);
});
