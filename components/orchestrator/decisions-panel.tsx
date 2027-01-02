"use client";

/**
 * Orchestrator Decisions & Managed Workers workspace view.
 *
 * Adaptive Focus (1-card swipe deck) <-> List (click-to-expand 1-3-1 queue)
 * above a collapsible Managed Workers list with per-worker /done and archive
 * (offered only while a worker is idle).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { userGet, userSet } from "@/lib/user-storage";
import { applyOpenDecisionsUpdate, forgetDecisions, getCachedDecisions, getDecisionsCacheGeneration, getDecisionsThreadGeneration, setCachedDecisions } from "@/lib/decisions-cache";
import { resolveDecisionClient } from "@/lib/orchestrator/resolve-client";
import type { ManagedWorker, OrchestratorDecision } from "@/lib/orchestrator/store";
import { modelEffortBadge } from "@/lib/orchestrator/badge";
import { FOCUS_DECISION_EVENT } from "./decision-chip";

type ViewMode = "focus" | "list";
type FilterTab = "open" | "resolved";

const VIEW_MODE_STORAGE = "agents-decisions-view-mode";
const WORKERS_COLLAPSED_STORAGE = "agents-managed-workers-collapsed";

function stampMs(stamp: string): number {
  return Date.parse(/^\d{4}-\d{2}-\d{2} /.test(stamp) ? `${stamp.replace(" ", "T")}Z` : stamp);
}

function compactAge(stamp: string): string {
  const t = stampMs(stamp);
  if (Number.isNaN(t)) return "";
  const mins = Math.max(0, Math.floor((Date.now() - t) / 60_000));
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

const WORKER_DOT: Record<ManagedWorker["status"], string> = {
  blocked: "var(--fg-state-attention)",
  working: "var(--fg-accent)",
  idle: "#22C55E",
  ended: "var(--fg-text-dim)",
  chat: "var(--fg-text-muted)",
};

const RESOLVED_LABEL: Partial<Record<OrchestratorDecision["status"], string>> = {
  resolved_in_chat: "✓ Resolved in chat",
  expired: "Expired",
  dismissed: "Dismissed",
};

const VIA_LABEL: Record<string, string> = { card: "card", swipe: "swipe", chat: "chat", api: "API", voice: "voice" };

function resolvedWhen(d: OrchestratorDecision): string {
  const t = stampMs(d.resolvedAt ?? d.updatedAt);
  if (Number.isNaN(t)) return "";
  return new Date(t).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

const WORKER_LABEL: Record<ManagedWorker["status"], string> = {
  blocked: "Needs input",
  working: "Working",
  idle: "Idle",
  ended: "Session ended",
  chat: "Chat",
};

// Rows needing a person sort first.
const WORKER_ORDER: Record<ManagedWorker["status"], number> = { blocked: 0, working: 1, idle: 2, chat: 3, ended: 4 };

export type DecisionFocusTarget = { threadId?: string; id?: string; sourceKey?: string; seq?: number; nonce: number };

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export const ACTION_CARD_BUTTON_LABELS = {
  done: "I did it",
  snooze: "I'll do it later",
  chat: "Chat about this",
  dismiss: "Dismiss",
} as const;

export function actionCardChatPrefill(seq: number, title: string): string {
  return `Re: Decision #${seq} (${title}): `;
}

export function ActionCardButtons({
  canRespond,
  isBusy,
  onDone,
  onSnooze,
  onChat,
  onDismiss,
}: {
  canRespond: boolean;
  isBusy: boolean;
  onDone: () => void;
  onSnooze: () => void;
  onChat?: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
      <button
        className="flex-1 rounded-lg px-3 py-2 text-xs font-semibold transition hover:brightness-110 disabled:opacity-50"
        disabled={isBusy || !canRespond}
        onClick={onDone}
        style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
        type="button"
      >
        {isBusy ? "Routing…" : ACTION_CARD_BUTTON_LABELS.done}
      </button>
      <button
        className="rounded-lg border px-2.5 py-2 text-xs font-medium transition hover:border-[var(--fg-accent)]"
        onClick={onSnooze}
        style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text-secondary)" }}
        title="Snooze for 2 hours"
        type="button"
      >
        {ACTION_CARD_BUTTON_LABELS.snooze}
      </button>
      {onChat && (
        <button
          className="rounded-lg border px-2.5 py-2 text-xs font-medium transition hover:border-[var(--fg-accent)]"
          onClick={onChat}
          style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text-secondary)" }}
          type="button"
        >
          {ACTION_CARD_BUTTON_LABELS.chat}
        </button>
      )}
      <button
        className="rounded-lg px-2 py-2 text-xs transition hover:opacity-80 disabled:opacity-50"
        disabled={isBusy || !canRespond}
        onClick={onDismiss}
        style={{ color: "var(--fg-text-muted)" }}
        title="Close with no follow-up"
        type="button"
      >
        {ACTION_CARD_BUTTON_LABELS.dismiss}
      </button>
    </div>
  );
}

export function DecisionsPanel({
  threadId,
  refreshKey,
  focusTarget,
  onFocusConsumed,
  narrow,
  onOpenThread,
  onDiscussDecision,
  onSendChatMessage,
  onPendingCountChange,
  onCardAction,
  agentNoun = "the orchestrator",
  withWorkers = true,
  cacheScopeKey,
}: {
  threadId: string | null;
  refreshKey?: string;
  focusTarget?: DecisionFocusTarget | null;
  onFocusConsumed?: (nonce: number) => void;
  narrow?: boolean;
  onOpenThread?: (workerThreadId: string) => void;
  onDiscussDecision?: (prefill: string) => void;
  /** Plain Chat delivery callback (when thread has no live harness session). */
  onSendChatMessage?: (text: string) => void | Promise<void>;
  onPendingCountChange?: (count: number) => void;
  /** The user acted on a card here (answered, handed off, snoozed): keep this view open to show the result. */
  onCardAction?: () => void;
  /** Who reads the answers: "the orchestrator" (default) or, in a plain session chat, "the agent". */
  agentNoun?: string;
  /** Load managed workers too (orchestrator flag); off, only decisions are fetched. */
  withWorkers?: boolean;
  /** Auth/access scope key; changing between non-null scopes clears state and reloads. */
  cacheScopeKey?: string | null;
}) {
  const initialCache = useRef(threadId ? getCachedDecisions<OrchestratorDecision, ManagedWorker>(threadId) : null);
  const [openDecisions, setOpenDecisions] = useState<OrchestratorDecision[]>(() => initialCache.current?.openItems ?? []);
  const [resolvedDecisions, setResolvedDecisions] = useState<OrchestratorDecision[]>(() => initialCache.current?.resolvedItems ?? []);
  const [resolvedLoaded, setResolvedLoaded] = useState(() => initialCache.current?.resolvedLoaded ?? false);
  const [resolvedLoading, setResolvedLoading] = useState(false);
  const [resolvedCount, setResolvedCount] = useState(() => initialCache.current?.resolvedCount ?? 0);
  const [workers, setWorkers] = useState<ManagedWorker[]>(() => initialCache.current?.workers ?? []);
  const [loading, setLoading] = useState(() => Boolean(threadId && !initialCache.current));
  const loadedThreadRef = useRef<string | null>(initialCache.current ? threadId : null);
  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const resolvedSeqRef = useRef(0);
  const resolvedLoadedRef = useRef(resolvedLoaded);
  resolvedLoadedRef.current = resolvedLoaded;
  const lastFocusNonceRef = useRef<number | null>(null);
  const prevThreadIdRef = useRef(threadId);
  const resolvedFetchNonceRef = useRef<number | null>(null);
  const [mode, setMode] = useState<ViewMode>(narrow ? "focus" : "list");
  const [tab, setTab] = useState<FilterTab>("open");
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [deckIndex, setDeckIndex] = useState(0);
  const [evidenceOpen, setEvidenceOpen] = useState<Record<string, boolean>>({});
  const [workersCollapsed, setWorkersCollapsed] = useState(false);
  const [resolvedOpenId, setResolvedOpenId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [wrapUpBusy, setWrapUpBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; undoId?: string } | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Restore user's preferred desktop mode after hydration.
  useEffect(() => {
    if (narrow) { setMode("focus"); return; }
    try {
      const saved = userGet(VIEW_MODE_STORAGE);
      if (saved === "focus" || saved === "list") setMode(saved);
    } catch { /* storage blocked */ }
  }, [narrow]);

  useEffect(() => {
    try { setWorkersCollapsed(userGet(WORKERS_COLLAPSED_STORAGE) === "1"); } catch { /* storage blocked */ }
  }, []);

  const toggleWorkersCollapsed = () => {
    setWorkersCollapsed((prev) => {
      try { userSet(WORKERS_COLLAPSED_STORAGE, prev ? "0" : "1"); } catch { /* ignore */ }
      return !prev;
    });
  };

  const setAndSaveMode = (next: ViewMode) => {
    setMode(next);
    if (!narrow) {
      try { userSet(VIEW_MODE_STORAGE, next); } catch { /* ignore */ }
    }
  };

  const flash = useCallback((text: string, undoId?: string) => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    setNotice({ text, undoId });
    noticeTimer.current = setTimeout(() => setNotice(null), 6500);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
    };
  }, []);

  const handleDenied = useCallback((reqThread: string) => {
    loadSeqRef.current += 1;
    resolvedSeqRef.current += 1;
    forgetDecisions(reqThread);
    setOpenDecisions([]);
    setResolvedDecisions([]);
    setResolvedLoaded(false);
    resolvedLoadedRef.current = false;
    setResolvedCount(0);
    setWorkers([]);
    setLoading(false);
    setResolvedLoading(false);
    onPendingCountChange?.(0);
  }, [onPendingCountChange]);

  const loadResolved = useCallback(async () => {
    const reqThread = threadId;
    if (!reqThread) return;
    const gen = getDecisionsCacheGeneration();
    const tGen = getDecisionsThreadGeneration(reqThread);
    const seq = ++resolvedSeqRef.current;
    if (!resolvedLoadedRef.current) setResolvedLoading(true);
    try {
      const res = await fetch(`/api/orchestrator/decisions?threadId=${encodeURIComponent(reqThread)}&status=resolved`);
      if (!mountedRef.current || gen !== getDecisionsCacheGeneration() || tGen !== getDecisionsThreadGeneration(reqThread) || threadIdRef.current !== reqThread || seq !== resolvedSeqRef.current) return;
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        handleDenied(reqThread);
        return;
      }
      if (res.ok) {
        const data = (await res.json()) as { items?: OrchestratorDecision[] };
        if (!mountedRef.current || gen !== getDecisionsCacheGeneration() || tGen !== getDecisionsThreadGeneration(reqThread) || threadIdRef.current !== reqThread || seq !== resolvedSeqRef.current) return;
        const items = data.items ?? [];
        const stored = setCachedDecisions<OrchestratorDecision, ManagedWorker>(reqThread, {
          resolvedItems: items,
          resolvedLoaded: true,
          resolvedCount: items.length,
        }, gen, tGen);
        if (!stored) return;
        setResolvedDecisions(items);
        setResolvedCount(items.length);
        setResolvedLoaded(true);
        resolvedLoadedRef.current = true;
      }
    } finally {
      if (mountedRef.current && seq === resolvedSeqRef.current) setResolvedLoading(false);
    }
  }, [threadId, handleDenied]);

  const load = useCallback(async () => {
    const reqThread = threadId;
    if (!reqThread) {
      setOpenDecisions([]);
      setResolvedDecisions([]);
      setResolvedLoaded(false);
      resolvedLoadedRef.current = false;
      setResolvedCount(0);
      setWorkers([]);
      setLoading(false);
      onPendingCountChange?.(0);
      return;
    }
    const gen = getDecisionsCacheGeneration();
    const tGen = getDecisionsThreadGeneration(reqThread);
    const seq = ++loadSeqRef.current;
    try {
      const [decRes, workRes] = await Promise.all([
        fetch(`/api/orchestrator/decisions?threadId=${encodeURIComponent(reqThread)}&status=open`),
        withWorkers ? fetch(`/api/orchestrator/workers?threadId=${encodeURIComponent(reqThread)}`) : Promise.resolve(null),
      ]);
      if (!mountedRef.current || gen !== getDecisionsCacheGeneration() || tGen !== getDecisionsThreadGeneration(reqThread) || threadIdRef.current !== reqThread || seq !== loadSeqRef.current) return;
      if (
        decRes.status === 401 || decRes.status === 403 || decRes.status === 404
        || (workRes && (workRes.status === 401 || workRes.status === 403 || workRes.status === 404))
      ) {
        handleDenied(reqThread);
        return;
      }
      let nextOpenItems: OrchestratorDecision[] | undefined;
      let nextResolvedCount: number | undefined;
      let nextWorkers: ManagedWorker[] | undefined;
      if (decRes.ok) {
        const data = (await decRes.json()) as { items?: OrchestratorDecision[]; resolvedCount?: number };
        if (!mountedRef.current || gen !== getDecisionsCacheGeneration() || tGen !== getDecisionsThreadGeneration(reqThread) || threadIdRef.current !== reqThread || seq !== loadSeqRef.current) return;
        nextOpenItems = data.items ?? [];
        if (typeof data.resolvedCount === "number") nextResolvedCount = data.resolvedCount;
      }
      if (workRes?.ok) {
        const data = (await workRes.json()) as { items?: ManagedWorker[] };
        if (!mountedRef.current || gen !== getDecisionsCacheGeneration() || tGen !== getDecisionsThreadGeneration(reqThread) || threadIdRef.current !== reqThread || seq !== loadSeqRef.current) return;
        nextWorkers = data.items ?? [];
      }
      const applied = applyOpenDecisionsUpdate<OrchestratorDecision, ManagedWorker>(reqThread, {
        ...(nextOpenItems !== undefined ? { openItems: nextOpenItems } : {}),
        ...(nextResolvedCount !== undefined ? { resolvedCount: nextResolvedCount } : {}),
        ...(nextWorkers !== undefined ? { workers: nextWorkers } : {}),
        tab: tabRef.current,
        fetchedAt: Date.now(),
      }, gen, tGen);
      if (!applied) return;
      const { entry } = applied;
      if (nextOpenItems !== undefined) {
        setOpenDecisions(entry.openItems);
        const isOpen = (d: OrchestratorDecision) => (d.status === "pending" || d.status === "resolving") && !d.awaitingOrchestrator && !d.snoozed;
        onPendingCountChange?.(entry.openItems.filter(isOpen).length);
        setExpandedId((prev) => (prev && entry.openItems.some((d) => d.id === prev && isOpen(d)) ? prev : (entry.openItems.find(isOpen)?.id ?? null)));
      }
      if (nextResolvedCount !== undefined) {
        setResolvedCount(entry.resolvedCount);
        setResolvedLoaded(entry.resolvedLoaded);
        resolvedLoadedRef.current = entry.resolvedLoaded;
        if (applied.resolvedInvalidated) setResolvedDecisions([]);
      }
      if (nextWorkers !== undefined) {
        setWorkers(entry.workers);
      }
      loadedThreadRef.current = reqThread;
      if (tabRef.current === "resolved") {
        void loadResolved();
      }
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
    }
  }, [threadId, onPendingCountChange, withWorkers, loadResolved, handleDenied]);

  // Scope/user change while mounted: clear displayed private state immediately and reload under the new scope.
  const prevScopeRef = useRef<string | null | undefined>(cacheScopeKey);
  useEffect(() => {
    const prev = prevScopeRef.current;
    if (prev === cacheScopeKey) return;
    prevScopeRef.current = cacheScopeKey;
    if (prev === null || prev === undefined) return;
    loadSeqRef.current += 1;
    resolvedSeqRef.current += 1;
    loadedThreadRef.current = null;
    setOpenDecisions([]);
    setResolvedDecisions([]);
    setResolvedLoaded(false);
    resolvedLoadedRef.current = false;
    setResolvedCount(0);
    setWorkers([]);
    setResolvedLoading(false);
    onPendingCountChange?.(0);
    if (cacheScopeKey !== null && threadId) {
      setLoading(true);
      void load();
    } else {
      setLoading(false);
    }
  }, [cacheScopeKey, threadId, load, onPendingCountChange]);

  useEffect(() => {
    if (prevThreadIdRef.current !== threadId) {
      prevThreadIdRef.current = threadId;
      setTab("open");
      tabRef.current = "open";
      setResolvedOpenId(null);
      setExpandedId(null);
      setDeckIndex(0);
      lastFocusNonceRef.current = null;
      resolvedFetchNonceRef.current = null;
    }
    const cached = threadId ? getCachedDecisions<OrchestratorDecision, ManagedWorker>(threadId) : null;
    if (loadedThreadRef.current !== threadId) {
      if (cached) {
        setOpenDecisions(cached.openItems);
        setResolvedDecisions(cached.resolvedItems);
        setResolvedLoaded(cached.resolvedLoaded);
        resolvedLoadedRef.current = cached.resolvedLoaded;
        setResolvedCount(cached.resolvedCount);
        setWorkers(cached.workers);
        setLoading(false);
        loadedThreadRef.current = threadId;
      } else {
        setLoading(Boolean(threadId));
      }
    }
    void load();
  }, [load, refreshKey, threadId]);

  useEffect(() => {
    if (tab === "resolved" && !resolvedLoaded && threadId) {
      void loadResolved();
    }
  }, [tab, resolvedLoaded, threadId, loadResolved]);

  const decisions = useMemo(() => [...openDecisions, ...resolvedDecisions], [openDecisions, resolvedDecisions]);
  // Cards answered from chat wait on the orchestrator, and snoozed action cards wait out their snooze, out of the open queue.
  const openList = openDecisions.filter((d) => (d.status === "pending" || d.status === "resolving") && !d.awaitingOrchestrator && !d.snoozed);
  const awaitingList = openDecisions.filter((d) => d.awaitingOrchestrator);
  const snoozedList = openDecisions.filter((d) => d.snoozed && !d.awaitingOrchestrator);
  const nextSnoozeEnd = snoozedList.reduce<string | null>((a, d) => (d.snoozedUntil && (!a || d.snoozedUntil < a) ? d.snoozedUntil : a), null);
  const resolvedList = resolvedDecisions;
  const activeWorkers = workers.filter((w) => !w.archived);
  const hasResolving = openDecisions.some((d) => d.status === "resolving");

  // Poll while any card is mid-delivery so both settlement and revert-on-error appear immediately.
  useEffect(() => {
    if (!hasResolving || !threadId) return;
    const t = setInterval(() => { void load(); }, 1500);
    return () => clearInterval(t);
  }, [hasResolving, threadId, load]);

  // Reload when the next snooze ends so the card comes back on its own.
  useEffect(() => {
    if (!nextSnoozeEnd || !threadId) return;
    const ms = Math.max(1_000, Date.parse(nextSnoozeEnd) - Date.now() + 1_000);
    const t = setTimeout(() => { void load(); }, Math.min(ms, 2 ** 31 - 1));
    return () => clearTimeout(t);
  }, [nextSnoozeEnd, threadId, load]);

  // Clamp deckIndex whenever openList shrinks.
  const safeDeckIdx = openList.length > 0 ? Math.min(deckIndex, openList.length - 1) : 0;
  const currentCard = openList[safeDeckIdx] ?? null;

  const applyFocusTarget = useCallback((
    detail: { threadId?: string; id?: string; sourceKey?: string; seq?: number },
    opts?: { allowLoadResolved?: boolean },
  ): "matched" | "loading_resolved" | "not_found" => {
    if (detail.threadId && detail.threadId !== threadId) return "not_found";
    const exact = decisions.find((d) =>
      (detail.id && d.id === detail.id)
      || (detail.sourceKey && d.sourceKey === detail.sourceKey)
      || (detail.seq && d.seq === detail.seq),
    );
    // Unkeyed fences are stored as msg_<message>_<hash>; a chip only knows the hash, so prefer an open copy.
    const hashed = !exact && detail.sourceKey
      ? decisions.filter((d) => d.sourceKey?.startsWith("msg_") && d.sourceKey.endsWith(`_${detail.sourceKey}`))
      : [];
    const match = exact ?? hashed.find((d) => d.status === "pending" || d.status === "resolving") ?? hashed[hashed.length - 1];
    if (!match) {
      if (opts?.allowLoadResolved && !resolvedLoadedRef.current && threadId) {
        void loadResolved();
        return "loading_resolved";
      }
      return "not_found";
    }
    if (match.status === "pending" || match.status === "resolving") {
      setTab("open");
      setExpandedId(match.id);
      const idx = openList.findIndex((d) => d.id === match.id);
      if (idx >= 0) setDeckIndex(idx);
    } else {
      setTab("resolved");
      setResolvedOpenId(match.id);
    }
    return "matched";
  }, [decisions, openList, threadId, loadResolved]);

  // Focus a card requested via parent prop (survives mounting when the panel was closed).
  useEffect(() => {
    if (!focusTarget || focusTarget.nonce === lastFocusNonceRef.current) return;
    if (focusTarget.threadId && focusTarget.threadId !== threadId) {
      lastFocusNonceRef.current = focusTarget.nonce;
      onFocusConsumed?.(focusTarget.nonce);
      return;
    }
    if (loading || resolvedLoading) return;
    const alreadyTriedResolved = resolvedFetchNonceRef.current === focusTarget.nonce;
    const outcome = applyFocusTarget(focusTarget, { allowLoadResolved: !alreadyTriedResolved });
    if (outcome === "loading_resolved") {
      resolvedFetchNonceRef.current = focusTarget.nonce;
      return;
    }
    lastFocusNonceRef.current = focusTarget.nonce;
    resolvedFetchNonceRef.current = null;
    onFocusConsumed?.(focusTarget.nonce);
  }, [focusTarget, threadId, loading, resolvedLoading, applyFocusTarget, onFocusConsumed]);

  // Also listen directly if already mounted standalone (without parent focusTarget management).
  useEffect(() => {
    if (onFocusConsumed) return;
    const onFocusEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ threadId?: string; id?: string; sourceKey?: string; seq?: number }>).detail;
      if (detail) applyFocusTarget(detail, { allowLoadResolved: !loading });
    };
    window.addEventListener(FOCUS_DECISION_EVENT, onFocusEvent);
    return () => window.removeEventListener(FOCUS_DECISION_EVENT, onFocusEvent);
  }, [applyFocusTarget, loading, onFocusConsumed]);

  const resolve = useCallback(async (d: OrchestratorDecision, chosenIndex: number, via: "card" | "swipe" = "card", handoff = false) => {
    if (busyId) return;
    setBusyId(d.id);
    try {
      const result = await resolveDecisionClient({
        decisionId: d.id,
        chosenIndex,
        via,
        handoff,
        onSendChatMessage,
      });
      if (result.ok) {
        onCardAction?.();
        const picked = d.options[chosenIndex]?.label ?? "Resolved";
        // Undo only matches settled rows; a choice still being delivered to a live session would 409.
        const settled = result.pendingClientDelivery || result.decision?.status !== "resolving";
        flash(handoff
          ? `Dismissed #${d.seq}. No follow-up.`
          : d.kind === "action" ? `Marked #${d.seq} done. ${cap(agentNoun)} will verify it.` : `Resolved #${d.seq} → ${picked}`, settled ? d.id : undefined);
        await load();
      } else if (result.code === "client_delivery_failed") {
        flash(`Failed to send #${d.seq} to chat — kept open.`);
        await load();
      } else if (result.status === 409 && result.code === "client_delivery_required") {
        flash(`Answer #${d.seq} from the chat itself so ${agentNoun} hears it.`);
      } else if (result.status === 409 && result.code === "session_closed") {
        flash(`Session is closed — resume it before resolving #${d.seq}.`);
        await load();
      } else if (result.status === 409 && result.code === "answered_in_chat") {
        flash(`#${d.seq} was answered in chat; ${agentNoun} closes it from there.`);
        await load();
      } else if (result.status === 409 && result.alreadyResolved) {
        flash(`#${d.seq} was already handled.`);
        await load();
      } else if (result.status === 410) {
        flash(`#${d.seq} expired because its worker was archived.`);
        await load();
      } else {
        flash(result.error || "Could not resolve decision.");
      }
    } finally {
      setBusyId(null);
    }
  }, [agentNoun, busyId, flash, load, onCardAction, onSendChatMessage]);

  const undo = useCallback(async (id: string) => {
    const res = await fetch(`/api/orchestrator/decisions/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "undo" }),
    });
    const data = await res.json().catch(() => ({})) as { reopenMessage?: string | null; notified?: boolean | null; error?: string };
    if (res.ok) {
      let told = data.notified !== false;
      if (data.reopenMessage && onSendChatMessage) {
        try { await onSendChatMessage(data.reopenMessage); } catch { told = false; }
      }
      if (told) setNotice(null);
      else flash(`Reopened, but ${agentNoun} wasn't told. Tell it in the chat before it acts on the old choice.`);
      setTab("open");
      setExpandedId(id);
      await load();
    } else {
      flash(data.error || "Could not reopen decision.");
    }
  }, [agentNoun, flash, load, onSendChatMessage]);

  // Explicit reopen from the Resolved tab: back to Open without messaging the orchestrator.
  const reopen = useCallback(async (d: OrchestratorDecision) => {
    const res = await fetch(`/api/orchestrator/decisions/${encodeURIComponent(d.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "reopen" }),
    });
    const data = await res.json().catch(() => ({})) as { error?: string };
    if (res.ok) {
      setResolvedOpenId(null);
      setTab("open");
      setExpandedId(d.id);
      flash(`Reopened #${d.seq}.`);
      await load();
    } else {
      flash(data.error || "Could not reopen decision.");
    }
  }, [flash, load]);

  const snooze = useCallback(async (d: OrchestratorDecision) => {
    const res = await fetch(`/api/orchestrator/decisions/${encodeURIComponent(d.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      // Action cards take the server's longer default ("I'll do it later").
      body: JSON.stringify(d.kind === "action" ? { action: "snooze" } : { action: "snooze", snoozeMinutes: 30 }),
    });
    if (res.ok) {
      const data = await res.json().catch(() => ({})) as { decision?: OrchestratorDecision };
      const until = data.decision?.snoozedUntil ? Date.parse(data.decision.snoozedUntil) : NaN;
      const back = Number.isFinite(until) ? new Date(until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : null;
      onCardAction?.();
      flash(d.kind === "action" ? `Snoozed #${d.seq}. It comes back${back ? ` at ${back}` : " in 2 hours"}.` : `Snoozed #${d.seq} to the back of the queue.`);
      setDeckIndex(0);
      await load();
    } else {
      flash(`#${d.seq} isn't open anymore.`);
      await load();
    }
  }, [flash, load, onCardAction]);

  // Bring a snoozed action card back into the deck before its snooze ends.
  const unsnooze = useCallback(async (d: OrchestratorDecision) => {
    const res = await fetch(`/api/orchestrator/decisions/${encodeURIComponent(d.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "unsnooze" }),
    }).catch(() => null);
    if (!res?.ok) flash(`#${d.seq} isn't snoozed anymore.`);
    setTab("open");
    setExpandedId(d.id);
    await load();
  }, [flash, load]);

  const dismiss = useCallback(async (d: OrchestratorDecision) => {
    const res = await fetch(`/api/orchestrator/decisions/${encodeURIComponent(d.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "dismiss" }),
    });
    if (res.ok) {
      flash(`Dismissed #${d.seq}.`, d.id);
      await load();
    }
  }, [flash, load]);

  const runWrapUp = useCallback(async (action: "done" | "archive" | "done_and_archive", workerIds?: string[]) => {
    if (!threadId || wrapUpBusy) return;
    setWrapUpBusy(workerIds?.length === 1 ? `${action}:${workerIds[0]}` : action);
    try {
      const res = await fetch("/api/orchestrator/workers/wrap-up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId, action, workerIds }),
      });
      const data = await res.json().catch(() => ({})) as { sentDone?: string[]; archived?: string[]; skipped?: Array<{ reason: string }>; errors?: Array<{ error: string }>; error?: string };
      if (!res.ok) {
        flash(data.errors?.[0]?.error ? `${data.error || "Wrap-up failed"}: ${data.errors[0].error}` : data.error || "Wrap-up failed.");
        await load();
      } else {
        const parts: string[] = [];
        if (data.sentDone?.length) parts.push(`sent /done to ${data.sentDone.length}`);
        if (data.archived?.length) parts.push(`archived ${data.archived.length}`);
        if (data.skipped?.length) parts.push(`skipped ${data.skipped.length} busy/closed`);
        if (data.errors?.length) parts.push(`${data.errors.length} failed (${data.errors[0].error})`);
        flash(parts.length ? `Workers: ${parts.join(", ")}.` : "No eligible workers to update.");
        await load();
      }
    } finally {
      setWrapUpBusy(null);
    }
  }, [threadId, wrapUpBusy, flash, load]);

  // ── Pointer swipe physics for Focus mode ──
  const swipeCardRef = useRef<HTMLDivElement>(null);
  const stampRightRef = useRef<HTMLDivElement>(null);
  const stampLeftRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ active: boolean; startX: number; startY: number; dx: number; locked: "x" | "y" | null }>({
    active: false, startX: 0, startY: 0, dx: 0, locked: null,
  });

  const onSwipeDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("button, a")) return;
    dragRef.current = { active: true, startX: e.clientX, startY: e.clientY, dx: 0, locked: null };
    if (swipeCardRef.current) swipeCardRef.current.style.transition = "none";
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const onSwipeMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d.active || !swipeCardRef.current) return;
    const mx = e.clientX - d.startX;
    const my = e.clientY - d.startY;
    if (d.locked === null && (Math.abs(mx) > 8 || Math.abs(my) > 8)) {
      d.locked = Math.abs(mx) > Math.abs(my) ? "x" : "y";
    }
    if (d.locked !== "x") return;
    d.dx = mx;
    swipeCardRef.current.style.transform = `translateX(${mx}px) rotate(${mx * 0.04}deg)`;
    const ratio = Math.min(1, Math.abs(mx) / 95);
    if (stampRightRef.current) stampRightRef.current.style.opacity = mx > 0 ? String(ratio) : "0";
    if (stampLeftRef.current) stampLeftRef.current.style.opacity = mx < 0 ? String(ratio) : "0";
  };

  const onSwipeEnd = (card: OrchestratorDecision) => {
    const d = dragRef.current;
    if (!d.active || !swipeCardRef.current) return;
    d.active = false;
    const el = swipeCardRef.current;
    el.style.transition = "transform 180ms ease, opacity 180ms ease";
    const recIdx = card.recommendedIndex ?? 0;
    if (d.dx > 95 && card.canRespond && card.options[recIdx]) {
      el.style.transform = "translateX(360px) rotate(14deg)";
      el.style.opacity = "0";
      setTimeout(() => {
        el.style.transform = "";
        el.style.opacity = "";
        if (stampRightRef.current) stampRightRef.current.style.opacity = "0";
        void resolve(card, recIdx, "swipe");
      }, 170);
    } else if (d.dx < -95) {
      el.style.transform = "translateX(-360px) rotate(-14deg)";
      el.style.opacity = "0";
      setTimeout(() => {
        el.style.transform = "";
        el.style.opacity = "";
        if (stampLeftRef.current) stampLeftRef.current.style.opacity = "0";
        void snooze(card);
      }, 170);
    } else {
      el.style.transform = "";
      if (stampRightRef.current) stampRightRef.current.style.opacity = "0";
      if (stampLeftRef.current) stampLeftRef.current.style.opacity = "0";
    }
  };

  // Keyboard triage shortcuts when focused inside the Decisions panel.
  const onPanelKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (tab !== "open" || !currentCard || mode !== "focus") return;
    const target = e.target as HTMLElement;
    if (target.closest("input, textarea, select")) return;
    const onButton = !!target.closest("button, a");
    const recIdx = currentCard.recommendedIndex ?? 0;
    const guardIrreversible = () => {
      if (currentCard.reversibility === "irreversible") {
        flash("Irreversible decision — click a button to confirm.");
        return true;
      }
      return false;
    };
    if (e.key === "Enter" && !onButton && currentCard.canRespond && currentCard.options[recIdx]) {
      e.preventDefault();
      if (!guardIrreversible()) void resolve(currentCard, recIdx, "card");
    } else if (e.key >= "1" && e.key <= "8") {
      const idx = Number(e.key) - 1;
      if (currentCard.canRespond && currentCard.options[idx]) {
        e.preventDefault();
        if (!guardIrreversible()) void resolve(currentCard, idx, "card");
      }
    } else if (e.key.toLowerCase() === "d") {
      e.preventDefault();
      if (currentCard.kind === "action") void askForHelp(currentCard);
      else onDiscussDecision?.(`Re: Decision #${currentCard.seq} (${currentCard.title}) — `);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      void snooze(currentCard);
    }
  };

  // "Chat about this" on an action card: count it, then open the chat with the card's reply prefix.
  const askForHelp = useCallback(async (d: OrchestratorDecision) => {
    if (!onDiscussDecision) return;
    const res = await fetch(`/api/orchestrator/decisions/${encodeURIComponent(d.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "help" }),
    }).catch(() => null);
    if (!res?.ok) {
      flash(`#${d.seq} isn't open anymore.`);
      await load();
      return;
    }
    onDiscussDecision(actionCardChatPrefill(d.seq, d.title));
  }, [flash, load, onDiscussDecision]);

  const renderStep = (step: string) => step.split(/(`[^`]+`)/g).map((part, i) => (
    part.startsWith("`") && part.endsWith("`") && part.length > 2
      ? <code key={i} className="rounded px-1 py-0.5 font-mono text-[11px]" style={{ background: "var(--fg-elevated)", color: "var(--fg-text)" }}>{part.slice(1, -1)}</code>
      : <span key={i}>{part}</span>
  ));

  const renderActionButtons = (d: OrchestratorDecision, isBusy: boolean) => (
    <ActionCardButtons
      canRespond={d.canRespond}
      isBusy={isBusy}
      onChat={onDiscussDecision ? () => void askForHelp(d) : undefined}
      onDismiss={() => void resolve(d, 0, "card", true)}
      onDone={() => void resolve(d, 0, "card")}
      onSnooze={() => void snooze(d)}
    />
  );

  const renderCard = (d: OrchestratorDecision, expanded: boolean) => {
    const recIdx = d.recommendedIndex;
    const recOpt = recIdx !== null ? d.options[recIdx] : null;
    const high = d.priority === "high" || d.reversibility === "irreversible";
    const isBusy = busyId === d.id || d.status === "resolving";
    const evShown = !!evidenceOpen[d.id];

    return (
      <article
        key={d.id}
        className="overflow-hidden rounded-xl border transition"
        style={{
          background: expanded ? "var(--fg-panel)" : "var(--fg-page-bg)",
          borderColor: high ? "var(--fg-state-attention)" : expanded ? "var(--fg-accent-subtle-border)" : "var(--fg-panel-border)",
        }}
      >
        <div
          className={`flex flex-col gap-1 px-3 py-2.5 ${mode === "list" ? "cursor-pointer" : ""}`}
          onClick={() => { if (mode === "list") setExpandedId(expanded ? null : d.id); }}
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex flex-wrap items-center gap-1">
              {d.kind === "action" && (
                <span className="rounded-full px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide" style={{ background: "var(--fg-accent-badge-bg)", color: "var(--fg-accent-badge-text)" }}>
                  To do
                </span>
              )}
              {high && (
                <span className="rounded-full px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide" style={{ background: "var(--fg-error-bg)", color: "var(--fg-error-text)", border: "1px solid var(--fg-error-border)" }}>
                  {d.reversibility === "irreversible" ? "Irreversible" : "High priority"}
                </span>
              )}
              {d.category && (
                <span className="rounded-full px-1.5 py-0.5 text-[10px] font-medium" style={{ background: "var(--fg-accent-badge-bg)", color: "var(--fg-accent-badge-text)" }}>
                  {d.category}
                </span>
              )}
              {d.workerTitle && (
                <button
                  className="rounded-full border px-1.5 py-0.5 text-[10px] font-medium transition hover:opacity-80"
                  onClick={(e) => { e.stopPropagation(); if (d.workerThreadId) onOpenThread?.(d.workerThreadId); }}
                  style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text-secondary)" }}
                  title="Open linked worker chat"
                  type="button"
                >
                  {d.workerTitle}
                </button>
              )}
            </div>
            <span className="text-[11px] tabular-nums" style={{ color: "var(--fg-text-dim)" }}>
              #{d.seq} · {compactAge(d.createdAt)}
            </span>
          </div>

          <div className="text-[13px] font-semibold leading-snug" style={{ color: "var(--fg-text)" }}>
            {d.title}
          </div>

          {!expanded && (
            <div className="flex items-center gap-1.5 text-xs" style={{ color: "var(--fg-text-muted)" }}>
              {d.kind === "action" ? (
                <span className="min-w-0 flex-1 truncate">{d.steps.length ? `${d.steps.length} step${d.steps.length === 1 ? "" : "s"} for you` : "A task for you"}</span>
              ) : recOpt && (
                <>
                  <span className="shrink-0 font-semibold" style={{ color: "var(--fg-accent-subtle-text)" }}>Rec:</span>
                  <span className="min-w-0 flex-1 truncate">{recOpt.label}</span>
                </>
              )}
              <span className="ml-auto shrink-0 text-[11px] font-medium" style={{ color: "var(--fg-accent-subtle-text)" }}>Expand ▾</span>
            </div>
          )}
        </div>

        {expanded && (
          <div className="space-y-2.5 border-t px-3 pb-3 pt-2.5" style={{ borderColor: "var(--fg-elevated-border)" }}>
            <div>
              <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-[0.12em]" style={{ color: "var(--fg-text-dim)" }}>
                {d.kind === "action" ? "What and why" : "1 · Problem"}
              </div>
              <p className="text-xs leading-relaxed" style={{ color: "var(--fg-text-secondary)" }}>{d.problem}</p>
            </div>

            {d.kind === "action" && d.steps.length > 0 && (
              <div>
                <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.12em]" style={{ color: "var(--fg-text-dim)" }}>
                  Steps
                </div>
                <ol className="list-decimal space-y-1 pl-5 text-xs leading-relaxed" style={{ color: "var(--fg-text)" }}>
                  {d.steps.map((step, i) => <li key={i}>{renderStep(step)}</li>)}
                </ol>
              </div>
            )}

            {d.kind !== "action" && recOpt && (
              <div className="rounded-lg border px-2.5 py-2 text-xs" style={{ background: "var(--fg-accent-subtle-bg)", borderColor: "var(--fg-accent-subtle-border)" }}>
                <div className="mb-0.5 flex items-center justify-between gap-2 font-semibold" style={{ color: "var(--fg-accent-subtle-text)" }}>
                  <span>★ Recommendation{d.confidence != null ? ` (${d.confidence}%)` : ""}</span>
                  <span className="text-[11px] font-normal" style={{ color: "var(--fg-text-muted)" }}>Option {(recIdx ?? 0) + 1}</span>
                </div>
                <div style={{ color: "var(--fg-text)" }}>{d.recommendationReason || recOpt.label}</div>
              </div>
            )}

            {d.kind !== "action" && (
            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.12em]" style={{ color: "var(--fg-text-dim)" }}>
                Options
              </div>
              <div className="flex flex-col gap-1.5">
                {d.options.map((opt, idx) => {
                  const isRec = idx === recIdx;
                  return (
                    <button
                      key={`${idx}-${opt.label}`}
                      className="flex w-full items-start gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition hover:border-[var(--fg-accent)] hover:bg-[var(--fg-accent-subtle-bg)] disabled:opacity-50"
                      disabled={isBusy || !d.canRespond}
                      onClick={() => void resolve(d, idx, "card")}
                      style={{
                        background: "var(--fg-page-bg)",
                        borderColor: isRec ? "var(--fg-accent-subtle-border)" : "var(--fg-elevated-border)",
                        color: "var(--fg-text)",
                      }}
                      type="button"
                    >
                      <span
                        className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded text-[11px] font-bold"
                        style={isRec
                          ? { background: "var(--fg-accent)", color: "var(--fg-accent-text)" }
                          : { background: "var(--fg-elevated)", color: "var(--fg-text-secondary)" }}
                      >
                        {idx + 1}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5 font-semibold">
                          <span>{opt.label}</span>
                          {isRec && (
                            <span className="rounded px-1 py-0.5 text-[9px] font-semibold uppercase" style={{ background: "var(--fg-accent-badge-bg)", color: "var(--fg-accent-badge-text)" }}>
                              Rec
                            </span>
                          )}
                        </span>
                        {opt.description && (
                          <span className="mt-0.5 block text-[11px]" style={{ color: "var(--fg-text-muted)" }}>{opt.description}</span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
            )}

            {d.kind === "action" ? renderActionButtons(d, isBusy) : (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              {recIdx !== null && recOpt && (
                <button
                  className="flex-1 rounded-lg px-3 py-2 text-xs font-semibold transition hover:brightness-110 disabled:opacity-50"
                  disabled={isBusy || !d.canRespond}
                  onClick={() => void resolve(d, recIdx, "card")}
                  style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
                  type="button"
                >
                  {isBusy ? "Routing…" : "✓ Do Recommended"}
                </button>
              )}
              {onDiscussDecision && (
                <button
                  className="rounded-lg border px-2.5 py-2 text-xs font-medium transition hover:border-[var(--fg-accent)]"
                  onClick={() => onDiscussDecision(`Re: Decision #${d.seq} (${d.title}) — `)}
                  style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text-secondary)" }}
                  type="button"
                >
                  Chat
                </button>
              )}
              <button
                className="rounded-lg border px-2.5 py-2 text-xs font-medium transition hover:border-[var(--fg-accent)]"
                onClick={() => void snooze(d)}
                style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text-secondary)" }}
                title="Move to the back of the queue for 30m"
                type="button"
              >
                Later
              </button>
              <button
                className="rounded-lg px-2 py-2 text-xs transition hover:opacity-80"
                onClick={() => void dismiss(d)}
                style={{ color: "var(--fg-text-dim)" }}
                title="Dismiss without routing"
                type="button"
              >
                Dismiss
              </button>
            </div>
            )}

            {d.evidence.length > 0 && (
              <div className="border-t pt-2" style={{ borderColor: "var(--fg-elevated-border)" }}>
                <button
                  className="text-[11px] transition hover:opacity-80"
                  onClick={() => setEvidenceOpen((prev) => ({ ...prev, [d.id]: !prev[d.id] }))}
                  style={{ color: "var(--fg-text-muted)" }}
                  type="button"
                >
                  {evShown ? "▾ Hide" : "▸ Show"} evidence ({d.evidence.length})
                </button>
                {evShown && (
                  <ul className="mt-1.5 space-y-1 text-[11px]" style={{ color: "var(--fg-text-muted)" }}>
                    {d.evidence.map((line, i) => <li key={i}>• {line}</li>)}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}
      </article>
    );
  };

  const sortedWorkers = [...activeWorkers].sort((a, b) => WORKER_ORDER[a.status] - WORKER_ORDER[b.status]);
  const idleArchivable = activeWorkers.filter((w) => w.status !== "working" && w.status !== "blocked" && !w.pendingArchive);
  const workerSummary = (["blocked", "working", "idle", "ended"] as const)
    .map((key) => ({
      key,
      label: key,
      color: WORKER_DOT[key],
      count: activeWorkers.filter((w) => (key === "idle" ? w.status === "idle" || w.status === "chat" : w.status === key)).length,
    }))
    .filter((part) => part.count > 0);

  return (
    <div
      className="flex h-full min-h-0 flex-col focus-visible:outline-2 focus-visible:outline-[var(--fg-accent)] focus-visible:-outline-offset-2"
      onKeyDown={onPanelKeyDown}
      tabIndex={0}
    >
      {/* Top sub-header: Open / Resolved + Focus / List toggle */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-2" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-page-bg)" }}>
        <div className="inline-flex rounded-lg border p-0.5" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
          <button
            className="min-h-9 rounded-md px-2.5 text-[11px] font-semibold transition md:min-h-0 md:px-2 md:py-1"
            onClick={() => setTab("open")}
            style={tab === "open" ? { background: "var(--fg-panel)", color: "var(--fg-text)" } : { color: "var(--fg-text-muted)" }}
            type="button"
          >
            Open ({openList.length})
          </button>
          <button
            className="min-h-9 rounded-md px-2.5 text-[11px] font-semibold transition md:min-h-0 md:px-2 md:py-1"
            onClick={() => setTab("resolved")}
            style={tab === "resolved" ? { background: "var(--fg-panel)", color: "var(--fg-text)" } : { color: "var(--fg-text-muted)" }}
            type="button"
          >
            Resolved ({resolvedLoaded ? resolvedList.length : resolvedCount})
          </button>
        </div>

        {tab === "open" && (
          <div className="inline-flex rounded-lg border p-0.5" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)" }}>
            <button
              className="min-h-9 rounded-md px-2.5 text-[11px] font-semibold transition md:min-h-0 md:px-2 md:py-1"
              onClick={() => setAndSaveMode("focus")}
              style={mode === "focus" ? { background: "var(--fg-panel)", color: "var(--fg-text)" } : { color: "var(--fg-text-muted)" }}
              type="button"
            >
              Focus
            </button>
            <button
              className="min-h-9 rounded-md px-2.5 text-[11px] font-semibold transition md:min-h-0 md:px-2 md:py-1"
              onClick={() => setAndSaveMode("list")}
              style={mode === "list" ? { background: "var(--fg-panel)", color: "var(--fg-text)" } : { color: "var(--fg-text-muted)" }}
              type="button"
            >
              List
            </button>
          </div>
        )}
      </div>

      {activeWorkers.length > 0 && (
        <section className="shrink-0 border-b" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-tool-bg)" }}>
          <button
            aria-expanded={!workersCollapsed}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left transition hover:opacity-80"
            onClick={toggleWorkersCollapsed}
            type="button"
          >
            <span
              aria-hidden
              className="inline-block text-[9px] transition-transform"
              style={{ color: "var(--fg-text-dim)", transform: workersCollapsed ? "rotate(0deg)" : "rotate(90deg)" }}
            >
              ▶
            </span>
            <span className="shrink-0 text-[10px] font-semibold uppercase tracking-[0.12em]" style={{ color: "var(--fg-text-muted)" }}>
              Managed workers ({activeWorkers.length})
            </span>
            <span className="ml-auto flex min-w-0 items-center gap-2 truncate text-[11px] tabular-nums" style={{ color: "var(--fg-text-muted)" }}>
              {workerSummary.map((part) => (
                <span key={part.key} className="inline-flex shrink-0 items-center gap-1">
                  <span aria-hidden className="h-1.5 w-1.5 rounded-full" style={{ background: part.color }} />
                  {part.count} {part.label}
                </span>
              ))}
            </span>
          </button>

          {!workersCollapsed && (
            <>
              <ul className="max-h-[168px] overflow-y-auto px-1.5 pb-1.5">
                {sortedWorkers.map((w) => {
                  const busy = w.status === "working" || w.status === "blocked";
                  const rowBusy = wrapUpBusy?.endsWith(`:${w.workerThreadId}`) ? wrapUpBusy.split(":")[0] : null;
                  const statusText = WORKER_LABEL[w.status];
                  const detail = w.pendingArchive ? "Archives after /done finishes" : w.preview;
                  const badge = modelEffortBadge(w.model, w.effort);
                  return (
                    <li key={w.workerThreadId} className="flex items-center gap-1.5 rounded-md px-1.5 py-1 transition hover:bg-[var(--fg-elevated)]">
                      <button
                        className="flex min-w-0 flex-1 items-center gap-2 text-left disabled:cursor-default"
                        disabled={!onOpenThread}
                        onClick={() => onOpenThread?.(w.workerThreadId)}
                        title={`Open “${w.title}”`}
                        type="button"
                      >
                        <span
                          aria-label={statusText}
                          className="h-2 w-2 shrink-0 rounded-full"
                          role="img"
                          style={{ background: WORKER_DOT[w.status] }}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate text-[12px] font-medium" style={{ color: "var(--fg-text)" }}>{w.title}</span>
                            {badge && (
                              <span
                                className="shrink-0 rounded px-1 font-mono text-[10px] leading-4"
                                style={{ background: "var(--fg-elevated)", color: "var(--fg-text-secondary)" }}
                                title={`${w.model ?? ""}${w.effort ? ` · ${w.effort} effort` : ""}`}
                              >
                                {badge}{w.attempt && w.attempt >= 2 ? ` ×${w.attempt}` : ""}
                              </span>
                            )}
                            {w.pendingDecisions > 0 && (
                              <span
                                className="shrink-0 rounded-full px-1.5 text-[10px] font-semibold tabular-nums"
                                style={{ border: "1px solid var(--fg-state-attention)", color: "var(--fg-state-attention)" }}
                                title={`${w.pendingDecisions} open decision${w.pendingDecisions === 1 ? "" : "s"}`}
                              >
                                {w.pendingDecisions}
                              </span>
                            )}
                          </span>
                          <span className="block truncate text-[11px]" style={{ color: "var(--fg-text-muted)" }} title={detail || undefined}>
                            <span style={{ color: w.status === "blocked" ? "var(--fg-state-attention)" : undefined }}>{statusText}</span>
                            {w.subWorkers > 0 ? ` · ${w.subWorkers} sub-worker${w.subWorkers === 1 ? "" : "s"}` : ""}
                            {detail ? ` · ${detail}` : ""}
                          </span>
                        </span>
                      </button>
                      {!busy && !w.pendingArchive && (
                        <span className="flex shrink-0 items-center gap-1.5 md:gap-1">
                          {w.sessionOpen && (
                            <button
                              className="min-h-9 rounded border px-2.5 text-[11px] font-medium transition hover:border-[var(--fg-accent)] disabled:opacity-50 md:min-h-0 md:px-1.5 md:py-0.5"
                              disabled={!!wrapUpBusy}
                              onClick={() => void runWrapUp("done", [w.workerThreadId])}
                              style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-panel)", color: "var(--fg-text-secondary)" }}
                              title="Send /done so this worker writes its wrap-up"
                              type="button"
                            >
                              {rowBusy === "done" ? "Sending…" : "/done"}
                            </button>
                          )}
                          <button
                            className="min-h-9 rounded border px-2.5 text-[11px] font-medium transition hover:border-[var(--fg-accent)] disabled:opacity-50 md:min-h-0 md:px-1.5 md:py-0.5"
                            disabled={!!wrapUpBusy}
                            onClick={() => void runWrapUp("archive", [w.workerThreadId])}
                            style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-panel)", color: "var(--fg-text-secondary)" }}
                            title={w.sessionOpen ? "Close this worker's session and archive the chat" : "Archive this worker chat"}
                            type="button"
                          >
                            {rowBusy === "archive" ? "Archiving…" : "Archive"}
                          </button>
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
              {idleArchivable.length >= 2 && (
                <div className="flex justify-end border-t px-3 py-1" style={{ borderColor: "var(--fg-elevated-border)" }}>
                  <button
                    className="min-h-9 px-2 text-[11px] font-medium underline-offset-2 transition hover:underline disabled:opacity-50 md:min-h-0 md:px-0"
                    disabled={!!wrapUpBusy}
                    onClick={() => void runWrapUp("archive", idleArchivable.map((w) => w.workerThreadId))}
                    style={{ color: "var(--fg-text-secondary)" }}
                    title="Archive every idle worker listed above; working and blocked workers are left alone"
                    type="button"
                  >
                    {wrapUpBusy === "archive" ? "Archiving…" : `Archive ${idleArchivable.length} idle`}
                  </button>
                </div>
              )}
            </>
          )}
        </section>
      )}

      {/* Undo / Status Notice Banner */}
      {notice && (
        <div
          className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5 text-xs"
          style={{ borderColor: "var(--fg-accent-subtle-border)", background: "var(--fg-accent-subtle-bg)", color: "var(--fg-text)" }}
        >
          <span className="truncate">{notice.text}</span>
          {notice.undoId && (
            <button
              className="shrink-0 rounded px-2 py-0.5 text-[11px] font-semibold transition hover:opacity-80"
              onClick={() => void undo(notice.undoId!)}
              style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}
              type="button"
            >
              Undo
            </button>
          )}
        </div>
      )}

      {/* Main Scrollable Body */}
      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3">
        {loading ? (
          <div className="py-10 text-center text-xs" style={{ color: "var(--fg-text-dim)" }}>Loading decisions…</div>
        ) : tab === "resolved" ? (
          resolvedLoading && resolvedList.length === 0 ? (
            <div className="py-10 text-center text-xs" style={{ color: "var(--fg-text-dim)" }}>Loading resolved decisions…</div>
          ) : resolvedList.length === 0 ? (
            <div className="rounded-xl border border-dashed px-4 py-8 text-center text-xs" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-muted)" }}>
              Resolved and archived decisions will appear here.
            </div>
          ) : (
            resolvedList.map((d) => {
              const open = resolvedOpenId === d.id;
              const recIdx = d.recommendedIndex;
              const recOpt = recIdx !== null ? d.options[recIdx] : null;
              const when = resolvedWhen(d);
              return (
                <article
                  key={d.id}
                  className="overflow-hidden rounded-xl border text-xs transition"
                  style={{ borderColor: open ? "var(--fg-accent-subtle-border)" : "var(--fg-panel-border)", background: open ? "var(--fg-panel)" : "var(--fg-page-bg)" }}
                >
                  <button
                    aria-expanded={open}
                    className="flex w-full flex-col gap-1 p-2.5 text-left"
                    onClick={() => setResolvedOpenId(open ? null : d.id)}
                    type="button"
                  >
                    <span className="flex w-full items-center justify-between gap-2">
                      <span className="rounded-full px-1.5 py-0.5 text-[10px] font-semibold" style={{ background: "var(--fg-elevated)", color: "var(--fg-text-secondary)" }}>
                        {d.actionOutcome === "handed_off" ? "Handed off" : RESOLVED_LABEL[d.status] ?? "✓ Resolved"}
                      </span>
                      <span className="text-[11px] tabular-nums" style={{ color: "var(--fg-text-dim)" }}>
                        #{d.seq} · {open ? "Hide ▴" : "Details ▾"}
                      </span>
                    </span>
                    <span className="font-semibold" style={{ color: "var(--fg-text)" }}>{d.title}</span>
                    {d.chosenLabel && !open && (
                      <span className="text-[11px]" style={{ color: "var(--fg-text-secondary)" }}>Outcome: {d.chosenLabel}</span>
                    )}
                  </button>

                  {open && (
                    <div className="space-y-2.5 border-t px-3 pb-3 pt-2.5" style={{ borderColor: "var(--fg-elevated-border)" }}>
                      <div>
                        <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-[0.12em]" style={{ color: "var(--fg-text-dim)" }}>Problem</div>
                        <p className="leading-relaxed" style={{ color: "var(--fg-text-secondary)" }}>{d.problem}</p>
                      </div>

                      {recOpt && (
                        <div>
                          <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-[0.12em]" style={{ color: "var(--fg-text-dim)" }}>
                            Recommendation{d.confidence != null ? ` (${d.confidence}%)` : ""}
                          </div>
                          <p className="leading-relaxed" style={{ color: "var(--fg-text-secondary)" }}>{d.recommendationReason || recOpt.label}</p>
                        </div>
                      )}

                      <div>
                        <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.12em]" style={{ color: "var(--fg-text-dim)" }}>Options</div>
                        <ol className="flex flex-col gap-1.5">
                          {d.options.map((opt, idx) => {
                            const chosen = d.chosenIndex === idx;
                            return (
                              <li
                                key={`${idx}-${opt.label}`}
                                className="flex items-start gap-2 rounded-lg border px-2.5 py-2"
                                style={{ borderColor: chosen ? "var(--fg-accent)" : "var(--fg-elevated-border)", background: chosen ? "var(--fg-accent-subtle-bg)" : "var(--fg-page-bg)", color: "var(--fg-text)" }}
                              >
                                <span
                                  className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded text-[11px] font-bold"
                                  style={chosen ? { background: "var(--fg-accent)", color: "var(--fg-accent-text)" } : { background: "var(--fg-elevated)", color: "var(--fg-text-secondary)" }}
                                >
                                  {idx + 1}
                                </span>
                                <span className="min-w-0 flex-1">
                                  <span className="flex flex-wrap items-center gap-1.5 font-semibold">
                                    <span>{opt.label}</span>
                                    {chosen && (
                                      <span className="rounded px-1 py-0.5 text-[9px] font-semibold uppercase" style={{ background: "var(--fg-accent)", color: "var(--fg-accent-text)" }}>✓ Chosen</span>
                                    )}
                                    {idx === recIdx && (
                                      <span className="rounded px-1 py-0.5 text-[9px] font-semibold uppercase" style={{ background: "var(--fg-accent-badge-bg)", color: "var(--fg-accent-badge-text)" }}>Rec</span>
                                    )}
                                  </span>
                                  {opt.description && <span className="mt-0.5 block text-[11px]" style={{ color: "var(--fg-text-muted)" }}>{opt.description}</span>}
                                </span>
                              </li>
                            );
                          })}
                        </ol>
                      </div>

                      <div className="text-[11px]" style={{ color: "var(--fg-text-muted)" }}>
                        {RESOLVED_LABEL[d.status] ?? "Resolved"}
                        {d.chosenLabel ? `: ${d.chosenLabel}` : ""}
                        {d.resolvedVia ? ` · via ${VIA_LABEL[d.resolvedVia] ?? d.resolvedVia}` : ""}
                        {when ? ` · ${when}` : ""}
                        {d.resolutionNote && <p className="mt-1" style={{ color: "var(--fg-text-secondary)" }}>Note: {d.resolutionNote}</p>}
                      </div>

                      {d.evidence.length > 0 && (
                        <div>
                          <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-[0.12em]" style={{ color: "var(--fg-text-dim)" }}>Evidence</div>
                          <ul className="space-y-1 text-[11px]" style={{ color: "var(--fg-text-muted)" }}>
                            {d.evidence.map((line, i) => <li key={i}>• {line}</li>)}
                          </ul>
                        </div>
                      )}

                      {d.status !== "expired" && (
                        <div className="flex justify-end border-t pt-2" style={{ borderColor: "var(--fg-elevated-border)" }}>
                          <button
                            className="rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition hover:border-[var(--fg-accent)]"
                            onClick={() => void reopen(d)}
                            style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text-secondary)" }}
                            title={`Move back to Open. ${cap(agentNoun)} isn't messaged; it hears about your new pick when you make one.`}
                            type="button"
                          >
                            Reopen
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </article>
              );
            })
          )
        ) : openList.length === 0 && snoozedList.length > 0 ? (
          <div className="rounded-xl border border-dashed px-4 py-6 text-center text-xs" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-tool-bg)", color: "var(--fg-text-muted)" }}>
            Nothing needs you right now. Snoozed cards come back on their own.
          </div>
        ) : openList.length === 0 ? (
          <div className="rounded-xl border border-dashed px-4 py-8 text-center" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-tool-bg)" }}>
            <div className="text-sm font-semibold" style={{ color: "var(--fg-text)" }}>No open decisions</div>
            <p className="mt-1 text-xs leading-relaxed" style={{ color: "var(--fg-text-muted)" }}>
              When workers or your orchestrator need a call, 1-3-1 decision cards will appear here.
            </p>
          </div>
        ) : mode === "focus" && currentCard ? (
          <div className="space-y-2.5">
            <div className="flex items-center justify-between text-[11px]" style={{ color: "var(--fg-text-muted)" }}>
              <span className="font-medium tabular-nums">Card {safeDeckIdx + 1} of {openList.length}</span>
              <div className="flex items-center gap-1">
                {openList.map((item, i) => (
                  <button
                    key={item.id}
                    aria-label={`Decision ${i + 1}`}
                    className="h-1.5 rounded-full transition-all"
                    onClick={() => setDeckIndex(i)}
                    style={{
                      width: i === safeDeckIdx ? "20px" : "8px",
                      background: i === safeDeckIdx ? "var(--fg-accent)" : "var(--fg-elevated-border)",
                    }}
                    type="button"
                  />
                ))}
              </div>
            </div>

            <div className="relative select-none pb-3" style={{ touchAction: "pan-y" }}>
              {openList.length > 2 && (
                <div className="pointer-events-none absolute inset-x-4 bottom-0 h-6 rounded-xl border opacity-40" style={{ borderColor: "var(--fg-panel-border)", background: "var(--fg-tool-bg)" }} />
              )}
              {openList.length > 1 && (
                <div className="pointer-events-none absolute inset-x-2 bottom-1.5 h-6 rounded-xl border opacity-70" style={{ borderColor: "var(--fg-panel-border)", background: "var(--fg-elevated)" }} />
              )}
              <div
                ref={swipeCardRef}
                className="relative z-10 cursor-grab active:cursor-grabbing"
                onPointerCancel={() => onSwipeEnd(currentCard)}
                onPointerDown={onSwipeDown}
                onPointerMove={onSwipeMove}
                onPointerUp={() => onSwipeEnd(currentCard)}
              >
                <div
                  ref={stampRightRef}
                  className="pointer-events-none absolute left-3 top-3 z-20 -rotate-6 rounded-md border-2 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider opacity-0"
                  style={{ borderColor: "#22C55E", color: "#22C55E", background: "var(--fg-panel)" }}
                >
                  {currentCard.kind === "action" ? ACTION_CARD_BUTTON_LABELS.done : "✓ Approve Rec"}
                </div>
                <div
                  ref={stampLeftRef}
                  className="pointer-events-none absolute right-3 top-3 z-20 rotate-6 rounded-md border-2 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider opacity-0"
                  style={{ borderColor: "var(--fg-accent)", color: "var(--fg-accent)", background: "var(--fg-panel)" }}
                >
                  Later
                </div>
                {renderCard(currentCard, true)}
              </div>
            </div>

            <div className="text-center text-[11px]" style={{ color: "var(--fg-text-dim)" }}>
              {currentCard.kind === "action"
                ? "Swipe → I did it · Swipe ← Later · Enter = I did it · D to chat"
                : `Swipe → Rec · Swipe ← Later · Enter / 1–${Math.min(8, currentCard.options.length)} / D to chat`}
            </div>
          </div>
        ) : (
          openList.map((d) => renderCard(d, expandedId === d.id))
        )}
        {tab === "open" && snoozedList.length > 0 && (
          <section className="mt-3 space-y-1.5">
            <div className="text-[10px] font-semibold uppercase tracking-[0.12em]" style={{ color: "var(--fg-text-dim)" }}>
              Snoozed ({snoozedList.length})
            </div>
            {snoozedList.map((d) => (
              <div key={d.id} className="flex items-center gap-2 rounded-lg border px-2.5 py-2 text-xs" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-tool-bg)", color: "var(--fg-text-muted)" }}>
                <span className="shrink-0 tabular-nums" style={{ color: "var(--fg-text-dim)" }}>#{d.seq}</span>
                <span className="min-w-0 flex-1 truncate" style={{ color: "var(--fg-text-secondary)" }}>{d.title}</span>
                {d.snoozedUntil && (
                  <span className="shrink-0 text-[11px] tabular-nums" style={{ color: "var(--fg-text-dim)" }}>
                    back {new Date(d.snoozedUntil).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
                  </span>
                )}
                <button
                  className="shrink-0 rounded px-1.5 py-0.5 text-[11px] transition hover:opacity-80"
                  onClick={() => void unsnooze(d)}
                  style={{ color: "var(--fg-accent-subtle-text)" }}
                  title="Put this card back in the deck now"
                  type="button"
                >
                  Show now
                </button>
              </div>
            ))}
          </section>
        )}
        {tab === "open" && awaitingList.length > 0 && (
          <section className="mt-3 space-y-1.5">
            <div className="text-[10px] font-semibold uppercase tracking-[0.12em]" style={{ color: "var(--fg-text-dim)" }}>
              Answered in chat · waiting on {agentNoun} ({awaitingList.length})
            </div>
            {awaitingList.map((d) => (
              <div key={d.id} className="flex items-center gap-2 rounded-lg border px-2.5 py-2 text-xs" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-tool-bg)", color: "var(--fg-text-muted)" }}>
                <span className="shrink-0 tabular-nums" style={{ color: "var(--fg-text-dim)" }}>#{d.seq}</span>
                <span className="min-w-0 flex-1 truncate" style={{ color: "var(--fg-text-secondary)" }}>{d.title}</span>
                <button
                  className="shrink-0 rounded px-1.5 py-0.5 text-[11px] transition hover:opacity-80"
                  onClick={() => void reopen(d)}
                  style={{ color: "var(--fg-accent-subtle-text)" }}
                  title="Put this card back in the open queue"
                  type="button"
                >
                  Reopen
                </button>
              </div>
            ))}
          </section>
        )}
      </div>
    </div>
  );
}
