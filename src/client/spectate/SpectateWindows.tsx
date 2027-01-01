/**
 * 「旁观」全局浮层（极简暗底 / 官方 HoverCard 皮肤，IN-2026-12-27-001）：
 * - 挂在官方 shell.overlay（root list）槽位，不随会话行卸载。
 * - 根容器全屏但 pointerEvents: none（不挡下面正常聊天），只有每个黑框本体接收指针事件。
 * - 黑框内不渲染任何界面控件：无标题栏、无按钮、无输入框、无底部栏。
 *   关闭靠 Esc（最上层）、再点一次行按钮，或点黑窗和旁观按钮之外的任何地方一次性全关。
 * - 首屏只看最后 12 个语义单元；上滚先在本地再展开 10 个，耗尽且 hasMore 才 loadOlder。
 * - 外框四边与四角有 8 个纯透明拖拽热区（div，aria-hidden，零按钮零文字）：按住拖拽改宽高，
 *   松手写 localStorage 永久生效，双击热区恢复默认 400 宽自适应矮高。
 * - 所有用户可读文字的字号 >= 15；正文 / 思考 / 工具参数与结果原样显示、不打码不截断。
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import type { SpectateManager } from './manager.ts';
import type { SpectateAnchorRect, SpectateBlock, SpectateWindowState } from './types.ts';
import { SpectateMarkdown } from './SpectateMarkdown.tsx';
import { SfLoading } from '../components/SfLoading.tsx';
import {
  SPECTATE_DARK_BACKGROUND,
  SPECTATE_DARK_ERROR,
  SPECTATE_DARK_PRIMARY,
  SPECTATE_DARK_RADIUS,
  SPECTATE_DARK_SECONDARY,
  SPECTATE_DARK_SHADOW,
  SPECTATE_FONT_SIZE,
  SPECTATE_MAX_HEIGHT_CSS,
  SPECTATE_RESIZE_CORNER_SIZE,
  SPECTATE_RESIZE_EAST_EDGE_SIZE,
  SPECTATE_RESIZE_EDGE_SIZE,
  SPECTATE_WINDOW_DEFAULT_WIDTH,
  SPECTATE_WINDOW_MAX_HEIGHT_CSS,
  SPECTATE_WINDOW_MAX_WIDTH_CSS,
  createOfficialHoverCardSuppressor,
  spectateAnchorPlacement,
  spectateWindowPlacement,
  type OfficialHoverCardSuppressor,
} from './minimal-dark.ts';
import {
  clampSpectateSize,
  clearSpectateUserSize,
  readSpectateUserSize,
  writeSpectateUserSize,
  type SpectateUserSize,
} from './size-prefs.ts';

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
      <SpectateMarkdown text={block.text} tone="secondary" maxLines={4} />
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
        paddingLeft: 12,
        fontSize: SPECTATE_FONT_SIZE,
        lineHeight: 1.55,
      }}
    >
      <div style={{ fontSize: SPECTATE_FONT_SIZE, fontWeight: 600 }}>
        调用工具：{block.name} · {statusText}
      </div>
      <div style={{ fontSize: SPECTATE_FONT_SIZE, fontWeight: 600, lineHeight: 1.5, color: SPECTATE_DARK_SECONDARY }}>
        工具参数：
      </div>
      <SpectateMarkdown text={block.argsSummary || '无'} tone="secondary" maxLines={2} />
      {block.status !== 'running' ? (
        <>
          <div style={{ fontSize: SPECTATE_FONT_SIZE, fontWeight: 600, lineHeight: 1.5, color: SPECTATE_DARK_SECONDARY }}>
            工具结果：
          </div>
          <SpectateMarkdown
            text={block.resultSummary !== undefined && block.resultSummary !== '' ? block.resultSummary : '暂无'}
            tone="secondary"
            maxLines={3}
          />
        </>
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
          <div style={{ fontSize: SPECTATE_FONT_SIZE, lineHeight: 1.5, color: SPECTATE_DARK_SECONDARY }}>
            [上下文注入/系统消息]
          </div>
          <SpectateMarkdown text={block.text} tone="secondary" />
        </div>
      );
    }
    return (
      <div
        style={{
          ...blockTextStyle,
          borderLeft: '3px solid rgba(140,200,255,0.75)',
          background: 'rgba(140,200,255,0.09)',
          padding: '8px 12px',
          borderRadius: '0 8px 8px 0',
        }}
      >
        <SpectateMarkdown text={block.text} />
      </div>
    );
  }
  if (block.kind === 'assistant') {
    return (
      <div style={blockTextStyle}>
        <SpectateMarkdown text={block.text} />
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

/** Dark-window token overrides so the shared loading stage stays legible on the hovercard surface. */
const SPECTATE_LOADING_STYLE = {
  colorScheme: 'dark',
  '--sf-load-ink': SPECTATE_DARK_PRIMARY,
  '--sf-load-muted': SPECTATE_DARK_SECONDARY,
  '--sf-load-layer': 'rgba(255, 255, 255, 0.07)',
  '--sf-load-line': 'rgba(255, 255, 255, 0.22)',
} as CSSProperties;

export interface SpectateWindowProps {
  readonly manager: SpectateManager;
  readonly windowState: SpectateWindowState;
  /** 在快照 windows 中的索引：用于错位排布。 */
  readonly index?: number;
  /** 兼容旧调用签名；极简黑框不再有「打开完整会话」入口。 */
  readonly openSession?: (sessionId: string) => void;
  /** 顶层共享的用户自定义尺寸；null / 缺省 = 未自定义（400 宽 + 自适应矮高）。 */
  readonly userSize?: SpectateUserSize | null;
  /** 拖拽松手落盘 / 双击恢复默认后通知顶层，所有黑窗共享同一尺寸。 */
  readonly onUserSizeChange?: (size: SpectateUserSize | null) => void;
  /** 同屏其它已打开黑窗的预估外框：锚点定位时用来避开明显重叠。 */
  readonly otherWindowRects?: readonly SpectateAnchorRect[];
}

type SpectateResizeEdge = 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se';

interface SpectateResizeHandleSpec {
  readonly edge: SpectateResizeEdge;
  readonly cursor: CSSProperties['cursor'];
  readonly style: CSSProperties;
}

/** 8 个纯透明热区（零按钮、零图标、零文字）：贴边与四角，全部在 [data-spectate-window] 内部。 */
const SPECTATE_RESIZE_HANDLES: readonly SpectateResizeHandleSpec[] = [
  { edge: 'n', cursor: 'ns-resize', style: { left: 12, right: 12, top: 0, height: SPECTATE_RESIZE_EDGE_SIZE } },
  { edge: 's', cursor: 'ns-resize', style: { left: 12, right: 12, bottom: 0, height: SPECTATE_RESIZE_EDGE_SIZE } },
  { edge: 'e', cursor: 'ew-resize', style: { top: 12, bottom: 12, right: 0, width: SPECTATE_RESIZE_EAST_EDGE_SIZE } },
  { edge: 'w', cursor: 'ew-resize', style: { top: 12, bottom: 12, left: 0, width: SPECTATE_RESIZE_EDGE_SIZE } },
  { edge: 'nw', cursor: 'nwse-resize', style: { left: 0, top: 0, width: SPECTATE_RESIZE_CORNER_SIZE, height: SPECTATE_RESIZE_CORNER_SIZE } },
  { edge: 'ne', cursor: 'nesw-resize', style: { right: 0, top: 0, width: SPECTATE_RESIZE_CORNER_SIZE, height: SPECTATE_RESIZE_CORNER_SIZE } },
  { edge: 'sw', cursor: 'nesw-resize', style: { left: 0, bottom: 0, width: SPECTATE_RESIZE_CORNER_SIZE, height: SPECTATE_RESIZE_CORNER_SIZE } },
  { edge: 'se', cursor: 'nwse-resize', style: { right: 0, bottom: 0, width: SPECTATE_RESIZE_CORNER_SIZE, height: SPECTATE_RESIZE_CORNER_SIZE } },
];

interface SpectateResizeDrag {
  readonly edge: SpectateResizeEdge;
  readonly startX: number;
  readonly startY: number;
  readonly startLeft: number;
  readonly startTop: number;
  readonly startWidth: number;
  readonly startHeight: number;
  curWidth: number;
  curHeight: number;
  curLeft: number;
  curTop: number;
}

interface SpectateAnchor {
  readonly key: string;
  readonly index: number;
  readonly offset: number;
}

export function SpectateWindow({
  manager,
  windowState: w,
  index = 0,
  userSize,
  onUserSizeChange,
  otherWindowRects,
}: SpectateWindowProps): ReactNode {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const anchorRef = useRef<SpectateAnchor | null>(null);
  const programmaticRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  const touchYRef = useRef<number | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<SpectateResizeDrag | null>(null);
  const [liveRect, setLiveRect] = useState<{ width: number; height: number; left: number; top: number } | null>(null);
  const [positionOverride, setPositionOverride] = useState<{ left: number; top: number } | null>(null);
  const [localUserSize, setLocalUserSize] = useState<SpectateUserSize | null>(() => readSpectateUserSize());
  const activeUserSize = userSize === undefined ? localUserSize : userSize;
  const reportUserSize = onUserSizeChange ?? setLocalUserSize;

  const markProgrammatic = (): void => {
    programmaticRef.current = true;
    globalThis.setTimeout(() => {
      programmaticRef.current = false;
    }, 0);
  };

  const captureAnchor = (element: HTMLElement): SpectateAnchor | null => {
    const nodes = [...element.querySelectorAll<HTMLElement>('[data-spectate-block-id]')];
    if (nodes.length === 0) return null;
    const containerTop = element.getBoundingClientRect().top;
    let chosen: HTMLElement | undefined;
    let chosenIndex = 0;
    for (let i = 0; i < nodes.length; i += 1) {
      const rect = nodes[i].getBoundingClientRect();
      // 第一个仍然可见的稳定块（底部越过容器顶边）。
      if (rect.bottom > containerTop || rect.top >= containerTop) {
        chosen = nodes[i];
        chosenIndex = i;
        break;
      }
    }
    if (!chosen) chosen = nodes[0];
    const key = chosen.getAttribute('data-spectate-block-id');
    if (key === null) return null;
    return { key, index: chosenIndex, offset: chosen.getBoundingClientRect().top - containerTop };
  };

  const requestOlderWithAnchor = (): void => {
    const element = scrollRef.current;
    if (!element) return;
    if (w.follow) manager.toggleFollow(w.sessionId, false);
    if (anchorRef.current === null) anchorRef.current = captureAnchor(element);
    const acted = manager.requestOlder(w.sessionId);
    if (!acted) anchorRef.current = null;
  };

  // 首次布局吸底；follow 时随 revision 更新回到底部（用户未滚到底部期间不抢位置）。
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    if (w.follow) {
      markProgrammatic();
      element.scrollTop = element.scrollHeight;
    }
  }, [w.revision, w.follow]);

  // 前插更老内容后的滚动锚点补偿：记录的是可视区第一个稳定块的 key 与相对顶部偏移。
  useLayoutEffect(() => {
    const pending = anchorRef.current;
    if (!pending) return;
    anchorRef.current = null;
    const element = scrollRef.current;
    if (!element) return;
    const nodes = [...element.querySelectorAll<HTMLElement>('[data-spectate-block-id]')];
    const node =
      nodes.find((candidate) => candidate.getAttribute('data-spectate-block-id') === pending.key) ??
      nodes[pending.index];
    if (!node) return;
    const top = node.getBoundingClientRect().top - element.getBoundingClientRect().top;
    const delta = top - pending.offset;
    if (Number.isFinite(delta) && Math.abs(delta) > 0.01) {
      markProgrammatic();
      element.scrollTop += delta;
    }
  }, [w.revealedStartIndex, w.blocks]);

  const handleScroll = (): void => {
    const element = scrollRef.current;
    if (!element) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    if (distance > 48 && w.follow) manager.toggleFollow(w.sessionId, false);
    else if (distance <= 48 && !w.follow) manager.toggleFollow(w.sessionId, true);

    if (!programmaticRef.current && element.scrollTop <= 48) {
      requestOlderWithAnchor();
    }
    lastScrollTopRef.current = element.scrollTop;
    if (anchorRef.current) anchorRef.current = captureAnchor(element);
  };

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>): void => {
    if (event.deltaY < 0) requestOlderWithAnchor();
  };

  const handleTouchStart = (event: ReactTouchEvent<HTMLDivElement>): void => {
    touchYRef.current = event.touches[0]?.clientY ?? null;
  };

  const handleTouchMove = (event: ReactTouchEvent<HTMLDivElement>): void => {
    const y = event.touches[0]?.clientY;
    if (touchYRef.current !== null && y !== undefined && y - touchYRef.current > 8) {
      touchYRef.current = null;
      requestOlderWithAnchor();
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'PageUp' || event.key === 'Home') {
      event.preventDefault();
      requestOlderWithAnchor();
    }
  };

  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 800;
  const displayWidth = liveRect?.width ?? activeUserSize?.width ?? SPECTATE_WINDOW_DEFAULT_WIDTH;
  const displayHeight = liveRect?.height ?? activeUserSize?.height ?? null;
  const anchorRect = w.anchorRect;
  const anchorWidth = anchorRect === undefined ? 0 : (anchorRect.width ?? anchorRect.right - anchorRect.left);
  const anchorHeight = anchorRect === undefined ? 0 : (anchorRect.height ?? anchorRect.bottom - anchorRect.top);
  const anchorCardHeight = displayHeight ?? Math.min(360, Math.floor(viewportHeight * 0.44));
  const anchorPlacement =
    anchorRect !== undefined && (anchorWidth !== 0 || anchorHeight !== 0)
      ? spectateAnchorPlacement(anchorRect, displayWidth, anchorCardHeight, viewportWidth, viewportHeight, otherWindowRects)
      : null;
  const placement = anchorPlacement ?? spectateWindowPlacement(index, viewportWidth, viewportHeight);
  const displayLeft = liveRect?.left ?? positionOverride?.left ?? placement.left;
  const displayTop = liveRect?.top ?? positionOverride?.top ?? placement.top;
  const hasCustomSize = activeUserSize !== null || liveRect !== null;

  const cleanupWindowDragRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    return () => { cleanupWindowDragRef.current?.(); };
  }, []);

  const handleResizePointerDown = (edge: SpectateResizeEdge, event: ReactPointerEvent<HTMLDivElement>): void => {
    event.stopPropagation();
    event.preventDefault();
    cleanupWindowDragRef.current?.();
    const rect = rootRef.current?.getBoundingClientRect();
    const startWidth = rect !== undefined && rect.width > 0 ? rect.width : displayWidth;
    const startHeight = rect !== undefined && rect.height > 0 ? rect.height : (displayHeight ?? 360);
    const startLeft = rect !== undefined ? rect.left : displayLeft;
    const startTop = rect !== undefined ? rect.top : displayTop;
    const vw = viewportWidth;
    const vh = viewportHeight;
    const drag: SpectateResizeDrag = {
      edge,
      startX: event.clientX,
      startY: event.clientY,
      startLeft,
      startTop,
      startWidth,
      startHeight,
      curWidth: startWidth,
      curHeight: startHeight,
      curLeft: startLeft,
      curTop: startTop,
    };
    dragRef.current = drag;
    setLiveRect({ width: startWidth, height: startHeight, left: startLeft, top: startTop });

    const computeRect = (clientX: number, clientY: number): { width: number; height: number; left: number; top: number } => {
      const dx = clientX - drag.startX;
      const dy = clientY - drag.startY;
      let width = drag.startWidth;
      let height = drag.startHeight;
      if (edge.includes('e')) width = drag.startWidth + dx;
      else if (edge.includes('w')) width = drag.startWidth - dx;
      if (edge.includes('s')) height = drag.startHeight + dy;
      else if (edge.includes('n')) height = drag.startHeight - dy;
      const clamped = clampSpectateSize(width, height, vw, vh);
      let nextLeft = edge.includes('w') ? drag.startLeft + (drag.startWidth - clamped.width) : drag.startLeft;
      let nextTop = edge.includes('n') ? drag.startTop + (drag.startHeight - clamped.height) : drag.startTop;
      nextLeft = Math.min(Math.max(0, nextLeft), Math.max(0, vw - clamped.width));
      nextTop = Math.min(Math.max(0, nextTop), Math.max(0, vh - clamped.height));
      return { width: clamped.width, height: clamped.height, left: nextLeft, top: nextTop };
    };

    const onMove = (ev: PointerEvent): void => {
      if (dragRef.current !== drag) return;
      if (ev.cancelable) ev.preventDefault();
      const next = computeRect(ev.clientX, ev.clientY);
      drag.curWidth = next.width;
      drag.curHeight = next.height;
      drag.curLeft = next.left;
      drag.curTop = next.top;
      setLiveRect(next);
    };

    const cleanupWindowListeners = (): void => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onCancel, true);
      cleanupWindowDragRef.current = null;
    };

    const onUp = (ev: PointerEvent): void => {
      if (dragRef.current !== drag) { cleanupWindowListeners(); return; }
      cleanupWindowListeners();
      const movedDistance = Math.hypot(ev.clientX - drag.startX, ev.clientY - drag.startY);
      const next = computeRect(ev.clientX, ev.clientY);
      dragRef.current = null;
      if (movedDistance < 4) {
        // Treat tiny movement as a plain click/double-click on edge: keep current size unchanged.
        setLiveRect(null);
        return;
      }
      manager.resize(w.sessionId, next.width, next.height);
      if (next.left !== placement.left || next.top !== placement.top) {
        manager.move(w.sessionId, next.left, next.top);
        setPositionOverride({ left: next.left, top: next.top });
      }
      writeSpectateUserSize({ width: next.width, height: next.height });
      reportUserSize({ width: next.width, height: next.height });
      setLiveRect(null);
      armSpectateResizeClickGuard();
    };

    const onCancel = (): void => {
      if (dragRef.current === drag) {
        dragRef.current = null;
        setLiveRect(null);
      }
      cleanupWindowListeners();
    };

    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    cleanupWindowDragRef.current = cleanupWindowListeners;
  };

  const handleResizeDoubleClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    event.stopPropagation();
    clearSpectateUserSize();
    reportUserSize(null);
    dragRef.current = null;
    setLiveRect(null);
    setPositionOverride(null);
  };

  const baseStyle: CSSProperties = {
    position: 'fixed',
    left: displayLeft,
    top: displayTop,
    width: displayWidth,
    maxWidth: SPECTATE_WINDOW_MAX_WIDTH_CSS,
    ...(hasCustomSize
      ? { height: displayHeight ?? undefined, maxHeight: SPECTATE_WINDOW_MAX_HEIGHT_CSS }
      : { maxHeight: SPECTATE_MAX_HEIGHT_CSS }),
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
    body = <SfLoading label={w.link ? '正在读取外部目标对话…' : '正在读取最近对话与实时动态…'} variant="block" style={SPECTATE_LOADING_STYLE} />;
  } else if (w.loadState === 'unavailable') {
    body = <StatePanel message={w.link ? '外部目标暂时无法读取，请稍后重试' : '会话观察服务尚未就绪，请稍后重试'} />;
  } else if (w.loadState === 'error') {
    body = <StatePanel message={w.errorMessage ?? (w.link ? '读取外部目标失败' : '读取会话失败')} error />;
  } else if (w.blocks.length === 0) {
    body = <StatePanel message={w.link ? '外部目标暂时没有对话内容' : '暂时还没有可显示的内容'} />;
  } else {
    body = w.blocks.map((block) => (
      <div key={block.id} data-spectate-block-id={block.id}>
        <SpectateBlockView block={block} />
      </div>
    ));
  }

  return (
    <div
      ref={rootRef}
      data-spectate-window={w.sessionId}
      data-spectate-anchor-mode={w.anchorRect ? 'row' : 'fixed'}
      data-spectate-readonly={w.link ? '1' : undefined}
      role="dialog"
      aria-modal={false}
      aria-label={`旁观：${w.title}`}
      style={baseStyle}
    >
      <div
        ref={scrollRef}
        role="log"
        aria-label="旁观实时内容"
        tabIndex={0}
        onScroll={handleScroll}
        onWheel={handleWheel}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onKeyDown={handleKeyDown}
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          ...(hasCustomSize
            ? { flex: 1, minHeight: 0, maxHeight: 'none' }
            : { maxHeight: SPECTATE_MAX_HEIGHT_CSS }),
          boxSizing: 'border-box',
          overflowY: 'auto',
          overflowX: 'hidden',
          overflowAnchor: 'none',
          padding: '12px 16px',
          fontSize: SPECTATE_FONT_SIZE,
          lineHeight: 1.6,
        }}
      >
        {w.link ? (
          <div
            data-spectate-readonly-badge=""
            title={`外部目标只读旁观：${w.title}`}
            aria-label={`外部目标只读旁观：${w.title}`}
            style={{
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              fontSize: SPECTATE_FONT_SIZE,
              lineHeight: 1.5,
              color: SPECTATE_DARK_SECONDARY,
            }}
          >
            <span
              style={{
                fontSize: SPECTATE_FONT_SIZE,
                fontWeight: 600,
                border: '1px solid rgba(255,255,255,0.28)',
                borderRadius: 999,
                padding: '1px 8px',
              }}
            >
              外部目标 · 只读
            </span>
          </div>
        ) : null}
        {body}
      </div>
      {SPECTATE_RESIZE_HANDLES.map((handle) => (
        <div
          key={handle.edge}
          data-spectate-resize={handle.edge}
          aria-hidden="true"
          onPointerDown={(event) => handleResizePointerDown(handle.edge, event)}
          onDoubleClick={handleResizeDoubleClick}
          onClick={(event) => event.stopPropagation()}
          style={{
            position: 'absolute',
            background: 'transparent',
            zIndex: 6,
            ...handle.style,
            cursor: handle.cursor,
          }}
        />
      ))}
    </div>
  );
}

export interface SpectateOverlayHostProps {
  readonly manager: SpectateManager;
  /** 兼容旧调用签名（index.tsx 仍传入）；极简黑框不再有「打开完整会话」入口。 */
  readonly openSession?: (sessionId: string) => void;
}

/** 拖拽松手后只吞掉紧随的一次 click（防浏览器重定向 click 到外部误关全部黑窗；600ms 自动复位绝不误吞后续点击）。 */
let swallowNextSpectateClick = false;
let swallowResetTimer: ReturnType<typeof setTimeout> | null = null;
function armSpectateResizeClickGuard(): void {
  swallowNextSpectateClick = true;
  if (swallowResetTimer !== null) clearTimeout(swallowResetTimer);
  swallowResetTimer = setTimeout(() => { swallowNextSpectateClick = false; swallowResetTimer = null; }, 600);
}
function consumeSpectateResizeClickGuard(): boolean {
  if (!swallowNextSpectateClick) return false;
  swallowNextSpectateClick = false;
  if (swallowResetTimer !== null) { clearTimeout(swallowResetTimer); swallowResetTimer = null; }
  return true;
}

/** 点击路径是否命中「黑窗本体」或「旁观按钮」（含内部 SVG 子节点）。 */
function isSpectateProtectedClick(event: MouseEvent): boolean {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  for (const node of path) {
    if (node && typeof node === 'object' && 'matches' in node) {
      try {
        if ((node as Element).matches('[data-spectate-window], [data-spectate-toggle]')) return true;
      } catch {
        // a detached or non-Element path node: ignore
      }
    }
  }
  const target = event.target;
  if (target && typeof target === 'object' && 'closest' in target) {
    try {
      return (target as Element).closest('[data-spectate-window], [data-spectate-toggle]') !== null;
    } catch {
      return false;
    }
  }
  return false;
}

export function SpectateOverlayHost({ manager }: SpectateOverlayHostProps): ReactNode {
  const snapshot = useSyncExternalStore(manager.subscribe, manager.getSnapshot);
  const [suppressor] = useState<OfficialHoverCardSuppressor>(() => createOfficialHoverCardSuppressor());
  const [userSize, setUserSize] = useState<SpectateUserSize | null>(() => readSpectateUserSize());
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

  // owner 最新拍板：除黑窗和旁观按钮外，点任何地方都一次性全关。
  // window 捕获阶段监听，仅在当前有黑窗时挂；不 preventDefault、不吞宿主原动作。
  useEffect(() => {
    if (!windowsActive) return;
    const handleClick = (event: MouseEvent): void => {
      if (consumeSpectateResizeClickGuard()) return;
      if (isSpectateProtectedClick(event)) return;
      manager.closeAll();
    };
    window.addEventListener('click', handleClick, true);
    return () => window.removeEventListener('click', handleClick, true);
  }, [manager, windowsActive]);

  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 800;
  const predictedWidth = userSize?.width ?? SPECTATE_WINDOW_DEFAULT_WIDTH;
  const predictedHeight = userSize?.height ?? Math.min(360, Math.floor(viewportHeight * 0.44));
  const windowRects: SpectateAnchorRect[][] = [];
  const placed: SpectateAnchorRect[] = [];
  snapshot.windows.forEach((windowState, index) => {
    windowRects.push(placed.slice());
    const anchor = windowState.anchorRect;
    const anchorWidth = anchor === undefined ? 0 : (anchor.width ?? anchor.right - anchor.left);
    const anchorHeight = anchor === undefined ? 0 : (anchor.height ?? anchor.bottom - anchor.top);
    const usable = anchor !== undefined && (anchorWidth !== 0 || anchorHeight !== 0);
    const pos = usable
      ? spectateAnchorPlacement(anchor, predictedWidth, predictedHeight, viewportWidth, viewportHeight, placed)
      : spectateWindowPlacement(index, viewportWidth, viewportHeight);
    placed.push({ left: pos.left, top: pos.top, right: pos.left + predictedWidth, bottom: pos.top + predictedHeight });
  });

  return (
    <div data-spectate-root="" style={{ position: 'fixed', inset: 0, zIndex: 950, pointerEvents: 'none' }}>
      {snapshot.windows.map((windowState, index) => (
        <SpectateWindow
          key={windowState.sessionId}
          manager={manager}
          windowState={windowState}
          index={index}
          userSize={userSize}
          onUserSizeChange={setUserSize}
          otherWindowRects={windowRects[index]}
        />
      ))}
    </div>
  );
}
