// Conversation checkpoints (lib/context-checkpoint.ts): what reaches the summary model, and what survives when it fails.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as CheckpointModule from "../lib/context-checkpoint";

const dataDir = mkdtempSync(join(tmpdir(), "context-checkpoint-"));
process.env.DATA_DIR = dataDir;
process.env.OPENAI_COMPATIBLE_BASE_URL = "https://llm.example.com/v1";
process.env.OPENAI_COMPATIBLE_API_KEY = "test-key";
register("../scripts/test-ts-loader.mjs", import.meta.url);
// A local config/models.json would change which provider the model id resolves to.
process.chdir(dataDir);

const { createConversationCheckpoint }: typeof CheckpointModule = await import("../lib/context-checkpoint" + ".ts");

const MODEL = "z-ai/glm-5.1";
const realFetch = globalThis.fetch;
const realWarn = console.warn;
let prompts: string[] = [];
/** One entry per model call: reply text, or null for a (non-retryable) 400. */
let replies: (string | null)[] = [];

globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body)) as { messages: { content: unknown }[] };
  prompts.push(body.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n"));
  const reply = replies.shift();
  if (reply == null) return Response.json({ error: { message: "bad request" } }, { status: 400 });
  return Response.json({
    id: "r1", object: "chat.completion", created: 1, model: MODEL,
    choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}) as typeof fetch;

beforeEach(() => { prompts = []; replies = []; console.warn = () => {}; });
after(() => {
  globalThis.fetch = realFetch;
  console.warn = realWarn;
  process.chdir(tmpdir());
  rmSync(dataDir, { recursive: true, force: true });
});

const msg = (marker: string, filler = "", role = "user") => ({ id: marker, role, parts: [{ type: "text", text: `${marker} ${filler}` }] });
const checkpoint = (messages: ReturnType<typeof msg>[], prior: string | null = null) =>
  createConversationCheckpoint(messages, prior, MODEL, new AbortController().signal);

test("a short history is summarized in one call that carries the previous checkpoint", async () => {
  replies = ["  Goal: ship it  "];
  assert.equal(await checkpoint([msg("first"), msg("second", "", "assistant")], "Ticket ACME-42 is open"), "Goal: ship it");
  assert.equal(prompts.length, 1);
  for (const text of ["Ticket ACME-42 is open", "USER: ", "first", "ASSISTANT: ", "second"]) assert.ok(prompts[0].includes(text), text);
});

test("a long history is split into ordered slices, each building on the last summary", async () => {
  replies = ["summary-one", "summary-two"];
  // About 20k tokens each: two don't fit in one 30k slice.
  assert.equal(await checkpoint([msg("older", "a".repeat(80_000)), msg("newer", "b".repeat(80_000))]), "summary-two");
  assert.equal(prompts.length, 2);
  assert.ok(prompts[0].includes("older") && !prompts[0].includes("newer"));
  assert.ok(prompts[1].includes("newer") && !prompts[1].includes("older"));
  assert.ok(prompts[1].includes("summary-one"));
});

test("when the model fails, the previous checkpoint and the transcript are kept as a bounded extract", async () => {
  replies = [null];
  const summary = await checkpoint([msg("see https://example.com/t/7", "x".repeat(50_000))], "Ticket ACME-42 is open");
  assert.ok(summary.includes("Ticket ACME-42 is open"));
  assert.ok(summary.includes("https://example.com/t/7"));
  assert.match(summary, /fresh authorization/);
  assert.ok(summary.length <= 12_000, `got ${summary.length}`);
});

test("one failed slice doesn't lose the slices before it or stop the ones after it", async () => {
  replies = ["summary-one", null, "summary-three"];
  const history = ["m1", "m2", "m3"].map((m) => msg(m, "a".repeat(80_000)));
  assert.equal(await checkpoint(history), "summary-three");
  assert.ok(prompts[2].includes("summary-one"), "the fallback extract still carries the first slice's summary");
  assert.ok(prompts[2].includes("m2"), "and an excerpt of the slice that failed");
});

test("a blank model reply keeps the previous checkpoint", async () => {
  replies = ["   "];
  assert.equal(await checkpoint([msg("first")], "Ticket ACME-42 is open"), "Ticket ACME-42 is open");
});

test("nothing to compact returns the previous checkpoint without calling the model", async () => {
  assert.equal(await checkpoint([], "prior"), "prior");
  assert.equal(await checkpoint([], null), "");
  assert.equal(prompts.length, 0);
});

test("every compacted message reaches the summary model, including text that grows when JSON-escaped", {
  todo: "slices are sized on raw text but rendered as JSON, so newline- or quote-heavy slices pass the 120k-char cap and their last messages are dropped",
}, async () => {
  replies = ["one", "two", "three"];
  const history = Array.from({ length: 10 }, (_, i) => msg(`marker-${i}-end`, "\n".repeat(10_000)));
  await checkpoint(history);
  const sent = prompts.join("\n");
  assert.deepEqual(history.map((m) => m.id).filter((id) => !sent.includes(id)), []);
});
