# agents-gateway

Config-first multi-platform chat gateway for [Stranger Agents](../../README.md).
Connects an agent to Slack (Socket Mode), Discord, walkie (P2P
agent-to-agent) channels, and a mobile-app HTTP + SSE channel (`android`) with per-deployment identity, ACLs, tools, skills,
memory (AutoMem), and message history.

**This is not a web plugin.** It lives under `plugins/` because it extends the
platform, but it runs as its own long-lived daemon (`node src/index.js`) with
its own `package.json`, and is never compiled into the Next build. The web app
and the gateway are siblings sharing one AutoMem, one personality, and one
messages DB.

## Run

```bash
cd plugins/gateway
npm install        # own dependency tree (@slack/bolt, discord.js, ...)
cp .env.example .env   # fill in tokens
npm run check      # validate deployment config
npm start
```

A systemd template is provided in [`agents-gateway.service`](./agents-gateway.service).

## Deployments

All org/agent-specific behavior comes from a deployment directory:

```
config/deployments/<id>/
  deployment.yaml            # tracked base: identity, ACL tiers, model policies
  deployment.local.yaml      # gitignored overlay: workspaces, people, bindings
  tools/*.js                 # deployment plugin tools (factory(api) modules)
  prompts/, verification/    # optional prompt blocks and verification rules
```

Select with `STRANGER_AGENTS_GATEWAY_DEPLOYMENT=<id>`. Keep org-specific
deployments in your own repo and point the gateway at them with
`STRANGER_AGENTS_GATEWAY_CONFIG_DIR=/path/to/your-repo/deployments` — the
bundled [`example`](./config/deployments/example/deployment.yaml) deployment
documents the full config surface.

Deployment plugin tools (see `src/runtime/tool-plugins.js`) are self-contained
factory modules that receive everything via an `api` object and import nothing
from the gateway, so they can live in an external repo. Exposure always
requires an ACL allow-list entry.

## Environment

Copy [`.env.example`](./.env.example) to `.env` or `.env.local` and fill in
secrets. `.env.local` loads before `.env`; both are git-ignored. Main vars:

- `STRANGER_AGENTS_GATEWAY_DEPLOYMENT` / `STRANGER_AGENTS_GATEWAY_CONFIG_DIR`
- `SLACK_BOT_TOKEN` / `SLACK_APP_TOKEN` (or per-workspace `<WS>_SLACK_*` pairs)
- `DISCORD_BOT_TOKEN` — Discord bot token (privileged MessageContent intent required)
- `DISCORD_ADMIN_ID` — admin's Discord user id (full trust via id match)
- `DISCORD_BOT_WHITELIST` — comma-separated bot ids the bot may converse with (optional)
- `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` / `GOOGLE_AI_API_KEY` /
  `OPENAI_COMPATIBLE_BASE_URL` + `OPENAI_COMPATIBLE_API_KEY`
- `AUTOMEM_ENDPOINT` / `AUTOMEM_API_KEY` (skill runs get a scoped proxy instead; see [Skill memory scoping](#skill-memory-scoping))
- `MESSAGES_DB_PATH`
- `STRANGER_AGENTS_GATEWAY_RELEVANCE_GATE` — opt-in (`on`); see [Relevance gate](#relevance-gate)
- `WALKIE_DISABLE_FLAG` — walkie soft kill-switch flag file (default `data/walkie.disabled`); see [Walkie hot-toggle](#walkie-hot-toggle)

Server-specific paths stay in env: `STRANGER_AGENTS_GATEWAY_PROJECT_DIR`,
`STRANGER_AGENTS_GATEWAY_WORKSPACE_DIR`, `STRANGER_AGENTS_GATEWAY_READ_ROOTS`,
`STRANGER_AGENTS_GATEWAY_WRITE_ROOTS`, `STRANGER_AGENTS_GATEWAY_IDEAS_PATH`
(where the `add_idea` tool appends; default `<workspace dir>/IDEAS.md`), plus
optional prompt/context file paths.

## Behavior

### Context budgets and recovery

The gateway estimates the complete request before every model call, including
system context, conversation history, media payloads, and tool schemas. Add a
deployment-level budget when provider limits are known:

```yaml
context:
  compaction_enabled: true                # false disables proactive compaction
  context_window_tokens: 200000
  input_budget_tokens: 128000
  reserve_tokens: 16384
  keep_recent_tokens: 20000
  compaction_model: google/gemini-3.5-flash-lite  # or "same" to use the active chat model
```

`compaction_enabled: false` turns off the proactive triggers (history
checkpointing, dynamic-context and tool-schema trimming); the emergency
provider context-error retry still runs so an over-long turn fails soft.
`compaction_model: same` makes the model handling the conversation write its
own checkpoints instead of the cheap classifier default.

At the high-water mark, older history becomes an iterative structured
checkpoint stored in conversation-session metadata while the root intent and
recent tail stay verbatim. Lower-priority dynamic context and older tool
results are compacted next. Tool schemas are removed only as a final preflight
fallback. Provider context-length failures receive one emergency retry with no
tools, preventing write operations from being repeated.

Structured JSON logs use `context_preflight`, `context_compacted`,
`context_retry`, and `context_recovery_failed`. They contain size estimates and
trimmed-source names, never prompt text or tool arguments. Admin footers mark
turns that used compacted context.

### Images on text-only models

A model that has no image input rejects the *entire* request if any image part
is present — including a stale one from earlier in the thread. So a single
screenshot used to poison every later turn in that thread once routing landed on
a text-only model.

Now image parts are only sent to models whose catalog entry has
`supportsImages: true`. For everything else, images (this message's and the
thread's) degrade to text references, and the turn gets the `analyze_image`
tool: it runs one image through a vision model and returns a text description
the answering model can quote. The answering model is never swapped — the vision
hop is an explicit, disclosed tool call, cached per image + question.

```yaml
images:
  downscale_factor: 4
  analysis_model: google/gemini-2.5-flash   # must accept image input
```

Precedence for the analysis model: `images.analysis_model` → the policy's
`vision_model` → the policy's image-capable tier models → built-in defaults.
Non-image-capable ids are skipped rather than used. `analyze_image` is
ACL-gated like any other tool and is only registered on turns that actually have
images the answering model can't see; with no analysis model configured, the
turn still succeeds and says plainly that the images can't be viewed.

Tier routing for image turns is per-policy:

```yaml
model_policies:
  chat-default:
    image_routing: upgrade   # upgrade (default) | keep
```

`upgrade` forces a turn carrying images to the `top` tier, so an image-capable
model answers directly — best quality, top-tier price, and `top` must accept
image input. `keep` classifies the turn on its text like any other and lets
`analyze_image` describe the images when the chosen model is text-only —
cheaper, and the answering model stays where the classifier put it. Accepts
`true`/`false` as aliases; an unrecognized value logs and falls back to
`upgrade`.

Either way this only ever covered *newly attached* images: follow-up turns in a
thread route on their own text, which is why the analyze_image path matters even
with `upgrade` set.

A policy can also give the tier classifier its own routing rules:

```yaml
model_policies:
  chat-default:
    classifier_guidance:
      - Turns that prepare writes to several records at once go to top.
      - Turns that draft text an external reader will receive go to top.
```

`classifier_guidance` is a string or a list of strings, added to the classifier
prompt (and to the Decisions state) as deployment rules. They take precedence
over the built-in tier descriptions and the lowest-tier preference; an explicit
model or tier request in the message still wins. The rules are the deployment's
own words: the core adds no routing vocabulary of its own. They only steer the
classifier, so these paths never read them:

- a policy without `classifier_model`, or with uniform tiers;
- an image turn under `image_routing: upgrade`, which goes straight to `top`;
- the regex fallback, used when the classifier call fails or returns an
  unusable answer (logged as `[model-policy] chat classifier failed`).

The rules are best-effort routing, not a guarantee: pair them with
`minimum_tier` when a floor must always hold.

### Bundled skills

Skills in `plugins/gateway/skills/` ship with the repo and are discovered on
every deployment, after (and overridable by) `skills.dir`. They still need
allow-listing in `acl` like any skill. Because their install path isn't fixed,
their `SKILL.md` addresses its own files through `$SKILL_DIR`, which the runner
exports along with `AGENT_HOME`. Currently bundled: `analyze-image` (image file
or URL → description, OCR, UI read, or chart values; uses
`images.analysis_model`).

### Skill runner auth (`local-claude`)

By default `claude -p` skill runs use the host user's Claude login, which
lasts about 28 days and can die early if its refresh token is lost. A
long-lived token from `claude setup-token` avoids both problems:

```yaml
skills:
  workers:
    local_claude:
      oauth_token_file: ~/.claude-runner-token   # chmod 600, token only
```

When the file is set and non-empty, each run reads it and passes it to the
child as `CLAUDE_CODE_OAUTH_TOKEN`, with `ANTHROPIC_API_KEY` and
`ANTHROPIC_AUTH_TOKEN` unset. The token goes in the env only, never in argv.
It is read again on every run, so replacing the file needs no restart. If the
file is missing or empty, the runner logs one warning and uses the login (it
also warns once if the file is readable by group or others).
`STRANGER_AGENTS_GATEWAY_SKILLS_USE_API_KEY=1` still forces the API key.

Before a run, the runner probes auth and caches the result for 5 minutes.
`claude auth status` reports any token as logged in, so in token mode the probe
calls the free models list instead. A 401 means signed out: the run is skipped
and the thread gets the usual single line. Any other failure counts as unknown,
and the run goes ahead.

### Skill memory scoping

Skill runs never get the gateway's own `AUTOMEM_API_KEY`. For each run the
runner starts a loopback AutoMem proxy (`127.0.0.1`, random port, random
per-run token) and gives the child `AUTOMEM_ENDPOINT` / `AUTOMEM_API_URL` and
`AUTOMEM_API_KEY` / `AUTOMEM_API_TOKEN` pointing at it. The proxy enforces the
same scope chat turns use (`memory.tags` / `recall_tags`, `tag_match`, the
`ws:` workspace tag, `privacy.allowUntagged`, `privacy.privateTags`), stamps
the deployment's tags on every store, keeps caller tags only inside the
deployment's own namespace (`acme`, `acme:*`), refuses changes to memories the
deployment didn't write, and answers 403 to everything else (admin, bulk
delete, export, graph). It shuts down when the run ends, including on failure,
timeout, or a worker that never started. All worker kinds (`local-claude`,
`api`, `exec`) get the same treatment.

```yaml
memory:
  skill_scope: proxy          # default; or none (no AutoMem) / unscoped (legacy, full key)
  # skill_endpoint: https://memory.example.com   # an operator-run scoped endpoint instead
  # skill_api_key: ${SKILL_AUTOMEM_KEY}
```

With `memory.enabled: false` or no `AUTOMEM_API_KEY`, skills get no AutoMem
unless `skill_scope: unscoped` is set. `npm run check` prints the mode, the
recall scope, and a warning when the worker user's Claude config
(`~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json`, plus `.mcp.json` in
the skills home) gives an MCP server its own AutoMem endpoint or key: any value
other than a bare `${AUTOMEM_*}` reference to the injected variables.
Such an entry ignores the scoped env, so drop the `env` values and let the
server inherit them. See [docs/memory.md](../../docs/memory.md#skill-runs).

**Setting up the AutoMem MCP server for skill runs.** Leave the endpoint and
key out of the worker's Claude config so the server picks up the proxy values
from the skill env:

```json
"mcpServers": {
  "memory": {
    "command": "npx",
    "args": ["-y", "@verygoodplugins/mcp-automem"],
    "env": { "AUTOMEM_PROCESS_TAG": "my-agent" }
  }
}
```

Don't hardcode `AUTOMEM_ENDPOINT` / `AUTOMEM_API_KEY` there. `mcp-automem`
prefers the injected `AUTOMEM_API_URL` (the proxy) over a configured
`AUTOMEM_ENDPOINT`, so a hardcoded key gets sent to the proxy. The proxy
accepts the gateway's own key (still scoped) and logs a warning; any other
key gets a 401 on every recall and store.

If the same config also serves interactive or cron `claude` sessions that
need a key, point `command` at a small launcher that keeps the caller's
`AUTOMEM_*` values and only falls back to a key file when none were passed:

```bash
#!/bin/bash
if [ -z "${AUTOMEM_API_KEY:-}${AUTOMEM_API_TOKEN:-}" ] && [ -f "$HOME/.env" ]; then
  export AUTOMEM_API_KEY="$(grep -m1 '^AUTOMEM_API_KEY=' "$HOME/.env" | cut -d= -f2-)"
  [ -z "${AUTOMEM_ENDPOINT:-}${AUTOMEM_API_URL:-}" ] && export AUTOMEM_ENDPOINT=http://127.0.0.1:8001
fi
exec npx -y @verygoodplugins/mcp-automem "$@"
```

### Skill workspaces

A background skill can ask for a disposable, per-job workspace (a scratch
checkout, a sandbox) by naming a template in its frontmatter:

```yaml
---
execution: background
workspace: example-template
---
```

The deployment supplies the provisioner; nothing runs without it:

```yaml
skills:
  workspaces:
    provision: ["/path/to/provisioner", "new", "--json"]   # argv, no shell
    name_prefix: job             # default "job"
    keep_on_failure: true        # default true
    teardown_timeout_ms: 60000   # default 60000
```

Before the worker starts, the runner runs
`[...provision, "--template", <template>, "--name", "<prefix>-<skill>-<job id suffix>"]`
from `skills.home` (120s limit). The provisioner must print one JSON object on
stdout:

```json
{ "name": "...", "dir": "...", "cwd": "...", "env": {}, "unset_env": [], "teardown": ["argv", "..."] }
```

The worker (any kind: `local-claude`, `api`, `exec`) then runs in `cwd`, with
`env` layered over the usual skill env, every `unset_env` name removed, and
`$SKILL_WORKSPACE_DIR` set to `dir`. Frontmatter `cwd` is ignored for workspace
skills. After a clean exit the runner runs `teardown` (a failing teardown is
logged, not reported). After a non-zero exit or a timeout the workspace is left
in place and the failure reply names its path, unless `keep_on_failure: false`.
A provisioner that exits non-zero, times out, or prints anything other than the
contract fails the job with its stderr tail and the worker never starts; so
does a workspace skill on a deployment with no `skills.workspaces.provision`.
Teardown runs after the reply is posted, so `[UPLOAD:]` paths inside the
workspace still upload when `uploads.allowed_roots` covers them.

### Skill watchdog

Long background skills can trade their fixed `timeout` for a supervised run:

```yaml
---
execution: background
timeout: 45          # still the hard cap when the watchdog is off
watchdog: true
max_timeout: 120     # hard cap while the watchdog is on (default 120, max 480)
---
```

From `start_after_min` on, every `interval_min` the runner checks the claude
worker's session transcript (the same incremental tail the progress note
reads). Cheap deterministic signals come first: the same tool call returning
the same result again and again (deliberate `sleep`/`until` polls need twice
as many), the same error repeating, a silent transcript with no tool call in
flight, or many tool calls with no edits and no narration. A long command still
running (a benchmark, an `until … sleep 15` wait) is never treated as a stall.
With no signal the check ends there. With one, the cheap classifier model gets
a compact digest (task, elapsed, progress log, last ~30 tool calls with
truncated, secret-scrubbed args and results, background notifications, recent
messages) and returns `{verdict, confidence, reason, evidence}`; any failure
counts as progressing.

On `looping` or `stalled` at `min_confidence` or above, the runner posts a new
thread reply that mentions the requester, shows up to 10 lines of evidence, and
asks whether to keep going. Replying *keep going* (or ✅) backs off for
`backoff_min` (only a stall after a loop, or vice versa, asks sooner);
*stop* (or 🛑), or no answer within `grace_min`, stops the worker (SIGTERM,
then the usual kill). The final reply says the watchdog stopped it and lists
the last progress lines; a workspace is kept as on any failure. Only the
requester or an admin can answer, and an answer is consumed before chat, so it
never becomes a chat turn. Slack and Discord both support replies and reactions.
`exec` and `api` workers write no transcript, so they keep their `timeout`.

```yaml
skills:
  watchdog:              # all optional
    enabled: true        # false: watchdog skills fall back to `timeout`
    model: <catalog id>  # default: the cheap classifier; off = act only on strong deterministic signals
    max_timeout_min: 120
    start_after_min: 15
    interval_min: 5
    grace_min: 5
    backoff_min: 30
    stall_min: 20
    quiet_min: 30
    min_confidence: 0.8
```

Every check logs one `[skills] watchdog job=<id> … verdict=… source=…` line
with the signal counts, for tuning.

### Walkie hot-toggle

Walkie can be enabled/disabled at runtime without restarting the gateway (Slack
and Discord stay live). A flag file present means off, absent means on:

```bash
touch data/walkie.disabled   # stop walkie watchers (~10s)
rm    data/walkie.disabled   # bring them back
```

Detected via `fs.watch` plus a 10s poll fallback. The flag can only disable a
platform the config already enabled (`platforms.walkie.enabled: true`) — it
never starts one the config turned off. Disable leaves the shared `walkie-sh`
daemon parked (idle singleton); re-enable reattaches and re-reads channel config
so config edits land without a restart.

### Android app channel (HTTP + SSE)

`platforms.android` exposes a single-owner chat API for a phone app: same
`handleTurn`, tools, skills, background jobs, reminders and checkpoints as a
Slack DM, over JSON + Server-Sent Events. It binds `127.0.0.1` (default port
8791) and authenticates every route but `/health` with `Authorization: Bearer
<secret>`; put it behind a proxy that holds the secret. The caller is always
`platforms.android.person` (a `people.*` key; admin only if that record is).

```yaml
platforms:
  android:
    enabled: true
    host: 127.0.0.1
    port: 8791
    person: owner                 # people.* key the secret speaks for
    secret: ${ANDROID_CHANNEL_SECRET:-}   # >=16 chars, or secret_env: NAME
    # time_zone: America/Chicago  # owner's IANA zone; a message's `time_zone` wins
    # workspace_id: android       # ACL workspace (acl.workspaces.android.model_policy_overrides, ...)
    # data_dir: data/android      # default: <history db dir>/android
```

Routes (a leading `/chat` is accepted and ignored): `GET|POST /threads`,
`PATCH|DELETE /threads/:id`, `GET|POST /threads/:id/messages` (`wait: true`
blocks until the turn ends and returns `reply`; `mode: "voice"` asks for a short
spoken-style answer; `images: [{mime, data_base64}]`), `POST
/threads/:id/log` (record a message without a turn), `POST /threads/:id/stop`,
`GET /events` (SSE; `?thread=`, `Last-Event-ID` replay), `GET /files/:id`.
SSE events: `message.created|updated|deleted`, `turn.started|activity|done|error`,
`thread.updated|deleted`, `ping`.

One turn runs per thread; later messages queue. `stop` aborts the in-flight
model call through `handleTurn`'s `abortSignal` (a tool already executing may
finish, but its result is dropped) and clears the queue; with no turn running it
stops background skill jobs started from that thread. Skills post through an
in-process messenger, so progress notes edit in place (`message.updated`) and
`[UPLOAD:]` files are copied into the channel's store (only paths
`uploads.allowed_roots` allows, as on every other platform). The app has no
reactions: a plain "yes"/"no" reply answers a pending skill suggestion, and the
watchdog's keep-going/stop asks take text replies as on Slack. User and
assistant rows are mirrored into the history DB (`platform: android`) so
`search_messages` sees them.

Thread JSON carries `meta` (object or null). With `live_sessions.android.enabled`
an app thread can be bound to a live terminal session (see
`docs/session-bridge-integration.md`, "Android app threads"): while bound,
`meta.session` is `{ host, server_id, terminal_id, pane_id, native_session_id,
harness, cwd, title, bound_at }`; after a detach, native exit, displacement or
reset it becomes `null` and `meta.last_session` keeps the same fields plus
`ended_at` and `reason` (`detached|exited|displaced|reset|thread_deleted|
android_disabled|android_unavailable|bridge_unavailable`). A thread whose
`meta.session` survives on a gateway without the lane gets an error row until
`session detach` clears it; deleting a thread whose session cannot be detached
returns 409 and keeps it.
Every change emits `thread.updated`. Messages on a bound thread return
`handled: "session"` with `session.disposition` and never start a turn; bridge
notices arrive as `role: "status"` rows (`kind: "progress"`, updated in place,
or `kind: "error"`), terminal output as `role: "assistant", kind: "reply"` with
`meta.terminal: true` and `meta.binding`. `GET /capabilities` adds `sessions:
{ enabled, spawn }`.

### Ember chat (webhook bot)

[Ember](https://github.com/NYLLON-SOFTWARE/ember-cloudflare) delivers messages
that @mention the bot (and every DM to it) as webhook POSTs. The gateway
listens on `/ember/<secret>`, answers 204 at once, and replies through Ember's
bot API. Code: `src/platforms/ember/`.

```yaml
platforms:
  ember:
    enabled: true
    origin: https://chat.example.com     # required, https
    webhook_secret_env: EMBER_WEBHOOK_SECRET  # or webhook_secret; >=16 URL-safe chars
    bot_key_env: EMBER_BOT_KEY           # optional; otherwise learned from the first delivery
    host: 127.0.0.1
    port: 8792
    workspace: ember                     # acl.workspaces / people.<id>.ember_ids key
    workspace_label: Ember
    rooms:                               # rooms to read for history, context, ambient replies
      - { id: "<room id>", name: community }
    notify_room: "<room id>"             # refused-DM / non-admin-DM notices; unset = none
    dm_admin_notify: true                # notice for each non-admin DM (300-char preview)
    ack_boost: "👀"                      # false to disable
    thread_replies: true                 # answer room mentions in a thread on the message
    file_settle_initial_ms: 1800          # ordinary text waits briefly for separate uploads
    file_settle_max_ms: 6000              # hint/companion extends waiting; capped at 6000
    file_settle_poll_ms: 400              # companion read interval; capped at 1000
    watch_threads: true                  # follow threads the bot answered
    thread_watch:
      classifier_model: <catalog or Decisions model id>
```

- **Point Ember's bot webhook** at `https://<host>/ember/<secret>` through a
  reverse proxy. The secret is in the URL path, so keep that location out of
  the proxy's access logs (`access_log off;` in nginx).
- **Identity** comes only from `people.<id>.ember_ids.<workspace>` bindings.
  Ember lets users change their email unverified, so emails are never used.
- **Ambient replies and the staff mention check** use the same
  `acl.workspaces.<workspace>.ambient_replies` block as Slack (see
  `docs/chat-platforms.md`), over the rooms listed in `rooms`. They need the
  bot id, so they start once `bot_key` is set or the first delivery arrives.
- **Rooms are treated as public** (`channelVisibility: "public"`): list only
  rooms whose context may appear in public replies.
- **Incoming files** can arrive as separate messages after the mention. The
  gateway checks the room and thread during the settle window, extending to
  the maximum when text mentions files or a companion upload appears. Files
  arriving beyond that window need a follow-up message. Adjacency stops at
  same-author text or bot messages, looks back at most five minutes and ahead
  thirty seconds, and includes room files beside the thread starter or reply.
  The newest four unique files are retained, prioritizing files on the current
  message. These reads also work without configuring background `rooms` ingestion.
  PDF, DOCX, DOC and PPTX attachments are text-extracted; XLSX stays a binary
  attachment. PPTX reads slide text in numeric filename order with an 8 MB
  aggregate XML budget and a 256-slide cap.

### X (Twitter)

Polls `@mentions` on an X account via `/2/users/:id/mentions`, hydrates parent
tweet context, and replies in-thread via `/2/tweets`. Code: `src/platforms/x/`.

```yaml
platforms:
  x:
    enabled: true
    workspace: x                     # acl.workspaces / people.<id>.x_ids key
    token_file_env: X_TOKEN_FILE     # JSON saved by `node scripts/x-oauth-login.mjs`
    access_mode: following           # "allowlist" (default), "following", or "public"
    allowed_user_ids_env: X_ALLOWED_USER_IDS
    following_refresh_seconds: 300
    poll_interval_seconds: 60
    seed_cursor_on_first_run: true   # skip backlog on initial startup
    allow_urls_in_replies: false     # defangs links to avoid X's $0.20 link rate
    response_gate: true              # ignore acknowledgments/busy side-chat in X reply chains
    max_post_chars: 280
    max_thread_posts: 3
    max_thread_depth: 6
    max_replies_per_user_per_hour: 5
    max_replies_per_unfollowed_user_per_hour: 1  # optional tighter cap for unfollowed accounts
    max_replies_per_hour: 30
    dms:
      enabled: true
      access_mode: following         # "allowlist", "following" (default), or "public"
      poll_interval_seconds: 60
      allow_urls_in_replies: true
    relay:                           # optional passive mirror into Slack or Ember (`platform: ember`)
      enabled: false
      platform: slack                # "slack" (default) or any registered messenger (e.g. "ember")
      workspace: example_workspace
      channel: "<channel or room id>" # or dm_email for Slack
      thread_idle_min: 30
```

- **OAuth 2.0 PKCE setup & Owned Reads (new X apps):** Create the X Developer
  App under the bot's own X account (`Web App, Automated App or Bot`, **Read and
  write and Direct message** permissions), set `X_CLIENT_ID`, `X_CLIENT_SECRET`,
  and `X_TOKEN_FILE=data/x-oauth2-tokens.json`, then authorize once with
  `node scripts/x-oauth-login.mjs`. Access tokens refresh and rotate
  automatically before expiry. Owning the app on the bot's account qualifies
  `/2/users/:id/mentions` and `/2/users/:id/following` for X's Owned Reads
  discount; empty polls return zero resources and cost nothing. (Pre-existing
  apps with OAuth 1.0a keys or a static `X_BEARER_TOKEN` are also supported.)
- **Follow-based access & `x_follow`/`x_unfollow` tools:** Set
  `access_mode: following` and/or `dms.access_mode: following` to reply only to
  accounts the bot follows (plus explicitly allowlisted/mapped users). Grant
  admin profiles `x_follow` and `x_unfollow` in `acl.*.tools.allow` to follow
  or unfollow accounts inline from chat and update the cache immediately.
- **Image attachments (`media.write`):** Public X replies honor
  `[UPLOAD:/absolute/path]` markers for admins (or profiles with
  `can_upload_files: true`), respecting `uploads.allowed_roots`. Supported
  formats are PNG, JPEG, WebP (up to 4 images, 5 MB each), and GIF (1 per post,
  up to 15 MB), attached to the first post of the reply via X's v2 media upload
  endpoints (`/2/media/upload/*`, requiring the `media.write` OAuth 2.0 scope).
- **Bot app declaration:** Declare the app type as **Automated App or Bot** in
  the X Developer Console when configuring User Authentication Settings.
- **Thread muting (`stop`):** Anyone (other than `blocked_user_ids`) replying with `"<assistant> stop"`, `"@<handle> stop"`, or `"stop"` mutes that thread (`conversation_id`) persistently in `platform_state` with no further replies.
- **Safety & cost defaults:** `access_mode` defaults to `allowlist` (matching
  `allowed_user_ids` or `people.<id>.x_ids`), and `allow_urls_in_replies`
  defaults to `false` (stripping/defanging URLs so casual replies stay on the
  $0.01 summoned-reply rate rather than the $0.20 link rate). Public X turns run
  with `channelVisibility: "public"` so `acl.workspaces.<ws>.channel_types.public`
  can deny sensitive tools.

### Tool-loop capture (optional)

When `history.store_tool_trace` is enabled (default with `history.enabled`), each
assistant turn stores a capped, redacted sequence of tool calls/results on
`messages.metadata.toolTrace` (alongside the existing `toolsUsed` name list).
Exporters and session archives can project that field into training envelopes
without host-specific logic. Set `history.store_tool_trace: false` to keep only
final reply text. Tuning knobs live under `history.tool_trace` (see the example
deployment). Sensitive keys (`api_key`, `token`, `password`, etc.) are redacted
in object payloads, plain-string outputs (e.g. `run_command`, `web_fetch`) are
scanned for common secret shapes (`sk-…`, `ghp_…`, `xoxb-…`, `Bearer …`,
`key=value` pairs), and payloads are length-capped. The string scan is
pattern-based and best-effort — if a deployment's tools handle raw text that
may contain secrets in unrecognized formats, set
`history.store_tool_trace: false` instead of relying on it.

### Reminders

"Remind me to water the garden tomorrow AM" → the agent resolves the time and
writes the final reminder text **during the turn** (`create_reminder` tool),
and a single background poll loop (`src/services/reminders/scheduler.js`,
default every 30s) posts it verbatim when due — no model call at fire time, no
per-reminder cron. If the reminder isn't acknowledged (a reply in the channel,
or a ✅/✔️/☑️/👍 reaction from its owner), one follow-up nudge posts after
`nudge_after_minutes` (default 120). On Slack, `reminders.ack_reactions` adds
more emoji names that count as that reaction, such as a workspace's custom
check mark; skin-tone variants match their base name. Replying to a fired reminder is just a
normal message, so the agent engages with the reminder text in thread context.

"Every Monday at 9" is **one** reminder, not a batch of future ones: the agent
passes a 5-field cron `recurrence` (plus optional `until`) and the series is a
single row that moves its `due_at` forward each time it fires. The rule is
evaluated in the requester's timezone (or an explicit `timezone`), so 09:00
stays 09:00 local across DST. Each fired occurrence gets its own row
(`series_id` → the series) that owns ack and nudge exactly like a one-shot
reminder; an occurrence still unacknowledged when the next one fires is marked
`superseded` and stops nudging. After downtime a series posts once and resumes
from the next future occurrence instead of replaying the missed ones, and a
stale nudge of the previous occurrence is not posted ahead of it.
`list_reminders` shows the rule and next date, `cancel_reminder` on the series
id stops it (and any pending nudge), and a series past `until` ends as
`completed` (a last occurrence that downtime delayed more than 15 minutes past
`until` is dropped, not posted late). Rules firing more often than `min_recurrence_minutes` (default 60)
are rejected.

Reminders persist in the history db (`reminders` table) and survive restarts;
a reminder whose platform client is down is retried on the next poll. Config
lives under `reminders:` (`enabled`, `poll_interval_ms`,
`default_nudge_minutes`, `min_recurrence_minutes`, `ack_reactions`); the `create_reminder` / `list_reminders` /
`cancel_reminder` tools must be ACL allow-listed per permission level. Slack,
Discord and the android channel are supported (one messenger registry entry per
Slack workspace, one wildcard entry for Discord, one for the android workspace).

### Claims verification + interim notes

Optional **outside review** after the main model drafts a reply
(`src/runtime/verification.js`, invoked from `src/runtime/turn-handler.js`).
A cheap reviewer model checks the draft for unsupported factual claims against
the same evidence the main model saw (thread history and checkpoint, recent
channel history, tool results, recalled memories in full, user text, plus
deployment `rules_files` / `evidence_sources`). Tool results past the evidence
window are marked as clipped, and a claim missing only from clipped evidence
can warn but not block. Blocking findings trigger one regen of the
**main** model with structured feedback — the reviewer never rewrites the
answer itself and never blocks a post on failure (errors degrade open).

When a regen will run, the gateway may also post a short **interim** hold-on
line so Slack/Discord aren’t silent. It is fixed text (`verification.interim_text`,
default “Checking a detail, full answer in a moment.”), not a generation, so it
can’t state a correction the regenerated answer then contradicts. Delivery is
best-effort via platform `onInterim` (`platforms/slack/workspace-client.js`,
`platforms/discord/client.js`).

```
main draft → verifyDraft (JSON) → [optional interimNote] → main regen
```

Config (`deployment.yaml`):

```yaml
language:
  default: en
  mirror: true
verification:
  mode: auto          # off | on | auto
  model: google/gemini-3.5-flash-lite   # keep cheap — outside review
  max_regens: 1
  rules_files: [verification/rules.md]
  evidence_sources: []
```

`language:` is resolved by `src/runtime/language.js` and injected into the main
system prompt **and** the interim generator. Do not teach auxiliary prompts
with named non-default language exemplars — cheap models latch onto them.
Full write-up: [docs/chat-platforms.md § Claims verification pass](../../docs/chat-platforms.md#claims-verification-pass).

### Relevance gate

On Slack **watched threads** (where the bot is following up without a direct
mention), replies are composed against a polled snapshot of the thread — so
humans can post while the bot is still drafting. With the gate enabled, after a
draft is produced the **same-session** model is shown any messages that arrived
during composition and decides one of three things before the draft is posted:

- **post as-is** — the draft still applies
- **SKIP** — a human already answered, or posting would be unwelcome pile-on; the
  draft is dropped and the "Thinking…" placeholder removed
- **revise** — rewrite with the new context, posted with a short "new messages
  arrived" note (shown with an `:eyes:` *Double Take* progress badge)

Same-session (extends the existing message history rather than a fresh
classifier) so the gate keeps the original question, tool results, and the
model's own reasoning in context. Enable with
`STRANGER_AGENTS_GATEWAY_RELEVANCE_GATE=on`. Opt-in and fail-open: any error or
unset flag posts the original draft. Web chat and direct mentions/DMs are
intentionally untouched — held-draft reconsideration doesn't fit token
streaming, and directly-addressed messages always want a reply. It's the
watched-thread sibling of the claims-verification pass
(`src/runtime/verification.js`); the gate itself lives in
`src/runtime/relevance-gate.js`.

### Slack observers (deployment plugins)

Deployments can register message/reaction observers via
`platforms.slack.observer_dirs` — handlers that run against every non-DM
channel message before the mention gate, and against every reaction before
the skills reaction handler. A truthy return marks the event handled. See
`src/platforms/slack/observer-plugins.js` for the factory contract. Alertmanager
channel watchers can be built as external deployment observers registered via
`platforms.slack.observer_dirs`, paired with the `silence_alert`/`list_silences`
tool plugin.

### Slack reaction triggers

`reactions.triggers` in the deployment config turns a reaction into an agent
turn: each entry lists `emojis`, optional `message_text_matches` regexes
against the reacted message, and the `prompt` to run (`{user}`, `{emoji}`,
`{channel}`, `{message_ts}`, `{message_text}` are filled in). Set
`once_per_message: true` on a confirmation-style trigger so it fires at most
once per message: a second 👍 on a preview that was already confirmed is
logged as `[reactions] skip … reason=already_fired` and opens no turn. The
claim is in memory, so a gateway restart allows one more fire per message.
Set `only_bot_messages: true` on a trigger that is about the bot's own replies
(for example a negative-feedback emoji): it then ignores reactions on messages
posted by people, so an emoji someone uses on a colleague's message does not
open a turn.
