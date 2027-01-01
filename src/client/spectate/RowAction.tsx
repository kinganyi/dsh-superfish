/**
 * 「旁观」行悬停按钮：放在官方 sidebar.workspaces.session.row.action 槽位（order 150，
 * 恰好落在归档 100 与置顶图钉 200 之间）。点击只开旁观小窗，绝不打开会话本身。
 * 悬浮气泡与官方 Tooltip（黑底白字圆角小气泡）视觉统一，文字仅显示「旁观会话」（不使用原生 title）。
 */
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { SpectateManager } from './manager.ts';
import type { SpectateAnchorRect } from './types.ts';

export interface SpectateRowOwnerProps {
  readonly sessionId: string;
  readonly displayTitle?: string;
}

export interface SpectateRowButtonProps extends SpectateRowOwnerProps {
  readonly manager: SpectateManager;
}

/**
 * 宿主原生域（IN-2026-12-31-015）：悬浮气泡与官方 Tooltip.module.css .bubble 同源：
 * padding 3px 7px、radius-sm、tooltip-bg/label、font:var(--dsw-font-xs-13)（随宿主令牌而非写死字号）、
 * 无阴影、无边框、pointer-events:none。旁观窗本体仍为 SuperFish 自有域（≥15px，见 SpectateWindows）。
 */
export const SPECTATE_TOOLTIP_CSS = `.sf-spectate-tooltip{display:inline-flex;align-items:safe center;gap:8px;position:fixed;width:max-content;box-sizing:border-box;max-width:min(50vw,calc(100vw - 24px));max-height:calc(100vh - 24px);overflow:auto;padding:3px 7px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-tooltip-bg);color:var(--dsw-alias-tooltip-label);font:var(--dsw-font-xs-13);white-space:pre-line;overflow-wrap:break-word;pointer-events:none;}@keyframes sf-spectate-tooltip-in{from{opacity:0;}}@media (prefers-reduced-motion:no-preference){.sf-spectate-tooltip{animation:sf-spectate-tooltip-in 150ms var(--ds-ease-in-out,ease);}}@media (prefers-reduced-motion:reduce){.sf-spectate-tooltip{animation:none;}}`;

interface TipPos {
  left: number;
  top: number;
}

/** 从旁观按钮事件找它所在的会话行矩形（getBoundingClientRect 全 0 = 无布局单测，不传）。 */
function readRowAnchorRect(target: EventTarget | null): SpectateAnchorRect | undefined {
  const el = target as HTMLElement | null;
  if (el === null || typeof el.closest !== 'function') return undefined;
  const rowEl = (el.closest('[role="treeitem"]') as HTMLElement | null) || (el.closest('li') as HTMLElement | null) || el;
  const r = rowEl.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return undefined;
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
}

export function SpectateRowButton({ sessionId, displayTitle, manager }: SpectateRowButtonProps): ReactNode {
  const [hovered, setHovered] = useState(false);
  const [tip, setTip] = useState<TipPos | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const tipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isOpen = useSyncExternalStore(manager.subscribe, () =>
    manager.getSnapshot().windows.some((windowState) => windowState.sessionId === sessionId),
  );

  const clearTipTimer = (): void => {
    if (tipTimerRef.current !== null) {
      clearTimeout(tipTimerRef.current);
      tipTimerRef.current = null;
    }
  };
  const hideTip = (): void => {
    clearTipTimer();
    setTip(null);
  };
  const scheduleShowTip = (): void => {
    clearTipTimer();
    tipTimerRef.current = setTimeout(() => {
      tipTimerRef.current = null;
      const el = btnRef.current;
      if (!el || typeof window === 'undefined') return;
      const r = el.getBoundingClientRect();
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const left = Math.min(Math.max(48, r.left + r.width / 2), Math.max(48, vw - 48));
      const belowTop = r.bottom + 6;
      const top = belowTop + 32 <= vh - 6 ? belowTop : Math.max(6, r.top - 34);
      setTip({ left, top });
    }, 90);
  };

  useEffect(() => () => clearTipTimer(), []);

  return (
    <>
      <style>{SPECTATE_TOOLTIP_CSS}</style>
      <button
        ref={btnRef}
        type="button"
        data-spectate-toggle="1"
        aria-label="旁观此会话"
        aria-pressed={isOpen}
        onClick={(event) => {
          hideTip();
          event.stopPropagation();
          event.preventDefault();
          if (isOpen) manager.close(sessionId);
          else {
            const anchorRect = readRowAnchorRect(event.currentTarget);
            manager.open(sessionId, displayTitle ?? '未命名会话', anchorRect === undefined ? undefined : { anchorRect });
          }
        }}
        onMouseEnter={(event) => {
          setHovered(true);
          manager.noteRowHover(sessionId, readRowAnchorRect(event.currentTarget));
          scheduleShowTip();
        }}
        onMouseLeave={() => {
          setHovered(false);
          hideTip();
          manager.noteRowLeave(sessionId);
        }}
        onFocus={(event) => {
          manager.noteRowFocus(sessionId, readRowAnchorRect(event.currentTarget));
          scheduleShowTip();
        }}
        onBlur={() => {
          hideTip();
          manager.noteRowBlur(sessionId);
        }}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          // Match official row iconButton geometry and hover semantics exactly.
          width: 24,
          height: 24,
          margin: -4,
          padding: 0,
          border: 'none',
          borderRadius: 'var(--dsw-radius-xs, 4px)',
          background: isOpen ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
          color: hovered || isOpen ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
          opacity: 1,
          transition: 'color 0.12s ease',
          cursor: 'pointer',
          flex: '0 0 auto',
        }}
      >
        <svg
          width={16}
          height={16}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.7}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          focusable="false"
          data-spectate-eye-icon="1"
        >
          <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      </button>
      {tip !== null && typeof document !== 'undefined'
        ? createPortal(
          <div
            role="tooltip"
            data-spectate-tooltip="1"
            className="sf-spectate-tooltip"
            style={{
              position: 'fixed',
              left: tip.left,
              top: tip.top,
              transform: 'translateX(-50%)',
              zIndex: 1300,
              pointerEvents: 'none',
            }}
          >
            旁观会话
          </div>,
          document.body,
        )
        : null}
    </>
  );
}
