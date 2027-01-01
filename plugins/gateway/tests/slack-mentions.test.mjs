import test from 'node:test';
import assert from 'node:assert/strict';

const {
  normalizeSlackText,
  normalizeSlackTextWithLookups,
  resolveSlackMentions,
  fetchThreadHistory,
} = await import('../src/platforms/slack/helpers.js');
const { findConfiguredReactionTrigger } = await import('../src/platforms/slack/workspace-client.js');

const BOT = 'U0BOT0001';

function fakeClient({ users = {}, channels = {} } = {}) {
  const calls = { users: [], channels: [] };
  return {
    calls,
    users: {
      info: async ({ user }) => {
        calls.users.push(user);
        if (!users[user]) throw new Error('user_not_found');
        return { user: { id: user, real_name: users[user] } };
      },
    },
    conversations: {
      info: async ({ channel }) => {
        calls.channels.push(channel);
        if (!channels[channel]) throw new Error('channel_not_found');
        return { channel: { id: channel, name: channels[channel] } };
      },
    },
  };
}

test('the bot mention is stripped as addressing noise', () => {
  assert.equal(normalizeSlackText(`<@${BOT}> what is the status?`, { botUserId: BOT }), 'what is the status?');
  assert.equal(normalizeSlackText(`<@${BOT}|assistant> what is the status?`, { botUserId: BOT }), 'what is the status?');
});

test('a leading bot mention takes its trailing colon or comma with it', () => {
  assert.equal(normalizeSlackText(`<@${BOT}>: status?`, { botUserId: BOT }), 'status?');
  assert.equal(normalizeSlackText(`<@${BOT}>, status?`, { botUserId: BOT }), 'status?');
  assert.equal(normalizeSlackText(`<@${BOT}|botley>: status?`, { botUserId: BOT }), 'status?');
});

test('a non-leading bot mention stays in place as the bot name', () => {
  const opts = { botUserId: BOT, botName: 'Botley' };
  assert.equal(normalizeSlackText(`hey <@${BOT}> there`, opts), 'hey @Botley there');
  assert.equal(normalizeSlackText(`thanks <@${BOT}>, that worked`, opts), 'thanks @Botley, that worked');
  assert.equal(normalizeSlackText(`all done <@${BOT}>`, opts), 'all done @Botley');
  assert.equal(normalizeSlackText(`one\n<@${BOT}> two`, opts), 'one\n@Botley two');
});

test('mention position survives when another bot is tagged too', () => {
  const opts = { botUserId: BOT, botName: 'Botley', users: { U0PEER123: 'PeerBot' } };
  assert.equal(
    normalizeSlackText(`<@U0PEER123> what do you think of <@${BOT}>?`, opts),
    '@PeerBot (U0PEER123) what do you think of @Botley?',
  );
  assert.equal(
    normalizeSlackText(`<@U0PEER123> <@${BOT}> what do you think of this?`, opts),
    '@PeerBot (U0PEER123) @Botley what do you think of this?',
  );
  assert.equal(
    normalizeSlackText(`<@${BOT}> <@U0PEER123> what do you think of this?`, opts),
    '@Botley @PeerBot (U0PEER123) what do you think of this?',
  );
});

test('an opening bot mention with punctuation before another mention is kept', () => {
  const opts = { botUserId: BOT, botName: 'Botley', users: { U0PEER123: 'PeerBot' } };
  assert.equal(normalizeSlackText(`<@${BOT}>: <@U0PEER123> what?`, opts), '@Botley: @PeerBot (U0PEER123) what?');
  assert.equal(normalizeSlackText(`<@${BOT}>, <@U0PEER123> thoughts?`, opts), '@Botley, @PeerBot (U0PEER123) thoughts?');
});

test('without a botName every bot mention is stripped as before', () => {
  assert.equal(normalizeSlackText(`thanks <@${BOT}>, that worked`, { botUserId: BOT }), 'thanks, that worked');
  assert.equal(
    normalizeSlackText(`<@U0PEER123> what about <@${BOT}>?`, { botUserId: BOT, users: { U0PEER123: 'PeerBot' } }),
    '@PeerBot (U0PEER123) what about ?',
  );
});

test('an opening bot mention is kept when the message tags anyone else', () => {
  assert.equal(
    normalizeSlackText(`<@${BOT}> what about <@U0PEER123>?`, { botUserId: BOT, botName: 'Botley', users: { U0PEER123: 'PeerBot' } }),
    '@Botley what about @PeerBot (U0PEER123)?',
  );
});

test('a labelled third-party mention keeps the label and the id', () => {
  assert.equal(
    normalizeSlackText(`<@${BOT}> <@U0ALEX123|Alex P.> was promoted, what level do they have now?`, { botUserId: BOT, botName: 'Botley' }),
    '@Botley @Alex P. (U0ALEX123) was promoted, what level do they have now?',
  );
});

test('a bare mention with no lookup falls back to the raw id', () => {
  assert.equal(normalizeSlackText(`<@${BOT}> check <@U0ALEX123> please`, { botUserId: BOT }), 'check @U0ALEX123 please');
});

test('a bare mention renders the looked-up name with the id', () => {
  assert.equal(
    normalizeSlackText('check <@U0ALEX123> please', { botUserId: BOT, users: { U0ALEX123: 'Alex Parker' } }),
    'check @Alex Parker (U0ALEX123) please',
  );
});

test('several mentions are all preserved and none is dropped', () => {
  assert.equal(
    normalizeSlackText('<@U0ALEX123|Alex> and <@U0SAM4567|Sam> both need access', { botUserId: BOT }),
    '@Alex (U0ALEX123) and @Sam (U0SAM4567) both need access',
  );
});

test('workspace and bot-user mention forms are handled', () => {
  assert.equal(normalizeSlackText('<@W0ALEX123|Alex>', { botUserId: BOT }), '@Alex (W0ALEX123)');
  assert.equal(normalizeSlackText('<@B0APP1234|App>', { botUserId: BOT }), '@App (B0APP1234)');
});

test('with no bot id every mention is preserved rather than guessed at', () => {
  assert.equal(normalizeSlackText(`<@${BOT}|assistant> hi <@U0ALEX123|Alex>`), `@assistant (${BOT}) hi @Alex (U0ALEX123)`);
});

test('odd-shaped user mentions are stripped rather than leaked raw', () => {
  assert.equal(normalizeSlackText('ping <@u_lower> and <@U_ALEX|Alex> now', { botUserId: BOT }), 'ping and now');
  assert.equal(normalizeSlackText('<@not-an-id>: hi', { botUserId: BOT }), 'hi');
});

test('channel references render as #name', () => {
  assert.equal(normalizeSlackText('see <#C0GENERAL|general>', { botUserId: BOT }), 'see #general');
  assert.equal(normalizeSlackText('see <#C0GENERAL>', { botUserId: BOT }), 'see #C0GENERAL');
  assert.equal(normalizeSlackText('see <#C0GENERAL|>', { botUserId: BOT }), 'see #C0GENERAL');
  assert.equal(normalizeSlackText('see <#C0GENERAL>', { botUserId: BOT, channels: { C0GENERAL: 'general' } }), 'see #general');
});

test('broadcasts, user groups, dates and mailto links render as text', () => {
  assert.equal(normalizeSlackText('<!here> <!channel> <!everyone> <!here|@here>'), '@here @channel @everyone @here');
  assert.equal(normalizeSlackText('ping <!subteam^S0DEVS123|@devs>'), 'ping @devs');
  assert.equal(normalizeSlackText('ping <!subteam^S0DEVS123>'), 'ping @S0DEVS123');
  assert.equal(normalizeSlackText('due <!date^1700000000^{date}|Nov 14, 2023>'), 'due Nov 14, 2023');
  assert.equal(normalizeSlackText('mail <mailto:a@b.com|a@b.com> or <mailto:c@d.com>'), 'mail a@b.com or c@d.com');
});

test('links are left untouched', () => {
  const text = 'see <https://example.com|docs>';
  assert.equal(normalizeSlackText(text, { botUserId: BOT }), text);
});

test('indentation and repeated spaces away from a removed mention survive', () => {
  assert.equal(
    normalizeSlackText(`<@${BOT}> run this:\n\`\`\`\n  indented  code\n\`\`\``, { botUserId: BOT }),
    'run this:\n```\n  indented  code\n```',
  );
  assert.equal(normalizeSlackText(`<@${BOT}> line one\n  line two`, { botUserId: BOT }), 'line one\n  line two');
});

test('lookups resolve bare user and channel mentions and skip the bot', async () => {
  const client = fakeClient({ users: { U0LOOK001: 'Lou Kup' }, channels: { C0LOOK001: 'ops' } });
  const out = await normalizeSlackTextWithLookups(client, `<@${BOT}> ask <@U0LOOK001> in <#C0LOOK001>`, { botUserId: BOT });
  assert.equal(out, 'ask @Lou Kup (U0LOOK001) in #ops');
  assert.deepEqual(client.calls.users, ['U0LOOK001']);
});

test('a lookup name wins over a stale label', async () => {
  const client = fakeClient({ users: { U0LOOK002: 'New Name' } });
  assert.equal(await normalizeSlackTextWithLookups(client, '<@U0LOOK002|old name> hi'), '@New Name (U0LOOK002) hi');
});

test('a failed lookup falls back to the label, then the id', async () => {
  const client = fakeClient();
  assert.equal(await normalizeSlackTextWithLookups(client, '<@U0FAIL001> and <@U0FAIL002|Pat>'), '@U0FAIL001 and @Pat (U0FAIL002)');
});

test('user lookups are cached across calls', async () => {
  const client = fakeClient({ users: { U0CACHE01: 'Cass' } });
  await normalizeSlackTextWithLookups(client, '<@U0CACHE01>');
  await normalizeSlackTextWithLookups(client, '<@U0CACHE01> again');
  assert.deepEqual(client.calls.users, ['U0CACHE01']);
});

test('without a client the lookup variant matches the sync one', async () => {
  const text = `<@${BOT}> ask <@U0NOCL001>`;
  assert.equal(await normalizeSlackTextWithLookups(null, text, { botUserId: BOT }), normalizeSlackText(text, { botUserId: BOT }));
  const lookups = await resolveSlackMentions(undefined, text, { botUserId: BOT });
  assert.equal(lookups.users.size, 0);
});

test('reaction triggers still match patterns written against the old stripped text', () => {
  const deployment = { reactions: { triggers: [{ name: 'anchored', emojis: ['+1'], message_text_matches: ['^Ticket Write Preview'], prompt: 'go' }] } };
  const raw = '<@U0ALEX123> Ticket Write Preview';
  const trigger = findConfiguredReactionTrigger({
    deployment,
    reaction: '+1',
    messageText: normalizeSlackText(raw, { botUserId: BOT }),
    legacyMessageText: raw.replace(/<@[^>]+>/g, '').trim(),
  });
  assert.equal(trigger?.name, 'anchored');
  assert.equal(findConfiguredReactionTrigger({ deployment, reaction: '+1', messageText: '@Alex (U0ALEX123) Ticket Write Preview' }), null);
});

test('a leading bot mention with a colon now matches start-anchored triggers', () => {
  const deployment = { reactions: { triggers: [{ name: 'anchored', emojis: ['+1'], message_text_matches: ['^Confirm\\?'], prompt: 'go' }] } };
  const trigger = findConfiguredReactionTrigger({
    deployment,
    reaction: '+1',
    messageText: normalizeSlackText(`<@${BOT}>: Confirm?`, { botUserId: BOT }),
  });
  assert.equal(trigger?.name, 'anchored');
});

test('thread history keeps and resolves the mentions inside earlier messages', async () => {
  const client = {
    ...fakeClient({ users: { U0HIST001: 'Sam Author', U0HIST002: 'Robin Mentioned' } }),
    conversations: {
      replies: async () => ({
        messages: [
          { ts: '100.000', user: 'U0HIST001', text: `<@${BOT}> ask <@U0ALEX123|Alex P.> and <@U0HIST002> about the migration` },
          { ts: '101.000', user: 'U0HIST001', text: 'any news?' },
        ],
      }),
    },
  };

  const history = await fetchThreadHistory(client, { channel: 'C1', thread_ts: '100.000', ts: '101.000' }, BOT);
  const opener = history.find((m) => String(m.content || '').includes('migration'));
  assert.ok(opener, 'opener should be in the history');
  assert.equal(opener.content, 'ask @Alex P. (U0ALEX123) and @Robin Mentioned (U0HIST002) about the migration');
  assert.doesNotMatch(opener.content, new RegExp(BOT));
});
