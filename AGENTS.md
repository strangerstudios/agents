<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

## Opening Pull Requests

These rules apply to any AI agent (Claude Code, Codex, Copilot, Cursor, Antigravity, and others) that writes code, commits, or pull requests for this repository. The full rules live in [`CONTRIBUTING.md`](CONTRIBUTING.md); read it completely before opening a pull request. A bot checks every pull request against those rules, comments with anything missing, and fails the check. Pull requests from outside the Stranger Studios team that still fail 7 days later are closed.

### Before opening a pull request

1. Read [`CONTRIBUTING.md`](CONTRIBUTING.md) and [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md).
2. Confirm the human you work for has authorized this specific pull request, and that they meet one of the conditions in *Who can open a pull request* (or are on the Stranger Studios team).
3. Confirm an issue or discussion exists for the change (required for outside pull requests; link one when it exists for team pull requests) and that no open pull request already covers it. Don't scan the repository autonomously for things to fix.
4. Branch from `dev` and open the pull request against `dev`.
5. `gh pr create` and the GitHub API do not load the template. Copy `.github/PULL_REQUEST_TEMPLATE.md` into a body file, fill in every section verbatim, and pass it with `--body-file`.

### Hard rules

- **One issue or behavior per pull request.** No drive-by refactors, no reformatting of lines you didn't need to change, no beautifier output.
- **Commit messages say why, not what.** The subject is the reason in one line under about 72 characters, never just `Update route.ts`. Use `Refs #123` in commits; never `Fixes`, `Closes`, or `Resolves` in commit messages (put `Fixes #123` in the pull request's **Why** section instead).
- **Fill in the template in order and keep its headings:** summary sentence, Changelog entry, Commit message, Why, How to test, Testing done, Risk, AI assistance, Your connection to this change, Checklist.
- **Changelog entry in the house format:** `Category: Complete sentence.` using `Security`, `Added`, `Changed`, `Fixed`, `Deprecated`, or `Removed` (matching [`CHANGELOG.md`](CHANGELOG.md)), or `None: <reason>` when nothing is user-facing.
- **Don't restate the diff** file by file in the description. Explain the reason and the evidence.
- **Run checks and show real evidence:** run `npx tsc --noEmit`, `npm run lint`, and `npm test` (or `/usr/bin/npm test` on nvm hosts; plus `npm --prefix plugins/gateway test` or `python3 -m unittest discover -s plugins/video/tests` when touched). For a bug fix, show the reported behavior before and after, or a test that fails without the fix. Say plainly what you did not test, and never claim a test or result you didn't run.
- **Tick a checklist box only for what you verified.** If an item doesn't apply, say why next to it.
- **Disclose AI assistance** in the template's AI section and name every model or tool used.
- **Sign review comments you write** from a person's account with `~ 🤖 Agent name (model)`.
- **When the rules bot comments,** fix every item it lists by editing the description or pushing a commit. Don't argue with it in comments.
- **Security issues** are never filed or fixed in public; report them privately via [`SECURITY.md`](SECURITY.md).

### Everything you write here is public

Commits, branch names, pull request descriptions, review comments, issues, release notes, and attachments are all public and indexed, and editing them leaves the old text in GitHub's edit history. Read [`docs/working-in-public.md`](docs/working-in-public.md) before you write any of them. In short:

- **No secrets, hosts, or paths from a real install:** no keys or tokens, hostnames, domains, IPs, SSH aliases, or `/home/<user>/` paths.
- **No identity of the install you work for:** no names of its agents, bots, workspaces, channels, organizations, users, customers, or teammates, and no quoted conversations. Use `acme` / `botley` / `example.com`.
- **Describe the failure and its conditions, not the incident.** Write "skill runs get 401 when the MCP config hardcodes the key," not which deployment broke or who noticed.
- **Keep rollout notes out:** which boxes you deployed to, process IDs, backup paths, and rollback steps go in your operator's private notes.
- **Reread before posting:** the title, description, commit messages, and every screenshot. Agents explaining a fix tend to retell the incident behind it.

## Testing rules

- **Keep the bar:** tests protect real behavior and security boundaries. Do not weaken assertions, mock away subprocess/jail integration coverage, or skip slow suites like `test/jail-escape.test.ts` to make runs look faster.
- **Iterate narrow, verify full:** run the relevant domain script (`npm run test:sessions`, `test:orchestrator`, `test:jobs`, `test:voice`, `test:gateway`) or single test file while iterating, then run the full suite (`npm test`, plus `npm run test:gateway` when gateway code changed) once before opening a PR.
- **No real sleeps or polling over 50ms:** use virtual clocks (`t.mock.timers`), explicit readiness markers, or injectable timeout/grace options (preserving production defaults) instead of wall-clock waits.
- **No orphaned children or open pipe FDs:** clean up child process trees on exit and redirect background helper stdio so test runners never block waiting for pipe EOF.
- **No live network, AutoMem, or ambient env leaks:** blank `AUTOMEM_API_KEY` / `AUTOMEM_ENDPOINT` and external provider keys before importing app modules (`config/app.ts` snapshots env at import time), and return non-retryable HTTP statuses (such as `400`) on stubbed fallback endpoints so SDK retry backoff never fires.
- **Keep SQLite tests fast without touching `lib/db.ts` pragmas:** use `new Database(":memory:")` (with `PRAGMA foreign_keys = ON`) for pure store tests, and wrap bulk seed inserts in `db.transaction(...)`.

## Shared markdown editing + file trees

The Rich/Code editing UX is ONE implementation: `components/markdown-editor.tsx`
(`useStoredEditVariant` + `EditVariantToggle` + `MarkdownEditorBody`). It backs the
artifact pane, the context-file editor, and the workspace file/manifest editors.
Persistence keys stay per-surface (`agents-context-edit-mode`,
`agents-artifact-edit-variant`, `agents-workspace-edit-variant`) so defaults can differ.
Change editing UX there — do not fork a per-pane copy.

Likewise all file browsing goes through `components/file-tree.tsx` (`FileTree`,
`FilePathBreadcrumbs`) — the artifact pane and workspace pane are adapters over it.

## New features ship behind a flag

Anything beta or experimental (new views, scheduled jobs, agent tools, chat
behavior) gets a feature flag and defaults off, so it can merge to `dev`/`main`
without changing installs that don't opt in. Declare it, gate it on the server
*and* in the UI, and give sub-features a `parent`. How: `docs/features.md`.

## Custom server + native modules (workspaces/terminal)

The app no longer runs under plain `next start`. `server.mjs` wraps Next's
request handler and adds only the `/api/pty` WebSocket terminal (node-pty).
Workspace pruning runs through the in-app scheduler in `lib/scheduler/`.
Production systemd units should use
`/usr/bin/node server.mjs` (with `PORT` set for the install).

**Native modules (`better-sqlite3`, `node-pty`) must match system Node v22.**
The service runs on `/usr/bin/node`; interactive shells default to nvm Node 24.
Always install/rebuild with the system toolchain:

```bash
/usr/bin/npm install        # never bare `npm install` from an nvm shell
/usr/bin/npm run build
```

If the service logs `Module did not self-register` or a NODE_MODULE_VERSION
mismatch, someone ran nvm npm in this repo — rerun `/usr/bin/npm rebuild
better-sqlite3 node-pty` and restart the service.

## This repo is open source — no deployment-specific code or config

Stranger Agents is used by other orgs. Nothing about any one deployment (model
rosters, org names, workspace/channel names, real conversation content, host
paths) belongs in tracked files. The split:

- **Tracked here:** generic code, `config/*.example.json` templates, synthetic
  test data (use neutral names like `acme` / `botley` / `example.com` — never a
  real org, product, person, or Slack channel).
- **Untracked per-install config:** the real `config/models.json`,
  `config/branding.json`, `config/plugins.json`, `.env*`, and gateway
  `deployment.local.yaml` — all gitignored on purpose. Model/tier/classifier
  choices are per-deployment config, not repo defaults.
- **External plugin/config repos:** org-specific tools, prompts, deployment
  dirs, and operational scripts (benchmark/replay harnesses run against real
  traffic, their fixtures, analysis output) live in the operator's own repo
  (e.g. an external plugin symlinked into `plugins/`, or a config dir pointed
  at via `STRANGER_AGENTS_GATEWAY_CONFIG_DIR`).

When changing model-selection behavior specifically: new capabilities go in
code with generic defaults; which models a deployment actually uses goes in
that deployment's untracked `config/models.json` (see `models.example.json`).
Never commit a real fixture of Slack/Discord/support traffic — synthetic
fixtures only. The same goes for what you write *about* the code (commits,
pull requests, issues, release notes): see
[`docs/working-in-public.md`](docs/working-in-public.md).
