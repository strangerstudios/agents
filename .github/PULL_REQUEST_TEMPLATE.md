<!--
Every section below is required, in this order. A bot checks each pull request and comments with anything missing.
Pull requests from outside the Stranger Studios team that still fail after 7 days are closed.
Rules and examples: https://github.com/strangerstudios/agents/blob/dev/CONTRIBUTING.md
Replace this comment with one sentence on what this pull request does.
-->

### Changelog entry

<!-- One line: Category: Complete sentence. Categories: Security, Added, Changed, Fixed, Deprecated, Removed. If nothing is user-facing, write "None:" and the reason. -->

### Commit message

<!-- The message to merge with. Subject: why the change had to happen, under ~72 characters. Optional body: evidence, rejected alternative. Use "Refs #123", never Fixes/Closes/Resolves. -->

### Why

<!-- The bug, constraint, or decision behind the change. Don't list the diff file by file. Outside pull requests must link an issue or discussion (for example, Fixes #123). -->

Fixes #

### How to test

1.
2.
3.

### Testing done

<!-- What you ran (npx tsc --noEmit, npm run lint, npm test, gateway/video tests, manual QA) and what happened. For a bug fix, show the reported behavior before and after the change. Say plainly what you did not test. -->

### Risk

<!-- Anything that could break for existing installs: a database migration, changed env var, changed API, or different default. Write "None known." if so. -->

### AI assistance

<!-- If AI generated code or text in this pull request, check the box and name every model or tool. A human must have reviewed the complete change and authorized this pull request. -->

- [ ] This pull request includes AI-generated code or text. Model/tool:

### Your connection to this change

<!-- Tick at least one. Stranger Studios team members can leave this blank. -->

- [ ] I run Stranger Agents and ran into the problem this pull request fixes.
- [ ] I maintain a plugin, gateway adapter, provider, or tool that integrates with Stranger Agents, and this change concerns that integration.
- [ ] A Stranger Studios team member approved this specific change before I opened it. Link:

### Checklist

<!-- Tick only what you actually verified. If an item doesn't apply, say why next to it. -->

- [ ] I have read [CONTRIBUTING.md](https://github.com/strangerstudios/agents/blob/dev/CONTRIBUTING.md).
- [ ] There is a linked issue or discussion (required for outside pull requests), and no other open pull request covers it.
- [ ] This pull request covers one issue or behavior and has no unrelated formatting changes.
- [ ] It targets `dev`.
- [ ] `npx tsc --noEmit`, `npm run lint`, and `npm test` (plus gateway/video tests if touched) pass.
- [ ] New beta or experimental behavior is gated behind a feature flag that defaults off (if applicable).
- [ ] No secrets, `.env` files, hostnames, or deployment-specific config/fixtures are included.
