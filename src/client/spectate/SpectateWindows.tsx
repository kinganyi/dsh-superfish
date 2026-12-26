/**
 * 「旁观」全局浮层：挂在官方 shell.overlay（root list）槽位，不随会话行卸载。
 * 根容器全屏但 pointerEvents: none（不挡下面正常聊天），只有每个小窗本体接收指针事件。
 * 所有用户可读文字的字号 >= 15。
 */
import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import {
  SPECTATE_COLLAPSED_HEIGHT,
  SPECTATE_COLLAPSED_WIDTH,
  type SpectateManager,
} from './manager.ts';
import type { SpectateBlock, SpectatePhase, SpectateWindowState } from './types.ts';

const PHASE_COLOR: Record<SpectatePhase, string> = {
  running: '#16a34a',
  tool: '#2563eb',
  idle: '#6b7280',
  error: '#dc2626',
  unknown: '#9ca3af',
};

const iconButtonStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: 28,
  height: 28,
  padding: 0,
  border: '1px solid rgba(127,127,127,0.3)',
  borderRadius: 6,
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
  fontSize: 16,
  flex: '0 0 auto',
};

function IconButton(props: {
  label: string;
  onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  pressed?: boolean;
  children: ReactNode;
}): ReactNode {
  const [hovered, setHovered] = useState(false);
  return (
    <button
      type="button"
      aria-label={props.label}
      title={props.label}
      aria-pressed={props.pressed}
      onClick={props.onClick}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{ ...iconButtonStyle, background: hovered ? 'rgba(127,127,127,0.18)' : 'transparent' }}
    >
      {props.children}
    </button>
  );
}

function WindowIcon({ kind }: { kind: 'pin' | 'collapse' | 'expand' | 'open' | 'close' }): ReactNode {
  const paths: Record<string, ReactNode> = {
    pin: (
      <>
        <path d="M12 17v5" />
        <path d="M9 4h6l1 6 2 2H6l2-2 1-6z" />
      </>
    ),
    collapse: <path d="M5 12h14" />,
    expand: <path d="M4 9l8 6 8-6" />,
    open: (
      <>
        <path d="M14 4h6v6" />
        <path d="M20 4l-9 9" />
        <path d="M11 4H4v16h16v-7" />
      </>
    ),
    close: <path d="M6 6l12 12M18 6L6 18" />,
  };
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[kind]}
    </svg>
  );
}

function ReasoningBlockView({ block }: { block: Extract<SpectateBlock, { kind: 'reasoning' }> }): ReactNode {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        style={{
          border: 'none',
          background: 'transparent',
          color: 'inherit',
          cursor: 'pointer',
          padding: 0,
          fontSize: 15,
          opacity: 0.72,
        }}
      >
        {open ? '思考过程（点击收起）' : '思考过程（点击展开）'}
      </button>
      {open ? (
        <div style={{ fontSize: 15, opacity: 0.72, whiteSpace: 'pre-wrap', lineHeight: 1.55, marginTop: 4 }}>
          {block.text}
        </div>
      ) : null}
    </div>
  );
}

function ToolBlockView({ block }: { block: Extract<SpectateBlock, { kind: 'tool' }> }): ReactNode {
  const statusText = block.status === 'running' ? '执行中…' : block.status === 'ok' ? '已完成' : '失败';
  const preStyle: CSSProperties = {
    fontSize: 15,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    margin: '4px 0',
    fontFamily: 'inherit',
  };
  return (
    <div
      data-tool-status={block.status}
      style={{ border: '1px solid rgba(127,127,127,0.3)', borderRadius: 8, background: 'rgba(127,127,127,0.08)', padding: '7px 9px' }}
    >
      <div style={{ fontSize: 15, lineHeight: 1.5 }}>
        <span aria-hidden="true">● </span>
        调用工具：{block.name} · {statusText}
      </div>
      <details style={{ marginTop: 4 }}>
        <summary style={{ fontSize: 15, cursor: 'pointer' }}>工具参数（点击展开全文）</summary>
        <pre style={preStyle}>{block.argsSummary || '无'}</pre>
      </details>
      {block.status !== 'running' ? (
        <details style={{ marginTop: 4 }}>
          <summary style={{ fontSize: 15, cursor: 'pointer' }}>工具结果（点击展开全文）</summary>
          <pre style={preStyle}>{block.resultSummary !== undefined && block.resultSummary !== '' ? block.resultSummary : '暂无'}</pre>
        </details>
      ) : null}
    </div>
  );
}

function SpectateBlockView({ block }: { block: SpectateBlock }): ReactNode {
  if (block.kind === 'user') {
    if (block.isContextNote === true) {
      return (
        <div style={{ fontSize: 15, opacity: 0.62, lineHeight: 1.5, padding: '2px 0', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
          [上下文注入/系统消息] {block.text}
        </div>
      );
    }
    return (
      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <div
          style={{
            maxWidth: '88%',
            fontSize: 15,
            lineHeight: 1.55,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            background: 'rgba(37,99,235,0.1)',
            borderLeft: '3px solid #2563eb',
            borderRadius: 8,
            padding: '7px 10px',
          }}
        >
          {block.text}
        </div>
      </div>
    );
  }
  if (block.kind === 'assistant') {
    return (
      <div style={{ fontSize: 15, lineHeight: 1.6, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
        {block.text}
        {block.streaming ? (
          <span
            aria-hidden="true"
            style={{ display: 'inline-block', width: 7, height: 15, marginLeft: 2, background: 'currentColor', verticalAlign: 'text-bottom' }}
          />
        ) : null}
      </div>
    );
  }
  if (block.kind === 'reasoning') return <ReasoningBlockView block={block} />;
  if (block.kind === 'tool') return <ToolBlockView block={block} />;
  if (block.kind === 'notice' && block.tone === 'warn') {
    return (
      <div
        role="alert"
        data-notice-tone="warn"
        style={{
          fontSize: 15,
          fontWeight: 600,
          padding: '6px 9px',
          border: '1px solid #dc2626',
          borderLeft: '3px solid #dc2626',
          borderRadius: 6,
          background: 'rgba(220,38,38,0.1)',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        }}
      >
        {block.text}
      </div>
    );
  }
  return (
    <div style={{ textAlign: 'center', fontSize: 15, opacity: 0.65, padding: '3px 0', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
      {block.text}
    </div>
  );
}

function StatePanel({ message, retry }: { message: string; retry?: () => void }): ReactNode {
  return (
    <div style={{ padding: 16, fontSize: 15, lineHeight: 1.6, opacity: 0.8 }}>
      <div>{message}</div>
      {retry ? (
        <button
          type="button"
          onClick={retry}
          style={{ marginTop: 8, fontSize: 15, cursor: 'pointer', padding: '3px 10px' }}
        >
          重试
        </button>
      ) : null}
    </div>
  );
}

export interface SpectateWindowProps {
  readonly manager: SpectateManager;
  readonly windowState: SpectateWindowState;
  readonly openSession?: (sessionId: string) => void;
}

export function SpectateWindow({ manager, windowState: w, openSession }: SpectateWindowProps): ReactNode {
  const [composerOpen, setComposerOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [mode, setMode] = useState<'queue' | 'steer'>('queue');
  const [hasNew, setHasNew] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const lastRevisionRef = useRef(w.revision);
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    if (w.follow) {
      element.scrollTop = element.scrollHeight;
      setHasNew(false);
    } else if (w.revision !== lastRevisionRef.current) {
      setHasNew(true);
    }
    lastRevisionRef.current = w.revision;
  }, [w.revision, w.follow, w.collapsed]);

  const handleScroll = (): void => {
    const element = scrollRef.current;
    if (!element) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    if (distance > 48 && w.follow) manager.toggleFollow(w.sessionId, false);
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target && typeof target.closest === 'function' && target.closest('button')) return;
    manager.bringToFront(w.sessionId);
    dragRef.current = { startX: event.clientX, startY: event.clientY, origX: w.x, origY: w.y };
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // jsdom / older browsers may not implement pointer capture.
    }
    event.preventDefault();
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (!drag) return;
    manager.move(w.sessionId, drag.origX + (event.clientX - drag.startX), drag.origY + (event.clientY - drag.startY));
  };

  const handlePointerUp = (): void => {
    dragRef.current = null;
  };

  const baseStyle: CSSProperties = {
    position: 'fixed',
    left: w.x,
    top: w.y,
    width: w.collapsed ? SPECTATE_COLLAPSED_WIDTH : w.width,
    height: w.collapsed ? SPECTATE_COLLAPSED_HEIGHT : w.height,
    minWidth: w.collapsed ? SPECTATE_COLLAPSED_WIDTH : 340,
    minHeight: w.collapsed ? SPECTATE_COLLAPSED_HEIGHT : 260,
    zIndex: w.z,
    pointerEvents: 'auto',
    display: 'flex',
    flexDirection: 'column',
    background: 'Canvas',
    color: 'CanvasText',
    border: '1px solid rgba(127,127,127,0.45)',
    borderRadius: 12,
    boxShadow: '0 10px 30px rgba(0,0,0,0.28)',
    overflow: 'hidden',
    resize: w.collapsed ? 'none' : 'both',
    boxSizing: 'border-box',
  };

  const header = (
    <div
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        padding: '7px 8px',
        borderBottom: w.collapsed ? 'none' : '1px solid rgba(127,127,127,0.25)',
        cursor: 'grab',
        flexShrink: 0,
        touchAction: 'none',
        userSelect: 'none',
      }}
    >
      <span
        aria-hidden="true"
        data-spectate-status-dot={w.status.phase}
        style={{
          display: 'inline-block',
          width: 9,
          height: 9,
          borderRadius: '50%',
          background: PHASE_COLOR[w.status.phase],
          flex: '0 0 auto',
          opacity: w.status.phase === 'running' || w.status.phase === 'tool' ? 1 : 0.55,
          transition: 'opacity 500ms ease-in-out',
          animation: w.status.phase === 'running' || w.status.phase === 'tool' ? 'spectate-pulse 1.6s ease-in-out infinite' : 'none',
        }}
      />
      <span
        style={{
          fontSize: 15,
          fontWeight: 600,
          flex: '1 1 auto',
          minWidth: 0,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {w.title}
      </span>
      <span style={{ fontSize: 15, whiteSpace: 'nowrap', flex: '0 0 auto', opacity: 0.82 }}>{w.status.label}</span>
      <span style={{ display: 'inline-flex', gap: 3, flex: '0 0 auto' }}>
        {w.collapsed ? (
          <IconButton label="展开旁观窗口" onClick={() => manager.setCollapsed(w.sessionId, false)}>
            <WindowIcon kind="expand" />
          </IconButton>
        ) : (
          <>
            <IconButton
              label={w.pinned ? '取消置顶窗口' : '置顶窗口'}
              pressed={w.pinned}
              onClick={() => manager.setPinned(w.sessionId, !w.pinned)}
            >
              <WindowIcon kind="pin" />
            </IconButton>
            <IconButton label="收起旁观窗口" onClick={() => manager.setCollapsed(w.sessionId, true)}>
              <WindowIcon kind="collapse" />
            </IconButton>
            {openSession ? (
              <IconButton
                label="打开完整会话"
                onClick={() => {
                  try {
                    openSession(w.sessionId);
                  } finally {
                    manager.close(w.sessionId);
                  }
                }}
              >
                <WindowIcon kind="open" />
              </IconButton>
            ) : null}
            <IconButton label="关闭旁观窗口" onClick={() => manager.close(w.sessionId)}>
              <WindowIcon kind="close" />
            </IconButton>
          </>
        )}
        {w.collapsed ? (
          <IconButton label="关闭旁观窗口" onClick={() => manager.close(w.sessionId)}>
            <WindowIcon kind="close" />
          </IconButton>
        ) : null}
      </span>
    </div>
  );

  if (w.collapsed) {
    return (
      <div data-spectate-window={w.sessionId} role="dialog" aria-modal="false" aria-label={`旁观：${w.title}`} style={baseStyle}>
        {header}
      </div>
    );
  }

  const submitNote = (): void => {
    const submitted = draft;
    void manager.sendNote(w.sessionId, submitted, mode).then((result) => {
      // 只清空「这次提交的那份草稿」：用户新打的字绝不能被旧回执误清。
      if (result.ok) setDraft((current) => (current === submitted ? '' : current));
    });
  };

  let body: ReactNode;
  if (w.loadState === 'loading') {
    body = <StatePanel message="正在读取最近对话与实时动态…" />;
  } else if (w.loadState === 'unavailable') {
    body = <StatePanel message="会话观察服务尚未就绪，请稍后重试" retry={() => manager.retry(w.sessionId)} />;
  } else if (w.loadState === 'error') {
    body = <StatePanel message={w.errorMessage ?? '读取会话失败'} retry={() => manager.retry(w.sessionId)} />;
  } else if (w.blocks.length === 0) {
    body = <StatePanel message="暂时还没有可显示的内容" />;
  } else {
    body = w.blocks.map((block) => <SpectateBlockView key={block.id} block={block} />);
  }

  return (
    <div data-spectate-window={w.sessionId} role="dialog" aria-modal="false" aria-label={`旁观：${w.title}`} style={baseStyle}>
      {header}
      <div style={{ position: 'relative', flex: '1 1 auto', minHeight: 0, display: 'flex' }}>
        <div
          ref={scrollRef}
          role="log"
          aria-label="旁观实时内容"
          onScroll={handleScroll}
          style={{ flex: '1 1 auto', overflowY: 'auto', padding: 12, fontSize: 15 }}
        >
          {body}
        </div>
        {hasNew && !w.follow ? (
          <button
            type="button"
            onClick={() => {
              manager.toggleFollow(w.sessionId, true);
              setHasNew(false);
              const element = scrollRef.current;
              if (element) element.scrollTop = element.scrollHeight;
            }}
            style={{
              position: 'absolute',
              bottom: 10,
              left: '50%',
              transform: 'translateX(-50%)',
              fontSize: 15,
              padding: '4px 12px',
              borderRadius: 999,
              border: '1px solid rgba(127,127,127,0.4)',
              background: 'Canvas',
              color: 'CanvasText',
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            有新内容，回到最新 ↓
          </button>
        ) : null}
      </div>
      <div
        style={{
          borderTop: '1px solid rgba(127,127,127,0.25)',
          padding: '6px 10px',
          fontSize: 15,
          flexShrink: 0,
        }}
      >
        {!composerOpen ? (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ fontSize: 15, opacity: 0.65 }}>只读旁观 · 实时同步，不打扰对方运行</span>
            <button
              type="button"
              onClick={() => setComposerOpen(true)}
              style={{ fontSize: 15, cursor: 'pointer', padding: '2px 8px' }}
            >
              递句话
            </button>
          </div>
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              submitNote();
            }}
          >
            <textarea
              aria-label="递给伙伴的话"
              placeholder="写一句想补充的话…"
              rows={2}
              value={draft}
              disabled={w.sending}
              onChange={(event) => setDraft(event.target.value)}
              style={{ width: '100%', fontSize: 15, boxSizing: 'border-box', resize: 'vertical' }}
            />
            <div style={{ display: 'flex', gap: 12, fontSize: 15, flexWrap: 'wrap' }}>
              <label style={{ fontSize: 15 }}>
                <input type="radio" name={`spectate-mode-${w.sessionId}`} checked={mode === 'queue'} disabled={w.sending} onChange={() => setMode('queue')} />{' '}
                排队发送（不打断当前回合）
              </label>
              <label style={{ fontSize: 15 }}>
                <input type="radio" name={`spectate-mode-${w.sessionId}`} checked={mode === 'steer'} disabled={w.sending} onChange={() => setMode('steer')} />{' '}
                插话纠正（当前回合中提醒）
              </label>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="submit" disabled={w.sending} style={{ fontSize: 15 }}>
                {w.sending ? '投递中…' : '发送'}
              </button>
              <button type="button" onClick={() => setComposerOpen(false)} style={{ fontSize: 15 }}>
                取消
              </button>
            </div>
          </form>
        )}
        {w.sendReceipt ? (
          <div role="status" style={{ fontSize: 15, color: w.sendReceiptOk ? '#15803d' : '#b91c1c' }}>
            {w.sendReceipt}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export interface SpectateOverlayHostProps {
  readonly manager: SpectateManager;
  readonly openSession?: (sessionId: string) => void;
}

export function SpectateOverlayHost({ manager, openSession }: SpectateOverlayHostProps): ReactNode {
  const snapshot = useSyncExternalStore(manager.subscribe, manager.getSnapshot);
  useEffect(() => {
    const styleId = 'spectate-pulse-style';
    if (typeof document === 'undefined' || document.getElementById(styleId)) return;
    const style = document.createElement('style');
    style.id = styleId;
    style.textContent = '@keyframes spectate-pulse { 0%, 100% { opacity: 0.5 } 50% { opacity: 1 } }';
    document.head.appendChild(style);
    return () => {
      style.remove();
    };
  }, []);
  return (
    <div
      data-spectate-root=""
      style={{ position: 'fixed', inset: 0, zIndex: 950, pointerEvents: 'none' }}
    >
      {snapshot.windows.map((windowState) => (
        <SpectateWindow key={windowState.sessionId} manager={manager} windowState={windowState} openSession={openSession} />
      ))}
    </div>
  );
}
