# Changelog

All notable changes to Stranger Agents are documented in this file.

## [0.3.2] - 2027-01-01

### Security
- Slack DM routing now unconditionally verifies bot or delegated user-identity membership on all `message.im` / `D...` DM events and reactions, failing closed when membership cannot be confirmed — even when zero `user_identities` are configured or all identity tokens failed at startup. Adds throttled error-code logging, a 60-second fail-closed backoff for persistent auth/scope errors, and concurrent in-flight check coalescing. (#81, reported by Mirco Babini)

## [0.3.1] - 2026-12-30

### Fixed
- Skill runs no longer get 401s from AutoMem when the worker's Claude config hardcodes the gateway's AutoMem key in its memory MCP server. The scoped proxy now accepts that key and still applies the deployment's memory scope, and logs a warning to remove the literal key. (#70)

## [0.3.0] - 2026-12-30

### Added
- Agents can open workspace files and switch the third-column view in your browser, from CLI sessions, plain chat, and Live Voice. (#42)
- Ambient / Gaming-safe Voice Mode: hands-free wake-word standby that ignores background chatter, saves Realtime quota, and never records audio to disk. (#43)
- Voice Debug panel in the third column with live audio meters, turn-gate decisions, latencies, and a redacted diagnostics export, plus a `⋯` overflow menu on the panel bar. (#44)
- Workspace file paths in chat are clickable: they open in the Files panel and have an inline Download button. (#34)
- Agents can bring up the shared browser in the third column (`show_view: "browser"`). (#45)

### Changed
- Live Voice hands your exact spoken words to the main agent, speaks more clearly, adds voice output settings and accessibility improvements, and interrupts faster in Ambient mode. (#50)
- In Ambient Dictate, saying the wake word while the agent is thinking or speaking now sends a steer, and the dock shows what is actually happening mid-turn. (#56)
- When an agent dismisses an unfiled-ask nudge (a `decision-none` fence), the dismissal no longer appears in chat or Voice Mode. Adds one column to the database automatically on start. (#55)
- UI cohesion pass: header layout fixed at common laptop widths, higher text contrast across color schemes (WCAG AA), better mobile ergonomics, and Escape now stops speech. (#49)

### Fixed
- New chats no longer flash "You can't view this session's transcript" while the session is starting. (#54)
- Wake-word recognition is more reliable in standby, and the Voice Debug panel no longer overlaps or clips. (#45)
- Background noise no longer keeps a Live Voice call open past its idle timeout. (#43)

### Security
- A chat turn only loads attachments that belong to that chat. (#46)
- Gateway file uploads are limited to allowed locations on every platform and read safely. (#47)
- Gateway skill runs get memory access scoped to their deployment instead of the gateway's full memory key. New option `memory.skill_scope` (`proxy` by default). (#48)

## [0.2.0] - 2026-12-28

First public release on a clean single-commit history.

### Added
- **Harness sessions & Orchestrator:** Run interactive Claude Code, Codex, Antigravity (`agy`), pi, and shell sessions from the web UI via `herdr`, including remote herdr hosts (`herdr-host-agent`), an Orchestrator workspace with managed workers, structured 1-3-1 decision cards, a durable SQLite task ledger, and explicit model/effort pinning.
- **Voice mode & screen recording:** Composer voice mode (push-to-talk and live realtime speech-to-speech with barge-in and strict noise gating), plus built-in quick/HQ screen recordings with mic picker and level meter.
- **Shared browser & Apps Hub:** Workspace-embedded shared Chromium browser view (`browser` feature) and an Apps Hub (`config/apps.json`) for launching origin-isolated local or remote companion apps from the rail.
- **Bundled plugins & workspace connections:** Added `wordpress`, `google` (Docs + Drive), `youtube`, `kit` (draft-safe Kit.com v4 API proxy), `grok`, `perplexity`, `firecrawl`, `spotify`, and `video` plugins, plus encrypted per-user (`settings:userSecrets`) and shared admin (`settings:sharedSecrets`) loopback connection proxies for sessions.
- **Feeds, video watching & digest posts:** Read-only team access for Feeds, experimental Gemini video watching for YouTube feed items, scheduled markdown/MDX digest posts with a coverage ledger, and configurable per-depth reading models and effort levels.
- **Companion gateway:** Added Ember chat and embeddable Webchat platform adapters, pluggable post-draft `review_passes`, authenticated `tools.url_guards`, Slack hex-swatch ID protection, Discord turn eyes reactions, peer-bot handoffs, and fixed content-free interim hold-on notes during verification regens.
- **UI, branding & PWA:** Custom branding color schemes (`config/branding.json`), workspace file browser with image previews and downloads, inbox double-click pinning, viewer-driven session polling, and PWA navigation / app-update prompts.

### Changed
- Standardized naming on Stranger Agents across UI, docs, and storage keys.
- Improved session watcher efficiency, `herdr` process spawning, and context compaction reliability.

## [0.1.0] - 2026-10-24

### Added
- Initial release of Stranger Agents: local-first AI chat workspace with first-class artifact/document panel, direct Anthropic/OpenAI/Google/OpenAI-compatible providers, auto model routing, SQLite persistence, plugin architecture, skills, AutoMem semantic memory integration, background jobs, Feeds reader, and companion Slack/Discord gateway.
