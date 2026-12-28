/**
 * Treg reader — routes bot-blocked social URLs (Reddit, LinkedIn, Instagram,
 * X/Twitter, TikTok) and fallback web extraction through https://treg.to.
 *
 * Uses TREG_API_KEY (or TREG_TOKEN) from env. Returns null on misses, missing
 * config, unsupported sub-paths, or HTTP 402 balance exhaustion so callers can
 * fall back cleanly without masking upstream errors.
 */

export type TregReadResult = {
  title: string;
  byline: string;
  source: string;
  body: string;
  excerpt: string;
  length: number;
  endpoint: string;
};

export type TregConfig = {
  apiKey: string;
  baseUrl: string;
};

export type TregFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const DEFAULT_BASE_URL = "https://treg.to";
const TREG_TIMEOUT_MS = 30_000;
const MAX_ITEMS_SHOWN = 15;
const MAX_COMMENTS_SHOWN = 20;

const SOCIAL_HOSTS = [
  "reddit.com",
  "redd.it",
  "linkedin.com",
  "instagram.com",
  "twitter.com",
  "x.com",
  "tiktok.com",
];

export function tregConfig(
  env: Record<string, string | undefined> = process.env,
): TregConfig {
  return {
    apiKey: (env.TREG_API_KEY || env.TREG_TOKEN || "").trim(),
    baseUrl: (env.TREG_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/$/, ""),
  };
}

export function isTregConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(tregConfig(env).apiKey);
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^(?:www\.|m\.|old\.|new\.)/, "");
  } catch {
    return "";
  }
}

function matchesHost(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

export function isTregSocialUrl(url: string): boolean {
  const h = hostOf(url);
  if (!h) return false;
  return SOCIAL_HOSTS.some((d) => matchesHost(h, d));
}

function cleanText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/\r\n?/g, "\n").trim();
}

function extractRedditContent(content: unknown): string {
  if (typeof content === "string") return cleanText(content);
  if (content && typeof content === "object") {
    const c = content as Record<string, unknown>;
    return cleanText(c.markdown ?? c.text ?? c.body ?? "");
  }
  return "";
}

function summarizeLines(lines: Array<string | null | undefined | false>): string {
  return lines.filter((l): l is string => Boolean(l && String(l).trim())).join("\n");
}

function packResult(args: {
  title: string;
  byline: string;
  source: string;
  body: string;
  endpoint: string;
}): TregReadResult | null {
  const body = args.body.trim();
  if (!body) return null;
  const excerpt = body.slice(0, 200).replace(/\s+/g, " ").trim();
  return {
    title: args.title.trim() || "Untitled",
    byline: args.byline.trim(),
    source: args.source,
    body,
    excerpt,
    length: body.length,
    endpoint: args.endpoint,
  };
}

async function callTregEndpoint(args: {
  endpoint: string;
  method?: "GET" | "POST";
  query?: Record<string, string>;
  body?: Record<string, unknown>;
  config: TregConfig;
  fetchImpl: TregFetchLike;
  signal?: AbortSignal;
}): Promise<Record<string, unknown> | null> {
  const qs = args.query
    ? `?${new URLSearchParams(args.query).toString()}`
    : "";
  const url = `${args.config.baseUrl}/call/${args.endpoint}${qs}`;
  const method = args.method ?? "POST";
  const timeout = AbortSignal.timeout(TREG_TIMEOUT_MS);
  const signal = args.signal ? AbortSignal.any([args.signal, timeout]) : timeout;

  let res: Response;
  try {
    res = await args.fetchImpl(url, {
      method,
      headers: {
        "X-Treg-Token": args.config.apiKey,
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
      },
      ...(method === "POST" ? { body: JSON.stringify(args.body ?? {}) } : {}),
      signal,
    });
  } catch (e) {
    console.warn(
      `[feeds:treg] ${args.endpoint} request error: ${e instanceof Error ? e.message : String(e)}`,
    );
    return null;
  }

  if (res.status === 402) {
    const errText = await res.text().catch(() => "");
    let topup = "";
    try {
      const parsed = JSON.parse(errText) as { topup_url?: string };
      if (parsed.topup_url) topup = ` (top up: ${parsed.topup_url})`;
    } catch {
      /* ignore */
    }
    console.warn(`[feeds:treg] out of balance (HTTP 402) on ${args.endpoint}${topup}`);
    return null;
  }

  if (!res.ok) {
    console.warn(`[feeds:treg] ${args.endpoint} failed: HTTP ${res.status}`);
    return null;
  }

  try {
    const data = (await res.json()) as unknown;
    return data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  } catch {
    console.warn(`[feeds:treg] ${args.endpoint} returned invalid JSON`);
    return null;
  }
}

async function readReddit(
  url: string,
  parsed: URL,
  ctx: { config: TregConfig; fetchImpl: TregFetchLike; signal?: AbortSignal },
): Promise<TregReadResult | null> {
  const parts = parsed.pathname.split("/").filter(Boolean);
  const commentsIdx = parts.indexOf("comments");
  const isShort = hostOf(url) === "redd.it";
  const postId = isShort
    ? parts[0]
    : commentsIdx >= 0
      ? parts[commentsIdx + 1]
      : undefined;

  if (postId && /^[a-z0-9]+$/i.test(postId)) {
    const canonicalUrl = url.replace(/^https?:\/\/(?:old\.|new\.|m\.)?reddit\.com/i, "https://www.reddit.com");
    const [detailRes, commentsRes] = await Promise.all([
      callTregEndpoint({
        endpoint: "treg.reddit.post.detail",
        body: { post_id: postId.startsWith("t3_") ? postId : `t3_${postId}` },
        ...ctx,
      }),
      callTregEndpoint({
        endpoint: "crawl4ai.reddit.post.comments",
        body: { url: canonicalUrl, limit: MAX_COMMENTS_SHOWN, sort: "top" },
        ...ctx,
      }),
    ]);

    const post = ((detailRes?.output as Record<string, unknown> | undefined)?.post ?? null) as
      | Record<string, unknown>
      | null;
    const rows = Array.isArray(commentsRes?.rows)
      ? (commentsRes!.rows as Array<Record<string, unknown>>)
      : [];
    if (!post && rows.length === 0) return null;

    const title = cleanText(post?.postTitle ?? post?.title) || `Reddit post ${postId}`;
    const authorInfo = (post?.authorInfo ?? {}) as Record<string, unknown>;
    const author = cleanText(authorInfo.name ?? post?.author);
    const subredditObj = (post?.subreddit ?? {}) as Record<string, unknown>;
    const subreddit = cleanText(subredditObj.name ?? subredditObj.title ?? (parts[0] === "r" ? parts[1] : ""));
    const selfBody =
      extractRedditContent(post?.content) ||
      cleanText(post?.selftext) ||
      cleanText(post?.text);
    const linkTarget = cleanText(post?.url);
    const score = typeof post?.score === "number" ? post.score : null;
    const commentCount = typeof post?.commentCount === "number" ? post.commentCount : rows.length;

    const headerMeta = summarizeLines([
      subreddit ? `Subreddit: r/${subreddit}` : null,
      author ? `Author: u/${author}` : null,
      score != null ? `Score: ${score} | Comments: ${commentCount}` : `Comments: ${commentCount}`,
      linkTarget && !linkTarget.includes(`/comments/${postId}`) ? `Linked URL: ${linkTarget}` : null,
    ]);

    const commentLines = rows.slice(0, MAX_COMMENTS_SHOWN).map((c) => {
      const indent = typeof c.depth === "number" && c.depth > 0 ? "  ".repeat(Math.min(c.depth, 3)) : "";
      const cAuthor = cleanText(c.author) || "[deleted]";
      const cScore = typeof c.score === "number" ? ` (${c.score} pts)` : "";
      const cText = cleanText(c.text);
      return cText ? `${indent}- **u/${cAuthor}**${cScore}: ${cText}` : "";
    }).filter(Boolean);

    const body = summarizeLines([
      `# ${title}`,
      headerMeta,
      selfBody ? `\n${selfBody}` : "",
      commentLines.length > 0 ? `\n## Top comments\n${commentLines.join("\n")}` : "",
    ]);

    return packResult({
      title,
      byline: author ? `u/${author}` : "",
      source: "reddit.com",
      body,
      endpoint: post ? "treg.reddit.post.detail+crawl4ai.reddit.post.comments" : "crawl4ai.reddit.post.comments",
    });
  }

  if (parts[0] === "r" && parts[1]) {
    const subreddit = parts[1];
    const res = await callTregEndpoint({
      endpoint: "treg.reddit.subreddit.posts",
      body: { subreddit },
      ...ctx,
    });
    const posts = Array.isArray((res?.output as Record<string, unknown> | undefined)?.posts)
      ? ((res!.output as Record<string, unknown>).posts as Array<Record<string, unknown>>)
      : [];
    if (posts.length === 0) return null;

    const lines = posts.slice(0, MAX_ITEMS_SHOWN).map((p, idx) => {
      const t = cleanText(p.title) || "Untitled";
      const a = cleanText(p.author);
      const s = typeof p.score === "number" ? `${p.score} pts` : "";
      const c = typeof p.comments === "number" ? `${p.comments} comments` : "";
      const meta = [a ? `u/${a}` : "", s, c].filter(Boolean).join(" · ");
      const txt = cleanText(p.text);
      const snippet = txt ? `\n   ${txt.slice(0, 300)}${txt.length > 300 ? "…" : ""}` : "";
      const link = cleanText(p.link);
      const linkLine = link && link !== cleanText(p.url) ? `\n   Link: ${link}` : "";
      return `${idx + 1}. **${t}**${meta ? ` (${meta})` : ""}${snippet}${linkLine}`;
    });

    return packResult({
      title: `r/${subreddit}`,
      byline: "",
      source: "reddit.com",
      body: `# r/${subreddit}\n\n${lines.join("\n\n")}`,
      endpoint: "treg.reddit.subreddit.posts",
    });
  }

  return null;
}

async function readLinkedIn(
  url: string,
  parsed: URL,
  ctx: { config: TregConfig; fetchImpl: TregFetchLike; signal?: AbortSignal },
): Promise<TregReadResult | null> {
  const path = parsed.pathname.replace(/\/+$/, "");

  if (path.startsWith("/posts/") || path.startsWith("/feed/update/")) {
    const res = await callTregEndpoint({
      endpoint: "treg.linkedin.post.detail",
      body: { url },
      ...ctx,
    });
    const output = (res?.output ?? {}) as Record<string, unknown>;
    const post = ((output.post && typeof output.post === "object" ? output.post : output) ?? {}) as Record<
      string,
      unknown
    >;
    const text = cleanText(post.post_text ?? post.text ?? output.text);
    const title = cleanText(post.title ?? output.title) || "LinkedIn post";
    const headline = cleanText(post.headline);
    const author = cleanText(post.user_id ?? post.author);
    if (!text && !headline) return null;

    const body = summarizeLines([
      `# ${title}`,
      author ? `Author: ${author}` : null,
      typeof post.likes === "number" || typeof post.comments === "number"
        ? `Likes: ${post.likes ?? "?"} | Comments: ${post.comments ?? "?"}`
        : null,
      `\n${text || headline}`,
    ]);

    return packResult({
      title,
      byline: author,
      source: "linkedin.com",
      body,
      endpoint: "treg.linkedin.post.detail",
    });
  }

  const profileMatch = path.match(/^\/in\/([^/]+)/);
  if (profileMatch) {
    const handle = profileMatch[1];
    const [profRes, postsRes] = await Promise.all([
      callTregEndpoint({
        endpoint: "treg.linkedin.user.profile",
        body: { linkedin_url: `https://www.linkedin.com/in/${handle}` },
        ...ctx,
      }),
      callTregEndpoint({
        endpoint: "treg.linkedin.user.posts",
        body: { linkedin_handle: handle },
        ...ctx,
      }),
    ]);

    const prof = ((profRes?.output ?? {}) as Record<string, unknown>);
    const posts = Array.isArray((postsRes?.output as Record<string, unknown> | undefined)?.posts)
      ? ((postsRes!.output as Record<string, unknown>).posts as Array<Record<string, unknown>>)
      : [];
    const name = cleanText(prof.full_name) || handle;
    const headline = cleanText(prof.headline);
    const about = cleanText(prof.about);
    if (!headline && !about && posts.length === 0) return null;

    const recent = posts.slice(0, 8).map((p, idx) => {
      const content = cleanText(p.content ?? p.text);
      return content ? `${idx + 1}. ${content}` : "";
    }).filter(Boolean);

    const body = summarizeLines([
      `# ${name}`,
      headline ? `Headline: ${headline}` : null,
      cleanText(prof.company) ? `Company: ${cleanText(prof.company)}` : null,
      cleanText(prof.location) ? `Location: ${cleanText(prof.location)}` : null,
      typeof prof.followers === "number" ? `Followers: ${prof.followers}` : null,
      about ? `\n## About\n${about}` : null,
      recent.length > 0 ? `\n## Recent posts\n${recent.join("\n\n")}` : null,
    ]);

    return packResult({
      title: headline ? `${name} — ${headline}` : name,
      byline: name,
      source: "linkedin.com",
      body,
      endpoint: "treg.linkedin.user.profile",
    });
  }

  return null;
}

async function readInstagram(
  url: string,
  parsed: URL,
  ctx: { config: TregConfig; fetchImpl: TregFetchLike; signal?: AbortSignal },
): Promise<TregReadResult | null> {
  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts[0] === "p" || parts[0] === "reel" || parts[0] === "reels") {
    const shortcode = parts[1];
    if (!shortcode) return null;
    const res = await callTregEndpoint({
      endpoint: "treg.instagram.post.detail",
      body: { url, shortcode },
      ...ctx,
    });
    const out = ((res?.output ?? {}) as Record<string, unknown>);
    const post = ((out.post && typeof out.post === "object" ? out.post : out) ?? {}) as Record<string, unknown>;
    const caption = cleanText(post.caption ?? post.text);
    const owner = cleanText(post.owner_username ?? post.username);
    if (!caption && !owner) return null;

    const body = summarizeLines([
      owner ? `# Instagram post by @${owner}` : `# Instagram post ${shortcode}`,
      typeof post.likes === "number" || typeof post.comments === "number"
        ? `Likes: ${post.likes ?? "?"} | Comments: ${post.comments ?? "?"}`
        : null,
      caption ? `\n${caption}` : "\n(No caption)",
    ]);

    return packResult({
      title: owner ? `Instagram @${owner}: ${caption.slice(0, 60)}` : `Instagram ${shortcode}`,
      byline: owner ? `@${owner}` : "",
      source: "instagram.com",
      body,
      endpoint: "treg.instagram.post.detail",
    });
  }

  if (parts.length >= 1 && !["explore", "accounts", "stories", "direct"].includes(parts[0])) {
    const username = parts[0].replace(/^@/, "");
    const [profRes, postsRes] = await Promise.all([
      callTregEndpoint({
        endpoint: "treg.instagram.user.profile",
        body: { username },
        ...ctx,
      }),
      callTregEndpoint({
        endpoint: "treg.instagram.user.posts",
        body: { username },
        ...ctx,
      }),
    ]);
    const prof = ((profRes?.output ?? {}) as Record<string, unknown>);
    const posts = Array.isArray((postsRes?.output as Record<string, unknown> | undefined)?.posts)
      ? ((postsRes!.output as Record<string, unknown>).posts as Array<Record<string, unknown>>)
      : [];
    const fullName = cleanText(prof.full_name);
    const bio = cleanText(prof.biography);
    if (!fullName && !bio && posts.length === 0) return null;

    const recent = posts.slice(0, 8).map((p, idx) => {
      const cap = cleanText(p.caption);
      const likes = typeof p.likes === "number" ? ` (${p.likes} likes)` : "";
      const kind = cleanText(p.kind) || "post";
      return `${idx + 1}. [${kind}]${likes} ${cap || "(no caption)"}`;
    });

    const body = summarizeLines([
      `# ${fullName ? `${fullName} (@${username})` : `@${username}`}`,
      typeof prof.followers === "number" ? `Followers: ${prof.followers} | Posts: ${prof.posts_count ?? "?"}` : null,
      bio ? `\n${bio}` : null,
      recent.length > 0 ? `\n## Recent posts\n${recent.join("\n\n")}` : null,
    ]);

    return packResult({
      title: fullName ? `${fullName} (@${username})` : `@${username}`,
      byline: `@${username}`,
      source: "instagram.com",
      body,
      endpoint: "treg.instagram.user.profile",
    });
  }

  return null;
}

function formatTweetBlock(tweet: Record<string, unknown>, label?: string): string {
  const authorObj = (tweet.author ?? {}) as Record<string, unknown>;
  const handle = cleanText(authorObj.userName ?? tweet.author);
  const name = cleanText(authorObj.name);
  const text = cleanText(tweet.text);
  const created = cleanText(tweet.createdAt ?? tweet.created);
  const likes = tweet.likeCount ?? tweet.likes;
  const retweets = tweet.retweetCount ?? tweet.retweets;
  const replies = tweet.replyCount ?? tweet.replies;
  const metrics = [
    likes != null ? `${likes} likes` : "",
    retweets != null ? `${retweets} reposts` : "",
    replies != null ? `${replies} replies` : "",
  ].filter(Boolean).join(" · ");

  return summarizeLines([
    label ? `## ${label}` : null,
    handle ? `**${name ? `${name} (@${handle})` : `@${handle}`}**${created ? ` · ${created}` : ""}` : null,
    text,
    metrics ? `_${metrics}_` : null,
  ]);
}

async function readX(
  parsed: URL,
  ctx: { config: TregConfig; fetchImpl: TregFetchLike; signal?: AbortSignal },
): Promise<TregReadResult | null> {
  const statusMatch = parsed.pathname.match(/\/status\/(\d+)/);
  if (statusMatch) {
    const tweetId = statusMatch[1];
    const res = await callTregEndpoint({
      endpoint: "getxapi.x.post.detail",
      method: "GET",
      query: { id: tweetId },
      ...ctx,
    });
    const data = (res?.data ?? null) as Record<string, unknown> | null;
    if (!data || !cleanText(data.text)) return null;

    const authorObj = (data.author ?? {}) as Record<string, unknown>;
    const handle = cleanText(authorObj.userName);
    const name = cleanText(authorObj.name);
    const quoted = data.quoted_tweet && typeof data.quoted_tweet === "object"
      ? formatTweetBlock(data.quoted_tweet as Record<string, unknown>, "Quoted post")
      : "";

    const body = summarizeLines([
      formatTweetBlock(data),
      quoted ? `\n${quoted}` : null,
    ]);

    return packResult({
      title: handle ? `Post by @${handle}` : `X post ${tweetId}`,
      byline: name && handle ? `${name} (@${handle})` : handle ? `@${handle}` : "",
      source: "x.com",
      body,
      endpoint: "getxapi.x.post.detail",
    });
  }

  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts.length >= 1 && !["home", "explore", "search", "i", "intent", "hashtag"].includes(parts[0])) {
    const username = parts[0].replace(/^@/, "");
    const [profRes, postsRes] = await Promise.all([
      callTregEndpoint({
        endpoint: "treg.x.user.profile",
        body: { username },
        ...ctx,
      }),
      callTregEndpoint({
        endpoint: "treg.x.user.posts",
        body: { username },
        ...ctx,
      }),
    ]);

    const prof = ((profRes?.output ?? {}) as Record<string, unknown>);
    const posts = Array.isArray((postsRes?.output as Record<string, unknown> | undefined)?.posts)
      ? ((postsRes!.output as Record<string, unknown>).posts as Array<Record<string, unknown>>)
      : [];
    const name = cleanText(prof.name);
    const bio = cleanText(prof.description);
    if (!name && !bio && posts.length === 0) return null;

    const recent = posts.slice(0, 10).map((p, idx) => `${idx + 1}. ${formatTweetBlock(p)}`);
    const body = summarizeLines([
      `# ${name ? `${name} (@${username})` : `@${username}`}`,
      typeof prof.followers === "number" ? `Followers: ${prof.followers} | Posts: ${prof.posts_count ?? "?"}` : null,
      bio ? `\n${bio}` : null,
      recent.length > 0 ? `\n## Recent posts\n${recent.join("\n\n")}` : null,
    ]);

    return packResult({
      title: name ? `${name} (@${username})` : `@${username}`,
      byline: `@${username}`,
      source: "x.com",
      body,
      endpoint: "treg.x.user.profile",
    });
  }

  return null;
}

async function readTikTok(
  url: string,
  parsed: URL,
  ctx: { config: TregConfig; fetchImpl: TregFetchLike; signal?: AbortSignal },
): Promise<TregReadResult | null> {
  const m = parsed.pathname.match(/\/video\/(\d+)/);
  if (!m) return null;
  const res = await callTregEndpoint({
    endpoint: "treg.tiktok.video.detail",
    body: { url, video_id: m[1] },
    ...ctx,
  });
  const video = ((res?.output as Record<string, unknown> | undefined)?.video ?? null) as
    | Record<string, unknown>
    | null;
  if (!video) return null;
  const author = (video.author ?? {}) as Record<string, unknown>;
  const username = cleanText(author.username);
  const name = cleanText(author.name);
  const desc = cleanText(video.description);
  if (!desc && !username) return null;

  const body = summarizeLines([
    username ? `# TikTok by @${username}` : `# TikTok ${m[1]}`,
    typeof video.duration_s === "number" ? `Duration: ${video.duration_s}s` : null,
    desc ? `\n${desc}` : null,
  ]);

  return packResult({
    title: username ? `TikTok @${username}: ${desc.slice(0, 60)}` : `TikTok ${m[1]}`,
    byline: name && username ? `${name} (@${username})` : username ? `@${username}` : "",
    source: "tiktok.com",
    body,
    endpoint: "treg.tiktok.video.detail",
  });
}

async function readWebExtract(
  url: string,
  ctx: { config: TregConfig; fetchImpl: TregFetchLike; signal?: AbortSignal },
): Promise<TregReadResult | null> {
  const res = await callTregEndpoint({
    endpoint: "treg.web.extract",
    body: { url },
    ...ctx,
  });
  const pages = Array.isArray((res?.output as Record<string, unknown> | undefined)?.pages)
    ? ((res!.output as Record<string, unknown>).pages as Array<Record<string, unknown>>)
    : [];
  const first = pages[0];
  const markdown = cleanText(first?.markdown ?? first?.text);
  if (!markdown) return null;

  const headingMatch = markdown.match(/^#\s+(.+)$/m);
  const host = hostOf(url) || "web";
  return packResult({
    title: cleanText(first?.title) || headingMatch?.[1] || host,
    byline: "",
    source: host,
    body: markdown,
    endpoint: "treg.web.extract",
  });
}

/**
 * Fetch a URL via Treg. In `"social"` mode, uses platform-specific endpoints
 * (Reddit, LinkedIn, Instagram, X/Twitter, TikTok) and falls back to
 * `treg.web.extract` if the sub-path has no dedicated handler. In `"extract"`
 * mode, goes straight to `treg.web.extract`.
 */
export async function readViaTreg(
  url: string,
  options?: {
    mode?: "social" | "extract";
    env?: Record<string, string | undefined>;
    fetchImpl?: TregFetchLike;
    signal?: AbortSignal;
  },
): Promise<TregReadResult | null> {
  const config = tregConfig(options?.env);
  if (!config.apiKey) return null;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  const ctx = {
    config,
    fetchImpl: options?.fetchImpl ?? ((input, init) => fetch(input, init)),
    signal: options?.signal,
  };
  const mode = options?.mode ?? (isTregSocialUrl(url) ? "social" : "extract");
  const h = hostOf(url);

  if (mode === "social") {
    let result: TregReadResult | null = null;
    if (matchesHost(h, "reddit.com") || matchesHost(h, "redd.it")) {
      result = await readReddit(url, parsed, ctx);
    } else if (matchesHost(h, "linkedin.com")) {
      result = await readLinkedIn(url, parsed, ctx);
    } else if (matchesHost(h, "instagram.com")) {
      result = await readInstagram(url, parsed, ctx);
    } else if (matchesHost(h, "twitter.com") || matchesHost(h, "x.com")) {
      result = await readX(parsed, ctx);
    } else if (matchesHost(h, "tiktok.com")) {
      result = await readTikTok(url, parsed, ctx);
    }
    if (result) return result;
  }

  return readWebExtract(url, ctx);
}
