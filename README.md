# Stranger Agents

A local-first AI chat workspace with a first-class artifact/document panel.
Talks directly to Anthropic, OpenAI, Google, and any OpenAI-compatible
provider (OpenRouter, GLM, etc.). Optional personality, plugins, skills, and
AutoMem semantic memory turn it into a full agent you can host yourself.

> **New here?** See [docs/getting-started.md](docs/getting-started.md) for a
> full server setup, or keep reading for the local-dev quickstart.

Release notes live in [CHANGELOG.md](CHANGELOG.md).

## Local Dev

```bash
npm install
npm run dev
```

Stranger Agents runs on `http://localhost:3017` by default.

## Configuration

### Environment Variables (`.env.local`)

```bash
# --- LLM providers (configure at least one) ---
ANTHROPIC_API_KEY=            # Claude models, direct (benefits from prompt caching)
OPENAI_API_KEY=               # GPT models, direct
GOOGLE_AI_API_KEY=            # Gemini models, direct
OPENAI_COMPATIBLE_BASE_URL=   # OpenRouter / GLM / any OpenAI-compatible endpoint
OPENAI_COMPATIBLE_API_KEY=    # paired with the base URL above

# --- App settings ---
STRANGER_AGENTS_URL=http://localhost:3017
STRANGER_AGENTS_JWT_SECRET=<run: openssl rand -hex 32>   # required; production refuses the dev fallback
DATA_DIR=.data                                 # SQLite DB + uploads (use a persistent path)

# --- Admin ---
STRANGER_AGENTS_ADMIN_EMAILS=you@example.com,admin@example.com  # comma-separated admin emails

# --- Optional: semantic memory ---
AUTOMEM_ENDPOINT=http://127.0.0.1:8001  # see docs/memory.md
AUTOMEM_API_KEY=

# --- Optional: feeds video watching (see docs/feeds-setup.md) ---
# Experimental: needs the feeds.video_watch feature flag on, plus
# GOOGLE_AI_API_KEY (or GEMINI_API_KEY) for Gemini video understanding.
STRANGER_AGENTS_VIDEO_MODEL=gemini-3.8-flash
STRANGER_AGENTS_VIDEO_MODEL_FALLBACK=gemini-3.6-flash
STRANGER_AGENTS_VIDEO_AGENTIC_MIN_SECONDS=600

# --- Optional: Voice Mode Dictate TTS (feature chat.voice) ---
# Defaults to Gemini TTS (gemini-3.8-flash-lite-tts, voice Aoede) using GEMINI_API_KEY
# or GOOGLE_AI_API_KEY. Override VOICE_TTS_BASE_URL + VOICE_TTS_API_KEY for xAI /v1/tts
# (https://api.x.ai) or any custom OpenAI-compatible /v1/audio/speech host (e.g. Kokoro).
# GEMINI_API_KEY=
# VOICE_TTS_MODEL=gemini-3.8-flash-lite-tts
# VOICE_TTS_VOICE=Aoede
# VOICE_TTS_BASE_URL=https://generativelanguage.googleapis.com
# VOICE_TTS_API_KEY=
# VOICE_PRESETS_PATH=             # optional override for config/voice-presets.json (see docs/voice-mode.md)
```

Only one provider key is strictly required to start chatting. See
[docs/models.md](docs/models.md) for the full provider list and how to
customize the model dropdown.

### Branding (`config/branding.json`, optional)

Stranger Agents ships with built-in branding defaults. To override them for a specific
instance, create `config/branding.json`:

```bash
cp config/branding.example.json config/branding.json
```

Then customize the app name, assistant identity, and UI copy:

```json
{
  "appName": "Atlas",
  "assistantName": "Atlas",
  "assistantLabel": "ATLAS",
  "inputPlaceholder": "Ask Atlas something. Enter sends, Shift+Enter for new line.",
  "welcomeHeading": "Ready to chat.",
  "welcomeSubheading": "Pick a model and start a conversation."
}
```

If `config/branding.json` is missing, Stranger Agents falls back to the defaults in
`config/branding.ts`, so builds and deploys still work.

### Auth

Local dev uses email-based auth — enter your email on the login screen and
you're in. Production deployments can use magic-link or Google OAuth
(see `AUTH_MODE` in `config/app.ts`).

### Admin Roles

Set `STRANGER_AGENTS_ADMIN_EMAILS` to a comma-separated list of admin email addresses.
When a user in this list logs in, their account is automatically promoted to
the `admin` role with access to:

- **Admin Mode** toggle in Settings (agents, workspaces, dashboard, usage, debug)
- **File and shell tool groups** (not available to regular users)
- **Debug prompt endpoint** (`/api/debug/prompt`)
- **Plugin management**

**Important:** Role changes only take effect on login. If you add or remove
an email from `STRANGER_AGENTS_ADMIN_EMAILS`, that user must log out and back in for
the change to apply (the role is stored in the JWT session token).

**Force logout all users:** Rotate the `STRANGER_AGENTS_JWT_SECRET` value and restart.
This invalidates all existing session tokens, forcing everyone to re-authenticate.

## Documentation

Full docs live in [`docs/`](docs/):

| Doc | What it covers |
|-----|----------------|
| [getting-started.md](docs/getting-started.md) | Self-hosting on Ubuntu: prerequisites, install, build, systemd, HTTPS, required vs. optional API keys |
| [models.md](docs/models.md) | Providers, API keys, the model dropdown, and auto model routing |
| [authentication.md](docs/authentication.md) | Login modes — email-only, magic link, Google OAuth |
| [personality.md](docs/personality.md) | Give the agent an identity via personality files |
| [memory.md](docs/memory.md) | AutoMem semantic memory backend (shared across surfaces) |
| [sessions.md](docs/sessions.md) | Harness sessions (Claude Code, Codex, Antigravity, pi, shell) via `herdr` |
| [chat-platforms.md](docs/chat-platforms.md) | Slack / Discord via a companion gateway, and Claude Code / Codex via shared memory |
| [plugins.md](docs/plugins.md) | Plugin architecture and official plugins |
| [github-plugin.md](docs/github-plugin.md) | Read-only GitHub browsing tools |
| [feeds-setup.md](docs/feeds-setup.md) / [cron.md](docs/cron.md) | Per-agent RSS feeds and the research cron |
| [file-inbox.md](docs/file-inbox.md) | Admin-only local file inbox for external processing |
| [deployment.md](docs/deployment.md) | Production deployment notes for the custom server |
| [api-and-cli.md](docs/api-and-cli.md) | Management REST API and `agents-cli` |

## Architecture

- **Framework**: Next.js 16, React 19, Tailwind CSS 4
- **AI SDK**: Vercel AI SDK v6 (`streamText`, `@ai-sdk/openai-compatible`)
- **Database**: SQLite via better-sqlite3
- **Auth**: JWT sessions (30 days), name-based login for local dev
- **Providers**: Stranger Agents calls each configured provider directly (Anthropic, OpenAI, Google, or any OpenAI-compatible endpoint). It owns its own system prompt, tools, skills, and memory — no separate backend required by default.

### Provider Routing (optional)

When `AUTOHUB_BASE_URL` is set:
- Models are fetched from the hub's `/v1/models` endpoint
- All chat requests proxy through the hub's `/v1/chat/completions`
- The hub handles system prompts, tools, memory, and agent personality
- Stranger Agents acts as a thin streaming chat client
