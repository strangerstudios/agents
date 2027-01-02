/**
 * User Management API (admin only).
 *
 * GET  /api/manage/users — list all users
 * POST /api/manage/users — create/invite a user
 */

import { getApiSession } from "@/lib/api-auth";
import { getDb } from "@/lib/db";
import { appConfig } from "@/config/app";
import { isOutsideGoogleAllowlist } from "@/lib/access-policy";

export async function GET(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  if (session.role !== "admin") return Response.json({ error: "Admin required" }, { status: 403 });

  return Response.json(
    getDb().prepare("SELECT id, email, name, role, tool_profile, default_model, invited, created_at, last_login FROM users ORDER BY created_at").all(),
  );
}

export async function POST(request: Request) {
  const session = await getApiSession(request);
  if (!session) return Response.json({ error: "Not authenticated" }, { status: 401 });
  if (session.role !== "admin") return Response.json({ error: "Admin required" }, { status: 403 });

  const body = (await request.json()) as { email: string; name?: string; role?: string; toolProfile?: string };
  if (!body.email) return Response.json({ error: "Missing email" }, { status: 400 });
  const email = body.email.trim().toLowerCase();

  const existing = getDb().prepare("SELECT id FROM users WHERE lower(email) = ?").get(email);
  if (existing) return Response.json({ error: "User already exists" }, { status: 409 });

  // Only outside-allowlist users are invited (read-only, let past Google sign-in restrictions).
  const invited = isOutsideGoogleAllowlist(email, {
    rawAllowedDomains: appConfig.auth.googleAllowedDomains,
    rawAllowedEmails: appConfig.auth.googleAllowedEmails,
  }) ? 1 : 0;
  getDb().prepare("INSERT INTO users (email, name, role, tool_profile, invited) VALUES (?, ?, ?, ?, ?)")
    .run(email, body.name || email.split("@")[0], body.role || "member", body.toolProfile || "chat", invited);

  return Response.json(
    getDb().prepare("SELECT id, email, name, role, tool_profile, invited, created_at FROM users WHERE email = ?").get(email),
    { status: 201 },
  );
}
