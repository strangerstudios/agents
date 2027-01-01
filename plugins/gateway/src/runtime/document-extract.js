/**
 * Document text extraction for attachments and fetched URLs.
 *
 * PDFs are extracted with the system `pdftotext` (poppler-utils) via stdin →
 * stdout, so there is no Node dependency and no native-module ABI to track.
 * DOCX files are read in-process: a small ZIP reader over `zlib` pulls out
 * `word/document.xml` and its paragraphs and tables become plain text. A
 * `.docx` that is not a ZIP (encrypted, or a renamed legacy `.doc`) reports an
 * error instead of falling back.
 * PPTX files use the same ZIP reader for slide text, with a shared XML budget.
 * XLSX workbooks use it too: every sheet becomes a `## name` section of
 * `| a | b |` rows, see xlsx-extract.js.
 * Legacy binary Word files (`.doc`, Word 97-2003) are read in-process too, see
 * legacy-doc-extract.js; a `.doc` that is really a DOCX goes down the DOCX path
 * and any other content reports an error.
 * Everything else falls back to a raw UTF-8 read (handles plain-text blobs
 * mislabeled as documents). Missing `pdftotext` degrades to the same fallback.
 */

import { execFile } from "child_process";
import { promisify } from "util";
import { inflateRaw } from "zlib";
import { extractLegacyDoc, isOleBuffer } from "./legacy-doc-extract.js";
import { extractXlsxText, isXlsxDocument } from "./xlsx-extract.js";

export { isXlsxDocument };

const inflateRawAsync = promisify(inflateRaw);

const PDFTOTEXT_BIN = process.env.PDFTOTEXT_BIN || "pdftotext";
const PDFTOTEXT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_CHARS = 100 * 1024;   // 100 KB of extracted text
const MAX_ZIP_ENTRY_BYTES = 50 * 1024 * 1024;   // inflate cap per entry (zip bombs)
const MAX_DOCX_XML_BYTES = 8 * 1024 * 1024;     // word/document.xml cap before parsing
const DOCX_MIMETYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const LEGACY_DOC_MIMETYPE = "application/msword";

function isPdfBuffer(buffer) {
  return Buffer.isBuffer(buffer) && buffer.subarray(0, 5).toString("utf8") === "%PDF-";
}

function runPdftotext(buffer) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      PDFTOTEXT_BIN,
      ["-q", "-layout", "-enc", "UTF-8", "-", "-"],
      { maxBuffer: 64 * 1024 * 1024, timeout: PDFTOTEXT_TIMEOUT_MS },
      (error, stdout) => {
        if (error) return reject(error);
        resolve(stdout);
      },
    );
    child.stdin.on("error", () => {});
    child.stdin.end(buffer);
  });
}

function isZipBuffer(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50;
}

/**
 * True when a file is a Word document by MIME type or extension.
 *
 * @param {object} args
 * @param {string} [args.mimeType]
 * @param {string} [args.filename]
 * @returns {boolean}
 */
export function isDocxDocument({ mimeType = "", filename = "" } = {}) {
  return mimeType.toLowerCase() === DOCX_MIMETYPE || filename.toLowerCase().endsWith(".docx");
}

/**
 * True when a file is a legacy binary Word document (`.doc`, Word 97-2003) by
 * MIME type or extension.
 *
 * @param {object} args
 * @param {string} [args.mimeType]
 * @param {string} [args.filename]
 * @returns {boolean}
 */
export function isLegacyDocDocument({ mimeType = "", filename = "" } = {}) {
  return mimeType.toLowerCase() === LEGACY_DOC_MIMETYPE || filename.toLowerCase().endsWith(".doc");
}

export function isPptxDocument({ mimeType = "", filename = "" } = {}) {
  return mimeType.toLowerCase() === "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    || filename.toLowerCase().endsWith(".pptx");
}

function zipEntryNames(buffer) {
  const min = Math.max(0, buffer.length - 22 - 0xffff);
  let end = -1;
  for (let i = buffer.length - 22; i >= min; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new Error("not a ZIP archive (no end of central directory)");
  const names = [];
  let offset = buffer.readUInt32LE(end + 16);
  for (let n = 0; n < buffer.readUInt16LE(end + 10); n++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error("corrupt ZIP central directory");
    const length = buffer.readUInt16LE(offset + 28);
    const next = offset + 46 + length + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32);
    if (next > buffer.length) throw new Error("corrupt ZIP central directory");
    names.push(buffer.subarray(offset + 46, offset + 46 + length).toString("utf8"));
    offset = next;
  }
  return names;
}

async function extractPptxText(buffer, maxChars) {
  const slides = zipEntryNames(buffer).filter((name) => /^ppt\/slides\/slide[1-9]\d*\.xml$/.test(name))
    .sort((a, b) => Number(a.match(/slide(\d+)/)[1]) - Number(b.match(/slide(\d+)/)[1]));
  if (!slides.length) throw new Error("not a PowerPoint document (no slide XML)");
  let remaining = MAX_DOCX_XML_BYTES;
  const parts = [];
  let chars = 0;
  for (const name of slides.slice(0, 256)) {
    // inflate rejects a 0 output limit with ERR_OUT_OF_RANGE; report the cap instead.
    if (remaining <= 0) throw new Error(`PowerPoint slide XML is larger than ${formatMb(MAX_DOCX_XML_BYTES)}`);
    const xml = await readZipEntry(buffer, name, { maxBytes: remaining });
    remaining -= xml.length;
    const text = docxXmlToText(xml.toString("utf8").replace(/(<\/?)a:(t|p|br)(?=[\s/>])/g, "$1w:$2"));
    parts.push(text);
    chars += text.length + (parts.length > 1 ? 2 : 0);
    if (chars > maxChars) break;
  }
  if (slides.length > 256 && chars <= maxChars) throw new Error("PowerPoint exceeds the 256-slide extraction cap");
  // Blank slides (image-only decks) must not leave "\n\n" that passes the caller's empty check.
  return parts.filter(Boolean).join("\n\n");
}

/**
 * Read one entry out of a ZIP archive through its central directory.
 * Supports stored and deflated entries, which is all OOXML writers produce.
 *
 * Inflates asynchronously, so a large entry does not block the event loop.
 *
 * @param {Buffer} buffer
 * @param {string} entryName
 * @param {object} [options]
 * @param {number} [options.maxBytes] - refuse an entry larger than this once unpacked
 * @returns {Promise<Buffer|null>} the entry bytes, or null when the archive has no such entry
 */
export async function readZipEntry(buffer, entryName, { maxBytes = MAX_ZIP_ENTRY_BYTES } = {}) {
  const minEocd = Math.max(0, buffer.length - 22 - 0xffff);
  let eocd = -1;
  for (let i = buffer.length - 22; i >= minEocd; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a ZIP archive (no end of central directory)");

  const entries = buffer.readUInt16LE(eocd + 10);
  let p = buffer.readUInt32LE(eocd + 16);
  for (let n = 0; n < entries; n++) {
    if (p + 46 > buffer.length || buffer.readUInt32LE(p) !== 0x02014b50) {
      throw new Error("corrupt ZIP central directory");
    }
    const method = buffer.readUInt16LE(p + 10);
    const compressedSize = buffer.readUInt32LE(p + 20);
    const uncompressedSize = buffer.readUInt32LE(p + 24);
    const nameLen = buffer.readUInt16LE(p + 28);
    const extraLen = buffer.readUInt16LE(p + 30);
    const commentLen = buffer.readUInt16LE(p + 32);
    const localOffset = buffer.readUInt32LE(p + 42);
    const name = buffer.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;
    if (name !== entryName) continue;

    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error("corrupt ZIP local header");
    }
    const start = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
    if (start + compressedSize > buffer.length) throw new Error("corrupt ZIP entry (truncated)");
    const tooLarge = () => new Error(`ZIP entry ${entryName} is larger than ${formatMb(maxBytes)}`);
    if (uncompressedSize > maxBytes) throw tooLarge();
    const data = buffer.subarray(start, start + compressedSize);
    if (method === 0) {
      if (data.length > maxBytes) throw tooLarge();
      return data;
    }
    if (method === 8) {
      try {
        return await inflateRawAsync(data, { maxOutputLength: maxBytes });
      } catch (error) {
        if (error?.code === "ERR_BUFFER_TOO_LARGE") throw tooLarge();
        throw error;
      }
    }
    throw new Error(`unsupported ZIP compression method ${method}`);
  }
  return null;
}

function formatMb(bytes) {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

function decodeXmlEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (match, code) => {
    const lower = code.toLowerCase();
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    if (lower === "amp") return "&";
    if (lower === "quot") return "\"";
    if (lower === "apos") return "'";
    const point = lower.startsWith("#x") ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
    try { return String.fromCodePoint(point); } catch { return match; }
  });
}

/**
 * Turn WordprocessingML body XML into plain text: one line per paragraph,
 * one `| a | b |` line per table row (nested tables flatten into their cell).
 * Only `<w:t>` runs count as text, so deleted tracked changes and field codes
 * stay out. Tab-stop definitions (`<w:tabs>`) are not tabs, and the
 * `<mc:Fallback>` copy of alternate content (text boxes) is skipped so it is
 * not read twice.
 *
 * The scan is linear: each `<` is matched to the next `>` with indexOf, and an
 * unclosed `<` ends the scan.
 *
 * @param {string} xml - contents of word/document.xml
 * @returns {string}
 */
export function docxXmlToText(xml) {
  let out = "";
  const cells = [];   // open table cells, innermost last
  const rows = [];    // open table rows, innermost last
  let inText = false;
  let tabsDepth = 0;      // inside <w:tabs> (tab-stop definitions)
  let fallbackDepth = 0;  // inside <mc:Fallback> (duplicate of mc:Choice)
  const emit = (text) => {
    if (cells.length) cells[cells.length - 1] += text;
    else out += text;
  };

  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    const textEnd = lt < 0 ? xml.length : lt;
    if (textEnd > i && inText && fallbackDepth === 0) emit(decodeXmlEntities(xml.slice(i, textEnd)));
    if (lt < 0) break;
    const gt = xml.indexOf(">", lt + 1);
    if (gt < 0) break;
    i = gt + 1;

    const body = xml.slice(lt + 1, gt);
    const closing = body.startsWith("/");
    const selfClosing = !closing && body.endsWith("/");
    const nameMatch = /^[^\s/>]+/.exec(closing ? body.slice(1) : body);
    if (!nameMatch) continue;
    const tag = nameMatch[0];
    const opening = !closing && !selfClosing;

    if (tag === "mc:Fallback") {
      if (opening) fallbackDepth++;
      else if (closing && fallbackDepth > 0) fallbackDepth--;
      continue;
    }
    if (fallbackDepth > 0) continue;

    if (tag === "w:t") {
      inText = opening;
    } else if (tag === "w:tabs") {
      if (opening) tabsDepth++;
      else if (closing && tabsDepth > 0) tabsDepth--;
    } else if (tag === "w:tab") {
      if (!closing && tabsDepth === 0) emit("\t");
    } else if (tag === "w:br" || tag === "w:cr") {
      if (!closing) emit(cells.length ? " " : "\n");
    } else if (tag === "w:p") {
      if (closing) emit(cells.length ? " " : "\n");
    } else if (tag === "w:tc") {
      if (opening) cells.push("");
      else if (closing && cells.length) rows[rows.length - 1]?.push(cells.pop().replace(/\s+/g, " ").trim());
    } else if (tag === "w:tr") {
      if (opening) rows.push([]);
      else if (closing && rows.length) {
        const row = rows.pop();
        emit(cells.length ? ` ${row.join(" / ")} ` : `| ${row.join(" | ")} |\n`);
      }
    }
  }
  return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

async function extractDocxText(buffer) {
  const xml = await readZipEntry(buffer, "word/document.xml", { maxBytes: MAX_DOCX_XML_BYTES });
  if (!xml) throw new Error("not a Word document (no word/document.xml)");
  return docxXmlToText(xml.toString("utf8"));
}

/**
 * Resolve false only when the pdftotext binary is missing, so boot can warn
 * before the first PDF attachment silently fails.
 *
 * @param {string} [bin]
 * @returns {Promise<boolean>}
 */
export function checkPdftotext(bin = PDFTOTEXT_BIN) {
  return new Promise((resolve) => {
    execFile(bin, ["-v"], { timeout: 5000 }, (error) => resolve(error?.code !== "ENOENT"));
  });
}

/**
 * Extract plain text from a document buffer.
 *
 * @param {object} args
 * @param {Buffer} args.buffer
 * @param {string} [args.mimeType]
 * @param {string} [args.filename]
 * @param {number} [args.maxChars] - truncate extracted text to this length
 * @returns {Promise<{ text: string, metadata: object, error?: string }>}
 */
export async function extractDocumentText({ buffer, mimeType = "", filename = "", maxChars = DEFAULT_MAX_CHARS }) {
  const looksPdf = isPdfBuffer(buffer)
    || mimeType.toLowerCase().includes("pdf")
    || filename.toLowerCase().endsWith(".pdf");

  if (looksPdf && isPdfBuffer(buffer)) {
    try {
      const raw = await runPdftotext(buffer);
      const text = raw.trim();
      const truncated = text.length > maxChars;
      return {
        text: truncated ? text.slice(0, maxChars) : text,
        metadata: { truncated, chars: text.length },
      };
    } catch (error) {
      const reason = error.code === "ENOENT" ? "pdftotext not installed" : error.message;
      return { text: "", metadata: {}, error: reason };
    }
  }

  if (isPptxDocument({ mimeType, filename })) {
    try {
      if (!isZipBuffer(buffer)) throw new Error("not a ZIP-based PowerPoint document");
      const text = await extractPptxText(buffer, maxChars);
      return { text: text.slice(0, maxChars), metadata: { truncated: text.length > maxChars, chars: text.length } };
    } catch (error) {
      return { text: "", metadata: {}, error: error.message };
    }
  }

  if (isXlsxDocument({ mimeType, filename })) {
    if (!isZipBuffer(buffer)) {
      return { text: "", metadata: {}, error: "not a ZIP-based Excel workbook (encrypted or legacy .xls?)" };
    }
    try {
      const { text, truncated, chars, sheets } = await extractXlsxText({ buffer, filename, maxChars }, readZipEntry);
      return {
        text: text.length > maxChars ? text.slice(0, maxChars) : text,
        metadata: { truncated, chars, sheets },
      };
    } catch (error) {
      return { text: "", metadata: {}, error: error.message };
    }
  }

  const isDocx = isDocxDocument({ mimeType, filename });
  const isLegacyDoc = !isDocx && isLegacyDocDocument({ mimeType, filename });
  if (isLegacyDoc && !isOleBuffer(buffer) && !isZipBuffer(buffer)) {
    const rtf = Buffer.isBuffer(buffer) && buffer.subarray(0, 5).toString("latin1") === "{\\rtf";
    return { text: "", metadata: {}, error: rtf ? "RTF content in a .doc file is not supported" : "not a legacy Word document (no OLE header)" };
  }

  if (isDocx || isLegacyDoc) {
    if (isDocx && !isZipBuffer(buffer)) {
      return { text: "", metadata: {}, error: "not a ZIP-based Word document (encrypted or legacy .doc?)" };
    }
    try {
      // A DOCX saved with a .doc name is still a ZIP and is read as DOCX.
      // The legacy reader stops at maxChars itself and says when it did.
      const doc = isZipBuffer(buffer) ? null : extractLegacyDoc(buffer, { maxChars });
      const text = doc ? doc.text : await extractDocxText(buffer);
      const truncated = Boolean(doc?.cut) || text.length > maxChars;
      return {
        text: text.length > maxChars ? text.slice(0, maxChars) : text,
        metadata: { truncated, chars: doc ? doc.chars : text.length },
      };
    } catch (error) {
      return { text: "", metadata: {}, error: error.message };
    }
  }

  const text = buffer.toString("utf8");
  const truncated = text.length > maxChars;
  return {
    text: truncated ? text.slice(0, maxChars) : text,
    metadata: { truncated, chars: text.length },
  };
}
