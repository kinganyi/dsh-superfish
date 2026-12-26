// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentType, ReactNode } from 'react';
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
  vi.restoreAllMocks();
});

interface SlotRecord {
  slot: string;
  options: Record<string, unknown>;
  component: unknown;
  active: boolean;
}

function makeSlots() {
  const asked: string[] = [];
  const records: SlotRecord[] = [];
  const slots = {
    inject(slot: string, callback: () => () => void): () => void {
      asked.push(slot);
      const dispose = callback();
      return () => dispose();
    },
    register(options: Record<string, unknown>, component: unknown): () => void {
      const record: SlotRecord = { slot: String(options.name), options, component, active: true };
      records.push(record);
      return () => {
        record.active = false;
      };
    },
  };
  return { slots, asked, records };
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

interface FakeSession {
  sessionId: string;
  binding: SpectateBindingLike;
  ref: SpectateReferenceLike;
  ready: ReturnType<typeof deferred<SpectateBindingLike>>;
  release: ReturnType<typeof vi.fn>;
  subscribe: ReturnType<typeof vi.fn>;
  unsubscribe: ReturnType<typeof vi.fn>;
  prompt: ReturnType<typeof vi.fn>;
  push: (next: SpectateEntryLike[]) => void;
}

let seq = 0;
function ev(type: string, data: unknown): SpectateEntryLike {
  seq += 1;
  return { type: 'event', event: { type, seq, time: 2_000 + seq, data } };
}
function delta(text: string, attemptId = 'a1'): SpectateEntryLike {
  seq += 1;
  return {
    type: 'transient',
    event: {
      type: 'assistant/live-chunk',
      seq,
      time: 2_000 + seq,
      data: { attemptId, turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text } },
    },
  };
}

function createFakeSession(sessionId: string, initial: SpectateEntryLike[] = [], autoReady = false): FakeSession {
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
  const prompt = vi.fn(async (..._args: unknown[]) => ({ ok: true, value: { accepted: true } }));
  const binding: SpectateBindingLike = { sessionId, eventSource: source, session: { prompt } };
  const ready = deferred<SpectateBindingLike>();
  const release = vi.fn();
  const ref: SpectateReferenceLike = { ready: ready.promise, binding, release };
  if (autoReady) ready.resolve(binding);
  const push = (next: SpectateEntryLike[]): void => {
    entries = [...entries, ...next];
    revision += 1;
    for (const listener of [...listeners]) listener();
  };
  return { sessionId, binding, ref, ready, release, subscribe, unsubscribe, prompt, push };
}

function sessionsFor(...sessions: FakeSession[]): SpectateSessionsLike {
  const byId = new Map(sessions.map((session) => [session.sessionId, session]));
  return {
    retain: vi.fn((id: string) => {
      const found = byId.get(id);
      if (!found) throw new Error(`unknown session ${id}`);
      return found.ref;
    }),
  } as unknown as SpectateSessionsLike;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('applySpectate 挂载注册', () => {
  it('注册两个官方槽位（order 150 落在 100 与 200 之间）并在 cleanup 后全部取消', () => {
    const { slots, asked, records } = makeSlots();
    const ctx = { slots };
    const dispose = applySpectate(ctx);

    expect(asked).toEqual(['sidebar.workspaces.session.row.action', 'shell.overlay']);
    const row = records.find((record) => record.options.name === 'sidebar.workspaces.session.row.action');
    expect(row?.options).toMatchObject({ id: 'superfish-spectate', order: 150 });
    expect(Number(row?.options.order)).toBeGreaterThan(100);
    expect(Number(row?.options.order)).toBeLessThan(200);

    const overlay = records.find((record) => record.options.name === 'shell.overlay');
    expect(overlay?.options).toMatchObject({ id: 'superfish-spectate-windows' });
    expect(records.every((record) => record.active)).toBe(true);

    dispose();
    expect(records.every((record) => record.active)).toBe(false);
  });

  it('ctx.effect 存在时也挂在 effect 上，重复 cleanup 不抛错', () => {
    const { slots, records } = makeSlots();
    let registered: (() => void) | undefined;
    const ctx = {
      slots,
      effect: (callback: () => (() => void) | void) => {
        registered = callback() as (() => void) | undefined;
      },
    };
    const dispose = applySpectate(ctx);
    expect(typeof registered).toBe('function');
    expect(records.every((record) => record.active)).toBe(true);
    registered!();
    expect(records.every((record) => record.active)).toBe(false);
    expect(() => dispose()).not.toThrow();
  });
});

describe('行按钮与窗口生命周期', () => {
  it('点击行按钮只开旁观窗、不调 openSession；再点只提最前，retain 只 1 次', async () => {
    const { slots, records } = makeSlots();
    const fake = createFakeSession('s1');
    const sessions = { retain: vi.fn(() => fake.ref) };
    const openSession = vi.fn();
    const dispose = applySpectate({ slots, get: (name: string) => (name === 'sessions' ? sessions : undefined) }, { openSession });

    const rowRecord = records.find((record) => record.options.name === 'sidebar.workspaces.session.row.action')!;
    const overlayRecord = records.find((record) => record.options.name === 'shell.overlay')!;
    const RowComponent = rowRecord.component as ComponentType<{ sessionId: string; displayTitle?: string }>;
    const OverlayComponent = overlayRecord.component as ComponentType;
    render(
      <>
        <RowComponent sessionId="s1" displayTitle="会话一" />
        <OverlayComponent />
      </>,
    );

    const button = screen.getByRole('button', { name: '旁观此会话' });
    fireEvent.click(button);
    expect(openSession).not.toHaveBeenCalled();
    expect(document.querySelectorAll('[data-spectate-window="s1"]')).toHaveLength(1);
    expect(sessions.retain).toHaveBeenCalledTimes(1);
    expect(sessions.retain).toHaveBeenCalledWith('s1', { source: 'superfishSpectate' });

    fireEvent.click(button);
    expect(document.querySelectorAll('[data-spectate-window="s1"]')).toHaveLength(1);
    expect(sessions.retain).toHaveBeenCalledTimes(1);
    dispose();
  });

  it('ready 前点关闭：resolve 后不 subscribe 且 release 恰好 1 次', async () => {
    const fake = createFakeSession('s1');
    const manager = new SpectateManager({ sessions: sessionsFor(fake) });
    render(<SpectateOverlayHost manager={manager} />);
    act(() => {
      manager.open('s1', '会话一');
    });
    expect(screen.getByRole('dialog', { name: '旁观：会话一' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '关闭旁观窗口' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(fake.release).toHaveBeenCalledTimes(1);

    await act(async () => {
      fake.ready.resolve(fake.binding);
      await Promise.resolve();
    });
    expect(fake.subscribe).not.toHaveBeenCalled();
    expect(fake.release).toHaveBeenCalledTimes(1);
  });

  it('正常打开后关闭：unsubscribe 被调用且 release 恰好 1 次', async () => {
    const fake = createFakeSession('s1', [], true);
    const manager = new SpectateManager({ sessions: sessionsFor(fake) });
    render(<SpectateOverlayHost manager={manager} />);
    await act(async () => {
      manager.open('s1', '会话一');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fake.subscribe).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '关闭旁观窗口' }));
    expect(fake.unsubscribe).toHaveBeenCalledTimes(1);
    expect(fake.release).toHaveBeenCalledTimes(1);
  });

  it('连续开 5 个不同 sessionId 最多 4 窗；置顶者不被先淘汰；全置顶时拒绝新开', () => {
    const fakes = ['s1', 's2', 's3', 's4', 's5'].map((id) => createFakeSession(id));
    const manager = new SpectateManager({ sessions: sessionsFor(...fakes) });
    for (const fake of fakes.slice(0, 4)) manager.open(fake.sessionId, fake.sessionId);
    manager.setPinned('s1', true);
    manager.open('s5', 's5');
    const ids = manager.getSnapshot().windows.map((windowState) => windowState.sessionId).sort();
    expect(ids).toEqual(['s1', 's3', 's4', 's5']);
    expect(manager.getSnapshot().windows.length).toBe(4);

    for (const id of ['s1', 's3', 's4', 's5']) manager.setPinned(id, true);
    expect(manager.open('s6', 's6')).toBe(false);
    expect(manager.getSnapshot().windows.length).toBe(4);
    manager.disposeAll();
  });

  it('sessions 服务缺失时开窗给出明确友好状态，不白屏', () => {
    const { slots, records } = makeSlots();
    const dispose = applySpectate({ slots });
    const RowComponent = records.find((record) => record.options.name === 'sidebar.workspaces.session.row.action')!.component as ComponentType<{
      sessionId: string;
      displayTitle?: string;
    }>;
    const OverlayComponent = records.find((record) => record.options.name === 'shell.overlay')!.component as ComponentType;
    render(
      <>
        <RowComponent sessionId="s1" displayTitle="会话一" />
        <OverlayComponent />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: '旁观此会话' }));
    expect(screen.getByText('会话观察服务尚未就绪，请稍后重试')).toBeTruthy();
    dispose();
  });
});

describe('旁观窗 UI 与交互', () => {
  it('流式 text-delta 拼成文字并显示正在生成；向上滚动后新内容出现「有新内容」按钮', async () => {
    const fake = createFakeSession('s1', [delta('你好'), delta('世界')], true);
    const manager = new SpectateManager({ sessions: sessionsFor(fake) });
    render(<SpectateOverlayHost manager={manager} />);
    await act(async () => {
      manager.open('s1', '会话甲');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText('你好世界')).toBeTruthy();
    expect(screen.getByText('正在生成')).toBeTruthy();

    const log = screen.getByRole('log', { name: '旁观实时内容' });
    Object.defineProperty(log, 'scrollHeight', { value: 800, configurable: true });
    Object.defineProperty(log, 'clientHeight', { value: 200, configurable: true });
    log.scrollTop = 100;
    fireEvent.scroll(log);
    expect(manager.getSnapshot().windows[0].follow).toBe(false);

    act(() => {
      fake.push([delta('一段新内容')]);
    });
    await waitFor(() => expect(screen.getByText(/有新内容/)).toBeTruthy());
    fireEvent.click(screen.getByText(/有新内容/));
    expect(manager.getSnapshot().windows[0].follow).toBe(true);
  });

  it('递句话：展开输入框、发送 queue 文本、出现真实回执，可改 steer', async () => {
    const fake = createFakeSession('s1', [delta('思考中')], true);
    const manager = new SpectateManager({ sessions: sessionsFor(fake) });
    render(<SpectateOverlayHost manager={manager} />);
    await act(async () => {
      manager.open('s1', '会话甲');
      await Promise.resolve();
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole('button', { name: '递句话' }));
    const textarea = screen.getByLabelText('递给伙伴的话');
    fireEvent.change(textarea, { target: { value: '请补充一句' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('已投递给伙伴（排队发送）'));

    expect(fake.prompt).toHaveBeenCalledTimes(1);
    const [content, mode, , requestId] = fake.prompt.mock.calls[0] as [unknown, string, unknown, string];
    expect(content).toEqual([{ type: 'text', text: '请补充一句' }]);
    expect(mode).toBe('queue');
    expect(requestId).toMatch(/^spectate-/);

    fireEvent.click(screen.getByLabelText(/插话纠正/));
    fireEvent.change(textarea, { target: { value: '改一下方向' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(fake.prompt).toHaveBeenCalledTimes(2));
    expect((fake.prompt.mock.calls[1] as [unknown, string])[1]).toBe('steer');
  });

  it('小窗内所有带文字的内联 fontSize 元素都 >= 15', async () => {
    const fake = createFakeSession(
      's1',
      [
        ev('user/message', { id: 'u1', content: [{ type: 'text', text: '人发的消息' }], source: { kind: 'user' } }),
        ev('assistant/message', {
          turn: 1,
          step: 1,
          message: { id: 'm1', content: [{ type: 'reasoning', text: '先想一下' }, { type: 'text', text: '正式回复文本' }] },
        }),
        ev('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'read_file', arguments: '{"path":"a.txt"}' }),
        ev('tool/result', { turn: 1, step: 1, message: { toolCallId: 'c1', content: [{ type: 'text', text: '结果文本' }] } }),
        ev('turn/end', { turn: 1, reason: { kind: 'completed' } }),
      ],
      true,
    );
    const manager = new SpectateManager({ sessions: sessionsFor(fake) });
    render(<SpectateOverlayHost manager={manager} />);
    await act(async () => {
      manager.open('s1', '会话甲');
      await Promise.resolve();
      await Promise.resolve();
    });
    const windowEl = document.querySelector('[data-spectate-window="s1"]') as HTMLElement;
    expect(windowEl).toBeTruthy();
    const withFont = [...windowEl.querySelectorAll<HTMLElement>('*')].filter(
      (element) => element.style.fontSize && (element.textContent ?? '').trim().length > 0,
    );
    expect(withFont.length).toBeGreaterThan(0);
    for (const element of withFont) {
      expect(parseFloat(element.style.fontSize)).toBeGreaterThanOrEqual(15);
    }
  });
});
