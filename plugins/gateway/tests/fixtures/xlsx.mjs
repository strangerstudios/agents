import { buildZip } from "./docx.mjs";

export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL_NS = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/** `<worksheet>` around the given `<row>` elements. */
export function sheetXml(rowsXml) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet ${NS}><sheetData>${rowsXml}</sheetData></worksheet>`;
}

export const row = (r, ...cells) => `<row r="${r}">${cells.join("")}</row>`;
/** Shared-string cell. */
export const s = (ref, index) => `<c r="${ref}" t="s"><v>${index}</v></c>`;
/** Numeric cell, optionally with a style index. */
export const n = (ref, value, style) => `<c r="${ref}"${style !== undefined ? ` s="${style}"` : ""}><v>${value}</v></c>`;
export const inline = (ref, text) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;

/** A styles part whose cell styles point at the given number formats (index = style id). */
export function stylesXml(formatIds, customFormats = {}) {
  const fmts = Object.entries(customFormats)
    .map(([id, code]) => `<numFmt numFmtId="${id}" formatCode="${code}"/>`).join("");
  const xfs = formatIds.map((id) => `<xf numFmtId="${id}" fontId="0" fillId="0" borderId="0"/>`).join("");
  return `<?xml version="1.0"?><styleSheet ${NS}>${fmts ? `<numFmts count="${Object.keys(customFormats).length}">${fmts}</numFmts>` : ""}`
    + `<cellStyleXfs count="1"><xf numFmtId="14"/></cellStyleXfs><cellXfs count="${formatIds.length}">${xfs}</cellXfs></styleSheet>`;
}

/** `<si>` entries; an array entry is a rich-text string made of runs. */
export function sharedStringsXml(strings) {
  const items = strings.map((str) => (Array.isArray(str)
    ? `<si>${str.map((run) => `<r><rPr><b/></rPr><t xml:space="preserve">${run}</t></r>`).join("")}<rPh sb="0" eb="1"><t>PHONETIC</t></rPh></si>`
    : `<si><t xml:space="preserve">${str}</t></si>`)).join("");
  return `<?xml version="1.0"?><sst ${NS} count="${strings.length}" uniqueCount="${strings.length}">${items}</sst>`;
}

/**
 * Build a workbook.
 *
 * @param {object} options
 * @param {Array<{ name: string, xml: string, state?: string, path?: string, missing?: boolean }>} options.sheets
 * @param {string[]|null} [options.strings] - shared strings (null: no sharedStrings part)
 * @param {string|null} [options.styles]
 * @param {boolean} [options.date1904]
 * @param {boolean} [options.rels] - false: no relationships part (readers fall back to sheetN.xml)
 * @param {boolean} [options.absoluteTargets] - write `/xl/worksheets/...` targets
 * @param {object} [options.extra] - more raw parts
 */
export function buildXlsx({ sheets, strings = null, styles = null, date1904 = false, rels = true, absoluteTargets = false, extra = {}, method } = {}) {
  const parts = {
    "[Content_Types].xml": '<?xml version="1.0"?><Types/>',
    "xl/workbook.xml": `<?xml version="1.0"?><workbook ${NS}>${date1904 ? '<workbookPr date1904="1"/>' : ""}<sheets>`
      + sheets.map((sheet, i) => `<sheet name="${sheet.name}" sheetId="${i + 1}"${sheet.state ? ` state="${sheet.state}"` : ""} r:id="rId${i + 1}"/>`).join("")
      + "</sheets></workbook>",
  };
  const relEntries = sheets.map((sheet, i) => {
    const path = sheet.path || `worksheets/sheet${i + 1}.xml`;
    return `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="${absoluteTargets ? `/xl/${path}` : path}"/>`;
  });
  sheets.forEach((sheet, i) => { if (!sheet.missing) parts[`xl/${sheet.path || `worksheets/sheet${i + 1}.xml`}`] = sheet.xml; });
  if (strings) {
    parts["xl/sharedStrings.xml"] = sharedStringsXml(strings);
    relEntries.push(`<Relationship Id="rIdS" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/>`);
  }
  if (styles) {
    parts["xl/styles.xml"] = styles;
    relEntries.push(`<Relationship Id="rIdT" Type="${REL}/styles" Target="styles.xml"/>`);
  }
  if (rels) parts["xl/_rels/workbook.xml.rels"] = `<?xml version="1.0"?><Relationships ${REL_NS}>${relEntries.join("")}</Relationships>`;
  return buildZip({ ...parts, ...extra }, { method });
}
