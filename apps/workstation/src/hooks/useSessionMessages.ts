import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Message } from '@assistflow/shared';
import { createMessageArchive } from '@assistflow/shared';
import { ApiError, SSE_BASE, fetchSseTicket, requestAuthRecheck, requestJson, normalizeMessages, type UiMessage } from '../api.js';
import { createSessionMessageSource, emptySessionMessageState, type SessionMessageState } from './sessionMessageSource.js';

export type { HistoryStatus, ConnectionStatus } from './sessionMessageSource.js';

// 客服侧对话归档：服务端窗口外的旧消息留在工作台本地，合并渲染完整历史。
const messageArchive = createMessageArchive(
  typeof window !== 'undefined' ? window.localStorage : undefined,
  'assistflow.agent-history',
);

type MessageSource = ReturnType<typeof createSessionMessageSource<Message, UiMessage>>;

// 历史、实时消息和发送回包都归属于同一次会话查看；查看本身不会认领会话。
export function useSessionMessages(sessionId: string | null) {
  // A → B → A 也必须产生新的标识，不能仅比较 sessionId 而接受第一次 A 的迟到回包。
  const scope = useMemo(() => ({ sessionId }), [sessionId]);
  const [snapshot, setSnapshot] = useState<{ scope: typeof scope; state: SessionMessageState<UiMessage> }>(
    () => ({ scope, state: emptySessionMessageState(Boolean(sessionId)) }),
  );
  const current = useRef<{ scope: typeof scope; source: MessageSource } | null>(null);

  useEffect(() => {
    if (!scope.sessionId) return;
    const id = scope.sessionId;
    const source = createSessionMessageSource<Message, UiMessage>({
      fetchHistory: async () => {
        const data = await requestJson<{ messages: Message[] }>(`/api/sessions/${encodeURIComponent(id)}`);
        return data.messages;
      },
      fetchTicket: fetchSseTicket,
      // EventSource 不能设置 Authorization，使用短期客服票据。
      openStream: (ticket) => new EventSource(
        `${SSE_BASE}/api/sessions/${encodeURIComponent(id)}/events?ticket=${encodeURIComponent(ticket)}`,
      ),
      mergeMessages: (list) => normalizeMessages(messageArchive.merge(id, list) as Message[]),
      isAccessError: (error) => error instanceof ApiError && (error.status === 401 || error.status === 403),
      onAuthRecheck: requestAuthRecheck,
      onChange: (state) => setSnapshot({ scope, state }),
    });
    current.current = { scope, source };
    source.start();
    return () => {
      source.dispose();
      if (current.current?.source === source) current.current = null;
    };
  }, [scope]);

  const reload = useCallback(async () => {
    if (current.current?.scope === scope) await current.current.source.reload();
  }, [scope]);

  // 发送 A 的请求未结束就切到 B 时，A 回包不能刷新 B；返回 A 也不能复活旧回调。
  const applyServer = useCallback((list: Message[]) => {
    if (current.current?.scope === scope) current.current.source.applyServer(list);
  }, [scope]);

  // 切换的首个 render 就遮蔽旧消息，不等 effect 清空，避免 B 的标题配上 A 的内容。
  const visible = snapshot.scope === scope ? snapshot.state : emptySessionMessageState<UiMessage>(Boolean(sessionId));
  return { ...visible, applyServer, reload };
}
