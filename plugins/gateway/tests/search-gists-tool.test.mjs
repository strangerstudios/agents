import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTools } from '../src/runtime/tools.js';

let userSeq = 0;
function buildGistTools() {
  userSeq += 1;
  return buildTools({
    context: { platform: 'slack', workspace: 'test', userId: `U${userSeq}`, userName: 'Alex Chen', isDM: true, channelVisibility: 'dm' },
    profile: { can_use_tools: true },
    deployment: { deployment: { id: 'test' }, memory: {}, identity: { assistant_name: 'Botley' }, tools: {} },
    acl: { tools: { enabled: true, allow: ['*'] } },
    onToolEvent: async () => {},
  });
}

// Synthetic GitHub: `good` has one gist, `bad` is missing; `token` controls GATEWAY_GITHUB_TOKEN.
function mockGists(t, { accounts, token = 'synthetic-token' }) {
  const saved = { fetch: global.fetch, accounts: process.env.GATEWAY_GIST_ACCOUNTS, token: process.env.GATEWAY_GITHUB_TOKEN, tokenEnv: process.env.GATEWAY_GITHUB_TOKEN_ENV };
  if (accounts == null) delete process.env.GATEWAY_GIST_ACCOUNTS; else process.env.GATEWAY_GIST_ACCOUNTS = accounts;
  // A named token variable that is unset means "no token" with no dotenv fallback.
  if (token) { process.env.GATEWAY_GITHUB_TOKEN = token; delete process.env.GATEWAY_GITHUB_TOKEN_ENV; } else { process.env.GATEWAY_GITHUB_TOKEN_ENV = 'SEARCH_GISTS_TEST_NO_TOKEN'; delete process.env.SEARCH_GISTS_TEST_NO_TOKEN; }
  t.after(() => {
    global.fetch = saved.fetch;
    for (const [k, v] of [['GATEWAY_GIST_ACCOUNTS', saved.accounts], ['GATEWAY_GITHUB_TOKEN', saved.token], ['GATEWAY_GITHUB_TOKEN_ENV', saved.tokenEnv]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  global.fetch = async (url) => {
    const user = String(url).match(/\/users\/([^/]+)\/gists/)?.[1];
    if (user === 'good') return Response.json([{ description: 'Restrict by role', html_url: 'https://gist.github.com/good/1', files: { 'restrict.php': {} } }]);
    if (user === 'garbled') return new Response('{', { headers: { 'content-type': 'application/json' } });
    if (user === 'down') return new Response('<html><body>503 Service Unavailable</body></html>', { status: 503, headers: { 'content-type': 'text/html' } });
    return Response.json({ message: 'Not Found' }, { status: 404 });
  };
}

test('search_gists with no accounts says gists were not searched', async (t) => {
  mockGists(t, { accounts: null });
  const out = await buildGistTools().search_gists.execute({ query: 'anything' });
  assert.match(out, /not configured .* gists were NOT searched/);
});

test('search_gists lists only the accounts it read, and names the ones it could not', async (t) => {
  mockGists(t, { accounts: 'good,bad' });
  const out = await buildGistTools().search_gists.execute({ query: 'zzqq' });
  assert.match(out, /in the newest 100 public gists of: good\./);
  assert.match(out, /Could not read bad \(Not Found\), so that account was NOT searched\./);
  assert.match(out, /secret gists and gist code were not searched/);
});

test('search_gists reports a partial failure alongside results', async (t) => {
  mockGists(t, { accounts: 'good,bad' });
  const out = await buildGistTools().search_gists.execute({ query: 'restrict' });
  assert.match(out, /Found 1 existing snippet\(s\): Could not read bad/);
  assert.match(out, /gist:good/);
});

test('search_gists with no token fails once, not once per account', async (t) => {
  mockGists(t, { accounts: 'good,bad', token: null });
  const out = await buildGistTools().search_gists.execute({ query: 'x' });
  assert.match(out, /^Gist search failed for every account, so gists were NOT searched\. Could not read good, bad \(GitHub token not found/);
  assert.equal(out.match(/GitHub token not found/g).length, 1);
});

test('search_gists counts an unreadable 200 as a failure and keeps HTML error pages out', async (t) => {
  mockGists(t, { accounts: 'good,garbled,down' });
  const out = await buildGistTools().search_gists.execute({ query: 'zzqq' });
  assert.match(out, /in the newest 100 public gists of: good\./);
  assert.match(out, /garbled \(Invalid GitHub response\)/);
  assert.match(out, /down \(HTTP 503\)/);
  assert.ok(!out.includes('<html>'));
});
