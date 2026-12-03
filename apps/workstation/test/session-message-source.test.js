import test from 'node:test';
import assert from 'node:assert/strict';
import { loadTypeScript } from './load-typescript.js';

const { createSessionMessageSource } = await loadTypeScript(
  new URL('../src/hooks/sessionMessageSource.ts', import.meta.url),
);

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

class FakeStream {
  readyState = 0;
  closed = false;
  handlers = new Map();
  addEventListener(type, callback) { this.handlers.set(type, callback); }
  close() { this.closed = true; this.readyState = 2; }
  open() { this.readyState = 1; this.onopen?.({}); }
  emit(type, data) { this.handlers.get(type)?.({ data: JSON.stringify(data) }); }
  fail() { this.readyState = 2; this.onerror?.({}); }
}

function fixture(label, onChange = () => {}) {
  const history = [];
  const tickets = [];
  const streams = [];
  const snapshots = [];
  let authChecks = 0;
  const source = createSessionMessageSource({
    fetchHistory: () => { const request = deferred(); history.push(request); return request.promise; },
    fetchTicket: () => { const request = deferred(); tickets.push(request); return request.promise; },
    openStream: () => { const stream = new FakeStream(); streams.push(stream); return stream; },
    mergeMessages: (messages) => messages.map((content) => `${label}:${content}`),
    isAccessError: (error) => error?.status === 403 || error?.status === 401,
    onAuthRecheck: () => { authChecks += 1; },
    onChange: (state) => { snapshots.push(state); onChange(state); },
  });
  source.start();
  return { source, history, tickets, streams, snapshots, get authChecks() { return authChecks; } };
}

test('A 的历史和取票晚于 B 返回时，不覆盖 B，也不建立旧 A 的流', async (t) => {
  let visible;
  const a = fixture('A', (state) => { visible = state; });
  a.source.dispose();
  const b = fixture('B', (state) => { visible = state; });
  t.after(() => b.source.dispose());
  b.history[0].resolve(['current']);
  b.tickets[0].resolve('B-ticket');
  await flush();
  b.streams[0].open();
  a.history[0].resolve(['stale']);
  a.tickets[0].resolve('A-ticket');
  await flush();
  assert.deepEqual(visible.messages, ['B:current']);
  assert.equal(visible.status, 'ready');
  assert.equal(visible.connection, 'synced');
  assert.equal(a.streams.length, 0);
  assert.equal(b.streams[0].closed, false);
});

test('切换后旧 SSE 的 session、revoked、error 回调不会影响新会话', async (t) => {
  let visible;
  const a = fixture('A', (state) => { visible = state; });
  a.tickets[0].resolve('A-ticket');
  await flush();
  const oldStream = a.streams[0];
  a.source.dispose();
  const b = fixture('B', (state) => { visible = state; });
  t.after(() => b.source.dispose());
  b.tickets[0].resolve('B-ticket');
  b.history[0].resolve(['current']);
  await flush();
  b.streams[0].open();
  oldStream.emit('session', { messages: ['stale'] });
  oldStream.emit('revoked', { reason: 'account_changed' });
  oldStream.fail();
  assert.deepEqual(visible.messages, ['B:current']);
  assert.equal(visible.connection, 'synced');
  assert.equal(b.streams[0].closed, false);
  assert.equal(a.history.length, 1, '旧流不能启动权限探测或重连');
  assert.equal(a.authChecks, 0);
});

test('A → B → A 后，第一次 A 的 reload 和发送结果仍然失效', async (t) => {
  let visible;
  const first = fixture('A', (state) => { visible = state; });
  const reload = first.source.reload();
  first.source.dispose();
  const b = fixture('B', (state) => { visible = state; });
  b.source.dispose();
  const latest = fixture('A', (state) => { visible = state; });
  t.after(() => latest.source.dispose());
  latest.history[0].resolve(['latest']);
  await flush();
  first.history[0].resolve(['old history']);
  first.history[1].resolve(['old reload']);
  await reload;
  first.source.applyServer(['old send']);
  await first.source.reload();
  assert.deepEqual(visible.messages, ['A:latest']);
  assert.equal(first.history.length, 2, '已销毁订阅不能新增请求');
});

test('SSE 已提供最新消息后，迟到的历史成功和失败都不能回退内容或状态', async (t) => {
  const a = fixture('A');
  t.after(() => a.source.dispose());
  a.tickets[0].resolve('ticket');
  await flush();
  a.streams[0].emit('session', { messages: ['live'] });
  a.history[0].resolve(['old snapshot']);
  await flush();
  assert.deepEqual(a.snapshots.at(-1).messages, ['A:live']);
  const reload = a.source.reload();
  a.streams[0].emit('session', { messages: ['newer live'] });
  a.history[1].reject(new Error('late network failure'));
  await reload;
  assert.deepEqual(a.snapshots.at(-1).messages, ['A:newer live']);
  assert.equal(a.snapshots.at(-1).status, 'ready');
});

test('旧会话的权限探测晚到 403，不会撤销当前会话', async (t) => {
  let visible;
  const a = fixture('A', (state) => { visible = state; });
  a.tickets[0].resolve('ticket');
  await flush();
  a.streams[0].fail();
  assert.equal(a.history.length, 2);
  a.source.dispose();
  const b = fixture('B', (state) => { visible = state; });
  t.after(() => b.source.dispose());
  b.history[0].resolve(['current']);
  b.tickets[0].resolve('ticket');
  await flush();
  b.streams[0].open();
  a.history[1].reject({ status: 403 });
  await flush();
  assert.equal(visible.connection, 'synced');
  assert.equal(b.streams[0].closed, false);
});

test('当前会话被撤权后停止取票和重试，保持 revoked 状态', async (t) => {
  const a = fixture('A');
  t.after(() => a.source.dispose());
  a.history[0].reject({ status: 403 });
  a.tickets[0].resolve('late ticket');
  await flush();
  await a.source.reload();
  a.source.applyServer(['stale send']);
  assert.equal(a.snapshots.at(-1).connection, 'revoked');
  assert.equal(a.streams.length, 0);
  assert.equal(a.history.length, 1);
});

test('当前会话断线后正常换票重连，旧连接失效且卸载会取消待执行的重连', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const a = fixture('A');
  t.after(() => a.source.dispose());
  a.history[0].resolve(['initial']);
  a.tickets[0].resolve('first ticket');
  await flush();
  const firstStream = a.streams[0];
  firstStream.open();
  firstStream.fail();
  assert.equal(a.snapshots.at(-1).connection, 'reconnecting');
  a.history[1].resolve([]);
  await flush();
  t.mock.timers.tick(1000);
  a.tickets[1].resolve('fresh ticket');
  await flush();
  a.streams[1].open();
  a.streams[1].emit('session', { messages: ['reconnected'] });
  firstStream.emit('revoked', { reason: 'account_changed' });
  assert.deepEqual(a.snapshots.at(-1).messages, ['A:reconnected']);
  assert.equal(a.snapshots.at(-1).connection, 'synced');
  assert.equal(a.authChecks, 0);
  a.streams[1].fail();
  a.history[2].resolve([]);
  await flush();
  a.source.dispose();
  t.mock.timers.tick(30000);
  await flush();
  assert.equal(a.tickets.length, 2, '卸载后不得再换票');
});
