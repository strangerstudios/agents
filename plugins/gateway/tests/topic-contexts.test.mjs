import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import { buildSystemPromptParts } from "../src/runtime/prompt-builder.js";

function makeConfig() {
  const dir = mkdtempSync(path.join(tmpdir(), "topic-ctx-"));
  mkdirSync(path.join(dir, "prompts"));
  writeFileSync(path.join(dir, "prompts/verify.md"), "VERIFY-FIRST BODY");
  return {
    identity: { assistant_name: "Testbot" },
    prompts: {
      topic_contexts: [
        { name: "Acme Verify-First", file: "prompts/verify.md", keywords: ["acme", "ticket"] },
      ],
    },
    history: { enabled: false },
    __meta: { configPath: path.join(dir, "deployment.yaml") },
  };
}

const context = {
  platform: "slack",
  workspace: "test",
  channelId: "C1",
  userName: "Tester",
  permissionLevel: "elevated",
};

test("topic context injects when the message matches a keyword", () => {
  const parts = buildSystemPromptParts({
    config: makeConfig(), context, profile: {}, memories: [], history: [],
    text: "does Acme prorate upgrades?",
  });
  assert.match(parts.dynamic, /Topic Context: Acme Verify-First/);
  assert.match(parts.dynamic, /VERIFY-FIRST BODY/);
});

test("topic context stays out of non-matching conversations", () => {
  const parts = buildSystemPromptParts({
    config: makeConfig(), context, profile: {}, memories: [], history: [],
    text: "what time is the meeting tomorrow?",
  });
  assert.doesNotMatch(parts.dynamic, /VERIFY-FIRST BODY/);
});

test("keywords in recent thread history keep the block loaded for follow-ups", () => {
  const history = [
    { role: "user", content: "can you look at this acme ticket?" },
    { role: "assistant", content: "sure, here is what I found" },
  ];
  const parts = buildSystemPromptParts({
    config: makeConfig(), context, profile: {}, memories: [], history,
    text: "hmm, can you check that again?",
  });
  assert.match(parts.dynamic, /VERIFY-FIRST BODY/);
});

test("only the last five history messages are scanned", () => {
  const history = [
    { role: "user", content: "acme question way back" },
    ...Array.from({ length: 5 }, (_, i) => ({ role: "user", content: `filler ${i}` })),
  ];
  const parts = buildSystemPromptParts({
    config: makeConfig(), context, profile: {}, memories: [], history,
    text: "and what about that other thing?",
  });
  assert.doesNotMatch(parts.dynamic, /VERIFY-FIRST BODY/);
});

test("thread root message keeps topic context loaded past five replies", () => {
  const history = [
    { role: "assistant", content: "Morning email digest — acme items" },
    ...Array.from({ length: 6 }, (_, i) => ({ role: "user", content: `follow-up ${i}` })),
  ];
  const parts = buildSystemPromptParts({
    config: makeConfig(),
    context: { ...context, threadId: "1795869020.476579" },
    profile: {}, memories: [], history,
    text: "ignore that second one, I handled it",
  });
  assert.match(parts.dynamic, /VERIFY-FIRST BODY/);
});

function makeScopedConfig(overrides = {}) {
  const config = makeConfig();
  config.prompts.topic_contexts = [{
    name: "Email VA",
    file: "prompts/verify.md",
    keywords: ["email", "inbox"],
    ...overrides,
  }];
  return config;
}

test("workspace allow-list skips other workspaces", () => {
  const parts = buildSystemPromptParts({
    config: makeScopedConfig({ workspaces: ["homebase"] }),
    context: { ...context, workspace: "acme" },
    profile: {}, memories: [], history: [],
    text: "can you check that email?",
  });
  assert.doesNotMatch(parts.dynamic, /VERIFY-FIRST BODY/);
});

test("workspace allow-list injects for a matching workspace", () => {
  const parts = buildSystemPromptParts({
    config: makeScopedConfig({ workspaces: ["homebase"] }),
    context: { ...context, workspace: "homebase" },
    profile: {}, memories: [], history: [],
    text: "can you check that email?",
  });
  assert.match(parts.dynamic, /VERIFY-FIRST BODY/);
});

test("permission_levels allow-list skips other speakers", () => {
  const parts = buildSystemPromptParts({
    config: makeScopedConfig({ permission_levels: ["admin"] }),
    context: { ...context, permissionLevel: "acme-team" },
    profile: {}, memories: [], history: [],
    text: "can you check that email?",
  });
  assert.doesNotMatch(parts.dynamic, /VERIFY-FIRST BODY/);
});

test("permission_levels allow-list injects for a matching speaker", () => {
  const parts = buildSystemPromptParts({
    config: makeScopedConfig({ permission_levels: ["admin"] }),
    context: { ...context, permissionLevel: "admin" },
    profile: {}, memories: [], history: [],
    text: "can you check that email?",
  });
  assert.match(parts.dynamic, /VERIFY-FIRST BODY/);
});

test("the prompt parts name the topic contexts they carry", () => {
  const matched = buildSystemPromptParts({
    config: makeConfig(), context, profile: {}, memories: [], history: [],
    text: "does Acme prorate upgrades?",
  });
  assert.deepEqual(matched.topics, ["Acme Verify-First"]);

  const unmatched = buildSystemPromptParts({
    config: makeConfig(), context, profile: {}, memories: [], history: [],
    text: "what time is the meeting tomorrow?",
  });
  assert.deepEqual(unmatched.topics, []);
});

test("thread history still drives the topic match when the turn sends it as messages", () => {
  const history = [
    { role: "user", content: "what's the status of the Acme ticket?" },
    { role: "assistant", content: "Closed yesterday." },
    ...Array.from({ length: 6 }, (_, i) => ({ role: "user", content: `note ${i + 1}` })),
  ];
  const parts = buildSystemPromptParts({
    config: makeConfig(),
    context: { ...context, threadId: "100.1" },
    profile: {}, memories: [], history, skipThreadHistory: true,
    text: "summarize it in one line",
  });
  assert.match(parts.dynamic, /Topic Context: Acme Verify-First/);
  assert.doesNotMatch(parts.dynamic, /Closed yesterday/);
});
