/**
 * Shared intake for files attached to an incoming chat message.
 *
 * Per file: text-shaped files are inlined into the user message; images are
 * downscaled and returned as buffers for a vision model (oversized or excess
 * images degrade to a note); PDF, DOCX, DOC, PPTX and XLSX files are text-extracted and
 * inlined for every user; everything else becomes a note. Files are saved to disk for
 * save-allowed users so skills can pass paths around; audio is always saved so
 * any user's voice note can be transcribed via transcribe_audio(file_path).
 *
 * Permission contract: FILE_SAVE_PERMISSION_LEVELS (passed in as saveAllowed)
 * gates disk writes only, never what reaches the model context. Inlining text
 * or extracted document text is not a disk write, so it applies to every user.
 * saveAllowed only changes the note wording: a saved file points the model at
 * its path on disk, an unsaved one tells it the content is unavailable.
 *
 * Platform adapters supply `describe(rawFile)` (normalize to
 * { name, size, url, mimetype, imageMime } or { note }) and `download(url)`.
 * Files already on this host (android uploads) go through processLocalFiles.
 */

import { mkdir, readFile, writeFile } from "fs/promises";
import { join, resolve } from "path";
import { downscaleImage } from "./image-utils.js";
import { extractDocumentText, isDocxDocument, isLegacyDocDocument, isPptxDocument, isXlsxDocument } from "./document-extract.js";
import { TEXT_MIMETYPE_PREFIXES, TEXT_EXTENSIONS } from "./thread-attachments.js";

const MAX_TEXT_FILE_SIZE = 200 * 1024;       // 200 KB per file inlined
const MAX_TOTAL_INLINE_SIZE = 500 * 1024;    // 500 KB total inline budget
const MAX_FILE_SIZE = 200 * 1024 * 1024;     // 200 MB hard cap (also for save)
// Larger PDFs are not handed to pdftotext: every user can reach extraction, and
// each run may take up to its 30 s timeout while attachments go one at a time.
const MAX_PDF_EXTRACT_SIZE = 20 * 1024 * 1024;
// Anthropic caps images at 5 MB post-base64 (~3.7 MB raw); stay under it.
const MAX_IMAGE_SIZE = 3.5 * 1024 * 1024;
const MAX_IMAGES_PER_MESSAGE = 4;
export const DOWNLOAD_TIMEOUT_MS = 120000;

// Shared with the watched-thread paths so they cannot drift on who may save.
// Gates disk writes only, never model context (see the module docblock).
export const FILE_SAVE_PERMISSION_LEVELS = new Set(["admin", "elevated", "developer"]);
const VISION_MIMETYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
// Ends every note for a file whose content the model does not receive, so it
// tells the user instead of guessing or asking for the same upload again.
const CONTENT_UNAVAILABLE = "its content is not available to you: say so plainly and do not describe or guess it";
// Ends the note instead when the file was saved: the model can read it from disk.
const READ_FROM_DISK = "read it from the saved path below with your file tools";

// Tail for a file whose content was not inlined.
function notInlinedTail(saveAllowed) {
  return saveAllowed ? `not inlined; ${READ_FROM_DISK}` : `not inlined; ${CONTENT_UNAVAILABLE}`;
}

// pdftotext needs the header at offset 0; without it the extractor would fall
// back to a raw UTF-8 read of the bytes and the model would get mojibake.
function hasPdfMagic(buffer) {
  return buffer.subarray(0, 5).toString("latin1") === "%PDF-";
}

export function fileExtension(name) {
  return (name || "").split(".").pop()?.toLowerCase();
}

export function isTextFile(file) {
  const mime = (file.mimetype || "").toLowerCase();
  if (TEXT_MIMETYPE_PREFIXES.some((p) => mime.startsWith(p))) return true;
  const ext = fileExtension(file.name);
  return !!(ext && TEXT_EXTENSIONS.has(ext));
}

function isPdfFile(file) {
  const mime = (file.mimetype || "").toLowerCase();
  return mime.includes("pdf") || fileExtension(file.name) === "pdf";
}

function isDocxFile(file) {
  return isDocxDocument({ mimeType: file.mimetype || "", filename: file.name || "" });
}

function isLegacyDocFile(file) {
  return isLegacyDocDocument({ mimeType: file.mimetype || "", filename: file.name || "" });
}

function isXlsxFile(file) {
  return isXlsxDocument({ mimeType: file.mimetype || "", filename: file.name || "" });
}

function isAudioFile(file) {
  const mime = (file.mimetype || "").toLowerCase();
  return mime.startsWith("audio/") || ["mp3", "wav", "m4a", "ogg", "flac", "aac", "opus"].includes(fileExtension(file.name));
}

function safeFilename(name) {
  return (name || "file")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 200) || "file";
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function downloadBuffer(url, { headers, timeoutMs = DOWNLOAD_TIMEOUT_MS } = {}) {
  const res = await fetch(url, { ...(headers ? { headers } : {}), signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * @param {object} args
 * @param {Array} args.files - raw platform file objects
 * @param {(raw: object) => Promise<object>|object} args.describe - normalize one raw file
 * @param {(url: string) => Promise<Buffer>} args.download
 * @param {string} args.workspace - save subdir
 * @param {string} args.threadId - save subdir
 * @param {boolean} args.saveAllowed - whether to write binaries to disk
 * @param {string} args.saveRoot - save root (resolved to an absolute path)
 * @returns {Promise<{ inlineText, savedFiles, images, notes }>}
 */
export async function processIncomingFiles({
  files,
  describe,
  download,
  workspace = "default",
  threadId = "no-thread",
  saveAllowed = false,
  saveRoot,
  downscaleFactor = null,
}) {
  if (!files?.length) return { inlineText: null, savedFiles: [], images: [], notes: [] };

  const savedFiles = [];
  const state = newIngestState();
  const { notes } = state;

  const safeWorkspace = (workspace || "default").replace(/[^A-Za-z0-9_-]/g, "_");
  const safeThread = String(threadId || "no-thread").replace(/[^A-Za-z0-9_.-]/g, "_");
  // Absolute so skill workers (which run in a different cwd than the gateway)
  // can read the saved files via the path we hand back.
  const dir = resolve(saveRoot, safeWorkspace, safeThread);
  let dirReady = false;
  const ensureDir = async () => {
    if (dirReady) return;
    await mkdir(dir, { recursive: true });
    dirReady = true;
  };

  for (const raw of files) {
    const file = await describe(raw);
    if (file.note) {
      notes.push(file.note);
      continue;
    }
    const { name, size, url, mimetype } = file;

    if (size > MAX_FILE_SIZE) {
      notes.push(`[Attached file: ${name} (${formatSize(size)}) — exceeds size cap (${formatSize(MAX_FILE_SIZE)}), skipped]`);
      continue;
    }

    const treatAsText = isTextFile(file) && size <= MAX_TEXT_FILE_SIZE;

    let buffer;
    try {
      buffer = await download(url);
    } catch (err) {
      notes.push(`[Attached file: ${name} — download failed: ${err.message}]`);
      continue;
    }

    await ingestFileBuffer({ file, buffer, state, saveAllowed, downscaleFactor });

    if (saveAllowed || isAudioFile(file)) {
      try {
        await ensureDir();
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const outPath = join(dir, `${stamp}-${safeFilename(name)}`);
        await writeFile(outPath, buffer);
        savedFiles.push({ path: outPath, name, mimetype, sizeBytes: buffer.length, isText: treatAsText });
      } catch (err) {
        notes.push(`[Attached file: ${name} — save failed: ${err.message}]`);
      }
    }
  }

  return {
    inlineText: state.inlineParts.length > 0 ? state.inlineParts.join("\n\n") : null,
    savedFiles,
    images: state.images,
    notes,
  };
}

function newIngestState() {
  return { inlineParts: [], images: [], notes: [], totalInline: 0 };
}

/**
 * Classify one attachment whose bytes are in hand: inline text/PDF/DOCX/DOC/PPTX/XLSX
 * content, collect vision images, and note audio/binaries for the model.
 *
 * @param {object} args.file - { name, size, mimetype, imageMime }
 */
async function ingestFileBuffer({ file, buffer, state, saveAllowed = false, downscaleFactor = null }) {
  const { name, size, mimetype, imageMime } = file;
  const treatAsText = isTextFile(file) && size <= MAX_TEXT_FILE_SIZE;

  if (treatAsText) {
    const content = buffer.toString("utf-8");
    if (state.totalInline + content.length <= MAX_TOTAL_INLINE_SIZE) {
      state.inlineParts.push(`--- Attached file: ${name} ---\n${content}\n--- End of ${name} ---`);
      state.totalInline += content.length;
    } else {
      state.notes.push(`[Attached file: ${name} (${formatSize(size)}) — over inline budget, ${notInlinedTail(saveAllowed)}]`);
    }
  } else if (imageMime) {
    if (!VISION_MIMETYPES.has(imageMime)) {
      state.notes.push(`[Attached image: ${name} (${imageMime}) — unsupported image format for vision${saveAllowed ? "; saved to disk" : ""}]`);
    } else if (buffer.length > MAX_IMAGE_SIZE) {
      state.notes.push(`[Attached image: ${name} (${formatSize(buffer.length)}) — too large to send to the model (cap ${formatSize(MAX_IMAGE_SIZE)})${saveAllowed ? "; saved to disk" : ""}]`);
    } else if (state.images.length >= MAX_IMAGES_PER_MESSAGE) {
      state.notes.push(`[Attached image: ${name} — over the ${MAX_IMAGES_PER_MESSAGE}-image limit per message, not sent to the model${saveAllowed ? "; saved to disk" : ""}]`);
    } else {
      const ds = await downscaleImage(buffer, imageMime, downscaleFactor);
      state.images.push({ name, mediaType: ds.mediaType, buffer: ds.buffer });
    }
  } else if (isPdfFile(file) || isDocxFile(file) || isLegacyDocFile(file) || isXlsxFile(file) || isPptxDocument({ mimeType: mimetype, filename: name })) {
    const kind = isPdfFile(file) ? "PDF" : isDocxFile(file) ? "DOCX" : isLegacyDocFile(file) ? "DOC" : isXlsxFile(file) ? "XLSX" : "PPTX";
    const remaining = MAX_TOTAL_INLINE_SIZE - state.totalInline;
    const tail = notInlinedTail(saveAllowed);
    if (remaining <= 0) {
      state.notes.push(`[Attached ${kind}: ${name} (${formatSize(size)}) — over inline budget, text ${tail}]`);
    } else if (buffer.length > MAX_PDF_EXTRACT_SIZE) {
      state.notes.push(`[Attached ${kind}: ${name} (${formatSize(buffer.length)}) — over the ${formatSize(MAX_PDF_EXTRACT_SIZE)} text-extraction cap, text ${tail}]`);
    } else if (kind === "PDF" && !hasPdfMagic(buffer)) {
      state.notes.push(`[Attached PDF: ${name} (${formatSize(size)}) — not a readable PDF (no PDF header), text ${tail}]`);
    } else {
      try {
        const { text, metadata, error } = await extractDocumentText({ buffer, mimeType: mimetype, filename: name, maxChars: remaining });
        if (error || !text) {
          state.notes.push(`[Attached ${kind}: ${name} (${formatSize(size)}) — text extraction failed${error ? `: ${error}` : ""}; text ${tail}]`);
        } else {
          const note = metadata.truncated ? " (truncated)" : "";
          state.inlineParts.push(`--- Attached ${kind}: ${name}${note} ---\n${text}\n--- End of ${name} ---`);
          state.totalInline += text.length;
        }
      } catch (err) {
        state.notes.push(`[Attached ${kind}: ${name} — extraction error: ${err.message}; text ${tail}]`);
      }
    }
  } else if (isAudioFile(file)) {
    state.notes.push(`[Attached audio: ${name} (${mimetype}, ${formatSize(size)}) — saved to disk; transcribe it with the transcribe_audio tool using the saved file path below]`);
  } else {
    state.notes.push(`[Attached file: ${name} (${mimetype}, ${formatSize(size)}) — this format cannot be inlined, so ${saveAllowed ? READ_FROM_DISK : CONTENT_UNAVAILABLE}; sending it again will not help]`);
  }
}

/**
 * Attachments already saved on this host (uploaded straight to the gateway):
 * same inline/vision/notes treatment as chat-platform files, and the saved-file
 * list points at their existing absolute paths. Image detection is by mimetype.
 *
 * @param {Array<{name, mimetype, path, size?}>} args.files
 * @returns {Promise<{ inlineText, savedFiles, images, notes }>}
 */
export async function processLocalFiles({ files, saveAllowed = true, downscaleFactor = null, readFile: read = readFile }) {
  if (!files?.length) return { inlineText: null, savedFiles: [], images: [], notes: [] };
  const state = newIngestState();
  const savedFiles = [];
  for (const entry of files) {
    const name = entry.name || "unnamed";
    const mimetype = entry.mimetype || "application/octet-stream";
    const path = resolve(entry.path);
    let buffer;
    try {
      buffer = await read(path);
    } catch (err) {
      state.notes.push(`[Attached file: ${name} — could not be read from disk: ${err.message}]`);
      continue;
    }
    const size = entry.size || buffer.length;
    const mime = mimetype.toLowerCase();
    const imageMime = mime.startsWith("image/") && !mime.includes("svg") ? mime : null;
    const file = { name, mimetype, size, imageMime };
    await ingestFileBuffer({ file, buffer, state, saveAllowed, downscaleFactor });
    savedFiles.push({ path, name, mimetype, sizeBytes: buffer.length, isText: isTextFile(file) && size <= MAX_TEXT_FILE_SIZE });
  }
  return {
    inlineText: state.inlineParts.length ? state.inlineParts.join("\n\n") : null,
    savedFiles,
    images: state.images,
    notes: state.notes,
  };
}

/**
 * Render a single context block to append to the user message.
 * Order: inline text content → saved-file references → notes.
 */
export function formatFilesBlock({ inlineText, savedFiles, notes }) {
  const lines = [];
  if (inlineText) lines.push(inlineText);
  if (savedFiles?.length) {
    const list = savedFiles
      .map((f) => `- ${f.name} (${f.mimetype}, ${formatSize(f.sizeBytes)}) → \`${f.path}\``)
      .join("\n");
    lines.push(`Attached files saved on disk:\n${list}`);
  }
  if (notes?.length) lines.push(notes.join("\n"));
  return lines.length ? lines.join("\n\n") : null;
}

export function buildFileFailureNote(count) {
  return `[${count} file(s) were attached but could not be processed. Say so; do not describe their contents.]`;
}
