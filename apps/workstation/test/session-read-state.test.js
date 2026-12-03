import test from 'node:test';
import assert from 'node:assert/strict';
import { compareRecentSessions, compareWaitingSessions } from '@assistflow/shared';
import { loadTypeScript } from './load-typescript.js';

const { hasUnreadMessages, advanceSeenMessages } = await loadTypeScript(new URL('../src/ui/sessionReadState.ts', import.meta.url));
const session = (id, messageId, count = 80) => ({ sessionId: id, status: 'assigned', lastMessageId: messageId, messageCount: count });

test('热窗口仍为80条时，新消息ID使会话变为未读', () => {
  const before = session('a', 'm80');
  const seen = advanceSeenMessages([before], {}, 'a');
  assert.equal(hasUnreadMessages(session('a', 'm81'), seen.a), true);
  const next = advanceSeenMessages([session('a', 'm81')], seen, 'a');
  assert.equal(hasUnreadMessages(session('a', 'm81'), next.a), false);
});

test('离开会话页再挂载，持久化基线保留未查看的新消息', () => {
  const seen = advanceSeenMessages([session('a', 'm80')], {}, 'a');
  const restored = JSON.parse(JSON.stringify(seen));
  const next = advanceSeenMessages([session('a', 'm81')], restored, null);
  assert.equal(next, restored);
  assert.equal(hasUnreadMessages(session('a', 'm81'), next.a), true);
});

test('初次发现会话不制造未读，已查看快照不会反复更新基线', () => {
  const s = session('a', 'm1', 1);
  assert.equal(hasUnreadMessages(s, undefined), false);
  const seen = advanceSeenMessages([s], {}, null);
  assert.equal(advanceSeenMessages([s], seen, 'a'), seen);
});

test('旧数字基线兼容，迁移时不会吞掉原有未读', () => {
  const seen = advanceSeenMessages([session('a', 'm5', 5), session('b', 'm8', 8)], { a: 4, b: 8 }, null);
  assert.equal(seen.a, 4);
  assert.deepEqual(seen.b, { messageId: 'm8', count: 8 });
  assert.equal(hasUnreadMessages(session('a', 'm5', 5), seen.a), true);
  assert.equal(hasUnreadMessages({ ...session('a', 'm5', 5), status: 'closed' }, seen.a), false);
});

test('列表和总览共用紧急优先排序，同时间按ID稳定排序', () => {
  const make = (id, updatedAt, urgent = false) => ({ sessionId: id, updatedAt, workflow: { ticket: { priority: urgent ? 'high' : 'normal' } } });
  const sessions = [make('new', '2026-12-03T10:00:00Z'), make('urgent', '2026-12-03T09:00:00Z', true), make('a', '2026-12-03T10:00:00Z')];
  assert.deepEqual([...sessions].sort(compareWaitingSessions).map(s => s.sessionId), ['urgent', 'a', 'new']);
  assert.deepEqual([...sessions].sort(compareRecentSessions).map(s => s.sessionId), ['a', 'new', 'urgent']);
});
