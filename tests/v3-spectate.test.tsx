// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentType, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applySpectate } from '../src/client/spectate/index.tsx';
import { interpretSpectatePromptResult, SpectateManager } from '../src/client/spectate/manager.ts';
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
  disposeCalls: number;
}

function makeSlots() {
  const asked: string[] = [];
  const records: SlotRecord[] = [];
  const slots = {
    inject(slot: string, callback: () => () => void): () => void {
      asked.push(slot);
      const disposeInner = callback();
      let returned = false;
      return () => {
        if (returned) return;
        returned = true;
        disposeInner();
      };
    },
    register(options: Record<string, unknown>, component: unknown): () => void {
      const record: SlotRecord = { slot: String(options.name), options, component, active: true, disposeCalls: 0 };
      records.push(record);
      return () => {
        record.disposeCalls += 1;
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

function renderApplied(records: SlotRecord[], sessionId = 's1', title = '会话一'): void {
  const RowComponent = records.find((record) => record.options.name === 'sidebar.workspaces.session.row.action')!
    .component as ComponentType<{ sessionId: string; displayTitle?: string }>;
  const OverlayComponent = records.find((record) => record.options.name === 'shell.overlay')!.component as ComponentType;
  render(
    <>
      <RowComponent sessionId={sessionId} displayTitle={title} />
      <OverlayComponent />
    </>,
  );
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
    expect(records.every((record) => record.disposeCalls === 0)).toBe(true);

    dispose();
    expect(records.every((record) => record.active)).toBe(false);
    expect(records.map((record) => record.disposeCalls)).toEqual([1, 1]);
    dispose();
    expect(records.map((record) => record.disposeCalls)).toEqual([1, 1]);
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
    expect(records.map((record) => record.disposeCalls)).toEqual([1, 1]);
    expect(() => dispose()).not.toThrow();
    expect(records.map((record) => record.disposeCalls)).toEqual([1, 1]);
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
    const parentClick = vi.fn();
    render(
      <div onClick={parentClick}>
        <RowComponent sessionId="s1" displayTitle="会话一" />
        <OverlayComponent />
      </div>,
    );

    const button = screen.getByRole('button', { name: '旁观此会话' });
    fireEvent.click(button);
    expect(parentClick).not.toHaveBeenCalled();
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

  it('IN-018 组件逐字显示含 password / sk- / Bearer 的原文，不做任何替换', async () => {
    const raw = 'password="abc" sk-1234567890abcdef Bearer abcdefghijk';
    const fake = createFakeSession('s1', [delta(raw)], true);
    const manager = new SpectateManager({ sessions: sessionsFor(fake) });
    render(<SpectateOverlayHost manager={manager} />);
    await act(async () => {
      manager.open('s1', '会话甲');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText(raw)).toBeTruthy();
    expect(document.body.textContent).not.toContain('已脱敏');
    expect(document.body.textContent).not.toContain('已自动脱敏');
  });

  it('N1 视图：工具参数/结果用 details+pre 放完整原文，长错误详情默认全文可见', async () => {
    const longArgs = '参'.repeat(2000) + ' password="abc"';
    const longResult = '结'.repeat(2000) + ' Bearer abcdefghijk';
    const longError = '错误详情\n' + '错'.repeat(500) + ' password="abc"';
    const fake = createFakeSession(
      's1',
      [
        ev('tool/call', { turn: 1, step: 1, callId: 'c-vn1', name: 'x', arguments: longArgs }),
        ev('tool/result', { turn: 1, step: 1, message: { toolCallId: 'c-vn1', content: [{ type: 'text', text: longResult }] } }),
        ev('turn/end', { turn: 1, reason: { kind: 'error', error: { message: longError } } }),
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
    expect(screen.getByText('工具参数（点击展开全文）')).toBeTruthy();
    expect(screen.getByText('工具结果（点击展开全文）')).toBeTruthy();
    const preTexts = [...document.querySelectorAll('pre')].map((pre) => pre.textContent);
    expect(preTexts).toContain(longArgs);
    expect(preTexts).toContain(longResult);
    expect(document.body.textContent).toContain(`本轮出错：${longError}`);
  });

  it('N1 独立 error 事件：界面保留流式草稿正文，并以 role=alert 完整显示长错误原文', async () => {
    const detail = '独立错误首行\n    缩进行\n' + '详'.repeat(500) + '\npassword="abc"';
    const fake = createFakeSession('s1', [delta('部分草稿正文'), ev('error', { error: { message: detail } })], true);
    const manager = new SpectateManager({ sessions: sessionsFor(fake) });
    render(<SpectateOverlayHost manager={manager} />);
    await act(async () => {
      manager.open('s1', '会话甲');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText('部分草稿正文')).toBeTruthy();
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain(`本轮出错：${detail}`);
    expect(alert.textContent?.length).toBeGreaterThan(500);
  });

  it('O6 发送期间禁用输入与发送按钮，且旧回执不清空期间新打的字', async () => {
    const fake = createFakeSession('s1', [delta('思考中')], true);
    const manager = new SpectateManager({ sessions: sessionsFor(fake) });
    let resolvePrompt: ((value: unknown) => void) | undefined;
    fake.prompt.mockImplementationOnce(() => new Promise((resolve) => { resolvePrompt = resolve; }));
    render(<SpectateOverlayHost manager={manager} />);
    await act(async () => {
      manager.open('s1', '会话甲');
      await Promise.resolve();
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole('button', { name: '递句话' }));
    const textarea = screen.getByLabelText('递给伙伴的话') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '第一句' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(textarea.disabled).toBe(true);
    expect((screen.getByRole('button', { name: '投递中…' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(textarea, { target: { value: '期间新打的字' } });
    await act(async () => {
      resolvePrompt!({ ok: true, value: { accepted: true } });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('已投递给伙伴'));
    expect(textarea.value).toBe('期间新打的字');
    expect(textarea.disabled).toBe(false);
  });

  it('Y2 收起再展开后滚动容器重建，仍自动回到底部', async () => {
    const fake = createFakeSession('s1', [delta('第一段')], true);
    const manager = new SpectateManager({ sessions: sessionsFor(fake) });
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 800 });
    try {
      render(<SpectateOverlayHost manager={manager} />);
      await act(async () => {
        manager.open('s1', '会话甲');
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByRole('log', { name: '旁观实时内容' }).scrollTop).toBe(800);
      fireEvent.click(screen.getByRole('button', { name: '收起旁观窗口' }));
      expect(screen.queryByRole('log')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '展开旁观窗口' }));
      expect(screen.getByRole('log', { name: '旁观实时内容' }).scrollTop).toBe(800);
    } finally {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', descriptor);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollHeight;
    }
  });

  it('Y1 空文本/超长/未连接失败都写 sendReceipt 并可显示', async () => {
    const fake = createFakeSession('s1', [], true);
    const manager = new SpectateManager({ sessions: sessionsFor(fake) });
    render(<SpectateOverlayHost manager={manager} />);
    await act(async () => {
      manager.open('s1', '会话甲');
      await Promise.resolve();
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole('button', { name: '递句话' }));
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('先写一句想递的话'));
    fireEvent.change(screen.getByLabelText('递给伙伴的话'), { target: { value: 'x'.repeat(2001) } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('一次最多 2000 字'));
    expect(fake.prompt).not.toHaveBeenCalled();

    const lonely = new SpectateManager();
    lonely.open('s2', '会话二');
    const result = await lonely.sendNote('s2', '你好', 'queue');
    expect(result.ok).toBe(false);
    expect(lonely.getSnapshot().windows[0].sendReceipt).toBe('会话还在连接，稍后再试');
  });
});

describe('O1 服务解析与 O2/O3 生命周期加固', () => {
  it('O1 ctx.sessions 直接提供可用：不需要 ctx.get', async () => {
    const { slots, records } = makeSlots();
    const fake = createFakeSession('s1', [delta('来自 ctx.sessions')], true);
    const sessions = sessionsFor(fake);
    const dispose = applySpectate({ slots, sessions });
    renderApplied(records);
    fireEvent.click(screen.getByRole('button', { name: '旁观此会话' }));
    await flush();
    expect(sessions.retain).toHaveBeenCalledTimes(1);
    expect(screen.getByText('来自 ctx.sessions')).toBeTruthy();
    dispose();
  });

  it('O1 服务晚到后 retry 重新解析最新 sessions（不缓存启动时 undefined）', async () => {
    const { slots, records } = makeSlots();
    let current: SpectateSessionsLike | undefined;
    const ctx = { slots, get: (name: string) => (name === 'sessions' ? current : undefined) };
    const dispose = applySpectate(ctx);
    renderApplied(records);
    fireEvent.click(screen.getByRole('button', { name: '旁观此会话' }));
    expect(screen.getByText('会话观察服务尚未就绪，请稍后重试')).toBeTruthy();
    const fake = createFakeSession('s1', [delta('晚到的服务')], true);
    current = sessionsFor(fake);
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await flush();
    expect(screen.queryByText('会话观察服务尚未就绪，请稍后重试')).toBeNull();
    expect(screen.getByText('晚到的服务')).toBeTruthy();
    dispose();
  });

  it('O2 订阅成功后首次 getSnapshot 抛错：先 unsubscribe、清 binding，再 release 一次', async () => {
    const fake = createFakeSession('s1', [delta('x')], true);
    fake.binding.eventSource.getSnapshot = () => {
      throw new Error('快照读取失败');
    };
    const manager = new SpectateManager({ sessions: sessionsFor(fake) });
    await act(async () => {
      manager.open('s1', '会话一');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fake.subscribe).toHaveBeenCalledTimes(1);
    expect(fake.unsubscribe).toHaveBeenCalledTimes(1);
    expect(fake.release).toHaveBeenCalledTimes(1);
    expect(manager.getSnapshot().windows[0].loadState).toBe('error');
    expect(manager.getSnapshot().windows[0].errorMessage).toContain('快照读取失败');
    fake.push([delta('不应再进来')]);
    expect(manager.getSnapshot().windows[0].blocks).toHaveLength(0);
    manager.disposeAll();
  });

  it('O3 ready 未完成就 retry：每 attempt 独立，旧 Promise 迟到只释放自己的 ref', async () => {
    const first = createFakeSession('s1');
    const second = createFakeSession('s1');
    const third = createFakeSession('s1');
    const all = [first, second, third];
    let index = 0;
    const sessions = { retain: vi.fn(() => all[index++].ref) } as unknown as SpectateSessionsLike;
    const manager = new SpectateManager({ sessions });
    manager.open('s1', '会话一');
    expect(sessions.retain).toHaveBeenCalledTimes(1);
    manager.retry('s1');
    expect(first.release).toHaveBeenCalledTimes(1);
    expect(sessions.retain).toHaveBeenCalledTimes(2);

    await act(async () => {
      first.ready.resolve(first.binding);
      await Promise.resolve();
    });
    expect(second.release).toHaveBeenCalledTimes(0);
    expect(second.subscribe).not.toHaveBeenCalled();

    await act(async () => {
      second.ready.resolve(second.binding);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(second.subscribe).toHaveBeenCalledTimes(1);
    expect(second.release).toHaveBeenCalledTimes(0);

    manager.retry('s1');
    expect(second.unsubscribe).toHaveBeenCalledTimes(1);
    expect(second.release).toHaveBeenCalledTimes(1);
    expect(sessions.retain).toHaveBeenCalledTimes(3);
    manager.disposeAll();
  });
});

describe('O5 投递结果判定', () => {
  it('只有内层 accepted===true 才成功；accepted false / 未知不报成功且原因原文展示', async () => {
    expect(interpretSpectatePromptResult({ ok: true, value: { accepted: true } }, 'queue')).toEqual({
      ok: true,
      message: '已投递给伙伴（排队发送）',
    });
    expect(interpretSpectatePromptResult({ ok: true, value: { accepted: true } }, 'steer').message).toBe(
      '已投递给伙伴（插话提示）',
    );
    const rejected = interpretSpectatePromptResult(
      { ok: true, value: { accepted: false, reason: '原文原因 password="abc"' } },
      'queue',
    );
    expect(rejected.ok).toBe(false);
    expect(rejected.message).toContain('发送未获确认回执');
    expect(rejected.message).toContain('原文原因 password="abc"');
    expect(interpretSpectatePromptResult({ ok: true, value: {} }, 'queue')).toEqual({
      ok: false,
      message: '发送未获确认回执',
    });
    const reasonOnly = interpretSpectatePromptResult({ ok: true, value: { reason: '队列已满' } }, 'queue');
    expect(reasonOnly.ok).toBe(false);
    expect(reasonOnly.message).toContain('队列已满');
    expect(interpretSpectatePromptResult({ ok: true, value: { error: '值错误' } }, 'queue').message).toContain('值错误');
    expect(interpretSpectatePromptResult({ ok: false, error: { message: '顶层错误' } }, 'queue').message).toContain('顶层错误');
    expect(interpretSpectatePromptResult({ ok: true, value: { message: '消息原因' } }, 'queue').message).toContain('消息原因');
    expect(interpretSpectatePromptResult({ error: '队列已满' }, 'queue')).toEqual({
      ok: false,
      message: '发送未获确认回执：队列已满',
    });
    expect(interpretSpectatePromptResult({ ok: true, error: '队列已满' }, 'queue')).toEqual({
      ok: false,
      message: '发送未获确认回执：队列已满',
    });
    expect(interpretSpectatePromptResult({ message: '顶层消息原因' }, 'queue').message).toContain('顶层消息原因');

    const fake = createFakeSession('s1', [], true);
    const manager = new SpectateManager({ sessions: sessionsFor(fake) });
    await act(async () => {
      manager.open('s1', '会话一');
      await Promise.resolve();
      await Promise.resolve();
    });
    fake.prompt.mockResolvedValueOnce({ ok: true, value: { accepted: false, reason: '窗口已满 sk-1234567890abcdef' } });
    let result: { ok: boolean; message: string } | undefined;
    await act(async () => {
      result = await manager.sendNote('s1', '你好', 'queue');
    });
    expect(result?.ok).toBe(false);
    expect(result?.message).toContain('窗口已满 sk-1234567890abcdef');
    expect(manager.getSnapshot().windows[0].sendReceipt).toContain('窗口已满 sk-1234567890abcdef');
    expect(manager.getSnapshot().windows[0].sendReceiptOk).toBe(false);
  });
});
