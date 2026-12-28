import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { postSkillOutput } from "../src/runtime/skills/output.js";
import { writeBuiltinExport } from "../src/runtime/upload-paths.js";

// Capture client matching the (messenger) surface postSkillOutput needs.
function captureClient() {
  const posts = [];
  const uploads = [];
  return {
    posts,
    uploads,
    chat: { async postMessage(a) { posts.push(a); return { ts: String(posts.length) }; } },
    files: { async uploadV2(args) {
      uploads.push(args);
      for (const { file } of args.file_uploads) {
        for await (const chunk of file) assert.ok(chunk.length);
      }
    } },
  };
}

const RAW = "See [the docs](https://x.com/y) and **bold** text.";

test("discord platform formats with CommonMark + preserved masked links, no blocks", async () => {
  const client = captureClient();
  await postSkillOutput({ client, channelId: "C", rawOutput: RAW, skillName: "t", params: {}, platform: "discord" });
  assert.equal(client.posts.length, 1);
  const { text, blocks } = client.posts[0];
  assert.ok(text.includes("[the docs](https://x.com/y)"), "masked link preserved for Discord");
  assert.ok(text.includes("**bold**"), "Discord keeps ** bold **");
  assert.equal(blocks, undefined, "Discord gets no Block Kit");
});

function uploadFixture(t) {
  const dir = mkdtempSync(fileURLToPath(new URL("skill-uploads-", import.meta.url)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = ["secret.env", "report.md", "agents-gateway-report.md"].map((name) => {
    const path = join(dir, name);
    writeFileSync(path, "synthetic report");
    return path;
  });
  return { dir, paths };
}

test("Discord skill uploads skip sensitive, system, and outside-root paths and log denials", async (t) => {
  const { paths: [secret, report] } = uploadFixture(t);
  const warnings = [];
  t.mock.method(console, "warn", (text) => warnings.push(text));
  const client = captureClient();
  await postSkillOutput({ client, channelId: "C", threadTs: "T", platform: "discord", allowedRoots: [],
    rawOutput: `[UPLOAD:${secret}][UPLOAD:${report}][UPLOAD:/etc/hosts]` });
  assert.deepEqual(client.uploads, []);
  assert.deepEqual(client.posts.map(({ text }) => text), [
    "_Attachment skipped: `secret.env` looks like a sensitive file and was not attached._",
    "_Attachment skipped: `report.md` is outside the allowed upload locations._",
    "_Attachment skipped: `hosts` is a system file and was not attached._",
  ]);
  assert.ok(client.posts.every((post) => post.channel === "C" && post.thread_ts === "T"));
  assert.equal(warnings.length, 3);
  assert.match(warnings[0], /sensitive basename/);
  assert.match(warnings[1], /outside allowed roots/);
  assert.match(warnings[2], /system path/);
});

test("Discord skill uploads honor configured roots", async (t) => {
  const { dir, paths: [, report] } = uploadFixture(t);
  const client = captureClient();
  await postSkillOutput({ client, channelId: "C", threadTs: "T", platform: "discord", allowedRoots: [dir],
    rawOutput: `[UPLOAD:${report}]` });
  assert.deepEqual(client.posts, []);
  assert.equal(client.uploads.length, 1);
  assert.equal(client.uploads[0].file_uploads[0].file.uploadPath, report);
  assert.equal(client.uploads[0].channel_id, "C");
  assert.equal(client.uploads[0].thread_ts, "T");
});

test("skill uploads allow built-in exports with default roots on both platforms", async (t) => {
  for (const platform of ["slack", "discord"]) {
    const path = writeBuiltinExport("report.md", "synthetic report");
    t.after(() => rmSync(dirname(path), { recursive: true, force: true }));
    const client = captureClient();
    await postSkillOutput({ client, channelId: "C", platform, rawOutput: `[UPLOAD:${path}]` });
    assert.deepEqual(client.posts, [], platform);
    assert.equal(client.uploads.length, 1, platform);
    assert.equal(client.uploads[0].file_uploads[0].file.uploadPath, path);
    assert.equal(client.uploads[0].file_uploads[0].filename, "report.md");
  }
});

test("Slack skill uploads skip sensitive, system, and outside-root paths like Discord", async (t) => {
  const { dir, paths: [secret, report] } = uploadFixture(t);
  const outside = join(dir, "..", `outside-${process.pid}.md`);
  writeFileSync(outside, "synthetic");
  t.after(() => rmSync(outside, { force: true }));
  t.mock.method(console, "warn", () => {});
  const client = captureClient();
  await postSkillOutput({ client, channelId: "C", threadTs: "T", platform: "slack", allowedRoots: [dir],
    rawOutput: `[UPLOAD:${secret}][UPLOAD:${report}][UPLOAD:${outside}][UPLOAD:/etc/hosts]` });
  assert.deepEqual(client.posts.map(({ text }) => text), [
    "_Attachment skipped: `secret.env` looks like a sensitive file and was not attached._",
    `_Attachment skipped: \`outside-${process.pid}.md\` is outside the allowed upload locations._`,
    "_Attachment skipped: `hosts` is a system file and was not attached._",
  ]);
  assert.equal(client.uploads.length, 1);
  assert.deepEqual(client.uploads[0].file_uploads.map(({ file }) => file.uploadPath), [report]);
});

test("snippet skill output is written as a private built-in export and uploaded under its plain name", async (t) => {
  t.mock.method(console, "warn", () => {});
  const client = captureClient();
  await postSkillOutput({ client, channelId: "C", threadTs: "T", platform: "slack", skillName: "acme-report",
    frontmatter: { output: "snippet" }, rawOutput: "snippet body" });
  assert.deepEqual(client.posts, []);
  const [{ filename, file }] = client.uploads[0].file_uploads;
  t.after(() => rmSync(dirname(file.uploadPath), { recursive: true, force: true }));
  assert.match(filename, /^acme-report-\d{4}-\d{2}-\d{2}\.md$/);
  assert.equal(dirname(file.uploadPath), realpathSync(dirname(file.uploadPath)));
  assert.equal(statSync(dirname(file.uploadPath)).mode & 0o777, 0o700);
  assert.equal(statSync(file.uploadPath).mode & 0o777, 0o600);
});

test("cached skill replays may attach files from the skill cache's files dir via extraRoots", async (t) => {
  const { dir, paths: [, report] } = uploadFixture(t);
  const client = captureClient();
  await postSkillOutput({ client, channelId: "C", platform: "slack", allowedRoots: [], extraRoots: [dir], rawOutput: `[UPLOAD:${report}]` });
  assert.deepEqual(client.posts, []);
  assert.equal(client.uploads[0].file_uploads[0].file.uploadPath, report);
});

test("slack platform formats with mrkdwn (default)", async () => {
  const client = captureClient();
  await postSkillOutput({ client, channelId: "C", rawOutput: RAW, skillName: "t", params: {}, platform: "slack" });
  const { text } = client.posts[0];
  assert.ok(text.includes("<https://x.com/y|the docs>"), "Slack mrkdwn link");
  assert.ok(text.includes("*bold*") && !text.includes("**bold**"), "Slack single-asterisk bold");
});

test("unknown platform falls back to slack formatting", async () => {
  const client = captureClient();
  await postSkillOutput({ client, channelId: "C", rawOutput: RAW, skillName: "t", params: {} });
  assert.ok(client.posts[0].text.includes("<https://x.com/y|the docs>"));
});

test("[REPLY_BREAK] splits into multiple posts on both platforms", async () => {
  const client = captureClient();
  await postSkillOutput({ client, channelId: "C", rawOutput: "part one[REPLY_BREAK]part two", skillName: "t", params: {}, platform: "discord" });
  assert.equal(client.posts.length, 2);
});

test("Discord skill output closes and reopens long code fences", async () => {
  const client = captureClient();
  const lines = Array.from({ length: 120 }, (_, i) => `const value${i} = ${i};`);
  await postSkillOutput({ client, channelId: "C", rawOutput: `\`\`\`js\n${lines.join("\n")}\n\`\`\``, skillName: "t", platform: "discord" });
  assert.ok(client.posts.length > 1);
  const delivered = [];
  for (const { text, blocks } of client.posts) {
    assert.ok(text.length <= 1900);
    assert.ok(text.startsWith("```js\n"));
    assert.ok(text.endsWith("\n```"));
    assert.equal((text.match(/^```/gm) || []).length, 2);
    assert.equal(blocks, undefined);
    delivered.push(...text.split("\n").slice(1, -1).filter(Boolean));
  }
  assert.deepEqual(delivered, lines);
});

test("Discord skill tables deliver all rows with repeated headers", async () => {
  const client = captureClient();
  const rows = Array.from({ length: 120 }, (_, i) => `| item-${String(i).padStart(3, "0")} | value-${i} |`);
  await postSkillOutput({ client, channelId: "C", rawOutput: ["| Item | Value |", "| --- | --- |", ...rows].join("\n"), skillName: "t", platform: "discord" });
  assert.ok(client.posts.length > 1);
  for (const { text } of client.posts) {
    assert.ok(text.length <= 1900);
    assert.equal((text.match(/^```/gm) || []).length, 2);
    assert.match(text, /Item\s*\| Value/);
  }
  assert.equal(client.posts.map(({ text }) => text).join("\n").match(/item-\d{3}/g).length, 120);
});
