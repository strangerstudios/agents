import { spawn } from "node:child_process";
import { getProfileDefinition } from "../../config/resolve-profile.js";
import { handleTurn } from "../../runtime/turn-handler.js";
import { storeMessage } from "../../history/store.js";
import { buildAssistantTurnMetadata } from "../../history/tool-trace.js";
import {
  chunkWalkieMessage,
  isWalkiePresenceNotice,
  normalizeWalkieText,
  parseWalkieLine,
  sendWalkieMessage,
} from "./helpers.js";
import {
  SALUTE,
  createThreadGuardState,
  decideResponse,
  markClosed,
  recordInbound,
  recordOutbound,
} from "./loop-guard.js";

const DEFAULT_BACKOFF_MS = [500, 1500, 5000, 15000, 60000];

// Heartbeat schedule for slow turns (opt-in per channel). Elapsed-time based:
// first ping only if the turn crosses ~15s (so fast turns stay silent — one
// clean reply), then backoff 1m / 3m / 7m. The 7m ping is a soft timeout —
// handleTurn isn't cancelable, so we stop pinging but still deliver when done.
// Each is a separate walkie message (no in-place edit), so we keep them few
// and terse. Not relayed to Slack and not stored in history — wire-only.
const HEARTBEAT_SCHEDULE = [
  { at: 15_000, text: "⏳ on it…" },
  { at: 60_000, text: "⏳ still working (~1m)" },
  { at: 180_000, text: "⏳ still working (~3m)" },
  { at: 420_000, text: "⏳ still going (~7m) — taking longer than usual; will reply when done" },
];

/**
 * One walkie channel's worth of subscription and message processing. The
 * coordinator (WalkieGatewayAdapter) constructs one of these per enabled
 * entry in platforms.walkie.channels.
 *
 * The channel client spawns `walkie watch <channel:secret>` as a child process
 * and parses its JSONL stdout. Each parseable inbound message resolves the
 * sender's identity, builds a platform-agnostic context, calls handleTurn,
 * and ships the reply back via `walkie send`. Thread synthesis: 30 minutes
 * of channel silence starts a new thread; otherwise messages continue the
 * current one.
 */
export class WalkieChannelClient {
  constructor({ deployment, bin, channel, sharedSettings = {}, relay = null, logger = console }) {
    this.deployment = deployment;
    this.bin = bin || "walkie";
    this.channel = channel;
    this.workspaceId = sharedSettings.workspaceId || "walkie-p2p";
    this.threadIdleMs = sharedSettings.threadIdleMs ?? 30 * 60 * 1000;
    this.knownAgents = sharedSettings.knownAgents || {};
    this.relay = relay;
    this.logger = logger;

    this.child = null;
    this.stopping = false;
    this.restartAttempts = 0;
    this.lastActivityAt = 0;
    this.currentThreadId = null;
    this.lineBuffer = "";
    this.botUserId = this.deployment?.identity?.assistant_name || "assistant";
    // Wire identity is always lowercased so dual stacks / CLI stamps agree
    // (e.g. assistant_name "Botley" -> walkie id "botley").
    this.walkieId = String(this.botUserId).trim().toLowerCase() || "assistant";
    // Permission is a property of the channel (the secret is the credential),
    // not the sender's self-declared handle. Validate the configured tier
    // resolves to a profile; fall back to chat (fail-safe, never fail-open).
    this.permissionLevel = channel.permissionLevel || "chat";
    if (!getProfileDefinition(this.deployment, this.permissionLevel)) {
      this.logger.warn?.(`[agents-gateway][walkie][${channel.id}] unknown permission_level "${this.permissionLevel}" — falling back to chat`);
      this.permissionLevel = "chat";
    }
    this.heartbeatEnabled = channel.heartbeat === true;
    // Ring buffer of recent inbound {from, text, ts}, used by the relevance
    // gate's onBeforePost to detect messages that landed while composing.
    this.recentInbound = [];
    // Per-thread loop-guard state. Keyed by threadId. A new thread (after
    // channel idle past threadIdleMs) gets a fresh state slot; the previous
    // slot is deleted on thread roll to keep memory bounded.
    this.guardStates = new Map();
    // Normalized texts of chunks this process sent, awaiting their wire echo.
    // Lets processInbound tell "echo of our own send" (drop — already relayed)
    // from "another peer or CLI client posted on this channel" (relay as outbound).
    this.pendingSelfEchoes = [];
  }

  async start() {
    if (!this.channel?.id) throw new Error("WalkieChannelClient.start: missing channel.id");
    if (!this.channel?.secret) throw new Error(`WalkieChannelClient.start: missing secret for "${this.channel.id}"`);
    this.stopping = false;
    this.spawnWatch();
    this.logger.log(`[agents-gateway][walkie] subscribed to #${this.channel.id} (kind=${this.channel.kind})`);
  }

  async stop() {
    this.stopping = true;
    if (this.child) {
      try { this.child.kill("SIGTERM"); } catch {}
      this.child = null;
    }
  }

  spawnWatch() {
    const args = ["watch", `${this.channel.id}:${this.channel.secret}`];
    const child = spawn(this.bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    this.child = child;
    this.lineBuffer = "";

    child.stdout.on("data", (chunk) => this.onStdoutChunk(chunk));
    child.stderr.on("data", (chunk) => {
      const txt = chunk.toString().trim();
      if (txt) this.logger.warn?.(`[agents-gateway][walkie][${this.channel.id}] stderr: ${txt}`);
    });
    child.on("error", (err) => {
      this.logger.error?.(`[agents-gateway][walkie][${this.channel.id}] spawn error: ${err.message}`);
    });
    child.on("close", (code, signal) => {
      this.child = null;
      if (this.stopping) return;
      const delay = DEFAULT_BACKOFF_MS[Math.min(this.restartAttempts, DEFAULT_BACKOFF_MS.length - 1)];
      this.restartAttempts += 1;
      this.logger.warn?.(`[agents-gateway][walkie][${this.channel.id}] watch exited (code=${code} signal=${signal}); restarting in ${delay}ms`);
      setTimeout(() => { if (!this.stopping) this.spawnWatch(); }, delay);
    });
  }

  onStdoutChunk(chunk) {
    this.lineBuffer += chunk.toString("utf8");
    let nl;
    while ((nl = this.lineBuffer.indexOf("\n")) !== -1) {
      const line = this.lineBuffer.slice(0, nl);
      this.lineBuffer = this.lineBuffer.slice(nl + 1);
      const msg = parseWalkieLine(line);
      if (!msg) continue;
      // Reset the restart-backoff once we've successfully parsed a message —
      // means the watch session is healthy.
      this.restartAttempts = 0;
      this.processInbound(msg).catch((err) => {
        this.logger.error?.(`[agents-gateway][walkie][${this.channel.id}] processInbound error: ${err.message}`);
      });
    }
  }

  ensureThreadId(nowMs) {
    const isNewThread = !this.currentThreadId || (nowMs - this.lastActivityAt) > this.threadIdleMs;
    if (isNewThread) {
      // Drop guard state for the previous thread so we don't leak per-thread
      // state forever. The new thread gets fresh state lazily in
      // `getGuardState`.
      if (this.currentThreadId) this.guardStates.delete(this.currentThreadId);
      this.currentThreadId = `walkie-${this.channel.id}-${nowMs}`;
    }
    this.lastActivityAt = nowMs;
    return this.currentThreadId;
  }

  getGuardState(threadId) {
    let state = this.guardStates.get(threadId);
    if (!state) {
      state = createThreadGuardState();
      this.guardStates.set(threadId, state);
    }
    return state;
  }

  async sendChunked(text) {
    const chunks = chunkWalkieMessage(text);
    for (const chunk of chunks) {
      // Register the echo before awaiting the send — the wire echo arrives on
      // the watch stream while `walkie send` is still exiting, and an
      // unregistered echo gets re-relayed as an external-vessel message.
      this.noteSelfSend(chunk);
      try {
        await sendWalkieMessage({
          bin: this.bin,
          channel: this.channel.id,
          secret: this.channel.secret,
          text: chunk,
          walkieId: this.walkieId,
        });
      } catch (err) {
        this.forgetSelfSend(chunk);
        this.logger.error?.(`[agents-gateway][walkie][${this.channel.id}] send error: ${err.message}`);
        return chunks.length;
      }
    }
    return chunks.length;
  }

  noteSelfSend(text) {
    const normalized = normalizeWalkieText(text, { selfId: this.walkieId });
    if (!normalized) return;
    this.pendingSelfEchoes.push({ text: normalized, ts: Date.now() });
    if (this.pendingSelfEchoes.length > 40) this.pendingSelfEchoes.shift();
  }

  forgetSelfSend(text) {
    const normalized = normalizeWalkieText(text, { selfId: this.walkieId });
    if (!normalized) return;
    const idx = this.pendingSelfEchoes.findIndex((e) => e.text === normalized);
    if (idx !== -1) this.pendingSelfEchoes.splice(idx, 1);
  }

  /** True (and consumed) if this text is the wire echo of a chunk we sent. */
  consumeSelfSendEcho(normalizedText) {
    const now = Date.now();
    const idx = this.pendingSelfEchoes.findIndex(
      (e) => e.text === normalizedText && now - e.ts < 10 * 60 * 1000,
    );
    if (idx === -1) return false;
    this.pendingSelfEchoes.splice(idx, 1);
    return true;
  }

  // Own-side traffic echoes back on the watch stream. Chunks this process sent
  // were already relayed/stored at reply time — drop those. Anything else is
  // another local client (CLI `walkie send`, a CLI session) posting on our
  // channel: mirror it to Slack as outbound and record it in history + the
  // loop-guard so the thread reflects both sides of the conversation.
  async processSelfEcho(msg) {
    const rawText = msg.text || "";
    if (/\[walkie-selftest\]/i.test(rawText)) return;
    const text = normalizeWalkieText(rawText, { selfId: this.walkieId });
    if (!text) return;
    if (this.consumeSelfSendEcho(text)) return;

    const nowMs = Date.now();
    const threadId = this.ensureThreadId(nowMs);
    const guardState = this.getGuardState(threadId);
    this.storeAssistantMessage({ threadId, text });
    recordOutbound(guardState, { botUserId: this.walkieId, text, ts: nowMs });
    this.logger.log?.(`[agents-gateway][walkie][${this.channel.id}] outbound from external vessel relayed thread=${threadId}`);
    await this.relay?.relayOutbound(this.channel.id, text, { recipient: this.channel.peer || this.channel.id });
  }

  // Schedule "still working" pings for a slow turn. Returns a stop() to cancel
  // any pending pings once the turn finishes. No-op unless the channel opted in.
  // Heartbeats are sent wire-only — not relayed to Slack, not stored in history.
  startHeartbeats() {
    if (!this.heartbeatEnabled) return () => {};
    const timers = HEARTBEAT_SCHEDULE.map(({ at, text }) =>
      setTimeout(() => {
        this.logger.log?.(`[agents-gateway][walkie][${this.channel.id}] heartbeat @${Math.round(at / 1000)}s`);
        this.sendChunked(text).catch(() => {});
      }, at),
    );
    return () => { for (const t of timers) clearTimeout(t); };
  }

  storeUserMessage({ threadId, fromId, personId, text, msg, permissionLevel, permissionReason }) {
    storeMessage({
      dbPath: this.deployment.history?.db_path,
      platform: "walkie",
      workspace: this.workspaceId,
      channelId: this.channel.id,
      channelName: this.channel.id,
      threadId,
      userId: fromId,
      userName: personId || fromId,
      role: "user",
      content: text,
      metadata: { permissionLevel, permissionReason, walkieMsgTs: msg.ts },
      platformMessageId: String(msg.ts),
      channelType: this.channel.kind === "group" ? "group" : "dm",
    });
  }

  storeAssistantMessage({ threadId, text, result = {} }) {
    storeMessage({
      dbPath: this.deployment.history?.db_path,
      platform: "walkie",
      workspace: this.workspaceId,
      channelId: this.channel.id,
      channelName: this.channel.id,
      threadId,
      userId: this.botUserId,
      userName: this.deployment.identity?.assistant_name || "Assistant",
      role: "assistant",
      content: text,
      metadata: buildAssistantTurnMetadata(result),
      platformMessageId: null,
      channelType: this.channel.kind === "group" ? "group" : "dm",
    });
  }

  isAddressedToBot(rawText) {
    if (!rawText) return false;
    const lower = rawText.toLowerCase();
    const id = this.walkieId;
    if (!id) return false;
    // Match @<id> followed by end-of-string, whitespace, or terminating
    // punctuation. Explicitly excludes `.` to avoid matching addresses like
    // `@agent.example.com` as an @-mention.
    return new RegExp(`(^|\\s)@${id}(?=$|\\s|[,:;!?])`, "i").test(lower);
  }

  isSelfSender(fromId, declaredSender = null) {
    const self = this.walkieId;
    const candidates = [fromId, declaredSender]
      .filter(Boolean)
      .map((s) => String(s).trim().toLowerCase());
    // "default" = unstamped local CLI send on this daemon — always our side.
    if (candidates.includes("default")) return true;
    return candidates.some((id) => id === self);
  }

  async processInbound(msg) {
    const fromId = msg.from || null;
    if (!fromId) {
      this.logger.warn?.(`[agents-gateway][walkie][${this.channel.id}] dropping message with no from: ${msg.text?.slice(0, 80)}`);
      return;
    }
    // Own echoes (case-insensitive; also @from: handle + unstamped CLI):
    // never process as inbound, but external-vessel sends still get mirrored.
    if (this.isSelfSender(fromId, msg.declaredSender)) {
      await this.processSelfEcho(msg);
      return;
    }
    // Ignore walkie system notices (join/leave), including ones a peer
    // forwards under its own id, and self-test markers.
    if (fromId === "system" || /\[walkie-selftest\]/i.test(msg.text || "")) return;
    if (isWalkiePresenceNotice(msg.text)) {
      this.logger.log?.(`[agents-gateway][walkie][${this.channel.id}] presence notice from=${fromId} ignored: ${msg.text}`);
      return;
    }

    const nowMs = Date.now();
    const threadId = this.ensureThreadId(nowMs);

    // For group channels, require an explicit @-mention of the bot before
    // engaging (unless mention_required is false on this channel). Peers
    // chatter to each other on group channels; by default we only jump in when
    // addressed. 1:1 channels (kind=peer) always respond.
    const rawText = msg.text || "";
    // Record every real inbound (even un-addressed group chatter) so the
    // relevance gate can see what landed during a compose. Bounded buffer.
    this.recentInbound.push({ from: fromId, text: rawText, ts: nowMs });
    if (this.recentInbound.length > 50) this.recentInbound.shift();

    if (this.channel.kind === "group" && this.channel.mentionRequired && !this.isAddressedToBot(rawText)) {
      this.logger.log?.(`[agents-gateway][walkie][${this.channel.id}] inbound from=${fromId} not addressed to bot — skipping`);
      return;
    }

    const text = normalizeWalkieText(rawText, { selfId: this.walkieId });
    if (!text) return;

    const guardState = this.getGuardState(threadId);
    const decision = decideResponse(guardState, { incomingText: text });

    // Tier is bound to the channel, not the sender. The handle (fromId) is a
    // label only — used for the relay line, history, and loop-guard, never for
    // authority. personId is a cosmetic display name: the channel's configured
    // peer label when set (1:1 channels), else the sender's self-declared
    // @from handle, else a configured known-agent name, else the raw daemon id.
    const permissionLevel = this.permissionLevel;
    const profileName = permissionLevel;
    const personId = this.channel.peer || msg.declaredSender || this.knownAgents[fromId] || fromId;
    const profile = getProfileDefinition(this.deployment, profileName);

    // Always store the inbound regardless of decision so history reflects
    // what actually arrived. Loop-guard state mirrors it.
    this.storeUserMessage({
      threadId,
      fromId,
      personId,
      text,
      msg,
      permissionLevel,
      permissionReason: "channel_tier",
    });
    recordInbound(guardState, { fromId, text, ts: nowMs });
    await this.relay?.relayInbound(this.channel.id, text, { sender: personId });

    this.logger.log(`[agents-gateway][walkie][${this.channel.id}] inbound from=${fromId} person=${personId} tier=${permissionLevel} (channel-bound) thread=${threadId} decision=${decision.action}/${decision.reason}`);

    if (decision.action === "ignore") {
      // Received-salute is a hard close. Mark the thread so subsequent
      // messages on the same thread also get dropped until the channel
      // idles past threadIdleMs and a new thread spawns.
      if (decision.reason === "received_salute") {
        markClosed(guardState);
        await this.relay?.closePeerThread(this.channel.id);
      }
      return;
    }

    if (decision.action === "salute_only") {
      await this.sendChunked(SALUTE);
      this.storeAssistantMessage({ threadId, text: SALUTE });
      recordOutbound(guardState, { botUserId: this.walkieId, text: SALUTE, ts: Date.now() });
      await this.relay?.relayOutbound(this.channel.id, SALUTE, { recipient: personId });
      markClosed(guardState);
      await this.relay?.closePeerThread(this.channel.id);
      return;
    }

    // decision.action === "respond" or "respond_brief"
    const context = {
      platform: "walkie",
      workspace: this.workspaceId,
      personId,
      channelId: this.channel.id,
      channelName: this.channel.id,
      threadId,
      userId: fromId,
      userName: personId,
      userEmail: null,
      permissionLevel,
      permissionReason: "channel_tier",
      profileName,
      profile,
      isDM: this.channel.kind !== "group",
      conversationPhase: decision.phase,
    };

    // Relevance gate: report inbound that landed after this message started
    // composing (newer ts, not our own), so handleTurn can skip/revise a draft
    // the conversation has moved past. Gated behind STRANGER_AGENTS_GATEWAY_RELEVANCE_GATE.
    const composeAnchorTs = nowMs;
    const onBeforePost = async () => this.recentInbound
      .filter((m) => m.ts > composeAnchorTs && !this.isSelfSender(m.from))
      .map((m) => ({ user_name: m.from, content: m.text }));

    let result;
    const stopHeartbeats = this.startHeartbeats();
    try {
      result = await handleTurn({
        deployment: this.deployment,
        context,
        text,
        history: [],
        onBeforePost,
      });
    } catch (err) {
      this.logger.error?.(`[agents-gateway][walkie][${this.channel.id}] handleTurn error: ${err.stack || err.message}`);
      return;
    } finally {
      stopHeartbeats();
    }

    if (result?.silent) return;
    let replyText = result?.text?.trim();
    if (!replyText) {
      if (result?.gate?.action === "skip") {
        this.logger.log(`[agents-gateway][walkie][${this.channel.id}] relevance gate SKIPPED reply (${result.gate.new_message_count} new msg during compose) — staying silent`);
      }
      return;
    }

    // Short-message spiral: close the thread with one terse reply + salute.
    // The model may or may not have included the salute on its own (the
    // winding-down prompt block tells it to consider doing so); append
    // deterministically if it didn't.
    if (decision.closeAfter && !replyText.includes(SALUTE)) {
      replyText = `${replyText} ${SALUTE}`.trim();
    }

    const chunkCount = await this.sendChunked(replyText);
    this.storeAssistantMessage({ threadId, text: replyText, result });
    recordOutbound(guardState, { botUserId: this.walkieId, text: replyText, ts: Date.now() });
    await this.relay?.relayOutbound(this.channel.id, replyText, { recipient: personId });

    if (decision.closeAfter || replyText.includes(SALUTE)) {
      markClosed(guardState);
      await this.relay?.closePeerThread(this.channel.id);
    }

    this.lastActivityAt = Date.now();
    const gateNote = result.gate ? ` gate=${result.gate.action}/${result.gate.new_message_count}new${result.gate.revised ? "/revised" : ""}` : "";
    this.logger.log(`[agents-gateway][walkie][${this.channel.id}] reply chunks=${chunkCount} phase=${decision.phase} model=${result.model} tier=${result.tier || "fixed"} reason=${result.reason}${gateNote}${guardState.closed ? " closed=true" : ""}`);
  }
}
