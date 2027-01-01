// v3-c1 旁观管理器：短时保活池 / 被动预热 / 预览接续 / loadOlder 单飞。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpectateManager } from '../src/client/spectate/manager.ts';
import type {
  SpectateBindingLike,
  SpectateEntryLike,
  SpectateEventSourceLike,
  SpectateReferenceLike,
  SpectateSessionsLike,
} from '../src/client/spectate/types.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

let seq = 0;
function user(text: string): SpectateEntryLike {
  seq += 1;
  return { type: 'event', event: { type: 'user/message', seq, time: 1_000 + seq, data: { id: `u${seq}`, content: [{ type: 'text', text }], source: { kind: 'user' } } } };
}

interface Fake {
  sessionId: string;
  binding: SpectateBindingLike;
  ref: SpectateReferenceLike;
  ready: ReturnType<typeof deferred<SpectateBindingLike>>;
  release: ReturnType<typeof vi.fn>;
  subscribe: ReturnType<typeof vi.fn>;
  unsubscribe: ReturnType<typeof vi.fn>;
  loadOlder: ReturnType<typeof vi.fn>;
  push: (entries: SpectateEntryLike[], changeKind?: string) => void;
  state: { entries: SpectateEntryLike[]; revision: number; hasMore: boolean; change: unknown };
}

function makeFake(sessionId: string, initial: SpectateEntryLike[] = [], opts: { auto?: boolean; hasMore?: boolean } = {}): Fake {
  const state = { entries: [...initial], revision: 0, hasMore: opts.hasMore === true, change: undefined as unknown };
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
    getSnapshot: () => ({ entries: state.entries, revision: state.revision, hasMore: state.hasMore, change: state.change }),
    subscribe,
  };
  const prompt = vi.fn(async () => ({ ok: true, value: { accepted: true } }));
  const loadOlder = vi.fn(async () => {});
  const binding: SpectateBindingLike = { sessionId, eventSource: source, session: { prompt, loadOlder } };
  const release = vi.fn();
  const ready = deferred<SpectateBindingLike>();
  if (opts.auto) ready.resolve(binding);
  const ref = { ready: ready.promise, binding, release } as unknown as SpectateReferenceLike;
  const push = (next: SpectateEntryLike[], changeKind?: string): void => {
    state.entries = [...state.entries, ...next];
    state.revision += 1;
    state.change = changeKind ? { kind: changeKind, entries: next } : undefined;
    for (const listener of [...listeners]) listener();
  };
  return { sessionId, binding, ref, ready, release, subscribe, unsubscribe, loadOlder, push, state };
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

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('v3-c1 短时保活池', () => {
  it('最多 2 个（LRU 淘汰最旧）且 20s 过期 release 恰好一次；20s 内重开直接移交原 ref', async () => {
    vi.useFakeTimers();
    const f1 = makeFake('s1', [user('a')], { auto: true });
    const f2 = makeFake('s2', [user('b')], { auto: true });
    const f3 = makeFake('s3', [user('c')], { auto: true });
    const byId = new Map([['s1', f1], ['s2', f2], ['s3', f3]]);
    const sessions = { retain: vi.fn((id: string) => byId.get(id)!.ref) } as unknown as SpectateSessionsLike;
    const manager = new SpectateManager({ sessions });

    for (const id of ['s1', 's2']) {
      manager.open(id, id);
      await flush();
      manager.close(id);
    }
    expect(manager.keepAliveCount()).toBe(2);
    expect(f1.release).toHaveBeenCalledTimes(0);
    expect(f2.release).toHaveBeenCalledTimes(0);

    manager.open('s3', 's3');
    await flush();
    manager.close('s3');
    // 第 3 个入池 → 最旧 s1 被淘汰并恰好 release 一次
    expect(manager.keepAliveCount()).toBe(2);
    expect(f1.release).toHaveBeenCalledTimes(1);
    expect(f2.release).toHaveBeenCalledTimes(0);
    expect(f3.release).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(19_999);
    expect(f2.release).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(1);
    expect(f2.release).toHaveBeenCalledTimes(1);
    expect(f3.release).toHaveBeenCalledTimes(1);
    expect(manager.keepAliveCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(f2.release).toHaveBeenCalledTimes(1);
    expect(f3.release).toHaveBeenCalledTimes(1);

    // 20s 内再点开：不重新 retain，直接移交已有 ref 立即显示缓存尾部。
    manager.open('s1', 's1');
    await flush();
    manager.close('s1');
    expect(manager.keepAliveCount()).toBe(1);
    const retains = (sessions.retain as ReturnType<typeof vi.fn>).mock.calls.length;
    manager.open('s1', 's1');
    expect((sessions.retain as ReturnType<typeof vi.fn>).mock.calls.length).toBe(retains);
    const w = manager.getWindow('s1')!;
    expect(w.loadState).toBe('ready');
    expect(w.blocks.some((block) => block.kind === 'user' && block.text === 'a')).toBe(true);
    manager.disposeAll();
  });

  it('超过 600 条已加载 entries 的窗口不进保活池（正常关闭立即 release）', async () => {
    const entries = Array.from({ length: 610 }, (_, i) => user(`x${i}`));
    const fake = makeFake('s1', entries, { auto: true });
    const manager = new SpectateManager({ sessions: { retain: () => fake.ref } as unknown as SpectateSessionsLike });
    manager.open('s1', 's1');
    await flush();
    manager.close('s1');
    expect(manager.keepAliveCount()).toBe(0);
    expect(fake.release).toHaveBeenCalledTimes(1);
  });
});

describe('v3-c1 悬停预热（250ms 明确意图）', () => {
  it('hover 满 250ms 才发一次 maxMessages:12 的被动请求；离开取消；focus 立即触发', async () => {
    vi.useFakeTimers();
    const events = vi.fn(async () => ({ ok: true, value: { records: [user('预览')], hasMore: false } }));
    const manager = new SpectateManager({
      resolvePassiveEvents: () => events,
      resolvePassiveAddress: (id: string) => ({ kind: 'session', sessionId: id }),
    });
    manager.noteRowHover('s1');
    await vi.advanceTimersByTimeAsync(249);
    expect(events).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toHaveBeenCalledTimes(1);
    expect(events.mock.calls[0][0]).toEqual({ address: { kind: 'session', sessionId: 's1' }, maxMessages: 12 });
    expect((events.mock.calls[0][1] as AbortSignal).aborted).toBe(false);
    await flush();
    expect(manager.hasFreshPreview('s1')).toBe(true);

    manager.noteRowHover('s2');
    await vi.advanceTimersByTimeAsync(100);
    manager.noteRowLeave('s2');
    await vi.advanceTimersByTimeAsync(500);
    expect(events).toHaveBeenCalledTimes(1); // 离开后取消，不再发

    manager.noteRowFocus('s3');
    expect(events).toHaveBeenCalledTimes(2); // focus 无需等待
    await flush();
    manager.disposeAll();
  });

  it('最多 1 路在途：已有预取未回时，另一行的 hover 不并发', async () => {
    vi.useFakeTimers();
    const pending = deferred<unknown>();
    const events = vi.fn(() => pending.promise);
    const manager = new SpectateManager({ resolvePassiveEvents: () => events });
    manager.noteRowFocus('s1');
    manager.noteRowHover('s2');
    await vi.advanceTimersByTimeAsync(300);
    expect(events).toHaveBeenCalledTimes(1);
    manager.noteRowLeave('s1');
    manager.disposeAll();
  });

  it('没有宿主被动接口时静默跳过，不报错', async () => {
    vi.useFakeTimers();
    const manager = new SpectateManager({ resolvePassiveEvents: () => undefined });
    manager.noteRowHover('s1');
    await vi.advanceTimersByTimeAsync(300);
    expect(manager.hasFreshPreview('s1')).toBe(false);
    manager.disposeAll();
  });
});

describe('v3-c1 预览接续', () => {
  it('3 秒内有效预览：点击 immediately 以预览投影渲染首屏，retain 就绪后原子替换为权威窗口', async () => {
    const events = vi.fn(async () => ({ ok: true, value: { records: [user('预览问题')], hasMore: false } }));
    const fake = makeFake('s1', [user('权威回答')], { auto: false });
    const manager = new SpectateManager({
      sessions: { retain: () => fake.ref } as unknown as SpectateSessionsLike,
      resolvePassiveEvents: () => events,
    });
    manager.noteRowFocus('s1');
    await flush();
    expect(manager.hasFreshPreview('s1')).toBe(true);
    manager.open('s1', '会话');
    // 同步立刻是预览首屏，不是「加载中」空卡
    expect(manager.getWindow('s1')!.loadState).toBe('preview');
    expect(manager.getWindow('s1')!.blocks.some((block) => block.kind === 'user' && block.text === '预览问题')).toBe(true);

    // ready 来到：原子替换（不是拼接），预览文字消失、权威文字出现。
    fake.ready.resolve(fake.binding);
    await flush();
    const w = manager.getWindow('s1')!;
    expect(w.loadState).toBe('ready');
    expect(w.blocks.some((block) => block.kind === 'user' && block.text === '权威回答')).toBe(true);
    expect(w.blocks.some((block) => block.kind === 'user' && block.text === '预览问题')).toBe(false);
    manager.disposeAll();
  });

  it('预览 TTL 3 秒过期后无效；实时源失败/错误时清掉预览不误导', async () => {
    let now = 0;
    const events = vi.fn(async () => ({ ok: true, value: { records: [user('预览问题')], hasMore: false } }));
    const fake = makeFake('s1', [], { auto: false });
    const manager = new SpectateManager({
      sessions: { retain: () => fake.ref } as unknown as SpectateSessionsLike,
      resolvePassiveEvents: () => events,
      now: () => now,
    });
    manager.noteRowFocus('s1');
    await flush();
    now = 3001;
    expect(manager.hasFreshPreview('s1')).toBe(false);
    manager.open('s1', '会话');
    expect(manager.getWindow('s1')!.loadState).toBe('loading');

    // 另一会话：预览后正式源失败 → 清掉预览、报错，不把预览当权威。
    const fake2 = makeFake('s2', [], { auto: false });
    const manager2 = new SpectateManager({
      sessions: { retain: () => fake2.ref } as unknown as SpectateSessionsLike,
      resolvePassiveEvents: () => events,
      now: () => 0,
    });
    manager2.noteRowFocus('s2');
    await flush();
    manager2.open('s2', '会话2');
    expect(manager2.getWindow('s2')!.loadState).toBe('preview');
    fake2.ready.reject(new Error('boom'));
    await flush();
    expect(manager2.getWindow('s2')!.loadState).toBe('error');
    expect(manager2.getWindow('s2')!.blocks).toHaveLength(0);
    expect(manager2.getWindow('s2')!.previewActive).toBe(false);
    manager.disposeAll();
    manager2.disposeAll();
  });

  it('同会话实时连接已存在（openState=open）：retain 后立刻订阅快照秒开，不等 ready', async () => {
    const fake = makeFake('s1', [user('已经在线的会话')], { auto: false });
    (fake.binding.session as { getSnapshot?: () => unknown }).getSnapshot = () => ({ openState: 'open' });
    const manager = new SpectateManager({ sessions: { retain: () => fake.ref } as unknown as SpectateSessionsLike });
    manager.open('s1', '会话');
    expect(fake.subscribe).toHaveBeenCalledTimes(1);
    expect(manager.getWindow('s1')!.loadState).toBe('ready');
    expect(manager.getWindow('s1')!.blocks.some((block) => block.kind === 'user' && block.text === '已经在线的会话')).toBe(true);
    manager.disposeAll();
  });

  it('ready resolve 但 binding.session.openState=error：按错误显示，不把远端错误当空列表', async () => {
    const fake = makeFake('s1', [], { auto: false });
    let openState: string = 'loading';
    (fake.binding.session as { getSnapshot?: () => unknown }).getSnapshot = () => ({
      openState,
      openError: openState === 'error' ? { message: '远端拒绝打开' } : null,
    });
    const manager = new SpectateManager({ sessions: { retain: () => fake.ref } as unknown as SpectateSessionsLike });
    manager.open('s1', '会话');
    openState = 'error';
    fake.ready.resolve(fake.binding);
    await flush();
    const w = manager.getWindow('s1')!;
    expect(w.loadState).toBe('error');
    expect(w.errorMessage).toContain('远端拒绝打开');
    expect(w.blocks).toHaveLength(0);
    manager.disposeAll();
  });
});

describe('v3-c1 上滚：本地展开 → loadOlder 单飞', () => {
  it('上滚先展开本地驻留 10 个语义单元（不发网络）；耗尽且 hasMore 才调用一次 loadOlder', async () => {
    const entries = Array.from({ length: 30 }, (_, i) => user(`消息${i}`));
    const fake = makeFake('s1', entries, { auto: true, hasMore: true });
    const manager = new SpectateManager({ sessions: { retain: () => fake.ref } as unknown as SpectateSessionsLike });
    manager.open('s1', '会话');
    await flush();
    expect(manager.getWindow('s1')!.revealedUnitCount).toBe(12);
    expect(manager.getWindow('s1')!.blocks.some((block) => block.kind === 'user' && block.text === '消息18')).toBe(true);
    expect(manager.getWindow('s1')!.blocks.some((block) => block.kind === 'user' && block.text === '消息17')).toBe(false);

    expect(manager.requestOlder('s1')).toBe(true);
    expect(manager.getWindow('s1')!.revealedUnitCount).toBe(22);
    expect(fake.loadOlder).toHaveBeenCalledTimes(0);

    expect(manager.requestOlder('s1')).toBe(true);
    expect(manager.getWindow('s1')!.revealedUnitCount).toBe(30);
    expect(fake.loadOlder).toHaveBeenCalledTimes(0);

    // 本地驻留全展开后才发 loadOlder，且单飞：在途时再次上滚不再调用。
    const pending = deferred<void>();
    fake.loadOlder.mockImplementationOnce(() => pending.promise);
    expect(manager.requestOlder('s1')).toBe(true);
    expect(fake.loadOlder).toHaveBeenCalledTimes(1);
    expect(manager.getWindow('s1')!.loadingOlder).toBe(true);
    expect(manager.requestOlder('s1')).toBe(false);
    expect(fake.loadOlder).toHaveBeenCalledTimes(1);

    fake.state.entries = [...Array.from({ length: 5 }, (_, i) => user(`更早${i}`)), ...fake.state.entries];
    fake.state.revision += 1;
    fake.state.hasMore = false;
    fake.state.change = { kind: 'prepend', entries: fake.state.entries.slice(0, 5) };
    pending.resolve();
    await flush();
    const w = manager.getWindow('s1')!;
    expect(w.loadingOlder).toBe(false);
    expect(w.blocks.some((block) => block.kind === 'user' && block.text === '更早0')).toBe(true);
    expect(w.hasMore).toBe(false);
    manager.disposeAll();
  });

  it('loadOlder 空页无进展后停止自动请求（不再追）', async () => {
    const entries = Array.from({ length: 12 }, (_, i) => user(`消息${i}`));
    const fake = makeFake('s1', entries, { auto: true, hasMore: true });
    const manager = new SpectateManager({ sessions: { retain: () => fake.ref } as unknown as SpectateSessionsLike });
    manager.open('s1', '会话');
    await flush();
    expect(manager.getWindow('s1')!.revealedStartIndex).toBe(0);
    expect(manager.requestOlder('s1')).toBe(true);
    await flush();
    expect(fake.loadOlder).toHaveBeenCalledTimes(1);
    expect(manager.requestOlder('s1')).toBe(false); // 无进展 → 停止自动请求
    expect(fake.loadOlder).toHaveBeenCalledTimes(1);
    manager.disposeAll();
  });
});
