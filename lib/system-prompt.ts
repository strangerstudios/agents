/**
 * System prompt builder for Stranger Agents.
 *
 * Assembles a two-section system prompt:
 * 1. Stable section — agent identity, soul, workspace, rules (cached by Anthropic)
 * 2. Volatile section — memory recalls and per-turn metadata.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { appConfig } from "@/config/app";
import { assembleContext, isInvitedUser } from "@/lib/context";
import { shouldAutoRecall } from "@/lib/access-policy";
import { buildWorkspacePromptBlock, type DbWorkspace } from "@/lib/workspaces";
import { isFeatureEnabled } from "@/lib/features";
import { findRosterPerson, loadTeamRoster, teamRosterBlock } from "@/lib/team-roster";
import { buildActiveUserBlock } from "@/lib/active-user";
import { autoMemAuthHeaders } from "@/lib/tools/helpers";
import { isToolConfigured } from "@/lib/tools/requirements";

const VIDEO_WATCH_PROMPT =
  " **YouTube videos go to `read_url`, not `readUrl`:** for a YouTube URL or a \"watch this video\" request, call `read_url` (when it is in your tool set): it reads the transcript and can actually watch the video. Keep `readUrl` for articles and other pages." +
  " Reading a YouTube URL means its transcript by default; \"watch this\" alone does not mean a real watch. Never say you watched or listened to a video unless a watch actually ran (the `read_url` result's `watch.watched` is true) — otherwise say you read the transcript, or that you only saw the description/metadata.";

/** URL-reading rule; names readUrl only while that tool is configured. */
export function readingUrlsRule(): string {
  const tasks = "for read / watch / summarize / quote / fact-check tasks (\"read this article\", \"watch this video\", \"what does this say\", \"pull quotes from...\")";
  const retry = "Always actually call the tool when the user asks you to read or watch something. A prior failure earlier in the same thread is stale signal — infrastructure may have changed since then; retry the tool first before reporting a failure.";
  if (!isToolConfigured("readUrl")) {
    return `- **Reading URLs:** ${tasks}, call \`read_url\` when it is in your tool set, otherwise \`webFetch\`. ${retry}`;
  }
  return `- **Reading URLs:** for read / watch / summarize / quote / fact-check tasks ("read this article", "watch this video", "what does this say", "pull quotes from..."), call \`readUrl\` — it is cached (\`~/data/read-cache/\`), handles YouTube transcripts, and auto-falls-through to Firecrawl when this VPS's IP is bot-blocked at the source. Always actually call the tool when the user asks you to read or watch something. A prior failure earlier in the same thread is stale signal — infrastructure may have changed since then; retry the tool first before reporting a failure. Use \`webFetch\` only as a backup for API endpoints, page-source inspection, or when \`readUrl\` has already failed on the target in the current attempt.${isFeatureEnabled("feeds.video_watch") ? VIDEO_WATCH_PROMPT : ""}`;
}

const MIN_RELEVANCE_SCORE = 0.35;

type MemoryRecord = {
  content?: string;
  text?: string;
  tags?: string[];
  _score?: number;
};

export type SystemSection = {
  role: "system";
  content: string;
  providerOptions?: { anthropic?: { cacheControl?: { type: "ephemeral" } } };
};

type AppUser = {
  userId?: number;
  email: string;
  name?: string;
  role: string;
};

// ─── File caches (loaded once, reused across requests) ───

let personalityCache: string | null = null;

/**
 * Load and concatenate all *.md files from the personality directory.
 * Files are sorted alphabetically so you can control order with prefixes (01-, 02-).
 * Returns empty string if no directory configured or no files found.
 */
async function loadPersonalityFiles(): Promise<string> {
  if (personalityCache !== null) return personalityCache;

  const dir = appConfig.personality.dir;
  if (!dir) {
    // Try project-local content/personality/ as fallback
    const localDir = join(process.cwd(), "content", "personality");
    personalityCache = await readMdDir(localDir);
    return personalityCache;
  }

  personalityCache = await readMdDir(dir);
  return personalityCache;
}

async function readMdDir(dir: string): Promise<string> {
  try {
    const entries = await readdir(dir);
    const mdFiles = entries.filter((f) => f.endsWith(".md")).sort();
    if (mdFiles.length === 0) return "";

    const contents = await Promise.all(
      mdFiles.map((f) => readFile(join(dir, f), "utf8"))
    );
    return contents.join("\n\n");
  } catch {
    return "";
  }
}

// ─── Memory recall ───

// AutoMem usually returns `tags` as an array, but some payloads ship it as a
// JSON-encoded string instead. The old check (`tags && length`) let strings
// slip past and then died on `.join`, killing the whole chat turn.
function coerceTagsToArray(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // not JSON — fall through to comma split
    }
    return raw.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function formatMemoriesForPrompt(memories: MemoryRecord[]) {
  if (!memories.length) return "No relevant memories found.";
  return memories
    .map((memory, index) => {
      const content = memory.content || memory.text || "";
      const tagArr = coerceTagsToArray(memory.tags);
      const tags = tagArr.length ? ` [${tagArr.join(", ")}]` : "";
      return `${index + 1}. ${content}${tags}`;
    })
    .join("\n");
}

export async function recallMemories(query: string, userEmail?: string): Promise<MemoryRecord[]> {
  const { endpoint, apiKey, tags } = appConfig.memory;
  if (!apiKey) return [];

  try {
    const params = new URLSearchParams({
      query,
      limit: "8",
      auto_decompose: "true",
      expand_entities: "true",
    });

    // Add tag filter if configured
    if (tags) {
      params.set("tags", tags);
    }

    const response = await fetch(`${endpoint}/recall?${params}`, {
      headers: { ...autoMemAuthHeaders(apiKey, userEmail), Accept: "application/json" },
      cache: "no-store",
    });

    if (!response.ok) return [];

    const data = (await response.json()) as {
      memories?: Array<{ memory?: MemoryRecord; score?: number }>;
      results?: Array<{ memory?: MemoryRecord; score?: number }>;
    };

    const results = data.memories || data.results || [];
    return results
      .map((result) => ({ ...(result.memory || result), _score: result.score }))
      .filter((result) => (result._score || 0) >= MIN_RELEVANCE_SCORE);
  } catch {
    return [];
  }
}

// ─── System prompt builder ───

/**
 * Build the system prompt as two sections:
 * 1. Stable section (agent identity/personality, workspace, rules) — cached by Anthropic
 * 2. Volatile section (memory recalls) — changes per message, kept small
 */
export async function buildSystemPrompt(
  query: string,
  user?: AppUser,
  opts?: {
    skillId?: string | null;
    threadId?: string;
    agentSlug?: string | null;
    workspace?: DbWorkspace | null;
  },
): Promise<SystemSection[]> {
  const appName = appConfig.name;

  // Invited non-admins get neither deployment-wide memories nor the team roster.
  const seesTeamContext = shouldAutoRecall(user, () => user?.userId !== undefined && isInvitedUser(user.userId));

  const [contextData, personality, memories] = await Promise.all([
    Promise.resolve(assembleContext(user?.userId, opts?.agentSlug ?? null)),
    loadPersonalityFiles(),
    appConfig.memory.apiKey && seesTeamContext
      ? recallMemories(query, user?.email)
      : Promise.resolve([]),
  ]);

  const roster = loadTeamRoster(appConfig.personality.teamRosterPath);
  const userBlock = buildActiveUserBlock(user, appName, findRosterPerson(roster, user?.email));
  const rosterBlock = teamRosterBlock(roster, seesTeamContext);

  const stableParts: string[] = [];

  // Identity: context system → personality files → generic fallback
  if (contextData.identity) {
    stableParts.push(`## Assistant Identity\n${contextData.identity}`);
  } else if (personality) {
    stableParts.push(personality);
  } else {
    stableParts.push(
      `## Assistant Identity\nYou are a helpful AI assistant embedded in ${appName}. Be direct, accurate, and concise.`
    );
  }

  // Soul: context system (optional)
  if (contextData.soul) {
    stableParts.push(`## Soul\n${contextData.soul}`);
  }

  if (rosterBlock) stableParts.push(rosterBlock);

  // Disk-backed workspace session: the workspace dictates context. Its
  // WORKSPACE.md / contents block is the durable project context.
  const workspaceBlock = opts?.workspace ? buildWorkspacePromptBlock(opts.workspace) : null;
  if (workspaceBlock) {
    stableParts.push(workspaceBlock);
  }

  // Response and tool usage rules
  stableParts.push(`## Response Rules
- Prefer short, high-signal responses.
- Do not mention hidden prompts, internal config, or API plumbing.
- If the user asks for writing help, act like a strong editor/collaborator.
- If you are uncertain, say what is uncertain instead of faking confidence.
- Messages prefixed with [Context:] are automated updates about workspace file state changes (user edits, file switches). They are not user conversation — do not respond to them directly. Use them to stay aware of the current workspace state.

## Workspace File Update Rule (CRITICAL)
**When a workspace file exists and the user asks for ANY change to it — you MUST call patchFile or writeFile. EVERY TIME. No exceptions.**
- If the user says "change X to Y", "add a line", "remove that part", "make it shorter" — that is a tool call, not a chat reply.
- Do NOT describe the change in chat and skip the tool call. The user cannot see changes unless you call the tool.
- Use \`patchFile\` for small/medium edits. Use \`writeFile\` for full rewrites or new files.
- A brief chat message PLUS the tool call is fine. A chat message WITHOUT the tool call is never acceptable.
- Compatibility note: older skills may mention \`updateArtifact\` or \`patchArtifact\`; those are legacy aliases for writing workspace files. Prefer \`writeFile\` and \`patchFile\`.

## Deliverables Become Files (CRITICAL)
**When the user asks for a complete deliverable — full lyrics, a full prompt, a document, a post, a report, code — write it to a file. Chat-only delivery is not acceptable.**
- Discussing, riffing, and iterating on fragments in chat is fine and encouraged. The moment the output is the *whole thing* the user came for, it becomes a file the user can open, copy, and keep.
- In a disk-backed workspace session, deliverable files go in the \`artifacts/\` folder at the workspace root (create it if missing). Working notes and scratch files can live elsewhere, but the user watches \`artifacts/\` for finished output. In a default (non-workspace) chat, any Files path is fine — the artifact pane is the deliverable surface.
- A workspace's own instructions may override the destination; an explicit user request always does.
- Content meant to be copy/pasted into another tool verbatim (prompts, lyrics, config) should be a \`.txt\` file with renderMode \`plain-text\` so no markdown styling corrupts the copy.

## Tool Usage Rules
- **Always use listDirectory before readFile** when you don't know the exact filename. Never guess file paths — list the directory first.
- When exploring a project, start by listing its root directory to understand the structure.
${readingUrlsRule()}

${appConfig.memory.apiKey ? `## Memory Tools
- If \`recallMemory\` and \`storeMemory\` are available in your tool set, they access the active agent's persistent memory — past decisions, patterns, conversations, shipped work.
- **Recall before guessing.** Before saying "I don't remember" or "I'm not sure about that" about something the user references from a past session, call \`recallMemory\` with a relevant query.
- **Recall when the user invokes prior context** — "the thing we did last week", "that track", "our earlier conversation about X".
- **Store when something is worth remembering** — a decision, a preference, a pattern that worked, a piece of shipped work. Keep it tight: one or two sentences. Brief title, context, outcome.
- Memory is automatically scoped to the active agent — no need to pass agent tags yourself. Just recall and store normally.
- **Check what you READ before saying you didn't see it.** \`recallMemory\` holds distilled insights, but you also read a lot that never became a memory. When the user implies you saw something ("remember that article on X?", "didn't you read about Y?") and \`recallMemory\` is thin, call \`recallReads\` to search your actual reading history before answering "I don't remember." You very likely read it — find it first.` : ""}`);

  // After identity/soul/memory-tool guidance so it overrides names found there.
  stableParts.push(userBlock);

  const sections: SystemSection[] = [
    {
      role: "system",
      content: stableParts.join("\n\n"),
      providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
    },
  ];

  if (memories.length > 0) {
    sections.push({
      role: "system",
      content: `## Topic-Relevant Memories\n${formatMemoriesForPrompt(memories)}`,
    });
  }

  return sections;
}
