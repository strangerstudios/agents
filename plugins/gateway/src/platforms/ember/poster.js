import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { messageIdFromLocation } from "./payload.js";

const POST_TIMEOUT_MS = 20_000;

/**
 * Posts to Ember's bot API on behalf of one delivery. `postPath` carries the
 * bot key, so it and full URLs are never logged or put in error messages.
 */
export class EmberPoster {
  constructor({ origin, postPath, threadParentId = null, fetchImpl = fetch }) {
    this.origin = origin;
    this.postPath = postPath;
    this.threadParentId = threadParentId;
    this.fetchImpl = fetchImpl;
  }

  url(messageId = null) {
    const path = messageId ? `${this.postPath}/${encodeURIComponent(messageId)}` : this.postPath;
    const thread = !messageId && this.threadParentId ? `?thread=${encodeURIComponent(this.threadParentId)}` : "";
    return `${this.origin}${path}${thread}`;
  }

  async send(method, url, { body, headers }) {
    let res;
    try {
      res = await this.fetchImpl(url, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(POST_TIMEOUT_MS) });
    } catch (err) {
      throw new Error(`ember ${method} failed: ${err?.name || "Error"}`);
    }
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`ember ${method} failed: HTTP ${res.status}`);
    }
    return res;
  }

  /** Post an HTML message; returns its message id (null if Ember did not say). */
  async post(html) {
    const res = await this.send("POST", this.url(), { body: html, headers: { "Content-Type": "text/html; charset=utf-8" } });
    await res.body?.cancel?.().catch(() => {});
    return messageIdFromLocation(res.headers.get("location"));
  }

  /** Replace the HTML of a message this bot posted. */
  async edit(messageId, html) {
    const res = await this.send("PUT", this.url(messageId), { body: html, headers: { "Content-Type": "text/html; charset=utf-8" } });
    await res.body?.cancel?.().catch(() => {});
  }

  /** Delete a message this bot posted. */
  async remove(messageId) {
    const res = await this.send("DELETE", this.url(messageId), {});
    await res.body?.cancel?.().catch(() => {});
  }

  /** Boost (react to) a message; returns the boost id (null if Ember did not say). */
  async boost(messageId, content) {
    const res = await this.send("POST", `${this.origin}${this.postPath}/${encodeURIComponent(messageId)}/boosts`, {
      body: content,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
    try {
      const body = await res.json();
      return body?.id ? String(body.id) : null;
    } catch {
      return null;
    }
  }

  /** Remove a boost this bot added. */
  async unboost(messageId, boostId) {
    const res = await this.send("DELETE", `${this.origin}${this.postPath}/${encodeURIComponent(messageId)}/boosts/${encodeURIComponent(boostId)}`, {});
    await res.body?.cancel?.().catch(() => {});
  }

  /** Post a local file as an attachment message; `data` skips reading `filePath` again. */
  async upload(filePath, { data, name } = {}) {
    const form = new FormData();
    form.append("attachment", new Blob([data ?? await readFile(filePath)]), name || basename(filePath));
    const res = await this.send("POST", this.url(), { body: form });
    await res.body?.cancel?.().catch(() => {});
    return messageIdFromLocation(res.headers.get("location"));
  }
}
