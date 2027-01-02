/**
 * Attachments a chat turn may put in front of the model.
 *
 * Attachment ids reach a turn from the request body (`attachmentIds`) and from
 * `[attachment:<id>]` references in message text, both of which the client
 * controls. Every id is checked against the chat the turn runs in: another
 * chat's attachment is treated exactly like an id that doesn't exist, so its
 * bytes, name and description never reach the model and nothing is written
 * back to it.
 */

import { readFile } from "node:fs/promises";
import { getAttachment, type DbAttachment } from "@/lib/db";

type Lookup = (id: string) => DbAttachment | null;
type ReadImage = (att: DbAttachment) => Promise<Uint8Array | null>;

/** Ids referenced as `[attachment:<id>]` in a message's text, in order. */
export function attachmentRefIds(text: string): string[] {
  return [...text.matchAll(/\[attachment:(\w+)\]/g)].map((m) => m[1]);
}

/** The attachment, only when it belongs to this chat. No chat means no attachments. */
export function threadAttachment(
  threadId: string | null | undefined,
  id: unknown,
  lookup: Lookup = getAttachment,
): DbAttachment | null {
  if (!threadId || typeof id !== "string" || !id) return null;
  const att = lookup(id);
  return att && att.thread_id === threadId ? att : null;
}

/** This turn's newly attached files from the request body: this chat's only, deduped. */
export function newThreadAttachments(
  threadId: string | null | undefined,
  raw: unknown,
  lookup: Lookup = getAttachment,
): DbAttachment[] {
  if (!Array.isArray(raw)) return [];
  const own = new Map<string, DbAttachment>();
  for (const id of raw) {
    if (typeof id !== "string" || own.has(id)) continue;
    const att = threadAttachment(threadId, id, lookup);
    if (att) own.set(att.id, att);
  }
  return [...own.values()];
}

// Read an image thumbnail as a Uint8Array for vision (AI SDK requires buffer, not data: URLs)
export async function readImageForVision(att: Pick<DbAttachment, "thumbnail_path" | "storage_path">): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await readFile(att.thumbnail_path || att.storage_path));
  } catch {
    return null;
  }
}

/**
 * Image bytes for vision, keyed by attachment id: this turn's new images plus
 * images referenced in message text, limited to this chat's attachments.
 */
export async function preloadThreadImages(opts: {
  threadId: string | null | undefined;
  newAttachments: DbAttachment[];
  texts: string[];
  lookup?: Lookup;
  read?: ReadImage;
}): Promise<Map<string, Uint8Array>> {
  const { threadId, lookup = getAttachment, read = readImageForVision } = opts;
  const images = new Map<string, Uint8Array>();
  const seen = new Set<string>();
  const load = async (att: DbAttachment | null) => {
    if (!att || att.thread_id !== threadId || !att.mime_type.startsWith("image/")) return;
    const buf = await read(att);
    if (buf) images.set(att.id, buf);
  };
  for (const att of opts.newAttachments) {
    if (seen.has(att.id)) continue;
    seen.add(att.id);
    await load(att);
  }
  for (const text of opts.texts) {
    for (const id of attachmentRefIds(text)) {
      if (seen.has(id)) continue;
      seen.add(id);
      await load(threadAttachment(threadId, id, lookup));
    }
  }
  return images;
}
