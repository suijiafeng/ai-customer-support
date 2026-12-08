import React, { useEffect, useMemo, useState } from 'react';
import { useHistoryBack } from '../hooks/useHistoryBack.js';
import { visitorDisplayName, type SessionSummary } from '@assistflow/shared';
import MessageList from './MessageList.js';
import Composer from './Composer.js';
import SessionDetail from './SessionDetail.js';
import Icon from '../ui/Icon.js';
import EmptyState from '../ui/EmptyState.js';
import { useSessionMessages, type ConnectionStatus } from '../hooks/useSessionMessages.js';
import { requestJson, type AgentIdentity } from '../api.js';
import { clearDraft, loadDraft, updateAttachmentDraft } from '../ui/drafts.js';
import { copyText } from '../ui/clipboard.js';
import { showToast } from '../ui/feedback.js';
import { agentStatus, agentToolLabel } from '../ui/agentLabels.js';

const CONNECTION_LABEL: Record<ConnectionStatus, string> = {
  synced: '消息已同步',
  syncing: '正在同步…',
  reconnecting: '连接中断，重连中…',
  revoked: '已无权查看，实时更新已停止',
};

// 会话接待状态标签（头部右侧）
const STATUS_PILL: Record<string, { label: string; tone: string }> = {
  bot: { label: 'AI 接待中', tone: 'ai' },
  waiting_human: { label: '待人工', tone: 'warn' },
  assigned: { label: '人工接待', tone: 'human' },
  closed: { label: '已结束', tone: 'muted' },
  resolved: { label: '已结束', tone: 'muted' },
};

// 宽屏默认展示详情栏；只有 ≤640px 的底部抽屉有遮罩，需要接管浏览器返回。
const DOCK_QUERY = '(min-width: 1280px)';
const DETAIL_OVERLAY_QUERY = '(max-width: 640px)';
function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const onChange = () => setMatches(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

function AgentAudit({ sessionId, tick }: { sessionId: string | null; tick: number }) {
  const [entries, setEntries] = useState<Array<{ id: string; tool: string; status: string; argsSummary: string; durationMs: number; demo: boolean }>>([]);
  useEffect(() => {
    if (!sessionId) return;
    let stop = false;
    requestJson<{ entries: typeof entries }>(`/api/sessions/${encodeURIComponent(sessionId)}/agent-audit`)
      .then((data) => { if (!stop) setEntries(data.entries || []); })
      .catch(() => { if (!stop) setEntries([]); });
    return () => { stop = true; };
  }, [sessionId, tick]);
  if (!entries.length) return null;
  return (
    <details className="agent-audit">
      <summary><Icon name="zap" size={14} /><span>工具执行记录</span><span className="trace-count">{entries.length} 条</span><Icon name="chevron-down" size={14} /></summary>
      <ul>
        {entries.map((entry) => (
          <li key={entry.id}>
            <div className="trace-line"><strong>{agentToolLabel(entry.tool)}</strong><span className={`action-status ${agentStatus(entry.status).tone}`}>{agentStatus(entry.status).label}</span></div>
            <p>{entry.argsSummary}</p>
            <small>{entry.demo ? '演示数据 · ' : ''}{entry.durationMs} ms</small>
          </li>
        ))}
      </ul>
    </details>
  );
}

function pageHost(url?: string | null): string {
  if (!url) return '';
  try { return new URL(url).host; } catch { return ''; }
}

interface ChatPanelProps {
  session: SessionSummary | null;
  /** 刚才还在看、现在被其他客服接走的会话（列表里已经没有了） */
  lostSession?: SessionSummary | null;
  onDismissLost?: () => void;
  agent: AgentIdentity;
}

/** 会话被别人抢先接待：说明情况，并把没发出去的草稿留给客服复制 */
function LostSessionNotice({ session, agent, onDismiss }: { session: SessionSummary; agent: AgentIdentity; onDismiss?: () => void }) {
  const [draft] = useState(() => loadDraft(agent.id, session.sessionId));
  const name = visitorDisplayName(session.displayName);
  const dismiss = () => {
    clearDraft(agent.id, session.sessionId);
    updateAttachmentDraft(agent.id, session.sessionId, (draft) => ({ ...draft, attachments: [] }));
    onDismiss?.();
  };
  return (
    <main className="chat">
      <div className="lost-session" role="status">
        <p className="lost-title">{name} 已不在你的会话列表里</p>
        <p className="lost-hint">
          通常是被其他客服抢先接待了。{draft ? '没发出去的回复保留在下面，可以复制后另作处理。' : ''}
        </p>
        {draft && <pre className="lost-draft">{draft}</pre>}
        <div className="lost-actions">
          {draft && (
            <button
              type="button"
              className="retry-btn"
              onClick={async () => {
                const ok = await copyText(draft);
                showToast(ok ? '草稿已复制' : '复制失败，请手动选择', ok ? 'success' : 'error');
              }}
            >
              复制草稿
            </button>
          )}
          <button type="button" className="retry-btn" onClick={dismiss}>{draft ? '丢弃并关闭' : '关闭'}</button>
        </div>
      </div>
    </main>
  );
}

export default function ChatPanel({ session, lostSession, onDismissLost, agent }: ChatPanelProps) {
  const sessionId = session?.sessionId || null;
  const { messages, applyServer, status, connection, reload } = useSessionMessages(sessionId);
  const docked = useMediaQuery(DOCK_QUERY);
  const detailOverlay = useMediaQuery(DETAIL_OVERLAY_QUERY);
  // 只有真正带遮罩的移动端抽屉进入 history，平板/桌面的详情栏直接开关。
  const [showDetail, setShowDetail] = useState(false);
  const closeDetail = useHistoryBack(showDetail && detailOverlay, () => setShowDetail(false));
  // 停靠模式（宽屏）：默认收起详情栏，聊天区优先（P0：三栏常驻时 1280px 下聊天区只剩约 680px）
  const [dockOpen, setDockOpen] = useState(false);
  // P0：未认领的会话需先点「认领并回复」才启用发送；首条回复发出后服务端自动归属认领人
  const [claimed, setClaimed] = useState(false);
  useEffect(() => { setClaimed(false); }, [sessionId]);
  const detailVisible = docked ? dockOpen : showDetail;
  const hideDetail = () => {
    if (docked) setDockOpen(false);
    else if (detailOverlay) closeDetail();
    else setShowDetail(false);
  };
  const toggleDetail = () => {
    if (docked) setDockOpen((v) => !v);
    else if (showDetail) hideDetail();
    else setShowDetail(true);
  };
  const canResolve = useMemo(
    () => Boolean(session && (agent.role === 'admin' || session.assignedAgentId === agent.id)),
    [session, agent.role, agent.id],
  );

  if (!session && lostSession) {
    return <LostSessionNotice key={lostSession.sessionId} session={lostSession} agent={agent} onDismiss={onDismissLost} />;
  }

  if (!session) {
    return (
      <main className="chat">
        <EmptyState
          icon="chat"
          title="还没有选中会话"
          hint={<>
            <span className="empty-hint-desktop">从左侧选择一个会话开始接待</span>
            <span className="empty-hint-mobile">点击左上角 ≡ 选择待接访客</span>
          </>}
        />
      </main>
    );
  }

  const pill = STATUS_PILL[session.status] || STATUS_PILL.bot;
  const host = pageHost(session.visitor?.pageUrl);
  // 与会话列表一致：自动生成的「访客 v-…」统一显示短码，访客编号原文在 title 和详情栏里
  const shortName = visitorDisplayName(session.displayName);

  return (
    <main className="chat">
      <div className="chat-head">
        <div className="chat-head-main">
          <span className="chat-head-name">
            {shortName}
          </span>
          <span className="chat-head-sub">
            <span className={`conn conn-${connection}`}>{CONNECTION_LABEL[connection] || connection}</span>
            {host && <span className="chat-head-from">来自 {host}</span>}
          </span>
        </div>
        <div className="chat-head-actions">
          <span className={`status-pill status-pill--${pill.tone}`} title={`${pill.label}${session.status === 'assigned' && session.assignedAgentName ? ` · ${session.assignedAgentName}` : ''}`}>
            {pill.label}
            {session.status === 'assigned' && session.assignedAgentName ? ` · ${session.assignedAgentName}` : ''}
          </span>
          <button
            className={`head-icon-btn${detailVisible ? ' active' : ''}`}
            aria-pressed={detailVisible}
            aria-label={detailVisible ? '收起会话详情' : '展开会话详情'}
            title={detailVisible ? '收起会话详情' : '展开会话详情'}
            onClick={toggleDetail}
          >
            <Icon name="panel-right" size={16} />
            <span>详情</span>
          </button>
        </div>
      </div>
      <div className="chat-body">
        <div className="chat-main">
          {status === 'error' ? (
            <div className="state-block">
              <Icon name="alert-triangle" size={24} style={{ color: '#f59e0b' }} />
              <p>历史消息加载失败</p>
              <button className="retry-btn" onClick={reload}>重试</button>
            </div>
          ) : (
            <MessageList messages={messages} customerName={shortName} status={status} currentAgentId={agent.id} />
          )}
          {!session.assignedAgentId && session.status !== 'closed' && !claimed && (
            <div className="claim-bar">
              <button type="button" className="claim-btn" onClick={() => setClaimed(true)}>
                认领并回复
              </button>
            </div>
          )}
          <AgentAudit key={sessionId} sessionId={sessionId} tick={messages.length} />
          <Composer sessionId={sessionId} agent={agent} onSent={applyServer} disabled={!session.assignedAgentId && session.status !== 'closed' && !claimed} />
        </div>
        {detailVisible && (
          <>
            {detailOverlay && <div className="detail-overlay" aria-hidden="true" onClick={closeDetail} />}
            <SessionDetail
              session={session}
              onClose={hideDetail}
              canResolve={canResolve}
              docked={docked}
            />
          </>
        )}
      </div>
    </main>
  );
}
