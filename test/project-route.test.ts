// Project rename and delete (app/api/projects/[id]): owner only, and deleting never deletes chats.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ApiAuthModule from "../lib/api-auth";
import type * as DbModule from "../lib/db";

const dataDir = mkdtempSync(join(tmpdir(), "project-route-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-project-route-0123456789";
process.env.STRANGER_AGENTS_FEATURES = "projects,chat.smart_titles";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { generateApiKey }: typeof ApiAuthModule = await import("../lib/api-auth" + ".ts");
const { getDb, createProject, getProject, createThread, getThread }: typeof DbModule = await import("../lib/db" + ".ts");
const route = await import("../app/api/projects/[id]/route" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const addUser = getDb().prepare("INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, ?)");
addUser.run(1, "admin@example.com", "Admin", "admin");
addUser.run(2, "member@example.com", "Member", "member");
addUser.run(3, "botley@example.com", "Botley", "member");
const adminKey = generateApiKey(1, "cli").rawKey;
const ownerKey = generateApiKey(2, "cli").rawKey;
const otherKey = generateApiKey(3, "cli").rawKey;

async function call(method: "PATCH" | "DELETE", id: string, token: string, body?: unknown): Promise<Response> {
  const request = new Request(`http://example.com/api/projects/${id}`, {
    method,
    headers: { Authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return route[method](request, { params: Promise.resolve({ id }) });
}

test("only the owner can rename or delete a project; admins and strangers change nothing", async () => {
  const { id } = createProject({ name: "Acme", userId: 2 });
  for (const [token, status] of [["fg_unknown", 401], [otherKey, 403], [adminKey, 403]] as const) {
    assert.equal((await call("PATCH", id, token, { name: "Taken" })).status, status);
    assert.equal((await call("DELETE", id, token)).status, status);
  }
  assert.equal(getProject(id)?.name, "Acme");
});

test("a partial update leaves the other fields and the owner alone", async () => {
  const { id } = createProject({ name: "Acme", icon: "A", userId: 2 });
  const res = await call("PATCH", id, ownerKey, { name: "Acme 2", user_id: 3, id: "other" });
  assert.equal(res.status, 200);
  const project = getProject(id)!;
  assert.deepEqual([project.name, project.icon, project.user_id], ["Acme 2", "A", 2]);
});

test("descriptions collapse to one line of at most 200 characters and can be cleared", async () => {
  const { id } = createProject({ name: "Acme", userId: 2 });
  const describe = async (description: unknown) => {
    await call("PATCH", id, ownerKey, { name: "Acme", description });
    return getProject(id)?.description ?? null;
  };
  assert.equal(await describe("  Launch\n\n  work\tfor Acme "), "Launch work for Acme");
  assert.equal(await describe(42), "Launch work for Acme", "a non-string leaves it alone");
  assert.equal((await describe("x".repeat(500)))?.length, 200);
  assert.equal(await describe(" \n "), null);
  await describe("back again");
  assert.equal(await describe(null), null);
});

test("deleting a project keeps its chats and unfiles them", async () => {
  const { id } = createProject({ name: "Acme", userId: 2 });
  createThread({ id: "kept", title: "Kept", userId: 2, projectId: id });
  assert.equal((await call("DELETE", id, ownerKey)).status, 200);
  assert.equal(getProject(id) ?? null, null);
  assert.deepEqual([getThread("kept")?.title, getThread("kept")?.project_id], ["Kept", null]);
  assert.equal((await call("DELETE", id, ownerKey)).status, 404);
});
