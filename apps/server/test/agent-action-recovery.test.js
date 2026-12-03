import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatService } from '../dist/chat/chat.service.js';
import { SessionsService } from '../dist/sessions/sessions.service.js';
import { AgentService } from '../dist/agent/agent.service.js';
import { AgentActionService } from '../dist/agent/actions.js';
import { AgentAuditService } from '../dist/agent/audit.js';
import { toVisitorChatResponse } from '../dist/sessions/visitor-view.js';

const card = (status = 'pending') => ({ id: 'old-action', tool: 'change_address', title: '确认修改收货地址', summary: '修改演示订单地址', status, demo: true });

function harness(savedCard = card()) {
  const persisted = new Map();
  const store = { saveSession() {}, saveConversation(id, messages) { persisted.set(id, structuredClone(messages)); } };
  const sessions = new SessionsService(store);
  sessions.setSession({ ...sessions.createEmptySession('v-0001'), tenantKey: 'tenant' });
  sessions.setConversation('v-0001', [sessions.createMessage({ role: 'assistant', actor: 'ai', content: '操作摘要', ...(savedCard ? { agentAction: savedCard } : {}) })]);
  const actions = new AgentActionService();
  const ai = { provider: 'local', getActiveModel: () => 'local', clientForModel: () => null };
  const agent = new AgentService({}, actions, new AgentAuditService(), ai);
  const notifications = [];
  const chat = new ChatService(ai, {}, sessions, {}, { notify(id) { notifications.push(id); } }, {}, agent);
  const decide = (actionId = 'old-action', decision = 'confirm') => chat.runExclusive('v-0001', () => chat.decideAgentAction({ sessionId: 'v-0001', actionId, decision }));
  return { chat, decide, sessions, actions, persisted, notifications };
}

test('动作内存丢失后，持久化待确认卡转为明确失败并只追加一次说明', async () => {
  const h = harness();
  const first = await h.decide();
  assert.equal(first.action.status, 'failed');
  assert.match(first.reply, /失效/);
  assert.equal(h.persisted.get('v-0001')[0].agentAction.status, 'failed');
  const count = first.messages.length;
  const second = await h.decide();
  assert.equal(second.alreadyHandled, true);
  assert.equal(second.action.status, 'failed');
  assert.equal(second.messages.length, count);
  assert.equal(h.notifications.length, 1);
});

test('丢失的待确认卡取消也结束等待，不误报订单已修改或已取消', async () => {
  const h = harness();
  const result = await h.decide('old-action', 'cancel');
  assert.equal(result.action.status, 'failed');
  assert.match(result.reply, /核对订单结果/);
});

test('重启后已完成卡仍幂等，不能再次执行或追加消息', async () => {
  const h = harness(card('done'));
  const result = await h.decide();
  assert.equal(result.alreadyHandled, true);
  assert.equal(result.messages.length, 1);
  assert.equal(result.action.status, 'done');
  assert.equal(h.notifications.length, 0);
});

test('未知或不属于当前会话的动作返回404，不污染聊天记录', async () => {
  const h = harness();
  await assert.rejects(h.decide('unknown'), error => error.getStatus() === 404 && error.getResponse().error === 'action_not_found');
  assert.equal(h.sessions.getMessages('v-0001').length, 1);
  assert.equal(h.notifications.length, 0);
});

test('卡已滑出消息窗口，办理和幂等响应仍携带动作终态', async () => {
  const h = harness(null);
  const action = h.actions.create({ sessionId: 'v-0001', tool: 'change_address', title: '确认修改地址', summary: '修改演示地址', demo: true, args: { orderId: 'DEMO-000101', address: '上海市徐汇区测试路99号' } });
  const first = await h.decide(action.id);
  assert.equal(first.action.status, 'done');
  assert.equal(first.messages.some(m => m.agentAction?.id === action.id), false);
  const repeated = await h.decide(action.id);
  assert.equal(repeated.alreadyHandled, true);
  assert.equal(repeated.action.status, 'done');
});

test('顶层动作响应严格过滤内部工具、会话与参数', () => {
  const result = toVisitorChatResponse({ sessionId: 's', messages: [], action: { ...card('done'), sessionId: 's', args: { secret: 'private-address' } } });
  assert.deepEqual(Object.keys(result.action).sort(), ['demo', 'id', 'status', 'summary', 'title']);
  assert.equal(JSON.stringify(result).includes('private-address'), false);
});
