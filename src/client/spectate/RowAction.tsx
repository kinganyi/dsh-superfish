/**
 * 「旁观」行悬停按钮：放在官方 sidebar.workspaces.session.row.action 槽位（order 150，
 * 恰好落在归档 100 与置顶图钉 200 之间）。点击只开旁观小窗，绝不打开会话本身。
 */
import { useState, useSyncExternalStore, type ReactNode } from 'react';
import type { SpectateManager } from './manager.ts';

export interface SpectateRowOwnerProps {
  readonly sessionId: string;
  readonly displayTitle?: string;
}

export interface SpectateRowButtonProps extends SpectateRowOwnerProps {
  readonly manager: SpectateManager;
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
        else manager.open(sessionId, displayTitle ?? '未命名会话');
      }}
      onMouseEnter={() => {
        setHovered(true);
        manager.noteRowHover(sessionId);
      }}
      onMouseLeave={() => {
        setHovered(false);
        manager.noteRowLeave(sessionId);
      }}
      onFocus={() => manager.noteRowFocus(sessionId)}
      onBlur={() => manager.noteRowBlur(sessionId)}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 28,
        height: 28,
        padding: 0,
        border: 'none',
        borderRadius: 6,
        background: hovered ? 'rgba(127,127,127,0.18)' : 'transparent',
        color: 'inherit',
        opacity: hovered || isOpen ? 1 : 0.75,
        cursor: 'pointer',
        flex: '0 0 auto',
      }}
    >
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
        <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
        <circle cx="12" cy="12" r="3" />
      </svg>
    </button>
  );
}
