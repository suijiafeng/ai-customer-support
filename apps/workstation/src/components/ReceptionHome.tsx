import React, { useMemo } from 'react';
import { compareRecentSessions, compareWaitingSessions, isAwaitingHuman, isUrgentSession, visitorDisplayName, type SessionSummary } from '@assistflow/shared';
import { fmtTime, intentText, type AgentIdentity } from '../api.js';
import Icon from '../ui/Icon.js';
import EmptyState from '../ui/EmptyState.js';
import './ReceptionHome.css';

type Focus = 'waiting' | 'reply' | 'active' | 'bot';
export interface ReceptionView { focus: Focus; keyword: string }

const SECTIONS: Array<{ key: Focus; label: string; title: string; description: string; icon: 'inbox' | 'message-circle' | 'user' | 'zap'; empty: string }> = [
  { key: 'waiting', label: '待接待', title: '等待人工接待', description: '先查看对话，发送首条回复后会话归入你的名下。', icon: 'inbox', empty: '当前没有等待人工的访客' },
  { key: 'reply', label: '我的待回复', title: '需要你回复', description: '这些会话由你接待，访客发来了新消息。', icon: 'message-circle', empty: '你的会话都已回复' },
  { key: 'active', label: '我的处理中', title: '正在跟进的会话', description: '你已回复，正在等待访客的进一步消息。', icon: 'user', empty: '当前没有正在跟进的会话' },
  { key: 'bot', label: 'AI 接待中', title: '正在自动接待', description: '暂未转人工的对话，点开可查看回复和处理记录。', icon: 'zap', empty: '当前没有自动接待中的会话' },
];

function preview(message: string): string {
  return message.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/(\*\*|__|`{1,3}|~~)/g, '').replace(/\s+/g, ' ').trim();
}

function lastUpdated(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toDateString() === new Date().toDateString()
    ? fmtTime(iso)
    : `${date.getMonth() + 1}/${date.getDate()} ${fmtTime(iso)}`;
}

interface ReceptionHomeProps {
  sessions: SessionSummary[];
  agent: AgentIdentity;
  ready: boolean;
  connected: boolean;
  onSelect: (sessionId: string) => void;
  view: ReceptionView;
  onViewChange: (view: ReceptionView) => void;
}

export default function ReceptionHome({ sessions, agent, ready, connected, onSelect, view, onViewChange }: ReceptionHomeProps) {
  const { focus, keyword } = view;
  const setKeyword = (keyword: string) => onViewChange({ ...view, keyword });
  const groups = useMemo(() => {
    const open = sessions.filter((s) => s.status !== 'closed' && String(s.status) !== 'resolved');
    const mine = open.filter((s) => s.assignedAgentId === agent.id && !isAwaitingHuman(s));
    return {
      waiting: open.filter(isAwaitingHuman).sort(compareWaitingSessions),
      reply: mine.filter((s) => s.lastMessageRole === 'user').sort(compareRecentSessions),
      active: mine.filter((s) => s.lastMessageRole !== 'user').sort(compareRecentSessions),
      bot: open.filter((s) => s.status === 'bot' && !s.assignedAgentId).sort(compareRecentSessions),
    };
  }, [sessions, agent.id]);
  const section = SECTIONS.find((item) => item.key === focus)!;
  const visible = useMemo(() => {
    const query = keyword.trim().toLowerCase();
    return groups[focus].filter((s) => !query || [s.displayName, visitorDisplayName(s.displayName), s.lastMessage, s.inquiryId || '', intentText(s.lastIntent)].some((value) => value.toLowerCase().includes(query)));
  }, [groups, focus, keyword]);
  const nextSession = groups.reply[0] || groups.waiting[0];

  return (
    <main className="reception" aria-label="接待总览" aria-busy={!ready}>
      <header className="reception-header">
        <div>
          <div className="reception-eyebrow">会话接待 <span>/</span> 工作概览</div>
          <h1>接待总览</h1>
          <p>待接待访客和你的进行中会话，集中在这里处理。</p>
        </div>
        {ready && nextSession && (
          <button className="reception-primary" type="button" onClick={() => onSelect(nextSession.sessionId)}>
            <Icon name="message-circle" size={17} />
            {groups.reply.length ? '继续待回复会话' : '查看下一位访客'}
          </button>
        )}
      </header>

      <div className="reception-stats" aria-label="按接待状态筛选">
        {SECTIONS.map((item) => (
          <button key={item.key} type="button" className={`reception-stat${focus === item.key ? ' selected' : ''}`} aria-pressed={focus === item.key} onClick={() => onViewChange({ focus: item.key, keyword: '' })}>
            <span className="reception-stat-label"><Icon name={item.icon} size={17} />{item.label}</span>
            <span className="reception-stat-number">{ready ? groups[item.key].length : '—'}<small>位</small></span>
            <span className="reception-stat-caption">{item.key === 'waiting' ? '已转人工 · 尚未认领' : item.key === 'reply' ? '访客已发送新消息' : item.key === 'active' ? '等待访客进一步回复' : '无需人工认领'}</span>
          </button>
        ))}
      </div>

      {!connected && ready && <p className="reception-reconnecting" role="status"><Icon name="refresh" size={15} />实时连接正在恢复，会话列表会继续自动更新。</p>}

      <section className="reception-list" aria-labelledby="reception-list-heading">
        <div className="reception-list-head">
          <div><h2 id="reception-list-heading">{section.title}<span>{ready ? groups[focus].length : '—'}</span></h2><p>{section.description}</p></div>
          <div className="reception-search">
            <Icon name="search" size={16} />
            <input aria-label="搜索总览中的访客或消息" placeholder="搜索访客或消息" value={keyword} onChange={(event) => setKeyword(event.target.value)} />
            {keyword && <button type="button" aria-label="清除总览搜索" onClick={() => setKeyword('')}><Icon name="x" size={15} /></button>}
          </div>
        </div>

        {!ready ? (
          <div className="reception-loading" role="status"><Icon name="refresh" size={20} /><strong>正在同步会话</strong><span>连接成功后会自动显示当前可见的访客。</span></div>
        ) : visible.length ? (
          <div className="reception-table-wrap">
            <table className="reception-table">
              <thead><tr><th>访客</th><th>最近消息</th><th>最近更新</th><th><span className="reception-sr-only">操作</span></th></tr></thead>
              <tbody>{visible.map((session) => {
                const name = visitorDisplayName(session.displayName);
                const urgent = isUrgentSession(session);
                return <tr key={session.sessionId}>
                  <td><div className="reception-person"><span className={`reception-avatar${urgent ? ' attention' : ''}`} aria-hidden="true">{name.startsWith('访客 ') ? name.slice(-2) : name.slice(0, 1)}</span><div><strong>{name}</strong><span>{intentText(session.lastIntent)}</span></div></div></td>
                  <td><div className="reception-message">{urgent && <span className="reception-urgent">紧急</span>}<span>{preview(session.lastMessage) || '暂无消息'}</span></div></td>
                  <td className="reception-updated"><time dateTime={session.updatedAt}>{lastUpdated(session.updatedAt)}</time></td>
                  <td className="reception-open-cell"><button type="button" className="reception-open" aria-label={`查看${name}的会话`} onClick={() => onSelect(session.sessionId)}>查看会话</button></td>
                </tr>;
              })}</tbody>
            </table>
          </div>
        ) : (
          <EmptyState icon={keyword.trim() ? 'search' : 'chat'} title={keyword.trim() ? '没有找到匹配的会话' : section.empty} hint={keyword.trim() ? '换个关键词，或清除搜索查看这个分类中的全部会话。' : focus === 'waiting' ? '访客请求转人工后，会出现在这里。你也可以查看其他分类。' : '有新的会话变化时，这里会自动更新。'} action={keyword.trim() ? { label: '清除搜索', onClick: () => setKeyword('') } : undefined} />
        )}
        {ready && <footer className="reception-list-foot"><span>{keyword.trim() ? `匹配 ${visible.length} 位，共 ${groups[focus].length} 位` : '仅显示当前账号有权查看的会话'}</span><span>{focus === 'waiting' ? '紧急优先 · 按最近更新排序' : '按最近更新排序'}</span></footer>}
      </section>

      <section className="reception-guide" aria-label="接待提示">
        <span className="reception-guide-icon"><Icon name="message-circle" size={21} /></span>
        <div><h2>查看上下文，再开始回复</h2><p>打开会话可以看到历史消息、访客信息和跟进事项。发送首条回复后开始人工接待，自动回复会暂停。</p></div>
      </section>
    </main>
  );
}
