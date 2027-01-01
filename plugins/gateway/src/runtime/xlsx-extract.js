/**
 * XLSX text extraction.
 *
 * An .xlsx is a ZIP of XML parts. The workbook part lists the sheets, a
 * relationships part says which XML part holds each sheet, an optional shared
 * strings part holds the text cells, and an optional styles part says which
 * numeric cells are dates. Everything is read in-process with the ZIP reader
 * from document-extract.js (passed in as `readEntry`, which keeps the two
 * modules free of an import cycle): no dependency, no native module.
 *
 * Each sheet becomes a `## <name>` section with one `| a | b | c |` line per
 * non-empty row, preceded by a one-line index of the workbook. Formulas are
 * not evaluated: the value cached in the file is used. Legacy `.xls`, ODS and
 * macros are out of scope.
 *
 * The XML scanner is linear: each `<` is matched to the next `>` (quote-aware,
 * with a bounded retry), no search looks past the tag it is for, and no pattern
 * is applied to a whole part. A table line is bounded by the cells of its row,
 * not by how far right they are.
 */

const MAX_META_BYTES = 8 * 1024 * 1024;               // workbook, relationships, styles
const MAX_SHARED_STRINGS_BYTES = 32 * 1024 * 1024;
const MAX_SHEET_BYTES = 32 * 1024 * 1024;             // one worksheet part, once unpacked
const MAX_TOTAL_SHEET_BYTES = 64 * 1024 * 1024;       // all worksheet parts of one workbook
const MAX_SHEETS = 30;
const MAX_COLUMNS = 16384;                            // Excel's own limit (XFD)
const MAX_CELL_CHARS = 32767;                         // Excel's own limit for the text of a cell
const MAX_FORMAT_CODE_CHARS = 255;                    // Excel's own limit for a number format
const TAG_QUOTE_RETRIES = 8;
const MAX_EMPTY_RUN = 20;                             // longer gaps between two cells are summed up

const XLSX_MIMETYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/**
 * True when a file is an Excel workbook by MIME type or extension.
 *
 * @param {object} args
 * @param {string} [args.mimeType]
 * @param {string} [args.filename]
 * @returns {boolean}
 */
export function isXlsxDocument({ mimeType = "", filename = "" } = {}) {
  return mimeType.toLowerCase() === XLSX_MIMETYPE || filename.toLowerCase().endsWith(".xlsx");
}

// ---------------------------------------------------------------------------
// XML scanning

const attrPatterns = new Map();

function attrPattern(name) {
  let pattern = attrPatterns.get(name);
  if (!pattern) {
    pattern = new RegExp(`(?:^|\\s)(?:[\\w.-]+:)?${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
    attrPatterns.set(name, pattern);
  }
  return pattern;
}

/** Value of an attribute (namespace prefix ignored), or null. */
function getAttr(attrs, name) {
  const match = attrPattern(name).exec(attrs);
  return match ? (match[1] ?? match[2]) : null;
}

function decodeEntities(text) {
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

// Excel escapes characters XML cannot carry as _xHHHH_ (a literal "_x005F_" is "_").
function decodeXmlText(text) {
  const decoded = text.indexOf("&") >= 0 ? decodeEntities(text) : text;
  return decoded.indexOf("_x") >= 0
    ? decoded.replace(/_x([0-9a-fA-F]{4})_/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    : decoded;
}

// Not indexOf: it would search past `to`, up to the end of the part when no
// quote follows (Excel writes long runs of tags without attributes).
function oddQuotes(xml, from, to) {
  let odd = false;
  for (let i = from; i < to; i++) if (xml.charCodeAt(i) === 34) odd = !odd;
  return odd;
}

/**
 * Walk a part tag by tag. `onTag(name, attrs, kind)` gets the local name (no
 * namespace prefix) and kind "open" or "close" (a self-closing tag gives both);
 * `onText(text)` gets the raw text between tags. An unclosed `<` ends the scan.
 */
function scanXml(xml, onTag, onText) {
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    const textEnd = lt < 0 ? xml.length : lt;
    if (onText && textEnd > i) onText(xml.slice(i, textEnd));
    if (lt < 0) break;

    // A ">" inside a quoted attribute value (a number format code) is not the
    // end of the tag. The retry is bounded so an unterminated quote stays linear.
    const first = xml.indexOf(">", lt + 1);
    if (first < 0) break;
    let gt = first;
    for (let tries = 0; oddQuotes(xml, lt + 1, gt); tries++) {
      const next = xml.indexOf(">", gt + 1);
      if (tries >= TAG_QUOTE_RETRIES || next < 0) { gt = first; break; }
      gt = next;
    }
    i = gt + 1;

    const body = xml.slice(lt + 1, gt);
    const closing = body.startsWith("/");
    const selfClosing = !closing && body.endsWith("/");
    const nameMatch = /^[^\s/>]+/.exec(closing ? body.slice(1) : body);
    if (!nameMatch) continue;
    const name = nameMatch[0].slice(nameMatch[0].lastIndexOf(":") + 1);
    const attrs = closing ? "" : body.slice(nameMatch[0].length);
    if (closing) onTag(name, "", "close");
    else {
      onTag(name, attrs, "open");
      if (selfClosing) onTag(name, "", "close");
    }
  }
}

// ---------------------------------------------------------------------------
// Workbook parts

/** @returns {{ sheets: Array<{ name: string, rid: string|null, state: string }>, date1904: boolean }} */
export function parseWorkbook(xml) {
  const sheets = [];
  let date1904 = false;
  scanXml(xml, (name, attrs, kind) => {
    if (kind !== "open") return;
    if (name === "sheet") {
      sheets.push({
        name: decodeXmlText(getAttr(attrs, "name") ?? ""),
        rid: getAttr(attrs, "id"),
        state: getAttr(attrs, "state") || "visible",
      });
    } else if (name === "workbookPr") {
      const flag = getAttr(attrs, "date1904");
      date1904 = flag === "1" || flag === "true";
    }
  });
  return { sheets, date1904 };
}

function resolvePartPath(target) {
  const parts = [];
  const full = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
  for (const segment of full.split("/")) {
    if (segment === "..") parts.pop();
    else if (segment && segment !== ".") parts.push(segment);
  }
  return parts.join("/");
}

/** @returns {Map<string, { path: string, type: string }>} relationship id → part */
export function parseRelationships(xml) {
  const rels = new Map();
  scanXml(xml, (name, attrs, kind) => {
    if (kind !== "open" || name !== "Relationship") return;
    const id = getAttr(attrs, "Id");
    const target = getAttr(attrs, "Target");
    if (id && target) rels.set(id, { path: resolvePartPath(decodeXmlText(target)), type: getAttr(attrs, "Type") || "" });
  });
  return rels;
}

/**
 * One table-ready string per shared-string entry, in order. Many cells can point
 * at the same entry, so it is cut and cleaned once, here, and not per cell.
 *
 * @returns {string[]}
 */
export function parseSharedStrings(xml) {
  const strings = [];
  let current = null;
  let inText = false;
  let phonetic = 0;   // <rPh> runs are pronunciation hints, not cell text
  scanXml(xml, (name, _attrs, kind) => {
    const open = kind === "open";
    if (name === "si") {
      if (open) current = "";
      else if (current !== null) { strings.push(cellText(decodeXmlText(current).slice(0, MAX_CELL_CHARS))); current = null; }
    } else if (name === "rPh") {
      phonetic = Math.max(0, phonetic + (open ? 1 : -1));
    } else if (name === "t") {
      inText = open && current !== null && phonetic === 0;
    }
  }, (text) => { if (inText) current += text; });
  return strings;
}

// Built-in number formats that show a date and/or a time.
const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
const BUILTIN_TIME_FORMATS = new Set([18, 19, 20, 21, 45, 46, 47]);

/**
 * What a number format displays: { date, time }, or null for a plain number.
 */
export function classifyNumberFormat(id, customCode) {
  if (customCode === undefined) {
    if (BUILTIN_DATE_FORMATS.has(id)) return { date: true, time: id === 22 };
    if (BUILTIN_TIME_FORMATS.has(id)) return { date: false, time: true };
    return null;
  }
  // No real format is longer.
  if (customCode.length > MAX_FORMAT_CODE_CHARS) return null;
  // Quoted text, [colors]/[locales] and escaped characters are not date codes;
  // [h], [m] and [s] (elapsed time) are.
  const code = customCode
    .replace(/"[^"]*"/g, "")
    .replace(/\[(h+|m+|s+)\]/gi, "$1")
    .replace(/\[[^[\]]*\]/g, "")
    .replace(/\\./g, "")
    .replace(/_./g, "")
    .replace(/\*./g, "");
  const time = /[hs]/i.test(code);
  const date = /[yd]/i.test(code) || (/m/i.test(code) && !time);
  return date || time ? { date, time } : null;
}

/** @returns {Array<{ date: boolean, time: boolean }|null>} per cell-style index (the `s` of a cell) */
export function parseStyles(xml) {
  const custom = new Map();
  const xfFormatIds = [];
  let inCellXfs = false;
  scanXml(xml, (name, attrs, kind) => {
    if (name === "cellXfs") inCellXfs = kind === "open";
    else if (kind !== "open") return;
    else if (name === "numFmt") {
      const id = Number(getAttr(attrs, "numFmtId"));
      if (Number.isInteger(id)) custom.set(id, decodeXmlText(getAttr(attrs, "formatCode") ?? ""));
    } else if (name === "xf" && inCellXfs) {
      xfFormatIds.push(Number(getAttr(attrs, "numFmtId")) || 0);
    }
  });
  // Thousands of cell styles can share one format: classify each format once.
  const kinds = new Map();
  return xfFormatIds.map((id) => {
    if (!kinds.has(id)) kinds.set(id, classifyNumberFormat(id, custom.get(id)));
    return kinds.get(id);
  });
}

// ---------------------------------------------------------------------------
// Cells

function pad(n) {
  return String(n).padStart(2, "0");
}

/**
 * Render an Excel serial number the way its format shows it: an ISO date, an
 * ISO date and time, or a time. Falls back to the raw text for anything that
 * is not a plausible serial.
 */
export function formatSerial(raw, kind, date1904) {
  const serial = Number(raw);
  if (!Number.isFinite(serial) || serial < 0 || serial > 2958465) return raw;
  let wholeDays = Math.floor(serial);
  let seconds = Math.round((serial - wholeDays) * 86400);
  if (seconds === 86400) { wholeDays += 1; seconds = 0; }   // 0.9999999 is midnight, not 24:00
  const hh = Math.floor(seconds / 3600);
  const mm = Math.floor((seconds % 3600) / 60);
  const ss = seconds % 60;
  const clock = `${pad(hh)}:${pad(mm)}${ss ? `:${pad(ss)}` : ""}`;
  if (!kind.date) {
    // Elapsed time past one day counts hours up instead of wrapping.
    const hours = wholeDays * 24 + hh;
    return wholeDays ? `${hours}:${pad(mm)}${ss ? `:${pad(ss)}` : ""}` : clock;
  }
  // The 1900 system counts a 29 Feb 1900 that never existed, so serials from 60 on are one day off.
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : (wholeDays < 60 ? Date.UTC(1899, 11, 31) : Date.UTC(1899, 11, 30));
  const day = new Date(epoch + wholeDays * 86400000);
  const iso = `${day.getUTCFullYear()}-${pad(day.getUTCMonth() + 1)}-${pad(day.getUTCDate())}`;
  return kind.time && seconds ? `${iso} ${clock}` : iso;
}

// Integers are kept exactly as stored (long ids must not round); other numbers
// lose the binary noise past the 15 digits Excel itself shows.
function formatNumber(raw) {
  if (/^-?\d+$/.test(raw)) return raw;
  const n = Number(raw);
  return Number.isFinite(n) ? String(Number(n.toPrecision(15))) : raw;
}

function columnIndex(ref) {
  let col = 0;
  let i = 0;
  for (; i < ref.length; i++) {
    const code = ref.charCodeAt(i) & 0xdf;   // upper-case
    if (code < 65 || code > 90) break;
    col = col * 26 + (code - 64);
  }
  return i === 0 ? -1 : col - 1;
}

// `cells` maps column → text. A long run of empty columns becomes one note, so a
// lone far-right cell costs a few characters instead of thousands of separators.
function renderRow(cells) {
  let line = "|";
  let next = 0;
  for (const col of [...cells.keys()].sort((a, b) => a - b)) {
    const gap = col - next;
    line += gap > MAX_EMPTY_RUN ? ` [... ${gap} empty columns ...] |` : "  |".repeat(gap);
    line += ` ${cells.get(col)} |`;
    next = col + 1;
  }
  return line;
}

// One line of a table: whitespace collapsed, the column separator escaped.
function cellText(text) {
  return text.replace(/\s+/g, " ").trim().replace(/\|/g, "\\|");
}

/**
 * Parse one worksheet part into table lines. Lines are kept up to
 * `retainChars` characters; rows and characters are counted past that, so the
 * caller knows the real size of a sheet it had to cut.
 *
 * @returns {{ lines: string[], rows: number, chars: number }}
 */
export function parseSheet(xml, { sharedStrings = [], styles = [], date1904 = false, retainChars = Infinity } = {}) {
  const lines = [];
  let rows = 0;
  let chars = 0;
  let kept = 0;

  let rowCells = null;
  let cell = null;
  let nextCol = 0;
  let inValue = false;
  let inInline = false;
  let inInlineText = false;
  let phonetic = 0;

  const finishCell = () => {
    const done = cell;
    cell = null;
    if (!done || done.col < 0 || done.col >= MAX_COLUMNS || !rowCells) return;
    let text = "";
    if (done.type === "s") {   // already cleaned by parseSharedStrings()
      const index = done.value.trim();   // an empty value is an empty cell, not string 0
      text = /^\d+$/.test(index) ? sharedStrings[Number(index)] ?? "" : "";
    } else if (done.type === "inlineStr") {
      text = decodeXmlText(done.inline);
    } else if (done.type === "b") {
      text = done.value === "1" ? "TRUE" : done.value === "0" ? "FALSE" : "";
    } else if (done.type === "str" || done.type === "e" || done.type === "d") {
      text = decodeXmlText(done.value);
    } else {
      const raw = decodeXmlText(done.value).trim();
      const kind = raw ? styles[done.style] : null;
      text = !raw ? "" : kind ? formatSerial(raw, kind, date1904) : formatNumber(raw);
    }
    if (done.type !== "s") text = cellText(text);
    if (text) rowCells.set(done.col, text);
    else rowCells.delete(done.col);
  };

  scanXml(xml, (name, attrs, kind) => {
    const open = kind === "open";
    if (name === "row") {
      if (open) { rowCells = new Map(); nextCol = 0; return; }
      if (rowCells?.size) {
        const line = renderRow(rowCells);
        rows++;
        chars += line.length + 1;
        if (kept + line.length + 1 <= retainChars) { lines.push(line); kept += line.length + 1; }
      }
      rowCells = null;
    } else if (name === "c") {
      if (open) {
        const ref = getAttr(attrs, "r");
        const col = ref ? columnIndex(ref) : nextCol;
        nextCol = col + 1;
        cell = { col, type: getAttr(attrs, "t") || "n", style: Number(getAttr(attrs, "s")) || 0, value: "", inline: "" };
      } else finishCell();
    } else if (name === "v") {
      inValue = open && cell !== null;
    } else if (name === "rPh") {
      phonetic = Math.max(0, phonetic + (open ? 1 : -1));
    } else if (name === "is") {
      inInline = open && cell !== null;
    } else if (name === "t") {
      inInlineText = open && inInline && phonetic === 0;
    }
  }, (text) => {
    if (!cell) return;
    if (inValue) cell.value += text;
    else if (inInlineText) cell.inline += text;
  });
  return { lines, rows, chars };
}

// ---------------------------------------------------------------------------
// Workbook

const SHARED_STRINGS_TYPE = /\/sharedStrings$/;
const DEFAULT_SHARED_STRINGS_PATH = "xl/sharedStrings.xml";
const DEFAULT_STYLES_PATH = "xl/styles.xml";

const MAX_UNREAD_NAMES = 20;

const quote = (name) => `"${name.replace(/"/g, "'")}"`;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// Share `budget` characters between sheets of the given sizes: small sheets
// take what they need, the rest is split between the big ones, so one huge
// sheet cannot push the others out of the text.
function shareBudget(sizes, budget) {
  const shares = new Array(sizes.length).fill(0);
  let room = Math.max(0, budget);
  const order = sizes.map((size, i) => i).sort((a, b) => sizes[a] - sizes[b]);
  order.forEach((i, rank) => {
    shares[i] = Math.min(sizes[i], Math.floor(room / (order.length - rank)));
    room -= shares[i];
  });
  return shares;
}

/**
 * Extract the text of a workbook.
 *
 * @param {object} args
 * @param {Buffer} args.buffer
 * @param {string} [args.filename]
 * @param {number} args.maxChars - target size of the text, notes included
 * @param {(buffer: Buffer, entryName: string, options?: object) => Promise<Buffer|null>} readEntry - ZIP entry reader
 * @returns {Promise<{ text: string, truncated: boolean, chars: number, sheets: number }>}
 */
export async function extractXlsxText({ buffer, filename = "", maxChars }, readEntry) {
  const readBytes = (path, maxBytes) => readEntry(buffer, path, { maxBytes });
  const readPart = async (path, maxBytes) => (await readBytes(path, maxBytes))?.toString("utf8") ?? null;

  const workbookXml = await readPart("xl/workbook.xml", MAX_META_BYTES);
  if (!workbookXml) throw new Error("not an Excel workbook (no xl/workbook.xml)");
  const { sheets, date1904 } = parseWorkbook(workbookXml);
  if (!sheets.length) throw new Error("the workbook has no sheets");

  const relsXml = await readPart("xl/_rels/workbook.xml.rels", MAX_META_BYTES);
  const rels = relsXml ? parseRelationships(relsXml) : new Map();
  const sharedPath = [...rels.values()].find((rel) => SHARED_STRINGS_TYPE.test(rel.type))?.path || DEFAULT_SHARED_STRINGS_PATH;
  const stylesPath = [...rels.values()].find((rel) => /\/styles$/.test(rel.type))?.path || DEFAULT_STYLES_PATH;
  const sharedXml = await readPart(sharedPath, MAX_SHARED_STRINGS_BYTES);
  const stylesXml = await readPart(stylesPath, MAX_META_BYTES);
  const sharedStrings = sharedXml ? parseSharedStrings(sharedXml) : [];
  const styles = stylesXml ? parseStyles(stylesXml) : [];

  const read = sheets.slice(0, MAX_SHEETS);
  const parsed = [];
  let totalBytes = 0;
  for (let index = 0; index < read.length; index++) {
    const sheet = read[index];
    // Excel's menus neither set nor undo this state: the author meant the sheet
    // to stay out of reach, so it is named but not read. Ordinary hidden sheets
    // are read.
    if (sheet.state === "veryHidden") {
      parsed.push({ sheet, lines: [], rows: 0, chars: 0, skipped: true });
      continue;
    }
    // Parsing is synchronous: give the event loop a turn between sheets.
    await new Promise((resolve) => setImmediate(resolve));
    try {
      if (totalBytes >= MAX_TOTAL_SHEET_BYTES) throw new Error(`workbook is larger than ${MAX_TOTAL_SHEET_BYTES / (1024 * 1024)} MB once unpacked`);
      const path = (sheet.rid && rels.get(sheet.rid)?.path) || `xl/worksheets/sheet${index + 1}.xml`;
      const part = await readBytes(path, Math.min(MAX_SHEET_BYTES, MAX_TOTAL_SHEET_BYTES - totalBytes));
      if (!part) throw new Error("sheet part missing from the file");
      totalBytes += part.length;
      parsed.push({ sheet, ...parseSheet(part.toString("utf8"), { sharedStrings, styles, date1904, retainChars: maxChars }) });
    } catch (error) {
      parsed.push({ sheet, lines: [], rows: 0, chars: 0, failed: error.message });
    }
  }
  const failure = parsed.find((p) => p.failed);
  if (failure && parsed.every((p) => p.failed || p.skipped)) throw new Error(`could not read any sheet: ${failure.failed}`);

  const unread = sheets.length - read.length;
  const label = (p) => {
    const detail = p.failed ? "unreadable" : p.skipped ? "not read" : plural(p.rows, "row");
    return `${quote(p.sheet.name)} (${detail}${p.sheet.state !== "visible" ? `, ${p.sheet.state}` : ""})`;
  };
  const indexLine = `Workbook${filename ? ` ${quote(filename)}` : ""}: ${plural(sheets.length, "sheet")} — ${parsed.map(label).join(", ")}${unread ? `, and ${plural(unread, "more sheet")} not read` : ""}`;

  // Room for the rows: what is left of maxChars after the index, the headers
  // and a cut note per sheet.
  const scaffold = indexLine.length + parsed.reduce((sum, p) => sum + p.sheet.name.length + 150, 0);
  const shares = shareBudget(parsed.map((p) => p.chars), maxChars - scaffold);

  let truncated = unread > 0;
  let fullChars = indexLine.length;
  const blocks = parsed.map((p, i) => {
    const hidden = p.sheet.state !== "visible" ? ` (${p.sheet.state})` : "";
    const head = `## ${p.sheet.name}${hidden}`;
    if (p.skipped) return null;
    fullChars += head.length + p.chars + 2;
    if (p.failed) { truncated = true; return `${head}\n[sheet could not be read: ${p.failed}]`; }
    if (!p.rows) return `${head}\n(empty)`;
    const shown = [];
    let used = 0;
    for (const line of p.lines) {
      if (used + line.length + 1 > shares[i]) break;
      shown.push(line);
      used += line.length + 1;
    }
    let block = `${head}\n${shown.join("\n")}`;
    if (shown.length < p.rows) {
      truncated = true;
      block += `${shown.length ? "\n" : ""}[... sheet ${quote(p.sheet.name)} cut: showing ${shown.length} of ${p.rows} rows ...]`;
    }
    return block;
  }).filter(Boolean);
  if (unread) blocks.push(`[... ${plural(unread, "more sheet")} not read: ${sheets.slice(MAX_SHEETS, MAX_SHEETS + MAX_UNREAD_NAMES).map((s) => quote(s.name)).join(", ")}${unread > MAX_UNREAD_NAMES ? ", ..." : ""} ...]`);

  return { text: [indexLine, ...blocks].join("\n\n"), truncated, chars: fullChars, sheets: sheets.length };
}
