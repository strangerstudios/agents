import { test } from "node:test";
import assert from "node:assert/strict";
import { discordifyMarkdown, extractUploads } from "../src/platforms/discord/helpers.js";

test("discordifyMarkdown preserves masked links", () => {
  const out = discordifyMarkdown("Read [the docs](https://example.com/x) now");
  assert.ok(out.includes("[the docs](https://example.com/x)"));
});

test("discordifyMarkdown renormalizes 4-space list indents to 2-space steps", () => {
  const out = discordifyMarkdown("- top\n    - sub a\n    - sub b\n        - subsub");
  assert.equal(out, "- top\n  - sub a\n  - sub b\n    - subsub");
});

test("discordifyMarkdown scopes indent detection per list block", () => {
  const out = discordifyMarkdown("- a\n    - four-space sub\n\ntext\n\n- b\n  - two-space sub");
  assert.ok(out.includes("- a\n  - four-space sub"), "4-space block renormalized");
  assert.ok(out.includes("- b\n  - two-space sub"), "2-space block untouched");
});

test("discordifyMarkdown leaves list markers inside code fences alone", () => {
  const src = "```\n    - not a list\n```";
  assert.equal(discordifyMarkdown(src), src);
});

test("extractUploads pulls UPLOAD markers and cleans text", () => {
  const { cleanOutput, uploadPaths } = extractUploads("Here you go [UPLOAD:/tmp/a.md]\n\n\n done");
  assert.deepEqual(uploadPaths, ["/tmp/a.md"]);
  assert.ok(!cleanOutput.includes("UPLOAD"));
});

test("discordifyMarkdown sanitizes single and double backtick smart quotes", () => {
  assert.equal(discordifyMarkdown("Use `‘hi’` and ``“hi”``."), "Use `'hi'` and ``\"hi\"``.");
  assert.equal(discordifyMarkdown("Use ``a`“hi”`b``."), "Use ``a`\"hi\"`b``.");
});

test("discordifyMarkdown sanitizes inline NBSP and zero-width characters", () => {
  assert.equal(discordifyMarkdown("`a\u00a0b\u200bc` and ``d\u00a0e\u200df``"), "`a bc` and ``d ef``");
});

test("discordifyMarkdown leaves prose and code arrows unchanged", () => {
  const text = "“hi”\u00a0a\u200bb → `a → b`";
  assert.equal(discordifyMarkdown(text), text);
});

test("discordifyMarkdown sanitizes a mixed line and fenced block", () => {
  assert.equal(
    discordifyMarkdown("“Prose” `“x”\u00a0=\u200b1` and ``‘y’``\n```js\n“z”\u00a0=\u200b2;\n```"),
    "“Prose” `\"x\" =1` and ``'y'``\n```js\n\"z\" =2;\n```",
  );
});
