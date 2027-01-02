/**
 * Pure, zero-JS HTML/SVG snippet sanitizer and sandboxed srcdoc builder
 * (zero Node imports, zero parent-DOM mounting — safe in both browser & tests).
 */

export const INLINE_HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;";

export const INLINE_HTML_MAX_BYTES = 128 * 1024;
export const INLINE_HTML_MIN_HEIGHT = 120;
export const INLINE_HTML_MAX_HEIGHT = 900;
export const INLINE_HTML_DEFAULT_HEIGHT = 300;
export const INLINE_HTML_EXPANDED_HEIGHT = 640;

const INLINE_HTML_FENCE_LANGUAGES = new Set(["html-inline", "html-snippet"]);

/** Container elements stripped completely along with their inner content. */
const STRIP_SUBTREE_TAGS = new Set([
  "script",
  "iframe",
  "object",
  "applet",
  "form",
  "foreignobject",
  "noscript",
  "template",
  "portal",
  "frameset",
  "title",
  "animate",
  "set",
  "animatemotion",
  "animatetransform",
  "handler",
  "listener",
]);

/** Void/singleton dangerous elements stripped as tags (plus any stray closing tag). */
const STRIP_VOID_TAGS = new Set([
  "base",
  "meta",
  "link",
  "embed",
  "frame",
  "param",
]);

/** Document wrapper tags unwrapped so standalone .html files render cleanly inside srcdoc. */
const UNWRAP_TAGS = new Set(["html", "head", "body"]);

/** Attributes always stripped (in addition to all `on*` event attributes). */
const STRIP_ATTRS = new Set([
  "srcdoc",
  "formaction",
  "action",
  "ping",
  "srcset",
  "imagesrcset",
  "dynsrc",
  "lowsrc",
  "background",
  "manifest",
  "codebase",
  "usemap",
  "longdesc",
  "xlink:actuate",
  "xlink:show",
  "http-equiv",
  "target",
]);

const URL_ATTRS = new Set(["src", "href", "xlink:href", "poster", "cite", "data"]);

const SVG_PAINT_URL_ATTRS = new Set([
  "fill",
  "stroke",
  "filter",
  "clip-path",
  "mask",
  "marker-start",
  "marker-mid",
  "marker-end",
]);

const SAFE_FRAGMENT_ID_RE = /^#[A-Za-z_][A-Za-z0-9_.:-]*$/;
const SAFE_ANCHOR_FRAGMENT_RE = /^#[A-Za-z0-9_.:-]+$/;
const SAFE_RASTER_DATA_URI_RE =
  /^data:image\/(png|jpeg|jpg|gif|webp|avif);base64,[A-Za-z0-9+/=]+$/i;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  colon: ":",
  tab: "\t",
  newline: "\n",
  nbsp: " ",
};

/** True when a markdown fenced code block language requests an inline sandboxed HTML snippet. */
export function isInlineHtmlFenceLanguage(language: string | null | undefined): boolean {
  if (!language) return false;
  return INLINE_HTML_FENCE_LANGUAGES.has(language.trim().toLowerCase());
}

/** True when `rawHtml`'s UTF-8 byte length fits within `maxBytes` (default 128 KB). */
export function isWithinInlineHtmlSizeCap(
  rawHtml: string,
  maxBytes = INLINE_HTML_MAX_BYTES,
): boolean {
  return new TextEncoder().encode(rawHtml).length <= maxBytes;
}

/** Clamp an inline HTML preview height into [120, 900] px. */
export function clampInlineHtmlHeight(height: number | null | undefined): number {
  if (typeof height !== "number" || !Number.isFinite(height)) return INLINE_HTML_DEFAULT_HEIGHT;
  return Math.max(INLINE_HTML_MIN_HEIGHT, Math.min(INLINE_HTML_MAX_HEIGHT, Math.round(height)));
}

/** Parse optional fence meta hints (e.g. `height=360` or `title="Architecture"`). */
export function parseInlineHtmlMeta(meta: string | null | undefined): { height?: number; title?: string } {
  if (!meta) return {};
  const out: { height?: number; title?: string } = {};
  const heightMatch = /\b(?:height|h)\s*=\s*["']?(\d{2,4})(?:px)?["']?/i.exec(meta);
  if (heightMatch) {
    const parsed = Number.parseInt(heightMatch[1], 10);
    if (Number.isFinite(parsed)) out.height = clampInlineHtmlHeight(parsed);
  }
  const titleMatch = /\btitle\s*=\s*(?:"([^"]{1,120})"|'([^']{1,120})'|([^\s"']{1,80}))/i.exec(meta);
  const rawTitle = titleMatch?.[1] ?? titleMatch?.[2] ?? titleMatch?.[3];
  if (rawTitle && rawTitle.trim()) out.title = rawTitle.trim();
  return out;
}

function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(?:#x([0-9a-fA-F]{1,6});?|#(\d{1,7});?|([a-zA-Z]{2,12});?)/g,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex) {
        const cp = Number.parseInt(hex, 16);
        if (cp === 0 || cp > 0x10ffff) return "";
        try {
          return String.fromCodePoint(cp);
        } catch {
          return "";
        }
      }
      if (dec) {
        const cp = Number.parseInt(dec, 10);
        if (cp === 0 || cp > 0x10ffff) return "";
        try {
          return String.fromCodePoint(cp);
        } catch {
          return "";
        }
      }
      if (named) {
        const mapped = NAMED_ENTITIES[named.toLowerCase()];
        if (mapped !== undefined) return mapped;
      }
      return match;
    },
  );
}

function escapeHtmlText(value: string): string {
  return value.replace(/</g, "&lt;");
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeTitle(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Decode CSS backslash escapes so obfuscated `@\69mport` or `\75rl(...)` cannot bypass checks. */
function decodeCssEscapes(css: string): string {
  return css
    .replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?/g, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      if (cp === 0 || cp > 0x10ffff) return "";
      try {
        return String.fromCodePoint(cp);
      } catch {
        return "";
      }
    })
    .replace(/\\([^\r\n\f0-9a-fA-F])/g, "$1");
}

function sanitizeUrlValue(
  rawValue: string,
  opts: { allowFragment: boolean; allowRasterDataUri: boolean; strictFragment?: boolean },
): string | null {
  const decoded = decodeHtmlEntities(rawValue);
  // Strip ASCII whitespace and control characters before inspecting scheme or base64 payload.
  const compact = decoded.replace(/[\u0000-\u0020\u007f]+/g, "");
  if (!compact) return null;

  if (opts.allowFragment) {
    const fragmentRe = opts.strictFragment ? SAFE_FRAGMENT_ID_RE : SAFE_ANCHOR_FRAGMENT_RE;
    if (fragmentRe.test(compact)) return compact;
  }

  if (opts.allowRasterDataUri && SAFE_RASTER_DATA_URI_RE.test(compact)) {
    return compact;
  }

  return null;
}

/** Strip balanced `expression(...)` calls (case-insensitive) from CSS. */
function stripCssExpressions(css: string): string {
  let out = css;
  let guard = 0;
  while (guard < 16) {
    guard += 1;
    const match = /\bexpression\s*\(/i.exec(out);
    if (!match) break;
    const start = match.index;
    let i = start + match[0].length;
    let depth = 1;
    while (i < out.length && depth > 0) {
      if (out[i] === "(") depth += 1;
      else if (out[i] === ")") depth -= 1;
      i += 1;
    }
    out = out.slice(0, start) + "none" + out.slice(i);
  }
  return out;
}

/** Sanitize `url(...)` / `src(...)` tokens inside CSS, allowing only `#id` and raster `data:image/*;base64`. */
function sanitizeCssUrls(css: string): string {
  let out = "";
  let pos = 0;
  const fnRe = /\b(?:url|src)\s*\(/gi;
  let match: RegExpExecArray | null;
  while ((match = fnRe.exec(css)) !== null) {
    const start = match.index;
    out += css.slice(pos, start);
    let i = start + match[0].length;
    let quote: string | null = null;
    while (i < css.length) {
      const ch = css[i];
      if (quote) {
        if (ch === quote) quote = null;
        i += 1;
      } else if (ch === "\"" || ch === "'") {
        quote = ch;
        i += 1;
      } else if (ch === ")") {
        break;
      } else {
        i += 1;
      }
    }
    const innerRaw = css.slice(start + match[0].length, i).trim();
    const unquoted =
      (innerRaw.startsWith("\"") && innerRaw.endsWith("\"")) ||
      (innerRaw.startsWith("'") && innerRaw.endsWith("'"))
        ? innerRaw.slice(1, -1).trim()
        : innerRaw;

    const safe = sanitizeUrlValue(unquoted, {
      allowFragment: true,
      allowRasterDataUri: true,
      strictFragment: true,
    });
    if (safe) {
      out += safe.startsWith("#") ? `url(${safe})` : `url("${safe}")`;
    } else {
      out += "none";
    }
    pos = i < css.length && css[i] === ")" ? i + 1 : i;
    fnRe.lastIndex = pos;
  }
  out += css.slice(pos);
  return out;
}

/**
 * Sanitize `<style>` block or inline `style="..."` CSS: removes comments, decodes
 * escapes, strips `@import`, `expression(...)`, `-moz-binding`, `behavior:`,
 * external / non-raster `url(...)` fetches, any embedded HTML/XML tags (such as
 * `<style>` inside `<svg>`/`<math>` foreign content), and escapes every remaining
 * `<` as `\3c ` as the final step so neither tags nor `</style>` can survive or recompose.
 */
export function sanitizeInlineCss(rawCss: string): string {
  if (!rawCss) return "";
  // Strip comments (including unclosed trailing comment) before escape decoding.
  let css = rawCss.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, " ");
  css = decodeCssEscapes(css);
  // Strip CDATA wrappers before other checks.
  css = css.replace(/<!\[CDATA\[[\s\S]*?(?:\]\]>|$)/gi, " ");
  // Strip @import rules (quoted, url(), or bare) and @charset rules.
  css = css.replace(/@import\b[^;{}]*(?:;|\r?\n|$)/gi, " ");
  css = css.replace(/@charset\b[^;{}]*(?:;|\r?\n|$)/gi, " ");
  // Strip legacy script-capable CSS properties.
  css = css.replace(/-moz-binding\s*:[^;{}]*;?/gi, "");
  css = css.replace(/\bbehavior\s*:[^;{}]*;?/gi, "");
  css = css.replace(/-o-link\s*:[^;{}]*;?/gi, "");
  // Strip IE expression(...) calls.
  css = stripCssExpressions(css);
  // Allow only internal #id and raster base64 data:image/* inside url(...).
  css = sanitizeCssUrls(css);
  // Neutralize image-set(...) referencing remote URLs if any bare strings remain.
  css = css.replace(/\bimage-set\s*\([^)]*(?:https?:|\/\/|javascript:|vbscript:|data:text\/html|data:image\/svg)[^)]*\)/gi, "none");
  // After all removals (preventing recomposed `</style` or foreign-content tags inside <svg>/<math>),
  // strip embedded HTML/XML tags and `</style` fragments, then escape any remaining `<`.
  css = css.replace(/<\s*\/\s*style\b[^>]*>?/gi, " ");
  css = css.replace(/<\/?[A-Za-z!?](?:"[^"]*"|'[^']*'|[^>"'])*(?:>|$)/g, " ");
  css = css.replace(/</g, "\\3c ");
  return css.trim();
}

type ParsedAttr = {
  name: string;
  value: string | null;
};

function parseTagAttributes(raw: string): { attrs: ParsedAttr[]; selfClosing: boolean } {
  const attrs: ParsedAttr[] = [];
  let i = 0;
  let selfClosing = false;

  while (i < raw.length) {
    // Skip whitespace and stray slashes between attributes (`<img/onerror=1>`).
    while (i < raw.length && /[\s/]/.test(raw[i])) {
      if (raw[i] === "/" && i === raw.length - 1) selfClosing = true;
      i += 1;
    }
    if (i >= raw.length) break;

    const nameStart = i;
    while (i < raw.length && !/[\s=/>"']/.test(raw[i])) i += 1;
    const name = raw.slice(nameStart, i);
    if (!name) {
      i += 1;
      continue;
    }

    while (i < raw.length && /\s/.test(raw[i])) i += 1;
    if (i < raw.length && raw[i] === "=") {
      i += 1;
      while (i < raw.length && /\s/.test(raw[i])) i += 1;
      let value = "";
      if (i < raw.length && (raw[i] === "\"" || raw[i] === "'")) {
        const quote = raw[i];
        i += 1;
        const valStart = i;
        while (i < raw.length && raw[i] !== quote) i += 1;
        value = raw.slice(valStart, i);
        if (i < raw.length && raw[i] === quote) i += 1;
      } else {
        const valStart = i;
        while (i < raw.length && !/\s/.test(raw[i])) {
          if (raw[i] === "/" && i === raw.length - 1) break;
          i += 1;
        }
        value = raw.slice(valStart, i);
      }
      attrs.push({ name, value });
    } else {
      attrs.push({ name, value: null });
    }
  }

  return { attrs, selfClosing };
}

function sanitizeTagAttributes(lowerTag: string, attrs: ParsedAttr[]): string {
  const rendered: string[] = [];
  for (const attr of attrs) {
    const rawName = attr.name.trim();
    if (!rawName || !/^[A-Za-z_:][A-Za-z0-9_.:-]*$/.test(rawName)) continue;
    const lowerName = rawName.toLowerCase();

    // Strip every `on*` event handler attribute (HTML + SVG).
    if (lowerName.startsWith("on")) continue;
    if (STRIP_ATTRS.has(lowerName)) continue;

    if (lowerName === "style") {
      if (attr.value === null) continue;
      const cleanCss = sanitizeInlineCss(decodeHtmlEntities(attr.value));
      if (cleanCss) rendered.push(`style="${escapeHtmlAttr(cleanCss)}"`);
      continue;
    }

    if (URL_ATTRS.has(lowerName)) {
      if (attr.value === null) continue;
      if (lowerTag === "use") {
        // Disallow any external or data: ref on <use>; allow only internal #id.
        const safe = sanitizeUrlValue(attr.value, {
          allowFragment: true,
          allowRasterDataUri: false,
          strictFragment: true,
        });
        if (safe) rendered.push(`${rawName}="${escapeHtmlAttr(safe)}"`);
        continue;
      }
      if (lowerTag === "a" && (lowerName === "href" || lowerName === "xlink:href")) {
        const safe = sanitizeUrlValue(attr.value, {
          allowFragment: true,
          allowRasterDataUri: false,
        });
        if (safe) rendered.push(`${rawName}="${escapeHtmlAttr(safe)}"`);
        continue;
      }
      const safe = sanitizeUrlValue(attr.value, {
        allowFragment: lowerName === "href" || lowerName === "xlink:href",
        allowRasterDataUri: lowerName === "src" || lowerName === "poster" || lowerTag === "image",
      });
      if (safe) rendered.push(`${rawName}="${escapeHtmlAttr(safe)}"`);
      continue;
    }

    if (SVG_PAINT_URL_ATTRS.has(lowerName) && attr.value !== null) {
      const decoded = decodeHtmlEntities(attr.value);
      if (/\b(?:url|expression)\s*\(/i.test(decoded)) {
        const cleanVal = sanitizeInlineCss(decoded);
        if (cleanVal) rendered.push(`${rawName}="${escapeHtmlAttr(cleanVal)}"`);
        continue;
      }
      rendered.push(`${rawName}="${escapeHtmlAttr(decoded)}"`);
      continue;
    }

    if (attr.value === null) {
      rendered.push(rawName);
    } else {
      const decoded = decodeHtmlEntities(attr.value);
      rendered.push(`${rawName}="${escapeHtmlAttr(decoded)}"`);
    }
  }
  return rendered.length ? ` ${rendered.join(" ")}` : "";
}

/** Find the closing `>` of an HTML tag starting after `<`, respecting quoted attribute values. */
function findTagClose(html: string, startAfterLt: number): number {
  let quote: string | null = null;
  for (let i = startAfterLt; i < html.length; i++) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === "\"" || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    } else if (ch === "<") {
      // Unclosed tag before another `<`: treat the earlier `<` as literal text.
      return -1;
    }
  }
  return -1;
}

/** Find the matching closing tag index (start of `</tag>`) in rawtext mode (`<script>`, `<style>`). */
function findRawTextClose(html: string, from: number, lowerTag: string): { start: number; end: number } | null {
  const re = new RegExp(`<\\s*\\/\\s*${lowerTag}\\b[^>]*>`, "gi");
  re.lastIndex = from;
  const match = re.exec(html);
  if (!match) return null;
  return { start: match.index, end: match.index + match[0].length };
}

function sanitizePass(rawHtml: string): string {
  const out: string[] = [];
  let i = 0;
  let skipTag: string | null = null;
  let skipDepth = 0;

  while (i < rawHtml.length) {
    const lt = rawHtml.indexOf("<", i);
    if (lt === -1) {
      if (!skipTag) out.push(escapeHtmlText(rawHtml.slice(i)));
      break;
    }

    if (lt > i && !skipTag) {
      out.push(escapeHtmlText(rawHtml.slice(i, lt)));
    }

    // HTML comment `<!-- ... -->`
    if (rawHtml.startsWith("<!--", lt)) {
      const end = rawHtml.indexOf("-->", lt + 4);
      i = end === -1 ? rawHtml.length : end + 3;
      continue;
    }

    // CDATA `<![CDATA[ ... ]]>`
    if (rawHtml.slice(lt, lt + 9).toUpperCase() === "<![CDATA[") {
      const end = rawHtml.indexOf("]]>", lt + 9);
      i = end === -1 ? rawHtml.length : end + 3;
      continue;
    }

    // Doctype / declaration `<! ... >` or XML PI `<? ... ?>`
    if (rawHtml[lt + 1] === "!" || rawHtml[lt + 1] === "?") {
      const end = rawHtml.indexOf(">", lt + 2);
      i = end === -1 ? rawHtml.length : end + 1;
      continue;
    }

    const closeIdx = findTagClose(rawHtml, lt + 1);
    if (closeIdx === -1) {
      // Malformed `<` without closing `>`: emit escaped `<` if not inside a skipped subtree.
      if (!skipTag) out.push("&lt;");
      i = lt + 1;
      continue;
    }

    const inside = rawHtml.slice(lt + 1, closeIdx);
    const trimmed = inside.trim();
    const isClosing = trimmed.startsWith("/");
    const nameSlice = isClosing ? trimmed.slice(1).trimStart() : trimmed;
    const nameMatch = /^([A-Za-z][A-Za-z0-9:-]*)/.exec(nameSlice);

    if (!nameMatch) {
      if (!skipTag) out.push("&lt;");
      i = lt + 1;
      continue;
    }

    const tagName = nameMatch[1];
    const lowerTag = tagName.toLowerCase();
    const attrSlice = isClosing ? "" : nameSlice.slice(tagName.length);

    if (skipTag) {
      if (lowerTag === skipTag) {
        if (isClosing) {
          skipDepth -= 1;
          if (skipDepth <= 0) {
            skipTag = null;
            skipDepth = 0;
          }
        } else {
          const { selfClosing } = parseTagAttributes(attrSlice);
          if (!selfClosing) skipDepth += 1;
        }
      }
      i = closeIdx + 1;
      continue;
    }

    // Unwrap document-level wrappers (`<html>`, `<head>`, `<body>`).
    if (UNWRAP_TAGS.has(lowerTag)) {
      i = closeIdx + 1;
      continue;
    }

    // Strip void dangerous tags (`<base>`, `<meta>`, `<link>`, `<embed>`, `<frame>`).
    if (STRIP_VOID_TAGS.has(lowerTag)) {
      i = closeIdx + 1;
      continue;
    }

    // Strip dangerous container tags along with their entire subtree.
    if (STRIP_SUBTREE_TAGS.has(lowerTag)) {
      if (isClosing) {
        i = closeIdx + 1;
        continue;
      }
      const { selfClosing } = parseTagAttributes(attrSlice);
      if (selfClosing) {
        i = closeIdx + 1;
        continue;
      }
      if (lowerTag === "script") {
        // HTML5 rawtext rule: script runs until the first `</script>`.
        const rawClose = findRawTextClose(rawHtml, closeIdx + 1, "script");
        i = rawClose ? rawClose.end : rawHtml.length;
        continue;
      }
      skipTag = lowerTag;
      skipDepth = 1;
      i = closeIdx + 1;
      continue;
    }

    // Sanitize `<style>` blocks in rawtext mode.
    if (lowerTag === "style") {
      if (isClosing) {
        i = closeIdx + 1;
        continue;
      }
      const { selfClosing } = parseTagAttributes(attrSlice);
      if (selfClosing) {
        i = closeIdx + 1;
        continue;
      }
      const rawClose = findRawTextClose(rawHtml, closeIdx + 1, "style");
      const rawCss = rawClose ? rawHtml.slice(closeIdx + 1, rawClose.start) : rawHtml.slice(closeIdx + 1);
      const cleanCss = sanitizeInlineCss(rawCss);
      if (cleanCss) {
        out.push(`<style>${cleanCss}</style>`);
      }
      i = rawClose ? rawClose.end : rawHtml.length;
      continue;
    }

    if (isClosing) {
      out.push(`</${tagName}>`);
      i = closeIdx + 1;
      continue;
    }

    const { attrs, selfClosing } = parseTagAttributes(attrSlice);
    const cleanAttrs = sanitizeTagAttributes(lowerTag, attrs);
    out.push(selfClosing ? `<${tagName}${cleanAttrs} />` : `<${tagName}${cleanAttrs}>`);
    i = closeIdx + 1;
  }

  return out.join("");
}

/**
 * Defense-in-depth zero-JS HTML/SVG sanitizer. Strips executable/embedding tags,
 * all `on*` handlers, unsafe URL schemes, external fetches, and dangerous CSS
 * while preserving clean layout HTML, `<style>` blocks, and vector `<svg>` diagrams.
 */
export function sanitizeInlineHtmlSnippet(rawHtml: string): string {
  if (!rawHtml || typeof rawHtml !== "string") return "";
  const pass1 = sanitizePass(rawHtml);
  const pass2 = sanitizePass(pass1);
  return pass2.trim();
}

/**
 * Wrap sanitized HTML/SVG in a full HTML5 document with strict zero-JS CSP
 * (`default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;`)
 * and theme-aware light/dark base styles matching Stranger Agents.
 */
export function buildSandboxedInlineHtmlDoc(
  sanitizedHtml: string,
  opts: { dark: boolean; title?: string },
): string {
  const safeBody = sanitizeInlineHtmlSnippet(sanitizedHtml);
  const title = escapeTitle((opts.title || "HTML Snippet").trim() || "HTML Snippet");
  const palette = opts.dark
    ? {
        scheme: "dark",
        bg: "#18130F",
        panel: "#211B16",
        elevated: "#261F1A",
        border: "#3A3028",
        text: "#F0EBE3",
        secondary: "#B5ADA3",
        muted: "#9E958C",
        accent: "#F0C06E",
        accentBg: "#2A2118",
      }
    : {
        scheme: "light",
        bg: "#FFFFFF",
        panel: "#FFFFFF",
        elevated: "#F2EFEB",
        border: "#DDD8D1",
        text: "#2C2520",
        secondary: "#5C534A",
        muted: "#635B53",
        accent: "#96693F",
        accentBg: "#F5EDE4",
      };

  const baseCss = `
:root {
  color-scheme: ${palette.scheme};
  --bg: ${palette.bg};
  --surface: ${palette.panel};
  --elevated: ${palette.elevated};
  --border: ${palette.border};
  --text: ${palette.text};
  --text-secondary: ${palette.secondary};
  --muted: ${palette.muted};
  --accent: ${palette.accent};
  --accent-bg: ${palette.accentBg};
  --fg-panel: ${palette.panel};
  --fg-elevated: ${palette.elevated};
  --fg-elevated-border: ${palette.border};
  --fg-text: ${palette.text};
  --fg-text-secondary: ${palette.secondary};
  --fg-text-muted: ${palette.muted};
  --fg-accent: ${palette.accent};
}
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
body { padding: 14px; overflow-wrap: anywhere; }
h1, h2, h3, h4 { margin: 0 0 0.5rem; color: var(--text); line-height: 1.3; }
p { margin: 0 0 0.75rem; color: var(--text-secondary); }
p:last-child { margin-bottom: 0; }
a { color: var(--accent); text-decoration: underline; }
code, pre {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12.5px;
}
code {
  background: var(--elevated);
  padding: 1px 5px;
  border-radius: 4px;
}
pre {
  background: var(--elevated);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  overflow-x: auto;
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
th, td {
  border: 1px solid var(--border);
  padding: 6px 10px;
  text-align: left;
}
th { background: var(--elevated); color: var(--text); font-weight: 600; }
td { color: var(--text-secondary); }
svg, img { max-width: 100%; height: auto; }
`.trim();

  return [
    "<!DOCTYPE html>",
    `<html lang="en" data-theme="${palette.scheme}">`,
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<meta http-equiv="Content-Security-Policy" content="${INLINE_HTML_CSP}">`,
    `<title>${title}</title>`,
    `<style>${baseCss}</style>`,
    "</head>",
    "<body>",
    safeBody,
    "</body>",
    "</html>",
  ].join("\n");
}
