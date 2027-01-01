import { extractDocumentText } from "./document-extract.js";

export const MAX_THREAD_TEXT_FILE_BYTES = 64 * 1024;
export const MAX_THREAD_TEXT_TOTAL_BYTES = 128 * 1024;
export const MAX_THREAD_TEXT_FILES = 8;
export const MAX_THREAD_TEXT_DOWNLOAD_BYTES = 5 * 1024 * 1024;
// PDFs, Word documents and Excel workbooks are binary: they are downloaded whole (up to this
// size) and only their extracted text counts against the text budgets.
export const MAX_THREAD_DOCUMENT_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const THREAD_TEXT_DOWNLOAD_TIMEOUT_MS = 30000;

export const TEXT_MIMETYPE_PREFIXES = [
  "text/", "application/json", "application/xml", "application/javascript",
  "application/x-yaml", "application/x-sh",
];
export const TEXT_EXTENSIONS = new Set([
  "md", "txt", "json", "csv", "xml", "yaml", "yml", "toml",
  "js", "ts", "jsx", "tsx", "py", "rb", "php", "sh", "bash",
  "html", "htm", "css", "scss", "less", "sql", "log",
  "ini", "cfg", "conf", "properties",
]);
export const SLACK_TEXT_FILETYPES = new Set(["csv", "tsv", "txt", "text", "markdown", "md", "json", "log", "xml", "yaml", "yml"]);

export function isThreadTextFile(file, {
  extensions = TEXT_EXTENSIONS,
  mimetypePrefixes = TEXT_MIMETYPE_PREFIXES,
  filetypes = SLACK_TEXT_FILETYPES,
} = {}) {
  const mime = (file.mimetype || "").toLowerCase();
  if (mimetypePrefixes.some((prefix) => mime.startsWith(prefix))) return true;
  const ext = (file.name || "").split(".").pop()?.toLowerCase();
  return !!(ext && extensions.has(ext)) || filetypes.has(String(file.filetype || "").toLowerCase());
}

// `magic` is the signature the body must start with; anything else (an HTML
// login or error page served with a 200, a mislabelled file) is not inlined.
const DOCUMENT_KINDS = [
  { kind: "PDF", ext: "pdf", mime: "application/pdf", magic: Buffer.from("%PDF-") },
  { kind: "DOCX", ext: "docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", magic: Buffer.from([0x50, 0x4b, 0x03, 0x04]) },
  { kind: "XLSX", ext: "xlsx", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", magic: Buffer.from([0x50, 0x4b, 0x03, 0x04]) },
  { kind: "DOC", ext: "doc", mime: "application/msword", magic: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), altMagic: Buffer.from([0x50, 0x4b, 0x03, 0x04]) },
];

/**
 * The document kind ("PDF" / "DOCX" / "XLSX" / "DOC") of a thread attachment, or null
 * when it is not a document whose text can be extracted.
 *
 * @param {{ name?: string, mimetype?: string }} file
 * @returns {string|null}
 */
export function threadDocumentKind(file) {
  const mime = (file.mimetype || "").toLowerCase();
  const ext = (file.name || "").split(".").pop()?.toLowerCase();
  return DOCUMENT_KINDS.find((d) => mime === d.mime || ext === d.ext)?.kind || null;
}

/** Largest Slack/Discord-reported size worth downloading for this file. */
export function threadFileDownloadLimit(file) {
  return threadDocumentKind(file) ? MAX_THREAD_DOCUMENT_DOWNLOAD_BYTES : MAX_THREAD_TEXT_DOWNLOAD_BYTES;
}

function looksBinary(buffer) {
  return buffer.subarray(0, 8192).includes(0);
}

export function decodeTextSlice(buffer, maxBytes) {
  const text = buffer.subarray(0, maxBytes).toString("utf8");
  // Drop the replacement character introduced by cutting a UTF-8 sequence.
  return maxBytes < buffer.length ? text.replace(/\uFFFD$/, "") : text;
}

// Stop the stream after the chunk crossing the prefix limit.
export async function readBodyPrefix(res, limit) {
  // No stream means no way to stop early; refuse rather than buffer it all.
  if (!res.body?.getReader) throw new Error("response body is not streamable");
  const reader = res.body.getReader();
  const chunks = [];
  let bytesSeen = 0;
  let complete = true;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    bytesSeen += value.length;
    if (bytesSeen > limit) {
      complete = false;
      await reader.cancel().catch(() => {});
      break;
    }
  }
  const raw = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  return { raw: raw.subarray(0, limit), complete, bytesSeen };
}

export async function loadThreadTextFile(file, {
  maxFileBytes = MAX_THREAD_TEXT_FILE_BYTES,
  headers = {},
  fetchImpl = fetch,
} = {}) {
  if (file.size > threadFileDownloadLimit(file)) return { skipped: "too large to inline" };
  try {
    const res = await fetchImpl(file.url, { headers, signal: AbortSignal.timeout(THREAD_TEXT_DOWNLOAD_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const kind = threadDocumentKind(file);
    if (kind) return await loadThreadDocument(res, file, kind, maxFileBytes);
    // One extra byte distinguishes a complete file from a truncated prefix.
    const { raw, complete, bytesSeen } = await readBodyPrefix(res, maxFileBytes + 1);
    if (looksBinary(raw)) return { skipped: "binary content, not inlined", permanent: true };
    const text = decodeTextSlice(raw, maxFileBytes);
    const totalBytes = complete ? bytesSeen : (file.size >= bytesSeen ? file.size : null);
    return { text, totalBytes, complete: complete && raw.length <= maxFileBytes };
  } catch (err) {
    return { skipped: `download failed: ${err.message}` };
  }
}

// Extract a document's text and cut it to the per-file budget. A format the
// extractor does not know comes back as raw bytes, which looksBinary rejects.
// `permanent: true` marks an outcome that depends only on the file (no text
// layer, encrypted, unreadable), so callers may cache it; download errors and
// timeouts stay uncached and retry on the next turn.
async function loadThreadDocument(res, file, kind, maxFileBytes) {
  const { raw, complete } = await readBodyPrefix(res, MAX_THREAD_DOCUMENT_DOWNLOAD_BYTES);
  if (!complete) return { skipped: "too large to inline" };
  // `altMagic`: a DOCX saved with a .doc name is a ZIP, and is read as DOCX.
  const { magic, altMagic } = DOCUMENT_KINDS.find((d) => d.kind === kind);
  const startsWith = (signature) => Boolean(signature) && raw.subarray(0, signature.length).equals(signature);
  if (!startsWith(magic) && !startsWith(altMagic)) return { skipped: `not a valid ${kind}` };
  // One char past the budget is enough to know the text was cut.
  const { text, error, metadata } = await extractDocumentText({
    buffer: raw, mimeType: file.mimetype || "", filename: file.name || "", maxChars: maxFileBytes + 1,
  });
  if (error) {
    // A missing extractor is a setup problem, not a property of the file.
    return { skipped: `text extraction failed: ${error.trim()}`, permanent: !/not installed/.test(error) };
  }
  if (!text) {
    const reason = kind === "PDF" ? "no extractable text (scanned or image-only PDF?)" : "no extractable text";
    return { skipped: reason, permanent: true };
  }
  const buffer = Buffer.from(text);
  if (looksBinary(buffer)) return { skipped: "binary content, not inlined", permanent: true };
  const shown = decodeTextSlice(buffer, maxFileBytes);
  const truncated = !!metadata?.truncated;
  // When the extractor cut the text, its full size is only known in chars,
  // so no total is reported rather than a wrong one in bytes.
  return {
    kind,
    text: shown,
    totalBytes: truncated ? null : buffer.length,
    complete: !truncated && shown.length === text.length,
  };
}

export async function attachThreadTextFiles(history, {
  loadFile,
  maxFileBytes = MAX_THREAD_TEXT_FILE_BYTES,
  maxTotalBytes = MAX_THREAD_TEXT_TOTAL_BYTES,
  maxFiles = MAX_THREAD_TEXT_FILES,
} = {}) {
  if (!history?.length) return history;
  // Messages newest-first; each message's files stay in post order.
  const refs = [];
  for (let i = history.length - 1; i >= 0; i--) {
    for (const file of (history[i].textFiles || [])) refs.push({ entryIndex: i, file });
  }
  if (!refs.length) return history;

  let remaining = maxTotalBytes;
  let downloads = 0;
  const blocks = new Map();
  for (const { entryIndex, file } of refs) {
    let block;
    if (remaining <= 0) {
      block = `[Attached file: ${file.name} — thread file budget exhausted, content not inlined]`;
    } else if (downloads >= maxFiles) {
      block = `[Attached file: ${file.name} — thread file limit reached, content not inlined]`;
    } else {
      downloads++;
      const result = await loadFile(file, { maxFileBytes });
      if (result.skipped) {
        block = `[Attached file: ${file.name} — ${result.skipped}]`;
      } else {
        let text = result.text;
        const fileBytes = Buffer.byteLength(text);
        if (fileBytes > remaining) text = decodeTextSlice(Buffer.from(text), remaining);
        const shownBytes = Buffer.byteLength(text);
        remaining -= shownBytes;
        let cut = "";
        if (shownBytes < fileBytes || !result.complete) {
          const of = result.totalBytes ? ` of ${result.totalBytes}` : "";
          cut = `\n[... truncated: showing the first ${shownBytes}${of} bytes of ${file.name} ...]`;
        }
        block = `--- Attached ${result.kind || "file"}: ${file.name} ---\n${text}${cut}\n--- End of ${file.name} ---`;
      }
    }
    (blocks.get(entryIndex) || blocks.set(entryIndex, []).get(entryIndex)).push(block);
  }
  for (const [entryIndex, parts] of blocks) {
    const entry = history[entryIndex];
    entry.content = [entry.content, ...parts].filter(Boolean).join("\n\n");
  }
  return history;
}
