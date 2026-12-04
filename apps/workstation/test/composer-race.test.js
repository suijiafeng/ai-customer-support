import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// 执行实际 Composer 的事件处理器；用内存 hook 宿主控制提交与 Promise 的先后顺序。
// 不需要 DOM、浏览器或新增测试依赖。运行：node --test apps/workstation/test/composer-race.test.js
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sourcePath = process.env.COMPOSER_TEST_SOURCE || path.join(__dirname, '../src/components/Composer.tsx');
const compile = (file) => ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true },
}).outputText;
const componentSource = compile(sourcePath);
const draftsSource = compile(path.join(__dirname, '../src/ui/drafts.ts'));
const equalDeps = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
};
const imageFile = (name) => ({ name, type: 'image/png', size: 100 });
const imageData = (name) => ({ id: name, name, type: 'image/png', dataUrl: `data:image/png;base64,${name}` });

function createComposer() {
  const slots = [], requests = [], reads = [], callbacks = [], toasts = [], focus = [];
  const storage = new Map(), frames = new Map();
  let cursor = 0, frameId = 0, dirty = true, mounted = true, lateWrites = 0;
  let layoutEffects = [], passiveEffects = [], tree;
  let props = { sessionId: 'A', agent: { id: 'agent-1', name: '客服' }, onSent: (messages) => callbacks.push({ session: 'A', messages }) };

  const effect = (callback, deps, layout) => {
    const index = cursor++;
    const slot = slots[index] || (slots[index] = { kind: 'effect' });
    if (!equalDeps(slot.deps, deps)) {
      slot.deps = deps;
      (layout ? layoutEffects : passiveEffects).push(() => {
        slot.cleanup?.();
        slot.cleanup = callback();
      });
    }
  };
  const react = {
    createElement: (type, attributes, ...children) => ({ type, props: { ...attributes, children } }),
    Fragment: Symbol('fragment'),
    useState(initial) {
      const index = cursor++;
      if (!slots[index]) slots[index] = { value: typeof initial === 'function' ? initial() : initial };
      return [slots[index].value, (update) => {
        if (!mounted) { lateWrites += 1; return; }
        const next = typeof update === 'function' ? update(slots[index].value) : update;
        if (!Object.is(next, slots[index].value)) { slots[index].value = next; dirty = true; }
      }];
    },
    useRef(initial) {
      const index = cursor++;
      return slots[index] || (slots[index] = { current: initial });
    },
    useCallback(callback, deps) {
      const index = cursor++;
      if (!slots[index] || !equalDeps(slots[index].deps, deps)) slots[index] = { value: callback, deps };
      return slots[index].value;
    },
    useEffect: (callback, deps) => effect(callback, deps, false),
    useLayoutEffect: (callback, deps) => effect(callback, deps, true),
    useSyncExternalStore(subscribe, getSnapshot) {
      const [, invalidate] = react.useState(0);
      react.useLayoutEffect(() => subscribe(() => invalidate((value) => value + 1)), [subscribe]);
      return getSnapshot();
    },
  };
  class ApiError extends Error {
    constructor(message, status) { super(message); this.status = status; }
  }
  const api = {
    ApiError, MAX_ATTACHMENTS: 4, MAX_IMAGE_BYTES: 750 * 1024,
    normalizeMessages: (messages) => messages,
    requestJson(url, options) {
      const pending = deferred();
      requests.push({ url, body: JSON.parse(options.body), ...pending });
      return pending.promise;
    },
    fileToDataUrl(file) {
      const pending = deferred();
      reads.push({ file, ...pending });
      return pending.promise;
    },
  };
  const globals = {
    window: { sessionStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) } },
    document: { addEventListener() {}, removeEventListener() {} },
    requestAnimationFrame: (callback) => { frames.set(++frameId, callback); return frameId; },
    cancelAnimationFrame: (id) => frames.delete(id),
  };
  function evaluate(source, imports) {
    const module = { exports: {} };
    vm.runInNewContext(source, { ...globals, module, exports: module.exports, require: (name) => {
      if (!(name in imports)) throw new Error(`Unexpected import: ${name}`);
      return imports[name];
    } });
    return module.exports;
  }
  const drafts = evaluate(draftsSource, {});
  const { default: Composer } = evaluate(componentSource, {
    react: { __esModule: true, default: react, ...react },
    '../api.js': api,
    '../ui/feedback.js': { showToast: (...args) => toasts.push(args) },
    '../ui/drafts.js': drafts,
    '../ui/Icon.js': { default() {} },
    './EmojiPicker.js': { default() {} },
  });
  const nodes = () => {
    const found = [];
    const visit = (node) => {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node || typeof node !== 'object') return;
      found.push(node);
      visit(node.props?.children);
    };
    visit(tree);
    return found;
  };
  const find = (predicate) => {
    const node = nodes().find(predicate);
    assert.ok(node, 'Expected Composer control is rendered');
    return node;
  };
  const textarea = () => find((node) => node.type === 'textarea');
  const sendButton = () => find((node) => node.type === 'button' && node.props.className?.startsWith('send-btn'));
  const flush = () => {
    for (let turn = 0; dirty; turn += 1) {
      assert.ok(turn < 30, 'Hook render settles');
      dirty = false; cursor = 0; layoutEffects = []; passiveEffects = [];
      tree = Composer(props);
      for (const node of nodes()) {
        if (node.props?.ref && !node.props.ref.current) node.props.ref.current = { contains: () => false, focus: () => focus.push(props.sessionId) };
      }
      layoutEffects.forEach((run) => run());
      passiveEffects.forEach((run) => run());
    }
  };
  flush();
  return {
    requests, reads, callbacks, toasts, focus, ApiError, flush,
    draft: (session, agent = 'agent-1') => drafts.loadDraft(agent, session),
    text: () => textarea().props.value,
    busy: () => sendButton().props['aria-busy'],
    attachments: () => nodes().filter((node) => node.type === 'img').map((node) => node.props.alt),
    changeText(value) { textarea().props.onChange({ target: { value } }); flush(); },
    switchTo(sessionId, agentId = 'agent-1') {
      props = { sessionId, agent: { id: agentId, name: '客服' }, onSent: (messages) => callbacks.push({ session: sessionId, messages }) };
      dirty = true; flush();
    },
    send() { const pending = sendButton().props.onClick(); flush(); return pending; },
    pick(file) { find((node) => node.type === 'input' && node.props.type === 'file').props.onChange({ target: { files: [file], value: file.name } }); flush(); },
    paste(file) { textarea().props.onPaste({ clipboardData: { items: [{ type: file.type, getAsFile: () => file }] }, preventDefault() {} }); flush(); },
    async completeRead(index) { reads[index].resolve(imageData(reads[index].file.name)); await new Promise(setImmediate); flush(); },
    flushFrames() { const pending = [...frames.values()]; frames.clear(); pending.forEach((callback) => callback()); },
    unmount() { for (const slot of slots) if (slot?.kind === 'effect') slot.cleanup?.(); mounted = false; },
    lateWrites: () => lateWrites,
  };
}

test('A 发送结束不能清掉 B 草稿、结束 B 的发送状态或注入 A 消息', async () => {
  const app = createComposer();
  app.changeText('A 的回复');
  const sendingA = app.send();
  app.switchTo('B');
  app.changeText('B 的回复');
  const sendingB = app.send();
  assert.equal(app.requests.length, 2);
  assert.equal(app.requests[0].url, '/api/sessions/A/messages');
  assert.equal(app.requests[1].body.content, 'B 的回复');
  app.flushFrames(); app.focus.length = 0;

  app.requests[0].resolve({ messages: [{ id: 'A-response' }] });
  await sendingA; app.flush(); app.flushFrames();
  assert.equal(app.text(), 'B 的回复');
  assert.equal(app.draft('B'), 'B 的回复');
  assert.equal(app.draft('A'), '');
  assert.equal(app.busy(), true);
  assert.equal(app.callbacks.length, 0);
  assert.deepEqual(app.focus, []);

  app.requests[1].resolve({ messages: [{ id: 'B-response' }] });
  await sendingB; app.flush();
  assert.equal(app.text(), '');
  assert.equal(app.draft('B'), '');
  assert.equal(app.busy(), false);
  assert.equal(app.callbacks[0].session, 'B');
});

test('A → B → A 后旧请求不能清掉重新编辑的 A 草稿', async () => {
  const app = createComposer();
  app.changeText('已提交的内容');
  const sending = app.send();
  app.switchTo('B'); app.switchTo('A');
  app.changeText('返回后新写的内容');
  app.requests[0].resolve({ messages: [] });
  await sending; app.flush();
  assert.equal(app.text(), '返回后新写的内容');
  assert.equal(app.draft('A'), '返回后新写的内容');
  assert.equal(app.callbacks.length, 0);
});

test('切换客服身份后旧请求仅清理原客服的草稿', async () => {
  const app = createComposer();
  app.changeText('客服一的内容');
  const sending = app.send();
  app.switchTo('A', 'agent-2');
  app.changeText('客服二的内容');
  app.requests[0].resolve({ messages: [] });
  await sending; app.flush();
  assert.equal(app.text(), '客服二的内容');
  assert.equal(app.draft('A', 'agent-1'), '');
  assert.equal(app.draft('A', 'agent-2'), '客服二的内容');
});

test('关闭后发送可完成，但不能更新已卸载的输入区或抢焦点', async () => {
  const app = createComposer();
  app.changeText('关闭前发送');
  const sending = app.send();
  app.unmount();
  app.requests[0].resolve({ messages: [] });
  await sending; app.flushFrames();
  assert.equal(app.draft('A'), '');
  assert.equal(app.callbacks.length, 0);
  assert.equal(app.lateWrites(), 0);
  assert.deepEqual(app.focus, []);
});

test('文件选择与剪贴板的延迟图片不能跨会话或跨代次进入新草稿', async () => {
  const app = createComposer();
  app.pick(imageFile('A-file'));
  app.paste(imageFile('A-paste'));
  app.switchTo('B');
  await app.completeRead(0);
  assert.deepEqual(app.attachments(), []);
  app.switchTo('A');
  await app.completeRead(1);
  assert.deepEqual(app.attachments(), []);
  app.paste(imageFile('A-current'));
  await app.completeRead(2);
  assert.deepEqual(app.attachments(), ['A-current']);
});

test('切回会话会恢复未发送的图片，各会话和客服的图片草稿互不影响', async () => {
  const app = createComposer();
  app.paste(imageFile('A-image')); await app.completeRead(0);
  app.switchTo('B');
  assert.deepEqual(app.attachments(), []);
  app.pick(imageFile('B-image')); await app.completeRead(1);
  app.switchTo('A', 'agent-2');
  assert.deepEqual(app.attachments(), []);
  app.switchTo('A');
  assert.deepEqual(app.attachments(), ['A-image']);
  app.switchTo('B');
  assert.deepEqual(app.attachments(), ['B-image']);
});

test('发送中切走再回来不能重复发送，成功后只清理本次发送的图片', async () => {
  const app = createComposer();
  app.paste(imageFile('sent-image')); await app.completeRead(0);
  const sending = app.send();
  app.switchTo('B');
  app.pick(imageFile('B-image')); await app.completeRead(1);
  app.switchTo('A');
  assert.equal(app.busy(), true);
  assert.deepEqual(app.attachments(), ['sent-image']);
  await app.send();
  assert.equal(app.requests.length, 1);
  app.paste(imageFile('new-image')); await app.completeRead(2);
  app.requests[0].resolve({ messages: [] });
  await sending; app.flush();
  assert.equal(app.busy(), false);
  assert.deepEqual(app.attachments(), ['new-image']);
  assert.equal(app.callbacks.length, 0);
  app.switchTo('B');
  assert.deepEqual(app.attachments(), ['B-image']);
});

test('发送期间继续编辑的文字和新附件不被成功响应删除', async () => {
  const app = createComposer();
  app.changeText('第一条回复');
  app.pick(imageFile('sent-image')); await app.completeRead(0);
  const sending = app.send();
  app.changeText('下一条草稿');
  app.paste(imageFile('next-image')); await app.completeRead(1);
  assert.equal(app.requests[0].body.attachments[0].name, 'sent-image');
  app.requests[0].resolve({ messages: [] });
  await sending; app.flush();
  assert.equal(app.text(), '下一条草稿');
  assert.equal(app.draft('A'), '下一条草稿');
  assert.deepEqual(app.attachments(), ['next-image']);
  assert.equal(app.busy(), false);
});

test('当前会话 409 保留文字与附件并允许重试，旧会话失败不干扰新会话', async () => {
  const app = createComposer();
  app.changeText('保留待重试');
  app.pick(imageFile('retry-image')); await app.completeRead(0);
  const sending = app.send();
  app.requests[0].reject(new app.ApiError('conflict', 409));
  await sending; app.flush();
  assert.equal(app.text(), '保留待重试');
  assert.equal(app.draft('A'), '保留待重试');
  assert.deepEqual(app.attachments(), ['retry-image']);
  assert.equal(app.busy(), false);
  assert.match(app.toasts[0][0], /草稿/);
  const retry = app.send();
  app.switchTo('B'); app.changeText('B 的草稿');
  app.requests[1].reject(new Error('network failure'));
  await retry; app.flush();
  assert.equal(app.toasts.length, 1);
  assert.equal(app.text(), 'B 的草稿');
  assert.equal(app.draft('A'), '保留待重试');
  assert.equal(app.busy(), false);
  app.switchTo('A');
  assert.deepEqual(app.attachments(), ['retry-image']);
});
