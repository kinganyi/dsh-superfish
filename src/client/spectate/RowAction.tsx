/**
 * 「旁观」行悬停按钮：放在官方 sidebar.workspaces.session.row.action 槽位（order 150，
 * 恰好落在归档 100 与置顶图钉 200 之间）。点击只开旁观小窗，绝不打开会话本身。
 */
import { useState, useSyncExternalStore, type ReactNode } from 'react';
import type { SpectateManager } from './manager.ts';
import type { SpectateAnchorRect } from './types.ts';

export interface SpectateRowOwnerProps {
  readonly sessionId: string;
  readonly displayTitle?: string;
}

export interface SpectateRowButtonProps extends SpectateRowOwnerProps {
  readonly manager: SpectateManager;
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
  const isOpen = useSyncExternalStore(manager.subscribe, () =>
    manager.getSnapshot().windows.some((windowState) => windowState.sessionId === sessionId),
  );

  return (
    <button
      type="button"
      data-spectate-toggle="1"
      aria-label="旁观此会话"
      title="旁观：实时查看运行，不打开会话"
      aria-pressed={isOpen}
      onClick={(event) => {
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
      }}
      onMouseLeave={() => {
        setHovered(false);
        manager.noteRowLeave(sessionId);
      }}
      onFocus={(event) => manager.noteRowFocus(sessionId, readRowAnchorRect(event.currentTarget))}
      onBlur={() => manager.noteRowBlur(sessionId)}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        // Match official row iconButton (_1Zbj0W_iconButton) geometry and hover semantics exactly:
        // background stays transparent; icon stroke color goes tertiary (light) -> primary (dark).
        width: 24,
        height: 24,
        margin: -4,
        padding: 0,
        border: 'none',
        borderRadius: 'var(--dsw-radius-xs, 4px)',
        background: 'transparent',
        color: hovered || isOpen ? 'var(--dsw-alias-label-primary, #0f1115)' : 'var(--dsw-alias-label-tertiary, #81858c)',
        opacity: 1,
        transition: 'color 0.12s ease',
        cursor: 'pointer',
        flex: '0 0 auto',
      }}
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
        <circle cx="12" cy="12" r="3" />
      </svg>
    </button>
  );
}
