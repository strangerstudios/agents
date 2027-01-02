/**
 * Agent file system for Stranger Agents.
 *
 * The legacy context menu has been retired. This module now preserves the
 * agent storage shape while workspaces become the home for project context:
 *   context/agents/<agent-slug>/identity.md
 *   context/agents/<agent-slug>/soul.md
 */

import {
  readFileSync,
  readdirSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  unlinkSync,
  statSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { appConfig } from "@/config/app";
import { decideFolderAccess, isEffectivelyInvited, type FolderAccess } from "@/lib/access-policy";
import { getDb, getUserContextPrefs, setUserContextSelected, type DbUserContext } from "@/lib/db";
import { plainHeadingText, sanitizeFrontmatterValue } from "@/lib/heading-text";

// ─── Types ───

export type LoadPolicy = "always" | "sometimes" | "never";
export type SectionMode = "select-one" | "multi";
export type SectionStructure = "flat" | "folders";

export type ContextSection = {
  id: string;
  name: string;
  mode: SectionMode;
  structure: SectionStructure;
  position: number;
  /** For virtual sections that filter a shared directory by loadPolicy */
  filterPolicy?: LoadPolicy;
  /** The actual directory to read from (defaults to id) */
  dirId?: string;
};

export type ContextFile = {
  id: string;
  sectionId: string;
  name: string;
  description: string;
  content: string;
  loadPolicy: LoadPolicy;
  selected: boolean;
  tokens: number;
  modes: string[];
  source: "instance" | "bundled";
  /** For files inside folders, the folder they belong to */
  folderId?: string;
  /** Optional identity-card visual fields, parsed from frontmatter on identity.md. */
  emoji?: string;
  accentColor?: string;
  /**
   * Any frontmatter fields that aren't first-class on this type get captured
   * here on read and re-emitted on save. Lets external schemas (e.g. the
   * `feeds: enabled` flag the feeds plugin reads off agent identity.md) round-
   * trip cleanly through the editor without the serializer dropping them.
   */
  extraFrontmatter?: Record<string, string>;
};

export type ContextFileMeta = Omit<ContextFile, "content">;

export type FolderScope = "shared" | "user";

/**
 * Folder-level operational metadata (per-deployment). Identity fields like
 * emoji/accentColor live on identity.md frontmatter, NOT here.
 */
export type FolderMeta = {
  scope: FolderScope;
  ownerId: number | null;
  /** Extra user ids that can see a user-scoped folder (e.g. an agent shared with a collaborator). */
  sharedWith?: number[];
};

export type ContextFolder = {
  id: string;
  sectionId: string;
  name: string;
  selected: boolean;
  files: ContextFileMeta[];
  totalTokens: number;
  scope: FolderScope;
  ownerId: number | null;
  sharedWith?: number[];
  emoji?: string;
  accentColor?: string;
  /** Short blurb derived from identity.md (first descriptive line), used in card UI. */
  tagline?: string;
};

// ─── Paths ───

const contextDir = () => join(appConfig.paths.dataDir, "context");
const sectionDir = (sectionId: string) => join(contextDir(), sectionId);
const sectionsConfigPath = () => join(contextDir(), "sections.json");

/** Resolve the actual directory for a section (supports dirId override) */
function resolveSectionDir(section: ContextSection): string {
  return join(contextDir(), section.dirId || section.id);
}

/** Look up a section by id */
function findSection(sectionId: string): ContextSection | undefined {
  return getSections().find((s) => s.id === sectionId);
}

// ─── Default sections ───

const DEFAULT_SECTIONS: ContextSection[] = [
  { id: "agents", name: "Agents", mode: "select-one", structure: "folders", position: 1 },
];

// ─── Frontmatter parsing ───

/**
 * Frontmatter keys that buildFrontmatter() emits as typed lines (in this
 * order). Any other key found in the YAML on read is preserved in
 * `extraFrontmatter` and re-emitted on save. Keep this list in sync with the
 * typed fields on `ContextFile` and the line ordering in buildFrontmatter().
 */
const KNOWN_FRONTMATTER_KEYS = new Set([
  "name",
  "description",
  "loadPolicy",
  "selected",
  "modes",
  "emoji",
  "accentColor",
  "tokens",
]);

function parseFrontmatter(raw: string): {
  meta: Record<string, string>;
  content: string;
} {
  const match = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return { meta: {}, content: raw };

  const meta: Record<string, string> = {};
  for (const line of match[1].split("\n")) {
    const idx = line.indexOf(":");
    if (idx > 0) {
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim();
      meta[key] = val;
    }
  }
  return { meta, content: match[2] };
}

function extractExtraFrontmatter(meta: Record<string, string>): Record<string, string> | undefined {
  const extras: Record<string, string> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (!KNOWN_FRONTMATTER_KEYS.has(key)) extras[key] = value;
  }
  return Object.keys(extras).length > 0 ? extras : undefined;
}

function buildFrontmatter(file: ContextFile): string {
  const lines = ["---"];
  lines.push(`name: ${sanitizeFrontmatterValue(file.name)}`);
  if (file.description) lines.push(`description: ${sanitizeFrontmatterValue(file.description, 500)}`);
  lines.push(`loadPolicy: ${file.loadPolicy}`);
  if (file.selected) lines.push(`selected: true`);
  if (file.modes && file.modes.length > 0) lines.push(`modes: [${file.modes.join(", ")}]`);
  if (file.emoji) lines.push(`emoji: ${sanitizeFrontmatterValue(file.emoji, 32)}`);
  if (file.accentColor) lines.push(`accentColor: ${sanitizeFrontmatterValue(file.accentColor, 32)}`);
  // Preserve any frontmatter fields that aren't typed on ContextFile (e.g.
  // `feeds: enabled` on agent identity.md, which the feeds plugin reads).
  // Round-trip in insertion order; the parser uses Object.entries which
  // preserves order in V8.
  if (file.extraFrontmatter) {
    for (const [key, value] of Object.entries(file.extraFrontmatter)) {
      lines.push(`${key}: ${value}`);
    }
  }
  lines.push(`tokens: ${file.tokens}`);
  lines.push("---");
  return lines.join("\n") + "\n" + file.content;
}

// ─── Tagline extraction ───

/**
 * Pull a short descriptive blurb out of an identity-style markdown file.
 * Looks for `- **Entity:** <text>` first, then `- **Vibe:**`, then any
 * non-Name bullet, then the first non-heading paragraph. Caps at 140 chars.
 */
function extractTagline(content: string): string | undefined {
  if (!content) return undefined;
  const bulletRe = /^\s*-\s*\*\*([^:*]+):\*\*\s*(.+)$/gm;
  const bullets: { key: string; value: string }[] = [];
  let m: RegExpExecArray | null;
  while ((m = bulletRe.exec(content))) {
    bullets.push({ key: m[1].trim().toLowerCase(), value: m[2].trim() });
  }
  const pickKey = (k: string) => bullets.find((b) => b.key === k)?.value;
  const candidate =
    pickKey("entity") ||
    pickKey("vibe") ||
    pickKey("role") ||
    bullets.find((b) => b.key !== "name" && b.key !== "emoji")?.value ||
    content
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("#") && !l.startsWith("-") && !l.startsWith("---"));
  if (!candidate) return undefined;
  const cleaned = candidate.replace(/\*\*/g, "").trim();
  return cleaned.length > 140 ? cleaned.slice(0, 137).trimEnd() + "…" : cleaned;
}

// ─── Token estimation ───

/** Rough token estimate: ~4 chars per token for English text */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

// ─── Section management ───

export function ensureContextDir(): void {
  const dir = contextDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

export function getSections(): ContextSection[] {
  ensureContextDir();
  const configPath = sectionsConfigPath();
  if (existsSync(configPath)) {
    try {
      const raw = JSON.parse(readFileSync(configPath, "utf-8")) as ContextSection[];
      // Backfill structure for legacy configs missing it
      const stored = raw
        .map((s) => ({ ...s, structure: s.structure || "flat" }))
        .filter((s) => s.id === "agents");
      // Merge in any default sections not yet present (lets us ship new section
      // types without forcing users to delete sections.json). Preserve stored
      // ordering for existing sections; new defaults append at the end.
      const storedIds = new Set(stored.map((s) => s.id));
      const missing = DEFAULT_SECTIONS.filter((d) => !storedIds.has(d.id));
      if (missing.length === 0) {
        try {
          if (stored.length !== raw.length) writeFileSync(configPath, JSON.stringify(stored, null, 2), "utf-8");
        } catch { /* tolerate read-only FS in dev */ }
        return stored;
      }
      const maxPos = stored.reduce((m, s) => Math.max(m, s.position || 0), 0);
      const merged = [
        ...stored,
        ...missing.map((s, i) => ({ ...s, position: maxPos + i + 1 })),
      ];
      try {
        writeFileSync(configPath, JSON.stringify(merged, null, 2), "utf-8");
      } catch { /* tolerate read-only FS in dev */ }
      return merged;
    } catch {
      // Fall through to defaults
    }
  }
  // Write defaults and return
  writeFileSync(configPath, JSON.stringify(DEFAULT_SECTIONS, null, 2), "utf-8");
  return DEFAULT_SECTIONS;
}

// ─── File management ───

function parseFile(
  sectionId: string,
  filename: string,
  raw: string,
  source: "instance" | "bundled" = "instance",
  folderId?: string,
): ContextFile {
  const { meta, content } = parseFrontmatter(raw);
  const id = filename.replace(/\.md$/, "");
  // Agent identity names come from frontmatter or the slug, never the H1.
  const isAgentIdentity = sectionId === "agents" && id === "identity";
  const name =
    meta.name ||
    (isAgentIdentity && folderId ? folderId.charAt(0).toUpperCase() + folderId.slice(1) : "") ||
    plainHeadingText(content.match(/^#\s+(.+)/m)?.[1] ?? "") ||
    id.charAt(0).toUpperCase() + id.slice(1);

  // Parse modes: "modes: [write, design]" or "modes: write, design"
  let modes: string[] = [];
  if (meta.modes) {
    const cleaned = meta.modes.replace(/^\[|\]$/g, "");
    modes = cleaned.split(",").map((s) => s.trim()).filter(Boolean);
  }

  return {
    id,
    sectionId,
    name,
    description: meta.description || "",
    content,
    loadPolicy: (meta.loadPolicy as LoadPolicy) || "always",
    selected: meta.selected === "true",
    tokens: meta.tokens ? parseInt(meta.tokens, 10) : estimateTokens(content),
    modes,
    source,
    folderId,
    emoji: meta.emoji || undefined,
    accentColor: meta.accentColor || undefined,
    extraFrontmatter: extractExtraFrontmatter(meta),
  };
}

/** Get flat files for a section (original behavior for flat sections) */
export function getFiles(sectionId: string, userId?: number): ContextFile[] {
  const section = findSection(sectionId);
  const dir = section ? resolveSectionDir(section) : sectionDir(sectionId);
  if (!existsSync(dir)) return [];

  // Load per-user prefs if userId provided
  let userPrefs: DbUserContext[] = [];
  if (userId) {
    try { userPrefs = getUserContextPrefs(userId); } catch { /* DB not ready yet */ }
  }

  try {
    const entries = readdirSync(dir).filter((f) => f.endsWith(".md"));
    let files = entries
      .map((f) => {
        const file = parseFile(sectionId, f, readFileSync(join(dir, f), "utf-8"));

        // Overlay per-user prefs
        if (userId && userPrefs.length > 0) {
          // For select-one sections, check user selection
          const pref = userPrefs.find((p) => p.section_id === sectionId && p.file_id === file.id);
          if (section?.mode === "select-one") {
            // If user has ANY pref in this section, use user prefs instead of file defaults
            const hasUserPrefs = userPrefs.some((p) => p.section_id === sectionId);
            if (hasUserPrefs) {
              file.selected = pref?.selected === 1;
            }
          }
          // For reference sections, overlay load policy
          if (section?.filterPolicy && pref?.load_policy) {
            file.loadPolicy = pref.load_policy as LoadPolicy;
          }
        }

        return file;
      });

    // Filter by policy if this is a virtual section (ref-always, ref-sometimes, ref-inactive)
    if (section?.filterPolicy) {
      files = files.filter((f) => f.loadPolicy === section.filterPolicy);
    }

    return files.sort((a, b) => {
      // Selected first, then alphabetical
      if (a.selected && !b.selected) return -1;
      if (!a.selected && b.selected) return 1;
      return a.name.localeCompare(b.name);
    });
  } catch {
    return [];
  }
}

/** Read folder-level operational metadata (scope, ownerId, sharedWith). */
export function readFolderMeta(sectionId: string, folderId: string): FolderMeta {
  const section = findSection(sectionId);
  const defaults: FolderMeta = { scope: "shared", ownerId: null, sharedWith: [] };
  if (!section) return defaults;
  const path = join(resolveSectionDir(section), folderId, "meta.json");
  if (!existsSync(path)) return defaults;
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8")) as Partial<FolderMeta>;
    return {
      scope: raw.scope === "user" ? "user" : "shared",
      ownerId: typeof raw.ownerId === "number" ? raw.ownerId : null,
      sharedWith: Array.isArray(raw.sharedWith) ? raw.sharedWith.filter((n): n is number => Number.isInteger(n)) : [],
    };
  } catch {
    return defaults;
  }
}

/** Invited users (outside collaborators) get read-only access to shared folders and can't create folders. */
export function isInvitedUser(userId: number): boolean {
  const row = getDb().prepare("SELECT invited, email FROM users WHERE id = ?").get(userId) as
    | { invited?: number; email: string }
    | undefined;
  if (!row) return false;
  return isEffectivelyInvited(row.invited, row.email, {
    rawAllowedDomains: appConfig.auth.googleAllowedDomains,
    rawAllowedEmails: appConfig.auth.googleAllowedEmails,
  });
}

/** A folder or file id that is safe to join onto a section dir (no separators, no dot-dot). */
export function isSafePathSegment(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) && !id.includes("..");
}

/** What a caller may do with a folder; rules in decideFolderAccess. */
export function folderAccess(
  sectionId: string,
  folderId: string,
  session: { userId: number; role: string } | null | undefined,
): FolderAccess {
  if (!session) return "none";
  if (session.role === "admin") return "write";
  return decideFolderAccess(readFolderMeta(sectionId, folderId), session, () => isInvitedUser(session.userId));
}

/** Write folder-level operational metadata. Creates the folder dir if missing. */
export function writeFolderMeta(sectionId: string, folderId: string, meta: Partial<FolderMeta>): FolderMeta {
  const section = findSection(sectionId);
  if (!section) throw new Error(`Section not found: ${sectionId}`);
  const folderDir = join(resolveSectionDir(section), folderId);
  if (!existsSync(folderDir)) mkdirSync(folderDir, { recursive: true });
  const current = readFolderMeta(sectionId, folderId);
  const next: FolderMeta = {
    scope: meta.scope ?? current.scope,
    ownerId: meta.ownerId !== undefined ? meta.ownerId : current.ownerId,
    sharedWith: meta.sharedWith ?? current.sharedWith ?? [],
  };
  // Normalize: shared agents have no owner and need no share list
  if (next.scope === "shared") {
    next.ownerId = null;
    next.sharedWith = [];
  }
  writeFileSync(join(folderDir, "meta.json"), JSON.stringify(next, null, 2), "utf-8");
  return next;
}

/** Get folders for a folder-structured section */
export function getFolders(sectionId: string, userId?: number): ContextFolder[] {
  const section = findSection(sectionId);
  if (!section || section.structure !== "folders") return [];
  const dir = resolveSectionDir(section);
  if (!existsSync(dir)) return [];

  // Load per-user prefs
  let userPrefs: DbUserContext[] = [];
  if (userId) {
    try { userPrefs = getUserContextPrefs(userId); } catch { /* DB not ready yet */ }
  }

  try {
    const entries = readdirSync(dir).filter((name) => {
      const fullPath = join(dir, name);
      return statSync(fullPath).isDirectory();
    });

    return entries.map((folderName) => {
      const folderDir = join(dir, folderName);
      const mdFiles = readdirSync(folderDir).filter((f) => f.endsWith(".md"));

      let identityContent = "";
      const files: ContextFileMeta[] = mdFiles.map((f) => {
        const raw = readFileSync(join(folderDir, f), "utf-8");
        const file = parseFile(sectionId, f, raw, "instance", folderName);
        if (file.id === "identity") identityContent = file.content;
        const { content: _, ...meta } = file;
        return meta;
      });

      // Determine folder name from its identity file, or capitalize the dir name
      const identityFile = files.find((f) => f.id === "identity");
      const displayName = identityFile?.name || folderName.charAt(0).toUpperCase() + folderName.slice(1);

      // Tagline: prefer the **Entity:** bullet, then **Vibe:**, then any non-Name bullet,
      // then the first non-heading paragraph. Cap at 140 chars.
      const tagline = extractTagline(identityContent);

      // Folder selection: check user prefs (stored as section=agents, file=folderName)
      let selected = false;
      if (userId && userPrefs.length > 0) {
        const hasUserPrefs = userPrefs.some((p) => p.section_id === sectionId);
        if (hasUserPrefs) {
          const pref = userPrefs.find((p) => p.section_id === sectionId && p.file_id === folderName);
          selected = pref?.selected === 1;
        }
      } else {
        // Fallback: check if any file in folder has selected: true
        selected = files.some((f) => f.selected);
      }

      const totalTokens = files.reduce((sum, f) => sum + f.tokens, 0);
      const fmeta = readFolderMeta(sectionId, folderName);

      return {
        id: folderName,
        sectionId,
        name: displayName,
        selected,
        files,
        totalTokens,
        scope: fmeta.scope,
        ownerId: fmeta.ownerId,
        sharedWith: fmeta.sharedWith ?? [],
        emoji: identityFile?.emoji,
        accentColor: identityFile?.accentColor,
        tagline,
      };
    })
    .filter((folder) => {
      // User-scoped folders are only visible to their owner. No userId = caller is server/system, show all.
      if (folder.scope !== "user") return true;
      if (userId === undefined) return true;
      return folder.ownerId === userId || (folder.sharedWith ?? []).includes(userId);
    })
    .sort((a, b) => {
      if (a.selected && !b.selected) return -1;
      if (!a.selected && b.selected) return 1;
      return a.name.localeCompare(b.name);
    });
  } catch {
    return [];
  }
}

/** Get a file from inside a folder */
export function getFolderFile(sectionId: string, folderId: string, fileId: string): ContextFile | null {
  const section = findSection(sectionId);
  if (!section) return null;
  const dir = resolveSectionDir(section);
  const filePath = join(dir, folderId, `${fileId}.md`);
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, "utf-8");
  return parseFile(sectionId, `${fileId}.md`, raw, "instance", folderId);
}

/**
 * Read any extra (untyped) frontmatter fields from the file at `filePath`,
 * returning undefined if the file doesn't exist or has no extras. Used by the
 * save helpers to round-trip fields like `feeds: enabled` that aren't
 * first-class on ContextFile but external systems read off disk.
 */
function readExistingExtras(filePath: string): Record<string, string> | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const { meta } = parseFrontmatter(readFileSync(filePath, "utf-8"));
    return extractExtraFrontmatter(meta);
  } catch {
    return undefined;
  }
}

/** Save a file inside a folder */
export function saveFolderFile(
  sectionId: string,
  folderId: string,
  fileId: string,
  name: string,
  content: string,
  extra: { emoji?: string; accentColor?: string } = {},
): ContextFile {
  const section = findSection(sectionId);
  if (!section) throw new Error(`Section not found: ${sectionId}`);
  const dir = join(resolveSectionDir(section), folderId);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

  const filePath = join(dir, `${fileId}.md`);
  const file: ContextFile = {
    id: fileId,
    sectionId,
    name,
    description: "",
    content,
    loadPolicy: "always",
    selected: false,
    tokens: estimateTokens(content),
    modes: [],
    source: "instance",
    folderId,
    emoji: extra.emoji,
    accentColor: extra.accentColor,
    extraFrontmatter: readExistingExtras(filePath),
  };

  writeFileSync(filePath, buildFrontmatter(file), "utf-8");
  return file;
}

/** Create a new folder in a folder-structured section */
export function createFolder(sectionId: string, folderId: string): boolean {
  const section = findSection(sectionId);
  if (!section || section.structure !== "folders") return false;
  const dir = join(resolveSectionDir(section), folderId);
  if (existsSync(dir)) return false;
  mkdirSync(dir, { recursive: true });
  return true;
}

/** Whether a folder already exists in a folders-structured section. */
export function folderExists(sectionId: string, folderId: string): boolean {
  const section = findSection(sectionId);
  if (!section || section.structure !== "folders") return false;
  return existsSync(join(resolveSectionDir(section), folderId));
}

/** Delete a folder and all its files */
export function deleteFolder(sectionId: string, folderId: string): boolean {
  const section = findSection(sectionId);
  if (!section || section.structure !== "folders") return false;
  const dir = join(resolveSectionDir(section), folderId);
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true });
  return true;
}

/** Delete a file from inside a folder */
export function deleteFolderFile(sectionId: string, folderId: string, fileId: string): boolean {
  const section = findSection(sectionId);
  if (!section) return false;
  const dir = resolveSectionDir(section);
  const filePath = join(dir, folderId, `${fileId}.md`);
  if (!existsSync(filePath)) return false;
  unlinkSync(filePath);
  return true;
}

/** Select a file/folder in a select-one section */
export function selectFile(sectionId: string, fileId: string, userId?: number): void {
  if (userId) {
    // Per-user selection via DB (works for both flat files and folder IDs)
    setUserContextSelected(userId, sectionId, fileId);
    return;
  }
  // Legacy: global file-level selection
  const section = findSection(sectionId);
  const dir = section ? resolveSectionDir(section) : sectionDir(sectionId);
  if (!existsSync(dir)) return;

  if (section?.structure === "folders") {
    // For folder sections, mark all files in the target folder as selected,
    // and all files in other folders as not selected
    const folders = readdirSync(dir).filter((name) => statSync(join(dir, name)).isDirectory());
    for (const folder of folders) {
      const folderDir = join(dir, folder);
      const mdFiles = readdirSync(folderDir).filter((f) => f.endsWith(".md"));
      for (const fname of mdFiles) {
        const fpath = join(folderDir, fname);
        const raw = readFileSync(fpath, "utf-8");
        const file = parseFile(sectionId, fname, raw, "instance", folder);
        const wasSelected = file.selected;
        file.selected = folder === fileId;
        if (file.selected !== wasSelected) {
          writeFileSync(fpath, buildFrontmatter(file), "utf-8");
        }
      }
    }
  } else {
    const entries = readdirSync(dir).filter((f) => f.endsWith(".md"));
    for (const entry of entries) {
      const raw = readFileSync(join(dir, entry), "utf-8");
      const file = parseFile(sectionId, entry, raw);
      const wasSelected = file.selected;
      file.selected = file.id === fileId;
      if (file.selected !== wasSelected) {
        writeFileSync(join(dir, entry), buildFrontmatter(file), "utf-8");
      }
    }
  }
}

// ─── Context assembly (for system prompt) ───

export type AssembledContext = {
  identity: string | null;
  soul: string | null;
  totalTokens: number;
};

/**
 * Assemble the active context for injection into the system prompt.
 * Returns the selected content for each section type.
 * When userId is provided, uses per-user selections from DB.
 * When agentSlug is provided, it overrides the user's globally-selected agent
 * for the agents section — this is how per-thread agent identity gets loaded
 * instead of the user's default.
 */
export function assembleContext(
  userId?: number,
  agentSlug?: string | null,
): AssembledContext {
  const sections = getSections();
  const result: AssembledContext = {
    identity: null,
    soul: null,
    totalTokens: 0,
  };

  for (const section of sections) {
    if (section.id !== "agents") continue;
    if (section.structure === "folders" && section.id === "agents") {
      // Agents section: load all files from the resolved folder.
      // Per-thread agentSlug wins over the user's global selection so a chat
      // started for a specific agent loads that agent's identity/soul.
      const folders = getFolders(section.id, userId);
      const selected = agentSlug
        ? folders.find((f) => f.id === agentSlug) ?? folders.find((f) => f.selected)
        : folders.find((f) => f.selected);
      if (selected) {
        const dir = join(resolveSectionDir(section), selected.id);
        for (const fileMeta of selected.files) {
          const filePath = join(dir, `${fileMeta.id}.md`);
          if (!existsSync(filePath)) continue;
          const raw = readFileSync(filePath, "utf-8");
          const { content } = parseFrontmatter(raw);
          const tokens = estimateTokens(content);

          if (fileMeta.id === "identity") {
            result.identity = content;
            result.totalTokens += tokens;
          } else if (fileMeta.id === "soul") {
            result.soul = content;
            result.totalTokens += tokens;
          }
          // Future: other agent files could map to other fields
        }
      }
      continue;
    }
  }

  return result;
}

/**
 * Get a summary of all sections and their files (without full content).
 * Used by the API to populate the Agents UI.
 */
export function getContextSummary(userId?: number): {
  sections: ContextSection[];
  files: Record<string, ContextFileMeta[]>;
  folders: Record<string, ContextFolder[]>;
  totalTokens: number;
} {
  const sections = getSections().filter((section) => section.id === "agents");
  const files: Record<string, ContextFileMeta[]> = {};
  const folders: Record<string, ContextFolder[]> = {};
  let totalTokens = 0;

  for (const section of sections) {
    if (section.structure === "folders") {
      const sectionFolders = getFolders(section.id, userId);
      folders[section.id] = sectionFolders;
      // Count tokens for selected folder only
      const selected = sectionFolders.find((f) => f.selected);
      if (selected) totalTokens += selected.totalTokens;
      // Also provide empty files array for backward compat
      files[section.id] = [];
      continue;
    }

    const sectionFiles = getFiles(section.id, userId);
    let sectionTokens = 0;
    files[section.id] = sectionFiles.map((f) => {
      const { content: _, ...meta } = f;
      // Token counting per section type:
      if (section.mode === "select-one" && f.selected) {
        sectionTokens += f.tokens;
      } else if (section.filterPolicy === "always") {
        // Always-load refs: count full content
        sectionTokens += f.tokens;
      } else if (section.filterPolicy === "sometimes") {
        // Sometimes refs: count only name+description metadata (rough estimate)
        sectionTokens += Math.ceil((f.name.length + 50) / 4); // name + ~50 chars description
      }
      // Inactive (never): 0 tokens
      return meta;
    });
    totalTokens += sectionTokens;
  }

  return { sections, files, folders, totalTokens };
}
