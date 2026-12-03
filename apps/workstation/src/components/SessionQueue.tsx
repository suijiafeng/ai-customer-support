import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  compareRecentSessions, compareWaitingSessions, isAwaitingHuman, isUrgentSession, visitorDisplayName, type SessionSummary,
} from '@assistflow/shared';
import { fmtTime, type AgentIdentity } from '../api.js';
import Icon from '../ui/Icon.js';
import { advanceSeenMessages, hasUnreadMessages, type SeenMessages } from '../ui/sessionReadState.js';

// 列表时间：当天显示 HH:MM，非当天显示 M/D
function fmtListTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return fmtTime(iso);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

// 去除 Markdown 符号，得到单行纯文本预览
function previewText(md: string): string {
  return md
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|\*|_|`{1,3}|~~)/g, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// 会话已结束（'resolved' 为历史数据的遗留状态值）
function isDone(status: string): boolean {
  return status === 'closed' || status === 'resolved';
}

// 未读基线按客服隔离，兼容旧版的数字基线。
function seenStoreKey(agentId?: string): string {
  return `assistflow.seen.${agentId || 'anon'}`;
}
function loadSeen(agentId?: string): SeenMessages {
  try {
    const value = JSON.parse(localStorage.getItem(seenStoreKey(agentId)) || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([, marker]) => (
      typeof marker === 'number' || Boolean(marker && typeof marker === 'object' &&
        typeof (marker as any).count === 'number' &&
        (typeof (marker as any).messageId === 'string' || (marker as any).messageId === null))
    ))) as SeenMessages;
  } catch { return {}; }
}
function persistSeen(agentId: string | undefined, map: SeenMessages) {
  try { localStorage.setItem(seenStoreKey(agentId), JSON.stringify(map)); } catch { }
}

interface SessionItemProps {
  s: SessionSummary;
  active: boolean;
  unread: boolean;
  /** 在接待大厅里：大厅只有转人工会话，不再重复标「人工」 */
  inHall?: boolean;
  onSelect: (id: string) => void;
}

const SessionItem = memo(function SessionItem({ s, active, unread, inHall = false, onSelect }: SessionItemProps) {
  const handleClick = useCallback(() => onSelect(s.sessionId), [s.sessionId, onSelect]);
  const done = isDone(s.status);
  const waiting = !done && s.status === 'waiting_human';
  // 紧急来自业务规则；updatedAt 只是最近活动时间，不能当作进入排队的时间。
  const urgent = !done && isUrgentSession(s);
  const negative = !done && s.sentiment === 'negative';
  const name = visitorDisplayName(s.displayName);

  return (
    <div role="listitem" className="sess-item">
      <button
        type="button"
        aria-current={active ? true : undefined}
        className={`sess${active ? ' active' : ''}${done ? ' done' : ''}${unread ? ' unread' : ''}`}
        onClick={handleClick}
      >
        <span className="sess-main">
          <span className="sess-top">
            <span className="name" title={s.displayName}>{name}</span>
            {waiting && !inHall && <span className="human-tag">待人工</span>}
            {urgent && <span className="prio-tag" title="访客明确催促，或跟进事项被标为急">紧急</span>}
            {negative && <span className="mood-tag" title="访客情绪需关注" aria-label="访客情绪需关注"><Icon name="alert-triangle" size={12} /></span>}
            <span className="sess-time" title="最近更新时间">
              {fmtListTime(s.updatedAt)}
            </span>
          </span>
          <span className="last">
            <span className="last-text">{previewText(s.lastMessage || '') || '（暂无消息）'}</span>
            {unread && <span className="unread-dot" title="有新消息" role="img" aria-label="有新消息" />}
          </span>
        </span>
      </button>
    </div>
  );
});

interface SessionQueueProps {
  sessions: SessionSummary[];
  activeId: string | null;
  onSelect: (id: string) => void;
  open?: boolean;
  agent?: AgentIdentity;
  ready?: boolean;
}

// 参考主流客服平台（Zendesk/Intercom/千牛）：按"球在谁那边"分类
// 接待大厅=已转人工且还没人认领。AI 仍在答的会话不是待接待，放进「全部」，也不计入待跟进。
// 待回复=访客最后发言（我的待办）；处理中=我已回复等访客；全部=所有进行中（不含大厅）；已结束=历史
type Filter = 'reply' | 'active' | 'all' | 'closed';

const FILTERS: Array<{ key: Filter; label: string }> = [
  { key: 'reply', label: '待回复' },
  { key: 'active', label: '处理中' },
  { key: 'all', label: '全部' },
  { key: 'closed', label: '已结束' },
];

export default function SessionQueue({ sessions, activeId, onSelect, open = false, agent, ready = false }: SessionQueueProps) {
  const [filter, setFilter] = useState<Filter>('reply');
  const [keyword, setKeyword] = useState('');
  const searchInput = useRef<HTMLInputElement | null>(null);
  const [poolOpen, setPoolOpen] = useState(false);
  const [listOpen, setListOpen] = useState(true);
  // 有待接待访客时默认展开大厅。用户手动折叠后不再自动打开。
  const poolTouched = useRef(false);

  // 首次 render 即读取基线；状态变化驱动分类和行标记一起更新。
  const agentId = agent?.id;
  const [seenState, setSeenState] = useState(() => ({ agentId, entries: loadSeen(agentId) }));
  const seen = useMemo(() => seenState.agentId === agentId ? seenState.entries : loadSeen(agentId), [seenState, agentId]);
  useEffect(() => {
    const next = advanceSeenMessages(sessions, seen, activeId);
    if (next !== seen || seenState.agentId !== agentId) {
      persistSeen(agentId, next);
      setSeenState({ agentId, entries: next });
    }
  }, [sessions, activeId, agentId, seen, seenState.agentId]);
  const isUnread = (s: SessionSummary) => s.sessionId !== activeId && hasUnreadMessages(s, seen[s.sessionId]);

  const { pool, others, poolTotal, tabCounts, tabUnread, unreadTotal } = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    // 只收明确转人工、尚未被认领的会话。未认领的 FAQ 对话 status 仍是 bot，
    // 若把它们算进大厅，「全部」会被掏空，数据概览的待跟进（只数 waiting_human）也对不上。
    const isPool = (s: SessionSummary) => isAwaitingHuman(s);
    const isClosed = (s: SessionSummary) => isDone(s.status);
    const isMine = (s: SessionSummary) => s.assignedAgentId === agent?.id;
    // 访客最后发言 = 客服欠一条回复（旧后端无此字段时视为已回复，降级不误报）
    const awaitingReply = (s: SessionSummary) => s.lastMessageRole === 'user';
    const match = (s: SessionSummary) =>
      !kw ||
      s.displayName.toLowerCase().includes(kw) ||
      visitorDisplayName(s.displayName).toLowerCase().includes(kw) ||
      (s.lastMessage || '').toLowerCase().includes(kw) ||
      (s.inquiryId || '').toLowerCase().includes(kw);
    // 与接待总览一致：大厅紧急优先，其余按最近更新时间。
    const pool = sessions
      .filter((s) => isPool(s) && match(s))
      .sort(compareWaitingSessions);
    const poolTotal = sessions.filter(isPool).length; // 不受关键字过滤的真实待接待数（搜索时与匹配数一起显示）
    const others = sessions
      .filter((s) => {
        if (isPool(s)) return false;
        if (filter === 'closed') return isClosed(s) && match(s);
        if (isClosed(s)) return false;
        if (filter === 'reply') return isMine(s) && awaitingReply(s) && match(s);
        if (filter === 'active') return isMine(s) && !awaitingReply(s) && match(s);
        return match(s); // 全部：所有客服的进行中会话
      })
      .sort(compareRecentSessions);
    // 各分类是否还有未读会话：tab 上亮绿点，直到该分类内全部查看
    const tabUnread: Record<Filter, boolean> = { reply: false, active: false, all: false, closed: false };
    const tabCounts: Record<Filter, number> = { reply: 0, active: 0, all: 0, closed: 0 };
    let unreadTotal = 0;
    for (const s of sessions) {
      if (isPool(s)) continue;
      if (isClosed(s)) {
        tabCounts.closed += 1;
        continue;
      }
      tabCounts.all += 1;
      if (isMine(s)) tabCounts[awaitingReply(s) ? 'reply' : 'active'] += 1;
      if (!isUnread(s)) continue;
      unreadTotal += 1;
      tabUnread.all = true;
      if (isMine(s)) {
        if (awaitingReply(s)) tabUnread.reply = true;
        else tabUnread.active = true;
      }
    }
    return { pool, others, poolTotal, tabCounts, tabUnread, unreadTotal };
  }, [sessions, filter, keyword, agent, activeId, seen]);

  useEffect(() => {
    if (!poolTouched.current && poolTotal > 0) setPoolOpen(true);
  }, [poolTotal]);
  const togglePool = useCallback(() => {
    poolTouched.current = true;
    setPoolOpen((v) => !v);
  }, []);

  const searching = keyword.trim().length > 0;

  const renderItem = (s: SessionSummary, inHall = false) => (
    <SessionItem key={s.sessionId} s={s} active={s.sessionId === activeId} unread={isUnread(s)} inHall={inHall} onSelect={onSelect} />
  );

  return (
    <section className={`queue${open ? ' open' : ''}`} aria-label="会话列表">
      <div className="queue-top">
        <div className="queue-search-wrap">
          <Icon name="search" size={16} />
          <input
            ref={searchInput}
            className="queue-search"
            aria-label="搜索访客或消息"
            placeholder="搜索访客 / 消息…"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
          />
          {keyword && (
            <button
              type="button"
              className="queue-clear"
              aria-label="清除搜索"
              onClick={() => { setKeyword(''); searchInput.current?.focus(); }}
            ><Icon name="x" size={14} /></button>
          )}
        </div>
      </div>

      <div className="queue-scroll">
        {/* 接待大厅 */}
        <div className="queue-section queue-pool" role="group" aria-label="接待大厅">
          <button
            type="button"
            className="q-section-head"
            aria-expanded={poolOpen}
            onClick={togglePool}
          >
            <Icon name="inbox" size={16} />
            <span className="q-section-title">接待大厅</span>
            {/* 搜索时数字跟着列表走（匹配数/总数），不搜索时就是待接待总数 */}
            {searching
              ? poolTotal > 0 && (
                <span className="q-num" title={`搜索匹配 ${pool.length} 位，共 ${poolTotal} 位访客待接待`}>
                  {pool.length}/{poolTotal}
                </span>
              )
              : <span className="q-num" title={`${poolTotal} 位访客待接待`}>{ready ? poolTotal : '—'}</span>}
            <Icon name="chevron-down" className={`q-caret${poolOpen ? ' open' : ''}`} size={14} />
          </button>
          <div className={`q-collapse${poolOpen ? ' open' : ''}`} aria-hidden={!poolOpen}>
            <div className="q-collapse-inner">
              <div role="list" className="q-list">
                {pool.map((s) => renderItem(s, true))}
                {!pool.length && (
                  <div className="section-empty">
                    {!ready ? '连接中…' : searching && poolTotal > 0 ? '没有匹配的待接待访客' : '暂无待接待客户'}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* 会话列表 */}
        <div className="queue-section" role="group" aria-label="会话列表">
          <button
            type="button"
            className="q-section-head"
            aria-expanded={listOpen}
            onClick={() => setListOpen((v) => !v)}
          >
            <Icon name="list" size={16} />
            <span className="q-section-title">会话列表</span>
            {unreadTotal > 0 && <span className="q-num" title={`${unreadTotal} 个会话有新消息`}>有未读</span>}
            <Icon name="chevron-down" className={`q-caret${listOpen ? ' open' : ''}`} size={14} />
          </button>
          <div className={`q-collapse${listOpen ? ' open' : ''}`} aria-hidden={!listOpen}>
            <div className="q-collapse-inner">
              <div className="q-filter-row" role="tablist" aria-label="会话筛选">
                {FILTERS.map((f) => (
                  <button
                    key={f.key}
                    role="tab"
                    aria-selected={filter === f.key}
                    aria-label={`${f.label}，${ready ? `${tabCounts[f.key]} 个会话` : '正在同步'}${tabUnread[f.key] ? '，有新消息' : ''}`}
                    title={ready ? `${tabCounts[f.key]} 个会话` : '正在同步'}
                    className={filter === f.key ? 'active' : ''}
                    onClick={() => setFilter(f.key)}
                  >
                    <span>{f.label}{tabUnread[f.key] && <span className="q-tab-dot" title="该分类有新消息" aria-label="有新消息" />}</span>
                  </button>
                ))}
              </div>
              {searching && <p className="q-search-result" role="status">当前分类匹配 {others.length} 个会话</p>}
              <div role="list" className="q-list">
                {others.map((s) => renderItem(s))}
                {!others.length && (
                  <div className="section-empty">
                    {!ready ? '正在同步会话…' : searching ? '没有匹配的会话，试试其他关键词'
                      : filter === 'reply'
                        ? (poolTotal > 0 ? '暂无待回复会话，可先查看接待大厅' : '暂无待回复会话')
                        : '暂无会话'}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
