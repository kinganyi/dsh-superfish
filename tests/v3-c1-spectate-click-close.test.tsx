// @vitest-environment jsdom
// v3-c1 owner 最新拍板：除黑窗与旁观按钮外，点任何地方一次性全关。
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentType } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applySpectate } from '../src/client/spectate/index.tsx';
import { SpectateManager } from '../src/client/spectate/manager.ts';
import { SpectateOverlayHost } from '../src/client/spectate/SpectateWindows.tsx';
import type {
  SpectateBindingLike,
  SpectateEntryLike,
  SpectateEventSourceLike,
  SpectateReferenceLike,
  SpectateSessionsLike,
} from '../src/client/spectate/types.ts';

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  document.documentElement.removeAttribute('data-superfish-spectate-active');
  document.head.querySelectorAll('style[data-superfish-spectate-hovercard-guard="1"]').forEach((el) => el.remove());
  vi.restoreAllMocks();
});

let seq = 0;
function user(text: string): SpectateEntryLike {
  seq += 1;
  return { type: 'event', event: { type: 'user/message', seq, time: 1_000 + seq, data: { id: `u${seq}`, content: [{ type: 'text', text }], source: { kind: 'user' } } } };
}

function makeFake(sessionId: string, entries: SpectateEntryLike[] = [user(`文-${sessionId}`)]) {
  const listeners = new Set<() => void>();
  const unsubscribe = vi.fn();
  const subscribe = vi.fn((listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  const source: SpectateEventSourceLike = { getSnapshot: () => ({ entries, revision: 0, hasMore: false }), subscribe };
  const binding: SpectateBindingLike = { sessionId, eventSource: source, session: { prompt: vi.fn(async () => ({})) } };
  const release = vi.fn();
  const ready = Promise.resolve(binding);
  const ref = { ready, binding, release } as unknown as SpectateReferenceLike;
  return { sessionId, binding, ref, release, subscribe, unsubscribe };
}

function makeSlots() {
  const records: Array<{ options: Record<string, unknown>; component: unknown }> = [];
  const slots = {
    inject(_slot: string, callback: () => () => void): () => void {
      return callback();
    },
    register(options: Record<string, unknown>, component: unknown): () => void {
      records.push({ options, component });
      return () => {};
    },
  };
  return { slots, records };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('v3-c1 点外部全关', () => {
  it('旁观按钮根有 data-spectate-toggle；点黑窗内部/SVG 子节点不误触全局关；点 document.body 全关后可立即重开', async () => {
    const f1 = makeFake('s1');
    const f2 = makeFake('s2');
    const sessions = { retain: vi.fn((id: string) => (id === 's1' ? f1.ref : f2.ref)) } as unknown as SpectateSessionsLike;
    const { slots, records } = makeSlots();
    const dispose = applySpectate({ slots, get: (name: string) => (name === 'sessions' ? sessions : undefined) });
    const Row = records.find((r) => r.options.name === 'sidebar.workspaces.session.row.action')!.component as ComponentType<{ sessionId: string; displayTitle?: string }>;
    const Overlay = records.find((r) => r.options.name === 'shell.overlay')!.component as ComponentType;
    render(
      <>
        <Row sessionId="s1" displayTitle="会话一" />
        <Row sessionId="s2" displayTitle="会话二" />
        <Overlay />
      </>,
    );

    const buttons = screen.getAllByRole('button', { name: '旁观此会话' });
    expect(buttons[0].getAttribute('data-spectate-toggle')).toBe('1');
    expect(buttons[0].querySelector('svg')!.closest('[data-spectate-toggle]')).toBe(buttons[0]);

    fireEvent.click(buttons[0]);
    await flush();
    expect(document.querySelectorAll('[data-spectate-window="s1"]')).toHaveLength(1);
    expect(document.documentElement.getAttribute('data-superfish-spectate-active')).toBe('1');

    // 黑窗内部（正文文字）点击不关
    fireEvent.click(screen.getByText('文-s1'));
    expect(document.querySelectorAll('[data-spectate-window="s1"]')).toHaveLength(1);

    // 另一行的旁观按钮：单实例切换，只保留最后点的 s2（旧 s1 被替换，不是全局关闭）
    fireEvent.click(buttons[1]);
    await flush();
    expect(document.querySelectorAll('[data-spectate-window]')).toHaveLength(1);
    expect(document.querySelector('[data-spectate-window="s2"]')).not.toBeNull();
    expect(document.querySelector('[data-spectate-window="s1"]')).toBeNull();

    // 点第二行按钮内的 SVG 子节点：仍命中 [data-spectate-toggle]，只 toggle 本行 s2（关掉）；
    // 单实例下不会把 s1 重新拉回，也没有走全局 closeAll 语义。
    fireEvent.click(buttons[1].querySelector('svg')!);
    expect(document.querySelectorAll('[data-spectate-window]')).toHaveLength(0);
    expect(document.querySelector('[data-spectate-window="s1"]')).toBeNull();
    expect(document.querySelector('[data-spectate-window="s2"]')).toBeNull();

    // 点 document.body：一次性全关（含最后一个），抑制器立即恢复。
    fireEvent.click(document.body);
    expect(document.querySelectorAll('[data-spectate-window]')).toHaveLength(0);
    expect(document.documentElement.getAttribute('data-superfish-spectate-active')).toBeNull();
    expect(document.querySelectorAll('style[data-superfish-spectate-hovercard-guard="1"]')).toHaveLength(0);

    // 关掉后可立即重开
    fireEvent.click(buttons[0]);
    await flush();
    expect(document.querySelectorAll('[data-spectate-window="s1"]')).toHaveLength(1);

    // 模拟输入框节点（不在任何豁免内）：点击也全关
    const input = document.createElement('input');
    document.body.appendChild(input);
    fireEvent.click(input);
    expect(document.querySelectorAll('[data-spectate-window]')).toHaveLength(0);

    dispose();
  });

  it('closeAll：单次 emit 的普通 close（可再开、可进保活池），不是销毁 manager', async () => {
    const f1 = makeFake('s1');
    const f2 = makeFake('s2');
    const manager = new SpectateManager({ sessions: { retain: (id: string) => (id === 's1' ? f1.ref : f2.ref) } as unknown as SpectateSessionsLike });
    manager.open('s1', '一');
    await flush();
    manager.close('s1'); // 单实例：先关 s1 进保活池，再开 s2（两窗不能并存）
    manager.open('s2', '二');
    await flush();
    let emits = 0;
    const off = manager.subscribe(() => {
      emits += 1;
    });
    manager.closeAll();
    expect(emits).toBe(1); // 单次状态变更 emit
    expect(manager.getSnapshot().windows).toHaveLength(0);
    expect(manager.keepAliveCount()).toBe(2); // 普通 close 语义，进保活池
    expect(f1.release).toHaveBeenCalledTimes(0);

    // 立即再开：用保活池里的同一 ref，不重新 retain
    const before = (manager as unknown as { currentSessions: () => unknown }).currentSessions !== undefined;
    expect(manager.open('s1', '一')).toBe(true);
    expect(manager.getSnapshot().windows).toHaveLength(1);
    expect(manager.getWindow('s1')!.loadState).toBe('ready');
    expect(before).toBe(true);
    off();
    manager.disposeAll();
  });

  it('SpectateOverlayHost 的 window 捕获 click：点 body 触发 closeAll 且单次 emit', async () => {
    const f1 = makeFake('s1');
    const manager = new SpectateManager({ sessions: { retain: () => f1.ref } as unknown as SpectateSessionsLike });
    render(<SpectateOverlayHost manager={manager} />);
    await act(async () => {
      manager.open('s1', '一');
      await Promise.resolve();
    });
    expect(document.querySelectorAll('[data-spectate-window]')).toHaveLength(1);
    let emits = 0;
    const off = manager.subscribe(() => {
      emits += 1;
    });
    fireEvent.click(document.body);
    expect(document.querySelectorAll('[data-spectate-window]')).toHaveLength(0);
    expect(emits).toBe(1);
    off();
    manager.disposeAll();
  });
});
