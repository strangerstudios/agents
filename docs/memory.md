---
title: Memory (AutoMem)
summary: Add persistent graph + vector memory so the agent remembers across sessions and surfaces
read_when:
  - Turning on semantic memory for an Stranger Agents instance
  - Sharing one memory store across the web UI, Slack/Discord, and CLI agents
  - Choosing an embedding provider
---

# Memory (AutoMem)

Stranger Agents works fine with no memory — each conversation stands alone. Wire it to
[AutoMem](https://automem.ai/) ([GitHub](https://github.com/verygoodplugins/automem)) and the agent gains
persistent recall: it queries memory on every message and injects relevant hits
into the system prompt.

One AutoMem instance can be shared by every surface — the web UI, the
[Slack/Discord gateway](./chat-platforms.md), and CLI agents (Claude Code /
Codex) — so the agent remembers the same things everywhere.

## What it is

Three services, all self-hosted via Docker:

| Service | Port | Role |
|---------|------|------|
| FalkorDB | 6379 | Graph store (typed memories + relationships); source of truth |
| Qdrant | 6333 | Vector store for semantic search |
| Flask API | 8001 | REST API Stranger Agents talks to (`/health`, store, recall) |

If Qdrant is down the API degrades gracefully — graph writes still succeed,
you just lose semantic ranking.

## 1. Run AutoMem

```bash
git clone https://github.com/verygoodplugins/automem.git
cd automem
cp .env.example .env
```

Generate your own API tokens — don't reuse anyone else's:

```bash
openssl rand -hex 32   # → AUTOMEM_API_TOKEN
openssl rand -hex 32   # → ADMIN_API_TOKEN
```

Edit `.env`:

```bash
PORT=8001
AUTOMEM_API_TOKEN=<paste>
ADMIN_API_TOKEN=<paste>

FALKORDB_HOST=localhost
FALKORDB_PORT=6379
FALKORDB_GRAPH=memories
QDRANT_URL=http://localhost:6333
QDRANT_COLLECTION=memories

# Embeddings — pick ONE (see below)
VECTOR_SIZE=1024
EMBEDDING_PROVIDER=voyage
EMBEDDING_MODEL=voyage-4
VOYAGE_API_KEY=<your voyage key>
```

Start and verify:

```bash
docker compose up -d
curl http://localhost:8001/health
# → {"status":"healthy","falkordb":"connected","qdrant":"connected"}
```

### Embedding provider

Semantic recall needs embeddings. Choose by tradeoff:

| `EMBEDDING_PROVIDER` | Key needed | Notes |
|----------------------|------------|-------|
| `voyage` | `VOYAGE_API_KEY` | Best recall quality. `VECTOR_SIZE=1024`. |
| `openai` | `OPENAI_API_KEY` | `text-embedding-3-small`, dimension-truncatable. |
| `local` | none | FastEmbed (ONNX, CPU). Downloads a model on first use; set `VECTOR_SIZE` to match it. Zero extra cost. |

Set `VECTOR_SIZE` to your model's output dimensions. Changing providers later
means re-embedding existing memories.

> **⚠️ Redis safety.** FalkorDB *is* a Redis server on 6379. Never point a
> WordPress object cache — or anything that issues `FLUSHDB` — at port 6379; it
> will wipe the memory graph. Give other Redis-backed apps their own instance
> on a different port.

## 2. Point Stranger Agents at it

In Stranger Agents's `.env.local`:

```bash
AUTOMEM_ENDPOINT=http://127.0.0.1:8001
AUTOMEM_API_KEY=<AUTOMEM_API_TOKEN from automem/.env>
AUTOMEM_TAGS=                              # optional: only recall memories with these tags
```

Rebuild/restart Stranger Agents. With `AUTOMEM_API_KEY` set, Stranger Agents queries AutoMem
on every message and injects results as "Topic-Relevant Memories" in the
volatile section of the system prompt (see [personality.md](./personality.md)).

**`AUTOMEM_TAGS`** scopes recall when multiple agents share one AutoMem — e.g.
set `AUTOMEM_TAGS=atlas` so this agent only sees its own memories.

## 3. Share with other surfaces (optional)

The same endpoint + token wire memory into the other places the agent lives:

- **Slack / Discord** — set `AUTOMEM_ENDPOINT` / `AUTOMEM_API_KEY` in the
  gateway's env. See [chat-platforms.md](./chat-platforms.md).
- **Claude Code / Codex** — install the MCP client so CLI sessions read/write
  the same store:

  ```bash
  npx @verygoodplugins/mcp-automem claude-code   # or: cursor / setup
  ```

  It needs `AUTOMEM_ENDPOINT` and `AUTOMEM_API_KEY`. For Codex, register an MCP
  server launching `npx -y @verygoodplugins/mcp-automem` (stdio) with those vars.

If a surface runs on a **different machine**, expose the AutoMem API over a
private network (Tailscale / WireGuard) — don't put port 8001 on the public
internet — and set `AUTOMEM_ENDPOINT` to the private address.

## Skill runs

Gateway skills run as child processes (`claude -p`, the `api` worker's bash
tool, or an `exec` script) that act on untrusted input: thread text, fetched
pages, tool output. Chat turns scope memory per deployment, so skills must
too. A skill never receives the gateway's AutoMem key. Instead, each run gets
its own loopback proxy:

```
skill child ──AUTOMEM_ENDPOINT=http://127.0.0.1:<port>──▶ scoped proxy ──real key──▶ AutoMem
             AUTOMEM_API_KEY=<per-run token>              (in the gateway)
```

| Request | What the proxy does |
|---------|---------------------|
| `GET /recall`, `GET /memory/by-tag` | Narrows `tags` to the deployment's recall tags (asking for another deployment's tag returns nothing), then filters every returned memory again by tag scope, `ws:` workspace, `allowUntagged`, and `privateTags`. Relation and expansion data is dropped. |
| `POST /memory`, `POST /memory/batch`, tags on `PATCH` | Adds the deployment id, `memory.tags`, `<deployment id>:skill:<name>`, and the run's `ws:` tag. Caller tags survive only inside the deployment's own namespace: one of its own tags or a sub-tag (`acme`, `acme:notes`). Every other tag is dropped: another deployment's tag, top-level tags, `ws:` / `workspace:` tags in any case, private tags. Caller ids are dropped too. |
| `GET/PATCH/DELETE /memory/<id>` | Fetches the memory first. Out of scope looks like 404. Changes also need a tag the deployment stamps (its id or `memory.tags`). |
| `POST /associate` | Both memories must be readable and one must belong to the deployment. |
| `GET /health` | Allowed. |
| Anything else | 403 (admin, consolidate, backup, graph, bulk delete, ...). |

Workspace tags match case-insensitively everywhere (`WS:finance` is
`ws:finance`), as AutoMem does. Private tags never unlock on query words
inside a skill run: whoever steers the skill controls the query. They're served only in their `allow`
workspaces. The proxy closes when the run ends, so a leftover process loses
access too.

### Settings

```yaml
memory:
  skill_scope: proxy        # default
  # skill_scope: none       # skills get no AutoMem at all
  # skill_scope: unscoped   # legacy: skills get the gateway key (full read/write/delete)
  # skill_endpoint: https://memory.example.com   # your own scoped endpoint
  # skill_api_key: ${SKILL_AUTOMEM_KEY}
```

With `memory.enabled: false` or no `AUTOMEM_API_KEY` on the gateway, skills get
no AutoMem unless you set `skill_scope: unscoped`. With no `tags` and no
`recall_tags` (or `recall_tags: []`), skill recall is corpus-wide, same as
chat. `npm run check` warns about this.

### Worker MCP config

The runner sets `AUTOMEM_ENDPOINT`, `AUTOMEM_API_URL`, `AUTOMEM_API_KEY`, and
`AUTOMEM_API_TOKEN` in every skill's env. Empty when the skill gets no
AutoMem, so a `.env` file in the skill's working directory can't fill them
back in. An MCP server inherits them only if its config doesn't set them
itself. For the user the gateway runs as:

```jsonc
// ~/.claude.json: good, the server inherits the scoped values
"mcpServers": {
  "memory": { "command": "npx", "args": ["-y", "@verygoodplugins/mcp-automem"] }
}
// bad: a literal key here bypasses the proxy and is readable by any skill
// "env": { "AUTOMEM_API_KEY": "..." }
```

`npm run check` (in `plugins/gateway`) lists any MCP entry that sets an
AutoMem endpoint or key itself: `AUTOMEM_*`, `CLAUDE_PLUGIN_OPTION_API_*`,
or an AutoMem server's auth header. A value passes only if it is a bare
reference to a variable the runner injects (`${AUTOMEM_ENDPOINT}`,
`${AUTOMEM_API_URL}`, `${AUTOMEM_API_KEY}`, `${AUTOMEM_API_TOKEN}`, or
`Bearer ${AUTOMEM_API_KEY}` in a header). Literals, references to any other
variable, and `${VAR:-fallback}` defaults are flagged. The gateway logs the
same warning on the first skill run.

### What this does not cover

The proxy closes the paths a skill uses in practice: its env, its MCP server,
and `curl $AUTOMEM_ENDPOINT`. A skill shell that runs as the **same Unix user**
as the gateway can still find the real key by reading the gateway's `.env`
file or `/proc/<gateway pid>/environ`. For a hard boundary, don't give the
gateway user an unscoped key at all. Point the gateway's own
`AUTOMEM_ENDPOINT` at a scoped endpoint run by another user, or run the
gateway under a user that can't read the key file.

## Verify the round-trip

```bash
TOKEN=$(grep AUTOMEM_API_TOKEN automem/.env | cut -d= -f2)
curl -X POST http://localhost:8001/memory -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"content":"Setup test memory","tags":["test"],"importance":0.5}'
curl "http://localhost:8001/recall?query=setup%20test&limit=5" -H "Authorization: Bearer $TOKEN"
```

If a memory you store from one surface surfaces in another, the wiring is
correct.
