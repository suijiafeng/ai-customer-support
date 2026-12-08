import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fmtTime, linkParts, type AgentActionCard } from '@assistflow/shared';
import { Markdown } from './markdown.js';
import { newId, type PendingImage } from './chatApi.js';
import { useDraggablePanel, type ResizeDir } from './hooks/useDraggablePanel.js';
import EmojiPicker from './EmojiPicker.js';
import { useDraggableFab } from './hooks/useDraggableFab.js';
import { useEmojiPicker } from './hooks/useEmojiPicker.js';
import { useSendCooldown } from './hooks/useSendCooldown.js';
import { useChatSession } from './hooks/useChatSession.js';
import type { ThemeVars } from './theme.js';

interface WidgetProps {
  apiBase: string;
  title?: string;
  siteKey: string;
  /** 租户ID（data-name），与 siteKey 成对，后端校验两者匹配 */
  tenantId: string;
  /** 主题色变量（data-theme 解析后），挂到根节点覆盖 CSS 变量默认值 */
  theme?: ThemeVars;
}

const imageEnabled = false; // 是否启用图片发送（后端未实现相关接口，暂时隐藏入口）

// 访客快捷消息：使用内置 FAQ 问题原文，确保一键发送后能命中对应回复。
// 窗口八个方向的拉伸手柄（四边 + 四角）
const RESIZE_DIRS: ResizeDir[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];

function fileToDataUrl(file: File): Promise<PendingImage> {
  return new Promise((resolve) => {
    const r = new FileReader();
    r.onload = () =>
      resolve({ id: newId(), dataUrl: r.result as string, name: file.name || 'image', type: file.type });
    r.readAsDataURL(file);
  });
}

const QUICK_MESSAGES = [
  '项目怎么报价？',
  '咨询项目前需要准备什么？',
  '合作流程是什么？',
  '是否有最低合作预算？',
  '如何联系客户服务？',
];

// 只读取访客接口公开的字段；工具名、参数和调用记录不属于访客卡片。
type VisitorAction = Pick<AgentActionCard, 'id' | 'title' | 'summary' | 'status' | 'demo'>;
const ACTION_STATUS: Record<AgentActionCard['status'], { label: string; hint: string; tone: string }> = {
  pending: { label: '待你确认', hint: '确认后才会办理这项操作。', tone: 'pending' },
  confirmed: { label: '已确认，处理中', hint: '请等待办理结果。', tone: 'pending' },
  cancelled: { label: '已取消', hint: '这项请求已取消。', tone: 'muted' },
  done: { label: '已完成', hint: '办理结果已更新，请查看后续回复。', tone: 'success' },
  failed: { label: '办理未完成', hint: '请查看回复中的原因，或转人工协助。', tone: 'error' },
};

function ActionCard({ action, decidingId, error, onDecide }: {
  action: VisitorAction;
  decidingId: string | null;
  error?: string;
  onDecide: (id: string, decision: 'confirm' | 'cancel') => void;
}) {
  const status = ACTION_STATUS[action.status] || { label: '状态暂不可用', hint: '请等待消息同步后核对结果。', tone: 'muted' };
  const submitting = decidingId === action.id;
  return (
    <section className={`agent-card agent-card--${status.tone}`} aria-label={action.title} aria-busy={submitting}>
      <div className="agent-card-head">
        <span className="agent-card-label">操作确认</span>
        <span className="agent-card-status" role="status">{submitting ? '正在提交…' : status.label}</span>
      </div>
      <h3 className="agent-card-title">{action.title}</h3>
      <p className="agent-card-summary">{action.summary}</p>
      {action.demo && <div className="agent-demo">演示订单 · 不会操作真实订单</div>}
      <p className="agent-card-hint">{status.hint}</p>
      {error && <p className="agent-card-error" role="alert">{error}</p>}
      {action.status === 'pending' && (
        <>
          <div className="agent-card-actions">
            <button type="button" disabled={decidingId !== null} onClick={() => onDecide(action.id, 'cancel')}>取消操作</button>
            <button type="button" className="primary" disabled={decidingId !== null} onClick={() => onDecide(action.id, 'confirm')}>确认办理</button>
          </div>
        </>
      )}
    </section>
  );
}

export default function Widget({ apiBase, title, siteKey, tenantId, theme }: WidgetProps) {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState('');
  const [pending, setPending] = useState<PendingImage[]>([]); // 待发送图片附件
  const [showQuick, setShowQuick] = useState(false);
  const [actionError, setActionError] = useState<{ id: string; message: string } | null>(null);
  // 触屏设备（手机/平板）没有物理 Enter/Shift，占位文字不提键盘快捷键；软键盘回车键显示为「发送」
  const [touch] = useState(
    () => typeof window !== 'undefined' && !!window.matchMedia?.('(hover: none) and (pointer: coarse)').matches,
  );
  const [unread, setUnread] = useState(0); // 关闭状态下收到的新回复数（FAB 红点）
  const seenInboundRef = useRef(0); // 已读的 AI/客服消息数
  const baselinedRef = useRef(false); // 首次同步完成后才开始计增量，避免历史消息触发红点

  const taEl = useRef<HTMLTextAreaElement | null>(null);
  const fileEl = useRef<HTMLInputElement | null>(null);
  const composerAreaRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLButtonElement>(null);

  const {
    mobile,
    narrow,
    panelPos,
    setPanelPos,
    panelSize,
    dragging,
    panelRef: panelEl,
    onHeadDown,
    onHeadMove,
    onHeadUp,
    onResizeDown,
    onResizeMove,
    onResizeUp,
  } = useDraggablePanel();

  const { fabRef, fabPos, fabDragging, onFabDown, onFabMove, onFabUp, consumeDrag } =
    useDraggableFab();

  const { cooldown, checkRateLimit, startCooldown } = useSendCooldown();

  const {
    showEmoji,
    toggleEmoji,
    handleSelect: handleEmojiSelect,
    close: closeEmoji,
  } = useEmojiPicker({
    onInsert: (emoji) => {
      setInput((v) => v + emoji);
      taEl.current?.focus();
    },
    onOpen: () => setShowQuick(false),
  });

  // 防滚动穿透只在移动端做（全屏面板 + backdrop + body 锁）：
  // 桌面端面板是右下角浮窗，不遮罩、不锁滚动，宿主页面保持完全可用；
  // 聊天列表自身的 overscroll-behavior: contain 已阻止滚动链传给宿主。
  useEffect(() => {
    if (!(open && mobile)) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, [open, mobile]);

  // backdrop 上的 wheel/touchmove 必须用原生非被动监听器才能 preventDefault；
  // React 合成事件的 onWheel/onTouchMove 在 Chrome 中默认被标记为 passive，调用
  // preventDefault() 无效并触发控制台警告。
  useEffect(() => {
    if (!(open && mobile)) return;
    const el = backdropRef.current;
    if (!el) return;
    const noScroll = (e: Event) => e.preventDefault();
    el.addEventListener('wheel', noScroll, { passive: false });
    el.addEventListener('touchmove', noScroll, { passive: false });
    return () => {
      el.removeEventListener('wheel', noScroll);
      el.removeEventListener('touchmove', noScroll);
    };
  }, [open, mobile]);

  // 点击 composer 区域外时关闭表情/快捷提问弹层
  // widget 运行在 Shadow DOM 中，e.target 在 shadow 边界外会被重定向；
  // 用 composedPath() 获取真实路径，再检查 composerAreaRef 是否在路径上。
  useEffect(() => {
    if (!showEmoji && !showQuick) return;
    const root = (composerAreaRef.current?.getRootNode() ?? document) as Document | ShadowRoot;
    const onDown = (e: MouseEvent) => {
      const inside = e.composedPath().includes(composerAreaRef.current as EventTarget);
      if (!inside) {
        closeEmoji();
        setShowQuick(false);
      }
    };
    root.addEventListener('mousedown', onDown as EventListener);
    return () => root.removeEventListener('mousedown', onDown as EventListener);
  }, [showEmoji, showQuick, closeEmoji]);

  // Esc：先收起表情/快捷提问弹层，再按一次关闭整个窗口，焦点还给悬浮球
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented) return;
      if (showEmoji || showQuick) {
        closeEmoji();
        setShowQuick(false);
        return;
      }
      setOpen(false);
      fabRef.current?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, showEmoji, showQuick, closeEmoji, fabRef]);

  const clearPending = useCallback(() => setPending([]), []);
  const onSendStart = useCallback(() => {
    closeEmoji();
    setShowQuick(false);
  }, [closeEmoji]);

  const {
    connection,
    messages,
    sending,
    atBottom,
    keyInvalid,
    listEl,
    scrollToBottom,
    resetAtBottom,
    onListScroll,
    send,
    retrySend,
    decideAction,
    decidingId,
    humanAssigned,
    waitingHuman,
    switchToAi,
  } = useChatSession({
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
  });

  // 标题默认显示品牌名，不再向访客暴露内部会话 ID
  const displayTitle = title || 'AssistFlow 在线客服';
  const connectionText = keyInvalid
    ? '服务暂不可用'
    : connection === 'syncing'
      ? '连接中，正在同步消息'
      : connection === 'idle'
        ? (messages.length ? '实时连接已断开' : '输入问题，开始咨询')
        : humanAssigned
        ? '人工客服接待中'
        : waitingHuman
          ? '等待人工接入 · 消息已同步'
          : '消息已同步';

  const handleDecide = useCallback(async (id: string, decision: 'confirm' | 'cancel') => {
    if (decidingId !== null) return;
    setActionError(null);
    try {
      await decideAction(id, decision);
    } catch (error: any) {
      // 网络失败不能推断操作成功或失败；保留服务端状态，等待同步后再核对。
      setActionError({ id, message: error?.code === 'action_not_found'
        ? '操作记录已失效，请核对结果后重新发起。'
        : '暂未取得办理结果。请等待消息同步，核对后再试。' });
    }
  }, [decideAction, decidingId]);

  // 未读红点：首次同步后建立基准，之后关闭状态下收到新消息才计数；打开即清零
  const inboundCount = useMemo(
    // system=接管/交还提示，同样是访客需要看到的进展，一并计入未读
    () => messages.filter((m) => m.from === 'ai' || m.from === 'agent' || m.from === 'system').length,
    [messages],
  );
  useEffect(() => {
    if (open) {
      seenInboundRef.current = inboundCount;
      setUnread(0);
      return;
    }
    // 首次同步完成时建立基准，不触发红点
    if (!baselinedRef.current && connection === 'synced') {
      baselinedRef.current = true;
      seenInboundRef.current = inboundCount;
      return;
    }
    if (baselinedRef.current && inboundCount > seenInboundRef.current) {
      setUnread(inboundCount - seenInboundRef.current);
    }
  }, [inboundCount, open, connection]);

  const addFiles = useCallback(
    async (files: File[]) => {
      if (!imageEnabled) return;
      const imgs = files
        .filter((f) => f && f.type.startsWith('image/') && f.size <= 750 * 1024)
        .slice(0, 4 - pending.length);
      const items = await Promise.all(imgs.map(fileToDataUrl));
      setPending((p) => [...p, ...items].slice(0, 4));
    },
    [pending.length]
  );

  const onPaste = useCallback(
    (e: React.ClipboardEvent) => {
      const items = [...(e.clipboardData?.items || [])].filter((i) => i.type.startsWith('image/'));
      if (items.length) {
        e.preventDefault();
        addFiles(items.map((i) => i.getAsFile()).filter((f): f is File => Boolean(f)));
      }
    },
    [addFiles]
  );

  const onPickFiles = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      addFiles([...(e.target.files || [])]);
      e.target.value = '';
    },
    [addFiles]
  );

  const removePending = useCallback(
    (i: number) => setPending((p) => p.filter((_, idx) => idx !== i)),
    []
  );

  const onKey = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        if (cooldown > 0) return; // 倒计时中禁用 Enter 等快捷键发送
        send();
      }
    },
    [send, cooldown]
  );

  const toggle = useCallback(() => {
    setOpen((v) => {
      const next = !v;
      if (next) {
        setPanelPos(null); // 每次打开都居中
        resetAtBottom();
        scrollToBottom();
      }
      return next;
    });
  }, [setPanelPos, resetAtBottom, scrollToBottom]);

  // 窗口内联定位：拖动后用 left/top，否则留空由 CSS 居中；拉伸过的宽高持续生效（移动端始终全屏）
  const panelStyle = useMemo<React.CSSProperties>(() => ({
    ...(panelSize && !mobile ? { width: panelSize.w, height: panelSize.h } : {}),
    ...(panelPos && !mobile
      ? { left: panelPos.x, top: panelPos.y, right: 'auto', bottom: 'auto', margin: 0 }
      : {}),
  }), [panelSize, panelPos, mobile]);

  // 悬浮球：拖动后改为 fixed + left/top，吸附/拖动位置均由 hook 计算
  const fabStyle = useMemo<React.CSSProperties | undefined>(() =>
    fabPos ? { position: 'fixed', left: fabPos.x, top: fabPos.y, right: 'auto', bottom: 'auto' } : undefined,
  [fabPos]);

  return (
    <div
      className={`afw${mobile ? ' mobile' : narrow ? ' narrow' : ''}`}
      style={theme ? ({
        '--afw-brand': theme.brand,
        '--afw-brand-rgb': theme.brandRgb,
        '--afw-brand-soft': theme.brandSoft,
      } as React.CSSProperties) : undefined}
    >
      {open && (
        <>
          {mobile && (
            <button
              ref={backdropRef}
              className="backdrop"
              type="button"
              aria-label="关闭聊天窗口"
              onClick={toggle}
            />
          )}
          <div className={`panel${dragging ? ' dragging' : ''}`} ref={panelEl} style={panelStyle} role="dialog" aria-label={displayTitle}>
            {!mobile &&
              RESIZE_DIRS.map((dir) => (
                <div
                  key={dir}
                  className={`rs rs-${dir}`}
                  onPointerDown={(e) => onResizeDown(e, dir)}
                  onPointerMove={onResizeMove}
                  onPointerUp={onResizeUp}
                  onPointerCancel={onResizeUp}
                />
              ))}
            <div
              className="head"
              onPointerDown={onHeadDown}
              onPointerMove={onHeadMove}
              onPointerUp={onHeadUp}
              onPointerCancel={onHeadUp}
            >
              <span className="title">
                <span className="logo" aria-hidden="true">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><line x1="8" y1="8" x2="16" y2="8"/><line x1="8" y1="12" x2="13" y2="12"/></svg>
                </span>
                <span className="title-text">
                  <span className="title-name">{displayTitle}</span>
                  <span className={`sub ${keyInvalid ? 'unavailable' : connection === 'synced' ? 'ok' : connection === 'syncing' ? 'busy' : ''}`} role="status">
                    {connection !== 'idle' && !keyInvalid && <span className="dot" aria-hidden="true" />}
                    {connectionText}
                  </span>
                </span>
              </span>
              <button className="x" onClick={toggle} aria-label="关闭">×</button>
            </div>
            <div className="list-wrap">
              <div className="list" ref={listEl} onScroll={onListScroll}>
                {messages.length === 0 && (
                  <>
                    <div className="welcome">
                      <span className="welcome-label">在线咨询</span>
                      <h2>有什么可以帮你？</h2>
                      <p>直接输入问题，或从下面的常见问题开始。需要更多帮助，也可以转人工。</p>
                    </div>
                    {/* 快捷提问平铺成标签：点击填入输入框（与工具栏里的快捷提问弹层行为一致） */}
                    <div className="quick-chips" aria-label="快捷提问">
                      <span className="quick-chips-label">你可以这样问</span>
                      <div className="quick-chips-row">
                        {QUICK_MESSAGES.map((text) => (
                          <button key={text} type="button" className="quick-chip" onClick={() => { setInput(text); taEl.current?.focus(); }}>
                            {text}
                          </button>
                        ))}
                      </div>
                    </div>
                  </>
                )}
                {messages.map((m) => (
                  <div key={m.id} className={`row ${m.from}`}>
                    {m.from !== 'system' && (
                      <div className={`avatar ${m.from}`}>
                        {m.from === 'customer' ? '我' : m.from === 'ai' ? 'AI' : '客'}
                      </div>
                    )}
                    <div className="col">
                      {m.from !== 'customer' && m.from !== 'system' && (
                        <div className="meta">
                          {m.from === 'ai' ? '智能助手' : m.agentName || '人工客服'}
                        </div>
                      )}
                      {(!m.agentAction || m.content !== m.agentAction.summary || Boolean(m.attachments?.length)) && <div className="bubble">
                        {m.from === 'ai' && !m.content && !m.attachments?.length && (
                          <span className="typing-dots"><i></i><i></i><i></i></span>
                        )}
                        {m.content && (
                          (m.from === 'ai' || m.from === 'agent') ? (
                            // AI/客服消息按 Markdown 渲染；访客/系统消息保持纯文本（避免把输入当 Markdown）
                            <div className="txt"><Markdown text={m.content} /></div>
                          ) : (
                            <div className="txt">
                              {linkParts(m.content).map((part, i) =>
                                part.link ? (
                                  <a key={i} href={part.value} target="_blank" rel="noopener noreferrer">
                                    {part.value}
                                  </a>
                                ) : (
                                  <React.Fragment key={i}>{part.value}</React.Fragment>
                                )
                              )}
                            </div>
                          )
                        )}
                        {m.attachments && m.attachments.length > 0 && (
                          <div className="imgs">
                            {m.attachments.map((a, j) => (
                              <button
                                key={j}
                                className="image-link"
                                type="button"
                                onClick={() => window.open(a.dataUrl, '_blank')}
                              >
                                <img src={a.dataUrl} alt={a.name} />
                              </button>
                            ))}
                          </div>
                        )}
                      </div>}
                      {m.agentAction && (
                        <ActionCard
                          action={m.agentAction}
                          decidingId={decidingId}
                          error={actionError?.id === m.agentAction.id ? actionError.message : undefined}
                          onDecide={handleDecide}
                        />
                      )}
                      {m.from === 'customer' && m.status === 'sending' && (
                        <div className="msg-status">发送中…</div>
                      )}
                      {m.from === 'customer' && m.status === 'failed' && (
                        <div className="msg-status failed">
                          发送失败
                          <button type="button" className="retry-link" onClick={() => retrySend(m)}>重试</button>
                        </div>
                      )}
                      {m.from !== 'system' && m.status !== 'failed' && m.status !== 'sending' && (() => {
                        const t = fmtTime(m.createdAt);
                        return t ? <div className="time">{t}</div> : null;
                      })()}
                    </div>
                  </div>
                ))}
              </div>
              {!atBottom && (
                <button className="to-bottom" onClick={scrollToBottom} aria-label="回到底部">↓</button>
              )}
            </div>

            {pending.length > 0 && (
              <div className="previews">
                {pending.map((p, i) => (
                  <div key={p.id} className="thumb">
                    <img src={p.dataUrl} alt={p.name} />
                    <button onClick={() => removePending(i)}>×</button>
                  </div>
                ))}
              </div>
            )}

            <div ref={composerAreaRef} className="composer-area">
            {showEmoji && (
              <div className="emoji-pop">
                <EmojiPicker onSelect={handleEmojiSelect} />
              </div>
            )}

            {showQuick && !sending && (
              <div className="quick-pop" role="menu" aria-label="快捷提问">
                {QUICK_MESSAGES.map((text) => (
                  <button key={text} role="menuitem" onClick={() => { setInput(text); setShowQuick(false); taEl.current?.focus(); }}>
                    {text}
                  </button>
                ))}
              </div>
            )}

            {cooldown > 0 && (
              <div className="cooldown-bar" role="status">
                {`发送太频繁，请等 ${cooldown} 秒再试`}
              </div>
            )}
            {/* 人工接管期间 AI 让位：说明当前谁在接待，并给一个不必干等的出口 */}
            {/* 已转人工但还没人认领：告诉访客在排队，以及排队期间 AI 仍会先回答 */}
            {waitingHuman && !keyInvalid && (
              <div className="handoff-bar queue" role="status" aria-live="polite">
                <span className="queue-dot" aria-hidden="true" />
                <span>已为你转接人工客服，正在排队等待接入；接入前 AI 会继续为你解答</span>
              </div>
            )}
            {humanAssigned && !keyInvalid && (
              <div className="handoff-bar" role="status">
                <span>人工客服接待中，AI 已暂停自动回复</span>
                <button onClick={switchToAi} disabled={sending}>让 AI 先回答</button>
              </div>
            )}
            {keyInvalid ? (
              <div className="composer" role="status">
                <div className="key-invalid-bar">服务暂不可用，请联系管理员</div>
              </div>
            ) : (
            <div className="composer">
              <textarea
                rows={2}
                aria-label="输入消息"
                placeholder={touch ? '输入消息…' : '输入消息，Enter 发送…'}
                enterKeyHint="send"
                ref={taEl}
                value={input}
                maxLength={2000}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={onKey}
                onPaste={onPaste}
              />
              <div className="composer-foot">
                <div className="toolbar">
                  <button
                    className={`tool${showEmoji ? ' active' : ''}`}
                    title="表情"
                    aria-label="表情"
                    aria-pressed={showEmoji}
                    onClick={toggleEmoji}
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M8 13s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>
                  </button>
                  <button
                    className={`tool${showQuick ? ' active' : ''}`}
                    title="快捷提问"
                    aria-label="快捷提问"
                    aria-pressed={showQuick}
                    onClick={() => { setShowQuick((v) => !v); closeEmoji(); }}
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
                  </button>
                  {imageEnabled && (
                    <>
                      <button className="tool" title="发送图片/截图" onClick={() => fileEl.current?.click()}>
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
                      </button>
                      <input type="file" accept="image/*" multiple hidden ref={fileEl} onChange={onPickFiles} />
                    </>
                  )}
                  {!humanAssigned && !waitingHuman && (
                    <button type="button" className="tool handoff-tool"
                      disabled={sending || cooldown > 0} onClick={() => void send('转人工', { preserveDraft: true })}>
                      转人工
                    </button>
                  )}
                </div>
                {!touch && <span className="key-hint">Shift + Enter 换行</span>}
                <button
                  className="send"
                  onClick={() => send()}
                  disabled={sending || cooldown > 0 || (!input.trim() && pending.length === 0)}
                >
                  {sending ? '发送中' : '发送'}
                </button>
              </div>
            </div>
            )}
            </div>{/* composerAreaRef */}
          </div>
        </>
      )}
      {!open && (
        <button
          className={`fab${fabDragging ? ' dragging' : ''}`}
          ref={fabRef}
          style={fabStyle}
          onPointerDown={onFabDown}
          onPointerMove={onFabMove}
          onPointerUp={onFabUp}
          onPointerCancel={onFabUp}
          onClick={() => {
            if (consumeDrag()) return; // 拖拽结束触发的 click 不打开窗口
            toggle();
          }}
          aria-label={unread > 0 ? `有 ${unread} 条新消息` : '打开客服'}
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
          </svg>
          {unread > 0 && <span className="fab-badge">{unread > 99 ? '99+' : unread}</span>}
        </button>
      )}
    </div>
  );
}
