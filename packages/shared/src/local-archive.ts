import type { AgentActionCard } from './types.js';

/**
 * 对话本地归档：服务端内存只保留每会话最近 MAX_MESSAGES_PER_SESSION 条（热窗口），
 * 溢出的旧消息由会话双方（访客 widget / 客服工作台）各自归档到浏览器 localStorage。
 * 渲染时「本地归档 ∪ 服务端窗口」按时间合并去重，双方都能看到完整历史，
 * 服务端重启或内存淘汰也不会让界面上的记录消失。
 *
 * 体积控制：图片附件本体不写入本地存储（落盘降级为 [图片] 占位）；但 merge 的返回值
 * 会对仍在服务端窗口内的消息透传原始对象（保留 attachments），只有窗口外的旧消息才用占位，
 * 因此界面不会因合并而把图片抹成「[图片]」文字。每会话保留最近 maxMessages 条，
 * 归档会话总数按 LRU 保留 maxSessions 个。
 */

export interface ArchivedMessage {
  id: string;
  clientMessageId?: string | null;
  role?: string;
  actor?: string;
  content: string;
  agentId?: string | null;
  agentName?: string | null;
  createdAt?: string;
  /** 原消息带图片附件（附件本体不入档） */
  hasAttachments?: boolean;
  /** 访客安全白名单；不归档 tool、args 或 agentTrace。 */
  agentAction?: ArchivedAction;
}

export type ArchivedAction = Pick<AgentActionCard, 'id' | 'title' | 'summary' | 'status' | 'demo'>;

export interface MessageArchive {
  /** 合并一批服务端消息进归档并落盘，返回「归档 ∪ 本批」的完整时间线（窗口内消息保留原始附件） */
  merge(sessionId: string, messages: any[]): ArchivedMessage[];
  /** 读取某会话的归档 */
  load(sessionId: string): ArchivedMessage[];
  /** 操作卡可能已移出服务端热窗口；仍按 actionId 更新本地原卡。 */
  updateAction(sessionId: string, action: ArchivedAction): ArchivedMessage[];
}

export interface ArchiveOptions {
  /** 每会话归档条数上限 */
  maxMessages?: number;
  /** 归档会话数上限（LRU 淘汰最久未活跃的） */
  maxSessions?: number;
}

/** 操作归档只保留访客接口允许公开的字段。 */
function safeAction(value: any): ArchivedAction | undefined {
  if (!value || typeof value.id !== 'string' || !value.id || typeof value.title !== 'string' ||
      typeof value.summary !== 'string' || !['pending', 'confirmed', 'cancelled', 'done', 'failed'].includes(value.status)) return undefined;
  return { id: value.id, title: value.title, summary: value.summary, status: value.status, demo: value.demo === true };
}

function mergeAction(previous?: ArchivedAction, incoming?: ArchivedAction): ArchivedAction | undefined {
  if (!incoming) return previous;
  // SSE 已经确认完成后，较慢的旧 HTTP 快照不能把同一张卡退回可再次确认。
  if (previous?.id === incoming.id && ['cancelled', 'done', 'failed'].includes(previous.status) &&
      ['pending', 'confirmed'].includes(incoming.status)) return previous;
  if (previous?.id === incoming.id && previous.status === 'confirmed' && incoming.status === 'pending') return previous;
  return incoming;
}

/** 仅归档服务端确认过的消息（有 actor 字段），跳过前端乐观渲染的临时消息 */
function toArchived(message: any): ArchivedMessage | null {
  if (!message?.id || !message?.actor) return null;
  const hasAttachments = message.hasAttachments === true || (Array.isArray(message.attachments) && message.attachments.length > 0);
  const agentAction = safeAction(message.agentAction);
  return {
    id: String(message.id),
    ...(typeof message.clientMessageId === 'string' ? { clientMessageId: message.clientMessageId } : {}),
    role: message.role,
    actor: message.actor,
    content: String(message.content || '') || (hasAttachments ? '[图片]' : ''),
    agentId: message.agentId ?? null,
    agentName: message.agentName ?? null,
    createdAt: message.createdAt,
    ...(hasAttachments ? { hasAttachments: true } : {}),
    ...(agentAction ? { agentAction } : {}),
  };
}

function sortByTime(a: ArchivedMessage, b: ArchivedMessage): number {
  return new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime();
}

export function createMessageArchive(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined,
  namespace: string,
  { maxMessages = 300, maxSessions = 50 }: ArchiveOptions = {}
): MessageArchive {
  const sessionKey = (sessionId: string) => `${namespace}.${sessionId}`;
  const indexKey = `${namespace}.index`;

  const readJson = <T>(key: string, fallback: T): T => {
    try {
      const raw = storage?.getItem(key);
      return raw ? (JSON.parse(raw) as T) : fallback;
    } catch {
      return fallback;
    }
  };

  const writeJson = (key: string, value: unknown) => {
    try {
      storage?.setItem(key, JSON.stringify(value));
    } catch {
      /* 配额满等异常：归档失败不影响聊天 */
    }
  };

  // LRU 索引：记录归档过的会话，超限删最久未活跃的归档
  const touchIndex = (sessionId: string) => {
    const index = readJson<string[]>(indexKey, []).filter((id) => id !== sessionId);
    index.push(sessionId);
    while (index.length > maxSessions) {
      const evicted = index.shift();
      if (evicted) {
        try {
          storage?.removeItem(sessionKey(evicted));
        } catch {}
      }
    }
    writeJson(indexKey, index);
  };

  return {
    load(sessionId: string): ArchivedMessage[] {
      const saved = readJson<ArchivedMessage[]>(sessionKey(sessionId), []);
      return (Array.isArray(saved) ? saved : []).map(toArchived).filter((m): m is ArchivedMessage => m !== null);
    },

    updateAction(sessionId: string, action: ArchivedAction): ArchivedMessage[] {
      const safe = safeAction(action);
      const existing = this.load(sessionId);
      if (!safe) return existing;
      let changed = false;
      const next = existing.map((message) => {
        if (message.agentAction?.id !== safe.id) return message;
        changed = true;
        return { ...message, agentAction: mergeAction(message.agentAction, safe) };
      });
      if (changed) {
        writeJson(sessionKey(sessionId), next);
        touchIndex(sessionId);
      }
      return next;
    },

    merge(sessionId: string, messages: any[]): ArchivedMessage[] {
      const incomingRaw = (Array.isArray(messages) ? messages : []).filter(
        (m) => m?.id && m?.actor
      );
      // 原始服务端消息（含 attachments 等完整字段）按 id 索引：
      // 渲染时窗口内消息优先返回原对象，避免图片附件被归档占位覆盖而「消失」
      const incomingById = new Map<string, any>();
      for (const m of incomingRaw) incomingById.set(String(m.id), m);

      // 归档版（精简、不含附件本体），仅用于落盘持久化与补全窗口外旧消息
      const incoming = incomingRaw
        .map(toArchived)
        .filter((m): m is ArchivedMessage => m !== null);
      const existing = this.load(sessionId);

      const byId = new Map<string, ArchivedMessage>();
      for (const msg of existing) byId.set(msg.id, msg);
      for (const msg of incoming) {
        const action = mergeAction(byId.get(msg.id)?.agentAction, msg.agentAction);
        byId.set(msg.id, action ? { ...msg, agentAction: action } : msg);
      }

      const merged = [...byId.values()].sort(sortByTime);
      const trimmed = merged.slice(-maxMessages);

      if (incoming.length) {
        writeJson(sessionKey(sessionId), trimmed); // 落盘的是精简档（不含图片本体）
        touchIndex(sessionId);
      }
      // 渲染时间线：窗口内消息返回服务端原对象（保留图片附件），
      // 仅窗口外的旧消息用归档占位（其附件本就不在本地）
      return trimmed.map((m) => {
        const raw = incomingById.get(m.id);
        if (!raw) return m;
        return m.agentAction ? { ...raw, agentAction: { ...raw.agentAction, ...m.agentAction } } : raw;
      });
    },
  };
}
