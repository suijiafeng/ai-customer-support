import { Injectable, NotFoundException } from '@nestjs/common';
import { LIMITS } from '@assistflow/shared';
import type { ChatResponse, Message, VisitorInfo, Workflow } from '@assistflow/shared';
import { KeyedLock } from '../common/keyed-lock.js';
import { AiService, type ReplyDeltaHandler } from '../ai/ai.service.js';
import { KnowledgeService } from '../knowledge/knowledge.service.js';
import { detectIntent, detectSentiment, shouldHandoff } from '../rules/rules.js';
import {
  inferVisitorFromSessionId,
  normalizeAttachments,
  normalizeProfile,
  normalizeVisitor,
  parseDevice,
  type ClientMeta,
} from '../common/normalize.js';
import { appConfig } from '../config.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { TicketsService } from '../tickets/tickets.service.js';
import { SessionTicketService } from '../workflow/session-ticket.service.js';
import { WidgetKeysService } from '../widget-keys/widget-keys.service.js';
import { AgentService } from '../agent/agent.service.js';

@Injectable()
export class ChatService {
  constructor(
    private readonly ai: AiService,
    private readonly knowledge: KnowledgeService,
    private readonly sessions: SessionsService,
    private readonly tickets: TicketsService,
    private readonly sessionTicket: SessionTicketService,
    private readonly widgetKeys: WidgetKeysService,
    private readonly agent: AgentService,
  ) {}

  /**
   * 接管态下是否把会话交还 AI：访客主动优先，其次是客服静默超时（HANDOFF_IDLE_RELEASE_MINUTES）。
   * 返回 null 表示继续由人工接待。
   */
  private resolveHandoffRelease(sessionId: string, preferAi: boolean): { reason: string; notice: string } | null {
    if (preferAi) {
      return {
        reason: '访客选择先由 AI 回答',
        notice: '已切回 AI 助手，我先为你解答；需要真人随时说「转人工」。',
      };
    }
    const idleLimit = appConfig.handoffIdleReleaseMs;
    if (idleLimit > 0 && this.sessions.humanIdleMs(sessionId) >= idleLimit) {
      return {
        reason: `客服 ${Math.round(idleLimit / 60_000)} 分钟未回复，自动交还 AI`,
        notice: '客服暂时不在，我先接着为你解答；ta 回来后会继续跟进。',
      };
    }
    return null;
  }

  /** 按会话串行：同一会话的消息一条处理完再处理下一条，不同会话互不影响 */
  private readonly sessionLocks = new KeyedLock();

  runExclusive<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    return this.sessionLocks.run(sessionId || 'default', work);
  }

  /** 在会话「当前」历史后追加，而不是在某个旧快照后追加 */
  private appendNow(sessionId: string, ...messages: Message[]): Message[] {
    return this.sessions.setConversation(
      sessionId,
      this.sessions.appendMessages(this.sessions.getMessages(sessionId), ...messages)
    );
  }

  /** 该会话是否已有对话记录（内存没有时回源到库，内存淘汰不等于会话不存在） */
  loadSession(sessionId: string) {
    return this.sessions.loadDetail(sessionId);
  }

  async sessionHasHistory(sessionId: string): Promise<boolean> {
    const { messages } = await this.sessions.loadDetail(sessionId);
    return messages.length > 0;
  }

  async handleChat(
    body: any,
    onDelta?: ReplyDeltaHandler,
    clientMeta?: ClientMeta,
    /** 访客断开连接时取消，Agent 和模型请求都会随之中止 */
    signal?: AbortSignal
  ): Promise<ChatResponse | { error: string }> {
    const message = String(body?.message || '').trim();
    const sessionId = String(body?.sessionId || 'default');
    // 先把会话从库里回灌到内存：被 LRU 淘汰的会话否则会被当成新会话重建，
    // 丢掉接管状态、createdAt 与历史，接管中的访客消息还会被 AI 抢答
    await this.sessions.loadDetail(sessionId);
    const profile = body?.profile ? normalizeProfile(body.profile) : null;
    const baseVisitor = normalizeVisitor(body?.visitor) ?? inferVisitorFromSessionId(sessionId);
    const visitor: VisitorInfo | null = baseVisitor
      ? {
          ...baseVisitor,
          ip: clientMeta?.ip ?? baseVisitor.ip ?? null,
          device: parseDevice(clientMeta?.userAgent) ?? baseVisitor.device ?? null,
          location: baseVisitor.location ?? null,
        }
      : null;
    const attachments = normalizeAttachments(body?.attachments);
    const clientMessageId = String(body?.clientMessageId || '').slice(0, 64) || null;
    // 已有会话一律按它绑定的租户取模型和工具开关；只有新会话才用请求里的 siteKey（控制器已核对过两者一致）
    const tenantKey = this.sessions.get(sessionId)?.tenantKey || String(body?.siteKey || '').trim() || null;
    const preferAi = body?.preferAi === true;
    let storedHistory = this.sessions.getMessages(sessionId);
    let history = storedHistory.slice(-LIMITS.MAX_AI_HISTORY);

    if (clientMessageId) {
      const dupIndex = storedHistory.findIndex((m) => m.clientMessageId === clientMessageId);
      if (dupIndex !== -1) {
        const existingReply = storedHistory.slice(dupIndex + 1).find((m) => m.role === 'assistant');
        const session = this.sessions.get(sessionId) || this.sessions.createEmptySession(sessionId);
        const workflow: Workflow = session.workflow ?? {
          ai: {
            provider: this.ai.provider,
            model: this.ai.getActiveModel(),
            used: false,
            fallback: false,
            error: null,
          },
          intent: 'duplicate',
          sentiment: 'neutral',
          needHuman: false,
          reason: '重复消息（客户端重试），返回已有结果',
          inquiry: null,
          ticket: null,
          sources: [],
        };
        return {
          sessionId,
          reply: existingReply?.content || '',
          session,
          messages: storedHistory,
          ...workflow,
        };
      }
    }

    // 人工接管态有三条出路：访客主动切回 AI / 客服久未回复自动交还 / 仍由人工接待。
    // 前两种在这里先把会话放回 bot，再落到下面正常的 AI 流程。
    const release = this.sessions.isHumanAssigned(sessionId)
      ? this.resolveHandoffRelease(sessionId, preferAi)
      : null;
    if (release) {
      this.sessions.releaseToBot(sessionId, release.reason);
      storedHistory = this.sessions.setConversation(
        sessionId,
        this.sessions.appendMessages(
          storedHistory,
          this.sessions.createMessage({ role: 'assistant', actor: 'system', content: release.notice })
        )
      );
      history = storedHistory.slice(-LIMITS.MAX_AI_HISTORY);
      this.sessionTicket.notify(sessionId);
    }

    if (this.sessions.isHumanAssigned(sessionId)) {
      const activeTicket = this.tickets.getLatestForSession(sessionId);
      const assignedName = this.sessions.get(sessionId)?.assignedAgentName || '人工客服';
      // 接管期间 AI 让位，但不能让访客对着空气说话：按冷却间隔补一条状态提示
      const notice = this.sessions.canPostSystemNotice(sessionId, appConfig.handoffNoticeCooldownMs)
        ? this.sessions.createMessage({
            role: 'assistant',
            actor: 'system',
            content: `${assignedName} 已接入，正在为你处理，请稍候。`,
          })
        : null;
      const nextHistory = this.sessions.appendMessages(
        storedHistory,
        this.sessions.createMessage({ role: 'user', actor: 'customer', content: message, attachments, clientMessageId }),
        ...(notice ? [notice] : [])
      );
      const workflow: Workflow = {
        ai: {
          provider: this.ai.provider,
          model: this.ai.getActiveModel(),
          used: false,
          fallback: false,
          error: null,
        },
        intent: 'agent_conversation',
        sentiment: detectSentiment(message),
        needHuman: false,
        reason: '人工客服已接入，暂停 AI 自动回复',
        inquiry: this.knowledge.findInquiry(message),
        ticket: activeTicket,
        sources: [],
      };
      this.sessions.setConversation(sessionId, nextHistory);
      this.sessions.upsertSession({ sessionId, message, workflow, profile, visitor, forceStatus: 'assigned', tenantKey });
      this.sessionTicket.notify(sessionId);
      return {
        sessionId,
        reply: '',
        handledByAgent: true,
        session: this.sessions.get(sessionId)!,
        messages: nextHistory,
        ...workflow,
      };
    }

    const smallTalk = message && attachments.length === 0 ? this.knowledge.matchSmallTalk(message) : null;
    if (smallTalk) {
      const workflow: Workflow = {
        ai: {
          provider: this.ai.provider,
          model: this.ai.getActiveModel(),
          used: false,
          fallback: false,
          error: null,
        },
        intent: `small_talk:${smallTalk.intent}`,
        sentiment: detectSentiment(message),
        needHuman: false,
        reason: '寒暄或测试消息，内置回复',
        inquiry: null,
        ticket: null,
        sources: [],
      };
      const nextHistory = this.sessions.appendMessages(
        storedHistory,
        this.sessions.createMessage({ role: 'user', actor: 'customer', content: message, attachments, clientMessageId }),
        this.sessions.createMessage({ role: 'assistant', actor: 'ai', content: smallTalk.reply })
      );
      this.sessions.setConversation(sessionId, nextHistory);
      this.sessions.upsertSession({ sessionId, message, workflow, profile, visitor, tenantKey });
      this.sessionTicket.notify(sessionId);
      return {
        sessionId,
        reply: smallTalk.reply,
        session: this.sessions.get(sessionId)!,
        messages: nextHistory,
        ...workflow,
      };
    }

    // 租户在「租户管理」里指定了模型就用它，否则（或该模型不可用）用默认模型
    const tenantModelId = this.widgetKeys.get(tenantKey)?.modelId;
    // 路由（详见 docs/reference.md「消息路由」）：
    // 1. 访客明确要人工（转人工 / 找人工 …）：规则直接处理，不经过 Agent，保证一定能建跟进事项。
    // 2. 其余消息先给 Agent：只有它真的调用了工具才算接手；模型只回了文字、或第一步就失败，
    //    都交回下面的普通流程（FAQ 检索 + 人设 + 流式输出 + 转人工规则）。
    const explicitHandoff = detectIntent(message) === 'human_handoff';

    // 访客消息先落库，再去请求模型：
    // - 工作台立刻能看到这条消息；
    // - 回复生成期间会话已经「有历史」，同一会话的新请求必须出示访客令牌（A6）；
    // - 回复写回时按最新历史追加（appendNow），不会用请求开始时的快照覆盖掉
    //   期间新增的消息（A5：并发消息 / 客服插话丢失）。
    this.appendNow(
      sessionId,
      this.sessions.createMessage({ role: 'user', actor: 'customer', content: message, attachments, clientMessageId })
    );

    if (message && !explicitHandoff) {
      const agentTurn = await this.agent.handleUtterance({ message, sessionId, tenantKey, modelId: tenantModelId, history, signal });
      if (agentTurn?.handled) {
        const assistant = this.sessions.createMessage({
          role: 'assistant',
          actor: 'ai',
          content: agentTurn.reply,
          agentAction: agentTurn.action,
          agentTrace: agentTurn.traces,
        });
        const nextHistory = this.appendNow(sessionId, assistant);
        const ticket = agentTurn.handoff ? this.tickets.getLatestForSession(sessionId) : null;
        const workflow: Workflow = {
          ai: { provider: this.ai.provider, model: this.ai.getActiveModel(), used: false, fallback: agentTurn.degraded, error: null },
          intent: agentTurn.handoff ? 'human_handoff' : 'agent_tool',
          sentiment: detectSentiment(message),
          needHuman: agentTurn.handoff,
          reason: agentTurn.handoff ? '客服 Agent 转人工' : '客服 Agent 调用了工具',
          inquiry: null,
          ticket,
          sources: [],
        };
        this.sessions.upsertSession({
          sessionId, message, workflow, profile, visitor, tenantKey,
          ...(agentTurn.handoff ? { forceStatus: 'waiting_human' as const } : {}),
        });
        this.sessionTicket.notify(sessionId);
        return { sessionId, reply: agentTurn.reply, session: this.sessions.get(sessionId)!, messages: nextHistory, ...workflow };
      }
    }
    const conn = this.ai.connectionFor(tenantModelId);
    const matchedFaqs = this.knowledge.searchFaqs(message);
    const inquiry = this.knowledge.findInquiry(message);
    const intent = detectIntent(message, matchedFaqs);
    const sentiment = detectSentiment(message);
    const handoff = shouldHandoff(
      message,
      intent,
      matchedFaqs,
      sentiment,
      inquiry,
      this.ai.isAvailableFor(tenantModelId)
    );
    const ticket = handoff.needHuman
      ? this.tickets.create({ sessionId, message, intent, reason: handoff.reason, inquiry })
      : null;

    // AI 回复前先推一次：让工作台立即看到新会话/最新消息，不必等 AI 全部生成完
    this.sessions.upsertSession({
      sessionId, message, profile, visitor, tenantKey,
      workflow: {
        ai: { provider: conn.provider, model: conn.model, used: false, fallback: false, error: null },
        intent, sentiment, needHuman: handoff.needHuman, reason: handoff.reason, inquiry, ticket, sources: [],
      },
    });
    this.sessionTicket.notify(sessionId);

    const replyResult = await this.ai.buildReply(
      { message, history, matchedFaqs, intent, handoff, inquiry, ticket, modelId: tenantModelId },
      onDelta,
      signal
    );
    const reply = replyResult.text;
    const nextHistory = this.appendNow(
      sessionId,
      this.sessions.createMessage({ role: 'assistant', actor: 'ai', content: reply })
    );
    const workflow: Workflow = {
      ai: replyResult.ai,
      intent,
      sentiment,
      needHuman: handoff.needHuman,
      reason: handoff.reason,
      inquiry,
      ticket,
      sources: matchedFaqs.map((faq) => ({
        id: faq.id,
        question: faq.question,
        score: Number(faq.score.toFixed(2)),
      })),
    };
    this.sessions.upsertSession({ sessionId, message, workflow, profile, visitor, tenantKey });
    this.sessionTicket.notify(sessionId);
    return {
      sessionId,
      reply,
      session: this.sessions.get(sessionId)!,
      messages: nextHistory,
      ...workflow,
    };
  }

  /** 访客确认或取消待执行的工具。调用方已经核过访客令牌和租户。 */
  async decideAgentAction(body: { sessionId: string; actionId: string; decision: 'confirm' | 'cancel'; siteKey?: string | null }) {
    const sessionId = String(body.sessionId || '');
    await this.sessions.loadDetail(sessionId);
    const storedCard = this.sessions.getMessages(sessionId).find((message) => message.agentAction?.id === body.actionId)?.agentAction;
    if (storedCard && ['done', 'cancelled', 'failed'].includes(storedCard.status)) {
      // 服务重启后内存动作可能不存在，但已经持久化的终态仍然具有幂等效力。
      return { sessionId, reply: '这条操作已经处理过了。', alreadyHandled: true,
        action: storedCard, session: this.sessions.get(sessionId)!, messages: this.sessions.getMessages(sessionId) };
    }
    // 工具开关按会话自己的租户判断，不按请求里的 siteKey
    const tenantKey = this.sessions.get(sessionId)?.tenantKey || String(body.siteKey || '').trim() || null;
    const turn = await this.agent.decide({
      sessionId,
      actionId: body.actionId,
      decision: body.decision,
      tenantKey,
      message: body.decision === 'confirm' ? '访客确认办理' : '访客取消办理',
    });
    if (!turn.action) {
      if (!storedCard) throw new NotFoundException({ error: 'action_not_found', msg: 'action_not_found' });
      // 未保存可执行参数时不能从展示摘要重建操作，更不能把丢失的动作一直显示成待确认。
      turn.action = { ...storedCard, status: 'failed' };
      turn.reply = '这条操作记录已失效，无法继续办理。请先核对订单结果；如仍需办理，请重新发起或转人工。';
      turn.degraded = true;
    }
    if (turn.alreadyHandled) {
      // 幂等：连点「确认」或重放请求时，第一次已经落库了结果，这里原样返回当前会话，
      // 不再追加「这条操作已经处理过了」之类的消息污染聊天记录，也不触发会话更新推送
      return {
        sessionId,
        reply: turn.reply,
        alreadyHandled: true,
        action: turn.action,
        session: this.sessions.get(sessionId)!,
        messages: this.sessions.getMessages(sessionId),
      };
    }
    const history = this.sessions.getMessages(sessionId).map((message) => (
      message.agentAction?.id === body.actionId && turn.action
        ? { ...message, agentAction: { ...message.agentAction, status: turn.action.status } }
        : message
    ));
    const nextHistory = this.sessions.appendMessages(
      history,
      this.sessions.createMessage({
        role: 'assistant',
        actor: 'ai',
        content: turn.reply,
        agentTrace: turn.traces,
      }),
    );
    this.sessions.setConversation(sessionId, nextHistory);
    const session = this.sessions.get(sessionId);
    if (session) {
      this.sessions.upsertSession({
        sessionId,
        message: turn.reply,
        workflow: session.workflow || {
          ai: { provider: this.ai.provider, model: this.ai.getActiveModel(), used: false, fallback: false, error: null },
          intent: 'agent_tool',
          sentiment: 'neutral',
          needHuman: false,
          reason: '访客处理了待确认操作',
          inquiry: null,
          ticket: null,
          sources: [],
        },
        ...(turn.handoff ? { forceStatus: 'waiting_human' as const } : {}),
      });
    }
    this.sessionTicket.notify(sessionId);
    return { sessionId, reply: turn.reply, action: turn.action, session: this.sessions.get(sessionId)!, messages: nextHistory };
  }
}
