// /api/jobs routes: who sees a run's private input, who may cancel it, and what a worker can claim.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { JobTypeDefinition } from "../lib/jobs/types.ts";

const dataDir = mkdtempSync(join(tmpdir(), "jobs-routes-"));
process.env.DATA_DIR = dataDir;
process.env.STRANGER_AGENTS_JWT_SECRET = "test-secret-for-jobs-routes-0123456789";
process.env.STRANGER_AGENTS_FEATURES = "jobs";
register("../scripts/test-ts-loader.mjs", import.meta.url);

const { addFilter } = await import("../lib/plugins/hooks" + ".ts");
const { generateApiKey } = await import("../lib/api-auth" + ".ts");
const { createThread, getDb } = await import("../lib/db" + ".ts");
const { getRun, insertRun } = await import("../lib/jobs/store" + ".ts");
const listRoute = await import("../app/api/jobs/route" + ".ts");
const runRoute = await import("../app/api/jobs/[id]/route" + ".ts");
const cancelRoute = await import("../app/api/jobs/[id]/cancel/route" + ".ts");
const claimRoute = await import("../app/api/jobs/claim/route" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const type: JobTypeDefinition = { id: "test:job", label: "Job", input: z.object({}).passthrough(), executor: "exec", allowedProfiles: ["*"], command: () => ["true"] };
addFilter("jobs:types", (types: JobTypeDefinition[]) => [...types, type]);

const db = getDb();
const key: Record<string, string> = {};
for (const [id, name, role] of [[1, "admin", "admin"], [2, "requester", "member"], [3, "reader", "member"], [4, "outsider", "member"]] as const) {
  db.prepare("INSERT INTO users (id, email, role) VALUES (?, ?, ?)").run(id, `${name}@example.com`, role);
  key[name] = generateApiKey(id, "cli").rawKey;
}
const workerKey = generateApiKey(1, "worker", ["jobs:worker"]).rawKey;
// The reader owns the chat, so they can see the requester's run in it, but not its private fields.
const threadId = createThread({ userId: 3, title: "Shared work" }).id;
const addRun = (requires = ["exec"]): number =>
  insertRun(db, { jobType: "test:job", input: { brief: "private brief" }, executor: "exec", requires, threadId, requestedBy: 2 });

const req = (token: string, query = "", body?: unknown) =>
  new Request(`http://example.com/api/jobs${query}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const ctx = (id: number) => ({ params: Promise.resolve({ id: String(id) }) });
const listIds = async (who: string, query = "") =>
  ((await (await listRoute.GET(req(key[who], query))).json()) as { jobs: { id: number }[] }).jobs.map((j) => j.id);

test("a run's input goes to its requester and admins, not to others who can read the chat", async () => {
  const id = addRun();
  for (const who of ["requester", "admin"]) {
    const { job } = (await (await runRoute.GET(req(key[who]), ctx(id))).json()) as { job: { input: unknown } };
    assert.deepEqual(job.input, { brief: "private brief" }, who);
  }
  const shared = await runRoute.GET(req(key.reader), ctx(id));
  assert.equal(shared.status, 200);
  assert.ok(!(await shared.text()).includes("private brief"));
  assert.equal((await runRoute.GET(req(key.outsider), ctx(id))).status, 404);
});

test("the list shows your own runs; all=1 widens it only for admins, and a chat's runs need chat access", async () => {
  const id = addRun();
  assert.ok((await listIds("requester")).includes(id));
  assert.deepEqual(await listIds("outsider", "?all=1"), []);
  assert.ok((await listIds("admin", "?all=1")).includes(id));
  assert.ok((await listIds("reader", `?thread=${threadId}`)).includes(id));
  assert.equal((await listRoute.GET(req(key.outsider, `?thread=${threadId}`))).status, 403);
});

test("only the requester or an admin can cancel a run, and only once", async () => {
  const id = addRun();
  assert.equal((await cancelRoute.POST(req(key.outsider, "", {}), ctx(id))).status, 404);
  assert.equal((await cancelRoute.POST(req(key.reader, "", {}), ctx(id))).status, 403);
  assert.equal(getRun(db, id)?.status, "queued");
  assert.equal((await cancelRoute.POST(req(key.requester, "", {}), ctx(id))).status, 200);
  assert.equal(getRun(db, id)?.status, "cancelled");
  assert.equal((await cancelRoute.POST(req(key.admin, "", {}), ctx(id))).status, 409);
});

test("a worker can't claim the app's in-process runs by asking for that capability", async () => {
  const id = addRun(["in-process"]);
  const res = await claimRoute.POST(req(workerKey, "", { workerId: "w1", capabilities: ["in-process"], max: 16 }));
  assert.deepEqual(await res.json(), { jobs: [] });
  assert.equal(getRun(db, id)?.status, "queued");
});
