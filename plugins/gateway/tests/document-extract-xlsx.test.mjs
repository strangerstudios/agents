import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { extractDocumentText, isXlsxDocument } from "../src/runtime/document-extract.js";
import { classifyNumberFormat, formatSerial, parseSharedStrings, parseSheet, parseStyles } from "../src/runtime/xlsx-extract.js";
import { buildDocx, buildZip } from "./fixtures/docx.mjs";
import { XLSX_MIME, buildXlsx, inline, n, row, s, sheetXml, stylesXml } from "./fixtures/xlsx.mjs";

const extract = (buffer, options = {}) => extractDocumentText({ buffer, mimeType: XLSX_MIME, filename: "report.xlsx", ...options });

test("isXlsxDocument matches the Excel MIME type or the .xlsx extension", () => {
  assert.equal(isXlsxDocument({ mimeType: XLSX_MIME }), true);
  assert.equal(isXlsxDocument({ filename: "Export.XLSX" }), true);
  assert.equal(isXlsxDocument({ mimeType: "application/octet-stream", filename: "export.xlsx" }), true);
  assert.equal(isXlsxDocument({ mimeType: "application/vnd.ms-excel", filename: "legacy.xls" }), false);
  assert.equal(isXlsxDocument({ mimeType: "application/zip", filename: "bundle.zip" }), false);
});

test("a three-sheet workbook becomes an index line and one section per sheet", async () => {
  const strings = ["Segment", "Recipients", "project-alpha", "a | b", "project-beta", "Name", "Total", "line one\nline two"];
  const xlsx = buildXlsx({
    strings,
    sheets: [
      { name: "Segments", xml: sheetXml(
        row(1, s("A1", 0), s("B1", 1))
        + row(2, s("A2", 2), n("B2", 120))
        + row(3, s("A3", 3), n("B3", "80.5"))
        + row(5, s("A5", 7))) },
      { name: "Names", xml: sheetXml(row(1, s("A1", 5)) + row(2, s("A2", 4))) },
      { name: "Totals", xml: sheetXml(row(1, s("A1", 6), n("B1", 200))) },
    ],
  });
  const { text, metadata, error } = await extract(xlsx);

  assert.equal(error, undefined);
  assert.equal(text, [
    'Workbook "report.xlsx": 3 sheets — "Segments" (4 rows), "Names" (2 rows), "Totals" (1 row)',
    "## Segments\n| Segment | Recipients |\n| project-alpha | 120 |\n| a \\| b | 80.5 |\n| line one line two |",
    "## Names\n| Name |\n| project-beta |",
    "## Totals\n| Total | 200 |",
  ].join("\n\n"));
  assert.deepEqual(metadata, { truncated: false, chars: text.length, sheets: 3 });
});

test("empty cells and gaps keep their column, empty rows are dropped, trailing empties are trimmed", async () => {
  const xlsx = buildXlsx({
    sheets: [{ name: "Gaps", xml: sheetXml(
      row(1, inline("A1", "id"), inline("C1", "owner"), inline("D1", "status"))
      + row(2)
      + row(3, inline("B3", "only-b"))
      + row(4, n("A4", 1), `<c r="B4"/>`, inline("C4", "x"), `<c r="D4" t="s"></c>`)) }],
  });
  const { text } = await extract(xlsx);
  assert.match(text, /## Gaps\n\| id \|  \| owner \| status \|\n\|  \| only-b \|\n\| 1 \|  \| x \|$/);
});

test("rich-text shared strings join their runs and skip the phonetic hint", async () => {
  const xlsx = buildXlsx({
    strings: [["Hello ", "world"], "A &amp; B &lt;c&gt; caff&#232; &#x20AC;5", "line_x000D_end &amp; _x005F_x"],
    sheets: [{ name: "S", xml: sheetXml(row(1, s("A1", 0), s("B1", 1), s("C1", 2))) }],
  });
  const { text } = await extract(xlsx);
  assert.match(text, /\| Hello world \| A & B <c> caffè €5 \| line end & _x \|/);
  assert.doesNotMatch(text, /PHONETIC/);
});

test("inline strings, booleans, errors, string formulas and cached formula values are read", async () => {
  const xml = sheetXml(row(1,
    inline("A1", "inline &amp; text"),
    `<c r="B1" t="b"><v>1</v></c>`,
    `<c r="C1" t="b"><v>0</v></c>`,
    `<c r="D1" t="e"><v>#N/A</v></c>`,
    `<c r="E1" t="str"><f>CONCAT(A1,B1)</f><v>computed text</v></c>`,
    `<c r="F1"><f>SUM(1,2)</f><v>3</v></c>`,
    `<c r="G1"><f>NOW()</f></c>`,
    `<c r="H1" t="d"><v>2026-10-22T10:00:00Z</v></c>`));
  const { text } = await extract(buildXlsx({ sheets: [{ name: "S", xml }] }));
  assert.match(text, /\| inline & text \| TRUE \| FALSE \| #N\/A \| computed text \| 3 \|  \| 2026-10-22T10:00:00Z \|/);
});

test("numbers: long integers stay exact, floating-point noise is rounded, dates need a date format", async () => {
  const styles = stylesXml([0, 14, 22, 18, 164, 165, 0], { 164: "yyyy\\-mm\\-dd", 165: "0.00&quot; days&quot;" });
  const xml = sheetXml(
    row(1, n("A1", "12345678901234567"), n("B1", "0.30000000000000004"), n("C1", "-7"), n("D1", "1.5E-3"))
    + row(2, n("A2", 45201, 1), n("B2", "45201.5625", 2), n("C2", "0.5", 3), n("D2", 45201, 4), n("E2", 45201, 5), n("F2", 45201, 0), n("G2", "", 1)));
  const { text } = await extract(buildXlsx({ sheets: [{ name: "S", xml }], styles }));
  assert.match(text, /\| 12345678901234567 \| 0\.3 \| -7 \| 0\.0015 \|/);
  assert.match(text, /\| 2023-10-02 \| 2023-10-02 13:30 \| 12:00 \| 2023-10-02 \| 45201 \| 45201 \|$/m);
});

test("date serials: 1900 leap-year quirk, the 1904 system and elapsed time", () => {
  const date = { date: true, time: false };
  assert.equal(formatSerial("1", date, false), "1900-01-01");
  assert.equal(formatSerial("59", date, false), "1900-02-28");
  assert.equal(formatSerial("61", date, false), "1900-03-01");
  assert.equal(formatSerial("45201", date, false), "2023-10-02");
  assert.equal(formatSerial("43739", date, true), "2023-10-02");
  assert.equal(formatSerial("1.25", { date: false, time: true }, false), "30:00");
  assert.equal(formatSerial("0.999988", { date: true, time: true }, false), "1899-12-31 23:59:59");
  assert.equal(formatSerial("45201.99999999", { date: true, time: true }, false), "2023-10-03");
  assert.equal(formatSerial("0.99999999", { date: false, time: true }, false), "24:00");
  assert.equal(formatSerial("-1", date, false), "-1");
  assert.equal(formatSerial("99999999", date, false), "99999999");
});

test("number formats are told apart as date, time or plain number", () => {
  assert.deepEqual(classifyNumberFormat(14), { date: true, time: false });
  assert.deepEqual(classifyNumberFormat(22), { date: true, time: true });
  assert.deepEqual(classifyNumberFormat(20), { date: false, time: true });
  assert.equal(classifyNumberFormat(0), null);
  assert.equal(classifyNumberFormat(10), null);
  assert.deepEqual(classifyNumberFormat(170, "dd/mm/yyyy"), { date: true, time: false });
  assert.deepEqual(classifyNumberFormat(170, "mmmm"), { date: true, time: false });
  assert.deepEqual(classifyNumberFormat(170, "[h]:mm:ss"), { date: false, time: true });
  assert.deepEqual(classifyNumberFormat(170, "[$-409]d mmm yy;@"), { date: true, time: false });
  assert.equal(classifyNumberFormat(170, "General"), null);
  assert.equal(classifyNumberFormat(170, "0.00\"days\""), null);
  assert.equal(classifyNumberFormat(170, "#,##0.00\\ \"d\""), null);
  assert.equal(classifyNumberFormat(170, "[Red]0.0%"), null);
});

test("sheet parts are found through the relationships, however they are named or addressed", async () => {
  const sheets = [
    { name: "First", path: "worksheets/data-a.xml", xml: sheetXml(row(1, inline("A1", "from a"))) },
    { name: "Second", path: "worksheets/sub/data-b.xml", xml: sheetXml(row(1, inline("A1", "from b"))) },
  ];
  for (const absoluteTargets of [false, true]) {
    const { text } = await extract(buildXlsx({ sheets, absoluteTargets }));
    assert.match(text, /## First\n\| from a \|\n\n## Second\n\| from b \|$/);
  }
});

test("without relationships the sheets fall back to sheetN.xml", async () => {
  const xlsx = buildXlsx({ rels: false, sheets: [{ name: "One", xml: sheetXml(row(1, inline("A1", "x"))) }, { name: "Two", xml: sheetXml(row(1, inline("A1", "y"))) }] });
  const { text } = await extract(xlsx);
  assert.match(text, /## One\n\| x \|\n\n## Two\n\| y \|$/);
});

test("hidden sheets are included and labelled, empty sheets say so, names are unescaped", async () => {
  const xlsx = buildXlsx({ sheets: [
    { name: "R&amp;D", xml: sheetXml(row(1, inline("A1", "visible"))) },
    { name: "Ops", state: "hidden", xml: sheetXml(row(1, inline("A1", "kept"))) },
    { name: "Blank", xml: sheetXml("") },
  ] });
  const { text } = await extract(xlsx);
  assert.match(text, /^Workbook "report.xlsx": 3 sheets — "R&D" \(1 row\), "Ops" \(1 row, hidden\), "Blank" \(0 rows\)/);
  assert.match(text, /## R&D\n\| visible \|\n\n## Ops \(hidden\)\n\| kept \|\n\n## Blank\n\(empty\)$/);
});

test("namespace prefixes on the spreadsheet tags do not matter", async () => {
  const xml = `<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData><x:row r="1"><x:c r="A1" t="inlineStr"><x:is><x:t>prefixed</x:t></x:is></x:c></x:row></x:sheetData></x:worksheet>`;
  const { text } = await extract(buildXlsx({ sheets: [{ name: "S", xml }] }));
  assert.match(text, /## S\n\| prefixed \|$/);
});

test("a workbook written by a real library is read", async () => {
  const { text, error } = await extract(readFileSync(new URL("./fixtures/openpyxl-sample.xlsx", import.meta.url)));
  assert.equal(error, undefined);
  assert.equal(text, [
    'Workbook "report.xlsx": 4 sheets — "Segments" (4 rows), "Dates" (4 rows), "Empty" (0 rows), "Hidden data" (1 row, hidden)',
    "## Segments\n| Segment | Recipients | Share | Note |\n| project-alpha | 120 | 0.25 | pipe \\| inside |\n| project-beta | 80 | 0.3 |\n| test-channel |  | TRUE | line one line two |",
    "## Dates\n| When | Value |\n| 2026-10-22 | 1 |\n| 2026-10-22 14:30 | 2 |\n| 45201 | 3 |",
    "## Empty\n(empty)",
    "## Hidden data (hidden)\n| secret-free | x |",
  ].join("\n\n"));
});

test("stored (uncompressed) archives are read too", async () => {
  const { text } = await extract(buildXlsx({ method: 0, sheets: [{ name: "S", xml: sheetXml(row(1, inline("A1", "plain"))) }] }));
  assert.match(text, /## S\n\| plain \|$/);
});

test("a file that is not a ZIP reports an error, whatever it is called", async () => {
  for (const buffer of [Buffer.from("a,b,c\n1,2,3\n"), Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0])]) {
    const result = await extract(buffer);
    assert.equal(result.text, "");
    assert.match(result.error, /not a ZIP-based Excel workbook \(encrypted or legacy \.xls\?\)/);
  }
});

test("a ZIP that is not a workbook reports an error", async () => {
  const docx = await extract(buildDocx("<w:p/>"));
  assert.match(docx.error, /not an Excel workbook \(no xl\/workbook\.xml\)/);
  const noSheets = await extract(buildZip({ "xl/workbook.xml": '<workbook><sheets/></workbook>' }));
  assert.match(noSheets.error, /the workbook has no sheets/);
});

test("a truncated archive reports an error instead of partial text", async () => {
  const xlsx = buildXlsx({ sheets: [{ name: "S", xml: sheetXml(row(1, inline("A1", "x"))) }] });
  const result = await extract(xlsx.subarray(0, xlsx.length - 40));
  assert.equal(result.text, "");
  assert.ok(result.error);
});

test("one bad sheet is reported in place and the others are still read", async () => {
  const xlsx = buildXlsx({ sheets: [
    { name: "Good", xml: sheetXml(row(1, inline("A1", "fine"))) },
    { name: "Gone", missing: true, xml: "" },
  ] });
  const result = await extract(xlsx);
  assert.equal(result.error, undefined);
  assert.match(result.text, /## Good\n\| fine \|\n\n## Gone\n\[sheet could not be read: sheet part missing from the file\]$/);
  assert.match(result.text, /"Gone" \(unreadable\)/);
  assert.equal(result.metadata.truncated, true);
});

test("when no sheet can be read the file is an error", async () => {
  const result = await extract(buildXlsx({ sheets: [{ name: "Only", missing: true, xml: "" }] }));
  assert.equal(result.text, "");
  assert.match(result.error, /could not read any sheet: sheet part missing/);
});

test("a sheet larger than the unpack cap is refused for that sheet only", async () => {
  const big = sheetXml(row(1, inline("A1", "x".repeat(33 * 1024 * 1024))));
  const result = await extract(buildXlsx({ sheets: [{ name: "Small", xml: sheetXml(row(1, inline("A1", "ok"))) }, { name: "Huge", xml: big }] }));
  assert.match(result.text, /## Small\n\| ok \|\n\n## Huge\n\[sheet could not be read: ZIP entry xl\/worksheets\/sheet2\.xml is larger than 32 MB\]$/);
});

test("a very large sheet is cut with a note that carries the total", async () => {
  const rows = Array.from({ length: 5000 }, (_, i) => row(i + 1, inline(`A${i + 1}`, `item ${i}`), n(`B${i + 1}`, i))).join("");
  const xlsx = buildXlsx({ sheets: [{ name: "Big", xml: sheetXml(rows) }] });
  const { text, metadata } = await extract(xlsx, { maxChars: 4000 });
  assert.ok(text.length <= 4000, `text is ${text.length} chars`);
  assert.match(text, /^Workbook "report\.xlsx": 1 sheet — "Big" \(5000 rows\)/);
  assert.match(text, /\| item 0 \| 0 \|\n\| item 1 \| 1 \|/);
  assert.match(text, /\[\.\.\. sheet "Big" cut: showing \d+ of 5000 rows \.\.\.\]$/);
  assert.equal(metadata.truncated, true);
  assert.ok(metadata.chars > 4000);
});

test("a huge sheet does not push the other sheets out of the text", async () => {
  const rows = Array.from({ length: 3000 }, (_, i) => row(i + 1, inline(`A${i + 1}`, `row number ${i}`))).join("");
  const xlsx = buildXlsx({ sheets: [
    { name: "Huge", xml: sheetXml(rows) },
    { name: "Small", xml: sheetXml(row(1, inline("A1", "needle")) + row(2, inline("A2", "second"))) },
  ] });
  const { text } = await extract(xlsx, { maxChars: 3000 });
  assert.match(text, /## Small\n\| needle \|\n\| second \|$/);
  assert.match(text, /sheet "Huge" cut: showing \d+ of 3000 rows/);
});

test("more sheets than the cap are named but not read", async () => {
  const sheets = Array.from({ length: 33 }, (_, i) => ({ name: `Tab${i + 1}`, xml: sheetXml(row(1, inline("A1", `v${i + 1}`))) }));
  const { text, metadata } = await extract(buildXlsx({ sheets }));
  assert.match(text, /33 sheets/);
  assert.match(text, /, and 3 more sheets not read/);
  assert.match(text, /## Tab30\n\| v30 \|/);
  assert.doesNotMatch(text, /## Tab31/);
  assert.match(text, /\[\.\.\. 3 more sheets not read: "Tab31", "Tab32", "Tab33" \.\.\.\]$/);
  assert.equal(metadata.truncated, true);
});

test("a workbook with thousands of sheets names only a few of the unread ones", async () => {
  const sheets = Array.from({ length: 3000 }, (_, i) => ({ name: `T${i}`, xml: sheetXml(row(1, inline("A1", "v"))), missing: i >= 30 }));
  const { text } = await extract(buildXlsx({ sheets }));
  assert.match(text, /, and 2970 more sheets not read/);
  assert.match(text, /\[\.\.\. 2970 more sheets not read: "T30", "T31"[^\]]*"T49", \.\.\. \.\.\.\]$/);
  assert.ok(text.length < 4000, `text is ${text.length} chars`);
});

test("a cell reference far outside the grid is ignored, not allocated", () => {
  const { lines } = parseSheet(sheetXml(row(1, inline("A1", "a"), inline("ZZZZZZZ1", "far"), inline("C1", "c"))));
  assert.deepEqual(lines, ["| a |  | c |"]);
});

test("unbalanced and hostile markup stays linear", async () => {
  const started = Date.now();
  const flood = "<c r=\"A1\" x=\"".repeat(20000) + ">".repeat(20000);
  const rows = `<row r="1">${flood}</row>` + "<".repeat(200000);
  const { error } = await extract(buildXlsx({ sheets: [{ name: "S", xml: sheetXml(rows) }] }));
  assert.equal(error, undefined);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

test("many plain shared strings do not get slower with the size of the part", () => {
  const count = 100_000;
  const xml = `<sst xmlns="x">${"<si><t>abc</t></si>".repeat(count)}</sst>`;
  const started = Date.now();
  assert.equal(parseSharedStrings(xml).length, count);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);   // about 0.1 s; quadratic is over 10 s
});

test("one long string used by many cells is cut and cleaned once", () => {
  const strings = parseSharedStrings(`<sst><si><t>${"a | b  ".repeat(150_000)}</t></si></sst>`);
  assert.ok(strings[0].length < 50_000);
  assert.ok(strings[0].startsWith("a \\| b a \\| b"));
  const xml = sheetXml(Array.from({ length: 8000 }, (_, i) => row(i + 1, s(`A${i + 1}`, 0))).join(""));
  const started = Date.now();
  const { rows } = parseSheet(xml, { sharedStrings: strings, retainChars: 65536 });
  assert.equal(rows, 8000);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

test("a number format longer than Excel allows is not scanned", () => {
  const started = Date.now();
  assert.equal(classifyNumberFormat(170, "[".repeat(200_000)), null);
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
  assert.deepEqual(classifyNumberFormat(170, "yyyy-mm-dd"), { date: true, time: false });
});

test("many cell styles sharing one hostile format stay fast", () => {
  const xml = `<numFmts><numFmt numFmtId="170" formatCode="${"[".repeat(255)}"/></numFmts><cellXfs>${'<xf numFmtId="170"/>'.repeat(200_000)}</cellXfs>`;
  const started = Date.now();
  assert.equal(parseStyles(xml).length, 200_000);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

test("far-right cells cost a few characters, not a line of separators", () => {
  const started = Date.now();
  const { lines, rows, chars } = parseSheet(sheetXml(Array.from({ length: 20_000 }, (_, i) =>
    row(i + 1, n(`XFD${i + 1}`, i))).join("")), { retainChars: 65536 });
  assert.equal(lines[0], "| [... 16383 empty columns ...] | 0 |");
  assert.equal(rows, 20_000);
  assert.ok(lines.length > 1000);
  assert.ok(chars < 20_000 * 50);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

test("a gap of up to 20 columns is kept as empty cells", () => {
  const at = (ref) => parseSheet(sheetXml(row(1, n(ref, 1)))).lines[0];
  assert.equal(at("U1"), `|${"  |".repeat(20)} 1 |`);
  assert.equal(at("V1"), "| [... 21 empty columns ...] | 1 |");
});

test("a string cell without a value is empty, not the first shared string", () => {
  const xml = sheetXml(row(1, '<c r="A1" t="s"/>', '<c r="B1" t="s"><v> </v></c>', s("C1", 1)));
  assert.deepEqual(parseSheet(xml, { sharedStrings: ["zero", "one"] }).lines, ["|  |  | one |"]);
});

test("a very hidden sheet is named but its content is not extracted", async () => {
  const { text } = await extract(buildXlsx({ sheets: [
    { name: "Report", xml: sheetXml(row(1, inline("A1", "shown"))) },
    { name: "Lookup", state: "veryHidden", xml: sheetXml(row(1, inline("A1", "not-for-readers"))) },
  ] }));
  assert.equal(text, 'Workbook "report.xlsx": 2 sheets — "Report" (1 row), "Lookup" (not read, veryHidden)\n\n## Report\n| shown |');
});

test("the total size cap counts bytes, not characters", async () => {
  const rows = row(1, inline("A1", "\u20ac".repeat(9 * 1024 * 1024)));   // 27 MB of UTF-8, 9M characters
  const { text } = await extract(buildXlsx({ sheets: ["A", "B", "C"].map((name) => ({ name, xml: sheetXml(rows) })) }));
  assert.match(text, /"C" \(unreadable\)/);
});

test("a > inside a quoted attribute does not end the tag", () => {
  const styles = `<styleSheet><numFmts><numFmt numFmtId="170" formatCode="[&gt;=100]0.0;yyyy-mm-dd"/></numFmts><cellXfs><xf numFmtId="170"/></cellXfs></styleSheet>`;
  const withRawGt = styles.replace("&gt;", ">");
  return Promise.all([styles, withRawGt].map(async (xml) => {
    const { text } = await extract(buildXlsx({ styles: xml, sheets: [{ name: "S", xml: sheetXml(row(1, n("A1", 45201, 0))) }] }));
    assert.match(text, /\| 2023-10-02 \|$/);
  }));
});

test("the unmatched case still falls back for other binaries named like a workbook", async () => {
  const csvNamedXlsx = await extractDocumentText({ buffer: Buffer.from("a,b\n1,2\n"), filename: "export.xlsx" });
  assert.match(csvNamedXlsx.error, /not a ZIP-based Excel workbook/);
  const zipNamedZip = await extractDocumentText({ buffer: buildZip({ "a.txt": "x" }), mimeType: "application/zip", filename: "bundle.zip" });
  assert.equal(zipNamedZip.error, undefined);
});
