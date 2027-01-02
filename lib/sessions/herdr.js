/**
 * herdr session control for web GUI sessions (Claude Code, Codex, pi, shell).
 * Ported from the Android companion's session server; the web app is the client.
 *
 * Wraps the `herdr` CLI with execFile (no shell). Every pane id is checked
 * against a fresh `herdr api snapshot` before anything is read or sent.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import { homedir } from 'os';
import { join, basename, dirname, isAbsolute, resolve as resolvePath, sep } from 'path';
import { mkdir, readdir, readlink, readFile, writeFile, rename, stat } from 'fs/promises';
import { readFileSync, realpathSync } from 'fs';
import { resolveSession, readTranscript, transcriptTail, pendingQuestionsIn, firstUserPrompt as firstUserPromptIn, sessionFileSummary as sessionFileSummaryIn, resumeIdFromFile as resumeIdFromFileIn, TranscriptError, ROOTS, localFs } from './transcript.js';
import { remoteHost, RemoteHostError } from './remote-host.js';
import { SENDER_NOTE } from './sender.js';
import { REMOTE_PROMPT_CHARS, formatCount } from './limits.js';
import { parseLive, dialogText, activeTabFromAnsi, hasVisibleDialog, assistantSnippet, screenModel, screenContext, sessionContext, impliedWindow, normalizeClaudeModel } from './live-status.js';

const execFileP = promisify(execFile);

const HERDR_BIN = process.env.HERDR_BIN || join(homedir(), '.local/bin/herdr');
const HERDR_SOCKET = process.env.HERDR_SOCKET || join(homedir(), '.config/herdr/herdr.sock');
// herdr takes a prompt as one argv argument; Linux caps one at 128 KiB (MAX_ARG_STRLEN). Longer messages
// go as a file (lib/sessions/service.ts), so this only guards the paste itself.
const MAX_PROMPT_BYTES = 120_000;
const APP_PANES_FILE = process.env.HERDR_APP_PANES_FILE || join(process.env.DATA_DIR || join(process.cwd(), 'data'), 'sessions', 'herdr-app-panes.json');
const DEFAULT_CWD = process.env.HERDR_DEFAULT_CWD || homedir();
// Phone key names → herdr logical keys.
const KEY_MAP = {
  Escape: 'esc', Enter: 'enter', Up: 'up', Down: 'down', Left: 'left', Right: 'right',
  Tab: 'tab', 'S-Tab': 'shift+tab', Backspace: 'backspace', Space: 'space', y: 'y', n: 'n',
  ...Object.fromEntries('123456789'.split('').map(d => [d, d])),
  ...Object.fromEntries('abcdefghijklmnopqrstuvwxyz'.split('').map(c => [`C-${c}`, `ctrl+${c}`])),
};

// Keys herdr's send-keys doesn't name, sent as their xterm escape sequences instead.
const RAW_KEYS = {
  Delete: '\x1b[3~', Home: '\x1b[H', End: '\x1b[F', PageUp: '\x1b[5~', PageDown: '\x1b[6~',
};
const MAX_INPUT_ITEMS = 64;
// Typed terminal text, per request: sent with send-text, one argv argument per run (see MAX_PROMPT_BYTES).
const MAX_INPUT_BYTES = 100_000;

const STATUS_ORDER = { blocked: 0, done: 1, working: 2, idle: 3, unknown: 4 };

export class HerdrError extends Error {
  constructor(message, status = 500, code = 'herdr_error') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ── herdr servers ────────────────────────────────────────────────

let sessionsConfigCache;
// config/sessions.json (untracked, read once per process), or null.
function sessionsConfig() {
  if (sessionsConfigCache !== undefined) return sessionsConfigCache;
  try {
    sessionsConfigCache = JSON.parse(readFileSync(join(process.cwd(), 'config', 'sessions.json'), 'utf8'));
  } catch { sessionsConfigCache = null; }
  return sessionsConfigCache;
}

export const DEFAULT_SERVER = 'default';
const SERVER_KEY = /^[\w.-]{1,40}$/;
let serversCache = null;

/**
 * herdr servers by key. "default" is the env-configured one (HERDR_SOCKET and the
 * harness roots from transcript.js); `servers` in config/sessions.json adds more,
 * e.g. one run by another unix user (`socket`), or one on another machine reached
 * through bin/herdr-host-agent.mjs (`url` + `key`). A server's harness roots bound
 * which session files can be read for its panes; a root it doesn't set is off.
 */
export function herdrServers() {
  if (serversCache) return serversCache;
  const map = new Map();
  map.set(DEFAULT_SERVER, { key: DEFAULT_SERVER, socket: HERDR_SOCKET, roots: ROOTS, defaultCwd: DEFAULT_CWD, appPanesFile: APP_PANES_FILE, fs: localFs });
  const cfg = sessionsConfig()?.servers;
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) {
    for (const [key, v] of Object.entries(cfg)) {
      const prev = map.get(key);
      if (prev && v && typeof v === 'object' && v.url !== undefined) console.warn(`[herdr] server "${key}": the default server can't be remote; url ignored`);
      const remote = SERVER_KEY.test(key) && v && typeof v === 'object' && !prev ? remoteFields(key, v) : null;
      if (remote === false) continue;
      if (!SERVER_KEY.test(key) || !v || typeof v !== 'object' || (!prev && !remote && !str(v.socket))) {
        console.warn(`[herdr] ignoring server "${key.slice(0, 40)}" in config/sessions.json (needs a socket, or a url and key)`);
        continue;
      }
      if (remote) {
        map.set(key, {
          key,
          socket: null,
          remote: remote.remote,
          fs: remote.remote.fs,
          roots: {
            claude: str(v.claudeProjectsDir),
            codex: str(v.codexSessionsDir),
            pi: str(v.piSessionsDir),
            agy: str(v.agySessionsDir),
          },
          defaultCwd: str(v.defaultCwd),
          appPanesFile: APP_PANES_FILE.replace(/(\.json)?$/, `.${key}.json`),
        });
        continue;
      }
      map.set(key, {
        key,
        fs: localFs,
        socket: str(v.socket) || prev.socket,
        roots: {
          claude: str(v.claudeProjectsDir) || prev?.roots.claude || null,
          codex: str(v.codexSessionsDir) || prev?.roots.codex || null,
          pi: str(v.piSessionsDir) || prev?.roots.pi || null,
          agy: str(v.agySessionsDir) || prev?.roots.agy || null,
        },
        defaultCwd: str(v.defaultCwd) || prev?.defaultCwd || null,
        appPanesFile: prev?.appPanesFile || APP_PANES_FILE.replace(/(\.json)?$/, `.${key}.json`),
        ...runAsFields(key, v),
      });
    }
  }
  serversCache = map;
  return map;
}

const UNIX_USER = /^[a-z_][a-z0-9_-]{0,31}$/;

/**
 * `url` + `key` (or `keyEnv`, an env var holding it): a herdr server on another machine.
 * null when the entry has no url, false (warned) when it is unusable.
 */
function remoteFields(key, v) {
  if (v.url === undefined) return null;
  const name = key.slice(0, 40);
  if (v.socket !== undefined) { console.warn(`[herdr] ignoring server "${name}": set either socket or url, not both`); return false; }
  let url;
  try { url = new URL(String(v.url)); } catch { url = null; }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    console.warn(`[herdr] ignoring server "${name}": url must be an http(s) URL without credentials, query, or fragment`);
    return false;
  }
  if (url.protocol === 'http:') console.warn(`[herdr] server "${name}" uses plain http: its key is shell access on that machine, so use it only over an encrypted private network`);
  const token = typeof v.keyEnv === 'string' && v.keyEnv ? process.env[v.keyEnv] : v.key;
  if (typeof token !== 'string' || token.trim().length < 24) {
    console.warn(`[herdr] ignoring server "${name}": needs a key (or keyEnv) of at least 24 characters`);
    return false;
  }
  if (v.runAs !== undefined || v.fileHelper !== undefined) console.warn(`[herdr] server "${name}": runAs/fileHelper don't apply to a remote server; ignored`);
  return { remote: remoteHost({ url: url.href, token: token.trim(), name }) };
}

/** True for a server reached over the network (bin/herdr-host-agent.mjs); unknown keys are false. */
export function isRemoteServer(server = null) {
  const srv = server && typeof server === 'object' ? server : herdrServers().get(server || DEFAULT_SERVER);
  return !!srv?.remote;
}

/** Keys of servers on another machine. */
export function remoteServerKeys() {
  return [...herdrServers().values()].filter((s) => s.remote).map((s) => s.key);
}

// Session-log file access for a server: its host agent's, or local disk.
const fsFor = (srv) => srv?.fs || localFs;

// `runAs` + `fileHelper`: workspace file ops on this server run as that unix user through the helper (sudo -n -u).
function runAsFields(key, v) {
  if (v.runAs === undefined && v.fileHelper === undefined) return {};
  const user = typeof v.runAs === 'string' ? v.runAs.trim() : '';
  const helper = typeof v.fileHelper === 'string' ? v.fileHelper.trim() : '';
  if (!UNIX_USER.test(user) || !helper || !isAbsolute(helper) || resolvePath(helper) !== helper) {
    console.warn(`[herdr] server "${key.slice(0, 40)}": runAs needs a unix user name and fileHelper an absolute path; file ops stay as the service user`);
    return {};
  }
  return { runAs: user, fileHelper: helper };
}

/** Keys of servers whose workspace file ops run as their own unix user (`runAs` + `fileHelper`). */
export function runAsServerKeys() {
  return [...herdrServers().values()].filter((s) => s.key !== DEFAULT_SERVER && s.runAs && s.fileHelper).map((s) => s.key);
}

export function herdrServerKeys() {
  return [...herdrServers().keys()];
}

/** A server by key (null/'' = default) or an already-resolved server; unknown keys throw. */
export function herdrServer(server = null) {
  if (server && typeof server === 'object') return server;
  const key = server || DEFAULT_SERVER;
  const srv = herdrServers().get(key);
  if (!srv) throw new HerdrError(`unknown herdr server ${String(key).slice(0, 40)}`, 400, 'unknown_server');
  return srv;
}

// Pane ids like "w1:p1" repeat across servers; per-pane caches and locks key on both.
const pk = (srv, paneId) => (srv.key === DEFAULT_SERVER ? paneId : `${srv.key}\u0000${paneId}`);

function herdrEnv(srv) {
  // Never inherit pane identity; talk to the server socket explicitly.
  const env = { ...process.env, HERDR_SOCKET_PATH: srv.socket };
  for (const k of ['HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_TAB_ID', 'HERDR_WORKSPACE_ID']) delete env[k];
  return env;
}

// `--env KEY=value` values (credentials) never reach an error message.
export function redactEnvArgs(text) {
  return String(text).replace(/(--env[\s=]+[A-Z_][A-Z0-9_]*=)\S*/g, '$1***').replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-***');
}

// A remote host gets a shorter default, so one that stopped answering fails fast.
async function herdr(srv, args, { timeout = srv.remote ? 6000 : 10000 } = {}) {
  const mutating = !READ_ONLY_CALLS.has(`${args[0]} ${args[1]}`);
  try {
    const { stdout } = srv.remote
      ? await srv.remote.exec(args, { timeout })
      : await execFileP(HERDR_BIN, args, { env: herdrEnv(srv), timeout, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    // The host itself didn't answer (or refused the key): not a herdr error.
    if (err instanceof RemoteHostError) throw new HerdrError(err.message, err.status, err.code);
    const out = `${err.stdout || ''}${err.stderr || ''}`;
    let parsed = null;
    try { parsed = JSON.parse(out.trim().split('\n').pop()); } catch { /* not JSON */ }
    const code = parsed?.error?.code || (err.code === 'ENOENT' ? 'herdr_missing' : 'herdr_failed');
    // execFile's own message repeats the whole command line, env values included.
    const message = redactEnvArgs(parsed?.error?.message || err.message);
    const badArg = ['invalid_agent_argument', 'invalid_agent_name', 'unsupported_agent_kind', 'invalid_agent_timeout'].includes(code);
    throw new HerdrError(message, code === 'agent_blocked' ? 409 : badArg ? 400 : 502, code);
  } finally {
    // A failed call may still have changed something, so it drops the snapshot too.
    if (mutating) invalidateSnapshot(srv);
  }
}

export function stripAnsi(text = '') {
  return String(text)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r/g, '');
}

// True while an entry stamped `at` is younger than `ttl`; a clock that stepped back expires it.
const within = (at, ttl) => { const age = Date.now() - at; return age >= 0 && age < ttl; };

// herdr subcommands that change nothing; any other call drops the server's cached snapshot.
const READ_ONLY_CALLS = new Set(['api snapshot', 'api schema', 'pane read', 'pane process-info', 'pane get', 'pane list', 'pane layout', 'workspace list', 'workspace get', 'tab list', 'tab get', 'integration status']);

// One snapshot per server is shared by everyone asking within SNAPSHOT_CACHE_MS, and by everyone asking while it runs.
// HERDR_SNAPSHOT_CACHE_MS=0 keeps only the in-flight sharing. Capped at half the watcher's 2 s tick, so two ticks never share one.
const SNAPSHOT_CACHE_MS = Math.max(0, Math.min(Number(process.env.HERDR_SNAPSHOT_CACHE_MS ?? 500) || 0, 1000));

// Wait after spawning a pane so the new shell reaches its prompt before `agent start` types into it.
// Bounded non-negative integer (0..10000); tests against fake-herdr set HERDR_START_SETTLE_MS=0.
function startSettleMs() {
  const raw = process.env.HERDR_START_SETTLE_MS?.trim();
  if (!raw) return 400;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 400;
  return Math.min(Math.floor(n), 10000);
}
const snapCache = new Map(); // server key → {at, snap}
const snapInFlight = new Map(); // server key → promise
const snapGen = new Map(); // server key → generation, bumped on every invalidation

function invalidateSnapshot(srv) {
  snapGen.set(srv.key, (snapGen.get(srv.key) || 0) + 1);
  snapCache.delete(srv.key);
  snapInFlight.delete(srv.key);
}

async function fetchSnapshot(srv) {
  const raw = await herdr(srv, ['api', 'snapshot']);
  const snap = JSON.parse(raw)?.result?.snapshot;
  if (!snap) throw new HerdrError('herdr snapshot missing', 502);
  return snap;
}

/** The server's live snapshot; `fresh` skips the shared copy (checks before input, close, dialogs). */
export async function snapshot(server = null, { fresh = false } = {}) {
  const srv = herdrServer(server);
  if (!fresh) {
    const hit = snapCache.get(srv.key);
    if (hit && within(hit.at, SNAPSHOT_CACHE_MS)) return hit.snap;
    const pending = snapInFlight.get(srv.key);
    if (pending) return pending;
  }
  const gen = snapGen.get(srv.key) || 0;
  const at = Date.now();
  const job = fetchSnapshot(srv);
  if (!fresh) snapInFlight.set(srv.key, job);
  try {
    const snap = await job;
    // A mutating call since this one started makes its result too old to share.
    if ((snapGen.get(srv.key) || 0) === gen) snapCache.set(srv.key, { at, snap });
    return snap;
  } finally {
    if (snapInFlight.get(srv.key) === job) snapInFlight.delete(srv.key);
  }
}

async function herdrResult(srv, args, opts) {
  const raw = await herdr(srv, args, opts);
  try { return JSON.parse(raw.trim().split('\n').pop())?.result ?? null; } catch { return null; }
}

// ── pane metadata: argv, tty, PTY size ───────────────────────────

const PROC_CACHE_MS = 5000;
// An agent pane's command line holds while herdr reports the same terminal, agent, and agent session.
const PROC_AGENT_CACHE_MS = 60_000;
const procCache = new Map(); // pk(server, pane_id) → {at, info, sig}

// What a pane's process info is cached against: its snapshot entry's terminal, agent, and agent session.
const procSig = (raw) => (raw ? JSON.stringify([raw.terminal_id ?? null, raw.agent ?? null, raw.agent_session?.value ?? null]) : null);

// The long TTL only when the snapshot entry still matches and the pane runs an agent: shells change commands,
// and a Codex pane names its thread in argv until it reports a session.
function procTtl(hit, sig) {
  if (!sig || hit.sig !== sig || hit.info.failed) return PROC_CACHE_MS;
  // argv alone: herdr can still name an agent for a pane that has dropped back to its shell.
  const { harness } = classifyArgv(hit.info.argv);
  if (!AGENT_HARNESSES.has(harness)) return PROC_CACHE_MS;
  if ((harness === 'codex' || harness === 'claude') && !JSON.parse(sig)[2]) return PROC_CACHE_MS;
  return PROC_AGENT_CACHE_MS;
}

/** `raw` (the pane's snapshot entry) lets an agent pane's info live for PROC_AGENT_CACHE_MS; `fresh` always asks herdr. */
async function processInfo(srv, paneId, { fresh = false, raw = null } = {}) {
  const hit = procCache.get(pk(srv, paneId));
  const sig = procSig(raw);
  if (!fresh && hit && within(hit.at, procTtl(hit, sig))) return hit.info;
  let info = null;
  try {
    const r = await herdrResult(srv, ['pane', 'process-info', '--pane', paneId]);
    const pi = r?.process_info || {};
    const procs = pi.foreground_processes || [];
    const lead = procs.find(p => p.pid === pi.foreground_process_group_id) || procs[0] || null;
    let tty = null;
    // /proc is this machine's; a remote server's pids mean nothing here.
    if (pi.shell_pid && !srv.remote) {
      try { tty = await readlink(`/proc/${pi.shell_pid}/fd/0`); } catch { /* gone */ }
    }
    info = { argv: lead?.argv || [], lead_pid: lead?.pid || null, shell_pid: pi.shell_pid || null, tty: tty && tty.startsWith('/dev/pts/') ? tty : null };
  } catch {
    info = { argv: [], lead_pid: null, shell_pid: null, tty: null, failed: true };
    // A fresh look (the resume's duplicate check) never leaves a failure behind for others, nor reads one.
    if (fresh) return info;
  }
  // A call without the snapshot entry keeps the signature the last listing stored.
  procCache.set(pk(srv, paneId), { at: Date.now(), info, sig: sig ?? hit?.sig ?? null });
  return info;
}

// PTY sizes only mattered for fitting panes to the phone screen; the web terminal attaches directly.
async function ttySizes() { return {}; }
async function paneSize() { return null; }

const SHELLS = new Set(['bash', 'zsh', 'sh', 'fish', 'dash', 'ksh', 'tcsh', 'nu']);

function argValue(argv, names) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    for (const n of names) {
      if (a === n && i + 1 < argv.length) return argv[i + 1];
      if (a.startsWith(`${n}=`)) return a.slice(n.length + 1);
    }
  }
  return null;
}

// argv (+ herdr's agent detection) → {harness, model, command}.
export function classifyArgv(argv = [], agent = null) {
  const bin = basename(String(argv[0] || '')).replace(/^-/, '');
  let harness = 'other';
  if (!argv.length || SHELLS.has(bin)) harness = 'shell';
  else if (bin === 'claude') harness = 'claude';
  else if (bin === 'codex') harness = 'codex';
  else if (bin === 'pi') harness = 'pi';
  else if (bin === 'agy') harness = 'agy';
  else if (bin === 'ssh' || bin === 'mosh' || bin === 'mosh-client') harness = 'ssh';
  if (harness === 'shell' && argv.length > 1 && !argv[1].startsWith('-') && /ssh|mosh/.test(basename(argv[1]))) harness = 'ssh';
  else if (bin === 'node' && argv.some(a => /claude|codex|\/pi\b/.test(a))) {
    const joined = argv.join(' ');
    harness = /claude/.test(joined) ? 'claude' : /codex/.test(joined) ? 'codex' : 'pi';
  }
  if ((harness === 'other' || harness === 'shell') && ['claude', 'codex', 'pi', 'agy'].includes(agent)) harness = agent;
  let model = argValue(argv, ['--model', '-m']);
  if (harness === 'pi') {
    const provider = argValue(argv, ['--provider']);
    if (!model && provider) model = provider;
  }
  const command = argv.join(' ').slice(0, 160);
  return { harness, model: model || null, command };
}

// ── TUI composer parsing (draft text + region to hide) ───────────

// One ANSI line → {plain, visible}: visible drops dim (SGR 2) runs, which is how
// Claude Code and Codex draw their placeholder text.
export function splitDim(line = '') {
  let plain = '';
  let visible = '';
  let dim = false;
  const s = String(line);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\x1b') {
      const m = /^\x1b\[([0-?]*)[ -/]*([@-~])/.exec(s.slice(i));
      if (m) {
        if (m[2] === 'm') {
          const params = m[1] === '' ? ['0'] : m[1].split(';');
          for (let k = 0; k < params.length; k++) {
            const p = params[k];
            if (p === '38' || p === '48' || p === '58') { k += params[k + 1] === '5' ? 2 : 4; continue; }
            if (p === '0' || p === '') dim = false;
            else if (p === '2') dim = true;
            else if (p === '22') dim = false;
          }
        }
        i += m[0].length - 1;
        continue;
      }
      const osc = /^\x1b\][^\x07\x1b]*(\x07|\x1b\\)/.exec(s.slice(i));
      if (osc) { i += osc[0].length - 1; continue; }
      i += 1;
      continue;
    }
    if (c === '\r') continue;
    plain += c;
    if (!dim) visible += c;
  }
  return { plain, visible };
}

const isRule = (s) => {
  const t = s.trim();
  if (t.length < 8 || !t.startsWith('──') || !t.endsWith('─')) return false;
  return (t.match(/─/g) || []).length >= t.length * 0.7;
};
const isAgyTaskStrip = (lines) => {
  const nonEmpty = lines.map(l => l.replace(/ /g, ' ').trim()).filter(Boolean);
  if (!nonEmpty.length) return false;
  return nonEmpty.every(t => /^[●○◐◑◒◓✓✗×▪•]\s+\[\d{2}:\d{2}:\d{2}\]\s+\S/.test(t) || /^(?:…|\.\.\.|\+\d+|\d+\s+more)(?=\s|$)/i.test(t));
};
const cleanDraft = (lines) => lines.map(l => l.replace(/ /g, ' ').replace(/\s+$/, '')).join('\n').replace(/^\s*\n+|\n+\s*$/g, '').trim();

// Lines are ANSI lines with trailing blank lines already trimmed. Returns
// {draft, region:{start,end}} (inclusive indexes into lines) or null.
export function parseComposer(ansiLines, harness) {
  const parts = ansiLines.map(splitDim);
  const plain = parts.map(p => p.plain);
  const n = plain.length;
  const lo = Math.max(0, n - 40);
  if (harness === 'claude' || harness === 'pi' || harness === 'agy') {
    // Allow up to ~20 task-strip rows below the composer before giving up.
    const minR2 = Math.max(lo, n - (harness === 'agy' ? 24 : 12));
    for (let r2 = n - 1; r2 >= minR2; r2--) {
      if (!isRule(plain[r2])) continue;
      let steppedPastTaskStrip = false;
      for (let r1 = r2 - 1; r1 >= Math.max(lo, r2 - 30); r1--) {
        if (!isRule(plain[r1])) continue;
        const body = parts.slice(r1 + 1, r2).map(p => p.visible);
        if (harness === 'claude' || harness === 'agy') {
          const first = (parts[r1 + 1]?.plain || '').replace(/ /g, ' ');
          if (!/^[❯>!] ?/.test(first) || r2 - r1 < 2) {
            // Antigravity draws a ruled background-task box below the composer; step past it.
            if (harness === 'agy' && r2 - r1 >= 2 && isAgyTaskStrip(plain.slice(r1 + 1, r2))) {
              steppedPastTaskStrip = true;
              break;
            }
            return null;
          }
          body[0] = body[0].replace(/ /g, ' ').replace(/^[❯>] ?/, '');
          for (let k = 1; k < body.length; k++) body[k] = body[k].replace(/^ {2}/, '');
        }
        return { draft: cleanDraft(body), region: { start: r1, end: r2 } };
      }
      if (!steppedPastTaskStrip) return null;
    }
    return null;
  }
  if (harness === 'codex') {
    for (let i = n - 1; i >= Math.max(lo, n - 12); i--) {
      if (!/^› /.test(plain[i]) || /^› \d+\. /.test(plain[i])) continue;
      let end = i;
      // Continuation lines are indented; a blank line separates the footer.
      while (end + 1 < n && /^ {2}\S/.test(plain[end + 1])) end++;
      if (end === n - 1 && end > i) end--; // last line is the footer, not the draft
      const body = parts.slice(i, end + 1).map(p => p.visible);
      body[0] = body[0].replace(/^› ?/, '');
      for (let k = 1; k < body.length; k++) body[k] = body[k].replace(/^ {2}/, '');
      const start = i > 0 && plain[i - 1].trim() === '' ? i - 1 : i;
      const last = end + 1 < n && plain[end + 1].trim() === '' ? end + 1 : end;
      return { draft: cleanDraft(body), region: { start, end: last } };
    }
  }
  return null;
}

// Last meaningful line above the composer (status bars and hint rows skipped).
function lastLine(plainLines, region) {
  const stop = region ? region.start : plainLines.length;
  for (let i = stop - 1; i >= 0 && i >= stop - 60; i--) {
    const l = plainLines[i].replace(/ /g, ' ');
    if (!l.trim() || isRule(l) || /^\s{20,}\S/.test(l)) continue;
    if ((l.match(/─/g) || []).length > l.trim().length * 0.3) continue; // wrapped box borders
    if (!/[\p{L}\p{N}].*[\p{L}\p{N}]/u.test(l)) continue; // bare prompt markers
    if (/^[✻✳✶✢✽] \S/.test(l.trim())) continue; // Claude Code timing/spinner rows
    return l.trim().replace(/\s+/g, ' ').slice(0, 140);
  }
  return '';
}

async function readAnsi(srv, paneId, lines, wrapped = false) {
  const raw = await herdr(srv, ['pane', 'read', paneId, '--lines', String(lines), '--source', wrapped ? 'recent' : 'recent-unwrapped', '--format', 'ansi']);
  const out = String(raw).replace(/\r/g, '').split('\n').map(l => l.replace(/\s+$/, ''));
  while (out.length && !stripAnsi(out[out.length - 1]).trim()) out.pop();
  return out;
}

// ── app-created panes (persisted) ────────────────────────────────

// One file per server: pane ids repeat across servers.
const appPanes = new Map(); // server key → { pane_id → record }

async function loadAppPanes(srv) {
  if (appPanes.has(srv.key)) return appPanes.get(srv.key);
  let rec;
  try { rec = JSON.parse(await readFile(srv.appPanesFile, 'utf8')) || {}; } catch { rec = {}; }
  if (typeof rec !== 'object' || Array.isArray(rec)) rec = {};
  appPanes.set(srv.key, rec);
  return rec;
}

async function saveAppPanes(srv) {
  try {
    await mkdir(dirname(srv.appPanesFile), { recursive: true });
    const tmp = `${srv.appPanesFile}.tmp`;
    await writeFile(tmp, JSON.stringify(appPanes.get(srv.key) || {}, null, 2));
    await rename(tmp, srv.appPanesFile);
  } catch (err) {
    console.warn('[herdr] could not save app panes:', err.message);
  }
}

// ── pane list ────────────────────────────────────────────────────

const LAST_LINE_CACHE_MS = 2500;
// A quiet agent pane (idle, done, unknown) whose snapshot entry and transcript haven't moved keeps its screen fields this long.
const QUIET_LAST_LINE_CACHE_MS = 30_000;
const QUIET_STATUSES = new Set(['idle', 'done', 'unknown']);
const lastLineCache = new Map(); // pk(server, pane_id) → {at, revision, rawStatus, screenSig, failed, status, last_line, dialog_text, live, …}

// What a pane's screen read is reused against. herdr 0.9 doesn't bump `revision` on output, and agent TUIs (alt screen)
// never scroll, so the transcript's newest item stands in for the screen: a Claude question or permission dialog follows a
// new item. Codex writes items on completion, so its approval prompt adds none and herdr's status is the only signal.
const screenSig = (raw, tail) => JSON.stringify([
  raw?.terminal_id ?? null, raw?.agent ?? null, raw?.agent_session?.value ?? null,
  raw?.scroll?.max_offset_from_bottom ?? null, raw?.terminal_title ?? null, raw?.foreground_cwd ?? null,
  tail?.latest_item_id ?? null, tail?.last_activity_at ?? null,
]);

// The long reuse only for a quiet pane with a readable transcript and nothing running in the background;
// startup dialogs and shells have no transcript to tell a new screen by, and `unknown` on an agent harness is herdr not tracking it.
function lastLineTtl(hit, rawStatus, tail, harness) {
  if (hit.failed || !QUIET_STATUSES.has(rawStatus) || !QUIET_STATUSES.has(hit.status)) return LAST_LINE_CACHE_MS;
  if (rawStatus === 'unknown' && AGENT_HARNESSES.has(harness)) return LAST_LINE_CACHE_MS;
  if (!tail?.latest_item_id || Number(hit.live?.shells) > 0 || hit.live?.tasks?.length) return LAST_LINE_CACHE_MS;
  return QUIET_LAST_LINE_CACHE_MS;
}
const revisionSeen = new Map(); // pk(server, pane_id) → {revision, at} (at = when the revision last changed; null if unseen)

function revisionTime(paneId, revision) {
  const hit = revisionSeen.get(paneId);
  if (!hit) { revisionSeen.set(paneId, { revision, at: null }); return null; }
  if (hit.revision !== revision) { hit.revision = revision; hit.at = new Date().toISOString(); }
  return hit.at;
}

export const LOCAL_LABEL = process.env.HERDR_LOCAL_LABEL || 'Local';
const DEFAULT_MODEL_TTL_MS = 60_000;
const defaultModelCache = new Map();

// Each harness's configured default model on this box; null when unreadable.
export async function defaultModel(harness) {
  const hit = defaultModelCache.get(harness);
  if (hit && Date.now() - hit.at < DEFAULT_MODEL_TTL_MS) return hit.model;
  let model = null;
  try {
    const home = homedir();
    if (harness === 'claude') {
      const cfg = JSON.parse(await readFile(join(home, '.claude', 'settings.json'), 'utf8'));
      model = typeof cfg.model === 'string' ? normalizeClaudeModel(cfg.model) : null;
    } else if (harness === 'codex') {
      const toml = await readFile(join(home, '.codex', 'config.toml'), 'utf8');
      model = /^model\s*=\s*"([^"]+)"/m.exec(toml)?.[1] ?? null;
    } else if (harness === 'pi') {
      const cfg = JSON.parse(await readFile(join(home, '.pi', 'agent', 'settings.json'), 'utf8'));
      model = typeof cfg.defaultModel === 'string' ? cfg.defaultModel : null;
    } else if (harness === 'agy') {
      const cfg = JSON.parse(await readFile(join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
      model = typeof cfg.model === 'string' ? cfg.model : null;
    }
  } catch { model = null; }
  defaultModelCache.set(harness, { at: Date.now(), model });
  return model;
}

// argv --model wins; else the model seen on screen; else the box's configured default.
async function fillModel(p, screenHit) {
  if (p.model) return;
  if (screenHit) { p.model = screenHit; p.model_source = 'screen'; return; }
  if (!['claude', 'codex', 'pi', 'agy'].includes(p.harness)) return;
  // The configured default is this user's; another server's harnesses run as someone else.
  if (p.server && p.server !== DEFAULT_SERVER) return;
  const d = await defaultModel(p.harness);
  if (d) { p.model = d; p.model_source = 'default'; }
}

// Screen-derived fields shared by the list and /read.
const AGENT_HARNESSES = new Set(['claude', 'codex', 'agy', 'pi']);
function screenFields(ansiLines, harness, agentStatus, comp) {
  const plain = ansiLines.map(stripAnsi);
  const blocked = agentStatus === 'blocked' || (AGENT_HARNESSES.has(harness) && hasVisibleDialog(plain, comp?.region?.end ?? null));
  const status = blocked ? 'blocked' : agentStatus;
  return {
    plain,
    status,
    live: parseLive(plain, { harness, agentStatus: status, stop: blocked ? null : (comp?.region?.start ?? null), composerEnd: blocked ? null : (comp?.region?.end ?? null) }),
    dialog_text: blocked ? dialogText(plain, { harness }) : null,
    dialog_active_tab: blocked ? activeTabFromAnsi(ansiLines) : null,
    model: screenModel(plain, harness),
    context: screenContext(plain, harness),
  };
}

// Structured pending questions from the harness's JSONL when blocked; never throws.
async function pendingQuestionsForPane(srv, raw, info) {
  try {
    const rec = info ? await withInferredSession(srv, raw, info) : raw;
    if (!rec?.agent_session) return null;
    const session = await resolveSession(rec, srv.roots, fsFor(srv));
    if (!session?.path) return null;
    return await pendingQuestionsIn({ ...session, fs: fsFor(srv) });
  } catch {
    return null;
  }
}

// Context windows seen on screen (tokens ÷ statusline %) by harness:model, so a pane without the statusline can still show a %.
const learnedWindows = new Map();

// The catalog's `context_window` for the model, or null.
function catalogWindow(harness, model) {
  if (!model) return null;
  const entry = harnessCatalog().find(h => h.id === harness || h.kind === harness)?.models?.find(m => m.id === model);
  const w = Number(entry?.context_window);
  return Number.isFinite(w) && w > 0 ? w : null;
}

function fillContext(p, screen, tail) {
  const key = `${p.harness}:${p.model}`;
  const ctx = sessionContext({ screen, logTokens: tail.context_tokens, logWindow: tail.context_window, window: catalogWindow(p.harness, p.model) ?? learnedWindows.get(key) ?? null });
  // Learn from a fresh statusline reading (snapped, % big enough for tokens ÷ % to be close); newer readings replace older ones.
  if (ctx?.source === 'screen' && p.model && ctx.pct >= 10 && tail.context_tokens && !tail.context_window && !catalogWindow(p.harness, p.model)) {
    const w = impliedWindow(tail.context_tokens, ctx.pct);
    if (w) learnedWindows.set(key, w);
  }
  p.context = ctx;
}

// Transcript-derived list fields; never throws.
async function transcriptFields(srv, raw, info) {
  const empty = { last_assistant_text: null, last_activity_at: null, latest_item_id: null };
  try {
    const rec = info ? await withInferredSession(srv, raw, info) : raw;
    if (!rec?.agent_session) return empty;
    const session = await resolveSession(rec, srv.roots, fsFor(srv));
    if (!session?.path) return empty;
    return await transcriptTail({ ...session, fs: fsFor(srv) }, assistantSnippet);
  } catch {
    return empty;
  }
}

function basePanes(snap, srv) {
  const workspaces = new Map((snap.workspaces || []).map(w => [w.workspace_id, w]));
  const tabs = new Map((snap.tabs || []).map(t => [t.tab_id, t]));
  return (snap.panes || []).map((p, idx) => {
    const status = STATUS_ORDER[p.agent_status] !== undefined ? p.agent_status : 'unknown';
    const ws = workspaces.get(p.workspace_id) || {};
    const tab = tabs.get(p.tab_id) || {};
    const out = {
      pane_id: p.pane_id,
      workspace_id: p.workspace_id,
      workspace_label: ws.label || '',
      tab_id: p.tab_id,
      tab_label: tab.label || '',
      tab_pane_count: tab.pane_count ?? null,
      label: p.label || '',
      title: p.terminal_title_stripped || p.terminal_title || '',
      agent: p.agent || null,
      agent_session_id: p.agent_session?.value || null,
      agent_status: status,
      needs_attention: status === 'blocked' || status === 'done',
      cwd: p.foreground_cwd || p.cwd || '',
      host: '',
      host_label: LOCAL_LABEL,
      terminal_id: p.terminal_id,
      server: srv.key,
      revision: p.revision ?? 0,
      _sort: [STATUS_ORDER[status], ws.number ?? 999, tab.number ?? 999, idx],
    };
    Object.defineProperty(out, '_raw', { value: p, enumerable: false });
    return out;
  });
}

/** `paneIds` limits the listing (and the costly enrichment) to those panes. Each pane carries its `server` key. `fresh` skips the shared snapshot. */
export async function listPanes({ enrich = true, paneIds = null, server = null, fresh = false } = {}) {
  const srv = herdrServer(server);
  const snap = await snapshot(srv, { fresh });
  const panes = paneIds ? basePanes(snap, srv).filter(p => paneIds.includes(p.pane_id)) : basePanes(snap, srv);
  panes.sort((a, b) => {
    for (let i = 0; i < a._sort.length; i++) if (a._sort[i] !== b._sort[i]) return a._sort[i] - b._sort[i];
    return 0;
  });
  for (const p of panes) delete p._sort;
  if (enrich) {
    const created = await loadAppPanes(srv);
    const live = new Set(panes.map(p => p.pane_id));
    let pruned = false;
    // A filtered listing can't tell which other panes are gone.
    if (!paneIds) for (const id of Object.keys(created)) if (!live.has(id)) { delete created[id]; pruned = true; }
    if (pruned) await saveAppPanes(srv);
    const infos = await Promise.all(panes.map(p => processInfo(srv, p.pane_id, { raw: p._raw })));
    const sizes = await ttySizes(infos.map(i => i.tty));
    await Promise.all(panes.map(async (p, i) => {
      const cls = classifyArgv(infos[i].argv, p.agent);
      p.harness = cls.harness;
      p.model = cls.model;
      p.model_source = cls.model ? 'argv' : null;
      p.command = cls.command;
      const s = sizes[infos[i].tty];
      p.pty = s ? { cols: s[1], rows: s[0] } : null;
      p.created_by_app = Boolean(created[p.pane_id]);
      const key = pk(srv, p.pane_id);
      const revAt = revisionTime(key, p.revision);
      const resolvedRaw = await withInferredSession(srv, p._raw, infos[i]);
      if (!p.agent_session_id && resolvedRaw?.agent_session?.value) p.agent_session_id = resolvedRaw.agent_session.value;
      const tail = await transcriptFields(srv, resolvedRaw);
      p.last_assistant_text = tail.last_assistant_text;
      p.last_activity_at = tail.last_activity_at || revAt;
      p.latest_item_id = tail.latest_item_id;
      const hit = lastLineCache.get(key);
      const sig = screenSig(resolvedRaw, tail);
      if (hit && hit.revision === p.revision && hit.rawStatus === p.agent_status && hit.screenSig === sig && within(hit.at, lastLineTtl(hit, p.agent_status, tail, cls.harness))) {
        p.agent_status = hit.status;
        p.needs_attention = p.agent_status === 'blocked' || p.agent_status === 'done';
        p.last_line = hit.last_line;
        p.dialog_text = hit.dialog_text;
        p.dialog_active_tab = hit.dialog_active_tab ?? null;
        p.dialog_questions = hit.dialog_questions ?? null;
        p.live = hit.live ? { ...hit.live, now: new Date().toISOString() } : null;
        await fillModel(p, hit.model);
        fillContext(p, hit.context, tail);
        return;
      }
      const rawStatus = p.agent_status;
      let screenHit = null;
      let screenCtx = null;
      let failed = false;
      try {
        const lines = await readAnsi(srv, p.pane_id, 100);
        const comp = rawStatus === 'blocked' ? null : parseComposer(lines, cls.harness);
        const scr = screenFields(lines, cls.harness, rawStatus, comp);
        p.agent_status = scr.status;
        p.needs_attention = p.agent_status === 'blocked' || p.agent_status === 'done';
        p.last_line = lastLine(scr.plain, comp?.region);
        p.dialog_text = scr.dialog_text;
        p.dialog_active_tab = scr.dialog_active_tab;
        p.dialog_questions = p.agent_status === 'blocked' ? await pendingQuestionsForPane(srv, resolvedRaw) : null;
        p.live = scr.live;
        screenHit = scr.model;
        screenCtx = scr.context;
      } catch {
        failed = true;
        p.last_line = '';
        p.dialog_text = null;
        p.dialog_active_tab = null;
        p.dialog_questions = null;
        p.live = null;
      }
      await fillModel(p, screenHit);
      fillContext(p, screenCtx, tail);
      lastLineCache.set(key, { at: Date.now(), revision: p.revision, rawStatus, screenSig: sig, failed, status: p.agent_status, last_line: p.last_line, dialog_text: p.dialog_text, dialog_active_tab: p.dialog_active_tab, dialog_questions: p.dialog_questions, live: p.live, model: screenHit, context: screenCtx });
    }));
    if (!paneIds) {
      const liveKeys = new Set(panes.map(p => pk(srv, p.pane_id)));
      const mine = (k) => (srv.key === DEFAULT_SERVER ? !k.includes('\u0000') : k.startsWith(`${srv.key}\u0000`));
      for (const cache of [revisionSeen, lastLineCache, procCache]) for (const k of cache.keys()) if (mine(k) && !liveKeys.has(k)) cache.delete(k);
    }
  }
  return { panes, focused_pane_id: snap.focused_pane_id || null, server: { version: snap.version || null } };
}

// Always a fresh snapshot: it gates input, closes, moves, and dialog answers.
async function requirePane(srv, paneId) {
  if (typeof paneId !== 'string' || !/^[\w:.-]{1,64}$/.test(paneId)) {
    throw new HerdrError('invalid pane id', 400, 'invalid_pane');
  }
  const snap = await snapshot(srv, { fresh: true });
  const pane = basePanes(snap, srv).find(p => p.pane_id === paneId);
  if (!pane) throw new HerdrError(`pane ${paneId} not found`, 404, 'pane_not_found');
  pane.layout = (snap.layouts || []).find(l => l.tab_id === pane.tab_id) || null;
  pane.focused_pane_id = snap.focused_pane_id || null;
  pane.workspaces = snap.workspaces || [];
  return pane;
}

async function paneHarness(srv, pane) {
  const info = await processInfo(srv, pane.pane_id, { raw: pane._raw });
  return classifyArgv(info.argv, pane.agent).harness;
}

async function composerState(srv, pane, harness) {
  const lines = await readAnsi(srv, pane.pane_id, 120);
  const comp = pane.agent_status === 'blocked' ? null : parseComposer(lines, harness);
  return { lines, comp };
}

export async function readPane(paneId, lines = 300, wrapped = false, server = null, { includeQuestions = true } = {}) {
  const srv = herdrServer(server);
  const pane = await requirePane(srv, paneId);
  const n = Math.max(1, Math.min(parseInt(lines, 10) || 300, 2000));
  const info = await processInfo(srv, pane.pane_id, { raw: pane._raw });
  const harness = classifyArgv(info.argv, pane.agent).harness;
  const ansi = await readAnsi(srv, paneId, n, wrapped);
  const plain = ansi.map(l => stripAnsi(l).replace(/\s+$/, ''));
  const comp = pane.agent_status === 'blocked' ? null : parseComposer(ansi, harness);
  const scr = screenFields(ansi, harness, pane.agent_status, comp);
  const dialogQuestions = includeQuestions && scr.status === 'blocked' ? await pendingQuestionsForPane(srv, await withInferredSession(srv, pane._raw, info)) : null;
  return {
    pane_id: paneId,
    text: plain.join('\n'),
    status: scr.status,
    title: pane.title,
    revision: pane.revision,
    harness,
    draft: comp?.draft || '',
    input_region: comp?.region || null,
    pty: await paneSize(paneId),
    live: scr.live,
    dialog_text: scr.dialog_text,
    dialog_active_tab: scr.dialog_active_tab,
    dialog_questions: dialogQuestions,
  };
}

// Serializes mutating calls per pane so a clear never wipes another send's pasted text.
const paneLocks = new Map();
function withPaneLock(paneId, fn) {
  const prev = paneLocks.get(paneId) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {});
  paneLocks.set(paneId, tail);
  tail.then(() => { if (paneLocks.get(paneId) === tail) paneLocks.delete(paneId); });
  return run;
}

// ── draft clearing ───────────────────────────────────────────────

const CLEAR_ROUND = ['ctrl+e', 'ctrl+u', 'ctrl+k', 'backspace'];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Empties the agent TUI's input box line by line (Ctrl+E, Ctrl+U, Ctrl+K, Backspace);
// never Ctrl+C or Esc. Claude Code keeps the text in its kill ring (Ctrl+Y).
async function clearDraftFor(srv, pane, harness) {
  let { comp } = await composerState(srv, pane, harness);
  if (!comp) return { ok: true, cleared: false, draft: '', composer: false };
  if (!comp.draft) return { ok: true, cleared: false, draft: '', composer: true };
  const before = comp.draft;
  let last = comp.draft;
  let stuck = 0;
  for (let round = 0; round < 40; round++) {
    await herdr(srv, ['pane', 'send-keys', pane.pane_id, ...CLEAR_ROUND]);
    await sleep(120);
    ({ comp } = await composerState(srv, pane, harness));
    if (!comp) throw new HerdrError('input box disappeared while clearing', 409, 'draft_not_cleared');
    if (!comp.draft) {
      console.log(`[herdr] cleared ${before.length}-char draft in ${pane.pane_id}`);
      return { ok: true, cleared: true, draft: '', previous: before.slice(0, 2000), composer: true };
    }
    stuck = comp.draft === last ? stuck + 1 : 0;
    last = comp.draft;
    if (stuck >= 3) break;
  }
  throw new HerdrError('could not clear the text in the terminal input box', 409, 'draft_not_cleared');
}

async function clearDraftUnlocked(srv, paneId) {
  const pane = await requirePane(srv, paneId);
  if (pane.agent_status === 'blocked') throw new HerdrError('agent is waiting at a dialog', 409, 'agent_blocked');
  return clearDraftFor(srv, pane, await paneHarness(srv, pane));
}

// client_id → sent-at, so a phone retry after a slow send doesn't type the prompt twice.
const recentPrompts = new Map();
const PROMPT_DEDUPE_MS = 2 * 60 * 1000;

// Harnesses whose input box takes a bracketed paste with line breaks as one prompt (checked with herdr 0.9:
// claude, codex, pi, agy). Anything else, and plain shells, get one line: a newline there submits or runs early.
export const MULTILINE_PROMPT_HARNESSES = new Set(['claude', 'codex', 'pi', 'agy']);

/**
 * Prompt text made safe to paste: CRLF/CR become LF, control characters other than tab and newline
 * are dropped, trailing spaces and edge blank lines go (first-line indent stays), and runs of blank lines shrink to one. With `multiline` false
 * everything is folded onto one line (tabs too, so a shell doesn't complete on them).
 */
export function normalizePromptText(text, { multiline = false } = {}) {
  const s = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
  if (!multiline) return s.replace(/\s*\n\s*/g, ' ').replace(/\t/g, ' ').trim();
  return s.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').replace(/^\n+|\s+$/g, '');
}

/** Why `text` can't be pasted into a pane on `srv` in one go, or null when it can. */
export function promptTooLong(text, srv = null) {
  if (srv?.remote) {
    // The remote host agent refuses longer arguments (ARG_MAX in bin/herdr-host-agent.mjs); +1 for the leading-dash guard.
    return text.length + 1 > REMOTE_PROMPT_CHARS
      ? `Message is ${formatCount(text.length)} characters; sessions on a remote herdr host take up to ${formatCount(REMOTE_PROMPT_CHARS - 1)}. Shorten it or split it into two messages.`
      : null;
  }
  const bytes = Buffer.byteLength(text, 'utf8');
  return bytes > MAX_PROMPT_BYTES
    ? `Message is ${formatCount(bytes)} bytes; one terminal paste takes up to ${formatCount(MAX_PROMPT_BYTES)}.`
    : null;
}

/** True while a prompt with `clientId` counts as already sent to this pane (promptPane would skip it). */
export function promptAlreadySent(paneId, clientId, server = null) {
  if (!clientId) return false;
  const at = recentPrompts.get(`${pk(herdrServer(server), paneId)}|${String(clientId).slice(0, 120)}`);
  return at != null && Date.now() - at <= PROMPT_DEDUPE_MS;
}

// True when the pane's screen ends in a question dialog's footer (below any composer, as the list reads it); false when unreadable.
async function dialogOnScreen(srv, pane, harness) {
  try {
    const { lines, comp } = await composerState(srv, pane, harness);
    return hasVisibleDialog(lines.map(stripAnsi), comp?.region?.end ?? null);
  } catch {
    return false;
  }
}

const NO_AGENT_MESSAGE = 'That session has no agent running, only a shell. Start the agent again before sending a message.';

async function promptPaneUnlocked(srv, paneId, text, clientId = null, { pointer = false, agentOnly = false } = {}) {
  const pane = await requirePane(srv, paneId);
  const flat = normalizePromptText(text);
  if (!flat) throw new HerdrError('text required', 400, 'empty_text');
  // agentOnly: never fall back to `pane run`, which would execute the text in the shell an exited agent left.
  if (agentOnly && !pane.agent) throw new HerdrError(NO_AGENT_MESSAGE, 409, 'no_agent');
  // `pane run` would execute a long message's file pointer (the agent exited and left its shell).
  if (pointer && !pane.agent) throw new HerdrError('That session has no agent running, only a shell, so a message too long to paste can\'t go as a file. Start the agent again or send a shorter message.', 409, 'no_agent_for_file');
  const key = clientId ? `${pk(srv, paneId)}|${String(clientId).slice(0, 120)}` : null;
  const now = Date.now();
  for (const [k, at] of recentPrompts) if (now - at > PROMPT_DEDUPE_MS) recentPrompts.delete(k);
  if (key && recentPrompts.has(key)) return { ok: true, duplicate: true };
  if (pane.agent && pane.agent_status === 'blocked') throw new HerdrError('agent is waiting at a dialog; answer it with keys', 409, 'agent_blocked');
  const harness = pane.agent ? await paneHarness(srv, pane) : null;
  // herdr's status can lag a question on screen, and a paste would land in its text field.
  if (pane.agent && AGENT_HARNESSES.has(harness) && await dialogOnScreen(srv, pane, harness)) throw new HerdrError('A question is open in this session. Answer it in the question card (or pick "Chat about this") before sending a message.', 409, 'agent_blocked');
  const pasted = MULTILINE_PROMPT_HARNESSES.has(harness) ? normalizePromptText(text, { multiline: true }) : flat;
  const tooLong = promptTooLong(pasted, srv);
  if (tooLong) throw new HerdrError(tooLong, 413, 'text_too_long');
  if (key) recentPrompts.set(key, now);
  // herdr would parse leading dashes as options.
  const arg = (t) => (t.startsWith('-') ? ` ${t}` : t);
  let cleared = null;
  try {
    if (pane.agent) {
      // Leftover text in the TUI box would be glued in front of the paste.
      if (MULTILINE_PROMPT_HARNESSES.has(harness)) {
        const r = await clearDraftFor(srv, pane, harness);
        if (r.cleared) cleared = r.previous;
      }
      // agent prompt sends a bracketed paste and refuses blocked agents.
      try {
        await herdr(srv, ['agent', 'prompt', paneId, arg(pasted)], { timeout: 20000 });
      } catch (err) {
        if (err.code !== 'agent_not_found') throw err;
        if (agentOnly) throw new HerdrError(NO_AGENT_MESSAGE, 409, 'no_agent');
        await herdr(srv, ['pane', 'run', paneId, arg(flat)]);
      }
    } else {
      await herdr(srv, ['pane', 'run', paneId, arg(flat)]);
    }
  } catch (err) {
    if (key) recentPrompts.delete(key);
    throw err;
  }
  return cleared ? { ok: true, cleared_draft: cleared } : { ok: true };
}

export function mapKeys(keys) {
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > 16) {
    throw new HerdrError('keys must be a non-empty array (max 16)', 400, 'invalid_keys');
  }
  return keys.map(k => {
    if (!Object.prototype.hasOwnProperty.call(KEY_MAP, k)) throw new HerdrError(`key not allowed: ${String(k).slice(0, 20)}`, 400, 'invalid_key');
    return KEY_MAP[k];
  });
}

/**
 * Validate typed terminal input: key names (KEY_MAP or RAW_KEYS) and { text } runs.
 * Returns ordered herdr calls: consecutive named keys share one send-keys, everything else one send-text.
 */
export function planInput(items) {
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_INPUT_ITEMS) {
    throw new HerdrError(`input must be a non-empty array (max ${MAX_INPUT_ITEMS})`, 400, 'invalid_input');
  }
  const calls = [];
  let textTotal = 0;
  const push = (kind, value) => {
    const last = calls[calls.length - 1];
    if (last && last.kind === kind) {
      if (kind === 'keys') last.value.push(value); else last.value += value;
    } else calls.push({ kind, value: kind === 'keys' ? [value] : value });
  };
  for (const item of items) {
    if (typeof item === 'string') {
      if (Object.prototype.hasOwnProperty.call(KEY_MAP, item)) push('keys', KEY_MAP[item]);
      else if (Object.prototype.hasOwnProperty.call(RAW_KEYS, item)) push('text', RAW_KEYS[item]);
      else throw new HerdrError(`key not allowed: ${item.slice(0, 20)}`, 400, 'invalid_key');
    } else if (item && typeof item === 'object' && typeof item.text === 'string') {
      // Typed or pasted text: printable characters, tabs, and line breaks only.
      const text = item.text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
      textTotal += Buffer.byteLength(text, 'utf8');
      if (textTotal > MAX_INPUT_BYTES) throw new HerdrError(`Typed text is ${formatCount(textTotal)} bytes; the terminal takes up to ${formatCount(MAX_INPUT_BYTES)} per send.`, 400, 'invalid_input');
      if (text) push('text', text);
    } else {
      throw new HerdrError('input items must be key names or { text }', 400, 'invalid_input');
    }
  }
  return calls;
}

async function sendInputUnlocked(srv, paneId, items) {
  const calls = planInput(items);
  await requirePane(srv, paneId);
  for (const c of calls) {
    if (c.kind === 'keys') await herdr(srv, ['pane', 'send-keys', paneId, ...c.value]);
    // send-text delivers \n as a bare LF, which agent TUIs take as a newline in the box, not Enter.
    else await herdr(srv, ['pane', 'send-text', paneId, c.value]);
  }
  return { ok: true };
}

async function sendKeysUnlocked(srv, paneId, keys) {
  const mapped = mapKeys(keys);
  await requirePane(srv, paneId);
  await herdr(srv, ['pane', 'send-keys', paneId, ...mapped]);
  return { ok: true };
}

// ── full-screen sizing (zoom + headless client) ──────────────────

/**
 * Harness catalog. Model rosters are per-install config (config/sessions.json,
 * see sessions.example.json); without it, each harness takes a free-form model
 * and starts on its own default.
 *
 * Harness: { id, label, kind (herdr agent kind; null = plain shell), default?,
 *   models?: [{ id, label, args? }], args?: string[] ("{model}" is replaced),
 *   skipPermissionsArgs?: string[] }
 */
const BUILTIN_HARNESSES = [
  { id: 'claude', label: 'Claude Code', kind: 'claude', models: [], args: ['--model', '{model}'], skipPermissionsArgs: ['--dangerously-skip-permissions'] },
  { id: 'codex', label: 'Codex', kind: 'codex', models: [], args: ['-m', '{model}'], skipPermissionsArgs: ['--dangerously-bypass-approvals-and-sandbox'] },
  { id: 'pi', label: 'pi', kind: 'pi', models: [], args: ['--model', '{model}'], skipPermissionsArgs: [] },
  { id: 'agy', label: 'Antigravity', kind: 'agy', models: [], args: ['--model', '{model}'], skipPermissionsArgs: ['--dangerously-skip-permissions'] },
  { id: 'shell', label: 'Shell', kind: null, models: [] },
];

let catalogCache = null;
export function harnessCatalog() {
  if (catalogCache) return catalogCache;
  // No install config: built-in harnesses.
  const configured = sessionsConfig();
  const list = Array.isArray(configured?.harnesses) && configured.harnesses.length ? configured.harnesses : BUILTIN_HARNESSES;
  catalogCache = list.map((h) => ({ models: [], ...h }));
  return catalogCache;
}

export async function catalog(server = null) {
  const srv = herdrServer(server);
  const cwds = srv.defaultCwd ? [srv.defaultCwd] : [];
  try {
    const snap = await snapshot(srv);
    for (const p of snap.panes || []) {
      const c = p.foreground_cwd || p.cwd;
      if (c && !cwds.includes(c)) cwds.push(c);
    }
  } catch { /* catalog still useful without live cwds */ }
  const created = await loadAppPanes(srv);
  for (const v of Object.values(created)) if (v?.cwd && !cwds.includes(v.cwd)) cwds.push(v.cwd);
  return { harnesses: harnessCatalog(), cwds: cwds.slice(0, 16) };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Arguments that reopen a saved session: Claude/Antigravity `--resume <uuid>`, Codex `resume <uuid> …`, pi `--session <file>`.
export function resumeArgs(kind, id, args, server = null) {
  if (!id) return args;
  if ((kind === 'claude' || kind === 'agy') && UUID.test(id)) return [...args, '--resume', id];
  if (kind === 'codex' && UUID.test(id)) return ['resume', id, ...args];
  if (kind === 'pi' && id.endsWith('.jsonl') && resolvePath(id) === id && insideRoots({ source: 'pi', path: id }, server) === id) return [...args, '--session', id];
  throw new HerdrError(`can't resume a ${kind || 'shell'} session`, 400, 'resume_unsupported');
}

/**
 * Launch flags that make a harness compact automatically at about `tokens` (nothing when null).
 * Claude Code: --autocompact <tokens> (100k or more). Codex: -c model_auto_compact_token_limit=<tokens>.
 * Antigravity takes an env var instead (autoCompactEnv); pi has no launch knob.
 * A catalog entry that already sets the flag keeps its own.
 */
export function autoCompactArgs(kind, tokens, existing = []) {
  if (!Number.isSafeInteger(tokens) || tokens <= 0) return [];
  if (kind === 'claude' && !existing.includes('--autocompact')) return ['--autocompact', String(tokens)];
  if (kind === 'codex' && !existing.some(a => String(a).startsWith('model_auto_compact_token_limit='))) return ['-c', `model_auto_compact_token_limit=${tokens}`];
  return [];
}

/** Pane env for the same setting: Antigravity reads AGY_CLI_AUTO_COMPACT_OVERRIDE (a token count). */
export function autoCompactEnv(kind, tokens) {
  if (!Number.isSafeInteger(tokens) || tokens <= 0) return {};
  return kind === 'agy' ? { AGY_CLI_AUTO_COMPACT_OVERRIDE: String(tokens) } : {};
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * The effort a launch's catalog args already fix, or null: Claude --effort, Codex model_reasoning_effort=,
 * pi --thinking or a ":<level>" suffix on its --model (flags in "--flag value" or "--flag=value" form).
 */
export function fixedEffort(kind, args = []) {
  const a = args.map(String);
  const valueOf = (flag) => {
    for (let i = 0; i < a.length; i++) {
      if (a[i] === flag) return a[i + 1] ?? null;
      if (a[i].startsWith(`${flag}=`)) return a[i].slice(flag.length + 1);
    }
    return null;
  };
  if (kind === 'claude') return valueOf('--effort');
  if (kind === 'codex') {
    const m = a.map(x => /(?:^|\s)model_reasoning_effort\s*=\s*"?([\w-]+)"?/.exec(x)).find(Boolean);
    return m ? m[1] : null;
  }
  if (kind === 'pi') return valueOf('--thinking') ?? (/:(off|minimal|low|medium|high|xhigh|max)$/.exec(valueOf('--model') ?? '')?.[1] ?? null);
  return null;
}

/**
 * Launch flags for a reasoning effort (nothing when null). Claude Code: --effort <level>.
 * Codex: -c model_reasoning_effort=<level>. pi: --thinking <level>. Antigravity carries it in
 * the model id instead. A catalog entry that already fixes the effort keeps it, and a different
 * requested effort is refused rather than launched at the catalog's level.
 */
export function effortArgs(kind, effort, existing = []) {
  if (!effort) return [];
  if (!EFFORTS.includes(effort)) throw new HerdrError('invalid effort', 400, 'invalid_effort');
  const fixed = fixedEffort(kind, existing);
  if (fixed) {
    if (fixed !== effort) throw new HerdrError(`this harness's catalog entry runs at ${String(fixed).slice(0, 12)} effort, not ${effort}`, 400, 'effort_mismatch');
    return [];
  }
  if (kind === 'claude') return ['--effort', effort];
  if (kind === 'codex') return ['-c', `model_reasoning_effort=${effort}`];
  if (kind === 'pi') return ['--thinking', effort];
  return [];
}

/** Optional per-harness worker env overrides from config/sessions.json (`workerEnv`). */
export function workerExtraEnv(harness) {
  const h = harnessCatalog().find(x => x.id === harness);
  if (!h?.workerEnv || typeof h.workerEnv !== 'object' || Array.isArray(h.workerEnv)) return {};
  const out = {};
  for (const [k, v] of Object.entries(h.workerEnv)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

/**
 * Build the herdr agent launch for a harness + model. `skipPermissions` adds the harness's bypass flags;
 * `senderNote` tells Claude Code what the "[From <name>]" message tags mean; `isWorker` selects `workerArgs`
 * when configured for lean managed-worker launches.
 */
export function launchSpec(harness, model, { skipPermissions = true, resume = null, server = null, senderNote = false, appendSystemPrompt = null, autoCompactTokens = null, effort = null, isWorker = false } = {}) {
  const h = harnessCatalog().find(x => x.id === harness);
  if (!h) throw new HerdrError(`unknown harness ${String(harness).slice(0, 20)}`, 400, 'invalid_harness');
  if (!h.kind) return { h, model: null, kind: null, args: [] };
  const m = model || h.default || null;
  // A value, never a flag: no leading dash.
  if (m && !/^[\w.:/@][\w.:/@-]{0,79}$/.test(m)) throw new HerdrError('invalid model id', 400, 'invalid_model');
  if (h.models.length && m && !h.models.some(x => x.id === m)) throw new HerdrError(`unknown model ${String(m).slice(0, 40)}`, 400, 'invalid_model');
  const entry = h.models.find(x => x.id === m);
  const baseArgs = isWorker && Array.isArray(h.workerArgs) ? h.workerArgs : (h.args || []);
  const template = entry?.args || baseArgs;
  // A "{model}" arg and the flag right before it drop out when no model is chosen.
  const args = [];
  for (let i = 0; i < template.length; i++) {
    if (template[i + 1] === '{model}' && !m) { i++; continue; }
    if (template[i] === '{model}') { if (m) args.push(m); continue; }
    args.push(template[i]);
  }
  if (skipPermissions) args.push(...(h.skipPermissionsArgs || []));
  // A catalog entry with its own --append-system-prompt keeps it (Claude reads one of each flag).
  // herdr agent start rejects control chars (including newlines) in argv; flatten to one line.
  const flattenArg = (s) => String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]+/g, '').replace(/\s{2,}/g, ' ').trim();
  const systemParts = [senderNote ? SENDER_NOTE : null, appendSystemPrompt].map(flattenArg).filter(Boolean);
  if (systemParts.length && h.kind === 'claude' && !args.includes('--append-system-prompt')) {
    args.push('--append-system-prompt', systemParts.join(' '));
  }
  args.push(...effortArgs(h.kind, effort, args));
  args.push(...autoCompactArgs(h.kind, autoCompactTokens, args));
  // The effort the harness actually runs at: the catalog's own, else the requested one (Antigravity: in the model id).
  const ran = h.kind === 'agy' ? null : (fixedEffort(h.kind, args) ?? null);
  return { h, model: m, kind: h.kind, effort: ran, args: resume ? resumeArgs(h.kind, resume, args, server) : args };
}

// client_id → in-flight/finished create, so a retry after a dropped connection returns the first session.
const recentCreates = new Map();
const CREATE_DEDUPE_MS = 2 * 60 * 1000;

export function createSession(body = {}) {
  const id = body.client_id ? `${herdrServer(body.server).key}|${String(body.client_id).slice(0, 120)}` : null;
  const now = Date.now();
  for (const [k, v] of recentCreates) if (now - v.at > CREATE_DEDUPE_MS) recentCreates.delete(k);
  if (id && recentCreates.has(id)) return recentCreates.get(id).promise;
  const promise = createSessionOnce(body);
  if (id) {
    recentCreates.set(id, { at: now, promise });
    promise.catch(() => recentCreates.delete(id));
  }
  return promise;
}

// Codex opens on an "Update available" menu when its npm package is behind; Esc is its documented skip.
async function skipCodexUpdatePrompt(srv, paneId) {
  for (let i = 0; i < 20; i++) {
    let screen = '';
    try { screen = await herdr(srv, ['pane', 'read', paneId, '--source', 'visible', '--lines', '40', '--format', 'text']); } catch { return false; }
    if (/Update available/.test(screen) && /esc skip/i.test(screen)) {
      await herdr(srv, ['pane', 'send-keys', paneId, 'Escape']);
      await sleep(1500);
      continue;
    }
    try {
      const pane = (await listPanes({ server: srv, paneIds: [paneId] })).panes.find(p => p.pane_id === paneId);
      if (pane && (pane.agent_status === 'idle' || pane.agent_status === 'done')) return true;
    } catch { /* keep polling */ }
    await sleep(1000);
  }
  return false;
}

const cleanWorkspaceLabel = (label) => (label ? String(label).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 60) : null);

/**
 * The herdr workspace for an agents workspace: the first of `preferIds` still open
 * (renamed to `label` if it drifted), else the one labelled `label`, else null.
 */
function findWorkspace(snap, { label = null, preferIds = [] } = {}) {
  const all = snap.workspaces || [];
  for (const id of preferIds || []) {
    const ws = id && all.find(w => w.workspace_id === id);
    if (ws) return ws;
  }
  return label ? all.find(w => w.label === label) || null : null;
}

export async function renameWorkspace(workspaceId, label, server = null) {
  const srv = herdrServer(server);
  const clean = cleanWorkspaceLabel(label);
  if (!clean) throw new HerdrError('workspace label is required', 400, 'invalid_label');
  await herdr(srv, ['workspace', 'rename', workspaceId, clean]);
  return { ok: true, workspace_id: workspaceId, label: clean };
}

/**
 * Move a pane into its own new tab in another herdr workspace. Pane ids change on
 * a move (terminal ids don't), so callers must use the returned pane id.
 */
export async function moveToWorkspace(paneId, workspaceId, label = null, server = null) {
  const srv = herdrServer(server);
  const pane = await requirePane(srv, paneId);
  if (pane.workspace_id === workspaceId && (pane.tab_pane_count || 1) <= 1) return { ok: true, pane_id: paneId, tab_id: pane.tab_id, workspace_id: workspaceId, moved: false };
  const tabLabel = String(label || pane.tab_label || pane.label || pane.title || pane.agent || 'Session').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 40) || 'Session';
  const args = ['pane', 'move', paneId, '--new-tab', '--workspace', workspaceId, '--label', tabLabel, '--no-focus'];
  let r = (await herdrResult(srv, args))?.move_result || {};
  if (!r.changed && r.reason === 'zoomed_tab') {
    await herdr(srv, ['pane', 'zoom', paneId, '--off']);
    r = (await herdrResult(srv, args))?.move_result || {};
  }
  if (!r.changed) throw new HerdrError(`herdr did not move the pane (${r.reason || 'unknown'})`, 409, 'move_failed');
  const newId = r.pane?.pane_id || paneId;
  const tabId = r.created_tab?.tab_id || r.pane?.tab_id || null;
  procCache.delete(pk(srv, paneId));
  const record = await loadAppPanes(srv);
  if (record[paneId] && newId !== paneId) { record[newId] = record[paneId]; delete record[paneId]; await saveAppPanes(srv); }
  console.log(`[herdr] moved ${paneId} → ${newId} in workspace ${workspaceId}`);
  return { ok: true, pane_id: newId, tab_id: tabId, workspace_id: workspaceId, moved: true };
}

/**
 * The herdr workspace an agents workspace's sessions go in, created (with `cwd`)
 * on first use. Returns its id and, for a new one, the placeholder pane herdr made.
 */
// label → in-flight ensureWorkspace, so two starts or adopts can't both create the same workspace.
const ensuring = new Map();

export function ensureWorkspace(opts = {}) {
  const key = `${herdrServer(opts.server).key}|${cleanWorkspaceLabel(opts.label) || ''}`;
  const prev = ensuring.get(key) || Promise.resolve();
  const job = prev.catch(() => {}).then(() => ensureWorkspaceOnce(opts));
  ensuring.set(key, job);
  job.finally(() => { if (ensuring.get(key) === job) ensuring.delete(key); }).catch(() => {});
  return job;
}

// `--env KEY=VALUE` args for a new tab or workspace's shell (and the harness it starts).
function envArgs(env) {
  const out = [];
  for (const [k, v] of Object.entries(env || {})) {
    if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(k) || typeof v !== 'string' || /[\0\r\n]/.test(v)) throw new HerdrError('invalid pane env', 400, 'invalid_env');
    out.push('--env', `${k}=${v}`);
  }
  return out;
}

async function ensureWorkspaceOnce({ label, preferIds = [], cwd = null, server = null, env = null } = {}) {
  const srv = herdrServer(server);
  const wsLabel = cleanWorkspaceLabel(label);
  // Fresh, so a workspace made elsewhere a moment ago is found rather than made twice.
  const snap = await snapshot(srv, { fresh: true });
  const found = findWorkspace(snap, { label: wsLabel, preferIds });
  if (found) {
    if (wsLabel && found.label !== wsLabel) { try { await renameWorkspace(found.workspace_id, wsLabel, srv); } catch { /* label is cosmetic */ } }
    return { workspace_id: found.workspace_id, created: null };
  }
  if (!wsLabel) throw new HerdrError('no herdr workspace', 502, 'no_workspace');
  const dir = cwd || srv.defaultCwd;
  if (!dir) throw new HerdrError('cwd must be an absolute path', 400, 'invalid_cwd');
  const created = await herdrResult(srv, ['workspace', 'create', '--label', wsLabel, '--cwd', dir, '--no-focus', ...envArgs(env)]);
  const id = created?.root_pane?.workspace_id || created?.workspace?.workspace_id;
  if (!id) throw new HerdrError('herdr did not return the new workspace', 502, 'create_failed');
  return { workspace_id: id, created };
}

/**
 * Start a harness in a new tab. With `workspaceLabel`, the tab goes in that agents
 * workspace's herdr workspace: the first open one of `workspaceIds` (its earlier
 * sessions'), else the one with that label, else a new one (its first pane reused).
 * Without a label it goes in the first workspace, as the phone does.
 */
const SHELL_SPEC = { h: { id: 'shell', label: 'Shell', kind: null, models: [] }, model: null, kind: null, args: [] };

/**
 * A plain shell tab for a workspace terminal (not a session): no harness from the
 * catalog, no prompt. Same placement rules as a session start.
 */
export function createShellPane({ cwd, label, workspaceLabel, workspaceIds = [], server = null } = {}) {
  return createSessionOnce({ harness: null, cwd, label, workspaceLabel, workspaceIds, server });
}

async function createSessionOnce({ harness, model, cwd, label, prompt, workspaceLabel, workspaceIds = [], skipPermissions = true, resume = null, server = null, env = null, senderNote = false, appendSystemPrompt = null, autoCompactTokens = null, effort = null, isWorker = false } = {}) {
  const srv = herdrServer(server);
  const spec = harness === null ? SHELL_SPEC : launchSpec(harness, model, { skipPermissions, resume, server: srv, senderNote, appendSystemPrompt, autoCompactTokens, effort, isWorker });
  const paneEnv = envArgs(env);
  let dir = String(cwd || srv.defaultCwd || '').trim();
  // "~" is the app user's home, so it only means something on the default server.
  if (dir.startsWith('~') && srv.key === DEFAULT_SERVER) dir = join(homedir(), dir.slice(1));
  if (!isAbsolute(dir)) throw new HerdrError('cwd must be an absolute path', 400, 'invalid_cwd');
  // A remote server's folders are on its own machine; herdr there starts the tab in it.
  if (!srv.remote) {
    try {
      if (!(await stat(dir)).isDirectory()) throw new Error('not a directory');
    } catch {
      throw new HerdrError(`no such folder: ${dir.slice(0, 200)}`, 400, 'invalid_cwd');
    }
  }
  const modelLabel = spec.h.models.find(x => x.id === spec.model)?.label;
  const tabLabel = String(label || (spec.kind ? `${spec.h.label}${modelLabel ? ` ${modelLabel}` : ''}` : 'Shell'))
    .replace(/[\r\n\t]+/g, ' ').trim().slice(0, 40) || 'Session';
  const wsLabel = cleanWorkspaceLabel(workspaceLabel);
  let created;
  if (wsLabel) {
    const ws = await ensureWorkspace({ label: wsLabel, preferIds: workspaceIds, cwd: dir, server: srv, env });
    if (ws.created) {
      // A new herdr workspace comes with one tab and pane; the session takes them.
      created = ws.created;
      if (created?.tab?.tab_id) {
        try { await herdr(srv, ['tab', 'rename', created.tab.tab_id, tabLabel]); } catch { /* label is cosmetic */ }
      }
    } else {
      created = await herdrResult(srv, ['tab', 'create', '--workspace', ws.workspace_id, '--label', tabLabel, '--cwd', dir, '--no-focus', ...paneEnv]);
    }
  } else {
    const snap = await snapshot(srv, { fresh: true });
    const existing = (snap.workspaces || []).find(w => w.workspace_id === 'w1') || (snap.workspaces || [])[0];
    if (!existing) throw new HerdrError('no herdr workspace', 502, 'no_workspace');
    created = await herdrResult(srv, ['tab', 'create', '--workspace', existing.workspace_id, '--label', tabLabel, '--cwd', dir, '--no-focus', ...paneEnv]);
  }
  const paneId = created?.root_pane?.pane_id;
  const tabId = created?.tab?.tab_id ?? created?.root_pane?.tab_id;
  if (!paneId) throw new HerdrError('herdr did not return the new pane', 502, 'create_failed');
  const record = await loadAppPanes(srv);
  record[paneId] = { created_at: new Date().toISOString(), harness: spec.h.id, model: spec.model, cwd: dir, tab_id: tabId };
  await saveAppPanes(srv);
  let ready = true;
  let promptError = null;
  if (spec.kind) {
    const name = `app-${spec.kind}-${Math.random().toString(36).slice(2, 6)}`;
    const settleMs = startSettleMs();
    if (settleMs > 0) await sleep(settleMs); // let the new shell reach its prompt
    try {
      // The pane's foreground process changes whether or not the start finishes.
      await herdr(srv, ['agent', 'start', name, '--kind', spec.kind, '--pane', paneId, '--timeout', '60000', '--', ...spec.args], { timeout: 70000 }).finally(() => procCache.delete(pk(srv, paneId)));
    } catch (err) {
      if (err.code === 'agent_not_ready' || err.code === 'timeout') {
        ready = false; // started but sitting at a startup dialog; the phone can answer it
        if (spec.kind === 'codex') ready = await skipCodexUpdatePrompt(srv, paneId);
      } else {
        try { await herdr(srv, ['tab', 'close', tabId]); } catch { /* best effort */ }
        delete record[paneId];
        await saveAppPanes(srv);
        throw err;
      }
    }
    if (prompt && String(prompt).trim()) {
      if (!ready) promptError = 'agent not ready; prompt not sent';
      else {
        try { await promptPane(paneId, prompt, null, srv); } catch (err) { promptError = err.message; }
      }
    }
  } else if (prompt && String(prompt).trim()) {
    try { await promptPane(paneId, prompt, null, srv); } catch (err) { promptError = err.message; }
  }
  console.log(`[herdr] session ${spec.h.id}${spec.model ? `/${spec.model}` : ''} → ${paneId} (${tabId}) in ${dir}${srv.key === DEFAULT_SERVER ? '' : ` on ${srv.key}`}${ready ? '' : ' [not ready]'}`);
  const out = { pane_id: paneId, tab_id: tabId, terminal_id: created?.root_pane?.terminal_id ?? null, workspace_id: created?.root_pane?.workspace_id ?? null, harness: spec.h.id, model: spec.model, effort: spec.effort ?? null, cwd: dir, server: srv.key, ready };
  if (promptError) out.prompt_error = promptError;
  return out;
}

export async function closePane(paneId, server = null) {
  const srv = herdrServer(server);
  const pane = await requirePane(srv, paneId);
  if ((pane.tab_pane_count || 1) <= 1) await herdr(srv, ['tab', 'close', pane.tab_id]);
  else await herdr(srv, ['pane', 'close', paneId]);
  procCache.delete(pk(srv, paneId));
  lastLineCache.delete(pk(srv, paneId));
  const record = await loadAppPanes(srv);
  if (record[paneId]) { delete record[paneId]; await saveAppPanes(srv); }
  console.log(`[herdr] closed ${paneId}${(pane.tab_pane_count || 1) <= 1 ? ` and tab ${pane.tab_id}` : ''}`);
  return { ok: true, pane_id: paneId, closed_tab: (pane.tab_pane_count || 1) <= 1 ? pane.tab_id : null };
}

export async function moveToTab(paneId, label, server = null) {
  const srv = herdrServer(server);
  const pane = await requirePane(srv, paneId);
  if ((pane.tab_pane_count || 1) <= 1) throw new HerdrError('pane already has its own tab', 409, 'already_own_tab');
  const tabLabel = String(label || pane.label || pane.title || pane.agent || 'Session').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 40);
  const args = ['pane', 'move', paneId, '--new-tab', '--label', tabLabel, '--no-focus'];
  let r = (await herdrResult(srv, args))?.move_result || {};
  if (!r.changed && r.reason === 'zoomed_tab') {
    // herdr refuses to move out of a zoomed tab.
    await herdr(srv, ['pane', 'zoom', paneId, '--off']);
    r = (await herdrResult(srv, args))?.move_result || {};
  }
  if (!r.changed) throw new HerdrError(`herdr did not move the pane (${r.reason || 'unknown'})`, 409, 'move_failed');
  const newId = r.pane?.pane_id || paneId;
  const tabId = r.created_tab?.tab_id || r.pane?.tab_id || null;
  procCache.delete(pk(srv, paneId));
  const record = await loadAppPanes(srv);
  if (record[paneId] && newId !== paneId) { record[newId] = record[paneId]; delete record[paneId]; await saveAppPanes(srv); }
  console.log(`[herdr] moved ${paneId} → ${newId} in new tab ${tabId}`);
  return { ok: true, pane_id: newId, tab_id: tabId };
}

export async function renamePane(paneId, label, server = null) {
  const srv = herdrServer(server);
  const pane = await requirePane(srv, paneId);
  const clean = String(label || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 40);
  if (clean) await herdr(srv, ['pane', 'rename', paneId, clean]);
  else await herdr(srv, ['pane', 'rename', paneId, '--clear']);
  // A pane alone in its tab is the tab, so keep the tab label in step.
  if (clean && (pane.tab_pane_count || 1) <= 1) {
    try { await herdr(srv, ['tab', 'rename', pane.tab_id, clean]); } catch { /* pane label still set */ }
  }
  return { ok: true, pane_id: paneId, label: clean };
}

const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// `codex resume <id>` argv → id, or null.
export function codexResumeId(argv = []) {
  const i = argv.indexOf('resume');
  if (i < 0 || !argv.slice(0, i).some(a => basename(String(a)) === 'codex')) return null;
  const id = argv[i + 1];
  return typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id) ? id : null;
}

// `claude --resume <id>` / `-r <id>` argv → id, or null.
export function claudeResumeId(argv = []) {
  if (!Array.isArray(argv) || classifyArgv(argv).harness !== 'claude') return null;
  const id = argValue(argv, ['--resume', '-r']);
  return typeof id === 'string' && SESSION_UUID_RE.test(id) ? id : null;
}

// Read Claude Code's automatic PID session record (`~/.claude/sessions/<pid>.json`).
export async function readClaudePidSession(pid, claudeProjectsDir) {
  if (!pid || !/^\d+$/.test(String(pid)) || Number(pid) <= 0 || !claudeProjectsDir) return null;
  try {
    const file = join(dirname(claudeProjectsDir), 'sessions', `${pid}.json`);
    const data = JSON.parse(await readFile(file, 'utf8'));
    if (typeof data?.sessionId !== 'string' || !SESSION_UUID_RE.test(data.sessionId)) return null;
    if (data.pid !== undefined && Number(data.pid) !== Number(pid)) return null;
    return data.sessionId;
  } catch {
    return null;
  }
}

async function claudePidSessionId(srv, info) {
  if (!srv || srv.remote || !srv.roots?.claude || !info?.lead_pid) return null;
  return readClaudePidSession(info.lead_pid, srv.roots.claude);
}

// Infer a pane's agent_session when herdr hooks are absent or have not reported yet.
async function withInferredSession(srv, raw, info) {
  if (!raw || raw.agent_session) return raw;
  const harness = raw.agent || classifyArgv(info?.argv || [], raw.agent).harness;
  if (harness === 'codex') {
    const id = codexResumeId(info?.argv);
    if (id) return { ...raw, agent: 'codex', agent_session: { agent: 'codex', kind: 'id', value: id } };
  } else if (harness === 'claude') {
    const id = (await claudePidSessionId(srv, info)) || claudeResumeId(info?.argv);
    if (id) return { ...raw, agent: 'claude', agent_session: { agent: 'claude', kind: 'id', value: id } };
  }
  return raw;
}

// Chat-style history from the agent's own session file (survives TUI resizes).
export async function paneTranscript(paneId, query = {}, server = null) {
  const srv = herdrServer(server);
  if (typeof paneId !== 'string' || !/^[\w:.-]{1,64}$/.test(paneId)) {
    throw new HerdrError('invalid pane id', 400, 'invalid_pane');
  }
  const snap = await snapshot(srv);
  let raw = (snap.panes || []).find(p => p.pane_id === paneId);
  if (!raw) throw new HerdrError(`pane ${paneId} not found`, 404, 'pane_not_found');
  if (!raw.agent_session) {
    raw = await withInferredSession(srv, raw, await processInfo(srv, paneId, { raw }));
  }
  const session = await resolveSession(raw, srv.roots, fsFor(srv));
  if (!session) throw new HerdrError('no agent session file for this pane', 404, 'no_transcript');
  try {
    const inProgress = (session.source === 'codex' || session.source === 'agy') && raw.agent_status === 'working';
    return await readTranscript({ ...session, fs: fsFor(srv) }, { limit: query.limit, before: query.before, after: query.after, inProgress });
  } catch (err) {
    if (err instanceof TranscriptError) throw new HerdrError(err.message, err.status, err.code);
    throw err;
  }
}

/** The harness session file behind a live pane ({ source, path }), or null if it has none yet. */
export async function paneSessionFile(paneId, server = null) {
  const srv = herdrServer(server);
  const snap = await snapshot(srv);
  let raw = (snap.panes || []).find(p => p.pane_id === paneId);
  if (!raw) return null;
  if (!raw.agent_session) {
    raw = await withInferredSession(srv, raw, await processInfo(srv, paneId, { raw }));
  }
  const session = await resolveSession(raw, srv.roots, fsFor(srv));
  return session ? { source: session.source, path: session.path } : null;
}

/** Read a saved session file (after its pane is gone). Paths are re-checked against the server's harness roots. */
export async function readSessionFile(file, query = {}, server = null) {
  const target = insideRoots(file, server);
  if (!target) throw new HerdrError('session file outside the harness roots', 400, 'invalid_session_file');
  try {
    return await readTranscript({ source: file.source, path: target, fs: serverFs(server) }, { limit: query.limit, before: query.before, after: query.after });
  } catch (err) {
    if (err instanceof TranscriptError) throw new HerdrError(err.message, err.status, err.code);
    throw err;
  }
}

// One shell word starting at `i`: '…', "…", and \x pieces joined until unquoted whitespace.
function shellWord(s, i) {
  let out = '';
  while (i < s.length && !/\s/.test(s[i])) {
    const c = s[i];
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) return out + s.slice(i + 1);
      out += s.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && i + 1 < s.length) i++;
        out += s[i++];
      }
      i++;
    } else if (c === '\\' && i + 1 < s.length) {
      out += s[i + 1];
      i += 2;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

// What a Bash-tool child's command line ran, without the harness's shell setup.
export function shellCommandSummary(argv = []) {
  const script = argv.length > 2 && /^-[a-z]*c$/.test(argv[1]) ? String(argv[2]) : argv.slice(1).join(' ');
  const at = script.search(/\beval\s+['"]/);
  const ran = at >= 0 ? shellWord(script, script.indexOf(' ', at) + 1) : script;
  const text = ran.replace(/\s+/g, ' ').trim();
  return text.length > 600 ? `${text.slice(0, 599)}…` : text;
}

// A server's harness roots; none for a server no longer in config (read-only lookups don't throw).
function serverRoots(server) {
  if (server && typeof server === 'object') return server.roots;
  return herdrServers().get(server || DEFAULT_SERVER)?.roots || {};
}

/** How a server's session logs are read: local disk, or its host agent for a remote one (an unknown key reads local). */
export function serverFs(server = null) {
  if (server && typeof server === 'object') return fsFor(server);
  return fsFor(herdrServers().get(server || DEFAULT_SERVER));
}

/**
 * Size and mtime of a session log on a server, or null when it can't be read.
 * Remote logs are polled this way (nothing can watch another machine's disk).
 */
export async function sessionFileStat(path, server = null) {
  if (!path) return null;
  try {
    const st = await serverFs(server).stat(path);
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch { return null; }
}

/**
 * When the session file's newest entry was written (ms), or null when it has none.
 * Not the file's mtime: a running Claude Code touches its open log every hour.
 */
export async function sessionFileLastEntryAt(file, server = null) {
  const target = insideRoots(file, server);
  if (!target) return null;
  try {
    const tail = await transcriptTail({ source: file.source, path: target, fs: serverFs(server) });
    const at = tail?.last_activity_at ? Date.parse(tail.last_activity_at) : NaN;
    return Number.isFinite(at) ? at : null;
  } catch { return null; }
}

const CGROUP_ROOT = process.env.CGROUP_ROOT || '/sys/fs/cgroup';

async function cgroupLimit(dir, file) {
  try {
    const v = (await readFile(join(dir, file), 'utf8')).trim();
    const n = Number(v);
    return v !== 'max' && Number.isFinite(n) && n > 0 ? n : null;
  } catch { return null; }
}

/**
 * Memory in use by the cgroup a local pane runs in, against the nearest limit
 * above it (memory.high, else memory.max). Null for a remote server or when no limit is set.
 */
export async function paneMemoryUse(paneId, server = null) {
  const srv = herdrServer(server);
  if (srv.remote) return null;
  const { shell_pid: pid } = await processInfo(srv, paneId, { fresh: true });
  if (!pid) return null;
  let rel;
  try { rel = (await readFile(`/proc/${pid}/cgroup`, 'utf8')).split('\n').find(l => l.startsWith('0::'))?.slice(3); } catch { return null; }
  if (!rel) return null;
  for (let dir = rel; dir && dir !== '/' && dir !== '.'; dir = dirname(dir)) {
    const base = join(CGROUP_ROOT, dir);
    const limit = (await cgroupLimit(base, 'memory.high')) ?? (await cgroupLimit(base, 'memory.max'));
    if (!limit) continue;
    const current = await cgroupLimit(base, 'memory.current');
    return current ? { current, limit } : null;
  }
  return null;
}

// Real path of p, resolving symlinks through its longest existing prefix (the file itself may be gone).
function realish(p) {
  const abs = resolvePath(p);
  try { return realpathSync(abs); } catch {
    const parent = dirname(abs);
    return parent === abs ? abs : join(realish(parent), basename(abs));
  }
}

// The file's real path when it is inside the server's root for its harness, else null.
// Real paths on both sides: another user's root may hold symlinks out of it.
export function insideRoots(file, server = null) {
  const root = serverRoots(server)[file?.source];
  if (!root || !file?.path) return null;
  // Another machine's links can't be resolved here; its host agent re-checks every read by real path.
  if (isRemoteServer(server)) {
    const target = resolvePath(String(file.path));
    return target.startsWith(resolvePath(root) + sep) ? target : null;
  }
  const target = realish(String(file.path));
  return target.startsWith(realish(root) + sep) ? target : null;
}

/** Context size and last activity of a saved session file (inside the harness roots only). */
export async function sessionFileSummary(file, server = null) {
  const target = insideRoots(file, server);
  return target ? sessionFileSummaryIn({ source: file.source, path: target, fs: serverFs(server) }) : null;
}

/** The id a saved session file resumes by, for files inside the harness roots only. */
export function resumeIdFromFile(file, server = null) {
  const target = insideRoots(file, server);
  return target ? resumeIdFromFileIn({ source: file.source, path: target }) : null;
}

/** First typed prompt of a session file; like readSessionFile, only inside the harness roots. */
export async function firstUserPrompt(file, server = null) {
  const target = insideRoots(file, server);
  if (!target) return null;
  return firstUserPromptIn({ source: file.source, path: target, fs: serverFs(server) });
}

async function childPids(pid) {
  const out = new Set();
  let tasks = [];
  try { tasks = await readdir(`/proc/${pid}/task`); } catch { return []; }
  for (const tid of tasks) {
    try {
      for (const c of (await readFile(`/proc/${pid}/task/${tid}/children`, 'utf8')).split(/\s+/)) if (c) out.add(Number(c));
    } catch { /* thread exited */ }
  }
  return [...out];
}

// The harness's own helper processes, walked through to reach its shells (Codex: node launcher → native binary).
const HARNESS_BINS = new Set(['claude', 'codex', 'codex-linux-sandbox', 'pi', 'agy']);

/**
 * Shells the pane's harness started that are still running: Bash-tool commands,
 * including background ones. Walks only through the harness's own processes,
 * so MCP servers (and the shells they start) are left out.
 */
export async function paneBackgroundShells(paneId, server = null) {
  const srv = herdrServer(server);
  // Its processes are on another machine: the caller reports "unknown".
  if (srv.remote) throw new HerdrError('background shells are not visible on a remote herdr server', 501, 'unsupported_remote');
  const { lead_pid: lead } = await processInfo(srv, paneId, { fresh: true });
  if (!lead) return [];
  await readdir(`/proc/${lead}/task`); // throws if the scan can't work, so the caller reports "unknown"
  const out = [];
  let frontier = [lead];
  for (let depth = 0; depth < 4 && frontier.length; depth++) {
    const next = [];
    for (const pid of frontier) {
      for (const child of await childPids(pid)) {
        let argv;
        try { argv = (await readFile(`/proc/${child}/cmdline`, 'utf8')).split('\0').filter(Boolean); } catch { continue; }
        const bin = basename(String(argv[0] || '')).replace(/^-/, '');
        if (SHELLS.has(bin)) out.push({ pid: child, command: shellCommandSummary(argv) });
        else if (HARNESS_BINS.has(bin)) next.push(child);
      }
    }
    frontier = next;
  }
  return out.sort((a, b) => a.pid - b.pid);
}

const HERDR_INTEGRATION_NAMES = {
  claude: 'claude',
  codex: 'codex',
  pi: 'pi',
  agy: 'antigravity-cli',
};

/** Parse `herdr integration status` output for enabled harness kinds needing install/update. */
export function parseHerdrIntegrationStatus(stdout, enabledKinds = []) {
  const states = new Map();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = /^([a-z0-9-]+):\s+(current|not installed|outdated)\b/i.exec(line.trim());
    if (m) states.set(m[1].toLowerCase(), m[2].toLowerCase());
  }
  const seen = new Set();
  const issues = [];
  for (const kind of enabledKinds) {
    if (!kind || seen.has(kind)) continue;
    seen.add(kind);
    const integration = HERDR_INTEGRATION_NAMES[kind];
    if (!integration) continue;
    const status = states.get(integration);
    if (status === 'not installed' || status === 'outdated') {
      issues.push({ kind, integration, status });
    }
  }
  return issues;
}

/** Check local default herdr integration hooks for enabled harnesses; returns [] on remote/error. */
export async function checkHerdrIntegrations(server = null) {
  const srv = herdrServer(server);
  if (srv.key !== DEFAULT_SERVER || srv.remote) return [];
  const enabledKinds = harnessCatalog().map(h => h.kind).filter(Boolean);
  if (!enabledKinds.length) return [];
  try {
    const stdout = await herdr(srv, ['integration', 'status'], { timeout: 5000 });
    return parseHerdrIntegrationStatus(stdout, enabledKinds);
  } catch {
    return [];
  }
}

export async function herdrHealth(server = null) {
  try {
    const snap = await snapshot(server);
    return { ok: true, version: snap.version || null, panes: (snap.panes || []).length };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Locks and screen caches key on (server, pane): the same pane id on two servers is two panes.
export const clearDraft = async (paneId, server = null) => {
  const srv = herdrServer(server);
  return withPaneLock(pk(srv, paneId), () => clearDraftUnlocked(srv, paneId));
};
export const promptPane = async (paneId, text, clientId = null, server = null, opts = {}) => {
  const srv = herdrServer(server);
  const key = pk(srv, paneId);
  return withPaneLock(key, () => promptPaneUnlocked(srv, paneId, text, clientId, opts).finally(() => lastLineCache.delete(key)));
};
// A key changes the screen, so the next status read must not reuse the cached dialog.
export const sendKeys = async (paneId, keys, server = null) => {
  const srv = herdrServer(server);
  const key = pk(srv, paneId);
  return withPaneLock(key, () => sendKeysUnlocked(srv, paneId, keys).finally(() => lastLineCache.delete(key)));
};
export const sendInput = async (paneId, items, server = null) => {
  const srv = herdrServer(server);
  const key = pk(srv, paneId);
  return withPaneLock(key, () => sendInputUnlocked(srv, paneId, items).finally(() => lastLineCache.delete(key)));
};
async function sendDialogStepsUnlocked(srv, paneId, steps) {
  let batch = [];
  const flush = async () => {
    if (!batch.length) return;
    await sendInputUnlocked(srv, paneId, batch);
    batch = [];
  };
  for (const step of steps) {
    if (step && typeof step === 'object' && typeof step.pauseMs === 'number') {
      await flush();
      const ms = Math.max(10, Math.min(2000, Math.round(step.pauseMs)));
      await sleep(ms);
    } else {
      batch.push(step);
    }
  }
  await flush();
}

// Reads and sends under one lock, so the input can't land on a dialog that replaced this one.
export const sendInputToDialog = async (paneId, dialogText, items, server = null) => {
  const srv = herdrServer(server);
  const key = pk(srv, paneId);
  return withPaneLock(key, async () => {
    const cur = await readPane(paneId, 120, false, srv, { includeQuestions: false });
    if (cur.status !== 'blocked' || cur.dialog_text !== dialogText) return false;
    await sendDialogStepsUnlocked(srv, paneId, items).finally(() => lastLineCache.delete(key));
    // Hold the lock until the dialog redraws, so a duplicate request can't match it again.
    for (let i = 0; i < 8; i++) {
      await sleep(150);
      const now = await readPane(paneId, 120, false, srv, { includeQuestions: false }).catch(() => null);
      if (!now || now.status !== 'blocked' || now.dialog_text !== dialogText) break;
    }
    return true;
  });
};

// Reads the live blocked dialog under the pane lock, lets `plan(screen)` validate and build
// input steps against the live cursor/state, executes them atomically, and waits for a redraw.
export const actOnDialog = async (paneId, plan, server = null) => {
  const srv = herdrServer(server);
  const key = pk(srv, paneId);
  return withPaneLock(key, async () => {
    const cur = await readPane(paneId, 120, false, srv, { includeQuestions: true });
    const planned = await plan(cur);
    if (!planned) return { sent: false, screen: cur };
    const { steps, waitForChange = true, meta = null } = planned;
    if (steps.length) {
      await sendDialogStepsUnlocked(srv, paneId, steps).finally(() => lastLineCache.delete(key));
      if (waitForChange) {
        for (let i = 0; i < 8; i++) {
          await sleep(150);
          const now = await readPane(paneId, 120, false, srv, { includeQuestions: false }).catch(() => null);
          if (!now || now.status !== 'blocked' || now.dialog_text !== cur.dialog_text || now.dialog_active_tab !== cur.dialog_active_tab) {
            if (now?.status === 'blocked') {
              return { sent: true, screen: await readPane(paneId, 120, false, srv, { includeQuestions: true }).catch(() => now), meta };
            }
            return { sent: true, screen: now, meta };
          }
        }
      }
    }
    return { sent: true, screen: await readPane(paneId, 120, false, srv, { includeQuestions: true }).catch(() => null), meta };
  });
};

// The harness session a pane's command line names: Claude `--resume <id>` / `--session-id <id>`, Codex `resume <id>`,
// pi `--session <file>` (resolved against the pane's folder; `~` only on the local server, whose home is known here).
export function argvSessionId(argv = [], agent = null, { cwd = null, server = null } = {}) {
  if (agent === 'codex') return codexResumeId(argv);
  if (agent === 'claude') {
    const id = argValue(argv, ['--resume', '-r', '--session-id']);
    return id && UUID.test(id) ? id : null;
  }
  if (agent === 'agy') {
    const id = argValue(argv, ['--resume', '--conversation', '-r']);
    return id && UUID.test(id) ? id : null;
  }
  if (agent === 'pi') {
    let file = argValue(argv, ['--session']);
    if (!file || !file.endsWith('.jsonl')) return null;
    if (file === '~' || file.startsWith('~/')) {
      // A remote machine's home isn't known here: see paneSessionId, which treats it as unreadable.
      if (isRemoteServer(server)) return null;
      file = join(homedir(), file.slice(1));
    }
    if (isAbsolute(file)) return resolvePath(file);
    return cwd && isAbsolute(cwd) ? resolvePath(cwd, file) : null;
  }
  return null;
}

// Harnesses whose resumed session can be read from argv.
const ARGV_SESSION_AGENTS = new Set(['claude', 'codex', 'pi', 'agy']);

// herdr's own session id wins: argv only names the session the harness started on, not one a /clear moved it to.
// `failed` is set when the pane's session couldn't be told: its argv read failed, or it names a path this side can't resolve.
async function paneSessionId(srv, p, { fresh = false } = {}) {
  if (p.agent_session?.value) return { id: p.agent_session.value, failed: false };
  if (!ARGV_SESSION_AGENTS.has(p.agent)) return { id: null, failed: false };
  const info = await processInfo(srv, p.pane_id, { fresh, raw: p });
  if (info.failed) return { id: null, failed: true };
  const id = argvSessionId(info.argv, p.agent, { cwd: p.foreground_cwd || p.cwd || null, server: srv.key });
  const unresolved = !id && p.agent === 'pi' && /^~(\/|$)/.test(argValue(info.argv, ['--session']) || '');
  return { id, failed: unresolved };
}

/** Harness session ids running in a server's panes, counting a resumed pane that hasn't reported its session yet. */
export async function runningSessionIds(server = null) {
  const srv = herdrServer(server);
  const snap = await snapshot(srv);
  const found = await Promise.all((snap.panes || []).map(p => paneSessionId(srv, p)));
  return new Set(found.map(f => f.id).filter(Boolean));
}

/**
 * The live harness pane on `server` running saved session `id` (a uuid, or a pi
 * session file), as { pane_id, terminal_id, agent }, or null. `kind` (claude, codex,
 * pi) limits the search to that harness's panes. Throws `pane_uninspectable` when
 * one of them that might be running it couldn't be read.
 */
export async function findSessionPane(id, server = null, { kind = null } = {}) {
  if (!id) return null;
  const srv = herdrServer(server);
  const snap = await snapshot(srv, { fresh: true });
  const uuid = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(id)?.[1] ?? null;
  const panes = (snap.panes || []).filter(p => p.agent && (!kind || p.agent === kind));
  const found = await Promise.all(panes.map(p => paneSessionId(srv, p, { fresh: true })));
  const i = found.findIndex(f => f.id && (f.id === id || (uuid && f.id === uuid)));
  if (i >= 0) return { pane_id: panes[i].pane_id, terminal_id: panes[i].terminal_id ?? null, agent: panes[i].agent };
  if (found.some(f => f.failed)) throw new HerdrError("couldn't inspect a harness pane", 503, 'pane_uninspectable');
  return null;
}
