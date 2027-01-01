# Contribute to Stranger Agents

Stranger Agents is an open-source, self-hosted AI chat workspace, and we welcome contributions from the people who run and extend it. This file holds the rules every pull request follows, whether a person or an AI agent wrote it. A bot checks each pull request against them and comments with anything missing. Pull requests from outside the Stranger Studios team that still don't follow the rules 7 days later are closed.

## Contents

- [Who can open a pull request](#who-can-open-a-pull-request)
- [Report the issue or discuss first](#report-the-issue-or-discuss-first)
- [Development setup and tests](#development-setup-and-tests)
- [Make the change](#make-the-change)
- [Commit messages say why, not what](#commit-messages-say-why-not-what)
- [Pull requests follow the template, top to bottom](#pull-requests-follow-the-template-top-to-bottom)
- [Changelog entries follow the house format](#changelog-entries-follow-the-house-format)
- [AI-assisted contributions](#ai-assisted-contributions)
- [Everything you write here is public](#everything-you-write-here-is-public)
- [The rules bot comments, then closes outside pull requests after 7 days](#the-rules-bot-comments-then-closes-outside-pull-requests-after-7-days)
- [What we don't accept](#what-we-dont-accept)
- [Security](#security)

## Who can open a pull request

Open a pull request only when at least one of these is true:

* You run Stranger Agents and ran into the problem the change fixes.
* You maintain a plugin, gateway adapter, provider, or tool that integrates with Stranger Agents, and the change concerns that integration.
* A Stranger Studios team member approved that specific change before you opened the pull request. Link the approval.

If none applies, comment on the issue or start a discussion and ask first. Stranger Studios team members can open pull requests for any change.

## Report the issue or discuss first

* **Do not report potential security vulnerabilities here.** Use the private disclosure process in [`SECURITY.md`](SECURITY.md).
* Outside pull requests need a linked issue or discussion. Search [Issues](https://github.com/strangerstudios/agents/issues) first, and open one if none exists.
  * Clearly describe the problem with steps to reproduce it.
  * Include your environment (Node version, OS, and commit SHA or release tag).
* For larger features or architectural changes, discuss the approach in an issue before writing code.
* Check that no other open [pull request](https://github.com/strangerstudios/agents/pulls) already covers the same issue.

## Development setup and tests

Stranger Agents is built with Next.js 16, React 19, TypeScript, and Node v22 (see `.nvmrc`).

```bash
npm install
npm run dev
```

Native modules (`better-sqlite3`, `node-pty`) must match the Node runtime that executes the app. On machines that run system Node v22 alongside nvm, use the system toolchain:

```bash
/usr/bin/npm install
/usr/bin/npm test
```

Run checks before opening a pull request:

```bash
npx tsc --noEmit
npm run lint
npm test
```

* Root tests (`npm test`, or `/usr/bin/npm test` on nvm hosts) run `test/*.test.ts` and `test/*.test.mjs` with Node's built-in test runner.
* Companion gateway tests (`plugins/gateway`): `npm --prefix plugins/gateway test`
* Video plugin Python tests: `python3 -m unittest discover -s plugins/video/tests` (see [`docs/jobs.md`](docs/jobs.md))
* Pull request rules script tests: `node --test .github/scripts/pr-rules.test.js`

## Make the change

* Fork the repository on GitHub (or branch directly if you have write access).
* Branch from `dev` and pull in upstream changes first:
  * `git remote add upstream https://github.com/strangerstudios/agents.git`
  * `git checkout dev`
  * `git pull upstream dev`
  * `git push`
* Create a new branch for each separate bug fix or feature so each pull request covers one issue or behavior only: `git checkout -b fix/short-description`.
* **Feature flags:** New beta or experimental behavior (new views, scheduled jobs, agent tools, chat behavior) ships behind a feature flag that defaults off, gated on both the server and the UI. See [`docs/features.md`](docs/features.md).
* **Open-source boundary:** Do not commit secrets, local `.env*` files, internal hostnames, private deployment runbooks, real org/workspace/channel names, or real conversation fixtures. Use neutral synthetic names (`acme`, `botley`, `example.com`) in examples and tests.
* **Compatibility:** Preserve SQLite compatibility migrations unless the pull request explicitly removes the old data path.
* Turn off any automatic formatter on untouched files. Unrelated style changes make a pull request harder to review.
* Push the changes to your fork and open the pull request against `dev`. Maintainers merge `dev` into `main` for releases.

## Commit messages say why, not what

The diff already shows what changed. A commit message carries what the diff cannot: the bug, the constraint, or the decision behind the change.

| Good | Bad |
|---|---|
| Keep file tree expanded after saving so edits don't reset scroll position | Update file-tree.tsx |
| Cap gateway retries at 3 so a stalled webhook cannot block the queue | Add retry limit |

* **Subject:** the reason in one line, under about 72 characters.
* **Body (optional):** the evidence, the alternative you rejected and why, and anything a future reader needs to avoid undoing the change.
* **Issue references:** use `Refs #123` in commits. Closing keywords (`Fixes`, `Closes`, `Resolves`) in commit messages close issues automatically when commits reach `main`, even inside a sentence like "doesn't fix #123". Put `Fixes #123` in the pull request description instead.

## Pull requests follow the template, top to bottom

Opening a pull request on GitHub loads [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md). `gh pr create` and the GitHub API do not, so copy the template into the body yourself (`--body-file`). Fill in every section, in this order, and keep the headings:

1. **Summary:** one sentence on what the pull request does, above the first heading.
2. **Changelog entry:** one line in the [house format](#changelog-entries-follow-the-house-format).
3. **Commit message:** the message to use when the pull request is merged, written as described [above](#commit-messages-say-why-not-what).
4. **Why:** the bug, constraint, or decision behind the change, plus `Fixes #123` (required for outside pull requests; link an issue when one exists for team pull requests).
5. **How to test:** numbered steps a reviewer can follow locally.
6. **Testing done:** what you ran (`tsc`, `lint`, tests, manual QA) and what happened. For a bug fix, show the reported behavior before and after, or a test that fails without the fix. Say plainly what you did not test.
7. **Risk:** anything that could break for existing installs, such as a database migration, changed env var, changed API, or different default. Write `None known.` if none.
8. **AI assistance:** check the box and name every model or tool that generated code or text.
9. **Your connection to this change:** which of the [eligibility conditions](#who-can-open-a-pull-request) applies. Team members can leave it blank.
10. **Checklist:** tick only what you actually verified, and say why next to any item that doesn't apply.

Describe why the change is needed. Do not list the diff file by file; name a file only when the diff doesn't make its role obvious.

## Changelog entries follow the house format

The changelog entry is what self-hosters and users read in [`CHANGELOG.md`](CHANGELOG.md) when deciding whether an update matters to them. Write it for them, not for the reviewer. Each entry starts with one category and is a complete sentence (two sentences at most).

| Category | Use it when |
|---|---|
| `Security` | Fixing a vulnerability, access-control gap, or unsafe input/file handling |
| `Added` | New user-facing functionality |
| `Changed` | Changes in existing functionality or behavior |
| `Fixed` | Bug fixes |
| `Deprecated` | Functionality scheduled for removal |
| `Removed` | Removed functionality |

* Call out any new environment variable, feature flag, config option, or database migration.
* Wrap option names, env vars, and code symbols in backticks.
* If nothing in the pull request is user-facing (docs, tests, CI, internal refactor), write `None:` and the reason.

Example:

```
Fixed: New chats no longer flash "You can't view this session's transcript" while the session is starting.
```

## AI-assisted contributions

AI-assisted contributions are welcome and held to the same standard as any other.

* **A human is responsible for every pull request.** The person submitting reviews the complete diff, tests the change, and authorizes that specific pull request before an agent opens it.
* **Disclose it.** Check the box in the template's "AI assistance" section and name every model or tool that generated code or text.
* **No autonomous contribution agents.** Don't give an agent standing permission to pick issues and open pull requests, and don't ask one to scan the repository for things to fix.
* **Sign agent-written review comments.** A review or reply an agent wrote, posted from a person's account, ends with `~ 🤖 Agent name (model)`. Comments from an identifiable bot account don't need the signature.
* **Agents read [`AGENTS.md`](AGENTS.md)**, which lists repository conventions and these rules in short form. [`CLAUDE.md`](CLAUDE.md) loads it for Claude Code.

## Everything you write here is public

This repository is public, and that covers your commits, branch names, pull request descriptions, comments, issues, and attachments as well as the code. GitHub keeps the edit history of descriptions and comments, so editing something out doesn't remove it. Leave out secrets, real hostnames, IPs and paths, the names of the agents, workspaces, organizations and people from your own install, and quoted conversations. Describe the failure and the conditions that cause it, not the incident. Details and examples: [`docs/working-in-public.md`](docs/working-in-public.md).

## The rules bot comments, then closes outside pull requests after 7 days

The [Pull request rules](.github/workflows/pr-rules.yml) workflow checks each pull request when it opens, when the description is edited, and when commits are pushed. Drafts are checked when they're marked ready for review. It looks for:

* every template section, in order, filled in
* a changelog entry that starts with a category (`Security`, `Added`, `Changed`, `Fixed`, `Deprecated`, `Removed`) or `None:`
* an issue or discussion linked in "Why" (required for outside pull requests)
* no closing keyword (`Fixes`, `Closes`, `Resolves`) in the proposed commit message or in any commit
* no commit subject that only names a file (`Update route.ts`)
* a model/tool named whenever the AI assistance box is ticked
* a ticked eligibility box (for outside pull requests) and a ticked "I have read CONTRIBUTING.md" box
* a base branch of `dev` (for outside pull requests)

When something is missing, it posts one comment listing what to fix, adds the `needs: pr rules` label, and fails the check. Fix the description or push a commit and it checks again, updating the same comment.

**Pull requests from outside the team** that still fail 7 days after the last update are re-checked and, if still failing, closed with a comment. Fix the items and reopen it, or open a new pull request.

**Pull requests from the Stranger Studios team** (members of the `strangerstudios` organization or collaborators with write access to this repository) get the same comment and label for missing required items, are exempt from the outside-only checks (eligibility box, required issue link, and `dev`-only base branch), and are never closed by the bot. **Bot authors** (such as Dependabot) are skipped by the rules bot.

The bot checks form, not substance. A maintainer still reviews whether the change is right, and can close a pull request that passes the check but doesn't meet these rules.

## What we don't accept

* Pull requests from people with no [connection to the change](#who-can-open-a-pull-request).
* Drive-by refactors, bulk lint or formatting cleanups, and "while I'm here" edits in unrelated code.
* Speculative changes that don't fix a reported problem or discussed need.
* Pull requests opened by an agent working on its own.
* Pull requests containing secrets, private deployment config, or real user/org fixtures.
* Pull requests that come with an offer of paid work. Pull requests are contributions, not sales pitches.

## Security

Please do not open public issues or pull requests for vulnerabilities. Use the process in [`SECURITY.md`](SECURITY.md).
