# Working in a public repository

Stranger Agents is public. Anyone can read everything attached to this repository, and search engines index it. That covers more than the code:

- commits: messages, author lines, and `Co-authored-by` trailers
- branch and tag names
- pull request titles, descriptions, review comments, and suggested changes
- issues, discussions, and their comments
- release notes and `CHANGELOG.md`
- screenshots, logs, and files attached to any of the above

**Editing doesn't remove anything.** GitHub keeps the edit history of pull request descriptions and comments, and anyone can open it. Force-pushing a branch doesn't remove commits that someone already fetched, or that are still linked from a pull request. Write each piece as if it can never be deleted.

Most people who contribute run their own install, and so do the maintainers. A bug usually turns up there first, so the details of that install end up in the write-up. This page is about keeping them out.

## Keep these out

- **Secrets:** API keys, tokens, passwords, cookies, session IDs, signed URLs, and private keys. A placeholder that's obviously fake is fine (`sk-...`, `<your-key>`).
- **Infrastructure:** real hostnames, domains, IP addresses (tailnet ones too), ports that belong to a particular box, SSH aliases, server names, and paths under a real home directory (`/home/<user>/...`). Write `example.com`, `127.0.0.1`, `/srv/agents`, or `~/`.
- **Your install's identity:** the names of the agents, bots, workspaces, Slack or Discord channels, and organizations you run it for. Write "an agent", "a gateway deployment", or use the neutral test names (`acme`, `botley`).
- **People:** names, emails, and handles of your users, customers, members, or teammates, and anything they said. This includes quoting a conversation to show a bug.
- **Incident detail:** which install broke, who saw it, and what they were told. Describe the failure and the conditions that cause it.
- **Unredacted logs and screenshots:** before attaching one, crop it or blank out real names, hosts, message content, and IDs. Check the browser tab titles, the URL bar, and the sidebar too.
- **Security problems:** don't describe them publicly at all. Use [`SECURITY.md`](../SECURITY.md).

## Describe the problem, not the install

A good public write-up says what breaks and under what conditions, so someone else can recognize it on their own install.

| Instead of | Write |
|---|---|
| "Botley's research run on the Acme gateway got 401s, so it told a customer memory was down." | "Skill runs get 401 from AutoMem when the worker's Claude config hardcodes the AutoMem key." |
| "Broke on `prod-web-3` (10.0.4.12) after Tuesday's deploy." | "Broke after upgrading from v0.3.0 to v0.3.1 on Ubuntu 24.04 with Node 22." |
| "Fixes the bug Sam reported in #support." | "Fixes #123." Or, if there's no issue yet, a one-line description of the reported behavior. |
| Pasting the real gateway log | A few lines with hosts, names, and message text replaced |

The detail about your own install (which boxes you rolled out to, process IDs, backup paths, rollback steps) belongs in your own operations notes or a private repository, not here. Link from there to the public pull request.

## Before you post

1. Read the title, description, and commit messages one more time, looking only for names, hosts, paths, and quoted conversations.
2. For each attachment, check every corner of the image or file.
3. If an AI agent drafted the text, check it with extra care: agents tend to explain a fix with the incident that led to it.

## If something slips

- **A secret:** rotate or revoke it right away. Editing it out isn't enough, because it's already in the edit history and may have been scraped.
- **Anything else:** edit it out. If it needs to be gone from the edit history too, a repository maintainer can delete individual revisions of a description or comment on GitHub. Ask them privately, not in a public comment that draws attention to it.

## Related

- [`AGENTS.md`](../AGENTS.md#this-repo-is-open-source--no-deployment-specific-code-or-config): what may go in tracked files (no deployment-specific code, config, or fixtures).
- [`CONTRIBUTING.md`](../CONTRIBUTING.md): the pull request rules.
- [`SECURITY.md`](../SECURITY.md): private disclosure.
