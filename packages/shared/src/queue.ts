import { isUrgentSession } from './urgency.js';

/**
 * 接待大厅（待接待）的唯一判定：访客已转人工（waiting_human）且还没有客服认领。
 * AI 仍在答的会话（bot）不算待接待。工作台侧栏的「N 位待接待」和接待大厅列表都用它，
 * 避免两处各写一套条件、数字对不上。
 */
export function isAwaitingHuman(session: { status: string; assignedAgentId?: string | null }): boolean {
  return session.status === 'waiting_human' && !session.assignedAgentId;
}

export function countAwaitingHuman(sessions: Array<{ status: string; assignedAgentId?: string | null }>): number {
  let n = 0;
  for (const s of sessions) if (isAwaitingHuman(s)) n += 1;
  return n;
}

/** 总览和侧栏使用同一排序，避免两个入口给出不同的下一位访客。 */
export function compareRecentSessions(a: { updatedAt: string; sessionId: string }, b: { updatedAt: string; sessionId: string }): number {
  return (b.updatedAt || '').localeCompare(a.updatedAt || '') || a.sessionId.localeCompare(b.sessionId);
}

type WaitingSession = Parameters<typeof isUrgentSession>[0] & { updatedAt: string; sessionId: string };
export function compareWaitingSessions(a: WaitingSession, b: WaitingSession): number {
  return Number(isUrgentSession(b)) - Number(isUrgentSession(a)) || compareRecentSessions(a, b);
}
