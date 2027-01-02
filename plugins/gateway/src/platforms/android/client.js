import http from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { copyFile, stat } from "node:fs/promises";
import { createReadStream, createWriteStream, rmSync, writeFileSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { basename, extname } from "node:path";
import { getProfileDefinition, resolveAndroidProfile } from "../../config/resolve-profile.js";
import { handleTurn } from "../../runtime/turn-handler.js";
import { resolveAcl } from "../../runtime/acl.js";
import { describeCapabilities } from "../../runtime/prompt-builder.js";
import { discoverSkills } from "../../runtime/skills/discover.js";
import { classifyErrorMessage } from "../../runtime/thread-utils.js";
import { buildUploadSkippedNotice, openUploadStream, screenUploadPaths, uploadDisplayName, UploadChangedError } from "../../runtime/upload-paths.js";
import { downscaleImage } from "../../runtime/image-utils.js";
import { getOrCreateConversationSession, storeMessage, trackSessionActivity, updateMessageContent } from "../../history/store.js";
import { buildAssistantTurnMetadata } from "../../history/tool-trace.js";
import { handleReaction } from "../../runtime/skills/index.js";
import { handleWatchdogReply } from "../../runtime/skills/watchdog.js";
import { getJobs, getPending } from "../../runtime/skills/registry.js";
import { registerMessenger, unregisterMessenger } from "../../services/reminders/messengers.js";
import { ackRemindersOnReply } from "../../services/reminders/store.js";
import { extractUploads } from "../discord/helpers.js";
import { FILE_SAVE_PERMISSION_LEVELS, formatFilesBlock, processLocalFiles } from "../../runtime/file-intake.js";
import { AndroidStore, makeId } from "./store.js";
import { validTimeZone } from "./config.js";
import { createAndroidMessenger } from "./messenger.js";

const PING_MS = 20_000;
const PREVIEW_CHARS = 140;
const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"]);
const MAX_IMAGES = 6;
const MAX_ATTACHMENTS = 10;

const MIME_BY_EXT = {
  ".html": "text/html", ".htm": "text/html", ".md": "text/markdown", ".txt": "text/plain",
  ".json": "application/json", ".csv": "text/csv", ".pdf": "application/pdf",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".svg": "image/svg+xml", ".mp4": "video/mp4", ".webm": "video/webm",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".zip": "application/zip",
  ".ogg": "audio/ogg", ".aac": "audio/aac", ".flac": "audio/flac", ".opus": "audio/opus",
  ".mov": "video/quicktime", ".heic": "image/heic", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
};
const EXT_BY_MIME = Object.fromEntries(Object.entries(MIME_BY_EXT).reverse().map(([ext, mime]) => [mime, ext]));

// Human labels for turn.activity; anything else becomes "Running <Tool Name>".
const ACTIVITY_LABELS = {
  recall_memory: "Searching memory",
  store_memory: "Saving to memory",
  search_messages: "Searching messages",
  get_thread_messages: "Reading a thread",
  get_recent_messages: "Reading recent messages",
  read_url: "Reading a page",
  web_fetch: "Fetching a page",
  run_command: "Running a command",
  read_file: "Reading a file",
  write_file: "Writing a file",
  list_directory: "Listing files",
  search_code: "Searching code",
  run_skill: "Starting a skill",
  get_trello_board: "Checking Trello",
  create_reminder: "Setting a reminder",
  list_reminders: "Checking reminders",
  verify_claims: "Double-checking",
  double_take: "Taking a second look",
};

const CONFIRM_RE = /^(yes|yep|yeah|yup|y|sure|ok|okay|go|go ahead|do it|run it|please do|👍)[.!]*$/i;
const DECLINE_RE = /^(no|nope|nah|n|cancel|never ?mind|don't|dont|👎)[.!]*$/i;

export function activityLabel(name) {
  if (ACTIVITY_LABELS[name]) return ACTIVITY_LABELS[name];
  const raw = String(name || "").replace(/^mcp__/, "").replace(/__/g, " ");
  const pretty = raw.split(/[_\s]+/).filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
  return pretty ? `Running ${pretty}` : "Working";
}

// One entry per tool call in order, with ok from the trace result; names-only when the trace is off or omitted.
export function replyToolCalls(trace, toolsUsed = []) {
  const events = Array.isArray(trace) ? trace : [];
  const calls = [];
  const pendingByName = new Map();
  for (const event of events) {
    if (!event || !event.name || event.phase === "meta") continue;
    if (event.phase === "call") {
      const entry = { name: event.name, ok: null };
      calls.push(entry);
      const queue = pendingByName.get(event.name) || [];
      queue.push(entry);
      pendingByName.set(event.name, queue);
    } else if (event.phase === "result") {
      const queue = pendingByName.get(event.name);
      const entry = queue?.shift();
      if (entry) entry.ok = !event.isError;
    }
  }
  if (calls.length) return calls;
  return [...new Set((toolsUsed || []).filter(Boolean))].map((name) => ({ name, ok: null }));
}

export function mimeFor(name) {
  return MIME_BY_EXT[extname(String(name || "")).toLowerCase()] || "application/octet-stream";
}

export function attachmentKind(mime) {
  const m = String(mime || "").toLowerCase();
  if (m.startsWith("image/") && !m.includes("svg")) return "image";
  if (m.startsWith("audio/")) return "audio";
  return "file";
}

// Name + mime for an upload: X-Filename (url-encoded) and Content-Type, each filling in for the other.
export function uploadIdentity(rawName, rawType) {
  let name = "";
  try { name = decodeURIComponent(String(rawName || "")); } catch { name = String(rawName || ""); }
  name = basename(name.replace(/\\/g, "/")).replace(/[\u0000-\u001f]/g, "").trim().slice(0, 200);
  let mime = String(rawType || "").split(";")[0].trim().toLowerCase();
  if (!mime || mime === "application/octet-stream") mime = mimeFor(name);
  if (!name) name = `attachment${EXT_BY_MIME[mime] || ""}`;
  else if (!extname(name) && EXT_BY_MIME[mime]) name += EXT_BY_MIME[mime];
  return { name, mime };
}

export function toAttachment(row) {
  return { id: row.id, name: row.name, mime: row.mime, size: row.size || 0, url: `/chat/files/${row.id}`, kind: attachmentKind(row.mime) };
}

function digest(value) {
  return createHash("sha256").update(String(value || "")).digest();
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(payload), "Cache-Control": "no-store" });
  res.end(payload);
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new HttpError(413, "body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(parsed && typeof parsed === "object" ? parsed : {});
      } catch {
        reject(new HttpError(400, "invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

/**
 * The android channel: an HTTP + SSE API (bound to localhost, shared-secret
 * auth) that runs the same handleTurn as Slack/Discord DMs, with skills,
 * background jobs, reminders and checkpoints posting into app threads through
 * the android messenger. One turn per thread at a time; later messages queue.
 */
export class AndroidChannelClient {
  constructor({ deployment, settings, logger = console, turnHandler = handleTurn, sessionBridge = null }) {
    this.deployment = deployment;
    this.sessionBridge = sessionBridge;
    this.settings = settings;
    this.logger = logger;
    this.turnHandler = turnHandler;
    this.store = null;
    this.server = null;
    this.messenger = null;
    this.subscribers = new Set();
    this.turnStates = new Map();
    this.secretDigest = digest(settings.secret);
    const person = settings.personId ? deployment?.people?.[settings.personId] : null;
    const emails = Array.isArray(person?.emails) ? person.emails.filter(Boolean) : [];
    this.user = {
      id: settings.personId || "android-owner",
      name: person?.name || person?.display_name || settings.personId || "Owner",
      email: emails[0] || null,
    };
  }

  get dbPath() {
    return this.deployment.history?.db_path;
  }

  async start() {
    this.store = new AndroidStore({ dbPath: this.settings.dbPath, filesDir: this.settings.filesDir });
    this.messenger = createAndroidMessenger(this, { userInfo: this.user, logger: this.logger });
    registerMessenger("android", this.settings.workspaceId, this.messenger);
    // Register with the session bridge before the listener opens, so no message
    // can reach a bound thread while the bridge cannot see this channel. A
    // failure fails start (the adapter keeps the other platforms up).
    await this.sessionBridge?.registerAndroidClient?.(this);
    this.server = http.createServer((req, res) => {
      this.route(req, res).catch((err) => {
        const status = err instanceof HttpError ? err.status : 500;
        if (status === 500) this.logger.error?.(`[agents-gateway][android] ${req.method} ${req.url} failed: ${err.stack || err.message}`);
        if (!res.headersSent) sendJson(res, status, { error: err.message || "error" });
        else res.end();
      });
    });
    this.pingTimer = setInterval(() => this.broadcastPing(), PING_MS);
    this.pingTimer.unref?.();
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.settings.port, this.settings.host, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    this.logger.log(`[agents-gateway] Android channel listening on http://${this.settings.host}:${this.server.address().port} (workspace=${this.settings.workspaceId})`);
  }

  async stop() {
    // Turns that ignore the abort may settle after this; every write path checks `closed`.
    this.closed = true;
    this.sessionBridge?.unregisterAndroidClient?.(this);
    unregisterMessenger("android", this.settings.workspaceId);
    clearInterval(this.pingTimer);
    for (const sub of this.subscribers) {
      try { sub.res.end(); } catch {}
    }
    this.subscribers.clear();
    for (const state of this.turnStates.values()) {
      state.active?.controller.abort();
    }
    if (this.server) await new Promise((resolve) => this.server.close(() => resolve()));
    this.server = null;
    this.store?.close();
  }

  // --- HTTP ---

  isAuthorized(req) {
    const header = String(req.headers.authorization || "");
    const match = header.match(/^Bearer\s+(.+)$/i);
    if (!match) return false;
    return timingSafeEqual(digest(match[1].trim()), this.secretDigest);
  }

  async route(req, res) {
    const url = new URL(req.url, "http://localhost");
    // Reverse proxies stripping the /chat prefix are supported either way.
    const pathname = url.pathname.replace(/^\/chat(?=\/|$)/, "") || "/";
    const parts = pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const method = req.method;

    if (method === "GET" && pathname === "/health") return sendJson(res, 200, { ok: true });
    if (!this.isAuthorized(req)) return sendJson(res, 401, { error: "unauthorized" });
    if (method === "GET" && pathname === "/capabilities") return sendJson(res, 200, await this.describeCapabilities());

    if (parts[0] === "threads") {
      if (parts.length === 1) {
        if (method === "GET") return sendJson(res, 200, { threads: this.store.listThreads().map((t) => this.toThread(t)) });
        if (method === "POST") {
          const body = await readJsonBody(req, this.settings.maxBodyBytes);
          const thread = this.store.createThread({ title: typeof body.title === "string" ? body.title.trim() : "" });
          this.emitThread(thread.id);
          return sendJson(res, 200, { thread: this.toThread(thread) });
        }
      }
      const threadId = parts[1];
      const thread = this.store.getThread(threadId);
      if (!thread) throw new HttpError(404, "thread not found");
      if (parts.length === 2) {
        if (method === "PATCH") {
          const body = await readJsonBody(req, this.settings.maxBodyBytes);
          this.store.updateThread(threadId, {
            title: typeof body.title === "string" ? body.title.trim() : undefined,
            read: body.read === true,
          });
          // A rename un-marks an auto title; meta is left alone otherwise.
          if (typeof body.title === "string" && this.store.threadMeta(threadId)?.title_auto === true) this.store.updateThreadMeta(threadId, { title_auto: false });
          this.emitThread(threadId);
          return sendJson(res, 200, { thread: this.toThread(this.store.getThread(threadId)) });
        }
        if (method === "DELETE") {
          // Keep the thread when its live session cannot be released.
          try { await this.sessionBridge?.androidThreadDeleted?.(threadId); } catch (err) {
            this.logger.warn?.(`[agents-gateway][android] session detach on delete failed: ${err.message}`);
            throw new HttpError(409, "the thread's live terminal session could not be detached; thread kept");
          }
          this.cancelThreadTurns(threadId);
          this.store.deleteThread(threadId);
          this.emit("thread.deleted", threadId, { thread_id: threadId });
          return sendJson(res, 200, { ok: true });
        }
      }
      if (parts.length === 3 && parts[2] === "messages") {
        if (method === "GET") {
          const messages = this.store.listMessages(threadId, {
            after: Number(url.searchParams.get("after")) || 0,
            limit: Number(url.searchParams.get("limit")) || 200,
          });
          return sendJson(res, 200, { messages, busy: this.isBusy(threadId) });
        }
        if (method === "POST") {
          const body = await readJsonBody(req, this.settings.maxBodyBytes);
          return sendJson(res, 200, await this.acceptMessage(threadId, body));
        }
      }
      if (parts.length === 3 && parts[2] === "attachments" && method === "POST") {
        return sendJson(res, 200, { attachment: await this.receiveAttachment(req, threadId) });
      }
      if (parts.length === 3 && parts[2] === "log" && method === "POST") {
        const body = await readJsonBody(req, this.settings.maxBodyBytes);
        return sendJson(res, 200, { message: this.logMessage(threadId, body) });
      }
      if (parts.length === 3 && parts[2] === "stop" && method === "POST") {
        return sendJson(res, 200, { ok: true, stopped: await this.stopThread(threadId) });
      }
    }

    if (parts[0] === "events" && parts.length === 1 && method === "GET") {
      return this.openEventStream(req, res, url);
    }

    if (parts[0] === "files" && parts.length === 2 && method === "GET") {
      return this.serveFile(res, parts[1]);
    }

    throw new HttpError(404, "not found");
  }

  // --- threads + messages ---

  toThread(row) {
    const last = this.store.lastMessage(row.id);
    const preview = last ? String(last.text || (last.files ? "📎 attachment" : "")).replace(/\s+/g, " ").trim().slice(0, PREVIEW_CHARS) : "";
    return {
      id: row.id,
      title: row.title || "",
      created_at: row.created_at,
      updated_at: row.updated_at,
      preview,
      unread: row.unread || 0,
      busy: this.isBusy(row.id),
      meta: parseThreadMeta(row.meta),
    };
  }

  threadMeta(threadId) {
    return this.store?.threadMeta(threadId) ?? null;
  }

  // Merge keys into a thread's meta and tell the app (thread.updated).
  updateThreadMeta(threadId, patch) {
    if (this.closed) return null;
    const row = this.store.updateThreadMeta(threadId, patch);
    if (row) this.emitThread(threadId);
    return row ? this.toThread(row) : null;
  }

  isBusy(threadId) {
    const state = this.turnStates.get(threadId);
    return Boolean(state && (state.active || state.queue.length));
  }

  emitThread(threadId) {
    if (this.closed) return;
    const row = this.store.getThread(threadId);
    if (row) this.emit("thread.updated", threadId, { thread: this.toThread(row) });
  }

  logMessage(threadId, body) {
    const role = body.role === "assistant" ? "assistant" : body.role === "user" ? "user" : null;
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!role || !text) throw new HttpError(400, "role (user|assistant) and text are required");
    const message = this.addAndMirror({ threadId, role, kind: "voice", text, countUnread: false, metadata: { source: body.source || "voice", logged: true } });
    this.maybeAutoTitle(threadId, role === "user" ? text : null);
    return message;
  }

  maybeAutoTitle(threadId, text) {
    const thread = this.store.getThread(threadId);
    if (!thread || !text) return;
    if (isSessionResetCommand(text)) {
      // A cleared bound session starts over: drop an auto title so the next message retitles it.
      // Titles from before title_auto existed carry no flag and are left alone.
      const meta = this.store.threadMeta(threadId);
      const live = this.sessionBridge?.androidSessions?.enabled === true;
      if (live && thread.title && meta?.session && meta.title_auto === true) this.store.updateThread(threadId, { title: "" });
      return;
    }
    if (thread.title || text.trim().startsWith("/")) return;
    const title = text.replace(/\s+/g, " ").trim().slice(0, 60);
    if (!title) return;
    this.store.updateThread(threadId, { title });
    this.store.updateThreadMeta(threadId, { title_auto: true });
  }

  // Raw-body upload, streamed to disk under the cap; the id is used later in attachment_ids.
  async receiveAttachment(req, threadId) {
    const max = this.settings.maxAttachmentBytes;
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > max) {
      req.resume();
      throw new HttpError(413, `attachment over ${Math.round(max / (1024 * 1024))} MB`);
    }
    const { name, mime } = uploadIdentity(req.headers["x-filename"], req.headers["content-type"]);
    const { id, filePath } = this.store.allocateFile(name, "a");
    const size = await new Promise((resolve, reject) => {
      const out = createWriteStream(filePath);
      let received = 0;
      let overflow = false;
      const fail = (err) => {
        out.destroy();
        try { rmSync(filePath, { force: true }); } catch {}
        reject(err);
      };
      req.on("data", (chunk) => {
        if (overflow) return;
        received += chunk.length;
        if (received > max) {
          // Keep draining so the 413 reaches the client instead of a reset.
          overflow = true;
          out.destroy();
          return;
        }
        if (!out.write(chunk)) {
          req.pause();
          out.once("drain", () => req.resume());
        }
      });
      req.on("end", () => {
        if (overflow) return fail(new HttpError(413, `attachment over ${Math.round(max / (1024 * 1024))} MB`));
        out.end(() => resolve(received));
      });
      req.on("error", fail);
      out.on("error", fail);
    });
    if (!size) {
      try { rmSync(filePath, { force: true }); } catch {}
      throw new HttpError(400, "empty attachment body");
    }
    this.store.addFile({ id, threadId, name, mime, filePath, size });
    return toAttachment(this.store.getFile(id));
  }

  resolveAttachments(threadId, raw) {
    if (raw == null) return [];
    if (!Array.isArray(raw)) throw new HttpError(400, "attachment_ids must be an array");
    const ids = [...new Set(raw.map((v) => String(v || "").trim()).filter(Boolean))];
    if (ids.length > MAX_ATTACHMENTS) throw new HttpError(400, `at most ${MAX_ATTACHMENTS} attachments per message`);
    return ids.map((id) => {
      const row = this.store.getFile(id);
      if (!row || row.thread_id !== threadId || !id.startsWith("a_")) throw new HttpError(400, `unknown attachment: ${id}`);
      return row;
    });
  }

  // Attachment notes for the model (Slack file-download format) + vision images.
  async ingestAttachments(rows) {
    if (!rows.length) return { block: null, images: [] };
    const saveAllowed = FILE_SAVE_PERMISSION_LEVELS.has(this.resolveProfile().permissionLevel);
    const ingested = await processLocalFiles({
      files: rows.map((row) => ({ name: row.name, mimetype: row.mime, path: row.path, size: row.size })),
      saveAllowed,
      downscaleFactor: this.deployment.images?.downscale_factor,
    });
    // Like Slack: without save access only audio paths (for transcribe_audio) are handed over.
    const savedFiles = saveAllowed ? ingested.savedFiles : ingested.savedFiles.filter((f) => attachmentKind(f.mimetype) === "audio");
    return { block: formatFilesBlock({ ...ingested, savedFiles }), images: ingested.images };
  }

  async acceptMessage(threadId, body) {
    const text = typeof body.text === "string" ? body.text.trim() : "";
    const legacyImages = await this.decodeImages(body.images);
    const attachments = this.resolveAttachments(threadId, body.attachment_ids);
    if (!text && !legacyImages.length && !attachments.length) throw new HttpError(400, "text, images or attachment_ids required");
    const mode = body.mode === "voice" ? "voice" : "text";
    // Live voice-relay delegate lookups: the app shows these as a collapsed lookup, not chat turns.
    const delegate = body.delegate === true;
    const clientId = body.client_id ? String(body.client_id).slice(0, 120) : null;

    const duplicate = this.store.findByClientId(threadId, clientId);
    if (duplicate) return { user_message: duplicate, turn_id: null, duplicate: true };

    const storeUserMessage = (imageCount) => {
      const message = this.addAndMirror({
        threadId,
        role: "user",
        kind: delegate ? "delegate" : mode === "voice" ? "voice" : "reply",
        text: text || (legacyImages.length ? `📷 ${legacyImages.length} image(s)` : ""),
        files: attachments.map(toAttachment),
        clientId,
        countUnread: false,
        metadata: { permissionReason: "shared_secret", mode, images: imageCount || undefined, attachments: attachments.length || undefined },
      });
      this.maybeAutoTitle(threadId, text || attachments[0]?.name);
      this.emitThread(threadId);
      // Any owner message acknowledges reminders fired into the app.
      if (this.dbPath) ackRemindersOnReply({ dbPath: this.dbPath, platform: "android", channelId: this.settings.channelId, userId: this.user.id });
      return message;
    };

    // Threads bound to a terminal session (and session control words) go to
    // the session bridge instead of a model turn. Voice-relay delegate lookups
    // always run a turn: the relay is waiting for the assistant's own answer.
    let userMessage = null;
    // meta.session with no live-session lane means the bridge that owned this
    // thread is gone: fail closed rather than hand terminal input to the model.
    const orphaned = !delegate && this.sessionBridge?.androidSessions?.enabled !== true ? this.store.threadMeta(threadId)?.session : null;
    if (orphaned) {
      userMessage = storeUserMessage(legacyImages.length);
      this.handleOrphanedSession(threadId, orphaned, text);
      return { user_message: userMessage, turn_id: null, handled: "session", session: { disposition: "bridge_unavailable" } };
    }
    if (!delegate && this.sessionBridge?.androidThreadWantsBridge?.({ threadId, text })) {
      userMessage = storeUserMessage(legacyImages.length);
      const routed = await this.routeToSession(threadId, userMessage, { text, attachments, legacyImages });
      if (routed) {
        const collected = body.wait ? this.collectReply(threadId, userMessage.seq) : {};
        return { user_message: userMessage, turn_id: null, handled: "session", session: { disposition: routed.disposition ?? null }, ...collected };
      }
    }

    const { block: filesBlock, images: attachmentImages } = await this.ingestAttachments(attachments);
    const images = [...legacyImages, ...attachmentImages].slice(0, MAX_IMAGES);
    const prompt = text || (attachments.length ? "(attachment sent with no message — see the attached files below)" : "(image attached — see image input)");
    const turnText = [prompt, filesBlock].filter(Boolean).join("\n\n");
    userMessage ??= storeUserMessage(images.length);

    // Replies that answer a watchdog ask or a skill suggestion never start a turn.
    const handled = attachments.length ? null : await this.handleControlReply(threadId, userMessage, text);
    if (handled) {
      const waited = body.wait ? this.collectReply(threadId, userMessage.seq) : {};
      return { user_message: userMessage, turn_id: null, handled, ...waited };
    }

    const timeZone = validTimeZone(body.time_zone) || this.settings.timeZone || null;
    const job = this.enqueueTurn({ threadId, userMessage, text: turnText, userText: text || "", images, mode, timeZone, delegate });
    if (!body.wait) return { user_message: userMessage, turn_id: job.turnId };

    const requested = Number(body.wait_ms);
    const waitMs = Number.isFinite(requested) && requested > 0 ? Math.min(requested, this.settings.maxWaitMs) : this.settings.defaultWaitMs;
    let timer;
    const outcome = await Promise.race([
      job.done,
      new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), waitMs); }),
    ]);
    clearTimeout(timer);
    // A delegate turn the caller stopped waiting for lands as a normal unread reply, not a collapsed lookup.
    if (outcome.timedOut && job.delegate) job.delegate = false;
    const collected = this.collectReply(threadId, userMessage.seq);
    return {
      user_message: userMessage,
      turn_id: job.turnId,
      reply: outcome.timedOut || outcome.stopped ? null : (outcome.reply ?? collected.reply),
      messages: collected.messages,
      ...(outcome.timedOut ? { timed_out: true } : {}),
      ...(outcome.stopped ? { stopped: true } : {}),
      ...(outcome.error ? { error: outcome.error } : {}),
    };
  }

  // `session detach` clears a stale binding record locally; anything else is refused.
  handleOrphanedSession(threadId, session, text) {
    if (/^!?session\s+detach\s*$/i.test(text)) {
      this.updateThreadMeta(threadId, { session: null, last_session: { ...session, ended_at: new Date().toISOString(), reason: "bridge_unavailable" } });
      this.postMessage({ threadId, role: "status", kind: "progress", text: "Disconnected. Live terminal sessions are off on this gateway; this thread is back to normal chat." });
      return;
    }
    this.postMessage({ threadId, role: "status", kind: "error", text: "This thread is connected to a terminal session, but live sessions are off on this gateway. Nothing was sent. Send session detach to return it to normal chat." });
  }

  // Forward one stored user message through the session bridge. Returns null
  // when the bridge declines it (normal chat); every failure fails closed with
  // an error status row and never falls through to a model turn.
  async routeToSession(threadId, userMessage, { text, attachments, legacyImages }) {
    if (legacyImages.length) {
      this.postMessage({ threadId, role: "status", kind: "error", text: "Inline images are not forwarded to terminal sessions; send them as attachments. Nothing was sent." });
      return { handled: true, disposition: "images_not_forwarded" };
    }
    try {
      const result = await this.sessionBridge.routeAndroidInbound({ threadId, messageId: userMessage.id, text, attachments });
      if (result?.handled === true) return result;
      if (result?.handled === false) return null;
      throw new Error("session bridge returned an invalid ingress disposition");
    } catch (err) {
      this.logger.error?.(`[agents-gateway][android] session bridge ingress failed thread=${threadId}: ${err.message}`);
      this.postMessage({ threadId, role: "status", kind: "error", text: "The live session bridge could not process that message. Nothing was sent to the terminal or the assistant." });
      return { handled: true, disposition: "error" };
    }
  }

  // Final text of what this turn posted: the last assistant/status message after the user's.
  collectReply(threadId, afterSeq) {
    if (this.closed) return { reply: "", messages: [] };
    const messages = this.store.listMessages(threadId, { after: afterSeq, limit: 200 });
    const last = [...messages].reverse().find((m) => m.role !== "user" && m.kind !== "progress");
    return { reply: last ? last.text : "", messages };
  }

  async handleControlReply(threadId, userMessage, text) {
    if (!text) return null;
    const userId = this.user.id;
    const watchdog = await handleWatchdogReply({
      channelId: this.settings.channelId,
      threadTs: threadId,
      userId,
      text,
      ts: userMessage.id,
      isAdmin: async () => this.resolveProfile().permissionLevel === "admin",
    });
    if (watchdog) return "watchdog";
    const confirm = CONFIRM_RE.test(text) ? "thumbsup" : DECLINE_RE.test(text) ? "x" : null;
    if (!confirm || this.isBusy(threadId)) return null;
    const pending = [...getPending().values()]
      .filter((entry) => entry.platform === "android" && entry.threadTs === threadId && Date.now() <= entry.expiresAt)
      .sort((a, b) => (b.expiresAt || 0) - (a.expiresAt || 0))[0];
    if (!pending) return null;
    const ok = await handleReaction({
      deployment: this.deployment,
      workspace: this.settings.workspaceId,
      client: this.messenger,
      userId,
      ackTs: pending.ackTs,
      channelId: this.settings.channelId,
      threadTs: threadId,
      emoji: confirm,
      platform: "android",
    });
    if (!ok) return null;
    if (confirm === "x") this.postMessage({ threadId, role: "status", kind: "skill", text: `Okay, not running \`${pending.skillName}\`.` });
    return confirm === "x" ? "skill_declined" : "skill_confirmed";
  }

  async decodeImages(raw) {
    if (!Array.isArray(raw) || !raw.length) return [];
    if (raw.length > MAX_IMAGES) throw new HttpError(400, `at most ${MAX_IMAGES} images per message`);
    const images = [];
    for (const [index, entry] of raw.entries()) {
      const mime = String(entry?.mime || "").toLowerCase();
      if (!IMAGE_MIMES.has(mime)) throw new HttpError(400, `unsupported image type: ${mime || "missing"}`);
      const buffer = Buffer.from(String(entry?.data_base64 || ""), "base64");
      if (!buffer.length) throw new HttpError(400, "empty image data");
      const ds = await downscaleImage(buffer, mime === "image/jpg" ? "image/jpeg" : mime, this.deployment.images?.downscale_factor);
      images.push({ name: `image-${index + 1}${MIME_TO_EXT[ds.mediaType] || ""}`, mediaType: ds.mediaType, buffer: ds.buffer });
    }
    return images;
  }

  // --- messenger sink ---

  resolveThreadId(channel, threadTs) {
    if (threadTs && this.store.getThread(threadTs)) return threadTs;
    if (channel && this.store.getThread(channel)) return channel;
    // Out-of-turn posts (reminders) whose thread is gone land in the newest thread.
    return (this.store.latestThread() || this.store.createThread({ title: "Notifications" })).id;
  }

  postMessage({ threadId, role = "assistant", kind = "skill", text = "", files = [], meta = null }) {
    const message = this.addAndMirror({ threadId, role, kind, text, files, meta, metadata: { source: "android-messenger", kind } });
    if (message) this.emitThread(threadId);
    return message;
  }

  updateMessage(id, { text } = {}) {
    if (this.closed) return null;
    const message = this.store.updateMessage(id, { text });
    if (!message) return null;
    this.emit("message.updated", message.thread_id, { message });
    this.mirrorUpdate(message);
    return message;
  }

  deleteMessage(id) {
    if (this.closed) return null;
    const message = this.store.deleteMessage(id);
    if (!message) return null;
    this.emit("message.deleted", message.thread_id, { thread_id: message.thread_id, message_id: id });
    this.emitThread(message.thread_id);
    return message;
  }

  async storeFile(threadId, { name, source }) {
    const fileName = basename(String(name || (typeof source === "string" ? source : "") || source?.path || "file"));
    const { id, filePath } = this.store.allocateFile(fileName);
    if (typeof source === "string") await copyFile(source, filePath);
    else if (Buffer.isBuffer(source)) writeFileSync(filePath, source);
    else if (source && typeof source.pipe === "function") await pipeline(source, createWriteStream(filePath));
    else throw new Error("unsupported upload source");
    const { size } = await stat(filePath);
    return this.store.addFile({ id, threadId, name: fileName, mime: mimeFor(fileName), filePath, size });
  }

  // App row + history-DB mirror + message.created, in one place.
  addAndMirror({ threadId, role, kind, text, files = [], meta = null, clientId = null, countUnread, metadata = {}, historyMetadata = null }) {
    if (this.closed) return null;
    const message = this.store.addMessage({ threadId, role, kind, text, files, meta, clientId, countUnread });
    if (!message) return null;
    this.emit("message.created", threadId, { message });
    try {
      const session = this.sessionFor(threadId);
      const thread = this.store.getThread(threadId);
      const fileNote = files.length ? `\n[Files: ${files.map((f) => f.name).join(", ")}]` : "";
      storeMessage({
        dbPath: this.dbPath,
        sessionId: session?.id,
        platform: "android",
        workspace: this.settings.workspaceId,
        channelId: this.settings.channelId,
        channelName: thread?.title || "Android app",
        threadId,
        userId: role === "user" ? this.user.id : "assistant",
        userName: role === "user" ? this.user.name : (this.deployment.identity?.assistant_name || "Assistant"),
        role: role === "user" ? "user" : "assistant",
        content: `${text || ""}${fileNote}`.trim() || "(empty)",
        metadata: historyMetadata || metadata,
        platformMessageId: message.id,
        channelType: "dm",
      });
    } catch (err) {
      this.logger.warn?.(`[agents-gateway][android] history mirror failed: ${err.message}`);
    }
    return message;
  }

  mirrorUpdate(message) {
    try {
      updateMessageContent({ dbPath: this.dbPath, platform: "android", platformMessageId: message.id, content: message.text || "(empty)" });
    } catch {}
  }

  sessionFor(threadId) {
    if (!this.dbPath) return null;
    const thread = this.store.getThread(threadId);
    // isDM:false keys the session per thread (a DM key would be per user).
    return getOrCreateConversationSession({
      dbPath: this.dbPath,
      platform: "android",
      workspace: this.settings.workspaceId,
      channelId: this.settings.channelId,
      channelName: thread?.title || "Android app",
      threadId,
      userId: this.user.id,
      userName: this.user.name,
      isDM: false,
      metadata: { source: "android-message" },
    });
  }

  // --- turns ---

  resolveProfile() {
    return resolveAndroidProfile(this.deployment, { personId: this.settings.personId, workspace: this.settings.workspaceId });
  }

  // Tool categories and skills granted to the app's owner, so the voice relay's prompt matches this deployment.
  async describeCapabilities() {
    const resolution = this.resolveProfile();
    const profile = getProfileDefinition(this.deployment, resolution.profileName, resolution.permissionLevel);
    const context = { platform: "android", workspace: this.settings.workspaceId, permissionLevel: resolution.permissionLevel, isDM: true };
    const acl = resolveAcl({ deployment: this.deployment, context, profileName: resolution.profileName, profile });
    let skills = [];
    if (this.deployment.skills?.dir && acl?.skills?.enabled) {
      try {
        skills = await discoverSkills(this.deployment.skills.dir);
      } catch (err) {
        this.logger.warn?.(`[agents-gateway][android] skill catalog failed: ${err.message}`);
      }
    }
    const sessions = this.sessionBridge?.androidSessions;
    return {
      profile: resolution.profileName,
      permission_level: resolution.permissionLevel,
      sessions: { enabled: sessions?.enabled === true, spawn: sessions?.enabled === true && sessions?.spawn === true },
      ...describeCapabilities({ acl, config: this.deployment, skills }),
    };
  }

  stateFor(threadId) {
    let state = this.turnStates.get(threadId);
    if (!state) {
      state = { active: null, queue: [] };
      this.turnStates.set(threadId, state);
    }
    return state;
  }

  enqueueTurn({ threadId, userMessage, text, userText = text, images, mode, timeZone = null, delegate = false }) {
    let resolveDone;
    const job = {
      turnId: makeId("turn"),
      threadId,
      userMessage,
      text,
      userText,
      images,
      mode,
      delegate,
      timeZone,
      controller: new AbortController(),
      stopped: false,
      done: new Promise((resolve) => { resolveDone = resolve; }),
    };
    job.resolve = resolveDone;
    this.stateFor(threadId).queue.push(job);
    this.pump(threadId);
    return job;
  }

  pump(threadId) {
    const state = this.stateFor(threadId);
    if (state.active || !state.queue.length) return;
    const job = state.queue.shift();
    state.active = job;
    this.runTurn(job)
      .catch((err) => {
        this.logger.error?.(`[agents-gateway][android] turn crashed thread=${threadId}: ${err.stack || err.message}`);
        job.resolve({ error: err.message });
      })
      .finally(() => {
        state.active = null;
        if (!state.queue.length) this.turnStates.delete(threadId);
        this.emitThread(threadId);
        this.pump(threadId);
      });
  }

  cancelThreadTurns(threadId) {
    const state = this.turnStates.get(threadId);
    if (!state) return false;
    let stopped = false;
    for (const job of state.queue.splice(0)) {
      job.stopped = true;
      job.resolve({ stopped: true, reply: null });
      stopped = true;
    }
    if (state.active) {
      state.active.stopped = true;
      state.active.controller.abort();
      stopped = true;
    }
    return stopped;
  }

  async stopThread(threadId) {
    if (this.cancelThreadTurns(threadId)) return true;
    // No turn in flight: stop background skill jobs started from this thread.
    let killed = false;
    for (const job of getJobs().values()) {
      if (job.platform !== "android" || job.threadTs !== threadId) continue;
      if (job.status !== "running" && job.status !== "pending") continue;
      try {
        if (await job.workerHandle.kill()) {
          job.status = "cancelled";
          killed = true;
          this.postMessage({ threadId, role: "status", kind: "skill", text: `Stopped \`${job.skillName}\`.` });
        }
      } catch (err) {
        this.logger.warn?.(`[agents-gateway][android] kill ${job.skillName} failed: ${err.message}`);
      }
    }
    return killed;
  }

  buildHistory(threadId, current) {
    return this.store.recentMessages(threadId, { limit: this.settings.historyLimit + 10 })
      .filter((m) => m.id !== current.id && !(m.role === "user" && m.seq > current.seq) && m.kind !== "progress")
      .slice(-this.settings.historyLimit)
      .map((m) => ({
        role: m.role === "user" ? "user" : "assistant",
        content: `${m.text || ""}${m.files?.length ? `\n[Files attached to this message: ${m.files.map((f) => this.describeHistoryFile(f)).join("; ")}]` : ""}`.trim(),
        user_id: m.role === "user" ? this.user.id : "assistant",
        user_name: m.role === "user" ? this.user.name : "Assistant",
        ts: m.id,
        imageFiles: [],
      }))
      .filter((m) => m.content);
  }

  // Earlier turns' files keep their server path so the model can reopen them with tools.
  describeHistoryFile(file) {
    const row = file?.id ? this.store.getFile(file.id) : null;
    return row?.path ? `${file.name} → \`${row.path}\`` : file?.name || "file";
  }

  async runTurn(job) {
    const { threadId, turnId, userMessage } = job;
    const startedAt = Date.now();
    this.emit("turn.started", threadId, { thread_id: threadId, turn_id: turnId });
    this.emitThread(threadId);

    const resolution = this.resolveProfile();
    const profile = getProfileDefinition(this.deployment, resolution.profileName, resolution.permissionLevel);
    const session = this.sessionFor(threadId);
    const thread = this.store.getThread(threadId);
    const context = {
      platform: "android",
      workspace: this.settings.workspaceId,
      workspaceLabel: "Android app",
      channelType: "dm",
      channelVisibility: "dm",
      personId: resolution.personId,
      channelId: this.settings.channelId,
      channelName: thread?.title || "Android app",
      threadId,
      userId: this.user.id,
      userName: this.user.name,
      userEmail: this.user.email,
      timeZone: job.timeZone,
      permissionLevel: resolution.permissionLevel,
      permissionReason: resolution.reason,
      profileName: resolution.profileName,
      profile,
      isDM: true,
      messageTs: userMessage.id,
      replyMode: job.mode,
      sessionId: session?.id,
      conversationKey: session?.conversation_key,
    };
    const history = this.buildHistory(threadId, userMessage);

    const onToolEvent = async (event) => {
      if (job.stopped || event?.status !== "running") return;
      this.emit("turn.activity", threadId, { thread_id: threadId, turn_id: turnId, label: activityLabel(event.name), tool: event.name });
    };
    const onInterim = async (interimText) => {
      if (job.stopped) return;
      this.postMessage({ threadId, role: "assistant", kind: "reply", text: interimText, meta: { interim: true } });
      this.emit("turn.activity", threadId, { thread_id: threadId, turn_id: turnId, label: "Revising" });
    };

    let result;
    try {
      result = await this.turnHandler({
        deployment: this.deployment,
        context,
        text: job.text,
        userText: job.userText,
        images: job.images,
        history,
        onToolEvent,
        onInterim,
        platformClient: this.messenger,
        abortSignal: job.controller.signal,
      });
    } catch (err) {
      if (job.stopped) return this.finishStopped(job);
      this.logger.error?.(`[agents-gateway][android] handleTurn failed thread=${threadId}: ${err.stack || err.message}`);
      const errorText = `⚠️ ${classifyErrorMessage(err)}`;
      this.postMessage({ threadId, role: "status", kind: "error", text: errorText });
      this.emit("turn.error", threadId, { thread_id: threadId, turn_id: turnId, error: errorText });
      job.resolve({ error: errorText, reply: errorText });
      return;
    }
    // handleTurn may not observe the abort (skill routing, deterministic paths): drop the result.
    if (job.stopped) return this.finishStopped(job);

    if (result?.silent) {
      this.emit("turn.done", threadId, { thread_id: threadId, turn_id: turnId, model: result.model || null });
      job.resolve({ reply: this.collectReply(threadId, userMessage.seq).reply });
      return;
    }

    const { cleanOutput, uploadPaths } = extractUploads(result?.text || "");
    const files = [];
    const notes = [];
    if (uploadPaths.length) {
      const { valid, missing, denied } = screenUploadPaths(uploadPaths, { allowedRoots: this.deployment.uploads?.allowed_roots });
      for (const { path, reason } of denied) {
        this.logger.warn?.(`[agents-gateway][android] upload skipped thread=${threadId} file=${basename(path)} reason=${reason}`);
        notes.push(buildUploadSkippedNotice(path, reason));
      }
      for (const path of valid) {
        try {
          // Read from a verified fd, never by re-opening the path (see openVerifiedUpload).
          files.push(await this.storeFile(threadId, { name: uploadDisplayName(path), source: openUploadStream(path) }));
        } catch (err) {
          if (err instanceof UploadChangedError) {
            this.logger.warn?.(`[agents-gateway][android] upload skipped thread=${threadId} file=${basename(path)} reason=${err.reason}`);
            notes.push(buildUploadSkippedNotice(path, err.reason));
          } else {
            notes.push(`_Attachment failed: \`${basename(path)}\` (${err.message})._`);
          }
        }
      }
      for (const path of missing) notes.push(`_Attachment failed: \`${basename(path)}\` was referenced but doesn't exist on disk._`);
    }
    const replyText = [cleanOutput, ...notes].filter(Boolean).join("\n\n");
    const meta = {
      model: result?.model || null,
      tier: result?.tier || null,
      effort: result?.effort || null,
      tools: [...new Set(result?.toolsUsed || [])],
      tool_calls: replyToolCalls(result?.toolTrace, result?.toolsUsed),
      duration_ms: Date.now() - startedAt,
    };
    this.addAndMirror({
      threadId,
      role: "assistant",
      kind: job.delegate ? "delegate" : "reply",
      text: replyText,
      files,
      meta,
      countUnread: job.delegate ? false : undefined,
      historyMetadata: buildAssistantTurnMetadata(result || {}),
    });
    if (session?.id) trackSessionActivity({ dbPath: this.dbPath, sessionId: session.id, increment: 2 });
    this.logger.log(`[agents-gateway] android reply thread=${threadId} session=${session?.id || "-"} mode=${job.mode} model=${result?.model} tier=${result?.tier || "fixed"} reason=${result?.reason}${files.length ? ` files=${files.length}` : ""}`);
    this.emit("turn.done", threadId, { thread_id: threadId, turn_id: turnId, model: result?.model || null });
    job.resolve({ reply: replyText });
  }

  finishStopped(job) {
    const { threadId, turnId } = job;
    this.postMessage({ threadId, role: "status", kind: "reply", text: "Stopped." });
    this.emit("turn.done", threadId, { thread_id: threadId, turn_id: turnId, stopped: true });
    job.resolve({ stopped: true, reply: null });
    this.logger.log(`[agents-gateway] android turn stopped thread=${threadId} turn=${turnId}`);
  }

  // --- SSE ---

  emit(name, threadId, data) {
    if (this.closed) return null;
    const id = this.store.appendEvent(name, threadId, data);
    const frame = `id: ${id}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const sub of this.subscribers) {
      if (sub.threadId && sub.threadId !== threadId) continue;
      try { sub.res.write(frame); } catch {}
    }
    return id;
  }

  broadcastPing() {
    for (const sub of this.subscribers) {
      try { sub.res.write("event: ping\ndata: {}\n\n"); } catch {}
    }
  }

  openEventStream(req, res, url) {
    const threadId = url.searchParams.get("thread") || null;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 3000\n\n");
    const lastId = Number(req.headers["last-event-id"] || url.searchParams.get("last_event_id"));
    if (Number.isFinite(lastId) && lastId > 0) {
      for (const event of this.store.eventsAfter(lastId, { threadId })) {
        res.write(`id: ${event.id}\nevent: ${event.name}\ndata: ${JSON.stringify(event.data)}\n\n`);
      }
    }
    const sub = { res, threadId };
    this.subscribers.add(sub);
    req.on("close", () => this.subscribers.delete(sub));
  }

  async serveFile(res, fileId) {
    const file = this.store.getFile(fileId);
    if (!file) throw new HttpError(404, "file not found");
    let size;
    try {
      ({ size } = await stat(file.path));
    } catch {
      throw new HttpError(404, "file missing on disk");
    }
    res.writeHead(200, {
      "Content-Type": file.mime,
      "Content-Length": size,
      "Content-Disposition": `inline; filename="${file.name.replace(/"/g, "")}"`,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
      "Cache-Control": "private, max-age=86400",
    });
    await pipeline(createReadStream(file.path), res);
  }
}

function parseThreadMeta(value) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const MIME_TO_EXT = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" };

// Harness commands that wipe a session's context (Claude Code /clear, Codex and pi /new).
export function isSessionResetCommand(text) {
  return /^\/(clear|new|reset)\s*$/i.test(String(text || "").trim());
}
