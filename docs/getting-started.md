---
title: Getting Started (Self-Hosting)
summary: Stand up Stranger Agents on your own Ubuntu server — install, build, run, and the API keys you actually need
read_when:
  - Deploying Stranger Agents to a server for the first time
  - Figuring out which API keys are required vs. optional
  - Setting up the systemd service and HTTPS
---

# Getting Started (Self-Hosting)

This walks a fresh Ubuntu server (22.04 / 24.04 LTS) to a running Stranger Agents you
can log into. Stranger Agents is the web chat workspace — it talks to LLM providers
directly and owns its own prompt, tools, and memory. There is no separate
backend service to run.

Want Slack/Discord too, or to share memory with Claude Code / Codex? Those are
covered once Stranger Agents is up — see [chat-platforms.md](./chat-platforms.md) and
[memory.md](./memory.md).

## Which API keys do I actually need?

### Required — pick at least one LLM provider

You need **one** provider key to start chatting. Configure more to get more
models in the dropdown.

| Key | Models | Get it from |
|-----|--------|-------------|
| `ANTHROPIC_API_KEY` | Claude (direct, prompt caching) | console.anthropic.com |
| `OPENAI_COMPATIBLE_API_KEY` (+ `OPENAI_COMPATIBLE_BASE_URL`) | One key → many models via OpenRouter (GPT, GLM, Gemini, Claude, …) | openrouter.ai |
| `OPENAI_API_KEY` | GPT (direct) | platform.openai.com |
| `GOOGLE_AI_API_KEY` | Gemini (direct) | aistudio.google.com |

> An **OpenRouter** key is the lowest-friction single key — it covers the
> default model list (GPT-5.4, GLM-5.1, Gemini) through one endpoint. See
> [models.md](./models.md).

### Self-generated secret (not a signup)

| Value | Why |
|-------|-----|
| `STRANGER_AGENTS_JWT_SECRET` | Signs login sessions. **Generate a real one in production:** `openssl rand -hex 32`. Rotating it logs everyone out. |

### Optional — only if you want the feature

| Key / setting | Unlocks |
|---------------|---------|
| `AUTOMEM_ENDPOINT` + `AUTOMEM_API_KEY` | Persistent semantic memory — see [memory.md](./memory.md) |
| `AWS_SES_*` **or** `RESEND_API_KEY` | Magic-link login email — see [authentication.md](./authentication.md) |
| `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` | Google OAuth login |
| `GITHUB_TOKEN` | GitHub browsing tools — see [github-plugin.md](./github-plugin.md) |
| `FIRECRAWL_API_KEY` | Web-scraping plugin |
| `STRANGER_AGENTS_VAPID_PUBLIC_KEY` + `STRANGER_AGENTS_VAPID_PRIVATE_KEY` + `STRANGER_AGENTS_VAPID_SUBJECT` | Notifications with the app closed (Web Push, feature `notifications.push`) — see [notifications.md](./notifications.md) |
| `GEMINI_API_KEY` (or `GOOGLE_AI_API_KEY`; override with `VOICE_TTS_BASE_URL` + `VOICE_TTS_API_KEY`) | Voice Mode Dictate TTS (`gemini-3.8-flash-lite-tts` default, or xAI `/v1/tts` / custom OpenAI-compatible `/v1/audio/speech` host; feature `chat.voice`) |

If you use the default `email-only` auth behind a VPN or Cloudflare Access, you
need **zero** auth-related keys.

## 1. Server prerequisites

```bash
sudo apt update && sudo apt install -y build-essential python3 git curl ffmpeg

# Node 22 (pinned in .nvmrc). nvm is one option:
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
. ~/.nvm/nvm.sh
nvm install 22 && nvm alias default 22
```

`better-sqlite3` is a native module compiled per Node major version. Stay on
one Node major. If a deploy ever logs *"compiled against a different Node.js
version,"* run `npm run rebuild:native` in the repo.

## 2. Clone and install

```bash
git clone https://github.com/strangerstudios/agents.git
cd agents
npm install            # installs deps + compiles better-sqlite3
```

## 3. Configure

Create `.env.local` in the repo root:

```bash
# --- at least one provider ---
OPENAI_COMPATIBLE_BASE_URL=https://openrouter.ai/api/v1
OPENAI_COMPATIBLE_API_KEY=sk-or-v1-...
# ANTHROPIC_API_KEY=sk-ant-...

# --- app ---
STRANGER_AGENTS_URL=https://chat.yourdomain.com    # use your real https URL in prod
STRANGER_AGENTS_JWT_SECRET=<openssl rand -hex 32>
DATA_DIR=/home/youruser/agents/.data   # persistent path for SQLite + uploads
STRANGER_AGENTS_ADMIN_EMAILS=you@yourdomain.com

# --- auth (default is email-only) ---
AUTH_MODE=email-only

# --- optional: shared memory ---
# AUTOMEM_ENDPOINT=http://127.0.0.1:8001
# AUTOMEM_API_KEY=...
```

Optional touches:
- **Personality** — drop `.md` files in `content/personality/` to give the agent an identity ([personality.md](./personality.md)).
- **Branding** — `cp config/branding.example.json config/branding.json` and edit names/copy.
- **Model list** — `cp config/models.example.json config/models.json` to control the dropdown.

## 4. Build and run

```bash
npm run build
npm start              # next start --port 3017
```

Visit `http://localhost:3017`. Log in with an email listed in
`STRANGER_AGENTS_ADMIN_EMAILS` to get the admin role (admin tools, agent and workspace management,
the debug prompt endpoint).

## 5. Run it as a service

```ini
# /etc/systemd/system/stranger-agents.service
[Unit]
Description=Stranger Agents
After=network.target

[Service]
Type=simple
User=youruser
WorkingDirectory=/home/youruser/agents
ExecStart=/usr/bin/npm start
Restart=on-failure
RestartSec=10
Environment=NODE_ENV=production
EnvironmentFile=/home/youruser/agents/.env.local
StandardOutput=journal
StandardError=journal
SyslogIdentifier=stranger-agents

[Install]
WantedBy=multi-user.target
```

> `ExecStart` must run Node 22. If Node lives under nvm, use its absolute path
> (e.g. `/home/youruser/.nvm/versions/node/v22.x/bin/npm`) rather than relying
> on the login shell's PATH.

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now stranger-agents
journalctl -u stranger-agents -f
```

## 6. HTTPS

Front the app with nginx (or Caddy) + Let's Encrypt, reverse-proxying to
`127.0.0.1:3017`. **Set `STRANGER_AGENTS_URL` to the `https://` URL** so session
cookies are marked `Secure`. With Google OAuth, also add
`https://your-domain.com/api/auth/callback` as an authorized redirect URI.

## 7. Add more users

There's no admin UI for users yet — manage via SQL against `DATA_DIR/agents.db`
(see [authentication.md § User Management](./authentication.md#user-management)).
Google OAuth auto-provisions users on first sign-in.

## Verify

```bash
curl -I http://localhost:3017          # app responding?
journalctl -u stranger-agents -n 50 --no-pager
```

Log in, pick a model, send a message. If it streams a reply, you're live.

## Next steps

- [memory.md](./memory.md) — add persistent memory with AutoMem
- [chat-platforms.md](./chat-platforms.md) — Slack / Discord and CLI agents
- [personality.md](./personality.md) — make the agent *yours*
- [plugins.md](./plugins.md) — extend it with tools
