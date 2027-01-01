import { requireSessionsUser, sessionErrorResponse, canUseSessions } from "@/lib/sessions/guard";
import { harnessCatalog, runAsServerKeys } from "@/lib/sessions/herdr.js";
import { sessionCatalog } from "@/lib/sessions/service";
import { ensureSessionWatcher } from "@/lib/sessions/watcher";
import { listWorkspaces } from "@/lib/workspaces";

/**
 * Harnesses and models; each workspace narrows them (lib/sessions/workspace-config.ts).
 * Admins also get the herdr server's live folders (`cwds`) and the servers that run as their own user (`runAsServers`). Others get the harness
 * names and models only, and only once some workspace lists them. A `sessions:start` key may call this.
 */
export async function GET(request: Request) {
  const guard = await requireSessionsUser(request, { scope: "sessions:start" });
  if (guard instanceof Response) return guard;
  if (!guard.isAdmin) {
    if (!listWorkspaces().some((w) => w.status === "ready" && canUseSessions(w, guard))) return Response.json({ error: "Not found" }, { status: 404 });
    ensureSessionWatcher();
    const harnesses = harnessCatalog().map((h) => ({
      id: h.id,
      label: h.label,
      kind: h.kind,
      ...(h.default ? { default: h.default } : {}),
      models: h.models.map((m) => ({ id: m.id, label: m.label, ...(m.context_window ? { context_window: m.context_window } : {}) })),
    }));
    return Response.json({ harnesses, cwds: [] });
  }
  ensureSessionWatcher();
  try {
    if (new URL(request.url).searchParams.get("cwds") === "0") {
      return Response.json({ harnesses: harnessCatalog(), cwds: [], runAsServers: runAsServerKeys() });
    }
    // runAsServers: where workspace settings may list people (servers with their own unix user).
    return Response.json({ ...(await sessionCatalog()), runAsServers: runAsServerKeys() });
  } catch (err) {
    return sessionErrorResponse(err);
  }
}
