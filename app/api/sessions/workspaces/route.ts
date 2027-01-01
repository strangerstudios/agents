import { canUseSessions, requireSessionsUser } from "@/lib/sessions/guard";
import { listWorkspaces } from "@/lib/workspaces";
import { publicSessionsConfig, readSessionsConfig } from "@/lib/sessions/workspace-config";

/**
 * Workspaces the caller may run sessions in: every ready one that runs a harness for
 * admins, those whose `sessions.users` lists them for everyone else. Non-admins get
 * no folders and no user lists. A `sessions:start` key may call this.
 */
export async function GET(request: Request) {
  const guard = await requireSessionsUser(request, { scope: "sessions:start" });
  if (guard instanceof Response) return guard;
  const rows = listWorkspaces()
    .filter((w) => w.status === "ready" && readSessionsConfig(w).harnesses.some((h) => h.id !== "chat") && canUseSessions(w, guard))
    .map((w) => {
      const cfg = readSessionsConfig(w);
      return {
        id: w.id,
        name: w.name,
        kind: w.kind,
        status: w.status,
        agent_id: w.agent_id,
        sessions: guard.isAdmin ? cfg : publicSessionsConfig(cfg),
        ...(guard.isAdmin ? { root_path: w.root_path } : {}),
      };
    });
  return Response.json({ workspaces: rows });
}
