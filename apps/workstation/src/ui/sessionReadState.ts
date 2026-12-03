import type { SessionSummary } from '@assistflow/shared';

/** 数字是旧版本的消息数基线；新版本记录消息 ID，80 条窗口滚动后仍能识别新消息。 */
export type SeenMarker = number | { messageId: string | null; count: number };
export type SeenMessages = Record<string, SeenMarker>;
type ReadableSession = Pick<SessionSummary, 'sessionId' | 'status' | 'messageCount' | 'lastMessageId'>;

export function hasUnreadMessages(session: ReadableSession, marker: SeenMarker | undefined): boolean {
  if (session.status === 'closed' || String(session.status) === 'resolved' || marker === undefined) return false;
  if (typeof marker === 'number') return session.messageCount > marker;
  if (session.lastMessageId && marker.messageId) return session.lastMessageId !== marker.messageId;
  return session.messageCount > marker.count;
}

/** 初见会话建立基线，当前打开的会话标为已读，其余未读状态不受页面切换影响。 */
export function advanceSeenMessages(sessions: ReadableSession[], current: SeenMessages, activeId: string | null): SeenMessages {
  let next = current;
  for (const session of sessions) {
    const previous = current[session.sessionId];
    const legacyRead = typeof previous === 'number' && !hasUnreadMessages(session, previous);
    if (previous !== undefined && session.sessionId !== activeId && !legacyRead) continue;
    const marker = { messageId: session.lastMessageId ?? null, count: session.messageCount };
    if (typeof previous === 'object' && previous.messageId === marker.messageId && previous.count === marker.count) continue;
    if (next === current) next = { ...current };
    next[session.sessionId] = marker;
  }
  return next;
}
