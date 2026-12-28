import { gzipSync } from "node:zlib";

/** Bodies smaller than this aren't worth compressing. */
const MIN_BYTES = 8 * 1024;

/**
 * JSON response, gzipped when the client accepts it and the body is large.
 * Next only compresses pages and static files, so route handlers behind the
 * custom server (and a tunnel) otherwise go out raw.
 */
export function compressedJson(request: Request, data: unknown): Response {
  const body = JSON.stringify(data);
  const headers = new Headers();
  headers.set("Content-Type", "application/json");
  headers.append("Vary", "Accept-Encoding");
  const accepts = request.headers.get("accept-encoding") ?? "";
  if (body.length < MIN_BYTES || !/\bgzip\b/.test(accepts)) return new Response(body, { headers });
  headers.set("Content-Encoding", "gzip");
  return new Response(new Uint8Array(gzipSync(body, { level: 6 })), { headers });
}
