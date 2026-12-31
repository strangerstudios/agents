# Stranger Agents Documentation

Start here.

## Setup

- **[getting-started.md](./getting-started.md)** — self-host on Ubuntu: install, build, systemd, HTTPS, and which API keys are required vs. optional.
- **[models.md](./models.md)** — LLM providers, API keys, the model dropdown, and auto model routing.
- **[authentication.md](./authentication.md)** — login modes: email-only, magic link, Google OAuth.
- **[deployment.md](./deployment.md)** — production deployment notes for the custom server.

## Make it your agent

- **[personality.md](./personality.md)** — give the agent an identity via personality files.
- **[memory.md](./memory.md)** — AutoMem semantic memory, shared across every surface.
- **[plugins.md](./plugins.md)** — plugin architecture and official plugins.
- **[features.md](./features.md)** — feature flags for beta and experimental features.
- **[github-plugin.md](./github-plugin.md)** — read-only GitHub browsing tools.
- **[file-inbox.md](./file-inbox.md)** — admin-only local file inbox for external processing.

## More surfaces

- **[sessions.md](./sessions.md)** — harness sessions (Claude Code, Codex, Antigravity, pi, shell) via `herdr`, personal/shared connections, and reasoning effort controls.
- **[orchestrator.md](./orchestrator.md)** — orchestrator chat, managed workers, structured 1-3-1 decision cards, and the durable task ledger.
- **[browser.md](./browser.md)** — shared server-side Chromium browser view in the workspace panel driven by both user and agent.
- **[apps.md](./apps.md)** — Apps Hub (`config/apps.json`) for launching standalone local or remote web apps from the left rail with origin isolation.
- **[voice-mode.md](./voice-mode.md)** — inline Voice Mode (Dictate & Live) and declarative custom DSP voice presets (`config/voice-presets.json`).
- **[chat-platforms.md](./chat-platforms.md)** — Slack / Discord / Ember / Webchat (via the companion gateway), Claude Code / Codex (shared memory), and the gateway **claims verification pass** (cheap outside reviewer + interim hold-on notes + `language:` policy).
- **[published-artifacts.md](./published-artifacts.md)** — how published bundles are served, who can open public vs. private ones, and the trust boundary that applies to artifact HTML.

## Feeds & automation

- **[feeds-setup.md](./feeds-setup.md)** — per-agent RSS/Atom subscriptions and the research loop.
- **[cron.md](./cron.md)** — production cron recipe for the feeds runner.
- **[jobs.md](./jobs.md)** — background job queue: job types, the `agents-worker` daemon and its jail, chat job cards.
- **[digest-posts.md](./digest-posts.md)** — per-agent markdown posts (weekly roundups, daily reading notes) written from reading history, with a ledger so items are never covered twice.

## Programmatic access

- **[api-and-cli.md](./api-and-cli.md)** — management REST API and the `agents-cli` tool.
- **[herdr-remote.md](./herdr-remote.md)** — run a workspace's sessions on a herdr server on another machine, through the `herdr-host-agent`.
- **[inbox-api.md](./inbox-api.md)** — the inbox list, stream, and marks for external clients, with `inbox:*` scoped keys.
- **[provider-quotas.md](./provider-quotas.md)** — Claude quota cache, account isolation, stale meters, and rate-limit refresh behavior.
- **[notifications.md](./notifications.md)** — the app icon badge (what it counts, where it shows) and notifications.
- **[tool-call-evals.md](./tool-call-evals.md)** — the tool-call eval harness (working note).

## Contributing

- **[working-in-public.md](./working-in-public.md)** — this repository is public: what to keep out of commits, pull requests, issues, and attachments, and how to describe a bug from your own install.
