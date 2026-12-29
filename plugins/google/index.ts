import { isOutsideAllowedDomains, parseAllowedDomains } from "@/lib/access-policy";
import { isFeatureEnabled } from "@/lib/features";
import {
  GOOGLE_OAUTH_ENDPOINTS, createGoogleConnection, fakeOAuthEndpoints, loopbackFakeBase, parseAccessGroups,
  type GoogleOAuthEndpoints,
} from "@/lib/google-connection";
import { addFilter } from "@/lib/plugins/hooks";
import type { PluginSessionRequest, PluginUserSecretForm, StrangerAgentsPlugin } from "@/lib/plugins/types";

// One per-person Google connection ("Connect with Google", OAuth with a refresh token), shared by
// every Google service a deployment turns on. Each access group adds its scopes to the same
// sign-in and a service the session proxy can reach: Docs by default, plus Drive / Drive (read-only)
// via GOOGLE_CONNECTION_ACCESS (incremental consent on reconnect).
//
// Config (admin, env): GOOGLE_CONNECTION_CLIENT_ID / GOOGLE_CONNECTION_CLIENT_SECRET (a Web
// application OAuth client), else the sign-in client GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET.
// The client must list <app>/api/manage/plugin-secrets/google/callback as a redirect URI.
// Optional: GOOGLE_CONNECTION_ACCESS=docs,drive (or docs,drive-readonly; defaults to docs).

type Values = Record<string, string>;

export type GoogleEndpoints = GoogleOAuthEndpoints & { docs: string; drive: string; driveUpload: string };

const GOOGLE: GoogleEndpoints = {
  ...GOOGLE_OAUTH_ENDPOINTS,
  docs: "https://docs.googleapis.com/v1",
  drive: "https://www.googleapis.com/drive/v3",
  driveUpload: "https://www.googleapis.com/upload/drive/v3",
};

/** A stand-in Google for local testing: loopback only, so it can never point real tokens elsewhere. */
export function endpointsFor(fakeBase: string | undefined): GoogleEndpoints {
  const b = loopbackFakeBase(fakeBase, "google", "GOOGLE_CONNECTION_FAKE_BASE");
  if (!b) return GOOGLE;
  return {
    ...fakeOAuthEndpoints(b),
    docs: `${b}/docs/v1`,
    drive: `${b}/drive/v3`,
    driveUpload: `${b}/upload/drive/v3`,
  };
}

/**
 * What a connection can be granted, narrowest scopes per group. Docs: `documents` lets a session
 * read any Doc the person can open (by id) and create and edit Docs, with no Drive access. Drive
 * adds folder listing, search, media downloads/exports, resumable uploads, renames, moves, and Trash.
 */
export const ACCESS: Record<string, { label: string; scopes: string[] }> = {
  docs: { label: "Docs", scopes: ["https://www.googleapis.com/auth/documents"] },
  drive: { label: "Drive", scopes: ["https://www.googleapis.com/auth/drive"] },
  "drive-readonly": { label: "Drive (read-only)", scopes: ["https://www.googleapis.com/auth/drive.readonly"] },
};

// Full Drive access covers the read-only group.
const withoutSubsumed = (ids: string[]) => (ids.includes("drive") ? ids.filter((id) => id !== "drive-readonly") : ids);

/** Parse GOOGLE_CONNECTION_ACCESS (defaults to `["docs"]`; `drive` supersedes `drive-readonly`). */
export function parseGoogleAccess(raw: string | undefined): string[] {
  return withoutSubsumed(parseAccessGroups(raw, { groups: ACCESS, defaults: ["docs"], plugin: "google", envName: "GOOGLE_CONNECTION_ACCESS" }));
}

export type GoogleConfig = { clientId: string; clientSecret: string; endpoints: GoogleEndpoints; access: string[]; allowedDomains: string[] };

export function googleConfig(env: NodeJS.ProcessEnv = process.env): GoogleConfig | null {
  const clientId = (env.GOOGLE_CONNECTION_CLIENT_ID || env.GOOGLE_CLIENT_ID || "").trim();
  const clientSecret = (env.GOOGLE_CONNECTION_CLIENT_SECRET || env.GOOGLE_CLIENT_SECRET || "").trim();
  if (!clientId || !clientSecret) return null;
  // Which Google accounts may be connected: the sign-in allowlist unless set separately (empty = any).
  const allowedDomains = parseAllowedDomains(env.GOOGLE_CONNECTION_ALLOWED_DOMAINS ?? env.GOOGLE_ALLOWED_DOMAINS ?? "");
  return {
    clientId,
    clientSecret,
    endpoints: endpointsFor(env.GOOGLE_CONNECTION_FAKE_BASE?.trim()),
    access: parseGoogleAccess(env.GOOGLE_CONNECTION_ACCESS),
    allowedDomains,
  };
}

const connection = createGoogleConnection({
  groups: ACCESS,
  messages: {
    notConnected: "Nothing saved for Google; connect it in Settings.",
    expired: "Google access was revoked or has expired. If this happened ~7 days after connecting, your Google Cloud app is likely still in Testing mode — switch it to Production and connect with Google again in Settings.",
    refreshFailed: (status) => `Google answered ${status} when refreshing access.`,
  },
});
const { accessToken, userEmail, revokeToken } = connection;
const accessGranted = (values: Values | null) => withoutSubsumed(connection.accessGranted(values));

export function authorizeUrl(cfg: GoogleConfig, p: { state: string; codeChallenge: string; redirectUri: string; values: Values | null }): string {
  return connection.authorizeUrl(cfg, { ...p, loginHint: p.values?.email });
}

/** The callback's code to { refreshToken, scopes, email }. Refuses a grant without Docs. */
export async function exchangeCode(cfg: GoogleConfig, p: { code: string; codeVerifier: string; redirectUri: string; values: Values | null }, fetchImpl: typeof fetch = fetch): Promise<Values> {
  const grant = await connection.redeemCode(cfg, p, fetchImpl);
  const { refuse } = grant;
  const values: Values = { refreshToken: grant.refreshToken, scopes: grant.scopes, email: "" };
  const granted = accessGranted(values).filter((id) => cfg.access.includes(id) || (id === "drive" && cfg.access.includes("drive-readonly")));
  if (!granted.length) {
    if (cfg.access.length === 1 && cfg.access[0] === "docs") {
      return refuse("Google Docs access wasn't granted. Connect again and allow Google Docs.");
    }
    const wanted = cfg.access.map((id) => `Google ${ACCESS[id]?.label ?? id}`).join(" or ");
    return refuse(`${wanted} access wasn't granted. Connect again and allow the requested Google permissions.`);
  }
  try {
    values.email = await userEmail(cfg, grant.accessToken, fetchImpl);
  } catch (err) {
    return refuse(err instanceof Error ? err.message : "Couldn't tell which Google account this is. Try Connect again.");
  }
  if (isOutsideAllowedDomains(values.email, cfg.allowedDomains)) return refuse(`Connect a Google account from ${cfg.allowedDomains.join(" or ")}.`);
  const differentAccount = !!p.values?.email && p.values.email !== values.email;
  await connection.adoptGrant(cfg, grant, { previous: p.values, differentAccount }, fetchImpl);
  return values;
}

export async function testGoogle(cfg: GoogleConfig, values: Values, fetchImpl: typeof fetch = fetch): Promise<{ account: string }> {
  const email = await userEmail(cfg, await accessToken(cfg, values, fetchImpl), fetchImpl);
  const access = accessGranted(values).map((id) => ACCESS[id].label);
  return { account: `${email}${access.length ? ` · ${access.join(", ")}` : ""}` };
}

const DOC_ID = /^[A-Za-z0-9_-]{20,128}$/;
const DOC_READ_QUERY = new Set(["fields", "suggestionsViewMode", "includeTabsContent", "prettyPrint"]);

const DRIVE_ID = /^[A-Za-z0-9_-]{10,128}$/;
const DRIVE_RESERVED_FILE_SEGMENTS = new Set(["emptyTrash", "generateIds", "trash"]);
const DRIVE_BLOCKED_FIELD = /(?:^|[^A-Za-z0-9_])(?:permissions|permissionIds)(?=$|[^A-Za-z0-9_])|\*/i;
const DRIVE_LIST_QUERY = new Set([
  "q", "fields", "pageSize", "pageToken", "orderBy", "spaces",
  "corpora", "driveId", "supportsAllDrives", "includeItemsFromAllDrives", "prettyPrint",
]);
const DRIVE_GET_QUERY = new Set(["fields", "alt", "supportsAllDrives", "prettyPrint"]);
const DRIVE_EXPORT_QUERY = new Set(["mimeType", "prettyPrint"]);
const DRIVE_DRIVES_LIST_QUERY = new Set(["q", "fields", "pageSize", "pageToken", "prettyPrint"]);
const DRIVE_DRIVES_GET_QUERY = new Set(["fields", "prettyPrint"]);
const DRIVE_CREATE_QUERY = new Set(["fields", "supportsAllDrives", "prettyPrint"]);
const DRIVE_PATCH_QUERY = new Set(["fields", "addParents", "removeParents", "supportsAllDrives", "prettyPrint"]);
const DRIVE_UPLOAD_CREATE_QUERY = new Set(["uploadType", "fields", "supportsAllDrives", "prettyPrint"]);
const DRIVE_UPLOAD_PATCH_QUERY = new Set(["uploadType", "fields", "addParents", "removeParents", "supportsAllDrives", "prettyPrint"]);

const DRIVE_CREATE_KEYS = new Set(["name", "mimeType", "parents", "description", "appProperties", "properties", "folderColorRgb"]);
const DRIVE_COPY_KEYS = new Set(["name", "parents", "description", "mimeType", "appProperties", "properties"]);
const DRIVE_PATCH_KEYS = new Set([
  "name", "description", "mimeType", "trashed", "starred",
  "viewedByMeTime", "modifiedTime", "appProperties", "properties", "folderColorRgb",
]);

function checkAllowedQuery(search: string, allowed: Set<string>): { params: URLSearchParams } | { error: string } {
  const params = new URLSearchParams(search);
  for (const k of params.keys()) {
    if (!allowed.has(k)) return { error: `The query parameter "${k}" isn't allowed.` };
  }
  return { params };
}

function checkDriveQuery(search: string, allowed: Set<string>): { params: URLSearchParams } | { error: string } {
  const checked = checkAllowedQuery(search, allowed);
  if ("error" in checked) return checked;
  for (const val of checked.params.getAll("fields")) {
    if (DRIVE_BLOCKED_FIELD.test(val)) {
      return { error: 'Query parameter "fields" cannot request wildcard "*" or permissions fields.' };
    }
  }
  return checked;
}

function parseJsonObjectBody(req: PluginSessionRequest, allowedKeys: Set<string>, allowEmpty = false): string | null {
  const hasBody = !!req.body && req.body.length > 0;
  if (!hasBody) return allowEmpty ? null : "Send a JSON body (Content-Type: application/json).";
  if (!/^application\/json\s*(;|$)/i.test(req.contentType ?? "")) return "Send a JSON body (Content-Type: application/json).";
  let body: unknown;
  try { body = JSON.parse(req.body!.toString("utf8")); } catch { return "The request body isn't valid JSON."; }
  if (!body || typeof body !== "object" || Array.isArray(body)) return "The request body must be a JSON object.";
  for (const key of Object.keys(body as Record<string, unknown>)) {
    if (!allowedKeys.has(key)) return `The field "${key}" isn't allowed in Drive requests.`;
  }
  return null;
}

function checkDocsRequest(req: PluginSessionRequest, enabledAccess: string[]): string | null {
  if (!enabledAccess.includes("docs")) return "Google Docs isn't enabled here.";
  if (!accessGranted(req.values).includes("docs")) return "Google Docs access isn't granted for this account. Ask the person to Connect with Google again.";
  const seg = req.path.split("/");
  if (seg[0] !== "documents" || seg.length > 2) return "Only documents.get, documents.create and documents.batchUpdate are open to sessions.";
  const keys = [...new URLSearchParams(req.search).keys()];
  if (req.method === "GET") {
    if (seg.length !== 2 || !DOC_ID.test(seg[1])) return "Read a document by its id: documents/<id> (the long id in the doc's URL).";
    const bad = keys.find((k) => !DOC_READ_QUERY.has(k));
    return bad ? `The query parameter "${bad}" isn't allowed.` : null;
  }
  if (req.method !== "POST") return "Sessions can't delete or replace Google Docs.";
  if (keys.length) return "Writes can't carry a query string.";
  if (!/^application\/json\s*(;|$)/i.test(req.contentType ?? "")) return "Send a JSON body (Content-Type: application/json).";
  let body: unknown;
  try { body = JSON.parse(req.body?.toString("utf8") || "{}"); } catch { return "The request body isn't valid JSON."; }
  if (!body || typeof body !== "object" || Array.isArray(body)) return "The request body must be a JSON object.";
  if (seg.length === 1) return null; // documents.create
  const m = /^([A-Za-z0-9_-]{20,128}):batchUpdate$/.exec(seg[1]);
  return m ? null : "Edit a document with POST documents/<id>:batchUpdate.";
}

function isDriveFileId(segment: string | undefined): segment is string {
  return !!segment && !DRIVE_RESERVED_FILE_SEGMENTS.has(segment) && DRIVE_ID.test(segment);
}

function checkDriveRequest(req: PluginSessionRequest, enabledAccess: string[]): string | null {
  const driveReadEnabled = enabledAccess.includes("drive") || enabledAccess.includes("drive-readonly");
  if (!driveReadEnabled) return "Google Drive isn't enabled here.";
  const granted = accessGranted(req.values);
  const hasRead = granted.includes("drive") || granted.includes("drive-readonly");
  if (!hasRead) return "Google Drive access isn't granted for this account. Ask the person to Connect with Google again.";

  if (req.method === "DELETE") {
    return "Sessions can't permanently delete Google Drive files. Move a file to Trash with PATCH files/<id> {\"trashed\":true} instead.";
  }

  const seg = req.path.split("/");
  if (req.method === "GET") {
    if (seg[0] === "files" && seg.length === 1) {
      const q = checkDriveQuery(req.search, DRIVE_LIST_QUERY);
      return "error" in q ? q.error : null;
    }
    if (seg[0] === "files" && seg.length === 2 && isDriveFileId(seg[1])) {
      const q = checkDriveQuery(req.search, DRIVE_GET_QUERY);
      if ("error" in q) return q.error;
      const alt = q.params.get("alt");
      if (alt !== null && alt !== "media" && alt !== "json") return 'Query parameter "alt" may only be "media" or "json".';
      return null;
    }
    if (seg[0] === "files" && seg.length === 3 && isDriveFileId(seg[1]) && seg[2] === "export") {
      const q = checkDriveQuery(req.search, DRIVE_EXPORT_QUERY);
      if ("error" in q) return q.error;
      return q.params.get("mimeType")?.trim() ? null : 'Drive export requires a non-empty "mimeType" query parameter.';
    }
    if (seg[0] === "drives" && seg.length === 1) {
      const q = checkDriveQuery(req.search, DRIVE_DRIVES_LIST_QUERY);
      return "error" in q ? q.error : null;
    }
    if (seg[0] === "drives" && seg.length === 2 && DRIVE_ID.test(seg[1])) {
      const q = checkDriveQuery(req.search, DRIVE_DRIVES_GET_QUERY);
      return "error" in q ? q.error : null;
    }
    return "Only Drive files, exports and Shared Drives reads are open to sessions.";
  }

  if (!enabledAccess.includes("drive")) return "Google Drive is configured as read-only here.";
  if (!granted.includes("drive")) return "Google Drive write access isn't granted for this account. Ask the person to Connect with Google again.";

  if (req.method === "POST") {
    if (seg[0] === "files" && seg.length === 1) {
      const q = checkDriveQuery(req.search, DRIVE_CREATE_QUERY);
      return "error" in q ? q.error : parseJsonObjectBody(req, DRIVE_CREATE_KEYS);
    }
    if (seg[0] === "files" && seg.length === 3 && isDriveFileId(seg[1]) && seg[2] === "copy") {
      const q = checkDriveQuery(req.search, DRIVE_CREATE_QUERY);
      return "error" in q ? q.error : parseJsonObjectBody(req, DRIVE_COPY_KEYS);
    }
    return "Only POST files and POST files/<id>/copy are open to sessions.";
  }

  if (req.method === "PATCH") {
    if (seg[0] === "files" && seg.length === 2 && isDriveFileId(seg[1])) {
      const q = checkDriveQuery(req.search, DRIVE_PATCH_QUERY);
      return "error" in q ? q.error : parseJsonObjectBody(req, DRIVE_PATCH_KEYS);
    }
    return "Only PATCH files/<id> is open to sessions.";
  }

  return `Sessions can't run ${req.method} on Google Drive.`;
}

function checkDriveUploadRequest(req: PluginSessionRequest, enabledAccess: string[]): string | null {
  if (!enabledAccess.includes("drive")) return "Google Drive uploads aren't enabled here.";
  if (!accessGranted(req.values).includes("drive")) {
    return "Google Drive write access isn't granted for this account. Ask the person to Connect with Google again.";
  }
  const seg = req.path.split("/");
  if (req.method === "POST" && seg[0] === "files" && seg.length === 1) {
    const q = checkDriveQuery(req.search, DRIVE_UPLOAD_CREATE_QUERY);
    if ("error" in q) return q.error;
    if (q.params.get("uploadType") !== "resumable") {
      return "Only resumable Drive uploads (?uploadType=resumable) are allowed through the session proxy.";
    }
    return parseJsonObjectBody(req, DRIVE_CREATE_KEYS, true);
  }
  if (req.method === "PATCH" && seg[0] === "files" && seg.length === 2 && isDriveFileId(seg[1])) {
    const q = checkDriveQuery(req.search, DRIVE_UPLOAD_PATCH_QUERY);
    if ("error" in q) return q.error;
    if (q.params.get("uploadType") !== "resumable") {
      return "Only resumable Drive uploads (?uploadType=resumable) are allowed through the session proxy.";
    }
    return parseJsonObjectBody(req, DRIVE_PATCH_KEYS, true);
  }
  return "Only resumable POST files and PATCH files/<id> uploads are open on drive-upload.";
}

/**
 * Session rules for Google services. Enforces allowlisted paths, query parameters, and write
 * fields per service; permanently deleting Drive files or reading/changing permissions is blocked.
 */
export function checkGoogleRequest(req: PluginSessionRequest, enabledAccess: string[] = ["docs"]): string | null {
  if (req.service === "docs") return checkDocsRequest(req, enabledAccess);
  if (req.service === "drive") return checkDriveRequest(req, enabledAccess);
  if (req.service === "drive-upload") return checkDriveUploadRequest(req, enabledAccess);
  return enabledAccess.length === 1 && enabledAccess[0] === "docs"
    ? "Only Google Docs is open to sessions."
    : "Only Google Docs and Google Drive are open to sessions.";
}

function googleFormDescription(access: string[]): string {
  const hasDocs = access.includes("docs");
  const hasDriveWrite = access.includes("drive");
  const hasDriveRead = hasDriveWrite || access.includes("drive-readonly");
  if (!hasDriveRead) {
    return "Connect your Google account. Chats you start can read Google Docs you can open, and create and edit Docs as you.";
  }
  const docsPart = hasDocs ? "Google Docs (read, create, edit) and " : "";
  const drivePart = hasDriveWrite
    ? "Google Drive files (browse, download, upload, edit, and Trash — can't permanently delete or edit permissions directly; moving or copying into a shared folder inherits that folder's sharing)"
    : "Google Drive files (read-only browse, search, and download)";
  return `Connect your Google account. Chats you start can access ${docsPart}${drivePart} as you.`;
}

export function googleForm(cfg: GoogleConfig, fetchImpl: typeof fetch = fetch): PluginUserSecretForm {
  const hasDriveRead = cfg.access.includes("drive") || cfg.access.includes("drive-readonly");
  const hasDriveWrite = cfg.access.includes("drive");
  const upstream: Record<string, string> = {};
  if (cfg.access.includes("docs")) upstream.docs = cfg.endpoints.docs;
  if (hasDriveRead) upstream.drive = cfg.endpoints.drive;
  if (hasDriveWrite) upstream["drive-upload"] = cfg.endpoints.driveUpload;

  return {
    plugin: "google",
    label: "Google",
    description: googleFormDescription(cfg.access),
    fields: [],
    connect: {
      label: "Connect with Google",
      authorizeUrl: (p) => authorizeUrl(cfg, p),
      exchange: (p) => exchangeCode(cfg, p, fetchImpl),
    },
    test: (values) => testGoogle(cfg, values, fetchImpl),
    disconnect: (values) => disconnectGoogle(cfg.endpoints, values, fetchImpl),
    session: {
      upstream,
      headers: async (values) => ({ authorization: `Bearer ${await accessToken(cfg, values, fetchImpl)}` }),
      check: (req) => checkGoogleRequest(req, cfg.access),
      maxBodyBytes: 5 * 1024 * 1024,
      ...(hasDriveRead ? {
        forwardRequestHeaders: ["range", "x-upload-content-type", "x-upload-content-length"],
        forwardResponseHeaders: ["content-length", "content-disposition", "content-range", "accept-ranges", "etag", "location"],
      } : {}),
    },
  };
}

/** Remove's revoke. A row with no refresh token has nothing at Google to revoke. */
function disconnectGoogle(endpoints: GoogleEndpoints, values: Values, fetchImpl: typeof fetch): Promise<void> {
  return values.refreshToken ? revokeToken(endpoints, values.refreshToken, fetchImpl) : Promise.resolve();
}

/**
 * Google switched off here (no `sessions.connections`, or no client configured): people who
 * connected earlier still see the card, with only Remove, so they can revoke at Google.
 */
export function googleRemoveOnlyForm(endpoints: GoogleEndpoints, fetchImpl: typeof fetch = fetch): PluginUserSecretForm {
  return {
    plugin: "google",
    label: "Google",
    description: "Google connections are turned off here. Remove yours to revoke this app's access at Google.",
    fields: [],
    removeOnly: true,
    disconnect: (values) => disconnectGoogle(endpoints, values, fetchImpl),
  };
}

const googlePlugin: StrangerAgentsPlugin = {
  name: "google",
  label: "Google",
  description: "Per-person Connect with Google; sessions read, create and edit Google Docs as that person",

  register() {
    const cfg = googleConfig();
    const form = cfg && googleForm(cfg);
    // Without session connections (or a client) a grant has no use, so connecting isn't offered,
    // but anyone who connected earlier can still Remove it, which revokes it at Google.
    const removeOnly = googleRemoveOnlyForm(endpointsFor(process.env.GOOGLE_CONNECTION_FAKE_BASE?.trim()));
    addFilter("settings:userSecrets", (list: PluginUserSecretForm[]) => [...list, form && isFeatureEnabled("sessions.connections") ? form : removeOnly]);
  },
};

export default googlePlugin;
