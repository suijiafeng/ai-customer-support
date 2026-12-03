import { useCallback, useEffect, useRef, useState } from 'react';
import { createMessageArchive, type ArchivedAction } from '@assistflow/shared';
import { loadVisitorId, ensureVisitorId, isVisitorIdValid, resetVisitorId } from '../visitorId.js';
import { mergeMessageSnapshot, newId, normalizeMessages, retryPayload, streamChat, type PendingImage, type UiMessage } from '../chatApi.js';
import { loadVisitorToken, saveVisitorToken, visitorAuthHeaders, withVisitorQuery } from '../visitorToken.js';

// 流式中断后等待会话 SSE 推回最终结果的兜底时长：超时仍未收到则把消息标为失败可重试
const STREAM_FALLBACK_MS = 12000;

// 访客侧对话归档：服务端窗口外的旧消息留在本地，重启/淘汰不丢界面历史
// 租户身份校验失败的错误码：密钥无效/停用、租户ID不匹配、来源域名不在允许范围
const IDENTITY_ERRORS = ['invalid_site_key', 'invalid_tenant', 'domain_not_allowed'];
// 服务端要求出示访客令牌才能续写该会话，而本地没有（旧版 widget 留下的会话 / 令牌过期或被清）：
// 旧历史已经读不回来了，换一个新会话身份继续聊，比卡死在「发送失败」强
const TOKEN_REQUIRED = 'visitor_token_required';

const messageArchive = createMessageArchive(
  typeof window !== 'undefined' ? window.localStorage : undefined,
  'assistflow.history'
);

interface UseChatSessionParams {
  apiBase: string;
  siteKey: string;
  tenantId: string;
  input: string;
  setInput: (value: string) => void;
  pending: PendingImage[];
  clearPending: () => void;
  checkRateLimit: () => boolean;
  startCooldown: (seconds: number) => void;
  onSendStart?: () => void; // 发送开始时关闭表情/快捷提问等 UI 弹层
}

/**
 * 会话状态机本体：访客身份、SSE 会话生命周期、消息收发与本地归档合并。
 * 这些状态互相联动（乐观消息 ↔ inflightRef ↔ 归档合并 ↔ sessionIdRef），
 * 刻意不再往下拆——强行拆分只会新增跨 hook 的 ref 透传，不减少真实耦合。
 */
export function useChatSession({
  apiBase,
  siteKey,
  tenantId,
  input,
  setInput,
  pending,
  clearPending,
  checkRateLimit,
  startCooldown,
  onSendStart,
}: UseChatSessionParams) {
  // idle：还没有访客令牌，不能去拉会话。一开始就标成 syncing 会让标题一直停在「正在同步」。
  const [connection, setConnection] = useState<'idle' | 'syncing' | 'synced'>('idle');
  const [messages, setMessagesState] = useState<UiMessage[]>([]);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false); // ref 版本供 send 内部读取，避免 sending state 进入依赖数组
  const [atBottom, setAtBottom] = useState(true);
  const [keyInvalid, setKeyInvalid] = useState(false); // widget 接入密钥无效/停用：重试无意义，需和普通失败区分
  // 会话是否处于人工接管态：接管期间 AI 让位，需要在界面上说明并给「切回 AI」的出口
  // 会话接待状态（来自服务端 session.status）：bot / waiting_human / assigned / …
  const [sessionStatus, setSessionStatus] = useState<string | null>(null);
  const humanAssigned = sessionStatus === 'assigned';
  // 已转人工、还没有客服认领：给访客一个「排队中」的明确反馈，客服认领（或回复）后切成接待中
  const waitingHuman = sessionStatus === 'waiting_human';

  const [sessionId, setSessionId] = useState(() => loadVisitorId(siteKey) ?? '');
  const listEl = useRef<HTMLDivElement | null>(null);
  const sessionEvents = useRef<EventSource | null>(null);
  const subscribedSession = useRef('');
  const subscribedToken = useRef('');
  const sessionIdRef = useRef(loadVisitorId(siteKey) ?? ''); // 访客标识：首次发送消息后才惰性生成，存于本地并带完整性校验
  // 换站点/访客身份或卸载后，旧 GET、流式回调和 EventSource 都不能再写当前会话。
  const scopeRef = useRef(0);
  const activationRef = useRef(0);
  const sessionUpdatedAtRef = useRef(0);
  const failureTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  // 本次发送的乐观消息对（访客消息 id 即 clientMessageId + 流式 AI 气泡 id）
  const inflightRef = useRef<{ userId: string; aiId: string } | null>(null);
  const atBottomRef = useRef(true);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const decidingRef = useRef<string | null>(null);

  const scrollToBottom = useCallback(() => {
    requestAnimationFrame(() => {
      if (listEl.current) listEl.current.scrollTop = listEl.current.scrollHeight;
    });
  }, []);

  const resetAtBottom = useCallback(() => {
    atBottomRef.current = true;
    setAtBottom(true);
  }, []);

  const setMessages = useCallback(
    (list: any[]) => {
      // 「本地归档 ∪ 服务端窗口」：服务端只保留最近一段，溢出部分从本地归档补全
      const merged = sessionIdRef.current
        ? messageArchive.merge(sessionIdRef.current, list)
        : list;
      const inflight = inflightRef.current;
      setMessagesState((current) => mergeMessageSnapshot(current, normalizeMessages(merged), inflight));
      // 访客在流式输出时往上翻看历史，回答结束后不能把他拽回底部。
      if (atBottomRef.current) scrollToBottom();
    },
    [scrollToBottom]
  );

  const applySession = useCallback((session: any) => {
    if (!session) return;
    const updatedAt = Date.parse(session.updatedAt || '') || 0;
    if (updatedAt && updatedAt < sessionUpdatedAtRef.current) return;
    if (updatedAt) sessionUpdatedAtRef.current = updatedAt;
    setSessionStatus(session.status ?? null);
  }, []);

  const disconnect = useCallback(() => {
    activationRef.current += 1;
    sessionEvents.current?.close();
    sessionEvents.current = null;
    subscribedSession.current = '';
    subscribedToken.current = '';
  }, []);

  const restoreSession = useCallback((sid: string) => {
    scopeRef.current += 1;
    disconnect();
    for (const timer of failureTimers.current.values()) window.clearTimeout(timer);
    failureTimers.current.clear();
    sessionIdRef.current = sid;
    setSessionId(sid);
    sessionUpdatedAtRef.current = 0;
    setSessionStatus(null);
    setConnection('idle');
    setKeyInvalid(false);
    inflightRef.current = null;
    sendingRef.current = false;
    setSending(false);
    decidingRef.current = null;
    setDecidingId(null);
    // 先显示本地历史；断网刷新时不必等 GET 成功才能看到原卡片。
    setMessagesState(normalizeMessages(sid ? messageArchive.load(sid) : []));
  }, [disconnect]);

  const requestJson = useCallback(
    async (url: string, options?: RequestInit) => {
      const response = await fetch(`${apiBase}${url}`, options);
      const data = await response.json().catch(() => null);
      if (!response.ok || !data)
        throw Object.assign(new Error(data?.msg || data?.error || `request failed: ${response.status}`), {
          status: response.status,
          retryAfter: Number(response.headers.get('retry-after')) || 0,
          code: data?.msg || data?.error,
        });
      return data?.data ?? data;
    },
    [apiBase]
  );

  const activate = useCallback(async () => {
    const sid = sessionIdRef.current;
    const scope = scopeRef.current;
    const token = loadVisitorToken(sid);
    // 令牌在首条对话的响应里才签发。没令牌就 GET / SSE 一定 403，
    // EventSource 还会按这条无令牌的 URL 一直重连，标题停在「正在同步」，客服回复也推不回来。
    if (!sid || !token) {
      disconnect();
      setConnection('idle');
      return;
    }
    if (sessionEvents.current && sessionEvents.current.readyState !== EventSource.CLOSED &&
        subscribedSession.current === sid && subscribedToken.current === token) return;

    disconnect();
    const activation = activationRef.current;
    const isCurrent = () => scopeRef.current === scope && sessionIdRef.current === sid && activationRef.current === activation;
    setConnection('syncing');
    try {
      const data = await requestJson(`/api/sessions/${encodeURIComponent(sid)}`, {
        headers: visitorAuthHeaders(sid),
      });
      if (!isCurrent()) return;
      setMessages(data.messages || []);
      applySession(data.session);
    } catch {}
    if (!isCurrent()) return;

    let es: EventSource;
    try {
      es = new EventSource(withVisitorQuery(`${apiBase}/api/sessions/${encodeURIComponent(sid)}/events`, sid));
    } catch {
      setConnection('idle');
      return;
    }
    sessionEvents.current = es;
    subscribedSession.current = sid;
    subscribedToken.current = token;
    const isActive = () => isCurrent() && sessionEvents.current === es;
    es.onopen = () => { if (isActive()) setConnection('synced'); };
    es.addEventListener('session', (event) => {
      if (!isActive()) return;
      try {
        const payload = JSON.parse((event as MessageEvent).data);
        setMessages(payload.messages || []);
        // 客服接管/交还都会推 session 事件，据此实时切换界面上的人工接管提示
        applySession(payload.session);
      } catch {}
    });
    es.onerror = () => {
      if (!isActive()) return;
      // 服务端拒绝（401/403，比如令牌失效）时 EventSource 进入 CLOSED、不会自己重连：
      // 停在「正在同步」没有意义，回到空闲态，下一次发送拿到新令牌后再订阅
      if (es.readyState === EventSource.CLOSED) {
        disconnect();
        setConnection('idle');
        return;
      }
      setConnection('syncing');
    };
  }, [apiBase, requestJson, setMessages, applySession, disconnect]);

  // 确保会话 ID 合法：不存在则生成，已被篡改/损坏则重新生成
  const ensureSession = useCallback(() => {
    if (!sessionIdRef.current || !isVisitorIdValid(siteKey, sessionIdRef.current)) {
      restoreSession(ensureVisitorId(siteKey));
    }
    // 有令牌才订阅。首条消息的令牌要等响应回来再 activate。
    if (loadVisitorToken(sessionIdRef.current)) void activate();
    return sessionIdRef.current;
  }, [siteKey, activate, restoreSession]);

  const send = useCallback(
    async (textOverride?: string, options?: { preferAi?: boolean; rotated?: boolean; preserveDraft?: boolean; retry?: UiMessage }) => {
      const retry = options?.retry ? retryPayload(options.retry) : null;
      const text = (retry?.message ?? textOverride ?? input).trim();
      const attachments = retry?.attachments ?? (options?.preserveDraft ? [] : pending.map((image) => ({ ...image })));
      const preferAi = retry?.preferAi ?? options?.preferAi === true;
      if ((!text && attachments.length === 0) || sendingRef.current) return;
      // 前端先拦截：发送过快时保留输入框内容、不发请求，只给倒计时；后端为最后一道防线
      // 换身份后的单次自动续发仍是同一次发送，不重复占用前端额度。
      if (!options?.rotated && !checkRateLimit()) return;

      const sid = ensureSession();
      const scope = scopeRef.current;
      const isCurrent = () => scopeRef.current === scope && sessionIdRef.current === sid;
      const userMsgId = options?.retry?.id || newId();
      const clientMessageId = retry?.clientMessageId || userMsgId;
      const aiMsgId = newId();
      const inflight = { userId: userMsgId, aiId: aiMsgId };
      const now = new Date().toISOString();
      const optimistic: UiMessage = {
        id: userMsgId, clientMessageId, from: 'customer', content: text,
        createdAt: options?.retry?.createdAt || now, status: 'sending',
        retryText: text, retryAttachments: attachments, retryPreferAi: preferAi,
        attachments: attachments.map((image) => ({ ...image, type: 'image' })),
      };
      // 同一消息再次尝试后，上一轮流中断的延迟失败计时器不应影响新尝试。
      const previousTimer = failureTimers.current.get(userMsgId);
      if (previousTimer) window.clearTimeout(previousTimer);
      failureTimers.current.delete(userMsgId);
      inflightRef.current = inflight;
      sendingRef.current = true;
      setSending(true);
      // 服务端拒绝续写（缺访客令牌）：换新会话身份重发一次；只换一次，避免无限循环
      let rotateAndRetry = false;
      try {
        // 乐观渲染：先放上访客消息和一个空的 AI 气泡，流式增量往里填
        const payload = {
          sessionId: sid,
          message: text,
          attachments,
          siteKey,
          tenantId,
          visitor: { code: sid, pageUrl: window.location.href },
          // 幂等键：服务端据此对重试去重，避免「AI 失败 + 重发」产生重复气泡
          clientMessageId,
          // 访客主动要求先由 AI 回答：服务端据此把接管态会话交还 AI
          ...(preferAi ? { preferAi: true } : {}),
        };
        if (!options?.preserveDraft && !options?.retry) {
          setInput('');
          clearPending();
        }
        onSendStart?.();
        resetAtBottom();
        setMessagesState((current) => {
          // 检查通过才把原失败气泡就地改成发送中；不提前删除，也不生成第二条访客消息。
          const exists = current.some((message) => message.id === userMsgId);
          const next = exists ? current.map((message) => message.id === userMsgId ? optimistic : message) : [...current, optimistic];
          return [...next, { id: aiMsgId, from: 'ai', content: '', createdAt: now }];
        });
        scrollToBottom();

        // 续写已有会话必须带访客令牌（服务端据此拒绝拿着别人 sessionId 插话的请求）
        const chatHeaders = visitorAuthHeaders(sid);
        let data: any;
        try {
          data = await streamChat(apiBase, payload, (delta) => {
            if (!isCurrent()) return;
            setMessagesState((m) =>
              m.map((msg) => (msg.id === aiMsgId ? { ...msg, content: (msg.content || '') + delta } : msg))
            );
            if (atBottomRef.current) scrollToBottom();
          }, chatHeaders);
        } catch (err: any) {
          if (!isCurrent()) return;
          if (err?.code === TOKEN_REQUIRED && !options?.rotated) {
            setMessagesState((m) => m.filter((msg) => msg.id !== userMsgId && msg.id !== aiMsgId));
            rotateAndRetry = true;
            return;
          }
          if (IDENTITY_ERRORS.includes(err?.code)) {
            // 租户身份校验失败（密钥/租户ID/域名）：不是普通发送失败，重试没有意义，
            // 撤回乐观气泡并转入"客服不可用"状态
            setMessagesState((m) => m.filter((msg) => msg.id !== userMsgId && msg.id !== aiMsgId));
            setKeyInvalid(true);
            return;
          }
          if (err?.phase === 'stream') {
            // 流已建立但中断：服务端大概率仍在处理并会落库，最终结果由会话 SSE 推回来。
            // 移除未完成的 AI 气泡等待同步，不立刻重发（误重发也会被服务端幂等去重兜底）。
            // 兜底：超时仍未收到回复（访客消息还停在「发送中」）则标为失败可重试，避免无声永久卡住。
            setMessagesState((m) => m.filter((msg) => msg.id !== aiMsgId));
            const timer = window.setTimeout(() => {
              failureTimers.current.delete(userMsgId);
              if (!isCurrent()) return;
              setMessagesState((m) =>
                m.map((msg) =>
                  msg.id === userMsgId && msg.status === 'sending'
                    ? { ...msg, status: 'failed' as const, retryText: text }
                    : msg
                )
              );
            }, STREAM_FALLBACK_MS);
            failureTimers.current.set(userMsgId, timer);
            return;
          }
          // 服务端限流（429）：再回退一次性接口也会被限流，直接提示访客稍后再试
          if (err?.status === 429) {
            setMessagesState((m) =>
              m
                .filter((msg) => msg.id !== aiMsgId)
                .map((msg) =>
                  msg.id === userMsgId ? { ...msg, status: 'failed' as const, retryText: text } : msg
                )
            );
            startCooldown(err?.retryAfter > 0 ? err.retryAfter : 10);
            return;
          }
          // 请求阶段失败（流式接口不可用等）：回退一次性接口；服务端按 clientMessageId 幂等
          data = await requestJson('/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...chatHeaders },
            body: JSON.stringify(payload),
          });
        }
        // 两条路径（流式 / 一次性回退）汇合于此：服务端在每次响应里下发访客令牌，
        // 存下来供后续读取会话详情与 SSE 使用；每次都覆盖 = 顺带续期
        if (!isCurrent()) return;
        saveVisitorToken(sid, data?.visitorToken);
        setMessages(data.messages || []);
        applySession(data.session);
        // 令牌刚落盘，这时才连得上会话 SSE，客服之后的回复才能推到挂件里
        void activate();
      } catch (err: any) {
        if (!isCurrent()) return;
        if (err?.code === TOKEN_REQUIRED && !options?.rotated) {
          setMessagesState((m) => m.filter((msg) => msg.id !== userMsgId && msg.id !== aiMsgId));
          rotateAndRetry = true;
          return;
        }
        if (IDENTITY_ERRORS.includes(err?.code)) {
          // 兜底：一次性接口回退这条路上才发现租户身份无效，同样撤回乐观气泡
          setMessagesState((m) => m.filter((msg) => msg.id !== userMsgId && msg.id !== aiMsgId));
          setKeyInvalid(true);
          return;
        }
        // 彻底失败：把乐观访客气泡标为「失败」并提供一键重试（移除未完成的 AI 空气泡）
        setMessagesState((m) =>
          m
            .filter((msg) => msg.id !== aiMsgId)
            .map((msg) =>
              msg.id === userMsgId
                ? { ...msg, status: 'failed' as const, retryText: text }
                : msg
            )
        );
        if (err?.status === 429) {
          startCooldown(err?.retryAfter > 0 ? err.retryAfter : 10);
        }
        if (atBottomRef.current) scrollToBottom();
      } finally {
        if (isCurrent()) {
          if (inflightRef.current === inflight) inflightRef.current = null;
          sendingRef.current = false;
          setSending(false);
          // 首次发送时已清空的内容从这次请求快照恢复；保留访客等待期间输入的新草稿。
          if (rotateAndRetry) {
            resetVisitorId(siteKey);
            restoreSession('');
            void send(undefined, { ...options, retry: optimistic, rotated: true, preserveDraft: true });
          }
        }
      }
    },
    [
      input,
      pending,
      siteKey,
      tenantId,
      checkRateLimit,
      ensureSession,
      setInput,
      clearPending,
      onSendStart,
      resetAtBottom,
      apiBase,
      requestJson,
      setMessages,
      scrollToBottom,
      startCooldown,
      activate,
      applySession,
      restoreSession,
    ]
  );

  // 失败重试：沿用原消息及附件，当前输入框的下一条草稿不参与这次请求。
  const retrySend = useCallback(
    (msg: UiMessage) => send(undefined, { retry: msg, preserveDraft: true }),
    [send]
  );

  // 回访访客：本地已有合法标识则直接恢复会话；否则等到首次发消息再生成
  useEffect(() => {
    const existing = loadVisitorId(siteKey) || '';
    restoreSession(existing);
    if (loadVisitorToken(existing)) void activate();
    return () => {
      scopeRef.current += 1;
      disconnect();
      for (const timer of failureTimers.current.values()) window.clearTimeout(timer);
      failureTimers.current.clear();
    };
  }, [siteKey, activate, restoreSession, disconnect]);

  const onListScroll = useCallback(() => {
    const el = listEl.current;
    if (!el) return;
    const value = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    atBottomRef.current = value;
    setAtBottom(value);
  }, []);

  /** 访客主动把会话切回 AI：以一条正常访客消息发出，服务端解除接管后照常回答 */
  const switchToAi = useCallback(() => send('让 AI 先回答', { preferAi: true, preserveDraft: true }), [send]);

  const updateAction = useCallback((sid: string, action: ArchivedAction) => {
    messageArchive.updateAction(sid, action);
    // 所有副本一起更新，包括服务端热窗口外的原卡片。当前图片附件仍留在内存消息里。
    setMessagesState((current) => current.map((message) => message.agentAction?.id === action.id
      ? { ...message, agentAction: { id: action.id, title: action.title, summary: action.summary, status: action.status, demo: action.demo } }
      : message));
  }, []);

  // 正在提交的待确认操作：期间卡片按钮禁用，连点「确认」只发一次请求。
  const decideAction = useCallback(async (actionId: string, decision: 'confirm' | 'cancel') => {
    const sid = sessionIdRef.current;
    if (!sid || decidingRef.current) return;
    const scope = scopeRef.current;
    const isCurrent = () => scopeRef.current === scope && sessionIdRef.current === sid;
    decidingRef.current = actionId;
    setDecidingId(actionId);
    try {
      const data = await requestJson('/api/chat/agent-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...visitorAuthHeaders(sid) },
        body: JSON.stringify({ sessionId: sid, siteKey, tenantId, actionId, decision }),
      });
      if (!isCurrent()) return;
      saveVisitorToken(sid, data?.visitorToken);
      setMessages(data.messages || []);
      if (data.action) updateAction(sid, data.action);
      applySession(data.session);
      void activate();
    } catch (error: any) {
      if (!isCurrent()) return;
      if (error?.status === 404 && error?.code === 'action_not_found') {
        const action = messageArchive.load(sid).find((message) => message.agentAction?.id === actionId)?.agentAction
          || messages.find((message) => message.agentAction?.id === actionId)?.agentAction;
        if (action && (action.status === 'pending' || action.status === 'confirmed')) {
          updateAction(sid, { ...action, status: 'failed' });
        }
      }
      // 网络故障不能被当作业务失败；保留原状态并交给卡片显示可理解的请求错误。
      throw error;
    } finally {
      if (isCurrent()) {
        decidingRef.current = null;
        setDecidingId(null);
      }
    }
  }, [requestJson, setMessages, siteKey, tenantId, activate, applySession, updateAction, messages]);

  return {
    connection,
    messages,
    humanAssigned,
    waitingHuman,
    switchToAi,
    sending,
    atBottom,
    keyInvalid,
    sessionId,
    listEl,
    scrollToBottom,
    resetAtBottom,
    onListScroll,
    send,
    retrySend,
    decideAction,
    decidingId,
  };
}
