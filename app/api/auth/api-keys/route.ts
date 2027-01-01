/**
 * API Key Management.
 *
 * GET    /api/auth/api-keys — list your keys (redacted)
 * POST   /api/auth/api-keys — create a new key
 * DELETE /api/auth/api-keys?id=xxx — revoke a key
 */

import { getApiSession, generateApiKey } from "@/lib/api-auth";
import { listApiKeysForUser, deleteApiKey } from "@/lib/db";
import { ADMIN_ONLY_SCOPES, KNOWN_SCOPES } from "@/lib/api-scopes";

export async function GET(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });

  const keys = listApiKeysForUser(session.userId);
  return Response.json(
    keys.map((k) => ({
      id: k.id,
      name: k.name,
      prefix: k.key_prefix,
      scopes: JSON.parse(k.scopes),
      lastUsedAt: k.last_used_at,
      createdAt: k.created_at,
    })),
  );
}

export async function POST(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });

  const body = (await request.json()) as { name?: string; scopes?: string[] };
  const scopes = Array.isArray(body.scopes) ? [...new Set(body.scopes.filter((s) => typeof s === "string" && s.trim()))] : [];
  const unknown = scopes.filter((s) => !(KNOWN_SCOPES as readonly string[]).includes(s) && s !== "admin");
  if (unknown.length) {
    return Response.json({ error: `Unknown scopes: ${unknown.join(", ")}`, known: KNOWN_SCOPES }, { status: 400 });
  }
  if (ADMIN_ONLY_SCOPES.some((s) => scopes.includes(s)) && session.role !== "admin") {
    return Response.json({ error: "Only admins can create worker or session keys" }, { status: 403 });
  }
  // A scoped key can't mint keys (this route accepts no scope), so it can't widen itself.
  const { rawKey, record } = generateApiKey(session.userId, body.name || "API Key", scopes);

  return Response.json({
    id: record.id,
    key: rawKey,
    name: record.name,
    prefix: record.key_prefix,
    scopes,
    warning: "Save this key — it will not be shown again.",
  });
}

export async function DELETE(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });

  const url = new URL(request.url);
  const id = url.searchParams.get("id");
  if (!id) return Response.json({ error: "Missing id" }, { status: 400 });

  const deleted = deleteApiKey(id, session.userId);
  if (!deleted) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json({ ok: true });
}
