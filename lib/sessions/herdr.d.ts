// Types for the plain-JS herdr session module (ported from the phone session server).
export type LiveTask = { label: string; started_at: string | null; status: string };
export type LiveStep = { status: "done" | "in_progress" | "pending" | "skipped" | "failed"; title: string };
export type DialogStructuredOption = { label: string; description?: string | null; preview?: string | null };
export type DialogStructuredQuestion = { id?: string; header: string; question: string; multiSelect: boolean; options: DialogStructuredOption[] };
export type HerdrPane = {
  pane_id: string;
  tab_id?: string;
  workspace_id?: string;
  terminal_id?: string;
  /** Key of the herdr server the pane runs on ("default" for the env-configured one). */
  server?: string;
  agent?: string | null;
  /** The harness's own session id (Claude/pi uuid); changes on /clear or /resume. */
  agent_session_id?: string | null;
  agent_status?: "working" | "blocked" | "done" | "idle" | "unknown" | string;
  harness?: string;
  model?: string | null;
  cwd?: string;
  last_line?: string;
  dialog_text?: string | null;
  dialog_active_tab?: number | null;
  dialog_questions?: DialogStructuredQuestion[] | null;
  live?: { verb?: string | null; elapsed?: string | null; detail?: string | null; recap?: string | null; shells?: number; tasks?: LiveTask[]; steps?: LiveStep[] } | null;
  /** Context use: exact from Claude Code's statusline (`screen`), else estimated from the session log (`log`). */
  context?: SessionContext | null;
  [key: string]: unknown;
};
export type SessionContext = { pct: number | null; tokens: number | null; window: number | null; source: "screen" | "log"; tokens_source?: "screen" | "log" };
export type HarnessDef = { id: string; label: string; kind: string | null; default?: string; models: Array<{ id: string; label: string; args?: string[]; context_window?: number }>; args?: string[]; skipPermissionsArgs?: string[] };
export class HerdrError extends Error { status: number; code: string; constructor(message: string, status?: number, code?: string); }
/** A herdr server key; null/undefined/"" is the default server. */
export type ServerKey = string | null | undefined;
export const DEFAULT_SERVER: "default";
/** `runAs`/`fileHelper`: workspace file ops on this server run as that unix user via `sudo -n -u <runAs> <fileHelper>`. */
/** File access for a server's session logs: local disk, or a remote server's host agent. Same shapes as fs/promises. */
export type SessionFs = {
  id: string;
  open(path: string, flags: string): Promise<{ read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>; close(): Promise<void> }>;
  stat(path: string): Promise<{ size: number; mtimeMs: number; ino: number; isFile(): boolean; isDirectory(): boolean }>;
  readdir(path: string, opts: { withFileTypes: true }): Promise<Array<{ name: string; isFile(): boolean; isDirectory(): boolean }>>;
  readdir(path: string): Promise<string[]>;
  realpath(path: string): Promise<string>;
};
/** `socket` for a local server; `remote` (no socket) for one on another machine (bin/herdr-host-agent.mjs). */
export type HerdrServer = { key: string; socket: string | null; remote?: { url: string }; fs: SessionFs; roots: { claude: string | null; codex: string | null; pi: string | null; agy: string | null }; defaultCwd: string | null; appPanesFile: string; runAs?: string; fileHelper?: string };
export function herdrServers(): Map<string, HerdrServer>;
/** Why `text` can't go into a pane on `srv` as one paste (size and limit), or null when it can. */
export function promptTooLong(text: string, srv?: { remote?: unknown } | null): string | null;
export function isRemoteServer(server?: ServerKey | HerdrServer): boolean;
export function remoteServerKeys(): string[];
export function serverFs(server?: ServerKey | HerdrServer): SessionFs;
export function sessionFileStat(path: string | null, server?: ServerKey): Promise<{ size: number; mtimeMs: number } | null>;
export function sessionFileLastEntryAt(file: { source: string | null; path: string | null }, server?: ServerKey): Promise<number | null>;
export function paneMemoryUse(paneId: string, server?: ServerKey): Promise<{ current: number; limit: number } | null>;
export function herdrServerKeys(): string[];
export function runAsServerKeys(): string[];
export function herdrServer(server?: ServerKey | HerdrServer): HerdrServer;
export function harnessCatalog(): HarnessDef[];
export function autoCompactArgs(kind: string | null, tokens: number | null | undefined, existing?: string[]): string[];
export function autoCompactEnv(kind: string | null, tokens: number | null | undefined): Record<string, string>;
export function fixedEffort(kind: string | null, args?: string[]): string | null;
export function effortArgs(kind: string | null, effort: string | null | undefined, existing?: string[]): string[];
export function workerExtraEnv(harness: string): Record<string, string>;
export function launchSpec(harness: string, model?: string | null, opts?: { skipPermissions?: boolean; resume?: string | null; server?: ServerKey; senderNote?: boolean; appendSystemPrompt?: string | null; autoCompactTokens?: number | null; effort?: string | null; isWorker?: boolean }): { h: HarnessDef; model: string | null; kind: string | null; effort: string | null; args: string[] };
export function resumeArgs(kind: string | null, id: string | null, args: string[], server?: ServerKey): string[];
export function catalog(server?: ServerKey): Promise<{ harnesses: HarnessDef[]; cwds: string[] }>;
export function createSession(body: { harness: string; model?: string | null; cwd?: string | null; label?: string | null; prompt?: string | null; workspaceLabel?: string | null; workspaceIds?: string[]; skipPermissions?: boolean; client_id?: string | null; resume?: string | null; server?: ServerKey; env?: Record<string, string> | null; senderNote?: boolean; appendSystemPrompt?: string | null; autoCompactTokens?: number | null; effort?: string | null; isWorker?: boolean }): Promise<{ pane_id: string; tab_id: string | null; terminal_id: string | null; workspace_id: string | null; harness: string; model: string | null; effort?: string | null; cwd: string; server: string; ready: boolean; prompt_error?: string }>;
export function createShellPane(opts: { cwd: string; label?: string | null; workspaceLabel?: string | null; workspaceIds?: string[]; server?: ServerKey }): Promise<{ pane_id: string; tab_id: string | null; terminal_id: string | null; workspace_id: string | null; cwd: string; server: string; ready: boolean }>;
export function listPanes(opts?: { enrich?: boolean; paneIds?: string[] | null; server?: ServerKey; fresh?: boolean }): Promise<{ panes: HerdrPane[] } & Record<string, unknown>>;
export function paneSessionFile(paneId: string, server?: ServerKey): Promise<{ source: string; path: string | null } | null>;
export function readSessionFile(file: { source: string | null; path: string | null }, query?: { limit?: number; before?: string; after?: string }, server?: ServerKey): Promise<{ items: unknown[]; [key: string]: unknown }>;
export function readPane(paneId: string, lines?: number, wrapped?: boolean, server?: ServerKey, opts?: { includeQuestions?: boolean }): Promise<Record<string, unknown>>;
export const MULTILINE_PROMPT_HARNESSES: Set<string>;
export function normalizePromptText(text: unknown, opts?: { multiline?: boolean }): string;
export function promptAlreadySent(paneId: string, clientId: string | null | undefined, server?: ServerKey): boolean;
/** `pointer`: the text points at a long message's file, so the pane must be running an agent. */
export function promptPane(paneId: string, text: string, clientId?: string | null, server?: ServerKey, opts?: { pointer?: boolean; agentOnly?: boolean }): Promise<Record<string, unknown>>;
export function sendKeys(paneId: string, keys: string[], server?: ServerKey): Promise<unknown>;
export type InputItem = string | { text: string };
export type DialogInputStep = InputItem | { pauseMs: number };
export function sendInput(paneId: string, items: InputItem[], server?: ServerKey): Promise<unknown>;
export function sendInputToDialog(paneId: string, dialogText: string | null, items: DialogInputStep[], server?: ServerKey): Promise<boolean>;
export function actOnDialog<M = unknown>(
  paneId: string,
  plan: (screen: Record<string, unknown>) => Promise<{ steps: DialogInputStep[]; waitForChange?: boolean; meta?: M } | null> | { steps: DialogInputStep[]; waitForChange?: boolean; meta?: M } | null,
  server?: ServerKey,
): Promise<{ sent: boolean; screen: Record<string, unknown> | null; meta?: M }>;
export function planInput(items: InputItem[]): Array<{ kind: "keys"; value: string[] } | { kind: "text"; value: string }>;
export function closePane(paneId: string, server?: ServerKey): Promise<unknown>;
export function renamePane(paneId: string, label: string, server?: ServerKey): Promise<unknown>;
export function paneTranscript(paneId: string, query?: { limit?: number; before?: string; after?: string }, server?: ServerKey): Promise<{ items: unknown[]; [key: string]: unknown }>;
export function snapshot(server?: ServerKey, opts?: { fresh?: boolean }): Promise<Record<string, unknown>>;
export function stripAnsi(text?: string): string;
export function mapKeys(keys: string[]): string[];
export type HerdrIntegrationIssue = { kind: string; integration: string; status: "not installed" | "outdated" };
export function parseHerdrIntegrationStatus(stdout: string, enabledKinds?: string[]): HerdrIntegrationIssue[];
export function checkHerdrIntegrations(server?: ServerKey): Promise<HerdrIntegrationIssue[]>;
export function claudeResumeId(argv?: string[]): string | null;
export function readClaudePidSession(pid: number | string | null | undefined, claudeProjectsDir: string | null | undefined): Promise<string | null>;
export function herdrHealth(server?: ServerKey): Promise<unknown>;
export function firstUserPrompt(file: { source: string | null; path: string | null }, server?: ServerKey): Promise<string | null>;
export function shellCommandSummary(argv?: string[]): string;
export function paneBackgroundShells(paneId: string, server?: ServerKey): Promise<Array<{ pid: number; command: string }>>;
export type SessionFileSummary = { context_tokens: number | null; context_window: number | null; last_activity_at: string; bytes: number };
export function sessionFileSummary(file: { source: string | null; path: string | null }, server?: ServerKey): Promise<SessionFileSummary | null>;
export function resumeIdFromFile(file: { source: string | null; path: string | null }, server?: ServerKey): string | null;
export function renameWorkspace(workspaceId: string, label: string, server?: ServerKey): Promise<{ ok: true; workspace_id: string; label: string }>;
export function moveToWorkspace(paneId: string, workspaceId: string, label?: string | null, server?: ServerKey): Promise<{ ok: true; pane_id: string; tab_id: string | null; workspace_id: string; moved: boolean }>;
export function ensureWorkspace(opts: { label: string | null; preferIds?: string[]; cwd?: string; server?: ServerKey }): Promise<{ workspace_id: string; created: { root_pane?: { pane_id?: string; tab_id?: string; workspace_id?: string }; tab?: { tab_id?: string } } | null }>;
export function runningSessionIds(server?: ServerKey): Promise<Set<string>>;
export function argvSessionId(argv?: string[], agent?: string | null, opts?: { cwd?: string | null; server?: ServerKey }): string | null;
export function findSessionPane(id: string | null, server?: ServerKey, opts?: { kind?: string | null }): Promise<{ pane_id: string; terminal_id: string | null; agent: string } | null>;
export function insideRoots(file: { source: string | null; path: string | null }, server?: ServerKey): string | null;
