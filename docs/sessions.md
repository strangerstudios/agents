# Harness sessions

Admins can run **Claude Code**, **Codex**, **Antigravity**, **pi**, or a plain **shell** from the web UI. Each session is a [herdr](https://herdr.dev) pane on the server that runs the app. The pane shows up as a chat: its inbox row tracks Working, Blocked, and Needs you, and its transcript is read from the harness's own session log.

Experimental, off by default: turn on **Settings → Features → Harness sessions** (or `STRANGER_AGENTS_FEATURES=sessions`). Admins can use every workspace; other users only the workspaces that list them (see [Letting non-admins run sessions](#letting-non-admins-run-sessions)). Sessions refuse to run under `AUTH_MODE=email-only` unless `STRANGER_AGENTS_SESSIONS_ALLOW_EMAIL_ONLY=1` (local testing only).

## Requirements

- `herdr` installed for the service user. The app talks to its socket, `~/.config/herdr/herdr.sock` by default (`HERDR_SOCKET`, `HERDR_BIN` override).
- The harness CLIs (`claude`, `codex`, `agy`, `pi`) installed and logged in for the same user. They run as that user, with its logins.
- A herdr server running (`herdr` in a terminal, or as a service). Sessions are panes in it, so you can also attach from a terminal.

### Codex setup

To run OpenAI Codex sessions (including GPT-6 Astra and Sol models):

1. Install the Codex CLI (`npm i -g @openai/codex`) and sign in (`codex login`) as the user that runs the herdr server (the service user, or the server's `runAs` user). Make sure `codex` is on that user's `PATH`.
2. Copy `config/sessions.example.json` to `config/sessions.json` and restart the app. The example `codex` entry ships with current GPT-6 Astra, Sol, Terra, and Luna models, their `context_window` sizes, `-m {model}`, `--no-daemon`, and `--dangerously-bypass-approvals-and-sandbox`.
   - `--no-daemon` keeps each Codex pane out of Codex's shared background server so per-pane environment variables and hooks stay scoped to that pane; remove it only if you are on an older Codex CLI release that does not recognize the flag.
3. Codex writes session rollouts under `~/.codex/sessions/YYYY/MM/DD/` and reads defaults and trusted directories from `~/.codex/config.toml`. Override the rollout directory with `CODEX_SESSIONS_DIR` for the default server, or `codexSessionsDir` on a named entry in `config/sessions.json` `servers` (and in **Admin → Usage** settings for subscription quota meters).
4. In **Workspaces → select workspace → Settings**, bind the workspace to an agent, enable **Codex** (and optionally **Chat** / **Shell**), and pick its default model and reasoning effort.

## Starting a session

The workspace decides how a chat runs. A new chat picks, in order:

1. **Project** (optional grouping).
2. **Agent**. Picking one switches the workspace to the one that agent used last.
3. **Workspace**. Only workspaces that take any agent, or are bound to this agent, are listed.
4. **Run with**: Chat or a harness the workspace allows, and a model from that harness's allowed list (its default is preselected). The harness picker only shows when the workspace allows more than one.

The first message starts the session in the workspace's root folder. Without a workspace that lists a harness, a chat runs with Chat.

### Configuring a workspace

**Workspaces → select workspace → Settings** (admins, `sessions` flag) sets:

- **Agent**: who the workspace belongs to. A harness reads its persona from the folder (`CLAUDE.md`, `AGENTS.md`), so a workspace that runs Claude Code, Codex, or pi must be bound to an agent. Shell has no persona and doesn't need one.
- **Run with**: Chat and/or harnesses from the catalog, plus the default.
- **Models**: per harness, which catalog models are allowed and which is the default.

Stored in the workspace's `meta.sessions` as `{ "harnesses": [{ "id": "claude", "models": ["…"], "default": "…" }, { "id": "chat" }], "default": "claude" }`, validated against the catalog on save and again on start. Rules: `lib/sessions/workspace-config.ts`. Only linked and managed workspaces (real folders) can run harnesses.

Each agents workspace maps to a herdr workspace, and each session is a tab in it. New sessions go in the herdr workspace the workspace's running sessions already use (so renaming a workspace doesn't split them), else the one with the workspace's name, else a new one. Renaming a workspace renames the herdr workspace its running sessions use (or, with none running, the one herdr workspace still carrying the old name).

### Adopting a running pane

A harness started outside the web app (from a phone client or a terminal) can be turned into a session chat with `POST /api/sessions/adopt` and `{ "paneId": "w1:p4" (or "terminalId"), "workspaceId"?: "…", "title"?: "…", "move"?: true }`. Without `workspaceId`, the caller's workspace whose folder is the pane's folder and which runs that harness is used. The pane moves into the workspace's herdr workspace unless `move` is `false` (its pane id changes; use the one returned). Adopting a pane that already has a session returns that session (200 instead of 201). An adopted pane left in place (`move: false`) is not used to place later sessions. Adopted sessions record their permission mode as unknown, so a resume starts with prompts on. An API key with the `sessions:adopt` scope can call this route and nothing else, which suits a companion service. Any admin (or such a key) can adopt any pane on the herdr server; admins already share that trust through Shell sessions. If the pane moved but the chat couldn't be saved, the error carries the new `pane_id` for a retry; `terminalId` (stable across moves) can be sent instead of `paneId`. A `model` must be one the workspace allows; without one, the model seen in the pane is kept if allowed, else the harness default. Without `workspaceId`, only a workspace whose folder is exactly the pane's folder is picked; pass `workspaceId` for a pane in a subfolder. Adopted sessions are ended by the idle-sessions job like any other.

### Starting sessions with a scoped key

A companion service (a phone client's server, say) can start and drive agent sessions with an API key carrying the `sessions:start` scope instead of an unscoped key. Its only routes are `POST /api/threads` (create a chat), `POST /api/sessions` (start a session), `POST /api/sessions/<threadId>/prompt` (send a message), `GET /api/sessions/catalog`, and `GET /api/sessions/workspaces`; every other route (reading or deleting chats, input, resume, adopt, the inbox, jobs) answers 401, and reading replies isn't part of this scope. Only an admin can create such a key, and it acts as that admin on its own chats, with a few limits: no shell harness (starting or prompting one is 403 `shell_not_allowed`, and a prompt to a session whose agent has exited is 409 `no_agent` rather than being run in the leftover shell), a session starts only in the chat's own workspace (`workspace_required`, `workspace_mismatch`), the worker and agent fields (`orchestratorThreadId`, `taskId`, `roleLabel`, `agentId`, `expectedMinutes`) are 400 `field_not_allowed`, and the `POST /api/threads` retry conflict returns only `{ id }`. Permission prompts follow the workspace's normal default, which bypasses them, so the key can run an agent that executes commands unattended as the server's user: treat it like shell access for that admin and keep it on a trusted server. A top orchestrator it starts gets the same briefing, env, and pin as one started in the browser, and Claude Code still needs the admin's connected Claude account. As with any API-key start, personal connections and workspace-scoped proxies aren't added to the pane. The app never passes the caller's key into a pane: an orchestrator reads `STRANGER_AGENTS_API_KEY` from its own environment.

Before downgrading to a version without the `sessions:start` scope, revoke these keys: an older version doesn't recognize the scope, so it treats the key as unrestricted.

If the harness opens on a startup dialog (Claude's folder-trust prompt, a Codex update notice), the chat shows it as **Blocked** with a button per option. The first message waits and is sent once the harness is ready.

Messages keep their line breaks in Claude Code, Codex, pi, and Antigravity chats: the prompt is pasted as one block (CRLF becomes LF, control characters are dropped, trailing spaces go, and three or more blank lines shrink to one). Shell sessions, harnesses herdr knows that we haven't checked, and the `pane run` fallback get the message on one line, since a newline there would run or submit early. Answers typed into a question dialog are always one line. In the chat view, a user message over six lines (or long enough to wrap past them) shows its first six lines with **Show more** / **Show less**; the choice survives transcript refreshes.

### Resuming a saved session

Typing `/resume` (with no arguments) in a Claude Code, Codex, or pi chat, or clicking **Resume…** above a new chat's composer, opens a picker of the saved sessions in the workspace's folder instead of the harness's own picker. `GET /api/sessions/saved?workspaceId=…&harness=…&limit=…` lists them newest first (default 30), each with its log `path`, first prompt, last activity, the caller's chat that ran it (`thread_id`), and whether it is `live` in a chat or in a herdr pane. `cwd`, if sent, must be the workspace's folder. Only the start of each log is read (16KB, up to 512KB while looking for the first prompt of a session from this folder). Claude and pi keep a folder per project; Codex keeps all folders' sessions in day folders, so its listing walks back day by day until it has enough from this folder, at most 120 days or 64MB of log heads per listing. `POST /api/sessions/saved` with `{ workspaceId, harness, id, path?, fromThreadId?, threadId? }` opens one (Codex needs the listed `path`): a session open in the caller's chat answers `open` (go there); one the caller's ended chat ran answers `resume` (reopen that chat with its resume route, no new chat); one running in a terminal or someone else's chat is refused with `session_live`; anything else starts in `threadId` (a chat with no messages or session) or a new chat. From a running Claude Code chat that is idle, an unknown session is resumed in place by typing `/resume <id>` into the pane (one that is mid-turn or asking starts it in a new chat instead), and the pane moves to a new chat as with any `/resume`. A workspace on another herdr server (`sessions.server`) lists that server's harness folders, checks that server's panes, and resumes there. A resume never starts while another chat has that session open. A Codex pane resumed from a terminal counts as running before it reports its thread (its `codex resume <id>` command line is checked).

## Permissions

Sessions start with the harness's permission bypass flags (`skipPermissionsArgs` in the catalog): `--dangerously-skip-permissions` for Claude Code, `--dangerously-bypass-approvals-and-sandbox` for Codex. That's a shell with your logins behind the web login. Keep the feature on trusted instances only, and keep auth strong (not `email-only`).

## Catalog

`config/sessions.json` (untracked, read once per process: restart after editing it) lists the harnesses, their models, and launch arguments. See `config/sessions.example.json`. Without it, Claude Code, Codex, pi, Antigravity, and Shell are offered with a free-form model field. In `args`, `"{model}"` is replaced by the chosen model; a flag right before `"{model}"` is dropped when no model is picked.

### Reasoning effort

`POST /api/sessions` takes an optional `effort` (`low | medium | high | xhigh | max`; anything else is 400 `invalid_effort`), mapped per harness at launch: Claude Code `--effort <level>`, Codex `-c model_reasoning_effort=<level>`, pi `--thinking <level>`. Antigravity carries effort in the model id: a model ending in `-<effort>` that disagrees with `effort` is 400 `effort_mismatch`; one without a suffix switches to its `<model>-<effort>` sibling when the catalog lists it (else 400 `effort_unsupported`); a suffixed model with no `effort` records the suffix. A catalog entry whose `args` already fix the effort (the flag, or for pi a `:<level>` suffix on `--model`) keeps it: a different `effort` is 400 `effort_mismatch`, and the fixed level is what gets recorded. Without `effort` the harness starts on its own default, as before. The level is stored on `agent_sessions.effort` and reused by a resume. Managed workers must send it (see [orchestrator.md](orchestrator.md)).

## More than one herdr server

By default every session runs on the one herdr server above, as the service user. To run a workspace's sessions as another unix user (its own home, logins, and harness config), give that user its own herdr server, expose its socket to the service user (a proxy socket the service user can read and write is enough), and name the server in `config/sessions.json`:

```json
{
  "harnesses": [ … ],
  "servers": {
    "botley": {
      "socket": "/run/herdr-botley/herdr.sock",
      "claudeProjectsDir": "/srv/botley-claude/projects",
      "codexSessionsDir": "/srv/botley-codex/sessions",
      "piSessionsDir": "/srv/botley-pi/sessions",
      "defaultCwd": "/home/botley"
    }
  }
}
```

Then point the workspace at it in its meta: `{"sessions": {"harnesses": [...], "default": "claude", "server": "botley"}}` (`PATCH /api/workspaces/:id` with `sessions.server`, or the settings form, which keeps it when saved). Notes:

- `socket` is required. The `*Dir` keys are where that user's harnesses write their session logs, readable by the service user (a read-only bind mount works). The app only reads transcripts whose real path (symlinks resolved) is inside a server's own dirs; a dir left out means no transcripts for that harness on that server (it never falls back to the service user's). `defaultCwd` is only used when a start has no folder; workspace starts always use the workspace folder, which must also be that user's.
- The service user checks the workspace folder before a start or adopt (`stat`, `realpath`), so that folder and every directory above it must be traversable (`x`) by the service user, e.g. a `0711` home or a group the service user is in. Otherwise starts fail with `invalid_cwd`.
- The server named `default` is the env-configured one (`HERDR_SOCKET`, `CLAUDE_PROJECTS_DIR`, …); a `default` entry here overrides those fields. Without `servers`, nothing changes.
- Each session records its server (`agent_sessions.herdr_server`, empty for the default one). Prompts, keys, screen reads, closes, transcripts, the idle-close job, and the inbox watcher all go to the session's own server; pane ids like `w1:p1` repeat across servers and are never mixed up. A server that is down only pauses its own sessions: the watcher and the idle-close job skip them, and closing one by hand fails instead of marking it ended while its pane may still run. A server removed from config leaves its sessions open (logged by the watcher); they can still be ended by hand, and their saved logs aren't readable or resumable until it's back. While a workspace names a server that isn't configured, its folder isn't used from the app at all (Files, chat file and shell tools, workspace changes, jobs answer `unknown_server`) rather than as the service user.
- Close checks look for running shells under the pane's process in `/proc`, using pids the other server reports, so its herdr must run in the same PID namespace as the app (not in a container).
- A session can't be resumed after its workspace moves to another server (`resume_server_changed`); the saved log belongs to the old server's user.
- `POST /api/sessions/adopt` takes `"server"` for a pane on another server (default: the workspace's server, else the default one), and only binds it to a workspace on that server. Panes from `listPanes` carry `server`.
- Switching a workspace to Chat only drops its `server`; set it again when turning a harness back on.
- The model shown for a pane on another server comes from its argv or screen only, never from the service user's harness settings.
- A server can also be on **another machine**: give it `url` and `key` (or `keyEnv`) instead of `socket`, and run `bin/herdr-host-agent.mjs` there as the session user. Its `*Dir` keys are paths on that machine. See [herdr-remote.md](./herdr-remote.md) for the protocol, setup, and what is off in v1 (the Files view, people lists, background-shell close checks).

### Files and Terminal as that server's user

The workspace **Terminal** view of a workspace on another server is a herdr shell pane on that server, so the shell runs as its unix user, never as the service user. One pane per user and workspace, started in the workspace folder (in the workspace's herdr workspace, as tab `Terminal u<user id>`) and reused while it is alive; the view polls its screen and types keys into it like a session's terminal view (`GET`/`POST /api/workspaces/:id/terminal`). The app's own shell (`/api/pty`) refuses such workspaces. Admins on default-server workspaces keep the app's own shell.

The **Files** view reads and writes as that user when its server sets `runAs` and `fileHelper`:

```json
"botley": { "socket": "…", "runAs": "botley", "fileHelper": "/usr/local/libexec/stranger-agents/workspace-files-helper" }
```

Each file op runs `sudo -n -u <runAs> <fileHelper> <op> <workspace root> <path>` (ops `list`, `stat`, `read`, `raw`, `write`). The helper is `bin/workspace-files-helper.mjs`. It:

- refuses any workspace root that isn't listed, as its real path, one per line, in `/etc/stranger-agents/workspace-roots`; that file and its folder must be owned by root and writable by root only, or every op is refused;
- refuses any path with a component starting with `.`, for every op, so dotfiles and dot-folders (`.ssh`, `.bashrc`, `.profile`, `.claude`, `.config`, credentials) can't be listed, read, or written, even when the root is the user's home;
- resolves every path inside the root with symlinks resolved and refuses anything that lands outside or in a dotfile (`..`, absolute paths, symlinks out, symlinked parent folders), never writes through a final symlink, and truncates a file only after checking the opened descriptor is inside;
- hides dotfiles, `node_modules`, and `__pycache__` from listings, and keeps the app's limits (1MB text reads, truncated past that; 100MB raw reads and writes).

Install a copy the service user can't edit, list the roots, and allow only the helper's path in sudoers:

```bash
sudo install -D -o root -g root -m 0755 bin/workspace-files-helper.mjs /usr/local/libexec/stranger-agents/workspace-files-helper
sudo install -d -o root -g root -m 0755 /etc/stranger-agents
echo '/home/botley' | sudo tee /etc/stranger-agents/workspace-roots && sudo chmod 0644 /etc/stranger-agents/workspace-roots
echo 'agents ALL=(botley) NOPASSWD: /usr/local/libexec/stranger-agents/workspace-files-helper' | sudo tee /etc/sudoers.d/stranger-agents-botley
sudo chmod 0440 /etc/sudoers.d/stranger-agents-botley && sudo visudo -cf /etc/sudoers.d/stranger-agents-botley
```

(`agents` is the service user: use the account your service actually runs as, e.g. `User=` in its systemd unit. `botley` is the server's `runAs`.) The helper runs under `/usr/bin/env node`, so `node` must be on sudo's `secure_path`. Never point sudoers at the copy in the app checkout: the service user can edit it.

**What this trusts.** sudoers lets the service user run the helper as `botley` with any arguments. The helper limits that to the allowlisted roots and to non-dot paths, but inside those roots it reads and writes whatever `botley` can. So a compromised service user can still read `botley`'s non-dot files there and overwrite them, including scripts `botley` runs (from cron, a Makefile, a project's hooks), which can turn into running code as `botley`. Treat it as close to account-level trust in that user, scoped by the allowlist: keep the roots as narrow as you can, and don't give `botley` anything the service user shouldn't have. A terminal or harness session that a listed person runs already acts as `botley` anyway.

Version history for these files is what the app recorded (edits made in a terminal show up as the "before" snapshot at the next save from the app). Without `runAs`/`fileHelper` the Files view runs as the service user as before, which fails on a folder it can't read. Raw file responses (both paths) carry `Content-Security-Policy: sandbox` (except PDFs), so a written SVG or HTML file can't run script in the app's origin.

## Files follows the chat's project

Enable **Files follows the chat's project** (`workspace.project_focus`, experimental, off by default) under Settings → Features, with its parent **Workspace views** enabled. This flag gates both the UI and project-focus API.

A **project folder** is a direct child of one of a workspace's project roots: `projects/<name>/` by default. When a chat writes into one through the app's file tools, or its own harness session log records an edit there, the Files view narrows to those folders, expanded, with **Show all files** to get the whole tree back. The Changed view says "Working in projects/<name>" with a **Show in Files** link. A different folder showing up later brings the focus back. Up to five existing folders appear, newest edit first; another chat's or a person's disk changes never move this chat's focus.

Admins set the roots per workspace under **Workspaces → select workspace → Settings** (**Project folders**, comma-separated, e.g. `projects, content/posts`), or with `PATCH /api/workspaces/:id` and `{ "projectFolders": [...] }`. `[]` turns it off; `null` goes back to `projects`. Paths are workspace-relative, with no `..` or dot-folders.

Who sees it is the same as Files: admins, and people listed in the workspace's `sessions.users`. Others get an empty list from `GET /api/threads/:id/workspace-changes?only=projects`.

Focus combines this chat's `workspace_file_versions` records with edits from its current Claude Code, pi, or Codex session log. Log reads are asynchronous and incremental (up to 4MB per call), using the same per-server filesystem and allowed harness roots as transcripts. Folder existence is checked with one listing per relevant project root, through the file helper for `runAs` workspaces. There is no recursive disk scan. Results are shared for five seconds; the UI polls every eight seconds while the tab is visible and an expanded Files or Changed view is visible in the chat's workspace panel, and refreshes after app file writes. Polling pauses for unavailable or remote workspaces, context/skill editors, and other app screens. Transient request failures preserve the last focus. Unexpected folder-check failures are logged and leave focus empty for that root; a deleted root is a normal missing folder.

Shell commands that write files are not detected, and Antigravity logs are not read. After a session restart, only the latest session log is read; earlier app-recorded writes still count. Paths are matched as written relative to the workspace and session cwd, without resolving symlink aliases. Managed workspaces use the default roots unless their workspace metadata sets `projectFolders`.

## Ending idle sessions

Every open harness session keeps a process (and its MCP servers) in memory until it ends. The **End idle sessions** scheduled job (`sessions:idle_close`, Settings → Scheduled jobs) ends sessions nobody has used for `idleHours` (or the older `idleDays`; default 3 days). The chat and its transcript stay, and the next message resumes it. Sessions that are working, waiting on an answer, or running shell commands are kept.

A session's last use is the newest entry in its transcript or its chat's last reply (a pane's screen changes count only when its log has no timestamps). The transcript file's modification time isn't used when the log has timestamps: a running Claude Code touches its open log every hour without writing to it, so an idle session would never look idle.

Optional settings, all off unless set:

- `servers`: per herdr server (`"default"` for the default one), `idleHours` and `maxOpenPerUser` overriding the top-level values. A shared team server can end sessions after a few hours: once the harness's prompt cache has expired, resuming costs about the same as continuing.
- `maxOpenPerUser`: the most open sessions one person keeps on a server. Past it, their least recently used sessions that have been idle at least `minIdleMinutes` (default 60) are ended.
- `pressureRatio` (0.5–1): when a server's cgroup reaches this share of its memory limit (`memory.high`, else `memory.max`, found from one of its panes), every session there idle at least `minIdleMinutes` is ended. The memory is read through the server's open sessions' panes; servers without a limit, and remote servers, are skipped.
- `closeOrphans`: also close harness panes herdr brought back (for example by resuming them after a restart) for sessions the app had already ended. Only panes running a session one of the app's chats ran and ended are touched (including one someone resumed by hand in a terminal), after the same idle time, when idle with no shells running. Remote servers are skipped.

Example: `{ "idleHours": 48, "servers": { "team": { "idleHours": 6, "maxOpenPerUser": 5 } }, "pressureRatio": 0.85, "closeOrphans": true }`. Run the job every 15 minutes or so when using the cap or memory pressure.

## Letting non-admins run sessions

Admin is far too broad to hand out for sessions (it brings every workspace, the app's own shell, and settings). Instead, list users on a workspace: `sessions.users` in its meta, a list of user ids, set in **Workspaces → select workspace → Settings → People** or with `PATCH /api/workspaces/:id` `{ "sessions": { "harnesses": [...], "default": "claude", "server": "botley", "users": [8] } }`. Only admins can set it; unknown ids are refused. Only a workspace whose herdr server runs as its own unix user (`runAs` + `fileHelper` set, see above) and runs some harness besides Chat can list people: the API refuses `users` anywhere else, the settings form hides People, and access checks ignore a list left on such a workspace (for instance after `runAs` is removed from config). Switching the workspace to Chat only drops the list. Taking someone off the list closes their Terminal shell pane on that server.

**Everyone** (`sessions.allUsers: true`, same form) opens the workspace to every signed-in user, including people added later, under the same runAs-server rule; unticking it closes the Terminal shells of everyone not listed by name.

With `sessions` on, a listed user can, in that workspace only:

- pick it for a new chat, and start sessions there (`POST /api/sessions`, only in the chat's own workspace, always in the workspace folder; an unbound chat is bound to it);
- view, chat with, steer, answer, stop, resume, and archive their own session chats (never someone else's);
- use the resume picker (`/api/sessions/saved`), which leaves out sessions another user's chat ran (and refuses to open them), and gives them no folder or log paths (a session is opened by id, looked up on the server);
- see the workspace's **Files** and **Terminal** views (the terminal is always a herdr shell pane for them).

They never pick a model or effort: a member's session starts on the workspace's default model and effort (`POST /api/sessions` drops a member's `model` and `effort`; a managed worker's pinned model, set by its orchestrator, still applies), and a member's plain chat always runs on Auto at the model's default reasoning (`/api/chat` and the thread routes ignore their picks). The model and Run-with choices, the header model menu, and the reasoning chip are admin-only in the UI.

They never: adopt panes (admin-only), see the herdr servers' live folders (`/api/sessions/catalog` gives them harness names and models only), see other workspaces' sessions (a workspace that doesn't list them answers 404), pick a folder, or detach a chat from its workspace. Permission prompts are bypassed by default for them as for admins (they can turn the bypass off); the session runs as the server's own user. Taking someone off the list cuts off their running sessions' chats too (the harness panes keep running until closed or ended by the idle-close job). Their chats in that workspace don't get the workspace's chat tools, and their jobs never run in it.

A listed user acts as the workspace's herdr server user, which is why only a server with its own unix user can list anyone.

## The New button's default

The inbox **New** button starts what each person usually does: the agent + workspace pair they started most in the last 90 days (a managed instance counts as its template). Its caret lists their other usual pairs, then **Other…**, which opens a new chat with the full Project / Agent / Workspace / Model chooser (Model for admins only). Someone with no history gets the first workspace they can use, as its bound agent.

An admin can pin the default for everyone: **Workspaces → select workspace → Settings → Default for New** (`sessions.newChatDefault: true`; the workspace needs a bound agent). For each person who can use that workspace, New starts there as its agent, ahead of their history, and their own usual pairs move to the caret menu. Only one workspace holds it; saving it on one clears it on the others.

## Personal Claude logins

With `sessions.claude_account` on (a sub-feature of `sessions`), **Settings → General → Claude account** lets each person connect their own Claude subscription:

- **Connect Claude** runs `claude setup-token` on the server in a pseudo-terminal (util-linux `script`) with a throwaway `HOME`, shows its sign-in link, and types the code the person pastes back. The 1-year token it prints is saved encrypted for that user (`user_plugin_secrets`, plugin `claude-account`; needs `STRANGER_AGENTS_SECRET_KEY`). An unfinished sign-in is dropped after 10 minutes.
- **Paste a token** saves a token the person made with `claude setup-token` on their own machine (`sk-ant-oat01-…`).
- **Disconnect** deletes it.

The service user needs the `claude` CLI on its `PATH`, or set `CLAUDE_BIN` to its full path. The API (`/api/manage/claude-account`) takes browser sign-ins only, not API keys.

**Claude Code sessions use it.** With the flag on, starting or resuming a Claude Code session creates its herdr tab with `CLAUDE_CODE_OAUTH_TOKEN` set to the starter's token (and `ANTHROPIC_API_KEY` empty, since Claude Code prefers an API key over any login). Anyone with no connected account, admins included, is refused (409 `claude_account_required`) before anything starts: there's no fallback to the server's login or API key. The chat shows the Connect Claude card right under the error, and once it connects, the message sends. Codex, pi, and shells are unchanged. Don't set `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` in the herdr server user's shell rc, which would override the pane's env.

What the token is exposed to: it's in the pane's environment, readable by other processes of the same unix user. It is also in the `herdr tab create` / `workspace create` command line for the moment that call runs, and `/proc/<pid>/cmdline` is readable by every local user unless `/proc` is mounted with `hidepid`. On a remote herdr server the token travels in the request to that host and is on its command line there. herdr error messages have `--env` values redacted before they reach the API. People sharing one `runAs` server user can read each other's tokens (with permission prompts bypassed, so can their sessions); the workspace Settings form warns about this when **Everyone** is ticked or two or more people are listed. For real separation give each person their own server (`servers.<name>` with its own `runAs` user) and workspace.

The 409 only covers sessions the app starts. Any login stored for the `runAs` user (in its home) is usable by everyone the workspace lets in: their Terminal is a shell as that user, where they can run `claude` or read its credentials. Don't keep a login there if members shouldn't share it.

**Disconnect** stops future sessions from using the token. It doesn't take it back from panes already running (their shells keep the env until closed), and it doesn't revoke it with Anthropic. Revoking the token from the Claude account is the real kill switch.

Only a chat's owner can start or resume its session, so a session always runs on its owner's token. Claude Code treats an empty `ANTHROPIC_API_KEY` as unset.

The token decides whose subscription pays, not who Claude thinks it's talking to. Claude Code puts the email of the login stored in the `runAs` user's `~/.claude.json` (`oauthAccount`) into every session's context, even when `CLAUDE_CODE_OAUTH_TOKEN` belongs to someone else. Turn on **Name the sender** below so the agent goes by the person actually writing.

## Name the sender

With `sessions.sender_names` (beta) on, every message sent to a session from the web (the first prompt, later prompts, and "Chat about this" answers) starts with `[From <name>]`, using the sender's name in the app (or their email's local part). Slash commands and `!` shell lines go through untagged so they still run. The chat view, titles, and the saved-session picker hide the tag; transcript items keep the name as `from`. Claude Code sessions also launch with an `--append-system-prompt` note that explains the tag and says the account email in its context may be someone else's (skipped when the catalog entry already passes its own `--append-system-prompt`). Other harnesses get the tag only. Messages typed in a terminal pane directly aren't tagged.

## Long messages and failed sends

A message (or dialog answer) to a session can be up to 200,000 characters (`lib/sessions/limits.js`). The composer shows a counter from 80% of that and turns Send off past it, with the size and the limit. herdr pastes a message as one command-line argument, and Linux caps one argument at 128 KiB, so a message over 100,000 bytes goes to a session on this machine as a file in the chat's uploads (an attachment row, deleted with the chat) plus a short prompt telling the harness to read it. On a server that runs as its own unix user (`runAs` + `fileHelper`), which can't open the service user's home, the file is written through the helper as that user to `long-messages/` in the workspace root instead. Uploaded session attachments work the same way: on `runAs` + `fileHelper` servers they are copied through the helper as that unix user into `chat-uploads/<threadId>/` inside the workspace root (and when the app service sets `ProtectHome=read-only`, systemd `ReadWritePaths` must include each `runAs` workspace root). Chat ids that name these folders are limited to letters, digits, `_` and `-` (64 at most), and the resolved folder must stay inside the uploads dir. A dialog answer switches to a file past 8,000 bytes, since it is typed into one text field. A remote herdr host (`url` servers) has no file upload and its agent refuses arguments over 16 KiB, so its sessions take up to 15,800 characters per message, less the sender tag and, on turn 1 of a non-Claude session, the briefing typed in front of it; the error says so.

Sending clears the composer only once a copy is stored (otherwise the text stays in the box until the server confirms), and the message stays in the browser (`lib/unsent-messages.ts`, user-scoped localStorage) until the server confirms it. When a send fails and the box is still empty, the text goes straight back into it. Otherwise (new text was typed meanwhile, the chat was switched, or the page reloaded mid-send) it shows above the composer as **Not sent** (or **Couldn't confirm** after a dropped connection) with Restore, Copy, and Discard. The stored copies are capped at 1,000,000 characters in all; past that, or when the browser's storage quota refuses a write, the oldest leave storage first and stay listed for as long as the page is open.

## Context meter

The composer of a running session shows how full the model's context is: a short bar and `7% · 71k` at the bottom right, beside the mic/send buttons (which keep one width, so the meter doesn't move while typing). It turns amber from 80% and red from 90%. Plain chats show the same meter from the newest reply's preflight estimate (marked `~`). For Claude Code the numbers come from its statusline when the pane shows one in the `model | ███ N% | 71.1k tokens` shape, so they match the terminal. Otherwise the app reads the token count from the end of the session log and divides by the window: Codex logs its window; for Claude Code and pi set `context_window` on the model in `config/sessions.json`, or the app reuses a window it learned from another pane's statusline for the same model. With no window known, the chip shows tokens only. Log-based readings are marked `~`.

## Lending GitHub to a session

Feature flag `sessions.github_grants` (child of `sessions`; needs `STRANGER_AGENTS_SECRET_KEY`). Lets a session push branches and open pull requests with a person's GitHub token, without the agent ever holding that token.

**Saving a token.** Settings → General → **GitHub token**: paste a classic personal access token (`public_repo` scope for public repos only, or `repo` if sessions need private repos, with a short expiry) so one token can push to personal forks and open pull requests on org repos. A classic `repo` token lets a lent session read and push to every repo your account can access, including private and org repos, so lend only for short windows. Fine-grained tokens (`Contents` and `Pull requests` read/write) are also accepted when working within a single account or org. The app checks it with `GET https://api.github.com/user`, stores it encrypted with the login it belongs to (`user_plugin_secrets`, plugin `github-account`), and never returns it; the card shows only the login and last four characters. `GET|POST|DELETE /api/manage/github-account`, browser only.

**How a session reaches GitHub.** Every session started on a local herdr server that runs as its own unix user (`runAs` + `fileHelper`, see above) gets a random proxy key, and its pane env rewrites github.com remotes through the app. Sessions on the default server, or any server running as the app's own user, get no proxy and no **Lend GitHub**: they could read the app's database and `STRANGER_AGENTS_SECRET_KEY`, so every saved token. The same goes for a `runAs` user with sudo or read access to the app's files; only lend on servers whose user can't reach them.

- `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` set `url.<app>/api/github-proxy/<key>/github.com/.insteadOf` for `https://github.com/`, `git@github.com:`, and `ssh://git@github.com/`, so plain `git clone/fetch/push` against GitHub goes through the proxy. `GIT_TERMINAL_PROMPT=0` stops git asking for a password.
- `AGENTS_GITHUB_API` is `<app>/api/github-proxy/<key>/api`, the GitHub REST API through the same proxy (e.g. `curl -X POST "$AGENTS_GITHUB_API/repos/<owner>/<repo>/pulls" -d '{"title":…,"head":…,"base":…}'`).

`<app>` is `STRANGER_AGENTS_LOCAL_URL` or `http://127.0.0.1:$PORT`. Only the key's SHA-256 is stored (`session_github_grants`). A resumed session's new pane gets a new key and the old one stops working; closing the session (or its pane going away, or adopting another pane into the chat) deletes the key; continuing a session into a new chat after `/clear` moves the key and any lent window with the pane.

**Lending.** Above a session's composer: **Lend GitHub · 15 min** (owner only, browser only; `POST /api/sessions/:threadId/github {minutes}`, at most 8 hours), **+15 min** (adds to a live window), and **Stop**. While lent, the proxy adds the owner's token (`Basic x-access-token:<token>` for git, `Bearer` for the API). Not lent: reads go to GitHub without a token (public repos work), and pushes and API writes get a 403 telling the agent to ask for GitHub to be lent. Stopping or expiring cuts access right away, because the session never had the token. A lent call already under way (a push mid-stream) is aborted when the window expires; **Stop** affects the next call.

**What the proxy forwards.** Git smart-HTTP only (`info/refs`, `git-upload-pack`, `git-receive-pack`) under `github.com/<owner>/<repo>`; REST: `GET` on `user`, `rate_limit`, `search/*` and anything under `repos/<owner>/<repo>`, `POST` to a repo's `pulls`, `issues`, `forks`, and to an issue's or PR's `comments` and `requested_reviewers` (not `reviews`: an approval would count as the lender's), and `PATCH` on a PR or issue. Everything else is a 403. The token's own permissions are the real limit: the proxy does not restrict repos by owner, so a classic `repo` token lets a lent session read and push to every repo your account can access (prefer `public_repo` for public fork-to-PR work, or a fine-grained token when working within a single account or org).

**Who can call it.** `server.mjs` stamps `/api/github-proxy/*` requests with a per-boot value only when they come straight from 127.0.0.1/::1 with a loopback `Host` and no proxy headers (`X-Forwarded-For`, `X-Real-IP`, `CF-Connecting-IP`, `Forwarded`); the route answers 404 to anything without that value, so `next dev` (no `server.mjs`) never serves the proxy. An unknown key is a 404 too. A reverse proxy on the same box that forwards with a loopback `Host` and no forwarding headers would pass the loopback check, so set `Host`/`X-Forwarded-For` there (nginx's usual `proxy_set_header` lines do); the per-session key still guards the proxy. Paths with `%`, `\`, empty, `.` or `..` segments are refused, and the URL sent to GitHub must have exactly the checked path. GitHub redirects (a renamed or moved repo) are rewritten to stay on the proxy; others are dropped. Every call is logged in `github_proxy_log` (user, session, method, path, whether the token was added, status), never the token; rows older than 90 days are pruned.

**Who commits are by.** On any local server with the flag on (with or without `runAs`), the pane env sets `GIT_AUTHOR_NAME`/`GIT_AUTHOR_EMAIL` and `GIT_COMMITTER_NAME`/`GIT_COMMITTER_EMAIL` to the person who started the session (env beats the server user's git config, so people sharing one `runAs` user each commit as themselves). The name is their name in the app. The email is, in order: the **Commit email** they chose on the GitHub token card (`POST /api/manage/github-account {commitEmail}`, `null` for the default), their GitHub no-reply address (`<id>+<login>@users.noreply.github.com`, which always links to their account and is allowed when their real email is private) when a token is saved, or their sign-in email. The PR is opened with the lent token, so it's theirs too. To credit the agent, give the server user's Claude Code an `attribution.commit` setting with a `Co-Authored-By:` trailer (per install, e.g. in that user's `~/.claude/settings.json`); git 2.43 has no config-based hooks, and setting `core.hooksPath` would replace repos' own hooks. Identity is fixed when the session starts: someone else lending GitHub later doesn't change the author.

**Limits of this first pass.** The key reaches the pane through `herdr tab create --env`, so like the Claude token it is briefly in that command's `/proc/<pid>/cmdline`, readable by every local user unless `/proc` is mounted with `hidepid`. Anyone who can read the pane's env (its own unix user) can use the key, but only through this machine's loopback, only within the lent window, and only for the allowed calls; they can't take the token away. Remote herdr servers get no proxy env.

## Personal connections

Feature flag `sessions.connections` (child of `sessions`; needs `STRANGER_AGENTS_SECRET_KEY`). Connections a plugin registers with session access (a `settings:userSecrets` form with `session`, see [plugins.md](plugins.md)), such as a WordPress site or a Google account (Docs), are usable from the sessions a person starts, as that person, without the agent ever holding the credential.

**Saving.** Settings → General shows one card per connection. The person enters their own values (WordPress: username and an application password) or signs in with the provider (Google: **Connect with Google**, which saves an OAuth refresh token; **Remove** revokes it at Google); a form with a `test` hook checks them with the service before saving and shows whose account they are. **Test connection** re-checks later, **Remove** deletes the row. Values are AES-256-GCM encrypted in `user_plugin_secrets` (the same store as Trello and the GitHub and Claude cards), never logged, and never returned to the browser.

**How a session reaches it.** When a person starts or resumes a session from the signed-in browser on a local herdr server with its own unix user (`runAs` + `fileHelper`), the pane gets one env var per registered connection:

```
AGENTS_WORDPRESS_BLOG_API=<app>/api/connection-proxy/<pane key>/wordpress-blog
```

The agent calls that URL (`curl -s "$AGENTS_WORDPRESS_BLOG_API/wp/v2/posts?status=draft"`) with no credentials. The route looks up whose pane the key belongs to, reads **that person's** saved values (never anyone else's; nothing saved means a 403 telling the agent to ask them to connect), runs the plugin's `check`, and only then adds the auth header and forwards. The credential is never in the pane's env, on any command line, in a file the pane can read, or in a response, so it can't reach the transcript; at most the transcript shows the pane key. Disconnecting takes effect on the next call.

**The pane key.** Random, per pane, only its SHA-256 stored (`session_connection_keys`). It works only from this machine's loopback (the same `server.mjs` stamp as the GitHub proxy), only while the pane lives (closing, the pane going away, adopting another pane or a failed start deletes it; continuing after `/clear` moves it), only for what `check` allows, and never more than 24 hours after it was issued (`MAX_KEY_AGE_HOURS`; resuming gets a fresh key). At startup the app deletes keys that are past that age or whose chat has no open session. Like the GitHub key it reaches the pane through `herdr tab create --env`, so it is briefly in that command's `/proc/<pid>/cmdline`; on multi-user servers mount `/proc` with `hidepid=2`.

**Who gets it.** Only panes a person started from a browser session: a session started with an API key (crons, scripts, orchestrator workers) gets no connection env, nor do panes on the default server or any server running as the app's own unix user (those could read the database and key), nor remote herdr servers. Background jobs never run in session panes; they get only the env names an admin lists on the job type (`env`, see [jobs.md](jobs.md)) from the worker host.

**Log.** Every call is logged in `connection_proxy_log` (user, session, connection, method, path, status): no query strings, headers or bodies. Rows older than 90 days are pruned.

**Upstream rules.** Redirects from the service are refused rather than followed (they'd carry the credentials somewhere `check` never saw). Paths with `%`, `\`, empty, `.` or `..` segments are refused, and the URL sent must have exactly the checked path. Request headers forwarded: `content-type`, `accept`, `user-agent` plus what the plugin lists; response headers: `content-type` plus what the plugin lists (never `set-cookie` or `www-authenticate`). Bodies are capped (10 MB by default).

**Trello.** The Trello plugin's credentials card has session access too: panes get `AGENTS_TRELLO_API` (`https://api.trello.com/1` behind the proxy), and the route sends the person's saved key and token as an `Authorization: OAuth` header. Allowed: reading `members/me` and its boards, `search`, boards (lists, labels, custom fields), lists (cards), cards (comments, attachments and their downloads, checklists); creating a card; adding a comment, attachment, checklist, checklist item or label to a card; updating a card (`PUT cards/<id>`, e.g. moving it); and ticking or unticking a checklist item (`PUT cards/<id>/checkItem/<id>` with only `state=complete` or `state=incomplete`, in the query or a JSON or form body; renaming, reordering or moving an item to another checklist is refused); and setting a custom field value on a card (`PUT cards/<id>/customField/<id>/item` with a JSON body of just `value` or `idValue`; clearing a value, or creating or changing the fields themselves, is refused). No deletes, no board or member changes, and a query string carrying `key=` or `token=` is refused. Bodies up to 25 MB (attachments).

