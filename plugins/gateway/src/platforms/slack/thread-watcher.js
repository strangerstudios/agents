import { handleTurn } from "../../runtime/turn-handler.js";
import { attachThreadImages, attachThreadTextFiles, resolveSlackChannelName } from "./helpers.js";
import { processSlackFiles } from "./file-download.js";
import { formatFilesBlock, buildFileFailureNote, FILE_SAVE_PERMISSION_LEVELS } from "../../runtime/file-intake.js";
import { BackoffSchedule, classifyErrorMessage, restartWatchWindow, watchElapsedMs } from "../../runtime/thread-utils.js";
import { shouldRespond } from "./response-decision.js";
import { isStaffAt, resolveAmbientConfig, slackTsMs } from "./ambient-replies.js";
import { isWatchdogReplyConsumed } from "../../runtime/skills/watchdog.js";
import { getActiveWatchedThreads, getOrCreateConversationSession, getWatchedThread, getWatchedThreadsCount, dropOldestWatchedThread, registerWatchedThread, stopWatchingThread, storeMessage, trackSessionActivity, updateWatchedThread } from "../../history/store.js";
import { buildAssistantTurnMetadata } from "../../history/tool-trace.js";
import { createProgressUpdater } from "./progress-updater.js";
import { appendSlackFooters, buildModelFooter, buildProgressLine, buildSlackBlocks, buildSlackFallbackText, buildToolsFooter, planSlackReply } from "./status-formatter.js";
import {
  createSlackBridgeIo,
  normalizeSlackBridgeEvent,
  postSessionBridgeError,
  resolveSessionBridgeIdentity,
} from "./session-bridge-seam.js";

const MAX_WATCHED_THREADS = 10;
const MIN_POLL_INTERVAL_MS = 15000;
const MAX_POLL_INTERVAL_MS = 30000;

const LISTEN_ONLY_PATTERNS = [
  /DEV TEAM STANDUPS/i,
  /POST HERE/i,
  /MARKETING STANDUPS/i,
];

export class SlackThreadWatcher {
  constructor({ deployment, slackClient, progressClient = null, botUserId, botToken, workspace, workspaceId = null, sessionBridge = null, rememberOwnPost = null, nativeStatus = null, logger = console, helpers, responseDecider = shouldRespond, turnHandler = handleTurn }) {
    this.turnHandler = turnHandler;
    this.deployment = deployment;
    this.nativeStatus = nativeStatus;
    this.rememberOwnPost = typeof rememberOwnPost === "function" ? rememberOwnPost : () => {};
    this.slackClient = slackClient;
    // Drops rate-limited calls instead of queueing them (see workspace-client.js).
    this.progressClient = progressClient || slackClient;
    this.botUserId = botUserId;
    this.botToken = botToken;
    this.workspace = workspace || deployment?.platforms?.slack?.workspace;
    this.workspaceId = workspaceId;
    this.sessionBridge = sessionBridge;
    this.logger = logger;
    this.helpers = helpers;
    this.responseDecider = responseDecider;
    this.schedule = new BackoffSchedule();
    this.isRunning = false;
    this.pollTimer = null;
  }

  start() {
    if (this.isRunning) return;
    this.isRunning = true;
    this.poll();
  }

  registerThread({ threadTs, channelId, workspace, botMessageTs }) {
    const dbPath = this.deployment.history?.db_path;
    if (getWatchedThreadsCount({ dbPath, workspace }) >= MAX_WATCHED_THREADS) {
      dropOldestWatchedThread({ dbPath, workspace });
    }

    registerWatchedThread({
      dbPath,
      threadTs,
      channelId,
      workspace,
      lastBotMessageTs: botMessageTs,
    });
  }

  async poll() {
    if (!this.isRunning) return;
    try {
      await this.checkAllThreads();
    } catch (error) {
      this.logger.error("[thread-watcher] Poll error:", error.message);
    }
    const nextPoll = Math.floor(Math.random() * (MAX_POLL_INTERVAL_MS - MIN_POLL_INTERVAL_MS) + MIN_POLL_INTERVAL_MS);
    this.pollTimer = setTimeout(() => this.poll(), nextPoll);
  }

  async checkAllThreads() {
    const dbPath = this.deployment.history?.db_path;
    const threads = getActiveWatchedThreads({ dbPath, workspace: this.workspace, limit: MAX_WATCHED_THREADS });
    const now = new Date();
    for (const thread of threads) {
      if (thread.next_check_at && new Date(thread.next_check_at) > now) continue;
      await this.checkThread(thread);
    }
  }

  async isStaffMessage(message, ambientConfig, workspace, peopleCache) {
    if (!message?.user || message.bot_id || message.user === this.botUserId) return false;
    let person = peopleCache.get(message.user);
    if (!person) {
      person = { userId: message.user };
      if (this.helpers?.lookupUser && this.helpers?.resolveUser && this.slackClient?.users?.info) {
        try {
          const user = await this.helpers.lookupUser(this.slackClient, message.user);
          const res = this.helpers.resolveUser(this.deployment, user, { workspace });
          person = {
            userId: message.user,
            email: user.email,
            profileName: res.profileName,
            permissionLevel: res.permissionLevel,
          };
        } catch {}
      }
      peopleCache.set(message.user, person);
    }
    const parsed = slackTsMs(message.ts);
    const atMs = Number.isFinite(parsed) ? parsed : Date.now();
    return isStaffAt(ambientConfig, person, atMs);
  }

  async checkThread(thread) {
    if (thread.status === "processing") return;
    let turnStarted = false;

    try {
      const repliesResult = await this.slackClient.conversations.replies({
        channel: thread.channel_id,
        ts: thread.thread_ts,
        limit: 30,
      });

      if (repliesResult.messages?.length > 0 && repliesResult.messages[0]?.ts !== thread.thread_ts) {
        try {
          const rootResult = await this.slackClient.conversations.replies({
            channel: thread.channel_id,
            ts: thread.thread_ts,
            limit: 1,
            inclusive: true,
          });
          if (rootResult.messages?.[0]) {
            repliesResult.messages = [rootResult.messages[0], ...repliesResult.messages];
          }
        } catch {}
      }

      if (this.sessionBridge) {
        const conversation = {
          platform: "slack",
          scope: "public_thread",
          workspaceId: this.workspaceId,
          channelId: thread.channel_id,
          threadId: thread.thread_ts,
        };
        const io = createSlackBridgeIo(this.slackClient, {
          channelId: thread.channel_id,
          threadTs: thread.thread_ts,
          botUserId: this.botUserId,
        });
        try {
          if (await this.sessionBridge.hasBinding(conversation)) {
            await this.sessionBridge.routeWatchedThread({
              conversation,
              fetchReplies: async ({ cursor, limit = 100 } = {}) => {
                const pageLimit = Number.isSafeInteger(limit)
                  ? Math.max(1, Math.min(limit, 200))
                  : 100;
                const page = await this.slackClient.conversations.replies({
                  channel: thread.channel_id,
                  ts: thread.thread_ts,
                  limit: pageLimit,
                  ...(cursor ? { cursor } : {}),
                });
                return {
                  messages: (page.messages || []).filter((message) => message.user && message.user !== this.botUserId && !message.bot_id && (!message.subtype || message.subtype === 'file_share')).map((message) => normalizeSlackBridgeEvent({ ...message, channel: thread.channel_id, thread_ts: thread.thread_ts }, {
                    workspaceId: this.workspaceId,
                    isDm: false,
                  })),
                  nextCursor: page.response_metadata?.next_cursor || null,
                };
              },
              resolveIdentity: (userId) => resolveSessionBridgeIdentity(
                this.deployment,
                this.workspace,
                userId,
              ),
              io,
              workspace: this.workspace,
            });
            // Bound to a live session: keep polling fast so replies relay promptly.
            this.scheduleNextCheck(thread, 0);
            return;
          }
        } catch {
          this.logger.error?.('[session-bridge] watched Slack ingress failed');
          await postSessionBridgeError(io);
          this.scheduleNextCheck(thread, watchElapsedMs(thread));
          return;
        }
      }

      if (!repliesResult.messages || repliesResult.messages.length <= 1) {
        this.scheduleNextCheck(thread, watchElapsedMs(thread));
        return;
      }

      const lastThreadMsg = repliesResult.messages[repliesResult.messages.length - 1];
      if (lastThreadMsg.user === this.botUserId) {
        this.scheduleNextCheck(thread, watchElapsedMs(thread));
        return;
      }

      let lastBotReplyTs = null;
      let lastBotReplyText = null;
      for (let i = repliesResult.messages.length - 1; i >= 0; i -= 1) {
        const msg = repliesResult.messages[i];
        if (msg.user === this.botUserId) {
          lastBotReplyTs = msg.ts;
          lastBotReplyText = msg.text || "";
          break;
        }
      }

      // Messages at or before the stored cursor were already decided (ignored or skipped).
      const seenThroughTs = Math.max(parseFloat(lastBotReplyTs || 0) || 0, parseFloat(thread.last_bot_message_ts || 0) || 0);
      const newMessages = repliesResult.messages.filter((msg) => {
        if (msg.user === this.botUserId || msg.bot_id) return false;
        if (isWatchdogReplyConsumed(msg.ts)) return false;
        if (seenThroughTs && parseFloat(msg.ts) <= seenThroughTs) return false;
        return true;
      });
      if (!newMessages.length) {
        this.scheduleNextCheck(thread, watchElapsedMs(thread));
        return;
      }

      const latestText = newMessages[newMessages.length - 1]?.text || "";
      if (this.botUserId && latestText.includes(`<@${this.botUserId}>`)) {
        const latestTs = repliesResult.messages[repliesResult.messages.length - 1].ts;
        const elapsedMs = watchElapsedMs(thread);
        this.scheduleNextCheck(thread, elapsedMs, latestTs);
        return;
      }

      const rootText = repliesResult.messages[0]?.text || "";
      const isListenOnly = LISTEN_ONLY_PATTERNS.some((p) => p.test(rootText));
      if (isListenOnly) {
        if (!latestText.includes(`<@${this.botUserId}>`)) {
          this.scheduleNextCheck(thread, watchElapsedMs(thread));
          return;
        }
      }

      const ws = thread.workspace || this.workspace;
      const ambientConfig = resolveAmbientConfig(this.deployment, ws);
      if (ambientConfig?.staffTakeover) {
        const peopleCache = new Map();
        if (!(await this.isStaffMessage(repliesResult.messages[0], ambientConfig, ws, peopleCache))) {
          for (const m of newMessages) {
            if (this.botUserId && String(m.text || "").includes(`<@${this.botUserId}>`)) continue;
            if (await this.isStaffMessage(m, ambientConfig, ws, peopleCache)) {
              this.logger.log?.(`[agents-gateway] watched stop (staff takeover) ws=${ws} thread=${thread.thread_ts} staff=${m.user}`);
              stopWatchingThread({ dbPath: this.deployment.history?.db_path, threadTs: thread.thread_ts, channelId: thread.channel_id });
              return;
            }
          }
        }
      }

      const decision = await this.responseDecider({
        newMessages,
        lastBotMessage: lastBotReplyText,
        threadMessages: repliesResult.messages,
        botId: this.botUserId,
        assistantName: this.deployment.identity?.assistant_name || "Assistant",
        ...(this.deployment.platforms?.slack?.thread_watch?.classifier_model
          ? { modelId: this.deployment.platforms.slack.thread_watch.classifier_model }
          : {}),
      });

      if (decision.action === "stop") {
        const stopMsg = newMessages[newMessages.length - 1];
        if (stopMsg?.ts) {
          try {
            await this.slackClient.reactions.add({ channel: thread.channel_id, timestamp: stopMsg.ts, name: "v" });
          } catch (err) {
            this.logger.warn?.(`[agents-gateway] peace-out reaction failed: ${err?.data?.error || err?.message || err}`);
          }
        }
        stopWatchingThread({ dbPath: this.deployment.history?.db_path, threadTs: thread.thread_ts, channelId: thread.channel_id });
        return;
      }
      if (!decision.respond) {
        const latestTs = repliesResult.messages[repliesResult.messages.length - 1].ts;
        this.logger.log?.(`[agents-gateway] watched ignore ws=${thread.workspace || this.workspace} thread=${thread.thread_ts} new=${newMessages.length} reason=${decision.reason || "unknown"}`);
        const elapsedMs = watchElapsedMs(thread);
        this.scheduleNextCheck(thread, elapsedMs, latestTs);
        return;
      }

      // The decision is a model call and takes seconds. If the thread moved on
      // meanwhile (a new human message, often an @mention that starts its own
      // turn through the mention handler, or a bot reply), starting a turn now
      // would answer a stale message in parallel with that turn. Re-check the
      // tail and let the next poll decide on the current thread instead.
      const decidedTs = repliesResult.messages[repliesResult.messages.length - 1].ts;
      if (await this.threadAdvancedSince(thread, decidedTs)) {
        this.scheduleNextCheck(thread, 0);
        return;
      }

      updateWatchedThread({
        dbPath: this.deployment.history?.db_path,
        threadTs: thread.thread_ts,
        channelId: thread.channel_id,
        updates: { status: "processing" },
      });
      turnStarted = true;

      const latestMsg = newMessages[newMessages.length - 1];
      let cleanText = await this.normalizeText(latestMsg.text || "");
      // Prose of the user's own message; attached-file text must not drive memory recall.
      const userText = cleanText;
      const user = await this.helpers.lookupUser(this.slackClient, latestMsg.user);
      const resolution = this.helpers.resolveUser(this.deployment, user, { workspace: thread.workspace });
      const profile = this.helpers.getProfile(this.deployment, resolution.profileName, resolution.permissionLevel);
      let images = [];
      if (Array.isArray(latestMsg.files) && latestMsg.files.length > 0) {
        try {
          const fileResult = await processSlackFiles({
            files: latestMsg.files,
            botToken: this.botToken,
            workspace: thread.workspace || this.workspace,
            threadTs: thread.thread_ts,
            saveAllowed: FILE_SAVE_PERMISSION_LEVELS.has(resolution.permissionLevel) || profile?.can_read_files === true,
            downscaleFactor: this.deployment.images?.downscale_factor,
          });
          images = fileResult.images || [];
          const block = formatFilesBlock(fileResult);
          if (block) cleanText = cleanText ? `${cleanText}\n\n${block}` : block;
          if (images.length > 0) {
            this.logger.log?.(`[agents-gateway] watched images ws=${thread.workspace || this.workspace} user=${user.name} attached=${images.length}`);
          }
          if (fileResult.savedFiles?.length) {
            this.logger.log?.(`[agents-gateway] watched files ws=${thread.workspace || this.workspace} user=${user.name} saved=${fileResult.savedFiles.length} (${fileResult.savedFiles.map((f) => f.path).join(", ")})`);
          }
          if (fileResult.notes?.length) {
            this.logger.log?.(`[agents-gateway] watched file notes ws=${thread.workspace || this.workspace} user=${user.name}: ${fileResult.notes.join(" | ")}`);
          }
        } catch (err) {
          this.logger.warn?.(`[agents-gateway] watched file processing failed: ${err.message}`);
          // Never let a processing failure look like no attachment at all.
          const failNote = buildFileFailureNote(latestMsg.files.length);
          cleanText = cleanText ? `${cleanText}\n\n${failNote}` : failNote;
        }
      }
      // An image with no caption would otherwise send an empty text block.
      if (!cleanText && images.length > 0) cleanText = "(image attached — see image input)";
      const history = await this.helpers.fetchThreadHistory(this.slackClient, { ...latestMsg, channel: thread.channel_id, thread_ts: thread.thread_ts }, this.botUserId, { botName: this.deployment.identity?.assistant_name });
      await attachThreadImages(history, {
        botToken: this.botToken,
        downscaleFactor: this.deployment.images?.downscale_factor,
      });
      const session = getOrCreateConversationSession({
        dbPath: this.deployment.history?.db_path,
        platform: "slack",
        workspace: thread.workspace || this.workspace,
        channelId: thread.channel_id,
        channelName: thread.channel_id,
        threadId: thread.thread_ts,
        userId: latestMsg.user,
        userName: user.name,
        isDM: false,
        metadata: { source: "slack-thread-watcher" },
      });
      this.helpers.storeSlackHistoryMessages?.({
        deployment: this.deployment,
        workspace: thread.workspace || this.workspace,
        event: { channel: thread.channel_id },
        history,
        threadId: thread.thread_ts,
        channelType: null,
        sessionId: session.id,
      });
      // After storing: the DB keeps message text only, not a budget-cut file slice.
      await attachThreadTextFiles(history, { botToken: this.botToken });

      const channelName = await resolveSlackChannelName(this.slackClient, thread.channel_id, { isDM: false });

      // Anchor for the relevance gate: the newest message in the thread at the
      // moment we start composing. onBeforePost diffs against this to find what
      // humans said while the model was drafting.
      const composeAnchorTs = repliesResult.messages[repliesResult.messages.length - 1].ts;

      const statusHandle = this.nativeStatus?.start({
        client: this.slackClient,
        channelId: thread.channel_id,
        threadTs: thread.thread_ts,
        isSynced: typeof this.sessionBridge?.hasBinding === "function"
          ? () => this.sessionBridge.hasBinding({ workspaceId: this.workspaceId, channelId: thread.channel_id, threadTs: thread.thread_ts })
          : null,
      }) || null;
      let placeholderTs = null;
      try {
        const placeholder = await this.slackClient.chat.postMessage({
          channel: thread.channel_id,
          text: ":thought_balloon: Thinking...",
          thread_ts: thread.thread_ts,
        });
        placeholderTs = placeholder.ts;
        this.rememberOwnPost(placeholderTs);
      } catch {}

      const context = {
        platform: "slack",
        workspace: thread.workspace,
        channelType: "channel",
        channelId: thread.channel_id,
        channelName,
        threadId: thread.thread_ts,
        isThread: true,
        ...(history.threadSyncFailed ? { threadSyncFailed: true } : {}),
        messageTs: latestMsg.ts,
        userId: latestMsg.user,
        userName: user.name,
        userEmail: user.email,
        timeZone: user.timeZone,
        permissionLevel: resolution.permissionLevel,
        permissionReason: resolution.reason,
        profileName: resolution.profileName,
        profile,
        isDM: false,
        sessionId: session.id,
        conversationKey: session.conversation_key,
      };

      try {
        const toolEvents = [];
        const progress = createProgressUpdater({
          send: (text) => this.progressClient.chat.update({
            channel: thread.channel_id,
            ts: placeholderTs,
            text,
          }),
        });
        const updateProgress = (toolEvent) => {
          toolEvents.push(toolEvent);
          if (placeholderTs) progress.update(buildProgressLine(toolEvents));
        };
        let result;
        try {
          result = await this.turnHandler({
            deployment: this.deployment,
            context,
            text: cleanText,
            userText,
            images,
            history,
            onToolEvent: updateProgress,
            slackClient: this.slackClient,
            // Relevance gate: re-fetch the thread and return any human messages
            // that arrived after we started composing. Empty array → gate no-ops.
            onBeforePost: async () => {
              try {
                const fresh = await this.slackClient.conversations.replies({
                  channel: thread.channel_id,
                  ts: thread.thread_ts,
                  limit: 30,
                });
                const late = (fresh.messages || [])
                  .filter((m) => !(m.user === this.botUserId || m.bot_id))
                  .filter((m) => parseFloat(m.ts) > parseFloat(composeAnchorTs));
                return await Promise.all(late.map(async (m) => ({ user_name: m.user, content: await this.normalizeText(m.text || "") })));
              } catch {
                return [];
              }
            },
          });
        } catch (err) {
          await progress.close();
          this.logger.error?.(`[agents-gateway] watched handleTurn failed ws=${thread.workspace || this.workspace} thread=${thread.thread_ts}: ${err.stack || err.message}`);
          const errorText = "I hit an internal error while building that reply, so no tools ran. The error is logged on the gateway.";
          if (placeholderTs) {
            await this.slackClient.chat.update({ channel: thread.channel_id, ts: placeholderTs, text: errorText }).catch(() => {});
          } else {
            await this.slackClient.chat.postMessage({ channel: thread.channel_id, thread_ts: thread.thread_ts, text: errorText }).catch(() => {});
          }
          updateWatchedThread({
            dbPath: this.deployment.history?.db_path,
            threadTs: thread.thread_ts,
            channelId: thread.channel_id,
            updates: { status: "active" },
          });
          this.scheduleNextCheck(thread, watchElapsedMs(thread), latestMsg.ts);
          return;
        }

        // The placeholder is about to become the reply (or be deleted): no
        // queued progress edit may land on top of it.
        await progress.close();

        // Gate decided a human already handled it / pile-on — drop the draft,
        // delete the placeholder, and advance past the new messages so the next
        // poll doesn't re-litigate the same batch.
        if (result.gate?.action === "skip") {
          if (placeholderTs) {
            await this.slackClient.chat.delete({ channel: thread.channel_id, ts: placeholderTs }).catch(() => {});
          }
          this.logger.log?.(`[agents-gateway] gate skipped reply ws=${thread.workspace || this.workspace} thread=${thread.thread_ts} new=${result.gate.new_message_count} reason=${result.gate.reason || "relevance"}`);
          const latestTs = repliesResult.messages[repliesResult.messages.length - 1].ts;
          updateWatchedThread({
            dbPath: this.deployment.history?.db_path,
            threadTs: thread.thread_ts,
            channelId: thread.channel_id,
            updates: { status: "active", lastBotMessageTs: latestTs },
          });
          const elapsedMs = watchElapsedMs(thread);
          this.scheduleNextCheck(thread, elapsedMs, latestTs);
          return;
        }

        // Silent result: the skill runner already posted its visible reply into
        // the thread directly. Drop the placeholder and keep watching.
        if (result.silent) {
          if (placeholderTs) {
            await this.slackClient.chat.delete({ channel: thread.channel_id, ts: placeholderTs }).catch(() => {});
          }
          updateWatchedThread({
            dbPath: this.deployment.history?.db_path,
            threadTs: thread.thread_ts,
            channelId: thread.channel_id,
            updates: { status: "active", lastBotMessageTs: latestMsg.ts, ...restartWatchWindow() },
          });
          this.scheduleNextCheck(thread, 0, latestMsg.ts);
          return;
        }
        this.logger.log?.(
          `[agents-gateway] watched reply ws=${thread.workspace || this.workspace} session=${session.id} model=${result.model} tier=${result.tier || "fixed"} reason=${result.reason}${result.cache ? ` cache_read=${result.cache.read} cache_create=${result.cache.create}` : ""}`,
        );

        const { cleanOutput: rawCleanOutput, uploadPaths } = this.helpers.extractUploads(result.text);
        let cleanOutput = this.helpers.slackifyMarkdown
          ? this.helpers.slackifyMarkdown(rawCleanOutput)
          : rawCleanOutput;
        if (result.gate?.revised) {
          cleanOutput = `_(new messages arrived while I was drafting — updated reply)_\n\n${cleanOutput}`;
        }
        const footerParts = [
          buildToolsFooter(result.toolsUsed),
          result.adminFooter || (result.showModelFooter === false ? "" : buildModelFooter(result)),
        ];
        const responseText = appendSlackFooters(
          cleanOutput,
          ...footerParts,
        );
        // One message per planned chunk; footers ride on the last one.
        const chunks = planSlackReply(cleanOutput);
        let firstReplyTs = null;
        for (const [index, chunk] of chunks.entries()) {
          const isLastChunk = index === chunks.length - 1;
          const blocks = isLastChunk ? buildSlackBlocks(chunk, ...footerParts) : buildSlackBlocks(chunk);
          const footers = isLastChunk ? footerParts : [];
          // With blocks, `text` is only the fallback and must stay under Slack's 4000-char cap.
          const text = blocks ? buildSlackFallbackText(chunk, ...footers) : appendSlackFooters(chunk, ...footers);
          const post = async () => {
            const posted = await this.slackClient.chat.postMessage({
              channel: thread.channel_id,
              thread_ts: thread.thread_ts,
              text,
              blocks,
            });
            this.rememberOwnPost(posted?.ts);
            return posted;
          };
          let posted;
          if (index === 0 && placeholderTs) {
            posted = await this.slackClient.chat.update({
              channel: thread.channel_id,
              ts: placeholderTs,
              text,
              blocks,
            }).catch(post);
          } else {
            posted = await post();
          }
          if (index === 0) firstReplyTs = posted?.ts || null;
        }

        if (uploadPaths.length > 0) {
          await this.helpers.uploadFilesToThread(this.slackClient, thread.channel_id, thread.thread_ts, [...new Set(uploadPaths)], {
            rememberOwnPost: this.rememberOwnPost,
            allowedRoots: this.deployment.uploads?.allowed_roots,
          });
        }

        storeMessage({
          dbPath: this.deployment.history?.db_path,
          sessionId: session.id,
          platform: "slack",
          workspace: thread.workspace,
          channelId: thread.channel_id,
          channelName,
          threadId: thread.thread_ts,
          userId: latestMsg.user,
          userName: user.name,
          role: "user",
          content: cleanText,
          metadata: { permissionLevel: resolution.permissionLevel, watchedThread: true },
          platformMessageId: latestMsg.ts,
          channelType: null,
        });
        storeMessage({
          dbPath: this.deployment.history?.db_path,
          sessionId: session.id,
          platform: "slack",
          workspace: thread.workspace,
          channelId: thread.channel_id,
          channelName,
          threadId: thread.thread_ts,
          userId: this.botUserId,
          userName: this.deployment.identity?.assistant_name || "Assistant",
          role: "assistant",
          content: responseText,
          metadata: buildAssistantTurnMetadata(result, {
            permissionLevel: resolution.permissionLevel,
            watchedThread: true,
          }),
          platformMessageId: firstReplyTs,
          channelType: null,
        });
        trackSessionActivity({
          dbPath: this.deployment.history?.db_path,
          sessionId: session.id,
          increment: 2,
        });

        updateWatchedThread({
          dbPath: this.deployment.history?.db_path,
          threadTs: thread.thread_ts,
          channelId: thread.channel_id,
          updates: {
            status: "active",
            lastBotMessageTs: latestMsg.ts,
            ...restartWatchWindow(),
          },
        });

        this.scheduleNextCheck(thread, 0, latestMsg.ts);
        setTimeout(async () => {
          const fresh = getWatchedThread({ dbPath: this.deployment.history?.db_path, threadTs: thread.thread_ts, channelId: thread.channel_id });
          if (fresh && fresh.status === "active") {
            await this.checkThread(fresh).catch(() => {});
          }
        }, 8000);
      } catch (error) {
        const errMsg = classifyErrorMessage(error);
        if (placeholderTs) {
          await this.slackClient.chat.update({
            channel: thread.channel_id,
            ts: placeholderTs,
            text: errMsg,
          }).catch(() => {});
        }
        updateWatchedThread({
          dbPath: this.deployment.history?.db_path,
          threadTs: thread.thread_ts,
          channelId: thread.channel_id,
          updates: {
            status: "active",
            lastBotMessageTs: latestMsg.ts,
          },
        });
      } finally {
        statusHandle?.clear();
      }
    } catch (error) {
      this.logger.error("[thread-watcher] Error checking thread:", error.message);
      // Post the failure so the thread gets a bot message and later polls don't retry the same turn.
      if (turnStarted) {
        await this.slackClient.chat.postMessage({ channel: thread.channel_id, thread_ts: thread.thread_ts, text: classifyErrorMessage(error) }).catch(() => {});
      }
      updateWatchedThread({
        dbPath: this.deployment.history?.db_path,
        threadTs: thread.thread_ts,
        channelId: thread.channel_id,
        updates: { status: "active" },
      });
      this.scheduleNextCheck(thread, watchElapsedMs(thread));
    }
  }

  // True when the thread has any message (human or bot) newer than sinceTs.
  // A failed re-check counts as moved: skipping one poll is cheaper than a
  // duplicate turn.
  async threadAdvancedSince(thread, sinceTs) {
    try {
      const fresh = await this.slackClient.conversations.replies({
        channel: thread.channel_id,
        ts: thread.thread_ts,
        oldest: sinceTs,
        inclusive: false,
        limit: 30,
      });
      return (fresh.messages || []).some(
        (message) => message.ts !== thread.thread_ts && parseFloat(message.ts) > parseFloat(sinceTs),
      );
    } catch (error) {
      this.logger.warn?.(`[thread-watcher] pre-turn re-check failed: ${error?.data?.error || error?.message || error}`);
      return true;
    }
  }

  async normalizeText(text) {
    if (this.helpers.normalizeSlackTextWithLookups) {
      return this.helpers.normalizeSlackTextWithLookups(this.slackClient, text, { botUserId: this.botUserId, botName: this.deployment.identity?.assistant_name });
    }
    return this.helpers.normalizeSlackText(text, { botUserId: this.botUserId, botName: this.deployment.identity?.assistant_name });
  }

  scheduleNextCheck(thread, elapsedMs, latestTs = null) {
    const intervalMs = this.schedule.getInterval(elapsedMs);
    if (!intervalMs) {
      stopWatchingThread({ dbPath: this.deployment.history?.db_path, threadTs: thread.thread_ts, channelId: thread.channel_id });
      return;
    }
    const randomized = Math.floor(Math.random() * (30000 - 15000) + 15000);
    const nextCheck = new Date(Date.now() + (intervalMs === 20000 ? randomized : intervalMs)).toISOString();
    updateWatchedThread({
      dbPath: this.deployment.history?.db_path,
      threadTs: thread.thread_ts,
      channelId: thread.channel_id,
      updates: {
        nextCheckAt: nextCheck,
        checkIntervalMs: intervalMs,
        lastCheckAt: new Date().toISOString(),
        ...(latestTs ? { lastBotMessageTs: latestTs } : {}),
      },
    });
  }
}
