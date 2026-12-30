/* eslint-disable @typescript-eslint/no-require-imports */
// Run with: node --test .github/scripts/pr-rules.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const rules = require('./pr-rules.js');

const template = fs.readFileSync(
  path.join(__dirname, '..', 'PULL_REQUEST_TEMPLATE.md'),
  'utf8'
);

const good = `Scopes preloaded chat attachments to the active thread so other chats cannot read them.

### Changelog entry

Security: A chat turn only loads attachments that belong to that chat.

### Commit message

    Scope preloaded chat attachments to active thread

    Refs #46

### Why

Attachment loading queried by workspace instead of thread, exposing attachments from sibling chats.

Fixes #46

### How to test

1. Upload an attachment in chat A.
2. Open chat B in the same workspace and send a message.
3. Confirm chat B only sees its own attachments.

### Testing done

Ran \`/usr/bin/npm test\` (all pass), \`npx tsc --noEmit\`, and verified chat B no longer receives chat A's attachment in a new regression test that fails without the fix.

### Risk

None known.

### AI assistance

- [x] This pull request includes AI-generated code or text. Model/tool: Claude Opus 5.5

### Your connection to this change

- [x] I run Stranger Agents and ran into the problem this pull request fixes.
- [ ] I maintain a plugin, gateway adapter, provider, or tool that integrates with Stranger Agents, and this change concerns that integration.
- [ ] A Stranger Studios team member approved this specific change before I opened it. Link:

### Checklist

- [x] I have read [CONTRIBUTING.md](https://github.com/strangerstudios/agents/blob/dev/CONTRIBUTING.md).
- [x] There is a linked issue or discussion (required for outside pull requests), and no other open pull request covers it.
`;

const commit = (message, sha = 'abcdef1234567') => ({ sha, message, parents: 1 });
const outside = (overrides = {}) =>
  rules.checkPullRequest({
    body: good,
    base: 'dev',
    isTeam: false,
    commits: [commit('Scope preloaded chat attachments to active thread\n\nRefs #46')],
    ...overrides,
  });

test('a filled-in template passes', () => {
  assert.deepEqual(outside(), []);
});

test('the unfilled template fails on every required field', () => {
  const errors = rules.checkPullRequest({ body: template, base: 'dev', isTeam: false });
  const joined = errors.join('\n');
  for (const needle of [
    'one sentence',
    'changelog entry must start',
    'Commit message',
    '"Why"',
    'How to test',
    'Testing done',
    'Risk',
    'connection to this change',
    'CONTRIBUTING.md',
  ]) {
    assert.match(joined, new RegExp(needle), needle);
  }
});

test('a free-form description with no template fails with one clear message', () => {
  const errors = outside({ body: 'Scopes attachments to the active thread.\n\nFixes #46' });
  assert.match(errors[0], /template is missing/);
  assert.match(errors[0], /gh pr create/);
});

test('sections out of order fail', () => {
  const swapped = good
    .replace('### Testing done', '### TMP')
    .replace('### Risk', '### Testing done')
    .replace('### TMP', '### Risk');
  assert.match(outside({ body: swapped }).join('\n'), /in order/);
});

test('changelog entry needs a house category or None:', () => {
  assert.match(
    outside({ body: good.replace('Security: A chat turn', 'A chat turn') }).join('\n'),
    /changelog entry must start/
  );
  assert.match(
    outside({ body: good.replace('Security: A chat turn', 'security: A chat turn') }).join('\n'),
    /changelog entry must start/
  );
  assert.deepEqual(
    outside({ body: good.replace(/Security: A chat turn.*\n/, 'None: docs and CI only.\n') }),
    []
  );
  for (const category of ['Added', 'Changed', 'Fixed', 'Deprecated', 'Removed', 'Security']) {
    assert.deepEqual(
      outside({ body: good.replace('Security: A chat turn', `${category}: A chat turn`) }),
      []
    );
  }
});

test('closing keywords are rejected in commits and the proposed commit message', () => {
  assert.match(
    outside({ commits: [commit('Scope attachments to active thread\n\nFixes #46')] }).join('\n'),
    /Commit abcdef1 uses a closing keyword/
  );
  assert.match(
    outside({
      commits: [commit('Scope attachments; closes strangerstudios/agents#46')],
    }).join('\n'),
    /closing keyword/
  );
  assert.match(
    outside({ body: good.replace('Refs #46', 'Fixes #46') }).join('\n'),
    /proposed commit message uses a closing keyword/
  );
  assert.deepEqual(
    outside({ commits: [commit('Refs #46: scope attachments to active thread')] }),
    []
  );
});

test('merge commits are ignored', () => {
  assert.deepEqual(
    outside({
      commits: [{ sha: 'abcdef1234567', message: "Merge branch 'dev' into fix", parents: 2 }],
    }),
    []
  );
});

test('what-only commit subjects fail', () => {
  assert.match(
    outside({ commits: [commit('Update route.ts')] }).join('\n'),
    /only says what changed/
  );
  assert.match(
    outside({ commits: [commit('fix app/api/chat/route.ts')] }).join('\n'),
    /only says what changed/
  );
  assert.match(
    outside({ commits: [commit('Edit plugins/video/worker.py')] }).join('\n'),
    /only says what changed/
  );
  assert.deepEqual(
    outside({ commits: [commit('Update route.ts to scope attachments to the active thread')] }),
    []
  );
});

test('Why needs a real issue or discussion reference for outside PRs, optional for team PRs', () => {
  assert.match(outside({ body: good.replace('Fixes #46', 'Fixes #') }).join('\n'), /Link the issue/);
  assert.deepEqual(
    outside({ body: good.replace('Fixes #46', 'Fixes #'), isTeam: true }),
    []
  );
  assert.deepEqual(
    outside({
      body: good.replace('Fixes #46', 'Fixes https://github.com/strangerstudios/agents/issues/46'),
    }),
    []
  );
  assert.deepEqual(
    outside({
      body: good.replace(
        'Fixes #46',
        'Discussed in https://github.com/strangerstudios/agents/discussions/12'
      ),
    }),
    []
  );
});

test('outside contributors need an eligibility box; team members do not', () => {
  const unticked = good.replace('- [x] I run', '- [ ] I run');
  assert.match(outside({ body: unticked }).join('\n'), /connection to this change/);
  assert.deepEqual(outside({ body: unticked, isTeam: true }), []);
});

test('a ticked team-approval box needs a link', () => {
  const approved = good
    .replace('- [x] I run', '- [ ] I run')
    .replace(
      '- [ ] A Stranger Studios team member approved this specific change before I opened it. Link:',
      '- [x] A Stranger Studios team member approved this specific change before I opened it. Link:'
    );
  assert.match(outside({ body: approved }).join('\n'), /Link where a team member approved/);
  assert.deepEqual(
    outside({
      body: approved.replace(
        'opened it. Link:',
        'opened it. Link: https://github.com/strangerstudios/agents/issues/46#issuecomment-1'
      ),
    }),
    []
  );
});

test('a ticked AI box must name the model', () => {
  assert.match(
    outside({ body: good.replace('Model/tool: Claude Opus 5.5', 'Model/tool:') }).join('\n'),
    /Name every model/
  );
});

test('base branch: dev passes, main fails for outside contributors only', () => {
  assert.deepEqual(outside({ base: 'dev' }), []);
  assert.match(outside({ base: 'main' }).join('\n'), /not `main`/);
  assert.deepEqual(outside({ base: 'main', isTeam: true }), []);
});

test('CRLF bodies from the GitHub web editor parse the same', () => {
  assert.deepEqual(outside({ body: good.replace(/\n/g, '\r\n') }), []);
});

test('comment wording differs for team and outside contributors', () => {
  assert.match(rules.commentBody(['x'], false), /will be closed/);
  assert.match(rules.commentBody(['x'], true), /won't be closed/);
  assert.ok(rules.commentBody([], false).startsWith(rules.MARKER));
});

// A fake GitHub client recording the calls run() and sweep() make.
function fakeGithub({ comments = [], permission = 'read', prs = [], commits = [] } = {}) {
  const calls = [];
  const record = (name, result = {}) => async (args) => {
    calls.push([name, args]);
    return { data: result };
  };
  const rest = {
    issues: {
      listComments: 'listComments',
      createComment: record('createComment'),
      updateComment: record('updateComment'),
      addLabels: record('addLabels'),
      removeLabel: record('removeLabel'),
    },
    pulls: { listCommits: 'listCommits', list: 'list', update: record('closePull') },
    repos: { getCollaboratorPermissionLevel: async () => ({ data: { permission } }) },
  };
  const pages = { listComments: comments, listCommits: commits, list: prs };
  return { calls, github: { rest, paginate: async (fn) => pages[fn] } };
}

const core = () => {
  const out = { failed: null, info: () => {} };
  out.setFailed = (msg) => (out.failed = msg);
  return out;
};
const pull = (overrides = {}) => ({
  number: 7,
  draft: false,
  body: good,
  base: { ref: 'dev' },
  user: { login: 'someone', type: 'User' },
  author_association: 'NONE',
  labels: [],
  updated_at: '2026-11-01T00:00:00Z',
  ...overrides,
});
const context = (pr) => ({
  repo: { owner: 'strangerstudios', repo: 'agents' },
  payload: { pull_request: pr },
});

test('run: a failing outside pull request gets a comment, a label and a failed check', async () => {
  const { github, calls } = fakeGithub({
    commits: [{ sha: 'abcdef1234567', commit: { message: 'Update route.ts' }, parents: [{}] }],
  });
  const c = core();
  await rules.run({ github, context: context(pull()), core: c });
  const names = calls.map(([n]) => n);
  assert.deepEqual(names, ['createComment', 'addLabels']);
  assert.match(calls[0][1].body, /will be closed/);
  assert.ok(c.failed);
});

test('run: a team member is detected by write access and gets the softer comment', async () => {
  const { github, calls } = fakeGithub({ permission: 'write' });
  await rules.run({ github, context: context(pull({ body: template })), core: core() });
  assert.match(calls[0][1].body, /won't be closed/);
});

test('run: fixing the pull request updates the comment to passing and removes the label', async () => {
  const existing = {
    id: 99,
    user: { type: 'Bot' },
    body: `${rules.MARKER}\n## Pull request rules: changes needed`,
  };
  const { github, calls } = fakeGithub({ comments: [existing], commits: [] });
  const c = core();
  await rules.run({
    github,
    context: context(pull({ labels: [{ name: rules.LABEL }] })),
    core: c,
  });
  assert.deepEqual(
    calls.map(([n]) => n),
    ['updateComment', 'removeLabel']
  );
  assert.match(calls[0][1].body, /passing/);
  assert.equal(c.failed, null);
});

test('run: a passing pull request with no earlier comment gets no comment', async () => {
  const { github, calls } = fakeGithub();
  await rules.run({ github, context: context(pull()), core: core() });
  assert.deepEqual(calls, []);
});

test('run: drafts and bots are skipped', async () => {
  for (const pr of [
    pull({ draft: true, body: '' }),
    pull({ body: '', user: { login: 'dependabot[bot]', type: 'Bot' } }),
  ]) {
    const { github, calls } = fakeGithub();
    await rules.run({ github, context: context(pr), core: core() });
    assert.deepEqual(calls, []);
  }
});

test('run: a read-only collaborator is treated as an outside contributor', async () => {
  const { github, calls } = fakeGithub({ permission: 'read' });
  await rules.run({
    github,
    context: context(pull({ body: template, author_association: 'COLLABORATOR' })),
    core: core(),
  });
  assert.match(calls[0][1].body, /will be closed/);
});

test('sweep: closes only outside pull requests still failing past the grace period', async () => {
  const comment = {
    id: 1,
    user: { type: 'Bot' },
    body: rules.MARKER,
    updated_at: '2026-11-01T00:00:00Z',
  };
  const labeled = [{ name: rules.LABEL }];
  const now = new Date('2026-11-09T00:00:00Z');

  let fake = fakeGithub({
    comments: [comment],
    prs: [pull({ body: template, labels: labeled })],
  });
  await rules.sweep({ github: fake.github, context: context(), core: core(), now });
  assert.deepEqual(
    fake.calls.map(([n]) => n),
    ['createComment', 'closePull']
  );

  fake = fakeGithub({
    comments: [comment],
    prs: [pull({ body: template, labels: labeled, author_association: 'MEMBER' })],
  });
  await rules.sweep({ github: fake.github, context: context(), core: core(), now });
  assert.deepEqual(fake.calls, [], 'team pull requests are never closed');

  fake = fakeGithub({
    comments: [comment],
    prs: [pull({ body: template, labels: labeled, updated_at: '2026-11-05T00:00:00Z' })],
  });
  await rules.sweep({ github: fake.github, context: context(), core: core(), now });
  assert.deepEqual(fake.calls, [], 'recent activity restarts the grace period');

  fake = fakeGithub({
    comments: [comment],
    prs: [pull({ body: template, labels: [] })],
  });
  await rules.sweep({ github: fake.github, context: context(), core: core(), now });
  assert.deepEqual(fake.calls, [], 'unlabeled pull requests are left alone');
});

test('sweep: a labeled pull request that now passes is unlabeled and left open', async () => {
  const comment = {
    id: 1,
    user: { type: 'Bot' },
    body: `${rules.MARKER}\n## Pull request rules: changes needed`,
    updated_at: '2026-11-01T00:00:00Z',
  };
  const now = new Date('2026-11-09T00:00:00Z');
  const fake = fakeGithub({
    comments: [comment],
    prs: [pull({ body: good, labels: [{ name: rules.LABEL }] })],
    commits: [],
  });
  await rules.sweep({ github: fake.github, context: context(), core: core(), now });
  assert.deepEqual(
    fake.calls.map(([n]) => n),
    ['updateComment', 'removeLabel']
  );
  assert.match(fake.calls[0][1].body, /passing/);
});
