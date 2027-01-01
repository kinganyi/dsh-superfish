// @vitest-environment jsdom
/**
 * IN-2026-12-27-001 / IN-2026-12-27-002 专项判据：
 *  1) 「旁观」极简黑框 = 官方 HoverCard 暗底皮肤 + 零界面控件（无 button/input/textarea/select），
 *     正文 / 思考 / 工具参数与结果原文全量显示，所有阅读文字 >= 15px。
 *  2) 黑框在场时官方 HoverCard 黑框一律不弹（window 捕获阶段截停官方会话行 pointerover）；
 *     关掉最后一个黑框立刻恢复。
 *  3) Esc 关最上层（isComposing 保护）、行按钮再点一次关闭、第三次重新打开。
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentType } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applySpectate } from '../src/client/spectate/index.tsx';
import {
  SPECTATE_ACTIVE_ATTR,
  createOfficialHoverCardSuppressor,
  type OfficialHoverCardSuppressor,
} from '../src/client/spectate/minimal-dark.ts';
import { SpectateManager } from '../src/client/spectate/manager.ts';
import { SpectateOverlayHost, SpectateWindow } from '../src/client/spectate/SpectateWindows.tsx';
import type {
  SpectateBlock,
  SpectateBindingLike,
  SpectateEntryLike,
  SpectateEventSourceLike,
  SpectateReferenceLike,
  SpectateSessionsLike,
  SpectateWindowState,
} from '../src/client/spectate/types.ts';

const GUARD_STYLE_SELECTOR = 'style[data-superfish-spectate-hovercard-guard="1"]';

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  document.documentElement.removeAttribute(SPECTATE_ACTIVE_ATTR);
  document.head.querySelectorAll(GUARD_STYLE_SELECTOR).forEach((element) => element.remove());
  vi.restoreAllMocks();
});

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
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

interface SlotRecord {
  options: Record<string, unknown>;
  component: unknown;
  active: boolean;
}

function makeSlots() {
  const records: SlotRecord[] = [];
  const slots = {
    inject(_slot: string, callback: () => () => void): () => void {
      const disposeInner = callback();
      let called = false;
      return () => {
        if (!called) {
          called = true;
          disposeInner();
        }
      };
    },
    register(options: Record<string, unknown>, component: unknown): () => void {
      const record: SlotRecord = { options, component, active: true };
      records.push(record);
      return () => {
        record.active = false;
      };
    },
  };
  return { slots, records };
}

function renderApplied(records: SlotRecord[], sessionId = 's1', title = '会话一'): ReturnType<typeof render> {
  const Row = records.find((record) => record.options.name === 'sidebar.workspaces.session.row.action')!
    .component as ComponentType<{ sessionId: string; displayTitle?: string }>;
  const Overlay = records.find((record) => record.options.name === 'shell.overlay')!.component as ComponentType;
  return render(
    <>
      <Row sessionId={sessionId} displayTitle={title} />
      <Overlay />
    </>,
  );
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

function createFakeSession(sessionId: string, initial: SpectateEntryLike[] = [], autoReady = false) {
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

function sessionsFor(...sessions: ReturnType<typeof createFakeSession>[]): SpectateSessionsLike {
  const byId = new Map(sessions.map((session) => [session.sessionId, session]));
  return {
    retain: vi.fn((id: string) => {
      const found = byId.get(id);
      if (!found) throw new Error(`unknown session ${id}`);
      return found.ref;
    }),
  } as unknown as SpectateSessionsLike;
}

function directTextElements(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('*')].filter((element) =>
    [...element.childNodes].some((node) => node.nodeType === 3 && (node.textContent ?? '').trim().length > 0),
  );
}

describe('极简黑框：官方 HoverCard 皮肤 + 零界面控件 + 原文全文 + 字号底线', () => {
  it('黑框是官方暗底皮肤、无任何 button/input/textarea/select，原文（含 token）完整显示且字号 >= 15', async () => {
    const rawText = '正文原文 token=sk-plain-123456 后面还有完整内容';
    const reasoningText = '思考原文：先看 token=sk-think-000 的来路，完整不折叠';
    const toolArgs = '{"path":"a.txt","note":"tool-arg-原文-完整"}';
    const fake = createFakeSession(
      's1',
      [
        ev('assistant/message', {
          turn: 1,
          step: 1,
          message: {
            id: 'm1',
            content: [
              { type: 'reasoning', text: reasoningText },
              { type: 'text', text: rawText },
            ],
          },
        }),
        ev('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'read_file', arguments: toolArgs }),
        ev('error', { error: { message: '错误详情原文-也要完整' } }),
      ],
      true,
    );
    const { slots, records } = makeSlots();
    const sessions = { retain: vi.fn(() => fake.ref) } as unknown as SpectateSessionsLike;
    const dispose = applySpectate({ slots, get: (name: string) => (name === 'sessions' ? sessions : undefined) });
    renderApplied(records);
    fireEvent.click(screen.getByRole('button', { name: '旁观此会话' }));
    await flush();

    const win = document.querySelector('[data-spectate-window="s1"]') as HTMLElement;
    expect(win).toBeTruthy();
    expect(win.getAttribute('role')).toBe('dialog');
    expect(win.getAttribute('aria-modal')).toBe('false');
    expect(win.getAttribute('aria-label')).toBe('旁观：会话一');
    expect(win.style.background).toContain('hovercard-bg');
    expect(win.style.color).toContain('hovercard-label-primary');
    expect(win.style.border === 'none' || win.style.border === '' || win.style.borderStyle === 'none').toBe(true);
    expect(win.style.borderRadius).toContain('dsw-radius-lg');
    expect(win.style.boxShadow).toContain('dsw-shadow-lv3');
    expect(win.style.position).toBe('fixed');
    expect(win.style.width).toBe('400px');
    expect(win.style.fontSize).toBe('15px');

    // 黑框内零界面控件：无 button / input / textarea / select。
    expect(win.querySelectorAll('button, input, textarea, select')).toHaveLength(0);
    expect(
      document.querySelectorAll(
        '[data-spectate-window] button, [data-spectate-window] input, [data-spectate-window] textarea, [data-spectate-window] select',
      ),
    ).toHaveLength(0);

    // 旧 chrome 的文案与图标按钮名一样都不在。
    const pageText = document.body.textContent ?? '';
    expect(pageText).not.toContain('只读旁观');
    expect(pageText).not.toContain('递句话');
    for (const name of ['置顶窗口', '收起旁观窗口', '关闭旁观窗口', '展开旁观窗口']) {
      expect(win.querySelector(`[aria-label="${name}"]`)).toBeNull();
    }

    // 原文全文、不打码不截断（思考原文也不再折叠藏着）。
    expect(pageText).toContain(rawText);
    expect(pageText).toContain(reasoningText);
    expect(pageText).toContain(toolArgs);
    expect(pageText).toContain('错误详情原文-也要完整');

    // 错误块用暗底可读浅红（绝不是 #dc2626）。
    const alert = win.querySelector('[role="alert"]') as HTMLElement;
    expect(alert).toBeTruthy();
    expect(alert.textContent).toContain('本轮出错：错误详情原文-也要完整');
    expect(alert.style.color).not.toContain('dc2626');
    expect(alert.style.color.toLowerCase()).not.toContain('rgb(220, 38, 38)');

    // 无小于 15px 的内联 fontSize；所有含直接文本的元素 computed fontSize >= 15。
    for (const element of [...win.querySelectorAll<HTMLElement>('*')]) {
      if (element.style.fontSize) expect(parseFloat(element.style.fontSize)).toBeGreaterThanOrEqual(15);
    }
    for (const element of directTextElements(win)) {
      expect(parseFloat(getComputedStyle(element).fontSize)).toBeGreaterThanOrEqual(15);
    }

    // 内容区封顶滚动，不是旧的 560 高固定大窗。
    const log = win.querySelector('[role="log"]') as HTMLElement;
    expect(log).toBeTruthy();
    expect(log.getAttribute('aria-label')).toBe('旁观实时内容');
    expect(log.style.maxHeight).toContain('360px');
    expect(log.style.maxHeight).toContain('44vh');
    expect(win.style.maxHeight).toContain('360px');
    expect(win.style.maxHeight).toContain('44vh');
    expect(log.style.overflowY).toBe('auto');

    dispose();
  });

  it('状态面板只渲染纯文本 <p>（>= 15px）：没有「重试」按钮', async () => {
    const { slots, records } = makeSlots();
    const dispose = applySpectate({ slots });
    renderApplied(records);
    fireEvent.click(screen.getByRole('button', { name: '旁观此会话' }));

    const win = document.querySelector('[data-spectate-window="s1"]') as HTMLElement;
    expect(win.textContent).toContain('会话观察服务尚未就绪，请稍后重试');
    expect(win.querySelectorAll('button, input, textarea, select')).toHaveLength(0);
    expect(screen.queryByText('重试')).toBeNull();
    const p = win.querySelector('p') as HTMLElement;
    expect(p).toBeTruthy();
    expect(p.style.fontSize).toBe('15px');
    dispose();
  });
});

describe('截断提示文案指向现存入口', () => {
  it('spectate-truncated-notice / 含「右上角打开会话」的块改显「请点击左侧该会话行查看」，不出现右上角', () => {
    const blocks: SpectateBlock[] = [
      {
        kind: 'notice',
        id: 'spectate-truncated-notice',
        text: '仅显示最近片段，查看完整对话请点击右上角打开会话',
        tone: 'info',
      },
      { kind: 'notice', id: 'other-old-notice', text: '提示：请点击右上角打开会话查看', tone: 'info' },
    ];
    const windowState: SpectateWindowState = {
      sessionId: 's1',
      title: '会话一',
      x: 0,
      y: 0,
      width: 400,
      height: 300,
      z: 1,
      collapsed: false,
      pinned: false,
      follow: true,
      loadState: 'ready',
      errorMessage: null,
      blocks,
      status: { phase: 'unknown', label: '暂无动态' },
      revision: 1,
      revealedStartIndex: 0,
      revealedUnitCount: 0,
      hasMore: false,
      loadingOlder: false,
      previewActive: false,
      sending: false,
      sendReceipt: null,
      sendReceiptOk: null,
    };
    render(<SpectateWindow manager={new SpectateManager()} windowState={windowState} />);
    const fixed = screen.getAllByText('仅显示最近片段，完整对话请点击左侧该会话行查看');
    expect(fixed).toHaveLength(2);
    expect(document.body.textContent).not.toContain('右上角打开会话');
    for (const node of fixed) {
      expect(node.style.fontSize).toBe('15px');
      expect(node.style.color).toContain('hovercard-label-secondary');
      expect(node.querySelectorAll('button')).toHaveLength(0);
    }
  });
});

describe('Esc 关闭最上层黑框 + 行按钮开关切换', () => {
  it('isComposing 的 Esc 不关；R-39 单实例只显示最后打开的窗口、Esc 一次关闭且 release 恰 1 次；卸载后不留监听', async () => {
    const f1 = createFakeSession('s1', [delta('一')]);
    const f2 = createFakeSession('s2', [delta('二')]);
    const manager = new SpectateManager({ sessions: sessionsFor(f1, f2), keepAlive: false });
    const view = render(<SpectateOverlayHost manager={manager} />);
    await act(async () => {
      manager.open('s1', '会话一');
      f1.ready.resolve(f1.binding);
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      manager.open('s2', '会话二');
      f2.ready.resolve(f2.binding);
      await Promise.resolve();
      await Promise.resolve();
    });
    // R-39 单实例：打开 s2 后仅保留 s2 可见，s1 在替换时已恰好 release 1 次。
    expect(manager.getSnapshot().windows.map((windowState) => windowState.sessionId)).toEqual(['s2']);
    expect(document.querySelectorAll('[data-spectate-window]')).toHaveLength(1);

    fireEvent.keyDown(window, { key: 'Escape', isComposing: true });
    expect(document.querySelectorAll('[data-spectate-window]')).toHaveLength(1);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(document.querySelector('[data-spectate-window="s2"]')).toBeNull();
    expect(document.querySelector('[data-spectate-window="s1"]')).toBeNull();
    expect(f2.release).toHaveBeenCalledTimes(1);
    expect(f1.release).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(document.querySelectorAll('[data-spectate-window]')).toHaveLength(0);
    expect(f1.release).toHaveBeenCalledTimes(1);
    expect(f2.release).toHaveBeenCalledTimes(1);

    expect(() => fireEvent.keyDown(window, { key: 'Escape' })).not.toThrow();

    view.unmount();
    act(() => {
      manager.open('s1', '重新开');
    });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(manager.getSnapshot().windows).toHaveLength(1);
    manager.disposeAll();
  });

  it('行按钮 toggle：点开 → 再点同一行按钮关闭（release 恰 1 次）→ 第三次点重新打开', () => {
    const { slots, records } = makeSlots();
    const fake = createFakeSession('s1');
    const sessions = { retain: vi.fn(() => fake.ref) };
    const dispose = applySpectate({ slots, get: (name: string) => (name === 'sessions' ? sessions : undefined) });
    renderApplied(records);
    const button = screen.getByRole('button', { name: '旁观此会话' });

    fireEvent.click(button);
    expect(document.querySelectorAll('[data-spectate-window="s1"]')).toHaveLength(1);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(sessions.retain).toHaveBeenCalledTimes(1);

    fireEvent.click(button);
    expect(document.querySelectorAll('[data-spectate-window="s1"]')).toHaveLength(0);
    expect(fake.release).toHaveBeenCalledTimes(1);
    expect(button.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(button);
    expect(document.querySelectorAll('[data-spectate-window="s1"]')).toHaveLength(1);
    expect(sessions.retain).toHaveBeenCalledTimes(2);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    dispose();
  });
});

describe('createOfficialHoverCardSuppressor 专项单测', () => {
  function setupSuppressorDom(): void {
    document.body.innerHTML =
      '<div data-row-key="session:s1"><div id="row">会话行</div><input id="row-input" /></div>' +
      '<div data-spectate-window="s1"><div id="in-box">框内</div></div>';
  }

  it('激活幂等：只挂一个 style；只截停侧栏 pointerover（捕获、绝不 preventDefault），黑框内/输入框/pointerout 全放行；关闭恢复', () => {
    setupSuppressorDom();
    const overSpy = vi.fn();
    const outSpy = vi.fn();
    document.body.addEventListener('pointerover', overSpy);
    document.body.addEventListener('pointerout', outSpy);
    const suppressor: OfficialHoverCardSuppressor = createOfficialHoverCardSuppressor();
    try {
      expect(suppressor.isActive()).toBe(false);
      suppressor.setActive(true);
      suppressor.setActive(true); // 连续两次只挂一个

      expect(suppressor.isActive()).toBe(true);
      expect(document.documentElement.getAttribute(SPECTATE_ACTIVE_ATTR)).toBe('1');
      const styles = document.querySelectorAll(GUARD_STYLE_SELECTOR);
      expect(styles).toHaveLength(1);
      expect(styles[0].textContent).toContain('--dsh-hover-card-');
      expect(styles[0].textContent).toContain('display: none !important');

      const row = document.getElementById('row')!;
      const inBox = document.getElementById('in-box')!;
      const input = document.getElementById('row-input')!;

      const overEvent = new Event('pointerover', { bubbles: true, cancelable: true });
      row.dispatchEvent(overEvent);
      expect(overSpy).not.toHaveBeenCalled(); // window 捕获截停，body 收不到
      expect(overEvent.defaultPrevented).toBe(false); // 绝不 preventDefault

      inBox.dispatchEvent(new Event('pointerover', { bubbles: true }));
      expect(overSpy).toHaveBeenCalledTimes(1); // 自己的黑框内不拦

      input.dispatchEvent(new Event('pointerover', { bubbles: true }));
      expect(overSpy).toHaveBeenCalledTimes(2); // 输入框里不拦

      row.dispatchEvent(new Event('pointerout', { bubbles: true }));
      expect(outSpy).toHaveBeenCalledTimes(1); // 不拦移出事件，官方残留卡 200ms 自然关

      const clickSpy = vi.fn();
      document.body.addEventListener('click', clickSpy);
      row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(clickSpy).toHaveBeenCalledTimes(1); // 不拦 click

      suppressor.setActive(false);
      expect(suppressor.isActive()).toBe(false);
      expect(document.documentElement.getAttribute(SPECTATE_ACTIVE_ATTR)).toBeNull();
      expect(document.querySelectorAll(GUARD_STYLE_SELECTOR)).toHaveLength(0);
      row.dispatchEvent(new Event('pointerover', { bubbles: true }));
      expect(overSpy).toHaveBeenCalledTimes(3); // 官方悬停立刻恢复
      suppressor.dispose();
      expect(suppressor.isActive()).toBe(false);
    } finally {
      suppressor.dispose();
    }
  });

  it('>320 宽侧栏回归：data-row-key=session 的行尾子元素（left 380）仍被拦截，不靠坐标/宽度', () => {
    document.body.innerHTML =
      '<div><div data-row-key="session:s1"><div id="inner-right">行尾时间</div></div></div>';
    const inner = document.getElementById('inner-right')!;
    Object.defineProperty(inner, 'getBoundingClientRect', {
      value: () => ({ left: 380, right: 400, width: 20, height: 24, top: 200, bottom: 224, x: 380, y: 200 }),
    });
    const overSpy = vi.fn();
    document.body.addEventListener('pointerover', overSpy);
    const suppressor = createOfficialHoverCardSuppressor();
    try {
      suppressor.setActive(true);
      inner.dispatchEvent(new Event('pointerover', { bubbles: true }));
      expect(overSpy).not.toHaveBeenCalled();
    } finally {
      suppressor.dispose();
    }
  });

  it('精准放行：workspace 行 / 新会话按钮 / contenteditable 裸属性 / select / textarea 的 pointerover 都收到', () => {
    document.body.innerHTML =
      '<aside>' +
      '<div data-row-key="workspace:w1">文件夹</div>' +
      '<button id="new-session">新会话</button>' +
      '<div id="ce" contenteditable=""></div>' +
      '<select id="sel"></select>' +
      '<textarea id="ta"></textarea>' +
      '</aside>';
    const overSpy = vi.fn();
    document.body.addEventListener('pointerover', overSpy);
    const suppressor = createOfficialHoverCardSuppressor();
    try {
      suppressor.setActive(true);
      for (const id of ['new-session', 'ce', 'sel', 'ta']) {
        document.getElementById(id)!.dispatchEvent(new Event('pointerover', { bubbles: true }));
      }
      document.querySelector('[data-row-key="workspace:w1"]')!.dispatchEvent(new Event('pointerover', { bubbles: true }));
      expect(overSpy).toHaveBeenCalledTimes(5);
    } finally {
      suppressor.dispose();
    }
  });

  it('集成：开 1 个黑框 → documentElement 有 data-superfish-spectate-active=1 且唯一 style；Esc 关最后一个后自动移除', async () => {
    const { slots, records } = makeSlots();
    const fake = createFakeSession('s1', [delta('x')], true);
    const sessions = { retain: vi.fn(() => fake.ref) } as unknown as SpectateSessionsLike;
    const dispose = applySpectate({ slots, get: (name: string) => (name === 'sessions' ? sessions : undefined) });
    expect(document.documentElement.getAttribute(SPECTATE_ACTIVE_ATTR)).toBeNull();
    renderApplied(records);

    fireEvent.click(screen.getByRole('button', { name: '旁观此会话' }));
    await flush();
    expect(document.documentElement.getAttribute(SPECTATE_ACTIVE_ATTR)).toBe('1');
    expect(document.querySelectorAll(GUARD_STYLE_SELECTOR)).toHaveLength(1);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.documentElement.getAttribute(SPECTATE_ACTIVE_ATTR)).toBeNull();
    expect(document.querySelectorAll(GUARD_STYLE_SELECTOR)).toHaveLength(0);
    dispose();
  });

  it('有窗时卸载组件：卸载 cleanup 撤掉属性/style/监听；cleanup 再调一次不抛错', async () => {
    const { slots, records } = makeSlots();
    const fake = createFakeSession('s1', [delta('x')], true);
    const sessions = { retain: vi.fn(() => fake.ref) } as unknown as SpectateSessionsLike;
    const dispose = applySpectate({ slots, get: (name: string) => (name === 'sessions' ? sessions : undefined) });
    const view = renderApplied(records);

    fireEvent.click(screen.getByRole('button', { name: '旁观此会话' }));
    await flush();
    expect(document.querySelector('[data-spectate-window="s1"]')).not.toBeNull();
    expect(document.documentElement.hasAttribute(SPECTATE_ACTIVE_ATTR)).toBe(true);
    expect(document.querySelectorAll(GUARD_STYLE_SELECTOR)).toHaveLength(1);

    const sessionRow = document.createElement('div');
    sessionRow.setAttribute('data-row-key', 'session:s9');
    document.body.appendChild(sessionRow);
    const overSpy = vi.fn();
    document.body.addEventListener('pointerover', overSpy);
    sessionRow.dispatchEvent(new Event('pointerover', { bubbles: true }));
    expect(overSpy).not.toHaveBeenCalled();

    view.unmount(); // 黑框仍处于打开状态时卸载整棵 React 树
    expect(document.documentElement.hasAttribute(SPECTATE_ACTIVE_ATTR)).toBe(false);
    expect(document.querySelectorAll(GUARD_STYLE_SELECTOR)).toHaveLength(0);
    sessionRow.dispatchEvent(new Event('pointerover', { bubbles: true }));
    expect(overSpy).toHaveBeenCalledTimes(1); // 监听器已清理，官方悬停恢复
    expect(() => dispose()).not.toThrow();
    expect(() => dispose()).not.toThrow();
  });
});
