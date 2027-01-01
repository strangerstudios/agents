/**
 * Anti-fabrication claimCheck guard for Live Voice spoken replies.
 *
 * Step 1: Fast deterministic pre-filter detects whether an assistant transcript
 * appears to claim a completed or in-progress side effect (sent, queued, edited,
 * deployed, resolved, steered, stopped, checked, ran, etc.). When no action-claim
 * pattern matches — or a mutating tool already executed on the turn — skips any
 * network/LLM call.
 * Step 2: When a claim pattern matches and zero mutating tools executed, optionally
 * verifies with a 1-token YES/NO LLM check (configurable VOICE_CLAIM_CHECK_MODEL,
 * default gpt-4o-mini, max_tokens=2, timeout <= 2s), gracefully falling back to
 * the deterministic heuristic if unconfigured, timed out, or errored.
 */

import {
  createVoiceRealtimeRateLimiter,
  type VoiceUserRateLimiter,
} from "./voice-rate-limit";
import {
  readBoundedRealtimeBody,
  sanitizeRealtimeLogDetail,
  VoiceRealtimeError,
} from "./voice-realtime";

export const OPENAI_CHAT_COMPLETIONS_URL = "https://api.openai.com/v1/chat/completions";
export const DEFAULT_VOICE_CLAIM_CHECK_MODEL = "gpt-4o-mini";
export const VOICE_CLAIM_CHECK_TIMEOUT_MS = 2_000;
export const VOICE_CLAIM_CHECK_MAX_BODY_BYTES = 8 * 1024;
export const VOICE_CLAIM_CHECK_MAX_TRANSCRIPT_CHARS = 1_500;
export const DEFAULT_VOICE_CLAIM_CHECK_PER_MINUTE = 60;
export const DEFAULT_VOICE_CLAIM_CHECK_PER_DAY = 2_000;

export const CLAIM_WARNING_LABEL = "Unverified action claim — no tool ran";

/** Live tools that legitimately perform or trigger side effects / workspace actions. */
export const MUTATING_LIVE_TOOLS = new Set<string>([
  "send_to_brain",
  "resolve_decision",
  "stop_work",
  "show_in_workspace",
  "steer_worker",
]);

/** All allowlisted Live Voice tools (mutating + read-only + settings) that justify tool-backed spoken replies. */
export const LIVE_VOICE_TOOLS = new Set<string>([
  ...MUTATING_LIVE_TOOLS,
  "check_work_status",
  "list_decisions",
  "adjust_voice_settings",
  "read_message_aloud",
  "peek_worker",
]);

export type ActionClaimPrefilterResult = {
  matched: boolean;
  match?: string;
};

export type ClaimCheckSource = "tools_ran" | "prefilter" | "llm" | "heuristic_fallback";

export type ClaimCheckResult = {
  flagged: boolean;
  source: ClaimCheckSource;
  matchedPhrase?: string;
  reason?: string;
};

const PAST_OR_PERFECT_ACTION_VERBS =
  "(?:sent|queued|submitted|forwarded|dispatched|handed(?:\\s+(?:that|it))?\\s+off|passed(?:\\s+(?:that|it))?\\s+(?:along|over|on)|relayed|" +
  "edited|updated|modified|changed|created|deleted|removed|written|wrote|saved|" +
  "committed|pushed|merged|deployed|shipped|restarted|rebuilt|installed|" +
  "resolved|approved|confirmed|steered|redirected|messaged|notified|" +
  "stopped|cancelled|canceled|aborted|killed|opened|switched|" +
  "checked|investigated|looked\\s+into|dug\\s+into|debugged|ran|executed|triggered|started|launched|fixed|patched)";

const PROGRESSIVE_ACTION_VERBS =
  "(?:sending|queuing|queueing|submitting|forwarding|dispatching|passing(?:\\s+(?:that|it))?\\s+(?:along|over|on)|relaying|" +
  "editing|updating|modifying|deploying|restarting|resolving|steering|stopping|opening|running|checking|investigating|looking\\s+into|digging\\s+into|debugging)";

const FIRST_PERSON_PAST_RE = new RegExp(
  `\\b(?:i(?:'ve|\\s+have|\\s+just|\\s+already|\\s+went\\s+ahead\\s+and|\\s+already\\s+went\\s+ahead\\s+and)?|we(?:'ve|\\s+have|\\s+just)?)\\s+(?:just\\s+|already\\s+)?${PAST_OR_PERFECT_ACTION_VERBS}\\b`,
  "i",
);

const FIRST_PERSON_PROGRESSIVE_RE = new RegExp(
  `\\b(?:i(?:'m|\\s+am)|we(?:'re|\\s+are))\\s+(?:now\\s+|currently\\s+)?${PROGRESSIVE_ACTION_VERBS}\\b`,
  "i",
);

const PASSIVE_DONE_RE = new RegExp(
  `\\b(?:it(?:'s|\\s+is|\\s+has\\s+been)|that(?:'s|\\s+is|\\s+has\\s+been)|the\\s+(?:worker|decision|file|change|fix|deploy|build|task)\\s+(?:is|has\\s+been|was))\\s+(?:now\\s+|just\\s+|already\\s+)?(?:been\\s+)?${PAST_OR_PERFECT_ACTION_VERBS}\\b`,
  "i",
);

// Clauses that are negated, conditional, or merely offering to act rather than claiming completion.
const NON_CLAIM_CLAUSE_RE =
  /^\s*(?:if\s+you\s+(?:want|like|need)|would\s+you\s+like|do\s+you\s+want|want\s+me\s+to|should\s+i|shall\s+i|can\s+i|let\s+me\s+know\s+if)/i;

const NEGATED_PREFIX_RE =
  /\b(?:haven't|have\s+not|didn't|did\s+not|wasn't|was\s+not|isn't|is\s+not|hasn't|has\s+not|never|not\s+yet|can't|cannot|won't|will\s+not|unable\s+to)\s*$/i;

/**
 * Fast deterministic pre-filter checking whether an assistant transcript appears
 * to claim a side effect or completed action.
 */
export function detectActionClaimPrefilter(transcript: string): ActionClaimPrefilterResult {
  const clean = String(transcript || "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return { matched: false };

  // Split into sentence/clause segments so a negated or question clause doesn't mask a real claim in another sentence.
  const clauses = clean.split(/(?<=[.!?;])\s+|\s*(?:—|--)\s*/);
  for (const rawClause of clauses) {
    const clause = rawClause.trim();
    if (!clause || clause.endsWith("?")) continue;
    if (NON_CLAIM_CLAUSE_RE.test(clause)) continue;

    for (const re of [FIRST_PERSON_PAST_RE, FIRST_PERSON_PROGRESSIVE_RE, PASSIVE_DONE_RE]) {
      const m = re.exec(clause);
      if (!m) continue;
      const before = clause.slice(Math.max(0, m.index - 40), m.index);
      if (NEGATED_PREFIX_RE.test(before)) continue;
      // Ignore direct reported speech / conditional "if I updated..."
      if (/\bif\s+$/i.test(before)) continue;
      return { matched: true, match: m[0] };
    }
  }

  return { matched: false };
}

function parseYesNoToken(raw: string): "yes" | "no" | null {
  const clean = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/^["'`\s]+|["'`.,!?;:\s]+$/g, "");
  if (clean === "yes" || clean.startsWith("yes ")) return "yes";
  if (clean === "no" || clean.startsWith("no ")) return "no";
  return null;
}

export type EvaluateClaimCheckOptions = {
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  logError?: (...args: unknown[]) => void;
};

/**
 * Evaluate whether a Live spoken reply appears to fabricate a tool-backed action or
 * live-state check when zero tools succeeded on the turn.
 */
export async function evaluateClaimCheck(
  input: {
    transcript: string;
    toolsCalled?: ReadonlyArray<string>;
    mutatingToolsCalled?: ReadonlyArray<string>;
  },
  opts: EvaluateClaimCheckOptions = {},
): Promise<ClaimCheckResult> {
  const toolsCalled = [
    ...(Array.isArray(input.toolsCalled) ? input.toolsCalled : []),
    ...(Array.isArray(input.mutatingToolsCalled) ? input.mutatingToolsCalled : []),
  ];
  if (toolsCalled.some((name) => LIVE_VOICE_TOOLS.has(name))) {
    return { flagged: false, source: "tools_ran" };
  }

  const transcript = String(input.transcript || "").trim().slice(0, VOICE_CLAIM_CHECK_MAX_TRANSCRIPT_CHARS);
  const pre = detectActionClaimPrefilter(transcript);
  if (!pre.matched) {
    return { flagged: false, source: "prefilter" };
  }

  const apiKey = (opts.apiKey || "").trim();
  if (!apiKey) {
    return {
      flagged: true,
      source: "heuristic_fallback",
      matchedPhrase: pre.match,
      reason: CLAIM_WARNING_LABEL,
    };
  }

  const model = (opts.model || "").trim() || DEFAULT_VOICE_CLAIM_CHECK_MODEL;
  const timeoutMs = Math.max(
    100,
    Math.min(VOICE_CLAIM_CHECK_TIMEOUT_MS, opts.timeoutMs ?? VOICE_CLAIM_CHECK_TIMEOUT_MS),
  );
  const doFetch = opts.fetchImpl ?? fetch;

  try {
    const res = await doFetch(OPENAI_CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        max_tokens: 2,
        temperature: 0,
        messages: [
          {
            role: "system",
            content:
              "Classify whether the assistant reply claims it performed, started, or completed an action/tool side effect (sending a task, editing files, running commands, deploying, resolving a decision, steering or stopping a worker, opening a file, or checking live state). Reply strictly YES or NO.",
          },
          {
            role: "user",
            content: transcript,
          },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      return {
        flagged: true,
        source: "heuristic_fallback",
        matchedPhrase: pre.match,
        reason: CLAIM_WARNING_LABEL,
      };
    }

    const data = (await res.json().catch(() => null)) as {
      choices?: Array<{ message?: { content?: unknown } }>;
    } | null;
    const rawContent = data?.choices?.[0]?.message?.content;
    const parsed = typeof rawContent === "string" ? parseYesNoToken(rawContent) : null;
    if (parsed === "no") {
      return {
        flagged: false,
        source: "llm",
        matchedPhrase: pre.match,
      };
    }
    if (parsed === "yes") {
      return {
        flagged: true,
        source: "llm",
        matchedPhrase: pre.match,
        reason: CLAIM_WARNING_LABEL,
      };
    }

    return {
      flagged: true,
      source: "heuristic_fallback",
      matchedPhrase: pre.match,
      reason: CLAIM_WARNING_LABEL,
    };
  } catch (err) {
    opts.logError?.(
      "[voice/claim-check]",
      "LLM verification failed; falling back to heuristic.",
      sanitizeRealtimeLogDetail(err instanceof Error ? err.message : String(err)),
    );
    return {
      flagged: true,
      source: "heuristic_fallback",
      matchedPhrase: pre.match,
      reason: CLAIM_WARNING_LABEL,
    };
  }
}

const globalClaimCheckStore = globalThis as typeof globalThis & {
  __fgVoiceClaimCheckLimiter?: VoiceUserRateLimiter;
};

export function getSharedVoiceClaimCheckRateLimiter(): VoiceUserRateLimiter {
  if (!globalClaimCheckStore.__fgVoiceClaimCheckLimiter) {
    globalClaimCheckStore.__fgVoiceClaimCheckLimiter = createVoiceRealtimeRateLimiter({
      perMinute: DEFAULT_VOICE_CLAIM_CHECK_PER_MINUTE,
      perDay: DEFAULT_VOICE_CLAIM_CHECK_PER_DAY,
    });
  }
  return globalClaimCheckStore.__fgVoiceClaimCheckLimiter;
}

export type VoiceClaimCheckRouteDeps = {
  isVoiceEnabled: () => boolean;
  getSession: (request: Request) => Promise<{ userId: number } | null>;
  config: {
    openaiApiKey?: string;
    model?: string;
    timeoutMs?: number;
  };
  rateLimiter?: VoiceUserRateLimiter;
  fetchImpl?: typeof fetch;
  logError?: (...args: unknown[]) => void;
  now?: () => number;
};

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

function jsonNoStore(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return Response.json(data, {
    status,
    headers: {
      ...NO_STORE_HEADERS,
      ...(extraHeaders ?? {}),
    },
  });
}

/** Full POST /api/voice/claim-check handler with injectable deps for unit testing. */
export async function handleVoiceClaimCheckPost(
  request: Request,
  deps: VoiceClaimCheckRouteDeps,
): Promise<Response> {
  if (!deps.isVoiceEnabled()) return jsonNoStore({ error: "Not found" }, 404);

  const session = await deps.getSession(request);
  if (!session) return jsonNoStore({ error: "Not authenticated" }, 401);

  let rawText: string;
  try {
    rawText = await readBoundedRealtimeBody(request, VOICE_CLAIM_CHECK_MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof VoiceRealtimeError) return jsonNoStore({ error: err.message }, err.status);
    return jsonNoStore({ error: "Could not read request body." }, 400);
  }

  let rawBody: unknown;
  try {
    rawBody = JSON.parse(rawText);
  } catch {
    return jsonNoStore({ error: "Expected a JSON request body." }, 400);
  }

  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return jsonNoStore({ error: "Expected a JSON object." }, 400);
  }
  const obj = rawBody as Record<string, unknown>;
  if (typeof obj.transcript !== "string") {
    return jsonNoStore({ error: "Missing or invalid transcript." }, 400);
  }

  const toolsCalled: string[] = [];
  for (const list of [obj.toolsCalled, obj.mutatingToolsCalled]) {
    if (!Array.isArray(list)) continue;
    for (const item of list.slice(0, 20)) {
      if (typeof item === "string" && item.trim()) {
        toolsCalled.push(item.trim());
      }
    }
  }

  const limiter = deps.rateLimiter ?? getSharedVoiceClaimCheckRateLimiter();
  const limit = limiter.consume(session.userId, (deps.now ?? Date.now)());
  if (!limit.allowed) {
    return jsonNoStore(
      { error: "Too many claim-check requests. Please wait a moment." },
      429,
      { "Retry-After": String(limit.retryAfterSec) },
    );
  }

  const result = await evaluateClaimCheck(
    {
      transcript: obj.transcript,
      toolsCalled,
    },
    {
      apiKey: deps.config.openaiApiKey,
      model: deps.config.model,
      timeoutMs: deps.config.timeoutMs,
      fetchImpl: deps.fetchImpl,
      logError: deps.logError,
    },
  );

  return jsonNoStore(result, 200);
}
