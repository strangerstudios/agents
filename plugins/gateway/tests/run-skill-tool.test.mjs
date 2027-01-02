import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTools } from "../src/runtime/tools.js";

const acl = {
  tools: { enabled: true, allow: ["run_skill"] },
  skills: { enabled: true, allowed: ["*"], concurrency_limit: 4 },
};
const context = {
  platform: "slack",
  workspace: "acme",
  userId: "U1",
  userName: "Alex",
  channelId: "C1",
  threadId: "111.222",
};

function makeSkillsDir() {
  const dir = mkdtempSync(join(tmpdir(), "run-skill-test-"));
  writeFileSync(
    join(dir, "videogen.md"),
    "---\nname: videogen\ndescription: test skill\nexecution: background\nrequired_params: [PROMPT]\n---\nGenerate {{PROMPT}}\n"
  );
  return dir;
}

function makeDeployment(skillsDir) {
  return { deployment: { id: "test" }, memory: {}, history: {}, skills: { dir: skillsDir } };
}

test("run_skill is offered when allowed and gated by the ACL allow-list", () => {
  const deployment = makeDeployment(makeSkillsDir());
  const tools = buildTools({ context, profile: {}, deployment, acl, client: {} });
  assert.ok(tools?.run_skill, "run_skill offered to an allowed profile");

  const denied = buildTools({
    context,
    profile: {},
    deployment,
    acl: { ...acl, tools: { enabled: true, allow: ["run_command"] } },
    client: {},
  });
  assert.equal(denied?.run_skill, undefined, "run_skill hidden when not in allow-list");
});

test("run_skill fails cleanly without a platform client", async () => {
  const deployment = makeDeployment(makeSkillsDir());
  const tools = buildTools({ context, profile: {}, deployment, acl });
  const result = await tools.run_skill.execute({ skill: "videogen", params: { PROMPT: "x" } });
  assert.equal(result.ok, false);
  assert.match(result.error, /client/i);
});

test("run_skill rejects unknown skills and disallowed skills", async () => {
  const deployment = makeDeployment(makeSkillsDir());
  const tools = buildTools({ context, profile: {}, deployment, acl, client: {} });
  const missing = await tools.run_skill.execute({ skill: "nope", params: {} });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /not found/i);

  const blockedAcl = { ...acl, skills: { enabled: true, allowed: ["other-skill"] } };
  const blocked = buildTools({ context, profile: {}, deployment, acl: blockedAcl, client: {} });
  const deniedRun = await blocked.run_skill.execute({ skill: "videogen", params: { PROMPT: "x" } });
  assert.equal(deniedRun.ok, false);
});

test("run_skill starts the runner in dry-run mode and uppercases params", async () => {
  process.env.STRANGER_AGENTS_GATEWAY_SKILLS_DRY_RUN = "1";
  try {
    const deployment = makeDeployment(makeSkillsDir());
    const posted = [];
    const client = {
      chat: { postMessage: async (msg) => { posted.push(msg); return { ts: "1" }; } },
    };
    const tools = buildTools({ context, profile: {}, deployment, acl, client });
    const result = await tools.run_skill.execute({
      skill: "videogen",
      params: { prompt: "robot deadlifts a battery", seconds: "8" },
    });
    assert.equal(result.ok, true);
    assert.equal(result.started, true);
    assert.equal(posted.length, 1, "dry-run posts its summary through the client");
    assert.match(posted[0].text, /DRY RUN/);
    assert.match(posted[0].text, /"PROMPT"/, "params reach the runner uppercased");
    assert.equal(posted[0].channel, "C1");
    assert.equal(posted[0].thread_ts, "111.222");
  } finally {
    delete process.env.STRANGER_AGENTS_GATEWAY_SKILLS_DRY_RUN;
  }
});

test("run_skill rejects missing required params without posting or starting a job", async () => {
  process.env.STRANGER_AGENTS_GATEWAY_SKILLS_DRY_RUN = "1";
  try {
    const dir = makeSkillsDir();
    writeFileSync(
      join(dir, "stock-research.md"),
      "---\nname: stock-research\ndescription: stock analysis\nexecution: background\nparams: [TICKER, PEERS]\n---\nResearch {{TICKER}}\n"
    );
    const deployment = makeDeployment(dir);
    const posted = [];
    const client = {
      chat: { postMessage: async (msg) => { posted.push(msg); return { ts: "1" }; } },
    };
    const tools = buildTools({ context, profile: {}, deployment, acl, client });

    const missingTicker = await tools.run_skill.execute({ skill: "stock-research", params: {} });
    assert.equal(missingTicker.ok, false);
    assert.match(missingTicker.error, /TICKER/);
    assert.equal(posted.length, 0, "must not post anything when required param is missing");

    const missingPrompt = await tools.run_skill.execute({ skill: "videogen" });
    assert.equal(missingPrompt.ok, false);
    assert.match(missingPrompt.error, /PROMPT/);
    assert.equal(posted.length, 0);

    // Providing primary param TICKER without optional PEERS succeeds.
    const okRun = await tools.run_skill.execute({ skill: "stock-research", params: { ticker: "ANT" } });
    assert.equal(okRun.ok, true);
    assert.equal(okRun.started, true);
    assert.equal(posted.length, 1);
  } finally {
    delete process.env.STRANGER_AGENTS_GATEWAY_SKILLS_DRY_RUN;
  }
});

test("run_skill blocks duplicate calls with identical params in the same turn (prevents cache-replay spam)", async () => {
  const dir = makeSkillsDir();
  const cacheDir = mkdtempSync(join(tmpdir(), "run-skill-cache-"));
  const today = new Date().toISOString().split("T")[0];
  writeFileSync(
    join(dir, "stock-research.md"),
    "---\nname: stock-research\ndescription: stock analysis\nexecution: background\nparams: [TICKER, PEERS]\n---\nResearch {{TICKER}}\n"
  );
  writeFileSync(
    join(cacheDir, `stock-research-ANT-${today}.txt`),
    JSON.stringify({ filesPolicy: 2, rawOutput: "Cached ANT report" })
  );
  const deployment = {
    deployment: { id: "test" },
    memory: {},
    history: {},
    skills: { dir, cache_dir: cacheDir },
  };
  const posted = [];
  const client = {
    chat: { postMessage: async (msg) => { posted.push(msg); return { ts: String(posted.length + 1) }; } },
  };
  const tools = buildTools({ context, profile: {}, deployment, acl, client });

  const first = await tools.run_skill.execute({ skill: "stock-research", params: { TICKER: "ANT" } });
  assert.equal(first.ok, true);
  assert.equal(first.cached, true);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 20));
  const postsAfterFirst = posted.length;
  assert.ok(postsAfterFirst >= 1, "first cache hit posts to thread");

  // Second identical call in the same turn is blocked before hitting the runner or posting again.
  const second = await tools.run_skill.execute({ skill: "stock-research", params: { ticker: "ANT" } });
  assert.equal(second.ok, false);
  assert.equal(second.duplicate, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(posted.length, postsAfterFirst, "duplicate call must not spam Slack");
});
