/**
 * Authorization helpers for publishing and updating published artifact bundles.
 *
 * Team members (admins and non-invited members, including `artifacts:publish`
 * scoped keys) can publish `private` or `public` bundles (defaulting to
 * `private`). Invited outside collaborators (`invited = 1` outside the Google
 * sign-in allowlist) cannot publish or mutate bundles. Admins retain
 * full write access across all bundles; non-admin team members can only mutate
 * bundles they created (`created_by === session.userId`). Read filtering
 * (`isScopedArtifactPublisher`) applies specifically to non-admin
 * `artifacts:publish` API keys; cookie sessions and unscoped keys follow normal
 * private-artifact visibility (readable by any signed-in user), so bot accounts
 * should only hold scoped API keys.
 */
import type { ApiSession } from "@/lib/api-auth";
import { isInvitedUser } from "@/lib/context";
import type { PublishedVisibility } from "@/lib/db";

export const PUBLISH_ARTIFACTS_SCOPE = "artifacts:publish";

export function isValidVisibility(raw: unknown): raw is PublishedVisibility {
  return raw === "private" || raw === "public";
}

export function requireArtifactPublishSession(session: ApiSession | null): Response | null {
  if (!session) {
    return Response.json({ error: "Not authenticated" }, { status: 401 });
  }
  if (session.role !== "admin" && isInvitedUser(session.userId)) {
    return Response.json({ error: "Team membership required to publish artifacts" }, { status: 403 });
  }
  return null;
}

export function isScopedArtifactPublisher(session: ApiSession | null): boolean {
  return Boolean(
    session &&
      session.role !== "admin" &&
      session.authMethod === "api-key" &&
      session.scopes?.includes(PUBLISH_ARTIFACTS_SCOPE),
  );
}

export function resolveArtifactVisibility(
  raw: unknown,
): { visibility: PublishedVisibility } | { error: Response } {
  if (raw === undefined || raw === null || raw === "") {
    return { visibility: "private" };
  }
  if (!isValidVisibility(raw)) {
    return {
      error: Response.json({ error: `Invalid visibility: ${String(raw)}` }, { status: 400 }),
    };
  }
  return { visibility: raw };
}

export function requireArtifactWriteAccess(
  session: ApiSession,
  row: { created_by: number | null; visibility: string },
): Response | null {
  if (session.role === "admin") return null;
  if (row.created_by !== session.userId) {
    return Response.json({ error: "You can only modify artifacts you published" }, { status: 403 });
  }
  return null;
}
