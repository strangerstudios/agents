import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { appendFile, mkdir, mkdtemp, rename, stat, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { ClaudeTranscriptReader } from "../src/session-bridge/transcripts/claude-transcript.mjs";

const execFileAsync = promisify(execFile);

async function fixture(options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "claude-transcript-test-"));
  const sessionId = options.sessionId ?? "synthetic-session";
  const transcriptPath = path.join(dir, `${sessionId}.jsonl`);
  await writeFile(transcriptPath, options.content ?? "");
  const reader = new ClaudeTranscriptReader({ sessionId, transcriptPath, ...options.reader });
  return { dir, sessionId, transcriptPath, reader };
}

function line(row) {
  return `${JSON.stringify(row)}\n`;
}

function user(sessionId, text, extra = {}) {
  return {
    type: "user",
    sessionId,
    uuid: extra.uuid ?? `user-${Math.random()}`,
    userType: "external",
    message: { role: "user", content: [{ type: "text", text }] },
    ...extra,
  };
}

function assistant(sessionId, content, extra = {}) {
  return {
    type: "assistant",
    sessionId,
    uuid: extra.uuid ?? `assistant-${Math.random()}`,
    message: { role: "assistant", content },
    ...extra,
  };
}

function stopBoundary(fixture, throughOffset) {
  return {
    hookEventName: "Stop",
    successful: true,
    sessionId: fixture.sessionId,
    transcriptPath: fixture.transcriptPath,
    throughOffset,
  };
}

function stopSummary(sessionId, parentUuid, extra = {}) {
  return {
    type: "system",
    subtype: "stop_hook_summary",
    sessionId,
    uuid: `summary-${Math.random()}`,
    parentUuid,
    preventedContinuation: false,
    hookErrors: [],
    ...extra,
  };
}

test("rejects symlinks, directories, and FIFOs as transcript paths", async () => {
  const symlinkFixture = await fixture();
  const target = `${symlinkFixture.transcriptPath}.target`;
  await rename(symlinkFixture.transcriptPath, target);
  await symlink(target, symlinkFixture.transcriptPath);
  await assert.rejects(() => symlinkFixture.reader.poll(), { code: "INVALID_TRANSCRIPT_FILE" });

  const directoryFixture = await fixture({ sessionId: "directory-session" });
  await unlink(directoryFixture.transcriptPath);
  await mkdir(directoryFixture.transcriptPath);
  await assert.rejects(() => directoryFixture.reader.poll(), { code: "INVALID_TRANSCRIPT_FILE" });

  const fifoFixture = await fixture({ sessionId: "fifo-session" });
  await unlink(fifoFixture.transcriptPath);
  await execFileAsync("mkfifo", [fifoFixture.transcriptPath]);
  await assert.rejects(() => fifoFixture.reader.poll(), { code: "INVALID_TRANSCRIPT_FILE" });
});

test("opens nonblocking without following links and rejects pre/post-open inode substitution", async () => {
  let openedFlags = null;
  let closed = false;
  const regular = (dev, ino) => ({ dev, ino, size: 0, isFile: () => true, isSymbolicLink: () => false });
  const fileSystem = {
    lstat: async () => regular(1, 10),
    open: async (_path, flags) => {
      openedFlags = flags;
      return {
        stat: async () => regular(1, 11),
        close: async () => { closed = true; },
      };
    },
  };
  const reader = new ClaudeTranscriptReader({
    sessionId: "race-session",
    transcriptPath: "/synthetic/race-session.jsonl",
    fileSystem,
  });
  await assert.rejects(() => reader.poll(), { code: "TRANSCRIPT_CHANGED" });
  assert.equal(openedFlags & constants.O_NONBLOCK, constants.O_NONBLOCK);
  if (constants.O_NOFOLLOW) assert.equal(openedFlags & constants.O_NOFOLLOW, constants.O_NOFOLLOW);
  assert.equal(closed, true);
});

test("rejects a non-regular file substituted at open time", async () => {
  let closed = false;
  const fileSystem = {
    lstat: async () => ({ dev: 1, ino: 10, isFile: () => true, isSymbolicLink: () => false }),
    open: async () => ({
      stat: async () => ({ dev: 1, ino: 10, size: 0, isFile: () => false }),
      close: async () => { closed = true; },
    }),
  };
  const reader = new ClaudeTranscriptReader({
    sessionId: "type-race-session",
    transcriptPath: "/synthetic/type-race-session.jsonl",
    fileSystem,
  });
  await assert.rejects(() => reader.poll(), { code: "INVALID_TRANSCRIPT_FILE" });
  assert.equal(closed, true);
});

test("projects only main-chain human prompts and assistant public text", async () => {
  const f = await fixture();
  await appendFile(f.transcriptPath, [
    line(user(f.sessionId, "Human prompt", { uuid: "human" })),
    line(user(f.sessionId, "tool output", {
      uuid: "tool-result",
      message: { role: "user", content: [{ type: "tool_result", content: "secret result" }] },
    })),
    line(user(f.sessionId, "meta injection", { uuid: "meta", isMeta: true })),
    line(user(f.sessionId, "[Request interrupted by user]", { uuid: "interrupted" })),
    line(assistant(f.sessionId, [
      { type: "thinking", thinking: "private thought" },
      { type: "text", text: "Public answer" },
      { type: "tool_use", name: "Bash", input: { command: "secret-command" } },
    ], { uuid: "answer" })),
    line(assistant(f.sessionId, [{ type: "text", text: "subagent output" }], {
      uuid: "subagent",
      isSidechain: true,
      agentId: "agent-1",
    })),
  ].join(""));

  const size = (await stat(f.transcriptPath)).size;
  const result = await f.reader.poll(undefined, { boundary: stopBoundary(f, size) });
  assert.deepEqual(result.events.map(({ offset, ...event }) => event), [
    { type: "input", messageId: "human", text: "Human prompt" },
    { type: "output", phase: "commentary", messageId: "answer", text: "Public answer" },
    { type: "final", messageId: "answer" },
  ]);
  assert.equal(result.events.at(-1).offset, size);
  assert.ok(result.events.every((event) => !JSON.stringify(event).includes("private thought")));
  assert.ok(result.events.every((event) => !JSON.stringify(event).includes("secret-command")));
  assert.ok(result.events.every((event) => !JSON.stringify(event).includes("subagent output")));
});

test("holds partial lines and fragmented UTF-8 until a newline completes the record", async () => {
  const f = await fixture();
  const encoded = Buffer.from(line(user(f.sessionId, "café", { uuid: "utf8" })), "utf8");
  const splitAt = encoded.indexOf(Buffer.from("é")) + 1;
  await writeFile(f.transcriptPath, encoded.subarray(0, splitAt));

  const partial = await f.reader.poll();
  assert.deepEqual(partial.events, []);
  assert.equal(partial.cursor.offset, 0);

  await appendFile(f.transcriptPath, encoded.subarray(splitAt));
  const complete = await f.reader.poll(partial.cursor);
  assert.equal(complete.events[0].text, "café");
  assert.equal(complete.cursor.offset, encoded.length);
});

test("malformed rows yield metadata-only diagnostics with no raw text leakage", async () => {
  const f = await fixture({ content: "{private malformed material}\n" });
  const result = await f.reader.poll();
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.diagnostics, [{ code: "MALFORMED_ROW", offset: 0 }]);
  assert.doesNotMatch(JSON.stringify(result), /private malformed material/);
});

test("updates the cursor anchor while skipping a multi-chunk oversized row", async () => {
  const f = await fixture({ reader: { maxReadBytes: 512, maxLineBytes: 256 } });
  await writeFile(f.transcriptPath, "x".repeat(1200));
  const first = await f.reader.poll();
  assert.equal(first.cursor.offset, 512);
  const second = await f.reader.poll(first.cursor);
  assert.equal(second.cursor.offset, 1024);
  assert.equal(second.cursor.skipUntilNewline, true);
  assert.equal(second.reset, null);

  await appendFile(f.transcriptPath, `\n${line(user(f.sessionId, "after chunks", { uuid: "after-chunks" }))}`);
  const third = await f.reader.poll(second.cursor);
  assert.equal(third.reset, null);
  assert.equal(third.events[0].messageId, "after-chunks");
});

test("makes progress when maxReadBytes equals maxLineBytes and no newline is visible", async () => {
  const f = await fixture({ reader: { maxReadBytes: 64, maxLineBytes: 64 } });
  await writeFile(f.transcriptPath, "x".repeat(64));
  const result = await f.reader.poll();
  assert.equal(result.cursor.offset, 64);
  assert.equal(result.cursor.skipUntilNewline, true);
  assert.deepEqual(result.diagnostics, [{ code: "LINE_TOO_LARGE", offset: 0 }]);
});

test("signals truncation and rotation without replaying replacement contents", async () => {
  const f = await fixture({ content: line(user("synthetic-session", "first", { uuid: "first" })) });
  const first = await f.reader.poll();
  await truncate(f.transcriptPath, 0);
  const truncated = await f.reader.poll(first.cursor);
  assert.deepEqual(truncated.reset, { reason: "truncation" });
  assert.deepEqual(truncated.events, []);

  await appendFile(f.transcriptPath, line(user(f.sessionId, "after truncate", { uuid: "after-truncate" })));
  const afterTruncate = await f.reader.poll(truncated.cursor);
  assert.equal(afterTruncate.events[0].messageId, "after-truncate");

  const rewritten = `${line(user(f.sessionId, "rewritten history", { uuid: "rewritten" }))}${" ".repeat(afterTruncate.cursor.offset)}`;
  await writeFile(f.transcriptPath, rewritten);
  const rewrittenReset = await f.reader.poll(afterTruncate.cursor);
  assert.deepEqual(rewrittenReset.reset, { reason: "truncation" });
  assert.deepEqual(rewrittenReset.events, []);

  await rename(f.transcriptPath, `${f.transcriptPath}.old`);
  await writeFile(f.transcriptPath, line(user(f.sessionId, "replacement history", { uuid: "replacement" })));
  const rotated = await f.reader.poll(rewrittenReset.cursor);
  assert.deepEqual(rotated.reset, { reason: "rotation" });
  assert.deepEqual(rotated.events, []);
  await appendFile(f.transcriptPath, line(user(f.sessionId, "after rotation", { uuid: "after-rotation" })));
  const afterRotation = await f.reader.poll(rotated.cursor);
  assert.deepEqual(afterRotation.events.map((event) => event.messageId), ["after-rotation"]);
});

test("rejects transcript, cursor, row, and Stop-boundary session mismatches", async () => {
  const f = await fixture();
  assert.throws(
    () => new ClaudeTranscriptReader({ sessionId: "other", transcriptPath: f.transcriptPath }),
    { code: "TRANSCRIPT_MISMATCH" },
  );
  await assert.rejects(() => f.reader.poll({ version: 1, sessionId: "other", transcriptPath: f.transcriptPath, offset: 0 }), {
    code: "CURSOR_MISMATCH",
  });

  await writeFile(f.transcriptPath, line(user("other", "wrong session", { uuid: "wrong" })));
  await assert.rejects(() => f.reader.poll(), { code: "SESSION_MISMATCH" });

  await writeFile(f.transcriptPath, line(user(f.sessionId, "right session", { uuid: "right" })));
  const size = (await stat(f.transcriptPath)).size;
  await assert.rejects(() => f.reader.poll(undefined, {
    boundary: { ...stopBoundary(f, size), sessionId: "other" },
  }), { code: "SESSION_MISMATCH" });
  await assert.rejects(() => f.reader.poll(undefined, {
    boundary: { ...stopBoundary(f, size), hookEventName: "SubagentStop", agentId: "agent-1" },
  }), { code: "INVALID_BOUNDARY" });
});

test("finalizes only the latest assistant after the latest human prompt", async () => {
  const f = await fixture();
  await appendFile(f.transcriptPath, [
    line(user(f.sessionId, "old prompt", { uuid: "old-user" })),
    line(assistant(f.sessionId, [{ type: "text", text: "old answer" }], { uuid: "old-answer" })),
  ].join(""));
  const old = await f.reader.poll();

  await appendFile(f.transcriptPath, line(user(f.sessionId, "new prompt", { uuid: "new-user" })));
  const newPrompt = await f.reader.poll(old.cursor);
  const promptBoundary = stopBoundary(f, newPrompt.cursor.offset);
  const notFinal = await f.reader.poll(newPrompt.cursor, { boundary: promptBoundary });
  assert.deepEqual(notFinal.events, []);

  await appendFile(f.transcriptPath, line(assistant(f.sessionId, [{ type: "text", text: "new answer" }], { uuid: "new-answer" })));
  const answer = await f.reader.poll(notFinal.cursor);
  assert.equal(answer.events[0].phase, "commentary");
  const finalized = await f.reader.poll(answer.cursor, { boundary: stopBoundary(f, answer.cursor.offset) });
  assert.deepEqual(finalized.events, [{ type: "final", messageId: "new-answer", offset: answer.cursor.offset }]);
  const duplicate = await f.reader.poll(finalized.cursor, { boundary: stopBoundary(f, finalized.cursor.offset) });
  assert.deepEqual(duplicate.events, []);
});

test("a Stop boundary cannot consume or finalize a later turn already present on disk", async () => {
  const f = await fixture();
  const firstTurn = [
    line(user(f.sessionId, "first prompt", { uuid: "first-user" })),
    line(assistant(f.sessionId, [{ type: "text", text: "first answer" }], { uuid: "first-answer" })),
  ].join("");
  const secondTurn = [
    line(user(f.sessionId, "second prompt", { uuid: "second-user" })),
    line(assistant(f.sessionId, [{ type: "text", text: "second answer" }], { uuid: "second-answer" })),
  ].join("");
  await writeFile(f.transcriptPath, firstTurn + secondTurn);

  const first = await f.reader.poll(undefined, { boundary: stopBoundary(f, Buffer.byteLength(firstTurn)) });
  assert.deepEqual(first.events.map((event) => event.messageId), ["first-user", "first-answer", "first-answer"]);
  assert.equal(first.events.at(-1).type, "final");
  assert.equal(first.hasMore, true);

  const second = await f.reader.poll(first.cursor);
  assert.deepEqual(second.events.map((event) => event.messageId), ["second-user", "second-answer"]);
});

test("defers a valid Stop boundary until pagination consumes through it", async () => {
  const f = await fixture({ reader: { maxReadBytes: 256, maxLineBytes: 256 } });
  const transcript = [
    line(user(f.sessionId, "p".repeat(80), { uuid: "paged-user" })),
    line(assistant(f.sessionId, [{ type: "text", text: "a".repeat(80) }], { uuid: "paged-answer" })),
  ].join("");
  await writeFile(f.transcriptPath, transcript);
  const boundary = stopBoundary(f, Buffer.byteLength(transcript));

  const first = await f.reader.poll(undefined, { boundary });
  assert.equal(first.hasMore, true);
  assert.ok(first.events.every((event) => event.type !== "final"));
  const second = await f.reader.poll(first.cursor, { boundary });
  assert.equal(second.events.at(-1).type, "final");
  assert.equal(second.events.at(-1).messageId, "paged-answer");
});

test("finalizes from a successful main stop summary appended after the assistant", async () => {
  const f = await fixture();
  await appendFile(f.transcriptPath, line(user(f.sessionId, "prompt", { uuid: "summary-user" })));

  // The Stop hook snapshot can arrive before Claude flushes either the assistant
  // row or its native stop summary. It must not manufacture a final at EOF.
  const stopSnapshotOffset = (await stat(f.transcriptPath)).size;
  const beforeAssistant = await f.reader.poll(undefined, {
    boundary: stopBoundary(f, stopSnapshotOffset),
  });
  assert.deepEqual(beforeAssistant.events.map((event) => event.type), ["input"]);

  await appendFile(f.transcriptPath, [
    line(assistant(f.sessionId, [{ type: "text", text: "answer" }], {
      uuid: "summary-answer",
      message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "answer" }] },
    })),
    line(stopSummary(f.sessionId, "summary-answer", { hookErrors: ["nonblocking synthetic hook error"] })),
  ].join(""));
  const settled = await f.reader.poll(beforeAssistant.cursor);
  assert.deepEqual(settled.events.map(({ offset, ...event }) => event), [
    { type: "output", phase: "commentary", messageId: "summary-answer", text: "answer" },
    { type: "final", messageId: "summary-answer" },
  ]);

  const duplicate = await f.reader.poll(settled.cursor);
  assert.deepEqual(duplicate.events, []);
});

test("does not finalize PreToolUse, non-terminal, tool-use, prevented, sidechain, or mis-parented summaries", async () => {
  const f = await fixture();
  await appendFile(f.transcriptPath, [
    line(user(f.sessionId, "prompt", { uuid: "guard-user" })),
    line(assistant(f.sessionId, [
      { type: "text", text: "tool preface" },
      { type: "tool_use", name: "Read", input: {} },
    ], {
      uuid: "tool-answer",
      message: {
        role: "assistant",
        stop_reason: "end_turn",
        content: [
          { type: "text", text: "tool preface" },
          { type: "tool_use", name: "Read", input: {} },
        ],
      },
    })),
    line(stopSummary(f.sessionId, "tool-answer", { hookLabel: "PreToolUse" })),
    line(assistant(f.sessionId, [{ type: "text", text: "nonterminal answer" }], {
      uuid: "nonterminal-answer",
      message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "text", text: "nonterminal answer" }] },
    })),
    line(stopSummary(f.sessionId, "nonterminal-answer")),
    line(assistant(f.sessionId, [{ type: "text", text: "terminal answer" }], {
      uuid: "guard-answer",
      message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "terminal answer" }] },
    })),
    line(stopSummary(f.sessionId, "guard-answer", { hookLabel: "PreToolUse" })),
    line(stopSummary(f.sessionId, "guard-answer", { preventedContinuation: true })),
    line(stopSummary(f.sessionId, "guard-answer", { isSidechain: true })),
    line(stopSummary(f.sessionId, "different-answer")),
  ].join(""));
  const result = await f.reader.poll();
  assert.deepEqual(result.events.map((event) => event.type), ["input", "output", "output", "output"]);
});
