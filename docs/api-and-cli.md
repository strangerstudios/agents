---
title: Management API & CLI
summary: Programmatic access to Stranger Agents — manage chats, artifacts, skills, config
read_when:
  - Setting up API access for external tools
  - Using the agents-cli command line tool
  - Building integrations with Stranger Agents
  - Managing Stranger Agents from Claude Code or other agents
---

# Management API & CLI

Stranger Agents exposes a REST API for managing chats, artifacts, skills, voices, config, and users. A companion CLI tool (`agents-cli`) wraps this API for terminal use.

Use cases:
- **Claude Code** — give it a Stranger Agents URL + API key so it can read/update artifacts, manage skills
- **Automation** — script chat creation, artifact updates, config changes
- **Admin** — manage users, API keys, settings without touching SQLite

## Authentication

### Cookie Session (Web UI)

The `fg-session` JWT cookie set by the browser. No setup needed for web UI users.

### API Key (CLI & External Tools)

For programmatic access. Keys use `Bearer` auth and start with `fg_`.

**Create a key via browser console** (while logged into Stranger Agents):
```js
fetch('/api/auth/api-keys', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ name: 'My CLI key' })
}).then(r => r.json()).then(d => console.log(d.key))
```

**Create a key via SQLite** (bootstrap on fresh instance):
```bash
KEY="fg_$(openssl rand -hex 32)"
HASH=$(echo -n "$KEY" | sha256sum | cut -d' ' -f1)
PREFIX=$(echo "$KEY" | cut -c1-10)

sqlite3 .data/agents.db "INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix, scopes, created_at) \
  VALUES ('$(openssl rand -hex 4)', 1, 'Bootstrap', '$HASH', '$PREFIX', '[]', datetime('now'))"

echo "Key: $KEY"
```

**Use the key:**
```bash
curl http://localhost:3017/api/threads \
  -H "Authorization: Bearer fg_abc123..."

# Or set env vars
export STRANGER_AGENTS_URL=https://your-agents.example.com
export STRANGER_AGENTS_API_KEY=fg_abc123...
```

Keys inherit the creating user's role and permissions.

**Scoped keys.** Pass `scopes` when creating a key to limit it to a few routes: a key carrying a known scope (`jobs`, `jobs:worker`, `sessions:adopt`, `sessions:start`, `inbox:read`, `inbox:write`, `feeds:reading-list`, `artifacts:publish`, `browser:extension`, `browser:agent`) works only on routes that grant one of its scopes. `feeds:reading-list` grants `GET`/`POST /api/feeds/reading-list` (the key's user still needs `manage_feeds`), for a bot that queues reading for agents without full API access. `artifacts:publish` grants `GET`/`POST`/`PATCH`/`DELETE` `/api/published-artifacts*` and `PUT`/`DELETE` `/api/published-artifacts/<code>/files/*` for bundles owned by the key's user (`private` or `public`). `sessions:start` grants `POST /api/threads`, `POST /api/sessions`, `POST /api/sessions/<threadId>/prompt`, `GET /api/sessions/catalog`, and `GET /api/sessions/workspaces` for the key's user's own chats, so a companion app's server can start and prompt agent sessions (no shell harness; limits in [sessions.md](./sessions.md)). Its sessions bypass permission prompts by the workspace's default, so treat the key like shell access for its admin, and revoke it before downgrading to a version without the scope (an unrecognized scope leaves a key unrestricted). `jobs:worker`, `sessions:adopt`, and `sessions:start` need an admin. The inbox scopes are covered in [inbox-api.md](./inbox-api.md).

---

## CLI Tool

Standalone Node.js script, zero extra dependencies.

### Setup

```bash
export STRANGER_AGENTS_URL=http://localhost:3017
export STRANGER_AGENTS_API_KEY=fg_your_key_here

# Run directly
node bin/agents-cli.mjs help

# Or via npm script
npm run cli -- help
```

### Commands

```bash
# Threads
agents-cli threads list
agents-cli threads get <id>
agents-cli threads send <id> "Hello!"          # streams response
agents-cli threads send <id> "msg" --model claude-sonnet-4-6
agents-cli threads delete <id>

# Artifacts
agents-cli artifacts list <thread-id>
agents-cli artifacts get <thread-id> <path>     # raw content when piped
agents-cli artifacts update <thread-id> <path> --file content.md

# Published artifacts — bundles served at /artifacts/<code> (team members; non-admins mutate own bundles)
agents-cli published-artifacts publish --dir ./site --title "Demo"   # large files stream one by one
agents-cli published-artifacts update <code> --dir ./site
agents-cli published-artifacts put <code> ./talk.mp4 --path media/talk.mp4
agents-cli published-artifacts rm <code> media/old.mp4

# Skills
agents-cli skills list
agents-cli skills get <id>
agents-cli skills create <id> --file skill.md   # admin
agents-cli skills update <id> --file skill.md   # admin
agents-cli skills delete <id>                    # admin

# Voices
agents-cli voices list
agents-cli voices create <id> --file voice.md
agents-cli voices delete <id>

# Config (admin)
agents-cli config get
agents-cli config set --models models.json

# Settings
agents-cli settings get
agents-cli settings set --name "Name" --model claude-sonnet-4-6
agents-cli settings set --role admin --email user@x.com  # admin

# Users (admin)
agents-cli users list
agents-cli users create user@domain.com --name "Name"

# API Keys
agents-cli api-keys list
agents-cli api-keys create --name "My key"
agents-cli api-keys delete <id>

# Models
agents-cli models list

# Streaming Chat
agents-cli chat <thread-id> "message" --model auto
```

---

## API Reference

All endpoints accept JSON, return JSON. Auth via `Cookie` or `Authorization: Bearer`.

### Auth & API Keys

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/api/auth/api-keys` | User | List own keys (redacted) |
| POST | `/api/auth/api-keys` | User | Create key |
| DELETE | `/api/auth/api-keys?id=X` | User | Revoke key |

### Threads

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/api/threads` | User | List threads |
| POST | `/api/threads` | User | Create thread |
| GET | `/api/threads/:id` | Owner/Shared | Get thread + messages |
| PATCH | `/api/threads/:id` | Owner | Update thread |
| DELETE | `/api/threads/:id` | Owner | Delete thread |

### Messages

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/api/threads/:id/messages` | Owner/Shared | List messages |
| POST | `/api/threads/:id/messages` | Owner | Bulk upsert |

### Artifacts

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/api/threads/:id/artifacts` | Owner/Shared | List artifacts |
| POST | `/api/threads/:id/artifacts` | Owner | Upsert artifact |
| GET | `/api/threads/:id/artifacts/:aid` | Owner/Shared | Get artifact |
| PATCH | `/api/threads/:id/artifacts/:aid` | Owner | Update content |

### Published Artifacts

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/api/published-artifacts` | Any | List bundles |
| POST | `/api/published-artifacts` | Team member | Create a bundle (multipart `file:<path>` entries, or JSON from own thread). One request, up to `PUBLISHED_ARTIFACT_MAX_BYTES` (20 MB) |
| GET | `/api/published-artifacts/:code` | None (private: signed in) | Metadata; `?files=1` adds the file list |
| PATCH | `/api/published-artifacts/:code` | Owner/Admin | Replace the bundle (multipart), swap text files (JSON `paths`), republish, or edit metadata |
| PUT | `/api/published-artifacts/:code/files/:path` | Owner/Admin | Stream the raw body into one file. Caps: `PUBLISHED_MEDIA_MAX_FILE_BYTES` (95 MB) per file, `PUBLISHED_MEDIA_MAX_BYTES` (250 MB) per bundle |
| DELETE | `/api/published-artifacts/:code/files/:path` | Owner/Admin | Remove one file (not the root) |
| DELETE | `/api/published-artifacts/:code` | Owner/Admin | Delete the bundle |

A proxy in front of the app may cap one request (Cloudflare: about 100 MB), hence the 95 MB per-file default. Details: [published artifacts](published-artifacts.md#large-files).

### Chat

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| POST | `/api/chat` | User | Stream chat (SSE) |

### Skills

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/api/skills` | Any | List skills |
| GET | `/api/skills?id=X` | Any | Get skill + content |
| POST | `/api/skills` | Admin | Create skill |
| PATCH | `/api/skills?id=X` | Admin | Update skill |
| DELETE | `/api/skills?id=X` | Admin | Delete skill |

### Voices

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/api/plugins/voices` | Any | List voices |
| POST | `/api/plugins/voices` | Admin | Create/update |
| DELETE | `/api/plugins/voices?id=X` | Admin | Delete |

### Config (Admin)

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/api/manage/config` | Admin | Read config |
| PATCH | `/api/manage/config` | Admin | Update config files |

### Settings

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/api/manage/settings` | User | Own settings |
| PATCH | `/api/manage/settings` | User | Update own settings |
| GET | `/api/manage/settings?email=X` | Admin | Any user's settings |
| PATCH | `/api/manage/settings?email=X` | Admin | Update any user |

### Users (Admin)

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/api/manage/users` | Admin | List users |
| POST | `/api/manage/users` | Admin | Create user |

### Models

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/api/models` | Any | List available models |
