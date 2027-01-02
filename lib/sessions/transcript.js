/**
 * Agent transcripts for the Sessions tab: reads Claude Code, pi, and Codex
 * session JSONL files from the end (no whole-file loads) and maps them to
 * chat items. Survives the terminal resizes that wipe TUI scrollback.
 */

import { open, stat, readdir, realpath } from 'fs/promises';
import { homedir } from 'os';
import { join, resolve, sep } from 'path';
import { createHash } from 'crypto';
import { splitCoalescedSenders, stripLaunchContext, stripSender } from './sender.js';

const HOME = homedir();
export const ROOTS = {
  claude: process.env.CLAUDE_PROJECTS_DIR || join(HOME, '.claude/projects'),
  pi: process.env.PI_SESSIONS_DIR || join(HOME, '.pi/agent/sessions'),
  codex: process.env.CODEX_SESSIONS_DIR || join(HOME, '.codex/sessions'),
  agy: process.env.AGY_SESSIONS_DIR || join(HOME, '.gemini/antigravity-cli/brain'),
};
const CHUNK = 256 * 1024;
const MAX_TEXT = 16000;
const MAX_DETAIL = 1500;
const MAX_CACHE_ENTRIES = 4000;
const MAX_FILES = 12;
const NL = 0x0a;

/**
 * File access for transcripts: local disk unless a caller passes another
 * (a remote herdr host's) with the same shapes as fs/promises for the calls used
 * here: stat, readdir (names, or entries with isFile/isDirectory), realpath, open → { read, close }.
 * `id` keeps its paths apart from local ones in the caches ('' for local).
 */
export const localFs = { id: '', stat, readdir, realpath, open };
const fsOf = (x) => x?.fs || localFs;
const fkey = (fs, path) => (fs.id ? `${fs.id}\u0000${path}` : path);

export class TranscriptError extends Error {
  constructor(message, status = 404, code = 'no_transcript') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ── helpers ──────────────────────────────────────────────────────

const clip = (s, n) => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const oneLine = (s, n = 80) => clip(String(s ?? '').replace(/\s+/g, ' ').trim(), n);
const shortPath = (p) => {
  const s = String(p || '').replace(/^file:\/\//, '');
  return s.startsWith(`${HOME}/`) ? `~/${s.slice(HOME.length + 1)}` : s === HOME ? '~' : s;
};

// p's real path when it lies inside root (both resolved through symlinks), else null.
async function realInside(root, p, fs = localFs) {
  try {
    const f = await fs.realpath(p);
    return f.startsWith(await fs.realpath(root) + sep) ? f : null;
  } catch { return null; }
}

function firstString(obj, skip = []) {
  if (!obj || typeof obj !== 'object') return '';
  for (const [k, v] of Object.entries(obj)) {
    if (skip.includes(k)) continue;
    if (typeof v === 'string' && v.trim()) return v;
  }
  return '';
}

function resultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(b => (b && typeof b.text === 'string' ? b.text : '')).filter(Boolean).join('\n');
  return '';
}

// Tool call → {name, summary, detail} with a one-line summary.
export function toolSummary(rawName, input = {}) {
  const name = String(rawName || 'tool');
  const inp = input && typeof input === 'object' ? input : {};
  const lower = name.toLowerCase();
  let summary = '';
  let detail = '';
  if (lower === 'bash') {
    summary = inp.description || inp.command || '';
    detail = inp.command || '';
  } else if (['read', 'edit', 'write', 'multiedit', 'notebookedit'].includes(lower)) {
    summary = shortPath(inp.file_path || inp.path || inp.notebook_path || '');
    detail = summary;
  } else if (lower === 'agent' || lower === 'task') {
    summary = inp.description || inp.subagent_type || '';
    detail = inp.prompt || '';
  } else if (lower === 'grep' || lower === 'glob') {
    summary = `${inp.pattern || ''}${inp.path ? ` in ${shortPath(inp.path)}` : ''}`;
  } else if (lower === 'webfetch') {
    summary = inp.url || '';
    detail = inp.prompt || '';
  } else if (lower === 'websearch' || lower === 'toolsearch') {
    summary = inp.query || '';
  } else if (lower === 'skill') {
    summary = inp.skill || inp.name || '';
  } else if (lower === 'askuserquestion' || lower === 'request_user_input' || lower === 'ask_question') {
    let qs = inp.questions;
    if (typeof qs === 'string') { try { qs = JSON.parse(qs); } catch { qs = null; } }
    if (Array.isArray(qs) && qs.length) {
      const first = qs[0];
      const q = typeof first?.question === 'string' ? first.question : typeof first?.header === 'string' ? first.header : '';
      summary = qs.length > 1 && q ? `${q} (+${qs.length - 1} more)` : q;
      detail = qs.map((x) => (typeof x?.question === 'string' ? x.question : '')).filter(Boolean).join('\n');
    }
  } else {
    const key = inp.command || inp.query || inp.path || inp.file_path || inp.url || inp.description || firstString(inp);
    summary = key;
    detail = key;
  }
  let display = name;
  const mcp = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(name);
  if (mcp) display = `${mcp[1]} · ${mcp[2]}`;
  return { name: display, summary: oneLine(summary || display, 80), detail: clip(detail || '', MAX_DETAIL) };
}

// ── Claude Code ──────────────────────────────────────────────────

const tagText = (s, tag) => {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(s);
  return m ? m[1].trim() : null;
};

// User text → {role, text} or null (hook output, reminders, caveats dropped).
export function cleanClaudeUser(raw) {
  let s = String(raw || '');
  const task = tagText(s, 'task-notification');
  if (task !== null) {
    const summary = tagText(task, 'summary') || '';
    const status = tagText(task, 'status') || 'done';
    return { role: 'system', text: oneLine(`Background task ${status}${summary ? `: ${summary}` : ''}`, 300) };
  }
  const cmd = tagText(s, 'command-name');
  if (cmd !== null) {
    const args = tagText(s, 'command-args') || '';
    return { role: 'user', text: `${cmd.startsWith('/') ? cmd : `/${cmd}`}${args ? ` ${args}` : ''}` };
  }
  const bashIn = tagText(s, 'bash-input');
  if (bashIn !== null) return { role: 'user', text: `! ${bashIn}` };
  const out = tagText(s, 'local-command-stdout') ?? tagText(s, 'bash-stdout');
  if (out !== null) {
    const t = out.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trim();
    return t && t !== '(no content)' ? { role: 'system', text: clip(t, 2000) } : null;
  }
  if (/^\s*<bash-stderr>/.test(s)) {
    const t = (tagText(s, 'bash-stderr') || '').trim();
    return t ? { role: 'system', text: clip(t, 2000) } : null;
  }
  s = s
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, '')
    .replace(/<user-prompt-submit-hook>[\s\S]*?<\/user-prompt-submit-hook>/g, '')
    .replace(/<command-message>[\s\S]*?<\/command-message>/g, '')
    // Long sends land as a terminal paste, which Claude Code records wrapped in pasted_content tags.
    .replace(/<pasted_content\b[^>]*>\n?([\s\S]*?)\n?<\/pasted_content\b[^>]*>/g, '$1')
    .trim();
  if (!s) return null;
  if (/^\[Request interrupted by user[^\]]*\]$/.test(s)) return { role: 'system', text: 'Interrupted' };
  return { role: 'user', text: clip(s, MAX_TEXT) };
}

// A user turn from its text blocks and image count, or null when nothing is left to show.
function claudeUserItem(id, texts, images, ts) {
  if (!texts.length && !images) return null;
  const c = cleanClaudeUser(texts.join('\n'));
  const extra = images ? `[${images} image${images > 1 ? 's' : ''}]` : '';
  if (!c && !extra) return null;
  return { id, role: c?.role || 'user', text: [c?.text, extra].filter(Boolean).join('\n'), ts };
}

// Build a sparse turn metadata object from real harness fields, or null when empty.
function buildTurnMeta(fields) {
  const meta = {};
  if (typeof fields.model === 'string' && fields.model.trim()) meta.model = fields.model.trim();
  if (typeof fields.reasoningLevel === 'string' && fields.reasoningLevel.trim()) meta.reasoningLevel = fields.reasoningLevel.trim();
  if (typeof fields.durationMs === 'number' && Number.isFinite(fields.durationMs) && fields.durationMs > 0) meta.durationMs = Math.round(fields.durationMs);
  if (typeof fields.inputTokens === 'number' && Number.isFinite(fields.inputTokens) && fields.inputTokens >= 0) meta.inputTokens = Math.round(fields.inputTokens);
  if (typeof fields.outputTokens === 'number' && Number.isFinite(fields.outputTokens) && fields.outputTokens >= 0) meta.outputTokens = Math.round(fields.outputTokens);
  if (typeof fields.totalTokens === 'number' && Number.isFinite(fields.totalTokens) && fields.totalTokens > 0) meta.totalTokens = Math.round(fields.totalTokens);
  if (typeof fields.costUsd === 'number' && Number.isFinite(fields.costUsd) && fields.costUsd > 0) meta.costUsd = fields.costUsd;
  return Object.keys(meta).length ? meta : null;
}

function finiteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function sumFiniteNumbers(...values) {
  let sum = 0;
  let any = false;
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
      sum += v;
      any = true;
    }
  }
  return any ? sum : null;
}

// A compaction marker's details as the log gives them (any may be null).
function compactionMeta(trigger, preTokens, postTokens) {
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  return { trigger: typeof trigger === 'string' ? trigger : null, preTokens: n(preTokens), postTokens: n(postTokens) };
}

// One parsed JSONL record → events [{item} | {result}].
export function parseClaude(o) {
  const out = [];
  if (!o || typeof o !== 'object' || o.isSidechain) return out;
  const ts = o.timestamp || null;
  if (o.type === 'system') {
    if (o.subtype === 'compact_boundary') out.push({ item: { id: o.uuid, role: 'system', text: 'Conversation compacted', ts, compaction: compactionMeta(o.compactMetadata?.trigger, o.compactMetadata?.preTokens, o.compactMetadata?.postTokens) } });
    else if (o.subtype === 'away_summary' && o.content) out.push({ item: { id: o.uuid, role: 'system', text: clip(o.content, 600), ts } });
    // "Compacted while idle…" notes follow a compact_boundary that already shows the compaction.
    else if (o.subtype === 'informational' && o.content && !/^Compacted /.test(o.content)) out.push({ item: { id: o.uuid, role: 'system', text: clip(o.content, 600), ts } });
    return out;
  }
  if (o.type === 'attachment') {
    // A prompt sent while Claude is mid-turn is injected into that turn as a queued_command, never as a user line.
    const a = o.attachment;
    // A Stop hook that blocked the turn: its reason is otherwise only in a hidden isMeta prompt.
    if (a?.type === 'hook_blocking_error' && a.hookEvent === 'Stop' && typeof a.blockingError?.blockingError === 'string') {
      out.push({ item: { id: o.uuid, role: 'system', text: clip(`Stop hook: ${a.blockingError.blockingError}`, 600), ts } });
      return out;
    }
    if (a?.type !== 'queued_command' || a.commandMode !== 'prompt' || a.origin?.kind !== 'human') return out;
    const blocks = typeof a.prompt === 'string' ? [{ type: 'text', text: a.prompt }] : Array.isArray(a.prompt) ? a.prompt : [];
    const item = claudeUserItem(o.uuid, blocks.filter(b => b?.type === 'text').map(b => b.text || ''), blocks.filter(b => b?.type === 'image').length, ts);
    if (item) out.push({ item });
    return out;
  }
  if (o.type !== 'user' && o.type !== 'assistant') return out;
  // The compact summary follows its compact_boundary, which is the one marker shown.
  if (o.isMeta || o.isCompactSummary || o.isVisibleInTranscriptOnly) return out;
  const content = o.message?.content;
  if (o.type === 'user') {
    if (typeof content === 'string') {
      const c = cleanClaudeUser(content);
      if (c) out.push({ item: { id: o.uuid, role: c.role, text: c.text, ts } });
      return out;
    }
    if (!Array.isArray(content)) return out;
    const texts = [];
    let images = 0;
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'tool_result') {
        const text = resultText(b.content);
        const err = Boolean(b.is_error);
        out.push({ result: { id: b.tool_use_id, status: err ? 'error' : 'ok', error: err ? oneLine(text, 400) : '', ...(ts ? { ts } : {}) } });
      } else if (b.type === 'text') texts.push(b.text || '');
      else if (b.type === 'image') images++;
    }
    const item = claudeUserItem(o.uuid, texts, images, ts);
    if (item) out.push({ item });
    return out;
  }
  // assistant
  if (!Array.isArray(content)) return out;
  const u = o.message?.usage;
  const claudeMeta = buildTurnMeta({
    model: o.message?.model,
    durationMs: finiteNumber(o.durationMs),
    inputTokens: u ? sumFiniteNumbers(u.input_tokens, u.cache_creation_input_tokens, u.cache_read_input_tokens) : null,
    outputTokens: finiteNumber(u?.output_tokens),
    costUsd: finiteNumber(o.costUSD),
  });
  content.forEach((b, i) => {
    if (!b || typeof b !== 'object') return;
    if (b.type === 'text' && String(b.text || '').trim()) {
      const item = { id: `${o.uuid}:${i}`, role: 'assistant', text: clip(String(b.text).trim(), MAX_TEXT), ts };
      if (claudeMeta) item.meta = claudeMeta;
      out.push({ item });
    } else if (b.type === 'tool_use') {
      out.push({ item: { id: b.id || `${o.uuid}:${i}`, role: 'tool', text: '', tool: toolSummary(b.name, b.input), ts } });
    }
  });
  return out;
}

// Cheap pre-filter so huge api-request/attachment lines skip JSON.parse
// (assistant lines put "type" after the message body, so match by exclusion).
export function claudeWanted(head) {
  // Broad on purpose: commandMode can fall past the head on long prompts, so parseClaude is the real gate.
  if (head.includes('"type":"queued_command"')) return !head.includes('"isSidechain":true') && !head.includes('"commandMode":"task-notification"');
  if (head.startsWith('{"type":"')) return /^\{"type":"(user|assistant|system)"/.test(head);
  if (head.includes('"isSidechain":true')) return false;
  return !/^\{"parentUuid":("[^"]*"|null),"isSidechain":false,"(attachment|type":"attachment)/.test(head);
}

// ── pi ───────────────────────────────────────────────────────────

export function parsePi(o) {
  const out = [];
  if (!o || typeof o !== 'object') return out;
  const ts = o.timestamp || null;
  if (o.type === 'compaction') {
    out.push({ item: { id: o.id, role: 'system', text: 'Context compacted', ts, compaction: compactionMeta(null, o.tokensBefore, null) } });
    return out;
  }
  if (o.type === 'custom_message') {
    if (o.display && o.content) out.push({ item: { id: o.id || `c${ts}`, role: 'system', text: clip(resultText(o.content) || String(o.content), 600), ts } });
    return out;
  }
  if (o.type !== 'message' || !o.message) return out;
  const m = o.message;
  const content = Array.isArray(m.content) ? m.content : typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : [];
  if (m.role === 'user') {
    const texts = content.filter(b => b?.type === 'text').map(b => b.text || '');
    const images = content.filter(b => b?.type === 'image').length;
    const text = [texts.join('\n').trim(), images ? `[${images} image${images > 1 ? 's' : ''}]` : ''].filter(Boolean).join('\n');
    if (text) out.push({ item: { id: o.id, role: 'user', text: clip(text, MAX_TEXT), ts } });
  } else if (m.role === 'assistant') {
    const u = m.usage;
    const piMeta = buildTurnMeta({
      model: m.model,
      reasoningLevel: m.thinkingLevel,
      durationMs: finiteNumber(m.durationMs),
      inputTokens: u ? sumFiniteNumbers(u.input, u.cacheRead, u.cacheWrite) : null,
      outputTokens: finiteNumber(u?.output),
      totalTokens: finiteNumber(u?.totalTokens),
      costUsd: finiteNumber(u?.cost?.total),
    });
    content.forEach((b, i) => {
      if (b?.type === 'text' && String(b.text || '').trim()) {
        const item = { id: `${o.id}:${i}`, role: 'assistant', text: clip(String(b.text).trim(), MAX_TEXT), ts };
        if (piMeta) item.meta = piMeta;
        out.push({ item });
      } else if (b?.type === 'toolCall') {
        out.push({ item: { id: b.id || `${o.id}:${i}`, role: 'tool', text: '', tool: toolSummary(b.name, b.arguments), ts } });
      }
    });
    if (m.stopReason === 'error') {
      out.push({ item: { id: `${o.id}:error`, role: 'system', text: oneLine(`Error: ${m.errorMessage || 'request failed'}`, 400), ts } });
    } else if (m.stopReason === 'aborted') {
      out.push({ item: { id: `${o.id}:aborted`, role: 'system', text: 'Interrupted', ts } });
    }
  } else if (m.role === 'toolResult') {
    const err = Boolean(m.isError);
    out.push({ result: { id: m.toolCallId, status: err ? 'error' : 'ok', error: err ? oneLine(resultText(m.content), 400) : '', ...(ts ? { ts } : {}) } });
  } else if (m.role === 'bashExecution') {
    out.push({ item: { id: o.id, role: 'tool', text: '', tool: { ...toolSummary('bash', { command: m.command }), status: m.exitCode ? 'error' : 'ok' }, ts } });
  }
  return out;
}

// ── Codex ────────────────────────────────────────────────────────

export function parseCodex(o) {
  const out = [];
  const p = o?.payload;
  if (!p || o.type !== 'event_msg' || p.type !== 'item_completed' || !p.item) return out;
  const it = p.item;
  const ts = o.timestamp || null;
  const id = it.id || `${ts}`;
  const textOf = (c) => (Array.isArray(c) ? c.filter(b => typeof b?.text === 'string').map(b => b.text).join('\n') : '').trim();
  const tool = (name, summary, status, detail = '') => out.push({
    item: { id, role: 'tool', text: '', tool: { name, summary: oneLine(summary || name, 80), detail: clip(detail, MAX_DETAIL), status }, ts },
  });
  switch (it.type) {
    case 'UserMessage': {
      const images = Array.isArray(it.content) ? it.content.filter(b => /image/i.test(b?.type || '')).length : 0;
      const text = [textOf(it.content), images ? `[${images} image${images > 1 ? 's' : ''}]` : ''].filter(Boolean).join('\n');
      if (text) out.push({ item: { id, role: 'user', text: clip(text, MAX_TEXT), ts } });
      break;
    }
    case 'AgentMessage': {
      const text = textOf(it.content);
      if (text) {
        const durationMs = typeof p.started_at_ms === 'number' && typeof p.completed_at_ms === 'number' && p.completed_at_ms > p.started_at_ms
          ? p.completed_at_ms - p.started_at_ms
          : null;
        const codexMeta = buildTurnMeta({
          durationMs,
          outputTokens: finiteNumber(p.content_token_count),
        });
        const item = { id, role: 'assistant', text: clip(text, MAX_TEXT), ts };
        if (codexMeta) item.meta = codexMeta;
        out.push({ item });
      }
      break;
    }
    case 'CommandExecution': {
      const cmd = Array.isArray(it.command) ? it.command[it.command.length - 1] : String(it.command || '');
      const failed = (it.exit_code != null && it.exit_code !== 0) || it.status === 'failed';
      tool('exec', cmd, failed ? 'error' : 'ok', cmd);
      if (failed) out[out.length - 1].item.tool.error = oneLine(it.stderr || it.aggregated_output || '', 400);
      break;
    }
    case 'FileChange': {
      const changes = Object.entries(it.changes || {});
      const files = changes.map(([f]) => shortPath(f));
      const diff = changes.map(([f, c]) => `${shortPath(f)} (${c?.type || 'update'})\n${c?.unified_diff || (c?.type === 'add' ? c.content || '' : '')}`.trim()).join('\n\n');
      tool('edit', files.join(', '), it.status === 'failed' ? 'error' : 'ok', diff);
      break;
    }
    case 'McpToolCall': {
      const failed = it.status === 'failed' || it.result?.isError || Boolean(it.error);
      const s = toolSummary(`mcp__${it.server}__${it.tool}`, it.arguments);
      tool(s.name, s.summary, failed ? 'error' : 'ok', s.detail);
      break;
    }
    case 'Extension': tool(it.kind || 'extension', it.query || it.action?.query || '', 'ok'); break;
    case 'ImageView': tool('view image', shortPath(it.path), 'ok'); break;
    case 'SubAgentActivity': tool('subagent', `${it.kind || ''} ${it.agent_path || ''}`.trim(), 'ok'); break;
    case 'CollabAgentToolCall': tool(`agent ${it.tool || ''}`.trim(), (it.receiver_agents || []).join(', '), it.status === 'failed' ? 'error' : 'ok'); break;
    case 'ContextCompaction': out.push({ item: { id, role: 'system', text: 'Context compacted', ts, compaction: compactionMeta(null, null, null) } }); break;
    default: break;
  }
  return out;
}

// ── Antigravity (agy) ────────────────────────────────────────────

function unquoteAgyValue(v) {
  if (typeof v !== 'string' || v.length < 2 || v[0] !== '"' || v[v.length - 1] !== '"') return v;
  try {
    const parsed = JSON.parse(v);
    return typeof parsed === 'string' ? parsed : v;
  } catch { return v; }
}

function normalizeAgyArgs(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) out[k] = unquoteAgyValue(v);
  return out;
}

function agyToolSummary(tc) {
  const name = String(tc?.name || tc?.function?.name || 'tool');
  const args = normalizeAgyArgs(tc?.args ?? tc?.arguments ?? {});
  const lower = name.toLowerCase();
  if (lower === 'run_command') {
    return toolSummary('bash', { command: args.CommandLine || args.command || '', description: args.toolSummary || '' });
  }
  if (['read_file', 'edit_file', 'write_file'].includes(lower)) {
    return toolSummary(lower.replace(/_file$/, ''), { path: args.Path || args.path || '' });
  }
  if (lower === 'search_web') {
    return toolSummary('websearch', { query: args.query || '' });
  }
  if (lower === 'update_steps') {
    let steps = args.steps;
    if (typeof steps === 'string') { try { steps = JSON.parse(steps); } catch { steps = null; } }
    if (Array.isArray(steps) && steps.length) {
      const done = steps.filter(s => s?.status === 'done').length;
      const active = steps.find(s => s?.status === 'in_progress') || steps[steps.length - 1];
      const icon = (st) => ({ done: '✓', in_progress: '●', pending: '○', failed: '✗', skipped: '⊘' }[st] || '○');
      const detail = steps.map(s => `${icon(s?.status)} ${String(s?.title || '').trim()}`).join('\n');
      return {
        name: 'steps',
        summary: oneLine(`${done}/${steps.length}${active?.title ? ` · ${active.title}` : ''}`, 80),
        detail: clip(detail, MAX_DETAIL),
      };
    }
  }
  if (lower === 'invoke_subagent') {
    return toolSummary('agent', { description: args.Role || args.TypeName || '', prompt: args.Prompt || '' });
  }
  if (lower === 'manage_task') {
    return toolSummary('task', { description: [args.Action, args.TaskId].filter(Boolean).join(' ') });
  }
  if (lower === 'schedule') {
    const desc = args.CronExpression || (args.DurationSeconds ? `${args.DurationSeconds}s timer` : '');
    return toolSummary('schedule', { description: desc, prompt: args.Prompt || '' });
  }
  if (lower === 'call_mcp_tool' && args.ServerName && args.ToolName) {
    let mcpArgs = args.Arguments;
    if (typeof mcpArgs === 'string') { try { mcpArgs = JSON.parse(mcpArgs); } catch { mcpArgs = {}; } }
    return toolSummary(`mcp__${args.ServerName}__${args.ToolName}`, mcpArgs && typeof mcpArgs === 'object' ? mcpArgs : {});
  }
  return toolSummary(name, args);
}

const agyCheckpointDone = (o) => o?.type === 'CHECKPOINT' && (!o.status || o.status === 'DONE');

export function parseAgy(o, { clipUser = true } = {}) {
  const out = [];
  if (!o || typeof o !== 'object') return out;
  const ts = o.created_at || o.timestamp || null;
  const step = o.step_index ?? ts ?? '0';
  if (o.type === 'USER_INPUT') {
    const raw = typeof o.content === 'string' ? o.content : resultText(o.content);
    const req = tagText(raw, 'USER_REQUEST');
    const text = (req ?? raw).trim();
    if (text) out.push({ item: { id: `u:${step}`, role: 'user', text: clipUser ? clip(text, MAX_TEXT) : text, ts } });
    return out;
  }
  if (o.type === 'PLANNER_RESPONSE') {
    const text = typeof o.content === 'string' ? o.content.trim() : resultText(o.content).trim();
    if (text) {
      const agyMeta = buildTurnMeta({
        model: o.model,
        inputTokens: sumFiniteNumbers(o.input_tokens, o.cache_read_tokens),
        outputTokens: finiteNumber(o.output_tokens),
      });
      const item = { id: `a:${step}`, role: 'assistant', text: clip(text, MAX_TEXT), ts };
      if (agyMeta) item.meta = agyMeta;
      out.push({ item });
    }
    if (Array.isArray(o.tool_calls)) {
      const status = o.status === 'ERROR' ? 'error' : 'ok';
      o.tool_calls.forEach((tc, i) => {
        if (!tc || typeof tc !== 'object') return;
        // Antigravity writes each tool result at step_index = planner.step_index + 1 + i.
        const id = typeof o.step_index === 'number' ? `t:${o.step_index + 1 + i}` : `t:${step}:${i}`;
        out.push({ item: { id, role: 'tool', text: '', tool: { ...agyToolSummary(tc), status }, ts } });
      });
    }
    return out;
  }
  if (o.type === 'CHECKPOINT') {
    if (agyCheckpointDone(o)) {
      out.push({ item: { id: `c:${step}`, role: 'system', text: 'Conversation compacted', ts, compaction: compactionMeta(null, null, null) } });
    }
    return out;
  }
  if (o.type === 'GENERIC' && typeof o.step_index === 'number') {
    const body = typeof o.content === 'string' ? o.content : '';
    if (/Tool is running as a background task with task id:/i.test(body)) {
      out.push({ result: { id: `t:${o.step_index}`, status: 'running', ...(ts ? { ts } : {}) } });
      return out;
    }
    const failed = o.status === 'ERROR' || /\bCommand exited with code [1-9]\d*\b/.test(body) || /Encountered error in tool execution/.test(body);
    if (failed) {
      const errLine = body.split('\n').find((l) => /Command exited with code|Encountered error|error:/i.test(l)) || body;
      out.push({ result: { id: `t:${o.step_index}`, status: 'error', error: oneLine(errLine, 400), ...(ts ? { ts } : {}) } });
    }
    return out;
  }
  if (o.type === 'SYSTEM_MESSAGE') {
    const body = typeof o.content === 'string' ? o.content : '';
    const done = /content=Task id "([^"]+)" (finished|was canceled|was cancelled|failed) with result:/i.exec(body);
    if (done) {
      const taskStep = /\/task-(\d+)$/.exec(done[1])?.[1] ?? null;
      const canceled = /cancel/i.test(done[2]);
      const exitMatch = /\bCommand exited with code ([1-9]\d*)\b/.exec(body);
      const failed = !canceled && (done[2].toLowerCase() === 'failed' || Boolean(exitMatch) || /Encountered error in tool execution/.test(body));
      if (taskStep) {
        const errLine = canceled
          ? 'Canceled'
          : failed
            ? (body.split('\n').find((l) => /Command exited with code|Encountered error|error:/i.test(l)) || done[0])
            : '';
        out.push({ result: { id: `t:${taskStep}`, status: (failed || canceled) ? 'error' : 'ok', error: (failed || canceled) ? oneLine(errLine, 400) : '', ...(ts ? { ts } : {}) } });
      }
      const text = canceled
        ? 'Background task canceled'
        : failed
          ? (exitMatch ? `Background task failed (exit ${exitMatch[1]})` : 'Background task failed')
          : 'Background task completed';
      out.push({ item: { id: `s:${step}`, role: 'system', text, ts } });
      return out;
    }
    // A Stop hook that continued the turn: agy writes its reason as a system step.
    const stopHook = /Stop hook blocked termination:\s*([\s\S]*?)\s*(?:<\/SYSTEM_MESSAGE>|$)/.exec(body);
    if (stopHook) {
      out.push({ item: { id: `s:${step}`, role: 'system', text: clip(`Stop hook: ${stopHook[1]}`, 600), ts } });
      return out;
    }
    const still = /content=Background command is still running after (\S+?):\s*([^\n]+)/i.exec(body);
    if (still) {
      out.push({ item: { id: `s:${step}`, role: 'system', text: oneLine(`Background task still running after ${still[1]}: ${still[2]}`, 200), ts } });
    }
  }
  return out;
}

export function agyWanted(head) {
  if (head.includes('"USER_INPUT"') || head.includes('"PLANNER_RESPONSE"') || head.includes('"type":"CHECKPOINT"') || head.includes('"SYSTEM_MESSAGE"')) return true;
  if (head.includes('"GENERIC"')) {
    return head.includes('"status":"RUNNING"') || head.includes('Tool is running as a background task') || head.includes('"status":"ERROR"') || /Command exited with code [1-9]/.test(head) || head.includes('Encountered error in tool execution');
  }
  return false;
}

// Strip any turn-1 launch briefing and "[From <name>]" sender tag from web-sent user turns.
export function withSender(parse, { splitCoalesced = false } = {}) {
  return (o) => parse(o, { clipUser: false }).flatMap((ev) => {
    if (ev.item?.role !== 'user' || typeof ev.item.text !== 'string') return [ev];
    const body = stripLaunchContext(ev.item.text);
    if (splitCoalesced) {
      const parts = splitCoalescedSenders(body);
      if (parts.length > 1) {
        return parts.map((part, i) => ({
          ...ev,
          item: {
            ...ev.item,
            id: i === 0 ? ev.item.id : `${ev.item.id}:${i}`,
            text: clip(part.text, MAX_TEXT),
            ...(part.from ? { from: part.from } : {}),
          },
        }));
      }
    }
    const { text, from } = stripSender(body);
    const clipped = clip(text, MAX_TEXT);
    if (clipped === ev.item.text && !from) return [ev];
    return [{ ...ev, item: { ...ev.item, text: clipped, ...(from ? { from } : {}) } }];
  });
}

const PARSERS = {
  claude: { parse: withSender(parseClaude), wanted: claudeWanted },
  pi: { parse: withSender(parsePi), wanted: (h) => !h.startsWith('{"type":"session"') && !h.startsWith('{"type":"model_change"') && !h.startsWith('{"type":"thinking_level_change"') },
  codex: { parse: withSender(parseCodex), wanted: (h) => h.includes('"item_completed"') },
  agy: { parse: withSender(parseAgy, { splitCoalesced: true }), wanted: agyWanted },
};

// ── session file resolution ──────────────────────────────────────

const pathCache = new Map(); // `${root}:${source}:${id}` → path

async function isFile(p, fs = localFs) {
  try { return (await fs.stat(p)).isFile(); } catch { return false; }
}

async function findClaude(uuid, cwds, root = ROOTS.claude, fs = localFs) {
  if (!root) return null;
  const slugs = new Set();
  for (const c of cwds) {
    if (!c) continue;
    slugs.add(c.replace(/[^a-zA-Z0-9]/g, '-'));
    slugs.add(c.replace(/[/.]/g, '-'));
  }
  for (const s of slugs) {
    const p = join(root, s, `${uuid}.jsonl`);
    if (await isFile(p, fs)) return p;
  }
  let dirs = [];
  try { dirs = await fs.readdir(root); } catch { return null; }
  for (const d of dirs) {
    const p = join(root, d, `${uuid}.jsonl`);
    if (await isFile(p, fs)) return p;
  }
  return null;
}

async function sortedDirs(dir, fs = localFs) {
  try {
    return (await fs.readdir(dir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name).sort().reverse();
  } catch { return []; }
}

async function findCodex(id, root = ROOTS.codex, fs = localFs) {
  if (!root) return null;
  const suffix = `-${id}.jsonl`;
  for (const y of await sortedDirs(root, fs)) {
    for (const m of await sortedDirs(join(root, y), fs)) {
      for (const d of await sortedDirs(join(root, y, m), fs)) {
        let names = [];
        try { names = await fs.readdir(join(root, y, m, d)); } catch { continue; }
        const hit = names.find(n => n.endsWith(suffix));
        if (hit) return join(root, y, m, d, hit);
      }
    }
  }
  return null;
}

async function findAgy(id, root = ROOTS.agy, fs = localFs) {
  if (!root) return null;
  for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
    const p = join(root, id, '.system_generated', 'logs', name);
    if (await isFile(p, fs)) return p;
  }
  return null;
}

// transcript.jsonl cuts long fields with `<truncated N bytes>`; its sibling transcript_full.jsonl has the same steps whole.
async function agyFullPath(source, path, fs = localFs) {
  if (source !== 'agy' || !path || !path.endsWith('/transcript.jsonl')) return path;
  const dir = path.slice(0, -'/transcript.jsonl'.length);
  const full = `${dir}/transcript_full.jsonl`;
  // Same containment rule as resolveSession: a link can't lead out of the log dir.
  return (await isFile(full, fs)) && (await realInside(dir, full, fs)) ? full : path;
}

const AGENTS = ['claude', 'pi', 'codex', 'agy'];

// herdr pane record → {source, path}, {source, path: null} for an agent that
// hasn't written its session file yet, or null (not an agent, or a bad record).
// `roots` are the harness roots of the herdr server the pane runs on, read through `fs`.
export async function resolveSession(pane, roots = ROOTS, fs = localFs) {
  const s = pane?.agent_session;
  if (!s) return AGENTS.includes(pane?.agent) ? { source: pane.agent, path: null } : null;
  if (typeof s !== 'object' || typeof s.value !== 'string') return null;
  const agent = s.agent || pane.agent;
  if (!AGENTS.includes(agent)) return null;
  const key = fkey(fs, `${roots[agent] || ''}:${agent}:${s.value}`);
  const hit = pathCache.get(key);
  if (hit && await isFile(hit, fs)) return { source: agent, path: hit };
  let path = null;
  if (s.kind === 'path') {
    if (!roots[agent] || !s.value.endsWith('.jsonl') || !resolve(s.value).startsWith(resolve(roots[agent]) + sep)) return null;
    if (await isFile(s.value, fs)) path = resolve(s.value);
  } else if (s.kind === 'id' && /^[\w-]{8,80}$/.test(s.value)) {
    if (agent === 'claude') path = await findClaude(s.value, [pane.cwd, pane.foreground_cwd], roots.claude, fs);
    else if (agent === 'codex') path = await findCodex(s.value, roots.codex, fs);
    else if (agent === 'agy') path = await findAgy(s.value, roots.agy, fs);
  } else {
    return null;
  }
  // pi and Codex create the file with the first message.
  if (!path) return { source: agent, path: null };
  // Under the root by name, but maybe through a link that leads out of it.
  path = await realInside(roots[agent], path, fs);
  if (!path) return null;
  pathCache.set(key, path);
  return { source: agent, path };
}

// ── tail reader + cache ──────────────────────────────────────────

const files = new Map(); // fkey(fs, path) → cache

function newCache(path, source, st, fs) {
  return {
    path, source, fs, mapKey: fkey(fs, path), key: createHash('sha1').update(fkey(fs, path)).digest('hex').slice(0, 8),
    ino: st.ino, end: st.size, statSize: -1, mtimeMs: st.mtimeMs, start: st.size,
    entries: [], results: new Map(), at: Date.now(),
  };
}

function parseLine(cache, buf, off, sink) {
  if (!buf.length) return;
  const { parse, wanted } = PARSERS[cache.source];
  const head = buf.subarray(0, 400).toString('utf8');
  if (!wanted(head)) return;
  let o;
  try { o = JSON.parse(buf.toString('utf8')); } catch { return; }
  for (const ev of parse(o)) {
    if (ev.item) sink.push({ off, item: ev.item });
    else if (ev.result?.id) {
      const prev = cache.results.get(ev.result.id);
      if (!prev || prev.off < off) cache.results.set(ev.result.id, { ...ev.result, off });
    }
  }
}

// Parses older lines before cache.start until `want` more entries exist (or the file starts).
async function extendBack(cache, want) {
  if (cache.start <= 0) return;
  const fh = await cache.fs.open(cache.path, 'r');
  try {
    const added = [];
    let pos = cache.start; // everything at/after pos is parsed; pos is a line start
    let tail = null; // bytes of a line whose start is in an older chunk
    while (pos > 0 && added.length < want) {
      const from = Math.max(0, pos - CHUNK);
      const buf = Buffer.alloc(pos - from);
      await fh.read(buf, 0, buf.length, from);
      const data = tail ? Buffer.concat([buf, tail]) : buf;
      const dataStart = from;
      let e = data.length; // data[e-1] is '\n' or region end (lineEnd)
      const lines = [];
      for (;;) {
        const searchFrom = e - 2; // skip the line's own trailing newline
        const nl = searchFrom >= 0 ? data.lastIndexOf(NL, searchFrom) : -1;
        if (nl < 0) break;
        lines.push([dataStart + nl + 1, data.subarray(nl + 1, e)]);
        e = nl + 1;
      }
      if (dataStart === 0 && e > 0) { lines.push([0, data.subarray(0, e)]); e = 0; }
      // lines are newest → oldest; parse each into its own sink to keep file order.
      for (const [off, raw] of lines) {
        const lineBuf = raw[raw.length - 1] === NL ? raw.subarray(0, raw.length - 1) : raw;
        const sink = [];
        parseLine(cache, lineBuf, off, sink);
        added.unshift(...sink);
        cache.start = off;
      }
      tail = e > 0 ? Buffer.from(data.subarray(0, e)) : null;
      pos = from;
      if (added.length >= want) break;
    }
    if (pos === 0 && !tail) cache.start = 0;
    cache.entries = added.concat(cache.entries);
  } finally {
    await fh.close();
  }
}

const SAMPLE = 64;

// The last SAMPLE bytes before cache.end, taken from a buffer that already covers them.
function captureSample(cache, data, base) {
  if (cache.end < SAMPLE) { cache.sample = null; return; }
  const at = cache.end - SAMPLE;
  if (at < base || cache.end > base + data.length) return;
  cache.sample = { at, buf: Buffer.from(data.subarray(at - base, cache.end - base)) };
}

// Parses complete lines appended since the last read.
async function extendForward(cache, size) {
  if (size <= cache.end) return;
  const fh = await cache.fs.open(cache.path, 'r');
  try {
    let pos = cache.end;
    let carry = null;
    let carryOff = pos;
    while (pos < size) {
      const len = Math.min(CHUNK * 4, size - pos);
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      if (!bytesRead) break;
      const data = carry ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      const base = carry ? carryOff : pos;
      let s = 0;
      for (;;) {
        const nl = data.indexOf(NL, s);
        if (nl < 0) break;
        const sink = [];
        parseLine(cache, data.subarray(s, nl), base + s, sink);
        cache.entries.push(...sink);
        s = nl + 1;
        cache.end = base + s;
      }
      captureSample(cache, data, base);
      carry = s < data.length ? Buffer.from(data.subarray(s)) : null;
      carryOff = base + s;
      pos += bytesRead;
    }
  } finally {
    await fh.close();
  }
  if (cache.entries.length > MAX_CACHE_ENTRIES) {
    cache.entries = cache.entries.slice(-MAX_CACHE_ENTRIES);
    cache.start = cache.entries[0].off;
    for (const [id, r] of cache.results) if (r.off < cache.start) cache.results.delete(id);
  }
}

async function readAt(fs, path, at, n) {
  const fh = await fs.open(path, 'r');
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, at);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

// True when bytes already parsed were overwritten. A pure append leaves them put.
async function shiftedPrefix(cache, size) {
  const s = cache.sample;
  if (!s || size < s.at + s.buf.length || s.at + s.buf.length > cache.end) return false;
  const buf = await readAt(cache.fs, cache.path, s.at, s.buf.length);
  return buf.length !== s.buf.length || !buf.equals(s.buf);
}

async function rememberSample(cache) {
  if (cache.end < SAMPLE) { cache.sample = null; return; }
  const at = cache.end - SAMPLE;
  cache.sample = { at, buf: Buffer.from(await readAt(cache.fs, cache.path, at, SAMPLE)) };
}

async function getCache(path, source, fs = localFs) {
  const st = await fs.stat(path);
  let cache = files.get(fkey(fs, path));
  let rewritten = cache && (cache.ino !== st.ino || st.size < cache.end
    || (st.size === cache.statSize && st.mtimeMs !== cache.mtimeMs));
  // Antigravity rebuilds transcript.jsonl in place, so the file grows and the inode stays.
  if (!rewritten && cache && st.size > cache.end && (st.size !== cache.statSize || st.mtimeMs !== cache.mtimeMs)) {
    rewritten = await shiftedPrefix(cache, st.size);
  }
  if (!cache || rewritten || cache.source !== source) {
    cache = newCache(path, source, st, fs);
    // Start the tail at the last complete line.
    cache.end = await lastLineBoundary(path, st.size, fs);
    cache.start = cache.end;
    files.set(cache.mapKey, cache);
    if (files.size > MAX_FILES) {
      const oldest = [...files.values()].sort((a, b) => a.at - b.at)[0];
      files.delete(oldest.mapKey);
    }
  }
  cache.at = Date.now();
  if (st.size !== cache.statSize || st.mtimeMs !== cache.mtimeMs) {
    await extendForward(cache, st.size);
    cache.statSize = st.size;
    cache.mtimeMs = st.mtimeMs;
  }
  if (!cache.sample || cache.sample.at + cache.sample.buf.length !== cache.end) await rememberSample(cache);
  return cache;
}

async function lastLineBoundary(path, size, fs = localFs) {
  if (size === 0) return 0;
  const fh = await fs.open(path, 'r');
  try {
    let pos = size;
    while (pos > 0) {
      const from = Math.max(0, pos - 64 * 1024);
      const buf = Buffer.alloc(pos - from);
      await fh.read(buf, 0, buf.length, from);
      const nl = buf.lastIndexOf(NL);
      if (nl >= 0) return from + nl + 1;
      pos = from;
    }
    return 0;
  } finally {
    await fh.close();
  }
}

function render(cache, entry, { running = false } = {}) {
  const it = entry.item;
  const out = { id: it.id, role: it.role, text: it.text || '', ts: it.ts || null };
  if (it.from) out.from = it.from;
  if (it.compaction) out.compaction = it.compaction;
  if (it.meta) out.meta = it.meta;
  if (it.tool) {
    const r = cache.results.get(it.id);
    const status = running ? 'running' : r?.status || it.tool.status || 'running';
    // Codex/pi-bash items are written on completion, so their own ts is the done time.
    const doneTs = status === 'running' ? null : r?.ts || (it.tool.status ? it.ts : null) || null;
    out.tool = { name: it.tool.name, summary: it.tool.summary, status, done_ts: doneTs };
    if (it.tool.detail) out.tool.detail = it.tool.detail;
    const error = it.tool.error || r?.error;
    if (status === 'error' && error) out.tool.error = error;
  }
  return out;
}

function parseCursor(raw, cache) {
  if (raw === undefined || raw === null || raw === '') return null;
  const m = /^([0-9a-f]{8})\.(\d{1,15})$/.exec(String(raw));
  if (!m || m[1] !== cache.key) return { stale: true };
  return { off: Number(m[2]) };
}

// Matches no file key, so the first poll after the file appears resets to its tail.
const PENDING_CURSOR = '00000000.0';

// Oldest-first slice of the newest `limit` entries; never splits one line's blocks.
function tailSlice(entries, limit) {
  if (entries.length <= limit) return entries;
  let i = entries.length - limit;
  while (i > 0 && entries[i - 1].off === entries[i].off) i--;
  return entries.slice(i);
}

/**
 * {before} pages older items, {after} returns items appended (and tool items
 * whose status changed) since a live_cursor. A cursor from another file
 * (Claude /clear, new session) gets a fresh tail with reset:true. inProgress
 * (Codex, pane working) marks a newest tool item "running".
 */
export async function readTranscript({ source, path, fs }, { limit = 60, before, after, inProgress = false } = {}) {
  const n = Math.max(1, Math.min(parseInt(limit, 10) || 60, 300));
  if (!path) return { items: [], before_cursor: null, live_cursor: PENDING_CURSOR, source, pending: true, now: new Date().toISOString() };
  let cache;
  try { cache = await getCache(await agyFullPath(source, path, fs || localFs), source, fs || localFs); } catch {
    throw new TranscriptError('session file not readable');
  }
  const b = parseCursor(before, cache);
  const a = parseCursor(after, cache);
  // A cursor from another file (Claude /clear) is a new log. An offset outside this file is a rewrite.
  const staleFile = Boolean(b?.stale || a?.stale);
  const reset = staleFile || Boolean(a && (a.off > cache.end || a.off < cache.start));
  let items;
  let moreBefore = false;
  if (a && !reset) {
    const fresh = cache.entries.filter(e => e.off >= a.off);
    const updated = cache.entries.filter(e => e.off < a.off && e.item.tool && (cache.results.get(e.item.id)?.off ?? -1) >= a.off);
    items = updated.concat(fresh);
    // Codex/Antigravity tools carry no separate result record by id, so re-send the newest one to flip running → ok.
    const newest = cache.entries[cache.entries.length - 1];
    if ((source === 'codex' || source === 'agy') && newest?.item.tool && !items.includes(newest)) items.push(newest);
  } else {
    const upTo = b && !reset ? b.off : Infinity;
    const count = () => {
      let c = 0;
      for (const e of cache.entries) if (e.off < upTo) c++;
      return c;
    };
    if (count() < n + 1 && cache.start > 0) await extendBack(cache, n + 1 - count());
    const pool = cache.entries.filter(e => e.off < upTo);
    items = tailSlice(pool, n);
    moreBefore = items.length < pool.length || cache.start > 0;
  }
  const newest = cache.entries[cache.entries.length - 1];
  const rendered = items.map(e => render(cache, e, { running: inProgress && (source === 'codex' || source === 'agy') && e === newest }));
  const oldest = items[0];
  return {
    items: rendered,
    before_cursor: !a || reset ? (moreBefore && oldest ? `${cache.key}.${oldest.off}` : null) : undefined,
    live_cursor: `${cache.key}.${cache.end}`,
    source,
    ...(reset ? { reset: true, reset_reason: staleFile ? 'file' : 'rewrite' } : {}),
    now: new Date().toISOString(),
  };
}

const isoOrNull = (ts) => {
  if (!ts) return null;
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const tailCache = new Map(); // path → {key, value}

/**
 * Newest-item summary for the pane list: {last_assistant_text, last_activity_at,
 * latest_item_id}, cached by session file size+mtime.
 */
export async function transcriptTail(session, snippet = (t) => t) {
  const empty = { last_assistant_text: null, last_activity_at: null, latest_item_id: null };
  if (!session?.path) return empty;
  const fs = fsOf(session);
  const st = await fs.stat(session.path);
  // Key on the file readTranscript actually reads.
  const read = await fs.stat(await agyFullPath(session.source, session.path, fs));
  const key = `${read.size}:${read.mtimeMs}`;
  const hit = tailCache.get(fkey(fs, session.path));
  if (hit && hit.key === key) return hit.value;
  let r = await readTranscript(session, { limit: 5 });
  let assistant = [...r.items].reverse().find(i => i.role === 'assistant' && /[\p{L}\p{N}]/u.test(i.text || ''));
  if (!assistant && r.before_cursor) {
    r = await readTranscript(session, { limit: 40 });
    assistant = [...r.items].reverse().find(i => i.role === 'assistant' && /[\p{L}\p{N}]/u.test(i.text || ''));
  }
  const newest = r.items[r.items.length - 1] || null;
  // Most turns end with a usage line in the last few KB; read more only when they don't.
  const context = await lastContext(session.source, session.path, 64 * 1024, fs)
    .then(c => c ?? (st.size > 64 * 1024 ? lastContext(session.source, session.path, CONTEXT_TAIL_BYTES, fs) : null))
    .catch(() => null);
  const value = {
    last_assistant_text: assistant ? snippet(assistant.text) : null,
    last_activity_at: isoOrNull(newest?.ts),
    latest_item_id: newest?.id || null,
    context_tokens: context?.tokens ?? null,
    context_window: context?.window ?? null,
  };
  tailCache.set(fkey(fs, session.path), { key, value });
  if (tailCache.size > 200) tailCache.delete(tailCache.keys().next().value);
  return value;
}

const FIRST_PROMPT_BYTES = 2 * 1024 * 1024;

/**
 * The first prompt a person typed in a session file (not a slash command,
 * `!` shell line, or task notice), or null if none in the first 2MB.
 */
export async function firstUserPrompt({ source, path, fs = localFs }) {
  const parser = PARSERS[source];
  if (!parser || !path) return null;
  let fh;
  try {
    fh = await fs.open(await agyFullPath(source, path, fs), 'r');
    const buf = Buffer.alloc(FIRST_PROMPT_BYTES);
    const { bytesRead } = await fh.read(buf, 0, FIRST_PROMPT_BYTES, 0);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const lines = text.split('\n');
    // A partial last line can't be parsed.
    if (bytesRead === FIRST_PROMPT_BYTES) lines.pop();
    for (const line of lines) {
      if (!line || !parser.wanted(line.slice(0, 400))) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      for (const ev of parser.parse(o)) {
        const it = ev.item;
        if (it?.role !== 'user' || it.tool || typeof it.text !== 'string') continue;
        const s = it.text.trim();
        if (!s || s.startsWith('/') || s.startsWith('! ')) continue;
        return s;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}

const SUMMARY_TAIL_BYTES = 4 * 1024 * 1024;

// Tokens in the model's context at the last turn, from one log record (null if it carries none).
function contextFrom(source, o) {
  if (source === 'claude') {
    const u = o?.type === 'assistant' && !o.isSidechain ? o.message?.usage : null;
    if (!u) return null;
    const n = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0);
    return n ? { tokens: n, window: null } : null;
  }
  if (source === 'codex') {
    const info = o?.type === 'event_msg' && o.payload?.type === 'token_count' ? o.payload.info : null;
    const u = info?.last_token_usage;
    if (!u) return null;
    return { tokens: (u.input_tokens || 0) + (u.output_tokens || 0), window: info.model_context_window || null };
  }
  if (source === 'pi') {
    const u = o?.type === 'message' && o.message?.role === 'assistant' ? o.message.usage : null;
    if (!u) return null;
    const n = u.totalTokens || (u.input || 0) + (u.output || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
    return n ? { tokens: n, window: null } : null;
  }
  if (source === 'agy') {
    if (o?.type !== 'PLANNER_RESPONSE') return null;
    const n = (o.input_tokens || 0) + (o.cache_read_tokens || 0) + (o.output_tokens || 0);
    return n ? { tokens: n, window: null } : null;
  }
  return null;
}

/**
 * What resuming a saved session would load: tokens in context at its last
 * turn (and the model's window when the log says), plus when it was last
 * written. Reads only the file's tail.
 */
export async function sessionFileSummary({ source, path, fs = localFs }) {
  if (!PARSERS[source] || !path) return null;
  try {
    const st = await fs.stat(path);
    const context = await lastContext(source, path, SUMMARY_TAIL_BYTES, fs);
    return {
      context_tokens: context?.tokens ?? null,
      context_window: context?.window ?? null,
      last_activity_at: new Date(st.mtimeMs).toISOString(),
      bytes: st.size,
    };
  } catch {
    return null;
  }
}

// Live polls read a smaller tail; one assistant turn's usage line is near the end.
const CONTEXT_TAIL_BYTES = 512 * 1024;

/** Tokens in context at the session's last turn (and the window when the log has it), from the file's tail. */
export async function lastContext(source, path, tailBytes = CONTEXT_TAIL_BYTES, fs = localFs) {
  if (!PARSERS[source] || !path) return null;
  let fh;
  try {
    const st = await fs.stat(path);
    fh = await fs.open(path, 'r');
    const len = Math.min(st.size, tailBytes);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, st.size - len);
    const lines = buf.toString('utf8').split('\n');
    if (st.size > len) lines.shift(); // partial first line
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line || !/usage|token_count|compact_boundary|ContextCompaction|input_tokens|"type":"CHECKPOINT"/.test(line)) continue;
      try {
        const o = JSON.parse(line);
        // Usage from before a compaction no longer describes what's in context.
        if (source === 'claude' && o?.type === 'system' && o.subtype === 'compact_boundary') return null;
        if (source === 'codex' && o?.type === 'event_msg' && o.payload?.type === 'item_completed' && o.payload.item?.type === 'ContextCompaction') return null;
        if (source === 'agy' && agyCheckpointDone(o)) return null;
        const context = contextFrom(source, o);
        if (context) return context;
      } catch { /* partial or odd line */ }
    }
    return null;
  } finally {
    await fh?.close();
  }
}

/** The id a harness resumes a saved session by: Claude/Codex/Antigravity take the uuid, pi the file path. */
export function resumeIdFromFile({ source, path }) {
  if (!path) return null;
  if (source === 'pi') return path;
  if (source === 'agy') {
    const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/i.exec(path);
    return m ? m[1] : null;
  }
  const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(path);
  return m ? m[1] : null;
}

const HEAD_FIRST_BYTES = 16 * 1024;
const HEAD_BYTES = 512 * 1024;
const MAX_HEADS = 5000;
const headCache = new Map(); // path → head

// The folder a session ran in, from its log's header record.
function cwdFrom(source, o) {
  const c = source === 'codex' ? (o?.type === 'session_meta' ? o.payload?.cwd : null)
    : source === 'pi' ? (o?.type === 'session' ? o.cwd : null)
      : o?.cwd;
  return typeof c === 'string' && c ? c : null;
}

const AGY_SUBAGENT_MSG = /\[Message\]\s+timestamp=\S+\s+sender=/;

function scanHead(source, parser, text, partial) {
  const lines = text.split('\n');
  const truncatedLine = partial ? lines.pop() : null;
  let cwd = null;
  let prompt = null;
  let subagent = false;
  let sawUser = false;
  for (const line of lines) {
    if (cwd && prompt) break;
    if (!line) continue;
    const wantCwd = !cwd && line.includes('"cwd"');
    const wantPrompt = !prompt && parser.wanted(line.slice(0, 400));
    if (!wantCwd && !wantPrompt) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (wantCwd) cwd = cwdFrom(source, o);
    if (!wantPrompt) continue;
    if (source === 'agy') {
      if (o?.type === 'USER_INPUT') sawUser = true;
      else if (!sawUser && !subagent && o?.type === 'SYSTEM_MESSAGE' && o?.source === 'SYSTEM' && typeof o?.content === 'string' && AGY_SUBAGENT_MSG.test(o.content)) subagent = true;
    }
    for (const ev of parser.parse(o)) {
      const it = ev.item;
      if (it?.role !== 'user' || it.tool || typeof it.text !== 'string') continue;
      const t = it.text.trim();
      if (t && !t.startsWith('/') && !t.startsWith('! ')) { prompt = t; break; }
    }
  }
  if (source === 'agy' && !sawUser && !subagent && truncatedLine) {
    const prefix = truncatedLine.slice(0, 1000);
    if (/"source"\s*:\s*"SYSTEM"/.test(prefix) && /"type"\s*:\s*"SYSTEM_MESSAGE"/.test(prefix) && AGY_SUBAGENT_MSG.test(prefix)) subagent = true;
  }
  // A header line longer than the chunk (Codex puts its instructions there) still names the folder early.
  if (!cwd) {
    const m = /"cwd":("(?:[^"\\]|\\.)*")/.exec(text);
    if (m) { try { cwd = JSON.parse(m[1]) || null; } catch { /* cut mid-escape */ } }
  }
  return { cwd, prompt, subagent };
}

/**
 * The folder a saved session ran in and its first typed prompt. Reads 16KB,
 * and up to 512KB only while the prompt is missing and the folder isn't known
 * to differ from `cwd`. `complete` is true when the whole file was read;
 * `read` is the bytes read by this call (0 from the cache).
 * @param {{ source: string, path: string | null, fs?: object }} file
 * @param {{ cwd?: string | null }} [opts]
 */
export async function sessionFileHead({ source, path, fs = localFs }, { cwd: wanted = null } = {}) {
  const parser = PARSERS[source];
  if (!parser || !path) return null;
  let fh;
  try {
    const readPath = await agyFullPath(source, path, fs);
    const st = await fs.stat(readPath);
    const elsewhere = (h) => !!(wanted && h.cwd && h.cwd !== wanted);
    const hit = headCache.get(fkey(fs, path));
    if (hit && ((hit.cwd && hit.prompt) || hit.subagent || elsewhere(hit) || (hit.size === st.size && (hit.complete || hit.scanned >= HEAD_BYTES)))) {
      return { ...hit, size: st.size, mtimeMs: st.mtimeMs, read: 0 };
    }
    fh = await fs.open(readPath, 'r');
    let read = 0;
    const scan = async (want) => {
      const len = Math.min(st.size, want);
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, 0);
      read += bytesRead;
      const complete = bytesRead >= st.size;
      return { ...scanHead(source, parser, buf.subarray(0, bytesRead).toString('utf8'), !complete), complete, scanned: bytesRead };
    };
    let head = await scan(HEAD_FIRST_BYTES);
    if (!head.prompt && !head.subagent && !head.complete && !elsewhere(head)) head = await scan(HEAD_BYTES);
    const out = { ...head, size: st.size, mtimeMs: st.mtimeMs };
    headCache.set(fkey(fs, path), out);
    if (headCache.size > MAX_HEADS) headCache.delete(headCache.keys().next().value);
    return { ...out, read };
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}

export function _resetCaches() {
  files.clear();
  tailCache.clear();
  pathCache.clear();
  headCache.clear();
  pendingQuestionsCache.clear();
}

const pendingQuestionsCache = new Map(); // fkey(fs, path) → { key, value }

function normalizeStructuredQuestions(raw) {
  let list = raw;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { return null; }
  }
  if (!Array.isArray(list) || !list.length) return null;
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const q = list[i];
    if (!q || typeof q !== 'object') continue;
    const question = typeof q.question === 'string' ? q.question.trim() : '';
    if (!question) continue;
    const header = typeof q.header === 'string' && q.header.trim() ? q.header.trim() : `Question ${i + 1}`;
    const multiSelect = Boolean(q.multiSelect ?? q.is_multi_select ?? false);
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    const options = [];
    for (const opt of rawOpts) {
      if (typeof opt === 'string') {
        const label = opt.trim();
        if (label) options.push({ label, description: null, preview: null });
      } else if (opt && typeof opt === 'object') {
        const label = typeof opt.label === 'string' ? opt.label.trim() : '';
        if (!label) continue;
        const description = typeof opt.description === 'string' && opt.description.trim() ? opt.description.trim() : null;
        const preview = typeof opt.preview === 'string' && opt.preview.trim() ? opt.preview : null;
        options.push({ label, description, preview });
      }
    }
    const entry = { header, question, multiSelect, options };
    if (typeof q.id === 'string' && q.id.trim()) entry.id = q.id.trim();
    out.push(entry);
  }
  return out.length ? out : null;
}

const PENDING_QUESTION_TAIL_BYTES = 512 * 1024;

/**
 * Latest unanswered structured question call from the tail of a harness session
 * file (Claude AskUserQuestion, Codex request_user_input, Antigravity ask_question).
 * Returns null when no question call is pending.
 */
export async function pendingQuestionsIn({ source, path, fs = localFs }) {
  if (!path || !['claude', 'codex', 'agy'].includes(source)) return null;
  let fh;
  try {
    const readPath = await agyFullPath(source, path, fs);
    const st = await fs.stat(readPath);
    const cacheKey = fkey(fs, readPath);
    const stamp = `${st.size}:${st.mtimeMs}`;
    const hit = pendingQuestionsCache.get(cacheKey);
    if (hit && hit.key === stamp) return hit.value;
    const remember = (value) => {
      pendingQuestionsCache.set(cacheKey, { key: stamp, value });
      if (pendingQuestionsCache.size > 200) pendingQuestionsCache.delete(pendingQuestionsCache.keys().next().value);
      return value;
    };
    if (!st.size) return remember(null);
    fh = await fs.open(readPath, 'r');
    const len = Math.min(st.size, PENDING_QUESTION_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, st.size - len);
    const lines = buf.toString('utf8').split('\n');
    if (st.size > len) lines.shift();

    if (source === 'claude') {
      const answered = new Set();
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line) continue;
        if (!line.includes('AskUserQuestion') && !line.includes('"tool_result"') && !line.includes('"type":"user"')) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (o?.isSidechain) continue;
        if (o?.type === 'user' && Array.isArray(o.message?.content)) {
          for (const b of o.message.content) {
            if (b?.type === 'tool_result' && b.tool_use_id) answered.add(b.tool_use_id);
          }
          continue;
        }
        if (o?.type === 'assistant' && Array.isArray(o.message?.content)) {
          for (let k = o.message.content.length - 1; k >= 0; k--) {
            const b = o.message.content[k];
            if (b?.type === 'tool_use' && b.name === 'AskUserQuestion') {
              if (b.id && answered.has(b.id)) return remember(null);
              return remember(normalizeStructuredQuestions(b.input?.questions));
            }
          }
        }
      }
      return remember(null);
    }

    if (source === 'codex') {
      const answered = new Set();
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line) continue;
        if (!line.includes('request_user_input') && !line.includes('function_call_output') && !line.includes('turn_aborted')) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (o?.type === 'event_msg' && o.payload?.type === 'turn_aborted') return remember(null);
        if (o?.type === 'response_item' && o.payload?.type === 'function_call_output' && o.payload.call_id) {
          answered.add(o.payload.call_id);
          continue;
        }
        if (o?.type === 'response_item' && o.payload?.type === 'function_call' && o.payload.name === 'request_user_input') {
          if (o.payload.call_id && answered.has(o.payload.call_id)) return remember(null);
          let args = o.payload.arguments;
          if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = null; } }
          return remember(normalizeStructuredQuestions(args?.questions));
        }
      }
      return remember(null);
    }

    if (source === 'agy') {
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (o?.type === 'USER_INPUT' || o?.type === 'TOOL_RESULT') return remember(null);
        if (o?.type === 'PLANNER_RESPONSE' && Array.isArray(o.tool_calls)) {
          for (let k = o.tool_calls.length - 1; k >= 0; k--) {
            const tc = o.tool_calls[k];
            if (tc?.name === 'ask_question') {
              const args = normalizeAgyArgs(tc.args ?? tc.arguments ?? {});
              return remember(normalizeStructuredQuestions(args.questions));
            }
          }
        }
      }
      return remember(null);
    }
    return remember(null);
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}
