// Which attachments a chat turn may load for the model (lib/chat-attachments.ts):
// only the active chat's, whether the id comes from attachmentIds or [attachment:id] text.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ChatAttachments from "../lib/chat-attachments";

const tmp = mkdtempSync(join(tmpdir(), "chat-attachments-"));
process.env.DATA_DIR = tmp;
register("../scripts/test-ts-loader.mjs", import.meta.url);

const db = await import("../lib/db" + ".ts");
const { attachmentRefIds, threadAttachment, newThreadAttachments, preloadThreadImages, readImageForVision }: typeof ChatAttachments =
  await import("../lib/chat-attachments" + ".ts");
after(() => rmSync(tmp, { recursive: true, force: true }));

const sql = db.getDb();
sql.prepare("INSERT INTO users (id, email, name, role) VALUES (1, 'alex@example.com', 'alex', 'member')").run();
sql.prepare("INSERT INTO users (id, email, name, role) VALUES (2, 'sam@example.com', 'sam', 'member')").run();
const mine = db.createThread({ userId: 1, title: "alex chat" }).id;
const other = db.createThread({ userId: 2, title: "sam chat" }).id;
const mineToo = db.createThread({ userId: 1, title: "alex second chat" }).id;

let n = 0;
function attach(threadId: string, mimeType: string, bytes: string, extra: { description?: string } = {}) {
  const dir = join(tmp, "files", threadId);
  mkdirSync(dir, { recursive: true });
  const id = `att${++n}x`;
  const storagePath = join(dir, `${id}.bin`);
  writeFileSync(storagePath, bytes);
  return db.insertAttachment({
    id, threadId, filename: `${id}.bin`, originalName: `${id}-name.png`, mimeType,
    size: bytes.length, storagePath, ...extra,
  });
}
const text = (buf: Uint8Array | undefined) => (buf ? Buffer.from(buf).toString() : undefined);

const myImage = attach(mine, "image/png", "MY-IMAGE");
const myOlderImage = attach(mine, "image/jpeg", "MY-OLDER-IMAGE");
const myDoc = attach(mine, "text/plain", "MY-DOC");
const foreignImage = attach(other, "image/png", "FOREIGN-IMAGE");
const sameOwnerOtherChatImage = attach(mineToo, "image/png", "OTHER-CHAT-IMAGE");

test("attachmentRefIds pulls every [attachment:id] in order", () => {
  assert.deepEqual(attachmentRefIds("see [attachment:a1] and [attachment:b2]\n[attachment:a1]"), ["a1", "b2", "a1"]);
  assert.deepEqual(attachmentRefIds("no refs here"), []);
});

test("threadAttachment returns the row only for its own chat", () => {
  assert.equal(threadAttachment(mine, myImage.id)?.id, myImage.id);
  assert.equal(threadAttachment(mine, foreignImage.id), null);
  // Same owner, different chat: still not this chat's attachment.
  assert.equal(threadAttachment(mine, sameOwnerOtherChatImage.id), null);
  assert.equal(threadAttachment(mine, "nope"), null);
  // No chat, or junk ids, never resolve.
  assert.equal(threadAttachment(undefined, myImage.id), null);
  assert.equal(threadAttachment(null, myImage.id), null);
  assert.equal(threadAttachment(mine, 42 as unknown as string), null);
  assert.equal(threadAttachment(mine, ""), null);
});

test("newThreadAttachments keeps this chat's ids, drops foreign and malformed ones", () => {
  const got = newThreadAttachments(mine, [myImage.id, foreignImage.id, myImage.id, 7, null, "missing", myDoc.id]);
  assert.deepEqual(got.map((a) => a.id), [myImage.id, myDoc.id]);
  assert.deepEqual(newThreadAttachments(mine, foreignImage.id), [], "a bare string is not a list");
  assert.deepEqual(newThreadAttachments(mine, undefined), []);
  assert.deepEqual(newThreadAttachments(undefined, [myImage.id]), [], "no chat, no attachments");
});

test("same-chat new images and inline refs are preloaded", async () => {
  const images = await preloadThreadImages({
    threadId: mine,
    newAttachments: newThreadAttachments(mine, [myImage.id, myDoc.id]),
    texts: [`earlier [attachment:${myOlderImage.id}]`, `now [attachment:${myImage.id}] and [attachment:${myDoc.id}]`],
  });
  assert.deepEqual([...images.keys()].sort(), [myImage.id, myOlderImage.id].sort());
  assert.equal(text(images.get(myImage.id)), "MY-IMAGE");
  assert.equal(text(images.get(myOlderImage.id)), "MY-OLDER-IMAGE");
  assert.equal(images.has(myDoc.id), false, "non-images are not sent as vision content");
});

test("foreign images are never read, from attachmentIds or inline text", async () => {
  const reads: string[] = [];
  const images = await preloadThreadImages({
    threadId: mine,
    newAttachments: newThreadAttachments(mine, [foreignImage.id, sameOwnerOtherChatImage.id]),
    texts: [`look [attachment:${foreignImage.id}]`, `[attachment:${sameOwnerOtherChatImage.id}] [attachment:${myImage.id}]`],
    read: async (att) => { reads.push(att.id); return readImageForVision(att); },
  });
  assert.deepEqual([...images.keys()], [myImage.id]);
  assert.deepEqual(reads, [myImage.id], "the foreign files are not even opened");
});

test("a caller passing unchecked rows still can't preload another chat's image", async () => {
  const images = await preloadThreadImages({ threadId: mine, newAttachments: [foreignImage], texts: [] });
  assert.equal(images.size, 0);
});

test("without a chat nothing is preloaded", async () => {
  const images = await preloadThreadImages({ threadId: undefined, newAttachments: [], texts: [`[attachment:${myImage.id}]`] });
  assert.equal(images.size, 0);
});

test("a missing file is skipped, not thrown", async () => {
  const gone = attach(mine, "image/png", "GONE");
  rmSync(gone.storage_path);
  const images = await preloadThreadImages({ threadId: mine, newAttachments: [gone], texts: [] });
  assert.equal(images.size, 0);
});
