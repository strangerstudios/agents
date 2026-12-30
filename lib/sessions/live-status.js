/**
 * Cheap "what is this pane doing" parse of a TUI screen: Claude Code's
 * spinner/done status row and ※ recap, plus the blocked dialog text.
 * Pure functions over plain (ANSI-stripped) lines.
 */

const STATES = new Set(['working', 'done', 'blocked', 'idle', 'unknown']);
const SPINNER = /^([✻✶✳✢✽·]) (\S.*)$/;
const ELAPSED = /^(?:\d+h ?)?(?:\d+m ?)?(?:\d+(?:\.\d+)?s)?$/;

const nbsp = (s) => String(s ?? '').replace(/ /g, ' ');

export const isRuleLine = (s) => {
  const t = nbsp(s).trim();
  if (t.length < 3) return false;
  if (/^[╭╰┌└][─━]/.test(t) || /^[╮╯┐┘]$/.test(t)) return true;
  const n = (t.match(/[─━═]/g) || []).length;
  return n >= 8 && n >= t.length * 0.7;
};

const AGY_TASK_ROW = /^([●○◐◑◒◓✓✗×▪•])\s+\[(\d{2}:\d{2}:\d{2})\]\s+(.+?)(?:\s+(running|waiting|pending|done|completed|failed|canceled|cancelled|stopped))?$/i;
const AGY_FOOTER_TASKS = /·\s*(\d+)\s+task(?:\(s\)|s)?\b/i;
const AGY_RUNNING_TOOL = /^●\s+Running\s+\((.+?)\)(?:\s+\(ctrl\+o to expand\))?$/;
const AGY_STEP_ICON = { '✓': 'done', '✔': 'done', '●': 'in_progress', '○': 'pending', '☐': 'pending', '✗': 'failed', '×': 'failed', '⊘': 'skipped', '-': 'skipped' };
const ACTIVE_TASK_STATUSES = new Set(['running', 'waiting', 'pending']);

const isAgyFooterLine = (s) => {
  const t = nbsp(s).trim();
  return /·\s*\/tasks\b/i.test(t)
    || /^\? for shortcuts\b/i.test(t)
    || /^esc to cancel\b/i.test(t)
    || /\b(?:Gemini|Claude|GPT-OSS)\s+[A-Za-z0-9 .-]+?\s*·\s*(?:low|medium|high|xhigh|max)\b/i.test(t);
};

// Claude Code statusline ("fable-5-2 | ▓▓░░ 25% | …"), the ⏵⏵ mode line, and Antigravity footers/task strips.
export const isFooterRow = (s, harness = null) => {
  const t = nbsp(s).trim();
  if (/^⏵⏵/.test(t) || /\|\s*[█▓▒░]+\s*\d+%/.test(t) || /^\? for shortcuts/.test(t) || /^esc to cancel\s{4,}\S/i.test(t)) return true;
  if (harness === 'agy') return /^esc to cancel\b/i.test(t) || AGY_TASK_ROW.test(t);
  return false;
};

// Lines nobody reads as content: blanks, rules, right-aligned notices, tool output, footers.
export function isNoise(s, harness = null) {
  const l = nbsp(s);
  const t = l.trim();
  if (!t) return true;
  if (isRuleLine(l) || isFooterRow(l, harness)) return true;
  if (/^\s{20,}\S/.test(l)) return true; // right-aligned notices ("✔ Update installed")
  if (/^⎿/.test(t)) return true;
  if ((t.match(/─/g) || []).length > t.length * 0.3) return true; // wrapped box borders
  if (!/[\p{L}\p{N}].*[\p{L}\p{N}]/u.test(t)) return true; // bare prompt markers
  return false;
}

const CLAUDE_ALIASES = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5', fable: 'claude-fable-5-2' };
const MODEL_WORD = /\b((?:grok|kimi|k\d|gpt|o\d|claude|gemini|deepseek|qwen|glm|llama|mistral|minimax)[a-z0-9.:/-]*)/i;

// "opus" → claude-opus-5-5; "fable" → claude-fable-5-2; "fable-5-1-20260601" → claude-fable-5-1; full ids pass through.
export function normalizeClaudeModel(id) {
  const m = String(id ?? '').trim().toLowerCase().replace(/-\d{8}$/, '');
  if (!m) return null;
  if (CLAUDE_ALIASES[m]) return CLAUDE_ALIASES[m];
  return m.startsWith('claude-') ? m : `claude-${m}`;
}

/**
 * Model id read off the TUI screen, or null. Claude Code: the statusline
 * footer ("fable-5-1 | ░░░ 25% | …"). Codex: its "model: gpt-…" banner line.
 * pi: a model-looking token in the footer rows.
 */
export function screenModel(plainLines, harness) {
  const lines = (plainLines || []).map(l => nbsp(l).replace(/\s+$/, ''));
  if (harness === 'claude') {
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 15); i--) {
      const m = /^\s*([a-z][a-z0-9.-]*)\s*\|\s*[█▓▒░]+\s*[\d?]+%/.exec(lines[i]);
      if (m) return normalizeClaudeModel(m[1]);
    }
    return null;
  }
  if (harness === 'codex') {
    // Footer "GPT-6.3-Astra high · ~/dir" first, then the startup banner "model: gpt-…".
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 8); i--) {
      const m = /^\s*((?:gpt|o\d)[a-z0-9.-]*)\s+(?:minimal|low|medium|high|xhigh|max|ultra|persistent)\b/i.exec(lines[i]);
      if (m) return m[1].toLowerCase();
    }
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = /^\s*model:\s+([a-z0-9][a-z0-9.:/-]*)/i.exec(lines[i]);
      if (m) return m[1].toLowerCase();
    }
    return null;
  }
  if (harness === 'pi') {
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 8); i--) {
      const t = lines[i].trim();
      if (!t || /^[❯>]/.test(t)) continue;
      const m = MODEL_WORD.exec(t);
      if (m) return m[1].replace(/[.:]+$/, '').toLowerCase();
    }
  }
  if (harness === 'agy') {
    // Footer right-aligned model label: "Gemini 4 Neon · high", "Claude Opus 5.5 · high", "GPT-OSS 120B · medium".
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 8); i--) {
      const m = /\b((?:Gemini|Claude|GPT-OSS)\s+[A-Za-z0-9 .-]+?)\s*·\s*(low|medium|high|xhigh|max)\b/i.exec(lines[i]);
      if (!m) continue;
      const rawName = m[1].trim().toLowerCase();
      const slug = rawName.startsWith('claude') ? rawName.replace(/[.\s]+/g, '-') : rawName.replace(/\s+/g, '-');
      return `${slug}-${m[2].toLowerCase()}`;
    }
  }
  return null;
}

// "71.1k" → 71100, "1.2M" → 1200000, "512" → 512.
function tokenCount(num, unit) {
  const n = Number(num);
  if (!Number.isFinite(n)) return null;
  const mult = { k: 1e3, m: 1e6 }[String(unit || '').toLowerCase()] || 1;
  return Math.round(n * mult);
}

/**
 * Context use read off Claude Code's statusline footer
 * ("opus-5-5 | █░░░ 7% | 71.1k tokens | …"), or null when it isn't showing.
 * `tokens` is null when the line has only the percentage.
 */
export function screenContext(plainLines, harness) {
  if (harness !== 'claude') return null;
  const lines = (plainLines || []).map(l => nbsp(l));
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 15); i--) {
    const m = /\|\s*[█▓▒░]+\s*(\d{1,3})%(?:\s*\|\s*([\d.]+)\s*([kKmM]?)\s*tokens\b)?/.exec(lines[i]);
    if (!m) continue;
    const pct = Math.min(100, Number(m[1]));
    return { pct, tokens: m[2] ? tokenCount(m[2], m[3]) : null };
  }
  return null;
}

const WINDOW_SIZES = [128_000, 200_000, 256_000, 272_000, 400_000, 500_000, 1_000_000, 2_000_000];

// tokens ÷ a rounded % is rough: only a usual window size within 15% counts.
export function impliedWindow(tokens, pct) {
  if (!tokens || !pct) return null;
  const raw = tokens / (pct / 100);
  return WINDOW_SIZES.find(w => Math.abs(w - raw) / w <= 0.15) ?? null;
}

/**
 * One context reading for the chat composer. The statusline's % is exact;
 * tokens come from the session log (the statusline's token figure may be a
 * session total, not what's in context now). Without the statusline, the
 * log's tokens over a known window give an estimate. Null when there's nothing.
 */
export function sessionContext({ screen = null, logTokens = null, logWindow = null, window = null } = {}) {
  // A resumed Claude Code shows 0% until its first call, though the log's history will load: trust the log then.
  if (screen && screen.pct === 0 && logTokens) screen = null;
  if (screen && Number.isFinite(screen.pct)) {
    const tokens = logTokens ?? screen.tokens ?? null;
    const win = logWindow || window || impliedWindow(logTokens, screen.pct);
    return { pct: screen.pct, tokens, window: win, source: 'screen', tokens_source: logTokens ? 'log' : 'screen' };
  }
  if (!logTokens) return null;
  const win = logWindow || window || null;
  return { pct: win ? Math.min(100, Math.round((logTokens / win) * 100)) : null, tokens: logTokens, window: win, source: 'log', tokens_source: 'log' };
}

function baseState(agentStatus) {
  return STATES.has(agentStatus) ? agentStatus : 'unknown';
}

// "✻ Baking… (25s · ↓ 1.2k tokens)" / "✻ Cooked for 26s · done 6:13 PM · 1 shell still running" → parts.
export function parseStatusRow(text) {
  const t = nbsp(text).trim();
  const m = SPINNER.exec(t);
  if (!m) return null;
  const body = m[2];
  const working = /^([\p{L}][\p{L}'-]*)…\s*(?:\((.*)\))?\s*$/u.exec(body);
  if (working) {
    const parts = (working[2] || '').split(' · ').map(s => s.trim());
    const elapsed = parts[0] && ELAPSED.test(parts[0]) ? parts[0] : null;
    return { state: 'working', verb: working[1], elapsed, done_at: null, shells: null };
  }
  const done = /^([\p{L}][\p{L}'-]*) for (\S+(?: \d+[ms])*)(?: · (.*))?$/u.exec(body);
  if (done && ELAPSED.test(done[2])) {
    let doneAt = null;
    let shells = 0;
    for (const part of (done[3] || '').split(' · ')) {
      const p = part.trim();
      const at = /^done (.+)$/.exec(p);
      if (at) doneAt = at[1];
      const sh = /^(\d+) shells? still running/.exec(p);
      if (sh) shells = Number(sh[1]);
    }
    return { state: 'done', verb: done[1], elapsed: done[2], done_at: doneAt, shells };
  }
  if (m[1] === '·') return null; // a middle-dot bullet, not a spinner
  return { state: null, verb: null, elapsed: null, done_at: null, shells: null, text: body };
}

/**
 * plainLines: ANSI-stripped screen lines. stop: index of the composer's first
 * line (rows at/after it are not scanned for the status row), or null.
 * composerEnd: index of the composer's bottom rule, or null.
 */
export function parseLive(plainLines, { harness = null, agentStatus = 'unknown', stop = null, composerEnd = null, now = new Date() } = {}) {
  const lines = (plainLines || []).map(l => nbsp(l).replace(/\s+$/, ''));
  const end = stop == null ? lines.length : Math.min(stop, lines.length);
  const out = {
    state: baseState(agentStatus), verb: null, elapsed: null, done_at: null, shells: 0, recap: null, raw: null,
    now: now.toISOString(),
  };
  // Background shells from Claude Code's mode line ("⏵⏵ auto mode on · 1 shell").
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 15); i--) {
    if (!/^⏵⏵/.test(lines[i].trim())) continue;
    const sh = /· (\d+) shells?\b/.exec(lines[i]);
    if (sh) out.shells = Number(sh[1]);
    break;
  }
  let unparsed = null;
  if (harness === 'claude') {
    const lo = Math.max(0, end - 30);
    for (let i = end - 1; i >= lo; i--) {
      const t = lines[i].trim();
      if (/^※ /.test(t) && out.recap === null) {
        const parts = [t.replace(/^※\s*(?:recap:\s*)?/, '')];
        for (let k = i + 1; k < end && /^ {2}\S/.test(lines[k]) && !isNoise(lines[k]); k++) parts.push(lines[k].trim());
        out.recap = parts.join(' ').replace(/\s+/g, ' ').trim() || null;
        continue;
      }
      const row = parseStatusRow(t);
      if (!row) continue;
      if (row.state) {
        if (out.state !== 'blocked') out.state = row.state;
        out.verb = row.verb;
        out.elapsed = row.elapsed;
        out.done_at = row.done_at;
        if (row.shells) out.shells = Math.max(out.shells, row.shells);
      } else {
        unparsed = row.text;
      }
      break;
    }
  } else if (harness === 'agy') {
    // Background task count from the footer ("Gemini 4 Neon · high · 1 task(s) · /tasks") and task rows below the composer.
    let footerTasks = 0;
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 10); i--) {
      if (!isAgyFooterLine(lines[i])) continue;
      const tm = AGY_FOOTER_TASKS.exec(lines[i]);
      if (tm) footerTasks = Math.max(footerTasks, Number(tm[1]));
      break;
    }
    const taskStart = composerEnd != null ? Math.min(composerEnd + 1, lines.length) : Math.max(0, lines.length - 20);
    const tasks = [];
    for (let i = taskStart; i < lines.length; i++) {
      const t = lines[i].trim();
      const m = AGY_TASK_ROW.exec(t);
      if (!m) continue;
      const status = (m[4] || (m[1] === '✓' ? 'done' : m[1] === '✗' || m[1] === '×' ? 'failed' : 'running')).toLowerCase();
      tasks.push({ label: m[3].trim(), started_at: m[2], status });
    }
    const activeTasks = tasks.filter(t => ACTIVE_TASK_STATUSES.has(t.status)).length;
    out.shells = Math.max(out.shells, footerTasks, activeTasks);
    if (tasks.length) out.tasks = tasks;

    const lo = Math.max(0, end - 25);
    for (let i = end - 1; i >= lo; i--) {
      const t = lines[i].trim();
      const m = /^[\u2801-\u28ff]\s+(.+?)(?:\s+((?:\d+h ?)?(?:\d+m ?)?\d+(?:\.\d+)?s))?$/.exec(t);
      if (!m) continue;
      if (out.state !== 'blocked') out.state = 'working';
      out.verb = m[1].replace(/\.{3}$|…$/, '').trim() || null;
      out.elapsed = m[2] || null;
      // Optional "● Running (<cmd>)" line immediately above the spinner.
      for (let p = i - 1; p >= Math.max(0, i - 2); p--) {
        const pt = lines[p].trim();
        if (!pt) continue;
        const rm = AGY_RUNNING_TOOL.exec(pt);
        if (rm) out.detail = rm[1].trim();
        break;
      }
      // Optional ⎿ checklist rows rendered directly beneath the spinner.
      const steps = [];
      for (let k = i + 1; k < end; k++) {
        const raw = lines[k];
        if (!raw.trim()) break;
        const sm = steps.length === 0
          ? /^\s*⎿\s+([✓✔●○☐✗×⊘-])\s+(.+)$/.exec(raw)
          : /^\s+(?:⎿\s+)?([✓✔●○☐✗×⊘-])\s+(.+)$/.exec(raw);
        if (!sm) break;
        steps.push({ status: AGY_STEP_ICON[sm[1]] || 'pending', title: sm[2].trim() });
      }
      if (steps.length) out.steps = steps;
      break;
    }
  }
  if (out.state === 'unknown') {
    if (unparsed) out.raw = unparsed.slice(0, 140);
    else {
      for (let i = end - 1; i >= Math.max(0, end - 60); i--) {
        if (isNoise(lines[i], harness)) continue;
        out.raw = lines[i].trim().replace(/\s+/g, ' ').slice(0, 140);
        break;
      }
    }
  }
  return out;
}

/**
 * Blocked pane → the dialog/menu text: skip the footer and trailing noise,
 * then take up to `max` lines upward until a box rule or 2+ blank lines.
 */
const NUMBERED_OPTION = /^\s*[❯›>]?\s*\d+[.)]\s+\S/;

export function dialogText(plainLines, { max = 60, harness = null } = {}) {
  const lines = (plainLines || []).map(l => nbsp(l).replace(/\s+$/, ''));
  let end = lines.length;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 15); i--) if (isFooterRow(lines[i], harness)) end = i;
  while (end > 0) {
    const l = lines[end - 1];
    const t = l.trim();
    if (!t || isRuleLine(l) || isFooterRow(l, harness) || /^\s{20,}\S/.test(l)) { end--; continue; }
    break;
  }
  const taken = [];
  let blanks = 0;
  let crossed = false;
  for (let i = end - 1; i >= 0 && taken.length < max; i--) {
    let l = lines[i];
    if (isRuleLine(l)) {
      // Claude's question dialog rules off its last option ("Chat about this"); keep going to reach the question.
      const first = taken.find(t => t.trim());
      const above = lines.slice(Math.max(0, i - 4), i).some(x => NUMBERED_OPTION.test(x));
      if (!crossed && first && NUMBERED_OPTION.test(first) && above) { crossed = true; continue; }
      break;
    }
    const box = /^\s*│(.*?)│?\s*$/.exec(l);
    if (box) l = box[1].replace(/\s+$/, '');
    if (!l.trim()) {
      blanks++;
      if (blanks >= 2) break;
      taken.unshift('');
      continue;
    }
    blanks = 0;
    taken.unshift(l);
  }
  while (taken.length && !taken[0].trim()) taken.shift();
  while (taken.length && !taken[taken.length - 1].trim()) taken.pop();
  if (!taken.length) return null;
  const indent = Math.min(...taken.filter(l => l.trim()).map(l => l.match(/^ */)[0].length));
  return taken.map(l => l.slice(indent)).join('\n') || null;
}

const VISIBLE_DIALOG_FOOTER = /(Enter to select\s*·.*(?:to navigate|Esc to cancel)|tab (?:to add|or esc to clear) notes\s*\|\s*enter to submit|↑\/↓\s*Navigate\s*·.*(?:enter\s+Select|space\s+Toggle|enter\s+Submit)|enter\s+Submit\s*·\s*esc\s+Back)/i;

/**
 * True when an interactive question dialog footer is visibly open at the very
 * bottom of the screen (below any composer), even if herdr reported idle/done
 * (e.g. Antigravity multi-select Q2). Without a composer to bound the search, the
 * footer must end on the last content row, so agent output quoting one doesn't count.
 */
export function hasVisibleDialog(plainLines, composerEnd = null) {
  const lines = (plainLines || []).map(l => nbsp(l).replace(/\s+$/, ''));
  const bounded = typeof composerEnd === 'number';
  const floor = bounded ? composerEnd + 1 : 0;
  const rows = [];
  for (let i = lines.length - 1; i >= floor && rows.length < (bounded ? 6 : 2); i--) {
    const t = lines[i].trim();
    if (!t || isFooterRow(lines[i])) continue;
    rows.unshift(t);
  }
  if (bounded) return rows.some(t => VISIBLE_DIALOG_FOOTER.test(t));
  if (!rows.length) return false;
  const last = rows[rows.length - 1];
  if (VISIBLE_DIALOG_FOOTER.test(last)) return true;
  if (rows.length < 2) return false;
  // A footer wrapped onto two rows: the match has to run into the last one.
  const joined = `${rows[0]} ${last}`;
  const m = VISIBLE_DIALOG_FOOTER.exec(joined);
  return !!m && m.index + m[0].length > rows[0].length + 1;
}

const ANSI_STRIP = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const TAB_BAR_PLAIN = /^\s*(?:←\s*)?(?:[☐☒✔]\s*[^☐☒✔←→]+?\s*)+(?:→)?\s*$/;

/**
 * 0-based index of the highlighted tab in Claude Code's ANSI tab bar
 * ("←  ☐ Color  ☒ Toppings  ✔ Submit  →"), including the Submit tab when active.
 */
export function activeTabFromAnsi(ansiLines) {
  const list = Array.isArray(ansiLines) ? ansiLines : [];
  for (let i = list.length - 1; i >= Math.max(0, list.length - 60); i--) {
    const raw = String(list[i] ?? '');
    const plain = nbsp(raw.replace(ANSI_STRIP, '')).trim();
    if (!plain || !TAB_BAR_PLAIN.test(plain) || !/[☐☒]/.test(plain)) continue;
    let bg = false;
    let rev = false;
    let tabIndex = -1;
    for (let k = 0; k < raw.length; k++) {
      if (raw[k] === '\x1b') {
        const m = /^\x1b\[([0-?]*)[ -/]*([@-~])/.exec(raw.slice(k));
        if (m) {
          if (m[2] === 'm') {
            const params = m[1] === '' ? ['0'] : m[1].split(';');
            for (let j = 0; j < params.length; j++) {
              const p = Number(params[j]);
              if (p === 38 || p === 58) { j += Number(params[j + 1]) === 5 ? 2 : 4; continue; }
              if (p === 48) { bg = true; j += Number(params[j + 1]) === 5 ? 2 : 4; continue; }
              if (p === 0 || Number.isNaN(p)) { bg = false; rev = false; }
              else if (p === 7) rev = true;
              else if (p === 27) rev = false;
              else if (p === 49) bg = false;
              else if ((p >= 40 && p <= 47) || (p >= 100 && p <= 107)) bg = true;
            }
          }
          k += m[0].length - 1;
          continue;
        }
        const osc = /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/.exec(raw.slice(k));
        if (osc) { k += osc[0].length - 1; continue; }
        k += 1;
        continue;
      }
      const ch = raw[k];
      if (ch === '☐' || ch === '☒' || ch === '✔') {
        tabIndex++;
        if (bg || rev) return tabIndex;
      }
    }
    return null;
  }
  return null;
}

// Assistant text → ≤240 chars: first paragraph or last sentence, whichever is shorter.
export function assistantSnippet(text, max = 240) {
  const s = stripMarkdown(String(text || '')).trim();
  if (!s) return null;
  // Short openers ("Done.") borrow the next paragraph so the preview says something.
  const paras = s.split(/\n\s*\n/).map(p => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
  let para = '';
  for (const p of paras) { para = para ? `${para} ${p}` : p; if (para.length >= 40) break; }
  const flat = s.replace(/\s+/g, ' ').trim();
  const sentences = flat.split(/(?<=[.!?])\s+/).map(x => x.trim()).filter(x => /[\p{L}\p{N}]/u.test(x));
  const last = sentences[sentences.length - 1] || '';
  // A closing question is the ask; otherwise the opening paragraph reads best.
  const pick = (last.endsWith('?') && last.length <= max ? last : para) || flat;
  return pick.length > max ? `${pick.slice(0, max - 1)}…` : pick;
}

// Preview text: drop markdown emphasis, code ticks, headings and list markers.
export function stripMarkdown(text) {
  return String(text || '')
    .replace(/```[a-z]*\n?/g, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1$2')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
}

/**
 * Pair live screen background-task rows (ground truth, often truncated) with
 * still-running transcript tool calls (full summary + command) for display.
 */
export function mergeBackgroundTasks(liveTasks = [], runningTools = [], { allowToolFallback = true } = {}) {
  const active = (liveTasks || []).filter(t => t && ACTIVE_TASK_STATUSES.has(String(t.status || 'running').toLowerCase()));
  const tools = (runningTools || []).filter(t => t && typeof t === 'object');
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const used = new Set();
  if (active.length) {
    return active.map((task, idx) => {
      const needle = norm(task.label).replace(/(?:\.\.\.|…)+$/, '').trim();
      let hit = null;
      if (needle.length >= 8) {
        hit = tools.find((t, i) => !used.has(i) && norm(t.detail || t.summary || '').includes(needle)) ?? null;
      }
      if (!hit && active.length === 1 && tools.length === 1 && !used.has(0)) {
        const onlyDetail = norm(tools[0].detail || '');
        if (!onlyDetail || needle.length < 8) hit = tools[0];
      }
      const hitIdx = hit ? tools.indexOf(hit) : -1;
      if (hitIdx >= 0) used.add(hitIdx);
      const summary = norm(hit?.summary);
      const detail = String(hit?.detail || '').trim() || null;
      const title = summary && summary !== norm(hit?.name) ? summary : task.label;
      const command = detail && norm(detail) !== norm(title) ? detail : null;
      return {
        key: hit?.id || `task:${idx}:${task.started_at || ''}`,
        title,
        command,
        startedAt: task.started_at || null,
        status: String(task.status || 'running').toLowerCase(),
      };
    });
  }
  if (!allowToolFallback) return [];
  return tools.map((t, idx) => {
    const summary = norm(t.summary);
    const detail = String(t.detail || '').trim() || null;
    const title = summary || norm(t.name) || 'Background task';
    const command = detail && norm(detail) !== norm(title) ? detail : null;
    return {
      key: t.id || `tool:${idx}`,
      title,
      command,
      startedAt: null,
      status: 'running',
    };
  });
}
