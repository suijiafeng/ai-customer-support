export type HistoryStatus = 'loading' | 'ready' | 'error';
export type ConnectionStatus = 'syncing' | 'synced' | 'reconnecting' | 'revoked';

export interface SessionMessageState<T> {
  messages: T[];
  status: HistoryStatus;
  connection: ConnectionStatus;
}

interface SessionMessageSourceOptions<RawMessage, UiMessage> {
  fetchHistory: () => Promise<RawMessage[]>;
  fetchTicket: () => Promise<string>;
  openStream: (ticket: string) => EventSource;
  mergeMessages: (messages: RawMessage[]) => UiMessage[];
  isAccessError: (error: unknown) => boolean;
  onAuthRecheck: () => void;
  onChange: (state: SessionMessageState<UiMessage>) => void;
}

export function emptySessionMessageState<T>(hasSession: boolean): SessionMessageState<T> {
  return { messages: [], status: hasSession ? 'loading' : 'ready', connection: 'syncing' };
}

/**
 * 每次 effect 建立独立订阅。销毁后不可复用，旧请求和旧流只能访问自己这次订阅，
 * 不会因另一个会话重新连接而恢复有效。网络入口可替换，便于验证乱序响应。
 */
export function createSessionMessageSource<RawMessage, UiMessage>(
  options: SessionMessageSourceOptions<RawMessage, UiMessage>,
) {
  let state = emptySessionMessageState<UiMessage>(true);
  let disposed = false;
  let revoked = false;
  let started = false;
  let stream: EventSource | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retries = 0;
  let everOpen = false;
  let opening = false;
  let recovering = false;
  let historyRequest = 0;
  let messageRevision = 0;
  const active = () => !disposed && !revoked;

  const publish = (patch: Partial<SessionMessageState<UiMessage>>) => {
    if (disposed) return;
    state = { ...state, ...patch };
    options.onChange(state);
  };

  const closeStream = () => {
    const previous = stream;
    stream = null;
    previous?.close();
  };

  const clearRetry = () => {
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
  };

  const stop = (reason?: string) => {
    if (!active()) return;
    revoked = true;
    clearRetry();
    closeStream();
    publish({ connection: 'revoked' });
    if (reason === 'account_changed') options.onAuthRecheck();
  };

  const applyServer = (messages: RawMessage[]) => {
    if (!active()) return;
    const merged = options.mergeMessages(messages);
    messageRevision += 1;
    publish({ messages: merged, status: 'ready' });
  };

  const reload = async () => {
    if (!active()) return;
    const request = ++historyRequest;
    const revision = messageRevision;
    publish({ status: 'loading' });
    try {
      const messages = await options.fetchHistory();
      // 已有更新的 GET、SSE 或发送结果时，较早的历史快照不能把消息/加载状态倒退。
      if (!active() || request !== historyRequest || revision !== messageRevision) return;
      applyServer(messages);
    } catch (error) {
      if (!active() || request !== historyRequest || revision !== messageRevision) return;
      publish({ status: 'error' });
      if (options.isAccessError(error)) stop();
    }
  };

  // 票据过期或流被关闭时，先以普通请求区分失去权限和暂时断网。
  const recover = async () => {
    if (!active() || recovering) return;
    recovering = true;
    try {
      await options.fetchHistory();
    } catch (error) {
      if (!active()) return;
      if (options.isAccessError(error)) return stop();
    } finally {
      recovering = false;
    }
    if (!active()) return;
    clearRetry();
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void open();
    }, Math.min(30000, 1000 * 2 ** retries++));
  };

  const open = async () => {
    if (!active() || opening) return;
    opening = true;
    try {
      const ticket = await options.fetchTicket();
      if (!active()) return;
      const next = options.openStream(ticket);
      stream = next;
      const isCurrentStream = () => active() && stream === next;

      next.onopen = () => {
        if (!isCurrentStream()) return;
        everOpen = true;
        retries = 0;
        publish({ connection: 'synced' });
      };
      next.addEventListener('session', (event) => {
        if (!isCurrentStream()) return;
        try {
          const data = JSON.parse((event as MessageEvent).data);
          applyServer(data.messages);
        } catch {}
      });
      next.addEventListener('revoked', (event) => {
        if (!isCurrentStream()) return;
        let reason = '';
        try { reason = JSON.parse((event as MessageEvent).data)?.reason || ''; } catch {}
        stop(reason);
      });
      next.onerror = () => {
        if (!isCurrentStream()) return;
        publish({ connection: everOpen ? 'reconnecting' : 'syncing' });
        // CLOSED = 2；不依赖浏览器全局常量，测试也能提供相同协议的流。
        if (next.readyState === 2) {
          closeStream();
          void recover();
        }
      };
    } catch {
      if (active()) void recover();
    } finally {
      opening = false;
    }
  };

  return {
    start() {
      if (started || !active()) return;
      started = true;
      void reload();
      void open();
    },
    reload,
    applyServer,
    dispose() {
      disposed = true;
      clearRetry();
      closeStream();
    },
  };
}
