import { generateText } from "ai";
import { getLanguageModel } from "../../providers/language-model.js";
import { AUTO_CLASSIFIER_MODEL_ID } from "../../providers/catalog.js";

const DEFAULT_CLASSIFIER_MODEL = AUTO_CLASSIFIER_MODEL_ID;
const CHEAP_GATE_KEYWORD = /\b(skills?|workflows?)\b/i;

// Slack's file-download stage may inline whole attached text files into the
// user message between fences like
//   --- Attached file: foo.md ---
//   <full file content>
//   --- End of foo.md ---
// That content is useful for chat replies but it drowns the intent prompt
// when the attachment is a 30 KB transcript. Strip those blocks here so the
// classifier sees only the user's prose plus the "Attached files saved on
// disk:" pointer footer.
const ATTACHED_FILE_BLOCK = /^---\s+Attached file:\s+.+?\s+---\s*\n[\s\S]*?\n---\s+End of\s+.+?\s+---\s*$/gm;

export function stripInlinedAttachments(text) {
  if (!text) return text;
  return String(text).replace(ATTACHED_FILE_BLOCK, "").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Cheap gate: keyword `skill|workflow` OR any skill's `gate_patterns` matches.
 * MUST run before the classifier — keeps cost flat in chatty channels.
 */
export function passesCheapGate(text, skills) {
  if (!text) return false;
  const trimmed = String(text).trim();
  if (trimmed.length < 5) return false;
  if (CHEAP_GATE_KEYWORD.test(trimmed)) return true;
  for (const skill of skills || []) {
    const patterns = skill.gate_patterns || [];
    for (const pat of patterns) {
      try {
        const re = new RegExp(pat, "i");
        if (re.test(trimmed)) return true;
      } catch {
        // Invalid regex in frontmatter — skip rather than crash.
      }
    }
  }
  return false;
}

export function buildClassifierPrompt(text, skills, recentContext) {
  const skillList = skills
    .map((s) => {
      const paramStr = s.params?.length ? `(${s.params.join(", ")})` : "";
      const desc = s.description ? `: ${s.description}` : "";
      const examples = s.examples?.length ? `\n  Examples: ${s.examples.join(" | ")}` : "";
      return `- ${s.name}${paramStr}${desc}${examples}`;
    })
    .join("\n");

  const recent = Array.isArray(recentContext) ? recentContext : [];
  const contextBlock = recent.length
    ? `\nRecent thread context (for disambiguating reference vs. request):\n${recent.map((m) => `[${m.user_name || m.role}] ${m.content}`).join("\n")}\n`
    : "";

  return `You detect whether a user message is requesting a specific skill to run RIGHT NOW.

Available skills:
${skillList}
${contextBlock}
Latest user message: "${text}"

If the user is clearly asking to run a skill right now, respond with JSON only:
{"skill": "skill-name", "params": {"PARAM": "value"}}

If no skill is intended, respond with exactly: null

Rules:
- A directive verb ("run", "use", "kick off", "execute", "do", "go", "start") plus a skill name plus subject material (URL, file, title, ticket id, PR number) IS a run request — match it. The user explicitly saying the word "skill" inside that directive is fine. "Run the X skill on <Y>" / "use the X skill for <Y>" / "kick off X on <Y>" all match.
- Respond null only when the user is asking ABOUT a skill (how it works, what it outputs, what params it takes) without giving an instruction, or asking a follow-up question in a thread where the same skill already ran.
- A specific question that merely CONTAINS a URL or id is NOT a run request. Match only when the user's ask IS what the skill produces ("summarize this ticket" → ticket-summary). If they ask a pointed question about the subject ("what gateway is this site on? <ticket url>", "when did they first reply? <url>", "does this ticket mention X?"), the chat assistant should answer it directly with its own tools — respond null.
- A multi-part message that also gives other instructions, feedback, or questions alongside a skill request is NOT a standalone skill invocation — respond null so the chat assistant can handle every part of the message and invoke the skill itself.
- When in doubt and the message has both a clear verb directed at the assistant and a clear subject (URL / file / id), prefer matching over null — UNLESS the ask is a pointed question per the rule above; pointed questions prefer null.
- Skill name must exactly match one from the list above.
- Extract param values from the message (URLs, IDs, titles, file paths).
- Bare tokens are valid param values: short identifiers (tickers, slugs, usernames, domains) after "on"/"for"/"about" map to the skill's first declared param. In "run the stock-research skill on QQQ", QQQ is the TICKER.
- For GitHub URLs like github.com/org/repo/pull/123, extract URL as the full URL.
- If the user types KEY=value pairs (e.g. TITLE="..." or NAME=foo), map each KEY to the closest matching skill param from that skill's declared param list. TITLE → EPISODE_TITLE for skills that take EPISODE_TITLE, etc. Synonym mapping is fine; verbatim match isn't required.
- If the message contains a section like "Attached files saved on disk:" with absolute paths in backticks, extract that path into the matching file-path param (e.g. TRANSCRIPT_PATH for transcript files, FILE_PATH for generic file inputs). Prefer the saved-on-disk path over any inlined content for params.
- Param keys must be UPPERCASE.
- Omit params you cannot confidently extract from the message.

Example matches:
- "run the podcast show notes skill on this episode: https://docs.google.com/document/d/abc/edit TITLE=Episode Title" → {"skill": "podcast-show-notes", "params": {"EPISODE_TITLE": "Episode Title", "TRANSCRIPT_URL": "https://docs.google.com/document/d/abc/edit"}}
- "kick off pr-review on https://github.com/org/repo/pull/42" → {"skill": "pr-review", "params": {"URL": "https://github.com/org/repo/pull/42"}}
- "run the stock-research skill on QQQ" → {"skill": "stock-research", "params": {"TICKER": "QQQ"}}
Example non-match (discussion):
- "what params does the show-notes skill take?" → null
Example non-match (pointed question containing a URL):
- "what payment gateway is this site actually running? https://support.example.com/forums/topic/emails-failing/ want to rule out gateway emails vs wp emails" → null
- "does this PR touch the checkout flow? https://github.com/org/repo/pull/42" → null
Example non-match (multi-part reply):
- "Ignore the billing alert and archive those notices. Also kick off a background agent to research the v2 migration plan." → null`;
}

/**
 * Detect skill intent via Haiku.
 * Returns { skillName, params } or null. Always silent on failure.
 */
export async function detectSkillIntent({ text, skills, recentContext } = {}) {
  if (!text || !skills?.length) return null;
  const classifierText = stripInlinedAttachments(text);
  if (!classifierText || classifierText.trim().length < 5) return null;

  const prompt = buildClassifierPrompt(classifierText, skills, recentContext);

  let model;
  try {
    model = getLanguageModel(DEFAULT_CLASSIFIER_MODEL);
  } catch (err) {
    console.warn(`[skills] classifier unavailable (${DEFAULT_CLASSIFIER_MODEL}): ${err.message}`);
    return null;
  }

  let raw;
  let finishReason;
  try {
    const result = await generateText({
      model,
      prompt,
      temperature: 0,
      // Headroom for skills whose param values get long — Slack-saved
      // transcript paths plus a humanized title easily run >100 tokens of
      // output JSON. 100 truncated mid-string, the parse below failed
      // silently, and the gateway returned null on perfectly valid requests.
      maxOutputTokens: 512,
    });
    raw = result.text?.trim();
    finishReason = result.finishReason;
  } catch (err) {
    console.warn(`[skills] classifier call failed: ${err.message}`);
    return null;
  }

  if (!raw || raw === "null") return null;
  raw = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  if (!raw || raw === "null") return null;

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Don't log raw content (may contain user data). Log the shape so we
    // can tell truncation (finish=length) apart from real malformed JSON.
    console.warn(`[skills] classifier parse failed model=${DEFAULT_CLASSIFIER_MODEL} finish=${finishReason} raw_len=${raw.length}`);
    return null;
  }
  if (!parsed || (!parsed.skill && !parsed.workflow)) return null;
  const name = parsed.skill || parsed.workflow;
  const known = skills.find((s) => s.name === name);
  if (!known) return null;
  return { skillName: name, params: parsed.params || {} };
}
