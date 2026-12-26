/**
 * 「旁观」全局浮层（极简暗底 / 官方 HoverCard 皮肤，IN-2026-12-27-001）：
 * - 挂在官方 shell.overlay（root list）槽位，不随会话行卸载。
 * - 根容器全屏但 pointerEvents: none（不挡下面正常聊天），只有每个黑框本体接收指针事件。
 * - 黑框内不渲染任何界面控件：无标题栏、无按钮、无输入框、无底部栏。
 *   关闭靠 Esc（最上层）或再点一次行按钮；滚动即跟随（上滚暂停、滚回底部自动恢复）。
 * - 所有用户可读文字的字号 >= 15；正文 / 思考 / 工具参数与结果原样显示、不打码不截断。
 */
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import type { SpectateManager } from './manager.ts';
import type { SpectateBlock, SpectateWindowState } from './types.ts';
import {
  SPECTATE_DARK_BACKGROUND,
  SPECTATE_DARK_ERROR,
  SPECTATE_DARK_PRIMARY,
  SPECTATE_DARK_RADIUS,
  SPECTATE_DARK_SECONDARY,
  SPECTATE_DARK_SHADOW,
  SPECTATE_FONT_SIZE,
  createOfficialHoverCardSuppressor,
  spectateWindowPlacement,
  type OfficialHoverCardSuppressor,
} from './minimal-dark.ts';

const blockTextStyle: CSSProperties = {
  fontSize: SPECTATE_FONT_SIZE,
  lineHeight: 1.6,
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  color: SPECTATE_DARK_PRIMARY,
};

// 旧截断提示（reducer.ts 的 SPECTATE_TRUNCATED_NOTICE_TEXT）还指向已删除的右上角按钮；
// reducer 不在本线租约内，视图层在渲染时改写成不存在的入口说法。
const SPECTATE_TRUNCATED_NOTICE_ID = 'spectate-truncated-notice';
const SPECTATE_TRUNCATED_NOTICE_TEXT_FIXED = '仅显示最近片段，完整对话请点击左侧该会话行查看';

/** 思考块：纯文字段落流，直接显示思考原文全文（不再折叠、无按钮、无胶囊）。 */
function ReasoningBlockView({ block }: { block: Extract<SpectateBlock, { kind: 'reasoning' }> }): ReactNode {
  return (
    <div data-spectate-block="reasoning">
      <div style={{ fontSize: SPECTATE_FONT_SIZE, fontWeight: 600, lineHeight: 1.5, color: SPECTATE_DARK_SECONDARY }}>
        思考
      </div>
      <div style={{ ...blockTextStyle, color: SPECTATE_DARK_SECONDARY }}>{block.text}</div>
    </div>
  );
}

/** 工具调用 / 结果：纯文字段落 + 极淡左边线做层次；不加 details、不用深色块背景、无点击交互。 */
function ToolBlockView({ block }: { block: Extract<SpectateBlock, { kind: 'tool' }> }): ReactNode {
  const statusText = block.status === 'running' ? '执行中…' : block.status === 'ok' ? '已完成' : '失败';
  return (
    <div
      data-tool-status={block.status}
      style={{
        borderLeft: '2px solid rgba(255,255,255,0.16)',
        paddingLeft: 10,
        fontSize: SPECTATE_FONT_SIZE,
        lineHeight: 1.55,
      }}
    >
      <div style={{ fontSize: SPECTATE_FONT_SIZE, fontWeight: 600 }}>
        调用工具：{block.name} · {statusText}
      </div>
      <div style={{ ...blockTextStyle, color: SPECTATE_DARK_SECONDARY }}>工具参数：{block.argsSummary || '无'}</div>
      {block.status !== 'running' ? (
        <div style={{ ...blockTextStyle, color: SPECTATE_DARK_SECONDARY }}>
          工具结果：{block.resultSummary !== undefined && block.resultSummary !== '' ? block.resultSummary : '暂无'}
        </div>
      ) : null}
    </div>
  );
}

function SpectateBlockView({ block }: { block: SpectateBlock }): ReactNode {
  if (
    block.kind === 'notice' &&
    (block.id === SPECTATE_TRUNCATED_NOTICE_ID || block.text.includes('右上角打开会话'))
  ) {
    return (
      <div
        data-notice-tone="info"
        style={{
          fontSize: SPECTATE_FONT_SIZE,
          lineHeight: 1.5,
          color: SPECTATE_DARK_SECONDARY,
          textAlign: 'center',
          whiteSpace: 'pre-wrap',
          overflowWrap: 'anywhere',
        }}
      >
        {SPECTATE_TRUNCATED_NOTICE_TEXT_FIXED}
      </div>
    );
  }
  if (block.kind === 'user') {
    if (block.isContextNote === true) {
      return (
        <div style={{ ...blockTextStyle, color: SPECTATE_DARK_SECONDARY }}>
          [上下文注入/系统消息] {block.text}
        </div>
      );
    }
    return <div style={blockTextStyle}>{block.text}</div>;
  }
  if (block.kind === 'assistant') {
    return (
      <div style={blockTextStyle}>
        {block.text}
        {block.streaming ? (
          <span
            aria-hidden="true"
            style={{
              display: 'inline-block',
              width: 7,
              height: 15,
              marginLeft: 2,
              background: 'currentColor',
              verticalAlign: 'text-bottom',
            }}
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
          fontSize: SPECTATE_FONT_SIZE,
          fontWeight: 600,
          lineHeight: 1.6,
          color: SPECTATE_DARK_ERROR,
          whiteSpace: 'pre-wrap',
          overflowWrap: 'anywhere',
        }}
      >
        {block.text}
      </div>
    );
  }
  return (
    <div
      style={{
        fontSize: SPECTATE_FONT_SIZE,
        lineHeight: 1.5,
        color: SPECTATE_DARK_SECONDARY,
        textAlign: 'center',
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
      }}
    >
      {block.text}
    </div>
  );
}

/** 状态面板：只渲染纯文本 <p>（无重试按钮，无任何控件）。 */
function StatePanel({ message, error = false }: { message: string; error?: boolean }): ReactNode {
  return (
    <p
      style={{
        margin: 0,
        fontSize: SPECTATE_FONT_SIZE,
        lineHeight: 1.6,
        color: error ? SPECTATE_DARK_ERROR : SPECTATE_DARK_SECONDARY,
      }}
    >
      {message}
    </p>
  );
}

export interface SpectateWindowProps {
  readonly manager: SpectateManager;
  readonly windowState: SpectateWindowState;
  /** 在快照 windows 中的索引：用于错位排布。 */
  readonly index?: number;
  /** 兼容旧调用签名；极简黑框不再有「打开完整会话」入口。 */
  readonly openSession?: (sessionId: string) => void;
}

export function SpectateWindow({ manager, windowState: w, index = 0 }: SpectateWindowProps): ReactNode {
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    if (w.follow) element.scrollTop = element.scrollHeight;
  }, [w.revision, w.follow]);

  const handleScroll = (): void => {
    const element = scrollRef.current;
    if (!element) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    if (distance > 48 && w.follow) manager.toggleFollow(w.sessionId, false);
    else if (distance <= 48 && !w.follow) manager.toggleFollow(w.sessionId, true);
  };

  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 800;
  const { left, top } = spectateWindowPlacement(index, viewportWidth, viewportHeight);

  const baseStyle: CSSProperties = {
    position: 'fixed',
    left,
    top,
    width: 400,
    maxWidth: 'calc(100vw - 320px)',
    zIndex: w.z,
    pointerEvents: 'auto',
    display: 'flex',
    flexDirection: 'column',
    boxSizing: 'border-box',
    background: SPECTATE_DARK_BACKGROUND,
    color: SPECTATE_DARK_PRIMARY,
    border: 'none',
    borderRadius: SPECTATE_DARK_RADIUS,
    boxShadow: SPECTATE_DARK_SHADOW,
    overflow: 'hidden',
    resize: 'none',
    fontSize: SPECTATE_FONT_SIZE,
  };

  let body: ReactNode;
  if (w.loadState === 'loading') {
    body = <StatePanel message="正在读取最近对话与实时动态…" />;
  } else if (w.loadState === 'unavailable') {
    body = <StatePanel message="会话观察服务尚未就绪，请稍后重试" />;
  } else if (w.loadState === 'error') {
    body = <StatePanel message={w.errorMessage ?? '读取会话失败'} error />;
  } else if (w.blocks.length === 0) {
    body = <StatePanel message="暂时还没有可显示的内容" />;
  } else {
    body = w.blocks.map((block) => <SpectateBlockView key={block.id} block={block} />);
  }

  return (
    <div data-spectate-window={w.sessionId} role="dialog" aria-modal={false} aria-label={`旁观：${w.title}`} style={baseStyle}>
      <div
        ref={scrollRef}
        role="log"
        aria-label="旁观实时内容"
        onScroll={handleScroll}
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          maxHeight: 'min(520px, 68vh)',
          overflowY: 'auto',
          overflowX: 'hidden',
          padding: '14px 16px',
          fontSize: SPECTATE_FONT_SIZE,
          lineHeight: 1.6,
        }}
      >
        {body}
      </div>
    </div>
  );
}

export interface SpectateOverlayHostProps {
  readonly manager: SpectateManager;
  /** 兼容旧调用签名（index.tsx 仍传入）；极简黑框不再有「打开完整会话」入口。 */
  readonly openSession?: (sessionId: string) => void;
}

export function SpectateOverlayHost({ manager }: SpectateOverlayHostProps): ReactNode {
  const snapshot = useSyncExternalStore(manager.subscribe, manager.getSnapshot);
  const [suppressor] = useState<OfficialHoverCardSuppressor>(() => createOfficialHoverCardSuppressor());
  const windowsActive = snapshot.windows.length > 0;

  // 官方 HoverCard 悬停黑框抑制：只要有旁观黑框在场就启；关掉最后一个立刻恢复。
  useEffect(() => {
    suppressor.setActive(windowsActive);
  }, [suppressor, windowsActive]);

  // 组件卸载：彻底拆掉抑制器（监听 / style / 属性）。
  useEffect(() => {
    return () => {
      suppressor.dispose();
    };
  }, [suppressor]);

  // Esc 关闭最上层黑框（isComposing 时不处理，不抢输入法）；没有窗口时什么都不做，不拦截别人 Esc。
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing) return;
      const windows = manager.getSnapshot().windows;
      if (windows.length === 0) return;
      let top = windows[0];
      for (const candidate of windows) {
        if (candidate.z > top.z) top = candidate;
      }
      manager.close(top.sessionId);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [manager]);

  return (
    <div data-spectate-root="" style={{ position: 'fixed', inset: 0, zIndex: 950, pointerEvents: 'none' }}>
      {snapshot.windows.map((windowState, index) => (
        <SpectateWindow key={windowState.sessionId} manager={manager} windowState={windowState} index={index} />
      ))}
    </div>
  );
}
