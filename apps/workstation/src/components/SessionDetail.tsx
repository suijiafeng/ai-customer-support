import React, { useState } from 'react';
import { isUrgentSession, type SessionSummary, type Ticket } from '@assistflow/shared';
import { fmtTime, intentText, requestJson } from '../api.js';
import { showToast, confirmDialog } from '../ui/feedback.js';
import Icon from '../ui/Icon.js';
import { copyText } from '../ui/clipboard.js';

const SENTIMENT_TEXT: Record<string, string> = { positive: '积极', neutral: '中性', negative: '消极' };
const TICKET_STATUS: Record<string, string> = { open: '待处理', processing: '处理中', resolved: '已解决' };

interface SessionDetailProps {
  session: SessionSummary;
  onClose: () => void;
  canResolve?: boolean;
  /** 宽屏常驻在聊天区右侧（无遮罩、无底部弹出动画） */
  docked?: boolean;
}

export default function SessionDetail({ session, onClose, canResolve = true, docked = false }: SessionDetailProps) {
  const [resolving, setResolving] = useState(false);
  const wf = session.workflow;
  const ticket: Ticket | null = wf?.ticket || null;

  const resolve = async () => {
    if (resolving || session.status === 'closed' || !canResolve) return;
    const ok = await confirmDialog('确认将该会话标记为已解决？关联跟进事项会一并解决。', {
      confirmText: '标记解决',
    });
    if (!ok) return;
    setResolving(true);
    try {
      await requestJson(`/api/sessions/${encodeURIComponent(session.sessionId)}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: '客服标记解决' }),
      });
      // 会话状态经 SSE 推送回队列，无需本地改状态
    } catch {
      showToast('操作失败，请重试', 'error');
    } finally {
      setResolving(false);
    }
  };

  return (
    <aside className={`detail-pane${docked ? ' docked' : ''}`} aria-label="会话详情">
      <div className="detail-head">
        <span>会话详情</span>
        <button className="detail-close" aria-label="收起详情" onClick={onClose}><Icon name="x" size={16} /></button>
      </div>
      <div className="detail-scroll">
        <section>
          <h4>访客信息</h4>
          <dl>
            {session.profile?.contact && <div><dt>联系方式</dt><dd>{session.profile.contact}</dd></div>}
            {session.visitor?.code && (
              <div>
                <dt>访客编号</dt>
                <dd className="detail-code">
                  <span className="mono">{session.visitor.code}</span>
                  <button
                    type="button"
                    className="copy-btn"
                    aria-label="复制访客编号"
                    title="复制访客编号"
                    onClick={async () => {
                      const ok = await copyText(session.visitor!.code!);
                      showToast(ok ? '访客编号已复制' : '复制失败，请手动选择', ok ? 'success' : 'error');
                    }}
                  >
                    <Icon name="copy" size={14} />
                  </button>
                </dd>
              </div>
            )}
            <div><dt>开始时间</dt><dd>{fmtTime(session.createdAt) || '—'}</dd></div>
            <div><dt>优先级</dt><dd>{isUrgentSession(session) ? <span className="prio-tag">急</span> : '普通'}</dd></div>
          </dl>
          {(session.visitor?.ip || session.visitor?.device || session.visitor?.pageUrl) && (
            <details className="detail-technical">
              <summary>来源与设备<Icon name="chevron-down" size={14} /></summary>
              <dl>
                {session.visitor?.ip && <div><dt>IP 地址</dt><dd className="mono">{session.visitor.ip}</dd></div>}
                {session.visitor?.device && <div><dt>设备</dt><dd>{session.visitor.device}</dd></div>}
                {session.visitor?.pageUrl && <div><dt>发起页面</dt><dd><a href={session.visitor.pageUrl} target="_blank" rel="noopener noreferrer">{session.visitor.pageUrl}</a></dd></div>}
              </dl>
            </details>
          )}
        </section>

        {wf && (
          <section className="detail-analysis">
            <h4><Icon name="zap" size={15} />AI 辅助信息</h4>
            <dl>
              <div><dt>最近意图</dt><dd>{intentText(wf.intent)}</dd></div>
              <div><dt>情绪</dt><dd>{SENTIMENT_TEXT[wf.sentiment] || wf.sentiment}</dd></div>
              <div><dt>AI 回复</dt><dd>{wf.ai?.used ? `${wf.ai.provider} ${wf.ai.model}` : '本地规则'}</dd></div>
            </dl>
            {wf.sources?.length > 0 && (
              <div className="faq-sources">
                <span className="sources-label">参考知识</span>
                {wf.sources.map((s) => (
                  <div key={s.id} className="faq-source"><span>{s.question}</span><i title="本地检索匹配分值">{s.score}</i></div>
                ))}
              </div>
            )}
          </section>
        )}

        {wf?.inquiry && (
          <section>
            <h4>关联咨询</h4>
            <dl>
              <div><dt>编号</dt><dd className="mono">{wf.inquiry.id}</dd></div>
              <div><dt>标题</dt><dd>{wf.inquiry.title}</dd></div>
              <div><dt>状态</dt><dd>{wf.inquiry.statusText}</dd></div>
            </dl>
          </section>
        )}

        {ticket && (
          <section className="detail-ticket">
            <h4><Icon name="list" size={15} />跟进事项</h4>
            <dl>
              <div><dt>编号</dt><dd className="mono">{ticket.id}</dd></div>
              <div><dt>状态</dt><dd>{TICKET_STATUS[ticket.status] || ticket.status}</dd></div>
              <div><dt>事由</dt><dd>{ticket.reason}</dd></div>
            </dl>
          </section>
        )}
      </div>
      <div className="detail-foot">
        <button
          className={`resolve-btn${resolving ? ' loading' : ''}`}
          disabled={session.status === 'closed' || resolving || !canResolve}
          title={canResolve ? undefined : '非本人接待，无法标记解决'}
          onClick={resolve}
        >
          {session.status === 'closed'
            ? '会话已关闭'
            : !canResolve
              ? '非本人接待'
              : resolving ? '处理中…' : <><Icon name="check" size={13} />标记解决</>}
        </button>
      </div>
    </aside>
  );
}
