import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type * as DbModule from "../lib/db";
import type * as FeedsModule from "../lib/feeds";
import type * as ConfigModule from "../plugins/feeds/lib/digest-config";
import type * as FormatModule from "../plugins/feeds/lib/digest-format";
import type * as PostsModule from "../plugins/feeds/lib/digest-posts";

const dataDir = mkdtempSync(join(tmpdir(), "stranger-digest-posts-"));
process.env.DATA_DIR = dataDir;
register("../scripts/test-ts-loader.mjs", import.meta.url);

// Loaded after register() so the @/ alias resolves.
const { getDb }: typeof DbModule = await import("../lib/db" + ".ts");
const feeds: typeof FeedsModule = await import("../lib/feeds" + ".ts");
const cfg: typeof ConfigModule = await import("../plugins/feeds/lib/digest-config" + ".ts");
const fmt: typeof FormatModule = await import("../plugins/feeds/lib/digest-format" + ".ts");
const posts: typeof PostsModule = await import("../plugins/feeds/lib/digest-posts" + ".ts");

after(() => rmSync(dataDir, { recursive: true, force: true }));

const db = getDb();
db.prepare(`INSERT INTO agents (slug, name, feeds_enabled) VALUES ('botley', 'Botley', 1)`).run();
mkdirSync(join(dataDir, "context", "agents", "botley"), { recursive: true });
writeFileSync(join(dataDir, "context", "agents", "botley", "identity.md"), "I am Botley, a dry-witted reader.");
const feed = feeds.upsertFeed({
  url: "https://example.com/feed.xml",
  siteUrl: "https://example.com",
  title: "Example Weekly",
  feedType: "rss",
});
feeds.subscribeAgent({ agentSlug: "botley", feedId: feed.id });

function addRead(slug: string, opts: { score: number; readAt: string; mode?: "skim" | "read" | "deep"; take?: string }) {
  const url = `https://example.com/posts/${slug}`;
  const item = feeds.upsertFeedItem({
    feedId: feed.id,
    guid: url,
    url,
    title: `Post ${slug}`,
    author: null,
    publishedAt: "2026-09-01 00:00:00",
    summary: `Summary of ${slug}`,
  });
  db.prepare(
    `INSERT INTO agent_reads (agent_slug, feed_item_id, read_mode, interest_score, brief, read_at)
     VALUES ('botley', ?, ?, ?, ?, ?)`,
  ).run(item.id, opts.mode ?? "read", opts.score, `Brief on ${slug}`, opts.readAt);
  if (opts.take) {
    feeds.saveNote({ agentSlug: "botley", feedItemId: item.id, type: "take", content: opts.take });
  }
  return url;
}

function fakeWriter(calls: string[]) {
  return async ({ prompt }: { prompt: string }) => {
    calls.push(prompt);
    const urls = [...prompt.matchAll(/^URL: (\S+)$/gm)].map((m) => m[1]);
    const items = urls
      .map((u, i) => `## [Item ${i + 1}](${u})\nSomething happened.\n\nWhy it matters: {braces} stay literal.`)
      .join("\n\n");
    return `---\ntitle: "Agents Keep Reading"\nsummary: "A hook."\ntags: [agents, Reading Lists]\n---\nWhat I noticed today.\n\n${items}\n\n## [Made up](https://fabricated.example.net/x)\nNot a candidate.`;
  };
}

const outDir = join(dataDir, "out");
const baseConfig = {
  agentSlug: "botley",
  stream: "daily-notes",
  name: "Daily Notes",
  selection: { windowDays: 2, minInterest: 7 },
  style: { preset: "notes", minItems: 2, maxItems: 7 },
  output: {
    dir: outDir,
    extension: "mdx",
    timezone: "America/New_York",
    titlePrefix: "Daily Notes: ",
    tags: ["daily-notes"],
    frontmatter: { audience: "free" },
    postUrl: "https://blog.example.com/blog/{file}/",
  },
};

test("config merges nested defaults and validates", () => {
  const parsed = cfg.parseDigestPostConfig({ agentSlug: "botley", selection: { windowDays: 2 } });
  assert.equal(parsed.selection.windowDays, 2);
  assert.equal(parsed.selection.minInterest, 7);
  assert.equal(parsed.style.preset, "digest");
  assert.equal(parsed.dedupe.scope, "agent");
  assert.throws(() => cfg.parseDigestPostConfig({ agentSlug: "botley", style: { promptFile: "../x.md" } }));
  assert.throws(() => cfg.parseDigestPostConfig({ agentSlug: "botley", output: { timezone: "Mars/Base" } }));
  assert.throws(() => cfg.parseDigestPostConfig({ agentSlug: "botley", style: { minItems: 5, maxItems: 2 } }));
  assert.throws(() => cfg.parseDigestPostConfig({ agentSlug: "botley", stream: "Bad Stream" }));
});

test("sanitizeMdx strips raw HTML/JSX, comments, and ESM outside code", () => {
  const input = [
    'import Evil from "./evil.astro";',
    "export const x = 1;",
    "Exports rose <b>sharply</b> as 2 < 3.<!-- hidden -->",
    '<script>alert(1)</script><Chart data="x" />',
    "See <https://example.com/a>, `<div>{x}</div>`, and \\<literal.",
    "```html",
    "import kept from 'code';",
    "<div>{kept}</div>",
    "```",
  ].join("\n");
  assert.equal(
    fmt.sanitizeMdx(input),
    [
      "Exports rose sharply as 2 \\< 3.",
      "alert(1)",
      "See https://example.com/a, `<div>{x}</div>`, and \\<literal.",
      "```html",
      "import kept from 'code';",
      "<div>{kept}</div>",
      "```",
    ].join("\n"),
  );
});

test("format helpers: zoned dates, mdx escaping, unsourced items", () => {
  const at = new Date("2026-09-18T14:00:01Z");
  assert.equal(fmt.zonedIso(at, "America/New_York"), "2026-09-18T10:00:01-04:00");
  assert.equal(fmt.zonedIso(at, "UTC"), "2026-09-18T14:00:01+00:00");
  assert.equal(fmt.zonedDate(new Date("2026-09-19T02:00:00Z"), "America/New_York"), "2026-09-18");
  assert.equal(fmt.sanitizeMdx("a {b} `{c}`\n```\n{d}\n```\n"), "a \\{b\\} `{c}`\n```\n{d}\n```\n");
  const valid = new Set(["https://example.com/a"]);
  const { body, dropped } = fmt.dropUnsourcedItems(
    "Intro\n\n## [A](https://www.example.com/a/)\ntext\n\n## [B](https://other.example.net/b)\ngone\n\n## Theme\nkept\n\n### [C](https://other.example.net/c)\nalso gone",
    valid,
  );
  assert.deepEqual(dropped, ["https://other.example.net/b", "https://other.example.net/c"]);
  assert.match(body, /\[A\]/);
  assert.doesNotMatch(body, /gone/);
  assert.match(body, /## Theme\nkept$/);
  const paren = "https://example.com/p/20260916-Prompt-(clean).html";
  const kept = fmt.dropUnsourcedItems(`## [P](${paren})\nok`, new Set([paren]));
  assert.deepEqual(kept.dropped, []);
  assert.match(kept.body, /ok$/);
  const parsed = fmt.parsePostOutput("```markdown\n---\ntitle: T\ntags: [Big Ideas]\n---\n# H1\nBody here. More.\n```", "Fallback");
  assert.equal(parsed.title, "T");
  assert.deepEqual(parsed.tags, ["big-ideas"]);
  assert.equal(parsed.summary, "Body here.");
  assert.equal(fmt.parsePostOutput("no frontmatter", "Fallback").title, "Fallback");
});

test("writes a post, records the ledger, then skips when nothing is new", async () => {
  const now1 = new Date("2026-09-18T14:00:00Z");
  const a = addRead("a", { score: 8.5, readAt: "2026-09-18 09:00:00", take: "A is sharp." });
  const b = addRead("b", { score: 7.5, readAt: "2026-09-17 20:00:00" });
  addRead("low", { score: 3, readAt: "2026-09-18 10:00:00" });
  addRead("old", { score: 9, readAt: "2026-09-10 10:00:00" });
  const config = cfg.parseDigestPostConfig(baseConfig);

  const calls: string[] = [];
  const dry = await posts.runDigestPost(config, { now: now1, dryRun: true, generate: fakeWriter(calls) });
  assert.equal(dry.status, "dry_run");
  assert.equal(existsSync(outDir), false);
  assert.equal(posts.listDigestPosts({ agentSlug: "botley" }).length, 0);

  const first = await posts.runDigestPost(config, { now: now1, generate: fakeWriter(calls) });
  assert.equal(first.status, "written");
  assert.equal(first.candidates, 2);
  assert.deepEqual(first.items?.map((i) => i.url).sort(), [a, b].sort());
  assert.deepEqual(first.dropped, ["https://fabricated.example.net/x"]);
  assert.match(calls[1], /I am Botley/);
  assert.match(calls[1], /Your take: A is sharp\./);
  assert.doesNotMatch(calls[1], /posts\/low|posts\/old/);

  const file = readFileSync(first.path!, "utf-8");
  assert.ok(first.path!.endsWith("2026-09-18-daily-notes-agents-keep-reading.mdx"));
  assert.match(file, /^---\ntitle: "?Daily Notes: Agents Keep Reading"?\n/);
  assert.match(file, /\ndate: "?2026-09-18T10:00:00-04:00"?\n/);
  assert.match(file, /\ntype: daily-notes\n/);
  assert.match(file, /\naudience: free\n/);
  assert.match(file, /\ntags: \[daily-notes, agents, reading-lists\]\n/);
  assert.match(file, /\\\{braces\\\}/);
  assert.doesNotMatch(file, /fabricated/);
  const features = feeds.listFeedItemFeatures({ agentSlug: "botley" });
  assert.equal(features.length, 2);
  assert.equal(features[0].post_url, "https://blog.example.com/blog/2026-09-18-daily-notes-agents-keep-reading/");

  const second = await posts.runDigestPost(config, { now: new Date("2026-09-18T15:00:00Z"), generate: fakeWriter(calls) });
  assert.equal(second.status, "skipped");
  assert.equal(second.reason, "nothing new since the last post");
  assert.equal(calls.length, 2);
});

test("ledger keeps covered items out even when re-read", async () => {
  const calls: string[] = [];
  const config = cfg.parseDigestPostConfig(baseConfig);
  const reread = addRead("a", { score: 9.5, readAt: "2026-09-19 09:00:00", mode: "deep" });
  const c = addRead("c", { score: 8, readAt: "2026-09-19 10:00:00" });
  const d = addRead("d", { score: 7.2, readAt: "2026-09-19 11:00:00" });
  const now = new Date("2026-09-19T14:00:00Z");
  const result = await posts.runDigestPost(config, { now, generate: fakeWriter(calls) });
  assert.equal(result.status, "written");
  assert.deepEqual(result.items?.map((i) => i.url).sort(), [c, d].sort());
  assert.doesNotMatch(calls[0], new RegExp(`URL: ${reread}\\n`));

  const other = cfg.parseDigestPostConfig({ ...baseConfig, stream: "weekly", style: { preset: "digest", minItems: 2, maxItems: 10 }, selection: { windowDays: 7, minInterest: 7 } });
  const agentScoped = posts.loadDigestCandidates(other, now);
  assert.equal(agentScoped.candidates.length, 0);
  const streamScoped = posts.loadDigestCandidates({ ...other, dedupe: { ...other.dedupe, scope: "stream" } }, now);
  assert.equal(streamScoped.candidates.length, 4);
});

test("cadence floor, minimum items, and rejected output", async () => {
  const config = cfg.parseDigestPostConfig({ ...baseConfig, cadence: { minHoursBetweenPosts: 20 } });
  addRead("e", { score: 8, readAt: "2026-09-19 18:00:00" });
  addRead("f", { score: 8, readAt: "2026-09-19 18:30:00" });
  const soon = await posts.runDigestPost(config, { now: new Date("2026-09-19T20:00:00Z"), generate: fakeWriter([]) });
  assert.equal(soon.status, "skipped");
  assert.match(soon.reason!, /< 20h/);

  const plain = cfg.parseDigestPostConfig(baseConfig);
  const rejected = await posts.runDigestPost(plain, {
    now: new Date("2026-09-20T14:00:00Z"),
    generate: async () => "---\ntitle: Empty\n---\nNo links at all.",
  });
  assert.equal(rejected.status, "rejected");
  assert.equal(posts.listDigestPosts({ agentSlug: "botley" }).length, 2);

  const truncated = await posts.runDigestPost(plain, {
    now: new Date("2026-09-20T14:00:00Z"),
    generate: async ({ model }) => {
      throw new posts.DigestTruncatedError(model);
    },
  });
  assert.equal(truncated.status, "rejected");
  assert.match(truncated.reason!, /output token limit/);
  assert.equal(posts.listDigestPosts({ agentSlug: "botley" }).length, 2);

  const quiet = cfg.parseDigestPostConfig({ ...baseConfig, cadence: { minNewItems: 3 } });
  const notEnoughNew = await posts.runDigestPost(quiet, { now: new Date("2026-09-20T14:00:00Z"), generate: fakeWriter([]) });
  assert.equal(notEnoughNew.status, "skipped");
  assert.match(notEnoughNew.reason!, /2 new since the last post, need 3/);

  const few = cfg.parseDigestPostConfig({ ...baseConfig, style: { preset: "notes", minItems: 5, maxItems: 7 } });
  const short = await posts.runDigestPost(few, { now: new Date("2026-09-20T14:00:00Z"), generate: fakeWriter([]) });
  assert.equal(short.status, "skipped");
  assert.match(short.reason!, /need 5/);
});

test("limitItemSections keeps the first N items and well-formed sections", () => {
  const body = [
    "Intro.",
    "",
    "## Theme one",
    "",
    "### [A](https://example.com/a)",
    "a text",
    "",
    "### [B](https://example.com/b)",
    "b text",
    "",
    "## Theme two",
    "",
    "### [C](https://example.com/c)",
    "c text",
    "",
    "---",
    "",
    "What I'm watching.",
  ].join("\n");
  const { body: out, trimmed } = fmt.limitItemSections(body, 2);
  assert.deepEqual(trimmed, ["https://example.com/c"]);
  assert.doesNotMatch(out, /Theme two|c text/);
  assert.match(out, /### \[B\]\(https:\/\/example.com\/b\)\nb text\n\n---\n\nWhat I'm watching\.$/);
  assert.equal(fmt.limitItemSections(body, 5).trimmed.length, 0);
});

test("maxItems is enforced and trimmed items stay out of the ledger", async () => {
  const urls = ["g", "h", "i"].map((s, i) => addRead(s, { score: 9 - i * 0.1, readAt: "2026-09-21 09:00:00" }));
  const capped = cfg.parseDigestPostConfig({ ...baseConfig, stream: "capped", style: { preset: "notes", minItems: 2, maxItems: 2 }, dedupe: { scope: "stream", days: 0 } });
  const now = new Date("2026-09-21T14:00:00Z");
  const result = await posts.runDigestPost(capped, { now, generate: fakeWriter([]) });
  assert.equal(result.status, "written");
  assert.equal(result.items?.length, 2);
  assert.equal(result.trimmed?.length, 3);
  assert.deepEqual(result.items?.map((i) => i.url), urls.slice(0, 2));
  const file = readFileSync(result.path!, "utf-8");
  assert.equal((file.match(/^## \[/gm) || []).length, 2);
  const rows = db.prepare("SELECT url FROM digest_post_items WHERE stream = 'capped'").all() as Array<{ url: string }>;
  assert.deepEqual(rows.map((r) => r.url).sort(), urls.slice(0, 2).sort());
  const left = posts.loadDigestCandidates(capped, now).candidates.map((c) => c.url);
  assert.ok(left.includes(urls[2]));
});

test("default model prefers claude-sonnet-5, else the newest registered Sonnet", () => {
  assert.equal(posts.defaultDigestModel(["claude-opus-4-8", "claude-sonnet-5", "claude-sonnet-4-6"]), "claude-sonnet-5");
  assert.equal(posts.defaultDigestModel(["claude-sonnet-4-5-20250929", "claude-sonnet-4-6", "gpt-x"]), "claude-sonnet-4-6");
  assert.equal(posts.defaultDigestModel(["gpt-x"]), "claude-sonnet-5");
});

test("feedUrlPatterns limits candidates to matching feeds", () => {
  const art = feeds.upsertFeed({
    url: "https://art.example.org/rss",
    siteUrl: "https://art.example.org",
    title: "Art Weekly",
    feedType: "rss",
  });
  feeds.subscribeAgent({ agentSlug: "botley", feedId: art.id });
  const url = "https://art.example.org/p/latent-brush";
  const item = feeds.upsertFeedItem({
    feedId: art.id,
    guid: url,
    url,
    title: "Latent Brush",
    author: null,
    publishedAt: "2026-09-25 00:00:00",
    summary: "A painter and a model.",
  });
  db.prepare(
    `INSERT INTO agent_reads (agent_slug, feed_item_id, read_mode, interest_score, brief, read_at)
     VALUES ('botley', ?, 'read', 8.8, 'Brushwork from noise.', '2026-09-25 09:00:00')`,
  ).run(item.id);
  addRead("not-art", { score: 9, readAt: "2026-09-25 10:00:00" });
  const now = new Date("2026-09-25T14:00:00Z");

  const all = cfg.parseDigestPostConfig({ ...baseConfig, stream: "art", dedupe: { scope: "stream" } });
  assert.equal(posts.loadDigestCandidates(all, now).candidates.length, 2);
  const scoped = cfg.parseDigestPostConfig({
    ...baseConfig,
    stream: "art",
    dedupe: { scope: "stream" },
    selection: { ...baseConfig.selection, feedUrlPatterns: ["ART.example.org"] },
  });
  assert.deepEqual(posts.loadDigestCandidates(scoped, now).candidates.map((c) => c.url), [url]);
});

test("shortSlug drops the title prefix from filenames", async () => {
  addRead("g", { score: 8, readAt: "2026-09-26 09:00:00" });
  addRead("h", { score: 8, readAt: "2026-09-26 09:30:00" });
  const config = cfg.parseDigestPostConfig({
    ...baseConfig,
    stream: "short",
    dedupe: { scope: "stream" },
    output: { ...baseConfig.output, filename: "{date}-{shortSlug}", postUrl: undefined },
  });
  const result = await posts.runDigestPost(config, {
    now: new Date("2026-09-26T14:00:00Z"),
    dryRun: true,
    generate: fakeWriter([]),
  });
  assert.ok(result.path!.endsWith("/2026-09-26-agents-keep-reading.mdx"));
});

test("media: images from the stored body, videos from YouTube items, unlisted embeds removed", async () => {
  assert.deepEqual(
    fmt.extractImages(
      '![a](/img/a.jpg) ![b](https://cdn.example.com/b.png "t") <img src="https://cdn.example.com/c.webp">' +
        " ![avatar](https://www.gravatar.com/x) ![logo](https://example.com/logo.png) ![thumb](https://ghost.io/content/images/size/w160/x.jpg)",
      "https://example.com/post/",
    ),
    ["https://example.com/img/a.jpg", "https://cdn.example.com/b.png", "https://cdn.example.com/c.webp"],
  );
  assert.equal(fmt.youtubeWatchUrl("https://youtu.be/abc123XYZ_-"), "https://www.youtube.com/watch?v=abc123XYZ_-");
  assert.equal(fmt.youtubeWatchUrl("https://example.com/watch?v=x"), null);

  const vid = feeds.upsertFeed({
    url: "https://www.youtube.com/feeds/videos.xml?channel_id=UCtest",
    siteUrl: "https://www.youtube.com/channel/UCtest",
    title: "Test Channel",
    feedType: "atom",
  });
  feeds.subscribeAgent({ agentSlug: "botley", feedId: vid.id });
  const videoUrl = "https://www.youtube.com/watch?v=vidAAAA1111";
  const vItem = feeds.upsertFeedItem({
    feedId: vid.id, guid: videoUrl, url: videoUrl, title: "A Film", author: null,
    publishedAt: "2026-09-27 00:00:00", summary: "A short film.",
  });
  const pageUrl = addRead("pictures", { score: 8.4, readAt: "2026-09-27 09:00:00" });
  const pItem = db.prepare("SELECT id FROM feed_items WHERE url = ?").get(pageUrl) as { id: number };
  db.prepare("UPDATE feed_items SET content_markdown = ? WHERE id = ?")
    .run("Text ![plate](https://example.com/plate-1.jpg) more", pItem.id);
  db.prepare(
    `INSERT INTO agent_reads (agent_slug, feed_item_id, read_mode, interest_score, brief, read_at)
     VALUES ('botley', ?, 'read', 8.6, 'Good cut.', '2026-09-27 10:00:00')`,
  ).run(vItem.id);

  const config = cfg.parseDigestPostConfig({
    ...baseConfig,
    stream: "media",
    dedupe: { scope: "stream" },
    selection: { ...baseConfig.selection, feedUrlPatterns: ["UCtest", "example.com/feed"] },
    output: { ...baseConfig.output, postUrl: undefined },
  });
  const now = new Date("2026-09-27T14:00:00Z");
  const { candidates } = posts.loadDigestCandidates(config, now);
  const page = candidates.find((c) => c.url === pageUrl)!;
  const film = candidates.find((c) => c.url === videoUrl)!;
  assert.deepEqual(page.images, ["https://example.com/plate-1.jpg"]);
  assert.equal(film.videoUrl, videoUrl);

  let prompt = "";
  const result = await posts.runDigestPost(config, {
    now,
    dryRun: true,
    generate: async (args) => {
      prompt = args.prompt;
      return `---\ntitle: "Pictures"\nsummary: "s"\ntags: [art]\n---\nIntro.\n\n## [Plates](${pageUrl})\n\n![the plate](https://example.com/plate-1.jpg)\n\n![fake](https://elsewhere.example.net/x.jpg)\n\nWords.\n\n## [A Film](${videoUrl})\n\n${videoUrl}\n\nhttps://www.youtube.com/watch?v=notListed1\n\nMore words.`;
    },
  });
  assert.match(prompt, /Images:\n- https:\/\/example\.com\/plate-1\.jpg/);
  assert.match(prompt, /Video: https:\/\/www\.youtube\.com\/watch\?v=vidAAAA1111/);
  assert.match(prompt, /Media: under an item's heading/);
  assert.deepEqual(result.droppedMedia, ["https://elsewhere.example.net/x.jpg", "https://www.youtube.com/watch?v=notListed1"]);
  assert.match(result.content!, /!\[the plate\]\(https:\/\/example\.com\/plate-1\.jpg\)/);
  assert.match(result.content!, new RegExp(`\n${videoUrl.replace(/[?.]/g, "\\$&")}\n`));
  assert.doesNotMatch(result.content!, /elsewhere|notListed1/);

  const off = cfg.parseDigestPostConfig({ ...config, style: { ...config.style, media: false } });
  assert.deepEqual(posts.loadDigestCandidates(off, now).candidates.find((c) => c.url === pageUrl)!.images, []);
});

test("countCarryover posts leftovers; cooldown lists recent items in the prompt", async () => {
  const config = cfg.parseDigestPostConfig({
    ...baseConfig,
    stream: "carry",
    cadence: { minNewItems: 2, countCarryover: true },
    selection: { windowDays: 2, minInterest: 7 },
    style: { preset: "notes", minItems: 2, maxItems: 2 },
    dedupe: { scope: "stream", cooldownPosts: 1 },
  });
  const g = addRead("g", { score: 9.4, readAt: "2026-10-01 08:00:00" });
  const h = addRead("h", { score: 9.3, readAt: "2026-10-01 09:00:00" });
  const i = addRead("i", { score: 9.2, readAt: "2026-10-01 10:00:00" });
  const j = addRead("j", { score: 9.1, readAt: "2026-10-01 11:00:00" });

  const calls: string[] = [];
  const first = await posts.runDigestPost(config, { now: new Date("2026-10-01T16:00:00Z"), generate: fakeWriter(calls) });
  assert.equal(first.status, "written");
  assert.deepEqual(first.items?.map((x) => x.url), [g, h]);
  assert.doesNotMatch(calls[0], /Recently featured/);

  const later = new Date("2026-10-01T17:00:00Z");
  const newOnly = { ...config, cadence: { ...config.cadence, countCarryover: false } };
  const skipped = await posts.runDigestPost(newOnly, { now: later, dryRun: true, generate: fakeWriter([]) });
  assert.equal(skipped.status, "skipped");

  const second = await posts.runDigestPost(config, { now: later, generate: fakeWriter(calls) });
  assert.equal(second.status, "written");
  assert.deepEqual(second.items?.map((x) => x.url), [i, j]);
  assert.match(calls[1], /## Recently featured \(cooldown\)/);
  assert.match(calls[1], /- Post g \(Example Weekly, example\.com; /);

  assert.deepEqual(posts.recentlyFeaturedItems(config, later).map((x) => x.url), [i, j]);
  const byDays = { ...config, dedupe: { ...config.dedupe, cooldownPosts: 0, cooldownDays: 1 } };
  assert.equal(posts.recentlyFeaturedItems(byDays, later).length, 4);
  const off = { ...config, dedupe: { ...config.dedupe, cooldownPosts: 0 } };
  assert.equal(posts.recentlyFeaturedItems(off, later).length, 0);
});

test("briefing preset validates bounds, prompts featured + bullets, enforces caps, and tracks ledger", async () => {
  // Config validation and default bounds
  const def = cfg.parseDigestPostConfig({ agentSlug: "botley", style: { preset: "briefing" } });
  assert.equal(def.style.preset, "briefing");
  assert.deepEqual(cfg.briefingFeaturedBounds(def.style), { min: 2, max: 3 });

  const small = cfg.parseDigestPostConfig({
    agentSlug: "botley",
    style: { preset: "briefing", minItems: 1, maxItems: 2 },
  });
  assert.deepEqual(cfg.briefingFeaturedBounds(small.style), { min: 1, max: 2 });

  assert.throws(() =>
    cfg.parseDigestPostConfig({
      agentSlug: "botley",
      style: { preset: "briefing", minFeatured: 4, maxFeatured: 3, maxItems: 8 },
    }),
  );
  assert.throws(() =>
    cfg.parseDigestPostConfig({
      agentSlug: "botley",
      style: { preset: "briefing", minFeatured: 3, maxItems: 2 },
    }),
  );
  assert.throws(() =>
    cfg.parseDigestPostConfig({
      agentSlug: "botley",
      style: { preset: "briefing", maxFeatured: 4, maxItems: 3 },
    }),
  );

  // Pure bullet filtering and dedupe helpers
  const valid = new Set(["https://example.com/a", "https://example.com/b", "https://example.com/c"]);
  const filtered = fmt.dropUnsourcedItems(
    [
      "## [A](https://example.com/a)",
      "Lead text.",
      "",
      "## What I'm watching",
      "- **Question?** Tied to [A](https://example.com/a) and [external](https://nope.example.net/x).",
      "",
      "## Also worth reading",
      "- **[B](https://example.com/b)** — Solid read.",
      "- [Fake](https://fabricated.example.net/z) — Should vanish",
      "  even with a wrapped line.",
    ].join("\n"),
    valid,
    { includeBullets: true },
  );
  assert.deepEqual(filtered.dropped, ["https://fabricated.example.net/z"]);
  assert.match(filtered.body, /\*\*\[B\]\(https:\/\/example\.com\/b\)\*\*/);
  assert.match(filtered.body, /\*\*Question\?\*\*/);
  assert.doesNotMatch(filtered.body, /fabricated|wrapped line/);

  // Empty bullet section heading is pruned when every bullet is removed
  const emptied = fmt.dropUnsourcedItems(
    "## [A](https://example.com/a)\nLead.\n\n## Also worth reading\n- [Fake](https://fabricated.example.net/z) — Gone.\n\n---\nSign off.",
    valid,
    { includeBullets: true },
  );
  assert.doesNotMatch(emptied.body, /Also worth reading/);
  assert.match(emptied.body, /---\nSign off\.$/);

  // End-to-end briefing run: caps featured sections, dedupes/trims bullets, keeps trimmed eligible
  const urls = ["b1", "b2", "b3", "b4", "b5", "b6"].map((s, i) =>
    addRead(s, { score: 9.5 - i * 0.1, readAt: `2026-10-15 0${i + 1}:00:00`, take: `Take on ${s}.` }),
  );
  const briefingCfg = cfg.parseDigestPostConfig({
    ...baseConfig,
    stream: "briefing-test",
    dedupe: { scope: "stream", days: 0 },
    selection: { windowDays: 3, minInterest: 7, maxCandidates: 10 },
    style: { preset: "briefing", minFeatured: 2, maxFeatured: 2, minItems: 3, maxItems: 4 },
  });
  const now = new Date("2026-10-15T14:00:00Z");

  let capturedPrompt = "";
  const written = await posts.runDigestPost(briefingCfg, {
    now,
    generate: async ({ prompt }) => {
      capturedPrompt = prompt;
      return [
        "---",
        'title: "Markets and Margins"',
        'summary: "Two deep dives plus two quick links."',
        "tags: [briefing]",
        "---",
        "Opening lens.",
        "",
        `## [Lead 1](${urls[0]})`,
        "Deep analysis one.",
        "",
        `## [Lead 2](${urls[1]})`,
        "Deep analysis two.",
        "",
        `## [Lead 3 Over Cap](${urls[2]})`,
        "Should be trimmed by maxFeatured=2.",
        "",
        "## Also worth reading",
        `- [Dup of Lead 1](${urls[0]}) — Repeated lead, should drop.`,
        `- [Fabricated](https://fabricated.example.net/nope) — Unsourced, should drop.`,
        `- [Quick 1](${urls[3]}) — Worth a look.`,
        `- [Quick 2](${urls[4]}) — Also worth a look.`,
        `- [Quick 3 Over MaxItems](${urls[5]}) — Should be trimmed by maxItems=4.`,
        "",
        "---",
        "Signed off.",
      ].join("\n");
    },
  });

  assert.match(capturedPrompt, /Write a briefing post:/);
  assert.match(capturedPrompt, /Write full analysis sections for 2 lead items/);
  assert.match(capturedPrompt, /cover between 3 and 4 distinct items/);

  assert.equal(written.status, "written");
  assert.deepEqual(written.dropped, ["https://fabricated.example.net/nope"]);
  assert.deepEqual(written.trimmed, [urls[2], urls[5]]);
  assert.deepEqual(written.items?.map((i) => i.url), [urls[0], urls[1], urls[3], urls[4]]);

  const file = readFileSync(written.path!, "utf-8");
  assert.equal((file.match(/^## \[/gm) || []).length, 2);
  assert.match(file, /## Also worth reading/);
  assert.doesNotMatch(file, /Lead 3 Over Cap|Dup of Lead 1|Fabricated|Quick 3 Over MaxItems/);

  // Trimmed lead (urls[2]) and trimmed bullet (urls[5]) remain uncovered and eligible next run
  const remaining = posts.loadDigestCandidates(briefingCfg, now).candidates.map((c) => c.url);
  assert.ok(remaining.includes(urls[2]));
  assert.ok(remaining.includes(urls[5]));
  assert.ok(!remaining.includes(urls[0]));
  assert.ok(!remaining.includes(urls[3]));

  // Rejects when fewer than minFeatured distinct featured sections exist (even with enough bullets)
  const onlyOneLead = await posts.runDigestPost(
    { ...briefingCfg, stream: "briefing-reject" },
    {
      now,
      dryRun: true,
      generate: async () =>
        [
          "---",
          'title: "Too Thin"',
          'summary: "Only one lead."',
          "tags: [briefing]",
          "---",
          `## [Lead 1](${urls[0]})`,
          "Analysis.",
          "",
          `## [Lead 1 Repeated](${urls[0]})`,
          "Same URL does not count as a second lead.",
          "",
          "## Also worth reading",
          `- [Quick 1](${urls[1]}) — One.`,
          `- [Quick 2](${urls[2]}) — Two.`,
        ].join("\n"),
    },
  );
  assert.equal(onlyOneLead.status, "rejected");
  assert.match(onlyOneLead.reason!, /1 featured section\(s\), need 2/);
});

test("maxPublishedAgeDays drops items published too long ago", () => {
  const add = (url: string, publishedAt: string | null) => {
    const item = feeds.upsertFeedItem({
      feedId: feed.id,
      guid: url,
      url,
      title: url,
      author: null,
      publishedAt,
      summary: "Age test.",
    });
    db.prepare(
      `INSERT INTO agent_reads (agent_slug, feed_item_id, read_mode, interest_score, brief, read_at)
       VALUES ('botley', ?, 'read', 8.5, 'A take.', '2026-10-20 09:00:00')`,
    ).run(item.id);
  };
  const recent = "https://example.com/age/recent";
  const old = "https://example.com/age/old";
  const oldByUrl = "https://example.com/2025/03/14/age-url-dated";
  const undated = "https://example.com/age/undated";
  add(recent, "2026-10-01 00:00:00");
  add(old, "2026-08-01 00:00:00");
  add(oldByUrl, "2026-10-10 00:00:00");
  add(undated, null);
  const now = new Date("2026-10-20T14:00:00Z");
  const ages = [recent, old, oldByUrl, undated];
  const urls = (maxPublishedAgeDays: number | null) =>
    posts
      .loadDigestCandidates(
        cfg.parseDigestPostConfig({
          ...baseConfig,
          stream: "age",
          dedupe: { scope: "stream" },
          selection: { ...baseConfig.selection, maxPublishedAgeDays },
        }),
        now,
      )
      .candidates.map((c) => c.url)
      .filter((u) => ages.includes(u))
      .sort();

  assert.deepEqual(urls(null), [...ages].sort());
  assert.deepEqual(urls(30), [recent, undated].sort());
});

test("agy: model ids run the CLI with the prompt on stdin and return the result", async () => {
  const agy: typeof import("../plugins/feeds/lib/agy-generate") = await import(
    "../plugins/feeds/lib/agy-generate" + ".ts"
  );
  assert.equal(agy.agyModelName("agy:gemini-4-neon-high"), "gemini-4-neon-high");
  assert.equal(agy.agyModelName("claude-sonnet-5"), null);
  assert.equal(agy.agyModelName("agy:"), null);
  assert.deepEqual(
    Object.keys(
      agy.agyEnv({
        HOME: "/h",
        PATH: "/p",
        LC_ALL: "C",
        OPENAI_API_KEY: "k",
        GH_TOKEN: "t",
        APP_SECRET_KEY: "s",
        AWS_SES_ACCESS_KEY_ID: "a",
        DATABASE_URL: "d",
      }),
    ).sort(),
    ["HOME", "LC_ALL", "PATH"],
  );

  const dir = mkdtempSync(join(tmpdir(), "agy-fake-"));
  const bin = join(dir, "agy");
  const readyFile = join(dir, "hang-ready");
  const sigtermFile = join(dir, "hang-sigterm");
  // Fake agy: echoes model, event, prompt, and whether a secret leaked; modes via the model arg.
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const model = process.argv[3];
if (model === "HANG") {
  process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(sigtermFile)}, "ignored"); });
  fs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));
  setInterval(() => {}, 1000);
} else if (model === "CRASH") {
  console.error("boom: not logged in");
  process.exit(3);
}
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  if (model === "HANG" || model === "CRASH") return;
  const msg = JSON.parse(input.trim());
  if (model === "FAIL") {
    console.log(JSON.stringify({ event: "result", result: { status: "ERROR", response: "", error: "quota" } }));
    return;
  }
  console.log("warning: plain text line");
  const line = Buffer.from(JSON.stringify({ event: "result", result: { status: "SUCCESS",
    response: [model, msg.event, msg.message.content, process.env.FAKE_API_KEY ?? "no-key"].join("|") } }) + "\\n");
  // Split mid-character so the reader has to reassemble UTF-8 across chunks.
  const cut = line.indexOf(Buffer.from("—")) + 1;
  process.stdout.write(line.subarray(0, cut));
  setTimeout(() => process.stdout.write(line.subarray(cut)), 20);
});
`,
    { mode: 0o755 },
  );
  const waitForFile = async (path: string, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!existsSync(path)) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  process.env.FAKE_API_KEY = "leak";
  try {
    assert.equal(
      await agy.generateWithAgy("Write it — café.", "gemini-4-neon-high", { bin }),
      "gemini-4-neon-high|user|Write it — café.|no-key",
    );
    await assert.rejects(agy.generateWithAgy("x", "FAIL", { bin }), /agy FAIL failed: quota/);
    await assert.rejects(agy.generateWithAgy("x", "CRASH", { bin }), /agy CRASH failed: boom: not logged in/);
    await assert.rejects(
      agy.generateWithAgy("x", "HANG", { bin, timeoutMs: 200, killGraceMs: 50 }),
      /agy HANG timed out after 200ms/,
    );
    rmSync(readyFile, { force: true });
    rmSync(sigtermFile, { force: true });
    const ctl = new AbortController();
    const pendingAbort = agy.generateWithAgy("x", "HANG", { bin, killGraceMs: 50, signal: ctl.signal });
    // Wait until the child has installed its SIGTERM handler so escalation to SIGKILL is genuinely exercised.
    await waitForFile(readyFile);
    const childPid = Number(readFileSync(readyFile, "utf8").trim());
    ctl.abort();
    await assert.rejects(pendingAbort, /agy HANG aborted/);
    assert.equal(readFileSync(sigtermFile, "utf8"), "ignored");
    assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
    await assert.rejects(
      agy.generateWithAgy("x".repeat(agy.AGY_MAX_INPUT_BYTES), "m", { bin }),
      /bytes \(max 150000\)/,
    );
    // 60k three-byte characters: under the limit by length, over it by bytes.
    await assert.rejects(agy.generateWithAgy("界".repeat(60_000), "m", { bin }), /bytes \(max 150000\)/);
  } finally {
    delete process.env.FAKE_API_KEY;
    rmSync(dir, { recursive: true, force: true });
  }
});
