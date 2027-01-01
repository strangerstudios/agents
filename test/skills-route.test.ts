// Skill editing API (app/api/skills): who may write skill files, and where those writes can land.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as DbModule from "../lib/db";

const tmp = mkdtempSync(join(tmpdir(), "skills-route-"));
const root = join(tmp, "app");
const contentDir = join(root, "content");
const skillsDir = join(contentDir, "skills");
mkdirSync(skillsDir, { recursive: true });
process.env.DATA_DIR = join(tmp, "data");
mkdirSync(process.env.DATA_DIR);
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-skills-route-0123456789";
register("../scripts/test-ts-loader.mjs", import.meta.url);
// The route writes under the working directory: keep it inside the temp dir.
process.chdir(root);

const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { getDb }: typeof DbModule = await import("../lib/db" + ".ts");
const route = await import("../app/api/skills/route" + ".ts");

after(() => {
  process.chdir(tmpdir());
  rmSync(tmp, { recursive: true, force: true });
});

const addUser = getDb().prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, ?)");
addUser.run(1, "admin@example.com", "Admin", "admin");
addUser.run(2, "member@example.com", "Member", "member");
const admin = generateApiKey(1, "admin cli").rawKey;
const member = generateApiKey(2, "member cli").rawKey;

const ORIGINAL = "# Brief\n\nWrite a brief.\n";
const briefPath = join(skillsDir, "brief", "SKILL.md");
const outsidePath = join(contentDir, "outside", "SKILL.md");

beforeEach(async () => {
  rmSync(contentDir, { recursive: true, force: true });
  for (const path of [briefPath, outsidePath]) {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, ORIGINAL);
  }
  // A successful edit clears the in-process skill cache left by the previous test.
  await call("PATCH", admin, { id: "brief", body: { content: ORIGINAL } });
});

function call(method: "GET" | "POST" | "PATCH" | "DELETE", token: string, opts: { id?: string; body?: unknown } = {}): Promise<Response> {
  const query = opts.id === undefined ? "" : `?id=${encodeURIComponent(opts.id)}`;
  return route[method](new Request(`http://example.com/api/skills${query}`, {
    method,
    headers: { Authorization: `Bearer ${token}` },
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  }));
}

test("members and unknown callers can't create, edit, or delete a skill", async () => {
  for (const [token, status] of [[member, 403], ["fg_unknown", 401]] as const) {
    assert.equal((await call("POST", token, { body: { id: "new", content: "# New" } })).status, status);
    assert.equal((await call("PATCH", token, { id: "brief", body: { content: "# Changed" } })).status, status);
    assert.equal((await call("DELETE", token, { id: "brief" })).status, status);
  }
  assert.equal(readFileSync(briefPath, "utf8"), ORIGINAL);
  assert.ok(!existsSync(join(skillsDir, "new")));
});

test("skill bodies need a sign-in to read, and the list leaves them out", async () => {
  assert.equal((await call("GET", "fg_unknown", { id: "brief" })).status, 401);
  const list = (await (await call("GET", member)).json()) as Record<string, unknown>[];
  const brief = list.find((s) => s.id === "brief");
  assert.equal(brief?.description, "Write a brief.");
  assert.ok(list.every((s) => !("content" in s)));
  assert.equal(((await (await call("GET", member, { id: "brief" })).json()) as { content: string }).content, ORIGINAL);
  assert.equal((await call("GET", member, { id: "missing" })).status, 404);
});

test("creating a skill turns its id into a plain folder name, so it can't leave the skills folder", async () => {
  const res = await call("POST", admin, { body: { id: "../Outside/Evil", content: "# Evil" } });
  assert.equal(res.status, 201);
  const { id } = (await res.json()) as { id: string };
  assert.match(id, /^[a-z0-9-]+$/);
  assert.equal(readFileSync(join(skillsDir, id, "SKILL.md"), "utf8"), "# Evil");
  assert.ok(!existsSync(join(contentDir, "Outside")));
});

test("an edit is served on the next read, and a deleted skill is gone", async () => {
  assert.equal((await call("PATCH", admin, { id: "brief", body: { content: "# Brief v2" } })).status, 200);
  assert.equal(((await (await call("GET", member, { id: "brief" })).json()) as { name: string }).name, "Brief v2");
  assert.equal((await call("DELETE", admin, { id: "brief" })).status, 200);
  assert.equal((await call("GET", member, { id: "brief" })).status, 404);
  assert.equal((await call("DELETE", admin, { id: "brief" })).status, 404);
});

test("requests missing an id or content change nothing", async () => {
  assert.equal((await call("POST", admin, { body: { id: "new" } })).status, 400);
  assert.equal((await call("PATCH", admin, { body: { content: "x" } })).status, 400);
  assert.equal((await call("PATCH", admin, { id: "brief", body: { content: "" } })).status, 400);
  assert.equal((await call("DELETE", admin)).status, 400);
  assert.equal(readFileSync(briefPath, "utf8"), ORIGINAL);
});

test("an edit can't reach a file outside the skills folder", { todo: "PATCH joins the raw id into the path, so ../ escapes the skills folder" }, async () => {
  const res = await call("PATCH", admin, { id: "../outside", body: { content: "overwritten" } });
  assert.equal(readFileSync(outsidePath, "utf8"), ORIGINAL);
  assert.ok(res.status >= 400);
});

test("a delete removes one skill, never the skills folder or anything above it", { todo: "DELETE joins the raw id into the path, so id=. removes every skill and ../ removes other folders" }, async () => {
  for (const id of [".", "../outside", ".."]) {
    await call("DELETE", admin, { id });
    assert.ok(existsSync(briefPath) && existsSync(outsidePath), `id=${id} deleted more than one skill`);
  }
});
