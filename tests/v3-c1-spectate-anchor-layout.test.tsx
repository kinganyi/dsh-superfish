// @vitest-environment jsdom
// v3-c1 前插更老内容后的滚动锚点 + 更矮黑框的并排排布。
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpectateManager } from '../src/client/spectate/manager.ts';
import { SpectateOverlayHost } from '../src/client/spectate/SpectateWindows.tsx';
import { SPECTATE_MAX_HEIGHT_CSS, spectateWindowPlacement } from '../src/client/spectate/minimal-dark.ts';
import type {
  SpectateBindingLike,
  SpectateEntryLike,
  SpectateEventSourceLike,
  SpectateReferenceLike,
  SpectateSessionsLike,
} from '../src/client/spectate/types.ts';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

let seq = 0;
function user(text: string): SpectateEntryLike {
  seq += 1;
  return { type: 'event', event: { type: 'user/message', seq, time: 1_000 + seq, data: { id: `u${seq}`, content: [{ type: 'text', text }], source: { kind: 'user' } } } };
}

function makeFake(entries: SpectateEntryLike[]) {
  const source: SpectateEventSourceLike = { getSnapshot: () => ({ entries, revision: 0, hasMore: false }), subscribe: () => () => {} };
  const binding: SpectateBindingLike = { sessionId: 's1', eventSource: source, session: { prompt: vi.fn(async () => ({})) } };
  const ready = Promise.resolve(binding);
  const ref = { ready, binding, release: vi.fn() } as unknown as SpectateReferenceLike;
  return { ref, binding };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('v3-c1 前插锚点', () => {
  it('上滚展开本地驻留（前插）后，原可视首块相对顶部偏移 ≤2px 不跳不变', async () => {
    const entries = Array.from({ length: 30 }, (_, i) => user(`消息${i}`));
    const fake = makeFake(entries);
    const manager = new SpectateManager({ sessions: { retain: () => fake.ref } as unknown as SpectateSessionsLike });
    render(<SpectateOverlayHost manager={manager} />);
    await act(async () => {
      manager.open('s1', '会话');
      await Promise.resolve();
      await Promise.resolve();
    });

    const log = screen.getByRole('log', { name: '旁观实时内容' });
    const rect = (top: number, height: number): DOMRect =>
      ({ top, bottom: top + height, left: 0, right: 400, width: 400, height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    log.getBoundingClientRect = () => rect(0, 200);
    const patchNodes = (): void => {
      const nodes = [...log.querySelectorAll<HTMLElement>('[data-spectate-block-id]')];
      for (const node of nodes) {
        node.getBoundingClientRect = () => {
          const index = [...log.querySelectorAll<HTMLElement>('[data-spectate-block-id]')].indexOf(node);
          const top = index * 30 - log.scrollTop;
          return rect(top, 30);
        };
      }
    };
    patchNodes();
    log.scrollTop = 300; // 初始 12 条：可见首块 = 消息28
    expect(screen.getByText('消息28')).toBeTruthy();
    expect(screen.queryByText('消息8')).toBeNull();

    fireEvent.wheel(log, { deltaY: -100 });
    await flush();
    // 本地展开 10 个语义单元后：消息8 出现（前插），锚点 消息28 的屏幕相对位置保持 0。
    expect(screen.getByText('消息8')).toBeTruthy();
    expect(manager.getWindow('s1')!.revealedUnitCount).toBe(22);
    patchNodes();
    const anchor = screen.getByText('消息28').closest('[data-spectate-block-id]') as HTMLElement;
    const topAfter = anchor.getBoundingClientRect().top - log.getBoundingClientRect().top;
    expect(Math.abs(topAfter - 0)).toBeLessThanOrEqual(2);
    expect(log.scrollTop).toBe(600); // 300 原值 + 前插 10 块 × 30
    manager.disposeAll();
  });
});

describe('v3-c1 更矮黑框排布', () => {
  it('高度上限常量是 min(360px,44vh)；1500×900 前两个并排不重叠、4 个都在视口内', () => {
    expect(SPECTATE_MAX_HEIGHT_CSS).toBe('min(360px, 44vh)');
    const a = spectateWindowPlacement(0, 1500, 900);
    const b = spectateWindowPlacement(1, 1500, 900);
    const c = spectateWindowPlacement(2, 1500, 900);
    const d = spectateWindowPlacement(3, 1500, 900);
    expect(a.top).toBe(b.top);
    expect(a.left + 400).toBeLessThanOrEqual(b.left); // 并排不重叠（留 24 间隙）
    expect(b.left - (a.left + 400)).toBe(24);
    for (const p of [a, b, c, d]) {
      expect(p.left).toBeGreaterThanOrEqual(0);
      expect(p.top).toBeGreaterThanOrEqual(0);
      expect(p.left + 400).toBeLessThanOrEqual(1500);
      expect(p.top + 360).toBeLessThanOrEqual(900);
    }
    // 第二行不与第一行重叠
    expect(c.top).toBeGreaterThanOrEqual(a.top + 360);
  });

  it('窄视口仍夹在视口内且不缩字号', () => {
    const p = spectateWindowPlacement(0, 700, 600);
    expect(p.left).toBeGreaterThanOrEqual(0);
    expect(p.left + 400).toBeLessThanOrEqual(700);
    expect(p.top).toBeGreaterThanOrEqual(0);
    expect(p.top + Math.min(360, Math.floor(600 * 0.44))).toBeLessThanOrEqual(600);
  });
});
