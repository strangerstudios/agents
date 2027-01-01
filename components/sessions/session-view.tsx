"use client";

import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ComposerActions, useComposerDictation } from "../composer-actions";
import { VoiceOrbDock } from "../voice-orb-dock";
import type { ComposerVoice } from "@/lib/use-voice-mode";
import { extractSessionAssistantMessages, type VoiceAssistantMessage, type VoiceBlockedState } from "@/lib/voice";
import { Icons } from "../nav/icons";
import { AttachButton, RecordingBar } from "../attach-menu";
import { useFeatures } from "@/lib/features-client";
import type { ScreenRecorder } from "@/lib/use-screen-recorder";
import { MAX_SESSION_FILES, useSessionFiles, type SessionFile } from "@/lib/session-files";
import { MarkdownContent } from "../markdown-content";
import { DIALOG_ANSWER_MAX_CHARS, composerRoute, dialogShown, parseDialogOptions, type StructuredQuestion } from "@/lib/sessions/dialog";
import { COUNTER_FROM, MAX_SESSION_MESSAGE_CHARS, formatCount, tooLongText } from "@/lib/sessions/limits.js";
import { beginSend, discardUnsent, sendFailed, sendSucceeded } from "@/lib/unsent-messages";
import { afterFailedSend } from "@/lib/send-recovery";
import { UnsentMessages } from "./unsent-messages";
import { wrapUpReply } from "@/lib/sessions/wrap-up";
import { QuestionCard, type QuestionCardAction } from "./question-card";
import { GitHubLend } from "./github-lend";
import { ContextMeter, compactTokens, contextNearlyFull, type SessionContext } from "./context-meter";
import { batchInput, coalesceInput, keyToInput, type InputItem } from "@/lib/sessions/key-input";
import { loadDraft, loadDraftPastes, saveDraft, sessionDraftKey } from "@/lib/composer-drafts";
import { withDecisionReply } from "@/lib/decision-reply";
import { collapsePaste, expandPastes } from "@/lib/paste-chips";
import { createSingleFlight } from "@/lib/sessions/single-flight";
import { pickLiveLine } from "@/lib/sessions/live-line";
import { createTailRunner, filterWaitingPendingSends, hasSessionTranscriptStarted, mergeTranscriptTail, rebaseOnReset, type PendingSend } from "@/lib/sessions/pending-sends";
import { mergeBackgroundTasks } from "@/lib/sessions/live-status.js";
import type { LiveStep, LiveTask } from "@/lib/sessions/herdr.js";
import { shellsPreview } from "@/lib/inbox-state";
import { CollapsibleUserText } from "@/components/collapsible-user-text";
import { sentMessageKey } from "@/lib/user-message-collapse";
import { appMessageOf, foldedReminderReplies, type AppMessage } from "@/lib/sessions/app-messages";
import { isDismissalOnly } from "@/lib/orchestrator/unfiled-ask";
import { clearCachedPendingSends, fetchSessionInfo, fetchSessionTranscript, fetchSessionTranscriptBefore, forgetSession, getCachedPendingSends, getCachedSession, getSessionCacheGeneration, getSessionThreadGeneration, setCachedPendingSends, setCachedSession, subscribePendingSends } from "@/lib/session-cache";

type ToolInfo = { name?: string; summary?: string; detail?: string; status?: string; error?: string } | string | null;
type PaneLiveState = {
  verb?: string | null;
  elapsed?: string | null;
  detail?: string | null;
  shells?: number;
  tasks?: LiveTask[];
  steps?: LiveStep[];
};
type PaneState = {
  live?: PaneLiveState | null;
  dialog_text?: string | null;
  dialog_active_tab?: number | null;
  dialog_questions?: StructuredQuestion[] | null;
  context?: SessionContext | null;
};
/** The pane without its dialog fields: a cached or stale copy must not show a question card. */
function withoutDialog(p: PaneState | null | undefined): PaneState | null {
  return p ? { ...p, dialog_text: null, dialog_active_tab: null, dialog_questions: null } : null;
}
type Item = { id: string; role: "user" | "assistant" | "tool" | "system"; text: string; tool?: ToolInfo; ts?: string | null; from?: string | null };
type Transcript = { items: Item[]; before_cursor?: string | null; live_cursor?: string; reset?: boolean; reset_reason?: "file" | "rewrite" };
export type SessionInfo = { harness: string; model: string | null; cwd: string; closed_at: string | null; pending_prompt?: string | null };

export type SessionVoiceSnapshot = {
  threadId: string;
  assistantMessages: VoiceAssistantMessage[];
  tailRole: Item["role"] | null;
  loaded: boolean;
  closed: boolean;
  pending: boolean;
  working: boolean;
  blocked: VoiceBlockedState | null;
};

export type SessionVoiceActions = {
  threadId: string;
  submitVoiceMessage: (text: string) => Promise<void>;
  stopTurn: () => void;
};

export const HARNESS_LABEL: Record<string, string> = { claude: "Claude Code", codex: "Codex", pi: "pi", agy: "Antigravity", shell: "Shell" };

function tsValue(ts: string): number | null {
  const n = Date.parse(ts);
  return Number.isNaN(n) ? null : n;
}

// Milliseconds and whole seconds don't sort as strings ("." < "Z").
function tsBefore(a: string, b: string): boolean {
  const av = tsValue(a);
  const bv = tsValue(b);
  if (av != null && bv != null) return av < bv;
  return a < b;
}

function newestTs(items: Item[]): string | null {
  let max: string | null = null;
  for (const it of items) if (it.ts && (max === null || tsBefore(max, it.ts))) max = it.ts;
  return max;
}

function toolKey(it: Item): string {
  if (typeof it.tool === "string") return it.tool;
  return `${it.tool?.name ?? ""}\0${it.tool?.status ?? ""}\0${it.tool?.summary ?? ""}`;
}

function toolActivityChanged(prev: Item[], next: Item[]): boolean {
  const before = new Map<string, string>();
  for (const it of prev) if (it.role === "tool") before.set(it.id, toolKey(it));
  return next.some((it) => it.role === "tool" && before.get(it.id) !== toolKey(it));
}

function sameTranscript(a: Item[], b: Item[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].id !== b[i].id || a[i].role !== b[i].role || a[i].text !== b[i].text || toolKey(a[i]) !== toolKey(b[i])) return false;
  }
  return true;
}

function samePendingSends(a: ReadonlyArray<PendingSend>, b: ReadonlyArray<PendingSend>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].id !== b[i].id
      || a[i].text !== b[i].text
      || a[i].need !== b[i].need
      || a[i].after !== b[i].after
      || a[i].ahead !== b[i].ahead
      || a[i].sentAt !== b[i].sentAt
    ) return false;
  }
  return true;
}

function toolLabel(tool: ToolInfo): string {
  if (!tool) return "Tool";
  if (typeof tool === "string") return tool;
  return [tool.name, tool.summary].filter(Boolean).join(" ") || "Tool";
}

// A log that starts with /clear or /new (and its output) opens a fresh chat; that preamble is noise there.
const RESET_COMMAND = /^\/(clear|new|reset)\b/i;
/** How long Stop stays disabled waiting for the turn to end before it can be clicked again. */
const STOP_RETRY_MS = 6000;
/** Max time one transcript fetch can hold the in-flight slot before a retry aborts it. */
const TAIL_TIMEOUT_MS = 12_000;

function dropResetPreamble(items: Item[]): Item[] {
  if (items[0]?.role !== "user" || !RESET_COMMAND.test(items[0].text.trim())) return items;
  let i = 1;
  while (items[i]?.role === "system") i++;
  return items.slice(i);
}

/** Consecutive tool calls collapse into one expandable group, like the phone's transcript. */
function groupItems(items: Item[]): Array<Item | { group: Item[]; id: string }> {
  const out: Array<Item | { group: Item[]; id: string }> = [];
  for (const it of items) {
    const last = out[out.length - 1];
    if (it.role === "tool" && last && "group" in last) last.group.push(it);
    else if (it.role === "tool") out.push({ group: [it], id: `g-${it.id}` });
    else out.push(it);
  }
  return out;
}

/** A message the app sent into the chat (reminder, worker update, card ping): one line, full text on expand. */
function AppMessageRow({ message, text, reply }: { message: AppMessage; text: string; reply?: string }) {
  return (
    <details className="rounded-lg border px-3 py-1.5 text-xs" style={{ background: "var(--fg-tool-bg)", borderColor: "var(--fg-tool-border)", color: "var(--fg-tool-text)" }}>
      <summary className="cursor-pointer select-none">{message.label}</summary>
      <p className="mt-1.5 whitespace-pre-wrap break-words text-[11px] leading-relaxed">{text}</p>
      {reply && <p className="mt-1.5 whitespace-pre-wrap break-words border-t pt-1.5 text-[11px] leading-relaxed" style={{ borderColor: "var(--fg-tool-border)" }}><span className="opacity-70">Reply: </span>{reply}</p>}
    </details>
  );
}

/**
 * A harness session (Claude Code, Codex, pi, shell) as a chat: the transcript
 * comes from the harness's own session log, prompts are typed into its herdr
 * pane. `liveTick` bumps whenever the inbox stream says the session moved.
 * The chat header owns the chat/terminal toggle (`showTerminal`) and shows
 * what `onInfo` reports.
 */
export function SessionView({ autoFocus = false, screenRecorder = null, threadId, harnessId, status, shells = 0, liveTick, livePreview = null, showTerminal, onInfo, pendingStart, onPendingStartResolved, onToolActivity, onNewChat, onOpenTerminal, archived, onToggleArchive, onResumePicker, onOpenThread, notice, prefillDraft, onPrefillConsumed, readOnlyBar, cacheScopeKey, voice, pausedVoiceBanner, agentName, onVoiceStateChange, onVoiceActionsChange }: {
  /** Focus the composer on mount (the pane just followed a /clear here). */
  autoFocus?: boolean;
  /** The app's one screen recorder (it outlives chat switches); null when recording isn't available. Stop attaches to the chat on screen. */
  screenRecorder?: ScreenRecorder | null;
  threadId: string;
  /** The harness this chat runs (known before the session row loads). */
  harnessId: string;
  status: "working" | "blocked" | "idle";
  /** Background shells still running after the turn finished. */
  shells?: number;
  liveTick: unknown;
  /** The inbox row's working line ("verb · elapsed"), pushed over SSE every poll; shown without a fetch. */
  livePreview?: string | null;
  showTerminal: boolean;
  onOpenTerminal?: () => void;
  onInfo?: (info: SessionInfo | null) => void;
  /** The first message, shown as sent until the harness's transcript has it. */
  pendingStart?: { text: string; starting: boolean } | null;
  /** Called once the transcript (or session close) supersedes `pendingStart`. */
  onPendingStartResolved?: () => void;
  /** New tool calls showed up in the transcript (files may have changed). */
  onToolActivity?: () => void;
  /** Start a new chat in the same workspace (offered when the session has ended). */
  onNewChat?: () => void;
  /** This chat is archived (the /done reply's link turns into Undo). */
  archived?: boolean;
  /** Archive or unarchive this chat; offered under the reply to /done. */
  onToggleArchive?: () => void;
  /** A bare `/resume` opens the browser's session picker instead of the harness's own. */
  onResumePicker?: () => void;
  /** Go to another chat (a resume found this session already open there). */
  onOpenThread?: (threadId: string) => void;
  /** Shown just above the composer (the "move to project?" suggestion). */
  notice?: ReactNode;
  /** External draft prefill (e.g. clicking "Chat" on an orchestrator decision card). */
  prefillDraft?: { text: string; nonce: number } | null;
  /** Called once the prefill is in the composer, so the parent can drop it and a remount can't re-apply it. */
  onPrefillConsumed?: () => void;
  /** Someone else's chat (chat.team_read or admin): the transcript only, with this bar in place of the composer. */
  readOnlyBar?: ReactNode;
  /** Auth/access scope key; changing between non-null scopes clears state and reloads. */
  cacheScopeKey?: string | null;
  /** Shared inline Voice Mode controller owned above the SessionView mount boundary. */
  voice?: ComposerVoice;
  /** Inline paused-voice banner rendered directly above the composer when voice is pinned to another thread. */
  pausedVoiceBanner?: ReactNode;
  /** Active agent display name for the voice orb speaking label. */
  agentName?: string;
  /** Feeds live transcript/turn/dialog state up to the shared voice controller while active. */
  onVoiceStateChange?: (snapshot: SessionVoiceSnapshot | null, forThreadId?: string) => void;
  /** Registers stable voice submit/stop handlers for this mounted SessionView. */
  onVoiceActionsChange?: (actions: SessionVoiceActions | null, forThreadId?: string) => void;
}) {
  const readOnly = !!readOnlyBar;
  const initialCache = useRef(getCachedSession<PaneState>(threadId));
  const [info, setInfo] = useState<SessionInfo | null>(() => initialCache.current?.session ?? null);
  const [pane, setPane] = useState<PaneState | null>(() => withoutDialog(initialCache.current?.pane));
  const [bgExpanded, setBgExpanded] = useState(false);
  const [items, setItems] = useState<Item[]>(() => (initialCache.current?.items as Item[] | undefined) ?? []);
  const [loaded, setLoaded] = useState(() => Boolean(initialCache.current && (initialCache.current.items.length > 0 || initialCache.current.noTranscript)));
  const [beforeCursor, setBeforeCursor] = useState<string | null>(() => initialCache.current?.beforeCursor ?? null);
  const [noTranscript, setNoTranscript] = useState(() => initialCache.current?.noTranscript ?? false);
  const [denied, setDenied] = useState(false);
  const [screen, setScreen] = useState<string | null>(null);
  const showScreen = showTerminal;
  const [draft, setDraftState] = useState(() => loadDraft(sessionDraftKey(threadId)));
  // Long pastes behind "[Pasted text #N]" placeholders in the draft, by id; saved with it.
  const pastesRef = useRef<Map<number, string> | null>(null);
  if (pastesRef.current === null) pastesRef.current = loadDraftPastes(sessionDraftKey(threadId));
  // The draft as of the last render, and whether this view is still mounted: a send that fails after a
  // chat switch, or after new text went into the box, must not overwrite or vanish (see send()).
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const mountedRef = useRef(true);
  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  // Unsent text survives switching chats; cleared on send.
  const setDraft = useCallback((next: string | ((d: string) => string)) => {
    setDraftState((d) => {
      const v = typeof next === "function" ? next(d) : next;
      if (!v) pastesRef.current = new Map();
      saveDraft(sessionDraftKey(threadId), v, pastesRef.current ?? undefined);
      return v;
    });
  }, [threadId]);
  // Grow with the text up to half the viewport, like the chat composer.
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const termRef = useRef<HTMLPreElement>(null);
  const [termFocused, setTermFocused] = useState(false);
  const inputQueue = useRef<InputItem[]>([]);
  const inputFlush = useRef<Promise<void>>(Promise.resolve());
  const inputTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dictation = useComposerDictation({ textareaRef: composerRef, setValue: setDraft, threadId });
  useEffect(() => {
    if (autoFocus) composerRef.current?.focus({ preventScroll: true });
  }, [autoFocus]);
  const lastPrefillNonce = useRef<number | null>(null);
  useEffect(() => {
    if (!prefillDraft || prefillDraft.nonce === lastPrefillNonce.current) return;
    lastPrefillNonce.current = prefillDraft.nonce;
    const next = withDecisionReply(draftRef.current, prefillDraft.text);
    setDraft(next);
    onPrefillConsumed?.();
    const el = composerRef.current;
    if (el) {
      el.focus();
      requestAnimationFrame(() => el.setSelectionRange(next.length, next.length));
    }
  }, [prefillDraft, setDraft, onPrefillConsumed]);
  useLayoutEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = "auto";
    const max = window.innerHeight * 0.5;
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
    el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
  }, [draft]);
  // Messages sent after the first, shown as sent until the transcript has that many more user turns.
  const [pendingSends, setPendingSends] = useState<PendingSend[]>(() => (
    initialCache.current?.session?.closed_at ? [] : getCachedPendingSends(threadId)
  ));
  const [sending, setSending] = useState(false);
  const [answeringDialog, setAnsweringDialog] = useState(false);
  const [turnSettling, setTurnSettling] = useState(false);
  const voiceActiveRef = useRef(!!voice?.active);
  voiceActiveRef.current = !!voice?.active;
  const [error, setError] = useState<string | null>(null);
  const { isEnabled: sessionFeatureEnabled } = useFeatures();
  const videosAllowed = sessionFeatureEnabled("chat.screen_record");
  const attach = useSessionFiles(threadId, videosAllowed);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const liveCursor = useRef<string | null>(initialCache.current?.liveCursor ?? null);
  const beforeCursorRef = useRef<string | null>(initialCache.current?.beforeCursor ?? null);
  const itemsRef = useRef<Item[]>((initialCache.current?.items as Item[] | undefined) ?? []);
  // Set when the next tail read should be a full slice merged back into file order.
  const heal = useRef(false);
  const tailRunner = useRef(createTailRunner({ timeoutMs: TAIL_TIMEOUT_MS }));
  // Screen reads: one in flight (aborted after the timeout), one trailing re-run, so overlapping triggers don't stack fetches.
  const screenFlight = useRef(createSingleFlight({ timeoutMs: TAIL_TIMEOUT_MS }));
  // Which working line changed last (the inbox row's or the fetched pane's), so a stalled stream can't pin an old one.
  const [liveSource, setLiveSource] = useState<"preview" | "pane">("preview");
  const [seenPreview, setSeenPreview] = useState(livePreview);
  if (seenPreview !== livePreview) { setSeenPreview(livePreview); setLiveSource("preview"); }
  const paneLineRef = useRef<string | null>(null);
  const earlierGen = useRef(0);
  const pendingRef = useRef(pendingSends);
  pendingRef.current = pendingSends;
  // One id per draft: a retried send of the same text dedupes in herdr; a new draft gets a new id.
  const draftId = useRef(`${threadId}:${Date.now()}`);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const onInfoRef = useRef(onInfo);
  useEffect(() => { onInfoRef.current = onInfo; }, [onInfo]);
  const onToolRef = useRef(onToolActivity);
  useEffect(() => { onToolRef.current = onToolActivity; }, [onToolActivity]);
  const onPendingStartResolvedRef = useRef(onPendingStartResolved);
  useEffect(() => { onPendingStartResolvedRef.current = onPendingStartResolved; }, [onPendingStartResolved]);
  const pendingStartRef = useRef(pendingStart);
  useEffect(() => { pendingStartRef.current = pendingStart; }, [pendingStart]);

  const updatePendingSends = useCallback((
    updater: PendingSend[] | ((prev: PendingSend[]) => PendingSend[]),
    forThreadId = threadIdRef.current,
  ) => {
    if (!mountedRef.current || forThreadId !== threadIdRef.current) {
      const prev = getCachedPendingSends(forThreadId);
      const next = typeof updater === "function" ? updater(prev) : updater;
      setCachedPendingSends(forThreadId, next);
      return;
    }
    const next = typeof updater === "function" ? updater(pendingRef.current) : updater;
    pendingRef.current = next;
    setPendingSends(next);
    setCachedPendingSends(forThreadId, next);
  }, []);

  // Sync external cache mutations (e.g. a prior view's in-flight send failing after this chat reopened).
  useEffect(() => {
    return subscribePendingSends(threadId, (next) => {
      if (!mountedRef.current || threadIdRef.current !== threadId) return;
      if (samePendingSends(pendingRef.current, next)) return;
      pendingRef.current = next;
      setPendingSends(next);
    });
  }, [threadId]);

  const clearDeniedState = useCallback((status: number) => {
    // Our own chat is still being saved or its session created: a 404 means "not yet", not "private".
    if (pendingStartRef.current && status === 404) return;
    earlierGen.current += 1;
    itemsRef.current = [];
    liveCursor.current = null;
    beforeCursorRef.current = null;
    updatePendingSends([], threadIdRef.current);
    setItems([]);
    setBeforeCursor(null);
    setInfo(null);
    setPane(null);
    setDenied(true);
    setNoTranscript(false);
    setLoaded(true);
    onInfoRef.current?.(null);
  }, [updatePendingSends]);

  const loadInfo = useCallback(() => {
    const reqThread = threadId;
    const gen = getSessionCacheGeneration();
    const tGen = getSessionThreadGeneration(reqThread);
    void fetchSessionInfo(reqThread)
      .then((d) => {
        if (!d || d.stale || !mountedRef.current || threadIdRef.current !== reqThread || gen !== getSessionCacheGeneration() || !tailRunner.current.isActive()) return;
        if (d.denied) {
          clearDeniedState(d.status);
          return;
        }
        if (tGen !== getSessionThreadGeneration(reqThread)) return;
        if (d.session) { setInfo(d.session as SessionInfo); onInfoRef.current?.(d.session as SessionInfo); }
        const nextPane = (d.pane as PaneState | null) ?? null;
        const nextLine = nextPane?.live ? [nextPane.live.verb, nextPane.live.elapsed].filter(Boolean).join(" · ") : null;
        if (nextLine !== paneLineRef.current) { paneLineRef.current = nextLine; setLiveSource("pane"); }
        setPane(nextPane);
      })
      .catch(() => {});
  }, [threadId, clearDeniedState]);

  const loadTail = useCallback(async (opts?: { force?: boolean }) => {
    await tailRunner.current.run(
      async ({ signal, isCurrent, requeue }) => {
        const reqThread = threadId;
        const gen = getSessionCacheGeneration();
        const tGen = getSessionThreadGeneration(reqThread);
        const healing = heal.current;
        const after = healing ? null : liveCursor.current;
        try {
          // A heal has to reach the steered line, which can sit well behind the newest tool rows.
          const fetched = await fetchSessionTranscript(reqThread, {
            after,
            limit: healing ? 300 : 60,
            signal,
            force: opts?.force || healing,
          });
          if (!isCurrent() || !mountedRef.current || threadIdRef.current !== reqThread || fetched.stale || gen !== getSessionCacheGeneration()) return;
          if (fetched.denied) {
            clearDeniedState(fetched.status);
            return;
          }
          if (tGen !== getSessionThreadGeneration(reqThread)) return;
          // no_transcript: the harness hasn't written its log yet (or never will, like a shell).
          if (fetched.status === 404 && fetched.code === "no_transcript") {
            itemsRef.current = [];
            liveCursor.current = null;
            beforeCursorRef.current = null;
            setItems([]);
            setBeforeCursor(null);
            setDenied(false);
            setNoTranscript(true);
            setLoaded(true);
            return;
          }
          if (!fetched.data) return;
          const data = fetched.data as Transcript;
          if (!isCurrent() || !mountedRef.current || threadIdRef.current !== reqThread || gen !== getSessionCacheGeneration() || tGen !== getSessionThreadGeneration(reqThread)) return;
          setDenied(false);
          setNoTranscript(false);
          setLoaded(true);
          if (!after || data.reset) {
            // A heal keeps rows older than this tail; a reset (new log, rewritten file) replaces them.
            const prevItems = itemsRef.current;
            const merging = healing && !data.reset && prevItems.length > 0;
            heal.current = false;
            const next = merging ? mergeTranscriptTail(prevItems, data.items) : data.items;
            if (toolActivityChanged(prevItems, next)) onToolRef.current?.();
            if (!merging) {
              beforeCursorRef.current = data.before_cursor ?? null;
              setBeforeCursor(data.before_cursor ?? null);
            }
            if (!sameTranscript(prevItems, next)) { itemsRef.current = next; setItems(next); }
            // The turn count from send time still retires a heal. A new log does not.
            if (data.reset && !fetched.pendingRebased && pendingRef.current.length) {
              updatePendingSends((prev) => rebaseOnReset(prev, prevItems, next, data.reset_reason), reqThread);
            }
            if (data.live_cursor) liveCursor.current = data.live_cursor;
            setCachedSession(reqThread, {
              items: next,
              beforeCursor: beforeCursorRef.current,
              liveCursor: data.live_cursor ?? liveCursor.current,
              noTranscript: false,
              fetchedAt: Date.now(),
            }, gen, tGen);
            return;
          }
          if (data.items.length) {
            const known = new Set(itemsRef.current.map((it) => it.id));
            const latest = newestTs(itemsRef.current);
            // A steered line can land in the log above a reply we already appended.
            if (data.items.some((it) => it.role === "user" && it.ts && latest && tsBefore(it.ts, latest) && !known.has(it.id))) {
              heal.current = true;
              liveCursor.current = null;
              requeue({ priority: true });
              return;
            }
            if (data.items.some((it) => it.role === "tool")) onToolRef.current?.();
            const byId = new Map(itemsRef.current.map((it, i) => [it.id, i]));
            const next = [...itemsRef.current];
            for (const it of data.items) {
              const i = byId.get(it.id);
              if (i === undefined) next.push(it); else next[i] = it;
            }
            itemsRef.current = next;
            setItems(next);
            setCachedSession(reqThread, {
              items: next,
              beforeCursor: beforeCursorRef.current,
              liveCursor: data.live_cursor ?? liveCursor.current,
              noTranscript: false,
              fetchedAt: Date.now(),
            }, gen, tGen);
          } else if (fetched.baseEvicted && itemsRef.current.length > 0) {
            setCachedSession(reqThread, {
              items: itemsRef.current,
              beforeCursor: beforeCursorRef.current,
              liveCursor: data.live_cursor ?? liveCursor.current,
              noTranscript: false,
              fetchedAt: Date.now(),
            }, gen, tGen);
          }
          if (data.live_cursor) liveCursor.current = data.live_cursor;
        } catch (err) {
          // AbortError (timeout/unmount/preempt) and TypeError (offline/dead socket on tab wake) recover via retries.
          const expected = (err instanceof DOMException && err.name === "AbortError")
            || (err instanceof Error && (err.name === "AbortError" || err.name === "TypeError"));
          if (!expected) console.warn("[sessions] transcript load failed:", err);
        }
      },
      { force: opts?.force, priority: heal.current },
    );
  }, [threadId, clearDeniedState, updatePendingSends]);

  const loadEarlier = useCallback(async () => {
    if (!beforeCursor) return;
    const reqThread = threadId;
    const seq = ++earlierGen.current;
    const cacheGen = getSessionCacheGeneration();
    const tGen = getSessionThreadGeneration(reqThread);
    const el = scrollRef.current;
    const fromBottom = el ? el.scrollHeight - el.scrollTop : 0;
    const fetched = await fetchSessionTranscriptBefore(reqThread, beforeCursor, 60);
    if (!mountedRef.current || threadIdRef.current !== reqThread || seq !== earlierGen.current || fetched.stale || cacheGen !== getSessionCacheGeneration()) return;
    if (fetched.denied) {
      clearDeniedState(fetched.status);
      return;
    }
    if (tGen !== getSessionThreadGeneration(reqThread) || !fetched.data) return;
    const data = fetched.data as Transcript;
    const prev = itemsRef.current;
    const seen = new Set(prev.map((p) => p.id));
    const next = [...data.items.filter((it) => !seen.has(it.id)), ...prev];
    itemsRef.current = next;
    beforeCursorRef.current = data.before_cursor ?? null;
    setItems(next);
    setBeforeCursor(data.before_cursor ?? null);
    setCachedSession(reqThread, { items: next, beforeCursor: beforeCursorRef.current }, cacheGen, tGen);
    requestAnimationFrame(() => { if (el) el.scrollTop = el.scrollHeight - fromBottom; });
  }, [threadId, beforeCursor, clearDeniedState]);

  const loadScreen = useCallback(() => {
    // Readers never see the pane, only the transcript.
    if (readOnly) { setScreen(null); return; }
    const reqThread = threadId;
    screenFlight.current.run((signal) => fetch(`/api/sessions/${reqThread}/screen`, { signal })
      .then(async (r) => {
        if (r.ok) return r.json();
        const err = await r.json().catch(() => ({}));
        return { text: err.code === "no_session" ? "This session has ended; its terminal is closed." : err.error || "The terminal isn't available." };
      })
      .then((d) => { if (d && mountedRef.current && threadIdRef.current === reqThread) setScreen(String(d.text ?? d.plain ?? d.screen ?? "")); })
      .catch(() => {}));
  }, [threadId, readOnly]);

  // New chat: seed from LRU cache (if present) for instant paint, then catch up via ?after=.
  const prevLive = useRef<{ threadId: string; liveTick: unknown; showScreen: boolean; noTranscript: boolean } | null>(null);
  useEffect(() => {
    const cached = getCachedSession<PaneState>(threadId);
    liveCursor.current = cached?.liveCursor ?? null;
    beforeCursorRef.current = cached?.beforeCursor ?? null;
    heal.current = false;
    tailRunner.current.reset();
    screenFlight.current.reset();
    itemsRef.current = (cached?.items as Item[] | undefined) ?? [];
    if (cached?.session) onInfoRef.current?.(cached.session);
    const restoredPending = cached?.session?.closed_at ? [] : getCachedPendingSends(threadId);
    if (cached?.session?.closed_at) clearCachedPendingSends(threadId);
    pendingRef.current = restoredPending;
    setPendingSends(restoredPending);
    if (restoredPending.length > 0) {
      // Force a full healing tail read so a mid-turn steer written out of order (or while away) reconciles immediately.
      heal.current = true;
      liveCursor.current = null;
    }
    setDenied(false);
    setBgExpanded(false);
    stickToBottom.current = true;
    const t = setTimeout(() => { loadInfo(); void loadTail(); }, 0);
    const followUp = restoredPending.length > 0 ? setTimeout(() => {
      if (!mountedRef.current || threadIdRef.current !== threadId || !pendingRef.current.length) return;
      heal.current = true;
      liveCursor.current = null;
      void loadTail();
    }, 1500) : null;
    const screen = screenFlight.current;
    return () => {
      prevLive.current = null;
      earlierGen.current += 1;
      clearTimeout(t);
      if (followUp) clearTimeout(followUp);
      tailRunner.current.cancel();
      screen.reset();
    };
  }, [threadId, loadInfo, loadTail]);

  // Scope/user change while mounted: clear displayed private state immediately and reload under the new scope.
  const prevScopeRef = useRef<string | null | undefined>(cacheScopeKey);
  useEffect(() => {
    const prev = prevScopeRef.current;
    if (prev === cacheScopeKey) return;
    prevScopeRef.current = cacheScopeKey;
    if (prev === null || prev === undefined) return;
    earlierGen.current += 1;
    tailRunner.current.cancel();
    tailRunner.current.reset();
    screenFlight.current.reset();
    prevLive.current = null;
    itemsRef.current = [];
    liveCursor.current = null;
    beforeCursorRef.current = null;
    const nextPending = cacheScopeKey === null ? [] : getCachedPendingSends(threadId);
    pendingRef.current = nextPending;
    setPendingSends(nextPending);
    if (nextPending.length > 0) heal.current = true;
    setItems([]);
    setBeforeCursor(null);
    setInfo(null);
    setPane(null);
    setDenied(false);
    setNoTranscript(false);
    setLoaded(false);
    onInfoRef.current?.(null);
    if (cacheScopeKey !== null) {
      loadInfo();
      void loadTail({ force: true });
    }
  }, [cacheScopeKey, threadId, loadInfo, loadTail]);

  // The session moved (inbox push): pull new transcript items, and the screen if it's showing.
  useEffect(() => {
    const prev = prevLive.current;
    prevLive.current = { threadId, liveTick, showScreen, noTranscript };
    if (!prev || prev.threadId !== threadId) {
      if (showScreen || noTranscript) loadScreen();
      return;
    }
    const t = setTimeout(() => {
      if (pendingRef.current.length) { heal.current = true; liveCursor.current = null; }
      loadInfo();
      void loadTail();
      if (showScreen || noTranscript) loadScreen();
    }, 150);
    return () => clearTimeout(t);
  }, [threadId, liveTick, loadInfo, loadTail, loadScreen, showScreen, noTranscript]);

  // No log yet, or the initial read failed (e.g. stale socket on tab wake): retry instead of stranding the chat.
  // Shells, ended sessions, and missing rows never get a log; the working poll covers working.
  const awaitsLog = noTranscript && !!info && !info.closed_at && info.harness !== "shell" && status !== "working";
  const needsLoad = !loaded && status !== "working";
  useEffect(() => {
    if (!awaitsLog && !needsLoad) return;
    let delay = 3000;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const run = () => {
      if (needsLoad) loadInfo();
      void loadTail();
      if (awaitsLog) loadScreen();
    };
    const schedule = (ms: number) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(tick, ms);
    };
    const tick = () => {
      if (document.visibilityState === "visible") {
        run();
        if (needsLoad && !awaitsLog) delay = Math.min(delay * 2, 30_000);
      }
      schedule(delay);
    };
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      delay = 3000;
      run();
      schedule(delay);
    };
    schedule(delay);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [awaitsLog, needsLoad, liveTick, loadInfo, loadTail, loadScreen]);

  // While working, the transcript grows between status changes; follow it.
  // A steer still on screen is re-read from the file so it can't stay pinned under the reply.
  useEffect(() => {
    if (status !== "working") return;
    const iv = setInterval(() => {
      if (pendingRef.current.length) { heal.current = true; liveCursor.current = null; }
      void loadTail();
      if (showScreen || noTranscript) loadScreen();
    }, 2000);
    return () => clearInterval(iv);
  }, [status, loadTail, loadScreen, showScreen, noTranscript]);

  // The turn's last write often lands as status leaves working, after the poll has stopped.
  const wasWorking = useRef(false);
  const leavingWorkingForVoice = wasWorking.current && status === "idle" && !!voice?.active;
  useEffect(() => {
    const left = wasWorking.current && status !== "working";
    wasWorking.current = status === "working";
    if (status === "working") {
      setTurnSettling(false);
      setAnsweringDialog(false);
      return;
    }
    if (!left) return;
    const hasPending = pendingRef.current.length > 0;
    if (status === "idle" && voiceActiveRef.current) {
      setTurnSettling(true);
      let cancelled = false;
      const safety = setTimeout(() => { if (!cancelled) setTurnSettling(false); }, 2500);
      const t1 = setTimeout(() => {
        if (pendingRef.current.length) { heal.current = true; liveCursor.current = null; }
        void loadTail().finally(() => {
          if (!cancelled) setTurnSettling(false);
        });
      }, 200);
      const t2 = hasPending ? setTimeout(() => {
        if (!pendingRef.current.length) return;
        heal.current = true;
        liveCursor.current = null;
        void loadTail();
      }, 1600) : null;
      return () => {
        cancelled = true;
        clearTimeout(safety);
        clearTimeout(t1);
        if (t2) clearTimeout(t2);
      };
    }
    if (!hasPending) return;
    const pull = () => {
      if (!pendingRef.current.length) return;
      heal.current = true;
      liveCursor.current = null;
      void loadTail();
    };
    const t1 = setTimeout(pull, 200);
    const t2 = setTimeout(pull, 1600);
    return () => { clearTimeout(t1); clearTimeout(t2); };
  }, [status, loadTail]);

  // The context meter and live status/background tasks move while active: refresh slower than the transcript.
  const activeHarness = info?.harness ?? harnessId;
  const liveTasks = pane?.live?.tasks ?? [];
  const activeTaskCount = liveTasks.filter((t) => ["running", "waiting", "pending"].includes(t.status)).length;
  const backgroundCount = Math.max(shells, pane?.live?.shells ?? 0, activeTaskCount);
  useEffect(() => {
    if (status !== "working" && backgroundCount <= 0) return;
    const iv = setInterval(() => {
      loadInfo();
      if (status !== "working" && activeHarness === "agy") void loadTail();
    }, status === "working" ? 3000 : 6000);
    return () => clearInterval(iv);
  }, [status, backgroundCount, activeHarness, loadInfo, loadTail]);

  // Starting up: follow the session until the harness picks up the first message.
  const closed = !!info?.closed_at;
  // Prune retired pending sends from state/cache/sessionStorage once the transcript catches up or the session ends.
  useEffect(() => {
    if (closed) {
      if (pendingRef.current.length > 0) updatePendingSends([], threadId);
      return;
    }
    if (!loaded || pendingRef.current.length === 0) return;
    const waiting = filterWaitingPendingSends(pendingRef.current, items);
    if (waiting.length !== pendingRef.current.length) {
      updatePendingSends(waiting, threadId);
    }
  }, [closed, loaded, items, pendingSends, threadId, updatePendingSends]);
  const transcriptStarted = hasSessionTranscriptStarted(items, beforeCursor);
  const awaitingFirst = !!pendingStart && !pendingStart.starting && !closed && (info?.harness ?? harnessId) !== "shell" && !transcriptStarted;
  useEffect(() => {
    if (!pendingStart || pendingStart.starting) return;
    if (transcriptStarted || closed) onPendingStartResolvedRef.current?.();
  }, [pendingStart, transcriptStarted, closed]);
  useEffect(() => {
    if (!awaitingFirst) return;
    const kick = () => {
      if (document.visibilityState !== "visible") return;
      loadInfo();
      void loadTail();
    };
    const iv = setInterval(kick, 1500);
    document.addEventListener("visibilitychange", kick);
    return () => {
      clearInterval(iv);
      document.removeEventListener("visibilitychange", kick);
    };
  }, [awaitingFirst, loadInfo, loadTail]);

  // Opening the terminal view puts the keyboard on it.
  useEffect(() => {
    if (showScreen) termRef.current?.focus({ preventScroll: true });
  }, [showScreen]);

  // The terminal view stays live while it's open, even when idle (a shell, a dialog).
  useEffect(() => {
    if (!showScreen || status === "working") return;
    const iv = setInterval(loadScreen, 3000);
    return () => clearInterval(iv);
  }, [showScreen, status, loadScreen]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [items, screen, status, pendingSends, pane]);

  // Replies grow after they land (markdown, code blocks, images): stay pinned while following.
  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const content = contentRef.current;
    const el = scrollRef.current;
    if (!content || !el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => { if (stickToBottom.current) el.scrollTop = el.scrollHeight; });
    ro.observe(content);
    return () => ro.disconnect();
  }, []);

  async function send() {
    const text = expandPastes(draft, pastesRef.current ?? new Map()).trim();
    // A failed send puts the draft back with its placeholders and pastes.
    const raw = draft;
    const pastes = new Map(pastesRef.current ?? []);
    const draftKey = sessionDraftKey(threadId);
    /**
     * After a failed send: back into the composer when it's still on screen and empty, else kept as a
     * "Not sent" row (lib/unsent-messages) so text typed meanwhile, a chat switch or a reload can't drop it.
     */
    const fail = (unsentId: string, message: string, stored: boolean) => {
      // Stored as failed first (re-added if storage had dropped it): an unloading page never runs what follows.
      sendFailed(unsentId, message, text ? { key: draftKey, text } : undefined);
      const action = afterFailedSend({ onScreen: mountedRef.current, current: draftRef.current, sent: raw, keptInBox: !stored });
      if (action === "nothing") { discardUnsent(unsentId); return; }
      if (action !== "restore") return;
      pastesRef.current = pastes;
      draftRef.current = raw;
      // The "Not sent" copy goes only once the draft itself is safely saved.
      const saved = saveDraft(draftKey, raw, pastes);
      setDraft(raw);
      if (saved) discardUnsent(unsentId);
    };
    const fileIds = attach.ready.map((f) => f.id!);
    if ((!text && !fileIds.length) || sending || pendingStart?.starting) return;
    if (onResumePicker && !answerable && /^\/resume\s*$/i.test(text)) { setDraft(""); onResumePicker(); return; }
    if (attach.uploading) { setError("Wait for the files to finish uploading."); return; }
    if (attach.failed) { setError("Remove the files that couldn't be attached first."); return; }
    // A message typed while a question is open would land in its text field (or steer past it).
    if (route === "refuse") { setError("A question is open. Pick an option above (or use the terminal) before sending a message."); return; }
    if (answerable) {
      if (fileIds.length) { setError("Files can't go into a dialog answer. Answer first, then send them."); return; }
      if (text.length > DIALOG_ANSWER_MAX_CHARS) { setError(tooLongText(text.length, DIALOG_ANSWER_MAX_CHARS, "Answer")); return; }
      if (voice?.active) voice.cancelSpeech();
      setSending(true);
      setError(null);
      const answerId = `${draftId.current}:answer#${Date.now()}`;
      // The box is cleared only once the outbox holds a copy; otherwise the text stays in it until confirmed.
      const stored = beginSend(draftKey, answerId, text);
      if (stored) setDraft("");
      try {
        const res = await fetch(`/api/sessions/${threadId}/answer`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "custom", text, question: choice?.question ?? null, step: choice?.activeStep ?? null }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          if (res.status === 409 && data.code === "dialog_changed") loadInfo();
          throw new Error(data.error || "Couldn't send the answer");
        }
        sendSucceeded(answerId);
        if (!stored) setDraft((d) => (d === raw ? "" : d));
        const stillBlocked = data.pane?.status === "blocked";
        if (data.pane) {
          setPane((prev) => ({
            ...prev,
            dialog_text: stillBlocked ? data.pane.dialog_text : null,
            dialog_active_tab: stillBlocked ? data.pane.dialog_active_tab : null,
            dialog_questions: stillBlocked ? data.pane.dialog_questions : null,
          }));
        }
        if (!stillBlocked && voice?.active) {
          setAnsweringDialog(true);
          voice.armForReply({ deferGuard: true });
        }
        stickToBottom.current = true;
        setTimeout(() => { loadInfo(); void loadTail(); }, 600);
      } catch (err) {
        const message = err instanceof Error ? err.message : "Couldn't send the answer";
        fail(answerId, message, stored);
        setError(message);
      } finally {
        setSending(false);
      }
      return;
    }
    if (text.length > MAX_SESSION_MESSAGE_CHARS) { setError(tooLongText(text.length)); return; }
    const wasWorkingOnSend = status === "working";
    if (voice?.active) {
      if (wasWorkingOnSend) voice.armForNudge({ deferGuard: true });
      else voice.armForReply({ deferGuard: true });
    }
    setSending(true);
    setError(null);
    const reqThread = threadId;
    const pendingId = draftId.current;
    // Its own id: a retry reuses draftId (herdr dedupe) and must not overwrite an earlier failed copy.
    const unsentId = `${pendingId}#${Date.now()}`;
    // A files-only send has no text to lose. The box is cleared only once the outbox holds a copy.
    const stored = text ? beginSend(draftKey, unsentId, text) : true;
    // Shown until the transcript holds this many user turns (each earlier pending one comes first).
    const ahead = (firstPrompt ? 1 : 0) + pendingShown.length;
    const need = userTurnCount + ahead + 1;
    const after = items.length ? items[items.length - 1].id : null;
    const shown = fileIds.length ? `${text}${text ? " " : ""}[${fileIds.length} file${fileIds.length === 1 ? "" : "s"} attached]` : text;
    updatePendingSends((prev) => [...prev, { id: pendingId, text: shown, need, after, ahead, sentAt: Date.now() }], reqThread);
    if (stored) setDraft("");
    try {
      const res = await fetch(`/api/sessions/${reqThread}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, clientId: draftId.current, attachmentIds: fileIds }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 409 && data.code === "agent_blocked") loadInfo();
        throw new Error(data.error || "Couldn't send");
      }
      sendSucceeded(unsentId);
      if (!stored) setDraft((d) => (d === raw ? "" : d));
      attach.clear(fileIds);
      draftId.current = `${reqThread}:${Date.now()}`;
      stickToBottom.current = true;
      setTimeout(() => { void loadTail(); }, 600);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Couldn't send";
      updatePendingSends((prev) => prev.filter((p) => p.id !== pendingId), reqThread);
      fail(unsentId, message, stored);
      setError(message);
      if (voice?.active && !wasWorkingOnSend) voice.bargeIn({ skipStopGeneration: true });
    } finally {
      setSending(false);
    }
  }

  /** Submit a spoken voice transcript without disturbing any typed draft or pending file attachments. */
  async function sendVoiceText(rawText: string): Promise<void> {
    const text = rawText.trim();
    if (!text) return;
    if (readOnly) throw new Error("This chat is read-only.");
    if (closed) throw new Error("This session has ended.");
    if (activeHarness === "shell") throw new Error("Voice mode isn't available in shell sessions.");
    if (dialogUp || route === "refuse") throw new Error("Answer the open question above first.");
    if (text.length > MAX_SESSION_MESSAGE_CHARS) throw new Error(tooLongText(text.length));

    setSending(true);
    setError(null);
    const reqThread = threadId;
    const pendingId = `${reqThread}:voice:${Date.now()}`;
    const ahead = (firstPrompt ? 1 : 0) + pendingShown.length;
    const need = userTurnCount + ahead + 1;
    const after = items.length ? items[items.length - 1].id : null;
    updatePendingSends((prev) => [...prev, { id: pendingId, text, need, after, ahead, sentAt: Date.now() }], reqThread);
    try {
      const res = await fetch(`/api/sessions/${reqThread}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, clientId: pendingId, attachmentIds: [] }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 409 && data.code === "agent_blocked") loadInfo();
        throw new Error(data.error || "Couldn't send");
      }
      stickToBottom.current = true;
      setTimeout(() => { void loadTail(); }, 600);
    } catch (err) {
      updatePendingSends((prev) => prev.filter((p) => p.id !== pendingId), reqThread);
      const message = err instanceof Error ? err.message : "Couldn't send";
      setError(message);
      throw err instanceof Error ? err : new Error(message);
    } finally {
      setSending(false);
    }
  }

  // Leaving blocked (answered in the terminal, say) drops the old dialog until a fresh read shows one.
  const prevStatus = useRef(status);
  useEffect(() => {
    if (prevStatus.current === "blocked" && status !== "blocked") setPane((p) => withoutDialog(p));
    prevStatus.current = status;
  }, [status]);

  // Stop button: Esc to the pane, held until the turn ends (or a retry window passes).
  const [stopping, setStopping] = useState(false);
  useEffect(() => { setStopping(false); }, [status, threadId]);
  useEffect(() => {
    if (!stopping) return;
    const t = setTimeout(() => setStopping(false), STOP_RETRY_MS);
    return () => clearTimeout(t);
  }, [stopping]);
  const stopSent = useRef(false);
  useEffect(() => { if (!stopping) stopSent.current = false; }, [stopping]);
  async function stopTurn() {
    if (stopSent.current) return;
    stopSent.current = true;
    setStopping(true);
    if (!(await keys(["Escape"]))) { stopSent.current = false; setStopping(false); }
  }

  // Esc in the composer or the chat interrupts, like in the terminal (only while it's working or asking).
  function onEscape(e: React.KeyboardEvent) {
    if (readOnly || e.key !== "Escape" || closed || (status !== "working" && status !== "blocked")) return;
    e.preventDefault();
    // A working turn goes through the Stop guard so a second Esc can't open Claude's rewind.
    if (status === "working") {
      if (voice?.active) voice.bargeIn({ skipStopGeneration: true });
      void stopTurn();
    } else {
      void keys(["Escape"]);
    }
  }

  async function keys(k: string[]): Promise<boolean> {
    setError(null);
    const res = await fetch(`/api/sessions/${threadId}/keys`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ keys: k }) }).catch(() => null);
    if (res?.ok) return true;
    setError((await res?.json().catch(() => ({})))?.error || "Couldn't send keys");
    return false;
  }

  async function dialogAction(payload: QuestionCardAction): Promise<boolean> {
    setError(null);
    const res = await fetch(`/api/sessions/${threadId}/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...payload,
        ...(payload.action === "pick" ? { label: choice?.options[payload.index] ?? null } : {}),
        question: choice?.question ?? null,
        step: choice?.activeStep ?? null,
      }),
    }).catch(() => null);
    const data = await res?.json().catch(() => ({}));
    if (res?.ok) {
      const stillBlocked = data?.pane?.status === "blocked";
      if (data?.pane) {
        setPane((prev) => ({
          ...prev,
          dialog_text: stillBlocked ? data.pane.dialog_text : null,
          dialog_active_tab: stillBlocked ? data.pane.dialog_active_tab : null,
          dialog_questions: stillBlocked ? data.pane.dialog_questions : null,
        }));
      }
      if (!stillBlocked && payload.action !== "cancel" && voiceActiveRef.current) {
        setAnsweringDialog(true);
      }
      stickToBottom.current = true;
      return true;
    }
    if (res?.status === 409 && data?.code === "dialog_changed") loadInfo();
    setError(data?.error || "Couldn't answer the question");
    return false;
  }

  // Typed input is batched briefly and sent in order, then the screen refreshes to show it.
  function typeInto(item: InputItem) {
    inputQueue.current.push(item);
    if (inputTimer.current) return;
    inputTimer.current = setTimeout(() => {
      inputTimer.current = null;
      const batch = coalesceInput(inputQueue.current.splice(0));
      if (!batch.length) return;
      inputFlush.current = inputFlush.current.then(async () => {
        for (const input of batchInput(batch)) {
          const res = await fetch(`/api/sessions/${threadId}/input`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ input }) });
          if (!res.ok) { setError((await res.json().catch(() => ({}))).error || "Couldn't send keys"); return; }
        }
        setError(null);
        setTimeout(loadScreen, 120);
        setTimeout(loadScreen, 700);
      }).catch(() => setError("Couldn't send keys"));
    }, 40);
  }

  // A keydown forwarded to the terminal; false when the browser should handle it.
  function forwardKey(e: React.KeyboardEvent): boolean {
    // Tab and Escape go to the terminal, so Ctrl+] is the keyboard way out.
    if (e.ctrlKey && e.key === "]") { e.preventDefault(); termRef.current?.blur(); return true; }
    if (e.ctrlKey && e.key.toLowerCase() === "c" && window.getSelection()?.toString()) return false;
    const item = keyToInput({ key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing });
    if (!item) return false;
    e.preventDefault();
    e.stopPropagation();
    typeInto(item);
    return true;
  }

  function forwardPaste(e: React.ClipboardEvent): boolean {
    const text = e.clipboardData.getData("text/plain");
    if (!text) return false;
    e.preventDefault();
    e.stopPropagation();
    typeInto({ text });
    return true;
  }

  const userTurnCount = items.filter((it) => it.role === "user").length;
  const pendingShown = closed ? [] : filterWaitingPendingSends(pendingSends, items);
  const liveLine = pane?.live ? [pane.live.verb, pane.live.elapsed].filter(Boolean).join(" · ") : null;
  const liveDetail = pane?.live?.detail && (!pane.live.verb || !pane.live.verb.includes(pane.live.detail)) ? pane.live.detail : null;
  const liveSteps = pane?.live?.steps ?? [];
  const runningTools = activeHarness === "agy"
    ? items
        .filter((it): it is Item & { tool: Exclude<ToolInfo, string | null> } => it.role === "tool" && !!it.tool && typeof it.tool === "object" && it.tool.status === "running")
        .map((it) => ({ id: it.id, name: it.tool.name, summary: it.tool.summary, detail: it.tool.detail, ts: it.ts }))
    : [];
  const backgroundEntries = backgroundCount > 0
    ? mergeBackgroundTasks(liveTasks, runningTools, { allowToolFallback: activeHarness === "agy" && status !== "working" })
    : [];
  const dialog = pane?.dialog_text ?? null;
  const dialogUp = dialogShown(status, dialog, closed);
  const choice = dialogUp
    ? parseDialogOptions(dialog, {
        harness: info?.harness ?? harnessId,
        activeTab: pane?.dialog_active_tab ?? null,
        pendingQuestions: pane?.dialog_questions ?? null,
      })
    : null;
  // A question that takes typed text: the composer answers it instead of queuing a prompt.
  const route = composerRoute(choice, dialogUp);
  const answerable = route === "answer";
  // Shown before sending: a counter near the limit, and Send off past it.
  const expanded = expandPastes(draft, pastesRef.current ?? new Map());
  const draftChars = expanded.trim().length;
  const maxChars = answerable ? DIALOG_ANSWER_MAX_CHARS : MAX_SESSION_MESSAGE_CHARS;
  const overLimit = draftChars > maxChars;
  /** A "Not sent" message back into the composer, after whatever is there now. */
  function restoreUnsent(text: string) {
    setDraft((d) => (d.trim() ? `${d.replace(/\s+$/, "")}\n\n${text}` : text));
    composerRef.current?.focus();
  }

  const harness = HARNESS_LABEL[activeHarness] ?? activeHarness;
  // Shells never write a transcript; their first message shows in the terminal view instead.
  const shownItems = useMemo(() => (beforeCursor ? items : dropResetPreamble(items)), [beforeCursor, items]);
  // The reply to the latest /done gets an Archive link once that turn has finished (not working or blocked).
  // Only loaded pages are scanned, so a /done older than the loaded window shows its link after "Load earlier".
  const wrapUp = wrapUpReply(shownItems);
  // A short "it was rhetorical" reply to a reminder renders inside the reminder's box, not as its own bubble.
  // A reply at the end of the list folds only once the turn is over, so it never folds mid-stream and pops out.
  const foldedReplies = useMemo(() => foldedReminderReplies(shownItems, { finished: status === "idle" }), [shownItems, status]);
  const foldedReplyIds = useMemo(() => new Set([...foldedReplies.values()].map((i) => shownItems[i].id)), [foldedReplies, shownItems]);
  const voiceFoldedReplyIds = useMemo(() => {
    const folded = foldedReminderReplies(shownItems, { finished: true });
    const ids = new Set([...folded.values()].map((i) => shownItems[i].id));
    // A ```decision-none answer to an unfiled-ask nudge is never spoken, folded or not.
    for (const it of shownItems) if (it.role === "assistant" && isDismissalOnly(it.text, { partial: true })) ids.add(it.id);
    return ids;
  }, [shownItems]);
  const archiveLinkFor = wrapUp && onToggleArchive && !(wrapUp.latest && status !== "idle") ? wrapUp.id : null;
  const firstPrompt = pendingStart && !closed && (info?.harness ?? harnessId) !== "shell" && !transcriptStarted ? pendingStart.text : null;
  const terminalReadOnly = closed || readOnly;

  const voiceActive = !!voice?.active;
  const voiceAssistantMessages = useMemo(
    () => (voiceActive ? extractSessionAssistantMessages(shownItems, { excludeIds: voiceFoldedReplyIds }) : []),
    [voiceActive, shownItems, voiceFoldedReplyIds],
  );
  const voiceTailRole: Item["role"] | null = shownItems.length > 0 ? shownItems[shownItems.length - 1].role : null;
  const voicePending = sending || pendingShown.length > 0 || answeringDialog || turnSettling || leavingWorkingForVoice;
  const voiceBlockedQuestion = dialogUp ? (choice?.question ?? null) : null;
  const voiceBlockedKind = dialogUp ? choice?.kind : undefined;

  useEffect(() => {
    if (!answeringDialog) return;
    if (dialogUp || !voiceActive) { setAnsweringDialog(false); return; }
    const t = setTimeout(() => setAnsweringDialog(false), 3500);
    return () => clearTimeout(t);
  }, [answeringDialog, dialogUp, voiceActive]);

  const latestVoiceHandlersRef = useRef({ sendVoiceText, stopTurn });
  latestVoiceHandlersRef.current = { sendVoiceText, stopTurn };

  useEffect(() => {
    if (!onVoiceActionsChange) return;
    onVoiceActionsChange({
      threadId,
      submitVoiceMessage: (text) => latestVoiceHandlersRef.current.sendVoiceText(text),
      stopTurn: () => { void latestVoiceHandlersRef.current.stopTurn(); },
    }, threadId);
    return () => onVoiceActionsChange(null, threadId);
  }, [threadId, onVoiceActionsChange]);

  const prevVoiceActiveRef = useRef(false);
  useEffect(() => {
    if (!onVoiceStateChange) return;
    if (!voiceActive) {
      if (prevVoiceActiveRef.current) {
        prevVoiceActiveRef.current = false;
        onVoiceStateChange(null, threadId);
      }
      return;
    }
    prevVoiceActiveRef.current = true;
    onVoiceStateChange({
      threadId,
      assistantMessages: voiceAssistantMessages,
      tailRole: voiceTailRole,
      loaded,
      closed,
      pending: voicePending,
      working: status === "working",
      blocked: dialogUp ? { dialogUp: true, route, question: voiceBlockedQuestion, kind: voiceBlockedKind } : null,
    }, threadId);
  }, [
    voiceActive,
    onVoiceStateChange,
    threadId,
    voiceAssistantMessages,
    voiceTailRole,
    loaded,
    closed,
    voicePending,
    status,
    dialogUp,
    route,
    voiceBlockedQuestion,
    voiceBlockedKind,
  ]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={onEscape}>
      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-y-auto px-2 py-3 outline-none [scrollbar-gutter:stable_both-edges] md:px-4"
        tabIndex={-1}
        onScroll={(e) => { const el = e.currentTarget; stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120; }}
      >
        <div ref={contentRef} className="mx-auto flex max-w-3xl flex-col gap-3">
          {denied ? (
            <p className="self-center py-16 text-center text-sm" style={{ color: "var(--fg-text-dim)" }}>
              You can&rsquo;t view this session&rsquo;s transcript. It may be private, or reading other members&rsquo; chats is turned off.
            </p>
          ) : readOnly && noTranscript && items.length === 0 && !firstPrompt ? (
            <p className="self-center py-16 text-center text-sm" style={{ color: "var(--fg-text-dim)" }}>
              {activeHarness === "shell" ? "Shell sessions don\u2019t have a transcript to view read-only." : "No transcript to show yet."}
            </p>
          ) : !readOnly && (showScreen || (noTranscript && items.length === 0 && !firstPrompt)) ? (
            <div className="flex flex-col gap-1">
              <pre
                ref={termRef}
                aria-label={terminalReadOnly ? `${harness} terminal` : `${harness} terminal: click and type to send keys`}
                className="cursor-text overflow-x-auto whitespace-pre rounded-lg border p-3 font-mono text-[12px] leading-[1.35] outline-none"
                onBlur={() => setTermFocused(false)}
                onFocus={() => setTermFocused(true)}
                onKeyDown={terminalReadOnly ? undefined : (e) => { forwardKey(e); }}
                onPaste={terminalReadOnly ? undefined : (e) => { forwardPaste(e); }}
                style={{ background: "var(--fg-tool-bg)", borderColor: termFocused ? "var(--fg-accent)" : "var(--fg-tool-border)", boxShadow: termFocused ? "0 0 0 2px var(--fg-accent-subtle-bg)" : undefined, color: "var(--fg-text)" }}
                tabIndex={terminalReadOnly ? -1 : 0}
              >
                {screen ?? (noTranscript ? `Starting ${harness}…` : "Loading the terminal…")}
              </pre>
              {!terminalReadOnly && (
                <span className="self-end text-[11px]" style={{ color: termFocused ? "var(--fg-accent)" : "var(--fg-text-dim)" }}>
                  {termFocused ? "Typing goes to the terminal · Ctrl+] or click outside to stop" : "Click the terminal to type into it"}
                </span>
              )}
            </div>
          ) : (
            <>
              {beforeCursor && (
                <button className="self-center text-xs transition hover:opacity-70" onClick={() => void loadEarlier()} style={{ color: "var(--fg-text-muted)" }} type="button">Load earlier</button>
              )}
              {!closed && loaded && !shownItems.length && !firstPrompt && !pendingShown.length && status !== "working" && (
                <p className="self-center py-16 text-sm" style={{ color: "var(--fg-text-dim)" }}>New session · {harness}. Ask away.</p>
              )}
              {groupItems(shownItems).map((it) => {
                if (!("group" in it) && foldedReplyIds.has(it.id)) return null;
                // The agent's ```decision-none answer to an unfiled-ask nudge is for the detector, never a bubble.
                if (!("group" in it) && it.role === "assistant" && isDismissalOnly(it.text, { partial: true })) return null;
                if ("group" in it) {
                  const runningInGroup = it.group.filter((t) => typeof t.tool === "object" && t.tool?.status === "running");
                  const lastTool = it.group[it.group.length - 1];
                  return (
                    <details key={it.id} className="rounded-lg border px-3 py-1.5 text-xs" style={{ background: "var(--fg-tool-bg)", borderColor: "var(--fg-tool-border)", color: "var(--fg-tool-text)" }}>
                      <summary className="cursor-pointer select-none">
                        {it.group.length === 1
                          ? `${runningInGroup.length ? "Running · " : ""}${toolLabel(it.group[0].tool ?? null)}`
                          : runningInGroup.length
                            ? `${it.group.length} tool calls · running: ${toolLabel(runningInGroup[runningInGroup.length - 1].tool ?? null)}`
                            : `${it.group.length} tool calls · last: ${toolLabel(lastTool.tool ?? null)}`}
                      </summary>
                      <ul className="mt-1.5 space-y-1 font-mono text-[11px]">
                        {it.group.map((t) => {
                          const st = typeof t.tool === "object" ? t.tool?.status : undefined;
                          return (
                            <li key={t.id} className="flex items-center gap-1.5 truncate">
                              {st === "running" && (
                                <span aria-label="Running" className="h-2 w-2 shrink-0 animate-spin rounded-full border-[1.5px]" style={{ borderColor: "var(--fg-accent)", borderTopColor: "transparent" }} />
                              )}
                              <span className="truncate" style={st === "error" ? { color: "var(--fg-error-text)" } : undefined}>{toolLabel(t.tool ?? null)}</span>
                            </li>
                          );
                        })}
                      </ul>
                    </details>
                  );
                }
                const appMessage = it.role === "user" || it.role === "system" ? appMessageOf(it.text, it.role, it.from ?? null) : null;
                if (appMessage) {
                  const at = shownItems.indexOf(it);
                  const foldedReply = foldedReplies.get(at);
                  // A reminder the agent dismissed with ```decision-none was only between it and the detector: no row at all.
                  if (foldedReply !== undefined && isDismissalOnly(shownItems[foldedReply].text)) return null;
                  return <AppMessageRow key={it.id} message={appMessage} text={it.text} reply={foldedReply === undefined ? undefined : shownItems[foldedReply].text} />;
                }
                if (it.role === "system") {
                  return (
                    <div key={it.id} className="flex items-center gap-2 px-2 py-1">
                      <div className="h-px flex-1" style={{ background: "var(--fg-panel-border)" }} />
                      <span className="text-[10px] uppercase tracking-widest" style={{ color: "var(--fg-text-dim)" }}>{it.text.slice(0, 80)}</span>
                      <div className="h-px flex-1" style={{ background: "var(--fg-panel-border)" }} />
                    </div>
                  );
                }
                if (it.role === "user") {
                  return (
                    <div key={it.id} className="ml-auto max-w-[85%] rounded-2xl border px-4 py-2.5" style={{ background: "var(--fg-user-bg)", borderColor: "var(--fg-user-border)", color: "var(--fg-text)", fontSize: "var(--fg-chat-font-size)" }}>
                      <CollapsibleUserText receiveKey={sentMessageKey(threadId, it.text)} id={`${threadId}:${it.id}`} text={it.text} />
                    </div>
                  );
                }
                const isReadingAloud = Boolean(voice?.readingMessageId && voice.readingMessageId === it.id);
                const showReadAloud = Boolean(voice?.canReadAloud && voice?.readMessageAloud && it.text.trim());
                const reply = (
                  <article key={it.id} className="group/msg rounded-2xl border px-4 py-3" style={{ background: "var(--fg-assistant-bg)", borderColor: "var(--fg-assistant-border)", color: "var(--fg-text)", fontSize: "var(--fg-chat-font-size)" }}>
                    <MarkdownContent content={it.text} />
                    {showReadAloud && (
                      <div className={`mt-1.5 flex items-center gap-1 transition-opacity ${isReadingAloud ? "opacity-100" : "opacity-0 group-hover/msg:opacity-100 focus-within:opacity-100"}`}>
                        <button
                          aria-label={isReadingAloud ? "Stop reading aloud" : "Read aloud"}
                          aria-pressed={isReadingAloud}
                          className={
                            isReadingAloud
                              ? "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium transition hover:opacity-85 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fg-accent)]"
                              : "rounded p-1 transition hover:opacity-70 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fg-accent)]"
                          }
                          data-read-aloud={it.id}
                          data-read-aloud-active={isReadingAloud ? "true" : undefined}
                          onClick={() => voice?.readMessageAloud?.(it.id, it.text)}
                          style={
                            isReadingAloud
                              ? {
                                  borderColor: "var(--fg-accent-subtle-border)",
                                  background: "var(--fg-accent-subtle)",
                                  color: "var(--fg-accent-subtle-text)",
                                }
                              : { color: "var(--fg-text-muted)" }
                          }
                          title={isReadingAloud ? "Stop reading aloud" : "Read aloud"}
                          type="button"
                        >
                          {isReadingAloud ? (
                            <>
                              {Icons.stop}
                              <span>Stop</span>
                            </>
                          ) : (
                            Icons.speaker
                          )}
                        </button>
                      </div>
                    )}
                  </article>
                );
                if (it.id !== archiveLinkFor) return reply;
                return (
                  <Fragment key={it.id}>
                    {reply}
                    <div className="-mt-1 flex items-center justify-end gap-1.5 px-2 text-xs" style={{ color: "var(--fg-text-dim)" }}>
                      {archived && <span>Archived ·</span>}
                      <button className="rounded px-1 py-0.5 underline-offset-2 transition hover:underline focus-visible:outline-2 focus-visible:outline-[var(--fg-accent)]" onClick={onToggleArchive} style={{ color: "var(--fg-text-muted)" }} type="button">
                        {archived ? "Undo" : "Archive this chat"}
                      </button>
                    </div>
                  </Fragment>
                );
              })}
              {firstPrompt && (
                <div className="ml-auto max-w-[85%] rounded-2xl border px-4 py-2.5" style={{ background: "var(--fg-user-bg)", borderColor: "var(--fg-user-border)", color: "var(--fg-text)", fontSize: "var(--fg-chat-font-size)" }}>
                  <CollapsibleUserText sendKey={sentMessageKey(threadId, firstPrompt)} id={`${threadId}:first-prompt`} text={firstPrompt} />
                </div>
              )}
              {pendingShown.map((p) => (
                <div key={p.id} className="ml-auto max-w-[85%] rounded-2xl border px-4 py-2.5" style={{ background: "var(--fg-user-bg)", borderColor: "var(--fg-user-border)", color: "var(--fg-text)", fontSize: "var(--fg-chat-font-size)", opacity: 0.85 }}>
                  <CollapsibleUserText sendKey={sentMessageKey(threadId, p.text)} id={`${threadId}:pending:${p.id}`} text={p.text} />
                </div>
              ))}
              {/* What the harness is doing now: working status, live step checklist, and background tasks. */}
              {!closed && (status === "working" || (firstPrompt && status !== "blocked") || (!firstPrompt && info?.pending_prompt && status !== "blocked")) && (
                <div aria-live="polite" className="flex max-w-full flex-col gap-1.5 self-start rounded-2xl border px-4 py-2.5 text-sm" style={{ background: "var(--fg-assistant-bg)", borderColor: "var(--fg-assistant-border)", color: "var(--fg-text-muted)" }}>
                  <div className="flex items-center gap-2">
                    <span aria-hidden className="h-2.5 w-2.5 shrink-0 animate-spin rounded-full border-[1.5px]" style={{ borderColor: "var(--fg-accent)", borderTopColor: "transparent" }} />
                    <span className="min-w-0 truncate">{status === "working" ? (pickLiveLine(liveSource, livePreview, liveLine) || "Working…") : `Getting ${harness} set up…`}</span>
                    {status === "working" && <span className="hidden shrink-0 text-[11px] md:inline" style={{ color: "var(--fg-text-dim)" }}>esc to interrupt</span>}
                  </div>
                  {status === "working" && liveDetail && (
                    <div className="truncate pl-4 font-mono text-[11px]" style={{ color: "var(--fg-text-dim)" }}>{liveDetail}</div>
                  )}
                  {status === "working" && liveSteps.length > 0 && (
                    <ul className="mt-0.5 space-y-0.5 pl-4 text-xs">
                      {liveSteps.map((step, i) => (
                        <li key={`${i}:${step.title}`} className="flex items-baseline gap-1.5" style={{ color: step.status === "in_progress" ? "var(--fg-text)" : step.status === "failed" ? "var(--fg-error-text)" : "var(--fg-text-dim)" }}>
                          <span aria-hidden className="shrink-0" style={step.status === "in_progress" ? { color: "var(--fg-accent)" } : undefined}>
                            {step.status === "done" ? "✓" : step.status === "in_progress" ? "●" : step.status === "failed" ? "✗" : step.status === "skipped" ? "⊘" : "○"}
                          </span>
                          <span className="min-w-0 truncate">{step.title}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
              {!closed && backgroundCount > 0 && !firstPrompt && status !== "blocked" && (status !== "working" || activeHarness === "agy") && (
                <div
                  aria-live="polite"
                  className="flex max-w-full flex-col gap-2 self-start rounded-2xl border px-4 py-2.5 text-sm"
                  style={{ background: "var(--fg-assistant-bg)", borderColor: "var(--fg-assistant-border)", color: "var(--fg-text-muted)" }}
                >
                  <div className="flex items-center gap-2">
                    <span aria-hidden className="h-2.5 w-2.5 shrink-0 animate-spin rounded-full border-[1.5px]" style={{ borderColor: "var(--fg-accent)", borderTopColor: "transparent" }} />
                    <span className="min-w-0 truncate">
                      {backgroundCount === 1 && backgroundEntries[0]?.title
                        ? `Running in background · ${backgroundEntries[0].title}`
                        : shellsPreview(backgroundCount, activeHarness)}
                    </span>
                    <span className="ml-1 flex shrink-0 items-center gap-2 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
                      {backgroundEntries.length > 0 && (
                        <button
                          className="underline-offset-2 transition hover:underline"
                          onClick={() => setBgExpanded((v) => !v)}
                          style={{ color: "var(--fg-text-muted)" }}
                          type="button"
                        >
                          {bgExpanded ? "Hide" : "Details"}
                        </button>
                      )}
                      {onOpenTerminal && (
                        <button
                          className="underline-offset-2 transition hover:underline"
                          onClick={onOpenTerminal}
                          style={{ color: "var(--fg-text-muted)" }}
                          type="button"
                        >
                          Terminal
                        </button>
                      )}
                    </span>
                  </div>
                  {bgExpanded && backgroundEntries.length > 0 && (
                    <div className="space-y-2 border-t pt-2 text-xs" style={{ borderColor: "var(--fg-panel-border)" }}>
                      {backgroundEntries.map((task) => (
                        <div key={task.key} className="space-y-1">
                          <div className="flex items-baseline justify-between gap-3">
                            <span className="min-w-0 truncate font-medium" style={{ color: "var(--fg-text)" }}>{task.title}</span>
                            <span className="shrink-0 text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
                              {[task.startedAt, task.status].filter(Boolean).join(" · ")}
                            </span>
                          </div>
                          {task.command && (
                            <pre
                              className="max-h-36 overflow-auto whitespace-pre-wrap break-all rounded-md border p-2 font-mono text-[11px]"
                              style={{ background: "var(--fg-tool-bg)", borderColor: "var(--fg-tool-border)", color: "var(--fg-tool-text)" }}
                            >
                              {task.command}
                            </pre>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {!readOnly && dialogUp && (
                <QuestionCard
                  choice={choice}
                  dialog={dialog}
                  focusComposer={() => composerRef.current?.focus()}
                  harness={harness}
                  onAction={dialogAction}
                  openTerminal={onOpenTerminal}
                  refresh={loadInfo}
                />
              )}
              {closed && (
                <div className="flex items-center gap-2 px-2 py-1">
                  <div className="h-px flex-1" style={{ background: "var(--fg-panel-border)" }} />
                  <span className="text-[10px] uppercase tracking-widest" style={{ color: "var(--fg-text-dim)" }}>{harness} session ended</span>
                  <div className="h-px flex-1" style={{ background: "var(--fg-panel-border)" }} />
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {!readOnly && notice}
      {/* Composer, or the resume choice once the session has ended; a reader gets neither */}
      {readOnly ? (
        <>
          {pausedVoiceBanner && (
            <div className="shrink-0 px-2 pt-2 md:px-4" style={{ background: "var(--fg-composer-bg)" }}>
              {pausedVoiceBanner}
            </div>
          )}
          {readOnlyBar}
        </>
      ) : closed ? (
        <>
          {pausedVoiceBanner && (
            <div className="shrink-0 px-2 pt-2 md:px-4" style={{ background: "var(--fg-composer-bg)" }}>
              {pausedVoiceBanner}
            </div>
          )}
          <EndedSession
            harness={harness}
            onNewChat={onNewChat}
            onOpenThread={onOpenThread}
            onResumed={() => { updatePendingSends([], threadId); liveCursor.current = null; loadInfo(); void loadTail({ force: true }); }}
            threadId={threadId}
          />
        </>
      ) : (
      <div
        className="shrink-0 px-2 py-2 md:px-4 md:py-3"
        onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
        onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragging(true); } }}
        onDrop={(e) => { if (!e.dataTransfer.files.length) return; e.preventDefault(); setDragging(false); setError(attach.add(e.dataTransfer.files)); }}
        style={{ background: "var(--fg-composer-bg)", paddingBottom: "max(0.5rem, env(safe-area-inset-bottom))" }}
      >
        {pausedVoiceBanner}
        {voice && <VoiceOrbDock agentName={agentName ?? harness} voice={voice} />}
        <div className="mx-auto max-w-3xl rounded-2xl border p-2 md:p-3" style={{ borderColor: dragging ? "var(--fg-accent)" : "var(--fg-panel-border)", background: "var(--fg-input-bg)", boxShadow: dragging ? "0 0 0 2px var(--fg-accent-subtle-bg)" : undefined }}>
          <GitHubLend threadId={threadId} />
          {error && <div className="mb-1.5 text-xs" style={{ color: "var(--fg-error-text)" }}>{error}</div>}
          <UnsentMessages draftKey={sessionDraftKey(threadId)} onRestore={restoreUnsent} />
          {dragging && <div className="mb-1.5 text-xs" style={{ color: "var(--fg-accent)" }}>Drop files to attach</div>}
          <RecordingBar recorder={screenRecorder} />
          <SessionFileChips files={attach.files} onRemove={attach.remove} />
          <input ref={fileInputRef} className="hidden" multiple onChange={(e) => { if (e.target.files?.length) setError(attach.add(e.target.files)); e.target.value = ""; }} type="file" />
          <textarea
            aria-label={`Message ${harness}`}
            className="-mt-1 w-full resize-none bg-transparent leading-7 outline-none"
            disabled={closed}
            onChange={(e) => setDraft(e.target.value)}
            onPaste={(e) => {
              // Copied cells or rich text bring a picture of themselves too; the text wins then.
              if (e.clipboardData.files.length && !e.clipboardData.getData("text/plain")) {
                e.preventDefault();
                setError(attach.add(e.clipboardData.files));
                return;
              }
              if (e.clipboardData.files.length || !pastesRef.current) return;
              // Long text collapses to a placeholder, expanded at send.
              const chip = collapsePaste(pastesRef.current, e.clipboardData.getData("text/plain"));
              if (!chip) return;
              e.preventDefault();
              const el = e.currentTarget;
              const start = el.selectionStart ?? draft.length;
              const end = el.selectionEnd ?? start;
              setDraft((d) => d.slice(0, start) + chip + d.slice(end));
              requestAnimationFrame(() => { el.selectionStart = el.selectionEnd = start + chip.length; });
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); }
            }}
            placeholder={closed ? "This session has ended." : answerable ? (choice?.freeText != null ? "Or type a custom answer here…" : "Type a message to chat about this instead…") : route === "refuse" ? "Pick an option above to answer the question…" : status === "working" ? `Steer ${harness}… (sent while it works)` : contextNearlyFull(pane?.context) ? "Context nearly full: /clear or /compact" : `Message ${harness}…`}
            ref={composerRef}
            rows={1}
            style={{ overflow: "hidden", color: "var(--fg-input-text)", fontFamily: "var(--fg-chat-font)", fontSize: "var(--fg-chat-font-size)" }}
            value={draft}
          />
          <div className="mt-1 flex items-center justify-end gap-2">
            <span className="mr-auto flex min-w-0 items-center gap-2">
              <AttachButton className="-ml-1.5 flex h-11 w-11 shrink-0 items-center justify-center rounded transition hover:opacity-70 [&>svg]:h-5 [&>svg]:w-5 md:-ml-2 md:h-8 md:w-8 md:[&>svg]:h-4 md:[&>svg]:w-4" disabled={closed || attach.files.length >= MAX_SESSION_FILES} onAttachFiles={() => fileInputRef.current?.click()} recorder={screenRecorder} style={{ color: "var(--fg-text-muted)" }} title="Attach files (or paste / drop them)" />
              {overLimit
                ? <span className="text-[11px]" role="alert" style={{ color: "var(--fg-error-text)" }}>{tooLongText(draftChars, maxChars, answerable ? "Answer" : "Message")}</span>
                : draftChars >= maxChars * COUNTER_FROM && <span className="text-[11px] tabular-nums" style={{ color: "var(--fg-text-dim)" }}>{formatCount(draftChars)} / {formatCount(maxChars)} characters</span>}
              {/\n/.test(expanded) && <span className="text-[11px]" style={{ color: "var(--fg-text-dim)" }}>Sent as one line: line breaks become spaces.</span>}
            </span>
            <ContextMeter context={pane?.context} />
            <ComposerActions
              dictation={dictation}
              voice={voice}
              disabled={closed}
              hasContent={!!draft.trim() || attach.ready.length > 0}
              onSend={() => void send()}
              onStop={!closed && status === "working" ? () => { if (voice?.active) voice.bargeIn({ skipStopGeneration: true }); void stopTurn(); } : undefined}
              sendDisabled={sending || !!pendingStart?.starting || attach.uploading || attach.failed || overLimit}
              sending={sending}
              stopping={stopping}
            />
          </div>
        </div>
      </div>
      )}
    </div>
  );
}

type EndedSummary = {
  harness: string;
  model: string | null;
  resumable: boolean;
  context_tokens: number | null;
  context_window: number | null;
  last_activity_at: string | null;
};


function ago(iso: string | null): string | null {
  if (!iso) return null;
  const min = Math.floor((Date.now() - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(min) || min < 0) return null;
  if (min < 60) return `${Math.max(1, min)}m ago`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

/**
 * An ended session reads as history. Resuming is opt-in, because it reopens
 * the terminal with the whole conversation loaded back into context; a new
 * chat is the cheaper choice for something unrelated.
 */
function EndedSession({ threadId, harness, onResumed, onNewChat, onOpenThread }: {
  threadId: string;
  harness: string;
  onResumed: () => void;
  onNewChat?: () => void;
  onOpenThread?: (threadId: string) => void;
}) {
  const [summary, setSummary] = useState<EndedSummary | null>(null);
  const [summaryFailed, setSummaryFailed] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The chat that already runs this session, when a resume found one.
  const [openIn, setOpenIn] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/sessions/${threadId}/summary`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (!cancelled) { setSummary(d); setSummaryFailed(!d); } })
      .catch(() => { if (!cancelled) setSummaryFailed(true); });
    return () => { cancelled = true; };
  }, [threadId]);

  const resume = async () => {
    setResuming(true);
    setError(null);
    setOpenIn(null);
    try {
      const res = await fetch(`/api/sessions/${threadId}/resume`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId: `resume-${Date.now()}` }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (body?.code === "session_open_elsewhere" && typeof body.thread_id === "string") setOpenIn(body.thread_id);
        throw new Error(body?.error || `HTTP ${res.status}`);
      }
      forgetSession(threadId);
      onResumed();
    } catch (err) {
      setError((err as Error).message || "Couldn't resume the session");
      setResuming(false);
    }
  };

  const tokens = summary?.context_tokens ?? null;
  const meta = [
    summary?.model,
    ago(summary?.last_activity_at ?? null) ? `last active ${ago(summary?.last_activity_at ?? null)}` : null,
    tokens ? `~${compactTokens(tokens)}${summary?.context_window ? ` of ${compactTokens(summary.context_window)}` : ""} tokens in context` : null,
  ].filter(Boolean).join(" · ");

  return (
    <div className="shrink-0 px-2 py-2 md:px-4 md:py-3" style={{ background: "var(--fg-composer-bg)", paddingBottom: "max(0.5rem, env(safe-area-inset-bottom))" }}>
      <div className="mx-auto max-w-3xl rounded-2xl border p-3" role="region" aria-label="Session ended" style={{ borderColor: "var(--fg-panel-border)", background: "var(--fg-input-bg)" }}>
        <div className="text-sm font-medium" style={{ color: "var(--fg-text)" }}>This {harness} session has ended</div>
        {meta && <div className="mt-0.5 text-xs" style={{ color: "var(--fg-text-muted)" }}>{meta}</div>}
        {summaryFailed && <div className="mt-0.5 text-xs" style={{ color: "var(--fg-text-muted)" }}>Couldn&apos;t read the session&apos;s details.</div>}
        <p className="mt-2 text-xs leading-5" style={{ color: "var(--fg-text-muted)" }}>
          {summary?.resumable === false
            ? "There's no saved log to resume from. The transcript above is read-only."
            : `Resuming reopens the terminal with this whole conversation loaded${tokens ? ` (~${compactTokens(tokens)} tokens)` : ""}. For something new, a fresh chat is cheaper.`}
        </p>
        {error && <div className="mt-2 text-xs" style={{ color: "var(--fg-error-text)" }}>{error}</div>}
        <div className="mt-3 flex flex-wrap gap-2">
          {openIn && onOpenThread && (
            <button
              className="rounded-lg px-3 py-1.5 text-sm font-medium transition hover:opacity-90"
              onClick={() => onOpenThread(openIn)}
              style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
              type="button"
            >
              Open that chat
            </button>
          )}
          {summary?.resumable !== false && !(openIn && onOpenThread) && (
            <button
              className="rounded-lg px-3 py-1.5 text-sm font-medium transition hover:opacity-90 disabled:opacity-60"
              disabled={resuming || (!summary && !summaryFailed)}
              onClick={() => void resume()}
              style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
              type="button"
            >
              {resuming ? "Resuming…" : "Resume session"}
            </button>
          )}
          {onNewChat && (
            <button
              className="rounded-lg border px-3 py-1.5 text-sm transition hover:opacity-80"
              onClick={onNewChat}
              style={{ borderColor: "var(--fg-panel-border)", color: "var(--fg-text)" }}
              type="button"
            >
              New chat
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function SessionFileChips({ files, onRemove }: { files: SessionFile[]; onRemove: (key: string) => void }) {
  if (!files.length) return null;
  return (
    <div className="mb-2 flex flex-wrap gap-2">
      {files.map((f) => (
        <div key={f.key} className="relative flex max-w-[14rem] items-center gap-2 rounded-lg border py-1 pl-1 pr-7 text-xs" style={{ borderColor: f.status === "error" ? "var(--fg-error-text)" : "var(--fg-panel-border)", background: "var(--fg-panel)" }} title={f.error || f.name}>
          {f.previewUrl
            ? <img alt="" className="h-9 w-9 rounded object-cover" src={f.previewUrl} style={{ opacity: f.status === "uploading" ? 0.5 : 1 }} />
            : <span className="flex h-9 w-9 items-center justify-center rounded" style={{ background: "var(--fg-elevated)", color: "var(--fg-text-muted)" }}>{Icons.paperclip}</span>}
          <span className="min-w-0">
            <span className="block truncate" style={{ color: "var(--fg-text)" }}>{f.name}</span>
            <span className="block truncate" style={{ color: f.status === "error" ? "var(--fg-error-text)" : "var(--fg-text-dim)" }}>{f.status === "uploading" ? "Uploading…" : f.status === "error" ? f.error : f.note ?? "Ready"}</span>
          </span>
          <button aria-label={`Remove ${f.name}`} className="absolute right-1 top-1 rounded p-0.5 transition hover:opacity-70 [&>svg]:h-3.5 [&>svg]:w-3.5" onClick={() => onRemove(f.key)} style={{ color: "var(--fg-text-muted)" }} type="button">{Icons.close}</button>
        </div>
      ))}
    </div>
  );
}
