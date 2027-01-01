import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeEmoji, _emojiSets } from "../src/runtime/skills/reactions.js";

test("plain reactions pass through unchanged", () => {
  assert.equal(normalizeEmoji("+1"), "+1");
  assert.equal(normalizeEmoji("thumbsup"), "thumbsup");
  assert.equal(normalizeEmoji("x"), "x");
});

test("normalized skin-toned accept/cancel reactions match the emoji sets", () => {
  assert.ok(_emojiSets.ACCEPT.has(normalizeEmoji("+1::skin-tone-3")));
  assert.ok(_emojiSets.CANCEL.has(normalizeEmoji("-1::skin-tone-2")));
});

test("empty and null input normalize to empty string", () => {
  assert.equal(normalizeEmoji(""), "");
  assert.equal(normalizeEmoji(null), "");
  assert.equal(normalizeEmoji(undefined), "");
});
