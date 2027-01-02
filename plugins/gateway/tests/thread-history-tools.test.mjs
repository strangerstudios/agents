import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTools, MAX_THREAD_MESSAGES_TOOL_CHARS } from '../src/runtime/tools.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

function buildToolsForHistory(dbPath, context = {}) {
  return buildTools({
    context: { platform: 'slack', workspace: 'test', ...context },
    profile: { can_use_tools: true },
    deployment: {
      deployment: { id: 'test' },
      history: { db_path: dbPath },
      memory: {},
    },
    acl: { tools: { enabled: true, allow: ['*'] } },
    onToolEvent: async () => {},
  });
}

function makeDbPath() {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-history-'));
  return join(dir, 'history.sqlite');
}

function seedThreadMessages(dbPath, messages) {
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform TEXT NOT NULL,
        workspace TEXT,
        channel_id TEXT,
        channel_name TEXT,
        thread_id TEXT,
        user_id TEXT NOT NULL,
        user_name TEXT,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);
    const insert = db.prepare(`
      INSERT INTO messages (
        platform, workspace, channel_id, channel_name, thread_id,
        user_id, user_name, role, content, timestamp
      ) VALUES ('slack', 'test', 'C_TEST_001', 'test-channel', ?, ?, ?, ?, ?, ?)
    `);
    const insertMany = db.transaction((rows) => {
      for (const message of rows) {
        insert.run(
          message.threadId,
          message.userId,
          message.userName,
          message.role,
          message.content,
          message.timestamp,
        );
      }
    });
    insertMany(messages);
  } finally {
    db.close();
  }
}

test('get_thread_messages keeps long single-message table content beyond 500 chars', async () => {
  const dbPath = makeDbPath();
  const threadId = 'thread-1';
  const rows = Array.from({ length: 45 }, (_, index) => `Row ${index + 1} | value ${index + 1}`).join('\n');

  seedThreadMessages(dbPath, [{
    threadId,
    userId: 'U1',
    userName: 'Alex',
    role: 'user',
    content: `Story table\n${rows}`,
    timestamp: '2026-07-28 09:00:00',
  }]);

  const tools = buildToolsForHistory(dbPath);
  const result = await tools.get_thread_messages.execute({ threadId });

  assert.match(result, /Row 1 \| value 1/);
  assert.match(result, /Row 30 \| value 30/);
  assert.match(result, /Row 45 \| value 45/);
  assert.doesNotMatch(result, /\.\.\. \(thread content truncated\)/);
});

test('get_thread_messages still applies a whole-thread cap with an explicit truncation marker', async () => {
  const dbPath = makeDbPath();
  const threadId = 'thread-2';
  const longBlock = 'x'.repeat(18000);

  seedThreadMessages(dbPath, [
    {
      threadId,
      userId: 'U1',
      userName: 'Alex',
      role: 'user',
      content: 'oldest message that should be omitted once the thread budget is exhausted',
      timestamp: '2026-07-28 08:59:59',
    },
    {
      threadId,
      userId: 'U1',
      userName: 'Alex',
      role: 'user',
      content: longBlock,
      timestamp: '2026-07-28 09:00:00',
    },
    {
      threadId,
      userId: 'U2',
      userName: 'Sam',
      role: 'user',
      content: longBlock,
      timestamp: '2026-07-28 09:00:01',
    },
    {
      threadId,
      userId: 'U3',
      userName: 'Assistant',
      role: 'assistant',
      content: 'newest message that must survive the thread budget',
      timestamp: '2026-07-28 09:00:02',
    },
  ]);

  const tools = buildToolsForHistory(dbPath);
  const result = await tools.get_thread_messages.execute({ threadId });

  assert.match(result, /\.\.\. \(thread content truncated\)/);
  assert.match(result, /^\.\.\. \(earlier thread messages omitted\)/);
  assert.match(result, /newest message that must survive the thread budget$/);
  assert.doesNotMatch(result, /oldest message that should be omitted/);
  assert.ok(result.length <= MAX_THREAD_MESSAGES_TOOL_CHARS);
});

test('get_thread_messages keeps the newest message after a long early paste', async () => {
  const dbPath = makeDbPath();
  const threadId = 'thread-3';

  seedThreadMessages(dbPath, [
    {
      threadId,
      userId: 'U1',
      userName: 'Alex',
      role: 'user',
      content: 'y'.repeat(30000),
      timestamp: '2026-07-28 09:00:00',
    },
    {
      threadId,
      userId: 'U2',
      userName: 'Sam',
      role: 'user',
      content: 'short recent ask',
      timestamp: '2026-07-28 09:00:01',
    },
  ]);

  const tools = buildToolsForHistory(dbPath);
  const result = await tools.get_thread_messages.execute({ threadId });

  assert.match(result, /\] Sam: short recent ask$/);
  assert.match(result, /\] Alex: y+\.\.\. \(thread content truncated\)/);
  assert.doesNotMatch(result, /earlier thread messages omitted/);
  assert.ok(result.length <= MAX_THREAD_MESSAGES_TOOL_CHARS);
});

test('get_thread_messages never exceeds the whole-thread ceiling', async () => {
  const dbPath = makeDbPath();
  const threadId = 'thread-4';
  const messages = Array.from({ length: 200 }, (_, index) => ({
    threadId,
    userId: `U${index % 3}`,
    userName: `User ${index % 3}`,
    role: 'user',
    content: `message ${index} `.repeat(15 + (index % 7)),
    timestamp: `2026-07-28 09:${String(Math.floor(index / 60)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}`,
  }));
  seedThreadMessages(dbPath, messages);

  const tools = buildToolsForHistory(dbPath);
  const result = await tools.get_thread_messages.execute({ threadId, limit: 200 });

  assert.ok(result.length <= MAX_THREAD_MESSAGES_TOOL_CHARS, `length ${result.length}`);
  assert.match(result, /^\.\.\. \(earlier thread messages omitted\)/);
  assert.match(result, /message 199 $/);
});
