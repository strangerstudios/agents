/**
 * Smart titles pass (chat.smart_titles): after a chat's first real prompt, one
 * fire-and-forget pass names the chat and checks whether it belongs in another
 * project. Results land on the thread row and reach the client through the
 * inbox stream. Never throws into the caller.
 */
import { generateText } from "ai";
import { getDb, getThread, updateThread, type DbThread } from "./db";
import { isFeatureEnabled } from "./features";
import { getLanguageModel } from "./providers";
import { getChatClassifierModelId, getClassifierModelId, isClassifierAvailable } from "./models";
import { decide, decisionsReachable, isDecisionsModel } from "./decisions";
import { publishInboxChange } from "./inbox-events";
import { claimTitleAttempt, passIsCurrent, titleGeneration } from "./smart-titles-gen";
import { getAgent } from "./agents";
import { getWorkspace } from "./workspaces";
import { workspaceIsOrchestrator } from "./sessions/workspace-config";
import {
  MIN_ORCHESTRATOR_SCOPE_UNITS,
  RECENT_TITLES,
  SCOPE_MAX_ITEMS,
  buildScopeProjectChatPrompt,
  buildScopeProjectDecisionRequest,
  buildScopeTitlePrompt,
  hasScope,
  isMultiProjectScope,
  orchestratorWorkUnitCount,
  projectScopeSignature,
  scopeAlreadyTitled,
  scopeCooldownActive,
  scopeProjectAlreadyChecked,
  scopeProjectCooldownActive,
  scopeSignature,
  unanimousWorkerProjectId,
  type OrchestratorProjectScope,
  type OrchestratorScope,
  type ScopeProjectState,
  type ScopeTitleState,
  buildProjectChatPrompt,
  buildProjectDecisionRequest,
  buildRefineTitlePrompt,
  buildTitlePrompt,
  cleanGeneratedTitle,
  cleanPromptForTitle,
  cleanReplyForTitle,
  hasAlternative,
  parseProjectChatReply,
  parseProjectDecision,
  projectCandidates,
  projectToSuggest,
  type ProjectCandidate,
} from "./smart-titles";

export const SMART_TITLES_FEATURE = "chat.smart_titles";

/** Passes in flight, keyed by thread and title generation so the first prompt after a reset gets its own. */
const running = new Set<string>();

/** Start the pass for a chat's first real prompt. Returns immediately. */
export function runSmartTitlesPass(threadId: string, promptText: string): void {
  let key: string;
  let gen: number;
  try {
    if (!isFeatureEnabled(SMART_TITLES_FEATURE)) return;
    gen = titleGeneration(threadId);
    key = `${threadId}:${gen}`;
    if (running.has(key)) return;
  } catch {
    return;
  }
  running.add(key);
  void smartTitlesPass(threadId, promptText, gen)
    .catch((err) => console.warn(`[smart-titles] pass failed for ${threadId}:`, err instanceof Error ? err.message : err))
    .finally(() => running.delete(key));
}

async function smartTitlesPass(threadId: string, promptText: string, gen: number): Promise<void> {
  const thread = getThread(threadId);
  const prompt = cleanPromptForTitle(promptText);
  if (!thread || !prompt) return;
  const orchestrator = isOrchestratorThread(thread);
  // title_smart 1 = named from the prompt, 2 = refined from the first reply; either means done here.
  // Orchestrators span many topics, so the first message never names or files them; see the scope passes below.
  const wantTitle = thread.title_manual !== 1 && !thread.title_smart && !orchestrator;
  // Projects off: no project check, and the chat stays unchecked so it gets one if they come back.
  const wantProject = !thread.project_checked_at && isFeatureEnabled("projects") && !orchestrator;
  if (!wantTitle && !wantProject) return;
  // Claimed up front so a retry or regenerate of the first turn doesn't ask twice.
  if (wantProject) updateThread(threadId, { projectCheckedAt: new Date().toISOString() });

  let changed = false;
  let title: string | null = null;
  // Availability first, so an install without a classifier doesn't burn attempts.
  if (wantTitle && isClassifierAvailable(getChatClassifierModelId()) && claimTitleAttempt(threadId, gen)) {
    try {
      title = await generateTitle(thread, prompt);
      const now = getThread(threadId);
      // A rename while the model ran wins (title_manual); a reset bumped the generation and has its own pass.
      if (title && now && passIsCurrent(threadId, gen) && now.title_manual !== 1 && !now.title_smart) {
        updateThread(threadId, { title, titleManual: false, titleSmart: true });
        changed = true;
      }
    } catch (err) {
      console.warn(`[smart-titles] title failed for ${threadId}:`, err instanceof Error ? err.message : err);
    }
  }

  if (wantProject) {
    try {
      const suggestion = await suggestProject(thread, prompt, title);
      const now = getThread(threadId);
      // A suggestion based on a prompt the user has since reset away is dropped.
      if (suggestion && now && passIsCurrent(threadId, gen) && now.project_id !== suggestion) {
        updateThread(threadId, { projectSuggestion: suggestion });
        changed = true;
      }
    } catch (err) {
      console.warn(`[smart-titles] project check failed for ${threadId}:`, err instanceof Error ? err.message : err);
    }
  }

  if (changed) publishInboxChange(threadId);
}

/** Refines in flight, keyed like `running`. */
const refining = new Set<string>();

/**
 * After a chat's first reply: retitle it from the prompt and the reply, unless the user
 * named it. Runs once per chat (title_smart 2 marks it). Returns immediately.
 */
export function runTitleRefinePass(threadId: string, promptText: string, replyText: string): void {
  let key: string;
  let gen: number;
  try {
    if (!isFeatureEnabled(SMART_TITLES_FEATURE)) return;
    gen = titleGeneration(threadId);
    key = `${threadId}:${gen}`;
    if (refining.has(key)) return;
  } catch {
    return;
  }
  refining.add(key);
  void refineTitle(threadId, promptText, replyText, gen)
    .catch((err) => console.warn(`[smart-titles] refine failed for ${threadId}:`, err instanceof Error ? err.message : err))
    .finally(() => refining.delete(key));
}

async function refineTitle(threadId: string, promptText: string, replyText: string, gen: number): Promise<void> {
  const thread = getThread(threadId);
  const prompt = cleanPromptForTitle(promptText);
  const reply = cleanReplyForTitle(replyText);
  if (!thread || !prompt || !reply) return;
  if (thread.title_manual === 1 || thread.title_smart === 2 || !thread.title || thread.title === "New chat") return;
  if (isOrchestratorThread(thread)) return;
  const modelId = getChatClassifierModelId();
  if (!isClassifierAvailable(modelId) || !claimTitleAttempt(threadId, gen)) return;
  const { text } = await generateText({
    model: await getLanguageModel(modelId),
    temperature: 0,
    maxOutputTokens: 40,
    abortSignal: AbortSignal.timeout(20_000),
    prompt: buildRefineTitlePrompt({ prompt, reply, previousTitle: thread.title, ...titleContext(thread) }),
  });
  const title = cleanGeneratedTitle(text);
  const now = getThread(threadId);
  // A rename or reset while the model ran wins.
  if (!title || !now || !passIsCurrent(threadId, gen) || now.title_manual === 1 || now.title_smart === 2) return;
  updateThread(threadId, { title, titleManual: false, titleSmart: 2 });
  if (title !== now.title) publishInboxChange(threadId);
}

/**
 * True for an orchestrator chat while the orchestrator flag is on (what the inbox icon marks): in an
 * Orchestrator workspace and not itself a managed worker, since workers often run in that workspace too.
 */
function isOrchestratorThread(thread: DbThread): boolean {
  return isFeatureEnabled("orchestrator") && !!thread.workspace_id && workspaceIsOrchestrator(getWorkspace(thread.workspace_id))
    && !getDb().prepare("SELECT 1 FROM orchestrator_workers WHERE worker_thread_id = ? LIMIT 1").get(thread.id);
}

const sg = globalThis as typeof globalThis & {
  __agentsScopeTitleState?: Map<string, ScopeTitleState>;
  __agentsScopeProjectState?: Map<string, ScopeProjectState>;
};
/** Scope-title bookkeeping per orchestrator thread (see ScopeTitleState). */
const scopeState: Map<string, ScopeTitleState> = (sg.__agentsScopeTitleState ??= new Map());
/** Scope-project bookkeeping per orchestrator thread (see ScopeProjectState). */
const scopeProjectState: Map<string, ScopeProjectState> = (sg.__agentsScopeProjectState ??= new Map());
const scoping = new Set<string>();
const scopingProject = new Set<string>();

/** Forget scope-title bookkeeping (tests). */
export function resetScopeTitleMarks(): void {
  scopeState.clear();
}

/** Forget scope-project bookkeeping (tests). */
export function resetScopeProjectMarks(): void {
  scopeProjectState.clear();
}

/** SQLite or ISO stamp in one comparable shape (what inbox-state's isArchived compares). */
const SQL_STAMP = (col: string) => `replace(replace(${col}, 'T', ' '), 'Z', '')`;

/** What an orchestrator thread coordinates now: newest objectives, open top-level tasks, active workers. */
export function orchestratorScope(threadId: string): OrchestratorScope {
  const db = getDb();
  const objectives = (db.prepare(
    "SELECT text FROM orchestrator_objectives WHERE orchestrator_thread_id = ? ORDER BY seq DESC LIMIT 3",
  ).all(threadId) as Array<{ text: string }>).map((r) => r.text);
  const tasks = (db.prepare(
    `SELECT title FROM orchestrator_tasks
      WHERE orchestrator_thread_id = ? AND parent_id IS NULL AND status NOT IN ('done', 'cancelled')
      ORDER BY created_at DESC, rowid DESC LIMIT ?`,
  ).all(threadId, SCOPE_MAX_ITEMS) as Array<{ title: string }>).map((r) => r.title);
  // Archived (no reply since archiving) and untitled workers are filtered in SQL, so a long-lived
  // orchestrator with hundreds of finished workers reads only the few it shows.
  const workers = db.prepare(
    `SELECT t.title, w.name AS workspace, p.name AS project
       FROM orchestrator_workers ow
       JOIN threads t ON t.id = ow.worker_thread_id
       LEFT JOIN thread_marks m ON m.thread_id = ow.worker_thread_id AND m.user_id = ow.user_id
       LEFT JOIN workspaces w ON w.id = t.workspace_id
       LEFT JOIN projects p ON p.id = t.project_id
      WHERE ow.orchestrator_thread_id = ?
        AND t.title IS NOT NULL AND t.title != '' AND t.title != 'New chat'
        AND (m.archived_at IS NULL OR m.archived_at = ''
             OR (t.last_reply_at IS NOT NULL AND ${SQL_STAMP("t.last_reply_at")} > ${SQL_STAMP("m.archived_at")}))
      ORDER BY COALESCE(t.last_reply_at, t.updated_at) DESC
      LIMIT ?`,
  ).all(threadId, SCOPE_MAX_ITEMS) as Array<{ title: string; workspace: string | null; project: string | null }>;
  return { objectives, tasks, workers };
}

/** The scope-title model call: takes the prompt, resolves to the model's raw reply. */
export type ScopeTitleGenerator = (prompt: string) => Promise<string>;

/**
 * Orchestrator scope title: after an orchestrator turn, name the chat from what it coordinates
 * (objectives, task ledger, active workers), never from its first message. Same classifier as the
 * other title passes; a model call is attempted at most every SCOPE_TITLE_MIN_INTERVAL_MS and only
 * when the scope differs from the last one titled, and a manual title always wins. Returns immediately.
 */
export function runOrchestratorScopeTitlePass(threadId: string, now = Date.now()): void {
  try {
    if (!isFeatureEnabled(SMART_TITLES_FEATURE) || scoping.has(threadId)) return;
    const modelId = getChatClassifierModelId();
    if (!isClassifierAvailable(modelId)) return;
    scoping.add(threadId);
    void orchestratorScopeTitleStep(threadId, now, async (prompt) => {
      const { text } = await generateText({
        model: await getLanguageModel(modelId),
        temperature: 0,
        maxOutputTokens: 40,
        abortSignal: AbortSignal.timeout(20_000),
        prompt,
      });
      return text;
    })
      .catch((err) => console.warn(`[smart-titles] scope title failed for ${threadId}:`, err instanceof Error ? err.message : err))
      .finally(() => scoping.delete(threadId));
  } catch (err) {
    console.warn(`[smart-titles] scope title skipped for ${threadId}:`, err instanceof Error ? err.message : err);
  }
}

/**
 * One scope-title step with the model call injected (tests drive it directly). Resolves to the
 * title written, or null when nothing was due or written; rejects when the model call fails,
 * leaving the scope untitled so the next step after the cooldown retries it.
 */
export async function orchestratorScopeTitleStep(threadId: string, now: number, generate: ScopeTitleGenerator): Promise<string | null> {
  const thread = getThread(threadId);
  if (!thread || thread.title_manual === 1 || !isOrchestratorThread(thread)) return null;
  const gen = titleGeneration(threadId);
  const state = scopeState.get(threadId);
  // Cooldown first: a busy orchestrator's turns don't even read its scope between attempts.
  if (scopeCooldownActive(state, gen, now)) return null;
  const scope = orchestratorScope(threadId);
  if (!hasScope(scope)) return null;
  const sig = scopeSignature(scope);
  if (scopeAlreadyTitled(state, gen, sig)) return null;
  // The attempt starts the cooldown; only a success records the signature.
  const titledSig = state && state.gen === gen ? state.titledSig : null;
  scopeState.set(threadId, { gen, attemptAt: now, titledSig });
  const text = await generate(buildScopeTitlePrompt({ scope, previousTitle: thread.title_smart ? thread.title : null }));
  const title = cleanGeneratedTitle(text);
  const after = getThread(threadId);
  // A rename or reset while the model ran wins.
  if (!title || !after || !passIsCurrent(threadId, gen) || after.title_manual === 1) return null;
  scopeState.set(threadId, { gen, attemptAt: now, titledSig: sig });
  if (title === after.title && after.title_smart) return null;
  updateThread(threadId, { title, titleManual: false, titleSmart: 2 });
  publishInboxChange(threadId);
  return title;
}

/** What an orchestrator coordinates for project checks: objectives, non-cancelled/non-suggested top-level tasks, active workers. */
export function orchestratorProjectScope(threadId: string, userId?: number): OrchestratorProjectScope {
  const db = getDb();
  const ownerId = userId ?? getThread(threadId)?.user_id ?? 0;
  const objectives = (db.prepare(
    "SELECT text FROM orchestrator_objectives WHERE orchestrator_thread_id = ? ORDER BY seq DESC LIMIT 3",
  ).all(threadId) as Array<{ text: string }>).map((r) => r.text);
  const tasks = (db.prepare(
    `SELECT title, status, project, worker_thread_id
       FROM orchestrator_tasks
      WHERE orchestrator_thread_id = ? AND parent_id IS NULL
        AND status != 'cancelled' AND suggested = 0
      ORDER BY created_at DESC, rowid DESC`,
  ).all(threadId) as Array<{ title: string; status: string; project: string | null; worker_thread_id: string | null }>).map((r) => ({
    title: r.title,
    status: r.status,
    project: r.project,
    workerThreadId: r.worker_thread_id,
  }));
  // Active (unarchived) linked workers — same unarchived rule as orchestratorScope, keeping untitled workers for project counts.
  const workers = (db.prepare(
    `SELECT t.id, t.title, t.project_id, w.name AS workspace, p.name AS project_name,
            CASE WHEN p.id IS NOT NULL THEN 1 ELSE 0 END AS project_owned
       FROM orchestrator_workers ow
       JOIN threads t ON t.id = ow.worker_thread_id
       LEFT JOIN thread_marks m ON m.thread_id = ow.worker_thread_id AND m.user_id = ow.user_id
       LEFT JOIN workspaces w ON w.id = t.workspace_id
       LEFT JOIN projects p ON p.id = t.project_id AND p.user_id = ?
      WHERE ow.orchestrator_thread_id = ?
        AND (m.archived_at IS NULL OR m.archived_at = ''
             OR (t.last_reply_at IS NOT NULL AND ${SQL_STAMP("t.last_reply_at")} > ${SQL_STAMP("m.archived_at")}))
      ORDER BY COALESCE(t.last_reply_at, t.updated_at) DESC`,
  ).all(ownerId, threadId) as Array<{
    id: string;
    title: string;
    project_id: string | null;
    workspace: string | null;
    project_name: string | null;
    project_owned: number;
  }>).map((r) => ({
    id: r.id,
    title: r.title ?? "",
    workspace: r.workspace,
    projectId: r.project_id,
    projectName: r.project_name,
    projectOwned: r.project_owned === 1,
  }));
  return { objectives, tasks, workers };
}

export type ScopeProjectClassifierInput = {
  scope: OrchestratorProjectScope;
  title: string | null;
  candidates: ProjectCandidate[];
};

/** The scope-project classifier call: takes scope + candidates, resolves to a candidate project id or null. */
export type ScopeProjectClassifier = (input: ScopeProjectClassifierInput) => Promise<string | null>;

function isProjectClassifierAvailable(): boolean {
  const classifierId = getClassifierModelId();
  if (isDecisionsModel(classifierId) && decisionsReachable()) return true;
  return isClassifierAvailable(getChatClassifierModelId());
}

/**
 * Orchestrator scope project suggestion: after an orchestrator turn, suggest a project only when
 * coordinated scope (>= 2 distinct work units) coheres around one project, and clear stale
 * suggestions when scope becomes multi-project. Runs independently of manual titles. Returns immediately.
 */
export function runOrchestratorScopeProjectPass(threadId: string, now = Date.now()): void {
  try {
    if (!isFeatureEnabled(SMART_TITLES_FEATURE) || !isFeatureEnabled("projects") || scopingProject.has(threadId)) return;
    const classifier = isProjectClassifierAvailable() ? classifyScopeProject : null;
    scopingProject.add(threadId);
    void orchestratorScopeProjectStep(threadId, now, classifier)
      .catch((err) => console.warn(`[smart-titles] scope project failed for ${threadId}:`, err instanceof Error ? err.message : err))
      .finally(() => scopingProject.delete(threadId));
  } catch (err) {
    console.warn(`[smart-titles] scope project skipped for ${threadId}:`, err instanceof Error ? err.message : err);
  }
}

/**
 * One scope-project step with the classifier injected (tests drive it directly). Resolves to the
 * suggested project id written, or null when gated, unchanged, or cleared; rejects when the
 * classifier fails so the next step after the cooldown retries it.
 */
export async function orchestratorScopeProjectStep(
  threadId: string,
  now: number,
  classify: ScopeProjectClassifier | null,
): Promise<string | null> {
  if (!isFeatureEnabled("projects")) return null;
  const thread = getThread(threadId);
  if (!thread || !isOrchestratorThread(thread)) return null;
  // Respect explicit user placement or dismissal.
  if (thread.project_id != null && thread.project_id !== "") return null;
  if (thread.project_suggestion_dismissed === 1) return null;

  const gen = titleGeneration(threadId);
  const state = scopeProjectState.get(threadId);
  const scope = orchestratorProjectScope(threadId, thread.user_id);
  const sig = projectScopeSignature(scope);
  if (scopeProjectAlreadyChecked(state, gen, sig)) return null;

  const prevAttemptAt = state && state.gen === gen ? state.attemptAt : null;

  // Deterministic multi-project veto: never classify, and clear any stale suggestion.
  if (isMultiProjectScope(scope)) {
    scopeProjectState.set(threadId, { gen, attemptAt: prevAttemptAt, checkedSig: sig });
    if (thread.project_suggestion != null) {
      updateThread(threadId, { projectSuggestion: null });
      publishInboxChange(threadId);
    }
    return null;
  }

  // Require at least 2 distinct work units before suggesting a project.
  if (orchestratorWorkUnitCount(scope) < MIN_ORCHESTRATOR_SCOPE_UNITS) return null;

  // Deterministic unanimous explicit worker project: all units are active workers in one owned project.
  const unanimous = unanimousWorkerProjectId(scope);
  if (unanimous) {
    scopeProjectState.set(threadId, { gen, attemptAt: prevAttemptAt, checkedSig: sig });
    if (thread.project_suggestion !== unanimous) {
      updateThread(threadId, { projectSuggestion: unanimous });
      publishInboxChange(threadId);
      return unanimous;
    }
    return null;
  }

  // Classifier path: enforce cooldown and require an available classifier + eligible project candidates.
  if (!classify || scopeProjectCooldownActive(state, gen, now)) return null;
  const candidates = projectCandidates(userProjects(thread.user_id, thread.id), null);
  if (!hasAlternative(candidates, null)) return null;

  // The attempt starts the cooldown; only a completed classification records checkedSig.
  const prevCheckedSig = state && state.gen === gen ? state.checkedSig : null;
  scopeProjectState.set(threadId, { gen, attemptAt: now, checkedSig: prevCheckedSig });
  // Never pass the client's first-message placeholder title into the scope classifier.
  const safeTitle = thread.title_manual === 1 || thread.title_smart ? thread.title : null;
  const suggestion = await classify({ scope, title: safeTitle, candidates });

  const after = getThread(threadId);
  // A user filing, dismissal, or reset while the classifier ran wins.
  if (!after || !passIsCurrent(threadId, gen) || (after.project_id != null && after.project_id !== "") || after.project_suggestion_dismissed === 1) {
    return null;
  }
  scopeProjectState.set(threadId, { gen, attemptAt: now, checkedSig: sig });

  const validSuggestion = suggestion && candidates.some((c) => c.id === suggestion) ? suggestion : null;
  if (validSuggestion) {
    if (after.project_suggestion !== validSuggestion) {
      updateThread(threadId, { projectSuggestion: validSuggestion });
      publishInboxChange(threadId);
      return validSuggestion;
    }
    return null;
  }
  if (after.project_suggestion != null) {
    updateThread(threadId, { projectSuggestion: null });
    publishInboxChange(threadId);
  }
  return null;
}

async function classifyScopeProject({ scope, title, candidates }: ScopeProjectClassifierInput): Promise<string | null> {
  const ids = candidates.map((p) => p.id);
  const input = { scope, title, candidates };

  const classifierId = getClassifierModelId();
  let decisionsErr: unknown = null;
  if (isDecisionsModel(classifierId) && decisionsReachable()) {
    try {
      const { state, questions } = buildScopeProjectDecisionRequest(input);
      const { answers } = await decide({ modelId: classifierId, state, questions, timeoutMs: 5000 });
      return projectToSuggest(parseProjectDecision(answers, null, ids), null, "decisions");
    } catch (err) {
      decisionsErr = err;
      console.warn(`[smart-titles] Decisions scope project classifier ${classifierId} failed, using chat classifier:`, err instanceof Error ? err.message : err);
    }
  }

  const chatId = getChatClassifierModelId();
  if (!isClassifierAvailable(chatId)) {
    if (decisionsErr) throw decisionsErr;
    return null;
  }
  const { text } = await generateText({
    model: await getLanguageModel(chatId),
    temperature: 0,
    maxOutputTokens: 80,
    abortSignal: AbortSignal.timeout(20_000),
    prompt: buildScopeProjectChatPrompt(input),
  });
  return projectToSuggest(parseProjectChatReply(text, ids), null, "chat");
}

function titleContext(thread: DbThread) {
  const project = thread.project_id
    ? (getDb().prepare("SELECT name FROM projects WHERE id = ?").get(thread.project_id) as { name: string } | undefined)
    : undefined;
  return {
    agentName: thread.agent_id ? getAgent(thread.agent_id)?.name : null,
    workspaceName: thread.workspace_id ? getWorkspace(thread.workspace_id)?.name : null,
    projectName: project?.name ?? null,
    recentTitles: recentTitles(thread.user_id, thread.project_id, thread.id),
  };
}

function recentTitles(userId: number, projectId: string | null, exceptId: string): string[] {
  const rows = getDb()
    .prepare(
      `SELECT title FROM threads
        WHERE user_id = ? AND ${projectId ? "project_id = ?" : "project_id IS NULL"} AND id != ?
          AND title IS NOT NULL AND title != 'New chat'
        ORDER BY updated_at DESC LIMIT ?`,
    )
    .all(...(projectId ? [userId, projectId, exceptId, RECENT_TITLES] : [userId, exceptId, RECENT_TITLES])) as Array<{ title: string }>;
  return rows.map((r) => r.title);
}

async function generateTitle(thread: DbThread, prompt: string): Promise<string | null> {
  const modelId = getChatClassifierModelId();
  if (!isClassifierAvailable(modelId)) return null;
  const { text } = await generateText({
    model: await getLanguageModel(modelId),
    temperature: 0,
    maxOutputTokens: 40,
    abortSignal: AbortSignal.timeout(20_000),
    prompt: buildTitlePrompt({ prompt, ...titleContext(thread) }),
  });
  return cleanGeneratedTitle(text);
}

function userProjects(userId: number, exceptId: string): ProjectCandidate[] {
  const db = getDb();
  const projects = db
    .prepare("SELECT id, name, description FROM projects WHERE user_id = ?")
    .all(userId) as Array<{ id: string; name: string; description: string | null }>;
  const counts = new Map(
    (db.prepare("SELECT project_id, COUNT(*) AS n FROM threads WHERE user_id = ? AND project_id IS NOT NULL AND id != ? GROUP BY project_id")
      .all(userId, exceptId) as Array<{ project_id: string; n: number }>).map((r) => [r.project_id, r.n]),
  );
  return projects.map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    chatCount: counts.get(p.id) ?? 0,
    recentTitles: (counts.get(p.id) ?? 0) > 0 ? recentTitles(userId, p.id, exceptId) : [],
  }));
}

async function suggestProject(thread: DbThread, prompt: string, title: string | null): Promise<string | null> {
  const current = thread.project_id;
  const candidates = projectCandidates(userProjects(thread.user_id, thread.id), current);
  if (!hasAlternative(candidates, current)) return null;
  const ids = candidates.map((p) => p.id);
  const input = { prompt, title, currentProjectId: current, candidates };

  const classifierId = getClassifierModelId();
  if (isDecisionsModel(classifierId) && decisionsReachable()) {
    try {
      const { state, questions } = buildProjectDecisionRequest(input);
      const { answers } = await decide({ modelId: classifierId, state, questions, timeoutMs: 5000 });
      return projectToSuggest(parseProjectDecision(answers, current, ids), current, "decisions");
    } catch (err) {
      console.warn(`[smart-titles] Decisions classifier ${classifierId} failed, using chat classifier:`, err instanceof Error ? err.message : err);
    }
  }

  const chatId = getChatClassifierModelId();
  if (!isClassifierAvailable(chatId)) return null;
  const { text } = await generateText({
    model: await getLanguageModel(chatId),
    temperature: 0,
    maxOutputTokens: 80,
    abortSignal: AbortSignal.timeout(20_000),
    prompt: buildProjectChatPrompt(input),
  });
  return projectToSuggest(parseProjectChatReply(text, ids), current, "chat");
}
