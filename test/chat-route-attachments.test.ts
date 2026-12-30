// POST /api/chat end to end, observed at the outgoing model request: a turn only puts
// its own chat's attachments in front of the model. Another chat's attachment id, sent
// in attachmentIds or written as [attachment:id] in message text, is neither loaded as
// vision content nor written back to.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "chat-route-attachments-"));
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
(process.env as Record<string, string>).NODE_ENV = "test";
// config/app.ts snapshots provider and AutoMem env at import time.
for (const key of ["OPENAI_API_KEY", "GOOGLE_AI_API_KEY", "OPENAI_COMPATIBLE_BASE_URL", "AUTOHUB_BASE_URL"]) delete process.env[key];
process.env.AUTOMEM_API_KEY = "";
process.env.AUTOMEM_ENDPOINT = "";
process.env.ANTHROPIC_API_KEY = "sk-ant-test";
mkdirSync(join(tmp, "config"), { recursive: true });
writeFileSync(join(tmp, "config", "models.json"), JSON.stringify([
  { id: "acme-vision", name: "Vision", provider: "anthropic", supportsTools: false, note: "", tier: "top" },
]));
const origCwd = process.cwd();
register("../scripts/test-ts-loader.mjs", import.meta.url);
process.chdir(tmp);

// Every model call is answered locally and recorded; nothing leaves the process.
type Captured = { url: string; body: Record<string, unknown> };
let requests: Captured[] = [];
const REPLY = "A tidy picture of a lighthouse at dusk.";
const sse = (events: Array<Record<string, unknown>>) =>
  events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
  requests.push({ url, body });
  if (!url.startsWith("https://api.anthropic.com/")) return new Response("not found", { status: 404 });
  const usage = { input_tokens: 1, output_tokens: 1 };
  if (!body.stream) {
    return Response.json({
      id: "msg_1", type: "message", role: "assistant", model: "acme-vision",
      content: [{ type: "text", text: REPLY }], stop_reason: "end_turn", usage,
    });
  }
  return new Response(sse([
    { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "acme-vision", content: [], stop_reason: null, usage } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: REPLY } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 8 } },
    { type: "message_stop" },
  ]), { headers: { "content-type": "text/event-stream" } });
}) as typeof fetch;

const db = await import("../lib/db" + ".ts");
const { getChatModels } = await import("../lib/models" + ".ts");
const { hashApiKey } = await import("../lib/api-auth" + ".ts");
const chatRoute = await import("../app/api/chat/route" + ".ts");
const MODEL = getChatModels().find((m: { provider: string }) => m.provider === "anthropic")!.id;

after(() => {
  globalThis.fetch = realFetch;
  process.chdir(origCwd);
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => { requests = []; });

const sql = db.getDb();
// Model choice is admin-only; an admin caller pins the turn to the stub model above.
const ALEX = 1, SAM = 2;
for (const [id, role] of [[ALEX, "admin"], [SAM, "member"]] as const) {
  sql.prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, ?)").run(id, `u${id}@example.com`, `u${id}`, role);
  db.insertApiKey({ id: `k${id}`, userId: id, name: "t", keyHash: hashApiKey(`fg_key${id}`), keyPrefix: "fg_key" });
}

let n = 0;
function attach(threadId: string, bytes: string, mimeType = "image/png") {
  const dir = join(tmp, "files", threadId);
  mkdirSync(dir, { recursive: true });
  const id = `img${++n}z`;
  const storagePath = join(dir, `${id}.png`);
  writeFileSync(storagePath, bytes);
  return db.insertAttachment({ id, threadId, filename: `${id}.png`, originalName: `${id}-secret-name.png`, mimeType, size: bytes.length, storagePath });
}

async function send(threadId: string, text: string, attachmentIds: string[] = []) {
  const res = await chatRoute.POST(new Request("http://x/api/chat", {
    method: "POST",
    headers: { authorization: `Bearer fg_key${ALEX}`, "content-type": "application/json" },
    body: JSON.stringify({
      threadId, model: MODEL, attachmentIds,
      messages: [{ id: `m${++n}`, role: "user", parts: [{ type: "text", text }] }],
    }),
  }));
  assert.equal(res.status, 200, await res.clone().text());
  await res.text(); // drain the stream so the turn (and its onFinish write-backs) completes
  // The turn finishes in the background after the stream closes; wait for its write-backs.
  for (let i = 0; i < 50 && db.getThread(threadId)?.model !== MODEL; i++) await new Promise((r) => setTimeout(r, 5));
  const call = requests.find((r) => r.url.startsWith("https://api.anthropic.com/") && r.body.stream);
  assert.ok(call, "the turn reached the model");
  return JSON.stringify(call.body);
}
const b64 = (s: string) => Buffer.from(s).toString("base64");

test("same-chat images reach the model, from attachmentIds and inline refs", async () => {
  const thread = db.createThread({ userId: ALEX, title: "alex chat" }).id;
  const older = attach(thread, "OWN-OLDER-IMAGE");
  const fresh = attach(thread, "OWN-FRESH-IMAGE");
  const body = await send(thread, `compare [attachment:${older.id}] with [attachment:${fresh.id}]`, [fresh.id]);
  assert.ok(body.includes(b64("OWN-OLDER-IMAGE")), "inline-referenced image sent");
  assert.ok(body.includes(b64("OWN-FRESH-IMAGE")), "newly attached image sent");
  // The just-attached image picks up a description from the reply.
  assert.ok(db.getAttachment(fresh.id)?.description?.startsWith("A tidy picture"));
});

test("another chat's image is never loaded, whether attached or referenced inline", async () => {
  const mine = db.createThread({ userId: ALEX, title: "alex chat" }).id;
  const theirs = db.createThread({ userId: SAM, title: "sam chat" }).id;
  const own = attach(mine, "OWN-IMAGE");
  const foreign = attach(theirs, "FOREIGN-IMAGE");
  const body = await send(mine, `what is in [attachment:${foreign.id}] and [attachment:${own.id}]`, [foreign.id, own.id]);
  assert.ok(body.includes(b64("OWN-IMAGE")));
  assert.ok(!body.includes(b64("FOREIGN-IMAGE")), "foreign image bytes stayed out of the model request");
  assert.ok(!body.includes(`${foreign.id}-secret-name`), "foreign filename stayed out of the model request");
  // Nothing is written back to the other chat's attachment.
  assert.equal(db.getAttachment(foreign.id)?.description, null);
});

test("another chat of the same owner doesn't leak either", async () => {
  const first = db.createThread({ userId: ALEX, title: "first" }).id;
  const second = db.createThread({ userId: ALEX, title: "second" }).id;
  const elsewhere = attach(second, "SECOND-CHAT-IMAGE");
  const body = await send(first, `[attachment:${elsewhere.id}]`, [elsewhere.id]);
  assert.ok(!body.includes(b64("SECOND-CHAT-IMAGE")));
  assert.equal(db.getAttachment(elsewhere.id)?.description, null);
});
