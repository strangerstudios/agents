import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeXConfig } from "../src/platforms/x/config.js";
import { XClient } from "../src/platforms/x/client.js";
import { createXMessenger } from "../src/platforms/x/messenger.js";
import { ActivityRelay } from "../src/platforms/relay.js";
import { postSkillOutput, sanitizeXSkillText } from "../src/runtime/skills/output.js";
import { parseFrontmatter } from "../src/runtime/skills/discover.js";
import { buildOutputContext, start as startSkillRunner, X_SKILL_FAILURE_REPLY } from "../src/runtime/skills/runner.js";
import { registerWorkerKind } from "../src/runtime/skills/workers/index.js";
import { buildTools } from "../src/runtime/tools.js";
import { handleTurn } from "../src/runtime/turn-handler.js";
import { xWeightedLength } from "../src/platforms/x/format.js";

const DIR = mkdtempSync(join(tmpdir(), "x-admin-media-gen-"));
const DB_PATH = join(DIR, "messages.db");
test.after(() => rmSync(DIR, { recursive: true, force: true }));

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeHarness({ workspace, allowedRoot, maxPostChars = 280, rejectLong = false } = {}) {
  const postedTweets = [];
  const sentDms = [];
  const uploadedInit = [];
  const relayPosts = [];
  let mediaSeq = 0;

  const relay = new ActivityRelay({
    deployment: { identity: { assistant_name: "Botley" } },
    relayConfig: { enabled: true, platform: "ember", workspace: "ws-relay", channel: "DM_RELAY" },
    sourceLabel: "x",
    inboundIcon: "𝕏",
    outboundIcon: "↩️",
    logger: { log: () => {}, warn: () => {} },
    getMessengerImpl: () => ({
      chat: {
        async postMessage(payload) {
          relayPosts.push(payload);
          return { ok: true, ts: `rel_${relayPosts.length}`, channel: payload.channel };
        },
      },
    }),
  });

  const deployment = {
    deployment: { id: "test-x" },
    identity: { assistant_name: "Botley" },
    history: { enabled: true, db_path: DB_PATH },
    memory: { enabled: false },
    uploads: { allowed_roots: [allowedRoot] },
    people: {
      alice: { x_ids: { global: "1001" }, admin: true },
      bob: { x_ids: { global: "1002" }, admin: false },
    },
    profiles: { defaults: { admin: { label: "admin" }, chat: { label: "chat" } } },
    acl: { workspaces: { [workspace]: { default_group: "chat" } } },
  };

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === "/2/users/500/mentions") return jsonResponse({ meta: { result_count: 0 } });
    if (u.pathname === "/2/dm_events") return jsonResponse({ data: [] });
    if (u.pathname === "/2/media/upload/initialize") {
      mediaSeq += 1;
      uploadedInit.push(JSON.parse(init.body));
      return jsonResponse({ data: { id: `xm_${mediaSeq}` } });
    }
    if (/\/append$/.test(u.pathname)) return new Response(null, { status: 204 });
    if (/\/finalize$/.test(u.pathname)) return jsonResponse({ data: { id: u.pathname.split("/")[4] } });
    if (u.pathname === "/2/tweets" && init.method === "POST") {
      const body = JSON.parse(init.body);
      if (rejectLong && (body.text || "").length > 280) {
        return jsonResponse({ title: "Forbidden", detail: "Your post exceeds the 280 character limit." }, 403);
      }
      const id = String(81000 + postedTweets.length);
      postedTweets.push({ id, ...body });
      return jsonResponse({ data: { id, text: body.text || "" } }, 201);
    }
    if (/^\/2\/dm_conversations\/.*\/messages$/.test(u.pathname) && init.method === "POST") {
      const body = JSON.parse(init.body);
      sentDms.push({ path: u.pathname, ...body });
      return jsonResponse({ data: { dm_event_id: `xdm_${sentDms.length}`, dm_conversation_id: "500-1001" } }, 201);
    }
    return jsonResponse({}, 404);
  };

  const settings = normalizeXConfig(
    {
      enabled: true,
      bearer_token: "bt",
      workspace,
      user_id: "500",
      username: "botley",
      access_mode: "public",
      max_post_chars: maxPostChars,
      max_thread_posts: 3,
      dms: { enabled: true, access_mode: "public" },
    },
    { env: {}, logger: { warn: () => {}, log: () => {} } },
  );

  const xClient = new XClient({
    deployment,
    settings,
    relay,
    fetchImpl,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
    turnHandler: async () => ({ text: "" }),
  });

  return { xClient, deployment, relay, postedTweets, sentDms, uploadedInit, relayPosts };
}

test("createXMessenger: rejects non-admin resolution as defense-in-depth", () => {
  const root = join(DIR, "guard-root");
  mkdirSync(root, { recursive: true });
  const { xClient } = makeHarness({ workspace: "x-guard", allowedRoot: root });
  assert.throws(
    () => createXMessenger(xClient, { conversationId: "c1", authorId: "1002", resolution: { permissionLevel: "chat" } }),
    /restricted to admins/i,
  );
});

test("postSkillOutput + XMessenger: bundles caption and media in ONE X reply, formats cleanly, persists DB, and hides path errors", async (t) => {
  const root = join(DIR, "combined-root");
  mkdirSync(root, { recursive: true });
  const imgPath = join(root, "cube.png");
  const vidPath = join(root, "cube.mp4");
  const secretPath = join(root, "secret.env");
  writeFileSync(imgPath, Buffer.from("png-bytes"));
  writeFileSync(vidPath, Buffer.from("mp4-bytes"));
  writeFileSync(secretPath, "SECRET=1");

  const { xClient, relay, postedTweets, sentDms, uploadedInit, relayPosts } = makeHarness({
    workspace: "x-combined",
    allowedRoot: root,
  });
  await relay.init();
  t.mock.method(console, "warn", () => {});

  const stored = [];
  const messenger = createXMessenger(xClient, {
    isDM: false,
    conversationId: "9001",
    replyToTweetId: "900100",
    authorId: "1001",
    authorUsername: "alice",
    authorDisplay: "Alice (@alice)",
    resolution: { permissionLevel: "admin" },
    profile: { label: "admin" },
    store: (row) => stored.push(row),
    assistantName: "Botley",
  });

  // 1. Caption + image + missing path + sensitive path -> ONE tweet with clean formatted text and image; ZERO path leaks.
  const out = await postSkillOutput({
    client: messenger,
    channelId: "9001",
    threadTs: "9001",
    platform: "x",
    skillName: "imgen",
    allowedRoots: [root],
    rawOutput: [
      "@alice **Holographic cube** mockup at https://example.com/demo",
      `[UPLOAD:${imgPath}]`,
      `[UPLOAD:${join(root, "missing.png")}]`,
      `[UPLOAD:${secretPath}]`,
    ].join("\n"),
  });

  assert.equal(out.sectionsPosted, 1);
  assert.equal(out.filesUploaded, 1);
  assert.equal(postedTweets.length, 1, "caption + media land in ONE tweet, not two");
  assert.equal(postedTweets[0].reply.in_reply_to_tweet_id, "900100", "replies to triggering tweetId");
  assert.deepEqual(postedTweets[0].media, { media_ids: ["xm_1"] });
  assert.equal(postedTweets[0].text, "Holographic cube mockup at example[.]com/demo");
  assert.doesNotMatch(postedTweets[0].text, /secret\.env|missing\.png|\[UPLOAD:/);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].platformMessageId, postedTweets[0].id);
  assert.equal(xClient.replyTimestamps.length, 1, "rate-limit counter updated");
  assert.ok(relayPosts.some((p) => p.text.includes("Holographic cube")));

  // 2. X DM messenger bundles caption + MP4 video in ONE DM message with dm_video category.
  const dmMessenger = createXMessenger(xClient, {
    isDM: true,
    conversationId: "500-1001",
    authorId: "1001",
    authorUsername: "alice",
    resolution: { permissionLevel: "admin" },
    profile: { label: "admin" },
    assistantName: "Botley",
  });
  const dmOut = await postSkillOutput({
    client: dmMessenger,
    channelId: "500-1001",
    threadTs: "500-1001",
    platform: "x",
    skillName: "videogen",
    allowedRoots: [root],
    rawOutput: `Cube animation ready.\n[UPLOAD:${vidPath}]`,
  });
  assert.equal(dmOut.sectionsPosted, 1);
  assert.equal(dmOut.filesUploaded, 1);
  assert.equal(sentDms.length, 1);
  assert.equal(sentDms[0].text, "Cube animation ready.");
  assert.deepEqual(sentDms[0].attachments, [{ media_id: "xm_2" }]);
  assert.equal(uploadedInit[1].media_category, "dm_video");

  // 3. Muted conversation suppresses posting the finished render.
  xClient.muteConversation("9001", { by: "@alice" });
  const mutedOut = await postSkillOutput({
    client: messenger,
    channelId: "9001",
    threadTs: "9001",
    platform: "x",
    skillName: "imgen",
    allowedRoots: [root],
    rawOutput: `Should not post\n[UPLOAD:${imgPath}]`,
  });
  assert.equal(mutedOut.sectionsPosted, 0);
  assert.equal(postedTweets.length, 1, "muted conversation prevents posting finished render");
  assert.ok(relayPosts.some((p) => p.text.includes("thread muted")));
});

test("runner.js on X: buildOutputContext, zero progress/watchdog spam, sanitized failures + private relay", async (t) => {
  const ctx = buildOutputContext({ platform: "x", frontmatter: {} });
  assert.match(ctx, /Output destination: X \(Twitter\)/);
  assert.match(ctx, /240 characters/);
  assert.match(ctx, /\[UPLOAD:\/absolute\/path\]/);
  assert.equal(buildOutputContext({ platform: "x", frontmatter: { output_format: "raw" } }), "");

  const root = join(DIR, "runner-root");
  mkdirSync(root, { recursive: true });
  const imgPath = join(root, "out.png");
  writeFileSync(imgPath, Buffer.from("png-data"));

  // Register a fast synthetic worker kind so we can drive success, failure, contract miss, and timeout deterministically.
  let nextBehavior = null;
  class FakeXWorker extends EventEmitter {
    async start({ prompt, timeoutMs }) {
      nextBehavior.prompt = prompt;
      nextBehavior.timeoutMs = timeoutMs;
      setImmediate(() => nextBehavior.run(this));
    }
    async kill() { return true; }
  }
  registerWorkerKind("fake-x-worker", FakeXWorker);

  const { xClient, deployment, relay, postedTweets, relayPosts } = makeHarness({
    workspace: "x-runner",
    allowedRoot: root,
  });
  await relay.init();
  deployment.skills = {
    cache_dir: join(DIR, "skill-cache"),
    default_timeout_ms: 10 * 60 * 1000,
    workers: { default: "fake-x-worker" },
    watchdog: { enabled: true, start_after_minutes: 1, interval_minutes: 1, max_timeout_minutes: 120 },
  };
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "log", () => {});

  const makeMessenger = (convId, tweetId) => createXMessenger(xClient, {
    isDM: false,
    conversationId: convId,
    replyToTweetId: tweetId,
    authorId: "1001",
    authorUsername: "alice",
    resolution: { permissionLevel: "admin" },
    profile: { label: "admin" },
    assistantName: "Botley",
  });

  // Neutral failure copy must not say "render" or "gateway logs".
  assert.doesNotMatch(X_SKILL_FAILURE_REPLY, /\brender\b|gateway logs/i);

  // 1. Successful skill run posts EXACTLY ONE combined tweet (zero "_Still working_" progress tweets)
  //    and does NOT inherit the 120-minute watchdog timeout cap on X.
  nextBehavior = {
    run(emitter) {
      emitter.emit("stdout", `Rendered the mockup.\n[UPLOAD:${imgPath}]`);
      emitter.emit("close", 0);
    },
  };
  const h1 = await startSkillRunner({
    deployment,
    userId: "1001",
    userName: "Alice",
    skillName: "imgen",
    params: { PROMPT: "glass cube" },
    channelId: "9101",
    threadTs: "9101",
    client: makeMessenger("9101", "910100"),
    frontmatter: { worker: "fake-x-worker", watchdog: true, timeout: 3 },
    body: "Make {{PROMPT}}",
    platform: "x",
  });
  await new Promise((resolve) => h1.on("close", resolve));
  assert.equal(nextBehavior.timeoutMs, 3 * 60 * 1000, "X uses skill timeout, not 120m watchdog max_timeout_minutes");
  assert.match(nextBehavior.prompt, /Output destination: X \(Twitter\)/);
  assert.equal(postedTweets.length, 1, "only the final combined tweet is posted (no progress spam)");
  assert.equal(postedTweets[0].text, "Rendered the mockup.");
  assert.deepEqual(postedTweets[0].media, { media_ids: ["xm_1"] });

  // 2. Non-zero exit with stack trace / local path stderr posts ONE sanitized tweet and relays details privately.
  nextBehavior = {
    run(emitter) {
      emitter.emit("stderr", "Error: ENOENT at /home/secret/internal/script.mjs:42\nAPI_KEY_TRACE=leaked");
      emitter.emit("close", 1);
    },
  };
  const h2 = await startSkillRunner({
    deployment,
    userId: "1001",
    userName: "Alice",
    skillName: "imgen",
    params: { PROMPT: "broken" },
    channelId: "9102",
    threadTs: "9102",
    client: makeMessenger("9102", "910200"),
    frontmatter: { worker: "fake-x-worker" },
    body: "Make {{PROMPT}}",
    platform: "x",
  });
  await new Promise((resolve) => h2.on("close", resolve));
  assert.equal(postedTweets.length, 2);
  assert.equal(postedTweets[1].text, X_SKILL_FAILURE_REPLY);
  assert.doesNotMatch(postedTweets[1].text, /ENOENT|\/home\/|API_KEY_TRACE|exit code/i);
  assert.ok(relayPosts.some((p) => p.text.includes("ENOENT") && p.text.includes("imgen")), "full failure relayed privately");

  // 3. Timeout posts ONE sanitized tweet without leaking local paths or !skill REFRESH hints.
  nextBehavior = {
    run(emitter) {
      emitter.emit("timeout");
      emitter.emit("close", null);
    },
  };
  const h3 = await startSkillRunner({
    deployment,
    userId: "1001",
    userName: "Alice",
    skillName: "videogen",
    params: { PROMPT: "slow" },
    channelId: "9103",
    threadTs: "9103",
    client: makeMessenger("9103", "910300"),
    frontmatter: { worker: "fake-x-worker", timeout: 2 },
    body: "Make {{PROMPT}}",
    platform: "x",
  });
  await new Promise((resolve) => h3.on("close", resolve));
  assert.equal(postedTweets.length, 3);
  assert.equal(postedTweets[2].text, X_SKILL_FAILURE_REPLY);
  assert.doesNotMatch(postedTweets[2].text, /REFRESH=1|Workspace kept/i);
  assert.ok(relayPosts.some((p) => p.text.includes("timed out")));

  // 4. Contract mismatch (exit 0 without required UPLOAD marker) posts ONE sanitized tweet.
  nextBehavior = {
    run(emitter) {
      emitter.emit("stdout", "Still waiting on /var/private/render.log...");
      emitter.emit("close", 0);
    },
  };
  const h4 = await startSkillRunner({
    deployment,
    userId: "1001",
    userName: "Alice",
    skillName: "videogen",
    params: { PROMPT: "bad output" },
    channelId: "9104",
    threadTs: "9104",
    client: makeMessenger("9104", "910400"),
    frontmatter: { worker: "fake-x-worker", output_must_match: "UPLOAD:/" },
    body: "Make {{PROMPT}}",
    platform: "x",
  });
  await new Promise((resolve) => h4.on("close", resolve));
  assert.equal(postedTweets.length, 4);
  assert.equal(postedTweets[3].text, X_SKILL_FAILURE_REPLY);
  assert.doesNotMatch(postedTweets[3].text, /\/var\/private|render\.log/i);

  // 5. Self-reported failure (`VIDEOGEN_FAILED` matching `output_must_match: "UPLOAD:/|VIDEOGEN_FAILED"` with exit 0)
  //    must NEVER post tracebacks, local paths, or env var names to public X.
  nextBehavior = {
    run(emitter) {
      emitter.emit("stdout", [
        "VIDEOGEN_FAILED: remote worker crashed",
        "Traceback (most recent call last):",
        '  File "/home/botley/tools/videogen/run.py", line 88, in main',
        "RuntimeError: missing MODAL_TOKEN for /home/botley/tools/videogen",
      ].join("\n"));
      emitter.emit("close", 0);
    },
  };
  const h5 = await startSkillRunner({
    deployment,
    userId: "1001",
    userName: "Alice",
    skillName: "videogen",
    params: { PROMPT: "failing clip" },
    channelId: "9105",
    threadTs: "9105",
    client: makeMessenger("9105", "910500"),
    frontmatter: { worker: "fake-x-worker", output_must_match: "UPLOAD:/|VIDEOGEN_FAILED" },
    body: "Make {{PROMPT}}",
    platform: "x",
  });
  await new Promise((resolve) => h5.on("close", resolve));
  assert.equal(postedTweets.length, 5);
  assert.equal(postedTweets[4].text, X_SKILL_FAILURE_REPLY);
  assert.doesNotMatch(postedTweets[4].text, /VIDEOGEN_FAILED|Traceback|\/home\/|MODAL_TOKEN/);
  assert.ok(relayPosts.some((p) => p.text.includes("VIDEOGEN_FAILED") && p.text.includes("MODAL_TOKEN")));

  // 6. Skill whose output_must_match expects UPLOAD:/ but emits prose with no [UPLOAD:/...] marker -> routed to postFailure.
  nextBehavior = {
    run(emitter) {
      emitter.emit("stdout", "Looks like UPLOAD:/tmp/fake wasn't bracketed properly.");
      emitter.emit("close", 0);
    },
  };
  const h6 = await startSkillRunner({
    deployment,
    userId: "1001",
    userName: "Alice",
    skillName: "videogen",
    params: { PROMPT: "no bracket upload" },
    channelId: "9106",
    threadTs: "9106",
    client: makeMessenger("9106", "910600"),
    frontmatter: { worker: "fake-x-worker", output_must_match: "UPLOAD:/|VIDEOGEN_FAILED" },
    body: "Make {{PROMPT}}",
    platform: "x",
  });
  await new Promise((resolve) => h6.on("close", resolve));
  assert.equal(postedTweets.length, 6);
  assert.equal(postedTweets[5].text, X_SKILL_FAILURE_REPLY);
});

test("run_skill tool on X: succeeds with admin XMessenger (dry-run stays private), fails cleanly with platformClient=null", async (t) => {
  const skillsDir = mkdtempSync(join(DIR, "skills-"));
  writeFileSync(
    join(skillsDir, "imgen.md"),
    "---\nname: imgen\ndescription: generate image\nexecution: background\nrequired_params: [PROMPT]\n---\nGenerate {{PROMPT}}\n",
  );
  const root = join(DIR, "tool-root");
  mkdirSync(root, { recursive: true });
  const { xClient, deployment, relay, postedTweets, relayPosts } = makeHarness({ workspace: "x-tool", allowedRoot: root });
  await relay.init();
  deployment.skills = { dir: skillsDir };
  t.mock.method(console, "log", () => {});

  const adminAcl = {
    tools: { enabled: true, allow: ["run_skill"] },
    skills: { enabled: true, allowed: ["*"], concurrency_limit: 4 },
  };
  const xContext = {
    platform: "x",
    workspace: "x-tool",
    userId: "1001",
    userName: "@alice",
    channelId: "9201",
    threadId: "9201",
    permissionLevel: "admin",
  };

  // Non-admin path (platformClient = null) cannot start skills even if ACL mistakenly allows run_skill.
  const noClientTools = buildTools({ context: xContext, profile: {}, deployment, acl: adminAcl, client: null });
  const blocked = await noClientTools.run_skill.execute({ skill: "imgen", params: { PROMPT: "cube" } });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /No platform client/i);

  // Admin path with XMessenger starts run_skill cleanly; dry-run logs/relays privately without posting to public X.
  const messenger = createXMessenger(xClient, {
    isDM: false,
    conversationId: "9201",
    replyToTweetId: "920100",
    authorId: "1001",
    authorUsername: "alice",
    resolution: { permissionLevel: "admin" },
    profile: { label: "admin" },
    assistantName: "Botley",
  });
  process.env.STRANGER_AGENTS_GATEWAY_SKILLS_DRY_RUN = "1";
  try {
    const adminTools = buildTools({ context: xContext, profile: {}, deployment, acl: adminAcl, client: messenger });
    const started = await adminTools.run_skill.execute({ skill: "imgen", params: { PROMPT: "holographic cube" } });
    assert.equal(started.ok, true, `unexpected run_skill error: ${JSON.stringify(started)}`);
    assert.equal(started.started, true);
    assert.equal(postedTweets.length, 0, "dry-run must not leak skill/params to public X");
    assert.ok(relayPosts.some((p) => /DRY RUN.*imgen/.test(p.text)), "dry-run summary relayed privately");
  } finally {
    delete process.env.STRANGER_AGENTS_GATEWAY_SKILLS_DRY_RUN;
  }
});

test("XMessenger: falls back to balanced 280-char split with media on post 1 when X rejects long post", async () => {
  const root = join(DIR, "fallback-root");
  mkdirSync(root, { recursive: true });
  const imgPath = join(root, "render.png");
  writeFileSync(imgPath, Buffer.from("png-bytes"));

  const { xClient, postedTweets } = makeHarness({
    workspace: "x-fallback",
    allowedRoot: root,
    maxPostChars: 1500,
    rejectLong: true,
  });

  const messenger = createXMessenger(xClient, {
    isDM: false,
    conversationId: "9301",
    replyToTweetId: "930100",
    authorId: "1001",
    authorUsername: "alice",
    resolution: { permissionLevel: "admin" },
    profile: { label: "admin" },
    assistantName: "Botley",
  });

  const longCaption =
    "Rendered the holographic glass cube concept with clean studio lighting and sharp internal reflections.\n\nSecond paragraph explains the camera angle, warm rim lighting, subtle glass caustics on the base, and crisp silhouette edges so the avatar reads clearly even at small feed sizes.";
  assert.ok(xWeightedLength(longCaption) > 280);

  const out = await postSkillOutput({
    client: messenger,
    channelId: "9301",
    threadTs: "9301",
    platform: "x",
    skillName: "imgen",
    allowedRoots: [root],
    rawOutput: `${longCaption}\n[UPLOAD:${imgPath}]`,
  });

  assert.equal(out.sectionsPosted, 1);
  assert.equal(out.filesUploaded, 1);
  assert.equal(postedTweets.length, 2);
  assert.ok(xWeightedLength(postedTweets[0].text) <= 280);
  assert.ok(xWeightedLength(postedTweets[1].text) <= 280);
  assert.equal(postedTweets[0].reply.in_reply_to_tweet_id, "930100");
  assert.equal(postedTweets[1].reply.in_reply_to_tweet_id, postedTweets[0].id);
  assert.deepEqual(postedTweets[0].media, { media_ids: ["xm_1"] });
  assert.equal(postedTweets[1].media, undefined);
});

test("turn-handler: skips detectSkillIntent on X so turns reach the LLM instead of reaction/bang interception", async () => {
  const skillsDir = mkdtempSync(join(DIR, "turn-skills-"));
  writeFileSync(
    join(skillsDir, "imgen.md"),
    "---\nname: imgen\ndescription: generate image\nexecution: background\nrequired_params: [PROMPT]\n---\nGenerate {{PROMPT}}\n",
  );

  const deployment = {
    deployment: { id: "test" },
    identity: { assistant_name: "Botley" },
    memory: { enabled: false },
    history: { enabled: false },
    skills: { dir: skillsDir },
    acl: {
      permission_levels: {
        admin: {
          tools: { enabled: true, allow: ["run_skill"] },
          skills: { enabled: true, allowed: ["*"], concurrency_limit: 4 },
          model: { allowed_policies: ["missing-policy"] },
        },
      },
    },
    model_policies: {},
  };
  const fakeClient = { chat: { postMessage: async () => ({ ts: "1" }) } };
  const baseContext = {
    workspace: "x-test",
    channelId: "C1",
    threadId: "T1",
    userId: "1001",
    userName: "@alice",
    permissionLevel: "admin",
    profileName: "admin",
    profile: { label: "admin", model_policy: "missing-policy" },
    skipPassiveRecall: true,
  };

  // On Slack, detectSkillIntent intercepts `!skill help` before model resolution.
  const slackRes = await handleTurn({
    deployment,
    context: { ...baseContext, platform: "slack" },
    text: "!skill help",
    platformClient: fakeClient,
  });
  assert.equal(slackRes.model, "skill-bang");

  // On X, detectSkillIntent is skipped so the turn proceeds past skill interception into model resolution.
  await assert.rejects(
    () => handleTurn({
      deployment,
      context: { ...baseContext, platform: "x" },
      text: "!skill help",
      platformClient: fakeClient,
    }),
    /Unknown model policy: missing-policy/,
  );
});

test("X skill output: frontmatter x_allow_urls preserves live URLs + 3 chart PNGs in one reply; skills without it defang URLs", async () => {
  const root = join(DIR, "stock-charts-root");
  mkdirSync(root, { recursive: true });
  const c1 = join(root, "acme-1yr.png");
  const c3 = join(root, "acme-3yr.png");
  const c5 = join(root, "acme-5yr.png");
  writeFileSync(c1, Buffer.from("png-1yr"));
  writeFileSync(c3, Buffer.from("png-3yr"));
  writeFileSync(c5, Buffer.from("png-5yr"));

  // Verify buildOutputContext reflects x_allow_urls & x_max_chars (never forces 240 chars on long-form X skills).
  const parsedFm = parseFrontmatter("---\nname: stock-research-x\nx_allow_urls: true\n---\nbody").frontmatter;
  const stockCtx = buildOutputContext({ platform: "x", frontmatter: parsedFm });
  assert.match(stockCtx, /published article URL is permitted/i);
  assert.match(stockCtx, /1400 characters/);
  assert.doesNotMatch(stockCtx, /240 characters/);

  const customMaxCtx = buildOutputContext({ platform: "x", frontmatter: { x_max_chars: 1200, x_allow_urls: true } });
  assert.match(customMaxCtx, /1200 characters/);
  assert.doesNotMatch(customMaxCtx, /240 characters/);

  const defaultCtx = buildOutputContext({ platform: "x", frontmatter: {} });
  assert.match(defaultCtx, /No URLs or bare domains/i);
  assert.match(defaultCtx, /240 characters/);

  const { xClient, postedTweets } = makeHarness({ workspace: "x-urls", allowedRoot: root, maxPostChars: 1500 });
  assert.equal(xClient.settings.allowUrlsInReplies, false, "platform default keeps URLs defanged");

  const messenger = createXMessenger(xClient, {
    isDM: false,
    conversationId: "9401",
    replyToTweetId: "940100",
    authorId: "1001",
    authorUsername: "alice",
    resolution: { permissionLevel: "admin" },
    profile: { label: "admin" },
    assistantName: "Botley",
  });

  // 1. Skill with x_allow_urls: true (parsed from YAML frontmatter) keeps live URL and attaches 3 chart PNGs in ONE tweet.
  const withUrl = await postSkillOutput({
    client: messenger,
    channelId: "9401",
    threadTs: "9401",
    platform: "x",
    skillName: "stock-research-x",
    frontmatter: parsedFm,
    allowedRoots: [root],
    rawOutput: [
      "ACME thesis holds with accelerating free cash flow and expanding margins. Full breakdown: https://blog.example.com/research/acme-2026",
      `[UPLOAD:${c1}]`,
      `[UPLOAD:${c3}]`,
      `[UPLOAD:${c5}]`,
    ].join("\n"),
  });

  assert.equal(withUrl.sectionsPosted, 1);
  assert.equal(withUrl.filesUploaded, 3);
  assert.equal(postedTweets.length, 1, "3 chart PNGs + summary + link land in ONE tweet");
  assert.equal(postedTweets[0].reply.in_reply_to_tweet_id, "940100");
  assert.deepEqual(postedTweets[0].media, { media_ids: ["xm_1", "xm_2", "xm_3"] });
  assert.ok(
    postedTweets[0].text.includes("https://blog.example.com/research/acme-2026"),
    `expected live URL to be preserved, got: ${postedTweets[0].text}`,
  );

  // 2. Skill without x_allow_urls still defangs URLs when settings.allowUrlsInReplies is false.
  const withoutUrl = await postSkillOutput({
    client: messenger,
    channelId: "9401",
    threadTs: "9401",
    platform: "x",
    skillName: "imgen",
    frontmatter: {},
    allowedRoots: [root],
    rawOutput: `Reference link https://blog.example.com/research/acme-2026\n[UPLOAD:${c1}]`,
  });
  assert.equal(withoutUrl.sectionsPosted, 1);
  assert.equal(postedTweets.length, 2);
  assert.ok(postedTweets[1].text.includes("blog[.]example[.]com/research/acme-2026"));
  assert.ok(!postedTweets[1].text.includes("https://blog.example.com"));
});

test("X skill output: [REPLY_BREAK] chains replies sequentially, enforces maxThreadPosts, and stops if muted", async () => {
  const root = join(DIR, "reply-break-root");
  mkdirSync(root, { recursive: true });
  const imgA = join(root, "a.png");
  const imgB = join(root, "b.png");
  writeFileSync(imgA, Buffer.from("png-a"));
  writeFileSync(imgB, Buffer.from("png-b"));

  const { xClient, postedTweets } = makeHarness({ workspace: "x-chain", allowedRoot: root });
  xClient.settings.maxThreadPosts = 2;

  const messenger = createXMessenger(xClient, {
    isDM: false,
    conversationId: "9501",
    replyToTweetId: "950100",
    authorId: "1001",
    authorUsername: "alice",
    resolution: { permissionLevel: "admin" },
    profile: { label: "admin" },
    assistantName: "Botley",
  });

  // 3 sections with maxThreadPosts = 2 -> posts 1 and 2 chained cleanly, drops section 3.
  const out = await postSkillOutput({
    client: messenger,
    channelId: "9501",
    threadTs: "9501",
    platform: "x",
    skillName: "stock-research-x",
    frontmatter: { x_allow_urls: true },
    allowedRoots: [root],
    rawOutput: [
      `Part 1 summary https://blog.example.com/p1\n[UPLOAD:${imgA}]`,
      "[REPLY_BREAK]",
      `Part 2 charts\n[UPLOAD:${imgB}]`,
      "[REPLY_BREAK]",
      "Part 3 over budget",
    ].join("\n"),
  });

  assert.equal(out.sectionsPosted, 2);
  assert.equal(out.filesUploaded, 2);
  assert.equal(postedTweets.length, 2);
  assert.equal(postedTweets[0].reply.in_reply_to_tweet_id, "950100", "section 1 replies to triggering tweet");
  assert.deepEqual(postedTweets[0].media, { media_ids: ["xm_1"] });
  assert.ok(postedTweets[0].text.includes("https://blog.example.com/p1"));
  assert.equal(postedTweets[1].reply.in_reply_to_tweet_id, postedTweets[0].id, "section 2 chains off section 1");
  assert.deepEqual(postedTweets[1].media, { media_ids: ["xm_2"] });

  // Muted mid-chain stops remaining sections immediately.
  const origPost = xClient.api.createPost.bind(xClient.api);
  let calls = 0;
  xClient.api.createPost = async (args) => {
    calls += 1;
    const res = await origPost(args);
    if (calls === 1) xClient.muteConversation("9502", { by: "@alice" });
    return res;
  };
  const messenger2 = createXMessenger(xClient, {
    isDM: false,
    conversationId: "9502",
    replyToTweetId: "950200",
    authorId: "1001",
    authorUsername: "alice",
    resolution: { permissionLevel: "admin" },
    profile: { label: "admin" },
    assistantName: "Botley",
  });
  const mutedOut = await postSkillOutput({
    client: messenger2,
    channelId: "9502",
    threadTs: "9502",
    platform: "x",
    skillName: "stock-research-x",
    allowedRoots: [root],
    rawOutput: "First section\n[REPLY_BREAK]\nSecond section suppressed",
  });
  assert.equal(mutedOut.sectionsPosted, 1);
  assert.equal(calls, 1, "muting after section 1 suppresses section 2");
});

test("X output safety: upload failures never post orphaned captions, and sanitizer strips paths/tracebacks/secrets", async (t) => {
  const root = join(DIR, "safety-root");
  mkdirSync(root, { recursive: true });
  const clipPath = join(root, "clip.mp4");
  writeFileSync(clipPath, Buffer.from("mp4-bytes"));
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});

  // 1. sanitizeXSkillText strips internal paths, Python/Node tracebacks, and env-var tokens, while preserving clean URLs.
  const cleaned = sanitizeXSkillText([
    "Clean takeaway line with https://blog.example.com/home/post intact.",
    "Traceback (most recent call last):",
    '  File "/home/botley/app.py", line 12, in run',
    "    at render (/srv/worker/index.mjs:44:9)",
    "Failed reading /tmp/debug.log with MODAL_TOKEN unset",
  ].join("\n"));
  assert.equal(cleaned.failed, false);
  assert.equal(cleaned.text, "Clean takeaway line with https://blog.example.com/home/post intact.");
  assert.equal(cleaned.strippedCount, 4);

  const failedScan = sanitizeXSkillText("IMGEN_FAILED: quota exceeded");
  assert.equal(failedScan.failed, true);

  const { xClient, relay, postedTweets, relayPosts } = makeHarness({ workspace: "x-safety", allowedRoot: root });
  await relay.init();
  const messenger = createXMessenger(xClient, {
    isDM: false,
    conversationId: "9601",
    replyToTweetId: "960100",
    authorId: "1001",
    authorUsername: "alice",
    resolution: { permissionLevel: "admin" },
    profile: { label: "admin" },
    assistantName: "Botley",
  });

  // 2. Missing upload file + non-empty caption -> does NOT post orphaned caption; posts clean failure instead.
  const missingOut = await postSkillOutput({
    client: messenger,
    channelId: "9601",
    threadTs: "9601",
    platform: "x",
    skillName: "videogen",
    allowedRoots: [root],
    rawOutput: `Here is your clip!\n[UPLOAD:${join(root, "missing.mp4")}]`,
  });
  assert.equal(missingOut.sectionsPosted, 0);
  assert.equal(postedTweets.length, 1);
  assert.equal(postedTweets[0].text, X_SKILL_FAILURE_REPLY);
  assert.doesNotMatch(postedTweets[0].text, /Here is your clip/);

  // 3. Valid upload file + non-empty caption when X media upload API fails -> no orphaned caption; posts clean failure.
  xClient.api.uploadMedia = async () => { throw new Error("X 500 upload error"); };
  const failedUploadOut = await postSkillOutput({
    client: messenger,
    channelId: "9601",
    threadTs: "9601",
    platform: "x",
    skillName: "videogen",
    allowedRoots: [root],
    rawOutput: `Here is your finished video!\n[UPLOAD:${clipPath}]`,
  });
  assert.equal(failedUploadOut.sectionsPosted, 0);
  assert.equal(postedTweets.length, 2);
  assert.equal(postedTweets[1].text, X_SKILL_FAILURE_REPLY);
  assert.doesNotMatch(postedTweets[1].text, /finished video/);
  assert.ok(relayPosts.some((p) => p.text.includes("X media upload failed")));

  // 4. Direct postSkillOutput with only leaky traceback/env lines and no valid media -> routes to postFailure.
  const leakyOnlyOut = await postSkillOutput({
    client: messenger,
    channelId: "9601",
    threadTs: "9601",
    platform: "x",
    skillName: "imgen",
    allowedRoots: [root],
    rawOutput: "Traceback (most recent call last):\nKeyError: OPENAI_API_KEY in /home/botley/run.py",
  });
  assert.equal(leakyOnlyOut.sectionsPosted, 0);
  assert.equal(postedTweets.length, 3);
  assert.equal(postedTweets[2].text, X_SKILL_FAILURE_REPLY);
  assert.doesNotMatch(postedTweets[2].text, /OPENAI_API_KEY|\/home\/|Traceback/);
});
