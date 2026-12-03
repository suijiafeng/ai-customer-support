import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import * as shared from '../../../packages/shared/dist/index.js';

// 运行实际 TS hook / API，只替换 React 的 hooks 容器与浏览器 I/O。
// 不新增 renderer 或 DOM 依赖；用受控 Promise 检查请求完成顺序，而非复制业务实现。
function loadTs(relativePath, imports = {}) {
  const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)((specifier) => {
    assert.ok(Object.hasOwn(imports, specifier), 'unexpected dependency: ' + specifier);
    return imports[specifier];
  }, module, module.exports);
  return module.exports;
}

function hookRuntime() {
  const slots = [];
  let cursor = 0;
  let dirty = false;
  let effects = [];
  const same = (a, b) => a?.length === b?.length && a.every((value, index) => Object.is(value, b[index]));
  return {
    react: {
      useState(initial) {
        const index = cursor++;
        if (!slots[index]) {
          const slot = { value: typeof initial === 'function' ? initial() : initial };
          slot.set = (update) => {
            const next = typeof update === 'function' ? update(slot.value) : update;
            if (!Object.is(next, slot.value)) dirty = true;
            slot.value = next;
          };
          slots[index] = slot;
        }
        return [slots[index].value, slots[index].set];
      },
      useRef(initial) {
        const index = cursor++;
        slots[index] ??= { current: initial };
        return slots[index];
      },
      useCallback(callback, deps) {
        const index = cursor++;
        if (!slots[index] || !same(slots[index].deps, deps)) slots[index] = { callback, deps };
        return slots[index].callback;
      },
      useEffect(effect, deps) {
        const index = cursor++;
        if (slots[index] && same(slots[index].deps, deps)) return;
        const previous = slots[index];
        slots[index] = { deps, cleanup: previous?.cleanup };
        effects.push(() => {
          slots[index].cleanup?.();
          slots[index].cleanup = effect();
        });
      },
    },
    render(hook, props) {
      let result;
      let passes = 0;
      do {
        assert.ok(passes++ < 30, 'hook render should settle');
        dirty = false;
        cursor = 0;
        result = hook(props);
        const pending = effects;
        effects = [];
        for (const effect of pending) effect();
      } while (dirty);
      return result;
    },
    unmount() { for (const slot of slots) slot.cleanup?.(); },
  };
}

function fakeStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
}

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const streamDone = (data) => new Response('event: done\ndata: ' + JSON.stringify(data) + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
const session = (status = 'bot', second = 1) => ({ status, updatedAt: '2026-01-01T00:00:' + String(second).padStart(2, '0') + '.000Z' });
const serverMessage = (id, content, extra = {}) => ({
  id, content, actor: 'ai', role: 'assistant', attachments: [], createdAt: '2026-01-01T00:00:01.000Z', ...extra,
});
const card = (status = 'pending') => ({ id: 'action-1', title: '确认修改地址', summary: '演示订单 DEMO-P00101', status, demo: true });
const cardMessage = (status = 'pending') => serverMessage('card-1', '请核对后确认', { agentAction: card(status) });
const image = (id) => ({ id, name: id + '.png', type: 'image/png', dataUrl: 'data:image/png;base64,' + id });

function harness(t, { initial = { session: session(), messages: [] }, request, storedMessages = [] } = {}) {
  const storage = fakeStorage();
  for (const [site, id] of [['site-a', 'v-aaaaaa'], ['site-b', 'v-bbbbbb'], ['site-c', 'v-cccccc']]) {
    storage.setItem('assistflow.visitor.' + site, id);
    storage.setItem('assistflow:vt:' + id, 'token-1');
  }
  shared.createMessageArchive(storage, 'assistflow.history').merge('v-aaaaaa', storedMessages);
  const events = [];
  class FakeEventSource {
    static CLOSED = 2;
    readyState = 0;
    listeners = new Map();
    constructor(url) { this.url = url; events.push(this); }
    close() { this.readyState = 2; }
    addEventListener(name, listener) { this.listeners.set(name, listener); }
    emit(data) { this.listeners.get('session')?.({ data: JSON.stringify(data) }); }
    open() { this.readyState = 1; this.onopen?.(); }
  }
  const requests = [];
  const timers = new Map();
  let timerId = 0;
  const browser = {
    window: {
      localStorage: storage, location: { href: 'https://shop.example.test/item' },
      setTimeout: (callback) => { const id = ++timerId; timers.set(id, callback); return id; },
      clearTimeout: (id) => timers.delete(id),
    },
    EventSource: FakeEventSource,
    requestAnimationFrame: (callback) => { callback(); return 0; },
    fetch: async (url, options = {}) => {
      const call = { url: String(url), path: new URL(url).pathname, ...options, payload: options.body ? JSON.parse(options.body) : undefined };
      requests.push(call);
      const result = request?.(call);
      if (result !== undefined) return result;
      if (call.path.startsWith('/api/sessions/')) return json(initial);
      throw new Error('unexpected request: ' + call.path);
    },
  };
  const previous = new Map(Object.keys(browser).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(browser)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const runtime = hookRuntime();
  const chatApi = loadTs('../../widget/src/chatApi.ts');
  const { useChatSession } = loadTs('../../widget/src/hooks/useChatSession.ts', {
    react: runtime.react,
    '@assistflow/shared': shared,
    '../visitorId.js': loadTs('../../widget/src/visitorId.ts'),
    '../visitorToken.js': loadTs('../../widget/src/visitorToken.ts'),
    '../chatApi.js': chatApi,
  });
  let allowed = true;
  let rateChecks = 0;
  let cleared = 0;
  const props = {
    apiBase: 'https://api.example.test', siteKey: 'site-a', tenantId: 'tenant-a', input: '', pending: [],
    setInput: (value) => { props.input = value; },
    clearPending: () => { props.pending = []; cleared += 1; },
    checkRateLimit: () => { rateChecks += 1; return allowed; },
    startCooldown: () => {},
  };
  const h = {
    storage, requests, events, props,
    get rateChecks() { return rateChecks; },
    get cleared() { return cleared; },
    allowRateLimit(value) { allowed = value; },
    render(changes = {}) { Object.assign(props, changes); h.value = runtime.render(useChatSession, props); return h.value; },
    async settle() { await new Promise((resolve) => setImmediate(resolve)); return h.render(); },
    runTimers() { const pending = [...timers.values()]; timers.clear(); for (const callback of pending) callback(); h.render(); },
  };
  t.after(() => {
    runtime.unmount();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  h.render();
  return h;
}

test('重试保留原消息身份、文字与附件；限流/发送中不丢气泡，也不清下一条草稿', async (t) => {
  const retryResponse = deferred();
  let attempts = 0;
  const h = harness(t, { request: ({ path }) => {
    if (path === '/api/chat/stream') return ++attempts === 1 ? json({ error: 'rate_limited' }, 429) : retryResponse.promise;
  } });
  await h.settle();
  h.render({ input: '原始问题', pending: [image('original')] });
  await h.value.send();
  h.render();
  const failed = h.value.messages.find((message) => message.status === 'failed');
  assert.ok(failed);
  assert.deepEqual(failed.retryAttachments, [image('original')]);
  h.render({ input: '尚未发送的新草稿', pending: [image('draft')] });
  h.allowRateLimit(false);
  await h.value.retrySend(failed);
  h.render();
  assert.equal(h.value.messages.find((message) => message.id === failed.id)?.status, 'failed');
  assert.equal(attempts, 1);
  h.allowRateLimit(true);
  const retry = h.value.retrySend(failed);
  h.render();
  await h.value.retrySend(failed);
  assert.equal(attempts, 2, 'double retry while sending must not issue a second request');
  assert.equal(h.value.messages.filter((message) => message.id === failed.id).length, 1);
  assert.equal(h.value.messages.find((message) => message.id === failed.id)?.status, 'sending');
  const sends = h.requests.filter(({ path }) => path === '/api/chat/stream');
  assert.equal(sends[0].payload.clientMessageId, sends[1].payload.clientMessageId);
  assert.equal(sends[1].payload.message, '原始问题');
  assert.deepEqual(sends[1].payload.attachments, [image('original')]);
  assert.equal(h.props.input, '尚未发送的新草稿');
  assert.deepEqual(h.props.pending, [image('draft')]);
  retryResponse.resolve(streamDone({ session: session(), visitorToken: 'token-1', messages: [
    serverMessage('server-user', '原始问题', { actor: 'customer', clientMessageId: failed.clientMessageId }),
    serverMessage('server-ai', '回复已收到'),
  ] }));
  await retry;
  await h.settle();
  assert.equal(h.value.messages.filter((message) => message.from === 'customer').length, 1);
  assert.ok(h.value.messages.every((message) => !message.status));
  assert.equal(h.props.input, '尚未发送的新草稿');
});

test('切回 AI 及其失败重试保留控制意图和输入草稿；旧会话状态不倒退', async (t) => {
  let attempts = 0;
  const h = harness(t, {
    initial: { session: session('assigned', 2), messages: [] },
    request: ({ path, payload }) => {
      if (path !== '/api/chat/stream') return undefined;
      if (++attempts === 1) return json({ error: 'rate_limited' }, 429);
      return streamDone({
        session: session('bot', 3), visitorToken: 'token-1',
        messages: [serverMessage('control', payload.message, { actor: 'customer', clientMessageId: payload.clientMessageId })],
      });
    },
  });
  await h.settle();
  assert.equal(h.value.humanAssigned, true);
  h.render({ input: '正在补充的问题', pending: [image('draft')] });
  await h.value.switchToAi();
  h.render();
  const failed = h.value.messages.find((message) => message.status === 'failed');
  assert.ok(failed);
  await h.value.retrySend(failed);
  h.render();
  const calls = h.requests.filter(({ path }) => path === '/api/chat/stream');
  assert.equal(calls.length, 2);
  assert.ok(calls.every(({ payload }) => payload.preferAi === true));
  const payload = calls[1].payload;
  assert.equal(payload.preferAi, true);
  assert.equal(payload.message, '让 AI 先回答');
  assert.deepEqual(payload.attachments, []);
  assert.equal(h.props.input, '正在补充的问题');
  assert.deepEqual(h.props.pending, [image('draft')]);
  assert.equal(h.cleared, 0);
  h.events.at(-1).emit({ session: session('assigned', 2), messages: [] });
  h.render();
  assert.equal(h.value.humanAssigned, false);
});

test('确认响应保留并发发送，顶层 action 更新窗口外原卡，迟到的聊天快照不撤回完成状态', async (t) => {
  const chat = deferred();
  const decision = deferred();
  const h = harness(t, {
    initial: { session: session(), messages: [cardMessage()] },
    request: ({ path }) => path === '/api/chat/stream' ? chat.promise : path === '/api/chat/agent-action' ? decision.promise : undefined,
  });
  await h.settle();
  h.render({ input: '另一个问题' });
  const sending = h.value.send();
  h.render();
  const optimistic = h.value.messages.find((message) => message.status === 'sending');
  const deciding = h.value.decideAction('action-1', 'confirm');
  await h.value.decideAction('action-1', 'confirm');
  assert.equal(h.requests.filter(({ path }) => path === '/api/chat/agent-action').length, 1);
  decision.resolve(json({ session: session('assigned', 3), visitorToken: 'token-1', action: card('done'), messages: [serverMessage('action-result', '已完成')] }));
  await deciding;
  h.render();
  assert.equal(h.value.messages.find((message) => message.id === optimistic.id)?.status, 'sending');
  assert.equal(h.value.messages.filter((message) => !message.actor).length, 2);
  assert.equal(h.value.messages.find((message) => message.id === 'card-1')?.agentAction.status, 'done');
  chat.resolve(streamDone({ session: session('bot', 2), visitorToken: 'token-1', messages: [
    cardMessage('pending'),
    serverMessage('chat-user', '另一个问题', { actor: 'customer', clientMessageId: optimistic.clientMessageId }),
    serverMessage('chat-reply', '聊天回复'),
  ] }));
  await sending;
  h.render();
  assert.equal(h.value.messages.find((message) => message.id === 'card-1')?.agentAction.status, 'done');
  assert.ok(h.value.messages.some((message) => message.id === 'action-result'));
  assert.ok(h.value.messages.every((message) => message.actor));
  assert.equal(h.value.humanAssigned, true);
  assert.equal(shared.createMessageArchive(h.storage, 'assistflow.history').load('v-aaaaaa')[0].agentAction.status, 'done');
});

test('网络失败保留待确认；action_not_found 明确失败并持久化，旧 SSE 不能恢复按钮', async (t) => {
  let missing = false;
  const h = harness(t, {
    initial: { session: session(), messages: [cardMessage()] },
    request: ({ path }) => {
      if (path === '/api/chat/agent-action') return missing ? json({ error: 'action_not_found' }, 404) : Promise.reject(new TypeError('offline'));
    },
  });
  await h.settle();
  await assert.rejects(h.value.decideAction('action-1', 'cancel'), /offline/);
  h.render();
  assert.equal(h.value.messages[0].agentAction.status, 'pending');
  assert.equal(h.value.decidingId, null);
  missing = true;
  await assert.rejects(h.value.decideAction('action-1', 'confirm'), (error) => error.status === 404 && error.code === 'action_not_found');
  h.render();
  assert.deepEqual(h.value.messages[0].agentAction, card('failed'));
  h.events.at(-1).emit({ session: session(), messages: [cardMessage()] });
  h.render();
  assert.deepEqual(h.value.messages[0].agentAction, card('failed'));
  assert.equal(shared.createMessageArchive(h.storage, 'assistflow.history').load('v-aaaaaa')[0].agentAction.status, 'failed');
});

test('旧 activate 的 GET 和已关闭的 SSE 回调均不能污染切换后的会话', async (t) => {
  const reads = new Map([['v-aaaaaa', deferred()], ['v-bbbbbb', deferred()], ['v-cccccc', deferred()]]);
  const h = harness(t, { request: ({ path }) => reads.get(path.split('/').at(-1))?.promise });
  h.render({ siteKey: 'site-b', tenantId: 'tenant-b' });
  reads.get('v-aaaaaa').resolve(json({ session: session('bot'), messages: [serverMessage('old-a', 'A 的消息')] }));
  await h.settle();
  assert.equal(h.value.sessionId, 'v-bbbbbb');
  assert.ok(!h.value.messages.some((message) => message.id === 'old-a'));
  assert.equal(h.events.length, 0, 'stale GET must not create an old subscription');
  reads.get('v-bbbbbb').resolve(json({ session: session('assigned'), messages: [serverMessage('current-b', 'B 的消息')] }));
  await h.settle();
  const oldEvents = h.events.at(-1);
  h.render({ siteKey: 'site-c', tenantId: 'tenant-c' });
  assert.equal(oldEvents.readyState, 2);
  oldEvents.emit({ session: session('assigned', 9), messages: [serverMessage('late-b', 'B 的迟到消息')] });
  oldEvents.open();
  oldEvents.onerror?.();
  h.render();
  assert.ok(!h.value.messages.some((message) => message.id === 'late-b'));
  assert.equal(h.value.connection, 'syncing');
  reads.get('v-cccccc').resolve(json({ session: session(), messages: [serverMessage('current-c', 'C 的消息')] }));
  await h.settle();
  assert.deepEqual(h.value.messages.map((message) => message.id), ['current-c']);
  assert.equal(h.value.humanAssigned, false);
  assert.equal(shared.createMessageArchive(h.storage, 'assistflow.history').load('v-cccccc').length, 1);
});

test('离线刷新先从本地恢复完成卡片及摘要', async (t) => {
  const h = harness(t, {
    storedMessages: [cardMessage('done')],
    request: () => Promise.reject(new TypeError('offline')),
  });
  assert.deepEqual(h.value.messages[0].agentAction, card('done'));
  await h.settle();
  assert.deepEqual(h.value.messages[0].agentAction, card('done'));
});

test('流读取异常不触发一次性接口重复请求，等待同步后才允许重试', async (t) => {
  const h = harness(t, { request: ({ path }) => path === '/api/chat/stream' ? new Response(new ReadableStream({
    pull(controller) { controller.error(new TypeError('socket disconnected')); },
  })) : undefined });
  await h.settle();
  h.render({ input: '已经送出的请求', pending: [image('original')] });
  await h.value.send();
  h.render();
  assert.equal(h.requests.filter(({ path }) => path === '/api/chat').length, 0);
  assert.equal(h.value.messages[0].status, 'sending');
  assert.equal(h.value.messages.length, 1, 'incomplete AI placeholder is removed');
  h.runTimers();
  assert.equal(h.value.messages[0].status, 'failed');
  assert.deepEqual(h.value.messages[0].retryAttachments, [image('original')]);
});

test('访客令牌失效后的单次自动续发保留原附件、幂等键和等待期间的新草稿', async (t) => {
  const oldResponse = deferred();
  let attempts = 0;
  const h = harness(t, { request: ({ path, payload }) => {
    if (path !== '/api/chat/stream') return undefined;
    attempts += 1;
    if (attempts === 1) return oldResponse.promise;
    return streamDone({ session: session(), visitorToken: 'new-session-token', messages: [
      serverMessage('new-user', payload.message, { actor: 'customer', clientMessageId: payload.clientMessageId }),
    ] });
  } });
  await h.settle();
  h.render({ input: '原请求', pending: [image('original')] });
  const first = h.value.send();
  h.render({ input: '等待时新写的草稿', pending: [image('draft')] });
  oldResponse.resolve(json({ error: 'visitor_token_required' }, 403));
  await first;
  await h.settle();
  const calls = h.requests.filter(({ path }) => path === '/api/chat/stream');
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].payload.sessionId, calls[1].payload.sessionId);
  assert.equal(calls[0].payload.clientMessageId, calls[1].payload.clientMessageId);
  assert.equal(calls[1].payload.message, '原请求');
  assert.deepEqual(calls[1].payload.attachments, [image('original')]);
  assert.equal(h.props.input, '等待时新写的草稿');
  assert.deepEqual(h.props.pending, [image('draft')]);
  assert.equal(h.rateChecks, 1);
  assert.ok(h.events.at(-1).url.includes('new-session-token'));
});
