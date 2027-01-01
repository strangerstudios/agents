import test from "node:test";
import assert from "node:assert/strict";
import { processIncomingFiles } from "../src/runtime/file-intake.js";
import { attachThreadTextFiles, loadThreadTextFile, threadDocumentKind, threadFileDownloadLimit, MAX_THREAD_DOCUMENT_DOWNLOAD_BYTES } from "../src/runtime/thread-attachments.js";
import { XLSX_MIME, buildXlsx, inline, n, row, sheetXml } from "./fixtures/xlsx.mjs";

// Workbooks reach the model as text wherever PDF and DOCX files do: the message
// being answered, and earlier messages of the thread. Synthetic data only.

const workbook = () => buildXlsx({ sheets: [
  { name: "Segments", xml: sheetXml(row(1, inline("A1", "segment"), inline("B1", "recipients")) + row(2, inline("A2", "project-alpha"), n("B2", 120))) },
  { name: "Totals", xml: sheetXml(row(1, inline("A1", "all"), n("B1", 200))) },
] });
const TEXT = 'Workbook "export.xlsx": 2 sheets — "Segments" (2 rows), "Totals" (1 row)\n\n## Segments\n| segment | recipients |\n| project-alpha | 120 |\n\n## Totals\n| all | 200 |';

const intake = (mimetype, buffer) => processIncomingFiles({
  files: [{}],
  describe: () => ({ name: "export.xlsx", size: buffer.length, url: "https://files.example.test/export.xlsx", mimetype, imageMime: null }),
  download: async () => buffer,
  saveAllowed: false,
  saveRoot: "/nonexistent",
});

const respond = (body) => async () => new Response(body, { status: 200 });

test("an attached workbook is inlined as text for a user without disk permission", async () => {
  for (const mimetype of [XLSX_MIME, "application/octet-stream"]) {
    const result = await intake(mimetype, workbook());
    assert.equal(result.inlineText, `--- Attached XLSX: export.xlsx ---\n${TEXT}\n--- End of export.xlsx ---`);
    assert.deepEqual(result.notes, []);
    assert.deepEqual(result.savedFiles, []);
  }
});

test("an unreadable workbook becomes a note that says why", async () => {
  const result = await intake(XLSX_MIME, Buffer.from("not a workbook"));
  assert.equal(result.inlineText, null);
  assert.match(result.notes[0], /Attached XLSX: export\.xlsx .*text extraction failed: not a ZIP-based Excel workbook/);
});

test("a workbook posted earlier in the thread is inlined under its message", async () => {
  const buffer = workbook();
  const file = { name: "export.xlsx", mimetype: XLSX_MIME, size: buffer.length, url: "https://files.example.test/export.xlsx" };
  assert.equal(threadDocumentKind(file), "XLSX");
  assert.equal(threadFileDownloadLimit(file), MAX_THREAD_DOCUMENT_DOWNLOAD_BYTES);
  const history = [{ content: "segment export", textFiles: [file] }];
  await attachThreadTextFiles(history, { loadFile: (f, options) => loadThreadTextFile(f, { ...options, fetchImpl: respond(buffer) }) });
  assert.equal(history[0].content, `segment export\n\n--- Attached XLSX: export.xlsx ---\n${TEXT}\n--- End of export.xlsx ---`);
});

test("a thread workbook that is really an HTML error page is not inlined", async () => {
  const result = await loadThreadTextFile(
    { name: "export.xlsx", mimetype: XLSX_MIME, size: 100, url: "https://files.example.test/export.xlsx" },
    { fetchImpl: respond("<html>sign in</html>") },
  );
  assert.deepEqual(result, { skipped: "not a valid XLSX" });
});

test("a long thread workbook is cut to the budget and says so", async () => {
  const buffer = buildXlsx({ sheets: [{ name: "Tickets", xml: sheetXml(
    Array.from({ length: 3000 }, (_, i) => row(i + 1, inline(`A${i + 1}`, `ticket ${i} open`), n(`B${i + 1}`, i))).join("")) }] });
  const result = await loadThreadTextFile(
    { name: "export.xlsx", mimetype: XLSX_MIME, size: buffer.length, url: "https://files.example.test/export.xlsx" },
    { maxFileBytes: 4000, fetchImpl: respond(buffer) },
  );
  assert.equal(result.complete, false);
  assert.ok(Buffer.byteLength(result.text) <= 4000);
  assert.match(result.text, /sheet "Tickets" cut: showing \d+ of 3000 rows/);
});
