// @vitest-environment jsdom
// R-39（IN-2026-12-29-001）：旁观单实例——全局同时只存在一个旁观窗，只出现最后点的那一个。
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpectateRowButton } from '../src/client/spectate/RowAction.tsx';
import { MAX_SPECTATE_WINDOWS, SpectateManager } from '../src/client/spectate/manager.ts';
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
  return {
    type: 'event',
    event: {
      type: 'user/message',
      seq,
      time: 1_000 + seq,
      data: { id: `u${seq}`, content: [{ type: 'text', text }], source: { kind: 'user' } },
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface Fake {
  sessionId: string;
  binding: SpectateBindingLike;
  ref: SpectateReferenceLike;
  ready: ReturnType<typeof deferred<SpectateBindingLike>>;
  release: ReturnType<typeof vi.fn>;
  subscribe: ReturnType<typeof vi.fn>;
  unsubscribe: ReturnType<typeof vi.fn>;
  push: (next: SpectateEntryLike[]) => void;
  listenerCount: () => number;
}

function makeFake(sessionId: string, initial: SpectateEntryLike[] = [], opts: { autoReady?: boolean } = {}): Fake {
  let entries = [...initial];
  let revision = 0;
  const listeners = new Set<() => void>();
  const unsubscribe = vi.fn();
  const subscribe = vi.fn((listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      unsubscribe();
    };
  });
  const source: SpectateEventSourceLike = {
    getSnapshot: () => ({ entries, revision, hasMore: false }),
    subscribe,
  };
  const prompt = vi.fn(async () => ({ ok: true, value: { accepted: true } }));
  const binding: SpectateBindingLike = { sessionId, eventSource: source, session: { prompt } };
  const release = vi.fn();
  const ready = deferred<SpectateBindingLike>();
  const ref: SpectateReferenceLike = { ready: ready.promise, binding, release };
  if (opts.autoReady === true) ready.resolve(binding);
  const push = (next: SpectateEntryLike[]): void => {
    entries = [...entries, ...next];
    revision += 1;
    for (const listener of [...listeners]) listener();
  };
  return { sessionId, binding, ref, ready, release, subscribe, unsubscribe, push, listenerCount: () => listeners.size };
}

type FakeSessions = SpectateSessionsLike & { retain: ReturnType<typeof vi.fn> };

function sessionsFor(...fakes: Fake[]): FakeSessions {
  const byId = new Map(fakes.map((fake) => [fake.sessionId, fake]));
  const retain = vi.fn((id: string) => {
    const found = byId.get(id);
    if (!found) throw new Error(`unknown session ${id}`);
    return found.ref;
  });
  return { retain } as unknown as FakeSessions;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('R-39 旁观单实例：互斥、原子切换、不回魂', () => {
  it('常量收敛为 1；连续 open s1→s2→s3 恒只有最后打开的 1 窗，单次切换只 emit 一次', () => {
    expect(MAX_SPECTATE_WINDOWS).toBe(1);
    const f1 = makeFake('s1', [user('一')]);
    const f2 = makeFake('s2', [user('二')]);
    const f3 = makeFake('s3', [user('三')]);
    const manager = new SpectateManager({ sessions: sessionsFor(f1, f2, f3) });
    let emits = 0;
    const off = manager.subscribe(() => {
      emits += 1;
    });

    expect(manager.open('s1', '会话一')).toBe(true);
    expect(manager.getSnapshot().windows.map((w) => w.sessionId)).toEqual(['s1']);
    expect(emits).toBe(1);

    expect(manager.open('s2', '会话二')).toBe(true);
    expect(manager.getSnapshot().windows.map((w) => w.sessionId)).toEqual(['s2']);
    expect(manager.getWindow('s1')).toBeUndefined();
    expect(emits).toBe(2); // 旧窗收尾不 emit，切到 s2 仅一次 emit（不闪空屏）

    expect(manager.open('s3', '会话三')).toBe(true);
    expect(manager.getSnapshot().windows).toHaveLength(1);
    expect(manager.getSnapshot().windows[0].sessionId).toBe('s3');
    expect(manager.getWindow('s1')).toBeUndefined();
    expect(manager.getWindow('s2')).toBeUndefined();
    expect(emits).toBe(3);
    off();
    manager.disposeAll();
  });

  it('置顶不阻挡新开：s1 置顶后再 open s2 返回 true，只剩 s2，旧 s1 已回收；全置顶也不拒绝新开', () => {
    const f1 = makeFake('s1');
    const f2 = makeFake('s2');
    const manager = new SpectateManager({ sessions: sessionsFor(f1, f2), keepAlive: false });
    expect(manager.open('s1', '会话一')).toBe(true);
    manager.setPinned('s1', true);
    expect(manager.getWindow('s1')?.pinned).toBe(true);

    expect(manager.open('s2', '会话二')).toBe(true);
    expect(manager.getSnapshot().windows.map((w) => w.sessionId)).toEqual(['s2']);
    expect(manager.getWindow('s1')).toBeUndefined();
    expect(f1.release).toHaveBeenCalledTimes(1);
    expect(manager.keepAliveCount()).toBe(0);

    // 新窗置顶时同样被下一次点击替换（不存在「全置顶拒绝新开」）
    manager.setPinned('s2', true);
    expect(manager.open('s1', '会话一')).toBe(true);
    expect(manager.getSnapshot().windows.map((w) => w.sessionId)).toEqual(['s1']);
    expect(manager.getWindow('s2')).toBeUndefined();
    expect(f2.release).toHaveBeenCalledTimes(1);
    manager.disposeAll();
  });

  it('同会话重复 open 幂等聚焦：不重复 retain、不新增窗口，展开 collapsed 并更新 anchorRect', () => {
    const f1 = makeFake('s1');
    const sessions = sessionsFor(f1);
    const manager = new SpectateManager({ sessions });
    const anchor = { left: 20, top: 300, right: 280, bottom: 332, width: 260, height: 32 };
    expect(manager.open('s1', '会话一')).toBe(true);
    expect(manager.open('s1', '会话一', { anchorRect: anchor })).toBe(true);
    expect(sessions.retain).toHaveBeenCalledTimes(1);
    expect(manager.getSnapshot().windows).toHaveLength(1);
    expect(manager.getWindow('s1')!.anchorRect).toEqual(anchor);

    manager.setCollapsed('s1', true);
    const zBefore = manager.getWindow('s1')!.z;
    expect(manager.open('s1', '会话一')).toBe(true);
    expect(manager.getWindow('s1')!.collapsed).toBe(false);
    expect(manager.getWindow('s1')!.z).toBeGreaterThan(zBefore);
    expect(sessions.retain).toHaveBeenCalledTimes(1);
    expect(manager.getSnapshot().windows.map((w) => w.sessionId)).toEqual(['s1']);
    manager.disposeAll();
  });

  it('行按钮：再点同一行关闭唯一窗；点另一行切换为最后点的那个，不并存', () => {
    const f1 = makeFake('s1', [user('一')]);
    const f2 = makeFake('s2', [user('二')]);
    const manager = new SpectateManager({ sessions: sessionsFor(f1, f2), keepAlive: false });
    render(
      <>
        <SpectateRowButton manager={manager} sessionId="s1" displayTitle="会话一" />
        <SpectateRowButton manager={manager} sessionId="s2" displayTitle="会话二" />
        <SpectateOverlayHost manager={manager} />
      </>,
    );
    const buttons = screen.getAllByRole('button', { name: '旁观此会话' });

    fireEvent.click(buttons[0]);
    expect(document.querySelectorAll('[data-spectate-window]')).toHaveLength(1);
    expect(document.querySelector('[data-spectate-window="s1"]')).not.toBeNull();
    expect(buttons[0].getAttribute('aria-pressed')).toBe('true');
    expect(buttons[1].getAttribute('aria-pressed')).toBe('false');

    // 再点同一行 → toggle 关闭（release 恰 1 次；未 ready 直接回收）
    fireEvent.click(buttons[0]);
    expect(document.querySelectorAll('[data-spectate-window]')).toHaveLength(0);
    expect(f1.release).toHaveBeenCalledTimes(1);
    expect(buttons[0].getAttribute('aria-pressed')).toBe('false');

    // 第三次点 s1 重新打开；再点 s2 → 单实例切换，仅 s2 在场
    fireEvent.click(buttons[0]);
    expect(document.querySelectorAll('[data-spectate-window]')).toHaveLength(1);
    fireEvent.click(buttons[1]);
    expect(document.querySelectorAll('[data-spectate-window]')).toHaveLength(1);
    expect(document.querySelector('[data-spectate-window="s2"]')).not.toBeNull();
    expect(document.querySelector('[data-spectate-window="s1"]')).toBeNull();
    expect(buttons[0].getAttribute('aria-pressed')).toBe('false');
    expect(buttons[1].getAttribute('aria-pressed')).toBe('true');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);

    // 再点 s2 → 关闭唯一窗
    fireEvent.click(buttons[1]);
    expect(document.querySelectorAll('[data-spectate-window]')).toHaveLength(0);
    manager.disposeAll();
  });

  it('A→B 后旧流迟到推送/迟到 ready 不复活旧窗；保活再开 A 也恒只 1 窗', async () => {
    const f1 = makeFake('s1', [user('A-初始')]);
    const f2 = makeFake('s2', [user('B-初始')]);
    const f3 = makeFake('s3', [user('C-初始')]);
    const sessions = sessionsFor(f1, f2, f3);
    const manager = new SpectateManager({ sessions });

    // 打开 A 并等到 ready，记录它的订阅回调
    manager.open('s1', 'A');
    await act(async () => {
      f1.ready.resolve(f1.binding);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(manager.getWindow('s1')!.loadState).toBe('ready');
    expect(f1.subscribe).toHaveBeenCalledTimes(1);
    expect(f1.listenerCount()).toBe(1);
    const staleListener = f1.subscribe.mock.calls[0]![0] as () => void;

    // 切到 B（B 尚未 ready）
    expect(manager.open('s2', 'B')).toBe(true);
    expect(manager.getSnapshot().windows.map((w) => w.sessionId)).toEqual(['s2']);
    // A 已 detach 并进入保活池：退订一次、不 release（所有权在池里）
    expect(f1.unsubscribe).toHaveBeenCalledTimes(1);
    expect(f1.listenerCount()).toBe(0);
    expect(f1.release).toHaveBeenCalledTimes(0);
    expect(manager.keepAliveCount()).toBe(1);

    // A 的旧流迟到推送：即使旧的订阅回调被宿主误留并再次调用，也不能把 A 插回可见列表
    let emits = 0;
    const off = manager.subscribe(() => {
      emits += 1;
    });
    f1.push([user('A-迟到新内容')]);
    expect(() => staleListener()).not.toThrow();
    expect(emits).toBe(0);
    expect(f1.listenerCount()).toBe(0);
    expect(manager.getSnapshot().windows.map((w) => w.sessionId)).toEqual(['s2']);
    expect(manager.getWindow('s1')).toBeUndefined();
    off();

    // 打开从未 ready 的 C 后切回 A：C 迟到 ready 不订阅、只 release 一次；A 走保活移交不再 retain
    manager.open('s3', 'C');
    expect(manager.getSnapshot().windows.map((w) => w.sessionId)).toEqual(['s3']);
    expect(manager.open('s1', 'A')).toBe(true);
    expect(sessions.retain.mock.calls.filter((call) => call[0] === 's1')).toHaveLength(1);
    expect(manager.getSnapshot().windows.map((w) => w.sessionId)).toEqual(['s1']);
    expect(manager.getWindow('s1')!.loadState).toBe('ready');
    expect(manager.getWindow('s1')!.blocks.some((b) => b.kind === 'user' && b.text === 'A-初始')).toBe(true);
    expect(manager.getWindow('s3')).toBeUndefined();

    await act(async () => {
      f2.ready.resolve(f2.binding);
      f3.ready.resolve(f3.binding);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(f2.subscribe).not.toHaveBeenCalled();
    expect(f3.subscribe).not.toHaveBeenCalled();
    expect(f2.release).toHaveBeenCalledTimes(1);
    expect(f3.release).toHaveBeenCalledTimes(1);
    expect(manager.getSnapshot().windows.map((w) => w.sessionId)).toEqual(['s1']);
    manager.disposeAll();
  });

  it('组件同屏只渲染 1 个旁观黑框：open A→B 后 DOM 只有一个 B；Esc 关闭唯一窗后可再开', async () => {
    const f1 = makeFake('s1', [user('A')]);
    const f2 = makeFake('s2', [user('B')]);
    const manager = new SpectateManager({ sessions: sessionsFor(f1, f2), keepAlive: false });
    render(<SpectateOverlayHost manager={manager} />);
    await act(async () => {
      manager.open('s1', '会话一');
      f1.ready.resolve(f1.binding);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelectorAll('[data-spectate-window]')).toHaveLength(1);
    expect(document.querySelector('[data-spectate-window="s1"]')).not.toBeNull();

    await act(async () => {
      manager.open('s2', '会话二');
      f2.ready.resolve(f2.binding);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelectorAll('[data-spectate-window]')).toHaveLength(1);
    expect(document.querySelector('[data-spectate-window="s2"]')).not.toBeNull();
    expect(document.querySelector('[data-spectate-window="s1"]')).toBeNull();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: '旁观：会话二' })).toBeTruthy();

    // Esc 关闭唯一窗口（keepAlive: false → release 一次）
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(document.querySelectorAll('[data-spectate-window]')).toHaveLength(0);
    expect(f2.release).toHaveBeenCalledTimes(1);
    expect(document.documentElement.getAttribute('data-superfish-spectate-active')).toBeNull();

    // 关闭后重新 open：仍只 1 窗，正常加载且不报错
    await act(async () => {
      manager.open('s1', '会话一');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelectorAll('[data-spectate-window]')).toHaveLength(1);
    expect(document.querySelector('[data-spectate-window="s1"]')).not.toBeNull();
    expect(screen.getByText('A')).toBeTruthy();
    expect(screen.queryByText(/读取会话失败|会话观察服务尚未就绪/)).toBeNull();
    manager.disposeAll();
  });

  it('被动预览异步返回不会生成/复活窗口：切到 B 后旧会话的预览只进内存缓存', async () => {
    const f1 = makeFake('s1', [user('A-权威')]);
    const f2 = makeFake('s2', [user('B-权威')]);
    const pending = deferred<unknown>();
    const events = vi.fn(() => pending.promise);
    const manager = new SpectateManager({
      sessions: sessionsFor(f1, f2),
      resolvePassiveEvents: () => events,
      keepAlive: false,
    });
    manager.noteRowFocus('s1');
    expect(events).toHaveBeenCalledTimes(1);
    manager.open('s1', '会话一');
    manager.open('s2', '会话二');
    expect(manager.getSnapshot().windows.map((w) => w.sessionId)).toEqual(['s2']);

    pending.resolve({ ok: true, value: { records: [user('A-预览')], hasMore: false } });
    await flush();
    expect(manager.hasFreshPreview('s1')).toBe(true);
    expect(manager.getSnapshot().windows.map((w) => w.sessionId)).toEqual(['s2']);
    expect(manager.getWindow('s1')).toBeUndefined();
    manager.disposeAll();
  });
});
