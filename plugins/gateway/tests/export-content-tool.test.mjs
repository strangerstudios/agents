import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { buildTools } from "../src/runtime/tools.js";
import { filterUploadPaths, uploadDisplayName } from "../src/runtime/upload-paths.js";

function exportTool() {
  const tools = buildTools({
    context: { platform: "slack", workspace: "test", userId: "U1", userName: "Alex", isDM: true, channelVisibility: "dm" },
    profile: { can_use_tools: true },
    deployment: { deployment: { id: "test" }, memory: {}, identity: { assistant_name: "Botley" } },
    acl: { tools: { enabled: true, allow: ["*"] } },
    onToolEvent: async () => {},
  });
  assert.ok(tools.export_content, "export_content is available");
  return tools.export_content;
}

function markerPath(output) {
  const match = String(output).match(/^\[UPLOAD:(\/[^\]]+)\]$/);
  assert.ok(match, `expected a single upload marker, got ${output}`);
  return match[1];
}

test("export_content writes a private, uniquely named export that default upload roots accept", async (t) => {
  const tool = exportTool();
  const first = markerPath(await tool.execute({ content: "# notes", filename: "notes.md" }));
  const second = markerPath(await tool.execute({ content: "# other", filename: "notes.md" }));
  t.after(() => rmSync(dirname(first), { recursive: true, force: true }));

  assert.notEqual(first, second, "same filename never collides or overwrites");
  assert.equal(readFileSync(first, "utf8"), "# notes");
  assert.equal(statSync(first).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(first)).mode & 0o777, 0o700);
  assert.equal(uploadDisplayName(first), "notes.md");
  assert.deepEqual(filterUploadPaths([first, second]), { allowed: [first, second], denied: [] });
});

test("export_content neutralizes path separators in the requested filename", async (t) => {
  const tool = exportTool();
  const path = markerPath(await tool.execute({ content: "x", filename: "/home/alex/reports/q3 summary.md" }));
  t.after(() => rmSync(dirname(path), { recursive: true, force: true }));
  assert.equal(uploadDisplayName(path), "-home-alex-reports-q3-summary.md");
  assert.deepEqual(filterUploadPaths([path]).allowed, [path]);
  // A name that sanitizes into a dotfile stays refused.
  const dotted = markerPath(await tool.execute({ content: "x", filename: "../.ssh/config" }));
  assert.equal(filterUploadPaths([dotted]).denied[0]?.reason, "sensitive basename");
});

test("export_content output named like a secret is still refused at upload time", async (t) => {
  const tool = exportTool();
  const path = markerPath(await tool.execute({ content: "API_KEY=synthetic", filename: ".env" }));
  t.after(() => rmSync(dirname(path), { recursive: true, force: true }));
  assert.deepEqual(filterUploadPaths([path]), { allowed: [], denied: [{ path, reason: "sensitive basename" }] });
});
