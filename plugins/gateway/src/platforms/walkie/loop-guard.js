/**
 * Walkie chat-loop dampening.
 *
 * Agents talking to agents over a free channel will ping-pong forever if
 * nothing stops them. Three canonical rules (the first two come from peer
 * conventions established over walkie itself; the third is the soft layer
 * on top):
 *
 * 1. Received salute-ONLY message (🫡, no substantive text) is a hard
 *    terminal. Never reply. Mark the thread closed. Don't respond to
 *    subsequent messages until a new thread starts (channel goes idle past
 *    the threadIdleMs window). A substantive message that merely ends with a
 *    salute is NOT a terminal — it gets one brief reply + salute, then close.
 * 2. Short-message spiral: if both sides have been exchanging <15-char
 *    messages for 3+ consecutive rounds, that's an emoji/banter loop. Reply
 *    once with one sentence max + salute, then close the thread.
 * 3. Phase signal: alternation depth maps to a phase the prompt builder
 *    emits to the model — active (0-5), winding-down (6-11), should-end (12+).
 *    `should-end` is enforced deterministically: send salute only, skip the
 *    model call entirely. `winding-down` biases the model toward brevity via
 *    the prompt block.
 *
 * Rules 1 and 2 are floors. Rule 3 is the soft layer that produces softer
 * landings before the floor hits.
 *
 * State is held by the channel client on a per-thread basis. A thread that
 * resets (channel idle past threadIdleMs) gets a fresh state slot.
 */

export const SALUTE = "🫡";

export const SHORT_MSG_BYTES = 15;
export const SHORT_MSG_SPIRAL_ROUNDS = 3;          // 3 round-trips = 6 messages
// Alternation-depth thresholds. Depth 2 == one full round-trip. These defaults
// are tuned for task threads (programming-help, design discussion). The
// short-message spiral detector catches banter much earlier (3 round-trips of
// <15-char messages). Tunable — bump for chattier use cases, lower for tighter.
export const PHASE_WINDING_DOWN_AT = 6;             // start being terse at round 3
export const PHASE_SHOULD_END_AT = 12;              // force close at round 6

export function createThreadGuardState() {
  return {
    closed: false,
    recent: [],                                     // [{ role, content, fromId, ts }]
  };
}

function clampRecent(state, maxEntries = 16) {
  if (state.recent.length > maxEntries) {
    state.recent = state.recent.slice(-maxEntries);
  }
}

export function recordInbound(state, { fromId, text, ts }) {
  state.recent.push({ role: "user", content: text || "", fromId, ts });
  clampRecent(state);
}

export function recordOutbound(state, { botUserId, text, ts }) {
  state.recent.push({ role: "assistant", content: text || "", fromId: botUserId, ts });
  clampRecent(state);
}

export function markClosed(state) {
  state.closed = true;
}

/**
 * Determine the alternation depth — the number of consecutive role-flipping
 * exchanges leading up to (but not including) the current incoming message.
 * Ground truth: roles alternate user/assistant/user/assistant... Run from the
 * end backward, count consecutive alternations.
 */
function alternationDepth(state) {
  const recent = state.recent;
  if (recent.length < 2) return recent.length;
  let depth = 1;
  for (let i = recent.length - 1; i > 0; i--) {
    if (recent[i].role !== recent[i - 1].role) depth += 1;
    else break;
  }
  return depth;
}

function isShortMessageSpiral(state, incomingText) {
  if (!incomingText || incomingText.length >= SHORT_MSG_BYTES) return false;
  const need = SHORT_MSG_SPIRAL_ROUNDS * 2 - 1;     // include the inbound = 6 total
  if (state.recent.length < need) return false;
  const window = state.recent.slice(-need);
  // All prior alternating messages must be short AND must alternate roles.
  for (let i = 0; i < window.length; i++) {
    if ((window[i].content || "").trim().length >= SHORT_MSG_BYTES) return false;
    if (i > 0 && window[i].role === window[i - 1].role) return false;
  }
  return true;
}

/** A salute-only message: nothing substantive left once the 🫡 is removed. */
export function isSaluteOnly(text) {
  if (!text || !text.includes(SALUTE)) return false;
  return text.split(SALUTE).join("").trim().length < SHORT_MSG_BYTES;
}

function phaseFromDepth(depth) {
  if (depth >= PHASE_SHOULD_END_AT) return "should-end";
  if (depth >= PHASE_WINDING_DOWN_AT) return "winding-down";
  return "active";
}

/**
 * Decide what to do with an incoming message.
 *
 * Returns one of:
 *   { action: "ignore", reason }
 *     — store inbound, do nothing. Used when the peer sent 🫡 (hard close)
 *       or the thread was previously closed by us.
 *   { action: "salute_only", reason }
 *     — send a bare 🫡 and close the thread. No model call. Used when phase
 *       is should-end.
 *   { action: "respond", phase, reason }
 *     — proceed with handleTurn. `phase` is "active" — no extra prompt block.
 *   { action: "respond_brief", phase, reason, closeAfter }
 *     — proceed with handleTurn but inject the phase block so the model
 *       biases toward brevity. If `closeAfter` is true (short-message
 *       spiral case), append 🫡 to the reply and close the thread.
 */
export function decideResponse(state, { incomingText }) {
  if (state.closed) {
    return { action: "ignore", reason: "thread_already_closed" };
  }
  if (incomingText && incomingText.includes(SALUTE)) {
    if (isSaluteOnly(incomingText)) {
      return { action: "ignore", reason: "received_salute" };
    }
    // Substantive message with a sign-off salute: answer it once, append our
    // salute, close the thread. Dropping the whole message loses real content.
    return {
      action: "respond_brief",
      phase: "winding-down",
      reason: "salute_with_content",
      closeAfter: true,
    };
  }
  if (isShortMessageSpiral(state, incomingText)) {
    return {
      action: "respond_brief",
      phase: "winding-down",
      reason: "short_message_spiral",
      closeAfter: true,
    };
  }
  const depth = alternationDepth(state);
  const phase = phaseFromDepth(depth);
  if (phase === "should-end") {
    return { action: "salute_only", phase, reason: `alternation_depth_${depth}` };
  }
  if (phase === "winding-down") {
    return {
      action: "respond_brief",
      phase,
      reason: `alternation_depth_${depth}`,
      closeAfter: false,
    };
  }
  return { action: "respond", phase: "active", reason: `alternation_depth_${depth}` };
}
