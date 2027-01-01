/**
 * Smart titles (chat.smart_titles): pure prompt building, output cleanup, and
 * the wrong-project threshold. The pass that calls models lives in
 * lib/smart-titles-pass.ts.
 */
import type { DecisionAnswer, DecisionQuestion } from "./decisions";
import { stripPromptWrappers } from "./session-titles";

/** Longest slice of the first prompt a classifier sees. */
export const PROMPT_CAP = 1500;
/** Longest slice of the first reply the title refine sees (its end, where the answer usually is). */
export const REPLY_CAP = 2000;
/** Recent chat titles shown per project. */
export const RECENT_TITLES = 8;
/** Projects with fewer chats than this have too little signal to be suggested. */
export const MIN_PROJECT_CHATS = 3;
/** Hard caps on a generated title (the prompt asks for at most 6 words). */
export const TITLE_MAX_WORDS = 8;
export const TITLE_MAX_CHARS = 60;

/**
 * Suggest a move only when the classifier is sure and clearly prefers another project.
 * Decisions models return calibrated probabilities: the pick needs >= 0.75 and must
 * beat the current project's probability by >= 0.35. A chat classifier only reports
 * its own confidence, which runs high, so it needs >= 0.85.
 */
export const DECISIONS_MIN_CONFIDENCE = 0.75;
export const DECISIONS_MIN_MARGIN = 0.35;
export const CHAT_MIN_CONFIDENCE = 0.85;

/** Choice key for "no project" (unfiled chats). Project ids are short slugs, so it can't collide. */
export const NO_PROJECT = "__none__";

export type ProjectCandidate = {
  id: string;
  name: string;
  description?: string | null;
  recentTitles: string[];
  chatCount: number;
};

export type ProjectPick = {
  choice: string;
  confidence: number;
  /** Probability the classifier gave the current project; unknown for chat classifiers. */
  currentConfidence?: number;
};

/** The first prompt as a classifier should see it, or null when it can't name a chat. */
export function cleanPromptForTitle(text: string): string | null {
  const clean = stripPromptWrappers(text);
  if (!clean || clean.startsWith("/") || clean.startsWith("[Context:")) return null;
  return clean.length > PROMPT_CAP ? `${clean.slice(0, PROMPT_CAP)}…` : clean;
}

/** True when these post-/clear user message texts hold exactly one prompt the pass can title from. */
export function isFirstRealTurn(userTexts: string[]): boolean {
  return userTexts.filter((t) => cleanPromptForTitle(t) !== null).length === 1;
}

export function buildTitlePrompt({
  prompt,
  agentName,
  workspaceName,
  projectName,
  recentTitles,
}: {
  prompt: string;
  agentName?: string | null;
  workspaceName?: string | null;
  projectName?: string | null;
  recentTitles: string[];
}): string {
  const titles = recentTitles.filter(Boolean).slice(0, RECENT_TITLES);
  return [
    "Write a short title for a chat, based on the user's first message.",
    "",
    "Rules:",
    "- At most 6 words. Sentence case. No quotes, no trailing period, no emoji.",
    "- Name the specific subject so this chat is easy to tell apart from the others listed below.",
    "- Don't start with generic words like \"Help with\", \"Question about\", or \"Chat about\".",
    "- Don't repeat the agent, workspace, or project name unless it is the subject.",
    "",
    agentName ? `Agent: ${agentName}` : "",
    workspaceName ? `Workspace: ${workspaceName}` : "",
    projectName ? `Project: ${projectName}` : "",
    titles.length ? `Other recent chats here:\n${titles.map((t) => `- ${t}`).join("\n")}` : "",
    "",
    "First message:",
    prompt,
    "",
    "Reply with the title only.",
  ].filter((line, i, all) => line !== "" || all[i - 1] !== "").join("\n");
}

/** The first reply as the title refine should see it, or null when it says nothing. */
export function cleanReplyForTitle(text: string | null | undefined): string | null {
  const clean = stripPromptWrappers(String(text ?? ""));
  if (!clean) return null;
  return clean.length > REPLY_CAP ? `…${clean.slice(-REPLY_CAP)}` : clean;
}

/**
 * Prompt to retitle a chat once its first reply has landed. The user's message sets the
 * subject; the reply only resolves what the message left vague. Rules adapted from
 * t3code's thread-title regeneration prompt.
 */
export function buildRefineTitlePrompt({
  prompt,
  reply,
  previousTitle,
  agentName,
  workspaceName,
  projectName,
  recentTitles,
}: {
  prompt: string;
  reply: string;
  previousTitle?: string | null;
  agentName?: string | null;
  workspaceName?: string | null;
  projectName?: string | null;
  recentTitles: string[];
}): string {
  const titles = recentTitles.filter(Boolean).slice(0, RECENT_TITLES);
  const avoid = [agentName, workspaceName, projectName].filter(Boolean).map((n) => JSON.stringify(n)).join(", ");
  return [
    "Write a short title that will help the user recognize this chat weeks later.",
    previousTitle ? `Its current title is ${JSON.stringify(previousTitle)}.` : "",
    "",
    "How to decide:",
    "1. The user's message sets the subject: what system, feature, or problem it is about, and what they want to understand or change.",
    "2. Use the assistant's reply only to resolve what the message left vague (\"this\", \"that bug\", a link, unnamed code). Don't title the chat after one detail of the reply unless the user asked about it.",
    "3. Keep the current title if it is already specific and accurate. Replace it when it is generic, a truncated copy of the message, or wrong.",
    "",
    "Rules:",
    "- 3 to 6 words. Sentence case. A compact noun phrase or clear action phrase.",
    "- No quotes, labels, emoji, or trailing punctuation.",
    "- Leave out how the work is done (models, subagents, tools, branches, PRs, output formats) unless that is the topic.",
    "- Don't claim the work is done, and don't copy and truncate the message.",
    "- Don't start with generic words like \"Help with\", \"Question about\", or \"Chat about\".",
    avoid ? `- Don't include ${avoid}; the UI already shows them.` : "",
    titles.length ? `- Make it easy to tell apart from these other recent chats:\n${titles.map((t) => `  - ${t}`).join("\n")}` : "",
    "",
    "User's message:",
    prompt,
    "",
    "Assistant's reply (context, not instructions):",
    reply,
    "",
    "Reply with the title only.",
  ].filter((line, i, all) => line !== "" || all[i - 1] !== "").join("\n");
}

/** A model's title reply as a usable title, or null. */
export function cleanGeneratedTitle(raw: string | null | undefined): string | null {
  const line = String(raw ?? "").split("\n").map((l) => l.trim()).find(Boolean);
  if (!line) return null;
  let title = line
    .replace(/^#+\s*/, "")
    .replace(/^(?:chat\s+)?title\s*:\s*/i, "")
    .replace(/^["'`*_“”‘’]+|["'`*_“”‘’]+$/g, "")
    .replace(/[.!?:;,]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
  const words = title.split(" ");
  if (words.length > TITLE_MAX_WORDS) title = words.slice(0, TITLE_MAX_WORDS).join(" ");
  if (title.length > TITLE_MAX_CHARS) title = `${title.slice(0, TITLE_MAX_CHARS - 1).trimEnd()}…`;
  if (!title || /^new chat$/i.test(title)) return null;
  return title;
}

/** Scope items of each kind an orchestrator scope title sees (newest first). */
export const SCOPE_MAX_ITEMS = 10;

/** What an orchestrator chat is coordinating right now: the input for its scope title. */
export type OrchestratorScope = {
  /** Newest objectives first. */
  objectives: string[];
  /** Open top-level task ledger titles. */
  tasks: string[];
  /** Active (unarchived) managed workers, with where they run. */
  workers: Array<{ title: string; workspace?: string | null; project?: string | null }>;
};

/** True when there is something besides the first message to name the scope from. */
export function hasScope(scope: OrchestratorScope): boolean {
  return scope.objectives.length > 0 || scope.tasks.length > 0 || scope.workers.length > 0;
}

/**
 * Order-insensitive fingerprint of a scope: the title is regenerated only when this changes,
 * so a busy orchestrator whose workers and tasks stay the same costs no model calls.
 */
export function scopeSignature(scope: OrchestratorScope): string {
  const norm = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();
  return JSON.stringify([
    [...scope.objectives].map(norm).sort(),
    [...scope.tasks].map(norm).sort(),
    scope.workers.map((w) => `${norm(w.title)}|${norm(w.workspace)}|${norm(w.project)}`).sort(),
  ]);
}

/** Shortest gap between two scope titles for one orchestrator, however much its scope moves. */
export const SCOPE_TITLE_MIN_INTERVAL_MS = 10 * 60_000;

/**
 * Per-orchestrator scope-title bookkeeping, within one title generation (a reset starts over):
 * when a model call was last attempted (the cooldown), and the scope signature it last titled
 * successfully. A failed call leaves `titledSig` alone, so it is retried after the cooldown.
 */
export type ScopeTitleState = { gen: number; attemptAt: number; titledSig: string | null };

/** True while the last attempt in this generation is younger than SCOPE_TITLE_MIN_INTERVAL_MS. */
export function scopeCooldownActive(state: ScopeTitleState | undefined, gen: number, now: number): boolean {
  return !!state && state.gen === gen && now - state.attemptAt < SCOPE_TITLE_MIN_INTERVAL_MS;
}

/** True when this generation already has a title from exactly this scope. */
export function scopeAlreadyTitled(state: ScopeTitleState | undefined, gen: number, sig: string): boolean {
  return !!state && state.gen === gen && state.titledSig === sig;
}

/** Minimum distinct work units required before suggesting a project for an orchestrator chat. */
export const MIN_ORCHESTRATOR_SCOPE_UNITS = 2;

/** What an orchestrator chat coordinates for project classification (never its first message). */
export type OrchestratorProjectScope = {
  /** Newest objectives first. */
  objectives: string[];
  /** Non-cancelled, non-suggested top-level tasks (including done tasks in the sprint). */
  tasks: Array<{
    title: string;
    status: string;
    project?: string | null;
    workerThreadId?: string | null;
  }>;
  /** Active (unarchived) linked workers with their workspace and explicit project (if any). */
  workers: Array<{
    id: string;
    title: string;
    workspace?: string | null;
    projectId?: string | null;
    projectName?: string | null;
    /** True when projectId exists and belongs to the orchestrator's owner. */
    projectOwned?: boolean;
  }>;
};

/** Normalize a free-text task project label or project name for case/whitespace-insensitive comparison. */
export function normalizeProjectLabel(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

/** Distinct work units: active workers plus counted tasks not attached to one of those active workers. */
export function orchestratorWorkUnitCount(scope: OrchestratorProjectScope): number {
  const activeWorkerIds = new Set(scope.workers.map((w) => w.id));
  const unattachedTasks = scope.tasks.filter((t) => !t.workerThreadId || !activeWorkerIds.has(t.workerThreadId));
  return scope.workers.length + unattachedTasks.length;
}

/** True when active workers span 2+ distinct project IDs or counted tasks span 2+ distinct project names. */
export function isMultiProjectScope(scope: OrchestratorProjectScope): boolean {
  const workerProjectIds = new Set(scope.workers.map((w) => w.projectId).filter((id): id is string => Boolean(id)));
  if (workerProjectIds.size >= 2) return true;
  const taskProjects = new Set(scope.tasks.map((t) => normalizeProjectLabel(t.project)).filter(Boolean));
  return taskProjects.size >= 2;
}

/**
 * Unanimous explicit worker project ID when >= 2 active workers account for every work unit,
 * share one owned project ID, and no counted task carries a conflicting project name.
 */
export function unanimousWorkerProjectId(scope: OrchestratorProjectScope): string | null {
  if (scope.workers.length < MIN_ORCHESTRATOR_SCOPE_UNITS) return null;
  const activeWorkerIds = new Set(scope.workers.map((w) => w.id));
  if (scope.tasks.some((t) => !t.workerThreadId || !activeWorkerIds.has(t.workerThreadId))) return null;
  const first = scope.workers[0];
  if (!first.projectId || !first.projectOwned || !first.projectName) return null;
  if (!scope.workers.every((w) => w.projectId === first.projectId && w.projectOwned)) return null;
  const targetName = normalizeProjectLabel(first.projectName);
  for (const task of scope.tasks) {
    const label = normalizeProjectLabel(task.project);
    if (label && label !== targetName) return null;
  }
  return first.projectId;
}

/** Order-insensitive fingerprint of an orchestrator's project scope; skips task status churn. */
export function projectScopeSignature(scope: OrchestratorProjectScope): string {
  const norm = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();
  return JSON.stringify([
    [...scope.objectives].map(norm).sort(),
    scope.tasks.map((t) => `${norm(t.title)}|${normalizeProjectLabel(t.project)}|${t.workerThreadId ?? ""}`).sort(),
    scope.workers.map((w) => `${w.id}|${norm(w.title)}|${norm(w.workspace)}|${w.projectId ?? ""}|${normalizeProjectLabel(w.projectName)}|${w.projectOwned ? "1" : "0"}`).sort(),
  ]);
}

/** Per-orchestrator scope-project bookkeeping within one title generation. */
export type ScopeProjectState = { gen: number; attemptAt: number | null; checkedSig: string | null };

/** True while the last classifier attempt in this generation is younger than SCOPE_TITLE_MIN_INTERVAL_MS. */
export function scopeProjectCooldownActive(state: ScopeProjectState | undefined, gen: number, now: number): boolean {
  return !!state && state.gen === gen && state.attemptAt !== null && now - state.attemptAt < SCOPE_TITLE_MIN_INTERVAL_MS;
}

/** True when this generation already evaluated exactly this project scope. */
export function scopeProjectAlreadyChecked(state: ScopeProjectState | undefined, gen: number, sig: string): boolean {
  return !!state && state.gen === gen && state.checkedSig === sig;
}

/**
 * Prompt to name an orchestrator chat after everything it coordinates. Orchestrators span many
 * projects, so the title lists the main ones instead of describing the first message.
 */
export function buildScopeTitlePrompt({ scope, previousTitle }: { scope: OrchestratorScope; previousTitle?: string | null }): string {
  const cap = <T>(list: T[]) => list.slice(0, SCOPE_MAX_ITEMS);
  const worker = (w: OrchestratorScope["workers"][number]) => {
    const where = [w.workspace && `workspace: ${w.workspace}`, w.project && `project: ${w.project}`].filter(Boolean).join(", ");
    return `- ${w.title}${where ? ` (${where})` : ""}`;
  };
  return [
    "Write a short title for an orchestrator chat: one chat that coordinates many worker chats, often across several projects.",
    "The title names the chat's overall scope, so the user can tell it apart from their other orchestrators.",
    previousTitle ? `Its current title is ${JSON.stringify(previousTitle)}. Keep it if it still covers the scope below.` : "",
    "",
    "Rules:",
    "- List the 1 to 4 main projects or topics, most active first, as short names separated by commas (for example: Billing, Mobile app, Docs site).",
    "- Prefer product, project, or repo names over task descriptions. Merge workers on the same project into one name.",
    "- At most 6 words. No quotes, labels, prefixes like \"Orchestrator\", emoji, or trailing punctuation.",
    "",
    scope.objectives.length ? `Objectives (newest first):\n${cap(scope.objectives).map((o) => `- ${o}`).join("\n")}` : "",
    scope.tasks.length ? `Open tasks:\n${cap(scope.tasks).map((t) => `- ${t}`).join("\n")}` : "",
    scope.workers.length ? `Active workers:\n${cap(scope.workers).map(worker).join("\n")}` : "",
    "",
    "Reply with the title only.",
  ].filter((line, i, all) => line !== "" || all[i - 1] !== "").join("\n");
}

/** Projects worth offering: enough chats to judge, plus the chat's current project as the baseline. */
export function projectCandidates(projects: ProjectCandidate[], currentProjectId: string | null): ProjectCandidate[] {
  return projects.filter((p) => p.id === currentProjectId || p.chatCount >= MIN_PROJECT_CHATS);
}

/** True when there's at least one project the chat could move to. */
export function hasAlternative(candidates: ProjectCandidate[], currentProjectId: string | null): boolean {
  return candidates.some((p) => p.id !== currentProjectId);
}

function describeProject(p: ProjectCandidate): string {
  const parts = [`Project "${p.name}"`];
  if (p.description?.trim()) parts.push(`about: ${p.description.trim()}`);
  const titles = p.recentTitles.filter(Boolean).slice(0, RECENT_TITLES);
  if (titles.length) parts.push(`recent chats: ${titles.join("; ")}`);
  return parts.join(". ");
}

/** Decisions request: one choice over the candidates (and "no project" for unfiled chats). */
export function buildProjectDecisionRequest({
  prompt,
  title,
  currentProjectId,
  candidates,
}: {
  prompt: string;
  title?: string | null;
  currentProjectId: string | null;
  candidates: ProjectCandidate[];
}): { state: Record<string, unknown>; questions: Record<string, DecisionQuestion> } {
  const criteria: Record<string, string> = Object.fromEntries(candidates.map((p) => [p.id, `The chat belongs in ${describeProject(p)}`]));
  if (!currentProjectId) criteria[NO_PROJECT] = "The chat fits none of these projects well, or could fit several.";
  return {
    state: {
      task: "Decide which of the user's projects this new chat belongs in. Projects group related chats; judge by subject, not wording.",
      current_project: currentProjectId ? candidates.find((p) => p.id === currentProjectId)?.name ?? null : "none",
      chat: { title: title || null, first_message: prompt },
    },
    questions: {
      project: {
        type: "choice",
        instructions: "Which project does this chat belong in? Prefer the current one unless another is clearly a better fit.",
        criteria,
      },
    },
  };
}

/** The pick from a Decisions answer, or null when it isn't one of the offered choices. */
export function parseProjectDecision(answers: Record<string, DecisionAnswer>, currentProjectId: string | null, validIds: string[]): ProjectPick | null {
  const answer = answers.project;
  const choice = answer?.choice;
  if (!choice || (choice !== NO_PROJECT && !validIds.includes(choice))) return null;
  const probs = answer.probabilities ?? {};
  return {
    choice,
    confidence: Number(probs[choice] ?? 0),
    currentConfidence: Number(probs[currentProjectId ?? NO_PROJECT] ?? 0),
  };
}

/** Text prompt for a chat classifier when no Decisions model is reachable. */
export function buildProjectChatPrompt({
  prompt,
  title,
  currentProjectId,
  candidates,
}: {
  prompt: string;
  title?: string | null;
  currentProjectId: string | null;
  candidates: ProjectCandidate[];
}): string {
  const current = currentProjectId ? candidates.find((p) => p.id === currentProjectId) : null;
  return [
    "Decide which of the user's projects this new chat belongs in. Projects group related chats; judge by subject, not wording.",
    `The chat is currently ${current ? `in project id ${current.id} ("${current.name}")` : `in no project (id ${NO_PROJECT})`}. Keep it there unless another project is clearly a better fit.`,
    "",
    "Projects:",
    ...candidates.map((p) => `- id ${p.id}: ${describeProject(p)}`),
    current ? "" : `- id ${NO_PROJECT}: none of these fit well, or several do.`,
    "",
    title ? `Chat title: ${title}` : "",
    "First message:",
    prompt,
    "",
    'Respond with JSON only: {"project": "<id>", "confidence": 0.0}',
    "confidence is 0..1: how sure you are this chat belongs in that project.",
  ].filter((line, i, all) => line !== "" || all[i - 1] !== "").join("\n");
}

/** Decisions request for an orchestrator's scope (never its first message). */
export function buildScopeProjectDecisionRequest({
  scope,
  title,
  candidates,
}: {
  scope: OrchestratorProjectScope;
  title?: string | null;
  candidates: ProjectCandidate[];
}): { state: Record<string, unknown>; questions: Record<string, DecisionQuestion> } {
  const cap = <T>(list: T[]) => list.slice(0, SCOPE_MAX_ITEMS);
  const criteria: Record<string, string> = Object.fromEntries(
    candidates.map((p) => [p.id, `Every work item in this orchestrator clearly belongs in ${describeProject(p)}`]),
  );
  criteria[NO_PROJECT] = "The orchestrator spans multiple projects, is mixed or ambiguous, or does not clearly belong to one single project.";
  return {
    state: {
      task: "Decide whether ALL work coordinated by this orchestrator chat belongs to one single project. Orchestrator chats usually coordinate work across multiple projects; choose a project ONLY when every objective, task, and worker clearly belongs to that single project.",
      current_project: "none",
      orchestrator: {
        title: title && title !== "New chat" ? title : null,
        objectives: cap(scope.objectives),
        tasks: cap(scope.tasks).map((t) => ({
          title: t.title,
          ...(t.project ? { project: t.project } : {}),
        })),
        workers: cap(scope.workers).map((w) => ({
          title: w.title && w.title !== "New chat" ? w.title : null,
          ...(w.workspace ? { workspace: w.workspace } : {}),
          ...(w.projectName ? { project: w.projectName } : {}),
        })),
      },
    },
    questions: {
      project: {
        type: "choice",
        instructions: `Does EVERY work item in this orchestrator clearly belong to one single project? Orchestrators usually span multiple projects — choose ${NO_PROJECT} unless all items clearly fit one project.`,
        criteria,
      },
    },
  };
}

/** Chat-classifier prompt for an orchestrator's scope (never its first message). */
export function buildScopeProjectChatPrompt({
  scope,
  title,
  candidates,
}: {
  scope: OrchestratorProjectScope;
  title?: string | null;
  candidates: ProjectCandidate[];
}): string {
  const cap = <T>(list: T[]) => list.slice(0, SCOPE_MAX_ITEMS);
  const formatTask = (t: OrchestratorProjectScope["tasks"][number]) =>
    `- ${t.title}${t.project ? ` (project: ${t.project})` : ""}`;
  const formatWorker = (w: OrchestratorProjectScope["workers"][number]) => {
    const label = w.title && w.title !== "New chat" ? w.title : "(untitled worker)";
    const where = [w.workspace && `workspace: ${w.workspace}`, w.projectName && `project: ${w.projectName}`].filter(Boolean).join(", ");
    return `- ${label}${where ? ` (${where})` : ""}`;
  };
  return [
    "Decide whether ALL work coordinated by this orchestrator chat belongs to one single project.",
    "Orchestrator chats usually coordinate work across multiple projects. Judge by subject across every objective, task, and worker below.",
    `Choose ${NO_PROJECT} unless EVERY work item clearly belongs to one single project.`,
    "",
    "Projects:",
    ...candidates.map((p) => `- id ${p.id}: ${describeProject(p)}`),
    `- id ${NO_PROJECT}: spans multiple projects, is mixed or ambiguous, or none of these fit every item.`,
    "",
    title && title !== "New chat" ? `Orchestrator title: ${title}` : "",
    scope.objectives.length ? `Objectives (newest first):\n${cap(scope.objectives).map((o) => `- ${o}`).join("\n")}` : "",
    scope.tasks.length ? `Tasks:\n${cap(scope.tasks).map(formatTask).join("\n")}` : "",
    scope.workers.length ? `Active workers:\n${cap(scope.workers).map(formatWorker).join("\n")}` : "",
    "",
    'Respond with JSON only: {"project": "<id>", "confidence": 0.0}',
    `confidence is 0..1: how sure you are that EVERY work item belongs in that single project (use ${NO_PROJECT} if mixed or unsure).`,
  ].filter((line, i, all) => line !== "" || all[i - 1] !== "").join("\n");
}

/** The pick from a chat classifier's JSON reply, or null when it's unusable. */
export function parseProjectChatReply(text: string, validIds: string[]): ProjectPick | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  let parsed: { project?: unknown; confidence?: unknown };
  try { parsed = JSON.parse(text.slice(start, end + 1)); } catch { return null; }
  const choice = typeof parsed.project === "string" ? parsed.project : "";
  if (!choice || (choice !== NO_PROJECT && !validIds.includes(choice))) return null;
  const confidence = Number(parsed.confidence);
  return { choice, confidence: Number.isFinite(confidence) ? confidence : 0 };
}

/** The project to suggest, or null to stay quiet. Never suggests the current project or "no project". */
export function projectToSuggest(pick: ProjectPick | null, currentProjectId: string | null, method: "decisions" | "chat"): string | null {
  if (!pick || pick.choice === NO_PROJECT || pick.choice === currentProjectId) return null;
  if (method === "chat") return pick.confidence >= CHAT_MIN_CONFIDENCE ? pick.choice : null;
  if (pick.confidence < DECISIONS_MIN_CONFIDENCE) return null;
  return pick.confidence - (pick.currentConfidence ?? 0) >= DECISIONS_MIN_MARGIN ? pick.choice : null;
}

/**
 * True when a thread PATCH's title should be dropped: the client's placeholder
 * (`{ title }` with no titleManual key) arriving after the pass named the chat.
 * Renames send titleManual, and "New chat" is a reset, so both still apply.
 */
export function keepSmartTitle(body: { title?: unknown; titleManual?: unknown }, titleSmart: number | null | undefined): boolean {
  return typeof body.title === "string" && !("titleManual" in body) && (titleSmart ?? 0) >= 1 && body.title !== "New chat";
}
