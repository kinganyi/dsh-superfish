// @vitest-environment jsdom
// w24-spectate-resize：旁观黑窗外框八向拖拽改尺寸 + 自动保存永久生效 + 双击恢复默认。
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpectateManager } from '../src/client/spectate/manager.ts';
import { SpectateOverlayHost } from '../src/client/spectate/SpectateWindows.tsx';
import {
  SPECTATE_MAX_HEIGHT_CAP,
  SPECTATE_MAX_WIDTH_CAP,
  SPECTATE_MIN_HEIGHT,
  SPECTATE_MIN_WIDTH,
  SPECTATE_USER_SIZE_STORAGE_KEY,
  clampSpectateSize,
  clearSpectateUserSize,
  readSpectateUserSize,
  writeSpectateUserSize,
} from '../src/client/spectate/size-prefs.ts';
import type {
  SpectateBindingLike,
  SpectateEntryLike,
  SpectateEventSourceLike,
  SpectateReferenceLike,
  SpectateSessionsLike,
} from '../src/client/spectate/types.ts';

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key) {
      return data.has(key) ? (data.get(key) as string) : null;
    },
    key(index) {
      return Array.from(data.keys())[index] ?? null;
    },
    removeItem(key) {
      data.delete(key);
    },
    setItem(key, value) {
      data.set(String(key), String(value));
    },
  };
}

beforeEach(() => {
  // Node 24 shadows jsdom's window.localStorage with an unavailable built-in.
  Object.defineProperty(window, 'localStorage', { value: memoryStorage(), configurable: true });
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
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

function makeFake(entries: SpectateEntryLike[]) {
  const source: SpectateEventSourceLike = { getSnapshot: () => ({ entries, revision: 0, hasMore: false }), subscribe: () => () => {} };
  const binding: SpectateBindingLike = { sessionId: 's1', eventSource: source, session: { prompt: vi.fn(async () => ({})) } };
  const ready = Promise.resolve(binding);
  const ref = { ready, binding, release: vi.fn() } as unknown as SpectateReferenceLike;
  return { ref, binding };
}

async function openWindow(manager: SpectateManager): Promise<void> {
  await act(async () => {
    manager.open('s1', '会话');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function windowElement(): HTMLElement {
  return document.querySelector('[data-spectate-window="s1"]') as HTMLElement;
}

describe('size-prefs 尺寸持久化纯函数', () => {
  it('clampSpectateSize：小于最小值变 280/160，超大值夹在视口/上限内，返回整数', () => {
    expect(clampSpectateSize(1, 1, 1280, 800)).toEqual({ width: SPECTATE_MIN_WIDTH, height: SPECTATE_MIN_HEIGHT });
    expect(clampSpectateSize(9999, 9999, 1280, 800)).toEqual({ width: SPECTATE_MAX_WIDTH_CAP, height: 768 });
    expect(clampSpectateSize(9999, 9999, 600, 500)).toEqual({ width: 576, height: 468 });
    expect(clampSpectateSize(9999, 9999, 1200, 1100)).toEqual({ width: SPECTATE_MAX_WIDTH_CAP, height: SPECTATE_MAX_HEIGHT_CAP });
    expect(clampSpectateSize(500.6, 300.4, 1280, 800)).toEqual({ width: 501, height: 300 });
    expect(Number.isInteger(clampSpectateSize(333.3, 222.2, 1280, 800).width)).toBe(true);
    expect(clampSpectateSize(9999, 9999, -1, -1)).toEqual({ width: SPECTATE_MAX_WIDTH_CAP, height: 768 });
    expect(clampSpectateSize(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, 1280, 800)).toEqual({ width: SPECTATE_MAX_WIDTH_CAP, height: 768 });
    // 视口缺省时跟随 window.innerWidth / innerHeight（jsdom 1024×768）。
    expect(clampSpectateSize(9999, 9999)).toEqual({
      width: Math.min(SPECTATE_MAX_WIDTH_CAP, window.innerWidth - 24),
      height: Math.min(SPECTATE_MAX_HEIGHT_CAP, window.innerHeight - 32),
    });
  });

  it('readSpectateUserSize：坏 JSON / 非对象 / 缺字段 / 非正数 / NaN / storage 抛错均为 null', () => {
    const withRaw = (raw: string | null): { getItem: (key: string) => string | null } => ({ getItem: () => raw });
    for (const raw of ['{bad', 'null', '[]', '{}', '{"width":-1,"height":200}', '{"width":null,"height":200}', '{"width":200}', '{"width":"500","height":400}']) {
      expect(readSpectateUserSize(withRaw(raw))).toBeNull();
    }
    expect(readSpectateUserSize({ getItem: () => { throw new Error('blocked'); } })).toBeNull();
    expect(readSpectateUserSize(null)).toBeNull();
    expect(readSpectateUserSize(withRaw(JSON.stringify({ width: 560, height: 480 })))).toEqual({ width: 560, height: 480 });
  });

  it('writeSpectateUserSize 夹紧后写 JSON；storage 抛错不抛异常；clearSpectateUserSize 移除键', () => {
    const setItem = vi.fn();
    writeSpectateUserSize({ width: 560, height: 480 }, { setItem });
    expect(setItem).toHaveBeenCalledWith(SPECTATE_USER_SIZE_STORAGE_KEY, JSON.stringify({ width: 560, height: 480 }));
    expect(() => writeSpectateUserSize({ width: 560, height: 480 }, { setItem: () => { throw new Error('quota'); } })).not.toThrow();
    const setItem2 = vi.fn();
    writeSpectateUserSize({ width: 1, height: 1 }, { setItem: setItem2 });
    expect(JSON.parse(setItem2.mock.calls[0][1] as string)).toEqual({ width: 280, height: 160 });

    const removeItem = vi.fn();
    clearSpectateUserSize({ removeItem });
    expect(removeItem).toHaveBeenCalledWith(SPECTATE_USER_SIZE_STORAGE_KEY);
    expect(() => clearSpectateUserSize({ removeItem: () => { throw new Error('blocked'); } })).not.toThrow();

    // 默认 window.localStorage 真读写（永久生效的载体）。
    writeSpectateUserSize({ width: 560, height: 480 });
    expect(JSON.parse(window.localStorage.getItem(SPECTATE_USER_SIZE_STORAGE_KEY) as string)).toEqual({ width: 560, height: 480 });
    expect(readSpectateUserSize()).toEqual({ width: 560, height: 480 });
    clearSpectateUserSize();
    expect(window.localStorage.getItem(SPECTATE_USER_SIZE_STORAGE_KEY)).toBeNull();
  });
});

describe('SpectateWindows 尺寸渲染与边缘拖拽', () => {
  it('无持久化尺寸：width 400px 无固定 height，零控件，8 个热区在窗口内且光标正确', async () => {
    const fake = makeFake([user('消息一')]);
    const manager = new SpectateManager({ sessions: { retain: () => fake.ref } as unknown as SpectateSessionsLike });
    render(<SpectateOverlayHost manager={manager} />);
    await openWindow(manager);

    const win = windowElement();
    expect(win).toBeTruthy();
    expect(win.style.width).toBe('400px');
    expect(win.style.height).toBe('');
    expect(document.querySelectorAll('button, input, textarea, select').length).toBe(0);

    const east = win.querySelector('div[data-spectate-resize="e"]') as HTMLElement;
    const se = win.querySelector('div[data-spectate-resize="se"]') as HTMLElement;
    expect(east).toBeTruthy();
    expect(se).toBeTruthy();
    expect(east.style.cursor).toBe('ew-resize');
    expect(se.style.cursor).toBe('nwse-resize');
    expect(east.getAttribute('aria-hidden')).toBe('true');
    expect(win.querySelectorAll('[data-spectate-resize]')).toHaveLength(8);
    expect(east.closest('[data-spectate-window]')).toBe(win);
    for (const node of [...win.querySelectorAll('[data-spectate-resize]')]) {
      expect((node as HTMLElement).style.position).toBe('absolute');
      expect((node as HTMLElement).style.background).toBe('transparent');
      expect((node as HTMLElement).style.zIndex).toBe('6');
    }
    manager.disposeAll();
  });

  it('预写 localStorage 后渲染：外框直接使用 560×480（自动保存的尺寸永久生效）', async () => {
    window.localStorage.setItem(SPECTATE_USER_SIZE_STORAGE_KEY, JSON.stringify({ width: 560, height: 480 }));
    const fake = makeFake([user('消息一')]);
    const manager = new SpectateManager({ sessions: { retain: () => fake.ref } as unknown as SpectateSessionsLike });
    render(<SpectateOverlayHost manager={manager} />);
    await openWindow(manager);

    const win = windowElement();
    expect(win.style.width).toBe('560px');
    expect(win.style.height).toBe('480px');
    const log = win.querySelector('[role="log"]') as HTMLElement;
    expect(log.style.maxHeight).toBe('none');
    expect(log.style.flexGrow).toBe('1');
    expect(log.style.minHeight).toBe('0px');
    manager.disposeAll();
  });

  it('e 边拖拽松手：localStorage 写入新尺寸，外框 style.width 立即更新', async () => {
    const fake = makeFake([user('消息一')]);
    const manager = new SpectateManager({ sessions: { retain: () => fake.ref } as unknown as SpectateSessionsLike });
    render(<SpectateOverlayHost manager={manager} />);
    await openWindow(manager);

    const rect = { left: 100, top: 100, right: 500, bottom: 460, width: 400, height: 360, x: 100, y: 100, toJSON: () => ({}) } as DOMRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect);
    const win = windowElement();
    const east = win.querySelector('[data-spectate-resize="e"]') as HTMLElement;

    fireEvent.pointerDown(east, { pointerId: 1, clientX: 400, clientY: 200 });
    fireEvent.pointerMove(east, { pointerId: 1, clientX: 500, clientY: 260 });
    expect(win.style.width).toBe('500px');
    expect(win.style.height).toBe('360px');
    fireEvent.pointerUp(east, { pointerId: 1, clientX: 500, clientY: 260 });

    const saved = JSON.parse(window.localStorage.getItem(SPECTATE_USER_SIZE_STORAGE_KEY) as string) as { width: number; height: number };
    expect(saved.width).toBe(500);
    expect(saved.width).toBeGreaterThan(400);
    expect(win.style.width).toBe('500px');
    expect(manager.getWindow('s1')!.width).toBe(500);
    expect(manager.getWindow('s1')!.height).toBe(360);
    manager.disposeAll();
  });

  it('se 角拖拽同时改宽高；w 边拖拽时左边同步位移、固定右边', async () => {
    const fake = makeFake([user('消息一')]);
    const manager = new SpectateManager({ sessions: { retain: () => fake.ref } as unknown as SpectateSessionsLike });
    render(<SpectateOverlayHost manager={manager} />);
    await openWindow(manager);

    const rect = { left: 100, top: 100, right: 500, bottom: 460, width: 400, height: 360, x: 100, y: 100, toJSON: () => ({}) } as DOMRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect);
    const win = windowElement();

    const se = win.querySelector('[data-spectate-resize="se"]') as HTMLElement;
    fireEvent.pointerDown(se, { pointerId: 1, clientX: 500, clientY: 460 });
    fireEvent.pointerMove(se, { pointerId: 1, clientX: 540, clientY: 500 });
    fireEvent.pointerUp(se, { pointerId: 1, clientX: 540, clientY: 500 });
    expect(JSON.parse(window.localStorage.getItem(SPECTATE_USER_SIZE_STORAGE_KEY) as string)).toEqual({ width: 440, height: 400 });

    // 重新以 440×400 为起点：西边拖 80 → 宽 520，left 从 100 到 20（右边保持 500）。
    const rect2 = { left: 100, top: 100, right: 540, bottom: 500, width: 440, height: 400, x: 100, y: 100, toJSON: () => ({}) } as DOMRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(rect2);
    const west = win.querySelector('[data-spectate-resize="w"]') as HTMLElement;
    fireEvent.pointerDown(west, { pointerId: 2, clientX: 100, clientY: 200 });
    fireEvent.pointerMove(west, { pointerId: 2, clientX: 20, clientY: 200 });
    expect(win.style.width).toBe('520px');
    expect(win.style.left).toBe('20px');
    fireEvent.pointerUp(west, { pointerId: 2, clientX: 20, clientY: 200 });
    expect(JSON.parse(window.localStorage.getItem(SPECTATE_USER_SIZE_STORAGE_KEY) as string)).toEqual({ width: 520, height: 400 });
    manager.disposeAll();
  });

  it('双击边缘热区：清掉 localStorage 并恢复 400 宽默认自适应矮高', async () => {
    window.localStorage.setItem(SPECTATE_USER_SIZE_STORAGE_KEY, JSON.stringify({ width: 560, height: 480 }));
    const fake = makeFake([user('消息一')]);
    const manager = new SpectateManager({ sessions: { retain: () => fake.ref } as unknown as SpectateSessionsLike });
    render(<SpectateOverlayHost manager={manager} />);
    await openWindow(manager);

    const win = windowElement();
    expect(win.style.width).toBe('560px');
    const east = win.querySelector('[data-spectate-resize="e"]') as HTMLElement;
    fireEvent.doubleClick(east);
    expect(window.localStorage.getItem(SPECTATE_USER_SIZE_STORAGE_KEY)).toBeNull();
    expect(win.style.width).toBe('400px');
    expect(win.style.height).toBe('');
    manager.disposeAll();
  });

  it('点边缘热区是黑窗内部（closest 命中 data-spectate-window），不会触发外部全关', async () => {
    const fake = makeFake([user('消息一')]);
    const manager = new SpectateManager({ sessions: { retain: () => fake.ref } as unknown as SpectateSessionsLike });
    render(<SpectateOverlayHost manager={manager} />);
    await openWindow(manager);

    const win = windowElement();
    const east = win.querySelector('[data-spectate-resize="e"]') as HTMLElement;
    expect(east.closest('[data-spectate-window]')).not.toBeNull();
    fireEvent.click(east);
    expect(document.querySelectorAll('[data-spectate-window]')).toHaveLength(1);
    manager.disposeAll();
  });
});

describe('SpectateManager.resize', () => {
  it('夹紧到安全尺寸并把外框收回视口内，单次 emit；未知 session 是空操作', async () => {
    const fake = makeFake([user('消息一')]);
    const manager = new SpectateManager({
      sessions: { retain: () => fake.ref } as unknown as SpectateSessionsLike,
      viewport: () => ({ width: 1024, height: 768 }),
    });
    manager.open('s1', '一');
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    let emits = 0;
    const off = manager.subscribe(() => {
      emits += 1;
    });
    manager.resize('s1', 500, 420);
    expect(manager.getWindow('s1')!.width).toBe(500);
    expect(manager.getWindow('s1')!.height).toBe(420);
    expect(emits).toBe(1);
    manager.resize('s1', 99999, 99999);
    expect(manager.getWindow('s1')!.width).toBe(1000);
    expect(manager.getWindow('s1')!.height).toBe(736);
    expect(manager.getWindow('s1')!.x).toBeLessThanOrEqual(24);
    expect(manager.getWindow('s1')!.y).toBeLessThanOrEqual(32);
    expect(() => manager.resize('nope', 500, 420)).not.toThrow();
    off();
    manager.disposeAll();
  });
});

describe('edge resize drag outside-click protection window', () => {
  it('keeps window open for click right after resize drag and closes on genuine outside click after quiet period', async () => {
    const fake = makeFake([user('消息一')]);
    const manager = new SpectateManager({ sessions: { retain: () => fake.ref } as unknown as SpectateSessionsLike });
    let nowVal = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowVal);
    try {
      render(<SpectateOverlayHost manager={manager} />);
      await openWindow(manager);
      const handle = document.querySelector('[data-spectate-resize="se"]') as HTMLElement;
      fireEvent.pointerDown(handle, { pointerId: 7, clientX: 400, clientY: 400 });
      fireEvent.pointerMove(handle, { pointerId: 7, clientX: 460, clientY: 440 });
      fireEvent.pointerUp(handle, { pointerId: 7, clientX: 460, clientY: 440 });
      expect(windowElement()).toBeTruthy();

      // Immediately after drag end (within 250ms), even a redirected click on document.body must NOT close windows
      nowVal += 50;
      fireEvent.click(document.body);
      expect(windowElement()).toBeTruthy();

      // After quiet period (>250ms without resize activity), genuine outside click closes windows normally
      nowVal += 300;
      fireEvent.click(document.body);
      expect(document.querySelector('[data-spectate-window]')).toBeNull();
    } finally {
      nowSpy.mockRestore();
      manager.disposeAll();
    }
  });
});

