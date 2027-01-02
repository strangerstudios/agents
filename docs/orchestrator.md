# Orchestrator Chat & Decision Queue

An orchestrator chat coordinates multiple worker sessions across harnesses (Claude Code, Antigravity, Codex, pi, or regular Chat) while surfacing structured **1-3-1 decisions** in the workspace panel.

## Feature flags

Two experimental flags, both off by default, sit next to each other in **Settings → Features**:

- `orchestrator` (**Orchestrator chats**): everything on this page except [Decision cards in agent chats](#decision-cards-in-agent-chats).
- `orchestrator.session_decisions` (**Decision cards in agent chats**): decision cards for the user in plain harness session chats. Its parent is `sessions` (Harness sessions), not `orchestrator`: it needs no orchestrator workspace and turns on none of the orchestrator's other parts.

The shared pieces (the Decisions view, `decision` chips, and the `/api/orchestrator/decisions*` routes) work under either flag. With only the session flag on, the decision routes serve only decision-card session chats and answer `404` for any other thread; the workers, wrap-up, and events routes stay `404`.

While `orchestrator` is off:

- `/api/orchestrator/*` answers `404` (except the decision routes for decision-card chats when the session flag is on).
- There is no Orchestrator pill, Decisions view, or **Orchestrator workspace** checkbox, and `decision` fences render as plain code blocks.
- Workspaces with `sessions.orchestrator: true` act like plain ones: no launch briefing or env vars, no auto-pin.
- `orchestratorThreadId` on `POST /api/threads` and `POST /api/sessions` is ignored, decision fences aren't ingested, worker wake-ups don't run, and the inbox reports no decision or worker counts.
- Plain inbox pinning (**Pin to top**, `p`) stays available.

The orchestrator tables are still created, and rows saved while the flag was on are kept for when it is turned back on.

| `orchestrator` | `orchestrator.session_decisions` | What changes |
|---|---|---|
| off | off | Nothing: fences render as code, no briefings or env vars, decision routes `404`. |
| on | off | Orchestrator chats exactly as described below. |
| off | on | Agent session chats get decision cards; no auto-pins, workers, or worker wake-ups. |
| on | on | Both. Orchestrator chats keep their mode; managed workers still never file cards for the user. |

## Starting an Orchestrator Chat (Workspace Front Door)

Mark any linked or managed workspace as an orchestrator workspace in **Workspace Settings → Run → Orchestrator workspace** (stored as `meta.sessions.orchestrator: true`). It appears in the inbox **New** split button and dropdown like any other workspace (ranked by recent usage, pinnable as the **New** default, and always reachable under **Other…**).

When an orchestrator workspace is chosen:
- Starting or selecting an orchestrator workspace defaults the right pane to **Decisions** (and opens it on desktop) and shows an **Orchestrator** pill in the chat header.
- An unspecified **New Chat** (e.g. **Other…** or after deleting a thread) never silently inherits an orchestrator workspace, so normal dev sessions stay unpinned and unprompted unless you choose the orchestrator workspace explicitly.
- On launch, a top orchestrator session (not itself a managed worker) is auto-pinned to **Pinned** and automatically receives the orchestrator briefing with its exact `threadId` and local API URL:
  - Claude Code: appended via `--append-system-prompt` (plus `ORCHESTRATOR_THREAD_ID` and `STRANGER_AGENTS_API_BASE` env vars).
  - Non-Claude harnesses (`agy`, `codex`, `pi`): prepended on turn 1 plus env vars.
  - Built-in Chat: injected into the volatile system prompt on each turn.

## Inbox Pinning

Any thread can be pinned to the top of the inbox by double-clicking its inbox row, via the thread `⋯` menu (**Pin to top**), keyboard shortcut `p` on a focused inbox row, or `POST /api/inbox/marks` with `{ "threadId": "...", "action": "pin" | "unpin" }`.

Pinned chats render in a dedicated **Pinned** section above `Blocked`, `Needs you`, `Working`, and `Recent`, never fold into `Older`, and display live `N decisions` and `M workers` badges via the existing `/api/inbox/stream` SSE feed.

## Proposing & Resolving 1-3-1 Decisions

Decisions live in the `orchestrator_decisions` SQLite table (with full recommendation vs. user-choice outcome logging for future offline evaluation) and appear in the **Decisions** view inside the workspace panel (adaptive **Focus** swipe deck + **List** accordion).

### Option 1: REST API (primary)

- `GET /api/orchestrator/decisions?threadId=<id>&status=pending|resolved|all`
- `POST /api/orchestrator/decisions`
  ```json
  {
    "threadId": "orch_thread_id",
    "workerThreadId": "worker_thread_id",
    "sourceKey": "optional-idempotency-key",
    "title": "Short decision title",
    "problem": "1: Clear problem statement",
    "options": [
      { "label": "Option A", "description": "Tradeoff summary" },
      { "label": "Option B", "description": "Tradeoff summary" },
      { "label": "Option C", "description": "Tradeoff summary" }
    ],
    "recommendedIndex": 0,
    "recommendationReason": "Why this option is recommended",
    "priority": "high",
    "reversibility": "irreversible",
    "category": "money",
    "evidence": ["Short verification bullet"]
  }
  ```
- `POST /api/orchestrator/decisions/:id/resolve` — Atomic CAS (`pending -> resolving -> resolved`), returns **`202 Accepted`** when delivering the user's choice back into a live orchestrator session asynchronously (`409` on replay/double-tap, `410` if expired).
  - A plain Chat orchestrator (no harness session) only hears a choice through the web client: the panel sends `clientDelivery: true`, posts the choice into the chat, then calls `confirm_delivery` (or `abort_delivery` if the send failed). Without `clientDelivery`, the route answers `409 client_delivery_required` and leaves the card open. Pass `notifyThread: false` to record a choice that was already settled elsewhere.
  - A live session that is closed answers `409 session_closed`.
- `PATCH /api/orchestrator/decisions/:id` — `{ "action": "undo" | "snooze" | "dismiss" | "reopen" }` On a live session, `undo` tells the orchestrator before answering; `notified: false` means it couldn't, so tell it in the chat.

Scoped API keys (phone and other inbox clients, see `docs/inbox-api.md`): `inbox:read` lists decisions and managed workers, `inbox:write` resolves and patches decisions. Creating decisions and wrap-up still take a session or an unscoped key.

### Option 2: Fenced Markdown Blocks (chat & transcript fallback)

An orchestrator can emit a ` ```decision ` block in its reply; the server auto-ingests it into `orchestrator_decisions` and the chat renderer collapses it into a compact clickable chip instead of a wall of JSON. To archive a decision settled directly in chat, emit a ` ```decision-resolve ` block (`{ "seq": 1, "chosenLabel": "Option A" }`).

### Action cards

A choice goes in a 1-3-1 card. A task the user does themselves (log in somewhere, rotate a key, post an announcement, click a button in a vendor dashboard) goes in an action card: send `"kind": "action"` with `"steps"` (short lines, commands in backticks) and no `options`, by the API or in a ` ```decision ` block:

```json
{ "threadId": "<orchestrator>", "kind": "action", "title": "Log Claude back in on the build server",
  "problem": "Its scheduled runs fail until it has a login again.",
  "steps": ["SSH to the build server", "Run `claude` and use /login"], "priority": "high" }
```

**When to file one.** File an action card only when you cannot continue until the user does the step. When your part is finished and what remains is the user's, say so in your reply instead, with no card and no scheduled check-in. Blocked: you need the user to turn on a setting before you can test, so that is an action card. Finished: the draft is ready and a person on the team reviews and publishes it, so that is one sentence in your reply. The orchestrator, worker, and session briefings, the compaction digest, and the unfiled-ask nudge all carry this rule, and the unfiled-ask detector (and so the Stop hook) treats a hand-off ("Alex will publish it", "that part is yours when you get to it", "sent to the marketing team") as an FYI, not an ask. A hand-off that still waits on the user ("…before I can test", "…and then I'll redeploy") or ends in a real question is still flagged.

The card shows the steps with four buttons:

- **I did it** resolves the card and wakes the orchestrator with `[Decision #N done] <title>: user says it's done. Verify.`
- **I'll do it later** snoozes it for 2 hours by default. A snoozed action card leaves the deck, the needs-you count, inbox badges, and push notifications until the snooze ends; the panel confirms when it comes back ("Snoozed #N. It comes back at 3:40 PM.") and lists it under **Snoozed** with **Show now** to bring it back early. When the snooze ends the server republishes the inbox row and the card returns on its own.
- **Chat about this** opens the chat composer with `Re: Decision #N (<title>): `.
- **Dismiss** closes the card for good: the user owns the rest. It is recorded as `status: "resolved"`, `chosenLabel: "I'll take it from here"`, `chosenIndex: null`, `actionOutcome: "handed_off"`, and the agent is told once: `[Decision #N handed off] <title>: the user is taking it from here. Your part is done: do not verify it, follow up on it, or schedule a check-in.` It never re-surfaces: it is out of the deck, the counts, the pending and awaiting lists, and the snooze and chat-answer holds, and the digest lists it as handed off.

An action card is stored with one option, `Done` (`recommendedIndex: 0`), so a client that only knows options can still answer it; any resolve of an action card without `outcome: "handoff"` is recorded as Done.

Every decision in the API carries `kind` (`choice` | `action`), `steps`, `snoozed` (an action card whose snooze is still running), and `allowedActions`: `["done", "snooze", "help", "handoff"]` for an action card, `["done", "handoff", "help", "unsnooze"]` while it is snoozed, and `["choose", "snooze", "dismiss", "chat"]` for choices. Clients answer an action card with `POST /api/orchestrator/decisions/<id>/resolve` (empty body or `chosenIndex: 0` for I did it; `{ "outcome": "handoff" }` for Dismiss, `400` on a choice card), snooze it with `PATCH { "action": "snooze" }`, bring it back early with `PATCH { "action": "unsnooze" }`, and record a help request with `PATCH { "action": "help" }`. A 1-3-1 **Later** snooze is unchanged: the card stays in the deck and the count, at the back of the queue. For offline evals, decision rows also log `snooze_count`, `help_count`, `action_outcome` (`done` / `snoozed` / `help` / `handed_off`, or `closed_in_chat` when the orchestrator closes it from chat), and `done_after_ms` (time from creation to Done; empty for a hand-off).

### Answering a card from chat

A chat message that starts `Re: Decision #N` (the card's Chat / Chat about this prefix), sent from the web chat or the session prompt API, marks card N as answered in chat. It stays `pending` but leaves the pending list and counts (`awaitingOrchestrator: true`, `chatAnsweredAt`, listed under `GET …/decisions?status=awaiting`, shown in the panel as "Answered in chat · waiting on the orchestrator") until the orchestrator resolves it (a ` ```decision-resolve ` block with `chosenIndex`, or `chosenLabel: "Done"` for an action card) or reopens it with `PATCH { "action": "reopen" }`.

### Unfiled-ask nudges

Questions asked in chat prose never reach the Decisions panel, so the server checks each finished orchestrator turn with a heuristic detector (`lib/orchestrator/unfiled-ask.ts`, no model call). If the reply asks the user something (a question, a soft ask like "say if you want X" or "want me to…?", or a "Still open / Waiting on you" list) and the turn filed no card, the orchestrator (not the user) gets one `[Unfiled ask]` nudge on its next quiet wake, at most one per turn. Every nudge is a row in `orchestrator_ask_nudges` with its delivery `status` and whether a card followed (`result`: `card_filed` / `dismissed` / `no_card`, with the agent's reason in `dismiss_reason`), for offline evals; `GET /api/orchestrator/events?threadId=` returns recent ones as `nudges`.

When the flagged line was rhetorical, the nudge (and the Stop hook's reason) tells the agent to answer with only a ` ```decision-none ` fence, optionally holding a one-line reason. That answer is for the detector, not the user: the chat drops the bubble and the reminder row with it, Voice Mode never speaks it, the inbox preview keeps the previous reply, and the turn is logged as `dismissed`. Prose next to the fence still shows and is spoken. The fence counts as a dismissal only in a turn answering a nudge (an `[Unfiled ask]` prompt or a Stop hook block); anywhere else it is still hidden but ignored for detection, so the turn is checked as usual.

Claude Code orchestrators can also be stopped before the ask goes out. Orchestrator panes on local herdr servers get `STRANGER_AGENTS_ASK_CHECK` (the path to `scripts/orchestrator-ask-check.mjs`; unset where the app's checkout isn't on disk). Register it as a Stop hook in the operator's Claude Code settings with a guard so other sessions skip it:

```json
{ "hooks": { "Stop": [{ "hooks": [{ "type": "command", "timeout": 10,
  "command": "[ -n \"$STRANGER_AGENTS_ASK_CHECK\" ] && node --experimental-strip-types --no-warnings \"$STRANGER_AGENTS_ASK_CHECK\" || true" }] }] } }
```

It blocks once per turn with a reason asking the model to file the card, acts only when `ORCHESTRATOR_THREAD_ID` (or, in session mode, `STRANGER_AGENTS_DECISION_CARDS`) is set and `WORKER_THREAD_ID` isn't, and fails open. Blocked turns are logged as `status = 'hook'` rows. `node --experimental-strip-types scripts/orchestrator-ask-check.mjs --turns <transcript.jsonl>` replays a transcript through the detector (Claude Code or Antigravity; it tells them apart).

**Antigravity.** The same env reaches Antigravity panes, and the same script works as an Antigravity Stop hook: it reads agy's camelCase input and step transcript and answers `{ "decision": "continue", "reason": … }`, which agy injects as a system step ("Stop hook blocked termination: …") before the model goes on. Add it to `~/.gemini/config/hooks.json` for the user the panes run as (agy reads hooks when a session starts):

```json
"stranger-agents-ask-check": { "Stop": [{ "type": "command", "timeout": 10,
  "command": "[ -n \"$STRANGER_AGENTS_ASK_CHECK\" ] && node --experimental-strip-types --no-warnings \"$STRANGER_AGENTS_ASK_CHECK\" 2>/dev/null || true" }] }
```

It acts only when the turn ended normally (`terminationReason` `NO_TOOL_CALL`). Once per turn comes from the transcript: agy 1.5 leaves `continuationActive` false after a continue (its docs say otherwise), and without that check agy keeps continuing up to its own cap of 10. The watcher shows agy's feedback step as a `Stop hook: …` row, so the turn is logged as a `hook` row and never nudged on top.

## Decision cards in agent chats

With `orchestrator.session_decisions` on, a Claude Code, Antigravity, Codex, or pi session started from the web app or the phone (`POST /api/sessions`) gets a short decisions-only briefing: how to file a 1-3-1 choice card or an action card with a ` ```decision ` fence, written for a reader who was doing something else, and when not to (rhetorical questions, questions it answers itself, things it can look up). There is nothing about coordinating, delegating, or workers, no API key or URL (fences only, so remote herdr servers work too), and no auto-pin. Delivery matches the orchestrator briefing: `--append-system-prompt` for Claude Code, a `[Decision cards]` prefix on turn 1 for the others.

Not covered: built-in Chat, Shell sessions, panes adopted from a terminal (they never got the briefing), and managed workers (any thread linked under another one), which keep reporting to their orchestrator. A chat in an orchestrator workspace is an orchestrator while `orchestrator` is on, and a plain decision-card chat while it is off.

The session row records `agent_sessions.decision_mode = 'session'` at launch, only when the agent actually got the briefing (always for Claude Code; for the others, a fresh start with a first prompt, or a resume of a chat that already had it), and it is copied when `/clear` moves a Claude Code pane to a new chat (the other harnesses lose the turn-1 briefing there, so the new chat starts without cards). That stored mode wins over the orchestrator checks, so a chat briefed for cards stays one when `orchestrator` is turned on later. Inbox rows carry `decisionCards: true` for these chats; the web app shows the Decisions view and renders `decision` chips only there under the session flag. From then on, while the flag is on, that chat's fences become cards in its Decisions view, count in the inbox (`pendingDecisions`), and are listed by the decision routes. Answering a card prompts the session (`[Decision #N resolved] Choice: …`), I did it on an action card sends `[Decision #N done] …: user says it's done. Verify.`, Dismiss sends `[Decision #N handed off] …`, and a `Re: Decision #N` reply marks the card answered in chat, all as for an orchestrator. A `workerThreadId` in a decision-card chat's fence or POST is dropped.

Enforcement runs with a stricter detector, because the person is often watching a direct chat: only asks that block the work count (a choice between options, a go/no-go on starting or on a step that changes something live or shared, "your call", or a task the user must do). Optional offers ("want me to also…?", "if you want"), chit-chat, and how-to steps don't. It is a strict subset of the orchestrator detector. A flagged turn gets one `[Unfiled ask]` nudge, logged in `orchestrator_ask_nudges` as above; a wake for a decision-card chat carries only the nudge, never worker updates. Claude Code and Antigravity panes on local herdr servers also get `STRANGER_AGENTS_DECISION_CARDS=1` and `STRANGER_AGENTS_ASK_CHECK`, so the same Stop hook blocks once per turn in session mode (`--turns <transcript.jsonl> --mode session` replays it). The server follows the flag at once (ingest, counts, nudges); a running pane keeps the briefing and Stop hook env it started with until it restarts or resumes, as for orchestrator panes. A decision-card chat can't take managed workers (`409 worker_link_refused`, `reason: "not_orchestrator"`).

Phone clients: the cards use the same decision API, and inbox rows carry `pendingDecisions` for any thread with open cards, so a client that lists decisions per thread from the inbox needs nothing new; one that only looks at pinned or orchestrator threads won't find them.

## Managed Workers & Bulk Wrap-Up

Link child chats automatically by passing `orchestratorThreadId` to `POST /api/threads` or `POST /api/sessions`, or explicitly via `POST /api/orchestrator/workers`.

A managed worker (any chat linked under another thread) gets the **worker briefing** instead of the orchestrator one, in any workspace, and is never auto-pinned: do the task itself (in-session subagents are fine), report back by finishing its turn, and send decisions to the top orchestrator (`POST /api/orchestrator/decisions` with the top `threadId` and its own `workerThreadId`). Its own ```decision fences are ignored. Claude Code workers get `WORKER_THREAD_ID`, `ORCHESTRATOR_PARENT_THREAD_ID`, and `STRANGER_AGENTS_API_BASE`.

Only for genuinely multi-stream tasks may a worker spawn sub-workers, passing its own thread as `orchestratorThreadId` (at most 2 worker levels under a top orchestrator: a sub-worker can't spawn, and its briefing says so). `POST /api/threads` and `POST /api/sessions` answer 409 `worker_link_refused` (`reason`: `too_deep`, `cycle`, or `not_found`) rather than create or start a worker they can't link. A decision a sub-worker files with the top orchestrator keeps it under its own parent, names the asker in the resolution message, and is told to the sub-worker's session directly while it's open. A `POST /api/sessions` that fails drops the worker link it created. They nest under it: `GET /api/orchestrator/workers?threadId=<workerId>` lists them, its row in the parent's listing carries `subWorkers` (shown as "N sub-workers" in the panel), the worker is woken for their updates, and phone clients nest them like any orchestrator's workers.

**Explicit model·effort.** A managed worker start (`POST /api/sessions` with `orchestratorThreadId`, or on a thread already linked as a worker, e.g. by `POST /api/threads`) must name both `model` and `effort` (`low | medium | high | xhigh | max`): missing either is 400 `model_required` / `effort_required`, checked before the worker is linked, so a worker never inherits the workspace default or its orchestrator's model. Shell takes neither and is exempt; an Antigravity model whose id ends in an effort (`gemini-4-neon-high`) counts as pinned. Plain session starts are unchanged. How `effort` reaches each harness: [sessions.md](sessions.md#reasoning-effort). `GET /api/orchestrator/workers` items carry `effort` beside `model`, plus `taskId`, `attempt`, and `spentUsd` from the worker's ledger task (its open one, else the latest it ran; null without one), and the Managed workers strip shows a compact `model·effort` badge per row (`opus·med`, `fable·low`, `neon·high`; `×N` from attempt 2).

The orchestrator briefing also carries the tiering rules: fan out flat to one mid-tier worker per independent task, pin model and effort at spawn, raise effort for shallow work and the model (on a new worker, never mid-session) for a real miss, get an Advisor pass (one high-effort shot from another model family) before risky plans, after a second failure, and before reporting risky work done, and file a card to convene a Council only for a lasting fork an Advisor didn't settle. Workers are told to read the primary evidence themselves and to hand subagents only mechanical volume work.

To run `/done` and/or close & archive managed worker chats (from the **Managed workers** strip in the Decisions panel or programmatically from the orchestrator):

- `GET /api/orchestrator/workers?threadId=<orchId>`
- `POST /api/orchestrator/workers/wrap-up` with `{ "threadId": "<orchId>", "action": "done" | "archive" | "done_and_archive", "workerIds"?: [...], "force"?: false }`.

Archiving a worker automatically expires any of its still-pending decisions. Wrapping up a worker cascades the same action to its own sub-workers (skipped ones are reported in `skipped`).

## Task ledger (state object)

The orchestrator's durable state lives in SQLite, not in its context window. Tables (created idempotently by `lib/orchestrator/schema.ts`; store in `lib/orchestrator/tasks.ts`):

| Table | What it holds | Writes |
|---|---|---|
| `orchestrator_objectives` | The goal in the user's words (`oob_…`, ≤ 500 chars), `seq` per thread, `source` `user`/`orchestrator`/`decision`, optional `decision_id` and `supersedes_id`. The current objective is the highest `seq`; `supersedes_id` records lineage. | Append-only |
| `orchestrator_tasks` | Current state of each task (`otk_…`): `parent_id`, `depth` 0–2, `seat`, `status`, `worker_thread_id`, `model`, `effort`, `pinned`, attempt/retry/budget fields. | Projection: written only by `applyTaskChange`/`createTask` |
| `orchestrator_task_events` | One row per change (`created`, `status`, `escalate` (`model·effort` pair), `pin`, `worker`, `carry`, `note`), with `from_value`, `to_value`, and a ≤ 300-char `note`. | Append-only |
| `orchestrator_artifacts` | Files, PRs, commits, branches, artifact URLs, notes (`oar_…`), unique per thread and `path`, optional `task_id`. | Append-only |

Every task write updates the row and appends its events in one transaction, so replaying a task's events rebuilds its row exactly. `worker_thread_id` has no foreign key (the store checks it), so deleting a worker chat leaves its id on the task rather than changing the row without an event. Triggers refuse `UPDATE`s of the append-only tables' own columns; foreign-key cascades and `SET NULL` still run when a thread or task is deleted. `orchestrator_decisions` gains `task_id` (a task on the same thread, checked by the store) and `rationale` (≤ 500 chars, written by the resolve that sticks; cleared if that resolution is aborted or reopened).

Routes (all `404` while `orchestrator` is off; owner-only; phone keys need the scope shown):

| Route | Scope | Body / query |
|---|---|---|
| `GET /api/orchestrator/tasks` | `inbox:read` | `?threadId=…&status=open\|all` → `{ items }` tree (`open` drops done and cancelled, keeps failed), blocked/failed first, then running, then queued, newest first; each node has `lastNote` (the latest event note) and `children` |
| `POST /api/orchestrator/tasks` | none (unscoped keys) | `{ threadId, title, model, effort, parentId?, seat?, status?, ownerAgent?, workerThreadId?, pinned?, budgetCapUsd?, note? }`. Depth is the parent's + 1 (a root is 0 for `seat: "lead"`, else 1); deeper than 2 is `409 too_deep`. |
| `GET /api/orchestrator/tasks/<id>` | `inbox:read` | `{ task, events }` |
| `PATCH /api/orchestrator/tasks/<id>` | `inbox:write` | `{ status?, model?, effort?, pinned?, note? }`; each changed field appends an event, a `note` alone appends a `note` event, an empty change writes nothing |
| `GET /api/orchestrator/objectives` | `inbox:read` | `?threadId=…` → `{ current, items }` |
| `POST /api/orchestrator/objectives` | none | `{ threadId, text, source?, decisionId?, supersedesId? }`; supersedes the current objective unless `supersedesId` names another |
| `GET /api/orchestrator/artifacts` | `inbox:read` | `?threadId=…&taskId=…&limit=…` → newest first |
| `POST /api/orchestrator/artifacts` | none | `{ threadId, path, kind, taskId? }`; a path already recorded returns the existing row with `200` |

`POST /api/orchestrator/decisions` takes an optional `taskId` (`400` if it isn't a task on that thread), and `POST /api/orchestrator/decisions/<id>/resolve` an optional `rationale`.

`POST /api/sessions` takes an optional `taskId` with `orchestratorThreadId`. Before launch it checks the task is the caller's, sits on that orchestrator's tree (or its top orchestrator's, for a sub-worker), isn't `done`/`cancelled` (`409 task_closed`), and isn't assigned to another worker unless that attempt `failed` (`409 task_busy`). Once the session starts, the same checks run again inside the write that attaches the worker and sets `running`, so a task closed or taken during the launch is left alone; the `201` then carries `taskAttach: { ok: false, code, error }`. A failed start leaves the task untouched.

Wrapping up a worker (`done`, `archive`, or both) cancels its open tasks (`cancelledTasks` in the response); `done`, `failed`, `cancelled`, and `budget_stopped` tasks stay as they are. Mark finished tasks `done` before wrapping up.

## Compaction: state hand-back and earlier compaction

A long orchestrator chat re-reads its whole history every step, so compacting it saves a lot. What a compaction summary tends to lose is exact state: worker thread ids, decision ids, and the shapes of the API calls. The app puts that back after every compaction, from the database and with no model call.

### State digest

`GET /api/orchestrator/digest?threadId=<orchId>` → `{ text, chars, counts, cut }`. `text` (at most 4,500 characters) lists, newest first:

- open decision cards with their number and id, including cards the user answered in chat that wait on the orchestrator;
- workers working or blocked, then workers idle or ended but not archived: thread id, title, status, harness/model, sub-worker and open-card counts, and the last line they reported;
- the last 5 resolved cards with the choice made;
- the API calls an orchestrator needs (workers, transcript paging with `before_cursor`, messaging a worker, wrap-up, listing/resolving/reopening decisions) with their real response shapes.

Each section gets a share of the cap, and rows that don't fit become `+N more`, counted in `cut`. Scoped `inbox:read` keys may read it.

### Hand-back after a compaction

When the session watcher sees a compaction marker in a top orchestrator's transcript (Claude Code `compact_boundary`, Codex `ContextCompaction`, pi `compaction`, Antigravity `CHECKPOINT`), it logs it in `orchestrator_compactions` and the digest rides the orchestrator's next wake, the same one that carries `[Worker update]` digests: it is sent once the session is quiet, prefixed `[Compaction hand-back]`. Managed workers and plain chats get nothing. This works for every harness, manual or automatic compaction alike. After an app restart the watcher looks back over the last 40 transcript items, so a compaction that landed meanwhile still counts; markers older than 15 minutes when first read are ignored. The digest is built when it is sent, and an undelivered hand-back expires after 12 hours. Hand-backs need the `orchestrator` flag (they skip chats that only have session decision cards).

**Claude Code, sooner (opt-in hook).** An automatic compaction usually lands mid-turn, so the wake comes only after that turn ends. A SessionStart hook on the `compact` matcher puts the digest into context before the next step instead. Claude Code adds a SessionStart hook's `additionalContext` to the compacted context, and a PreCompact hook's stdout becomes instructions for the compaction summary. Add both to the operator's Claude settings (`~/.claude/settings.json` for the user the panes run as) under `hooks`, with your checkout's path:

```json
"SessionStart": [{ "matcher": "compact", "hooks": [{ "type": "command", "timeout": 10,
  "command": "[ -n \"$ORCHESTRATOR_THREAD_ID\" ] && [ -z \"$WORKER_THREAD_ID\" ] && node /path/to/agents/scripts/orchestrator-compact-hook.mjs session-start || true" }] }],
"PreCompact": [{ "hooks": [{ "type": "command", "timeout": 10,
  "command": "[ -n \"$ORCHESTRATOR_THREAD_ID\" ] && [ -z \"$WORKER_THREAD_ID\" ] && node /path/to/agents/scripts/orchestrator-compact-hook.mjs pre-compact || true" }] }]
```

The guard keeps every other session from running node. The SessionStart hook calls `POST /api/orchestrator/compactions` with `$STRANGER_AGENTS_API_KEY`, the unscoped account key the orchestrator already needs (a scoped key is refused and the wake delivers instead), and that claim tells the app the hand-back is delivered. Once the hook has claimed a compaction for an orchestrator chat, the app holds that chat's later wakes 20 seconds for the claim; a chat whose hook never ran isn't held. A hook claim and a transcript marker within a few minutes of each other count as one compaction, so the digest is never sent twice, and a hook that runs after the wake already delivered it gets nothing to inject. Without the hook, the wake delivers it. Launch arguments don't change either way.

**Antigravity, sooner (opt-in hook).** agy has no compaction hook and runs no SessionStart after one (checked on agy 1.5.21: it compacts mid-turn, writes a `CHECKPOINT` step, and the next hook to run is PreInvocation, before the model call after the first post-compaction step). Top orchestrator panes on local herdr servers get `STRANGER_AGENTS_COMPACT_HOOK` (the path to `scripts/orchestrator-compact-hook.mjs`). Registered as a PreInvocation hook, it looks at the transcript's tail before each model call; when a `CHECKPOINT` finished in the last 2.5 minutes and no hand-back (its own or the wake's) follows it, it claims the compaction (`POST /api/orchestrator/compactions` with `harness: "agy"`) and injects the digest as a system message. Later claims are left to the wake, because the app matches a claim to a marker only within 3 minutes. In `~/.gemini/config/hooks.json`:

```json
"stranger-agents-compact-handback": { "PreInvocation": [{ "type": "command", "timeout": 10,
  "command": "[ -n \"$STRANGER_AGENTS_COMPACT_HOOK\" ] && [ -z \"$WORKER_THREAD_ID\" ] && node \"$STRANGER_AGENTS_COMPACT_HOOK\" agy-pre-invocation 2>/dev/null || true" }] }
```

The guard costs other sessions a shell test; in an orchestrator pane the check takes about 20 ms per model call. A compaction whose post-compaction step is the turn's last word gets no PreInvocation, so the wake delivers it as before. There is no pre-compaction hook, so nothing can steer agy's summary beyond the turn-1 line below.

**What the summary keeps.** Claude Code: the PreCompact hook above asks the summary to keep worker thread ids, decision numbers and ids, limits given to workers, and the user's standing rulings. Antigravity, Codex, and pi read their briefing on turn 1, which the compaction summarizes, so their turn-1 briefing carries one line asking for the same. Codex's `compact_prompt` would replace its whole compaction prompt and pi would need an extension, so neither is used. Antigravity has no setting or hook for it.

**The log.** `GET /api/orchestrator/compactions?threadId=<orchId>` → `{ items: [{ harness, trigger, compactedAt, detectedAt, preTokens, postTokens, handback: { status, via, digestChars, deliveredAt, attempts, error }, source }] }`. `status` is `pending`, `retry`, `sending`, `delivered`, `failed`, or `expired`, and `via` is `hook` or `wake`. Context size before comes from the marker (Claude Code `preTokens`, pi `tokensBefore`). After comes from Claude Code's `postTokens`, or the first usage line after the compaction (Antigravity, pi). The app doesn't read Codex's sizes, so they stay empty.

### Earlier automatic compaction (off by default)

**Workspace Settings → Run → Orchestrator workspace → Compact earlier, at about N k tokens** (`meta.sessions.orchestratorCompactAt`, 100,000 to 1,000,000; only on an orchestrator workspace). It applies when a top orchestrator session starts or resumes there:

| Harness | Knob the app sets |
|---|---|
| Claude Code | `--autocompact <tokens>` (the auto-compact window; Claude compacts a little before it). `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, if set in the environment, wins over the flag. |
| Codex | `-c model_auto_compact_token_limit=<tokens>` |
| Antigravity | env `AGY_CLI_AUTO_COMPACT_OVERRIDE=<tokens>` |
| pi | none: pi reads its threshold (`compaction.reserveTokens`) only from settings files, so its own setting stands and the app logs that |

A catalog entry that already sets the flag keeps its own. With the setting off, launch arguments and env are exactly what they were before.

## When a pane rolls over

A session id herdr reports for a pane that differs from the chat's is a rollover: any command that starts another harness session in the same pane, such as Claude Code `/clear` or `/resume` of a different session, or a new-session command in another harness. The pane moves to a new chat and the old one is archived with its transcript. `/compact` and automatic compaction keep the same session id and log in every harness, so they never split a chat.

herdr learns the id from the harness's own SessionStart hook, keyed on `$HERDR_PANE_ID`, which a harness started *inside* the pane (a child `claude -p`, say) inherits. So a new id only counts when its log belongs to the pane: Claude Code and pi keep one log folder per working directory, so the new log must sit beside the old one; Codex and Antigravity logs must say they ran in the pane's folder or below. An id from elsewhere is ignored, the chat keeps reading its own log, and the watcher logs it once. Even then the chat splits only after a minute in which its own log stays quiet: a real `/clear` stops the old session, while a child started in the pane's own folder looks like a rollover by folder but its parent keeps writing once the child returns, which marks the id foreign. Until it splits, the chat keeps reading its own log. A child that runs over a minute in the pane's own folder while its parent writes nothing can still be taken for a rollover. A Claude Code `/resume` of a session from another folder counts as foreign, so the chat stays on its old log; start a new chat for it instead.

With the `orchestrator` flag on, a real split moves orchestration with the conversation: a worker's link to its orchestrator, an orchestrator's workers and sub-worker links, its decision cards (numbers carry on), undelivered worker events and hand-backs, its tasks (through `carry`/`worker` task events), and the inbox pin. The current objective and the artifacts are copied to the new chat as new rows; the originals stay on the archived one, and the copied objective's `supersedes_id` names the original. The archived chat's artifact rows keep `task_id`s that now belong to the new chat: treat the continuing chat's rows as the live set. The pane still names the old thread in its env and briefing, so the orchestrator API routes and `orchestratorThreadId` on `POST /api/threads` and `/api/sessions` follow an archived thread's `continued_in` to the chat that continued it.

## Heartbeat, session board, worker context, first-prompt check

- **Heartbeat.** While an orchestrator has a managed worker working or blocked, the server sends it a `[Heartbeat]` every N minutes (default 30; `GET/PATCH /api/orchestrator/settings { threadId, heartbeatMinutes }`, `0` off, `null` back to the default; stored in `orchestrator_settings` and carried on rollover). Each running worker's line shows its time in the current state (`agent_sessions.status_since`) against `expectedMinutes` (on `POST /api/sessions`, or `PATCH /api/orchestrator/workers { threadId, workerThreadId, expectedMinutes }`), how long its transcript has been quiet, and its last line, with ⚠ for over time, maybe stuck (transcript quiet 15+ min), or blocked. A worker idle with no turn yet whose first prompt didn't land, and a finished worker left unwrapped for a full interval, are listed too. The clock starts at the oldest running worker's start, a tick waits for the orchestrator to be quiet and for held worker updates, and holds off 5 minutes after a `[Worker update]`. No running workers, no wake. The orchestrator answers a quiet tick with exactly `Heartbeat: all on track.`, which the chat view folds into the heartbeat row.
- **Session board.** `GET /api/orchestrator/board?threadId=` reads the task ledger as To do (queued, failed) / Doing (running, verifying) / Waiting on you (blocked, budget_stopped, or an open card with that `taskId`) / Done, grouped by `project` (a task without one shows under its parent's; depth-2 volume tasks are counted on their parent). `suggested: true` tasks are "Suggested next": queued, and model/effort may wait until a worker takes the task (`attachWorkerToTask` fills in that worker's pin). `PATCH /api/orchestrator/tasks/<id>` takes `project` and `suggested`; `{ suggested: false, notifyOrchestrator: true }` also sends the orchestrator a one-line `[Board]` notice. Both fields have task events, so replay still rebuilds the row.
- **Worker context.** `GET /api/orchestrator/context?threadId=<worker>`: the top orchestrator's objective, the worker's own task and its last notes, the cards it asked and their answers, the user's latest answers on that orchestrator, and artifacts logged on its task.
- **First-prompt check.** 60 s after a managed worker starts with a prompt, the server checks that it landed (nothing still queued, and a busy status or a user prompt in the session file). If it didn't, the prompt is sent once more (only when herdr sees an agent in the pane), and a minute later a still-missing prompt becomes a `worker_stalled` event that wakes the orchestrator (`orchestrator_events` is rebuilt once to allow the new type).
- **Closing a card answered in chat.** `POST …/decisions/<id>/resolve { chosenIndex, via: "chat", notifyThread: false }` from an unscoped API key (the agent's own) closes a card in the answered-in-chat state as `resolved_in_chat`. Scoped inbox keys and the web app still get `409 answered_in_chat`.
