import { buildUploadSkippedNotice, closeUploadStreams, openUploadStreams, PLACEHOLDER_ONLY_NOTICE, screenUploadPaths } from "../../runtime/upload-paths.js";
import { sqliteTimestamp, storeMessage } from "../../history/store.js";
import { downscaleImage } from "../../runtime/image-utils.js";
import {
  MAX_THREAD_TEXT_FILE_BYTES,
  MAX_THREAD_TEXT_TOTAL_BYTES,
  MAX_THREAD_TEXT_FILES,
  threadFileDownloadLimit,
  threadDocumentKind,
  isThreadTextFile,
  SLACK_TEXT_FILETYPES,
  loadThreadTextFile as loadSharedThreadTextFile,
  attachThreadTextFiles as attachSharedThreadTextFiles,
} from "../../runtime/thread-attachments.js";
import { sanitizeCode } from "../../runtime/code-sanitize.js";
import { stripProviderAttribution } from "../../runtime/provider-attribution.js";

export { stripProviderAttribution };

// Re-attaching thread images re-downloads from Slack each turn; cache the
// downscaled buffers by file id + factor so a multi-turn thread pays the
// download/decode once. Bounded FIFO so a long-lived process doesn't grow
// unbounded.
const MAX_THREAD_IMAGES = 6;
const THREAD_IMAGE_CACHE_MAX = 100;
const threadImageCache = new Map();

function cacheThreadImage(key, value) {
  if (threadImageCache.size >= THREAD_IMAGE_CACHE_MAX) {
    threadImageCache.delete(threadImageCache.keys().next().value);
  }
  threadImageCache.set(key, value);
}

async function downloadSlackFile(url, botToken) {
  const headers = botToken ? { Authorization: `Bearer ${botToken}` } : {};
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Download + downscale the images referenced by thread history entries
 * (newest-first, capped) and attach them as `entry.images` buffers so the turn
 * handler can re-send them to the model. Best-effort: a failed image is skipped.
 */
export async function attachThreadImages(history, { botToken, downscaleFactor = null, maxImages = MAX_THREAD_IMAGES } = {}) {
  if (!history?.length) return history;
  const refs = [];
  for (let i = history.length - 1; i >= 0 && refs.length < maxImages; i--) {
    for (const file of (history[i].imageFiles || [])) {
      if (refs.length >= maxImages) break;
      refs.push({ entryIndex: i, file });
    }
  }
  await Promise.all(refs.map(async ({ entryIndex, file }) => {
    const key = `${file.id}:${downscaleFactor}`;
    try {
      let img = threadImageCache.get(key);
      if (!img) {
        const raw = await downloadSlackFile(file.url, botToken);
        img = await downscaleImage(raw, file.mimetype, downscaleFactor);
        cacheThreadImage(key, img);
      }
      const entry = history[entryIndex];
      (entry.images ||= []).push({
        id: file.id,
        name: file.name,
        url: file.url,
        mediaType: img.mediaType,
        buffer: img.buffer,
      });
    } catch {
      // Skip images that fail to download/decode; the rest still attach.
    }
  }));
  return history;
}

const THREAD_TEXT_CACHE_MAX = 50;
const threadTextCache = new Map();

// Move cache hits to the back to preserve recently used entries.
function getCachedThreadText(key) {
  if (!key || !threadTextCache.has(key)) return null;
  const value = threadTextCache.get(key);
  threadTextCache.delete(key);
  threadTextCache.set(key, value);
  return value;
}

function cacheThreadText(key, value) {
  threadTextCache.delete(key);
  if (threadTextCache.size >= THREAD_TEXT_CACHE_MAX) {
    threadTextCache.delete(threadTextCache.keys().next().value);
  }
  threadTextCache.set(key, value);
}

async function loadThreadTextFile(file, { botToken, maxFileBytes }) {
  if (file.size > threadFileDownloadLimit(file)) return { skipped: "too large to inline" };
  const key = file.id ? `${file.id}:${maxFileBytes}` : null;
  const cached = getCachedThreadText(key);
  if (cached) return cached;
  const headers = botToken ? { Authorization: `Bearer ${botToken}` } : {};
  const result = await loadSharedThreadTextFile(file, { headers, maxFileBytes });
  // Cache successful reads and permanent skips; transient failures retry next turn.
  if (key && (result.text !== undefined || result.permanent)) {
    cacheThreadText(key, result);
  }
  return result;
}

export async function attachThreadTextFiles(history, {
  botToken,
  maxFileBytes = MAX_THREAD_TEXT_FILE_BYTES,
  maxTotalBytes = MAX_THREAD_TEXT_TOTAL_BYTES,
  maxFiles = MAX_THREAD_TEXT_FILES,
} = {}) {
  return attachSharedThreadTextFiles(history, {
    loadFile: (file, options) => loadThreadTextFile(file, { botToken, ...options }),
    maxFileBytes,
    maxTotalBytes,
    maxFiles,
  });
}

// Splits a long reply into Slack-sized messages without breaking a fenced
// code block: a split point inside a fence moves back to the fence's start
// when that leaves enough text, and a fence too long for one message is
// closed at the chunk end and reopened in the next, so every message still
// renders as code (an unclosed fence shows as literal backticks with mrkdwn
// applied to the code).
export function chunkSlackMessage(text, limit = 3500) {
  const chunks = [];
  let remaining = String(text || "");
  while (remaining.length > limit) {
    let splitAt = remaining.lastIndexOf("\n\n", limit);
    if (splitAt < limit * 0.5) splitAt = remaining.lastIndexOf("\n", limit);
    if (splitAt < limit * 0.5) {
      splitAt = limit;
      // A hard split must not land inside an `&amp;`-style entity.
      const partial = remaining.slice(0, limit).match(/&[a-z]{0,4}$/);
      if (partial) splitAt = limit - partial[0].length;
    }
    let head = remaining.slice(0, splitAt);
    if (countFences(head) % 2 === 1) {
      const fenceStart = head.search(/(?:^|\n)[ \t]*```(?![\s\S]*\n[ \t]*```)/);
      const lineStart = fenceStart < 0 ? 0 : (head[fenceStart] === "\n" ? fenceStart + 1 : fenceStart);
      if (lineStart >= limit * 0.5) {
        splitAt = lineStart;
        head = remaining.slice(0, splitAt);
      }
    }
    if (countFences(head) % 2 === 1) {
      chunks.push(`${head.replace(/\s+$/, "")}\n\`\`\``);
      remaining = `\`\`\`\n${remaining.slice(splitAt).replace(/^\n+/, "")}`;
      continue;
    }
    chunks.push(head.trim());
    remaining = remaining.slice(splitAt).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks.length ? chunks : [""];
}

// Fences that open or close a block start a line; a ``` mentioned mid-sentence doesn't count.
function countFences(text) {
  return (text.match(/(?:^|\n)[ \t]*```/g) || []).length;
}

/**
 * Convert CommonMark-style markdown to Slack's mrkdwn dialect.
 *
 * Slack's mrkdwn diverges from standard markdown:
 *   **bold**      -> *bold*
 *   __bold__      -> *bold*
 *   ~~strike~~    -> ~strike~
 *   [label](url)  -> <url|label>
 *   ### heading   -> *heading*  (mrkdwn has no native headings)
 *
 * Without conversion, the LLM's `**foo**` renders as the literal characters
 * `**foo**` in Slack, not bold. Same for the rest. We skip italics because
 * `*foo*` (italic in CommonMark) renders as bold in mrkdwn — close enough,
 * and a clean general fix needs more care than the bold case justifies.
 *
 * Fenced code blocks (```...```) and inline code (`...`) are otherwise
 * preserved verbatim so code samples don't get mangled, except for fixes
 * applied only inside those code spans — prose is left untouched
 * (an arrow or a curly quote in a sentence is correct; the same characters
 * inside code are a bug):
 *   1. Unicode arrows -> ASCII (`→` -> `->`, `⇒` -> `=>`, `←` -> `<-`, see
 *      CODE_ARROWS): `→` breaks Slack snippet plugins, and every one of them
 *      breaks the code when a member copy-pastes it.
 *   2. sanitizeCode() (smart quotes, NBSP, zero-width chars -> ASCII) —
 *      the model occasionally emits these in generated code, which then
 *      breaks silently when a customer copy-pastes it. Same fix Discord's
 *      discordifyMarkdown already applies to its fenced blocks; this was
 *      missing on the Slack path after the runtime migration.
 *   3. The language tag after the opening fence (```php) is dropped: Slack
 *      has no syntax highlighting and renders the tag as the first line of
 *      the block, which then gets copied into the user's file.
 *   4. Bare `&`, `<`, `>` become mrkdwn entities. Slack parses `<...>` as
 *      a link or mention even inside a code block, so `<!-- -->` or a URL in
 *      a PHP string would otherwise render wrong; entities the model already
 *      wrote are kept as they are.
 *
 * A fence the model opened on its own line but never closed runs to the end
 * of the reply and is closed, so it renders as code and gets the same fixes.
 *
 * One narrow prose rule: a function call written without backticks
 * (`add_filter( ‘x’ )`, identifier immediately followed by `(`) has curly
 * quotes in its arguments straightened. Slack never curls a bot's quotes
 * (that's the human composer), so these come from the model, and a call
 * shape is code no matter how it's marked. Arrows and other prose stay as is.
 *
 * (An earlier attempt promoted quote-bearing inline code to a fenced block
 * instead of sanitizing in place — reverted, it broke sentence flow.)
 */
export function slackifyMarkdown(text) {
  if (text == null) return text;
  const src = String(text);

  // Split on fenced code blocks; convert only the non-fenced segments.
  const FENCE = /(```[\s\S]*?```)/g;
  const parts = src.split(FENCE);
  const last = parts.length - 1;
  return parts.map((part, i) => {
    if (i % 2 === 1) return sanitizeFence(part); // captured fence
    if (i === last) return convertTail(part);
    return convertOutsideFences(part);
  }).join("");
}

// The last prose segment may hold an opening fence that never closes.
function convertTail(text) {
  const open = text.search(/(?:^|\n)[ \t]*```/);
  if (open < 0) return convertOutsideFences(text);
  const start = text.indexOf("```", open);
  const body = text.slice(start + 3);
  const trimmed = body.trim();
  if (!trimmed || FENCE_LANG_TAGS.has(trimmed.toLowerCase())) return convertOutsideFences(text);
  const closed = "```" + body.replace(/\s+$/, "") + "\n```";
  return convertOutsideFences(text.slice(0, start)) + sanitizeFence(closed);
}

// Unicode arrows a model emits in code, mapped to the ASCII operators they stand for.
const CODE_ARROWS = [
  [/[→⟶➔➜]/g, "->"],
  [/[⇒⟹]/g, "=>"],
  [/[←⟵]/g, "<-"],
  [/[↔⟷]/g, "<->"],
];

function asciiArrows(code) {
  return CODE_ARROWS.reduce((out, [pattern, ascii]) => out.replace(pattern, ascii), code);
}

// Arrow + sanitizeCode() + mrkdwn entities, scoped to the fence body; a bare
// lang tag on the opening line is dropped. Mirrors discordifyMarkdown's
// fence handling in ../discord/helpers.js (Discord keeps the tag: it highlights).
function sanitizeFence(fence) {
  const body = fence.slice(3, -3);
  const nl = body.indexOf("\n");
  const lang = nl > -1 ? body.slice(0, nl) : "";
  const code = nl > -1 ? body.slice(nl + 1) : body;
  const clean = (s) => escapeMrkdwnEntities(asciiArrows(sanitizeCode(s)));
  const tag = lang.trim().toLowerCase();
  // Only a known language tag is dropped; a real one-word first line stays.
  if (tag === "" || FENCE_LANG_TAGS.has(tag)) {
    return "```\n" + clean(code) + "```";
  }
  return "```" + clean(body) + "```";
}

const FENCE_LANG_TAGS = new Set([
  "php", "js", "javascript", "jsx", "ts", "typescript", "tsx", "css", "scss", "less", "html", "xml", "svg",
  "json", "yaml", "yml", "toml", "ini", "sql", "mysql", "bash", "sh", "shell", "zsh", "console", "text", "txt",
  "plain", "plaintext", "diff", "patch", "md", "markdown", "python", "py", "ruby", "rb", "go", "java", "c", "cpp",
  "csharp", "cs", "rust", "swift", "kotlin", "apache", "apacheconf", "nginx", "nginxconf", "htaccess", "http",
  "csv", "env", "dotenv", "twig", "mustache", "handlebars", "vue", "graphql", "regex", "powershell", "ps1",
  "dockerfile", "docker", "makefile", "wp", "wpcli", "mdx", "log",
]);

// `&`, `<`, `>` -> mrkdwn entities, leaving entities already present alone.
function escapeMrkdwnEntities(text) {
  return text
    .replace(/&(?!(?:amp|lt|gt);)/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Slack wraps URLs a member types inside a code block as <url> or <url|label>,
// where the label is what they actually typed (`example.com` arrives as
// <http://example.com|example.com>); hand the model the typed text.
const CODE_LINK_RE = /<(https?:\/\/[^>|]+)(?:\|([^>]*))?>/g;
export function unwrapSlackLinksInCode(text) {
  const src = String(text ?? "");
  if (!src.includes("```") && !src.includes("`")) return src;
  const unwrap = (s) => s.replace(CODE_LINK_RE, (_m, url, label) => (label && label.trim()) || url);
  return src.split(/(```[\s\S]*?```)/g).map((part, i) => {
    if (i % 2 === 1) return unwrap(part);
    return part.replace(/(`[^`\n]+`)/g, unwrap);
  }).join("");
}

function convertOutsideFences(text) {
  // Pull inline code spans out so we don't touch their contents.
  const INLINE_CODE = /(`[^`\n]+`)/g;
  return text.split(INLINE_CODE).map((seg, i) => {
    if (i % 2 === 1) return sanitizeInlineCode(seg);
    return convertSegment(seg);
  }).join("");
}

// seg includes the surrounding backticks, e.g. `code`. Inline code always
// stays inline — no promotion to a fence, that forces a block-level line
// break and shatters the surrounding sentence.
function sanitizeInlineCode(seg) {
  const inner = escapeMrkdwnEntities(asciiArrows(sanitizeCode(seg.slice(1, -1))));
  return "`" + inner + "`";
}

// A call shape in prose (`name(`, `$obj->name(`, `Class::name(`), args with one level of nesting.
const PROSE_CALL = /(?<![\w$]|::|->)((?:[A-Za-z_$][\w$]*(?:::|->))*[A-Za-z_$][\w$]*)\(((?:[^()\n]|\([^()\n]*\))*)\)/g;
// Slack <link|mention> tokens, [label](url) links, and bare URLs are never rewritten.
const PROSE_LINK = /(<[^<>\n]*>|\[[^\]\n]*\]\([^)\n]*\)|https?:\/\/\S+)/g;

function straightenCallQuotes(text) {
  if (!/[‘’“”]/.test(text)) return text;
  const straighten = (args) => args.replace(/[‘’‚′]/g, "'").replace(/[“”„‟″‶]/g, '"');
  return text.split(PROSE_LINK).map((part, i) => (
    i % 2 === 1 ? part : part.replace(PROSE_CALL, (_m, name, args) => `${name}(${straighten(args)})`)
  )).join("");
}

// Strip `#` from context-matched 6-digit numeric IDs so Slack does not render
// `#XXXXXX` as an inline hex color swatch.
const SLACK_ID_KEYWORD = "(?:(?:conversations?|convos?|conv|tickets?|topics?|threads?|cases?|orders?|ids?|freescout|support|number)\\b|no\\.)";
const SLACK_ID_SEP = "(?:[*_~]?[:(][*_~]?[ \\t]*|[*_~]?[ \\t]+(?:\\([ \\t]*)?)[*_~]?";
const SLACK_ID_CONT = "(?:[*_~]?(?:[ \\t]*(?:,[ \\t]*(?:(?:and|or)[ \\t]+)?|\\/[ \\t]*|&[ \\t]+)|[ \\t]+(?:and|or)[ \\t]+)[*_~]?#?\\d+(?!\\w))*";
const SLACK_KEYWORD_HEX_ID_RE = new RegExp(
  `(\\b${SLACK_ID_KEYWORD}${SLACK_ID_SEP})(#?\\d+(?!\\w)${SLACK_ID_CONT})`,
  "gi",
);
const SLACK_LINK_HEX_ID_RE = /(<https?:\/\/[^|<>\s]+\|[*_~]?)#(\d{6})(?=[*_~]?>)/g;

function stripSlackHexIdHashes(text) {
  let out = text.replace(SLACK_KEYWORD_HEX_ID_RE, (_m, prefix, ids) => (
    prefix + ids.replace(/#(\d{6})(?!\w)/g, "$1")
  ));
  out = out.replace(SLACK_LINK_HEX_ID_RE, "$1$2");
  return out;
}

function convertSegment(text) {
  let out = straightenCallQuotes(text);

  // ATX headings — `#`, `##`, `###`... at start of line -> bold line.
  out = out.replace(/^[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm, "*$1*");

  // Bold: process before italics so we don't bite off half of a bold pair.
  out = out.replace(/\*\*([^*\n]+?)\*\*/g, "*$1*");
  out = out.replace(/__([^_\n]+?)__/g, "*$1*");

  // Strikethrough.
  out = out.replace(/~~([^~\n]+?)~~/g, "~$1~");

  // Links: [label](url) -> <url|label>. http/https only — bare references
  // and footnote-style refs left alone.
  out = out.replace(/\[([^\]\n]+?)\]\((https?:\/\/[^\s)]+)\)/g, "<$2|$1>");

  // Strip `#` from context-matched 6-digit IDs after bold/link conversion.
  out = stripSlackHexIdHashes(out);

  return out;
}

export async function lookupUser(client, userId) {
  try {
    const result = await client.users.info({ user: userId });
    const user = result.user || {};
    return {
      id: user.id,
      name: user.real_name || user.name || userId,
      email: user.profile?.email || null,
      isBot: Boolean(user.is_bot),
      timeZone: user.tz || null,
      timeZoneLabel: user.tz_label || null,
      timeZoneOffset: Number.isFinite(user.tz_offset) ? user.tz_offset : null,
    };
  } catch (error) {
    if (error?.data?.error === "missing_scope") {
      return {
        id: userId,
        name: userId,
        email: null,
        isBot: false,
        timeZone: null,
        timeZoneLabel: null,
        timeZoneOffset: null,
      };
    }
    throw error;
  }
}

// Friendly channel-name resolution with a process-lifetime TTL cache. Slack
// events carry channel IDs (C…); conversations.info maps them to names. Names
// rarely change, so cache for an hour and fall back to the ID on any failure.
const channelNameCache = new Map();
const CHANNEL_NAME_TTL_MS = 60 * 60 * 1000;

export async function resolveSlackChannelName(client, channelId, { isDM = false } = {}) {
  if (isDM) return "dm";
  if (!client || !channelId) return channelId || "unknown";
  const cached = channelNameCache.get(channelId);
  if (cached && cached.expires > Date.now()) return cached.name;
  let name = channelId;
  try {
    const info = await client.conversations.info({ channel: channelId });
    name = info?.channel?.name || channelId;
  } catch {
    name = channelId;
  }
  channelNameCache.set(channelId, { name, expires: Date.now() + CHANNEL_NAME_TTL_MS });
  return name;
}

/**
 * Flatten a Slack message into one text body. Bot posts (Alertmanager,
 * webhook integrations) often carry their content in attachments or blocks
 * with an empty top-level text — concatenate everything.
 */
export function flattenMessageText(msg) {
  const parts = [];
  if (msg.text) parts.push(msg.text);
  for (const a of (msg.attachments || [])) {
    if (a.text) parts.push(a.text);
    if (a.pretext) parts.push(a.pretext);
    if (a.fallback) parts.push(a.fallback);
  }
  // One ordered pass, so a table stays where it was posted between sections.
  for (const b of (msg.blocks || [])) {
    if (b.type === "section" && b.text?.text) parts.push(b.text.text);
    for (const f of (b.fields || [])) {
      if (f.text) parts.push(f.text);
    }
    const table = slackTableBlockText(b);
    if (table) parts.push(table);
  }
  return parts.join("\n");
}

// A bare pipe in cell text would open a new column.
function escapeCellPipes(text) {
  return String(text || "").replace(/\|/g, "\\|");
}

function richTextElementText(el) {
  if (!el || typeof el !== "object") return "";
  switch (el.type) {
    case "text": return escapeCellPipes(el.text);
    case "link": return el.text && el.text !== el.url ? `<${el.url}|${escapeCellPipes(el.text)}>` : `<${el.url}>`;
    case "user": return `<@${el.user_id}>`;
    case "channel": return `<#${el.channel_id}>`;
    case "usergroup": return `<!subteam^${el.usergroup_id}>`;
    case "broadcast": return `<!${el.range}>`;
    case "emoji": return `:${el.name}:`;
    case "date": return escapeCellPipes(el.fallback);
    default: return Array.isArray(el.elements) ? el.elements.map(richTextElementText).join("") : escapeCellPipes(el.text);
  }
}

function tableCellText(cell) {
  if (!cell || typeof cell !== "object") return "";
  const text = cell.type === "raw_text" ? escapeCellPipes(cell.text) : richTextElementText(cell);
  // One row per line: a cell's own newlines would break it.
  return text.replace(/\s*\n\s*/g, " ").trim();
}

/**
 * Render one Slack `table` block as pipe-table text, or "" for any other
 * block. A message that is only a table has a generic fallback in `text`
 * ("This message contains interactive elements."), so without this the rows
 * never reach the model.
 */
export function slackTableBlockText(block) {
  if (block?.type !== "table" || !Array.isArray(block.rows) || !block.rows.length) return "";
  const rows = block.rows.map((row) => (Array.isArray(row) ? row : []));
  const width = Math.max(...rows.map((row) => row.length));
  const lines = rows.map((row) => {
    const cells = Array.from({ length: width }, (_, i) => tableCellText(row[i]));
    return `| ${cells.join(" | ")} |`;
  });
  lines.splice(1, 0, `|${" --- |".repeat(width)}`);
  return lines.join("\n");
}

/** Every table block of a message, in order, separated by a blank line. */
export function slackTableBlocksText(blocks) {
  return (blocks || []).map(slackTableBlockText).filter(Boolean).join("\n\n");
}

// Mention id → display name cache; failed lookups expire sooner.
const mentionNameCache = new Map();
const MENTION_NAME_TTL_MS = 60 * 60 * 1000;
const MENTION_NAME_FAILURE_TTL_MS = 5 * 60 * 1000;

async function resolveMentionName(client, userId) {
  const cached = mentionNameCache.get(userId);
  if (cached && cached.expires > Date.now()) return cached.name;
  let name = null;
  try {
    const user = await lookupUser(client, userId);
    if (user?.name && user.name !== userId) name = user.name;
  } catch {
    name = null;
  }
  mentionNameCache.set(userId, { name, expires: Date.now() + (name ? MENTION_NAME_TTL_MS : MENTION_NAME_FAILURE_TTL_MS) });
  return name;
}

const USER_MENTION_RE = /<@([UW][A-Z0-9]+|B[A-Z0-9]+)(?:\|([^>]*))?>/g;
const CHANNEL_MENTION_RE = /<#([CGD][A-Z0-9]+)(?:\|([^>]*))?>/g;
const ANY_USER_MENTION_RE = /<@[^>]*>/g;
const SPECIAL_MENTION_RE = /<!([^>|]+)(?:\|([^>]*))?>/g;
const MAILTO_RE = /<mailto:([^>|]+)(?:\|([^>]*))?>/g;

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Removes mention spans and their adjacent spaces, keeping one space mid-line and none at line edges.
function removeMentionSpans(text, pattern) {
  const re = new RegExp(`[^\\S\\n]*(?:${pattern})([:,](?=\\s|$))?[^\\S\\n]*`, "g");
  return text.replace(re, (match, punct, offset, str) => {
    const before = offset === 0 ? "\n" : str[offset - 1];
    const after = str[offset + match.length] ?? "\n";
    if (before === "\n") return "";
    if (after === "\n") return punct || "";
    return `${punct || ""} `;
  });
}

function toLookupMap(value) {
  if (value instanceof Map) return value;
  return new Map(Object.entries(value || {}));
}

// Drops a lone opening bot mention, renders other bot mentions as `@<botName>` (stripped when no botName),
// and renders other Slack entities as text: `@Name (U123)`, `#chan`, `@here`, `@group`, mailto address.
export function normalizeSlackText(text = "", { botUserId = "", botName = "", users, channels } = {}) {
  const userNames = toLookupMap(users);
  const channelNames = toLookupMap(channels);
  let out = String(text);
  if (botUserId) {
    const self = `<@${escapeRegExp(botUserId)}(?:\\|[^>]*)?>`;
    if (botName) {
      // An opening self-mention in a message that tags no one else is pure addressing: drop it so "@bot !skill" parses.
      const tagsOthers = new RegExp(`<@(?!${escapeRegExp(botUserId)}[|>])`).test(out);
      if (!tagsOthers) out = out.replace(new RegExp(`^\\s*${self}(?:[:,](?=\\s|$))?[^\\S\\n]*`), "");
      // Any other self-mention keeps its place, so "@A what about @bot" differs from "@A @bot thoughts?".
      out = out.replace(new RegExp(self, "g"), () => `@${botName}`);
    } else {
      out = removeMentionSpans(out, self);
    }
  }
  out = out.replace(USER_MENTION_RE, (_m, userId, label) => {
    const known = userNames.get(userId);
    const name = (known && known !== userId ? known : "") || (label || "").replace(/^@/, "");
    return name ? `@${name} (${userId})` : `@${userId}`;
  });
  out = removeMentionSpans(out, ANY_USER_MENTION_RE.source);
  out = out.replace(CHANNEL_MENTION_RE, (_m, channelId, label) => (
    `#${label || channelNames.get(channelId) || channelId}`
  ));
  out = out.replace(SPECIAL_MENTION_RE, (match, command, label) => {
    if (["here", "channel", "everyone"].includes(command)) return `@${command}`;
    if (command.startsWith("subteam^")) return label ? `@${label.replace(/^@/, "")}` : `@${command.slice(8)}`;
    if (label) return label;
    return match;
  });
  out = out.replace(MAILTO_RE, (_m, address, label) => label || address);
  out = stripProviderAttribution(out);
  out = unwrapSlackLinksInCode(out);
  return out.trim();
}

// Looks up names for user and channel ids mentioned in `texts`, for normalizeSlackText.
export async function resolveSlackMentions(client, texts, { botUserId = "", users } = {}) {
  const userNames = new Map(toLookupMap(users));
  const channelNames = new Map();
  if (!client) return { users: userNames, channels: channelNames };
  const userIds = new Set();
  const channelIds = new Set();
  for (const text of [].concat(texts || [])) {
    const str = String(text || "");
    for (const [, userId] of str.matchAll(USER_MENTION_RE)) {
      if (userId !== botUserId && !userId.startsWith("B") && !userNames.has(userId)) userIds.add(userId);
    }
    for (const [, channelId, label] of str.matchAll(CHANNEL_MENTION_RE)) {
      if (!label) channelIds.add(channelId);
    }
  }
  await Promise.all([
    ...[...userIds].map(async (userId) => {
      const name = await resolveMentionName(client, userId);
      if (name) userNames.set(userId, name);
    }),
    ...[...channelIds].map(async (channelId) => {
      const name = await resolveSlackChannelName(client, channelId);
      if (name && name !== channelId) channelNames.set(channelId, name);
    }),
  ]);
  return { users: userNames, channels: channelNames };
}

// normalizeSlackText with mention names resolved through `client`.
export async function normalizeSlackTextWithLookups(client, text = "", { botUserId = "", botName = "", users } = {}) {
  const lookups = await resolveSlackMentions(client, text, { botUserId, users });
  return normalizeSlackText(text, { botUserId, botName, ...lookups });
}

export function extractUploads(output) {
  const uploadPaths = [];
  const cleanOutput = String(output || "")
    .replace(/\[UPLOAD:(\/[^\]]+)\]/g, (_, filePath) => {
      uploadPaths.push(filePath.trim());
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { cleanOutput, uploadPaths };
}

// `allowedRoots` is the deployment's uploads.allowed_roots; leaving it out
// falls back to the filter's default roots, never to "any readable file".
export async function uploadFilesToThread(client, channelId, threadTs, uploadPaths, { rememberOwnPost = null, allowedRoots } = {}) {
  const { valid, missing, placeholders, denied } = screenUploadPaths(uploadPaths, { allowedRoots });
  const remember = (posted) => { if (typeof rememberOwnPost === "function") rememberOwnPost(posted?.ts); };

  for (const { path, reason } of denied) {
    console.warn(`[agents-gateway] slack upload skipped: ${path} (${reason})`);
    remember(await client.chat.postMessage({
      channel: channelId,
      thread_ts: threadTs,
      text: buildUploadSkippedNotice(path, reason),
    }).catch(() => null));
  }

  for (const filePath of missing) {
    remember(await client.chat.postMessage({
      channel: channelId,
      thread_ts: threadTs,
      text: `_Attachment failed: \`${filePath.split("/").pop()}\` was referenced but doesn't exist on disk._`,
    }).catch(() => null));
  }

  if (placeholders.length) {
    console.warn(`[agents-gateway] dropped placeholder upload path(s): ${placeholders.join(", ")}`);
    // A placeholder-only reply would otherwise fail silently — surface one notice.
    if (!valid.length && !missing.length && !denied.length) {
      remember(await client.chat.postMessage({
        channel: channelId,
        thread_ts: threadTs,
        text: PLACEHOLDER_ONLY_NOTICE,
      }).catch(() => null));
    }
  }

  if (!valid.length) return;

  const { opened, changed } = openUploadStreams(valid);
  for (const { path, reason } of changed) {
    console.warn(`[agents-gateway] slack upload skipped: ${path} (${reason})`);
    remember(await client.chat.postMessage({
      channel: channelId,
      thread_ts: threadTs,
      text: buildUploadSkippedNotice(path, reason),
    }).catch(() => null));
  }
  if (!opened.length) return;
  try {
    await client.files.uploadV2({
      channel_id: channelId,
      thread_ts: threadTs,
      file_uploads: opened.map(({ name, stream }) => ({ filename: name, file: stream })),
    });
  } finally {
    closeUploadStreams(opened);
  }
}

/** Marks a fetched history as incomplete: the thread, or its starter, couldn't be read. */
export function markThreadSyncFailed(history = []) {
  Object.defineProperty(history, "threadSyncFailed", { value: true, enumerable: false });
  return history;
}

export async function fetchThreadHistory(client, event, botUserId, { botName = "" } = {}) {
  if (!event?.thread_ts) return [];
  let rootMissing = false;

  try {
    const result = await client.conversations.replies({
      channel: event.channel,
      ts: event.thread_ts,
      latest: event.ts,
      limit: 31,
      inclusive: true,
    });

    let messages = result.messages || [];
    // Slack lists the parent first; none at all means the read came back wrong.
    if (!messages.length) return markThreadSyncFailed([]);
    if (messages[0]?.ts !== event.thread_ts) {
      rootMissing = true;
      try {
        const rootResult = await client.conversations.replies({
          channel: event.channel,
          ts: event.thread_ts,
          limit: 1,
          inclusive: true,
        });
        if (rootResult.messages?.[0]?.ts === event.thread_ts) {
          messages = [rootResult.messages[0], ...messages];
          rootMissing = false;
        }
      } catch {}
    }

    const userIds = [...new Set(messages.map((msg) => msg.user).filter(Boolean).filter((id) => id !== botUserId))];
    const userMap = new Map();
    await Promise.all(userIds.map(async (userId) => {
      try {
        const user = await lookupUser(client, userId);
        userMap.set(userId, user.name);
      } catch {
        userMap.set(userId, userId);
      }
    }));

    const mentionLookups = await resolveSlackMentions(
      client,
      messages.filter((msg) => msg.ts !== event.ts).map((msg) => flattenMessageText(msg) || ""),
      { botUserId, users: new Map([...userMap].filter(([id, name]) => name && name !== id)) },
    );

    const history = messages
      .filter((msg) => msg.ts !== event.ts)
      .map((msg) => {
        // Tracked by object identity, not id, so a file with no id cannot land
        // in both lists.
        const imageSources = (msg.files || []).filter((f) => {
          const m = (f.mimetype || "").toLowerCase();
          if (!(m.startsWith("image/") && !m.includes("svg"))) return false;
          return Boolean(f.url_private_download || f.url_private || f.url);
        });
        const imageFiles = imageSources.map((f) => ({
          id: f.id,
          name: f.name || "image",
          mimetype: (f.mimetype || "").toLowerCase(),
          url: f.url_private_download || f.url_private || f.url,
          size: f.size || 0,
        }));
        // Audio posted earlier in the thread: surface name + url so the model
        // can transcribe it on request via transcribe_audio (the tool auths
        // Slack url_private downloads with the workspace bot token). Not
        // auto-transcribed — model-initiated, same policy as the current turn.
        const audioSources = (msg.files || []).filter((f) => {
          const m = (f.mimetype || "").toLowerCase();
          const ext = (f.name || "").split(".").pop()?.toLowerCase();
          if (!(m.startsWith("audio/") || ["mp3", "wav", "m4a", "ogg", "flac", "aac", "opus"].includes(ext))) return false;
          return Boolean(f.url_private_download || f.url_private || f.url);
        });
        const audioFiles = audioSources.map((f) => ({
          id: f.id,
          name: f.name || "audio",
          mimetype: (f.mimetype || "").toLowerCase(),
          url: f.url_private_download || f.url_private || f.url,
          size: f.size || 0,
        }));
        // Anything not passed as an image or audio gets named, so an image whose
        // URL was stripped is reported rather than dropped.
        const otherSources = (msg.files || [])
          .filter((f) => !imageSources.includes(f) && !audioSources.includes(f));
        // Text files and PDF/DOCX/DOC documents among them get their contents
        // inlined later by attachThreadTextFiles; here they are only referenced.
        const textFiles = otherSources
          .filter((f) => (isThreadTextFile(f, { filetypes: SLACK_TEXT_FILETYPES }) || threadDocumentKind(f)) && Boolean(f.url_private_download || f.url_private || f.url))
          .map((f) => ({
            id: f.id,
            name: f.name || "unnamed",
            mimetype: (f.mimetype || "").toLowerCase(),
            url: f.url_private_download || f.url_private || f.url,
            size: f.size || 0,
          }));
        const otherFiles = otherSources
          .map((f) => `${f.name || "unnamed"} (${f.mimetype || "unknown type"}${f.id ? `, ${f.id}` : ""})`);
        // Flatten attachments/blocks too — Alertmanager (and other bot)
        // posts carry their body there, not in msg.text.
        let content = normalizeSlackText(flattenMessageText(msg) || "", { botUserId, botName, ...mentionLookups });
        if (audioFiles.length) {
          const notes = audioFiles
            .map((f) => `[audio attachment: ${f.name} — transcribe on request with transcribe_audio using url: ${f.url}]`)
            .join("\n");
          content = content ? `${content}\n${notes}` : notes;
        }
        if (otherFiles.length) {
          content = [content, `[Files attached to this message: ${otherFiles.join("; ")}]`].filter(Boolean).join("\n\n");
        }
        return {
          role: msg.user === botUserId ? "assistant" : "user",
          content,
          user_id: msg.user || msg.bot_id || "unknown",
          user_name: msg.user === botUserId
            ? "Assistant"
            : (userMap.get(msg.user) || msg.bot_profile?.name || msg.username || msg.user || "Unknown"),
          ts: msg.ts,
          // Slack ts is epoch seconds; the prompt shows it as a time.
          ...(Number.isFinite(Number(msg.ts)) ? { timestamp: sqliteTimestamp(Number(msg.ts) * 1000) } : {}),
          thread_starter: msg.ts === event.thread_ts,
          imageFiles,
          audioFiles,
          textFiles,
        };
      })
      .filter((msg) => msg.content || msg.imageFiles.length || msg.audioFiles.length);
    return rootMissing ? markThreadSyncFailed(history) : history;
  } catch {
    return markThreadSyncFailed([]);
  }
}

export function storeSlackHistoryMessages({ deployment, workspace, event, history, threadId, channelType, sessionId }) {
  for (const msg of history || []) {
    if (!msg.ts || !msg.content) continue;
    storeMessage({
      dbPath: deployment.history?.db_path,
      sessionId,
      platform: "slack",
      workspace,
      channelId: event.channel,
      channelName: event.channel,
      threadId,
      userId: msg.user_id || "unknown",
      userName: msg.user_name,
      role: msg.role,
      content: msg.content,
      metadata: { fetchedForContext: true },
      platformMessageId: msg.ts,
      timestamp: msg.timestamp || null,
      channelType,
    });
  }
}

export async function addReaction(client, event, name) {
  try {
    await client.reactions.add({
      channel: event.channel,
      timestamp: event.ts,
      name,
    });
  } catch {
    // Best-effort only.
  }
}

export async function removeReaction(client, event, name) {
  try {
    await client.reactions.remove({
      channel: event.channel,
      timestamp: event.ts,
      name,
    });
  } catch {
    // Best-effort only.
  }
}
