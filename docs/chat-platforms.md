---
title: Slack, Discord & CLI
summary: Reach the same agent from Slack/Discord via the bundled gateway daemon and from Claude Code / Codex
read_when:
  - Adding Slack or Discord to an agent
  - Letting Claude Code / Codex share the agent's memory
  - Understanding how the web app, the gateway, and CLI agents relate
  - Configuring the claims verification pass for gateway replies
  - Adding a website chat widget / site search backed by the gateway (webchat)
---

# Slack, Discord & CLI

Stranger Agents (this repo) is the **web** chat surface. Two other surfaces let you
reach the same agent elsewhere:

- **Slack / Discord / walkie / Ember / website chat** — provided by the bundled gateway daemon at
  [`plugins/gateway/`](../plugins/gateway/README.md) (Ember setup: "Ember chat
  (webhook bot)" in that README; website chat: [Webchat](#webchat) below).
- **Claude Code / Codex** — your CLI, connected to the agent's shared memory.

## How the pieces relate

The web app and the gateway ship in one repo but run as **sibling services**,
not a stack. Each calls LLM providers directly. What ties them into "one agent"
is a shared [AutoMem](./memory.md) instance, shared personality files, and a
shared messages DB.

```
  Web browser ───────▶ agents web app (server.mjs) ───────┐
                                                           ├──▶ LLM providers
  Slack / Discord ───▶ plugins/gateway (src/index.js) ─────┘    (Anthropic / OpenRouter / …)
                              │
  Claude Code / Codex ──▶ mcp-automem ──┐
                                        ▼
                                   AutoMem  ◀── all three share one memory store
```

> The web app does **not** proxy through the gateway, and the gateway does not
> run the web UI. Run whichever surfaces you want; point them all at the same
> AutoMem to keep the agent's memory consistent.

## Slack / Discord Gateway

The gateway is a long-running daemon that connects an agent to Slack (Socket
Mode), Discord, and walkie P2P channels, with per-deployment identity, ACLs,
tools, and skills.

### Install

```bash
cd plugins/gateway
npm install          # own dependency tree, separate from the web app
cp .env.example .env # fill in tokens
npm run check && npm start
```

Full details — deployment directories, plugin tools, the systemd unit — in the
[gateway README](../plugins/gateway/README.md). Org-specific deployments
(identity files, ACL bindings, plugin tools) belong in your own plugin repo,
pointed at via `STRANGER_AGENTS_GATEWAY_CONFIG_DIR`.

### Keys it needs

| Want | Keys |
|------|------|
| **An LLM provider** (required) | `ANTHROPIC_API_KEY`, or `OPENAI_COMPATIBLE_*` (OpenRouter), or `GOOGLE_AI_API_KEY` — same options as the web app |
| **Slack** | `SLACK_BOT_TOKEN` (`xoxb-…`) + `SLACK_APP_TOKEN` (`xapp-…`, Socket Mode). One pair per workspace. |
| **Discord** | `DISCORD_BOT_TOKEN` + `DISCORD_ADMIN_ID` (your numeric user ID) |
| **Shared memory** | `AUTOMEM_ENDPOINT` + `AUTOMEM_API_KEY` (point at the same AutoMem as the web app) |

#### Slack app setup

1. **api.slack.com/apps → Create New App** (from scratch).
2. **Socket Mode → enable** → generate an **App-Level Token** (`xapp-…`) with `connections:write` → `SLACK_APP_TOKEN`.
3. **OAuth & Permissions → Bot Token Scopes**: `chat:write`, `channels:read`, `groups:read`, `im:read`, `mpim:read`, `users:read`, `reactions:read`, `reactions:write`, `files:read`, `pins:read`.
4. **Event Subscriptions → enable**, subscribe to bot events: `message.channels`, `message.im`, `app_mention`.
5. **Install to Workspace** → copy the **Bot Token** (`xoxb-…`) → `SLACK_BOT_TOKEN`.
6. Invite the bot to channels: `/invite @YourAgent`.

Socket Mode means the gateway dials out — **no public webhook/HTTPS endpoint
required**, which is handy behind NAT. Never have the bot self-join channels;
invite it.

#### Optional App Home tab

A deployment can render the bot's Slack **Home** tab with its own module:
set `platforms.slack.app_home.module` in `deployment.yaml` (path relative to
that file), enable **App Home → Home Tab** and subscribe to the
`app_home_opened` bot event. The module default-exports a factory that returns
`{ handleOpened, handleAction?, actionPattern? }`; the gateway calls it on
every Home tab open, routes matching block actions from the Home view only
(default `^app_home_`) to `handleAction`, and publishes a neutral fallback
view if either throws. A missing or empty `module` fails at startup.

The handlers run with the bot's client for whoever opens the tab. The gateway
passes the acting user's resolved ACL profile to both handlers as `access`;
set `app_home.allowed_profiles` to have the gateway gate the tab and its
actions to those profiles (admins always pass). Without it, the module owns
authorization and must check `access` before any side effect. The contract is
documented at the top of `plugins/gateway/src/platforms/slack/app-home.js`.
Without the config block the gateway does not listen for `app_home_opened`.

#### Discord bot setup

1. **discord.com/developers → New Application**.
2. **Bot → Reset Token** → copy → `DISCORD_BOT_TOKEN`.
3. **Bot → Privileged Gateway Intents → enable Message Content Intent** (required to read messages).
4. **OAuth2 → URL Generator**: scope `bot`; permissions Send Messages, Embed Links, Read Message History, Send Messages in Threads. Use the URL to invite the bot.
5. Enable Developer Mode in Discord, right-click yourself → Copy User ID → `DISCORD_ADMIN_ID`.
6. Invite the bot with **Attach Files** permission if replies may include generated files (`[UPLOAD: path]`).

On every platform, `[UPLOAD:]` paths must sit under the deployment's
`uploads.allowed_roots` (default `data/uploads`) or be one of the gateway's own
exports; anything else, plus dotfiles and secret-looking names, is skipped with
an "Attachment skipped" note instead of being attached. See the `uploads`
block in `plugins/gateway/config/deployments/example/deployment.yaml`.

Discord replies follow the same contract as Slack: long answers are split
into messages that each stay under Discord's 2000-character limit with code
fences kept intact, markdown tables render as aligned code blocks (header
repeated on every continuation), text attachments earlier in a thread are
inlined into the model's history under the same byte budgets, and `@mentions`
of other people reach the model as readable names. When a non-admin DMs the
bot, the admin gets a heads-up DM (5-minute per-user cooldown); set
`platforms.slack.dm_admin_notify: false` or `platforms.discord.dm_admin_notify: false`
to turn that off. On Slack, DMs refused by the DM gate
(`acl.workspaces.<ws>.dms`) send their own heads-up even when
`dm_admin_notify` is off; set `platforms.slack.dm_refused_notify: false` to
silence those.

### Personality & config

The gateway loads identity/soul Markdown into its system prompt (same idea as
[personality.md](./personality.md)) and routes models via deployment-specific
config (`config/deployments/<id>/deployment.yaml`). Keep gateway permissions
separate from web-app admin permissions unless your deployment explicitly
syncs them.

### Ambient replies (unanswered questions)

In channels you opt in, the Slack gateway can answer top-level member
questions that nobody tagged it in, once staff have had a chance to answer
first. Configure it per workspace in `deployment.local.yaml`:

```yaml
acl:
  workspaces:
    acme:
      ambient_replies:
        channels:
          - help
          - { name: bot-testing, wait_minutes: 2, staff_questions: true }  # staff posts are eligible
        wait_minutes: 30            # staff get this long to answer first
        quiet_wait_minutes: 2       # optional: wait this long instead when no staff posted recently
        staff_active_minutes: 120   # "recently" for quiet_wait_minutes (default 120)
        max_age_hours: 12
        max_replies_per_hour: 6
        max_classifier_failures: 3  # give up on a message after this many classifier errors...
        classifier_give_up_minutes: 30  # ...spanning at least this long since the first one
        classifier_model: <catalog model id>
        product: "Acme Widgets"
        guidance: ""                # extra classifier rules for this product, appended to the prompt
        staff_profiles: [team]      # profiles whose members count as staff
        staff_mention_check: true   # skip staff posts that only mention the bot (any channel)
        staff:                      # explicit roster, for staff whose Slack email isn't mapped
          - { name: Pat, slack_ids: [U123] }
          - { name: Sam, emails: [sam@example.com], left: 2026-01-31 }
```

Every `poll_seconds` (default 120) the gateway reads each channel's recent
history and treats one author's back-to-back posts as one question. It skips
questions that staff wrote, that mention the bot (the normal path answers
those), or that already have a staff reply in the thread. Replies from other
members don't block it. After `wait_minutes`, a classifier
(`src/runtime/ambient-classifier.js`) decides whether the message is a
question the assistant should take, as opposed to an announcement, thanks,
feedback, a roadmap question, or an account issue only staff can handle. A
`reply` runs a normal turn in the message's thread, with a note that nobody
tagged the bot. Decisions are stored in the history DB's `ambient_decisions`
table, so each question is judged once, even across restarts. A classifier call
that errors or takes longer than 15 s is retried on the next sweep. Once it has
failed `max_classifier_failures` times and `classifier_give_up_minutes` have
passed since the first failure, the message is recorded as a `classifier_error`
skip. That skip is permanent, like any other decision: an outage longer than
the give-up window drops the questions pending during it. Grep the log for
`category=classifier_error`.

With `quiet_wait_minutes` set (workspace-wide or per channel entry; `false` on
an entry turns an inherited value off), the wait drops to that many minutes
when no staff member has posted in the channel within `staff_active_minutes`:
no top-level post (joins and topic changes don't count), no reply in an
unanswered question's thread, and (Slack) no recent staff reply in a thread
whose `reply_users` list staff (that thread is read to check the reply times).
The window is measured back from each sweep, not from the question: "no staff
around right now". In a `staff_questions` channel the pending questions
themselves don't count as staff activity. A failed user lookup or thread read
counts as staff activity (the longer wait), and so does a sweep that would need
more than 5 thread reads for the check; unchanged threads aren't re-read. The
long wait exists so staff can answer first; when nobody from staff is around,
it only delays the member. On Ember, staff replies inside threads that already
have a decision aren't seen, so a staff member active only there doesn't count.
A quiet wait shorter than `burst_minutes` can decide a question while the
author is still posting; their messages after a classifier decision made under
the quiet wait become a new question (judged on its own, with the earlier ones
as context). Every other decision, including the gate's skips, still closes
the whole burst. In a
`staff_questions` channel, a staff test question that already has a decision
still counts as staff activity for the next test. A reply taken this way logs
`quiet=1`. Lower `poll_seconds` too, or the sweep
interval adds up to two minutes.

An ambient reply registers its thread with the thread watcher like any other
reply, so the asker's follow-ups in that thread get answered without a mention.

Staff status is judged as of each message: a roster entry with `left` counts
as staff for messages before that date and as a member after it.

With `staff_mention_check: true`, a staff member's top-level post that
@mentions the bot in any channel first goes through a second classifier
(`classifyStaffMention`): it replies when the post asks the bot something and
stays quiet when the bot is only mentioned, as in "you can tag @Bot for help"
in a welcome post. Thread replies and members' mentions skip the check, and a
classifier error, a 15 s timeout, or a failed Slack lookup means reply. Grep
the log for `[mention-check]`.

`classifier_model` can also be a Decisions model such as `typesafe/jev-1.14`
(served by OpenRouter's Decisions endpoint, as for the tier router; `src/providers/decisions.js`). Both gates then ask it to pick one
of their categories under the same rules instead of generating JSON; the
reply categories are `question`, `troubleshooting`, and `bug_report`, and
`reason` reads `decisions:<category>`. Errors and timeouts behave as above.

### Thread watching

Every reply the bot posts in a channel thread puts that thread on its watch
list, so follow-ups there get answered without a mention. A classifier
(`shouldRespond` in `src/platforms/slack/response-decision.js`) judges each new
human message once: a message it ignores is not judged again on later polls.
Set `platforms.slack.thread_watch.classifier_model` (or
`platforms.ember.thread_watch.classifier_model`) to pick its model; a Decisions
model chooses between `respond` and `ignore`. The default is the gateway's
auto classifier.

A stop request ("stop", "@Bot stop", "never mind") ends the watch with a ✌️
reaction and no reply, whether it arrives as a plain thread message or as an
@mention. A later mention starts a new watch.

In workspaces with `ambient_replies` configured, a staff reply without an
@mention in a member-started watched thread also ends the watch (`staff
takeover`) with no reply, so the bot steps back when a team member takes over.
An explicit @mention still brings it back; set `staff_takeover: false` under
`ambient_replies` to disable takeover.

A turn that ends with no text and no tool calls posts nothing in a channel
(the log says `empty reply skipped`); DMs still get the "had nothing to say"
fallback. Leaked special tokens such as `<|eos|>` are stripped first, so a
reply made only of them counts as empty.

Known limits:

- Each sweep reads the latest 200 messages of a channel within `max_age_hours`,
  with no pagination; in a very busy channel older questions can be missed.
- The watched-channel list is resolved once per process: after inviting the bot
  to a newly configured channel, restart the gateway.
- The people cache is cleared after every sweep (so roster changes apply on the
  next one), which means `users.info` is called again each sweep for every
  pending question's author.

### Native "is working" status (Slack agent mode)

Off by default. When a workspace opts in, the Slack gateway shows Slack's own
"<App> is working..." indicator in the thread a turn replies in, alongside the
usual edited tool-status line. Configure it per workspace, in either
`deployment.yaml` or `deployment.local.yaml`:

```yaml
acl:
  workspaces:
    acme:
      slack_native_status: true
```

With the flag on, each turn calls `agents.sessions.setStatus` (through
`WebClient.apiCall`) with `status: "processing"` when it starts and
`status: "active"` when it ends, whether it ends with a reply, an error, a
timeout finalize, an abort, or a silent skill result. Watched-thread follow-ups
get the same treatment. Slack does not clear this status when the bot posts;
it only times out after an hour, so the gateway always sends the `active` call
([agent sessions](https://docs.slack.dev/ai/agent-sessions),
[migration guide](https://docs.slack.dev/ai/migrating-to-agent-messaging)).
It is skipped in synced (session bridge) threads, in DMs unless the message is
already in a thread (the method needs a thread,
[method reference](https://docs.slack.dev/reference/methods/agents.sessions.setStatus)),
and for turns answered as a delegated user identity.

Every call is fire-and-forget: the reply never waits on it. If a call fails
(app not in agent mode, missing scope, unknown method, rate limit), the turn
carries on as if the flag were off and the log gets one line per workspace per
process: `Slack native status unavailable ws=<ws> error=<code>`. The first
successful call logs `Slack native status working ws=<ws>`.

**Manual Slack app steps (per app, done by a workspace admin):**

1. In the app's settings at api.slack.com/apps, open the **Agents** feature in
   the sidebar and declare the app an agent. Only apps declared as agents can
   create agent sessions, and declaring one adds the `assistant:write` bot scope
   ([agent sessions](https://docs.slack.dev/ai/agent-sessions),
   [developing agents](https://docs.slack.dev/ai/developing-agents)).
2. Check that `chat:write` is still among the bot scopes; the method requires
   it ([method reference](https://docs.slack.dev/reference/methods/agents.sessions.setStatus)).
3. Reinstall the app to the workspace so the new scope is granted.
4. Leave the `agent_session_stopped` event **unsubscribed** for now. Subscribing
   makes Slack show a stop button while the bot works, and the gateway does not
   handle that event yet, so the button would do nothing. Unsubscribed, Slack
   shows a non-interactive indicator and the call returns a
   `missing_agent_session_stopped_event_subscription` warning, which is
   harmless ([agent sessions](https://docs.slack.dev/ai/agent-sessions)).
5. Optionally turn off the Tasks tab (`features.app_home.agent_tasks_enabled:
   false` in the manifest); it is on by default for agents
   ([app manifest](https://docs.slack.dev/reference/app-manifest)).
6. Set `slack_native_status: true` for that workspace and restart the gateway.
   People may need to hard refresh Slack to see the new layout
   ([migration guide](https://docs.slack.dev/ai/migrating-to-agent-messaging)).

**What changes for people in that workspace:**

- The app is labeled as an agent in the Slack UI and gets a top navigation
  entry point (that is what `assistant:write` enables,
  [developing agents](https://docs.slack.dev/ai/developing-agents)).
- The app's DM uses the Agent messaging experience: conversations live in the
  Messages tab with threads shown in a timeline above the composer, and Slack
  groups app conversations into threads
  ([migration guide](https://docs.slack.dev/ai/migrating-to-agent-messaging),
  [developing agents](https://docs.slack.dev/ai/developing-agents)). The
  gateway still replies inline in a DM unless the user starts a thread.
- Setting a status on a DM thread opens that thread for the user
  ([method reference](https://docs.slack.dev/reference/methods/assistant.threads.setStatus)).
- Everyone in a channel can see a session's status and title, and people who
  start or join a thread with the agent see it in their sessions list
  ([agent sessions](https://docs.slack.dev/ai/agent-sessions)).
- A Tasks tab appears unless turned off (step 5).
- Some AI features need a paid Slack plan; a workspace without them returns
  `feature_disabled`, which the gateway treats as any other failure
  ([developing agents](https://docs.slack.dev/ai/developing-agents),
  [method reference](https://docs.slack.dev/reference/methods/agents.sessions.setStatus)).

**Undoing it:** turning the flag off stops the calls immediately after a
restart. Slack documents that moving an app from the older Assistant
experience to the Agent experience cannot be reversed
([migration guide](https://docs.slack.dev/ai/migrating-to-agent-messaging));
whether an app can stop being an agent entirely is not documented, so treat
the app setting as one-way until tested.

## Claims verification pass

When an agent drafts a reply in a gateway channel (Slack, Discord, walkie),
a **cheap outside reviewer model** can check it for unsupported factual claims
**before it posts**. This is intentional second-opinion architecture — not the
same model polishing itself. It catches the classic failure mode: confidently
asserting how a product works, citing a fabricated URL, or inventing a
configuration option from memory.

Keep the reviewer cheap and fast (flash-lite class). The job is a structured
verdict over a short draft + evidence bundle, not another full agent turn.

**Code:** `plugins/gateway/src/runtime/verification.js` (prompt + interim +
parse), called from `plugins/gateway/src/runtime/turn-handler.js` after the
main draft. Platform delivery of interim notes:
`platforms/slack/workspace-client.js` and `platforms/discord/client.js`
(`onInterim` / `sendInterim`).

### How it works (two LLM calls)

A verified turn can involve **up to two separate model calls** plus a fixed
hold-on line. Only the main draft/regen see the full agent system prompt
(identity, soul, ops, tools). The verifier is a narrow auxiliary prompt.

```
1. Main model          → draft reply (+ tools)
2. Verifier model      → JSON verdict (cheap; claims check only)
   └── if needs_regen && max_regens > 0:
3a. Interim note       → fixed hold-on line (no LLM, no findings)
3b. Main model again   → full regen with verifier feedback appended
```

Step by step:

1. **Main draft** — the deployment’s selected model runs the normal tool loop
   and produces `responseText`.
2. **Verify** (`verifyDraft`) — if `shouldVerify(config, verifyHint)` is true,
   the configured `verification.model` reviews the draft against the same
   evidence the main model saw: the thread history (and any compaction
   checkpoint), recent channel history, tool results, recalled memories in
   full, what the user stated, plus optional `evidence_sources` /
   `rules_files`. Tool results longer than the evidence window carry a
   `[clipped: …]` marker; a claim missing only from clipped evidence is at
   most a warn. Output is
   **JSON only** (`issues[]`, `needs_regen`). This call never posts to the
   channel.
3. **Blocking issue → interim + regen** — when the verdict has
   `severity: "block"` and `max_regens > 0`:
   - **`interimNote`** (optional, best-effort) posts a fixed, content-free
     line (`verification.interim_text`, default “Checking a detail, full
     answer in a moment.”) so the channel isn’t silent during regen. Posts via
     `onInterim` (Slack/Discord).
   - **Regen** — main model runs again with
     `formatVerifierFeedback(issues)` as a user turn (“revise; don’t mention
     the review”). That revised text is what users treat as the real answer.
4. **Footer** — final reply may include `Verified: N claims, revised` for
   profiles with `model.show_footer: true` (typically admins). To keep the
   `Model` / `Tier` part out of most of a workspace, list the channels (names
   or IDs) where it should appear in
   `acl.workspaces.<ws>.model_footer_channels`; everywhere else, DMs included,
   replies keep the tools line and `Verified` but drop model and tier.

The verifier **never blocks a reply**. Any error — model missing from the
catalog, provider down, unparseable verdict — degrades to “no issues” with the
failure recorded in the footer. Interim delivery failures never skip the regen.

### Interim note (the short hold-on sentence)

The interim is a fixed line, not a generation. It used to be a separate LLM
call grounded in the verifier's blocking findings, and in a
2026-12 review 7 of 26 such notes stated a correction the regenerated answer
then contradicted (and 4 referred to a draft the user never saw). A
content-free line can't disagree with the answer that follows.

| | Main draft / regen | Verifier verdict | Interim note |
|---|---|---|---|
| Purpose | Answer the user | Flag unsupported claims | Hold-on line while regen runs |
| Model | Deployment / tier pick | `verification.model` (cheap) | None |
| Posts to channel? | Yes (final) | No | Yes (standing short message) |
| Sees `language:`? | Yes (`languagePromptSection`) | N/A (JSON) | No: set `verification.interim_text` for a non-English deployment |

**Language:** set a deployment-level (or per-workspace) `language:` block for
the main prompt:

```yaml
language:
  default: en          # required to enable; ISO code or plain name
  mirror: true         # reply in the user's language only when clearly non-default
```

Resolved by `plugins/gateway/src/runtime/language.js`
(`resolveLanguageConfig` → main prompt section). `mirror: false` pins the
default. Unset `language.default` → no rule injected (legacy). **Do not put
named non-default language exemplars** (e.g. “Italian question → Italian
note”) in auxiliary prompts — cheap models latch onto those examples and emit
the wrong language for English questions.

### Configuration

Enabled per deployment in `deployment.yaml`:

```yaml
language:
  default: en
  mirror: true

verification:
  mode: ${STRANGER_AGENTS_GATEWAY_VERIFICATION_MODE:-off}
  model: ${STRANGER_AGENTS_GATEWAY_VERIFIER_MODEL:-google/gemini-3.1-flash-lite-preview}
  max_regens: 1
  interim: ${STRANGER_AGENTS_GATEWAY_VERIFICATION_INTERIM:-true}
  # interim_text: "Checking a detail, full answer in a moment."
  rules_files: []
  evidence_sources: []
```

| Key | Description |
|-----|-------------|
| `mode` | `off`, `on`, or `auto` (see below). Defaults to `off`. |
| `model` | Catalog model ID for the **reviewer**. Keep it cheap and fast — outside review is the point; another frontier pass is not. |
| `max_regens` | Max regeneration attempts on a blocking finding. Default `1`. |
| `interim` | Post the short hold-on note while the reply is regenerated. Default `true`. `false` (or the strings `false`/`0`/`off`/`no`, as produced by env expansion) keeps verification and the regen but skips the note. |
| `interim_text` | The hold-on line itself. Default “Checking a detail, full answer in a moment.” It never carries findings or claims. |
| `rules_files` | Prompt fragments (paths relative to the config dir, `@include` supported) with deployment-specific rules — e.g. "flag any claim about Acme discount codes." |
| `evidence_sources` | Extra trusted-source descriptions added to the verifier's grounding list — e.g. `"The docs database results"`. |

#### Modes

| Mode | Behavior |
|------|----------|
| `off` | No verification pass (default). |
| `on` | Every reply is verified. |
| `auto` | The model-policy classifier (or its regex fallback) decides per-turn whether the reply will likely assert checkable factual claims. Only those turns get verified. If the hint is missing, the turn verifies — fail toward accuracy. |

In `auto` mode, the gate comes from the model-policy resolution for that turn.
Turns involving technical behavior, code/config guidance, versions, links/docs,
troubleshooting, or the agent's own capabilities get `verify: true`. Chitchat,
acknowledgements, opinions, scheduling, and creative writing get `verify: false`.

### Per-workspace override

ACL profiles can override any verification key, and a whole Slack workspace can
be toggled independently:

```yaml
acl:
  workspaces:
    my-workspace:
      verification:
        mode: on
      language:                 # optional; merges over deployment language
        default: en
        mirror: true
```

This merges on top of the deployment-level and profile-level config, so you can
run `auto` globally but force `on` for a workspace that handles support
tickets.

### What the verifier flags

- Fabricated URLs, file paths, commands, or references not in the evidence.
- Specific facts stated as truth without grounding (technical behavior,
  configuration, version, price, date).
- Claims that contradict the evidence sources.
- Guesses stated with confident wording instead of being hedged.

It does **not** flag hedged statements, common knowledge, opinions, or
restatements of what the user said.

### Operator checklist

When debugging “weird short first message, fine final answer”:

1. Confirm `verification.mode` is `on`/`auto` for that workspace — interim only
   runs after a **blocking** verdict + regen.
2. Inspect gateway logs / history for `metadata.interim: true` on the short post.
3. The interim is the fixed `verification.interim_text` line; it never
   carries findings, so a contradiction comes from the final reply.
4. Ensure the running gateway build includes `src/runtime/language.js` and that
   `deployment.yaml` has `language.default` if you expect English-by-default.
5. Keep `verification.model` on a cheap tier; do not “fix” language drift by
   promoting the reviewer to a frontier model.

## Webchat

`platforms.webchat` lets a website's own server put a chat widget and an AI-answered site
search in front of the agent. The browser never talks to the gateway: the site's server
(for WordPress, the Hearth plugin) is the only client, signs every request with a per-site
secret, and passes the visitor IP it trusts. Each chat is mirrored into a thread of one
private Ember room, where staff read along, reply (the agent then backs off), leave internal
`//` notes, and @mention the agent with commands.

### Wire contract

Every request carries `X-Hearth-Site: <site id>`, `X-Hearth-Timestamp: <unix seconds>` and
`X-Hearth-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<payload>")>`, where the
payload is the raw body for POST and the request path plus query string for GET (for
example `/webchat/chats/hc_…/events?after=7`). A timestamp more than 300 s off, an unknown
site, a bad signature, or a POST whose signature was already used (a replay, remembered for
the skew window) is `401`. The timestamp has one-second resolution, so clients must put a
random per-request `nonce` field in every POST body (retries included); the gateway ignores
its value. A body over 16 KB is `413`, and requests that take longer than 15 s are dropped.

The client is trusted for two visitor fields, so it must fill them carefully:
`visitor.ip` is the connecting address (`REMOTE_ADDR`), or a forwarded header
(`CF-Connecting-IP`, `X-Forwarded-For`) only when `REMOTE_ADDR` is a proxy the site trusts;
`visitor.user` comes only from the site's own authenticated session, never from the browser. Site ids are matched lowercased
and must use only `a-z 0-9 _ -` (what WordPress `sanitize_key()` leaves).

`visitor` fields: `ip` (required), `user_agent`, `page_url` (http(s), at most 500 chars,
else ignored), `page_title` (at most 200 chars, control characters stripped; visitor text),
`user` `{id, name, levels}` for logged-in visitors (`name` is the first name the agent sees),
and, only alongside `user`, `staff` `{name, email, levels, edit_url}`: the full name (120),
email (200), level names (up to 10, 80 each) and an http(s) member edit link (500) for the
team. `staff` is ignored for logged-out visitors; longer strings are cut, and an email that
isn't one address is dropped. `edit_url` follows the site's `origins` (see Behavior).

| Route | Answers |
|---|---|
| `POST /webchat/messages` `{chat_id, client_msg_id, text, visitor, context?}` | `202 {accepted, status, after}`, `429 rate_limited` (+`retry_after`), `403 blocked`, `409 ended`, `409 chat_full` (the chat hit its message cap: start a new chat), `503 disabled`, `400` (text over 2000 chars, bad ids) |
| `GET /webchat/chats/<chat_id>/events?after=<seq>[&page_url=…&page_title=…]` | `{events, status, next_after}`; `404` for an unknown chat or another site's chat. The optional page params report the page the open widget is on (signed with the rest of the query). GETs carry no nonce, so only a poll whose `page_url` differs from the chat's current page has its signature remembered (in a cache separate from POSTs); a repeat of that signature still reads events but its page params are ignored. A newer non-empty `page_title` for the same page updates the title without a thread line |
| `POST /webchat/search` `{query, visitor}` | `200 {search_id, results, answer: null, answer_pending}` as soon as the docs search returns |
| `GET /webchat/search/<search_id>` | `{answer: null \| {text, sources}, answer_pending}`; `sources` are 0-based indexes into `results`, while `[n]` citations in `text` are 1-based (`[1]` is `results[0]`) |

Event kinds are `message` (author `visitor` / `assistant` / `staff`), `status`
(`open` / `staff` / `ended`) and `typing`. Typing is transient: it is listed on every poll
while the agent's turn runs, always as the newest event (it takes a fresh `seq` when
something lands after it), and disappears when the answer arrives. `client_msg_id` makes
POSTs idempotent: a retry answers `202` with the original `after` and counts nothing.
`seq` always increases but can skip numbers (internal thread events take one too).
A first message with `context.search_id` ("chat about this") gives the agent the query,
the results and the answer box the visitor saw, and the Ember parent says
`from search: "<query>"`.

### Behavior

- **Visitor turns** run through the normal turn handler as `platform: webchat` with the
  `visitor_profile` profile (else `acl.workspaces.<webchat workspace>.default_group`). When
  that is unset, unknown, `chat` or `admin`, visitor turns use a built-in tool-less
  `webchat-visitor` profile and `npm run check` warns; they never fall back to `chat` or
  `admin`. Give the named profile a public-only toolset: no private-data tools. The
  prompt gets a "Site Chat" section (widget context, the visitor treated as untrusted input,
  your `prompt_note`). One turn runs per chat at a time; messages that arrive mid-turn are
  answered together in one follow-up turn. Passive memory recall is off for visitor turns
  unless `recall: true`, and visitor exchanges are not archived to memory unless
  `archive: true` (separate switches, both off by default). Turn sessions are keyed on the
  chat id alone (no IP or visitor name) and are deleted with the chat at retention. A
  timed-out turn is aborted and given up to `abort_grace_ms` to wind down; the chat takes no
  new turn until the abandoned one settles (at most 5 minutes). On shutdown webchat stops
  before the other platforms and waits up to 20 s for running turns, then aborts the rest;
  after a restart it answers open chats' unanswered messages.
- **Ember mirror**: the visitor bot (`ember.visitor_bot_key_env`, e.g. a "Site chat" bot)
  posts the thread parent and then every visitor line in that thread, as escaped text with
  every `@` broken so nothing pings. The parent is a details block for the team: logged in,
  the full name, email (a `mailto:` link), level names (or "No membership") and a "View/edit member" link
  (from `visitor.staff`, else the first name and `user.levels`); logged out, the IP. Then
  `Started on: "<page title>"`, and the visitor's usage when the chat
  started, after overrides: `Usage today: 1/30 messages · 1/5 chats · 1/60 in this chat`
  (messages per user when logged in, else per IP; chats per IP for logged-out visitors). The
  parent doesn't wait for `visitor.staff`: it posts with what the first message carried. The
  staff details and opening usage are held in memory, so if the gateway restarts before the
  parent posts, it goes out without the staff details and with usage counted at that time.
  When a later message or an events poll reports a different `page_url` (ignoring the
  `#fragment`), the chat's page is updated and the thread gets a `Now viewing "<title>":
  <link>` line: at most one per 30 s (the newest page is posted when the wait ends) and 20
  per chat, none for the same page again, and none for a blocked visitor, an ended chat, or
  a disabled site.
- **Site origins** (`sites.<id>.origins`, e.g. `[https://www.example.com]`; https, or http
  for localhost only): page URLs are visitor-reported, so `Started on` and `Now viewing`
  link a page only when its origin is listed; any other URL (or every URL when `origins` is
  unset) shows as plain text. With `origins` set, `staff.edit_url` is kept only on a listed
  origin or one in `admin_origins` (for a domain-mapped multisite whose admin lives
  elsewhere). Without `origins`, `edit_url` is trusted as sent: the site's plugin adds it
  server-side from the logged-in session. `npm run check` lists each site's origins, warns
  when they're unset, and reports invalid entries.
- **Mirror posts**: the agent's answers
  post from its own bot (`platforms.ember.bot_key_env` must be set). Visitor and assistant
  lines are tracked until they land in Ember: a failed post is retried every
  `mirror_retry_seconds` (and after a restart), always in order, with later lines held until
  the thread's parent exists. The Ember platform
  stops answering webhook deliveries in this room; don't list it in `ambient_replies`.
- **Staff** (Ember ids in `acl.workspaces.<ember ws>.ambient_replies.staff[].slack_ids` /
  `ember_ids` or `staff_profiles`, admins, plus `platforms.webchat.staff`): the gateway reads
  open chats' threads every `poll_seconds` while a chat had activity in the last
  `hot_minutes`, every `idle_poll_seconds` after that, and at once when Ember delivers an
  @mention of the agent in that thread; at most 4 reads run at a time, and ended chats aren't
  read. A message starting `//` is an internal note; one
  that @mentions the agent is a staff command turn (answer stays in the thread); one that
  @mentions anyone else (a teammate) is also an internal note; anything else is relayed to
  the visitor under the staff member's name and the chat goes to `staff`, where the agent
  stops answering (an answer already running is held back and posted to the thread only).
  Relays and commands from one chat's thread are applied one at a time, in thread order.
- **Staff command tools**, built only for a staff command turn in a chat thread:
  `webchat_set_limit`, `webchat_block`, `webchat_unblock`, `webchat_end_chat`,
  `webchat_handback`, `webchat_status`. Scope defaults to the thread's visitor (user when
  logged in, else IP). Each action is logged in the thread. Staff command turns never run on
  the staff member's own profile: they use `staff_profile` (resolved like any profile, never
  `admin`; `npm run check` warns when it isn't defined, or is `chat` or another profile
  allowed every tool) or, by default, a built-in profile
  whose only tools are the webchat tools plus the names in `staff_tools` (e.g. a read-only
  docs search; these still follow `tools.enabled` and the deny list). The webchat tools
  themselves are built for every staff command turn, even when the profile has tools
  disabled; the deny list still applies, and a plugin tool with the same name can't replace
  them. Visitor text in the
  transcript can't close or reopen its `<chat_transcript>` block. The command is the only user message; the
  thread so far goes into the prompt as a quoted transcript marked untrusted. Staff turns
  don't count against `global_turns_per_day`.
- **Limits** (24 h rolling unless noted): logged out per IP (IPv6 per /64) messages and new
  chats, logged in per user messages, per chat visitor messages, global agent turns (past
  the cap visitors get `messages.turn_cap` once and the chat still mirrors), per IP searches
  and generated answers per hour, and a global cap on generated answers per hour (past it,
  searches return results only). A chat at its message cap answers `409 chat_full`. Overrides and blocks live in the history DB with expiry.
- **Privacy**: `visitor.staff` (full name, email, levels, edit link) goes only into the
  Ember thread parent. It is held in memory until that post and never stored, never put in
  the agent's prompt, and never in a staff command's transcript (which skips the parent).
  The agent sees the first name only. `user.email`, if sent, is dropped on receipt.
- **Retention**: chats idle `idle_close_hours` end (status `ended`); chats, events, their
  turn sessions and searches are deleted `retention_days` after the chat's last message.
  Unmirrored lines are retried for as long as their chat is kept.
- **Kill switch**: with `sites` configured and `enabled: false` the listener still runs,
  events stay readable, and new messages and searches get `503 disabled`. Without a
  `platforms.webchat.sites` block nothing listens.

### Config

```yaml
platforms:
  webchat:
    enabled: true
    host: 127.0.0.1
    port: 8794                       # paths are /webchat/... under it
    workspace: webchat               # ACL workspace for visitor turns
    visitor_profile: community       # public-only toolset
    sites:
      acme-www:
        secret_env: WEBCHAT_SECRET_ACME_WWW   # >= 16 chars, shared with the site's plugin
        origins: [https://www.example.com]     # page links and edit links only on these
        # admin_origins: [https://admin.example.net]  # extra origins allowed for staff.edit_url
        # allowed: false                       # refuse this site (503) without removing it
    ember:
      workspace: ember-acme          # defaults to platforms.ember.workspace
      room_id: "123"                 # private room for chat threads
      visitor_bot_key_env: EMBER_SITE_CHAT_BOT_KEY
    staff: []                        # extra Ember user ids allowed to relay and command
    staff_tools: [search_docs]       # extra tools for staff command turns (built-in staff profile)
    # staff_profile: webchat-staff   # or a named profile for staff command turns (never admin)
    recall: false                    # passive memory recall on visitor turns
    archive: false                   # archive visitor exchanges to memory
    poll_seconds: 5                  # staff thread reads for chats active in the last hot_minutes (15)
    idle_poll_seconds: 60            # ...and for quieter chats
    assistant_avatar_url: https://www.example.com/avatar.png
    prompt_note: "Our product is Acme Memberships; link docs from search results."
    limits:
      ip_messages_per_day: 30
      ip_chats_per_day: 5
      user_messages_per_day: 100
      chat_messages: 60
      global_turns_per_day: 400
      ip_searches_per_hour: 60
      ip_answers_per_hour: 20
      global_answers_per_hour: 300
    messages:                        # visitor-facing texts (defaults shown in config.js)
      turn_cap: "Thanks! A member of our team will reply here as soon as they can."
    search:
      url_env: DOCS_SEARCH_URL       # base URL; POST <url>/docs/search {query, mode: "hybrid", limit}
      token_env: DOCS_SEARCH_TOKEN   # sent as Authorization: Bearer
      answer_model: <small fast model id>   # default: the gateway's auto classifier model
      max_results: 8
```

Run `npm run check` in `plugins/gateway` to see `webchat.usable`, the listen address and any
config problems. The client signs the gateway-relative path starting at `/webchat`, so the
proxy must hand the gateway exactly that path. Either serve it unchanged
(`location /webchat/ { proxy_pass http://127.0.0.1:8794; }`) or map a prefix onto it
(`location /agent/webchat/ { proxy_pass http://127.0.0.1:8794/webchat/; }`, with the site's
gateway URL set to `https://<host>/agent`).

## Claude Code / Codex

To let CLI agents share the same memory, install the AutoMem MCP client and
point it at the same AutoMem instance:

```bash
npx @verygoodplugins/mcp-automem claude-code    # or: cursor / setup
```

It needs `AUTOMEM_ENDPOINT` and `AUTOMEM_API_KEY`. For Codex, register an MCP
server launching `npx -y @verygoodplugins/mcp-automem` (stdio transport). Details
in [memory.md](./memory.md).

Separately, you can drive *this* web app from an agent (read/update artifacts,
manage skills, create chats) over its management API with an `fg_…` key — see
[api-and-cli.md](./api-and-cli.md).
