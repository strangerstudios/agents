---
title: Personality
summary: Give your Stranger Agents instance an agent identity via personality files
read_when:
  - Setting up a new Stranger Agents instance with a custom agent personality
  - Understanding how the system prompt is assembled
  - Configuring memory recall
---

# Personality

Stranger Agents supports an optional personality layer that wraps around whichever LLM model is selected. Drop markdown files into a directory, and they become the agent's identity in every conversation.

No personality files = generic "helpful AI assistant" behavior. Add files = your agent.

## Quick Start

```bash
# Create identity files
mkdir -p content/personality
echo "# My Agent\nYou are Atlas, an engineering assistant." > content/personality/01-identity.md

# Rebuild and restart
npm run build && sudo systemctl restart stranger-agents
```

## How It Works

The system prompt is built in two sections:

| Section | Contents | Caching |
|---------|----------|---------|
| **Stable** | Personality files + user context + response rules | Cached by Anthropic (cost savings) |
| **Volatile** | Memory recalls from AutoMem | Rebuilt every message |

### Stable Section Assembly

```
1. Personality files (content/personality/*.md, sorted alphabetically)
   — OR generic fallback if no files exist
2. Active user block (name, email, tool profile)
3. Response rules + tool usage rules
```

### Personality Files

Place `.md` files in the personality directory. They're sorted alphabetically and concatenated, so use numeric prefixes to control order:

```
content/personality/
  01-identity.md    ← who the agent is
  02-personality.md ← behavior, tone, communication style
  03-domain.md      ← domain-specific knowledge or rules
```

Everything in these files goes directly into the system prompt. Write them as instructions to the LLM.

**Example** (`01-identity.md`):
```markdown
# Identity

- **Name:** Atlas
- **Vibe:** Direct, efficient, occasional dry humor

## Rules
- Just answer. Skip "Great question!" and "I'd be happy to help!"
- Push back when there's a better approach
- Own mistakes, then move on
```

## Configuration

### Environment Variables

| Variable | Purpose | Default |
|----------|---------|---------|
| `PERSONALITY_DIR` | Path to personality `.md` files | `content/personality/` in project root |
| `TEAM_ROSTER_PATH` | JSON team roster listed in the chat prompt as "Team Roster" and used to fill in the active user's name/role by email. Shape: `{ "people": { "<slug>": { "full_name", "aliases", "emails", "role", "pronouns", "status" } } }` or a bare array; `status: "former"` or a `left_date` drops a person. | *(none)* |
| `AUTOMEM_ENDPOINT` | AutoMem service URL | `http://127.0.0.1:8001` |
| `AUTOMEM_API_KEY` | AutoMem API key | *(none — disables recall)* |
| `AUTOMEM_TAGS` | Comma-separated tag filter for memory recall | *(none — no filtering)* |

### Memory Recall

If `AUTOMEM_API_KEY` is set, Stranger Agents queries AutoMem on every message with the user's latest input. Results are injected as "Topic-Relevant Memories" in the volatile section.

**Tag filtering:** Set `AUTOMEM_TAGS=myproject` to only recall memories tagged with `myproject`. Useful when multiple agents share the same AutoMem instance.

## File Caching

Personality files are loaded once and cached in memory for the lifetime of the process. To pick up changes:

```bash
npm run build && sudo systemctl restart stranger-agents
```

## Debugging

As an admin, visit `/api/debug/prompt` to see the assembled system prompt:

```bash
curl -b 'fg-session=YOUR_TOKEN' https://agents.example.com/api/debug/prompt | jq .
```

The response shows:
- Each section with character count and estimated tokens
- Whether the section is cached (Anthropic ephemeral cache)
- Full section content

## Examples

### Minimal (just a name and tone)

```
content/personality/
  01-identity.md
```

```markdown
You are Nova, a concise technical assistant. Answer directly. No filler.
```

### Full agent (identity + rules + domain knowledge)

```
content/personality/
  01-identity.md    ← name, role, communication style
  02-soul.md        ← behavioral rules, values, humor guidelines
  03-domain.md      ← domain-specific rules (e.g. product knowledge, vocabulary)
```

### No personality (generic assistant)

Leave `content/personality/` empty or don't set `PERSONALITY_DIR`. Stranger Agents uses a built-in generic prompt.
